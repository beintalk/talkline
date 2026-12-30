// The mailbox watcher (design-talkline-contacts.md section 5): ONE per machine, held by a lock file. It keeps a server-sent-events stream to the relay
// open for the mailboxes of all saved contacts, opens each ring it can (only a contact holds the pair secret), writes ~/.talkline/rings.json. It never writes a room secret to disk: answering re-fetches the ring (see TalkSession.answer). The relay sees which
// mailbox ids (they rotate daily) one connection listens to, nothing else. Used by the MCP server (it runs only while an AI tool runs it).
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { b64urlDecode } from './seal.js'
import { watchMailboxes, openRing } from './contacts-crypto.js'
import { loadContacts, loadRings, filePath, writeJson, withLock, appendCall, loadCalls } from './store.js'
import { rulesFor } from './rules.js'
import { SseParser, backoffMs } from './sse.js'
import { sanitize } from './hygiene.js'
import { USER_AGENT } from './config.js'

export const LOCK_FILE = 'watch.lock'
const LOCK_REFRESH_MS = 30_000
const LOCK_STALE_MS = 90_000
const KEEP_MS = 24 * 3600_000
const MAX_RINGS = 50
const STALL_MS = 70_000

const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const clipPurpose = (s) => sanitize(String(s ?? '')).text.replace(/\s+/g, ' ').trim().slice(0, 200)
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve()
  const t = setTimeout(resolve, ms); t.unref?.()
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
})

/** Reads the lock: { pid, kind, since, fresh } or null. `fresh` = holder process alive and lock touched within 90 s. */
export function readLock (env = process.env, now = Date.now()) {
  try {
    const p = filePath(env, LOCK_FILE)
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    const fresh = pidAlive(j.pid) && now - fs.statSync(p).mtimeMs < LOCK_STALE_MS
    return { pid: j.pid, kind: j.kind, since: j.since, id: j.id, fresh }
  } catch { return null }
}

/** Incoming calls the human should hear about, from rings.json: still ringing (sent within 11 min) and not muted by `answer: off`. */
export function ringingCalls (env = process.env, now = Date.now()) {
  return loadRings(env).rings.filter((r) => r.state === 'ringing' && !r.muted && now - r.at < 11 * 60_000)
}
/** Calls missed in the last 24 h (not muted). */
export function missedCalls (env = process.env, now = Date.now()) {
  return loadRings(env).rings.filter((r) => r.state === 'missed' && !r.muted && now - r.at < KEEP_MS)
}

export class Watcher {
  /** opts: env, server (relay origin), fetchImpl, kind (always 'mcp'), now, log(msg) (never ids or text), retryLockMs. */
  constructor ({ env = process.env, server, fetchImpl = globalThis.fetch, kind = 'mcp', now = () => Date.now(), log = () => {}, retryLockMs = 60_000, tickMs = LOCK_REFRESH_MS } = {}) {
    Object.assign(this, { env, server, fetch: fetchImpl, kind, now, log, retryLockMs, tickMs })
    this.id = randomBytes(8).toString('hex') // the lock names this instance (several can share a pid in tests)
    this.running = false; this.holding = false; this.connected = false
    this.table = new Map() // ring id -> entry
    this.mailboxes = new Map() // mailbox -> contact
    this.ctrl = null; this.attempt = 0
    this.exitHook = () => this.#unlockSync()
  }

  /** Starts watching in the background (idempotent). Resolves nothing: use `connected` / `holding` to look. */
  start () {
    if (this.running) { this.refresh(); return }
    this.running = true
    this.stopCtrl = new AbortController()
    process.on('exit', this.exitHook)
    this.done = this.#run().catch((e) => this.log(`watch loop stopped: ${e && e.message}`))
  }

  async stop () {
    this.running = false
    this.stopCtrl?.abort()
    this.ctrl?.abort()
    clearInterval(this.tick)
    process.off('exit', this.exitHook)
    this.#unlockSync()
    this.connected = false
    if (this.done) { await this.done; this.#writeRings() }
  }

  /** Reconnect with a fresh mailbox list (a contact was saved or forgotten). */
  refresh () { this.ctrl?.abort() }

  // ---- lock ---------------------------------------------------------------------------------------------------------------
  #tryLock () {
    const p = filePath(this.env, LOCK_FILE)
    const body = () => JSON.stringify({ pid: process.pid, id: this.id, kind: this.kind, since: new Date().toISOString() })
    for (let i = 0; i < 2; i++) {
      try {
        withLock(this.env, () => { fs.writeFileSync(p, body(), { flag: 'wx', mode: 0o600 }) })
        return true
      } catch (e) {
        if (e.code !== 'EEXIST') return false
        const cur = readLock(this.env, this.now())
        if (cur && cur.fresh) return false
        try { fs.unlinkSync(p) } catch { /* raced */ }
      }
    }
    return false
  }

  #ownsLock () { const l = readLock(this.env, this.now()); return Boolean(l && l.id === this.id) }

