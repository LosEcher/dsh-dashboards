/**
 * fleet-history.mjs — 远端 24h 趋势的纯聚合（无 IO，可单测）。
 *
 * 输入是 fleet-probe 的样本行（`~/.dsh/storages/dashboards/<host>/samples/YYYYMMDD.jsonl`），
 * 每行形如 {ts, host, platform, load1, cpuUsedPct, memUsedPct, diskUsedPct, ...}；
 * `kind:"resume"` 是采集中断记录，不参与指标平均，但仍占一个“断档”位。
 *
 * 输出固定 bucket 宽度的点（缺失桶用 null 占位）——图表断开而不是把两端直连；
 * 24h/10min = 144 点，对 300px 宽的 Sparkline 足够，且单卡三台机也只有 ~1.5KB。
 */

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

/**
 * 心跳快照的 dataTs：最新样本的 epoch ms；没有任何可用样本返回 null。
 * **空源不得用 now 冒充“刚采到”**（2026-12-10 codex 评审）。
 */
export function newestSampleTs(hosts) {
  let max = 0
  for (const h of Array.isArray(hosts) ? hosts : []) {
    const t = Date.parse(String(h?.ts ?? ''))
    if (Number.isFinite(t) && t > max) max = t
  }
  return max > 0 ? max : null
}

export function aggregateSamples(rows, { now, windowMs = 24 * 3600e3, bucketMs = 10 * 60e3 } = {}) {
  const nowMs = Number.isFinite(now) ? now : Date.now()
  const start = Math.floor((nowMs - windowMs) / bucketMs) * bucketMs
  const end = Math.floor(nowMs / bucketMs) * bucketMs
  const buckets = new Map()
  let samples = 0
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue
    const t = Date.parse(String(r.ts ?? ''))
    if (!Number.isFinite(t) || t < start || t > nowMs + 60e3) continue
    if (r.kind === 'resume') continue
    const b = Math.floor(t / bucketMs) * bucketMs
    let agg = buckets.get(b)
    if (!agg) {
      agg = { n: 0, cpu: [0, 0], mem: [0, 0], disk: [0, 0], load: [0, 0] }
      buckets.set(b, agg)
    }
    samples += 1
    agg.n += 1
    const add = (slot, v) => { if (isNum(v)) { slot[0] += v; slot[1] += 1 } }
    add(agg.cpu, r.cpuUsedPct)
    add(agg.mem, r.memUsedPct)
    add(agg.disk, r.diskUsedPct)
    add(agg.load, r.load1)
  }

  const points = []
  let gaps = 0
  const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10)
  for (let b = start; b <= end; b += bucketMs) {
    const a = buckets.get(b)
    if (!a || a.n === 0) { points.push(null); gaps += 1; continue }
    const avg = (slot) => (slot[1] ? slot[0] / slot[1] : null)
    points.push({
      ts: new Date(b).toISOString(),
      cpu: round1(avg(a.cpu)),
      mem: round1(avg(a.mem)),
      disk: round1(avg(a.disk)),
      load: round1(avg(a.load)),
      n: a.n,
    })
  }
  return {
    points,
    gaps,
    samples,
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(end).toISOString(),
  }
}
