// Talkline 1.3 contacts cryptography: known answers (checked independently with Python hashlib.blake2b and the RFC 7748 X25519 vectors),
// symmetry, and everything that must fail.
import test from 'node:test'
import assert from 'node:assert/strict'
import { dh, pubFromPriv, newIdentity, pairSecret, contactId, doneCheck, fingerprint, mailbox, watchMailboxes, dayOf, sealRing, openRing, newRingId, H, isKey32 } from '../../src/contacts-crypto.js'
import { b64urlEncode } from '../../src/seal.js'

const hex = (h) => Buffer.from(h, 'hex').toString('base64url')
const A_PRIV = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a') // RFC 7748 section 6.1, Alice
const B_PRIV = hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb') // Bob
const A_PUB = hex('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a')
const B_PUB = hex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f')
const ROOM = 'A'.repeat(22)
const K = Uint8Array.from({ length: 32 }, (_, i) => i)
const NA = b64urlEncode(Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i))
const NB = b64urlEncode(Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i))
const mine = { pub: A_PUB, nonce: NA }
const theirs = { pub: B_PUB, nonce: NB }
const P = pairSecret({ myPriv: A_PRIV, theirPub: B_PUB, room: ROOM, roomKey: K, mine, theirs })

test('X25519 matches the RFC 7748 vectors', () => {
  assert.equal(pubFromPriv(A_PRIV), A_PUB)
  assert.equal(pubFromPriv(B_PRIV), B_PUB)
  const want = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742'
  assert.equal(Buffer.from(dh(A_PRIV, B_PUB)).toString('hex'), want)
  assert.equal(Buffer.from(dh(B_PRIV, A_PUB)).toString('hex'), want)
})

test('known answers: pair secret, cid, check, fingerprint, mailboxes, ring key', () => {
  assert.equal(Buffer.from(P).toString('hex'), '009ec8d36c37b26bf860f490e1a7d02351cc1f6443f40c903e5afca7259ac869')
  assert.equal(contactId(P), 'gjlDW-A1asH5')
  assert.equal(contactId(P).length, 12)
  assert.equal(doneCheck(P), 'mJDG9JWugkc')
  assert.equal(fingerprint(P), 'wrist error brother human')
  assert.equal(mailbox(P, B_PUB, 20000), '8Xy7a-NU1g3quHdsk1lUNQ')
  assert.equal(mailbox(P, B_PUB, 20001), 'dGTdNDdQPNrkZHq7GisqTQ')
  assert.equal(mailbox(P, B_PUB, 20000).length, 22)
  assert.equal(Buffer.from(H(P, 'tl-c1|ring-key', [mailbox(P, B_PUB, 20000)])).toString('hex'), 'd09ab2e7b3864e6ea913a04d3225dd6d7eec050a27b2e4748e8d6988fddff9e7')
})

test('the pair secret is symmetric and depends on every input', () => {
  const other = pairSecret({ myPriv: B_PRIV, theirPub: A_PUB, room: ROOM, roomKey: K, mine: theirs, theirs: mine })
  assert.deepEqual([...other], [...P])
  const change = (o) => pairSecret({ myPriv: A_PRIV, theirPub: B_PUB, room: ROOM, roomKey: K, mine, theirs, ...o })
  assert.notDeepEqual([...change({ room: 'B'.repeat(22) })], [...P])
  assert.notDeepEqual([...change({ roomKey: new Uint8Array(32) })], [...P])
  assert.notDeepEqual([...change({ theirs: { pub: B_PUB, nonce: NA } })], [...P])
  // a leaked invite (room id and key) without a private key does not give P: another identity pairing gives something else
  const eve = newIdentity()
  assert.notDeepEqual([...pairSecret({ myPriv: eve.priv, theirPub: B_PUB, room: ROOM, roomKey: K, mine: { pub: eve.pub, nonce: NA }, theirs })], [...P])
})

