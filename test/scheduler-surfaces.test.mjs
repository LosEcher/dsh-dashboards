/**
 * scheduler-surfaces 的测试：7 行 × 正控/负控（2026-12-10 改版）。
 *
 * 这一版最重要的三条负控：
 *   ① launchd 不能再自证：registry.count 与 jobs.length 一致 **不代表** 活着；
 *      行里的结论必须来自 SCHEDULER-STATUS.json（gate/launchdStatus），且会过期。
 *   ② `merged_rc` 只接受整数 0/1/2：null 不许被 Number() 读成 0（绿）；2 是判不了，不是红。
 *   ③ 作业 red：13/13 启用里夹着 lastStatus=failed 的，必须红并点名原因。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSchedulerSurfaces, fmtLocal, normalizeVerdict,
  ACTIVE_OVERDUE_MS, SCHEDULER_STATUS_STALE_MS, NIGHTLY_STALE_MS,
} from '../lib/scheduler-surfaces.mjs'

const NOW = Date.parse('2026-12-10T12:00:00+08:00')
const ok = (data, extra = {}) => ({ ok: true, data, ...extra })
const bad = (error) => ({ ok: false, error })
const isoAgo = (ms) => new Date(NOW - ms).toISOString()

const baseInputs = () => ({
  now: NOW,
  jobs: ok([
    { name: 'a', enabled: true, lastStatus: 'succeeded', consecutiveFailures: 0 },
    { name: 'b', enabled: true, lastStatus: 'succeeded', consecutiveFailures: 0 },
  ]),
  schedulerStatus: ok({
    observedAt: isoAgo(3600e3),
    schedulerRegistryGate: { exit: 0, problems: [] },
    launchdStatus: { exit: 0, jobs: 86, fail: 0, unknown: 0, freshnessDeclared: 78, freshnessTotal: 86 },
    automationJobs: { red: [] },
  }),
  registry: ok({ count: 2, jobs: [{}, {}] }),
  schedule: ok({ tables: { tasks: { t1: { status: 'active', record: { scheduledAt: isoAgo(60e3) } } } } }),
  nightlyPending: ok({ backlog: { gate: false, pending: 0, landed: 3, unjudged: 0 } }, { mtimeMs: NOW - 3600e3 }),
  verdicts: ok([{ ts: '2026-12-10T07:40:00Z', gate_rc: 0, routeguard_rc: 0, merged_rc: 0 }]),
  governance: ok({
    asOf: isoAgo(3600e3), closedRate: 1,
    counts: { newlyOpened: 1, newlyClosed: 1, overdue: 0, open: 0, accepted: 1, claimed: 0 },
  }),
})

const row = (snap, name) => snap.results.find((r) => r.name === name)

test('正控：7 行全绿，launchd 两行的数字来自 SCHEDULER-STATUS', () => {
  const snap = buildSchedulerSurfaces(baseInputs())
  assert.equal(snap.total, 7)
  assert.equal(snap.ok, 7)
  assert.equal(row(snap, 'launchd 注册门禁').state, 'ok')
  assert.match(row(snap, 'launchd 注册门禁').detail, /清单 2 条/)
  assert.equal(row(snap, 'launchd 作业活性').state, 'ok')
  assert.match(row(snap, 'launchd 作业活性').detail, /86 个 · 失败 0 · 判不了 0/)
})

test('负控①：launchd 门禁 exit=1 ⇒ 红并点名漂移；活性 exit=2 ⇒ 灰（判不了）', () => {
  const i = baseInputs()
  i.schedulerStatus = ok({
    observedAt: isoAgo(3600e3),
    schedulerRegistryGate: { exit: 1, problems: ['✗ com.echerlos.a', '✗ com.echerlos.b'] },
    launchdStatus: { exit: 2, jobs: 86, fail: 0, unknown: 1, freshnessDeclared: 78, freshnessTotal: 86 },
  })
  const snap = buildSchedulerSurfaces(i)
  const gate = row(snap, 'launchd 注册门禁')
  assert.equal(gate.state, 'error')
  assert.match(gate.detail, /com\.echerlos\.a/)
  const ld = row(snap, 'launchd 作业活性')
  assert.equal(ld.state, 'unknown')
  assert.equal(ld.ok, false)
  assert.equal(ld.degraded, true) // 旧客户端画黄，不画红
})

test('负控②：registry.count 一致也不能判绿——结论过期就两行都 unknown', () => {
  const i = baseInputs()
  i.schedulerStatus = ok({
    observedAt: isoAgo(SCHEDULER_STATUS_STALE_MS + 60e3),
    schedulerRegistryGate: { exit: 0, problems: [] },
    launchdStatus: { exit: 0, jobs: 86, fail: 0, unknown: 0 },
  })
  const snap = buildSchedulerSurfaces(i)
  assert.equal(row(snap, 'launchd 注册门禁').state, 'unknown')
  assert.match(row(snap, 'launchd 注册门禁').detail, /过期/)
  assert.equal(row(snap, 'launchd 作业活性').state, 'unknown')
})

test('负控③：非 verdict 退出码（127）不得当失败/通过 ⇒ unknown', () => {
  const i = baseInputs()
  i.schedulerStatus = ok({
    observedAt: isoAgo(3600e3),
    schedulerRegistryGate: { exit: 127, problems: [] },
    launchdStatus: { exit: 0, jobs: 1, fail: 0, unknown: 0 },
  })
  assert.equal(row(buildSchedulerSurfaces(i), 'launchd 注册门禁').state, 'unknown')
  assert.equal(normalizeVerdict(127), 2)
  assert.equal(normalizeVerdict(null), 2)
  assert.equal(normalizeVerdict('1'), 2)
  assert.equal(normalizeVerdict(1), 1)
})

test('负控④：作业 lastStatus=failed ⇒ 红，原因取 automationJobs.red（红榜 name 被截断也要能对上）', () => {
  const i = baseInputs()
  i.jobs = ok([
    { name: '验证资产维护（verify-cantool + verify-los，每周一 07:30）', enabled: true, lastStatus: 'failed', consecutiveFailures: 1 },
    { name: 'b', enabled: true, lastStatus: 'succeeded' },
  ])
  i.schedulerStatus = ok({
    observedAt: isoAgo(3600e3),
    schedulerRegistryGate: { exit: 0, problems: [] },
    launchdStatus: { exit: 0, jobs: 1, fail: 0, unknown: 0 },
    // 真实红榜里 name 被 forkctl 截到 ~30 字符；全等匹配会漏掉原因。
    automationJobs: { red: [{ name: '验证资产维护（verify-cantool + verify-l', reason: 'assert failed (exit 1)' }] },
  })
  const r = row(buildSchedulerSurfaces(i), 'dsh-scheduler')
  assert.equal(r.state, 'error')
  assert.match(r.detail, /验证资产维护/)
  assert.match(r.detail, /assert failed/)
})

test('负控⑤：paused / 空作业 / 只被关着', () => {
  const paused = baseInputs()
  paused.jobs = ok([{ name: 'x', enabled: true, state: 'paused', consecutiveFailures: 3 }])
  assert.equal(row(buildSchedulerSurfaces(paused), 'dsh-scheduler').state, 'error')

  const empty = baseInputs()
  empty.jobs = ok([])
  assert.equal(row(buildSchedulerSurfaces(empty), 'dsh-scheduler').state, 'unknown')

  const disabled = baseInputs()
  disabled.jobs = ok([{ name: 'x', enabled: false }])
  assert.equal(row(buildSchedulerSurfaces(disabled), 'dsh-scheduler').state, 'warn')
})

test('负控⑥：merged_rc=null 不得被 Number() 读成 0（绿）', () => {
  const i = baseInputs()
  i.verdicts = ok([{ ts: '2026-12-10T07:40:00Z', gate_rc: 0, routeguard_rc: 0, merged_rc: null }])
  const r = row(buildSchedulerSurfaces(i), 'rust 门禁')
  assert.equal(r.state, 'unknown')
  assert.equal(r.ok, false)
})

test('负控⑦：merged_rc=2 是判不了（灰），不是红', () => {
  const i = baseInputs()
  i.verdicts = ok([{ ts: '2026-12-10T07:40:00Z', gate_rc: 0, routeguard_rc: 2, merged_rc: 2 }])
  const r = row(buildSchedulerSurfaces(i), 'rust 门禁')
  assert.equal(r.state, 'unknown')
  assert.match(r.detail, /判不了/)
})

test('负控⑧：rc=1 有未过期认损 ⇒ 黄；认损过期 ⇒ 红', () => {
  const i = baseInputs()
  i.verdicts = ok([{ ts: '2026-12-10T07:40:00Z', gate_rc: 1, routeguard_rc: 1, merged_rc: 1 }])
  i.governance = ok({
    asOf: isoAgo(3600e3), acceptedItems: [{ source: 'daily-verdicts', expiresAt: new Date(NOW + 86400e3).toISOString() }],
    counts: { newlyOpened: 0, newlyClosed: 0, overdue: 0, open: 0, accepted: 1, claimed: 0 },
  })
  assert.equal(row(buildSchedulerSurfaces(i), 'rust 门禁').state, 'warn')

  i.governance = ok({
    asOf: isoAgo(3600e3), acceptedItems: [{ source: 'daily-verdicts', expiresAt: new Date(NOW - 60e3).toISOString() }],
    counts: { newlyOpened: 0, newlyClosed: 0, overdue: 0, open: 0, accepted: 1, claimed: 0 },
  })
  assert.equal(row(buildSchedulerSurfaces(i), 'rust 门禁').state, 'error')
})

test('负控⑨：夜间补丁结论过期 / 有积压', () => {
  const stale = baseInputs()
  stale.nightlyPending = ok({ backlog: { gate: false, pending: 0 } }, { mtimeMs: NOW - NIGHTLY_STALE_MS - 60e3 })
  assert.equal(row(buildSchedulerSurfaces(stale), '未落地补丁').state, 'unknown')

  const backlog = baseInputs()
  backlog.nightlyPending = ok({ backlog: { gate: true, pending: 3, landed: 5 } }, { mtimeMs: NOW - 3600e3 })
  const r = row(buildSchedulerSurfaces(backlog), '未落地补丁')
  assert.equal(r.state, 'warn')
  assert.match(r.detail, /闸门/)

  // 2026-12-10：pending:null 不得被 Number(null)=0 读成“0 张未落地”绿。
  const nullPending = baseInputs()
  nullPending.nightlyPending = ok({ backlog: { gate: false, pending: null } }, { mtimeMs: NOW - 3600e3 })
  const np = row(buildSchedulerSurfaces(nullPending), '未落地补丁')
  assert.equal(np.state, 'unknown')
  assert.equal(np.ok, false)
})

test('负控⑩：原生 schedule 过期 ⇒ 黄；治理超期 ⇒ 红', () => {
  const i = baseInputs()
  i.schedule = ok({ tables: { tasks: { t1: { status: 'active', record: { scheduledAt: new Date(NOW - ACTIVE_OVERDUE_MS - 60e3).toISOString() } } } } })
  assert.equal(row(buildSchedulerSurfaces(i), '原生 schedule').state, 'warn')

  const g = baseInputs()
  g.governance = ok({ asOf: isoAgo(3600e3), counts: { newlyOpened: 1, newlyClosed: 0, overdue: 5, open: 9, accepted: 0, claimed: 0 } })
  assert.equal(row(buildSchedulerSurfaces(g), '治理案件').state, 'error')
})

test('负控⑪：全部源读不到 ⇒ 7 行全 unknown，不得绿', () => {
  const snap = buildSchedulerSurfaces({
    now: NOW, jobs: bad('x'), schedulerStatus: bad('x'), registry: bad('x'),
    schedule: bad('x'), nightlyPending: bad('x'), verdicts: bad('x'), governance: bad('x'),
  })
  assert.equal(snap.total, 7)
  assert.equal(snap.ok, 0)
  assert.ok(snap.results.every((r) => r.state === 'unknown'))
})

test('负控⑫：台账 ts 是 UTC，fmtLocal 渲染成本地墙钟（不是 UTC 日期）', () => {
  assert.equal(fmtLocal('2026-12-09T23:40:00Z', 480), '2026-12-10 07:40')
  const i = baseInputs()
  i.verdicts = ok([{ ts: '2026-12-09T23:40:00Z', gate_rc: 0, routeguard_rc: 0, merged_rc: 0 }])
  assert.match(row(buildSchedulerSurfaces(i), 'rust 门禁').detail, /merged_rc=0/)
})
