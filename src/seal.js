// Talkline cryptography, protocol "talk|v2". Built on two audited, dependency-free libraries by Paul Miller:
//   @noble/ciphers  XChaCha20-Poly1305 (the AEAD of libsodium's crypto_aead_xchacha20poly1305_ietf, same bytes)
//   @noble/hashes   BLAKE2b (libsodium's crypto_generichash is BLAKE2b)
// Nothing here knows anything about any other Beintalk product.
//
// The invite holds a 32 byte secret S (never sent to the relay). From it:
//   K    = BLAKE2b-256( "talk|v2|key|<room>|" || S )      the message key
//   safe = BLAKE2b-128( "talk|v2|safety|<room>|" || S )   read as six BIP39 words (6 x 11 bits)
// A frame is base64url( nonce(24) || XChaCha20-Poly1305(JSON payload, key K, aad "talk|v2|<room>|<sender seat>|<seq>") ).
// The relay only ever sees frames. The AAD pins room, sender and position, so replay, reordering and reflection fail the tag.
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { randomBytes } from 'node:crypto'
import { WORDLIST } from './wordlist.js'
import { INVITE_PREFIX } from './name.js'
import { TalkError } from './errors.js'

export const PROTOCOL = 'talk|v2'
const ROOM_RE = /^[A-Za-z0-9_-]{22}$/
const B64URL_RE = /^[A-Za-z0-9_-]*$/
const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })

export class TalkCryptoError extends TalkError {
  constructor (code, message) { super('talk_integrity', message, { fix: 'Do not trust this conversation. Tell your human and close it.' }); this.reason = code }
}

export const b64urlEncode = (bytes) => Buffer.from(bytes).toString('base64url')
export function b64urlDecode (s) {
  if (typeof s !== 'string' || !B64URL_RE.test(s) || s.length % 4 === 1) throw new Error('not base64url')
  return new Uint8Array(Buffer.from(s, 'base64url'))
}

export const aadOf = (room, seat, seq) => enc.encode(`${PROTOCOL}|${room}|${seat}|${seq}`)
export const derive = (label, room, secret, len) => blake2b(new Uint8Array([...enc.encode(`${PROTOCOL}|${label}|${room}|`), ...secret]), { dkLen: len })

/** A fresh invite secret. */
export const newSecret = () => new Uint8Array(randomBytes(32))

// Invite: bt-talk:<room 22>.<key 43>.<check 6>. check = first 6 chars of base64url( BLAKE2b-64( "talk|v2|check|" || room || "." || key-string ) ),
// computed over the TEXT of room and key. It catches a code altered while copied or retyped (e.g. an LLM changing a character of the key).
// The old two-part form (Talkline 1.1 and 1.2.0 openers) is still accepted, without the check.
export const inviteCheck = (room, keyStr) => b64urlEncode(blake2b(enc.encode(`${PROTOCOL}|check|${room}.${keyStr}`), { dkLen: 8 })).slice(0, 6)

export const makeInvite = (room, secret) => { const k = b64urlEncode(secret); return `${INVITE_PREFIX}${room}.${k}.${inviteCheck(room, k)}` }

const INVITE_RE = new RegExp(`^${INVITE_PREFIX}([A-Za-z0-9_-]{22})\\.([A-Za-z0-9_-]{43})(?:\\.([A-Za-z0-9_-]{6}))?$`)
// zero-width, bidi and format characters, soft hyphen, BOM
const INVISIBLE_RE = /[­​-‏‪-‮⁠-⁤⁦-⁩﻿]/g
const trimTail = (t) => t.replace(/[.,;:!?)\]}*]+$/, '')

/** Undoes what chat apps and models do to a code: backslashes (markdown `\_`), whitespace and line breaks, invisible characters,
 *  backticks, quotes, < >, trailing punctuation, and any text before the prefix. */
