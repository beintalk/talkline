// Stable error codes. `fix` is a sentence for the human, never a place for server text.
export class TalkError extends Error {
  constructor (code, message, extra = {}) {
    super(message || code)
    this.name = 'TalkError'
    this.code = code
    this.fix = extra.fix || ''
  }
}
