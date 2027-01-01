// The room's message stream (server-sent events, Talkline 1.4): one connection that reconnects by itself, or gives up so that the
// session goes back to long polling (old relay, buffering proxy, repeated failures). It knows nothing about the messages.
import { SseParser } from './sse.js'

export const STREAM_LIMITS = Object.freeze({
  openTimeoutMs: 4000, // no byte by then: something on the way buffers the stream
  stallMs: 70_000, // the relay pings every 20 s
  minLifeMs: 1000, // a connection shorter than this counts as a failure
  maxFailures: 4, // in a row, then give up
  retryBaseMs: 250,
  retryMaxMs: 5000,
  maxBufferChars: 256 * 1024 // one unfinished event; a real frame is under 70 KB
})
// statuses that mean "this relay will not stream for us": the long poll then reports what is wrong, if anything
const NO_STREAM = new Set([400, 401, 404, 405])

export class RoomStream {
  /** opts: fetchImpl, url() (asked again on each connect, so it resumes), headers, onEvent(ev) (awaited: that is the back pressure),
   *  onFallback(), onError(e) for a failure inside onEvent, limits. */
  constructor ({ fetchImpl, url, headers, onEvent, onFallback, onError, limits = {} }) {
    Object.assign(this, { fetch: fetchImpl, url, headers, onEvent, onFallback, onError })
    this.limits = { ...STREAM_LIMITS, ...limits }
    this.stopped = false
    this.ctrl = null
    this.wake = null
    this.connects = 0
  }

  start () { this.done = this.#run() }

  stop () {
    this.stopped = true
    this.ctrl?.abort()
    this.wake?.()
  }

  #pause (ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.wake = null; resolve() }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      this.wake = done
    })
  }

  async #run () {
    const L = this.limits
    let failures = 0
    while (!this.stopped) {
      const started = Date.now()
      const outcome = await this.#connect()
      if (this.stopped) return
      if (outcome !== 'failed' && Date.now() - started >= L.minLifeMs) failures = 0
      else failures++
      if (outcome === 'unsupported' || failures > L.maxFailures) { this.stopped = true; this.onFallback(); return }
      if (failures) await this.#pause(Math.min(L.retryMaxMs, L.retryBaseMs * 2 ** (failures - 1)))
    }
  }

  /** One connection, until it ends: 'ended' | 'failed' | 'unsupported'. */
  async #connect () {
    const L = this.limits
    const ctrl = this.ctrl = new AbortController()
    this.connects++
    let bytes = false
    let timer = null
    const watch = (ms) => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), ms); timer.unref?.() }
    watch(L.openTimeoutMs)
    try {
      const res = await this.fetch(this.url(), { method: 'GET', headers: { ...this.headers, Accept: 'text/event-stream' }, signal: ctrl.signal })
      if (res.status !== 200) { ctrl.abort(); return NO_STREAM.has(res.status) ? 'unsupported' : 'failed' }
      if (!/text\/event-stream/.test(res.headers?.get('content-type') || '') || !res.body) { ctrl.abort(); return 'unsupported' }
      const parser = new SseParser()
      const decoder = new TextDecoder()
      for await (const chunk of res.body) {
        bytes = true
        clearTimeout(timer) // onEvent may wait for the reader for a long time: that is not a stall
        const events = parser.feed(decoder.decode(chunk, { stream: true }))
        if (parser.buf.length > L.maxBufferChars) { ctrl.abort(); return 'unsupported' }
        for (const ev of events) {
          if (this.stopped) return 'ended'
          if (ev.event === 'bye') { ctrl.abort(); return 'ended' }
          try { await this.onEvent(ev) } catch (e) { this.onError(e) }
        }
        watch(L.stallMs)
      }
      return 'ended'
    } catch {
      return bytes ? 'ended' : ctrl.signal.aborted ? 'unsupported' : 'failed'
    } finally { clearTimeout(timer) }
  }
}
