#!/usr/bin/env node
/**
 * calibrate-alerts.mjs — fleet 告警阈值校准
 *
 * 两周观察期结束后跑这个，不要手工翻 jsonl。三个数对应用户定的校准口径：
 *   1) 连续 3 个样本越线的事件次数（一天几次）
 *   2) 每次事件持续多久（短于一小时的多半不该通知）
 *   3) 接近但没触发的情况（run 长度=2，供人工核对「该报没报」）
 *
 * 用法：
 *   node scripts/calibrate-alerts.mjs                 # 默认读 ~/.dsh/storages/dashboards，最近 14 天
 *   node scripts/calibrate-alerts.mjs --days 30
 *   node scripts/calibrate-alerts.mjs --json          # 机器可读
 *
 * 判定口径与插件保持一致：连续 3 个样本越线才算事件；相邻两条间隔超过 150 秒视为断档，
 * 断档会切断连续计数（否则合盖一夜会被算成一个超长事件）。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const THRESHOLDS = {
  cpuUsedPct: { warn: 80, crit: 95 },
  memUsedPct: { warn: 85, crit: 95 },
  diskUsedPct: { warn: 88, crit: 93 },
}
const RUN_MIN = 3
const GAP_BREAK_MS = 150_000

function parseArgs(argv) {
  const out = { days: 14, json: false, data: join(homedir(), '.dsh/storages/dashboards') }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--days') out.days = Number(argv[++i])
    else if (a === '--data') out.data = argv[++i]
  }
  return out
}

function loadHost(dir, sinceMs) {
  const samplesDir = join(dir, 'samples')
  if (!existsSync(samplesDir)) return []
  const rows = []
  for (const f of readdirSync(samplesDir)) {
    if (!f.endsWith('.jsonl')) continue
    for (const line of readFileSync(join(samplesDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue
      let r
      try { r = JSON.parse(line) } catch { continue }
      const t = new Date(r.ts).getTime()
      if (!Number.isFinite(t) || t < sinceMs) continue
      rows.push({ ...r, _t: t })
    }
  }
  rows.sort((a, b) => a._t - b._t)
  return rows
}

/** 把连续越线的样本切成 run；断档或跌破阈值都切断。 */
function runsAbove(rows, key, threshold) {
  const runs = []
  let cur = null
  for (let i = 0; i < rows.length; i += 1) {
    const v = rows[i][key]
    const t = rows[i]._t
    const gapBreak = i > 0 && t - rows[i - 1]._t > GAP_BREAK_MS
    const over = typeof v === 'number' && v >= threshold
    if (gapBreak && cur) { runs.push(cur); cur = null }
    if (!over) { if (cur) { runs.push(cur); cur = null } continue }
    if (!cur) cur = { start: t, end: t, count: 0, max: -Infinity, sum: 0 }
    cur.end = t; cur.count += 1; cur.max = Math.max(cur.max, v); cur.sum += v
  }
  if (cur) runs.push(cur)
  return runs
}

