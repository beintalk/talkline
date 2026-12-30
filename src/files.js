// File transfer helpers (Talkline 1.2): what may be sent, how a received name is made safe, where and how a file is saved.
// The bytes never leave this process unencrypted; the relay only sees sealed chunks. Nothing here ever opens, runs or unpacks a file.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { findSecret } from './secrets.js'
import { sanitize } from './hygiene.js'
import { TalkError } from './errors.js'

export const MAX_FILE_BYTES = 10 * 1024 * 1024
// Relay frames are at most 64 KB of base64url. 48000 raw bytes + 24 nonce + 16 tag = 48040 bytes = 64054 characters.
export const CHUNK_BYTES = 48000
export const FILES_CAP = 'files:1'
export const FILE_ID_RE = /^[A-Za-z0-9_-]{16,32}$/
export const SHA_RE = /^[0-9a-f]{64}$/

export const newFileId = () => randomBytes(12).toString('base64url')
export const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')
export const chunkCount = (size) => Math.ceil(size / CHUNK_BYTES)
export const chunkLength = (size, index) => Math.min(CHUNK_BYTES, size - index * CHUNK_BYTES)

// ---- what must not be sent ------------------------------------------------------------------------------------------------
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.gpg', 'keychains', '.kube', '.docker', '.azure', '.password-store'])
const SECRET_NAMES = [
  /^\.env/i, /\.env$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i, /\.(pem|key|p12|pfx|kdbx|jks|keystore|ppk|keychain|keychain-db)$/i,
  /^credentials/i, /^\.netrc$/i, /^\.npmrc$/i, /^\.pypirc$/i, /^\.pgpass$/i, /^\.git-credentials$/i, /^secrets?\.(json|ya?ml|toml|env|txt)$/i
]

/** Returns a short reason when the path looks like a credential file, else null. Checks every path segment. */
export function secretPathReason (p) {
  const parts = String(p).split(/[\\/]+/).filter(Boolean)
  for (const part of parts.slice(0, -1)) if (SECRET_DIRS.has(part.toLowerCase()) || /\.keychain(-db)?$/i.test(part)) return `it is inside ${part}`
  const base = parts[parts.length - 1] || ''
  for (const re of SECRET_NAMES) if (re.test(base)) return `the name ${base} looks like a credential or key file`
  if (SECRET_DIRS.has(base.toLowerCase())) return `${base} holds credentials`
  return null
}

const looksText = (buf) => !buf.subarray(0, 8192).includes(0)

/**
 * Checks a local path and reads it. Refuses: directories, devices, sockets, empty or oversize files, credential-like paths,
 * symlinks that point outside the folder they sit in, and content that looks like a secret.
 * Returns { buf, name, size, sha256 }.
 */
export function readSendable (input, { cwd = process.cwd(), home = os.homedir() } = {}) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new TalkError('bad_input', 'No file path given.')
  const abs = path.resolve(cwd, raw === '~' || raw.startsWith('~/') ? path.join(home, raw.slice(1)) : raw)
  const refuse = (why, fix) => new TalkError('file_refused', `Not sent: ${why}.`, { fix: fix || 'Ask your human; Talkline never sends credential files.' })
  let reason = secretPathReason(abs)
  if (reason) throw refuse(reason)
  let st
  try { st = fs.lstatSync(abs) } catch { throw new TalkError('file_missing', `No such file: ${abs}`, { fix: 'Check the path.' }) }
  let real = abs
  if (st.isSymbolicLink()) {
    try { real = fs.realpathSync(abs) } catch { throw new TalkError('file_missing', `The link ${abs} points nowhere.`) }
    const home0 = fs.realpathSync(path.dirname(abs))
    if (path.dirname(real) !== home0 && !real.startsWith(home0 + path.sep)) throw refuse('it is a link that points outside its own folder', 'Send the real file instead, after your human agrees.')
    reason = secretPathReason(real)
    if (reason) throw refuse(reason)
  }
  let fd
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
  } catch (e) {
    if (e && e.code === 'ELOOP') throw refuse('it is a link that points outside its own folder')
    throw new TalkError('file_unreadable', `Cannot read ${abs}.`, { fix: 'Check the permissions.' })
  }
  try {
    const fst = fs.fstatSync(fd)
    if (!fst.isFile()) throw refuse(fst.isDirectory() ? 'it is a folder, not a file' : 'it is not a regular file', 'Send one regular file (zip a folder first, with your human\'s agreement).')
    if (fst.size === 0) throw refuse('the file is empty')
    if (fst.size > MAX_FILE_BYTES) throw refuse(`the file is ${(fst.size / 1048576).toFixed(1)} MB, the limit is ${MAX_FILE_BYTES / 1048576} MB`, 'Send a smaller file or split it.')
    const buf = Buffer.alloc(fst.size)
    let off = 0
    while (off < buf.length) { const n = fs.readSync(fd, buf, off, buf.length - off, off); if (!n) break; off += n }
    if (off !== buf.length) throw refuse('the file changed while it was read', 'Try again.')
    const secret = looksText(buf) ? findSecret(buf.toString('utf8')) : (buf.includes('PRIVATE KEY-----') ? 'a private key block' : null)
    if (secret) throw refuse(`the content looks like it contains ${secret}`, 'Ask your human; if they agree, remove the secret from a copy first.')
    return { buf, name: path.basename(abs), size: buf.length, sha256: sha256Hex(buf) }
  } finally { fs.closeSync(fd) }
}

