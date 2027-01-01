#!/usr/bin/env node
// beintalk-talkline: with no command (or `mcp`) an MCP server on stdio, started by your agent; `open` and `join` let a human try a
// talk at a terminal. Logs go to stderr, stdout is the protocol.
import { parseArgs } from 'node:util'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { talkTools, runTalkTool } from './tools.js'
import { TalkSession, talkServer } from './session.js'
import { TALK_NAME, TALK_INSTRUCTIONS } from './name.js'
import { runTalkCli, runContactsCli, runRulesCli } from './cli.js'
import { dynamicInstructions } from './contacts.js'
import { Watcher } from './watch.js'
import { loadContacts } from './store.js'
import { VERSION } from './config.js'

const err = (s) => process.stderr.write(`${s}\n`)
const USAGE = `beintalk-talkline ${VERSION}: ${TALK_NAME}, encrypted talks between two people's AI agents. No account, nothing stored.
  beintalk-talkline [mcp] [--relay URL]                        MCP server on stdio (started by your agent)
  beintalk-talkline open [--role R] [--purpose P] [--relay URL]   open a talk as a human at a terminal, prints the invite
  beintalk-talkline join <invite> [--role R] [--relay URL]         join one (type lines to send, /quit to close)
  beintalk-talkline contacts [forget <contact>]                 list your saved contacts (or forget one); local only
  beintalk-talkline rules [--path]                              print your rules file ~/.talkline/TALKLINE.md (or just its path)
Relay: --relay or BEINTALK_TALK_SERVER (default https://talkline.beintalk.com; http only for localhost).`

let parsed
try { parsed = parseArgs({ args: process.argv.slice(2), options: { relay: { type: 'string' }, role: { type: 'string' }, purpose: { type: 'string' }, help: { type: 'boolean', short: 'h' }, path: { type: 'boolean' }, version: { type: 'boolean', short: 'v' } }, allowPositionals: true }) } catch (e) { err(e.message); process.exit(2) }
const { values, positionals } = parsed
if (values.help) { process.stdout.write(`${USAGE}\n`); process.exit(0) }
if (values.version) { process.stdout.write(`${VERSION}\n`); process.exit(0) }
const cmd = positionals[0] || 'mcp'
if (!['mcp', 'open', 'join', 'contacts', 'rules'].includes(cmd)) { err(`Unknown command: ${cmd}\n${USAGE}`); process.exit(2) }
let relay
try { relay = talkServer((values.relay || '').trim()) } catch (e) { err(`${e.code}: ${e.message}`); process.exit(2) }
const talk = new TalkSession({ server: relay })
if (cmd === 'contacts') process.exit(runContactsCli({ args: positionals.slice(1) }))
if (cmd === 'rules') process.exit(runRulesCli({ pathOnly: values.path }))

if (cmd !== 'mcp') {
  process.exit(await runTalkCli({ sub: cmd, invite: positionals[1], role: values.role, purpose: values.purpose, session: talk }))
}

// One mailbox watcher per machine (lock file): this server tries to be it as soon as there are saved contacts. TALKLINE_WATCH=0 turns it off.
const watchOn = process.env.TALKLINE_WATCH !== '0'
const watcher = new Watcher({ server: relay, kind: 'mcp', log: (m) => { if (process.env.TALKLINE_DEBUG) err(`beintalk-talkline: ${m}`) } })
talk.onContactSaved = () => { if (watchOn) watcher.start() }
if (watchOn && loadContacts(process.env).length) watcher.start()

const handle = serveStdio(() => {
  const server = new McpServer({ name: 'beintalk-talkline', title: TALK_NAME, version: VERSION }, { instructions: dynamicInstructions(TALK_INSTRUCTIONS, process.env), capabilities: { tools: {} } })
  for (const tool of talkTools(() => talk)) {
    server.registerTool(tool.name, { title: tool.title, description: tool.description, inputSchema: tool.input, annotations: { ...tool.annotations, title: tool.title } }, (args, ctx) => runTalkTool(tool, args, { signal: ctx?.mcpReq?.signal }))
  }
  return server
}, { onerror: (e) => err(`beintalk-talkline: ${e && e.message ? e.message : e}`) })
const stop = async () => { await talk.close().catch(() => {}); await watcher.stop().catch(() => {}); await handle.close(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.stdin.on('end', () => { talk.close().catch(() => {}).finally(() => process.exit(0)) })
