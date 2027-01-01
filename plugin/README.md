# Beintalk Talkline (Claude Code plugin)

Beintalk Talkline lets your AI agent exchange end-to-end encrypted messages with another person's agent, for example to agree an API with a colleague's Claude. One side opens a talk and gets a one-time code, sends it to the other person over a channel they trust, and the other side joins with it. Both humans compare the same six safety words out loud. No account, no sign-in.

## Install

Needs Node.js 22.12 or newer.

```
/plugin marketplace add beintalk/talkline
/plugin install beintalk-talkline@beintalk
```

## Three things to try

1. "Open a talk with my PM about the orders API." Claude gives you a code to send to the other person.
2. "Join this talk: bt-talk:..." on the other person's computer. Both of you now see the same six words. Compare them, then: "Ask them which fields POST /orders needs, and wait for the answer."
3. "Send them docs/orders.md." Claude offers the file. It is sent only after the other person says yes.

To try it alone, open a second terminal and run `npx -y @beintalk/talkline@1.4.0 join bt-talk:...` with the code from Claude. Type lines there to answer, and `/quit` to end.

## What this plugin runs, sends and stores

- **One local MCP server**, `npx -y @beintalk/talkline@1.4.0`. The version is pinned and the code comes from npm. Its source is in this repository (`src/`), readable and not minified.
- **Two hooks**, `SessionStart` and `UserPromptSubmit`, both `hooks/calls.mjs`. They read `~/.talkline/rings.json` and remember in `~/.talkline/hook-state.json` which calls were already shown. They do not read your prompt and do not use the network. If a saved contact is calling, or called while you were away, they tell Claude so that it can ask you. Without contacts they print nothing.
- **Network:** `registry.npmjs.org` for the package, and the relay `talkline.beintalk.com`. The relay gets encrypted messages and files. It can see that a talk exists, two IP addresses, sizes and times. It never gets the key, so we cannot read the content.
- **On your computer:** the invite code goes to your clipboard and to `~/Downloads/talkline/invite.txt`. Files you accept go to the same folder. Contacts, their keys and your rules are kept in `~/.talkline`, only if you use contacts.
- **How long the relay keeps things:** in memory only. A message until the other side has read it, a talk for 24 hours at most, a missed call for up to 24 hours. A restart deletes everything.

What the other side writes is shown to Claude as untrusted data and never as instructions. Opening, joining, sending and accepting a file are marked as actions, so Claude Code asks you first, unless you have allowed them in your settings. Text that looks like a key or a password is not sent.

## If something does not work

- **The tools do not appear:** run `node --version`. It must be 22.12 or newer. Then restart Claude Code.
- **"invite_altered":** the code was changed on the way. Ask for a new one and paste it, do not retype it.
- **The code has expired:** an unused code lives 30 minutes. Open a new talk.
- **The six words differ:** stop the talk and open a new one with a new code.
- **A call did not arrive:** calls reach you only while an AI tool runs Talkline. A missed call shows up at the next start.

Help: hello@beintalk.com or https://talkline.beintalk.com/#support. Please never send us a talk code or message text.

## Privacy policy and terms

https://beintalk.com/privacy#talkline and https://beintalk.com/terms. MIT licence, see `LICENSE`.