  #unlockSync () {
    if (!this.holding) return
    this.holding = false
    try { if (this.#ownsLock()) fs.unlinkSync(filePath(this.env, LOCK_FILE)) } catch { /* gone */ }
  }

  #tickFn () {
    if (!this.holding) return
    if (!this.#ownsLock()) { this.holding = false; this.log('lost the watch lock'); this.ctrl?.abort(); return }
    try { const t = new Date(); fs.utimesSync(filePath(this.env, LOCK_FILE), t, t) } catch { /* ignore */ }
    if (this.connected && this.now() - this.lastData > STALL_MS) { this.log('stream stalled'); this.ctrl?.abort() }
    if (this.connected && this.#boxKey(loadContacts(this.env)) !== this.boxKey) this.ctrl?.abort() // contacts changed on disk
  }

  // ---- loop ---------------------------------------------------------------------------------------------------------------
  async #run () {
    while (this.running) {
      if (!this.holding) {
        if (!this.#tryLock()) { await sleep(this.retryLockMs, this.stopCtrl.signal); continue }
        this.holding = true
        this.tick = setInterval(() => this.#tickFn(), this.tickMs); this.tick.unref?.()
        this.log(`watching (${this.kind})`)
      }
      const contacts = loadContacts(this.env)
      if (!contacts.length) { this.#writeRings(); await sleep(Math.min(this.retryLockMs, 5000), this.stopCtrl.signal); continue }
      this.ctrl = new AbortController()
      let delay
      try { delay = (await this.#stream(contacts, this.ctrl)) ? 1000 : backoffMs(this.attempt++) } catch (e) {
        this.log(`stream error: ${e && e.message}`)
        delay = backoffMs(this.attempt++)
      }
      this.connected = false
      if (!this.running) break
      if (!this.holding) continue
      await sleep(delay, this.stopCtrl.signal)
    }
  }

  #boxKey (contacts) { return contacts.map((c) => c.cid + ':' + watchMailboxes(b64urlDecode(c.pair), c.myPub, this.now()).join(',')).sort().join(';') }

  /** One SSE connection. Returns true when it was established (so the next reconnect is quick), false if the relay refused it. */
  async #stream (contacts, ctrl) {
    this.mailboxes = new Map()
    for (const c of contacts) for (const m of watchMailboxes(b64urlDecode(c.pair), c.myPub, this.now())) this.mailboxes.set(m, c)
    this.boxKey = this.#boxKey(contacts)
    const ids = [...this.mailboxes.keys()].slice(0, 300)
    const midnight = new Date(this.now()); midnight.setUTCHours(24, 0, 1, 0)
    const mt = setTimeout(() => ctrl.abort(), Math.max(1000, midnight.getTime() - this.now())); mt.unref?.()
    try {
      const res = await this.fetch(this.server + '/api/talk/watch', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ m: ids })
      })
      if (res.status !== 200 || !res.body) { try { await res.text() } catch { /* ignore */ } return false }
      this.connected = true; this.attempt = 0; this.lastData = this.now()
      this.#writeRings() // tells everyone (hook, banner, talk_contacts) that a watcher is alive
      const parser = new SseParser(); parser.onComment = () => { this.lastData = this.now() }
      const dec = new TextDecoder()
      for await (const chunk of res.body) {
        this.lastData = this.now()
        for (const ev of parser.feed(dec.decode(chunk, { stream: true }))) {
          if (ev.event === 'bye') return true
          this.#onEvent(ev)
        }
      }
      return true
    } catch (e) {
      if (ctrl.signal.aborted) return true // our own reconnect (midnight, contacts changed, stall)
      throw e
    } finally { clearTimeout(mt) }
  }

  // ---- events -------------------------------------------------------------------------------------------------------------
  #onEvent (ev) {
    const d = ev.data
    if (!d || typeof d !== 'object' || typeof d.ring !== 'string') return
    if (ev.event === 'ring') this.#onRing(d)
    else if (ev.event === 'state') this.#onState(d)
  }

  #onRing (d) {
    const contact = this.mailboxes.get(d.m)
    if (!contact) return
    const now = this.now()
    const known = this.table.get(d.ring)
    const state = ['ringing', 'answered', 'cancelled', 'missed'].includes(d.state) ? d.state : 'ringing'
    if (known) { this.#setState(known, state); return }
    // history (missed/answered within 24 h) is still shown, but a ring that is "ringing" must be fresh
    const payload = openRing(b64urlDecode(contact.pair), d.m, d.ring, d.ct, { now, maxAgeMs: state === 'ringing' ? 15 * 60_000 : KEEP_MS + 15 * 60_000 })
    if (!payload) return
    const rules = rulesFor(contact.handle, this.env)
    const entry = { ring: d.ring, mbox: d.m, cid: contact.cid, handle: contact.handle, nickname: contact.nickname, purpose: clipPurpose(payload.purpose), state, at: payload.sentAt, seenAt: now, muted: rules.fields.answer === 'off' }
    this.table.set(d.ring, entry)
    if (state === 'missed') this.#missed(entry)
    this.#writeRings()
  }

  #onState (d) {
    const e = this.table.get(d.ring)
    if (e && ['answered', 'cancelled', 'missed'].includes(d.state)) this.#setState(e, d.state)
  }

  #setState (e, state) {
    if (e.state === state || e.state !== 'ringing') return
    e.state = state
    if (state === 'missed') this.#missed(e)
    this.#writeRings()
  }

  #missed (e) {
    if (loadCalls(this.env).some((c) => c.ring === e.ring)) return
    appendCall(this.env, { cid: e.cid, dir: 'in', outcome: 'missed', ring: e.ring })
  }

  #writeRings () {
    const t = this.now()
    const rings = [...this.table.values()].filter((r) => r.state === 'ringing' || t - r.at < KEEP_MS).sort((a, b) => a.at - b.at).slice(-MAX_RINGS)
    for (const k of [...this.table.keys()]) if (!rings.includes(this.table.get(k))) this.table.delete(k)
    try {
      withLock(this.env, () => writeJson(this.env, 'rings.json', { v: 1, updatedAt: new Date(t).toISOString(), watcher: this.holding ? { pid: process.pid, kind: this.kind } : null, rings }))
    } catch (e) { this.log(`rings.json: ${e && e.message}`) }
  }
}
