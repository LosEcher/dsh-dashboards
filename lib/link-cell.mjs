/**
 * lib/link-cell.mjs — TableCard 单元格的纯 helper（2026-12-10 链接 cell）。
 *
 * 为什么放在 lib 而不是组件里：`isCell` / `cellText` / 链接安全判定都是**契约** ——
 * 什么算 cell、什么 href 能变成可点链接，直接决定表格怎么渲染；写成纯函数才能被
 * `node --test` 咬住，也能让第三方插件按同一份语义产出 `{text, href}`。
 *
 * 链接边界（安全）：
 *   - 只接受绝对 `http:` / `https:` URL；
 *   - `javascript:` / `data:` / `mailto:` / 协议相对 `//host` / 相对路径 / 空白串
 *     / 非字符串 ⇒ 返回 null，单元格**按纯文本渲染**（不降级成半可点，也不隐藏文字）。
 */

/** 注释里说明：cell 的显示文本字段优先 `text`，兼容 `label`。 */
const TEXT_KEYS = ['text', 'label']

/**
 * 是否是 cell 对象（`{text|label, status?, href?}`）。
 * 字符串/数字/布尔/null 都不算 cell。
 */
export function isCell(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  for (const key of TEXT_KEYS) {
    if (typeof value[key] === 'string') return true
  }
  return false
}

/**
 * 单元格显示文本。缺值一律 '—'（不把「没上报」画成 0 或空白）。
 * @param {unknown} value
 */
export function cellText(value) {
  if (value == null) return '—'
  if (typeof value === 'boolean') return value ? '✓' : '—'
  if (isCell(value)) return value.text ?? value.label ?? '—'
  return String(value)
}

/**
 * 可点链接判定：只放行绝对 http(s) URL，其余返回 null。
 * 返回规范化后的 URL（`new URL().toString()`），不可信的输入不进入 DOM。
 * @param {unknown} value
 * @returns {string | null}
 */
export function safeHref(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw === '' || /\s/.test(raw)) return null
  // 先做协议前缀白名单（new URL 对 `javascript:` 也「合法」，不能只靠它）。
  if (!/^https?:\/\//i.test(raw)) return null
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname) return null
  return url.toString()
}
