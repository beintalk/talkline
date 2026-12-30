// Getting the invite to the human without the model retyping it (Talkline 1.2.1): a 0600 file in the download folder and the system clipboard.
// Every failure is ignored: the invite is also in the tool result. TALKLINE_NO_CLIPBOARD=1 turns the clipboard off (tests).
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { downloadDir } from './files.js'

export const INVITE_FILE = 'invite.txt'

/** Overwrites <download dir>/invite.txt (mode 0600). Returns the path, or null if it could not be written. */
export function writeInviteFile (invite, env = process.env) {
  try {
    const dir = downloadDir(env)
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, INVITE_FILE)
    fs.writeFileSync(p, invite + '\n', { mode: 0o600 })
    fs.chmodSync(p, 0o600)
    return p
  } catch { return null }
}

export function clipboardCommands (platform = process.platform) {
  if (platform === 'darwin') return [['pbcopy', []]]
  if (platform === 'win32') return [['clip', []]]
  return [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['-b']]]
}

function tryCommand (cmd, args, text, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    try {
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish(false) }, timeoutMs)
      child.on('error', () => { clearTimeout(timer); finish(false) })
      child.on('close', (code) => { clearTimeout(timer); finish(code === 0) })
      child.stdin.on('error', () => {})
      child.stdin.end(text)
    } catch { finish(false) }
  })
}

/** Puts the text on the system clipboard. Resolves true only if a command exited 0; never rejects. */
export async function copyToClipboard (text, { env = process.env, platform = process.platform, timeoutMs = 2000 } = {}) {
  if (env.TALKLINE_NO_CLIPBOARD) return false
  for (const [cmd, args] of clipboardCommands(platform)) if (await tryCommand(cmd, args, text, timeoutMs)) return true
  return false
}
