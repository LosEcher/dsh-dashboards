/**
 * etag.mjs — `/dashboards/snapshot` 的稳定 ETag（纯函数，可单测）。
 *
 * 为什么不用整个 body 的 hash：body 外层 `ts` 每次请求都变；data 里还有
 * `ageSec` 这类“读的时候才算出”的派生字段。按它们算 ETag ⇒ 永远不命中。
 * 这里只用**数据身份**：卡配置 + 每个 poller 的 `dataTs`（最近一次成功采集）+
 * 错误/过期标记。poller 成功才推进 dataTs（lib/poller.mjs），所以身份稳定。
 *
 * 2026-12-10：fleetAdapter 原来把 dataTs 写成 now（每次读都“新数据”），
 * 会让 ETag 对所有请求都失效；已改成“最新心跳样本的 ts”。
 *
 * ⚠️ 实测边界（2026-12-10，评审期间）：看板 poller 错峰刷新，15s 连续 12 次请求
 * **全部 200、0 次 304**。全局 ETag 只是 best-effort，不是带宽优化；
 * 真正要省传输得做 per-widget 增量（客户端带 id→rev，宿主只回变化的卡）。
 */
import { createHash } from 'node:crypto'

const hasData = (snap) => (snap && snap.data !== null && snap.data !== undefined ? 1 : 0)

export function snapshotEtag(items) {
  const list = Array.isArray(items) ? items : []
  const stable = list.map((w) => [
    String(w?.id ?? ''),
    String(w?.title ?? ''),
    String(w?.type ?? ''),
    String(w?.endpoint ?? ''),
    Number(w?.refreshMs ?? 0),
    w?.snap?.dataTs ?? null,
    w?.snap?.error ?? null,
    w?.snap?.stale === true,
    w?.snap?.deadlineExceeded === true,
    hasData(w?.snap),
  ])
  return `"${createHash('sha1').update(JSON.stringify(stable)).digest('hex').slice(0, 16)}"`
}
