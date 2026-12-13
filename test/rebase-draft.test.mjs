import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rebaseRemovals, rebaseTargets, summarizeTargetConflict, summarizeWidgetConflict } from '../lib/rebase-draft.mjs'

const keep = { name: 'keep', port: 1 }
const change = { name: 'change', port: 2 }
const added = { name: 'added', port: 3 }
const changed = { ...change, port: 4 }

test('preserves independent additions and does not resurrect remote deletions', () => {
  assert.deepEqual(rebaseTargets([keep, change], [keep, added], [change, { name: 'other', port: 5 }]), [{ name: 'other', port: 5 }, added])
  assert.deepEqual(rebaseTargets([keep, change], [keep], [keep]), [keep])
  assert.deepEqual(rebaseTargets([keep], [keep, added], [keep, added]), [keep, added])
})

test('refuses overlapping edits, duplicate identities, and implicit reset', () => {
  assert.equal(rebaseTargets([keep, change], [keep], [keep, changed]), null)
  assert.equal(rebaseTargets([keep], [keep, change], [keep, changed]), null)
  assert.equal(rebaseTargets([keep], [keep], [keep, keep]), null)
  assert.equal(rebaseTargets([keep], [], [keep, added]), null)
  assert.equal(rebaseTargets([keep, change], [keep], [change]), null)
})

test('widget removals only survive for unchanged cards', () => {
  const card = { id: 'card', title: 'original', endpoint: '/example' }
  const removed = new Set(['card'])
  assert.deepEqual(rebaseRemovals([card], removed, [card]), removed)
  assert.deepEqual(rebaseRemovals([card], removed, []), new Set())
  assert.equal(rebaseRemovals([card], removed, [{ ...card, title: 'new' }]), null)
})

test('refuses invalid targets before host sanitization and recognizes the default host', () => {
  for (const target of [{ name: ' keep ', port: 42 }, { name: 'bad', port: 0 }, { name: 'bad', port: 65536 }, { name: 'bad', url: ' ' }, { name: 'bad', port: 1.5 }]) {
    assert.equal(rebaseTargets([keep], [target], [keep]), null)
  }
  const stored = { ...added, host: '127.0.0.1' }
  assert.deepEqual(rebaseTargets([keep], [keep, added], [keep, stored]), [keep, stored])
})

test('summarizes local, remote, and overlapping conflicts without values', () => {
  assert.deepEqual(summarizeTargetConflict(
    [{ name: 'same', port: 1 }, { name: 'local', port: 2 }, { name: 'remote', port: 3 }],
    [{ name: 'same', port: 4 }, { name: 'local', port: 5 }, { name: 'remote', port: 3 }],
    [{ name: 'same', port: 6 }, { name: 'local', port: 2 }, { name: 'remote', port: 7 }],
  ), { local: ['same', 'local'], remote: ['same', 'remote'], overlap: ['same'] })
  assert.deepEqual(summarizeWidgetConflict(
    [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    [{ id: 'a', title: 'A2' }],
    [{ id: 'a', title: 'A3' }, { id: 'b', title: 'B2' }],
  ), { local: ['a', 'b'], remote: ['a', 'b'], overlap: ['a', 'b'] })
})
test('duplicate keys are unknown, field order and implicit loopback do not create differences', () => {
  const card = { id: 'card', title: 'test', endpoint: '/private' }
  const empty = { local: [], remote: [], overlap: [] }
  assert.equal(summarizeWidgetConflict([card], [], [card, card]), null)
  assert.equal(summarizeTargetConflict([keep], [keep, keep], [keep]), null)
  assert.deepEqual(summarizeWidgetConflict([card], [card], [{ title: 'test', endpoint: '/private', id: 'card' }]), empty)
  assert.deepEqual(summarizeTargetConflict([keep], [keep], [{ ...keep, host: '127.0.0.1' }]), empty)
})