test('mailboxes rotate by UTC day and the watcher covers yesterday, today and tomorrow', () => {
  assert.equal(dayOf(Date.UTC(2026, 10, 23, 0, 0, 0)), 20780)
  assert.equal(dayOf(Date.UTC(2026, 10, 23, 23, 59, 59)), 20780)
  assert.equal(dayOf(Date.UTC(2026, 10, 24, 0, 0, 0)), 20781)
  const t = Date.UTC(2026, 10, 23, 23, 59, 0)
  assert.deepEqual(watchMailboxes(P, A_PUB, t), [20779, 20780, 20781].map((d) => mailbox(P, A_PUB, d)))
  // a caller that rings just after midnight (day d+1) is still heard by a watcher whose clock says d
  assert.ok(watchMailboxes(P, A_PUB, t).includes(mailbox(P, A_PUB, 20781)))
  assert.notEqual(mailbox(P, A_PUB, 20780), mailbox(P, B_PUB, 20780), 'one mailbox per recipient')
})

const NONCE = Uint8Array.from({ length: 24 }, (_, i) => 0xc0 + i)
const RING = 'R'.repeat(22)
const NOW = 1_700_000_000_000

test('ring: known answer, round trip, and every wrong key fails', () => {
  const mb = mailbox(P, B_PUB, 20000)
  const ct = sealRing(P, mb, RING, { room: ROOM, key: 'k', purpose: 'p', sentAt: NOW, caps: ['files:1'] }, NONCE)
  assert.equal(ct, 'wMHCw8TFxsfIycrLzM3Oz9DR0tPU1dbX28QWRtTegb3GU3Y5IOEN_pbJn6Ju5eY_oCItn1fDcinH_5kJehincJo4WVY9szcaIo5bF5PnoQNLZcZgVbj8HOdBvZ7i2Ew3O1pd0YdDr2B4mLhGQ3Hat5URZe5cZYy2Fhc-mTTq3uhsigVJ6MD-O-zfejiC2Z_zSw')
  assert.deepEqual(openRing(P, mb, RING, ct, { now: NOW + 1000 }), { v: 1, room: ROOM, key: 'k', purpose: 'p', sentAt: NOW, caps: ['files:1'] })
  assert.equal(openRing(P, mailbox(P, B_PUB, 20001), RING, ct, { now: NOW }), null, 'wrong mailbox')
  assert.equal(openRing(P, mb, 'S'.repeat(22), ct, { now: NOW }), null, 'wrong ring id')
  assert.equal(openRing(new Uint8Array(32), mb, RING, ct, { now: NOW }), null, 'wrong pair secret')
  assert.equal(openRing(P, mb, RING, ct.slice(0, 60) + (ct[60] === 'A' ? 'B' : 'A') + ct.slice(61), { now: NOW }), null, 'flipped byte')
  assert.equal(openRing(P, mb, RING, 'AAAA', { now: NOW }), null)
  assert.equal(openRing(P, mb, RING, null, { now: NOW }), null)
})

test('ring: stale or future sentAt is rejected (15 minutes), history can ask for longer', () => {
  const mb = mailbox(P, B_PUB, 20000)
  const ct = sealRing(P, mb, RING, { room: ROOM, key: 'k', purpose: '', sentAt: NOW, caps: [] })
  assert.ok(openRing(P, mb, RING, ct, { now: NOW + 14 * 60_000 }))
  assert.equal(openRing(P, mb, RING, ct, { now: NOW + 16 * 60_000 }), null)
  assert.ok(openRing(P, mb, RING, ct, { now: NOW + 3 * 3600_000, maxAgeMs: 25 * 3600_000 }))
  assert.equal(openRing(P, mb, RING, ct, { now: NOW - 16 * 60_000 }), null, 'sent in the future')
})

test('ring ids, nonces and keys', () => {
  assert.match(newRingId(), /^[A-Za-z0-9_-]{22}$/)
  assert.notEqual(newRingId(), newRingId())
  assert.ok(isKey32(newIdentity().pub))
  assert.equal(isKey32('short'), false)
  const id = newIdentity()
  assert.equal(pubFromPriv(id.priv), id.pub)
})