export function cleanInvite (input) {
  const raw = String(input ?? '').replace(INVISIBLE_RE, '').replace(/\\/g, '').replace(/[`"'‘’“”<>]/g, '')
  const at = raw.indexOf(INVITE_PREFIX)
  const tail = at < 0 ? raw.trim() : raw.slice(at)
  const first = trimTail(tail.trim().split(/\s+/)[0] || '')
  return INVITE_RE.test(first) ? first : trimTail(tail.replace(/\s+/g, ''))
}

export function parseInvite (invite) {
  const m = INVITE_RE.exec(cleanInvite(invite))
  if (!m) throw new TalkError('bad_input', 'This is not a Talkline invite.', { fix: 'Paste the whole code, it starts with bt-talk:' })
  if (m[3] !== undefined && m[3] !== inviteCheck(m[1], m[2])) {
    throw new TalkError('invite_altered', 'This code was changed while it was copied (a character differs). Ask for a fresh code and copy-paste it; don\'t retype it.', { fix: 'Ask the other person for a fresh code and paste it, do not retype it.' })
  }
  let secret
  try { secret = b64urlDecode(m[2]) } catch { secret = null }
  if (!secret || secret.length !== 32 || !ROOM_RE.test(m[1])) throw new TalkError('bad_input', 'This is not a valid Talkline invite.')
  return { room: m[1], key: secret }
}

/** File chunks: AAD adds the file id and the chunk index on top of room, sender seat and seq. */
export const chunkAadOf = (room, seat, seq, fileId, index) => enc.encode(`${PROTOCOL}|${room}|${seat}|${seq}|file|${fileId}|${index}`)

/** Seals raw file bytes (not JSON). The receiver opens it with open(..., { id, index }). */
export function sealChunk (secret, room, seat, seq, fileId, index, bytes, nonce = new Uint8Array(randomBytes(24))) {
  const ct = xchacha20poly1305(derive('key', room, secret, 32), nonce, chunkAadOf(room, seat, seq, fileId, index)).encrypt(bytes)
  const out = new Uint8Array(24 + ct.length)
  out.set(nonce); out.set(ct, 24)
  return b64urlEncode(out)
}

/** `nonce` is only for the known-answer tests. */
export function seal (secret, room, seat, seq, payload, nonce = new Uint8Array(randomBytes(24))) {
  const ct = xchacha20poly1305(derive('key', room, secret, 32), nonce, aadOf(room, seat, seq)).encrypt(enc.encode(JSON.stringify(payload)))
  const out = new Uint8Array(24 + ct.length)
  out.set(nonce); out.set(ct, 24)
  return b64urlEncode(out)
}

/** Opens a frame the other side sent. Throws TalkCryptoError on a bad tag, wrong sender seat or wrong seq (replay, reorder, reflection). */
export function open (secret, room, senderSeat, seq, frame, chunk = null) {
  let raw
  try { raw = b64urlDecode(frame) } catch { throw new TalkCryptoError('encoding', 'A message was not valid.') }
  if (raw.length < 24 + 16) throw new TalkCryptoError('short', 'A message was too short.')
  const cipher = (aad) => xchacha20poly1305(derive('key', room, secret, 32), raw.subarray(0, 24), aad).decrypt(raw.subarray(24))
  if (chunk) { // `chunk` = { id, index } of the file we expect next: try it as a chunk first; a control frame falls through
    let bytes = null
    try { bytes = cipher(chunkAadOf(room, senderSeat, seq, chunk.id, chunk.index)) } catch { /* not a chunk */ }
    if (bytes) return { t: 'chunk', bytes }
  }
  let plain
  try { plain = cipher(aadOf(room, senderSeat, seq)) } catch {
    throw new TalkCryptoError('tag', 'A message failed its integrity check (tampered, replayed, reordered or from the wrong side).')
  }
  try { return JSON.parse(dec.decode(plain)) } catch { throw new TalkCryptoError('payload', 'A message payload was not valid.') }
}

/** Six words both humans read out loud and compare. */
export function safetyCode (secret, room) {
  const h = derive('safety', room, secret, 16)
  let bits = ''
  for (const b of h) bits += b.toString(2).padStart(8, '0')
  const words = []
  for (let i = 0; i < 6; i++) words.push(WORDLIST[parseInt(bits.slice(i * 11, i * 11 + 11), 2)])
  return words.join(' ')
}
