/**
 * dsh-dashboards — '看板' tab view: widget grid driven by host-side
 * widget config (GET /dashboards/widgets). Each widget fetches its own
 * backend endpoint on its own refresh cadence.
 *
 * Theme-aware: only --dsw-alias-* design tokens (light/dark safe).
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { MarkdownText, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
// 词表唯一实现在 host 侧 lib/format.mjs（V1：新鲜度渲染成词、未来时间夹到 0）。
// 渲染层不再自建一份 —— 2026-10-28 实测两套实现已给出不同说法（`3m` vs `3 分钟前`）。
import { ago as formatAgo } from '../../lib/format.mjs'
// 「这次刷新出了什么事」是纯函数（lib/banner.mjs + test/banner.test.mjs）：过期/超时/失败三句话。
import { snapshotBanner } from '../../lib/banner.mjs'
// 分组与状态条都是纯函数（在 lib/ 里、有 test/ 咬住）：分组决定首屏看到什么，
// 在 JSX 里手写一张 map 就只能靠肉眼维护。
import { groupWidgets } from '../../lib/groups.mjs'
import { buildSnapshotStrip } from '../../lib/summary.mjs'
import { buildSparkline } from '../../lib/sparkline.mjs'
import { readSnapshot } from '../../lib/read-snapshot.mjs'
import { createSnapshotReader } from '../../lib/snapshot-reader.mjs'
import { rebaseRemovals, rebaseTargets, summarizeTargetConflict, summarizeWidgetConflict, validTarget } from '../../lib/rebase-draft.mjs'
// 表单元格语义（cell 判定/显示文本/可点链接白名单）是契约，纯函数在 lib/ 且有 test/：
// 第三方插件产出 {text, href}，这里只认绝对 http(s)，其余按纯文本渲染。
import { cellText, isCell, safeHref } from '../../lib/link-cell.mjs'
import css from './DashboardView.module.css'

/** 卡片正文超过这个高度就折叠（实测：执行节点 651px、节点信誉 740px）。
 *  240 而不是更大：grid 的行高由该行最高的卡决定，卡越高，同排矮卡下面的
 *  空洞越大（实测 320 时首屏有 150–180px 的空洞）；240 ≈ 6 行表格，够读概览。 */
const CARD_BODY_MAX = 240
/** 展开状态记在 localStorage：刷新/换面板后不该每次重新点一遍。 */
const OPEN_GROUPS_KEY = 'dsh-dashboards:open-groups:v1'
/** 宽表类型给两列宽（5 列表格塞进 340px 会横向被切，实测 353→538）。 */
const WIDE_TYPES = new Set(['matrix', 'surge', 'usage', 'table'])

function readOpenGroups(): string[] | null {
  try {
    const raw = window.localStorage.getItem(OPEN_GROUPS_KEY)
    if (!raw) return null
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return null
    return arr.filter((x): x is string => typeof x === 'string')
  } catch {
    return null
  }
}

function writeOpenGroups(keys: string[]): void {
  try {
    window.localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify(keys))
  } catch {
    // 隐私模式禁用 localStorage 时只是不记忆，不影响看板本身
  }
}

export interface WidgetConfig {
  id: string
  // 与 host 侧 DEFAULT_WIDGETS 的 type 词表对齐（少一个成员，类型就名不副实；
  // esbuild 不查类型，所以这行只能靠人维持——2026-11-19 补齐 quota/usage/reconcile）。
  type: 'stat' | 'matrix' | 'chart' | 'list' | 'feed' | 'surge' | 'packy' | 'tasks' | 'disk' | 'host' | 'fleet'
    | 'quota' | 'usage' | 'reconcile' | 'table' | 'fleetTrend'
  endpoint: string
  title: string
  refreshMs: number
}

/** 服务探活目标（host 侧 store 可编辑，PUT /dashboards/probe-targets）。 */
export interface ProbeTarget {
  name: string
  url?: string
  host?: string
  port?: number
}

interface Snapshot<T = unknown> {
  ts?: string
  dataTs?: string | null
  data?: T | null
  error?: string | null
  stale?: boolean
  deadlineExceeded?: boolean
}

const fmtUsd = (v: number | null | undefined): string => {
  if (v == null) return '—'
  if (v >= 100) return `$${v.toFixed(0)}`
  if (v >= 1) return `$${v.toFixed(2)}`
  return `$${v.toFixed(3)}`
}
const fmtTokens = (v: number | null | undefined): string => {
  if (v == null) return '—'
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)}k`
  return String(v)
}
const fmtDur = (ms: number | null | undefined): string => {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${ms.toFixed(0)}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`
}
const pct = (v: number | null | undefined): string => (v == null ? '—' : `${v.toFixed(1)}%`)

/** ── 渲染器 ──────────────────────────────────────────────────────── */

