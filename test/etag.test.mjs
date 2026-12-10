/**
 * snapshotEtag 的测试：只认数据身份，不被外层 ts / ageSec 这类派生字段带偏。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { snapshotEtag } from '../lib/etag.mjs'

const widget = (over = {}) => ({
  id: 'fleet-services',
  title: '设备服务',
  type: 'table',
  endpoint: '/dashboards/inventory/services',
  refreshMs: 60000,
  snap: { dataTs: '2026-12-10T06:00:00Z', data: { tables: [] }, error: null, stale: false },
  ...over,
})

test('同一份数据身份 ⇒ 同一个 ETag（外层 ts 不参与）', () => {
  const a = snapshotEtag([widget(), { id: 'x', snap: { dataTs: null, data: null } }])
  const b = snapshotEtag([widget(), { id: 'x', snap: { dataTs: null, data: null } }])
  assert.equal(a, b)
  assert.match(a, /^"[0-9a-f]{16}"$/)
})

test('dataTs / 错误 / 过期 / 配置变化 ⇒ ETag 变化', () => {
  const base = snapshotEtag([widget()])
  assert.notEqual(snapshotEtag([widget({ snap: { dataTs: '2026-12-10T06:01:00Z', data: {}, error: null, stale: false } })]), base)
  assert.notEqual(snapshotEtag([widget({ snap: { dataTs: '2026-12-10T06:00:00Z', data: {}, error: 'boom', stale: false } })]), base)
  assert.notEqual(snapshotEtag([widget({ snap: { dataTs: '2026-12-10T06:00:00Z', data: {}, error: null, stale: true } })]), base)
  assert.notEqual(snapshotEtag([widget({ title: '改名了' })]), base)
  assert.notEqual(snapshotEtag([widget({ refreshMs: 30000 })]), base)
})

test('顺序与数量参与（卡片顺序变了不能 304）', () => {
  const a = snapshotEtag([widget(), widget({ id: 'b' })])
  const b = snapshotEtag([widget({ id: 'b' }), widget()])
  assert.notEqual(a, b)
  assert.notEqual(snapshotEtag([]), a)
  assert.equal(snapshotEtag(undefined), snapshotEtag([]))
})
