// The SSE parser and the reconnect backoff.
import test from 'node:test'
import assert from 'node:assert/strict'
import { SseParser, backoffMs } from '../../src/sse.js'

test('sse parser: events split across chunks, comments, CRLF, JSON data, comment-only blocks', () => {
  const p = new SseParser()
  const comments = []
  p.onComment = (c) => comments.push(c)
  const text = ': open\n\nevent: ring\ndata: {"ring":"r1","state":"ringing"}\n\n: ping\n\nevent: state\r\ndata: {"ring":"r1",\r\ndata: "state":"missed"}\r\n\r\nevent: bye\ndata: {}\n\n'
  const out = []
  for (let i = 0; i < text.length; i += 7) out.push(...p.feed(text.slice(i, i + 7)))
  assert.deepEqual(out, [
    { event: 'ring', data: { ring: 'r1', state: 'ringing' } },
    { event: 'state', data: { ring: 'r1', state: 'missed' } },
    { event: 'bye', data: {} }
  ])
  assert.deepEqual(comments, ['open', 'ping'])
  assert.deepEqual(p.feed('event: ring\ndata: {"half"'), [], 'an unfinished event waits')
  assert.deepEqual(p.feed(':1}\n\n'), [{ event: 'ring', data: { half: 1 } }])
  assert.deepEqual(p.feed('event: x\ndata: plain words\n\n'), [{ event: 'x', data: 'plain words' }], 'non-JSON data stays text')
})

test('backoff: 2 s doubling to 5 minutes with up to 20% jitter', () => {
  assert.equal(backoffMs(0, 0), 2000)
  assert.equal(backoffMs(1, 0), 4000)
  assert.equal(backoffMs(3, 0), 16000)
  assert.equal(backoffMs(20, 0), 300000)
  assert.equal(backoffMs(0, 1), 2400)
  assert.equal(backoffMs(20, 1), 360000)
})