function StatCard({ data, t }: { data: unknown; t: (k: string) => string }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as {
    totals?: { estimatedCostUsd?: number; totalTokens?: number; cacheHitRate?: number | null; modelResponseCount?: number; sessionCount?: number; cacheSavingsUsd?: number }
    memory?: { totalMb?: number | null; freeMb?: number | null; availMb?: number | null; usedPct?: number | null }
    loadavg?: { load1?: number; load5?: number; load15?: number } | null
    cpu?: { usedPct?: number | null } | null
    net?: { inBps?: number | null; outBps?: number | null }
    processCount?: number | null
    byProviderModel?: { provider?: string; model?: string; costUsd?: number; calls?: number; cacheHitRate?: number | null }[]
  }
  if (d.totals) {
    const tot = d.totals
    return (
      <div>
        <div className={css.pillRow}>
          <span className={`${css.pill} ${css.pillDim}`}>{t('col.cost')} {fmtUsd(tot.estimatedCostUsd)}</span>
          <span className={`${css.pill} ${css.pillDim}`}>{t('col.tokens')} {fmtTokens(tot.totalTokens)}</span>
          <span className={`${css.pill} ${css.pillDim}`}>{t('col.cache')} {tot.cacheHitRate != null ? `${(tot.cacheHitRate * 100).toFixed(1)}%` : '—'}</span>
          <span className={`${css.pill} ${css.pillDim}`}>{t('col.calls')} {tot.modelResponseCount ?? '—'}</span>
          <span className={`${css.pill} ${css.pillDim}`}>{t('col.sessions')} {tot.sessionCount ?? '—'}</span>
          {tot.cacheSavingsUsd != null && <span className={css.pill}>缓存节省 {fmtUsd(tot.cacheSavingsUsd)}</span>}
        </div>
        {(d.byProviderModel ?? []).length > 0 && (
          <table className={css.table}>
            <thead>
              <tr><th>{t('col.model')}</th><th className={css.num}>{t('col.calls')}</th><th className={css.num}>{t('col.cost')}</th></tr>
            </thead>
            <tbody>
              {(d.byProviderModel ?? []).slice(0, 6).map((r, i) => (
                <tr key={i}>
                  <td>{r.model ?? r.provider ?? '—'}</td>
                  <td className={css.num}>{r.calls ?? '—'}</td>
                  <td className={css.num}>{fmtUsd(r.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    )
  }
  if (d.memory) {
    const mem = d.memory
    const load = d.loadavg
    return (
      <div className={css.pillRow}>
        <span className={`${css.pill} ${css.pillDim}`}>内存 {pct(mem.usedPct)}</span>
        <span className={`${css.pill} ${css.pillDim}`}>可用 {mem.availMb != null ? `${(mem.availMb / 1024).toFixed(1)}G` : '—'}/{mem.totalMb != null ? `${(mem.totalMb / 1024).toFixed(0)}G` : '—'}</span>
        <span className={`${css.pill} ${css.pillDim}`}>load {load?.load1 != null ? load.load1.toFixed(2) : '—'} / {load?.load5 != null ? load.load5.toFixed(2) : '—'}</span>
        <span className={`${css.pill} ${css.pillDim}`}>CPU {pct(d.cpu?.usedPct)}</span>
        <span className={`${css.pill} ${css.pillDim}`}>进程 {d.processCount ?? '—'}</span>
        <span className={`${css.pill} ${css.pillDim}`}>↓{d.net?.inBps != null ? `${(d.net.inBps / 1024).toFixed(0)}K` : '—'} ↑{d.net?.outBps != null ? `${(d.net.outBps / 1024).toFixed(0)}K` : '—'}</span>
      </div>
    )
  }
  return <p className={css.muted}>{t('noData')}</p>
}

interface QuotaWindow {
  scope?: string
  label?: string
  used?: number | null
  max?: number | null
  usedPercent?: number | null
  percentRemaining?: number | null
  resetsAt?: number | string | null
  unit?: string | null
}
interface QuotaChannel {
  id?: string
  label?: string
  kind?: string
  plan?: string | null
  currency?: string | null
  amount?: number | null
  amountLabel?: string | null
  meta?: string | null
  windows?: QuotaWindow[]
  health?: string
  note?: string | null
  updatedAt?: string | null
}

const fmtMoney = (v: number | null | undefined, currency?: string | null): string => {
  if (v == null || !Number.isFinite(v)) return '—'
  const sign = currency === 'CNY' ? '¥' : '$'
  const a = Math.abs(v)
  const s = currency === 'CNY' || a < 1 ? v.toFixed(2) : a >= 100 ? v.toFixed(0) : v.toFixed(2)
  return `${sign}${s}`
}

/** 窗口重置时间：相对倒计时 + 本地钟点（本地算，不加 API 调用）。 */
const fmtReset = (ts?: number | string | null): string => {
  if (ts == null) return ''
  const t = new Date(ts).getTime()
  if (!Number.isFinite(t)) return ''
  const diff = t - Date.now()
  const clock = new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  if (diff <= 0) return `${clock} 重置`
  const min = Math.ceil(diff / 60000)
  const rel = min >= 60 ? `${Math.floor(min / 60)}h${min % 60 >= 10 ? `${min % 60}m` : ''}` : `${min}m`
  return `${rel}后 · ${clock}`
}

/** AI 额度（多渠道统一视图）：/dashboards/ai-quota 的 channels[]。 */
function QuotaCard({ data }: { data: unknown }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as { channels?: QuotaChannel[] | null; errors?: string[] }
  const channels = d.channels ?? []
  const errs = (d.errors ?? []).filter(Boolean)
  const barClass = (pct: number | null | undefined) =>
    pct == null ? css.barOk : pct >= 80 ? css.barDanger : pct >= 50 ? css.barWarn : css.barOk
  const healthText = (h?: string): string | null =>
    h === 'auth' ? '需登录' : h === 'stale' ? '数据过期' : h === 'unavailable' ? '不可用' : null
  if (!channels.length && !errs.length) {
    return <p className={css.muted}>未配置额度渠道</p>
  }
  return (
    <div className={css.quotaGrid}>
      {channels.map((ch) => {
        const health = ch.health ?? 'live'
        const htxt = healthText(health)
        const lowAmount = ch.amount != null && ch.amount < (ch.currency === 'CNY' ? 20 : 1)
        const wins = ch.windows ?? []
        return (
          <div className={css.quotaBlock} key={ch.id ?? ch.label ?? '?'}>
            <div className={css.cardHeader}>
              <p className={css.cardTitle}>
                {ch.label ?? ch.id}
                {ch.plan ? <span className={css.muted}> · {ch.plan}</span> : null}
              </p>
              {htxt ? <span className={`${css.pill} ${css.pillWarn}`}>{htxt}</span> : null}
            </div>
            {ch.amount != null && (
              <div className={css.pillRow}>
                <span className={`${css.pill} ${lowAmount ? css.pillWarn : ''}`}>
                  {ch.amountLabel ? `${ch.amountLabel} ` : ''}
                  {fmtMoney(ch.amount, ch.currency)}
                </span>
                {ch.meta ? <span className={`${css.pill} ${css.pillDim}`}>{ch.meta}</span> : null}
              </div>
            )}
            {wins.map((w) => {
              const pct = w.usedPercent ?? (w.max ? Math.round(((w.used ?? 0) / w.max) * 100) : null)
              const frac = w.used != null && w.max != null ? `${w.used}/${w.max}${w.unit ? ` ${w.unit}` : ''}` : null
              const reset = fmtReset(w.resetsAt)
              return (
                <div className={css.quotaWindow} key={w.scope ?? w.label ?? 'w'}>
                  <div className={css.pillRow}>
                    <span className={`${css.pill} ${css.pillDim}`}>{w.label}{frac ? ` ${frac}` : ''}</span>
                    <span className={`${css.pill} ${css.pillDim}`}>{pct != null ? `${pct}%` : '—'}{reset ? ` · ${reset}` : ''}</span>
                  </div>
                  {pct != null && (
                    <div className={css.barTrack}>
                      <div className={`${css.barFill} ${barClass(pct)}`} style={{ width: `${Math.min(100, pct)}%` }} />
                    </div>
                  )}
                </div>
              )
            })}
            {ch.note ? <p className={css.muted}>{ch.note}</p> : null}
          </div>
        )
      })}
      {errs.length > 0 && <p className={css.muted}>{errs.join('；')}</p>}
    </div>
  )
}

/** DSH 本地会话消耗（P5）：/dashboards/dsh/usage 聚合（evidenceClass=dsh_sessions）。 */
function UsageCard({ data }: { data: unknown }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as {
    totals?: {
      modelResponseCount?: number
      promptTokens?: number
      completionTokens?: number
      cacheReadTokens?: number
      totalTokens?: number
      estimatedCostUsd?: number
      cacheSavingsUsd?: number
      cacheHitRate?: number | null
      costUnknownCount?: number
    }
    byProviderModel?: Array<{
      provider: string
      model: string
      modelResponseCount: number
      promptTokens: number
      completionTokens: number
      cacheReadTokens: number
      totalTokens: number
      estimatedCostUsd: number
      cacheSavingsUsd: number
    }>
    byDay?: Array<{
      day: number
      modelResponseCount: number
      promptTokens: number
      completionTokens: number
      cacheReadTokens: number
      estimatedCostUsd: number
    }>
    /** 未计价路由的 provider/model（后端 dsh-usage 聚合输出）：成本归零时点名 */
    unpricedModels?: string[]
    /** 定价表版本（后端常量），改价后必须变化 */
    pricingAsOf?: string
  }
  const t = d.totals
  if (!t) return <p className={css.muted}>—</p>
  const fmtTokens = (n?: number) =>
    n == null ? '—' : n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n.toLocaleString()
  const usd = (n?: number) => (n == null ? '—' : `$${n.toFixed(2)}`)
  return (
    <div>
      <div className={css.pillRow}>
        <span className={`${css.pill} ${css.pillDim}`}>响应 {t.modelResponseCount ?? 0}</span>
        <span className={`${css.pill} ${css.pillDim}`}>tokens {fmtTokens(t.totalTokens)}</span>
        <span className={`${css.pill} ${css.pillDim}`}>缓存命中 {t.cacheHitRate != null ? `${(t.cacheHitRate * 100).toFixed(1)}%` : '—'}</span>
        <span className={`${css.pill} ${t.costUnknownCount ? css.pillWarn : ''}`}>成本 {usd(t.estimatedCostUsd)}</span>
        <span className={`${css.pill} ${css.pillDim}`}>缓存省 {usd(t.cacheSavingsUsd)}</span>
        {/*
          未计价必须点名到模型：2026-09~10 站点把 flash 改名 deepseek-flash，
          后端定价表只有旧名 ⇒ 成本静默归零，卡片却只显示「未计价 4 万」而看不出
          是哪个模型名没登记。显示 provider/model 让下一次漂移一眼可见。
        */}
        {t.costUnknownCount ? (
          <span
            className={`${css.pill} ${css.pillWarn}`}
            title={(d.unpricedModels ?? []).join('\n') || '未登记模型名'}
          >
            未计价 {t.costUnknownCount}
            {d.unpricedModels?.length ? `（${d.unpricedModels.join('、')}）` : ''}
          </span>
        ) : null}
      </div>
      <table className={css.usageTable}>
        <thead>
          <tr><th>模型</th><th>响应</th><th>输入</th><th>输出</th><th>缓存读</th><th>成本</th><th>缓存省</th></tr>
        </thead>
        <tbody>
          {(d.byProviderModel ?? []).map((r) => (
            <tr key={`${r.provider}/${r.model}`}>
              <td><code>{r.provider}/{r.model}</code></td>
              <td>{r.modelResponseCount}</td>
              <td>{fmtTokens(r.promptTokens)}</td>
              <td>{fmtTokens(r.completionTokens)}</td>
              <td>{fmtTokens(r.cacheReadTokens)}</td>
              <td>{usd(r.estimatedCostUsd)}</td>
              <td>{usd(r.cacheSavingsUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(d.byDay ?? []).length > 0 && (
        <div className={css.dayStrip}>
          {(d.byDay ?? []).slice(-7).map((r) => (
            <span key={r.day} className={css.dayCell}>
              <span>{new Date(r.day * 86400000).toLocaleDateString([], { month: 'numeric', day: 'numeric' })}</span>
              <span>{fmtTokens(r.promptTokens + r.completionTokens)}</span>
              <span>{usd(r.estimatedCostUsd)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

/** 统一消耗对账（P6）：/dashboards/usage/reconcile 三源合并（DSH + los + 配额）。 */
function ReconcileCard({ data }: { data: unknown }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as {
    combined?: { modelResponseCount?: number; totalTokens?: number; estimatedCostUsd?: number; cacheSavingsUsd?: number }
    windows?: {
      dsh?: { from?: number | string | null; to?: number | string | null }
      los?: { from?: number | string | null; to?: number | string | null }
    }
    sources?: {
      dshSessions?: { totals?: UsageTotals; unpricedModels?: string[] } | null
      losRuntime?: { totals?: UsageTotals } | null
      quotas?: { zenmux?: { paygBalanceUsd?: number } | null; packy?: { remainingUsd?: number } | null; errors?: string[] } | null
    }
    errors?: string[]
  }
  interface UsageTotals {
    modelResponseCount?: number; promptTokens?: number; completionTokens?: number
    cacheReadTokens?: number; totalTokens?: number; estimatedCostUsd?: number; cacheSavingsUsd?: number
    costUnknownCount?: number
  }
  const c = d.combined
  const s = d.sources
  const fmtTokens = (n?: number) =>
    n == null ? '—' : n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n.toLocaleString()
  const usd = (n?: number) => (n == null ? '—' : `$${n.toFixed(2)}`)
  /** 由 from/to 估算窗口时长（DSH=epoch ms，los=ISO 字符串），用于标注口径。 */
  const windowLabel = (w?: { from?: number | string | null; to?: number | string | null }) => {
    const f = w?.from
    const t0 = w?.to
    if (f == null || t0 == null) return ''
    const a = new Date(typeof f === 'number' ? f : String(f)).getTime()
    const b = new Date(typeof t0 === 'number' ? t0 : String(t0)).getTime()
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return ''
    const hours = Math.round((b - a) / 3600_000)
    return hours >= 48 ? `近${Math.round(hours / 24)}d` : `近${hours}h`
  }
  const block = (label: string, t?: UsageTotals | null, win?: string) => (
    <div className={css.quotaBlock}>
      <p className={css.cardTitle}>{label}{win ? <span className={css.muted}> · {win}</span> : null}</p>
      {t ? (
        <div className={css.pillRow}>
          <span className={`${css.pill} ${css.pillDim}`}>响应 {t.modelResponseCount ?? 0}</span>
          <span className={`${css.pill} ${css.pillDim}`}>tokens {fmtTokens(t.totalTokens)}</span>
          <span className={`${css.pill} ${css.pillDim}`}>成本 {usd(t.estimatedCostUsd)}</span>
        </div>
      ) : (
        <p className={css.muted}>无数据</p>
      )}
    </div>
  )
  const quota = s?.quotas
  const errs = [...(d.errors ?? []), ...(quota?.errors ?? [])]
  const winDsh = windowLabel(d.windows?.dsh)
  const winLos = windowLabel(d.windows?.los)
  return (
    <div>
      {c && (
        <div className={css.pillRow}>
          <span className={`${css.pill} ${css.pillWarn}`}>综合成本 {usd(c.estimatedCostUsd)}</span>
          <span className={`${css.pill} ${css.pillDim}`}>响应 {c.modelResponseCount ?? 0}</span>
          <span className={`${css.pill} ${css.pillDim}`}>tokens {fmtTokens(c.totalTokens)}</span>
          <span className={`${css.pill} ${css.pillDim}`}>缓存省 {usd(c.cacheSavingsUsd)}</span>
        </div>
      )}
      {winDsh && winLos && (
        <p className={css.muted}>综合值为 {winDsh} DSH + {winLos} los 跨窗口相加，近似参考</p>
      )}
      {/*
        综合成本由 DSH + los 相加；DSH 侧只要有未计价路由，综合值就是**下限**而非估计。
        2026-09~10 的 flash 改名事故里，卡片显示 $0.32 而实际 ≈$70.8（差 220×），
        原因正是这里没有一个「不完整」告警。缺口必须显式说出来。
      */}
      {(s?.dshSessions?.totals?.costUnknownCount ?? 0) > 0 && (
        <p className={css.muted}>
          ⚠ 综合成本为下限：DSH 侧 {s?.dshSessions?.totals?.costUnknownCount} 次调用未计价
          {s?.dshSessions?.unpricedModels?.length ? `（${s.dshSessions.unpricedModels.join('、')}）` : ''}
          ，实际成本高于上方数值
        </p>
      )}
      <div className={css.quotaGrid}>
        {block('DSH sessions', s?.dshSessions?.totals, winDsh)}
        {block('los runtime', s?.losRuntime?.totals, winLos)}
        <div className={css.quotaBlock}>
          <p className={css.cardTitle}>配额余额</p>
          <div className={css.pillRow}>
            <span className={`${css.pill} ${css.pillDim}`}>ZenMux {usd(quota?.zenmux?.paygBalanceUsd)}</span>
            <span className={`${css.pill} ${css.pillDim}`}>Packy {usd(quota?.packy?.remainingUsd)}</span>
          </div>
        </div>
      </div>
      {errs.length > 0 && <p className={css.muted}>{errs.join('；')}</p>}
    </div>
  )
}

interface NodeRow {
  nodeId?: string; hostLabel?: string | null; status?: string
  rolloutState?: string | null
  capacity?: { cpuCores?: number; cpuLoad1m?: number; memoryTotalMb?: number; memoryAvailableMb?: number; platform?: string; arch?: string } | null
  heartbeatAgeSec?: number | null
  connectModes?: string[]
}

/** 磁盘三口径（2026-10-22）：硬可用 / 可清除 / 有效可用。
 *  一个量只有一个用途 —— available 只回答"不回收任何东西还能写多少"、purgeable 只回答
 *  "系统还有没有东西可回收"、effective 只用来算已用%。**刻意不并列三个"可用空间"数字**：
 *  并列会逼读者做减法（91 − 34 = 57？），等于在界面上再造第四种口径 —— 那正是这次要消掉的东西。
 *  `level` 由 host 用与告警同一个 judgeDiskAlert 算出，客户端不重复实现阈值。 */
interface DiskSnapshot {
  totalBytes?: number | null
  availableBytes?: number | null
  purgeableBytes?: number | null
  effectiveBytes?: number | null
  hardUsedPct?: number | null
  effectiveUsedPct?: number | null
  source?: string | null
  degraded?: boolean
  reasons?: string[]
  level?: 'ok' | 'warn' | 'critical'
  asOf?: string | null
  snapshots?: { count?: number | null; latestAt?: string | null; error?: string | null } | null
  crossCheck?: { ok?: boolean; deltaBytes?: number | null } | null
}

const fmtGiB = (v: number | null | undefined): string => (v == null ? '—' : `${(v / 1024 ** 3).toFixed(1)} GiB`)

/** 新鲜度渲染成词（V1：不渲染裸时间戳、未来时间夹到 0）。 */
const freshWord = (iso: string | null | undefined): string => {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '—'
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (sec < 90) return '刚刚'
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const h = Math.round(min / 60)
  return `${h} 小时前`
}

function DiskCard({ data, t }: { data: unknown; t: (k: string) => string }) {
  if (data == null || typeof data !== 'object') return <p className={css.muted}>—</p>
  const disk = (data as { disk?: DiskSnapshot | null }).disk
  // 缺值渲染 —（V2）：probe 不可用是"没测到"，不是"可清除 0"
  if (!disk) return <p className={css.muted}>— <span className={css.muted}>{t('disk.unavailable')}</span></p>
  const total = disk.totalBytes ?? null
  const avail = disk.availableBytes ?? null
  const purge = disk.purgeableBytes ?? null
  // effective 只参与「真正已用」段与百分比，**不再单独显示成第二个可用空间数字**：
  // 卡片上出现两个「可用」值正是这次要消掉的困惑源。
  const eff = disk.effectiveBytes ?? null
  // 三段之和 == 总容量：真正已用 / 可清除 / 空闲
  const usedBytes = total != null && eff != null ? Math.max(0, total - eff) : null
  const frac = (v: number | null): number =>
    total && total > 0 && v != null ? Math.max(0, Math.min(100, (v / total) * 100)) : 0
  const showBar = total != null && usedBytes != null && purge != null && avail != null
  const dot: StateDotState = disk.level === 'critical' ? 'error' : disk.level === 'warn' ? 'warning' : 'done'
  const snaps = disk.snapshots
  const degradedNote = disk.degraded
    ? [disk.reasons?.includes('no-probe') ? t('disk.degradedProbe') : null,
       disk.reasons?.includes('df-mismatch') ? t('disk.degradedMismatch') : null,
       disk.reasons?.includes('important-lt-available') ? t('disk.degradedInverted') : null,
      ].filter(Boolean).join('；')
    : ''
  return (
    <div>
      <div className={css.diskHead}>
        <span className={css.rowDot}><StateDot state={dot} size={8} /></span>
        <span className={css.diskPct}>{pct(disk.effectiveUsedPct)}</span>
        <span className={css.muted}>{t('disk.usedOf')}</span>
        <span className={css.diskFresh}>{freshWord(disk.asOf)}</span>
      </div>
      {showBar ? (
        <div className={css.diskBar} role="img" aria-label={`${t('disk.usedOf')} ${pct(disk.effectiveUsedPct)}`}>
          <span className={`${css.diskSeg} ${css.diskSegUsed}`} style={{ width: `${frac(usedBytes)}%` }} />
          <span className={`${css.diskSeg} ${css.diskSegPurge}`} style={{ width: `${frac(purge)}%` }} />
          <span className={`${css.diskSeg} ${css.diskSegFree}`} style={{ width: `${frac(avail)}%` }} />
        </div>
      ) : (
        <div className={css.diskBar} />
      )}
      <div className={css.diskLegend}>
        <span className={`${css.pill} ${css.pillDim}`}>{t('disk.used')} {fmtGiB(usedBytes)}</span>
        <span className={`${css.pill} ${css.pillDim}`}>{t('disk.purgeable')} {fmtGiB(purge)}</span>
        <span className={`${css.pill} ${css.pillDim}`}>{t('disk.free')} {fmtGiB(avail)}</span>
      </div>
      <p className={css.diskNote}>
        {avail != null
          ? `${t('disk.writable')} ${fmtGiB(avail)}`
          : t('disk.unavailable')}
      </p>
      <p className={css.diskNote}>
        {purge == null
          ? t('disk.purgeUnknown')
          : snaps && snaps.count != null && snaps.count > 0
            ? `${t('disk.purgeable')} ${fmtGiB(purge)} · ${snaps.count} ${t('disk.snapCount')}${snaps.latestAt ? `（${t('disk.snapLatest')} ${new Date(snaps.latestAt).toLocaleTimeString()}）` : ''}`
            : `${t('disk.purgeable')} ${fmtGiB(purge)} · ${t('disk.snapUnknown')}`}
      </p>
      {degradedNote ? <p className={css.hint}>{degradedNote}</p> : null}
    </div>
  )
}

function NodeMatrix({ data, t }: { data: unknown; t: (k: string) => string }) {
  const rows = (data as NodeRow[] | null) ?? []
  const [showOffline, setShowOffline] = useState(false)
  if (!rows.length) return <p className={css.muted}>{t('noData')}</p>
  const dot = (s: string): StateDotState => (s === 'online' ? 'done' : s === 'offline' ? 'error' : 'warning')
  // 2026-10-28：默认只列在线节点。
  // 实测 30 行里 22 行 offline（心跳 6013124s ≈ 69 天）占了 60% 卡片高度，把 8 台
  // 活着的挤在顶上，且它们只有一堆「—」。离线不是"没有数据"，是老账：收成一行汇总，
  // 想看得点开。心跳也改成人话（`69 天前` 而不是 `6013124s`）。
  const online = rows.filter((n) => n.status !== 'offline')
  const offline = rows.filter((n) => n.status === 'offline')
  const oldest = offline.reduce((m, n) => Math.max(m, Number(n.heartbeatAgeSec) || 0), 0)
  const visible = showOffline ? online.concat(offline) : online
  return (
    <table className={css.table}>
      <thead>
        <tr>
          <th>{t('col.node')}</th><th>{t('col.status')}</th><th className={css.num}>{t('col.loadCore')}</th>
          <th className={css.num}>{t('col.mem')}</th><th>{t('col.platform')}</th><th className={css.num}>{t('col.heartbeat')}</th>
        </tr>
      </thead>
      <tbody>
        {visible.map((n) => (
          <tr key={n.nodeId}>
            <td className={css.wrap}>
              <span className={css.mono}>{n.nodeId}</span>
              {n.hostLabel ? <span className={`${css.muted} ${css.hostSub}`}>{n.hostLabel}</span> : null}
            </td>
            <td>
              <span className={css.rowDot}><StateDot state={dot(n.status ?? '?')} size={8} /></span>
              <span className={n.status === 'online' ? css.okText : n.status === 'offline' ? css.errText : css.warnText}>{n.status ?? '?'}</span>
            </td>
            <td className={css.num}>
              {n.capacity?.cpuLoad1m != null
                ? `${(n.capacity.cpuLoad1m / Math.max(n.capacity?.cpuCores ?? 1, 1)).toFixed(2)}${n.capacity?.cpuCores ? `/${n.capacity.cpuCores}c` : ''}`
                : '—'}
            </td>
            <td className={css.num}>
              {n.capacity?.memoryAvailableMb != null ? `${(n.capacity.memoryAvailableMb / 1024).toFixed(1)}G` : '—'}
              {n.capacity?.memoryTotalMb != null ? `/${(n.capacity.memoryTotalMb / 1024).toFixed(0)}G` : ''}
            </td>
            <td>{n.capacity?.platform ?? '—'}{n.capacity?.arch ? ` ${n.capacity.arch}` : ''}</td>
            <td className={css.num}>{fmtAgeSec(n.heartbeatAgeSec)}</td>
          </tr>
        ))}
        {offline.length > 0 ? (
          <tr>
            <td colSpan={6}>
              <button type="button" className={css.nodeMore} onClick={() => { setShowOffline(!showOffline) }}>
                {showOffline
                  ? `收起 ${offline.length} 个离线节点`
                  : `${online.length} 台在线 · 另有 ${offline.length} 个离线目标（最久 ${fmtAgeSec(oldest)}未探测）· 展开`}
              </button>
            </td>
          </tr>
        ) : null}
      </tbody>
    </table>
  )
}

interface SparklineSeries {
  name: string
  color: string
  dash?: string
  unit?: 'ms' | 'raw' | 'pct'
  values: (number | null)[]
}

const SERIES_COLORS = ['var(--dash-series-1)', 'var(--dash-series-2)', 'var(--dash-series-3)']
const SERIES_DASHES = ['', '5 3', '2 3', '8 3 2 3']
const seriesStyle = (i: number) => ({
  color: SERIES_COLORS[i % SERIES_COLORS.length],
  dash: SERIES_DASHES[i % SERIES_DASHES.length],
})

function Sparkline({ series, label, domain }: {
  series: SparklineSeries[]
  label?: string
  domain?: { min: number; max: number }
}) {
  const W = 300
  const H = 56
  const P = 3
  const fmt = (v: number, unit?: 'ms' | 'raw' | 'pct') => (unit === 'ms' ? fmtDur(v) : unit === 'pct' ? `${v.toFixed(0)}%` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v.toFixed(1))
  const drawn = series
    .map((s) => ({ ...s, shape: buildSparkline(s.values, { width: W, height: H, pad: P, domain }) }))
    .filter((s) => s.shape.lastValue != null)
  if (!drawn.length) return <p className={css.muted}>—</p>
  const ariaLabel = label ?? `${series.map((s) => s.name).join('、')} 趋势`
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={ariaLabel}>
        {drawn.map((p, i) => (
          <g key={i}>
            {p.shape.segments.map((points, j) => (
              points.length === 1 ? (
                <circle key={`dot-${j}`} cx={points[0].x} cy={points[0].y} r="1.8" fill={p.color} />
              ) : (
                <polyline
                  key={`line-${j}`}
                  points={points.map((point) => `${point.x},${point.y}`).join(' ')}
                  fill="none"
                  stroke={p.color}
                  strokeWidth="1.6"
                  strokeLinejoin="round"
                  strokeDasharray={p.dash || undefined}
                />
              )
            ))}
            {p.shape.lastPoint ? (
              <circle cx={p.shape.lastPoint.x} cy={p.shape.lastPoint.y} r="2" fill={p.color} />
            ) : null}
          </g>
        ))}
      </svg>
      <div className={css.legend}>
        {drawn.map((p, i) => (
          <span key={i} className={css.legendItem}>
            <svg className={css.legendSwatch} viewBox="0 0 14 4" aria-hidden="true" focusable="false">
              <line x1="0" y1="2" x2="14" y2="2" stroke={p.color} strokeWidth="1.6" strokeDasharray={p.dash || undefined} />
            </svg>
            {p.name} {p.shape.lastValue != null ? fmt(p.shape.lastValue, p.unit) : '—'}
            {p.shape.lastMissing ? ' · 末点 —' : ''}
          </span>
        ))}
      </div>
    </div>
  )
}

/** ── Surge 节点信誉（type 'surge'，后端 /dashboards/surge/ai-reputation） ── */

interface SurgeProbe { code: string; ms: number }
interface SurgeNodeRow {
  name: string
  status: string
  xai?: SurgeProbe | null
  grok?: SurgeProbe | null
  openai?: SurgeProbe | null
  ctrl?: SurgeProbe | null
  quarantined: boolean
  quarantineSince?: string | null
  cooldownUntil?: string | null
  reason?: string | null
}
interface SurgeRepData {
  updatedAt?: string | null
  lastApplyAt?: string | null
  summary?: Record<string, number>
  nodes: SurgeNodeRow[]
  recentEvents?: { ts: string; type: string; node: string | null; reason: string | null }[]
  error?: string | null
}

/** 年龄秒数 → 与 fmtAgo 同一套词（`—` / 刚刚 / N 分钟前 …），不再自造 `3m`。 */
const fmtAgeSec = (sec: number | null | undefined): string => {
  if (sec == null || !Number.isFinite(sec)) return '—'
  return formatAgo(Date.now() - Math.max(0, sec) * 1000)
}

/** ISO 时间 → 「刚刚 / N 分钟前 / N 小时前 / N 天前」；解析不了给 `—`。 */
const fmtAgo = (iso: string | null | undefined): string => {
  if (!iso) return '—'
  const at = new Date(iso).getTime()
  return Number.isFinite(at) ? formatAgo(at) : '—'
}

/** 横幅文案：过期 / 本次超时 / 采集失败三句话，都带“上次成功”。 */
const bannerText = (b: { kind: string; lastOkAt: string | null; error: string | null }, t: (k: string) => string): string => {
  const agoText = fmtAgo(b.lastOkAt)
  if (b.kind === 'timeout') return t('banner.timeout').replace('{ago}', agoText)
  if (b.kind === 'stale') return t('banner.stale').replace('{ago}', agoText)
  const err = String(b.error ?? '')
  return t('banner.error')
    .replace('{error}', err.length > 90 ? `${err.slice(0, 90)}…` : err)
    .replace('{ago}', agoText)
}

function SurgeNodeTable({ data, t }: { data: unknown; t: (k: string) => string }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as SurgeRepData
  const summary = d.summary ?? {}
  const quarantinedCount = summary.quarantined ?? 0
  const dot = (s: string): StateDotState => {
    if (s === 'healthy') return 'done'
    if (s === 'grok_403' || s === 'xai_partial') return 'warning'
    return 'error' // xai_blocked / xai_banned / dead
  }
  const textCls = (s: string) => (
    s === 'healthy' ? css.okText
      : s === 'grok_403' || s === 'xai_partial' ? css.warnText
        : css.errText
  )
  const codeCls = (c: string | null | undefined) => (
    c === '401' || c === '200' || c === '204' ? css.okText
      : c === '403' ? css.warnText
        : c === '000' ? css.errText
          : css.muted
  )
  const statusLabel = (s: string) => t(`surge.st.${s}`) || s
  const eventCls = (type: string) => (
    type.includes('recover') ? css.okText
      : type.startsWith('quarantine') ? css.warnText
        : css.muted
  )
  const pill = (label: string, n: number | undefined, warn: boolean) => (
    <span className={`${css.pill} ${warn ? css.pillWarn : css.pill}`}>{label} {n ?? 0}</span>
  )
  return (
    <div>
      <div className={css.pillRow}>
        {pill(t('surge.st.healthy'), summary.healthy, false)}
        {pill(t('surge.st.grok_403'), summary.grok_403, true)}
        {pill(t('surge.st.xai_blocked'), summary.xai_blocked, true)}
        {pill(t('surge.st.xai_banned'), summary.xai_banned, true)}
        {pill(t('surge.st.dead'), summary.dead, true)}
        {pill(t('surge.quarantined'), quarantinedCount, quarantinedCount > 0)}
      </div>
      {d.error && !d.nodes.length ? <p className={css.muted}>{d.error}</p> : null}
      <table className={css.table}>
        <thead>
          <tr>
            <th>{t('col.node')}</th><th>{t('col.status')}</th><th>{t('surge.col.probe')}</th>
            <th className={css.num}>{t('col.latency')}</th><th>{t('surge.col.q')}</th>
          </tr>
        </thead>
        <tbody>
          {d.nodes.map((n) => (
            <tr key={n.name}>
              <td>
                <span className={css.mono}>{n.name}</span>
                {n.quarantined ? <span className={`${css.muted} ${css.hostSub}`}>{t('surge.isolated')}</span> : null}
              </td>
              <td>
                <span className={css.rowDot}><StateDot state={dot(n.status)} size={8} /></span>
                <span className={textCls(n.status)}>{statusLabel(n.status)}</span>
              </td>
              <td>
                <span className={css.mono}>
                  <span className={codeCls(n.xai?.code)}>{n.xai?.code ?? '—'}</span>
                  <span className={css.muted}>/</span>
                  <span className={codeCls(n.grok?.code)}>{n.grok?.code ?? '—'}</span>
                  <span className={css.muted}>/</span>
                  <span className={codeCls(n.openai?.code)}>{n.openai?.code ?? '—'}</span>
                  <span className={css.muted}> c:</span>
                  <span className={codeCls(n.ctrl?.code)}>{n.ctrl?.code ?? '—'}</span>
                </span>
              </td>
              <td className={css.num}>{fmtDur(n.xai?.ms ?? n.ctrl?.ms ?? null)}</td>
              <td>
                {n.quarantined
                  ? <span title={n.cooldownUntil ?? undefined}>{fmtAgo(n.cooldownUntil)}</span>
                  : <span className={css.muted}>—</span>}
              </td>
            </tr>
          ))}
          {!d.nodes.length && !d.error && (
            <tr><td colSpan={5} className={css.muted}>{t('noData')}</td></tr>
          )}
        </tbody>
      </table>
      {d.recentEvents && d.recentEvents.length > 0 && (
        <div className={css.eventList}>
          <p className={css.muted}>{t('surge.events')}</p>
          {d.recentEvents.map((e, i) => (
            <div key={i} className={css.eventRow}>
              <span className={css.muted}>{fmtAgo(e.ts)}</span>
              <span className={eventCls(e.type)}>{t(`surge.evt.${e.type}`) || e.type}</span>
              {e.node ? <span className={css.mono}>{e.node}</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** ── PackyCode 出口可达性（type 'packy'，后端 /dashboards/surge/packy） ──
 *
 * 判定的语义（由 surge-auto scripts/packy-probe.py 定义）：
 *   ok      每个样本都 200/401 —— 可达且服务端应答；
 *   blocked 任一样本 403 —— WAF/地区拒绝，禁止当备用；
 *   dead    没有样本可达；
 *   flaky   部分可达 —— 不足以当备用。
 * 403 压过 ok 是刻意的：被拦是策略判定而不是抖动，滚到被拦的出口比不动更糟。
 *
 * probeKind 必须显示出来。本仓没有 Packy 推理凭据，所以探针只能到"未认证可达"；
 * 绿色只是"网络通"，不是"账号能用"。未认证时用空心点，避免误读。
 */
interface PackyResult {
  policy: string
  verdict: string
  statuses?: (number | null)[]
  median_ms?: number | null
}
interface PackyData {
  updatedAt?: string | null
  ageMs?: number | null
  stale?: boolean
  probeUrl?: string | null
  probeKind?: string
  keySource?: string | null
  samples?: number | null
  okCount?: number
  standbyCandidates?: string[]
  results?: PackyResult[]
  error?: string | null
}

function PackyTable({ data, t }: { data: unknown; t: (k: string) => string }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as PackyData
  const results = d.results ?? []
  const authed = d.probeKind === 'authenticated'
  const verdictDot = (v: string): StateDotState => {
    if (!authed) return 'ongoing' // 未认证：不给"完成"的点，避免读成可用
    if (v === 'ok') return 'done'
    if (v === 'blocked' || v === 'flaky') return 'warning'
    return 'error'
  }
  const verdictCls = (v: string) => (
    !authed ? css.muted
      : v === 'ok' ? css.okText
        : v === 'blocked' || v === 'flaky' ? css.warnText
          : css.errText
  )
  const fmtStatuses = (list: (number | null)[] | undefined): string => (
    list && list.length ? list.map((s) => (s == null ? '000' : String(s))).join('/') : '—'
  )
  const verdictLabel = (v: string) => t(`packy.verdict.${v}`) || v
  return (
    <div>
      <p className={css.muted}>
        {t('packy.updated')}: {fmtAgo(d.updatedAt)}
        {' · '}
        <span className={d.stale ? css.warnText : css.okText}>
          {d.stale ? t('packy.stale') : t('packy.fresh')}
        </span>
        {' · '}
        <span className={authed ? css.okText : css.muted}>
          {t(`packy.probeKind.${d.probeKind ?? 'unknown'}`)}
        </span>
        {d.keySource ? (
          <>
            {' · '}
            <span className={css.muted}>
              {t('packy.keySource')}: <span className={css.mono}>{d.keySource}</span>
            </span>
          </>
        ) : null}
      </p>
      {d.error ? <p className={css.error}>{d.error}</p> : null}
      {results.length > 0 && (
        <table className={css.table}>
          <thead>
            <tr>
              <th>{t('packy.col.policy')}</th>
              <th>{t('packy.col.verdict')}</th>
              <th>{t('packy.col.samples')}</th>
              <th className={css.num}>{t('packy.col.latency')}</th>
            </tr>
          </thead>
          <tbody>
            {results.map((r) => (
              <tr key={r.policy}>
                <td>
                  <span className={css.mono}>{r.policy}</span>
                  {(d.standbyCandidates ?? []).includes(r.policy)
                    ? <span className={`${css.muted} ${css.hostSub}`}>{t('packy.standby')}</span>
                    : null}
                </td>
                <td>
                  <span className={css.rowDot}><StateDot state={verdictDot(r.verdict)} size={8} /></span>
                  <span className={verdictCls(r.verdict)}>{verdictLabel(r.verdict)}</span>
                </td>
                <td><span className={css.mono}>{fmtStatuses(r.statuses)}</span></td>
                <td className={css.num}>{fmtDur(r.median_ms ?? null)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!results.length && !d.error && <p className={css.muted}>{t('packy.empty')}</p>}
      {d.probeUrl ? (
        <p className={css.muted}>{t('packy.url')}: <span className={css.mono}>{d.probeUrl}</span></p>
      ) : null}
    </div>
  )
}

function TasksCard({ data }: { data: unknown }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as {
    totals?: { queued?: number; running?: number; blocked?: number; blocked24h?: number; succeeded24h?: number; failed24h?: number }
    oldestQueuedSec?: number | null
    nodes?: { online?: number | null; total?: number | null }
    recent?: { id?: string; status?: string; nodeId?: string | null; ageSec?: number }[]
    sampled?: number
    truncated?: boolean
  }
  if (!d.totals) return <p className={css.muted}>—</p>
  const t = d.totals
  const nodes = d.nodes
  return (
    <div>
      <div className={css.pillRow}>
        <span className={`${css.pill} ${css.pillDim}`}>queued {t.queued ?? 0}</span>
        <span className={`${css.pill} ${(t.running ?? 0) > 0 ? css.pill : css.pillDim}`}>running {t.running ?? 0}</span>
        <span className={`${css.pill} ${css.pillDim}`}>ok 24h {t.succeeded24h ?? 0}</span>
        <span className={`${css.pill} ${(t.failed24h ?? 0) > 0 ? css.pillWarn : css.pillDim}`}>fail 24h {t.failed24h ?? 0}</span>
        {(t.blocked24h ?? 0) > 0 && <span className={`${css.pill} ${css.pillWarn}`}>blocked 24h {t.blocked24h}</span>}
        <span className={`${css.pill} ${css.pillDim}`}>executors {nodes?.online ?? '—'}/{nodes?.total ?? '—'}</span>
      </div>
      <p className={css.muted}>
        最老 queued：{fmtAgeSec(d.oldestQueuedSec)}
        {d.truncated ? ` · 仅最新 ${d.sampled ?? 500} 条` : ''}
      </p>
      {(d.recent ?? []).length > 0 && (
        <table className={css.table}>
          <thead><tr><th>任务</th><th>状态</th><th>节点</th><th className={css.num}>年龄</th></tr></thead>
          <tbody>
            {(d.recent ?? []).slice(0, 8).map((r, i) => (
              <tr key={i}>
                <td className={css.mono}>{(r.id ?? '').replace(/^task-/, '').slice(0, 8)}</td>
                <td className={r.status === 'failed' ? css.errText : r.status === 'blocked' ? css.warnText : css.okText}>{r.status ?? '—'}</td>
                <td>{r.nodeId ?? '—'}</td>
                <td className={css.num}>{fmtAgeSec(r.ageSec)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

function TrendChart({ data, t }: { data: unknown; t: (k: string) => string }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as { series?: { provider?: string; model?: string; points?: { day?: string; avgDurationMs?: number | null }[] }[]; points?: ({ ts?: string; load1?: number | null; memUsedPct?: number | null } | null)[]; sampleMs?: number; windowStart?: string | null; windowEnd?: string | null }
  if (d.series) {
    const series = d.series
      .filter((s) => (s.points ?? []).length > 1)
      .slice(0, 4)
      .map((s, i) => ({
        name: `${s.model ?? s.provider ?? '?'}`,
        ...seriesStyle(i),
        unit: 'ms' as const, // los trends avgDurationMs 单位 ms
        values: (s.points ?? []).map((p) => p.avgDurationMs ?? null),
      }))
    if (!series.length) return <p className={css.muted}>无趋势数据</p>
    return <Sparkline series={series} label={`${series.map((s) => s.name).join('、')} 延迟趋势`} />
  }
  if (d.points) {
    const pts = d.points
    const real = pts.filter((p): p is NonNullable<typeof p> => p != null)
    if (real.length < 2) return <p className={css.muted}>等待采样…</p>
    const series = [
      { name: 'load1', unit: 'raw' as const, ...seriesStyle(0), values: pts.map((p) => (p == null ? null : p.load1 ?? null)) },
      { name: 'mem%', unit: 'raw' as const, ...seriesStyle(1), values: pts.map((p) => (p == null ? null : p.memUsedPct ?? null)) },
    ]
    // 断档数 = null 占位计数；窗口 = windowStart~windowEnd（idle 停采期间曲线断开，不再直连跳变）
    const gaps = pts.filter((p) => p == null).length
    const winMin = d.windowStart && d.windowEnd
      ? Math.max(1, Math.round((new Date(d.windowEnd).getTime() - new Date(d.windowStart).getTime()) / 60000))
      : null
    return (
      <div>
        <Sparkline series={series} label="load1、mem% 趋势" />
        <p className={css.muted}>
          {winMin != null ? `${t('chart.window')} ${winMin}min · ` : ''}{t('chart.points')} {real.length}
          {gaps > 0 ? ` · ${t('chart.gap')} ${gaps}` : ''}
        </p>
      </div>
    )
  }
  return <p className={css.muted}>无图表数据</p>
}

interface ListRow {
  name?: string; ok?: boolean; degraded?: boolean; detail?: string; latencyMs?: number
  status?: string; latency?: number; uptime?: number; active?: boolean
  /** 调度面行（2026-12-10）：ok|warn|error|unknown；缺省时回退 ok/degraded。 */
  state?: string
  /** 探活（P0-8）：首轮失败 confirmed=false，只算疑似。 */
  confirmed?: boolean
  since?: string | null
  consecutiveFails?: number
}


/** 设备心跳（fleet）：各机廉价探针的最近一次样本，按 host 一行。 */
function FleetTable({ data }: { data: unknown }) {
  const d = data as { hosts?: Array<{ host: string; label?: string; platform?: string | null; ageSec?: number | null; load1?: number | null; cpuUsedPct?: number | null; memUsedPct?: number | null; diskUsedPct?: number | null; netInBps?: number | null; netOutBps?: number | null; delta?: { dtSec?: number | null; load1?: number | null; cpuUsedPct?: number | null; memUsedPct?: number | null } | null }> } | null
  const hosts = d?.hosts ?? []
  if (!hosts.length) return <p className={css.muted}>还没有设备心跳</p>
  return (
    <table className={css.table}>
      <thead>
        <tr><th>设备</th><th>心跳</th><th className={css.num}>负载</th><th className={css.num}>CPU</th><th className={css.num}>内存</th><th className={css.num}>磁盘</th><th className={css.num}>入</th><th className={css.num}>出</th><th className={css.num}>ΔCPU</th></tr>
      </thead>
      <tbody>
        {hosts.map((h) => {
          const age = h.ageSec ?? null
          const state = age == null ? 'warning' : age <= 180 ? 'done' : age <= 600 ? 'warning' : 'error'
          const ageText = fmtAgeSec(age)
          const pct = (v?: number | null) => (v == null ? '—' : `${Math.round(Number(v))}%`)
          // 双采样差异：与上一条相比的变化量。没有上一条时显示 —，不猜。
          const signed = (v?: number | null) => {
            if (v == null) return '—'
            const n = Number(v)
            if (!Number.isFinite(n)) return '—'
            if (Math.abs(n) < 0.5) return '0'
            return `${n > 0 ? '+' : ''}${Math.round(n)}`
          }
          const rate = (v?: number | null) => {
            if (v == null) return '—'
            const n = Number(v)
            if (!Number.isFinite(n)) return '—'
            if (n >= 1e9) return `${(n / 1e9).toFixed(1)}G/s`
            if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M/s`
            if (n >= 1e3) return `${Math.round(n / 1e3)}K/s`
            return `${Math.round(n)}/s`
          }
          return (
            <tr key={h.host}>
              <td><span className={css.rowDot}><StateDot state={state} size={8} /></span>{h.label ?? h.host}</td>
              <td>{ageText}</td>
              <td className={css.num}>{h.load1 == null ? '—' : Number(h.load1).toFixed(1)}</td>
              <td className={css.num}>{pct(h.cpuUsedPct)}</td>
              <td className={css.num}>{pct(h.memUsedPct)}</td>
              <td className={css.num}>{pct(h.diskUsedPct)}</td>
              <td className={css.num}>{rate(h.netInBps)}</td>
              <td className={css.num}>{rate(h.netOutBps)}</td>
              <td className={css.num}>{signed(h.delta?.cpuUsedPct)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function ListCard({ data, t }: { data: unknown; t: (k: string) => string }) {
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as { results?: ListRow[]; monitors?: ListRow[]; down?: number; total?: number; enabled?: boolean; reason?: string }
  // 关闭的后端必须先说“未启用”，否则空 results 会被画成 0/0 up（summary.mjs 的 strip 早已分开）。
  if (d.enabled === false) return <p className={css.muted}>{d.reason ?? t('probe.disabled')}</p>
  if (d.reason && !d.results && !d.monitors) return <p className={css.muted}>{d.reason}</p>
  if (d.monitors) {
    return (
      <table className={css.table}>
        <thead>
          <tr><th>服务</th><th>状态</th><th className={css.num}>延迟</th><th className={css.num}>uptime</th></tr>
        </thead>
        <tbody>
          {d.monitors.map((m, i) => (
            <tr key={i}>
              <td>{m.name ?? '—'}</td>
              <td>
                <span className={css.rowDot}><StateDot state={m.status === 'up' ? 'done' : m.status === 'down' ? 'error' : 'warning'} size={8} /></span>
                <span className={m.status === 'up' ? css.okText : m.status === 'down' ? css.errText : css.warnText}>{m.status ?? '—'}</span>
              </td>
              <td className={css.num}>{m.latency != null ? fmtDur(m.latency) : '—'}</td>
              <td className={css.num}>{m.uptime != null ? `${m.uptime.toFixed(1)}%` : '—'}</td>
            </tr>
          ))}
          {!d.monitors.length && <tr><td colSpan={4} className={css.muted}>无 monitor（Kuma 侧未配置）</td></tr>}
        </tbody>
      </table>
    )
  }
  const results = d.results ?? []
  const stateOf = (r: ListRow): string => (typeof r.state === 'string' ? r.state : r.ok ? 'ok' : r.degraded ? 'warn' : 'error')
  const degradedRows = results.filter((r) => stateOf(r) === 'warn')
  const down = results.filter((r) => stateOf(r) === 'error')
  const unknown = results.filter((r) => stateOf(r) === 'unknown')
  const upCount = results.filter((r) => stateOf(r) === 'ok').length
  const rowDot = (r: ListRow): StateDotState => (stateOf(r) === 'ok' ? 'done'
    : stateOf(r) === 'warn' ? 'warning'
      : stateOf(r) === 'unknown' ? 'idle' : 'error')
  const rowText = (r: ListRow): string => (stateOf(r) === 'ok' ? t('svc.up')
    : stateOf(r) === 'warn' ? t('svc.degraded')
      : stateOf(r) === 'unknown' ? t('svc.unknown')
        // 调度行（有 state）的 error 是“故障”；探活行没有 state，沿用 down=“不可用”。
        : (typeof r.state === 'string' ? t('svc.error') : t('svc.down')))
  const rowCls = (r: ListRow): string => (stateOf(r) === 'ok' ? css.okText
    : stateOf(r) === 'warn' ? css.warnText
      : stateOf(r) === 'unknown' ? css.muted : css.errText)
  return (
    <div>
      <div className={css.pillRow}>
        <span className={`${css.pill} ${down.length || degradedRows.length || unknown.length ? css.pillWarn : css.pill}`}>
          {upCount}/{d.total ?? results.length} {t('svc.up')}
          {degradedRows.length ? ` · ${degradedRows.length} ${t('svc.degraded')}` : ''}
          {unknown.length ? ` · ${unknown.length} ${t('svc.unknown')}` : ''}
        </span>
      </div>
      <table className={css.table}>
        <thead>
          <tr><th>服务</th><th>状态</th><th className={css.num}>延迟</th><th>详情</th></tr>
        </thead>
        <tbody>
          {results.map((r, i) => (
            <tr key={i}>
              <td>{r.name ?? '—'}</td>
              <td>
                <span className={css.rowDot}><StateDot state={rowDot(r)} size={8} /></span>
                <span className={rowCls(r)}>{rowText(r)}</span>
              </td>
              <td className={css.num}>{typeof r.latencyMs === 'number' && r.latencyMs >= 0 ? `${r.latencyMs}ms` : '—'}</td>
              <td className={`${css.muted} ${css.wrap}`}>
                {r.detail ?? '—'}{r.confirmed === false ? ` · ${t('svc.suspected')}` : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

interface FleetTrendPoint {
  ts?: string
  cpu?: number | null
  mem?: number | null
  disk?: number | null
  load?: number | null
}
interface FleetTrendHost {
  host?: string
  hostKey?: string
  platform?: string | null
  points?: (FleetTrendPoint | null)[]
  gaps?: number
  samples?: number
}

/** 远端 24h 趋势（type 'fleetTrend'，2026-12-10）：每台一条 CPU/内存/磁盘 曲线（都是 0-100%）。 */
function FleetTrendCard({ data }: { data: unknown }) {
  const d = data as { hosts?: FleetTrendHost[]; bucketMs?: number } | null
  const hosts = d?.hosts ?? []
  if (!hosts.length) return <p className={css.muted}>—</p>
  return (
    <div>
      {hosts.map((h) => {
        const pts = h.points ?? []
        const real = pts.filter(Boolean).length
        if (real === 0) return <p key={h.hostKey ?? h.host} className={css.muted}>{h.host ?? h.hostKey} · 24h 无样本</p>
        const series = [
          { name: 'CPU', ...seriesStyle(0), unit: 'pct' as const, values: pts.map((p) => p?.cpu ?? null) },
          { name: '内存', ...seriesStyle(1), unit: 'pct' as const, values: pts.map((p) => p?.mem ?? null) },
          { name: '磁盘', ...seriesStyle(2), unit: 'pct' as const, values: pts.map((p) => p?.disk ?? null) },
        ]
        return (
          <div key={h.hostKey ?? h.host}>
            <p className={css.groupHint}>
              {h.host ?? h.hostKey} · {h.samples ?? 0} 样本{(h.gaps ?? 0) > 0 ? ` · 断档 ${h.gaps}` : ''} · 同轴 0–100%
            </p>
            <Sparkline
              series={series}
              domain={{ min: 0, max: 100 }}
              label={`${h.host ?? h.hostKey ?? '主机'} 24 小时 CPU、内存、磁盘（同一 0–100% 纵轴）`}
            />
          </div>
        )
      })}
    </div>
  )
}

/** ── 通用表卡（type 'table'，2026-12-09 设备与软件看板） ──────────────
 * 契约（host 侧 collectInventory*）：data.tables = [{name,title,columns,rows}]，
 * 单元格是 string | number | boolean | null，或 {text, status, href}（status 走 StateDot；
 * href 只认绝对 http(s)，见 lib/link-cell.mjs → 其余按纯文本渲染）。
 * 缺值一律 '—'；主机三态（ok/missing/stale/error）在顶部 chips 里说清楚，
 * **不把未采集画成 0**。services 默认只看 key/failed，插件表默认只看 enabled，
 * 都能一键展开全部（本地状态，不写 store）。
 */
interface TableColumn { key: string; label: string; align?: 'left' | 'right' }
interface TableCell { text?: string; label?: string; status?: string; href?: string }
interface TableRow { [key: string]: string | number | boolean | null | undefined | TableCell }
interface TableSpec { name: string; title?: string; columns: TableColumn[]; rows: TableRow[] }
interface HostState {
  host: string
  hostKey: string
  ok: boolean
  reason?: string | null
  state?: string
  ageSec?: number | null
  coverage?: Record<string, boolean> | null
  partial?: boolean
  errors?: { table?: string; kind?: string }[]
}
interface TableData { hosts?: HostState[]; summary?: unknown; tables?: TableSpec[]; error?: string }

const COVERAGE_LABEL: Record<string, string> = {
  system: 'system', agents: 'agents', packages: 'pkgs', dshPlugins: 'plugins',
  mcpServers: 'mcp', skills: 'skills', services: 'svc', ports: 'ports',
}
/** 表名 → 采集覆盖键（硬件的表叫 hardware，coverage 键叫 system；不能直接同名取）。 */
const COVERAGE_KEY: Record<string, string | null> = {
  hardware: 'system',
  services: 'services',
  'agent-matrix': 'agents',
  'dsh-plugins': 'dshPlugins',
  'inventory-counts': null,
}
const SVC_LABEL: Record<string, string> = {
  running: 'svc.running', exited: 'svc.exited', reported: 'svc.reported', failed: 'svc.failed', inconclusive: 'svc.inconclusive',
  killed: 'svc.killed', unknown: 'svc.unknown', 'never-run': 'svc.neverRun', disabled: 'svc.disabled',
  ok: 'svc.ok', stale: 'svc.stale', missing: 'svc.missing', error: 'svc.error',
}
function labelOf(v: string, t: (k: string) => string): string {
  const key = SVC_LABEL[v]
  if (!key) return v
  const label = t(key)
  return label === key ? v : label
}

// isCell / cellText / safeHref 的实现在 lib/link-cell.mjs（同一份被 test/ 咬住），
// 渲染层只负责把它们接到 DOM 上。

const dotForCell = (status?: string): StateDotState => {
  if (status === 'done' || status === 'ok' || status === 'running') return 'done'
  if (status === 'error' || status === 'failed') return 'error'
  if (status === 'warning' || status === 'stale' || status === 'warn') return 'warning'
  // 判不了 / 未登记 / 已终止 / 从未跑 / 未启用：灰点，明确“不是故障，也不是正常”。
  return 'idle'
}

function HostChips({ hosts, t }: { hosts?: HostState[]; t: (k: string) => string }) {
  if (!hosts || hosts.length === 0) return null
  return (
    <div className={css.pillRow}>
      {hosts.map((h) => {
        const missing = Object.entries(h.coverage ?? {})
          .filter(([, v]) => v === false)
          .map(([k]) => COVERAGE_LABEL[k] ?? k)
          .slice(0, 3)
        const bad = !h.ok
        const stale = h.ok && h.state === 'stale'
        const warn = bad || stale || missing.length > 0
        const base = h.ok ? `${h.host} · ${fmtAgeSec(h.ageSec)}` : `${h.host} · ${t(`table.reason.${h.reason ?? 'missing'}`)}`
        const text = base
          + (stale ? ` · ${t('table.stale')}` : '')
          + (missing.length ? ` · ${missing.join('✗ ')}✗` : '')
          + (h.errors && h.errors.length ? ` · ${t('table.errors').replace('{n}', String(h.errors.length))}` : '')
        const dot: StateDotState = bad ? (h.state === 'missing' ? 'idle' : 'error') : (stale || missing.length ? 'warning' : 'done')
        const title = [
          h.reason ? String(h.reason) : '',
          ...(h.errors ?? []).map((e) => `${e.table ?? '?'}:${e.kind ?? '?'}`),
        ].filter(Boolean).join(' · ') || undefined
        return (
          <span key={h.hostKey} className={`${css.pill} ${warn ? css.pillWarn : css.pillDim}`} title={title}>
            <span className={css.rowDot}><StateDot state={dot} size={8} /></span>
            {text}
          </span>
        )
      })}
    </div>
  )
}

function ServicesSummary({ summary, t }: { summary?: unknown; t: (k: string) => string }) {
  if (!Array.isArray(summary) || summary.length === 0) return null
  return (
    <div className={css.pillRow}>
      {summary.map((s) => {
        const row = s as {
          host?: string; ok?: boolean; total?: number | null
          services?: { running?: number; exited?: number; reported?: number; failed?: number; inconclusive?: number; killed?: number } | null
        }
        if (!row.ok || !row.services) return null
        const sv = row.services
        const inc = (sv.inconclusive ?? 0) + (sv.killed ?? 0)
        const bad = (sv.failed ?? 0) + inc
        const rep = sv.reported ?? 0
        return (
          <span key={row.host} className={`${css.pill} ${bad ? css.pillWarn : css.pillDim}`}>
            {row.host} · {t('svc.running')} {sv.running ?? '—'} · {t('svc.failed')} {sv.failed ?? '—'}
            {inc ? ` · ${t('svc.inconclusive')} ${inc}` : ''}
            {rep ? ` · ${t('svc.reported')} ${rep}` : ''} · {t('svc.total')} {row.total ?? '—'}
          </span>
        )
      })}
    </div>
  )
}

function TableCard({ data, widgetId, t }: { data: unknown; widgetId: string; t: (k: string) => string }) {
  const [showAll, setShowAll] = useState(false)
  if (data == null || typeof data !== 'object') return <p className={css.muted}>—</p>
  const d = data as TableData
  const tables = Array.isArray(d.tables) ? d.tables : []
  if (!tables.length) return <p className={css.muted}>{t('table.empty')}</p>
  const hosts = d.hosts ?? []
  return (
    <div>
      <HostChips hosts={hosts} t={t} />
      {widgetId === 'fleet-services' ? <ServicesSummary summary={d.summary} t={t} /> : null}
      {tables.map((table) => {
        const isServices = widgetId === 'fleet-services' && table.name === 'services'
        const isPlugins = widgetId === 'agent-inventory' && table.name === 'dsh-plugins'
        const filtered = isServices
          // 判不了/被信号终止也是“要人看一眼”的状态：不能只在 failed 时才出现在默认视图。
          ? table.rows.filter((r) => r.key === true
            || ['failed', 'inconclusive', 'killed'].includes(String(r.status))
            // 业务判决里只有 2（判不了）默认露出；drift/attention 这类 advisory 走“显示全部”。
            || (String(r.status) === 'reported' && Number(r.lastExitCode) === 2))
          : isPlugins
            ? table.rows.filter((r) => r.enabled === true)
            : table.rows
        const rows = showAll || (!isServices && !isPlugins) ? table.rows : filtered
        const canToggle = (isServices || isPlugins) && table.rows.length !== filtered.length
        const covKey = COVERAGE_KEY[table.name] ?? null
        const gaps = covKey
          ? hosts.filter((h) => h.ok && h.coverage && h.coverage[covKey] === false)
          : []
        const gapErrors = gaps.flatMap((h) => (h.errors ?? [])
          .filter((e) => e.table === covKey || (covKey === 'system' && e.table === 'system'))
          .map((e) => `${h.host}:${e.kind}`))
        return (
          <div key={table.name}>
            {tables.length > 1 ? <p className={css.groupHint}>{table.title ?? table.name}</p> : null}
            {gaps.length ? (
              <p className={css.groupHint} title={gapErrors.join(' · ') || undefined}>
                {t('table.notCollected').replace('{hosts}', gaps.map((h) => h.host).join('、'))}
                {gapErrors.length ? `（${gapErrors.join(' · ')}）` : ''}
              </p>
            ) : null}
            <table className={css.table}>
              <thead>
                <tr>
                  {table.columns.map((c) => (
                    <th key={c.key} className={c.align === 'right' ? css.num : undefined}>{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {table.columns.map((c) => {
                      const v = r[c.key]
                      const isStatusCol = c.key === 'status' || c.key === 'state'
                      const statusText = isStatusCol && typeof v === 'string' ? v : undefined
                      const status = statusText ?? (isCell(v) ? v.status : undefined)
                      const display = statusText ? labelOf(statusText, t) : cellText(v)
                      // {text, href}：只有绝对 http(s) 才变链接（safeHref 白名单）；
                      // 非法 href 不隐藏文字、也不渲染半个链接 —— 仍走纯文本。
                      const href = isCell(v) ? safeHref(v.href) : null
                      const cls = statusText === 'failed' || statusText === 'error' ? css.errText
                        : statusText === 'running' ? css.okText
                          : statusText ? css.muted : undefined
                      return (
                        <td key={c.key} className={c.align === 'right' ? css.num : undefined}>
                          {status ? <span className={css.rowDot}><StateDot state={dotForCell(status)} size={8} /></span> : null}
                          {href
                            ? <a className={css.cellLink} href={href} target="_blank" rel="noopener noreferrer">{display}</a>
                            : <span className={cls}>{display}</span>}
                        </td>
                      )
                    })}
                  </tr>
                ))}
                {rows.length === 0 ? <tr><td colSpan={table.columns.length} className={css.muted}>{t('table.empty')}</td></tr> : null}
              </tbody>
            </table>
            {canToggle ? (
              <div className={css.cardMore}>
                <button type="button" className={css.btnSmall} onClick={() => setShowAll((v) => !v)} aria-expanded={showAll}>
                  {showAll ? t('table.showKeyOnly') : t('table.showAll').replace('{n}', String(table.rows.length))}
                </button>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/** feed 采集摘要报告（host 读 ~/.dsh/scheduler-reports/feed/ 最新 N 份）。 */
interface FeedDigest {
  file?: string
  at?: string | null
  title?: string
  lines?: number
  size?: number
  text?: string
}

function FeedCard({ data, t }: { data: unknown; t: (k: string) => string }) {
  const [open, setOpen] = useState<string | null>(null)
  if (data == null || typeof data !== 'object') {
    return <p className={css.muted}>—</p>
  }
  const d = data as { dir?: string; count?: number; digests?: FeedDigest[]; error?: string }
  if (d.error && !(d.digests?.length)) return <p className={css.muted}>{d.error}</p>
  const digests = d.digests ?? []
  if (!digests.length) return <p className={css.muted}>{t('feed.empty')}</p>
  return (
    <div>
      <div className={css.pillRow}>
        <span className={`${css.pill} ${css.pillDim}`}>{t('feed.latest')} {digests.length}</span>
      </div>
      {digests.map((g) => {
        const key = g.file ?? g.at ?? ''
        const expanded = open === key
        return (
          <div key={key} className={css.feedItem}>
            <button
              type="button"
              className={css.feedToggle}
              onClick={() => setOpen(expanded ? null : key)}
              aria-expanded={expanded}
            >
              <span className={css.feedTitle}>{g.title ?? g.file ?? '—'}</span>
              <span className={css.feedTime}>
                {g.at ? fmtAgo(g.at) : '—'}
                {g.lines != null ? ` · ${g.lines} 行` : ''}
              </span>
            </button>
            {expanded && g.text ? (
              <div className={css.feedBody}>
                <MarkdownText text={g.text} />
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/**
 * 宿主重启卡（2026-10-26）。
 *
 * 数据来自 host 侧 `/dashboards/host-restart`，而它的来源是 dsh-web-host-restart 的
 * `/host-restart/status`——turns/pending/daemon 三个事实**只有一份实现**，本卡只读、
 * 只发起请求，不自己判断能不能重启（判断在 host，四道闸门各带理由）。
 *
 * 二次确认做成卡内两步而不是弹窗：看板是一屏多卡，"点按钮弹一个全屏遮罩"比一行
 * 确认更打断。确认文案必须说清会中断几个回合，`force` 是**另一个**按钮。
 */
function HostRestartCard({ data, t }: { data: unknown; t: (k: string) => string }) {
  const d = (data ?? {}) as {
    available?: boolean
    reason?: string
    plugin?: { halves?: Record<string, string> }
    host?: { pid?: number; uptimeMs?: number }
    daemon?: { phase?: string; childPid?: number | null; restarts?: number | null; lastRestartReason?: string | null }
    turns?: { running?: number | null }
    pending?: { count?: number; items?: { path: string; newerByMs: number }[] }
  }
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [rawReason, setRawReason] = useState<string | null>(null)
  const [bad, setBad] = useState(false)

  if (d.available === false) {
    return <p className={css.muted}>{`${t('host.unavailable')} ${d.reason ?? '—'}`}</p>
  }

  const phase = d.daemon?.phase ?? 'unknown'
  const dot: StateDotState = phase === 'healthy' ? 'done'
    : phase === 'starting' || phase === 'child-exited' || phase === 'auto-reload' ? 'working'
      : phase === 'unknown' ? 'idle' : 'error'
  const running = d.turns?.running
  const pending = d.pending?.count ?? 0

  const send = async (force: boolean) => {
    setBusy(true); setBad(false); setNotice(null)
    try {
      const res = await fetch('/dashboards/host-restart/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-host-restart': '1' },
        body: JSON.stringify({ confirm: true, ...(force ? { force: true } : {}), reason: 'dashboards card' }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; code?: string; reason?: string }
      if (res.status === 202 && body.ok === true) {
        setConfirming(false)
        setNotice(t('host.accepted'))
        return
      }
      setBad(true)
      // 服务端 code 有稳定词表（turns-running / turns-unknown / debounce /
      // daemon-unhealthy），翻成中文照原意说；认不出的 code 才退回服务端原句——
      // 反过来（一律显示英文原文）会让中文界面上出现一段谁都读不懂的英文。
      setRawReason(body.reason ?? null)
      setNotice(translateCode(body.code, { running, phase, retryAfterMs: (body as { retryAfterMs?: number }).retryAfterMs }, t)
        ?? body.reason ?? body.code ?? `HTTP ${res.status}`)
    } catch (error) {
      setBad(true)
      setNotice(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }

  return (
    <div className={css.hostCard}>
      <p className={css.hostHead}>
        <span className={css.rowDot}><StateDot state={dot} size={8} /></span>
        <span className={css.hostPhase} title={`phase: ${phase}`}>{phaseLabel(phase)}</span>
        {typeof d.host?.pid === 'number' ? <span className={css.muted}>{`pid ${d.host.pid}`}</span> : null}
        {typeof d.host?.uptimeMs === 'number' ? <span className={css.muted}>{`已运行 ${fmtDuration(d.host.uptimeMs)}`}</span> : null}
        {typeof d.daemon?.childPid === 'number' ? <span className={css.muted}>{`child ${d.daemon.childPid}`}</span> : null}
        {typeof d.daemon?.restarts === 'number' ? <span className={css.muted}>{`累计重启 ${d.daemon.restarts} 次`}</span> : null}
      </p>
      <p className={css.hostRow}>
        {typeof running === 'number' && running > 0
          ? <span className={css.hostWarn}>{`在跑 ${running} 个会话`}</span>
          : typeof running === 'number' ? <span className={css.muted}>没有会话在跑</span> : <span className={css.muted}>读不到会话数</span>}
        {pending > 0
          ? <span className={css.muted}>{`${pending} 个文件比宿主新（重启后生效）`}</span>
          : <span className={css.muted}>没有文件比宿主新</span>}
      </p>
      {pending > 0 && d.pending?.items?.length ? (
        <p className={css.hostFiles}>{d.pending.items.slice(0, 3).map((item) => item.path.split('/').slice(-3).join('/')).join(' · ')}</p>
      ) : null}

      {notice !== null ? <p className={bad ? css.error : css.muted} title={rawReason ?? undefined}>{notice}</p> : null}

      {confirming ? (
        <div className={css.hostConfirm}>
          <p className={css.hostWarn}>
            {typeof running === 'number' && running > 0
              ? `确认重启？会中断在跑的 ${running} 个会话（这一线没有自动续跑）。`
              : '确认重启？当前没有会话在跑。'}
          </p>
          {/* 三个按钮竖排：卡片只有 ~400px，"取消/确认重启/仍然重启"横排会挤出卡外，
              实测 Playwright 的点击被侧栏宽度手柄拦下 —— 那是命中区被压出可视范围。 */}
          <div className={`${css.hostActions} ${css.hostConfirmActions}`}>
            <button type="button" className={css.btn} onClick={() => setConfirming(false)} disabled={busy}>取消</button>
            <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={() => void send(false)} disabled={busy}>确认重启</button>
            {typeof running === 'number' && running > 0 ? (
              <button type="button" className={css.btn} onClick={() => void send(true)} disabled={busy}>仍然重启</button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className={css.hostActions}>
          <button
            type="button"
            className={css.btn}
            onClick={() => { setNotice(null); setBad(false); setConfirming(true) }}
            disabled={phase === 'unhealthy' || phase === 'preflight-failed'}
            title={phase === 'unhealthy' || phase === 'preflight-failed' ? '守护进程不健康，先修它再重启' : '重启这个 web 宿主'}
          >
            重启宿主
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * 服务端拒绝码 → 本地文案；认不出的返回 null（调用方退回服务端原句）。
 *
 * 占位符替换在本函数里做，不指望 `t()`：本视图的 `t` 是 `(k) => t(k)`，
 * **不做变量插值**（其余卡片也不用），传 vars 进去只会原样打印 `{count}`。
 */
function translateCode(
  code: string | undefined,
  context: { running?: number | null; phase?: string; retryAfterMs?: number },
  t: (k: string) => string,
): string | null {
  const fill = (key: string, vars: Record<string, string>): string => {
    let text = t(key)
    for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, value)
    return text
  }
  switch (code) {
    case 'turns-running':
      return fill('host.turnsRunning', { count: String(context.running ?? '?') })
    case 'turns-unknown': return t('host.turnsUnknown')
    case 'debounce':
      return fill('host.debounce', { seconds: String(Math.ceil((context.retryAfterMs ?? 60_000) / 1000)) })
    case 'daemon-unhealthy': return fill('host.daemonUnhealthy', { phase: context.phase ?? '?' })
    case 'not-loopback': return t('host.notLoopback')
    case 'missing-marker': return t('host.missingMarker')
    default: return null
  }
}

/** 时长 → "3m" / "2.1h"。 */
function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)} 小时`
  return `${Math.round(ms / 86_400_000)} 天`
}

/** 宿主守护进程 phase → 中文；技术名保留在 title 里。 */
function phaseLabel(phase: string): string {
  switch (phase) {
    case 'healthy': return '运行正常'
    case 'starting': return '启动中'
    case 'child-exited': return '子进程已退出'
    case 'auto-reload': return '热重载中'
    case 'unhealthy': return '不健康'
    case 'preflight-failed': return '预检失败'
    case 'unknown': return '未知'
    default: return phase
  }
}

/**
 * 顶部「一句话状态条」：5 个系统面各一个词 + 一个数 + 一个状态点。
 *
 * 它不是第二份真相：取数全部复用**同一份快照**里那 5 张卡的 data（lib/summary.mjs），
 * 数没有就渲染 `—`（灰点），不会把"读不到"画成"是 0"。
 */
function SummaryStrip({ widgets, t, refreshFailed }: { widgets: SnapshotWidget[]; t: (k: string) => string; refreshFailed: boolean }) {
  const facts = buildSnapshotStrip(widgets, refreshFailed).map(fact => ({
    ...fact, hint: fact.banner ? bannerText(fact.banner, t) : fact.hint,
  }))
  return (
    <div className={css.strip} role="list" aria-label={t('strip.label')}>
      {facts.map((f) => (
        <div key={f.key} className={css.fact} role="listitem" title={f.hint || undefined}>
          <span className={css.factLabel}>{t(`strip.${f.key}`)}</span>
          <span className={css.factValue}>
            <StateDot state={f.state as StateDotState} size={8} />
            {f.value}
          </span>
          {f.hint ? <span className={css.factHint}>{f.hint}</span> : null}
        </div>
      ))}
    </div>
  )
}

function WidgetCard({ widget, snap, t, editing, removing, onRemove }: {
  widget: WidgetConfig
  snap?: Snapshot
  t: (k: string) => string
  editing?: boolean
  removing?: boolean
  onRemove?: () => void
}) {
  const d = snap?.data as unknown
  const hasError = !!(snap?.error || (d as { error?: string } | null)?.error)
  // 有旧数据时不再整卡替换：横幅说明“这份数据是旧的/这次失败”，数字仍然可读（poller 失败不推进 ts）。
  const banner = d != null ? snapshotBanner(snap) : null
  // 长卡折叠：正文实测高度超过阈值才出「展开」。展开态不写回 store——
  // 它是本次阅读的临时动作，不是配置。
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [tall, setTall] = useState(false)
  useEffect(() => {
    const el = bodyRef.current
    if (!el || expanded) return
    setTall(el.scrollHeight > CARD_BODY_MAX + 24)
  }, [snap, widget.type, expanded])
  const wide = WIDE_TYPES.has(widget.type)
  return (
    <section className={`${css.card} ${wide ? css.span2 : ''} ${removing ? css.cardRemoving : ''}`}>
      <header className={css.cardHeader}>
        <p className={css.cardTitle}>{widget.title}</p>
        <span className={css.cardMeta}>
          {snap?.ts ? <span className={css.muted} title={snap.ts}>{t('updated')} {fmtAgo(snap.ts)}</span> : null}
          {editing ? (
            <button
              type="button"
              className={css.removeBtn}
              onClick={onRemove}
              aria-label={`移除 ${widget.title}`}
              title={removing ? '取消移除' : '移除该 widget'}
            >
              {removing ? '↩' : '✕'}
            </button>
          ) : null}
        </span>
      </header>
      <div className={`${css.bodyWrap} ${tall && !expanded ? css.bodyFaded : ''}`}>
        <div ref={bodyRef} className={`${css.cardBody} ${tall && !expanded ? css.cardBodyClamped : ''}`}>
        {hasError && d == null ? (
          <p className={css.error}>⚠️ {snap?.error || (d as { error?: string }).error}</p>
        ) : (
          <>
            {banner ? <p className={css.snapBanner}>⚠ {bannerText(banner, t)}</p> : null}
            {widget.type === 'tasks' ? (
              <TasksCard data={d} />
            ) : widget.type === 'stat' ? (
              <StatCard data={d} t={t} />
            ) : widget.type === 'matrix' ? (
              <NodeMatrix data={d} t={t} />
            ) : widget.type === 'fleet' ? (
              <FleetTable data={d} />
            ) : widget.type === 'fleetTrend' ? (
              <FleetTrendCard data={d} />
            ) : widget.type === 'chart' ? (
              <TrendChart data={d} t={t} />
            ) : widget.type === 'list' ? (
              <ListCard data={d} t={t} />
            ) : widget.type === 'surge' ? (
              <SurgeNodeTable data={d} t={t} />
            ) : widget.type === 'packy' ? (
              <PackyTable data={d} t={t} />
            ) : widget.type === 'feed' ? (
              <FeedCard data={d} t={t} />
            ) : widget.type === 'quota' ? (
              <QuotaCard data={d} />
            ) : widget.type === 'usage' ? (
              <UsageCard data={d} />
            ) : widget.type === 'reconcile' ? (
              <ReconcileCard data={d} />
            ) : widget.type === 'disk' ? (
              <DiskCard data={d} t={t} />
            ) : widget.type === 'host' ? (
              <HostRestartCard data={d} t={t} />
            ) : widget.type === 'table' ? (
              <TableCard data={d} widgetId={widget.id} t={t} />
            ) : (
              <p className={css.muted}>{t('noData')}</p>
            )}
          </>
        )}
        </div>
      </div>
      {tall ? (
        <div className={css.cardMore}>
          <button type="button" className={css.btnSmall} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? t('card.collapse') : t('card.expandAll')}
          </button>
        </div>
      ) : null}
    </section>
  )
}

/** 聚合快照 widget（配置+数据一次返回）。 */
interface SnapshotWidget extends WidgetConfig {
  snap?: Snapshot
}

function validWidgetConfig(value: { widgets: WidgetConfig[]; revision: number }): boolean {
  return Number.isSafeInteger(value.revision) && value.revision >= 0 && Array.isArray(value.widgets)
    && value.widgets.every(widget => typeof widget?.id === 'string' && typeof widget.endpoint === 'string')
}

async function readProbeConfig() {
  const response = await fetch('/dashboards/probe-targets', { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const config = await response.json() as { targets: ProbeTarget[]; source?: string; revision: number }
  if (!Array.isArray(config.targets) || !config.targets.every(validTarget)
    || !Number.isSafeInteger(config.revision) || config.revision < 0) throw new Error('探针配置或版本无效')
  return config
}

export function DashboardView(props: ConvViewProps): React.JSX.Element {
  const { t } = props as { t?: (k: string) => string }
  const localeT = (k: string) => (t ? t(k) : k)
  const [widgets, setWidgets] = useState<SnapshotWidget[] | null>(null)
  const [configError, setConfigError] = useState<string | null>(null)
  const [lastChecked, setLastChecked] = useState<string | null>(null)
  const snapshotReader = useRef<ReturnType<typeof createSnapshotReader> | null>(null)

  // ── 分组（段）+ 展开态：首屏只展开第一段，其余收起；展开集合记 localStorage ──
  // 分组是纯函数（lib/groups.mjs，带 test/）：卡片 id → 段是契约，不是样式。
  const grouped = useMemo(() => groupWidgets(widgets ?? []), [widgets])
  const [openGroups, setOpenGroups] = useState<string[] | null>(() => readOpenGroups())
  const openSet = useMemo(() => {
    // null = 从没手动展/收过：只展开第一段（"现在有没有事"）
    if (openGroups) return new Set(openGroups)
    return new Set(grouped.length > 0 ? [grouped[0].key] : [])
  }, [openGroups, grouped])
  const toggleGroup = useCallback((key: string) => {
    setOpenGroups((prev) => {
      const base = prev ?? (grouped.length > 0 ? [grouped[0].key] : [])
      const next = base.includes(key) ? base.filter((k) => k !== key) : [...base, key]
      writeOpenGroups(next)
      return next
    })
  }, [grouped])
  const setAllGroups = useCallback((open: boolean) => {
    const next = open ? grouped.map((g) => g.key) : []
    setOpenGroups(next)
    writeOpenGroups(next)
  }, [grouped])

  // ── 编辑模式：widget 移除 + 探针目标增删（PUT /dashboards/widgets + /probe-targets） ──
  const [editing, setEditing] = useState(false)
  const [removedIds, setRemovedIds] = useState<Set<string>>(new Set())
  const [probeTargets, setProbeTargets] = useState<ProbeTarget[] | null>(null)
  const [probeSource, setProbeSource] = useState<string>('default')
  const [probeDirty, setProbeDirty] = useState(false)
  // P0-3（2026-09-19）：两个 store 的 revision —— 编辑面板是「读-改-整表写」，
  // 两个窗口同时保存会互相覆盖（后写者基于自己读到的旧列表重建）。带上打开面板时
  // 读到的 revision 后，host 侧发现不匹配即回 409，我们提示重新打开而不是静默覆盖。
  const [probeRevision, setProbeRevision] = useState<number>(0)
  const [widgetsRevision, setWidgetsRevision] = useState<number>(0)
  const [editWidgets, setEditWidgets] = useState<WidgetConfig[] | null>(null)
  const [widgetsSaved, setWidgetsSaved] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [conflictSummary, setConflictSummary] = useState<Record<string, {
    local: string[]; remote: string[]; overlap: string[]
  } | null> | null>(null)
  const editGeneration = useRef(0)
  const originalTargets = useRef<ProbeTarget[]>([])
  const editReady = editWidgets !== null && probeTargets !== null && !conflict
  const [editMsg, setEditMsg] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [addName, setAddName] = useState('')
  const [addUrl, setAddUrl] = useState('')
  const [addPort, setAddPort] = useState('')

  const toggleEdit = async (recover = false) => {
    if (saving || (recover && !conflict)) return
    const generation = ++editGeneration.current
    setConflictSummary(null)
    if (recover) {
      setSaving(true)
    } else {
      setEditWidgets(null)
      setWidgetsSaved(false)
      setConflict(false)
    }
    if (editing && !recover) {
      setEditing(false)
      setRemovedIds(new Set())
      setProbeTargets(null)
      setProbeDirty(false)
      setEditMsg(null)
      setAddName(''); setAddUrl(''); setAddPort('')
      return
    }
    setEditing(true)
    setEditMsg(null)
    try {
      // widget revision 不在 snapshot 载荷里（保持快照小），进编辑面板时单独取一次
      const wRes = await fetch('/dashboards/widgets', { signal: AbortSignal.timeout(8000) })
      if (!wRes.ok) throw new Error(`widgets HTTP ${wRes.status}`)
      const wd = await wRes.json() as { widgets: WidgetConfig[]; revision: number }
      if (generation !== editGeneration.current) return
      if (!validWidgetConfig(wd)) throw new Error('卡片配置或版本无效')
      const d = await readProbeConfig()
      if (generation !== editGeneration.current) return
      let targets = d.targets
      if (recover) {
        const removals = rebaseRemovals(editWidgets ?? [], removedIds, wd.widgets)
        const merged = probeDirty ? rebaseTargets(originalTargets.current, probeTargets ?? [], d.targets) : d.targets
        if (!removals || !merged) {
          const base = editWidgets ?? []
          setConflictSummary({
            卡片: summarizeWidgetConflict(base, base.filter(widget => !removedIds.has(widget.id)), wd.widgets),
            探针: summarizeTargetConflict(originalTargets.current, probeDirty ? probeTargets ?? [] : originalTargets.current, d.targets),
          })
          setEditMsg('同一项存在冲突、名称重复或合并会清空探针。原草稿仍在，请核对冲突项后取消并重新编辑。')
          return
        }
        targets = merged
        setRemovedIds(removals)
        setProbeDirty(JSON.stringify(merged) !== JSON.stringify(d.targets))
        setConflict(false)
        setEditMsg(`已载入最新配置并恢复草稿，待移除 ${removals.size} 张卡片。请核对后保存。`)
        void snapshotReader.current?.refresh()
      }
      originalTargets.current = d.targets
      setEditWidgets(wd.widgets)
      setWidgetsRevision(wd.revision)
      setProbeTargets(targets)
      setProbeSource(d.source ?? 'default')
      setProbeRevision(d.revision)
    } catch (e) {
      if (generation === editGeneration.current) setEditMsg(`配置读取失败，${recover ? '原草稿仍在，可重试' : '请取消后重新编辑'}：${String(e)}`)
    } finally {
      if (recover) setSaving(false)
    }
  }

  const toggleRemove = (id: string) => {
    setRemovedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const addTarget = () => {
    const name = addName.trim()
    if (!name) { setEditMsg('名称必填'); return }
    const url = addUrl.trim()
    const port = addPort.trim()
    if (!url && !port) { setEditMsg('URL 或端口至少填一项'); return }
    if (url && port) { setEditMsg('URL 和端口请只填一项'); return }
    if (probeTargets?.some(target => target.name === name)) { setEditMsg('探针名称已存在'); return }
    const t: ProbeTarget = { name }
    if (url) t.url = url
    if (port) t.port = Number(port)
    if (!validTarget(t)) { setEditMsg('端口必须是 1 至 65535 的整数'); return }
    setProbeTargets((prev) => [...(prev ?? []), t])
    setProbeDirty(true)
    setAddName(''); setAddUrl(''); setAddPort('')
    setEditMsg(null)
  }

  const removeTarget = (i: number) => {
    setProbeTargets((prev) => (prev ?? []).filter((_, idx) => idx !== i))
    setProbeDirty(true)
  }

  const resetProbe = async () => {
    if (!editReady || saving) return
    setSaving(true)
    try {
      const res = await fetch('/dashboards/probe-targets', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targets: [], revision: probeRevision }),
        signal: AbortSignal.timeout(8000),
      })
      if (res.status === 409) {
        setConflict(true)
        setEditMsg('探针目标已被其他窗口修改，重置未执行。请先核对最新配置。')
        return
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const receipt = await res.json()
      if (receipt.ok !== true || receipt.reset !== true || receipt.revision !== 0 || !Array.isArray(receipt.targets) || receipt.targets.length !== 0) {
        throw new Error('未收到有效的探针重置确认')
      }
      setProbeDirty(false)
      void snapshotReader.current?.afterSave()
      try {
        const config = await readProbeConfig()
        setProbeTargets(config.targets)
        originalTargets.current = config.targets
        setProbeSource(config.source ?? 'default')
        setProbeRevision(config.revision)
        setEditMsg('重置已确认，已读取当前探针目标')
      } catch (error) {
        setConflict(true)
        setEditMsg(`重置已确认，当前配置读取失败，显示的是重置前的列表，请重新载入：${String(error)}`)
      }
    } catch (e) {
      setEditMsg(`重置失败: ${String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  const saveAll = async () => {
    if (!editReady || saving || !editWidgets || !probeTargets) return
    if (probeDirty && probeTargets.length === 0) {
      setEditMsg('请添加探针目标，或单独使用「重置为默认」。')
      return
    }
    setSaving(true)
    setEditMsg(null)
    let committed = false
    let section = '卡片配置'
    try {
      if (removedIds.size > 0) {
        const remaining = editWidgets.filter(widget => !removedIds.has(widget.id))
        const res = await fetch('/dashboards/widgets', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ widgets: remaining, revision: widgetsRevision }),
          signal: AbortSignal.timeout(8000),
        })
        if (res.status === 409) {
          setConflict(true)
          setEditMsg('卡片配置已被其他窗口修改，请先核对最新配置。')
          return
        }
        if (!res.ok) throw new Error(`widgets HTTP ${res.status}`)
        const wd = await res.json() as { ok: boolean; revision: number; widgets: WidgetConfig[] }
        if (wd.ok !== true || !validWidgetConfig(wd)) {
          throw new Error('未收到有效的卡片保存确认')
        }
        committed = true
        setWidgetsSaved(true)
        setWidgetsRevision(wd.revision)
        setEditWidgets(wd.widgets)
        setRemovedIds(new Set())
      }
      if (probeDirty) {
        section = '探针目标'
        const res = await fetch('/dashboards/probe-targets', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targets: probeTargets, revision: probeRevision }),
          signal: AbortSignal.timeout(8000),
        })
        if (res.status === 409) {
          setConflict(true)
          setEditMsg('探针目标已被其他窗口修改，请先核对最新配置。')
          return
        }
        if (!res.ok) throw new Error(`probe-targets HTTP ${res.status}`)
        const pd = await res.json() as { ok: boolean; revision: number; targets: ProbeTarget[] }
        if (pd.ok !== true || !Number.isSafeInteger(pd.revision) || pd.revision < 0 || !Array.isArray(pd.targets)
          || pd.targets.length !== probeTargets.length || !pd.targets.every(validTarget)) throw new Error('未收到有效的探针保存确认')
        committed = true
      }
      setEditing(false)
      setRemovedIds(new Set())
      setProbeTargets(null)
      setProbeDirty(false)
      setAddName(''); setAddUrl(''); setAddPort('')
    } catch (e) {
      setEditMsg(`${section}保存未确认，草稿已保留：${String(e)}`)
    } finally {
      if (committed) void snapshotReader.current?.afterSave()
      setSaving(false)
    }
  }

  // 单 ticker：15s 拉一次 /dashboards/snapshot（host 侧按各后端 interval 决定真正采集，
  // client 不再逐卡 fetch——往返 7→1）。可见性门控：浏览器标签页隐藏时停 ticker，
  // 避免后台 tab 里挂着的看板让 host 8 个 poller 永活（配合 host 侧 180s 活动门控）。
  // 2026-09-01：fetch 瞬时失败（如冷启动时 host 侧重型后端仍在首次采集）保留旧数据，
  // 只有从未拿到数据才整页报错；host 侧 get() 已改 stale-while-revalidate（≤2.5s 响应），
  // 此超时仅为兜底。
  useEffect(() => {
    const reader = createSnapshotReader(readSnapshot, (next: { widgets: SnapshotWidget[] } | null) => {
      if (next) setWidgets(next.widgets)
      setLastChecked(new Date().toLocaleString())
      setConfigError(null)
    }, (error: unknown) => setConfigError(String(error)))
    snapshotReader.current = reader
    let timer: ReturnType<typeof setInterval> | null = null
    const sync = () => {
      if (document.visibilityState === 'visible') {
        void reader.load()
        if (!timer) timer = setInterval(() => { void reader.load() }, 15000)
      } else if (timer) {
        clearInterval(timer)
        timer = null
      }
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      snapshotReader.current = null
      reader.dispose()
      if (timer) clearInterval(timer)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])

  const allOpen = grouped.length > 0 && grouped.every((g) => openSet.has(g.key))
  return (
    <div className={css.root}>
      <header className={css.header}>
        <span className={css.title}>📊 {localeT('view.dashboard')}</span>
        <button className={css.btn} onClick={() => { void snapshotReader.current?.refresh() }} aria-label={localeT('refresh')}>↻</button>
        {grouped.length > 1 ? (
          <button className={css.btn} onClick={() => setAllGroups(!allOpen)} aria-label={allOpen ? localeT('group.collapseAll') : localeT('group.expandAll')}>
            {allOpen ? localeT('group.collapseAll') : localeT('group.expandAll')}
          </button>
        ) : null}
        {editing ? (
          <>
            <button className={`${css.btn} ${css.btnPrimary}`} onClick={() => void saveAll()} disabled={saving || !editReady}>
              {saving ? (conflict ? '读取中…' : '保存中…') : '保存'}
            </button>
            <button className={css.btn} onClick={() => void toggleEdit()} disabled={saving}>取消</button>
          </>
        ) : (
          <button className={css.btn} onClick={() => void toggleEdit()}>编辑</button>
        )}
      </header>
      {editing && (
        <section className={css.editPanel}>
          <div className={css.editPanelHead}>
            <span className={css.editPanelTitle}>服务探活目标</span>
            {conflict && <button type="button" className={css.btn} disabled={saving} onClick={() => void toggleEdit(true)}>载入最新配置并恢复草稿</button>}
            <span className={css.muted}>
              来源: {probeSource === 'store' ? 'UI 编辑' : probeSource === 'config' ? '静态配置' : '默认'}
            </span>
          </div>
          {probeTargets === null ? (
            !editMsg && <p className={css.muted}>正在读取配置…</p>
          ) : probeTargets.length > 0 ? (
            <div>
              {probeTargets.map((tg, i) => (
                <div key={`${tg.name}-${i}`} className={css.targetRow}>
                  <span className={css.mono}>{tg.name}</span>
                  <span className={`${css.muted} ${css.targetAddr}`}>{tg.url ?? `${tg.host ?? '127.0.0.1'}:${tg.port}`}</span>
                  <button type="button" disabled={saving || !editReady} className={css.removeBtn} onClick={() => removeTarget(i)} aria-label={`移除 ${tg.name}`}>✕</button>
                </div>
              ))}
            </div>
          ) : (
            <p className={css.muted}>暂无探针目标。重置请使用「重置为默认」。</p>
          )}
          <div className={css.addForm}>
            <input disabled={saving || !editReady} className={css.input} placeholder="名称" value={addName} onChange={(e) => setAddName(e.target.value)} />
            <input disabled={saving || !editReady} className={css.input} placeholder="URL http://…" value={addUrl} onChange={(e) => setAddUrl(e.target.value)} />
            <input disabled={saving || !editReady} className={css.input} placeholder="端口" type="number" min={1} max={65535} value={addPort} onChange={(e) => setAddPort(e.target.value)} />
            <button type="button" className={css.btn} onClick={addTarget} disabled={saving || !editReady}>添加</button>
            <button type="button" className={css.btn} onClick={() => void resetProbe()} disabled={saving || !editReady}>重置为默认</button>
          </div>
          <p className={css.muted}>{widgetsSaved ? '卡片配置已保存，取消不会撤销已保存的更改。' : '点击卡片右上角 ✕ 标记移除。保存时先更新卡片，再更新探针目标。'}</p>
        </section>
      )}
      {editMsg && <p role="status" className={css.hint}>{editMsg}</p>}
      {conflict && conflictSummary && (
        <section aria-label="配置差异" className={css.conflictSummary}>
          <strong>配置差异（卡片 ID 和探针名称）</strong>
          {Object.entries(conflictSummary).map(([label, summary]) => summary ? (
            <Fragment key={label}>
              {summary.local.length > 0 && <span>{label}本地：{summary.local.join('、')}</span>}
              {summary.remote.length > 0 && <span>{label}远端：{summary.remote.join('、')}</span>}
              {summary.overlap.length > 0 && <span>{label}重叠：{summary.overlap.join('、')}</span>}
            </Fragment>
          ) : <span key={label}>{label}：标识重复或无效，无法逐项比较。</span>)}
        </section>
      )}
      {configError && <p role="status" className={css.error}>
        {lastChecked ? localeT('banner.cached').replace('{time}', lastChecked) : localeT('banner.unavailable')} · {configError}
      </p>}
      {!configError && !widgets && <p className={css.muted}>{localeT('pending')}</p>}
      {widgets && widgets.length === 0 && <p className={css.muted}>{localeT('widgets.empty')}</p>}
      {widgets && widgets.length > 0 && (
        <>
          <SummaryStrip widgets={widgets} t={localeT} refreshFailed={configError !== null} />
          {grouped.map((g) => {
            // 编辑模式下强制展开：否则收起的段里那些卡根本点不到 ✕
            const open = editing || openSet.has(g.key)
            return (
              <section key={g.key} className={css.group}>
                <button
                  type="button"
                  className={css.groupHead}
                  aria-expanded={open}
                  onClick={() => toggleGroup(g.key)}
                >
                  <span className={css.groupChevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
                  <span className={css.groupTitle}>{localeT(`group.${g.key}`)}</span>
                  <span className={css.groupCount}>{g.items.length}</span>
                  <span className={css.groupHint}>{localeT(`groupHint.${g.key}`)}</span>
                </button>
                {open ? (
                  <div className={css.grid}>
                    {g.items.map((w) => (
                      <WidgetCard
                        key={w.id}
                        widget={w}
                        snap={w.snap}
                        t={localeT}
                        editing={editing && editReady && !saving && !!editWidgets?.some(widget => widget.id === w.id)}
                        removing={removedIds.has(w.id)}
                        onRemove={() => toggleRemove(w.id)}
                      />
                    ))}
                  </div>
                ) : null}
              </section>
            )
          })}
        </>
      )}
    </div>
  )
}
