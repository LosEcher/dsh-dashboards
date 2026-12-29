import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSparkline } from '../lib/sparkline.mjs'

const OPTIONS = { width: 300, height: 56, pad: 3 }

test('a fixed domain keeps 10% and 90% on the same scale', () => {
  const a = buildSparkline([10], { ...OPTIONS, domain: { min: 0, max: 100 } })
  const b = buildSparkline([90], { ...OPTIONS, domain: { min: 0, max: 100 } })
  // Without a shared domain both single-value series auto-scale to the top.
  const autoA = buildSparkline([10], OPTIONS)
  const autoB = buildSparkline([90], OPTIONS)
  assert.equal(autoA.segments[0][0].y, autoB.segments[0][0].y)
  // 0–100% maps to y=48 and y=8 in the 56px-high box; the larger value is higher.
  assert.equal(a.segments[0][0].y, 48)
  assert.equal(b.segments[0][0].y, 8)
  assert.ok(a.segments[0][0].y > b.segments[0][0].y)
})

test('null keeps its time slot and splits the line instead of compressing the axis', () => {
  const chart = buildSparkline([20, null, 80], OPTIONS)
  assert.equal(chart.segments.length, 2)
  assert.deepEqual(chart.segments.map((segment) => segment.length), [1, 1])
  assert.equal(chart.segments[0][0].index, 0)
  assert.equal(chart.segments[0][0].x, 3)
  assert.equal(chart.segments[1][0].index, 2)
  assert.equal(chart.segments[1][0].x, 297)
  assert.equal(chart.lastPoint.index, 2)
  assert.equal(chart.lastValue, 80)
})

test('zero, all-missing, isolated and trailing-missing points stay distinguishable', () => {
  const zero = buildSparkline([0, 100], OPTIONS)
  assert.equal(zero.segments[0][0].y, 53)
  assert.equal(zero.segments[0][1].y, 3)

  const allMissing = buildSparkline([null, Number.NaN, Number.POSITIVE_INFINITY], OPTIONS)
  assert.deepEqual(allMissing.segments, [])
  assert.equal(allMissing.lastValue, null)
  assert.equal(allMissing.lastMissing, true)

  const isolated = buildSparkline([20, null, 80], OPTIONS)
  assert.equal(isolated.segments.length, 2)
  assert.ok(isolated.segments.every((segment) => segment.length === 1))

  const trailing = buildSparkline([10, 80, null], OPTIONS)
  assert.equal(trailing.lastValue, 80)
  assert.equal(trailing.lastPoint.index, 1)
  assert.equal(trailing.lastMissing, true)
  assert.equal(trailing.segments.length, 1)
  assert.ok(trailing.segments[0].every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)))

  const single = buildSparkline([42], OPTIONS)
  assert.equal(single.segments[0].length, 1)
  assert.equal(single.segments[0][0].x, 150)
  assert.ok(Number.isFinite(single.segments[0][0].y))
})

test('empty and non-array inputs do not invent points', () => {
  assert.deepEqual(buildSparkline([], OPTIONS).segments, [])
  assert.deepEqual(buildSparkline(null, OPTIONS).segments, [])
  assert.equal(buildSparkline([], OPTIONS).lastMissing, false)
})
