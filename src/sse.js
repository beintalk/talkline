// A tiny server-sent-events parser and the reconnect backoff for the mailbox watcher. No dependencies.

/** Feed text chunks (they may split anywhere); events come out as { event, data } with data parsed as JSON when it is JSON. Comments are dropped. */
export class SseParser {
  constructor () { this.buf = ''; this.onComment = null }

  feed (chunk) {
    this.buf += chunk
    const out = []
    let i
    while ((i = this.#boundary())) {
      const block = this.buf.slice(0, i.at)
      this.buf = this.buf.slice(i.at + i.len)
      const ev = this.#block(block)
      if (ev) out.push(ev)
    }
    return out
  }

  #boundary () {
    const m = /\r?\n\r?\n/.exec(this.buf)
    return m ? { at: m.index, len: m[0].length } : null
  }

  #block (block) {
    let event = 'message'
    const data = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(':')) { if (this.onComment) this.onComment(line.slice(1).trim()); continue }
      const c = line.indexOf(':')
      const field = c < 0 ? line : line.slice(0, c)
      const value = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '')
      if (field === 'event') event = value
      else if (field === 'data') data.push(value)
    }
    if (!data.length && event === 'message') return null // a comment-only block
    const raw = data.join('\n')
    let parsed = raw
    try { parsed = JSON.parse(raw) } catch { /* keep the text */ }
    return { event, data: parsed }
  }
}

/** Delay in ms before reconnect attempt n (0-based): 2 s doubling up to 5 min, plus up to 20% jitter (`rand` 0..1 for tests). */
export const backoffMs = (n, rand = Math.random()) => Math.round(Math.min(300_000, 2000 * 2 ** Math.max(0, n)) * (1 + 0.2 * rand))
