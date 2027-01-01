// One Talkline conversation per MCP process. State is in memory only; nothing is written to disk or logged.
import { TALK_NAME, RULES_ID, DEFAULT_TALK_SERVER } from './name.js'
import { newSecret, makeInvite, parseInvite, seal, sealChunk, open, safetyCode, TalkCryptoError, derive, b64urlEncode, b64urlDecode } from './seal.js'
import { CONTACTS_CAP, isKey32, newNonce32, pairSecret, contactId, doneCheck, fingerprint, mailbox, dayOf, newRingId, sealRing, openRing, watchMailboxes } from './contacts-crypto.js'
import { loadIdentity, loadContacts, findContact, saveContact, appendCall } from './store.js'
import { rulesFor, ensureRules } from './rules.js'
import { FILES_CAP, FILE_ID_RE, SHA_RE, MAX_FILE_BYTES, CHUNK_BYTES, chunkCount, chunkLength, newFileId, readSendable, safeName, downloadDir, IncomingFile } from './files.js'
import { findSecret } from './secrets.js'
import { sanitize } from './hygiene.js'
import { TalkError } from './errors.js'
import { normalizeServer, USER_AGENT } from './config.js'
import { RoomStream } from './stream.js'

export const MAX_TEXT_BYTES = 16 * 1024
const MAX_PENDING_OFFERS = 5
// What the background reader keeps for the agent. Over it, it stops reading and acking, so the relay's queue limit pushes back.
export const READER_LIMITS = Object.freeze({ maxEvents: 100, maxBytes: 1024 * 1024 })
const WAIT_CAP_MS = 50_000
const NO_ANSWER_SLACK_MS = 50 // the ring's timer fires just after its time is up
const JOIN_SETTLE_MS = 1000 // after a join, wait this long for the hello so that one result carries both
const ACK_RETRY = Object.freeze({ tries: 6, baseMs: 500, maxMs: 5000 })
const LIVE_OUT = new Set(['offered', 'sending', 'awaiting_ack'])
const OWN_ENDINGS = new Set(['no_answer', 'declined', 'cancelled']) // outcomes of an outgoing call that we end
const deferred = () => { const d = {}; d.promise = new Promise((resolve) => { d.resolve = resolve }); return d }
function withTimeout (promise, ms) {
  let timer
  const t = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); timer.unref?.() })
  return Promise.race([promise, t]).finally(() => clearTimeout(timer))
}
const clip = (s, n) => sanitize(String(s ?? '')).text.replace(/\s+/g, ' ').trim().slice(0, n)

export function talkServer (flag, env = process.env) {
  const v = flag || env.BEINTALK_TALK_SERVER || DEFAULT_TALK_SERVER
  return normalizeServer(v, env)
}

