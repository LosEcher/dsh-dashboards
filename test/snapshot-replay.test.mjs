import assert from 'node:assert/strict'
import test from 'node:test'
import { makePatch, restoreSnapshot, replaySnapshot } from '../lib/snapshot-replay.mjs'

const card = (id, ageSec = 0) => ({ id, snap: { dataTs: 'fixed', data: { ageSec } } })
const first = { ts: 'one', widgets: [card('a'), card('b'), card('c')] }
const next = { ts: 'two', widgets: [card('c'), card('a', 3), card('new')] }

test('wire round trip covers order, deletion, insertion and derived fields at unchanged dataTs', () => {
  const patch = JSON.parse(JSON.stringify(makePatch(first, next)))
  assert.deepEqual(patch.changed, [card('a', 3), card('new')])
  assert.deepEqual(restoreSnapshot(first, patch), next)
  assert.equal(first.widgets[0].snap.data.ageSec, 0)
  const empty = { ts: 'three', widgets: [] }
  assert.deepEqual(restoreSnapshot(next, makePatch(next, empty)), empty)
  assert.deepEqual(restoreSnapshot(empty, makePatch(empty, first)), first)
})

test('missing baseline, stale baseline, incorrect target and invalid membership require a full response', () => {
  const patch = makePatch(first, next)
  assert.equal(restoreSnapshot(null, patch), null)
  assert.equal(restoreSnapshot(next, patch), null)
  for (const overrides of [
    { changed: [card('new')] }, { changed: [...patch.changed, card('a')] },
    { changed: [...patch.changed, card('x')] }, { order: ['c', 'c'] },
    { order: ['x'] }, { target: 'wrong' }, { meta: {} },
  ]) assert.equal(restoreSnapshot(first, { ...patch, ...overrides }), null)
  assert.throws(() => makePatch(first, { widgets: [card('x'), card('x')] }), /duplicate/)
})

test('counts initial snapshot and avoids patches larger than a compressed full frame', () => {
  const initial = replaySnapshot(null, first)
  assert.equal(initial.mode, 'initial')
  assert.equal(initial.sentGzip, initial.fullGzip)
  assert.equal(replaySnapshot(first, next).mode, 'full')
  const large = { ts: 'a', widgets: Array.from({ length: 200 }, (_, index) => card(`row-${index}`, index * 773)) }
  const result = replaySnapshot(large, { ...large, ts: 'b' })
  assert.equal(result.mode, 'patch')
  assert.ok(result.sentGzip < result.fullGzip)
})
