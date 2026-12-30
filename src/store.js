// Talkline 1.3 local files: ~/.talkline (or TALKLINE_HOME). Directory mode 0700, every file 0600 (on Windows the profile ACL applies).
// Writes are atomic (tmp + rename) and happen under ~/.talkline/.lock (O_EXCL, stale after 10 s). Everything here is synchronous and small.
// Nothing in these files is ever sent anywhere; the identity and every pair secret stay on this computer.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { newIdentity } from './contacts-crypto.js'

const LOCK_STALE_MS = 10_000
export const MAX_CALLS = 50

export const homeDir = (env = process.env) => (env.TALKLINE_HOME ? path.resolve(env.TALKLINE_HOME) : path.join(os.homedir(), '.talkline'))
export const filePath = (env, name) => path.join(homeDir(env), name)

export function ensureHome (env = process.env) {
  const dir = homeDir(env)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch { /* not ours to change, or Windows */ }
  return dir
}

const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/** Runs fn while holding the directory lock. Throws if the lock stays taken for 5 s. */
export function withLock (env, fn) {
  const dir = ensureHome(env)
  const lock = path.join(dir, '.lock')
  const until = Date.now() + 5000
  let fd = null
  while (fd === null) {
    try { fd = fs.openSync(lock, 'wx', 0o600) } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue } } catch { continue }
      if (Date.now() > until) throw new Error('The Talkline folder is locked by another process.')
      sleepSync(25)
    }
  }
  try { return fn() } finally { try { fs.closeSync(fd) } catch { /* ignore */ } try { fs.unlinkSync(lock) } catch { /* ignore */ } }
}

export function readJson (env, name, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath(env, name), 'utf8')) } catch { return fallback }
}

/** Atomic write of a text file (mode 0600). The caller holds the lock when several processes may write. */
export function writeText (env, name, text) {
  const dir = ensureHome(env)
  const tmp = path.join(dir, `.${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, path.join(dir, name))
  try { fs.chmodSync(path.join(dir, name), 0o600) } catch { /* Windows */ }
}
export const writeJson = (env, name, obj) => writeText(env, name, JSON.stringify(obj, null, 2) + '\n')

/** Read-modify-write under the lock. fn gets the current value (or `fallback`) and returns the new one. */
export function update (env, name, fallback, fn) {
  return withLock(env, () => {
    const next = fn(readJson(env, name, fallback))
    writeJson(env, name, next)
    return next
  })
}

// ---- identity ---------------------------------------------------------------------------------------------------------------
/** { pub, priv } of this install. Made on first use (create) and never changed, synced or sent (only `pub` goes into a talk). */
export function loadIdentity (env = process.env, { create = true } = {}) {
  const cur = readJson(env, 'identity.json', null)
  if (cur && cur.v === 1 && cur.pub && cur.priv) return cur
  if (!create) return null
  return withLock(env, () => {
    const again = readJson(env, 'identity.json', null)
    if (again && again.v === 1 && again.pub && again.priv) return again
    const id = { v: 1, ...newIdentity(), created: new Date().toISOString() }
    writeJson(env, 'identity.json', id)
    return id
  })
}

// ---- contacts ---------------------------------------------------------------------------------------------------------------
const emptyBook = () => ({ v: 1, contacts: [], tombstones: [] })
export function loadBook (env = process.env) {
  const b = readJson(env, 'contacts.json', null)
  return b && Array.isArray(b.contacts) ? { v: 1, contacts: b.contacts, tombstones: Array.isArray(b.tombstones) ? b.tombstones : [] } : emptyBook()
}
export const loadContacts = (env = process.env) => loadBook(env).contacts

/** A unique handle ([a-z0-9-]{1,24}) from a nickname. */
export function makeHandle (nickname, taken = []) {
  const base = String(nickname ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'contact'
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let i = 2; ; i++) {
    const suffix = `-${i}`
    const h = base.slice(0, 24 - suffix.length) + suffix
    if (!used.has(h)) return h
  }
}

/** Finds a contact by handle, nickname (case-insensitive) or cid. */
export function findContact (query, env = process.env) {
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return null
  const list = loadContacts(env)
  return list.find((c) => c.handle === q) || list.find((c) => c.nickname.toLowerCase() === q) || list.find((c) => c.cid === String(query).trim()) || null
}

/**
 * Saves a contact made in a verified talk. A contact with the same peer public key is updated in place (new pair secret, handle kept);
 * otherwise a new entry with a fresh handle. Returns the stored contact.
 */
export function saveContact (env, { cid, nickname, theirPub, myPub, pair }) {
  let saved
  update(env, 'contacts.json', emptyBook(), (book) => {
    const b = { v: 1, contacts: book.contacts || [], tombstones: book.tombstones || [] }
    const now = new Date().toISOString()
    const idx = b.contacts.findIndex((c) => c.theirPub === theirPub && c.myPub === myPub)
    if (idx >= 0) {
      b.contacts[idx] = { ...b.contacts[idx], cid, nickname, pair, updatedAt: now }
      saved = b.contacts[idx]
    } else {
      saved = { cid, handle: makeHandle(nickname, b.contacts.map((c) => c.handle)), nickname, theirPub, myPub, pair, savedAt: now, updatedAt: now, synced: false, lastCallAt: null }
      b.contacts.push(saved)
    }
    b.tombstones = b.tombstones.filter((t) => t.cid !== cid)
    return b
  })
  return saved
}

/** Removes a contact locally and leaves a tombstone (for sync). Returns the removed contact or null. */
export function forgetContact (env, query) {
  const c = findContact(query, env)
  if (!c) return null
  update(env, 'contacts.json', emptyBook(), (book) => ({
    v: 1,
    contacts: (book.contacts || []).filter((x) => x.cid !== c.cid),
    tombstones: [...(book.tombstones || []).filter((t) => t.cid !== c.cid), { cid: c.cid, deletedAt: new Date().toISOString() }]
  }))
  return c
}

export function touchContact (env, cid, fields) {
  update(env, 'contacts.json', emptyBook(), (book) => ({ ...book, contacts: (book.contacts || []).map((c) => (c.cid === cid ? { ...c, ...fields } : c)) }))
}

// ---- calls log and rings ---------------------------------------------------------------------------------------------------
/** entry: { cid, dir: 'in'|'out', outcome: 'answered'|'declined'|'missed'|'cancelled'|'no_answer' }. Keeps the last 50. */
export function appendCall (env, entry) {
  try {
    update(env, 'calls.json', { v: 1, calls: [] }, (f) => ({ v: 1, calls: [...(f.calls || []), { at: new Date().toISOString(), ...entry }].slice(-MAX_CALLS) }))
    if (entry.outcome === 'answered' || entry.dir === 'out') touchContact(env, entry.cid, { lastCallAt: new Date().toISOString() })
  } catch { /* a log that cannot be written never breaks a call */ }
}
export const loadCalls = (env = process.env) => { const f = readJson(env, 'calls.json', null); return f && Array.isArray(f.calls) ? f.calls : [] }
export const loadRings = (env = process.env) => { const f = readJson(env, 'rings.json', null); return f && Array.isArray(f.rings) ? f : { updatedAt: null, watcher: null, rings: [] } }
