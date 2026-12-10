/**
 * scheduler-surfaces.mjs — 「调度面」卡片的纯逻辑（无 IO，可单测）。
 *
 * 为什么（人话）：现在有四个地方各自在安排定时任务（dsh-scheduler / launchd / 原生 schedule / 治理案件），
 * 彼此不知道对方存在；想知道"今天这几个地方有没有东西坏了"只能手工拼表。这张卡就回答这一个问题。
 *
 * 设计约束（2026-11-19 设计确认单 §10）：
 *   ① **零新判据**：每行只读现成产物，不在这里重跑门禁 / 不重算治理；
 *   ② 输入全部是**已解析好的对象**（调用方负责读文件）⇒ 可以脱离文件系统单测；
 *   ③ 读不到的必须落到 `state:'unknown'` + detail 里点名，**不许**当成 0 / 绿。
 *
 * 2026-12-10 改（codex 评审后）：
 *   - `launchd` 行原来是 `registry.count === registry.jobs.length` 的**自证**（同一个文件里的两个字段），
 *     既没读 launchd 也没读 plist。现在拆成两行，读 daily-obs 落的 `SCHEDULER-STATUS.json`：
 *     `schedulerRegistryGate`（真实漂移）与 `launchdStatus`（作业活性）。
 *   - `dsh-scheduler` 行原来只数 `enabled`，13 个作业里 2 个 lastStatus=failed 仍显示 13/13。
 *     现在按 `lastStatus / consecutiveFailures / state=paused` 判红，原因从 `automationJobs.red[]` 取。
 *   - `merged_rc` 只接受整数 0/1/2：`Number(null)===0` 会把坏行读成绿；2 = 判不了，不能折成红。
 *   - 夜间补丁结论加 48h 新鲜度：作业停跑后「0 张未落地」不许永久绿。
 *
 * 输出形状对齐 dsh-dashboards 的 `type:'list'`：
 *   { results: [{name, state, ok, degraded, detail}], total, ok, asOf }
 * `ok/degraded` 保留给旧客户端：unknown 行带 degraded=true（旧客户端显示黄，不是红）。
 */
export const ACTIVE_OVERDUE_MS = 2 * 3600e3
export const GOVERNANCE_STALE_MS = 48 * 3600e3
/** daily-obs 每天 07:45 写一次；漏一天到次日 13:45 就该提示，不必等到 48h。 */
export const SCHEDULER_STATUS_STALE_MS = 30 * 3600e3
export const NIGHTLY_STALE_MS = 48 * 3600e3

/** 每个输入是 {ok:true, data, mtimeMs?} 或 {ok:false, error}；helper 统一取数。 */
function val(input) {
  return input && input.ok === true ? input.data : null
}
function why(input, dflt) {
  return input && input.ok === false ? String(input.error ?? dflt) : dflt
}
function row(name, state, detail) {
  // unknown 也标 degraded：旧客户端（只认 ok/degraded）会画黄，不会画红。
  return { name, state, ok: state === 'ok', degraded: state === 'warn' || state === 'unknown', detail }
}

/**
 * 退出码三态：只有整数 0/1/2 是 verdict；其它（126/127/130/137/143/9009、null、字符串）
 * 一律归 2 = 判不了。**不能** `Number(v)`——`Number(null) === 0` 会把坏行读成绿。
 */
export function normalizeVerdict(v) {
  return v === 0 || v === 1 || v === 2 ? v : 2
}

/**
 * 把台账里的 UTC 时间戳渲染成**本地**墙钟时间（YYYY-MM-DD HH:mm）。
 *
 * 为什么必须这么写（2026-11-19 实测）：台账 `ts` 是 `...Z`，面板原先 `slice(0,10)` 取的是
 * **UTC 日期**；本机 +08 下，今早 07:43 的跑批显示成「2026-11-18」——看起来像昨天的旧结论，
 * 实际是当天最新的。这是 V1（新鲜度要人读得懂）的反面：不渲染裸 UTC 日期。
 *
 * `tzOffsetMin` 可注入（分钟，东八区 = 480）⇒ 单测不必依赖运行机器的时区。
 */
