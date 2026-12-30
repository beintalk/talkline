// Talkline 1.3 contacts: the cryptography of saved contacts and calls (design-talkline-contacts.md section 2). All labels start "tl-c1|".
// X25519 comes from node:crypto, BLAKE2b and XChaCha20-Poly1305 from the same noble libraries talk|v2 uses. Nothing here touches disk or network.
//
//   H(key, label, ...parts) = BLAKE2b(key = key, message = label || "|" || parts joined by "|", dkLen). Binary parts (public keys, nonces,
//   the room key) are written as base64url text, the day as a decimal integer.
//   P    = H(X25519(myPriv, theirPub), "tl-c1|pair", R, K, lo.pub, lo.nonce, hi.pub, hi.nonce)      pair secret, 32 bytes
//   cid  = b64url(H(P, "tl-c1|cid") 9 bytes)                                                         12 characters, same on both sides
//   mbox = b64url(H(P, "tl-c1|mbox", recipientPub, day) 16 bytes)                                    22 characters, rotates daily (UTC)
//   Kr   = H(P, "tl-c1|ring-key", mbox)                                                              ring key, 32 bytes
//   ring = b64url(nonce24 || XChaCha20-Poly1305(Kr, nonce, JSON, aad "tl-c1|ring|<mbox>|<ringId>"))
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes } from 'node:crypto'
import { b64urlEncode, b64urlDecode } from './seal.js'
import { WORDLIST } from './wordlist.js'

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })
export const CONTACTS_CAP = 'contacts-1'
export const MAX_RING_CT = 2048
export const RING_SKEW_MS = 15 * 60_000

const text = (p) => (p instanceof Uint8Array ? b64urlEncode(p) : String(p))

/** The keyed hash every derivation in this file uses. `key` is raw bytes (32). */
export function H (key, label, parts = [], dkLen = 32) {
  return blake2b(enc.encode([label, ...parts].map(text).join('|')), { key, dkLen })
}

// ---- identity (X25519) ----------------------------------------------------------------------------------------------------
/** A fresh X25519 identity: { pub, priv } as base64url strings (32 bytes each). */
export function newIdentity () {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return { pub: publicKey.export({ format: 'jwk' }).x, priv: privateKey.export({ format: 'jwk' }).d }
}

const privKey = (privB64) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(privB64, 'base64url')]), format: 'der', type: 'pkcs8' })

/** X25519(priv, pub) as 32 bytes; both arguments base64url. */
export function dh (privB64, pubB64) {
  const pub = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: pubB64 }, format: 'jwk' })
  return new Uint8Array(diffieHellman({ privateKey: privKey(privB64), publicKey: pub }))
}

/** The public half of a base64url private key. */
export function pubFromPriv (privB64) {
  return createPublicKey(privKey(privB64)).export({ format: 'jwk' }).x
}

export const isKey32 = (s) => { try { return b64urlDecode(s).length === 32 } catch { return false } }
export const newNonce32 = () => b64urlEncode(new Uint8Array(randomBytes(32)))

// ---- the pair secret --------------------------------------------------------------------------------------------------------
/** Orders the two (pub, nonce) pairs by the public key bytes. */
function ordered (x, y) {
  return Buffer.compare(Buffer.from(x.pub, 'base64url'), Buffer.from(y.pub, 'base64url')) <= 0 ? [x, y] : [y, x]
}

/** P from my identity, their public key, the room id, the room key K and both (pub, nonce) pairs. Symmetric: both sides get the same P. */
export function pairSecret ({ myPriv, theirPub, room, roomKey, mine, theirs }) {
  const [lo, hi] = ordered(mine, theirs)
  return H(dh(myPriv, theirPub), 'tl-c1|pair', [room, roomKey, lo.pub, lo.nonce, hi.pub, hi.nonce])
}

export const contactId = (P) => b64urlEncode(H(P, 'tl-c1|cid', [], 9))
export const doneCheck = (P) => b64urlEncode(H(P, 'tl-c1|check', [], 8))

/** Four words (44 bits) for an optional later re-check of a contact. */
export function fingerprint (P) {
  const h = H(P, 'tl-c1|fp', [], 8)
  let bits = ''
  for (const b of h) bits += b.toString(2).padStart(8, '0')
  const words = []
  for (let i = 0; i < 4; i++) words.push(WORDLIST[parseInt(bits.slice(i * 11, i * 11 + 11), 2)])
  return words.join(' ')
}

// ---- mailboxes and rings -----------------------------------------------------------------------------------------------------
export const dayOf = (ms) => Math.floor(ms / 1000 / 86400)

/** Mailbox for messages TO the owner of recipientPub on UTC day `day`. */
export const mailbox = (P, recipientPub, day) => b64urlEncode(H(P, 'tl-c1|mbox', [recipientPub, String(day)], 16))

/** The three mailboxes a watcher listens to for one contact: yesterday, today, tomorrow (clock skew, midnight). */
export const watchMailboxes = (P, myPub, nowMs) => { const d = dayOf(nowMs); return [d - 1, d, d + 1].map((x) => mailbox(P, myPub, x)) }

export const newRingId = () => b64urlEncode(new Uint8Array(randomBytes(16)))
const ringKey = (P, mbox) => H(P, 'tl-c1|ring-key', [mbox])
const ringAad = (mbox, ringId) => enc.encode(`tl-c1|ring|${mbox}|${ringId}`)

/** Seals a ring payload { room, key (b64url), purpose, sentAt, caps }. `nonce` is only for the known-answer tests. */
export function sealRing (P, mbox, ringId, payload, nonce = new Uint8Array(randomBytes(24))) {
  const body = enc.encode(JSON.stringify({ v: 1, ...payload }))
  const ct = xchacha20poly1305(ringKey(P, mbox), nonce, ringAad(mbox, ringId)).encrypt(body)
  const out = new Uint8Array(24 + ct.length)
  out.set(nonce); out.set(ct, 24)
  const s = b64urlEncode(out)
  if (s.length > MAX_RING_CT) throw new Error('ring too large')
  return s
}

/**
 * Opens a ring. Returns the payload or null when it is not for this contact (wrong key, wrong mailbox or ring id, damaged) or when its
 * sentAt is more than maxAgeMs old or more than 15 minutes in the future. Never throws.
 */
export function openRing (P, mbox, ringId, ct, { now = Date.now(), maxAgeMs = RING_SKEW_MS } = {}) {
  try {
    if (typeof ct !== 'string' || ct.length > MAX_RING_CT) return null
    const raw = b64urlDecode(ct)
    if (raw.length < 24 + 16) return null
    const plain = xchacha20poly1305(ringKey(P, mbox), raw.subarray(0, 24), ringAad(mbox, ringId)).decrypt(raw.subarray(24))
    const p = JSON.parse(dec.decode(plain))
    if (!p || p.v !== 1 || typeof p.room !== 'string' || typeof p.key !== 'string' || !Number.isFinite(p.sentAt)) return null
    if (now - p.sentAt > maxAgeMs || p.sentAt - now > RING_SKEW_MS) return null
    return p
  } catch { return null }
}
