// talk_send refuses text that looks like a credential: the other side's agent is not trusted with secrets.
const PATTERNS = [
  [/-----BEGIN [A-Z ]{0,30}(PRIVATE KEY|CERTIFICATE|PGP)/, 'a private key block'],
  [/-----BEGIN/, 'a key or certificate block'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\b(ghp|gho|ghs|ghu|github_pat|glpat|xox[abprs]|sk_live|rk_live|sk-ant|sk-proj)[-_A-Za-z0-9]{16,}/, 'an API token'],
  [/\bbt_dev_[A-Za-z0-9_-]{20,}/, 'a Beintalk device token'],
  [/\bbt-talk:[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/, 'a Talkline invite (it holds the conversation key)'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'a JWT'],
  [/^\s*(export\s+)?[A-Z][A-Z0-9_]{2,}\s*=\s*['"]?[^\s'"]{16,}/m, 'a KEY=value line with a long value (.env style)'],
  [/\b(password|passwd|secret|api[_-]?key|token)\b\s*[:=]\s*['"]?[^\s'"]{8,}/i, 'a password or token assignment']
]

/** Returns null when fine, else a short description of what looked secret. */
export function findSecret (text) {
  for (const [re, what] of PATTERNS) if (re.test(text)) return what
  return null
}