function pct(arr, p) {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const sinceMs = Date.now() - args.days * 86_400_000
  const hosts = []
  if (existsSync(args.data)) {
    for (const name of readdirSync(args.data, { withFileTypes: true })) {
      if (!name.isDirectory()) continue
      if (name.name.startsWith('_')) continue
      const rows = loadHost(join(args.data, name.name), sinceMs)
      if (rows.length) hosts.push({ host: name.name, rows })
    }
  }
  if (!hosts.length) { console.log('没有找到样本'); process.exit(0) }

  const report = { generatedAt: new Date().toISOString(), days: args.days, hosts: [] }
  for (const h of hosts) {
    const first = h.rows[0]._t
    const last = h.rows[h.rows.length - 1]._t
    const spanDays = Math.max(1e-6, (last - first) / 86_400_000)
    const perMetric = {}
    for (const [key, th] of Object.entries(THRESHOLDS)) {
      const values = h.rows.map((r) => r[key]).filter((v) => typeof v === 'number')
      const warnRuns = runsAbove(h.rows, key, th.warn)
      const critRuns = runsAbove(h.rows, key, th.crit)
      const warnEvents = warnRuns.filter((r) => r.count >= RUN_MIN)
      const critEvents = critRuns.filter((r) => r.count >= RUN_MIN)
      const nearMiss = warnRuns.filter((r) => r.count === RUN_MIN - 1)
      const durationsMin = warnEvents.map((r) => (r.end - r.start) / 60_000)
      perMetric[key] = {
        threshold: th,
        samples: values.length,
        p50: pct(values, 0.5), p90: pct(values, 0.9), p99: pct(values, 0.99), max: values.length ? Math.max(...values) : null,
        warnEvents: warnEvents.length,
        critEvents: critEvents.length,
        // 跨度不足半天时日均没有意义，宁可留空也不给一个会误导的数
        eventsPerDay: spanDays >= 0.5 ? Number((warnEvents.length / spanDays).toFixed(2)) : null,
        durationMinMedian: durationsMin.length ? Number(pct(durationsMin, 0.5).toFixed(1)) : null,
        durationMinMax: durationsMin.length ? Number(Math.max(...durationsMin).toFixed(1)) : null,
        nearMiss: nearMiss.map((r) => ({
          start: new Date(r.start).toISOString(),
          count: r.count,
          max: r.max,
        })),
      }
    }
    report.hosts.push({
      host: h.host,
      samples: h.rows.length,
      spanDays: Number(spanDays.toFixed(2)),
      from: new Date(first).toISOString(),
      to: new Date(last).toISOString(),
      metrics: perMetric,
    })
  }

  if (args.json) { console.log(JSON.stringify(report, null, 2)); return }

  const L = []
  L.push('# fleet 告警阈值校准报告')
  L.push('')
  L.push('生成时间：' + report.generatedAt + '　窗口：最近 ' + args.days + ' 天')
  L.push('')
  L.push('## 数据覆盖')
  L.push('')
  L.push('| host | 样本数 | 覆盖天数 | 起 | 止 |')
  L.push('|---|---|---|---|---|')
  for (const h of report.hosts) L.push('| ' + h.host + ' | ' + h.samples + ' | ' + h.spanDays + ' | ' + h.from.slice(0, 16) + ' | ' + h.to.slice(0, 16) + ' |')
  L.push('')
  L.push('## 一、事件次数（连续 3 个样本越线）')
  L.push('')
  L.push('| host | 指标 | warn 阈值 | crit 阈值 | warn 事件 | crit 事件 | 事件/天 |')
  L.push('|---|---|---|---|---|---|---|')
  for (const h of report.hosts) {
    for (const [k, m] of Object.entries(h.metrics)) {
      L.push('| ' + h.host + ' | ' + k + ' | ' + m.threshold.warn + ' | ' + m.threshold.crit + ' | ' + m.warnEvents + ' | ' + m.critEvents + ' | ' + (m.eventsPerDay ?? '—') + ' |')
    }
  }
  L.push('')
  L.push('## 二、事件持续时间')
  L.push('')
  L.push('| host | 指标 | 事件数 | 中位持续(分钟) | 最长(分钟) |')
  L.push('|---|---|---|---|---|')
  for (const h of report.hosts) {
    for (const [k, m] of Object.entries(h.metrics)) {
      if (!m.warnEvents) continue
      L.push('| ' + h.host + ' | ' + k + ' | ' + m.warnEvents + ' | ' + (m.durationMinMedian ?? '—') + ' | ' + (m.durationMinMax ?? '—') + ' |')
    }
  }
  L.push('')
  L.push('## 三、接近但没触发（连续 2 样本越线，供人工核对）')
  L.push('')
  let near = 0
  for (const h of report.hosts) {
    for (const [k, m] of Object.entries(h.metrics)) {
      for (const n of m.nearMiss) { near += 1; L.push('- ' + h.host + ' ' + k + ' 起于 ' + n.start.slice(0, 16) + '，最高 ' + n.max + '，持续 2 个样本') }
    }
  }
  if (!near) L.push('（无）')
  L.push('')
  L.push('## 四、数值分布')
  L.push('')
  L.push('| host | 指标 | p50 | p90 | p99 | max |')
  L.push('|---|---|---|---|---|---|')
  for (const h of report.hosts) {
    for (const [k, m] of Object.entries(h.metrics)) {
      L.push('| ' + h.host + ' | ' + k + ' | ' + (m.p50 ?? '—') + ' | ' + (m.p90 ?? '—') + ' | ' + (m.p99 ?? '—') + ' | ' + (m.max ?? '—') + ' |')
    }
  }
  L.push('')
  L.push('## 怎么读')
  L.push('')
  L.push('- **事件/天 > 2**：该指标的 warn 线偏紧，考虑上调 5 个点。')
  L.push('- **中位持续时间 < 60 分钟**：这类事件大多自己会好，考虑把触发门槛从 3 个样本提到 5 个。')
  L.push('- **接近但没触发的条目多**：说明门槛偏高、漏报风险大，结合两周里实际发生的问题核对。')
  console.log(L.join('\n'))
}

main()

