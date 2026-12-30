// `beintalk-talkline open|join`: the same conversation for a human at a terminal (handy for tests and for trying it out).
import readline from 'node:readline'
import { TALK_NAME } from './name.js'
import { Hygiene } from './hygiene.js'
import { loadContacts, forgetContact } from './store.js'
import { rulesPath, loadRulesText, TEMPLATE } from './rules.js'
import { fingerprint } from './contacts-crypto.js'
import { b64urlDecode } from './seal.js'

const say = (s) => process.stdout.write(`${s}\n`)

export async function runTalkCli ({ sub, invite, role, purpose, session }) {
  try {
    if (sub === 'open') {
      const r = await session.open({ purpose: purpose || 'a conversation', myRole: role || 'person at a terminal' })
      say(`${TALK_NAME}: send this code to the other person over a channel you trust. It works once, for 30 minutes:\n${r.invite}\nSafety code (compare out loud once they joined): ${r.safety}\nWaiting for them to join...`)
    } else if (sub === 'join') {
      if (!invite) { process.stderr.write('Give the invite: beintalk-talkline join bt-talk:...\n'); return 2 }
      const r = await session.join({ invite, myRole: role || 'person at a terminal' })
      say(`Joined. Safety code (compare out loud, stop if it differs): ${r.safety}`)
    } else {
      process.stderr.write('Usage: beintalk-talkline open [--role R] [--purpose P] | beintalk-talkline join <invite> [--role R]\nA conversation lives only while this process runs; type /quit to close it for both sides.\n')
      return 2
    }
  } catch (e) { process.stderr.write(`${e.code || 'error'}: ${e.message}${e.fix ? `\nFix: ${e.fix}` : ''}\n`); return 1 }
  const rl = readline.createInterface({ input: process.stdin })
  let done = false
  const finish = async () => { if (done) return; done = true; await session.close(); rl.close(); say('Closed.') }
  rl.on('line', async (line) => {
    if (line.trim() === '/quit') return finish()
    if (!line.trim()) return
    try { await session.send(line) } catch (e) { say(`not sent: ${e.message}`) }
  })
  rl.on('close', () => { if (!done) finish() })
  while (!done && session.state !== 'closed') {
    try {
      const r = await session.wait({ timeoutSec: 25 })
      const h = new Hygiene()
      for (const ev of r.events) {
        if (ev.kind === 'hello') say(`[other side joined] role: ${h.clean(ev.role, { field: 'role' })}; purpose: ${h.clean(ev.purpose, { field: 'purpose' })}`)
        else say(`[other side] ${h.clean(ev.text, { field: 'msg' })}`)
      }
      if (h.warnings.length) say(h.warningFooter())
      if (r.closed) { say(`[${session.closedText()}]`); done = true }
    } catch (e) { say(`${e.code || 'error'}: ${e.message}`); done = true }
  }
  rl.close()
  return 0
}

/** `beintalk-talkline contacts [forget <contact>]`: the local contact book. Nothing here contacts the relay. */
export function runContactsCli ({ args = [], env = process.env }) {
  if (args[0] === 'forget') {
    if (!args[1]) { process.stderr.write('Usage: beintalk-talkline contacts forget <handle or nickname>\n'); return 2 }
    const c = forgetContact(env, args[1])
    if (!c) { process.stderr.write(`No saved contact "${args[1]}".\n`); return 1 }
    say(`Forgot ${c.nickname}. Their section in ${rulesPath(env)} was left in place.`)
    return 0
  }
  const list = loadContacts(env)
  if (!list.length) { say('No saved contacts. After a talk where both humans compared the safety words, ask your agent to save the other side (talk_save_contact).'); return 0 }
  for (const c of list) say(`${c.handle}\t${c.nickname}\tfingerprint ${fingerprint(b64urlDecode(c.pair))}\tlast call ${c.lastCallAt ? c.lastCallAt.slice(0, 10) : 'never'}`)
  return 0
}

/** `beintalk-talkline rules [--path]`: where your rules live, and what they say. */
export function runRulesCli ({ pathOnly = false, env = process.env }) {
  const p = rulesPath(env)
  if (pathOnly) { say(p); return 0 }
  const text = loadRulesText(env)
  say(text === null ? `No rules file yet (it is created from this template when you save your first contact): ${p}\n\n${TEMPLATE}` : `${p}\n\n${text}`)
  return 0
}
