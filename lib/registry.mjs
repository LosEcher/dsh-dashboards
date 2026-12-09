/**
 * lib/registry.mjs — 第三方插件的看板卡注册表（P1 seam，2026-12-09）。
 *
 * 为什么单独一层：接受/拒绝/去重/顺序是**契约**，必须能被 `node --test` 直接咬住；
 * 在 apply 里塞一个 Map，只能靠肉眼。这里不读文件、不联网、不 import 插件其它模块
 * （groups.mjs 除外，段白名单是同一份）。
 *
 * 口径：
 *   - 注册形状 `{plugin,id,title,group,type,endpoint,refreshMs,order?,schemaVersion?}`；
 *   - `endpoint` 必须同源且以 `/plugins/<plugin>/` 开头（防外链与冒名）；
 *   - `id` 全局唯一，且不得与内置卡撞名（内置卡由调用方作为 reservedIds 传入）；
 *   - `type ∈ {table,list,stat}`、`group ∈ GROUP_ORDER`、`refreshMs ∈ [15s, 900s]`；
 *   - 拒绝**不静默**：原因记进 rejected[]，由 `/dashboards/status` 的 `registry.rejected[]` 暴露。
 *   - `registerWidget` 返回 `{ok:true,id,dispose}` 或 `{ok:false,error}`；dispose 幂等。
 */

import { GROUP_ORDER } from './groups.mjs'

export const REGISTRY_TYPES = ['table', 'list', 'stat']
export const REGISTRY_REFRESH_MIN_MS = 15_000
export const REGISTRY_REFRESH_MAX_MS = 15 * 60_000
const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/
const PLUGIN_RE = /^[a-z0-9][a-z0-9._-]*$/i
const REJECTED_CAP = 50

/**
 * 校验一条注册。返回 `null` 表示通过，否则返回人可读的拒绝原因（会被记录，不会静默）。
 * 纯函数，便于测试逐条命中。
 */
export function validateRegistration(reg) {
  if (!reg || typeof reg !== 'object' || Array.isArray(reg)) return 'registration must be an object'
  const { plugin, id, title, group, type, endpoint, refreshMs } = reg
  if (typeof plugin !== 'string' || !PLUGIN_RE.test(plugin)) return 'plugin must be a plugin id'
  if (typeof id !== 'string' || !ID_RE.test(id)) return 'id must be kebab-case (2-64 chars)'
  if (typeof title !== 'string' || title.trim() === '') return 'title is required'
  if (!REGISTRY_TYPES.includes(type)) return `type must be one of ${REGISTRY_TYPES.join('|')}`
  if (!GROUP_ORDER.includes(group)) return `group must be one of ${GROUP_ORDER.join('|')}`
  if (typeof endpoint !== 'string') return 'endpoint is required'
  if (endpoint.includes('://') || endpoint.startsWith('//')) return 'endpoint must be a same-origin path'
  if (!endpoint.startsWith(`/plugins/${plugin}/`)) return `endpoint must start with /plugins/${plugin}/`
  if (endpoint.includes('?') || endpoint.includes('#')) return 'endpoint must not carry query or hash'
  const ms = Number(refreshMs)
  if (!Number.isFinite(ms)) return 'refreshMs must be a number'
  if (ms < REGISTRY_REFRESH_MIN_MS || ms > REGISTRY_REFRESH_MAX_MS) {
    return `refreshMs must be within ${REGISTRY_REFRESH_MIN_MS}-${REGISTRY_REFRESH_MAX_MS}ms`
  }
  if (reg.order != null && !Number.isFinite(Number(reg.order))) return 'order must be a number'
  if (reg.schemaVersion != null && !Number.isInteger(Number(reg.schemaVersion))) return 'schemaVersion must be an integer'
  return null
}

/**
 * 创建注册表。
 * @param {{reservedIds?: Set<string>|string[], onChange?: () => void}} [options]
 *   reservedIds 内置卡 id（撞名即拒绝）；onChange 在注册/撤销后触发（用于同步动态 poller）。
 */
export function createWidgetRegistry({ reservedIds = new Set(), onChange = () => {} } = {}) {
  const reserved = reservedIds instanceof Set ? reservedIds : new Set(reservedIds ?? [])
  const widgets = new Map()
  const rejected = []

  function recordReject(reg, reason) {
    const entry = {
      plugin: typeof reg?.plugin === 'string' ? reg.plugin : null,
      id: typeof reg?.id === 'string' ? reg.id : null,
      reason,
      at: new Date().toISOString(),
    }
    rejected.push(entry)
    if (rejected.length > REJECTED_CAP) rejected.splice(0, rejected.length - REJECTED_CAP)
    return { ok: false, error: reason }
  }

  function register(reg) {
    const reason = validateRegistration(reg)
    if (reason) return recordReject(reg, reason)
    if (reserved.has(reg.id)) return recordReject(reg, `id "${reg.id}" is reserved by a built-in widget`)
    if (widgets.has(reg.id)) return recordReject(reg, `id "${reg.id}" is already registered`)
    const widget = {
      id: reg.id,
      plugin: reg.plugin,
      type: reg.type,
      endpoint: reg.endpoint,
      title: reg.title.trim(),
      group: reg.group,
      refreshMs: Number(reg.refreshMs),
      order: reg.order == null ? 100 : Number(reg.order),
      schemaVersion: reg.schemaVersion == null ? 1 : Number(reg.schemaVersion),
      registered: true,
    }
    widgets.set(reg.id, widget)
    try { onChange() } catch { /* 同步失败不影响注册本身 */ }
    let disposed = false
    return {
      ok: true,
      id: reg.id,
      dispose() {
        if (disposed) return
        disposed = true
        if (widgets.delete(reg.id)) {
          try { onChange() } catch { /* 同上 */ }
        }
      },
    }
  }

  /** 注册卡（按 order 升序，同 order 按 id 稳定排序）。 */
  function listWidgets() {
    return [...widgets.values()]
      .slice()
      .sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id))
  }

  function hasEndpoint(endpoint) {
    for (const w of widgets.values()) if (w.endpoint === endpoint) return true
    return false
  }

  /** `/dashboards/status` 的 registry 块（拒绝原因永远可见，不静默）。 */
  function status() {
    return { count: widgets.size, rejected: rejected.slice(-20) }
  }

  return { register, listWidgets, hasEndpoint, status, rejected: () => rejected.slice() }
}
