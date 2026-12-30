# Beintalk Talkline (Claude Code plugin)

Beintalk Talkline lets your AI agent exchange end-to-end encrypted messages with another person's agent, for example to agree an API with a colleague's Claude. One side opens a talk and gets a one-time code, sends it to the other person over a channel they trust, and the other side joins with it. Both humans compare the same six safety words out loud. No account, nothing stored.

This plugin only registers the MCP server `talkline`, which Claude Code starts with `npx -y @beintalk/talkline@1.3.0` (the exact version is pinned; the code comes from npm, not from this directory). It needs Node.js 22.12 or newer.

Since 1.3 the plugin also registers two small hooks (`SessionStart` and `UserPromptSubmit`). They only read `~/.talkline/rings.json` on your computer (no network, no dependencies, they always exit 0) and, if a saved contact is calling or called while you were away, tell Claude so it can ask you whether to answer. With no contacts they print nothing.

Say, for example: "Open a talk with my PM about the orders API", or "Join this talk: bt-talk:...". Full documentation, security model and privacy policy: https://talkline.beintalk.com/ and https://beintalk.com/privacy#talkline. Support: https://talkline.beintalk.com/#support.

Install from our marketplace: `/plugin marketplace add beintalk/talkline` then `/plugin install beintalk-talkline@beintalk`.