// ---- receiving ------------------------------------------------------------------------------------------------------------
/** A file name the other side proposed, made safe: no path parts, no leading dots, no control or invisible characters. */
export function safeName (input) {
  let n = sanitize(String(input ?? '')).text
  n = n.split(/[\\/]/).pop() || ''
  n = n.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '')
  if (!n || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = n ? `_${n}` : 'file'
  if (Buffer.byteLength(n) > 120) {
    const ext = path.extname(n).slice(0, 16)
    const stem = n.slice(0, n.length - ext.length)
    let cut = stem
    while (Buffer.byteLength(cut + ext) > 120) cut = cut.slice(0, -1)
    n = (cut || 'file') + ext
  }
  return n
}

export function downloadDir (env = process.env, home = os.homedir()) {
  const v = (env.TALKLINE_DOWNLOAD_DIR || '').trim()
  if (!v) return path.join(home, 'Downloads', 'talkline')
  return path.resolve(v === '~' || v.startsWith('~/') ? path.join(home, v.slice(1)) : v)
}

/** `name.ext`, then `name (2).ext`, `name (3).ext`, ... : the first that does not exist. */
export function numberedName (dir, name, exists = (p) => fs.existsSync(p)) {
  if (!exists(path.join(dir, name))) return name
  const ext = path.extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 2; i < 10000; i++) {
    const c = `${stem} (${i})${ext}`
    if (!exists(path.join(dir, c))) return c
  }
  throw new TalkError('file_save_failed', 'Too many files with this name in the download folder.')
}

/** An incoming file: chunks go to a hidden .part file (mode 0644), then sha256 and size are verified and it is linked into place. */
export class IncomingFile {
  constructor ({ id, name, size, sha256, dir }) {
    this.id = id; this.name = name; this.size = size; this.sha256 = sha256; this.dir = dir
    this.received = 0; this.index = 0
    this.hash = createHash('sha256')
    this.fd = null; this.partPath = null; this.savedPath = null
  }

  start () {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.partPath = path.join(this.dir, `.${this.id}.part`)
    this.fd = fs.openSync(this.partPath, 'wx', 0o644)
  }

  /** Appends the next chunk (exactly the expected length). Returns true when the file is complete. */
  write (bytes) {
    if (this.fd === null) throw new TalkError('file_failed', 'The file is not open for writing.')
    if (bytes.length !== chunkLength(this.size, this.index)) throw new TalkError('file_failed', 'A chunk had the wrong length.')
    fs.writeSync(this.fd, bytes)
    this.hash.update(bytes)
    this.received += bytes.length; this.index++
    return this.received >= this.size
  }

  /** Verifies size and sha256, then links the part file to a fresh name (never overwrites). Returns the saved path. */
  finish () {
    if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null }
    if (this.received !== this.size || fs.statSync(this.partPath).size !== this.size) { this.discard(); throw new TalkError('file_failed', 'The file size does not match the offer.') }
    if (this.hash.digest('hex') !== this.sha256) { this.discard(); throw new TalkError('file_failed', 'The file does not match its checksum (corrupt or tampered).') }
    for (let tries = 0; tries < 50; tries++) {
      const target = path.join(this.dir, numberedName(this.dir, this.name))
      try { fs.linkSync(this.partPath, target); fs.unlinkSync(this.partPath); fs.chmodSync(target, 0o644); this.savedPath = target; return target } catch (e) { if (!e || e.code !== 'EEXIST') { this.discard(); throw new TalkError('file_save_failed', `Could not save the file in ${this.dir}.`) } }
    }
    this.discard()
    throw new TalkError('file_save_failed', 'Could not find a free file name.')
  }

  /** Deletes the part file (close, abort, mismatch). */
  discard () {
    if (this.fd !== null) { try { fs.closeSync(this.fd) } catch { /* already closed */ } this.fd = null }
    if (this.partPath) { try { fs.unlinkSync(this.partPath) } catch { /* gone */ } }
  }
}
