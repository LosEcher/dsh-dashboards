/**
 * aggregateSamples 的测试：bucket 平均、null 断档、resume 跳过、窗口外丢弃、空输入。
 * 判据必须与运行机器的时区/当前时间无关（now 注入）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateSamples, newestSampleTs } from '../lib/fleet-history.mjs'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const at = (msAgo) => new Date(NOW - msAgo).toISOString()

test('按 10min 桶平均；缺桶为 null 并计 gaps', () => {
  const rows = [
    { ts: at(10 * 60e3), cpuUsedPct: 10, memUsedPct: 50, diskUsedPct: 80, load1: 1 },
    { ts: at(10 * 60e3 - 60e3), cpuUsedPct: 30, memUsedPct: 60, diskUsedPct: 82, load1: 3 },
    // 跳过多个桶
    { ts: at(60 * 60e3), cpuUsedPct: 5, memUsedPct: 40, diskUsedPct: 70, load1: 0.5 },
  ]
  const r = aggregateSamples(rows, { now: NOW, windowMs: 2 * 3600e3, bucketMs: 10 * 60e3 })
  assert.equal(r.samples, 3)
  const avg = r.points.find((p) => p && p.cpu === 20)
  assert.ok(avg, '两条同桶样本必须平均成 cpu=20')
  assert.equal(avg.mem, 55)
  assert.equal(avg.disk, 81)
  assert.equal(avg.load, 2)
  assert.equal(r.points[r.points.length - 1], null, '当前未满桶的末端是 null（不是编 0）')
  assert.equal(r.gaps > 0, true)
  assert.equal(r.points.length, 2 * 3600e3 / 600e3 + 1)
})

test('resume 行不参与平均，但时间窗内仍不产生假点', () => {
  const rows = [
    { ts: at(20 * 60e3), kind: 'resume', gapSec: 400 },
    { ts: at(20 * 60e3), cpuUsedPct: 12, memUsedPct: 30, diskUsedPct: 60, load1: 0.2 },
  ]
  const r = aggregateSamples(rows, { now: NOW, windowMs: 3600e3, bucketMs: 600e3 })
  assert.equal(r.samples, 1)
})

test('窗口外 / 未来 / 坏 ts 丢弃', () => {
  const rows = [
    { ts: at(48 * 3600e3), cpuUsedPct: 99 },
    { ts: 'not-a-date', cpuUsedPct: 99 },
    { ts: new Date(NOW + 3600e3).toISOString(), cpuUsedPct: 99 },
    { ts: at(60e3), cpuUsedPct: 7, memUsedPct: 8, diskUsedPct: 9, load1: 1 },
  ]
  const r = aggregateSamples(rows, { now: NOW, windowMs: 3600e3, bucketMs: 600e3 })
  assert.equal(r.samples, 1)
  assert.equal(r.points.find((p) => p && p.cpu === 7)?.cpu, 7)
})

test('空输入：点全是 null，不编 0', () => {
  const r = aggregateSamples([], { now: NOW, windowMs: 3600e3, bucketMs: 600e3 })
  assert.equal(r.samples, 0)
  assert.ok(r.points.every((p) => p === null))
  assert.equal(r.gaps, r.points.length)
})

test('newestSampleTs：空源返回 null，不伪造 now', () => {
  assert.equal(newestSampleTs([]), null)
  assert.equal(newestSampleTs(null), null)
  assert.equal(newestSampleTs([{ ts: 'bad' }, {}]), null)
  const ts = (s) => Date.parse(s)
  assert.equal(newestSampleTs([{ ts: '2026-12-10T01:00:00Z' }, { ts: '2026-12-10T02:00:00Z' }]), ts('2026-12-10T02:00:00Z'))
})