export function fmtLocal(iso, tzOffsetMin) {
  const ms = Date.parse(String(iso ?? ''))
  if (!Number.isFinite(ms)) return ''
  const off = Number.isFinite(tzOffsetMin) ? Number(tzOffsetMin) : -new Date(ms).getTimezoneOffset()
  const d = new Date(ms + off * 60e3)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

/** 年龄渲染成词（V1）；未来时间夹到 0。 */
function ageWord(ms) {
  if (!Number.isFinite(ms)) return '—'
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} 分钟`
  if (s < 48 * 3600) return `${Math.round(s / 3600)} 小时`
  return `${Math.round(s / 86400)} 天`
}

/**
 * 取治理侧**未过期**的认损，按 `source` 关联到本卡片的某个消费方。
 *
 * 只读现成产物（governance summary 的 `acceptedItems`），不在这里重算案件状态；
 * 快照过期（>48h）或读不到 ⇒ 返回 null（宁可变红，也不拿旧认损当今天的挡箭牌）。
 */
function acceptedForSource(governance, source, now) {
  const g = val(governance)
  const items = g?.acceptedItems
  const asOf = Date.parse(String(g?.asOf ?? ''))
  if (!Array.isArray(items) || !Number.isFinite(asOf) || now - asOf > GOVERNANCE_STALE_MS) return null
  let best = null
  for (const it of items) {
    if (String(it?.source ?? '') !== source) continue
    const exp = Date.parse(String(it?.expiresAt ?? ''))
    if (!Number.isFinite(exp) || exp <= now) continue
    if (!best || exp > Date.parse(String(best.expiresAt))) best = it
  }
  return best
}

/** daily-obs 的结论是否还能当“今天”的：缺失/非法/未来/超过 30h ⇒ 不可用。 */
function schedulerStatusFresh(status, now) {
  const ss = val(status)
  if (!ss || typeof ss !== 'object') return { ok: false, why: why(status, '读不到 SCHEDULER-STATUS.json') }
  const asOf = Date.parse(String(ss.observedAt ?? ''))
  if (!Number.isFinite(asOf)) return { ok: false, why: 'SCHEDULER-STATUS.json 的 observedAt 不可解析' }
  if (asOf > now + 60e3) return { ok: false, why: `observedAt 在未来（${fmtLocal(ss.observedAt) || '—'}）` }
  if (now - asOf > SCHEDULER_STATUS_STALE_MS) {
    return { ok: false, why: `每日结论过期 ${ageWord(now - asOf)}（${fmtLocal(ss.observedAt)} 的 daily-obs 没跑）` }
  }
  return { ok: true, ss }
}

/** 作业红榜的“原因”只从现成产物取；日结论过期就不借用。 */
function redReasonMap(status, now) {
  const map = new Map()
  const fresh = schedulerStatusFresh(status, now)
  if (!fresh.ok) return map
  const red = fresh.ss?.automationJobs?.red
  if (!Array.isArray(red)) return map
  for (const r of red) {
    if (r && typeof r.name === 'string' && typeof r.reason === 'string') map.set(r.name, r.reason)
  }
  return map
}

function short(s, n = 44) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

export function buildSchedulerSurfaces(inputs = {}) {
  const { now = Date.now(), jobs, schedulerStatus, registry, schedule, nightlyPending, verdicts, governance } = inputs
  const results = []

  // 1) dsh-scheduler：失败/熔断/关闭都要看得见；原因优先用 daily-obs 的红榜（如有）。
  {
    const list = val(jobs)
    if (!Array.isArray(list) || list.length === 0) {
      results.push(row('dsh-scheduler', 'unknown', list ? '判不了（作业列表为空）' : `判不了（${why(jobs, '读不到 jobs.json')}）`))
    } else {
      const failing = list.filter((j) => j?.enabled === true
        && (j.lastStatus === 'failed' || Number(j.consecutiveFailures) > 0 || j.state === 'paused'))
      const disabled = list.filter((j) => j?.enabled !== true)
      const reasons = redReasonMap(schedulerStatus, now)
      // dsh-forkctl 的红榜 name 会被截断（"验证资产维护（verify-cantool + verify-l"），
      // 不能按全等匹配；用前 12 个字符做前缀关联，找不到就不写原因（不猜）。
      const reasonFor = (name) => {
        const n = String(name ?? '')
        if (!n) return undefined
        for (const [k, v] of reasons) {
          if (k === n) return v
          const a = k.slice(0, 12)
          const b = n.slice(0, 12)
          if (a && b && (k.startsWith(b) || n.startsWith(a))) return v
        }
        return undefined
      }
      const describe = (j) => {
        const full = String(j?.name ?? j?.id ?? '?')
        const label = short(full.split('（')[0], 18)
        const reason = reasonFor(full)
        return reason ? `${label}（${short(reason)}）` : label
      }
      if (failing.length > 0) {
        results.push(row('dsh-scheduler', 'error',
          `${list.length - failing.length}/${list.length} 正常；红 ${failing.length}：${failing.slice(0, 3).map(describe).join('、')}`))
      } else if (disabled.length > 0) {
        results.push(row('dsh-scheduler', 'warn',
          `${list.length - disabled.length}/${list.length} 启用（关着 ${disabled.length} 个：${disabled.slice(0, 3).map((j) => String(j?.name ?? j?.id ?? '?').slice(0, 14)).join('、')}）`))
      } else {
        results.push(row('dsh-scheduler', 'ok', `${list.length}/${list.length} 启用`))
      }
    }
  }

  // 2)+3) launchd：不在这里读 plist；只消费 daily-obs 的两份现成结论。
  {
    const fresh = schedulerStatusFresh(schedulerStatus, now)
    const reg = val(registry)
    const registryCount = Array.isArray(reg?.jobs) ? reg.jobs.length : null
    const listNote = registryCount === null ? '' : ` · 清单 ${registryCount} 条`
    if (!fresh.ok) {
      results.push(row('launchd 注册门禁', 'unknown', `判不了（${fresh.why}）`))
      results.push(row('launchd 作业活性', 'unknown', `判不了（${fresh.why}）`))
    } else {
      const gate = fresh.ss?.schedulerRegistryGate
      if (!gate || typeof gate !== 'object') {
        results.push(row('launchd 注册门禁', 'unknown', '判不了（SCHEDULER-STATUS.json 缺 schedulerRegistryGate）'))
      } else {
        const rc = normalizeVerdict(gate.exit)
        const problems = Array.isArray(gate.problems) ? gate.problems : []
        const detail = rc === 0
          ? `0 漂移${listNote}`
          : rc === 1
            ? `门禁 fail：${problems.slice(0, 3).map((p) => String(p).replace(/^✗\s*/, '')).join('、') || '有漂移'}${listNote}`
            : `判不了（exit ${gate.exit}）`
        results.push(row('launchd 注册门禁', rc === 0 ? 'ok' : rc === 1 ? 'error' : 'unknown', detail))
      }

      const ld = fresh.ss?.launchdStatus
      if (!ld || typeof ld !== 'object') {
        results.push(row('launchd 作业活性', 'unknown', '判不了（SCHEDULER-STATUS.json 缺 launchdStatus）'))
      } else {
        const rc = normalizeVerdict(ld.exit)
        const detail = `${ld.jobs ?? '—'} 个 · 失败 ${ld.fail ?? '—'} · 判不了 ${ld.unknown ?? '—'}` +
          `（新鲜度判据 ${ld.freshnessDeclared ?? '—'}/${ld.freshnessTotal ?? '—'}）`
        results.push(row('launchd 作业活性', rc === 0 ? 'ok' : rc === 1 ? 'error' : 'unknown', detail))
      }
    }
  }

  // 4) 原生 schedule：有 active 却早该触发（>2h） ⇒ 黄（"悄悄停了"的典型样子）
  {
    const tasks = val(schedule)?.tables?.tasks
    if (!tasks || typeof tasks !== 'object') {
      results.push(row('原生 schedule', 'unknown', `判不了（${why(schedule, '读不到 schedule.json')}）`))
    } else {
      const all = Object.values(tasks)
      const active = all.filter((t) => t?.status === 'active')
      const overdue = active.filter((t) => {
        const at = Date.parse(String(t?.record?.scheduledAt ?? t?.scheduledAt ?? ''))
        return Number.isFinite(at) && at + ACTIVE_OVERDUE_MS < now
      })
      results.push(row('原生 schedule', overdue.length > 0 ? 'warn' : 'ok',
        overdue.length > 0
          ? `${active.length} 个在跑，${overdue.length} 个已过期未触发`
          : `${active.length} 个在跑 / 共 ${all.length} 个`))
    }
  }

  // 5) 未落地补丁：读夜间提醒落的状态（不在这里重算 git apply）；结论本身也会过期。
  {
    const np = val(nightlyPending)
    const b = np?.backlog
    const mtime = Number(nightlyPending?.mtimeMs)
    // 2026-12-10：`Number(null)===0` ⇒ pending:null 会显示“0 张未落地”绿。
    // 只接受真正的整数；缺失/非数一律判不了。
    if (!b || !Number.isInteger(b.pending)) {
      results.push(row('未落地补丁', 'unknown', `判不了（${why(nightlyPending, '读不到 nightly-pending 状态 / backlog.pending 非整数')}）`))
    } else if (Number.isFinite(mtime) && now - mtime > NIGHTLY_STALE_MS) {
      results.push(row('未落地补丁', 'unknown', `每日结论过期 ${ageWord(now - mtime)}（nightly-pending 没跑）`))
    } else {
      const pending = b.pending
      const gate = b.gate === true
      results.push(row('未落地补丁', pending === 0 ? 'ok' : 'warn',
        gate
          ? `${pending} 张未落地 ⇒ 已触发积压闸门（今夜不派活）`
          : `${pending} 张未落地（已落地 ${Number(b.landed ?? 0)} / 判不了 ${Number(b.unjudged ?? 0)}）`))
    }
  }

  // 6) rust 门禁：只看台账最后一行（不重跑门禁）。2 = 判不了，不是失败。
  {
    const list = val(verdicts)
    const last = Array.isArray(list) && list.length ? list[list.length - 1] : null
    const rcRaw = last?.merged_rc
    if (!last || !Number.isInteger(rcRaw)) {
      results.push(row('rust 门禁', 'unknown', `判不了（${why(verdicts, '台账没有可解析的最后一行')}）`))
    } else {
      const rc = normalizeVerdict(rcRaw)
      const stamp = fmtLocal(last.ts) || '—'
      const accepted = rc === 1 ? acceptedForSource(governance, 'daily-verdicts', now) : null
      const detail = rc === 0
        ? `merged_rc=0（${stamp}）`
        : rc === 1
          ? (accepted
            ? `merged_rc=1（gate=${last.gate_rc} routeguard=${last.routeguard_rc}，${stamp}）· 已认损至 ${fmtLocal(accepted.expiresAt).slice(0, 10)}（不是绿：到期或修好才会消失）`
            : `merged_rc=1（gate=${last.gate_rc} routeguard=${last.routeguard_rc}，${stamp}）`)
          : `判不了（merged_rc=${rcRaw}，gate=${last.gate_rc} routeguard=${last.routeguard_rc}，${stamp}）`
      results.push(row('rust 门禁', rc === 0 ? 'ok' : rc === 1 ? (accepted ? 'warn' : 'error') : 'unknown', detail))
    }
  }

  // 7) 治理案件：读治理 CLI 落的 summary（唯一生产者是 governance-cases.mjs）
  {
    const g = val(governance)
    const c = g?.counts
    const asOf = Date.parse(String(g?.asOf ?? ''))
    if (!c || !Number.isFinite(asOf)) {
      results.push(row('治理案件', 'unknown', `判不了（${why(governance, '读不到治理快照')}）`))
    } else if (now - asOf > GOVERNANCE_STALE_MS) {
      results.push(row('治理案件', 'unknown', `快照过期 ${Math.round((now - asOf) / 3600e3)}h（治理 sweep 没跑）`))
    } else {
      const overdue = Number(c.overdue)
      results.push(row('治理案件', overdue === 0 ? 'ok' : 'error',
        `新开 ${c.newlyOpened} / 关闭 ${c.newlyClosed} / 超期 ${c.overdue}` +
        `（在案 ${c.open}、认损 ${c.accepted}、声称已修 ${c.claimed ?? 0}；闭环率 ${g.closedRate ?? '—'}）`))
    }
  }

  const okCount = results.filter((r) => r.state === 'ok').length
  return { results, total: results.length, ok: okCount, asOf: new Date(now).toISOString() }
}