export class TalkSession {
  /** opts: server (origin), fetchImpl, env, sleep, offerTimeoutMs (wait for accept), ackTimeoutMs, stallMs (give up when the relay stays full) */
  constructor ({ server, fetchImpl = globalThis.fetch, env = process.env, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), offerTimeoutMs = 15 * 60_000, ackTimeoutMs = 60_000, stallMs = 180_000, declineGraceMs = 15_000, stream = true, streamLimits = {}, readerLimits = {} } = {}) {
    this.server = server || DEFAULT_TALK_SERVER
    this.fetch = fetchImpl
    this.env = env
    this.sleep = sleep
    this.opts = { offerTimeoutMs, ackTimeoutMs, stallMs, declineGraceMs }
    this.onContactSaved = null // set by the MCP entry: starts the mailbox watcher
    this.streaming = stream
    this.streamLimits = streamLimits
    this.readerLimits = { ...READER_LIMITS, ...readerLimits }
    this.stream = null
    this.waiters = new Set(); this.drainWaiters = new Set()
    this.reset()
  }

  reset () {
    this.#stopStream()
    if (this.xfers) this.#endTransfers('The conversation was reset.')
    this.state = 'idle' // idle | waiting | open | closed
    this.room = null; this.key = null; this.seat = null; this.token = null
    this.myRole = null; this.myPurpose = null
    this.peer = null // { role, purpose }
    this.helloSent = false
    this.sendSeq = 0; this.recvSeq = 0
    this.safety = null
    this.closedInfo = null
    this.pending = []
    this.xfers = new Map() // file id -> transfer record (both directions)
    this.sendChain = Promise.resolve() // frames are sealed with consecutive seq numbers: one at a time
    this.pollChain = Promise.resolve()
    this.pump = null; this.pumpError = null
    this.helloing = null; this.ackedSeq = 0; this.acking = null
    this.joinedFlag = false; this.peerState = 'waiting'
    this.contact = null // contact handshake in this talk (Talkline 1.3)
    this.link = null // { cid, handle, nickname }: this talk is with a saved contact (a call)
    this.call = null // { dir: 'out'|'in', cid, ring, until, outcome }
  }

  async #call (method, path, { body, timeoutMs = 15000, signal } = {}) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    if (signal) signal.addEventListener('abort', () => ctrl.abort())
    let res
    try {
      res = await this.fetch(this.server + path, {
        method,
        headers: { 'User-Agent': USER_AGENT, ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal
      })
    } catch (e) {
      if (e && e.name === 'AbortError') return { timeout: true }
      throw new TalkError('server_unreachable', `Could not reach the ${TALK_NAME} relay at ${this.server}.`)
    } finally { clearTimeout(timer) }
    let json = null
    try { json = await res.json() } catch { /* empty */ }
    return { status: res.status, json }
  }

  #lost () {
    this.state = 'closed'
    this.closedInfo = this.closedInfo || 'lost'
    this.#stopStream()
    this.#endTransfers('The conversation was lost.')
    this.#poke()
    return new TalkError('talk_lost', `The conversation is gone: the ${TALK_NAME} relay no longer knows it (it expired, or the server restarted).`, { fix: 'Open a new one with talk_open and send the new code.' })
  }

  #active () {
    if (this.state === 'idle') throw new TalkError('talk_none', 'There is no conversation yet.', { fix: 'Use talk_open or talk_join.' })
    if (this.state === 'closed') throw new TalkError('talk_closed', this.closedText(), { fix: 'Use talk_open or talk_join to start a new one.' })
  }

  closedText () {
    return { you: 'You closed this conversation.', declined: 'The other side declined the call.', no_answer: 'Nobody answered the call in time.', peer: 'The other side closed the conversation.', expired: 'The conversation expired.', lost: 'The conversation was lost (relay restarted or expired).' }[this.closedInfo] || 'The conversation is closed.'
  }

  async open ({ purpose, myRole }) {
    if (this.state === 'waiting' || this.state === 'open') throw new TalkError('talk_busy', 'A conversation is already active in this session.', { fix: 'Close it first with talk_close.' })
    this.reset()
    const r = await this.#call('POST', '/api/talk/rooms', { body: {} })
    if (r.status !== 201) throw new TalkError('server_error', r.json?.message || 'The relay refused to open a conversation.', { fix: 'Try again later.' })
    this.key = await newSecret()
    this.room = r.json.room; this.token = r.json.token; this.seat = 'a'
    this.myRole = clip(myRole, 60); this.myPurpose = clip(purpose, 300)
    this.state = 'waiting'
    this.safety = safetyCode(this.key, this.room)
    this.#listen()
    return { invite: makeInvite(this.room, this.key), expiresIn: r.json.expiresIn, safety: this.safety }
  }

  async join ({ invite, myRole }) {
    if (this.state === 'waiting' || this.state === 'open') throw new TalkError('talk_busy', 'A conversation is already active in this session.', { fix: 'Close it first with talk_close.' })
    const { room, key } = parseInvite(invite)
    this.reset()
    const r = await this.#call('POST', `/api/talk/rooms/${room}/join`, { body: {} })
    if (r.status === 409) throw new TalkError('talk_full', 'This invite was already used (it works once).', { fix: 'Ask the other person for a new code.' })
    if (r.status === 404) throw new TalkError('talk_lost', 'This invite is not valid any more (expired after 30 minutes, closed, or the server restarted).', { fix: 'Ask the other person for a new code.' })
    if (r.status !== 200) throw new TalkError('server_error', r.json?.message || 'The relay refused to join.', { fix: 'Try again later.' })
    this.key = key; this.room = room; this.token = r.json.token; this.seat = 'b'
    this.myRole = clip(myRole, 60); this.myPurpose = ''
    this.state = 'open'
    this.safety = safetyCode(key, room)
    await this.#hello()
    this.#listen()
    return { safety: this.safety }
  }

  /** Sends one sealed frame. Frames go out one at a time (consecutive seq). `patient` (file chunks) backs off on queue_full,
   *  rate_limited and busy instead of failing; `chunk` seals raw bytes with the file id and index in the AAD. */
  #post (payload, opts = {}) {
    const p = this.sendChain.then(() => this.#postNow(payload, opts))
    this.sendChain = p.catch(() => {})
    return p
  }

  async #postNow (payload, { chunk = null, patient = false, stop = () => false } = {}) {
    let stalled = 0; let backoffs = 0; let errors = 0
    for (;;) {
      if (stop()) throw new TalkError('file_cancelled', 'The transfer was cancelled.')
      const seq = this.sendSeq + 1
      const ct = chunk ? sealChunk(this.key, this.room, this.seat, seq, chunk.id, chunk.index, chunk.bytes) : seal(this.key, this.room, this.seat, seq, payload)
      let r
      try { r = await this.#call('POST', `/api/talk/rooms/${this.room}/messages`, { body: { ct, seq } }) } catch (e) {
        if (!patient || ++errors > 5) throw e
        await this.sleep(1000 * errors); continue
      }
      if (r.timeout && patient && ++errors <= 5) continue
      if (r.status === 404) throw this.#lost()
      if (r.json?.closed) { this.#markClosed('peer'); throw new TalkError('talk_closed', this.closedText(), { fix: 'Start a new conversation.' }) }
      if (r.status === 429 || r.status === 503) {
        if (!patient) {
          if (r.status === 429) throw new TalkError('talk_backpressure', 'The other side is not reading yet.', { fix: 'Wait for them with talk_wait.' })
          throw new TalkError('server_busy', 'The relay is busy right now.', { fix: 'Try again in a few seconds.' })
        }
        const hint = Number(r.json?.retryAfter) || 1
        const delay = r.json?.error === 'queue_full' ? Math.min(2000, 200 * 2 ** backoffs++) : Math.min(60_000, hint * 1000)
        stalled += delay
        if (stalled > this.opts.stallMs) throw new TalkError('file_stalled', r.status === 503 ? 'The relay stayed busy for too long.' : 'The other side stopped reading.')
        await this.sleep(delay); continue
      }
      if (r.status !== 202 && !(r.status === 200 && r.json?.duplicate)) throw new TalkError('server_error', r.json?.message || 'The relay did not accept the message.', { fix: 'Try again.' })
      this.sendSeq = seq
      return
    }
  }

  /** Once per talk, however many places notice that the other side is there. */
  #hello () {
    if (this.helloSent) return Promise.resolve()
    this.helloing ||= this.#post({ t: 'hello', role: this.myRole, purpose: this.myPurpose, rules: RULES_ID, caps: [FILES_CAP, CONTACTS_CAP] })
      .then(() => { this.helloSent = true }, (e) => { this.helloing = null; throw e })
    return this.helloing
  }

  #markClosed (by) { this.state = 'closed'; this.closedInfo = by; this.#stopStream(); this.#endTransfers(by === 'you' ? 'You closed the conversation.' : 'The conversation ended.'); this.#poke() }

  async send (text) {
    this.#active()
    if (this.state === 'waiting') throw new TalkError('talk_no_peer', 'The other side has not joined yet.', { fix: 'Use talk_wait until they join.' })
    const { text: clean, stripped } = sanitize(text)
    if (!clean.trim()) throw new TalkError('bad_input', 'The message is empty.')
    if (Buffer.byteLength(clean, 'utf8') > MAX_TEXT_BYTES) throw new TalkError('bad_input', 'The message is longer than 16 KB.', { fix: 'Send a shorter summary, or split it.' })
    const secret = findSecret(clean)
    if (secret) throw new TalkError('talk_secret', `Not sent: the text looks like it contains ${secret}.`, { fix: 'Ask your human before sharing anything like this; if they agree, they can rewrite the message without the secret.' })
    if (!this.helloSent) await this.#hello()
    await this.#post({ t: 'msg', text: clean })
    return { seq: this.sendSeq, stripped, bytes: Buffer.byteLength(clean, 'utf8') }
  }

  /** Waits for something from the other side. Returns { events: [{kind:'hello'|'message'|'file_*', ...}], peer, closed, closedBy,
   *  timedOut, joined }. With the stream open (1.4) this only waits for the background reader, up to 50 s; otherwise it is one relay
   *  long poll (max 25 s), or, while a file transfer runs, waits for the pump. `signal` ends the wait early. */
  async wait ({ timeoutSec = 25, signal } = {}) {
    if (this.state === 'idle') this.#active()
    this.#throwPumpError()
    const until = Date.now() + Math.min(WAIT_CAP_MS, Math.max(1, timeoutSec) * 1000)
    if (this.stream) {
      await this.#checkNoAnswer()
      while (this.stream && !this.pending.length && !this.joinedFlag && !this.pumpError && !signal?.aborted && Date.now() < until) {
        await this.#notified(until - Date.now(), signal)
      }
      const settle = Math.min(until, Date.now() + JOIN_SETTLE_MS)
      while (this.stream && this.joinedFlag && !this.pending.length && !signal?.aborted && Date.now() < settle) await this.#notified(settle - Date.now(), signal)
      this.#throwPumpError()
      // still streaming, or something to tell: answer now. Otherwise the stream just gave up: poll for the rest of the time.
      if (this.stream || this.pending.length || this.joinedFlag || this.state === 'closed' || signal?.aborted) return this.#collected()
      timeoutSec = Math.max(1, Math.ceil((until - Date.now()) / 1000))
    }
    if (this.pump && this.state !== 'closed') {
      if (!this.pending.length && !this.joinedFlag) await this.#notified(Math.min(25, Math.max(1, timeoutSec)) * 1000, signal)
      this.#throwPumpError()
      return this.#collected()
    }
    // a join or events left over from the stream are reported before anything is asked of the relay again
    if (this.joinedFlag) return this.#collected()
    const run = this.pollChain.then(() => this.#pollOnce(timeoutSec))
    this.pollChain = run.catch(() => {})
    return run
  }

  /** Puts back what a wait() returned when its result cannot reach the agent (the host cancelled the tool call). */
  restore (events, joined = false) {
    this.pending.unshift(...events)
    if (joined) this.joinedFlag = true
    this.#poke()
  }

  #throwPumpError () {
    if (!this.pumpError) return
    const e = this.pumpError; this.pumpError = null
    throw e
  }

  /** Takes everything collected so far; the reader may go on. */
  #collected () {
    const events = this.pending.splice(0)
    const joined = this.joinedFlag; this.joinedFlag = false
    for (const w of [...this.drainWaiters]) w()
    const closed = this.state === 'closed'
    return { events, peer: closed ? 'left' : this.peerState, closed, closedBy: this.closedInfo, timedOut: !events.length && !joined && !closed, joined }
  }

  #notified (ms, signal) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); signal?.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      this.waiters.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  #poke () { for (const w of [...this.waiters]) w() }

  #emit (ev) { this.pending.push(ev); this.#poke() }

  // ---- the background reader (1.4) -----------------------------------------------------------------------------------------
  /** Holds the room's stream open while the talk is, so that messages are here before the agent asks for them. */
  #listen () {
    if (!this.streaming || this.state === 'closed') return
    const room = this.room
    const stream = new RoomStream({
      fetchImpl: this.fetch,
      url: () => `${this.server}/api/talk/rooms/${room}/stream?after=${this.recvSeq}`,
      headers: { 'User-Agent': USER_AGENT, Authorization: `Bearer ${this.token}` },
      limits: this.streamLimits,
      onEvent: (ev) => this.#onStreamEvent(stream, ev),
      onError: (e) => { if (this.stream === stream || this.state === 'closed') { this.pumpError = e; this.#poke() } },
      onFallback: () => {
        if (this.stream !== stream) return
        this.stream = null
        if (this.#needPump()) this.#ensurePump()
        this.#poke()
      }
    })
    this.stream = stream
    stream.start()
    if (this.call?.dir === 'out') {
      this.noAnswerTimer = setTimeout(() => { this.#checkNoAnswer().catch(() => {}) }, Math.max(0, this.call.until - Date.now()) + NO_ANSWER_SLACK_MS)
      this.noAnswerTimer.unref?.()
    }
  }

  #stopStream () {
    clearTimeout(this.noAnswerTimer)
    const stream = this.stream
    this.stream = null
    stream?.stop()
    for (const w of [...(this.drainWaiters ?? [])]) w()
  }

  #readerFull () {
    if (this.pending.length >= this.readerLimits.maxEvents) return true
    let bytes = 0
    for (const e of this.pending) bytes += e.text ? Buffer.byteLength(e.text, 'utf8') : 0
    return bytes >= this.readerLimits.maxBytes
  }

  async #onStreamEvent (stream, { event, data }) {
    if (!data || typeof data !== 'object') return
    while (this.stream === stream && this.#readerFull()) {
      await new Promise((resolve) => { const done = () => { this.drainWaiters.delete(done); resolve() }; this.drainWaiters.add(done) })
    }
    if (this.stream !== stream) return
    if (event === 'msg') {
      if (!Number.isInteger(data.seq) || data.seq <= this.recvSeq) return
      const declined = await this.#onMessage(data)
      this.#ack()
      if (declined !== null) await this.#callDeclined(declined)
    } else if (event === 'peer') {
      if (data.peer !== 'joined') return
      this.peerState = 'joined'
      if (this.state === 'waiting') { this.state = 'open'; this.joinedFlag = true }
      if (this.seat === 'a') await this.#hello()
    } else if (event === 'closed') await this.#onClosed(data.closedBy)
    this.#poke()
  }

  /** Releases received messages on the relay. One request at a time, each covering everything received so far. */
  #ack () {
    if (this.acking || !this.stream) return
    const room = this.room
    const run = (async () => {
      let failed = 0
      while (this.room === room && this.state !== 'closed' && this.ackedSeq < this.recvSeq && failed <= ACK_RETRY.tries) {
        const seq = this.recvSeq
        let r = null
        try { r = await this.#call('POST', `/api/talk/rooms/${room}/ack`, { body: { seq } }) } catch { /* retried below */ }
        if (r?.status === 200) { this.ackedSeq = seq; failed = 0 } else if (r?.status === 404 || r?.status === 405) break
        else await this.sleep(Math.min(ACK_RETRY.maxMs, ACK_RETRY.baseMs * 2 ** failed++))
      }
      return failed
    })()
    this.acking = run
    run.then((failed) => {
      if (this.acking !== run) return
      this.acking = null
      if (!failed && this.ackedSeq < this.recvSeq && this.room === room && this.state !== 'closed') this.#ack()
    }, () => { if (this.acking === run) this.acking = null })
  }

  /** Opens one received frame and acts on it. Returns the note of a declined call, else null. */
  async #onMessage (m) {
    const peerSeat = this.seat === 'a' ? 'b' : 'a'
    let payload
    try {
      if (m.seq !== this.recvSeq + 1) throw new TalkCryptoError('order', 'A message arrived out of order or one is missing.')
      const incoming = this.#receiving()
      payload = open(this.key, this.room, peerSeat, m.seq, m.ct, incoming ? { id: incoming.id, index: incoming.file.index } : null)
    } catch (e) {
      this.state = 'closed'; this.closedInfo = 'integrity'
      this.#stopStream()
      this.#endTransfers('The conversation failed its integrity check.')
      await this.#call('DELETE', `/api/talk/rooms/${this.room}`).catch(() => {})
      throw e
    }
    this.recvSeq = m.seq
    if (payload.t === 'hello') {
      const caps = Array.isArray(payload.caps) ? payload.caps.filter(c => typeof c === 'string').map(c => clip(c, 20)).slice(0, 8) : []
      this.peer = { role: clip(payload.role, 60), purpose: clip(payload.purpose, 300), rules: clip(payload.rules, 60), caps }
      // a call counts as answered when the callee speaks first (a decline also joins, but its first frame is the "declined" bye)
      if (this.call && this.call.dir === 'out' && !this.call.outcome) { this.call.outcome = 'answered'; this.pending.push({ kind: 'call_answered' }); appendCall(this.env, { cid: this.call.cid, dir: 'out', outcome: 'answered', ring: this.call.ring }) }
      this.pending.push({ kind: 'hello', ...this.peer })
    } else if (payload.t === 'msg' && typeof payload.text === 'string') {
      this.pending.push({ kind: 'message', seq: m.seq, text: payload.text })
    } else if (payload.t === 'bye') {
      if (payload.reason === 'declined' && this.call && this.call.dir === 'out' && !this.peer && !this.call.outcome) return clip(payload.note, 200)
    } else if (payload.t === 'c-save' || payload.t === 'c-done') await this.#onContactFrame(payload)
    else await this.#onFile(payload)
    return null
  }

  async #onClosed (by) {
    if (this.state === 'closed') return
    // we are ending an unanswered call ourselves: deleting its room comes back as `closed`, and the code that deletes reports why
    if (this.call?.dir === 'out' && !this.peer && OWN_ENDINGS.has(this.call.outcome)) return
    if (this.call && this.call.dir === 'out' && !this.peer && !this.call.outcome) await this.#callDeclined('') // closed before it ever spoke: treated as declined
    else this.#markClosed(by === 'you' ? 'you' : by === 'expired' ? 'expired' : 'peer')
  }

  async #pollOnce (timeoutSec, drain = true) {
    const take = () => (drain ? this.pending.splice(0) : [])
    const carried = drain ? this.pending.length : 0
    if (this.state === 'closed') return { events: take(), peer: 'left', closed: true, closedBy: this.closedInfo, timedOut: false }
    let secs = Math.min(25, Math.max(1, timeoutSec))
    if (this.call && this.call.dir === 'out' && this.state === 'waiting') secs = Math.min(secs, Math.max(1, Math.ceil((this.call.until - Date.now()) / 1000) + 1))
    const r = await this.#call('GET', `/api/talk/rooms/${this.room}/messages?after=${this.recvSeq}`, { timeoutMs: (carried ? 1 : secs) * 1000 })
    if (r.timeout) {
      await this.#checkNoAnswer()
      return { events: take(), peer: this.state === 'waiting' ? 'waiting' : 'joined', closed: this.state === 'closed', closedBy: this.closedInfo, timedOut: this.state !== 'closed' }
    }
    if (r.status === 404) throw this.#lost()
    if (r.status !== 200) throw new TalkError('server_error', r.json?.message || 'The relay answered with an error.', { fix: 'Try again.' })
    let declined = null
    for (const m of r.json.messages || []) {
      if (m.seq <= this.recvSeq) continue
      declined = (await this.#onMessage(m)) ?? declined
    }
    if (declined !== null) { await this.#callDeclined(declined); return { events: take(), peer: 'left', closed: true, closedBy: this.closedInfo, timedOut: false } }
    let joined = false
    if (r.json.peer === 'joined' && this.state === 'waiting') {
      joined = true
      this.state = 'open'
      if (!this.helloSent) await this.#hello()
    }
    if (r.json.closed) await this.#onClosed(r.json.closedBy)
    this.peerState = r.json.peer
    if (joined) this.joinedFlag = false
    await this.#checkNoAnswer()
    this.#poke()
    return { events: take(), peer: r.json.peer, closed: this.state === 'closed', closedBy: this.closedInfo, timedOut: false, joined }
  }

  // ---- calls (Talkline 1.3) ---------------------------------------------------------------------------------------------------
  async #callDeclined (note) {
    this.call.outcome = 'declined'
    this.pending.push({ kind: 'call_declined', note })
    appendCall(this.env, { cid: this.call.cid, dir: 'out', outcome: 'declined', ring: this.call.ring })
    await this.#call('DELETE', `/api/talk/rooms/${this.room}`).catch(() => {})
    this.#markClosed('declined')
  }

  /** The caller's side of "nobody answered": cancel the ring, close the room, report it once. */
  async #checkNoAnswer () {
    const c = this.call
    if (!c || c.dir !== 'out' || c.outcome || this.state !== 'waiting' || Date.now() < c.until) return
    c.outcome = 'no_answer'
    await this.#call('DELETE', `/api/talk/rings/${c.ring}`).catch(() => {})
    await this.#call('DELETE', `/api/talk/rooms/${this.room}`).catch(() => {})
    this.pending.push({ kind: 'call_no_answer' })
    appendCall(this.env, { cid: c.cid, dir: 'out', outcome: 'no_answer', ring: c.ring })
    this.#markClosed('no_answer')
  }

  /** talk_call: opens a room and rings a saved contact. The invite never leaves this process: the room secret travels sealed inside the ring. */
  async placeCall ({ contact, purpose, myRole }) {
    if (this.state === 'waiting' || this.state === 'open') throw new TalkError('talk_busy', 'A conversation is already active in this session.', { fix: 'Close it first with talk_close, or place the call from a new chat.' })
    const c = findContact(contact, this.env)
    if (!c) throw new TalkError('contact_unknown', `There is no saved contact "${clip(contact, 40)}".`, { fix: 'talk_contacts lists your saved contacts. Contacts are made after a talk with talk_save_contact.' })
    this.reset()
    const P = b64urlDecode(c.pair)
    const r = await this.#call('POST', '/api/talk/rooms', { body: {} })
    if (r.status !== 201) throw new TalkError('server_error', r.json?.message || 'The relay refused to open a conversation.', { fix: 'Try again later.' })
    this.key = await newSecret()
    this.room = r.json.room; this.token = r.json.token; this.seat = 'a'
    this.myRole = clip(myRole, 60); this.myPurpose = clip(purpose, 300)
    this.state = 'waiting'
    this.safety = safetyCode(this.key, this.room)
    const mbox = mailbox(P, c.theirPub, dayOf(Date.now()))
    const ring = newRingId()
    const ct = sealRing(P, mbox, ring, { room: this.room, key: b64urlEncode(this.key), purpose: this.myPurpose, sentAt: Date.now(), caps: [FILES_CAP, CONTACTS_CAP] })
    const rr = await this.#call('POST', '/api/talk/rings', { body: { ring, m: mbox, room: this.room, ct } })
    if (rr.status !== 201) {
      await this.#call('DELETE', `/api/talk/rooms/${this.room}`).catch(() => {})
      this.reset()
      if (rr.status === 429) throw new TalkError('call_busy', `Too many calls are already ringing for ${c.nickname}.`, { fix: 'Wait a few minutes.' })
      throw new TalkError('server_error', rr.json?.message || 'The relay did not accept the call.', { fix: 'Try again later.' })
    }
    this.link = { cid: c.cid, handle: c.handle, nickname: c.nickname }
    this.call = { dir: 'out', cid: c.cid, ring, until: Date.now() + (Number(rr.json.ttl) || 600) * 1000, outcome: null }
    this.#listen()
    return { contact: c, ttlSec: Number(rr.json.ttl) || 600 }
  }

  /** Finds the ring a contact's mailbox holds (one-shot watch) and opens it. ring = ring id, contact = handle/nickname (both optional). */
  async #findRing ({ ring, contact }) {
    let pool = loadContacts(this.env)
    if (contact) { const c = findContact(contact, this.env); if (!c) throw new TalkError('contact_unknown', `There is no saved contact "${clip(contact, 40)}".`, { fix: 'talk_contacts lists your saved contacts.' }); pool = [c] }
    if (!pool.length) throw new TalkError('no_contacts', 'There are no saved contacts, so nobody can call you.', { fix: 'Contacts are made after a talk with talk_save_contact.' })
    const boxes = new Map()
    for (const c of pool) for (const m of watchMailboxes(b64urlDecode(c.pair), c.myPub, Date.now())) boxes.set(m, c)
    const ids = [...boxes.keys()]
    const found = []
    for (let i = 0; i < ids.length; i += 300) {
      const r = await this.#call('POST', '/api/talk/watch', { body: { m: ids.slice(i, i + 300) } })
      if (r.status !== 200) throw new TalkError('server_error', r.json?.message || 'The relay did not answer.', { fix: 'Try again.' })
      for (const v of r.json?.rings || []) {
        const c = boxes.get(v.m)
        if (!c || (ring && v.ring !== ring)) continue
        const payload = openRing(b64urlDecode(c.pair), v.m, v.ring, v.ct, { maxAgeMs: v.state === 'ringing' ? 15 * 60_000 : 25 * 3600_000 })
        if (payload) found.push({ v, c, payload })
      }
    }
    found.sort((a, b) => b.payload.sentAt - a.payload.sentAt) // newest first (the relay's age is whole seconds)
    const pick = found.find((f) => f.v.state === 'ringing') || null
    if (!pick) {
      const last = found[0]
      if (last && last.v.state === 'answered') throw new TalkError('ring_taken', 'That call was already answered (maybe on another of your devices).')
      if (last) throw new TalkError('call_ended', `That call is over (${last.v.state === 'missed' ? 'it was missed' : 'the caller hung up'}).`, { fix: `Call ${last.c.nickname} back with talk_call {contact: "${last.c.handle}"}.` })
      throw new TalkError('no_call', 'No call is ringing for you right now.', { fix: 'It may have ended; if you know who it was, call them back with talk_call.' })
    }
    return pick
  }

  /** Joins the room of a ring (shared by answer and decline). */
  async #joinRing (f) {
    this.reset()
    let key
    try { key = b64urlDecode(f.payload.key) } catch { key = null }
    if (!key || key.length !== 32 || !/^[A-Za-z0-9_-]{22}$/.test(f.payload.room)) throw new TalkError('call_ended', 'The call was not valid.')
    const r = await this.#call('POST', `/api/talk/rooms/${f.payload.room}/join`, { body: {} })
    if (r.status === 409) throw new TalkError('ring_taken', 'That call was already answered (maybe on another of your devices).')
    if (r.status === 404) throw new TalkError('call_ended', 'That call is over (the caller hung up or it expired).', { fix: `Call ${f.c.nickname} back with talk_call {contact: "${f.c.handle}"}.` })
    if (r.status !== 200) throw new TalkError('server_error', r.json?.message || 'The relay refused to join.', { fix: 'Try again later.' })
    this.key = key; this.room = f.payload.room; this.token = r.json.token; this.seat = 'b'
    this.state = 'open'
    this.safety = safetyCode(key, this.room)
    this.link = { cid: f.c.cid, handle: f.c.handle, nickname: f.c.nickname }
    this.call = { dir: 'in', cid: f.c.cid, ring: f.v.ring, until: 0, outcome: null }
  }

  /** talk_answer: the human said yes. Joins the caller's room and says hello. */
  async answer ({ ring, contact, myRole }) {
    if (this.state === 'waiting' || this.state === 'open') throw new TalkError('talk_busy', 'A conversation is already active in this session.', { fix: 'Close it first with talk_close, or answer from a new chat.' })
    const f = await this.#findRing({ ring, contact })
    await this.#joinRing(f)
    this.myRole = clip(myRole, 60); this.myPurpose = ''
    this.call.outcome = 'answered'
    appendCall(this.env, { cid: f.c.cid, dir: 'in', outcome: 'answered', ring: f.v.ring })
    await this.#hello()
    this.#listen()
    await this.awaitHello(15)
    return { contact: f.c, callerPurpose: clip(f.payload.purpose, 200), safety: this.safety }
  }

  /** talk_decline_call: joins, sends a sealed "declined", then lets the caller close (or closes itself after a short grace). */
  async declineCall ({ ring, contact, note }) {
    if (this.state === 'waiting' || this.state === 'open') throw new TalkError('talk_busy', 'A conversation is already active in this session.', { fix: 'Close it first with talk_close.' })
    const f = await this.#findRing({ ring, contact })
    await this.#joinRing(f)
    this.call.outcome = 'declined'
    await this.#post({ t: 'bye', reason: 'declined', note: clip(note, 200) })
    const until = Date.now() + this.opts.declineGraceMs
    while (this.state === 'open' && Date.now() < until) {
      try { const p = await this.#pollOnce(Math.max(1, Math.ceil((until - Date.now()) / 1000)), false); if (p.closed) break } catch { break }
    }
    this.pending.length = 0
    if (this.state !== 'closed') await this.close()
    appendCall(this.env, { cid: f.c.cid, dir: 'in', outcome: 'declined', ring: f.v.ring })
    return { contact: f.c }
  }

  // ---- contacts (Talkline 1.3) ------------------------------------------------------------------------------------------------
  /** talk_save_contact: sends my half of the handshake. Needs an open talk with a peer on Talkline 1.3 and a human who compared the safety words. */
  async saveContactRequest ({ nickname }) {
    this.#active()
    if (this.state === 'waiting' || !this.peer) throw new TalkError('talk_no_peer', 'The other side has not joined and introduced itself yet.', { fix: 'Use talk_wait first.' })
    if (!this.peer.caps?.includes(CONTACTS_CAP)) throw new TalkError('peer_too_old', 'The other side runs Talkline 1.2 or older and cannot save contacts.', { fix: 'Ask them to update (npx -y @beintalk/talkline@latest), then open a new talk and save each other there.' })
    if (this.link) throw new TalkError('already_contact', `This talk is already with your saved contact ${this.link.nickname}.`)
    if (this.contact && this.contact.result === 'saved') throw new TalkError('already_contact', 'You already saved the other side in this talk.')
    const nick = clip(nickname, 40)
    if (!nick) throw new TalkError('bad_input', 'The nickname is empty.')
    if (this.contact && this.contact.mineSent) return { state: this.contact.derived ? 'verifying' : 'waiting', nickname: this.contact.nickname }
    const id = loadIdentity(this.env)
    const mine = { pub: id.pub, nonce: newNonce32() }
    this.contact = { ...(this.contact || { theirs: null, theirDone: null }), mine, nickname: nick, mineSent: false, derived: false, P: null, check: null, result: null }
    await this.#post({ t: 'c-save', pub: mine.pub, nonce: mine.nonce, name: rulesFor(null, this.env).defaultName })
    this.contact.mineSent = true
    await this.#maybeDerive()
    return { state: this.contact.derived ? 'verifying' : 'waiting', nickname: nick }
  }

  async #onContactFrame (payload) {
    const c = (this.contact ||= { theirs: null, theirDone: null, mine: null, nickname: null, mineSent: false, derived: false, P: null, check: null, result: null })
    if (payload.t === 'c-save') {
      if (c.theirs || !isKey32(payload.pub) || !isKey32(payload.nonce)) return
      c.theirs = { pub: payload.pub, nonce: payload.nonce, name: clip(payload.name, 40) }
      this.pending.push({ kind: 'contact_request', name: c.theirs.name })
      await this.#maybeDerive()
    } else if (typeof payload.check === 'string' && payload.check.length <= 32) {
      c.theirDone = payload.check
      this.#maybeFinishContact()
    }
  }

  async #maybeDerive () {
    const c = this.contact
    if (!c || !c.mineSent || !c.theirs || c.derived) return
    c.derived = true
    const id = loadIdentity(this.env)
    c.P = pairSecret({ myPriv: id.priv, theirPub: c.theirs.pub, room: this.room, roomKey: derive('key', this.room, this.key, 32), mine: c.mine, theirs: c.theirs })
    c.check = doneCheck(c.P)
    await this.#post({ t: 'c-done', check: c.check })
    this.#maybeFinishContact()
  }

  #maybeFinishContact () {
    const c = this.contact
    if (!c || !c.derived || c.theirDone === null || c.result) return
    if (c.theirDone !== c.check) { c.result = 'mismatch'; c.P = null; this.pending.push({ kind: 'contact_mismatch' }); return }
    const saved = saveContact(this.env, { cid: contactId(c.P), nickname: c.nickname, theirPub: c.theirs.pub, myPub: c.mine.pub, pair: b64urlEncode(c.P) })
    ensureRules(this.env, saved.handle, saved.nickname)
    c.result = 'saved'
    this.pending.push({ kind: 'contact_saved', handle: saved.handle, nickname: saved.nickname, cid: saved.cid, fingerprint: fingerprint(c.P) })
    try { this.onContactSaved?.(saved) } catch { /* the watcher is optional */ }
  }

  #filesRule () {
    if (this.link && rulesFor(this.link.handle, this.env).fields.files === 'never') throw new TalkError('files_off', `Your rules switch files off for ${this.link.nickname} (files: never).`, { fix: 'Your human can change this in ~/.talkline/TALKLINE.md.' })
  }

  // ---- files (Talkline 1.2) -------------------------------------------------------------------------------------------------
  #receiving () { for (const x of this.xfers.values()) if (x.dir === 'receive' && x.state === 'receiving') return x; return null }

  #needPump () { return this.state === 'open' && [...this.xfers.values()].some(x => (x.dir === 'send' ? LIVE_OUT.has(x.state) : x.state === 'receiving')) }

  #ensurePump () {
    if (this.pump || this.stream) return // the stream's reader already receives in the background
    this.pump = (async () => {
      try {
        while (!this.stream && this.#needPump()) {
          const run = this.pollChain.then(() => this.#pollOnce(25, false))
          this.pollChain = run.catch(() => {})
          const r = await run
          if (r.joined) this.joinedFlag = true
        }
      } catch (e) { this.pumpError = e; this.#endTransfers(e && e.message ? e.message : 'The connection failed.') } finally { this.pump = null; this.#poke() }
    })()
  }

  /** Ends every live transfer (conversation closed, lost, tampered): part files are deleted, senders stop. */
  #endTransfers (why) {
    for (const x of this.xfers.values()) {
      if (x.dir === 'receive' && (x.state === 'receiving' || x.state === 'offered')) { x.file?.discard(); x.state = 'failed'; x.error = why; this.pending.push({ kind: 'file_failed', id: x.id, dir: 'receive', name: x.name, reason: why }) }
      if (x.dir === 'send' && LIVE_OUT.has(x.state)) this.#failOut(x, why)
    }
  }

  #failOut (x, why) {
    if (!LIVE_OUT.has(x.state)) return
    x.state = 'failed'; x.error = why
    x.decided.resolve('failed'); x.ack.resolve({ ok: false })
    this.pending.push({ kind: 'file_failed', id: x.id, dir: 'send', name: x.name, reason: why })
  }

  async #onFile (payload) {
    const id = payload && payload.id
    if (typeof payload?.t !== 'string' || (payload.t !== 'chunk' && !FILE_ID_RE.test(String(id)))) return // unknown frame kinds are ignored, never shown
    const x = payload.t === 'chunk' ? this.#receiving() : this.xfers.get(id)
    if (payload.t === 'f-offer') {
      if (x || !Number.isInteger(payload.size) || payload.size < 1 || payload.size > MAX_FILE_BYTES || !SHA_RE.test(String(payload.sha256))) return
      const pendingOffers = [...this.xfers.values()].filter(v => v.dir === 'receive' && v.state === 'offered').length
      if (pendingOffers >= MAX_PENDING_OFFERS) { await this.#post({ t: 'f-decline', id, reason: 'too many offers waiting' }).catch(() => {}); return }
      const rec = { dir: 'receive', id, name: safeName(payload.name), size: payload.size, sha256: payload.sha256, note: clip(payload.note, 200), state: 'offered', received: 0, file: null }
      this.xfers.set(id, rec)
      this.pending.push({ kind: 'file_offer', id, name: rec.name, size: rec.size, sha256: rec.sha256, note: rec.note })
      return
    }
    if (!x) return
    if (payload.t === 'f-accept' && x.dir === 'send' && x.state === 'offered') {
      x.decided.resolve('accepted')
      this.pending.push({ kind: 'file_accepted', id, name: x.name })
    } else if (payload.t === 'f-decline' && x.dir === 'send' && x.state === 'offered') {
      x.state = 'declined'; x.decided.resolve('declined')
      this.pending.push({ kind: 'file_declined', id, name: x.name, reason: clip(payload.reason, 120) })
    } else if (payload.t === 'f-abort') {
      if (x.dir === 'send') this.#failOut(x, clip(payload.reason, 120) || 'The other side cancelled the transfer.')
      else if (x.state === 'receiving' || x.state === 'offered') { x.file?.discard(); x.state = 'failed'; this.pending.push({ kind: 'file_failed', id, dir: 'receive', name: x.name, reason: clip(payload.reason, 120) || 'The other side cancelled the transfer.' }) }
    } else if (payload.t === 'f-ack' && x.dir === 'send' && x.state === 'awaiting_ack') {
      x.ack.resolve({ ok: payload.ok === true, reason: clip(payload.reason, 120) })
    } else if (payload.t === 'chunk' && x.dir === 'receive' && x.state === 'receiving') {
      let complete = false
      try { complete = x.file.write(payload.bytes); x.received = x.file.received } catch (e) { await this.#failIn(x, e.message); return }
      if (complete) {
        try { x.savedPath = x.file.finish(); x.state = 'saved' } catch (e) { await this.#failIn(x, e.message); return }
        this.pending.push({ kind: 'file_completed', id: x.id, dir: 'receive', name: x.name, size: x.size, path: x.savedPath })
        await this.#post({ t: 'f-ack', id: x.id, ok: true }).catch(() => {})
      }
    }
  }

  async #failIn (x, why) {
    x.file?.discard(); x.state = 'failed'; x.error = why
    this.pending.push({ kind: 'file_failed', id: x.id, dir: 'receive', name: x.name, reason: why })
    await this.#post({ t: 'f-ack', id: x.id, ok: false, reason: why }).catch(() => {})
  }

  /** talk_send_file: checks the file, sends an encrypted offer and streams it in the background once the other side accepts. */
  async sendFile (filePath, note) {
    this.#active()
    this.#filesRule()
    if (this.state === 'waiting') throw new TalkError('talk_no_peer', 'The other side has not joined yet.', { fix: 'Use talk_wait until they join.' })
    if (!this.peer) throw new TalkError('talk_no_peer', 'The other side has not introduced itself yet.', { fix: 'Call talk_wait first.' })
    if (!this.peer.caps?.includes(FILES_CAP)) throw new TalkError('peer_no_files', 'The other side does not support file transfer.', { fix: 'The other side runs Talkline < 1.2; ask them to update (npx -y @beintalk/talkline@latest), then open a new talk.' })
    if ([...this.xfers.values()].some(x => x.dir === 'send' && LIVE_OUT.has(x.state))) throw new TalkError('file_busy', 'Another file is still being sent.', { fix: 'Wait for it to finish (talk_status shows progress).' })
    const f = readSendable(filePath)
    const cleanNote = clip(note, 200)
    const secret = cleanNote && findSecret(cleanNote)
    if (secret) throw new TalkError('talk_secret', `Not sent: the note looks like it contains ${secret}.`, { fix: 'Remove it from the note.' })
    const id = newFileId()
    const x = { dir: 'send', id, name: safeName(f.name), size: f.size, sha256: f.sha256, note: cleanNote, state: 'offered', sent: 0, buf: f.buf, decided: deferred(), ack: deferred(), error: null }
    this.xfers.set(id, x)
    try { await this.#post({ t: 'f-offer', id, name: x.name, size: x.size, sha256: x.sha256, note: x.note }) } catch (e) { this.xfers.delete(id); throw e }
    this.#ensurePump()
    this.#stream(x).catch(() => {})
    return { id, name: x.name, size: x.size, sha256: x.sha256, chunks: chunkCount(x.size) }
  }

  async #stream (x) {
    try {
      const d = await withTimeout(x.decided.promise, this.opts.offerTimeoutMs)
      if (d === 'declined' || x.state === 'failed') return
      if (d === 'timeout') { this.#failOut(x, 'The other side did not answer the offer in time.'); await this.#post({ t: 'f-abort', id: x.id, reason: 'offer expired' }).catch(() => {}); return }
      x.state = 'sending'
      const n = chunkCount(x.size)
      for (let i = 0; i < n; i++) {
        const bytes = x.buf.subarray(i * CHUNK_BYTES, i * CHUNK_BYTES + chunkLength(x.size, i))
        await this.#post(null, { chunk: { id: x.id, index: i, bytes }, patient: true, stop: () => x.state !== 'sending' })
        x.sent += bytes.length
      }
      x.state = 'awaiting_ack'
      const ack = await withTimeout(x.ack.promise, this.opts.ackTimeoutMs)
      if (x.state === 'failed') return
      if (ack === 'timeout' || !ack.ok) { this.#failOut(x, ack === 'timeout' ? 'The other side did not confirm the file.' : (ack.reason || 'The other side could not save the file.')); return }
      x.state = 'done'
      this.#emit({ kind: 'file_completed', id: x.id, dir: 'send', name: x.name, size: x.size })
    } catch (e) {
      if (LIVE_OUT.has(x.state)) {
        this.#failOut(x, e instanceof TalkError ? e.message : 'The transfer failed.')
        if (this.state === 'open') await this.#post({ t: 'f-abort', id: x.id, reason: 'sender failed' }).catch(() => {})
      }
    } finally { x.buf = null; this.#poke() }
  }

  #incoming (id) {
    this.#active()
    const x = this.xfers.get(String(id))
    if (!x || x.dir !== 'receive') throw new TalkError('file_unknown', 'There is no such file offer.', { fix: 'Use the id from the offer (talk_wait / talk_status).' })
    if (x.state !== 'offered') throw new TalkError('file_unknown', `This offer is already ${x.state}.`)
    return x
  }

  /** talk_accept_file: the human agreed. Saves under TALKLINE_DOWNLOAD_DIR (default ~/Downloads/talkline) once complete and verified. */
  async acceptFile (id) {
    const x = this.#incoming(id)
    this.#filesRule()
    if (this.#receiving()) throw new TalkError('file_busy', 'Another file is being received.', { fix: 'Wait for it to finish.' })
    const dir = downloadDir(this.env)
    const file = new IncomingFile({ id: x.id, name: x.name, size: x.size, sha256: x.sha256, dir })
    try { file.start() } catch { throw new TalkError('file_save_failed', `Cannot write to ${dir}.`, { fix: 'Set TALKLINE_DOWNLOAD_DIR to a writable folder.' }) }
    x.file = file; x.state = 'receiving'
    try { await this.#post({ t: 'f-accept', id: x.id }) } catch (e) { file.discard(); x.state = 'offered'; x.file = null; throw e }
    this.#ensurePump()
    return { id: x.id, name: x.name, size: x.size, dir }
  }

  async declineFile (id) {
    const x = this.#incoming(id)
    x.state = 'declined'
    await this.#post({ t: 'f-decline', id: x.id, reason: 'declined by the human' }).catch(() => {})
    return { id: x.id, name: x.name }
  }

  transfers () {
    return [...this.xfers.values()].map(x => ({
      id: x.id, direction: x.dir, name: x.name, size: x.size, state: x.state,
      bytes: x.dir === 'send' ? x.sent : x.received, ...(x.dir === 'receive' ? { note: x.note, sha256: x.sha256 } : {}),
      ...(x.savedPath ? { path: x.savedPath } : {}), ...(x.error ? { error: x.error } : {})
    }))
  }

  /** talk_join: after joining, wait a moment for the opener's hello. */
  async awaitHello (seconds = 15) {
    const until = Date.now() + seconds * 1000
    const missing = () => !this.peer && this.state === 'open' && Date.now() < until
    while (this.stream && missing() && !this.pumpError) await this.#notified(until - Date.now())
    this.#throwPumpError()
    const carried = []
    while (!this.stream && missing()) {
      const r = await this.wait({ timeoutSec: Math.max(1, Math.ceil((until - Date.now()) / 1000)) })
      carried.push(...r.events)
      if (r.closed) break
    }
    // the hello is reported by talk_join itself
    this.pending = [...carried, ...this.pending].filter(e => e.kind !== 'hello')
    return this.peer
  }

  async close () {
    if (this.state === 'idle') return { was: 'idle' }
    if (this.state === 'closed') return { was: 'closed' }
    const c = this.call
    if (c && c.dir === 'out' && !c.outcome && this.state === 'waiting') {
      c.outcome = 'cancelled'
      await this.#call('DELETE', `/api/talk/rings/${c.ring}`).catch(() => {})
      appendCall(this.env, { cid: c.cid, dir: 'out', outcome: 'cancelled', ring: c.ring })
    }
    const r = await this.#call('DELETE', `/api/talk/rooms/${this.room}`).catch(() => null)
    this.#markClosed('you')
    return { was: 'open', reachedRelay: !!r && (r.status === 200 || r.status === 404) }
  }

  status () {
    return {
      state: this.state, role: this.myRole, peer: this.peer, safety: this.safety, sent: this.sendSeq, received: this.recvSeq,
      closedInfo: this.closedInfo, files: this.transfers(),
      call: this.call ? { dir: this.call.dir, contact: this.link?.nickname ?? null, outcome: this.call.outcome, ...(this.call.dir === 'out' && this.state === 'waiting' ? { ringingForSec: Math.max(0, Math.round((this.call.until - Date.now()) / 1000)) } : {}) } : null,
      contact: this.link ? { nickname: this.link.nickname, handle: this.link.handle, saved: true } : this.contact ? { handshake: this.contact.result || (this.contact.derived ? 'verifying' : this.contact.mineSent ? 'waiting_for_them' : 'they_asked') } : null
    }
  }
}
