// The website's six words are the words the program shows.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { of, example } from '../../site/words.js'
import { safetyCode, b64urlDecode, makeInvite, newSecret } from '../../src/seal.js'

test('the same code gives the same six words on the site and in the program', () => {
  for (let i = 0; i < 20; i++) {
    const code = example()
    const [room, key] = code.slice('bt-talk:'.length).split('.')
    assert.equal(of(code), safetyCode(b64urlDecode(key), room))
  }
  const secret = newSecret()
  assert.equal(of(makeInvite('abcDEF123', secret)), safetyCode(secret, 'abcDEF123'))
})
test('another character, other words; no code, no words', () => {
  const code = example()
  const other = code.slice(0, 12) + (code[12] === 'A' ? 'B' : 'A') + code.slice(13)
  assert.notEqual(of(other), of(code))
  for (const no of ['', 'hello', 'bt-talk:abc']) assert.equal(of(no), null)
})
