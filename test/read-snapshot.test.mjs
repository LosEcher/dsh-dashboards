import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSnapshot } from '../lib/read-snapshot.mjs'

test('snapshot transport receives the lifecycle cancellation signal', async context => {
  const controller = new AbortController()
  context.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const reading = readSnapshot(null, controller.signal)
  controller.abort()
  await assert.rejects(reading, { name: 'AbortError' })
})

test('only validated snapshots may replace the widget list and its validator', async context => {
  const replies = [
    Response.json({ widgets: [] }, { headers: { etag: 'valid' } }),
    Response.json({}, { headers: { etag: 'broken' } }),
    Response.json({ widgets: [null] }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 304 }),
    new Response(null, { status: 304 }),
    Response.json({ widgets: [{ id: 'one', type: 'stat' }] }),
  ]
  const request = context.mock.method(globalThis, 'fetch', async () => replies.shift())
  const first = await readSnapshot(null)
  assert.deepEqual(first, { widgets: [], etag: 'valid' })
  await assert.rejects(readSnapshot(first.etag), /Invalid dashboard snapshot/)
  await assert.rejects(readSnapshot(first.etag), /Invalid dashboard snapshot/)
  await assert.rejects(readSnapshot(first.etag), /503/)
  assert.equal(await readSnapshot(first.etag), null)
  assert.equal(request.mock.calls[4].arguments[1].headers['if-none-match'], 'valid')
  await assert.rejects(readSnapshot(null), /304/)
  assert.equal((await readSnapshot(first.etag)).etag, null)
})
