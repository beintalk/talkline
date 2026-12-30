import { TalkError } from './errors.js'

export const VERSION = '1.3.0'
export const USER_AGENT = `beintalk-talkline/${VERSION} (${process.platform} ${process.arch})`

/**
 * Normalises a relay address. http is allowed only for localhost, 127.0.0.1 and the hosts named in BEINTALK_DEV_HOSTS
 * (test stacks): anything else must be https.
 */
export function normalizeServer (input, env = process.env) {
  let u
  try { u = new URL(String(input)) } catch { throw new TalkError('bad_input', `Not a valid relay address: ${input}`) }
  const devHosts = String(env.BEINTALK_DEV_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || devHosts.includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new TalkError('bad_input', 'The relay must use https (http is allowed only for localhost).', { fix: 'Use an https:// address.' })
  }
  if (u.username || u.password) throw new TalkError('bad_input', 'No credentials in the relay address.')
  return u.origin
}
