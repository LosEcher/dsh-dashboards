/**
 * dsh-usage-aggregate.py 定价与语义自测：构造 zstd 压缩的 DSH session fixture，
 * 断言 token 聚合与 CNY/USD 成本（含峰谷/周末/汇率）。
 *
 * 运行：node --test test/usage-aggregate.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../scripts/dsh-usage-aggregate.py', import.meta.url))

/** Encode one event line (epoch ms timestamps). */
const line = (obj) => JSON.stringify(obj)

function makeFixture(sessions) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-usage-test-'))
  for (const [name, events] of Object.entries(sessions)) {
    const dir = join(root, 'ws', name)
    mkdirSync(dir, { recursive: true })
    const payload = events.map(line).join('\n') + '\n'
    const zstd = execFileSync('python3', ['-c', `
import sys, zstandard
sys.stdout.buffer.write(zstandard.ZstdCompressor().compress(sys.stdin.buffer.read()))
`], { input: payload, maxBuffer: 1 << 20 })
    writeFileSync(join(dir, 'session.jsonl.zstd'), zstd)
  }
  return root
}

function run(root) {
  const out = execFileSync('python3', [SCRIPT, '--sessions-root', root], { maxBuffer: 1 << 20 })
  return JSON.parse(out.toString())
}

function runWithCache(root, cache) {
  const out = execFileSync('python3', [SCRIPT, '--sessions-root', root, '--cache', cache], { maxBuffer: 1 << 20 })
  return JSON.parse(out.toString())
}

function runForceFull(root, cache) {
  const out = execFileSync('python3', [SCRIPT, '--sessions-root', root, '--cache', cache, '--force-full'], { maxBuffer: 1 << 20 })
  return JSON.parse(out.toString())
}

/** 带任意附加参数的运行（窗口预剪枝等）。 */
function runArgs(root, cache, extra) {
  const args = [SCRIPT, '--sessions-root', root]
  if (cache) args.push('--cache', cache)
  args.push(...extra)
  return JSON.parse(execFileSync('python3', args, { maxBuffer: 1 << 20 }).toString())
}

/** 把 session 文件 mtime 改成指定 epoch ms（模拟「窗口外的历史会话」）。 */
function setMtime(root, name, ms) {
  const p = join(root, 'ws', name, 'session.jsonl.zstd')
  utimesSync(p, ms / 1000, ms / 1000)
  return p
}

const readCache = (p) => JSON.parse(readFileSync(p, 'utf8'))
const writeCache = (p, c) => writeFileSync(p, JSON.stringify(c))

/** 重写某 session 文件（追加事件；zstd 整文件重压，mtime 必变）。 */
function rewriteSession(root, name, events) {
  const payload = events.map(line).join('\n') + '\n'
  const zstd = execFileSync('python3', ['-c', `
import sys, zstandard
sys.stdout.buffer.write(zstandard.ZstdCompressor().compress(sys.stdin.buffer.read()))
`], { input: payload, maxBuffer: 1 << 20 })
  writeFileSync(join(root, 'ws', name, 'session.jsonl.zstd'), zstd)
}

