import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSnapshotReader } from '../lib/snapshot-reader.mjs'

function fixture() {
  const pending = []
  const events = []
  const reader = createSnapshotReader((etag, signal) => new Promise((resolve, reject) => {
    pending.push({ etag, signal, resolve, reject })
  }), value => events.push(value), error => events.push(error.message))
  return { pending, reader, events }
}

const first = { widgets: [], etag: 'v1' }
const second = { widgets: [{ id: 'new', type: 'stat' }], etag: 'v2' }

test('ticks merge and a burst of clicks queues one conditional read whose result reaches the view', async () => {
  const { pending, reader, events } = fixture()
  const done = reader.load()
  reader.load()
  reader.refresh()
  reader.refresh()
  assert.equal(pending.length, 1)
  pending[0].resolve(first)
  await Promise.resolve()
  assert.deepEqual(pending.map(item => item.etag), [null, 'v1'])
  pending[1].resolve(second)
  await done
  const tick = reader.load()
  assert.equal(pending[2].etag, 'v2')
  pending[2].resolve(null)
  await tick
  assert.deepEqual(events, [first, second, null])
})

test('both initial and queued errors reach the view without losing the accepted ETag', async () => {
  const { pending, reader, events } = fixture()
  const initial = reader.load()
  pending[0].resolve(first)
  await initial
  const done = reader.load()
  reader.refresh()
  pending[1].reject(new Error('offline'))
  await Promise.resolve()
  pending[2].reject(new Error('timeout'))
  await done
  const recovered = reader.refresh()
  assert.deepEqual(pending.map(item => item.etag), [null, 'v1', 'v1', 'v1'])
  pending[3].resolve(null)
  await recovered
  assert.deepEqual(events, [first, 'offline', 'timeout', null])
})

test('a save cancels pending work, ignores late success and starts a full read', async () => {
  const { pending, reader, events } = fixture()
  const initial = reader.load()
  pending[0].resolve(first)
  await initial
  const old = reader.load()
  reader.refresh()
  const saved = reader.afterSave()
  assert.equal(pending[1].signal.aborted, true)
  assert.equal(pending[2].etag, null)
  pending[1].resolve(first)
  await old
  reader.load()
  assert.equal(pending.length, 3)
  pending[2].resolve(second)
  await saved
  assert.deepEqual(events, [first, second])
})

test('unmount cancels active and queued work and suppresses late failure', async () => {
  const { pending, reader, events } = fixture()
  const done = reader.load()
  reader.refresh()
  reader.dispose()
  assert.equal(pending[0].signal.aborted, true)
  pending[0].reject(new Error('cancelled'))
  await done
  await reader.load()
  assert.equal(pending.length, 1)
  assert.deepEqual(events, [])
})
