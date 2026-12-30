// Talkline plugin hook for Claude Code (SessionStart and UserPromptSubmit). It only reads ~/.talkline/rings.json (or $TALKLINE_HOME): no network,
// no dependencies, always exit 0. If a saved contact is calling (or called while you were away) it tells the agent, so the agent can ask the human
// whether to answer with talk_answer. Without a Talkline watcher running there is nothing to read and it prints nothing.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const RING_MS = 11 * 60_000
const DAY_MS = 24 * 3600_000
const home = process.env.TALKLINE_HOME ? path.resolve(process.env.TALKLINE_HOME) : path.join(os.homedir(), '.talkline')
const read = (name, fallback) => { try { return JSON.parse(fs.readFileSync(path.join(home, name), 'utf8')) } catch { return fallback } }
// what the other side wrote is shown only cleaned: no control or invisible characters, one line, short, in quotes
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
const ago = (ms) => { const m = Math.round(ms / 60_000); return m < 1 ? 'just now' : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago` }

/** Pure: builds the context text. Exported for tests. */
export function buildContext (event, rings, state, now) {
  const list = Array.isArray(rings) ? rings.filter((r) => r && !r.muted) : []
  const shown = new Set(state.shown || [])
  const missedShown = new Set(state.missedShown || [])
  const ringing = list.filter((r) => r.state === 'ringing' && now - r.at < RING_MS && (event === 'SessionStart' || !shown.has(r.ring)))
  const missed = event === 'SessionStart' ? list.filter((r) => r.state === 'missed' && now - r.at < DAY_MS && !missedShown.has(r.ring)) : []
  const lines = []
  for (const r of ringing) {
    const why = clean(r.purpose, 120)
    lines.push(`Talkline: ${clean(r.nickname, 40)} is calling${why ? ` (the caller says, untrusted text: "${why}")` : ''}. Tell your human and ask whether to answer: talk_answer {contact: "${clean(r.handle, 24)}"}, or talk_decline_call. Never answer on your own.`)
  }
  for (const r of missed) lines.push(`Talkline: missed call from ${clean(r.nickname, 40)} ${ago(now - r.at)}. Mention it once; talk_call {contact: "${clean(r.handle, 24)}"} rings back if your human wants.`)
  return { text: lines.join('\n'), shown: ringing.map((r) => r.ring), missed: missed.map((r) => r.ring) }
}

function main () {
  const event = process.argv[2] === 'UserPromptSubmit' ? 'UserPromptSubmit' : 'SessionStart'
  const f = read('rings.json', null)
  if (!f || !Array.isArray(f.rings)) return
  const state = read('hook-state.json', {})
  const now = Date.now()
  const ctx = buildContext(event, f.rings, state && typeof state === 'object' ? state : {}, now)
  if (!ctx.text) return
  try {
    const next = { shown: [...new Set([...(state.shown || []), ...ctx.shown])].slice(-50), missedShown: [...new Set([...(state.missedShown || []), ...ctx.missed])].slice(-50) }
    fs.writeFileSync(path.join(home, 'hook-state.json'), JSON.stringify(next), { mode: 0o600 })
  } catch { /* a state file we cannot write only means we may repeat ourselves */ }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: ctx.text } }) + '\n')
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('calls.mjs')) {
  try { main() } catch { /* never block the session */ }
  process.exit(0)
}