test('aggregate prices DeepSeek usage with peak/off-peak, weekend and CNY conversion', () => {
  const s = (ts, input, cacheRead, output) => [
    { type: 'request/header', time: ts, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } } } },
    { type: 'assistant/message', time: ts, data: { usage: { inputTokens: input, cacheReadTokens: cacheRead, outputTokens: output } } },
  ]
  const root = makeFixture({
    // 2026-08-17 Mon 23:00 Beijing — weekday off-peak
    a: s(1787036400000, 100_000, 800_000, 50_000),
    // 2026-08-17 Mon 10:00 Beijing — weekday peak (x2)
    b: s(1787004000000, 100_000, 800_000, 50_000),
    // 2026-08-22 Sat 10:00 Beijing — weekend BEFORE flat rule (8/23): still peak
    c: s(1787378400000, 100_000, 800_000, 50_000),
    // 2026-08-23 Sun 10:00 Beijing — weekend AFTER flat rule: off-peak
    d: s(1787464800000, 100_000, 800_000, 50_000),
  })
  try {
    const d = run(root)
    const t = d.totals
    assert.equal(t.modelResponseCount, 4)
    // prompt = net cache-miss input (no double subtraction)
    assert.equal(t.promptTokens, 400_000)
    assert.equal(t.cacheReadTokens, 3_200_000)
    assert.equal(t.completionTokens, 200_000)
    assert.equal(t.totalTokens, 3_800_000)
    // cacheHitRate = cacheRead/(cacheRead + net-miss prompt) = 3.2M/3.6M（与 los usage-summary 同口径）
    assert.ok(Math.abs(t.cacheHitRate - 3_200_000 / 3_600_000) < 0.000001, `hitRate=${t.cacheHitRate}`)
    // One event off-peak (x1), two peak (x2), one weekend-flat (x1):
    // per event base CNY = 0.1M*1.5 + 0.8M*0.05 + 0.05M*4.5 = 0.15+0.04+0.225 = 0.415
    // total CNY = 0.415 * (1 + 2 + 2 + 1) = 2.49
    assert.ok(Math.abs(t.estimatedCostCny - 2.49) < 0.001, `cny=${t.estimatedCostCny}`)
    assert.ok(Math.abs(t.estimatedCostUsd - 2.49 / 6.8) < 0.001, `usd=${t.estimatedCostUsd}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('aggregate skips unpriced routes but still counts tokens', () => {
  const ts = 1787036400000
  const root = makeFixture({
    x: [
      { type: 'request/header', time: ts, data: { header: { config: { provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' } } } },
      { type: 'assistant/message', time: ts, data: { usage: { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500 } } },
    ],
  })
  try {
    const d = run(root)
    const t = d.totals
    assert.equal(t.modelResponseCount, 1)
    assert.equal(t.totalTokens, 1500)
    assert.equal(t.costUnknownCount, 1)
    assert.equal(t.estimatedCostUsd, 0)
    assert.equal(t.cacheHitRate, 0)
    // 未计价必须能点名（防「新模型名静默归零」复发）
    assert.deepEqual(d.unpricedModels, ['openrouter/nvidia/nemotron-3.5-lightning:free'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('incremental cache: 未变文件复用、变更文件重扫，聚合结果一致', () => {
  const ts = Date.now() - 3600_000
  const header = { type: 'request/header', time: ts, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } } } }
  const msg = { type: 'assistant/message', time: ts, data: { usage: { inputTokens: 100_000, cacheReadTokens: 800_000, outputTokens: 50_000 } } }
  const root = makeFixture({ a: [header, msg] })
  const cache = join(root, 'cache.json')
  try {
    const r1 = runWithCache(root, cache)
    assert.equal(r1.cacheReusedSessions, 0)
    assert.equal(r1.totals.modelResponseCount, 1)
    // 第二次：文件未变 → 全复用，输出一致
    const r2 = runWithCache(root, cache)
    assert.equal(r2.cacheReusedSessions, 1)
    assert.equal(r2.totals.modelResponseCount, 1)
    assert.deepEqual(r2.totals, r1.totals)
    assert.deepEqual(r2.byProviderModel, r1.byProviderModel)
    // 追加一条事件 → mtime 变化 → 重扫该文件，计数增长
    rewriteSession(root, 'a', [header, msg, msg])
    const r3 = runWithCache(root, cache)
    assert.equal(r3.cacheReusedSessions, 0)
    assert.equal(r3.totals.modelResponseCount, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('增量缓存 24h 校准：--force-full 全量重扫且结果一致', () => {
  const ts = Date.now() - 3600_000
  const header = { type: 'request/header', time: ts, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } } } }
  const msg = { type: 'assistant/message', time: ts, data: { usage: { inputTokens: 100_000, cacheReadTokens: 800_000, outputTokens: 50_000 } } }
  const root = makeFixture({ a: [header, msg], b: [header, msg] })
  const cache = join(root, 'cache.json')
  try {
    const r1 = runWithCache(root, cache)
    assert.equal(r1.totals.modelResponseCount, 2)
    const r2 = runWithCache(root, cache)
    assert.equal(r2.cacheReusedSessions, 2)
    // force-full：忽略缓存命中，全部重扫；结果应与增量一致
    const rf = runForceFull(root, cache)
    assert.equal(rf.cacheReusedSessions, 0)
    assert.deepEqual(rf.totals, r1.totals)
    // 校准后缓存恢复增量
    const r3 = runWithCache(root, cache)
    assert.equal(r3.cacheReusedSessions, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 2026-10-08 加固回归：窗口预剪枝 / 轮转校准 / 增量拍不推进校准计时 ──────────
// 背景：宿主用 execFile 硬超时（20s）跑本脚本。7d 窗口下一拍全量扫描 ~30s
// （1114 文件/1090MB）⇒ 被 SIGKILL ⇒ 缓存写不回去 ⇒ lastFullScanMs 永不推进 ⇒
// 每拍都超时，「DSH 消耗 7d」卡片长期显示 Command failed。
const HEADER = (ts) => ({ type: 'request/header', time: ts, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } } } })
const MSG = (ts) => ({ type: 'assistant/message', time: ts, data: { usage: { inputTokens: 100_000, cacheReadTokens: 800_000, outputTokens: 50_000 } } })
// 非整点（小时桶边界之外），便于验证「同小时算窗内」
const T_EVENT = 1787038200000

test('窗口预剪枝：mtime 早于 --from-ms 的文件跳过扫描，结果与不剪枝一致', () => {
  const root = makeFixture({ old: [HEADER(T_EVENT), MSG(T_EVENT)] })
  try {
    // 1) 无窗口（from-ms 0）⇒ 不剪枝，正常计数
    assert.equal(run(root).totals.modelResponseCount, 1)

    // 2) 文件 mtime 设为其事件时间 → 用「事件所在小时之后」的窗口 ⇒ 被剪枝
    setMtime(root, 'old', T_EVENT)
    const after = T_EVENT + 3_600_000
    const pruned = runArgs(root, null, ['--from-ms', String(after)])
    assert.equal(pruned.windowPrunedFiles, 1)
    assert.equal(pruned.scannedSessions, 0)
    assert.equal(pruned.totals.modelResponseCount, 0)

    // 3) 同样窗口但关闭剪枝：不剪枝，仅靠窗口过滤兜底 ⇒ 结果必须一致（剪枝只是优化）
    const noPrune = runArgs(root, null, ['--from-ms', String(after), '--no-window-prune'])
    assert.equal(noPrune.windowPrunedFiles, 0)
    assert.equal(noPrune.scannedSessions, 1)
    assert.equal(noPrune.totals.modelResponseCount, 0)

    // 4) 窗口起点早于 mtime ⇒ 不剪枝且事件落在窗内
    const inWindow = runArgs(root, null, ['--from-ms', String(T_EVENT - 1)])
    assert.equal(inWindow.windowPrunedFiles, 0)
    assert.equal(inWindow.totals.modelResponseCount, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('裁剪历史桶后，近期查询命中，跨界查询重扫，旧版缓存不冒充完整结果', () => {
  const recent = Date.now() - 3600_000
  const old = recent - 100 * 86400_000
  const root = makeFixture({ a: [HEADER(old), MSG(old), HEADER(recent), MSG(recent)] })
  const cache = join(root, 'cache.json')
  try {
    const full = run(root)
    assert.equal(full.totals.modelResponseCount, 2)
    assert.deepEqual(runWithCache(root, cache).totals, full.totals)
    const stored = readCache(cache)
    const [entry] = Object.values(stored.files)
    assert.equal(Object.keys(entry.perHour).length, 1)
    assert.equal(entry.prunedThroughHour, Math.floor(old / 3600_000))
    const narrow = runArgs(root, cache, ['--from-ms', String(recent)])
    assert.equal(narrow.cacheReusedSessions, 1)
    assert.equal(narrow.totals.modelResponseCount, 1)
    const wide = runArgs(root, cache, ['--from-ms', String(old)])
    assert.equal(wide.cacheReusedSessions, 0)
    assert.deepEqual(wide.totals, full.totals)
    assert.deepEqual(wide.byProviderModel, full.byProviderModel)
    delete entry.prunedThroughHour
    writeCache(cache, stored)
    const legacy = runWithCache(root, cache)
    assert.equal(legacy.cacheReusedSessions, 0)
    assert.deepEqual(legacy.totals, full.totals)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('渐进落盘必须在本轮合并之后，不能漏掉第 64 个文件的历史桶', () => {
  const old = Date.now() - 100 * 86400_000
  const root = makeFixture({ original: [HEADER(old), MSG(old)] })
  try {
    for (let index = 1; index < 64; index++) {
      const dir = join(root, 'ws', String(index))
      mkdirSync(dir)
      copyFileSync(join(root, 'ws', 'original', 'session.jsonl.zstd'), join(dir, 'session.jsonl.zstd'))
    }
    const full = run(root)
    assert.equal(full.totals.modelResponseCount, 64)
    const cached = runWithCache(root, join(root, 'cache.json'))
    assert.deepEqual(cached.totals, full.totals)
    assert.deepEqual(cached.byProviderModel, full.byProviderModel)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('轮转校准：被中断（部分条目已重扫）后下一拍接着扫，结果不重不漏且校准收敛', () => {
  const ts = Date.now() - 3600_000
  const events = [HEADER(ts), MSG(ts)]
  const root = makeFixture({ a: events, b: events, c: events })
  const cache = join(root, 'cache.json')
  try {
    const base = runWithCache(root, cache)
    assert.equal(base.totals.modelResponseCount, 3)

    // 伪造「24h 校准已开始、只重扫了 a 就被 SIGKILL」的缓存状态
    const c = readCache(cache)
    const started = Date.now()
    c.lastFullScanMs = Date.now() - 25 * 3600_000 // 已过校准周期
    c.calibrateStartedMs = started
    const paths = Object.keys(c.files)
    assert.equal(paths.length, 3)
    c.files[paths[0]].at = started // 本周期内已重扫
    c.files[paths[1]].at = started - 60_000
    c.files[paths[2]].at = started - 60_000
    writeCache(cache, c)

    // 恢复拍：只重扫未完成的 2 个，结果与基线一致（不重复计入）
    const resumed = runWithCache(root, cache)
    assert.equal(resumed.cacheReusedSessions, 1)
    assert.equal(resumed.calibrating, true)
    assert.deepEqual(resumed.totals, base.totals)
    assert.deepEqual(resumed.byProviderModel, base.byProviderModel)

    // 再一拍：周期内条目齐了 ⇒ 校准完成，恢复纯增量
    const done = runWithCache(root, cache)
    assert.equal(done.calibrating, false)
    assert.equal(done.cacheReusedSessions, 3)
    assert.deepEqual(done.totals, base.totals)
    assert.equal(readCache(cache).calibrateStartedMs, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('增量拍不推进全量校准计时（否则 24h 校准永不触发）', () => {
  const root = makeFixture({ a: [HEADER(T_EVENT), MSG(T_EVENT)] })
  const cache = join(root, 'cache.json')
  try {
    runWithCache(root, cache)
    const after = readCache(cache).lastFullScanMs
    assert.ok(after > 0, '首次运行必须记录一次全量校准完成')
    runWithCache(root, cache)
    assert.equal(readCache(cache).lastFullScanMs, after, '普通增量拍不得改写 lastFullScanMs')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 2026-10-09 计费审计回归 ────────────────────────────────────────────────
// 背景：docs/audits/2026-10-09-billing-cost-audit.md。站点 2026-09-10 12:00 起
// 把 flash 改名为 deepseek-flash 并同步降价，原实现定价 key 只有旧名
// deepseek-v4-flash ⇒ 2026-09-12 起全部落进未计价分支，卡片成本恒为 $0。
// 夹具 token 组合固定（净 miss 输入 100k / 缓存读 800k / 输出 50k）：
//   8/17 版单价 (1.5, 4.5, 0.05) 空闲 = 0.415 CNY，高峰 = 0.830
//   9/10 版单价 (1.0, 4.0, 0.02) 空闲 = 0.316 CNY，高峰 = 0.632
const TOK = { inputTokens: 100_000, cacheReadTokens: 800_000, outputTokens: 50_000 }
const ev = (ts, model) => [
  { type: 'request/header', time: ts, data: { header: { config: { provider: 'deepseek-official', model } } } },
  { type: 'assistant/message', time: ts, data: { usage: TOK } },
]
const near = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 0.001, `${label}: ${actual} != ${expected}`)

test('定价纪元：9/10 12:00 起新名与旧名同价（新价），之前用旧价', () => {
  const root = makeFixture({
    newName: ev(1789905600000, 'deepseek-flash'),        // 09-20 Sun 20:00 空闲
    legacyName: ev(1789905600000, 'deepseek-v4-flash'),  // 同刻旧名 ⇒ 兼容路由，必须同价
    oldEra: ev(1788264000000, 'deepseek-v4-flash'),      // 09-01 Tue 20:00 空闲（改价前）
  })
  try {
    const d = run(root)
    assert.equal(d.pricingAsOf, '2026-09-10')
    assert.equal(d.totals.modelResponseCount, 3)
    assert.equal(d.totals.costUnknownCount, 0, '新模型名不得再落进未计价分支')
    assert.deepEqual(d.unpricedModels, [])
    // 新纪元两条 0.316 + 旧纪元一条 0.415 = 1.047（若误用单一价表会得 0.948 或 1.245）
    near(d.totals.estimatedCostCny, 0.316 * 2 + 0.415, 'era-aware CNY')
    near(d.totals.estimatedCostUsd, (0.316 * 2 + 0.415) / 6.8, 'era-aware USD')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('峰谷：法定节假日全天空闲、非节假日工作日高峰、8/17 前不启用峰谷', () => {
  const root = makeFixture({
    nationalDay: ev(1790820000000, 'deepseek-flash'),   // 10-01 Thu 10:00 国庆 ⇒ 空闲
    midAutumn: ev(1790301600000, 'deepseek-flash'),     // 09-25 Fri 10:00 中秋 ⇒ 空闲
    normalThu: ev(1791424800000, 'deepseek-flash'),     // 10-08 Thu 10:00 非节假日 ⇒ 高峰 ×2
    prePeakEra: ev(1786672800000, 'deepseek-v4-flash'), // 08-14 Fri 10:00 峰谷生效前 ⇒ ×1
  })
  try {
    const d = run(root)
    assert.equal(d.totals.costUnknownCount, 0)
    near(d.totals.estimatedCostCny, 0.316 + 0.316 + 0.632 + 0.415, 'holiday-aware CNY')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
