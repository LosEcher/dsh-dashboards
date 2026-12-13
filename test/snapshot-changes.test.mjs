import assert from 'node:assert/strict'
import test from 'node:test'
import { indexSnapshot, snapshotChanges } from '../lib/snapshot-changes.mjs'

const card = (id, overrides = {}) => ({ id, title: '测试', snap: { dataTs: 't1', data: { ageSec: 1 }, ...overrides } })
const index = (...widgets) => indexSnapshot({ widgets })
const bytes = widget => Buffer.byteLength(JSON.stringify(widget))

test('counts version changes separately from derived data drift, including UTF-8 byte cost', () => {
  const previous = index(card('a'), card('b'), card('c'))
  const derived = card('a', { data: { ageSec: 2 } })
  const stale = card('b', { stale: true })
  const added = card('d')
  const delta = snapshotChanges(previous, index(stale, derived, added))
  const all = bytes(derived) + bytes(stale) + bytes(added)
  assert.deepEqual(delta, {
    added: 1, removed: 1, reordered: true, changed: 2, changedBytes: bytes(stale) + bytes(added),
    jsonChanged: 3, jsonChangedBytes: all, cardBytes: all,
  })
})

test('unchanged cards, removal and invalid snapshots are distinct', () => {
  const first = index(card('a'))
  assert.equal(snapshotChanges(first, first).changedBytes, 0)
  assert.equal(snapshotChanges(first, index()).removed, 1)
  assert.throws(() => indexSnapshot({}), /invalid/)
  assert.throws(() => index(card('a'), card('a')), /duplicate/)
  assert.throws(() => index({}), /missing/)
})
