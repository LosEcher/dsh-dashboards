/**
 * banner.mjs 的测试：过期 / 本次超时 / 采集失败必须分开（V3），
 * 而且有旧数据时 lastOkAt 必须保留（数字不丢，只说“这是旧的”）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { snapshotBanner } from '../lib/banner.mjs'

test('正常快照 → 没有横幅', () => {
  assert.equal(snapshotBanner({ data: { a: 1 }, ts: '2026-12-10T06:00:00Z' }), null)
  assert.equal(snapshotBanner(null), null)
})

test('从未拿到数据 + 错误 → error（整卡故障由调用方渲染）', () => {
  assert.deepEqual(snapshotBanner({ data: null, error: 'boom' }), { kind: 'error', lastOkAt: null, error: 'boom' })
  assert.equal(snapshotBanner({ data: null, error: null }), null)
})

test('有旧数据 + 采集失败 → error，但保留 lastOkAt', () => {
  const b = snapshotBanner({ data: { a: 1 }, ts: '2026-12-10T05:00:00Z', dataTs: '2026-12-10T06:00:00Z', error: 'timeout' })
  assert.equal(b.kind, 'error')
  assert.equal(b.lastOkAt, '2026-12-10T06:00:00Z')
  assert.equal(b.error, 'timeout')
})

test('stale 与 deadlineExceeded 是两句话（都不丢数据）', () => {
  const stale = snapshotBanner({ data: { a: 1 }, dataTs: '2026-12-10T06:00:00Z', stale: true })
  assert.deepEqual(stale, { kind: 'stale', lastOkAt: '2026-12-10T06:00:00Z', error: null })
  const slow = snapshotBanner({ data: { a: 1 }, ts: '2026-12-10T06:00:00Z', deadlineExceeded: true })
  assert.deepEqual(slow, { kind: 'timeout', lastOkAt: '2026-12-10T06:00:00Z', error: null })
})
