/**
 * banner.mjs — 「这次刷新出了什么事」的纯函数（无 React、可单测）。
 *
 * 2026-12-10：poller 失败时**保留旧数据**并置 stale（lib/poller.mjs），但客户端原来
 * 先判 `snap.error` 就整卡替换成一行 ⚠️ —— 20 分钟前的数字被丢掉，“已过期”四个字也不出现。
 * 现在数据仍在时只加一条横幅；只有**从未拿到数据**才整卡故障。
 *
 * 三句话必须能分开（V3）：过期 / 本次超时 / 采集失败。
 * @param {{
 *   data?: unknown, ts?: string|null, dataTs?: string|null, error?: string|null,
 *   stale?: boolean, deadlineExceeded?: boolean
 * }} snap
 * @returns {null | {kind:'stale'|'timeout'|'error', lastOkAt:string|null, error:string|null}}
 */
export function snapshotBanner(snap) {
  if (!snap || typeof snap !== 'object') return null
  const hasData = snap.data !== null && snap.data !== undefined
  const lastOkAt = (typeof snap.dataTs === 'string' && snap.dataTs)
    || (typeof snap.ts === 'string' && snap.ts)
    || null
  const error = typeof snap.error === 'string' && snap.error ? snap.error : null
  if (!hasData) return error ? { kind: 'error', lastOkAt, error } : null
  if (error) return { kind: 'error', lastOkAt, error }
  if (snap.deadlineExceeded === true) return { kind: 'timeout', lastOkAt, error: null }
  if (snap.stale === true) return { kind: 'stale', lastOkAt, error: null }
  return null
}
