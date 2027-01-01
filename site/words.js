// The six safety words for the website: the same derivation as src/seal.js, for a browser. Built into ../web/words.js (npm run build:words).
import { blake2b } from '@noble/hashes/blake2.js'
import { WORDLIST } from '../src/wordlist.js'

const PROTOCOL = 'talk|v2'
const PREFIX = 'bt-talk:'
const WORDS = 6
const WORD_BITS = 11
const SAFE_BYTES = 16
const KEY_BYTES = 32
const ROOM_BYTES = 16
const enc = new TextEncoder()
const toText = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const toBytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

export const example = () => `${PREFIX}${toText(crypto.getRandomValues(new Uint8Array(ROOM_BYTES)))}.${toText(crypto.getRandomValues(new Uint8Array(KEY_BYTES)))}`
// null: this is no code
export function of (code) {
  const [room, key] = code.trim().replace(PREFIX, '').split('.')
  if (!room || !key) return null
  let secret
  try { secret = toBytes(key) } catch { return null }
  const safe = blake2b(new Uint8Array([...enc.encode(`${PROTOCOL}|safety|${room}|`), ...secret]), { dkLen: SAFE_BYTES })
  const bits = Array.from(safe, b => b.toString(2).padStart(8, '0')).join('')
  return Array.from({ length: WORDS }, (_, i) => WORDLIST[parseInt(bits.slice(i * WORD_BITS, (i + 1) * WORD_BITS), 2)]).join(' ')
}
