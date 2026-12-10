/**
 * dsh-dashboards — host half: mounts read-only aggregation API on the DSH
 * webserver under /dashboards (same-origin 127.0.0.1:3080 loopback).
 *
 * Endpoints (all GET unless noted):
 *   GET /dashboards/status             backends 健康 + widget 数
 *   GET /dashboards/los/usage          los /usage/summary（LLM 用量/成本）
 *   GET /dashboards/los/trends         los /metrics/trends（延迟趋势）
 *   GET /dashboards/los/metrics        los /metrics（Prometheus → 任务统计）
 *   GET /dashboards/los/nodes          los /nodes（执行节点矩阵 + capacity 快照）
 *   GET /dashboards/macos              macOS 原生探针快照（loadavg/mem/disk/net/cpu）
 *   GET /dashboards/macos/history      macOS 滚动短趋势（?window=1h|6h|24h|7d 选档聚合）
 *   GET /dashboards/macos/insights     macOS 趋势分析（growth/step/drift 检测，B8）
 *   GET /dashboards/probe              端口/HTTP 服务探活
 *   GET /dashboards/probe-targets      探针目标（store 优先 → Config.probe.targets → DEFAULT_TARGETS）
 *   PUT /dashboards/probe-targets      保存探针目标（空数组 = 重置回默认；持久化 ~/.dsh/storages/dsh-dashboards/probe-targets.json）
 *   GET /dashboards/glances            Glances /api/4/all（可选后端，默认关）
 *   GET /dashboards/kuma               Uptime Kuma /api/v1/monitors（可选后端，默认关）
 *   GET /dashboards/feed/digests       feed 采集摘要报告（~/.dsh/scheduler-reports/feed/）
 *   GET  /dashboards/widgets           看板 widget 配置（host 侧存储）
 *   PUT  /dashboards/widgets           保存 widget 配置（校验 endpoint 白名单）
 *
 * 全部只读采集；token 只留 host 侧（los 双 token：Bearer 用量 + operator 节点）。
 */

import Schema from '@deepseek-ai/schemastery'
import { execFile } from 'node:child_process'
import { readFileSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, appendFileSync, renameSync, copyFileSync, accessSync, statSync, constants as fsConstants } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir, hostname } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createConnection } from 'node:net'
import { createHash } from 'node:crypto'
import { parseLoadavg, parseVmStat, parseIostatCpu, parseDf, parseNetstatIb, parsePrometheus, parseKumaMetrics, fillGapPoints, historyPointChanged, shouldRefreshSlow, bucketKey, accumulateBucket, finalizeBucket, bucketFromRow, downsampleAnchored, HISTORY_METRICS, detectSustainedGrowth, detectStepChange, detectTrendDrift, z4proToRows } from './lib/parsers.mjs'
import { makePoller, startPoller, touchActivity, sleep } from './lib/poller.mjs'
import { createWidgetRegistry } from './lib/registry.mjs'
// writeJsonAtomic: 2026-12-02 补。saveAggregates / history 裁剪都调它，但一直没 import
// 抛 ReferenceError，被两处 try/catch 吞掉 => history-min/hour 自 9-19 起从未写成功。
import { plausibleTimestamp, publishNetSample, readJsonEnvelope, saveEnvelopeReplace, capList, capText, egressEnabled, egressInventory, writeJsonAtomic, SNAPSHOT_VERSION } from './lib/safety.mjs'
import { degradeAuthChannels } from './lib/quota-degrade.mjs'
import { buildSchedulerSurfaces, fmtLocal } from './lib/scheduler-surfaces.mjs'
import { snapshotEtag } from './lib/etag.mjs'
import { aggregateSamples, newestSampleTs } from './lib/fleet-history.mjs'
import { GIB_BYTES, formatGiB, dfHumanToBytes, parseDiskProbe, deriveDisk, crossCheck, judgeDiskAlert, decideAlert, diskTrendFromFree, formatDiskAlert, parseLocalSnapshots } from './lib/disk.mjs'
// 服务/主机的“多久以前”与客户端同一套词（V1：不渲染裸时间戳）。
import { ago as agoWord } from './lib/format.mjs'

export const name = 'dsh-dashboards'
export const inject = ['webServer']

export const Config = Schema.object({
  /**
   * 角色：primary（默认）= 本实例负责采集/落盘/告警；mirror = 完全不采集、不落盘、
   * 不告警，只把 /dashboards/* 透明反代到 upstreamUrl —— 用于第二个 DSH 宿主
   * （如 Electron 桌面档）只想显示同一块看板。理由：两宿主共用 ~/.dsh，各自采集
   * 会重复外呼，并把同一批 history/store 文件双写（无跨进程锁）。
   */
  role: Schema.string().description('primary（默认）| mirror（只反代，不采集不落盘）'),
  /** mirror 模式的上游宿主基址（默认 http://127.0.0.1:3080，即常驻 web 宿主）。 */
  upstreamUrl: Schema.string().description('mirror 上游宿主基址，如 http://127.0.0.1:3080'),
  /** mirror 反代超时 ms。 */
  upstreamTimeoutMs: Schema.number().description('mirror 反代超时 ms（默认 30000）'),
  /** los-gateway 基址（默认 127.0.0.1:8080）。 */
  losUrl: Schema.string(),
  /** los .env 文件路径；未显式给 operatorToken 时从中读取 LOS_OPERATOR_TOKEN。 */
  losEnvFile: Schema.string(),
  /** los 用量类 token（Authorization: Bearer；优先于环境变量与 credentials 文件）。 */
  losToken: Schema.string(),
  /** los operator token（x-los-operator-token；优先于 losEnvFile 与环境变量）。 */
  losOperatorToken: Schema.string(),
  /** los 轮询间隔 ms。 */
  losPollMs: Schema.number(),
  macos: Schema.object({
    enabled: Schema.boolean(),
    pollMs: Schema.number(),
    /** 滚动历史点数（短趋势）。 */
    historyPoints: Schema.number(),
    /** 磁盘水位告警阈值 %（**已废弃**：0=关闭=缺省；>0 时只按「硬占用」判，不按含可清除的 capacity）。
     *  2026-10-22 起主判据是下面三个 GiB 地板——APFS 的百分比会随 Time Machine 快照保留策略漂移
     *  （同一时刻 93% 与 81.4% 都真），用百分比当主判据就是历史上「10 天发 54 次同句」的来源。 */
    diskAlertPct: Schema.number(),
    /** 硬可用地板 GiB：低于此值 ⇒ critical（真的必须动手清；缺省 15）。 */
    diskAlertHardFreeGb: Schema.number(),
    /** 可清除地板上限 GiB：可清除低于此值且硬可用不到 guard ⇒ warn（系统已无缓冲；缺省 2）。 */
    diskAlertPurgeableFloorGb: Schema.number(),
    /** 硬可用 guard GiB：可清除见底时，硬可用仍高于此值就不算危险（缺省 30）。 */
    diskAlertHardFreeGuardGb: Schema.number(),
    /** 同一水位区间内的告警冷却 ms（防止每拍重复推送）。 */
    diskAlertCooldownMs: Schema.number(),
    /** 磁盘水位独立检查间隔 ms（不受看板 idle 门控，看板未打开也告警）。 */
    diskAlertCheckMs: Schema.number(),
    /** 慢变量降频间隔 ms（B2）：df 容量/进程数分钟级，按此间隔复用缓存，其余快变量每拍。 */
    slowCmdMs: Schema.number(),
    /** 变化门控写入（B1）：指标无实质变化时跳过磁盘 append（内存窗口仍保留全部点）。 */
    writeGate: Schema.boolean(),
  }),
  glances: Schema.object({
    enabled: Schema.boolean(),
    url: Schema.string(),
    pollMs: Schema.number(),
  }),
  kuma: Schema.object({
    enabled: Schema.boolean(),
    url: Schema.string(),
    token: Schema.string(),
    pollMs: Schema.number(),
  }),
  probe: Schema.object({
    pollMs: Schema.number(),
    targets: Schema.array(Schema.object({
      name: Schema.string(),
      url: Schema.string(),
      host: Schema.string(),
      port: Schema.number(),
    })),
  }),
  surgeRep: Schema.object({
    pollMs: Schema.number(),
    /** ai-node-reputation 状态文件（surge-auto，~/.local/state/surge-auto/ai-reputation-state.json）。 */
    stateFile: Schema.string(),
    /** 事件流（与 surge-health-watch 共用）。 */
    eventsFile: Schema.string(),
  }),
  packyProbe: Schema.object({
    pollMs: Schema.number(),
    /** packy-probe.py 状态文件（~/.local/state/surge-auto/packy-probe-state.json）。 */
    stateFile: Schema.string(),
    /** 超过该时长（ms）的探测结果视为过期，卡片显示 stale。 */
    freshMs: Schema.number(),
  }),
  aiQuota: Schema.object({
    /** AI 额度整体刷新间隔 ms（余额 API 缓存 + quota-axi 本地采集，默认 5min）。 */
    pollMs: Schema.number(),
    /** 是否启用 quota-axi 订阅窗口采集（claude/codex/cursor/kimi/grok/copilot）。 */
    quotaAxiEnabled: Schema.boolean(),
    /** quota-axi provider 子集（默认全六家；只读本地登录态，未登录的返回 auth/unavailable）。 */
    quotaAxiProviders: Schema.array(Schema.string()),
    /** quota-axi 单次 spawn 硬超时 ms。 */
    quotaAxiTimeoutMs: Schema.number(),
    /** Grok 登录态自动续期（~/.grok/auth.json refresh_token → auth.x.ai，原子写回；默认开）。 */
    autoRefreshGrok: Schema.boolean(),
    /** Kimi Code 登录态自动续期（~/.kimi-code/credentials/kimi-code.json → auth.kimi.com，原子写回；默认开）。
     *  access_token 只有 900s 寿命且 quota-axi 只读不刷新 ⇒ 不续期则长闲置后必然显示「需登录」。 */
    autoRefreshKimi: Schema.boolean(),
  }),
  /** 出网逐项开关（P0-6）：清单见 lib/safety.mjs:EGRESS_FEATURES，
   * 任一项置 false 即彻底不外呼（GET /dashboards/egress 可核对当前生效值）。 */
  egress: Schema.object({
    los: Schema.boolean(),
    quotaApis: Schema.boolean(),
    quotaAxi: Schema.boolean(),
    grokRefresh: Schema.boolean(),
    kimiRefresh: Schema.boolean(),
    kuma: Schema.boolean(),
    glances: Schema.boolean(),
    probe: Schema.boolean(),
    z4pro: Schema.boolean(),
    diskAlert: Schema.boolean(),
  }),
})

const HOME = process.env.DSH_HOME ?? `${homedir()}/.dsh`
const CRED_FILE = join(HOME, '.credentials.yaml')
/** quota-axi 本地采集内核（npm 包，随插件 node_modules 安装；herdr-quota 同款 schema v5）。 */
const QUOTA_AXI_JS = join(fileURLToPath(new URL('.', import.meta.url)), 'node_modules/quota-axi/dist/bin/quota-axi.js')
/** 订阅窗口渠道全集（顺序即看板展示顺序）。 */
const QUOTA_AXI_PROVIDERS = ['codex', 'cursor', 'claude', 'kimi', 'grok', 'copilot']
/** 订阅渠道需登录时的恢复命令提示（供看板 note 展示，不执行）。 */
const QUOTA_AXI_SIGNIN_HINT = {
  claude: 'claude /login',
  codex: 'codex login',
  cursor: 'cursor-agent login',
  kimi: 'kimi login',
  grok: 'grok login --oauth',
  copilot: 'github-copilot-cli auth login',
}
/** 订阅渠道的「最近良好读数」（仅内存，不落盘）：供 `auth` 降级为 `stale` 时复用。
 *  由 collectQuotaAxi 每轮整体换引用（degradeAuthChannels 返回新 Map，不就地改写）。 */
let lastGoodAxiChannels = new Map()
const WIDGETS_FILE = join(HOME, 'storages/dsh-dashboards/widgets.json')
/** 探针目标 store：UI 编辑（PUT /dashboards/probe-targets）落盘于此，优先于 Config.probe.targets 与 DEFAULT_TARGETS。 */
const PROBE_FILE = join(HOME, 'storages/dsh-dashboards/probe-targets.json')
const DEFAULTS_DIR = join(HOME, 'storages/dsh-dashboards')
/** macOS 滚动趋势持久化（事件溯源风格 jsonl，追加写；重启不清零，2026-08-19）。 */
const HISTORY_FILE = join(HOME, 'storages/dsh-dashboards/history.jsonl')
/** B3 多分辨率聚合落盘：minute 桶（60s，7 天）与 hour 桶（3600s，90 天）。
 * raw 档保留 2h（historyPoints×pollMs≈1h，内存窗口）；长窗口读聚合档。 */
const HISTORY_MIN_FILE = join(HOME, 'storages/dsh-dashboards/history-min.jsonl')
const HISTORY_HOUR_FILE = join(HOME, 'storages/dsh-dashboards/history-hour.jsonl')
/** 磁盘水位采样（只有 {t,pct}，每小时一个、7 天滚动）：**仅供磁盘告警文案写趋势**。
 *  不复用上面两份 HISTORY_*：它们记的是 load/cpu/mem/net，**不含 disk**，且只在看板被
 *  打开时写（2026-10-06 起已停更）。见 FEISHU-MESSAGE-COPY-REVIEW-2026-10-07.md §2.6。 */
const DISK_SAMPLE_FILE = join(HOME, 'storages/dsh-dashboards/disk-samples.json')
const AGG_MIN_MS = 60_000
const AGG_HOUR_MS = 3_600_000
const AGG_MIN_RETENTION_MS = 7 * 86_400_000
const AGG_HOUR_RETENTION_MS = 90 * 86_400_000
/** 聚合落盘节奏：minute 档每 5min 落盘一次、hour 档每 30min 一次（文件小，全量重写）。 */
const AGG_MIN_FLUSH_MS = 300_000
const AGG_HOUR_FLUSH_MS = 1_800_000
/** feed 采集摘要报告目录（scheduler job「多平台 feed 采集摘要」落盘：feed-digest-*.md 在 scheduler-reports 根目录；feed/ 子目录是原始 JSON，feed-profile/ 是画像）。 */
const FEED_DIR = join(HOME, 'scheduler-reports')

/** ── P0-4 数据合理性观测 ───────────────────────────────────────────────
 * 不可信时间戳 / 畸形行被丢弃时必须**可数**：静默丢数据会让「图怎么变短了」
 * 无从解释（Infomarchy 原话：「一条 2099 年的记录曾同时被算进今天并排在所有
 * 真实任务之上」）。计数经 /dashboards/status 的 `sanity` 暴露。
 * 计满上限后不再增长（避免长时间运行后的无意义大数），但 dropped>0 永远可见。 */
const SANITY_COUNTER_MAX = 1_000_000
const sanityDropped = {
  historyMalformed: 0,
  historyImplausible: 0,
  historyLiveImplausible: 0,
  aggregateMalformed: 0,
  aggregateImplausible: 0,
  surgeEventsImplausible: 0,
}
function bumpSanity(key, by = 1) {
  sanityDropped[key] = Math.min(SANITY_COUNTER_MAX, (sanityDropped[key] ?? 0) + by)
}

/** 极空间 Z4Pro 健康巡检脚本（外部 CLI，零依赖 Node）。缺省指向 dsfolder 下的独立工具
 * （可经 Config.z4pro.script 覆盖）。与 feishu-push.sh 同为"外部脚本"模式：
 * 设备特定逻辑不进插件仓，插件只负责调度 + 展示形态适配（映射成 list widget 的 results）。
 *
 * ⚠️ 必须用 `homedir()` 而**不是** `HOME`：本文件里的 `HOME` 是 **DSH home**
 * （`DSH_HOME` ?? `~/.dsh`），它只适用于 `.credentials.yaml` / `storages/...` /
 * `~/.dsh/scripts/feishu-push.sh` 这类**装在 DSH 家目录下**的东西。这个巡检脚本住在
 * **用户真实家目录**的 `syncfolder/...` 下，曾经误用 `HOME` 拼出
 * `~/.dsh/syncfolder/project/dsfolder/scripts/z4pro-health.mjs`，于是卡片永远显示
 * 「z4pro 巡检脚本不存在」——磁盘上脚本好好的，只是被指到了一个不存在的路径。
 * 同类正确写法见 SURGE_STATE_FILE / PACKY_PROBE_FILE / GROK_AUTH_FILE（都用 homedir()）。 */
const Z4PRO_HEALTH_SCRIPT = join(homedir(), 'syncfolder/project/dsfolder/scripts/z4pro-health.mjs')

/** widget endpoint 白名单（防 PUT 注入任意路径）。 */
const ALLOWED_ENDPOINTS = new Set([
  '/dashboards/los/usage', '/dashboards/los/trends', '/dashboards/los/metrics', '/dashboards/los/nodes', '/dashboards/los/tasks',
  '/dashboards/macos', '/dashboards/macos/history', '/dashboards/macos/insights', '/dashboards/probe', '/dashboards/glances', '/dashboards/kuma',
  '/dashboards/feed/digests', '/dashboards/surge/ai-reputation', '/dashboards/surge/packy', '/dashboards/ai-quota',
  '/dashboards/dsh/usage',
  '/dashboards/usage/reconcile',
  '/dashboards/xproj/sessions', '/dashboards/xproj/pain',
  '/dashboards/net/summary', '/dashboards/net/trend',
  '/dashboards/gate/reasons',
  '/dashboards/z4pro',
  '/dashboards/host-restart',
  '/dashboards/health',
  '/dashboards/superagent',
  '/dashboards/scheduler',
  // 设备与软件看板（2026-12-09 P0）：读三台 fleet-inventory 快照，只呈现不采集。
  '/dashboards/inventory/hardware',
  '/dashboards/inventory/services',
  '/dashboards/inventory/agents',
  '/dashboards/inventory/alerts',
  '/dashboards/inventory/history',
])

/** superagent 调度快照（dsfolder 的 superagent-status --snapshot 每轮原子写入）。 */
const SUPERAGENT_STATUS_FILE = join(homedir(), '.dsh/superagent-reports/status.json')
/** Surge 节点信誉数据源（surge-auto ai-node-reputation 输出）。 */
const SURGE_STATE_FILE = join(homedir(), '.local/state/surge-auto/ai-reputation-state.json')
const SURGE_EVENTS_FILE = join(homedir(), '.local/state/surge-auto/health-watch-events.jsonl')
/** PackyCode 端点可达性数据源（surge-auto scripts/packy-probe.py 输出）。 */
const PACKY_PROBE_FILE = join(homedir(), '.local/state/surge-auto/packy-probe-state.json')
/**
 * Fallback probe strength, used only when the state file does not say.
 *
 * The probe itself reports `authenticated` when it managed to load a Packy API
 * key (keychain `PACKYCODE_API_KEY`, or `~/.grok/config.toml`) and got HTTP 200
 * from `/v1/models`; that is the N5 "认证业务" bar. It reports
 * `unauthenticated` when no credential was available, which only proves network
 * reachability. Defaulting to the weaker claim means a missing or malformed
 * state file can never make the card look stronger than the evidence.
 */
const PACKY_PROBE_KIND = 'unauthenticated'
/** ai-node-reputation 状态 → 看板展示标签（client 侧同样维护一份 locale，这里只用于后端聚合兜底）。 */
const SURGE_STATUS_LABEL = {
  healthy: 'healthy', grok_403: 'grok_403', xai_blocked: 'xai_blocked',
  xai_banned: 'xai_banned', dead: 'dead', xai_partial: 'xai_partial',
}

const DEFAULT_TARGETS = [
  { name: 'dsh-web', url: 'http://127.0.0.1:3080' },
  { name: 'los-gateway', url: 'http://127.0.0.1:8080' },
  { name: 'los-otel', port: 4318 },
  // 示例目标（可经 /dashboards/probe-targets 编辑增删；本机服务默认，远程/内部服务按部署配置）
  // 2026-12-10：原示例是 local-agent:10086（herdr/kimi 旧桥），已久无监听 ⇒ 只在“重置为默认”
  // 时才会复活一个永久红点。换成始终在听的访问网关端口。
  { name: 'dsh-access-gate', port: 3088 },
]

const DEFAULT_WIDGETS = [
  // 宿主自身（2026-10-26）：这是「重启宿主」按钮的落地席位。放在**第一位**是因为它回答
  // "这个宿主还好吗、要不要重载"——比用量/节点更靠前。数据来自 dsh-web-host-restart 的
  // /host-restart/status（同源回环），本插件只呈现不持有重启逻辑。
  { id: 'host-restart', type: 'host', endpoint: '/dashboards/host-restart', title: '宿主（重启）', refreshMs: 15000 },
  { id: 'los-usage', type: 'stat', endpoint: '/dashboards/los/usage', title: 'LLM 用量 24h', refreshMs: 60000 },
  { id: 'los-nodes', type: 'matrix', endpoint: '/dashboards/los/nodes', title: '执行节点', refreshMs: 30000 },
  { id: 'los-tasks', type: 'tasks', endpoint: '/dashboards/los/tasks', title: '任务队列', refreshMs: 30000 },
  { id: 'los-latency', type: 'chart', endpoint: '/dashboards/los/trends', title: 'provider 延迟', refreshMs: 300000 },
  { id: 'mbp-load', type: 'chart', endpoint: '/dashboards/macos/history', title: '本机负载', refreshMs: 30000 },
  { id: 'fleet-hosts', type: 'fleet', endpoint: '/dashboards/fleet', title: '设备心跳', refreshMs: 60000 },
  // 设备与软件看板（2026-12-09）：采集层在 dsfolder/scripts/fleet-probe，三台机器各自
  // 300s 产出 latest.json，M1 的 fleet-collect 汇总到 ~/.dsh/storages/dashboards/<host>/inventory/。
  // 本插件只读、只呈现，不做 SSH、不重算覆盖率。
  { id: 'fleet-hardware', type: 'table', endpoint: '/dashboards/inventory/hardware', title: '设备与硬件', refreshMs: 60000 },
  { id: 'mbp-mem', type: 'stat', endpoint: '/dashboards/macos', title: '本机内存', refreshMs: 30000 },
  // 磁盘（2026-10-22）：三口径卡片——硬可用 / 可清除 / 有效可用，数据来自 readDiskSnapshot()
  // （与告警同一份快照）。60s 节奏：磁盘是慢变量，且 probe 每次约 45ms。
  { id: 'mbp-disk', type: 'disk', endpoint: '/dashboards/macos', title: '本机磁盘', refreshMs: 60000 },
  { id: 'svc-probe', type: 'list', endpoint: '/dashboards/probe', title: '关键服务', refreshMs: 30000 },
  { id: 'kuma-status', type: 'list', endpoint: '/dashboards/kuma', title: '服务状态', refreshMs: 30000 },
  { id: 'fleet-services', type: 'table', endpoint: '/dashboards/inventory/services', title: '设备服务', refreshMs: 60000 },
  // 设备告警（2026-12-10 P1）：alerts.jsonl 已经由 fleetAlertTimer 每 60s 落账，但此前没有任何
  // 消费者——183 条变化只有 curl 看得到。这张卡只读台账（不重算阈值、不新建 timer）。
  { id: 'fleet-alerts', type: 'table', endpoint: '/dashboards/inventory/alerts', title: '设备告警', refreshMs: 60000 },
  // 远端 24h 趋势（2026-12-10 P1）：只读 samples/*.jsonl，回答“在变坏还是抖动”。
  { id: 'fleet-trend', type: 'fleetTrend', endpoint: '/dashboards/inventory/history', title: '设备 24h 趋势', refreshMs: 120000 },
  { id: 'feed-digests', type: 'feed', endpoint: '/dashboards/feed/digests', title: 'feed 采集摘要', refreshMs: 60000 },
  { id: 'surge-ai-rep', type: 'surge', endpoint: '/dashboards/surge/ai-reputation', title: 'Surge 节点信誉', refreshMs: 30000 },
  { id: 'surge-packy', type: 'packy', endpoint: '/dashboards/surge/packy', title: 'PackyCode 出口', refreshMs: 60000 },
  { id: 'agent-inventory', type: 'table', endpoint: '/dashboards/inventory/agents', title: 'Agent 与插件', refreshMs: 120000 },
  { id: 'ai-quota', type: 'quota', endpoint: '/dashboards/ai-quota', title: 'AI 额度', refreshMs: 60000 },
  { id: 'dsh-usage', type: 'usage', endpoint: '/dashboards/dsh/usage', title: 'DSH 消耗 7d', refreshMs: 120000 },
  { id: 'usage-reconcile', type: 'reconcile', endpoint: '/dashboards/usage/reconcile', title: '消耗对账', refreshMs: 120000 },
  { id: 'xproj-sessions', type: 'chart', endpoint: '/dashboards/xproj/sessions', title: '跨项目会话（三态）', refreshMs: 300000 },
  { id: 'xproj-pain', type: 'list', endpoint: '/dashboards/xproj/pain', title: '跨项目重复痛点', refreshMs: 300000 },
  // 网络观测（2026-10-25 A 批）：数据面唯一写者是 launchd net-observe（按日 jsonl），
  // 唯一读入口是 dsfolder 的 net-history.mjs / net-rollup.mjs —— 本插件**只呈现**，
  // 用 `list` 复用既有渲染器（客户端无需新类型）。300s 节奏：light 每小时 1 条，
  // 跟 losPollMs 没意义（会比数据源本身快 5 倍地读同一份台账）。
  { id: 'net-summary', type: 'list', endpoint: '/dashboards/net/summary', title: '网络观测（信号）', refreshMs: 300000 },
  { id: 'net-trend', type: 'list', endpoint: '/dashboards/net/trend', title: '网络趋势（日桶）', refreshMs: 300000 },
  // Rust 门禁原因直方图（2026-10-27）：数据面唯一写者是 dsfolder 的 rust-repo-gate-run.mjs
  // （.rust-los-gov/gate-runs.jsonl，append-only）；本插件只读最后一行、只呈现。
  // 为什么值得一张卡：`timeout: 3` 这种压平计数看不出「缺命令/权限/真超时」，三者处置完全不同
  // （2026-10-08 那次假红就是这么被读错的）。60s 节奏：门禁每天 1 次，卡是给人随时看最近一次。
  { id: 'gate-reasons', type: 'list', endpoint: '/dashboards/gate/reasons', title: 'Rust 门禁原因', refreshMs: 60000 },
  // 极空间 Z4Pro 设备健康（复用 list widget 渲染，客户端无需新增 widget 类型）
  // 120s 节奏：SSH + smartctl 全量采集约 3-6s，且盘/池是慢变量
  { id: 'z4pro-health', type: 'list', endpoint: '/dashboards/z4pro', title: '极空间 Z4Pro', refreshMs: 120000 },
  // 健康摘要（2026-10-28）：dsh-health-panel 原本注册第 9 个 conversation.view，
  // 被 tab 条溢出菜单吞掉（实测 scrollWidth==clientWidth 只容 8 个）⇒ 用户从来看不见。
  // 裁决：诊断层不占导航，降级为这张摘要卡；详情仍在它自己的 /health-panel/report。
  // 追加在末尾而非插到中间：store 优先的迁移按"缺失项追加"，插到中间会打乱既有顺序。
  { id: 'health-panel', type: 'list', endpoint: '/dashboards/health', title: '健康（诊断）', refreshMs: 60000 },
  // superagent 调度闭环（2026-11-01）：读 dsfolder 的 tick 快照
  // （~/.dsh/superagent-reports/status.json）。为什么值得一张卡：这块能力有 5 条判据
  // 各自可跑，但"现在要不要我出手"原先散在四条命令里 —— 没人问就等于没有观测面。
  // 快照由 tick 每 30 分钟原子写入，本插件只读、只呈现，不做任何判定。
  { id: 'superagent', type: 'list', endpoint: '/dashboards/superagent', title: 'superagent 调度', refreshMs: 60000 },
  // 调度面（2026-11-19）：四个地方各自在安排定时任务，彼此不知道对方存在。
  // 这张卡把「谁在跑/谁坏了/谁有积压」压成 6 行；每行只读现成产物，读不到就显示判不了。
  { id: 'scheduler-surfaces', type: 'list', endpoint: '/dashboards/scheduler', title: '调度面', refreshMs: 60000 },
]

/** /dashboards/snapshot 单 widget 最坏等待（2026-09-01 per-widget deadline；
 * 超时回当前快照+deadlineExceeded 标记，双保险于 poller 的 freshWaitCapMs）。 */
const SNAPSHOT_WIDGET_DEADLINE_MS = 3000

/** ── 配置解析：defaulting happens here, never inline ─────────────────── */
function resolveConfig(config) {
  const c = config ?? {}
  const losUrl = c.losUrl ?? process.env.LOS_GATEWAY_URL ?? 'http://127.0.0.1:8080'
  const losEnvFile = c.losEnvFile ?? process.env.LOS_ENV_FILE ?? null
  return {
    // 角色与 mirror 上游（不认识的值一律当 primary，避免拼错配置就静默不采集）
    role: c.role === 'mirror' ? 'mirror' : 'primary',
    upstreamUrl: String(c.upstreamUrl ?? process.env.DSH_DASHBOARDS_UPSTREAM ?? 'http://127.0.0.1:3080').replace(/\/+$/, ''),
    upstreamTimeoutMs: c.upstreamTimeoutMs ?? 30_000,
    losUrl,
    losEnvFile,
    // 本机 web 宿主地址：宿主重启卡片回环读 `/host-restart/status`（该事实的唯一实现
    // 属于 dsh-web-host-restart；本插件只呈现）。
    hostUrl: String(c.hostUrl ?? process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080').replace(/\/+$/, ''),
    losPollMs: c.losPollMs ?? 60000,
    macos: {
      enabled: c.macos?.enabled ?? true,
      // 30s：与 los 节点心跳（30-45s）同频，图表粒度足够；los 已含同源 load/内存快照
      pollMs: c.macos?.pollMs ?? 30000,
      historyPoints: c.macos?.historyPoints ?? 120,
      // 磁盘口径（2026-10-22 方案 A）：主判据 = 「两个缓冲是否见底」的绝对 GiB 地板，不是百分比。
      // diskAlertPct 保留但默认 0（=关闭）：显式配了才当"硬占用天花板"，且只看 hardUsedPct。
      diskAlertPct: c.macos?.diskAlertPct ?? 0,
      diskAlertHardFreeGb: c.macos?.diskAlertHardFreeGb ?? 15,
      diskAlertPurgeableFloorGb: c.macos?.diskAlertPurgeableFloorGb ?? 2,
      diskAlertHardFreeGuardGb: c.macos?.diskAlertHardFreeGuardGb ?? 30,
      diskAlertCooldownMs: c.macos?.diskAlertCooldownMs ?? 6 * 3600_000,
      diskAlertCheckMs: c.macos?.diskAlertCheckMs ?? 300_000,
      // 慢变量降频（B2）：df/ps 分钟级，默认 5×pollMs（150s）复用缓存
      slowCmdMs: c.macos?.slowCmdMs ?? 150_000,
      // 变化门控写入（B1）：默认开
      writeGate: c.macos?.writeGate ?? true,
    },
    glances: {
      enabled: c.glances?.enabled ?? false,
      url: c.glances?.url ?? 'http://127.0.0.1:61209',
      pollMs: c.glances?.pollMs ?? 10000,
    },
    kuma: {
      enabled: c.kuma?.enabled ?? false,
      url: c.kuma?.url ?? '',
      token: c.kuma?.token ?? null,
      pollMs: c.kuma?.pollMs ?? 30000,
    },
    probe: {
      pollMs: c.probe?.pollMs ?? 30000,
      targets: Array.isArray(c.probe?.targets) && c.probe.targets.length ? c.probe.targets : DEFAULT_TARGETS,
    },
    surgeRep: {
      pollMs: c.surgeRep?.pollMs ?? 30000,
      stateFile: c.surgeRep?.stateFile ?? SURGE_STATE_FILE,
      eventsFile: c.surgeRep?.eventsFile ?? SURGE_EVENTS_FILE,
    },
    packyProbe: {
      pollMs: c.packyProbe?.pollMs ?? 60000,
      stateFile: c.packyProbe?.stateFile ?? PACKY_PROBE_FILE,
      // 探针由 external 调度（建议 ≥15min）；60min 之后的结果不再当实时状态。
      freshMs: c.packyProbe?.freshMs ?? 3_600_000,
    },
    aiQuota: {
      pollMs: c.aiQuota?.pollMs ?? 300_000,
      quotaAxiEnabled: c.aiQuota?.quotaAxiEnabled ?? true,
      quotaAxiProviders: Array.isArray(c.aiQuota?.quotaAxiProviders) && c.aiQuota.quotaAxiProviders.length
        ? c.aiQuota.quotaAxiProviders
        : [...QUOTA_AXI_PROVIDERS],
      quotaAxiTimeoutMs: c.aiQuota?.quotaAxiTimeoutMs ?? 15000,
      autoRefreshGrok: c.aiQuota?.autoRefreshGrok ?? true,
      autoRefreshKimi: c.aiQuota?.autoRefreshKimi ?? true,
    },
    z4pro: {
      // 默认开：脚本只读采集（ssh + smartctl + virsh），无副作用；脚本缺失时降级为错误提示
      enabled: c.z4pro?.enabled ?? true,
      script: c.z4pro?.script ?? Z4PRO_HEALTH_SCRIPT,
      // 120s：SSH 往返 + 6 盘 SMART + virsh 约 3-6s，且盘/池/VM 是慢变量
      pollMs: c.z4pro?.pollMs ?? 120_000,
      // 采集本身有 45s 内部超时；给 60s 硬上限兜底（与 probe 的 D 态防护同理）
      timeoutMs: c.z4pro?.timeoutMs ?? 60_000,
      host: c.z4pro?.host ?? 'z4pro',
    },
    // 出网清单开关（P0-6）：未配置 = 全开（保持既有行为）；显式 false 即关闭该项外呼。
    // 关闭只停「外呼」，不影响读本机文件的采集（feed/history/surge/dsh-usage 照常）。
    egress: {
      los: c.egress?.los ?? true,
      quotaApis: c.egress?.quotaApis ?? true,
      quotaAxi: c.egress?.quotaAxi ?? true,
      grokRefresh: c.egress?.grokRefresh ?? true,
      kimiRefresh: c.egress?.kimiRefresh ?? true,
      kuma: c.egress?.kuma ?? true,
      glances: c.egress?.glances ?? true,
      probe: c.egress?.probe ?? true,
      z4pro: c.egress?.z4pro ?? true,
      diskAlert: c.egress?.diskAlert ?? true,
    },
  }
}

/** ── los token 解析链 ──────────────────────────────────────────────── */
function readEnvToken(names) {
  for (const n of names) {
    const v = process.env[n]
    if (v) return v.trim()
  }
  return null
}

function parseEnvFile(file, key) {
  if (!file) return null
  try {
    const text = readFileSync(file, 'utf8')
    const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'))
    if (!m) return null
    return m[1].trim().replace(/^["']|["']$/g, '')
  } catch {
    return null
  }
}

function parseCredentials(file, key) {
  try {
    const text = readFileSync(file, 'utf8')
    const m = text.match(new RegExp(`^\\s*${key}:\\s*["']?([^"'\n]+)`, 'm'))
    if (!m) return null
    return m[1].trim()
  } catch {
    return null
  }
}

function resolveTokens(cfg) {
  const authToken = cfg.losToken
    ?? readEnvToken(['LOS_AUTH_TOKEN'])
    ?? parseCredentials(CRED_FILE, 'LOS_AUTH_TOKEN')
  const operatorToken = cfg.losOperatorToken
    ?? readEnvToken(['LOS_OPERATOR_TOKEN'])
    ?? parseEnvFile(cfg.losEnvFile, 'LOS_OPERATOR_TOKEN')
    ?? parseCredentials(CRED_FILE, 'LOS_OPERATOR_TOKEN')
  return { authToken, operatorToken }
}

/** ── los 采集（双 token 回退） ───────────────────────────────────────
 * 2026-09-01 修复错误归因：原实现在 attempt 失败后直接 fallthrough 并
 * 抛「需 token」——token 已配置但请求超时（AbortSignal.timeout 8s）时
 * 报错信息误导（把 TimeoutError 吞成「未配置 token」）。现保留真实错误。
 */
async function losFetch(cfg, tokens, path, { operator = false } = {}) {
  // P0-6：出网开关在**最靠近 socket 的地方**再判一次（调用点判断只是省事，
  // 真正的拦断面在这里）——关闭后不可能有任何代码路径绕过它发出请求。
  if (!egressEnabled(cfg, 'los')) throw new Error(`los 出网已关闭（Config.egress.los=false）: ${path}`)
  const url = `${cfg.losUrl}${path}`
  let lastErr = null
  const tried = []
  const attempt = async (label, headers) => {
    tried.push(label)
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) })
      if (!res.ok) throw new Error(`los ${path} HTTP ${res.status}`)
      return res
    } catch (e) {
      lastErr = e
      throw e
    }
  }
  const missing = (what) => new Error(`los ${path} 需 ${what}（Config / credentials / env 未配置）`)
  const failed = () => new Error(`los ${path} 请求失败: ${lastErr?.message ?? lastErr}（已尝试 ${tried.join('/')}）`)
  if (operator) {
    if (tokens.operatorToken) {
      try { return await attempt('operator', { 'x-los-operator-token': tokens.operatorToken }) } catch { /* fallthrough */ }
    }
    throw tried.length ? failed() : missing('operator token')
  }
  if (tokens.authToken) {
    try { return await attempt('bearer', { Authorization: `Bearer ${tokens.authToken}` }) } catch { /* fallthrough */ }
  }
  if (tokens.operatorToken) {
    try { return await attempt('operator', { 'x-los-operator-token': tokens.operatorToken }) } catch { /* fallthrough */ }
  }
  throw tried.length ? failed() : missing('token（Config.losToken / credentials / losEnvFile）')
}

/**
 * 宿主自身状态：同源回环读 `dsh-web-host-restart` 的 status 路由。
 *
 * 为什么不在这里重算 turns/pending/daemon：那三个事实的唯一实现属于重启插件
 * （它还持有审计台账与四道闸门）。重复实现会立刻分叉——用户看到的"在跑 1 个"
 * 与按钮真实的判断依据可能不同，而这正是最不该不一致的地方。
 * @param {object} cfg - resolved plugin config.
 * @returns {Promise<object>} `{ available, ...status }` or `{ available: false, reason }`.
 */
async function collectHostRestart(cfg) {
  const url = `${String(cfg.hostUrl ?? 'http://127.0.0.1:3080').replace(/\/$/, '')}/host-restart/status`
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) })
    if (res.status === 404) {
      // 能力缺失与"状态良好"必须分开：404 意味着 dsh-web-host-restart 没装/被禁用。
      return { available: false, reason: 'dsh-web-host-restart 未启用（/host-restart 不存在）' }
    }
    if (!res.ok) return { available: false, reason: `HTTP ${res.status}` }
    const body = await res.json()
    return { available: true, ...body }
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

async function collectLosUsage(cfg, tokens) {
  // 显式 24h 窗口（与 widget 标题「LLM 用量 24h」一致）；los /usage/summary 缺省是 7 天，
  // 不传会把 7 天汇总当成 24h 展示（成本数字差 ~26 倍，2026-08-19 实测对拍）。
  const from = new Date(Date.now() - 24 * 3600_000).toISOString()
  const res = await losFetch(cfg, tokens, `/usage/summary?from=${encodeURIComponent(from)}`)
  const d = await res.json()
  return {
    // 透传 los 实际窗口（ISO 字符串），供对账视图标注口径（los 缺省 7d，本插件显式传 24h）
    from: d.from ?? null,
    to: d.to ?? null,
    totals: d.totals ?? null,
    byProviderModel: (d.byProviderModel ?? []).map((r) => ({
      provider: r.provider, model: r.model, calls: r.modelResponseCount,
      // los 行无 totalTokens/cacheHitRate 字段（只有 prompt/completion/hit/miss），2026-08-19 修正映射
      tokens: (r.promptTokens ?? 0) + (r.completionTokens ?? 0),
      costUsd: r.estimatedCostUsd ?? 0,
      cacheHitRate: (r.cacheHitTokens ?? 0) + (r.cacheMissTokens ?? 0) > 0
        ? (r.cacheHitTokens ?? 0) / ((r.cacheHitTokens ?? 0) + (r.cacheMissTokens ?? 0))
        : null,
    })),
    callTelemetry: (d.callTelemetry ?? []).map((r) => ({
      provider: r.provider, model: r.model, callCount: r.callCount,
      errorCount: r.errorCount, avgDurationMs: r.avgDurationMs,
    })),
  }
}

async function collectLosTrends(cfg, tokens) {
  const res = await losFetch(cfg, tokens, '/metrics/trends')
  const d = await res.json()
  return {
    from: d.from, to: d.to,
    series: (d.series ?? []).map((s) => ({
      provider: s.provider, model: s.model,
      points: (s.points ?? []).map((p) => ({
        day: p.day, callCount: p.callCount ?? 0, errorCount: p.errorCount ?? 0,
        avgDurationMs: p.avgDurationMs ?? null, p95DurationMs: p.p95DurationMs ?? null,
      })),
    })),
  }
}

async function collectLosMetrics(cfg, tokens) {
  const res = await losFetch(cfg, tokens, '/metrics')
  return parsePrometheus(await res.text())
}

async function collectLosNodes(cfg, tokens) {
  const res = await losFetch(cfg, tokens, '/nodes', { operator: true })
  const nodes = await res.json()
  if (!Array.isArray(nodes)) return { error: 'los /nodes 返回非数组' }
  return nodes.map((n) => ({
    nodeId: n.nodeId, hostLabel: n.hostLabel ?? null, status: n.status ?? 'unknown',
    version: n.version ?? null, rolloutState: n.rolloutState ?? null,
    connectModes: n.connectModes ?? [],
    capacity: n.capacity ?? null,
    lastHeartbeatAt: n.lastHeartbeatAt ?? null,
    heartbeatAgeSec: n.lastHeartbeatAt
      ? Math.max(0, Math.round((Date.now() - new Date(n.lastHeartbeatAt).getTime()) / 1000))
      : null,
  }))
}

/**
 * los 任务队列快照（只读）。数据来自网关 `/tasks` + `/nodes`，本插件只做聚合，
 * 不直连 Postgres、不触发/取消任务。
 *
 * 口径说明（卡片上也要能看到）：
 * - `succeeded24h` / `failed24h` 按 `updatedAt`（终止态的任务没有 `finishedAt`；
 *   实测 succeeded/failed 的 finishedAt 为 null，用 finishedAt 会把所有终态漏掉）。
 * - `/tasks?limit=500` 是最新 500 条；`truncated` 表示可能还有更老的终态没被计入。
 * - `oldestQueuedSec` 只对当前 queued 计算；没有 queued 时为 null。
 */
async function collectLosTasks(cfg, tokens) {
  const [tasksRes, nodesRes] = await Promise.all([
    losFetch(cfg, tokens, '/tasks?limit=500', { operator: true }),
    losFetch(cfg, tokens, '/nodes', { operator: true }),
  ])
  const tasks = await tasksRes.json()
  const nodes = await nodesRes.json()
  if (!Array.isArray(tasks)) return { error: 'los /tasks 返回非数组' }
  const now = Date.now()
  const cutoff = now - 24 * 3600_000
  const byStatus = {}
  let oldestQueuedAt = null
  const recent = []
  for (const t of tasks) {
    const st = String(t?.status ?? 'unknown')
    byStatus[st] = (byStatus[st] ?? 0) + 1
    const created = t?.createdAt ? Date.parse(t.createdAt) : NaN
    if (st === 'queued' && Number.isFinite(created) && (oldestQueuedAt == null || created < oldestQueuedAt)) oldestQueuedAt = created
    const updated = t?.updatedAt ? Date.parse(t.updatedAt) : NaN
    // 只把“当前活跃”或“24h 内失败/阻塞”放进最近列表；10-07 的 77 条 blocked
    // 是历史遗留，计入 totals 但不能霸占卡片。
    const active = st === 'running' || st === 'queued'
    const recentTerminal = (st === 'failed' || st === 'blocked') && Number.isFinite(updated) && updated >= cutoff
    if ((active || recentTerminal) && Number.isFinite(updated)) {
      recent.push({
        id: String(t.id ?? ''),
        status: st,
        nodeId: t.nodeId ?? null,
        projectId: t.projectId ?? null,
        ageSec: Math.max(0, Math.round((now - (Number.isFinite(created) ? created : updated)) / 1000)),
        updatedAt: t.updatedAt ?? null,
      })
    }
  }
  recent.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  const executors = Array.isArray(nodes)
    ? nodes.filter((n) => (n?.nodeKind ?? 'executor') === 'executor')
    : []
  const online = Array.isArray(nodes) ? executors.filter((n) => n?.status === 'online').length : null
  const total = Array.isArray(nodes) ? executors.length : null
  const terminal24h = tasks.filter((t) => {
    const st = String(t?.status ?? '')
    const updated = t?.updatedAt ? Date.parse(t.updatedAt) : NaN
    return (st === 'succeeded' || st === 'failed' || st === 'blocked') && Number.isFinite(updated) && updated >= cutoff
  })
  return {
    generatedAt: new Date(now).toISOString(),
    totals: {
      queued: byStatus.queued ?? 0,
      running: byStatus.running ?? 0,
      blocked: byStatus.blocked ?? 0,
      succeeded24h: terminal24h.filter((t) => t.status === 'succeeded').length,
      failed24h: terminal24h.filter((t) => t.status === 'failed').length,
      blocked24h: terminal24h.filter((t) => t.status === 'blocked').length,
    },
    byStatus,
    oldestQueuedSec: oldestQueuedAt == null ? null : Math.max(0, Math.round((now - oldestQueuedAt) / 1000)),
    nodes: { online, total },
    recent: recent.slice(0, 8),
    sampled: tasks.length,
    truncated: tasks.length >= 500,
  }
}

/**
 * 跨项目事实面（los `/cross-project/summary`，契约 `los.cross-project-summary`）。
 *
 * 由 **los 网关**提供数据（los 拥有那三张投影表）；本插件只做代理与呈现，
 * **不**直连 Postgres —— 否则"谁拥有投影"的边界就破了。
 *
 * ★ 段 `degraded` 必须**原样透传**给卡片：los 侧用它是为了表达"投影从未跑过"，
 *   与"确实没有会话/没有痛点"是两件不同的事。在这里吞掉它，就等于把
 *   "没数据"伪装成"数据是零"（本仓与 los 都反复登记过的反模式）。
 */
async function collectXproj(cfg, tokens) {
  const res = await losFetch(cfg, tokens, '/cross-project/summary')
  const d = await res.json()
  const catalog = d.catalog ?? {}
  const pain = d.pain ?? {}
  const injection = d.injection ?? {}
  return {
    asOf: d.asOf ?? null,
    // 原样透传：{ isDegraded, reasons[] }
    degraded: d.degraded ?? { isDegraded: true, reasons: ['los 未返回 degraded 字段（契约不符）'] },
    catalog: {
      sessions: catalog.sessions ?? 0,
      byState: catalog.byState ?? { current: 0, resolved: 0, unknown: 0 },
      projects: catalog.projects ?? [],
      lastEventAt: catalog.lastEventAt ?? null,
    },
    pain: {
      patternVersion: pain.patternVersion ?? null,
      totalSessions: pain.totalSessions ?? 0,
      patterns: pain.patterns ?? [],
    },
    injection: {
      markerVersion: injection.markerVersion ?? null,
      days: injection.days ?? 0,
      runtimeContextInjections: injection.runtimeContextInjections ?? 0,
      skillCatalogInjections: injection.skillCatalogInjections ?? 0,
      daily: injection.daily ?? [],
    },
  }
}

/** 跨项目会话：按三态汇总（current / resolved / unknown）。 */
async function collectXprojSessions(cfg, tokens) {
  const d = await collectXproj(cfg, tokens)
  return {
    asOf: d.asOf,
    degraded: d.degraded,
    sessions: d.catalog.sessions,
    byState: d.catalog.byState,
    projects: d.catalog.projects.slice(0, 20),
    lastEventAt: d.catalog.lastEventAt,
  }
}

/** 跨项目痛点：按 sessions 去重排序（"多少会话踩了"比"踩了多少次"更代表影响面）。 */
async function collectXprojPain(cfg, tokens) {
  const d = await collectXproj(cfg, tokens)
  return {
    asOf: d.asOf,
    degraded: d.degraded,
    patternVersion: d.pain.patternVersion,
    totalSessions: d.pain.totalSessions,
    patterns: d.pain.patterns,
    injection: {
      days: d.injection.days,
      runtimeContextInjections: d.injection.runtimeContextInjections,
      skillCatalogInjections: d.injection.skillCatalogInjections,
    },
  }
}

/** ── 网络观测（A 批，2026-10-25）────────────────────────────────────────
 *
 * 数据面契约（B2/B3 定稿，别在这里重复实现）：
 *   · 唯一**写者** = launchd `com.echerlos.net-observe`（+ full/report），落
 *     `~/.local/state/net-observe/YYYY-MM-DD.jsonl`；
 *   · 唯一**读入口** = `dsfolder/scripts/net/net-history.mjs`（单轮汇总，三态 state）
 *     与 `net-rollup.mjs`（时间桶）。二者都有三态退出码：0 ok / 1 有问题 / 2 判不了。
 *   ⇒ 本插件只**呈现**：spawn 那个读入口拿 JSON。**绝不**在这里解析台账——否则立刻
 *     出现第二份"什么算新鲜/什么算缺天"的口径（本仓最贵的缺陷类别）。
 *
 * 判据纪律（照抄 B6 monitor-doctor 踩过的两条）：
 *   ① helper 缺失/超时/输出非 JSON ⇒ 返 `degraded.reasons`，**不是 500、也不是 0**；
 *   ② helper 报 state=unknown（判不了）时，卡片必须显式说"判不了"，不得画成"正常"。
 */
const NET_HELPER_TIMEOUT_MS = 15000
/** 每次都读 env（而不是模块加载时读一次）：测试要在 import 之后改指向夹具目录，
 *  而"import 顺序决定行为"正是本仓登记过的脆弱形态（见 test 里两次假失败）。 */
function netHelperDir() {
  return process.env.DSH_DASHBOARDS_NET_DIR || join(homedir(), 'syncfolder/project/dsfolder/scripts/net')
}

/** 跑一次读入口脚本；**永不抛**（失败以 {ok:false,reason} 表达，让卡片说真话）。 */
function runNetHelper(script, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(netHelperDir(), script), ...args], {
      timeout: NET_HELPER_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      // ⚠️ 读入口的退出码是**语义**（0 ok / 1 有问题 / 2 判不了），不是"跑挂了"。
      // 所以判据是 **stdout 能不能解析成 JSON**，绝不能把非零退出当失败 ——
      // 否则 state=degraded（最常见的真实状态）会被渲染成"采集失败"，把数据丢掉。
      // 真实翻车记录：首版按 err 判失败，于是 net-history 一报 degraded 摘要卡就空了。
      const text = String(stdout ?? '').trim()
      if (text) {
        try { return resolve({ ok: true, data: JSON.parse(text), helperExit: err?.code ?? 0 }) } catch { /* 落到下面 */ }
      }
      const tail = String(stderr ?? '').trim().split('\n').filter(Boolean).pop()
      const code = err?.code ?? 'error'
      resolve({ ok: false, reason: `${script} 没有可解析的 JSON（退出码 ${code}）${tail ? ` · ${tail}` : ''}` })
    })
  })
}

const NET_BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB']
/** 字节 → 人类可读。**null 保持 null**（缺值不许折成 0）。 */
function fmtNetBytes(v) {
  if (v == null || !Number.isFinite(v)) return null
  let n = Math.abs(v); let i = 0
  while (n >= 1024 && i < NET_BYTE_UNITS.length - 1) { n /= 1024; i += 1 }
  return `${v < 0 ? '-' : ''}${n < 10 ? n.toFixed(2) : n.toFixed(1)} ${NET_BYTE_UNITS[i]}`
}

/** 信号四态 → list 行的三态（pass=ok / warn=degraded / fail=down / unknown=degraded+明说判不了）。
 *  为什么 unknown 不单列一种颜色：现渲染器只有 up/degraded/down 三个词，
 *  与其偷偷画成 down（夸大）或 up（掩盖），不如画成 degraded 并在 detail 里写明"判不了"。 */
function netSignalRow(name, level, detail) {
  const lv = String(level ?? 'unknown')
  return {
    name,
    ok: lv === 'pass' || lv === 'ok',
    degraded: lv === 'warn' || lv === 'degraded' || lv === 'unknown',
    detail: lv === 'unknown' ? `判不了 · ${detail ?? '—'}` : `${lv} · ${detail ?? '—'}`,
  }
}

/**
 * Rust 门禁台账（dsfolder）末行的**原因直方图**。
 *
 * 数据面唯一写者：`dsfolder/scripts/rust-repo-gate-run.mjs`（append-only jsonl）。
 * 本插件只读最后一行、只呈现 —— 不复算判定，也不把缺失补成 0：
 *   · 台账缺失/读失败/末行坏 JSON ⇒ `degraded` 并点名原因（**不是 0 行**）
 *   · 末行没有 `reasons`（旧版 runner 写的）或桶和 != checks ⇒ 第 0 行直接报违约
 * 这三条对应本项目反复踩过的「空即通过」：没有数据 ≠ 全部通过。
 */
async function collectGateReasons() {
  const file = join(homedir(), 'syncfolder/project/dsfolder/.rust-los-gov/gate-runs.jsonl')
  const src = dirname(file)
  const degradedOut = (why) => ({ asOf: null, degraded: { reasons: [why] }, results: [], total: 0, source: src })
  if (!existsSync(file)) return degradedOut(`未找到门禁台账：${file}`)
  let last
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    last = lines[lines.length - 1]
  } catch (e) {
    return degradedOut(`读台账失败：${e.message}`)
  }
  let row
  try { row = JSON.parse(last) } catch (e) {
    return degradedOut(`台账末行不是合法 JSON：${e.message}`)
  }
  const reasons = row.reasons ?? {}
  const checks = Number(row.checks ?? 0)
  const sum = Object.values(reasons).reduce((a, b) => a + b, 0)
  const violations = []
  if (!Object.prototype.hasOwnProperty.call(row, 'reasons')) violations.push('该行没有 reasons 字段（旧版 runner 写的，升版前的原因不可见）')
  if (sum !== checks) violations.push(`桶和 ${sum} != checks ${checks}`)
  const bucketState = (k) => (k === 'pass' ? 'pass'
    : (k.startsWith('env:') || k.startsWith('timeout:')) ? 'unknown'
    : k.startsWith('skip:') ? 'warn'
    : (k.startsWith('fail:') || k.startsWith('error:')) ? 'fail' : 'unknown')
  const rows = [netSignalRow('台账', violations.length ? 'fail' : 'pass',
    `${row.ts ?? '—'} · checks ${checks} · 桶和 ${sum}${violations.length ? ` · ${violations.join('；')}` : ''}`)]
  const ordered = Object.entries(reasons).sort((a, b) => b[1] - a[1])
  for (const [k, v] of ordered) rows.push(netSignalRow(k, bucketState(k), `${v} 条`))
  if (!ordered.length) rows.push(netSignalRow('原因', 'unknown', '该行没有任何桶 —— 不是"全绿"，是没记录'))
  const asOf = row.ts ?? null
  const ageMs = asOf ? Math.max(0, Date.now() - Date.parse(asOf)) : null
  return { asOf, ageMs, degraded: violations.length ? { reasons: violations } : null, results: rows, total: rows.length, source: src }
}

/**
 * superagent 调度快照（只读、只呈现）。
 *
 * 数据面：`~/.dsh/superagent-reports/status.json`，由 dsfolder 的
 * `scripts/superagent-status.mjs --snapshot` 每轮原子写入（tmp + rename）。
 * 判定权在 dsfolder（card-state / maintenance / session-signal / escalation），
 * 本函数**不做任何判定**，只把三个桶与维护期翻译成几行。
 *
 * 三态必须分开（V3：空态与故障态是两句话）：
 *   · 文件不存在 ⇒ "还没生成过快照"（degraded，含下一步：跑一次 tick）
 *   · JSON 不可解析 ⇒ "快照坏了"（degraded，点名原因）
 *   · 正常但计数为 0 ⇒ 如实呈现 0，而不是说"无异常"
 */
export async function collectSuperagentStatus(file = SUPERAGENT_STATUS_FILE) {
  const src = dirname(file)
  const degradedOut = (why) => ({
    asOf: null, degraded: { reasons: [why] }, results: [], total: 0, source: src,
    resultsFallback: [netSignalRow('快照', 'unknown', why)],
  })
  if (!existsSync(file)) return degradedOut(`还没有快照（${file}）——跑一次 superagent-tick 就会生成`)
  let doc
  try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { return degradedOut(`快照不可解析：${e.message}`) }
  const counts = doc.counts ?? {}
  const maint = doc.maintenance ?? {}
  const rows = []
  rows.push(netSignalRow('快照新鲜度', 'pass', `${doc.at ?? '—'}`))
  rows.push(netSignalRow('维护期', maint.blocksDispatch ? 'warn' : 'pass',
    `${maint.state ?? 'unknown'}${maint.blocksDispatch ? '（拦截派发）' : ''} · ${maint.reason ?? '—'}`))
  // 0 是**真实的零**，不是"判不了"：把空态写成 unknown 会让读者以为数据坏了（V2/V3）。
  // 只有字段缺失（老快照/形状变了）才降级为 unknown 并点名。
  const countRow = (label, value, emptyNote) => {
    if (value == null) return netSignalRow(label, 'unknown', '快照里没有这个字段（形状可能变了）')
    return netSignalRow(label, 'pass', value === 0 ? `0 张${emptyNote ? `（${emptyNote}）` : ''}` : `${value} 张`)
  }
  rows.push(countRow('可派', counts.ready, '没有待派卡'))
  rows.push(countRow('在跑', counts.running, '没有在跑的会话'))
  // 需你处理 > 0 是**真信号**（不是故障）：停在 warn 而不是 fail —— 它要人出手，但系统没坏
  rows.push(netSignalRow('需你处理', (counts.actionable ?? 0) > 0 ? 'warn' : 'pass', `${counts.actionable ?? 0} 张`))
  rows.push(netSignalRow('历史遗留', (counts.stale ?? 0) > 0 ? 'warn' : 'pass', `${counts.stale ?? 0} 张（结束但无可核回报）`))
  for (const item of (doc.actionable ?? []).slice(0, 5)) {
    rows.push(netSignalRow(`✋ ${item.id ?? '?'}`, 'warn', String(item.why ?? '—')))
  }
  for (const item of (doc.running ?? []).slice(0, 5)) {
    rows.push(netSignalRow(`⏳ ${item.id ?? '?'}`, item.verdict === 'progress' ? 'pass' : (item.verdict === 'unknown' ? 'unknown' : 'warn'),
      `${item.verdict ?? '?'}${item.quietMin == null ? '' : ` · 静默 ${item.quietMin}m`} · ${item.reason ?? '—'}`))
  }
  return {
    asOf: doc.at ?? null,
    state: (counts.actionable ?? 0) > 0 ? 'needs-you' : (doc.stale?.length ? 'stale' : 'ok'),
    degraded: doc.ledgerIssue ? { reasons: [doc.ledgerIssue] } : null,
    results: rows,
    total: rows.length,
    source: src,
  }
}

async function collectNetSummary() {
  const r = await runNetHelper('net-history.mjs', ['--json', '--days', '2'])
  if (!r.ok) return { asOf: null, degraded: { reasons: [r.reason] }, results: [], total: 0, source: netHelperDir() }
  const d = r.data ?? {}
  const counts = d.latest?.counts ?? {}
  const rows = []
  // 第一行永远是"台账本身可不可信"，不让读者先看信号再猜数据是否新鲜
  rows.push(netSignalRow('台账', d.freshness === 'ok' ? 'pass' : (d.state === 'unknown' ? 'unknown' : 'warn'),
    `${d.rows ?? 0} 行 · 新鲜度 ${d.freshness ?? '—'} · ${d.gaps?.length ? `缺 ${d.gaps.join(',')}` : '无缺天'} · 解析失败 ${d.parseErrors ?? 0}`))
  for (const [k, v] of Object.entries(d.latest?.signals ?? {})) rows.push(netSignalRow(k, v, null))
  rows.push(netSignalRow('信号计数', counts.fail ? 'fail' : counts.unknown ? 'unknown' : counts.warn ? 'warn' : 'pass',
    `pass ${counts.pass ?? 0} / warn ${counts.warn ?? 0} / fail ${counts.fail ?? 0} / unknown ${counts.unknown ?? 0}`))
  return {
    asOf: d.asOf ?? null,
    state: d.state ?? 'unknown',
    freshness: d.freshness ?? null,
    ageMs: d.ageMs ?? null,
    degraded: null,
    results: rows,
    total: rows.length,
    source: netHelperDir(),
  }
}

async function collectNetTrend() {
  // 日桶不是偏好而是实测结论（B3）：light 每小时 1 条 ⇒ 小时桶 rows=1，
  // 桶内增量结构性不可得；跨桶增量才是流量面，所以趋势卡只看日桶。
  const r = await runNetHelper('net-rollup.mjs', ['--json', '--hours', String(24 * 7), '--bucket-minutes', '1440'])
  if (!r.ok) return { asOf: null, degraded: { reasons: [r.reason] }, results: [], total: 0, source: netHelperDir() }
  const d = r.data ?? {}
  const buckets = [...(d.buckets ?? [])].sort((a, b) => String(a.bucket).localeCompare(String(b.bucket)))
  const rows = buckets.map((b) => {
    const c = b.signalCounts ?? {}
    const up = fmtNetBytes(b.traffic?.inBytesDelta)
    const down = fmtNetBytes(b.traffic?.outBytesDelta)
    const traffic = b.traffic?.valid
      ? `↑${up ?? '—'} ↓${down ?? '—'}`
      : `流量面不可得 · ${b.traffic?.note ?? '—'}`
    const level = c.fail ? 'fail' : c.unknown ? 'unknown' : c.warn ? 'warn' : 'pass'
    return netSignalRow(String(b.bucket ?? '').slice(5, 10), level,
      `${traffic} · 信号 p${c.pass ?? 0}/w${c.warn ?? 0}/f${c.fail ?? 0}/u${c.unknown ?? 0} · ${b.rows ?? 0} 行`)
  })
  return {
    asOf: buckets.length ? buckets[buckets.length - 1].lastTs ?? null : null,
    bucketMs: d.bucketMs ?? null,
    degraded: null,
    results: rows,
    total: rows.length,
    source: netHelperDir(),
  }
}

/** ── macOS 原生探针（零安装，异步 execFile，绝不阻塞事件循环） ──────
 * 2026-08-16 修复：原 spawnSync 链在 SMB/NFS 挂载 stall 时会以 D 态子进程
 * 同步卡死事件循环（曾冻住协调重启的 force-exit 定时器 3.5 分钟）。
 * 现改异步 execFile + SIGKILL 硬上限；整体看门狗由轮询基座 timeoutMs 兜底
 * （单命令失败只降级该字段，不拖垮整次采集）。
 */
const PROBE_CMD_TIMEOUT_MS = 3000
/** 单次采集整体硬上限（看门狗；超时记 error，下一拍重试）。 */
const PROBE_TOTAL_TIMEOUT_MS = 12000

/** 执行外部命令并归一化失败信息。
 *
 * 2026-10-08 修诊断可读性：原实现 `String(err.message).slice(0, 200)` 对 execFile
 * 的「Command failed: <整条命令>\n<stderr>」直接从命令中间截断 —— 真正的原因
 * （stderr / 超时被杀）全被切掉，界面上只剩半条命令行。实测「DSH 消耗 7d」卡片
 * 长期显示 `dsh-usage: Command failed: python3 …/dsh-usage-aggregate.py --from-ms
 * 1790819552068 --cache /Users/echerlos/.dsh/storages/dsh-dashboards/usage-ag`，
 * 完全看不出是 20s 硬超时。现在：失败原因前置（截断也不会丢），stderr 保留尾部。
 */
function runExec(cmd, args, timeoutMs = PROBE_CMD_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) {
        // D 态子进程 SIGKILL 也可能被延迟到 I/O 返回——异步等待不会阻塞事件循环。
        const reason = err.killed || err.signal
          ? `超时/killed ${err.signal ?? 'SIGKILL'} after ${timeoutMs}ms`
          : `exit ${err.code ?? '?'}`
        const tail = String(stderr ?? '').trim().slice(-300)
        resolve({ error: `[${reason}] ${cmd} ${args.join(' ')}${tail ? ` :: ${tail}` : ''}`.slice(0, 400) })
        return
      }
      resolve({ out: stdout })
    })
  })
}

/** ── 磁盘口径（2026-10-22 方案 A：一源、一模型、一消费者）────────────────
 * 此前磁盘有两个求值器：collectMacos 每 slowCmdMs 跑一次 `df -h`（只看得到硬可用），
 * checkDiskAlert 又独立跑一次 `df -h` 按 capacity% 判阈值。于是同一台机器上
 * 「看板说 93% 已满」与「iStat 说还有 91 GB 可用」并存，而 85% 阈值在含可清除口径下
 * 10 天误报 54 次（FEISHU-MESSAGE-AUDIT）。
 *
 * 现在：readDiskSnapshot() 是**唯一**读盘入口（probe 优先、df 降级、30s 复用同一份），
 * collectMacos 与 checkDiskAlert 都读它 ⇒ 两者不可能给出不同的事实。
 *
 * 数据源为什么是 Swift probe 而不是 df：
 *   - df/statfs 只能给硬可用，没有 purgeable（Pulse 与 df 同源，所以它也和 iStat 差 50 GB）；
 *   - 「用户还能写多少」的权威口径是 NSURL 的 availableCapacityForImportantUsage
 *     （Finder / iStat Menus 用它，important − available == iStat 的 Purgeable）；
 *   - osascript/JXA 这条路实测不可用：resourceValuesForKeys 对本组键返回空字典。
 * 编译一次（实测 1.78s / 63KB），之后每次 40–50ms；源码在 tools/diskprobe.swift 里可 review，
 * 缓存键 = 源码 sha256 ⇒ 改源码自动重编，不需要手工清缓存。
 * 拿不到 probe 时**降级到 df 并让 purgeable=null**（渲染 `—`），绝不填 0（V2）。
 */
const DISK_PROBE_SRC = fileURLToPath(new URL('./tools/diskprobe.swift', import.meta.url))
const DISK_PROBE_BIN = join(DEFAULTS_DIR, 'bin/diskprobe')
const DISK_PROBE_TRUST = join(DEFAULTS_DIR, 'bin/diskprobe.src.sha256')
const DISK_PROBE_RETRY_MS = 10 * 60_000
const DISK_PROBE_TTL_MS = 30_000
// 模块级 logger 挂钩：collectMacos/readDiskSnapshot 在 apply() 之外，ctx 拿不到（见 apply 顶部赋值）
let moduleLogger = null

let diskProbeState = { bin: null, reason: null, checkedAt: 0 }
let diskCacheAt = 0
let diskCacheSnap = null
let diskInflight = null

function sha256File(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

/** 保证 probe 二进制存在且与源码 sha256 一致；失败返回 null 并把原因留在 diskProbeState。 */
async function ensureDiskProbeBinary() {
  const now = Date.now()
  if (diskProbeState.bin) return diskProbeState.bin
  // 编译失败要节流重试：swiftc 缺失时每 30s 试一次的代价是每拍白起一个进程
  if (diskProbeState.reason && now - diskProbeState.checkedAt < DISK_PROBE_RETRY_MS) return null
  diskProbeState.checkedAt = now
  const srcHash = sha256File(DISK_PROBE_SRC)
  if (!srcHash) {
    diskProbeState.reason = 'probe-source-missing'
    moduleLogger?.warn?.(`[dsh-dashboards] 磁盘 probe 源码缺失: ${DISK_PROBE_SRC}`)
    return null
  }
  let cachedHash = null
  try {
    cachedHash = readFileSync(DISK_PROBE_TRUST, 'utf8').trim()
  } catch { /* 首次运行没有 trust 文件，走编译 */ }
  if (cachedHash === srcHash) {
    try {
      accessSync(DISK_PROBE_BIN, fsConstants.X_OK)
      diskProbeState = { bin: DISK_PROBE_BIN, reason: null, checkedAt: now }
      return DISK_PROBE_BIN
    } catch { /* 二进制被删了：重新编译 */ }
  }
  try {
    mkdirSync(dirname(DISK_PROBE_BIN), { recursive: true })
    const tmp = `${DISK_PROBE_BIN}.tmp-${process.pid}`
    const r = await runExec('swiftc', ['-O', DISK_PROBE_SRC, '-o', tmp], 120_000)
    if (r.error) throw new Error(r.error)
    renameSync(tmp, DISK_PROBE_BIN)
    writeFileSync(DISK_PROBE_TRUST, `${srcHash}\n`, 'utf8')
    diskProbeState = { bin: DISK_PROBE_BIN, reason: null, checkedAt: now }
    moduleLogger?.info?.(`[dsh-dashboards] 磁盘 probe 已编译: ${DISK_PROBE_BIN}`)
    return DISK_PROBE_BIN
  } catch (e) {
    diskProbeState = { bin: null, reason: `probe-compile-failed: ${e.message}`.slice(0, 200), checkedAt: now }
    moduleLogger?.warn?.(`[dsh-dashboards] 磁盘 probe 不可用（降级到 df，purgeable 记 null）: ${e.message}`)
    return null
  }
}

/** df -h 行（parseDf 的字符串形态）→ deriveDisk 需要的字节数；解析不出就返回 null（不猜）。 */
function dfRowToBytes(row) {
  if (!row) return null
  const sizeBytes = dfHumanToBytes(row.size)
  const availBytes = dfHumanToBytes(row.avail)
  if (sizeBytes == null || availBytes == null) return null
  return { sizeBytes, availBytes }
}

/** 本机 TM 本地快照清单（purgeable 的来源归因，纯展示，300s 缓存）。
 *  `tmutil listlocalsnapshots /` 无需 root（实测用户态可读），输出形如
 *  `com.apple.TimeMachine.2026-10-22-064618.local`（本地时间、秒精度）。
 *  解析不出就用 null —— 卡片显示"来源未知"，绝不猜 0。 */
const DISK_SNAP_TTL_MS = 300_000
const diskSnapshotCache = { at: 0, value: null }
async function readLocalTimeMachineSnapshots() {
  const now = Date.now()
  if (diskSnapshotCache.value && now - diskSnapshotCache.at < DISK_SNAP_TTL_MS) return diskSnapshotCache.value
  const out = { count: null, latestAt: null, latestName: null, error: null }
  const r = await runExec('tmutil', ['listlocalsnapshots', '/'], 8000)
  if (r.error || !r.out) {
    out.error = (r.error ?? 'empty-output').slice(0, 120)
  } else {
    // 解析在 lib/disk.mjs（纯函数 + 单测）；这里只管执行与缓存。
    Object.assign(out, parseLocalSnapshots(r.out))
  }
  diskSnapshotCache.value = out
  diskSnapshotCache.at = now
  return out
}

/**
 * 唯一读盘入口。返回 deriveDisk 结果 + asOf/crossCheck/degraded/reasons。
 * @param {object|null} dfRow 调用方（collectMacos）已有的 df 行，用于降级与交叉校验；不传则只靠 probe。
 */
async function readDiskSnapshot(dfRow = null) {
  const now = Date.now()
  if (diskCacheSnap && now - diskCacheAt < DISK_PROBE_TTL_MS) return diskCacheSnap
  if (diskInflight) return diskInflight
  diskInflight = (async () => {
    const reasons = []
    let probe = null
    const bin = await ensureDiskProbeBinary()
    if (bin) {
      const r = await runExec(bin, [], 5000)
      if (!r.error && r.out) {
        const parsed = parseDiskProbe(r.out)
        if (parsed.probe) probe = parsed.probe
        else reasons.push(`probe-${parsed.error}`)
      } else {
        reasons.push('probe-exec-failed')
      }
    } else {
      reasons.push(diskProbeState.reason ?? 'probe-unavailable')
    }
    const snap = deriveDisk({ probe, dfRow: probe ? null : dfRow, reasons })
    snap.asOf = new Date(now).toISOString()
    snap.asOfMs = now
    // 可清除空间的**来源归因**（纯展示）：purgeable 主体是本机 TM 快照链。它不是判据的
    // 一部分（判据只看字节地板），只回答"这 51 GiB 是哪来的"——否则用户看到"可清除
    // 51 GiB"无法判断该不该动。取不到就记 error，卡片渲染"来源未知"而不是编一个数。
    snap.snapshots = await readLocalTimeMachineSnapshots().catch((e) => ({ count: null, latestAt: null, error: String(e?.message ?? e) }))
    // 交叉校验：probe 与 df 的硬可用不该差太多（df -h 只有 1 Gi 粒度，容差取 max(3%, 1GiB)）
    const dfBytes = dfRowToBytes(dfRow)
    if (probe && dfBytes) {
      const cc = crossCheck(snap, dfBytes)
      snap.crossCheck = { ok: cc.ok, deltaBytes: cc.deltaBytes ?? null, toleranceBytes: cc.toleranceBytes ?? null }
      if (!cc.ok) {
        snap.degraded = true
        snap.reasons.push('df-mismatch')
      }
    }
    diskCacheAt = now
    diskCacheSnap = snap
    return snap
  })()
  try {
    return await diskInflight
  } finally {
    diskInflight = null
  }
}

let prevNet = null
let prevNetAt = 0

/** 慢变量降频缓存（B2）：df 容量/ps 进程数分钟级变化，按 slowCmdMs 复用缓存，
 * 避免每拍重复 exec（df 可能卡挂载，ps 遍历 500+ 进程）。镜像
 * mac-performance-monitor 的 batteryReadInterval/SMC slowInterval 语义。 */
const slowCmdCache = { df: { at: 0, out: null }, ps: { at: 0, out: null } }

async function collectMacos(cfg) {
  // 慢变量降频判定的基准时间（网络差分用函数内后面的 now；这里是降频用）
  const slowNow = Date.now()
  // 各命令并行执行：总耗时 = max(单命令) 而非累加；df 卡住不影响 load/mem/cpu。
  const slowMs = cfg.macos.slowCmdMs
  const dfDue = shouldRefreshSlow(slowCmdCache.df.at, slowNow, slowMs)
  const psDue = shouldRefreshSlow(slowCmdCache.ps.at, slowNow, slowMs)
  const [load, memsize, ncpu, model, pagesize, vmstat, iostat, dfRes, netstat, psRes] = await Promise.all([
    runExec('sysctl', ['-n', 'vm.loadavg']),
    runExec('sysctl', ['-n', 'hw.memsize']),
    runExec('sysctl', ['-n', 'hw.ncpu']),
    runExec('sysctl', ['-n', 'hw.model']),
    runExec('sysctl', ['-n', 'hw.pagesize']),
    runExec('vm_stat'),
    runExec('iostat', ['-c', '2', '-w', '1']),
    dfDue ? runExec('df', ['-h', '/', '/System/Volumes/Data']) : Promise.resolve(slowCmdCache.df.out ?? { out: null }),
    runExec('netstat', ['-ib']),
    psDue ? runExec('ps', ['-ax', '-o', 'pid=']) : Promise.resolve(slowCmdCache.ps.out ?? { out: null }),
  ])
  // 慢变量只在真正重跑时更新缓存（失败保留旧值，避免缓存被 error 污染）
  if (dfDue && dfRes?.out) { slowCmdCache.df = { at: slowNow, out: dfRes } }
  if (psDue && psRes?.out) { slowCmdCache.ps = { at: slowNow, out: psRes } }
  const df = dfRes
  const ps = psRes

  const loadavg = load.out ? parseLoadavg(load.out) : null
  const pages = vmstat.out ? parseVmStat(vmstat.out) : {}
  const pageSize = pagesize.out ? Number(pagesize.out.trim()) : 16384
  const memTotalMb = memsize.out ? Math.round(Number(memsize.out.trim()) / 1024 / 1024) : null
  // macOS vm_stat 的 free 页仅指「真空闲」；可用内存应计入 inactive/speculative/purgeable
  // （可回收缓存），否则 usedPct 会误报 ~98%。los 的 memoryAvailableMb（host_statistics）
  // 与此口径一致，可用作交叉校验。
  const reclaimable = (pages.inactive ?? 0) + (pages.speculative ?? 0) + (pages.purgeable ?? 0)
  const freeMb = pages.free != null ? Math.round((pages.free * pageSize) / 1024 / 1024) : null
  const availMb = pages.free != null ? Math.round(((pages.free + reclaimable) * pageSize) / 1024 / 1024) : null
  const memUsedPct = memTotalMb && availMb != null ? Math.round(((memTotalMb - availMb) / memTotalMb) * 1000) / 10 : null
  const cpu = iostat.out ? parseIostatCpu(iostat.out) : null
  const disks = df.out ? parseDf(df.out) : []
  // 磁盘口径（2026-10-22）：disks 是 df 的原始行（保留给既有消费者/兼容），
  // disk 是唯一判据对象（硬可用 / 可清除 / 有效可用 + 降级原因）。两者同一次采集得出，
  // 不再让告警自己去跑第二个 df。
  // ⚠️ 磁盘失败绝不能拖垮整个 macOS 载荷（load/mem/cpu 与它是同一个 collect）：
  //    probe 编译/执行异常一律降级成 disk=null，由上层按「缺值」处理，不抛。
  let disk = null
  try {
    const snap = await readDiskSnapshot(disks.find((d) => d.mount === '/System/Volumes/Data') ?? null)
    // 卡片上的状态点必须由**与告警同一个** judgeDiskAlert 算出 —— 否则会出现"卡片绿灯、
    // 告警照样推出去"这种最坏的自我矛盾。这里只把等级附上去，不另写一套阈值。
    disk = snap == null ? null : {
      ...snap,
      level: judgeDiskAlert({
        snap,
        cfg: {
          hardFreeGb: cfg.macos.diskAlertHardFreeGb,
          purgeableFloorGb: cfg.macos.diskAlertPurgeableFloorGb,
          hardFreeGuardGb: cfg.macos.diskAlertHardFreeGuardGb,
          pctCeiling: cfg.macos.diskAlertPct > 0 ? cfg.macos.diskAlertPct : null,
        },
      }).level,
    }
  } catch (e) {
    moduleLogger?.warn?.(`[dsh-dashboards] 磁盘快照失败（其余指标照常）: ${e?.message ?? e}`)
  }
  const ifaces = netstat.out ? parseNetstatIb(netstat.out) : {}
  const processCount = ps.out ? ps.out.trim().split('\n').filter(Boolean).length : null

  // 网络速率（累计字节差分）：**基线的样本时刻必须与它携带的字节数对应**。
  // 旧实现在这里写 `prevNetAt = Date.now()`（函数返回时刻），而 netstat 输出是
  // 采样时刻的快照；采集超时后仍在后台跑完、与新一拍交叉完成时，后返回者覆盖
  // 基线 ⇒ 基线=「旧样本 + 新时刻」，下一拍用不匹配的 dt 差分更长时间窗口的
  // 差值 → 速率虚高。现交由 publishNetSample 统一守卫（样本时刻 + 最小 dt +
  // 过期发布拒绝），并把 reason 随快照下发（不可用时要说明原因，而不是静默 null）。
  const netSampleAt = Date.now()
  const netStep = publishNetSample(prevNet, ifaces, netSampleAt)
  prevNet = netStep.next
  prevNetAt = netStep.next?.at ?? netSampleAt
  const netInBps = netStep.rate?.inBps ?? null
  const netOutBps = netStep.rate?.outBps ?? null
  const netRateReason = netStep.rate ? 'ok' : netStep.reason

  return {
    host: hostname(),
    platform: 'darwin',
    cpuModel: model.out?.trim() ?? null,
    cores: ncpu.out ? Number(ncpu.out.trim()) : null,
    loadavg,
    cpu,
    memory: { totalMb: memTotalMb, freeMb, availMb, usedPct: memUsedPct },
    disks,
    disk,
    net: { inBps: netInBps, outBps: netOutBps, ifaces: Object.fromEntries(Object.entries(ifaces).slice(0, 8)), rateReason: netRateReason },
    processCount,
  }
}

/** ── 服务探活 ────────────────────────────────────────────────────────
 * 2026-08-19 P2：状态三分——ok(<400) / degraded(4xx) / down(≥500 或不可达)；
 * HEAD 405（方法不允许）自动降级 GET 复测（服务在但 HEAD 未实现）。
 *
 * 2026-12-10（P0-8）：单次 3s 超时会被**宿主自身的瞬时卡顿**放大成“服务挂了”
 * （实测 02:56 本机 load 68 时 dsh-web/los-gateway 同拍判 unreachable，4 分钟后自愈）。
 * 现在：整轮共享 9s 绝对预算；传输失败重试一次；连续两轮失败才 `confirmed`。
 * 状态条只对 confirmed 判红，首轮失败显示“疑似”。
 */
const PROBE_BUDGET_MS = 9000
const PROBE_ATTEMPT_MS = 3000
const PROBE_RETRY_DELAY_MS = 250
/** 失败状态（按 name+地址，不按名字：换地址要重新算）。 */
const probeFailureState = new Map()

function probeKey(t) {
  return `${t.name}|${t.url ?? `${t.host ?? '127.0.0.1'}:${t.port ?? ''}`}`
}
function probeRemaining(deadline) {
  return Math.max(0, deadline - Date.now())
}

async function tryProbe(url, method, deadline) {
  const budget = Math.min(PROBE_ATTEMPT_MS, probeRemaining(deadline))
  if (budget < 200) return null
  try {
    return await fetch(url, { method, signal: AbortSignal.timeout(budget) })
  } catch {
    return null
  }
}

async function probeOne(target, deadline = Date.now() + PROBE_BUDGET_MS) {
  const started = Date.now()
  if (target.url) {
    let res = await tryProbe(target.url, 'HEAD', deadline)
    // 只对**传输失败**重试一次；4xx/5xx 是服务自己的答复，不重试。
    if (!res && probeRemaining(deadline) > 800) {
      await sleep(PROBE_RETRY_DELAY_MS)
      res = await tryProbe(target.url, 'HEAD', deadline)
    }
    if (res?.status === 405) res = await tryProbe(target.url, 'GET', deadline)
    if (!res) {
      return { name: target.name, ok: false, degraded: false, detail: probeRemaining(deadline) < 200 ? 'budget exhausted' : 'unreachable', latencyMs: Date.now() - started }
    }
    const status = res.status
    return {
      name: target.name,
      ok: status < 400,
      degraded: status >= 400 && status < 500,
      detail: `HTTP ${status}`,
      latencyMs: Date.now() - started,
    }
  }
  if (target.port) {
    const host = target.host ?? '127.0.0.1'
    const budget = Math.min(PROBE_ATTEMPT_MS, probeRemaining(deadline))
    if (budget < 200) return { name: target.name, ok: false, degraded: false, detail: 'budget exhausted', latencyMs: Date.now() - started }
    return await new Promise((resolve) => {
      const sock = createConnection({ host, port: target.port })
      const timer = setTimeout(() => {
        sock.destroy()
        resolve({ name: target.name, ok: false, degraded: false, detail: 'timeout', latencyMs: Date.now() - started })
      }, budget)
      sock.once('connect', () => {
        clearTimeout(timer)
        sock.end()
        resolve({ name: target.name, ok: true, degraded: false, detail: 'tcp ok', latencyMs: Date.now() - started })
      })
      sock.once('error', (e) => {
        clearTimeout(timer)
        resolve({ name: target.name, ok: false, degraded: false, detail: String(e.code ?? e.message).slice(0, 60), latencyMs: Date.now() - started })
      })
    })
  }
  return { name: target.name, ok: false, degraded: false, detail: 'no url/port' }
}

async function collectProbe(cfg) {
  // P0-6：探针目标是用户可编辑列表（可含外部 URL），逐项关闭的唯一开关。
  if (!egressEnabled(cfg, 'probe')) {
    return { enabled: false, reason: '探活出网已关闭（Config.egress.probe=false）', total: 0, ok: 0, degraded: 0, down: 0, results: [] }
  }
  const targets = loadProbeTargets(cfg)
  const deadline = Date.now() + PROBE_BUDGET_MS
  const results = await Promise.all(targets.map(async (t) => {
    const r = await probeOne(t, deadline)
    const key = probeKey(t)
    if (r.ok || r.degraded) {
      probeFailureState.delete(key)
      return { ...r, consecutiveFails: 0, since: null, confirmed: false }
    }
    const prev = probeFailureState.get(key) ?? { fails: 0, since: null }
    const next = { fails: prev.fails + 1, since: prev.since ?? new Date().toISOString() }
    probeFailureState.set(key, next)
    return { ...r, consecutiveFails: next.fails, since: next.since, confirmed: next.fails >= 2 }
  }))
  const ok = results.filter((r) => r.ok).length
  const degraded = results.filter((r) => r.degraded).length
  return { enabled: true, total: results.length, ok, degraded, down: results.length - ok - degraded, results }
}

/** ── 极空间 Z4Pro 设备健康（外部脚本 + list widget 形态适配） ────────
 * 脚本契约：`node z4pro-health.mjs --json` 输出
 *   { verdict: 'ok'|'warning'|'critical', summary: {...}, findings: [{level,key,msg}] }
 * 退出码 0/1/2 表达 verdict —— 但 runExec 在非零退出时会丢弃 stdout，
 * 故用 `bash -c 'node "$0" --json || true'` 包一层，保证任何 verdict 都能取到 JSON。
 *
 * 输出适配成 ListCard 的 results[{name,ok,degraded,detail}]：
 * 这里刻意输出"固定检查清单"而非直接映射 findings，让列表头部的
 * `x/y up` 具备"y 项检查中 x 项通过"的确定语义（findings 只用于补充异常行）。
 */
async function collectZ4Pro(cfg) {
  const c = cfg.z4pro
  if (!c.enabled) return { enabled: false, reason: 'z4pro 未启用（Config.z4pro.enabled）' }
  if (!existsSync(c.script)) {
    return { enabled: true, error: `z4pro 巡检脚本不存在: ${c.script}` }
  }
  const exec = await runExec('bash', ['-c', 'node "$0" --json 2>/dev/null || true', c.script], c.timeoutMs)
  if (exec.error) return { enabled: true, error: `z4pro 巡检执行失败: ${exec.error}` }
  let payload
  try {
    payload = JSON.parse(exec.out)
  } catch (e) {
    return { enabled: true, error: `z4pro 巡检输出非 JSON: ${String(e?.message ?? e).slice(0, 140)}` }
  }

  // 形态适配交给纯函数（lib/parsers.mjs:z4proToRows，带单测）——
  // 本函数只负责 IO（spawn/超时/降级）与 JSON 解析，保持可测性。
  return { enabled: true, ...z4proToRows(payload) }
}

/** ── feed 采集摘要报告（scheduler 落盘文件，只读，零持久化） ──────────
 * 读 ~/.dsh/scheduler-reports/feed/feed-digest-*.md 最新 N 份。
 * 文件名即时间戳（feed-digest-YYYYMMDD-HHMM.md，本地时区）；正文截断返回，
 * 卡片展开显示。目录缺失/无产出时降级为空列表 + 提示（不报错）。
 */
const FEED_MAX_DIGESTS = 5
const FEED_MAX_TEXT = 8000

function parseFeedTimestamp(file) {
  const m = String(file).match(/^feed-digest-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\.md$/)
  if (!m) return null
  const [, y, mo, d, h, mi] = m
  // 无时区 ISO：浏览器端按本地时区解析，与文件名（本地时间）一致
  return `${y}-${mo}-${d}T${h}:${mi}:00`
}

function collectFeedDigests() {
  let all = []
  try {
    all = readdirSync(FEED_DIR)
      .filter((f) => /^feed-digest-\d{8}-\d{4}\.md$/.test(f))
      .sort()
      .reverse()
  } catch {
    return { dir: FEED_DIR, count: 0, available: 0, truncated: false, digests: [], error: 'feed 报告目录不可读（尚无 job 产出？）' }
  }
  // P0-1：截断必须显式上报（available=截断前真实条数），客户端显示「显示 N/M 条」。
  // 旧实现直接 slice 后把 count 当成总数，看板上「5 份」无法区分「只有 5 份」与
  // 「有 23 份只给看 5 份」。
  const capped = capList(all, FEED_MAX_DIGESTS)
  const digests = capped.items.map((file) => {
    let text = ''
    try {
      text = readFileSync(join(FEED_DIR, file), 'utf8').replace(/^\uFEFF/, '')
    } catch {
      text = ''
    }
    const first = (text.split('\n')[0] ?? '').trim()
    const title = first.startsWith('#') ? first.replace(/^#+\s*/, '') : (first || file)
    const body = capText(text, FEED_MAX_TEXT)
    return {
      file,
      at: parseFeedTimestamp(file),
      title: title.slice(0, 120),
      titleTruncated: title.length > 120,
      lines: text.split('\n').filter((l) => l.trim()).length,
      size: text.length,
      text: body.text,
      textTotalChars: body.totalChars,
      textTruncated: body.truncated,
    }
  })
  return {
    dir: FEED_DIR,
    count: digests.length,
    available: capped.available,
    truncated: capped.truncated,
    limits: { digests: FEED_MAX_DIGESTS, textChars: FEED_MAX_TEXT },
    digests,
  }
}

/** ── Surge AI 节点信誉（surge-auto ai-node-reputation 派生展示） ───── */
function collectSurgeRep(cfg) {
  const stateFile = cfg.surgeRep.stateFile
  const eventsFile = cfg.surgeRep.eventsFile
  let state = null
  let stateErr = null
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    stateErr = `状态文件缺失（先运行 ai-node-reputation.mjs run）: ${stateFile}`
  }

  // 事件流尾部（source=ai-node-reputation，最多 8 条）。
  // P0-1：统计「匹配到多少条」再截断，让看板能区分「只有 3 条」与「有 40 条只给看 8 条」；
  // P0-4：时间戳不可信的事件丢弃并计数（脏时间会污染排序与「最近事件」语义）。
  const recentEvents = []
  let matched = 0
  let implausible = 0
  try {
    const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const e = JSON.parse(lines[i])
        if (e.source === 'ai-node-reputation') {
          matched += 1
          // e.ts 是 ISO 串，而 plausibleTimestamp 内部走 Number(ts) —— 对 ISO 得 NaN，
          // 于是**每一条**事件都被判成不可信：实测线上 eventsAvailable==eventsImplausible==4479、
          // recentEvents 恒为空（"最近事件"整块从未显示过）。必须先 parse 成毫秒再判。
          const tsMs = typeof e.ts === 'string' ? Date.parse(e.ts) : NaN
          if (!Number.isFinite(tsMs) || !plausibleTimestamp(tsMs)) { implausible += 1; continue }
          if (recentEvents.length < 8) {
            recentEvents.push({ ts: e.ts, type: e.type, node: e.node ?? null, reason: e.reason ?? null })
          }
        }
      } catch { /* 忽略坏行 */ }
    }
  } catch { /* 事件文件缺失 → 空列表 */ }

  const report = state?.lastReport ?? null
  const nodes = []
  const summary = { healthy: 0, grok_403: 0, xai_blocked: 0, xai_banned: 0, dead: 0, xai_partial: 0, quarantined: 0 }
  if (report?.probeResults) {
    for (const [name, r] of Object.entries(report.probeResults)) {
      const ai = r.ai ?? {}
      const control = r.control ?? {}
      const ctrlEntry = Object.values(control)[0] ?? null
      const q = state.quarantined?.[name] ?? null
      const status = r.status in summary ? r.status : 'xai_partial'
      summary[status] += 1
      if (q) summary.quarantined += 1
      nodes.push({
        name,
        status,
        xai: ai['api.x.ai'] ?? null,
        grok: ai['grok.com'] ?? null,
        openai: ai['api.openai.com'] ?? null,
        ctrl: ctrlEntry,
        quarantined: !!q,
        quarantineSince: q?.since ?? null,
        cooldownUntil: q?.cooldownUntil ?? null,
        reason: q?.reason ?? null,
      })
    }
    nodes.sort((a, b) => {
      const order = { dead: 0, xai_banned: 1, xai_blocked: 2, grok_403: 3, xai_partial: 4, healthy: 5 }
      return (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.name.localeCompare(b.name)
    })
  }

  return {
    updatedAt: state?.lastRunAt ?? null,
    lastApplyAt: state?.lastApplyAt ?? null,
    summary,
    nodes,
    recentEvents,
    eventsAvailable: matched,
    // 截断只统计「可信事件」中被裁掉的（不可信事件单列 eventsImplausible，不混算）
    eventsTruncated: (matched - implausible) > recentEvents.length,
    eventsImplausible: implausible,
    error: stateErr,
  }
}

/** ── PackyCode 端点可达性（type 'packy'，/dashboards/surge/packy） ────────
 *
 * 这个卡片存在的原因：Surge 的 `fallback`/`url-test` 只问"请求是否完成"，而被 WAF
 * 拒绝的成员答得很快 —— 一个 403 的节点能在延迟 urltest 里胜出，fallback 也会一直
 * 当它健康。能区分"可达(200/401)"与"被拦(403)"的信号在两个代理里都表达不出来：
 * Surge 组的 `url=` 无认证也无状态类策略；sing-box 的 urltest 直接拒绝 `headers`
 * 字段（1.14.2 报 `json: unknown field "headers"`）。所以探针在代理之外跑
 * （surge-auto scripts/packy-probe.py），卡片只读它的结论。
 *
 * 诚实边界：probeKind 固定为 unauthenticated —— 见 PACKY_PROBE_KIND 注释。
 */
function collectPackyProbe(cfg) {
  let state = null
  let error = null
  try {
    state = JSON.parse(readFileSync(cfg.packyProbe.stateFile, 'utf8'))
  } catch {
    error = `探测状态文件缺失（先运行 surge-auto scripts/packy-probe.py）: ${cfg.packyProbe.stateFile}`
  }

  const capturedAt = state?.capturedAt ?? null
  // plausibleTimestamp 收的是**数字**时间戳（内部 Number(ts)），而 packy-probe.py 写的是
  // ISO 串；直接传字符串会 NaN ⇒ 永远判成不可信 ⇒ stale 恒 true。先 parse 再判。
  const capturedMs = typeof capturedAt === 'string' ? Date.parse(capturedAt) : NaN
  const plausible = Number.isFinite(capturedMs) && plausibleTimestamp(capturedMs)
  const ageMs = plausible ? Date.now() - capturedMs : null
  // 时间戳不可信或缺失一律按 stale 处理：宁可显示"结果过期"，也不能把旧探测当实时。
  const stale = ageMs == null || ageMs > cfg.packyProbe.freshMs

  return {
    updatedAt: capturedAt,
    ageMs,
    stale,
    probeUrl: state?.probeUrl ?? null,
    // probeKind comes from the probe itself -- it is the only party that knows
    // whether it actually sent a credential. Unknown/missing state falls back to
    // "unauthenticated"; never the other way round, because claiming
    // business-level on no evidence is exactly the failure this field prevents.
    probeKind: typeof state?.probeKind === 'string' && state.probeKind
      ? state.probeKind
      : PACKY_PROBE_KIND,
    keySource: state?.keySource ?? null,
    samples: state?.samples ?? null,
    okCount: state?.okCount ?? 0,
    standbyCandidates: Array.isArray(state?.standbyCandidates) ? state.standbyCandidates : [],
    results: Array.isArray(state?.results) ? state.results : [],
    error,
  }
}

/** ── macOS 趋势持久化（history.jsonl，事件溯源风格） ─────────────────
 * 追加写一行/点；启动加载最近 maxPoints 点（重启不清零，2026-08-19 P2）。
 * 磁盘错误一律静默降级：采集链路不因持久化失败中断。
 */
function loadHistoryFromDisk(maxPoints) {
  try {
    const lines = readFileSync(HISTORY_FILE, 'utf8').trim().split('\n').filter(Boolean)
    if (lines.length > maxPoints * 3) {
      // 文件超长 → 压缩只保留最近 maxPoints 行（30s/点 ≈ 2 天/1200 行后触发）。
      // P0-3：整文件替换走原子写（tmp→rename），避免压缩途中崩溃留下半截文件，
      // 下次启动把整个历史当成损坏而清零。
      const keep = lines.slice(-maxPoints)
      mkdirSync(DEFAULTS_DIR, { recursive: true })
      writeJsonAtomic(HISTORY_FILE, keep.join('\n') + '\n')
      return keep.map(parseHistoryLine).filter(Boolean)
    }
    const from = Math.max(0, lines.length - maxPoints)
    return lines.slice(from).map(parseHistoryLine).filter(Boolean)
  } catch {
    return []
  }
}

function parseHistoryLine(line) {
  try {
    const p = JSON.parse(line)
    if (!p || typeof p.ts !== 'string') { bumpSanity('historyMalformed'); return null }
    // P0-4：脏时间（2099 / 1970 前 / 非数字）不得进入窗口切片与聚合桶
    if (!plausibleTimestamp(new Date(p.ts).getTime())) { bumpSanity('historyImplausible'); return null }
    return p
  } catch { bumpSanity('historyMalformed') /* 坏行跳过 */ }
  return null
}

function appendHistoryToDisk(point) {
  try {
    appendFileSync(HISTORY_FILE, JSON.stringify(point) + '\n')
  } catch { /* 忽略 */ }
}

/** ── B3 多分辨率聚合读写（history-min/hour.jsonl） ────────────────────
 * 内存 Map 直接存累加状态（accumulateBucket 输出），落盘/查询时才 finalize。
 * 每行 = finalizeBucket 输出（{bucket, samples, <metric>:{min,avg,max,count}}）。
 * 全量重写 + 按保留窗口裁剪（文件小：7d×1440 桶 + 90d×24 桶 ≈ 万级行）。
 * 启动加载最近桶继续聚合（bucketFromRow 无损恢复 sum/count）。 */
function loadAggregates(file) {
  let lines = []
  try {
    lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return new Map()
  }
  const buckets = new Map()
  // 逐行容错：原实现把整个 for 包在一个 try 里，**一行畸形就让整份聚合归零**
  // （而且是静默的）。聚合是长窗口（7d/90d）的唯一来源，不能因一行坏数据全丢。
  for (const line of lines) {
    let row
    try {
      row = JSON.parse(line)
    } catch { bumpSanity('aggregateMalformed'); continue }
    if (!row || typeof row.bucket !== 'number') { bumpSanity('aggregateMalformed'); continue }
    // P0-4：桶时间同样过合理性边界（未来桶会被 aggregatesToPoints 当成"当前窗口"）
    if (!plausibleTimestamp(row.bucket)) { bumpSanity('aggregateImplausible'); continue }
    buckets.set(row.bucket, bucketFromRow(row))
  }
  return buckets
}

function saveAggregates(file, buckets, retentionMs) {
  try {
    const now = Date.now()
    const rows = []
    for (const [bucket, acc] of buckets) {
      if (now - bucket > retentionMs) continue
      rows.push(finalizeBucket(acc, bucket))
    }
    rows.sort((a, b) => a.bucket - b.bucket)
    mkdirSync(DEFAULTS_DIR, { recursive: true })
    // P0-3：全量重写走原子写——半截文件会让长窗口历史整体失效
    writeJsonAtomic(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  } catch { /* 忽略 */ }
}

/** 折叠聚合桶 Map 为查询点序列（截断窗口后升序返回）。 */
function aggregatesToPoints(buckets, windowMs) {
  const now = Date.now()
  const from = now - windowMs
  const keys = [...buckets.keys()].filter((k) => k >= from).sort((a, b) => a - b)
  return keys.map((k) => {
    const r = finalizeBucket(buckets.get(k), k)
    return {
      ts: new Date(k).toISOString(),
      load1: r.load1?.avg ?? null,
      memUsedPct: r.memUsedPct?.max ?? null,
      cpuUsedPct: r.cpuUsedPct?.avg ?? null,
      netInBps: r.netInBps?.avg ?? null,
      netOutBps: r.netOutBps?.avg ?? null,
      bucketSamples: r.samples ?? 0,
    }
  })
}

/** ── AI 额度（多渠道统一视图）────────────────────────────────────────
 * 三类数据源：
 *  - 余额 API（官方直连）：ZenMux PAYG、Packy（NewAPI）、DeepSeek、OpenRouter
 *  - 订阅窗口（quota-axi 本地采集内核：只读官方 CLI/App 登录态 + first-party 端点，
 *    herdr-quota 同款 schema v5）：codex/cursor/claude/kimi/grok/copilot
 *  - 站内/控制台型（kimi 会员、NVIDIA build 等）无公开 API，不做自动采集。
 * 输出 { zenmux, packy } 为 legacy 字段（对账卡消费），channels[] 为统一列表。
 * 凭据 ~/.dsh/.credentials.yaml；quota-axi 装在插件本地 node_modules。
 */
function readCredential(name) {
  try {
    const text = readFileSync(join(HOME, '.credentials.yaml'), 'utf8')
    const m = text.match(new RegExp(`^${name}:\\s*(\\S+)\\s*$`, 'm'))
    if (m) return m[1]
  } catch { /* ignore */ }
  return process.env[name] ?? null
}

/** Packy 查询被 Cloudflare bot 防护/网络错误后的重试节流（ms 时间戳；借鉴 Orca retryAtMs）。 */
let packyRetryAtMs = 0

function isoNow() { return new Date().toISOString() }

function roundPct(used, max) {
  if (!Number(max) || !Number.isFinite(Number(used))) return 0
  return Math.max(0, Math.min(100, Math.round((Number(used) / Number(max)) * 100)))
}

/** 统一渠道条目（client QuotaCard 按此渲染）。 */
function makeChannel(id, label, extra = {}) {
  return {
    id, label,
    kind: 'balance',            // balance | window | hybrid
    plan: null, currency: null, amount: null, amountLabel: null,
    meta: null, windows: [],    // [{ scope,label,used,max,usedPercent,resetsAt,unit }]
    health: 'live',             // live | stale | auth | unavailable
    note: null, updatedAt: isoNow(),
    ...extra,
  }
}

function windowRow(scope, label, w, unit = null) {
  return {
    scope, label,
    used: Number(w?.used ?? 0),
    max: Number(w?.max ?? 0),
    usedPercent: w?.usedPercent ?? roundPct(w?.used, w?.max),
    resetsAt: w?.resetsAt ?? null,
    unit,
  }
}

/** ZenMux：PAYG 余额 + 订阅窗口（5h/7d/月）。失败抛错由调用方记录。 */
async function collectZenmux(mgmtKey) {
  const [balance, sub] = await Promise.all([
    fetch('https://zenmux.ai/api/v1/management/payg/balance', { headers: { Authorization: `Bearer ${mgmtKey}` }, signal: AbortSignal.timeout(8000) }).then((r) => r.json()),
    fetch('https://zenmux.ai/api/v1/management/subscription/detail', { headers: { Authorization: `Bearer ${mgmtKey}` }, signal: AbortSignal.timeout(8000) }).then((r) => r.json()),
  ])
  const b = balance?.data ?? {}
  const s = sub?.data ?? {}
  const q5 = s.quota_5_hour ?? {}
  const q7 = s.quota_7_day ?? {}
  const qm = s.quota_monthly ?? {}
  const windowOf = (q) => ({
    used: q.used_flows ?? 0,
    max: q.max_flows ?? 0,
    usedUsd: Number(q.used_value_usd ?? 0),
    maxUsd: Number(q.max_value_usd ?? 0),
    usedPercent: q.max_flows ? Math.round(((q.used_flows ?? 0) / q.max_flows) * 100) : 0,
    resetsAt: typeof q.resets_at === 'number' ? q.resets_at : null,
  })
  const data = {
    paygBalanceUsd: Number(b.total_credits ?? 0),
    plan: s.plan?.tier ?? null,
    planAmountUsd: Number(s.plan?.amount_usd ?? 0),
    accountStatus: s.account_status ?? null,
    quotas: { h5: windowOf(q5), d7: windowOf(q7), month: windowOf(qm) },
  }
  const channel = makeChannel('zenmux', 'ZenMux', {
    kind: 'hybrid',
    plan: data.plan,
    currency: 'USD', amount: data.paygBalanceUsd, amountLabel: 'PAYG',
    meta: data.accountStatus && data.accountStatus !== 'healthy' ? `账户 ${data.accountStatus}` : null,
    windows: [
      windowRow('5h', '5h', data.quotas.h5, 'flows'),
      windowRow('7d', '7d', data.quotas.d7, 'flows'),
      windowRow('month', '月', data.quotas.month, 'flows'),
    ].filter((w) => w.max > 0),
  })
  return { data, channel }
}

/** Packy（NewAPI）：/api/user/self，quota÷500000=USD。双主机互为后备（官方文档写 www.packyapi.ai）。 */
async function tryPackyHost(host, token, userId) {
  const res = await fetch(`https://${host}/api/user/self`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'New-Api-User': userId,
      'User-Agent': 'cc-switch/1.0',
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    signal: AbortSignal.timeout(8000),
  })
  const text = await res.text()
  let body
  try { body = JSON.parse(text) } catch { throw new Error('Cloudflare bot 防护拦截（非 JSON 响应）') }
  if (!body?.success) throw new Error(String(body?.message ?? `HTTP ${res.status}`))
  return body.data ?? {}
}

async function collectPacky(token, userId) {
  const hosts = ['www.packyapi.com', 'www.packyapi.ai']
  let lastErr = null
  for (const host of hosts) {
    try {
      const d = await tryPackyHost(host, token, userId)
      const remainingUsd = Number(d.quota ?? 0) / 500000
      const usedUsd = Number(d.used_quota ?? 0) / 500000
      const totalUsd = remainingUsd + usedUsd
      const data = { remainingUsd, usedUsd, totalUsd, requestCount: d.request_count ?? null, group: d.group ?? null }
      const channel = makeChannel('packy', 'PackyCode', {
        kind: 'balance',
        plan: d.group ?? null,
        currency: 'USD', amount: remainingUsd, amountLabel: '剩余',
        meta: data.requestCount != null ? `累计请求 ${data.requestCount}` : null,
        windows: [windowRow('total', '总额', { used: usedUsd, max: totalUsd, usedPercent: roundPct(usedUsd, totalUsd) }, 'USD')].filter((w) => w.max > 0),
      })
      return { data, channel }
    } catch (e) {
      lastErr = e
    }
  }
  throw new Error(lastErr?.message ?? '双主机均查询失败')
}

/** DeepSeek 开放平台余额（官方 GET /user/balance）。 */
async function collectDeepseek(apiKey) {
  const res = await fetch('https://api.deepseek.com/user/balance', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json()
  const bi = Array.isArray(body?.balance_infos) ? body.balance_infos[0] : null
  if (!bi) throw new Error('响应缺少 balance_infos')
  const currency = bi.currency ?? 'CNY'
  const total = Number(bi.total_balance ?? 0)
  const topped = Number(bi.topped_up_balance ?? 0)
  const granted = Number(bi.granted_balance ?? 0)
  return makeChannel('deepseek', 'DeepSeek', {
    kind: 'balance',
    plan: null, currency, amount: total, amountLabel: '余额',
    meta: `充值 ${topped.toFixed(2)} · 赠送 ${granted.toFixed(2)}`,
  })
}

/** OpenRouter：GET /api/v1/auth/key（credits 字段仅非免费档存在）。 */
async function collectOpenrouter(apiKey) {
  const res = await fetch('https://openrouter.ai/api/v1/auth/key', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json()
  const d = body?.data ?? {}
  const credits = d.credits != null ? Number(d.credits) : null
  const usage = Number(d.usage ?? 0)
  const freeTier = !!d.is_free_tier
  const limit = d.limit != null ? Number(d.limit) : null
  return makeChannel('openrouter', 'OpenRouter', {
    kind: 'balance',
    plan: freeTier ? 'free tier' : (limit != null ? `限额 $${limit.toFixed(2)}` : null),
    currency: 'USD',
    amount: credits,
    amountLabel: credits != null ? '余额' : null,
    meta: `已用 $${usage.toFixed(3)}`,
    note: credits == null && freeTier ? '免费档：无预存余额，按用量限额计' : null,
  })
}

function axHealth(stateStatus) {
  if (stateStatus === 'fresh') return 'live'
  if (stateStatus === 'stale') return 'stale'
  if (stateStatus === 'auth_required' || stateStatus === 'auth') return 'auth'
  return 'unavailable'
}

/** quota-axi provider 记录 → 统一渠道条目（schema v5；只读归一化，绝不读凭据）。 */
function quotaAxiChannel(p) {
  const st = p?.state ?? {}
  const wins = (Array.isArray(p?.windows) ? p.windows : [])
    .map((w) => ({
      scope: w.id ?? w.label ?? 'window',
      label: w.label ?? w.id ?? 'window',
      used: null, max: null,
      usedPercent: w.percentUsed != null ? Math.round(w.percentUsed) : null,
      percentRemaining: w.percentRemaining != null ? Math.round(w.percentRemaining) : null,
      resetsAt: w.resetsAt ? new Date(w.resetsAt).getTime() : null,
      unit: p?.credits?.unit ?? null,
    }))
  const health = axHealth(st.status)
  const hint = QUOTA_AXI_SIGNIN_HINT[p.provider]
  return makeChannel(p.provider, p.label ?? p.provider, {
    kind: wins.length ? 'window' : 'balance',
    plan: p.plan ?? null,
    currency: null, amount: null, amountLabel: null,
    meta: p.credits?.unlimited ? '无限用量' : null,
    windows: wins,
    health,
    note: health === 'auth' && hint ? `需登录：${hint}` : (st.status === 'unavailable' ? '额度暂不可读' : null),
    updatedAt: st.refreshedAt ?? null,
  })
}

/** Grok 官方 CLI 登录态文件（~/…/home/.grok/auth.json；放行 homedir() 非 .dsh）。 */
const GROK_AUTH_FILE = join(homedir(), '.grok', 'auth.json')

/** Grok 登录态自动续期：key 距过期 <1h 时用 refresh_token 换新并原子写回
 * （OIDC refresh，Grok CLI/OpenTokenUsage 同款；失败静默，token 不落日志）。 */
async function refreshGrokIfNeeded(cfg) {
  if (!cfg.aiQuota?.autoRefreshGrok) return
  if (!egressEnabled(cfg, 'grokRefresh')) return // P0-6：续期是会**写凭据文件**的外呼，单独可关
  try {
    const auth = JSON.parse(readFileSync(GROK_AUTH_FILE, 'utf8'))
    const entry = Object.entries(auth).find(([, v]) => v && typeof v === 'object' && v.refresh_token && v.oidc_client_id)
    if (!entry) return
    const [, rec] = entry
    const expMs = rec.expires_at ? new Date(rec.expires_at).getTime() : NaN
    if (Number.isFinite(expMs) && Date.now() < expMs - 3600_000) return // 仍有效
    const res = await fetch('https://auth.x.ai/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: rec.refresh_token,
        client_id: rec.oidc_client_id,
      }).toString(),
      signal: AbortSignal.timeout(12000),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || !body.access_token) return
    const updated = {
      ...rec,
      key: body.access_token,
      expires_at: new Date(Date.now() + (body.expires_in ?? 3600) * 1000).toISOString(),
    }
    if (body.refresh_token) updated.refresh_token = body.refresh_token
    const tmp = GROK_AUTH_FILE + '.refresh-tmp'
    writeFileSync(tmp, JSON.stringify({ ...auth, [entry[0]]: updated }, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, GROK_AUTH_FILE)
  } catch { /* 续期失败/文件不可读：静默，保留上次状态，下次采样再试 */ }
}

/** Kimi Code 登录态续期**脚本**（唯一实现；带跨进程锁 + 锁后二次判过期 + CAS 写回）。
 *  插件**刻意不再内联**续期逻辑：refresh_token 单次有效且会轮换（2026-10-10 实测），
 *  多一份无锁实现就多一个「后到者持废 token」的故障面 —— 宁可多一次 50ms 的 spawn，
 *  也不要有第二条写凭据的代码路径。脚本未部署 ⇒ 直接跳过，绝不阻断采集。 */
const KIMI_REFRESH_SCRIPT = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'scripts', 'kimi-refresh.mjs')

/** Kimi Code 登录态自动续期：access_token 只有 **900s** 寿命，而 quota-axi 契约上**只读不刷新**
 * （自述 "without routing or mutation"）⇒ 不续期则长闲置（>15min 不跑 kimi CLI）后必然显示
 * 「需登录：kimi login」。这里只负责**触发**，策略与写回全在脚本里（距过期 <5min 才动手）。
 * 失败静默：本次采集照常进行，下一轮再试。 */
async function refreshKimiIfNeeded(cfg) {
  if (!cfg.aiQuota?.autoRefreshKimi) return
  if (!egressEnabled(cfg, 'kimiRefresh')) return // 写凭据文件的外呼单独可关
  if (!existsSync(KIMI_REFRESH_SCRIPT)) return
  // 30s > 脚本内部 20s fetch 超时，避免父进程先杀掉子进程留下半程状态
  await runExec(process.execPath, [KIMI_REFRESH_SCRIPT], 30_000)
}

/** 订阅窗口渠道：spawn quota-axi（本机官方 CLI/App 登录态直连，1-3s）。 */
async function collectQuotaAxi(cfg) {
  if (!cfg.aiQuota.quotaAxiEnabled) return { channels: [], errors: [] }
  if (!egressEnabled(cfg, 'quotaAxi')) return { channels: [], errors: [], disabled: '订阅窗口采集已关闭（Config.egress.quotaAxi=false）' }
  if (!existsSync(QUOTA_AXI_JS)) {
    return { channels: [], errors: ['quota-axi: 未安装（到插件目录执行 npm install quota-axi@0.1.29）'] }
  }
  const providers = (cfg.aiQuota.quotaAxiProviders ?? QUOTA_AXI_PROVIDERS).filter((p) => QUOTA_AXI_PROVIDERS.includes(p))
  if (!providers.length) return { channels: [], errors: [] }
  if (providers.includes('grok')) await refreshGrokIfNeeded(cfg)
  if (providers.includes('kimi')) await refreshKimiIfNeeded(cfg)
  const args = ['--json', '--full']
  if (providers.length < QUOTA_AXI_PROVIDERS.length) args.push('--provider', providers.join(','))
  const res = await runExec(process.execPath, [QUOTA_AXI_JS, ...args], cfg.aiQuota.quotaAxiTimeoutMs)
  if (res.error) return { channels: [], errors: [`quota-axi: ${res.error}`] }
  let parsed
  try {
    parsed = JSON.parse(res.out)
  } catch {
    return { channels: [], errors: ['quota-axi: 输出非 JSON（schema 版本不兼容？）'] }
  }
  const list = Array.isArray(parsed?.providers) ? parsed.providers : []
  // 「登录态过期」降级：quota-axi 对 access token 过期一律报 auth_required 且**主动删缓存**
  // ⇒「token 过期但 refresh_token 尚在（本可自愈）」与「真的没登录」文案完全相同，这正是
  // 「需登录：kimi login」反复假警报的根因。近期确读过真实数据的，降级为 stale 并显示读数年龄。
  const degraded = degradeAuthChannels(list.map(quotaAxiChannel), lastGoodAxiChannels, Date.now(), QUOTA_AXI_SIGNIN_HINT)
  lastGoodAxiChannels = degraded.lastGood
  return { channels: degraded.channels, errors: [] }
}

/** AI 额度总采集（legacy zenmux/packy 字段保留给对账卡；channels 为统一视图）。 */
async function collectAiQuota(cfg) {
  const out = { generatedAt: isoNow(), zenmux: null, packy: null, channels: [], errors: [] }
  // P0-6：余额 API 是「带凭据出网」的一组，整体可关；关闭后订阅窗口（另一项
  // 开关）仍可独立工作，看板显示明确原因而不是空卡片。
  const apisOn = egressEnabled(cfg, 'quotaApis')
  if (!apisOn) out.errors.push('余额 API 出网已关闭（Config.egress.quotaApis=false）')
  const mgmtKey = apisOn ? readCredential('ZENMUX_MANAGEMENT_API_KEY') : null
  if (mgmtKey) {
    const r = await collectZenmux(mgmtKey).catch((e) => ({ error: e?.message ?? e }))
    if (r.error) out.errors.push(`zenmux: ${r.error}`)
    else { out.zenmux = r.data; out.channels.push(r.channel) }
  }
  const now = Date.now()
  if (!apisOn) {
    // 关闭时跳过 packy/deepseek/openrouter
  } else if (packyRetryAtMs && now < packyRetryAtMs) {
    out.errors.push(`packy: 上次查询被限流，${Math.ceil((packyRetryAtMs - now) / 60000)} 分钟后自动重试`)
  } else {
    const packyToken = readCredential('PACKY_SYSTEM_TOKEN')
    const packyUserId = readCredential('PACKY_USER_ID')
    if (packyToken && packyUserId) {
      const r = await collectPacky(packyToken, packyUserId).catch((e) => {
        packyRetryAtMs = Date.now() + 5 * 60_000
        return { error: `${e?.message ?? e}（5 分钟后重试）` }
      })
      if (r.error) out.errors.push(`packy: ${r.error}`)
      else { out.packy = r.data; out.channels.push(r.channel) }
    }
  }
  // 官方余额 API（有 key 才查；缺 key 不出错不打扰）
  const dsKey = apisOn ? readCredential('DEEPSEEK_API_KEY') : null
  if (dsKey) {
    const r = await collectDeepseek(dsKey).catch((e) => ({ error: e?.message ?? e }))
    if (r.error) out.errors.push(`deepseek: ${r.error}`)
    else out.channels.push(r)
  }
  const orKey = apisOn ? readCredential('OPENROUTER_API_KEY') : null
  if (orKey) {
    const r = await collectOpenrouter(orKey).catch((e) => ({ error: e?.message ?? e }))
    if (r.error) out.errors.push(`openrouter: ${r.error}`)
    else out.channels.push(r)
  }
  // 订阅窗口渠道（provider 级 auth/unavailable 走 channel health，不进 errors）
  const ax = await collectQuotaAxi(cfg)
  out.channels.push(...ax.channels)
  out.errors.push(...ax.errors)
  return out
}

/** ── DSH 本地会话 usage 聚合（P5：只读 ~/.dsh/sessions 派生投影，无副作用） ──
 * 调 scripts/dsh-usage-aggregate.py（python3 + zstandard），窗口=最近 7 天，
 * 输出形状对齐 los.usage-summary（evidenceClass=dsh_sessions），供统一对账。
 */
const DSH_USAGE_SCRIPT = fileURLToPath(new URL('./scripts/dsh-usage-aggregate.py', import.meta.url))
/** 脚本硬超时。2026-10-08 由 20s 放宽到 40s：实测 7d 窗口下窗口预剪枝后最坏全量
 * 重扫 7.4s（剪掉 820 文件/859MB 窗口外会话）、增量拍 0.1s，40s ≈ 5× 余量。
 * 原 20s 小于当时的全量耗时（30s）⇒ 每 24h 校准必被 SIGKILL ⇒ 缓存写不回 ⇒
 * 之后每拍都超时（卡片长期「Command failed」）。轮询基座是 stale-while-revalidate
 * （get() 最多等 2.5s 就回旧快照），放宽这里不会拖慢看板首帧。 */
const DSH_USAGE_TIMEOUT_MS = 40_000
/** 聚合增量缓存（脚本按 mtime+size 跳过未变 session 文件，2026-09-01）。 */
const DSH_USAGE_CACHE = join(HOME, 'storages/dsh-dashboards/usage-aggregate-cache.json')

async function collectDshUsage() {
  const fromMs = Date.now() - 7 * 86400_000
  const { out, error } = await runExec('python3', [DSH_USAGE_SCRIPT, '--from-ms', String(fromMs), '--cache', DSH_USAGE_CACHE], DSH_USAGE_TIMEOUT_MS)
  // 成功直接返回聚合对象（平铺），失败 throw 交给 poller 记 snapshot.error——
  // 与 collectLosUsage 等其它 collector 一致。旧实现返回 {data, error} 会被
  // poller 再包一层（snapshot.data.data），导致客户端与对账读 .totals 全部
  // undefined →「DSH 消耗 7d」与「DSH sessions」永远显示无数据（2026-08-23 定位）。
  if (error) {
    // 超时（唯一已知的历史故障形态）给出可执行的下一步，别让界面只说 Command failed。
    const hint = /超时\/killed/.test(error)
      ? '（7d 聚合超时：手动跑一次 scripts/dsh-usage-aggregate.py --from-ms 0 --force-full 重建缓存）'
      : ''
    throw new Error(`dsh-usage: ${error}${hint}`)
  }
  try {
    const parsed = JSON.parse(out)
    if (parsed.error) throw new Error(`dsh-usage: ${parsed.error}`)
    return parsed
  } catch (e) {
    throw new Error(`dsh-usage parse: ${e?.message ?? e}`)
  }
}

/** ── 统一消耗对账（P6）：DSH sessions + los runtime + 配额 三源合并 ──
 * 纯函数；poller 实例由 apply 闭包传入（collectDshUsage 等可模块级定义，
 * 因为它们不依赖 apply 内的 poller）。
 */
async function collectUsageReconcile(dshUsageRef, losUsageRef, aiQuotaRef) {
  const [dshSnap, losSnap, quotaSnap] = await Promise.all([
    dshUsageRef.get(), losUsageRef.get(), aiQuotaRef.get(),
  ])
  const dsh = dshSnap.data
  const los = losSnap.data
  const quota = quotaSnap.data
  const errors = []
  if (dshSnap.error) errors.push(`dsh: ${dshSnap.error}`)
  if (losSnap.error) errors.push(`los: ${losSnap.error}`)
  if (quotaSnap.error) errors.push(`quota: ${quotaSnap.error}`)
  const combined = {
    modelResponseCount: (dsh?.totals?.modelResponseCount ?? 0) + (los?.totals?.modelResponseCount ?? 0),
    totalTokens: (dsh?.totals?.totalTokens ?? 0) + (los?.totals?.totalTokens ?? 0),
    estimatedCostUsd: round2((dsh?.totals?.estimatedCostUsd ?? 0) + (los?.totals?.estimatedCostUsd ?? 0)),
    cacheSavingsUsd: round2((dsh?.totals?.cacheSavingsUsd ?? 0) + (los?.totals?.cacheSavingsUsd ?? 0)),
  }
  return {
    evidenceClass: 'usage_reconcile',
    generatedAt: Date.now(),
    // 窗口元信息：DSH 聚合窗口（epoch ms，脚本输出）与 los 网关窗口（ISO 字符串）。
    // 两者窗口不同（DSH 7d、los 24h），combined 是跨窗口近似相加，UI 必须标注。
    windows: {
      dsh: { from: dsh?.from ?? null, to: dsh?.to ?? null },
      los: { from: los?.from ?? null, to: los?.to ?? null },
    },
    sources: {
      dshSessions: dsh,
      losRuntime: los,
      quotas: quota,
    },
    combined,
    errors,
  }
}
function round2(n) { return Math.round(n * 100) / 100 }

/** ── widget 配置存取 ────────────────────────────────────────────────
 * P0-3（2026-09-19）：store 带 revision + 原子写。
 * 原实现每次 PUT 都用 writeFileSync 整文件重写且无版本：两个写者（例如两个页面
 * 同时保存、或「改探针目标」与「移除 widget」几乎同时）会互相覆盖——后写者基于
 * 自己读到的旧列表重建，前者的改动静默消失（Infomarchy TODO 里同款缺陷，
 * 他们的结论是「read-merge-write + revision」）。 */
/** P1-2 补（2026-10-05）：**新增内置 widget 对已有安装是不可见的**。
 * store 一旦存在就完全取代 DEFAULT_WIDGETS，于是 `surge-packy`（本次）与
 * `z4pro-health`（更早）都只出现在新装的机器上——本机 GUI 里根本没有这两张卡，
 * 而 `/dashboards/widgets` 返回 200、路由本身也是好的，症状是"什么都对但卡片不存在"。
 * 修法是**带版本的增量迁移**，不是把 store 删掉重来（那会抹掉用户自己的增删改）：
 *   - 信封记 `widgetsVersion`；低于 DEFAULT_WIDGETS_VERSION 时把缺失的内置项
 *     **追加**在末尾（不动既有顺序、不动用户改过的标题/刷新率）；
 *   - 信封记 `removedDefaults`：用户显式删掉过的内置 id。迁移**不会复活**它们
 *     （否则"删了又回来"就是永久的对抗）；
 *   - 版本已是最新则完全不写盘（幂等，避免每次 GET 都 churn 一次 revision）。
 * 判据：新内置项进入既有 store、用户删过的不复活、已最新的 store 零写入。 */
// 2026-10-08：1 → 2，新增 xproj-sessions / xproj-pain 两张内置卡。
// ★ 必须 bump：store 一旦存在就完全取代 DEFAULT_WIDGETS，不 bump 则新卡对
//   **已有安装静默不可见**（surge-packy / z4pro-health 踩过同一个坑）。
// 2026-10-25：4 → 5，新增 net-summary / net-trend 两张内置卡（A 批）。
// 2026-10-26：5 → 6，新增 host-restart（宿主重启卡）。
// 2026-12-09：10 → 11，新增 fleet-hardware / fleet-services / agent-inventory 三张 table 卡。
// 2026-12-10：11 → 12，新增 fleet-alerts（alerts.jsonl 的消费者）。
// 2026-12-10：12 → 13，新增 fleet-trend（远端 24h 趋势）。
// 同一个坑第三次提醒：store 存在即完全取代 DEFAULT_WIDGETS，不 bump ⇒ 对已有安装静默不可见。
const DEFAULT_WIDGETS_VERSION = 13

/**
 * Merge newly added built-in widgets into an existing store **at their declared
 * position** instead of appending them.
 *
 * Appending was the original rule (2026-10-08) and it is wrong for a card whose
 * whole purpose is "look here first": `host-restart` declares position 0, and the
 * user asked for the button right after it shipped and could not find it. The anchor
 * for a missing default is the nearest *previous* default already in the store —
 * falling back to "before the nearest later one" when there is none. Existing items
 * keep their relative order and their user-edited fields; `removedDefaults` are still
 * never resurrected.
 *
 * @param items existing store rows.
 * @param defaults declared built-in widgets (authoritative order).
 * @param removed built-in ids the user deleted on purpose.
 * @returns rows with the missing defaults inserted.
 */
function insertDefaultsAtPosition(items, defaults, removed) {
  const result = [...items]
  defaults.forEach((defaultWidget, index) => {
    if (removed.has(defaultWidget.id)) return
    if (result.some((w) => w?.id === defaultWidget.id)) return
    let at = 0
    for (let i = index - 1; i >= 0; i -= 1) {
      const position = result.findIndex((w) => w?.id === defaults[i].id)
      if (position >= 0) { at = position + 1; break }
    }
    if (at === 0) {
      for (let i = index + 1; i < defaults.length; i += 1) {
        const position = result.findIndex((w) => w?.id === defaults[i].id)
        if (position >= 0) { at = position; break }
      }
    }
    result.splice(at, 0, { ...defaultWidget })
  })
  return result
}

function loadWidgetStore() {
  const env = readJsonEnvelope(WIDGETS_FILE, 'widgets')
  if (!env.exists || !Array.isArray(env.items)) {
    // 无 store：直接用内置列表，**不写盘**（首次 GET/PUT 之前保持只读）
    return {
      widgets: DEFAULT_WIDGETS.map((w) => ({ ...w })),
      revision: env.revision, updatedAt: env.updatedAt, exists: false,
      removedDefaults: [], migrated: false,
    }
  }
  const version = Number(env.meta?.widgetsVersion ?? 0)
  const removed = new Set(Array.isArray(env.meta?.removedDefaults) ? env.meta.removedDefaults : [])
  if (Number.isFinite(version) && version >= DEFAULT_WIDGETS_VERSION) {
    return {
      widgets: env.items, revision: env.revision, updatedAt: env.updatedAt,
      exists: true, removedDefaults: [...removed], migrated: false,
    }
  }
  const added = DEFAULT_WIDGETS
    .filter((d) => !env.items.some((w) => w?.id === d.id) && !removed.has(d.id))
    .map((w) => ({ ...w }))
  const migrated = added.length > 0
  const widgets = migrated ? insertDefaultsAtPosition(env.items, DEFAULT_WIDGETS, removed) : env.items
  const res = saveEnvelopeReplace(WIDGETS_FILE, 'widgets', widgets, env.revision, {
    widgetsVersion: DEFAULT_WIDGETS_VERSION, removedDefaults: [...removed],
  })
  if (!res.ok) {
    // 迁移写失败（磁盘满/权限）不该把用户已有的卡片一起弄丢：返回内存合并结果，
    // 只是本次不落盘，下次再试。
    return {
      widgets, revision: env.revision, updatedAt: env.updatedAt,
      exists: true, removedDefaults: [...removed], migrated,
    }
  }
  return {
    widgets, revision: res.revision, updatedAt: new Date().toISOString(),
    exists: true, removedDefaults: [...removed], migrated,
  }
}

function loadWidgets() {
  return loadWidgetStore().widgets
}

function saveWidgets(widgets, expectedRevision = null, extraEndpoints = null, extraTracked = []) {
  const allowed = (endpoint) => ALLOWED_ENDPOINTS.has(endpoint) || (extraEndpoints ? extraEndpoints.has(endpoint) : false)
  const cleaned = (Array.isArray(widgets) ? widgets : [])
    .filter((w) => w && typeof w.id === 'string' && allowed(w.endpoint))
    .map((w) => ({
      id: w.id, type: w.type ?? 'stat', endpoint: w.endpoint,
      title: String(w.title ?? w.id), refreshMs: Number(w.refreshMs ?? 30000),
    }))
  // 记录"用户删掉了哪些内置项"。只能记录**用户当时看得见**的那些：拿迁移前的
  // store 内容作基准，否则一个尚未出现在该 store 里的新内置项会被误记为"已删除"，
  // 于是永远进不来（这正是要修的 bug 的镜像版本）。
  // P1：注册卡同样参与"删掉不复活"——extraTracked 是当前注册表里的卡。
  const before = loadWidgetStore()
  const beforeIds = new Set((before.widgets ?? []).map((w) => w?.id))
  const kept = new Set(cleaned.map((w) => w.id))
  const previouslyRemoved = new Set(before.removedDefaults ?? [])
  for (const d of [...DEFAULT_WIDGETS, ...extraTracked]) {
    if (kept.has(d.id)) previouslyRemoved.delete(d.id)             // 用户又加回来了
    else if (beforeIds.has(d.id)) previouslyRemoved.add(d.id)      // 看得见却没保留 = 显式删除
  }
  const res = saveEnvelopeReplace(WIDGETS_FILE, 'widgets', cleaned, expectedRevision, {
    widgetsVersion: DEFAULT_WIDGETS_VERSION, removedDefaults: [...previouslyRemoved],
  })
  return { ...res, widgets: res.ok ? cleaned : (res.items ?? loadWidgets()) }
}

/** ── 探针目标配置存取（UI 可编辑；store 优先于 Config.probe.targets 与 DEFAULT_TARGETS） ── */
function sanitizeTarget(t) {
  if (!t || typeof t !== 'object') return null
  const name = String(t.name ?? '').trim()
  const url = t.url ? String(t.url).trim() : ''
  const port = Number(t.port)
  const host = (t.host ? String(t.host).trim() : '') || '127.0.0.1'
  if (!name) return null
  if (url) return { name, url }
  if (Number.isInteger(port) && port > 0 && port <= 65535) return { name, host, port }
  return null
}

function loadProbeStore() {
  const env = readJsonEnvelope(PROBE_FILE, 'targets')
  if (env.exists && Array.isArray(env.items)) {
    const targets = env.items.map(sanitizeTarget).filter(Boolean)
    if (targets.length) return { targets, revision: env.revision, updatedAt: env.updatedAt, exists: true }
  }
  return { targets: null, revision: env.revision, updatedAt: env.updatedAt, exists: env.exists }
}

function loadProbeTargets(cfg) {
  const store = loadProbeStore()
  if (store.targets) return store.targets
  if (Array.isArray(cfg.probe?.targets) && cfg.probe.targets.length) {
    return cfg.probe.targets.map(sanitizeTarget).filter(Boolean)
  }
  return DEFAULT_TARGETS.map((t) => ({ ...t }))
}

function saveProbeTargets(targets, expectedRevision = null) {
  const cleaned = (Array.isArray(targets) ? targets : []).map(sanitizeTarget).filter(Boolean)
  // revision 守卫先于写：冲突时不删也不写，回当前值让调用方决定
  const current = loadProbeStore()
  const expected = expectedRevision === null || expectedRevision === undefined ? null : Number(expectedRevision)
  if (expected !== null && (!Number.isSafeInteger(expected) || expected !== current.revision)) {
    return { ok: false, conflict: true, revision: current.revision, targets: current.targets, currentRevision: current.revision }
  }
  if (!cleaned.length) {
    // 空列表 = 重置回默认（删除 store，回落 Config.probe.targets / DEFAULT_TARGETS）
    // 2026-10-12：删前留时间戳副本。`PUT {targets:[]}` 是**破坏性**语义，而它长得
    // 跟"清空/无操作"很像 —— 当天就有人（agent 探鉴权面）用它一次性删掉了整张表且
    // 无法恢复。与 storages 里 widgets.json.bak-* 的手工惯例对齐。
    try {
      if (existsSync(PROBE_FILE)) {
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
        copyFileSync(PROBE_FILE, `${PROBE_FILE}.bak-${stamp}`)
      }
    } catch { /* 备份失败不阻断重置 */ }
    try { rmSync(PROBE_FILE, { force: true }) } catch { /* ignore */ }
    return { ok: true, conflict: false, reset: true, revision: 0, targets: [] }
  }
  const res = saveEnvelopeReplace(PROBE_FILE, 'targets', cleaned, null)
  return { ...res, targets: res.ok ? cleaned : (res.items ?? []) }
}

/** 读请求 JSON body（失败 → 空对象，与 widgets PUT 同语义）。 */
// 写路由的 body 硬上限（2026-12-10 codex 评审）：widgets 32 卡约 4KB，给足 256KB；
// probe-targets 是几十条目标，64KB 足够。超限一律 413，不读进内存。
const WIDGETS_BODY_LIMIT = 256 * 1024
const PROBE_TARGETS_BODY_LIMIT = 64 * 1024

async function readJsonBodyLimited(req, limit) {
  const { buf, tooLarge } = await readRawBodyLimited(req, limit)
  if (tooLarge) return { body: null, tooLarge: true }
  try {
    return { body: buf.length ? JSON.parse(buf.toString('utf8')) : {}, tooLarge: false }
  } catch {
    return { body: {}, tooLarge: false }
  }
}

function sendJson(res, status, json) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(json))
}

/**
 * 读原始 body，带硬上限。跨宿主反代（mirror）与写路由不能用无界 `chunks.push`
 * —— 否则一个超大请求就能把宿主内存顶起来（2026-12-10 codex 评审指出）。
 * @returns {Promise<{buf:Buffer, tooLarge:boolean}>}
 */
function readRawBodyLimited(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { tooLarge = true; return }
      chunks.push(c)
    })
    req.on('end', () => resolve({ buf: Buffer.concat(chunks), tooLarge }))
    req.on('error', () => resolve({ buf: Buffer.concat(chunks), tooLarge }))
  })
}

/** 插件版本（/plugins/<id>/status 约定用；读 package.json，失败返回 null）。 */
function readPluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? null
  } catch {
    return null
  }
}

/** ── mirror 模式：不采集/不落盘/不告警，把 /dashboards/* 透明反代给上游 ──────
 * 用途：第二个 DSH 宿主（Electron 桌面档）只想显示同一块看板。
 * 为什么必须这样：两宿主共用同一个 `~/.dsh`，各自采集会（1）重复外呼 13 个数据源、
 * （2）`diskAlertTimer` 不受 idle 门控 ⇒ 重复飞书告警、（3）`history*.jsonl` /
 * `probe-targets.json` / `widgets.json` 是同一批文件且无跨进程锁 ⇒ 重复点与丢更新。
 * mirror 实例因此**不建任何 poller/timer、不写任何文件**，读与写都落到 primary。
 */
function registerMirror(ctx, cfg) {
  const upstream = cfg.upstreamUrl
  const stats = { proxied: 0, failed: 0, lastError: null, lastAt: null }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-dashboards/status',
    handler: (_req, res) => {
      sendJson(res, 200, {
        ok: true,
        plugin: 'dsh-dashboards',
        version: readPluginVersion(),
        mode: 'mirror',
        upstream,
        counts: { proxied: stats.proxied, failed: stats.failed },
        lastError: stats.lastError,
        detail: {
          note: 'mirror 实例：不采集、不落盘、不告警；/dashboards/* 反代到 upstream',
          lastProxyAt: stats.lastAt,
        },
      })
    },
  }), 'dsh-dashboards: mirror status')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dashboards',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'
      const target = upstream + url.pathname + url.search
      const headers = {}
      for (const [k, v] of Object.entries(req.headers)) {
        const key = k.toLowerCase()
        // host/cookie 不转发：不透传本宿主身份；上游插件路由本身免鉴权（实测 3080 ok）
        if (key === 'host' || key === 'cookie' || key === 'connection' || key === 'content-length') continue
        if (typeof v === 'string') headers[key] = v
      }
      const init = { method, headers, signal: AbortSignal.timeout(cfg.upstreamTimeoutMs) }
      if (method !== 'GET' && method !== 'HEAD') {
        // 有界：反代不是任意大小的写通道（PUT widgets 实测 ~3KB）。
        const raw = await readRawBodyLimited(req, 64 * 1024)
        if (raw.tooLarge) { sendJson(res, 413, { ok: false, error: '请求体超过 64KB' }); return }
        init.body = raw.buf
      }
      try {
        const r = await fetch(target, init)
        const buf = Buffer.from(await r.arrayBuffer())
        const out = {}
        for (const [k, v] of r.headers.entries()) {
          // fetch 已解压正文：编码/长度类头必须丢弃，否则下游解压失败
          if (k === 'content-encoding' || k === 'content-length' || k === 'transfer-encoding') continue
          out[k] = v
        }
        stats.proxied += 1
        stats.lastAt = new Date().toISOString()
        res.writeHead(r.status, out)
        res.end(buf)
      } catch (err) {
        stats.failed += 1
        stats.lastError = String(err?.message ?? err)
        stats.lastAt = new Date().toISOString()
        ctx.logger?.warn?.(`[dsh-dashboards] mirror 反代失败 ${method} ${url.pathname} → ${upstream}: ${stats.lastError}`)
        sendJson(res, 502, {
          ok: false, error: 'mirror upstream 不可达', upstream, path: url.pathname, detail: stats.lastError,
        })
      }
    },
  }), 'dsh-dashboards: mirror proxy /dashboards → upstream')

  ctx.logger.info(`[dsh-dashboards] mirror 模式：不采集/不落盘/不告警，/dashboards/* → ${upstream}`)
}

/** ── 设备与软件看板（P0-3，2026-12-09） ───────────────────────────────
 * 数据面唯一生产者是 dsfolder/scripts/fleet-probe（三台各自 300s 产出 latest.json），
 * M1 的 fleet-collect 汇总到 `~/.dsh/storages/dashboards/<host>/inventory/latest.json`。
 * 本插件**只读**：不 SSH、不采集、不重算 coverage。
 *
 * 三态口径（任何一步失败都不许伪装新鲜）：
 *   missing         文件不存在（该主机从未交付）→ 行内数字全 null，不写 0
 *   bad-json        文件存在但解析失败            → ok:false + reason
 *   incompatible-v  v 不是 1（契约变了）          → 不渲染任何数字
 *   remote-not-ok   采集端自己写 ok:false         → 不沿用上一次值（该主机不出行）
 *   stale           capturedAt 超过 10 分钟       → 数字仍显示，但标 stale
 */
// 2026-12-10：主机登记表（`~/.dsh/storages/dashboards/hosts.json`）是唯一清单；
// 缺/坏时回落这三台（老安装兼容）。加第四台只需改登记表，不改代码。
const DEFAULT_INVENTORY_HOSTS = ['Echers-Mbp', 'm3', 'win']
const INVENTORY_STALE_MS = 10 * 60_000
const AGENT_ORDER = ['claude', 'codex', 'gemini', 'grok', 'kimi', 'opencode', 'dsh']

/** 主机清单 key（顺序即展示顺序）。登记表形状：{v:1,hosts:[{key,label,kind,ssh}]}。 */
export function inventoryHosts() {
  try {
    const doc = JSON.parse(readFileSync(join(dashboardsRoot(), 'hosts.json'), 'utf8'))
    const list = Array.isArray(doc?.hosts) ? doc.hosts : []
    const keys = list
      .map((h) => (typeof h === 'string' ? h : h?.key))
      .filter((k) => typeof k === 'string' && k.length > 0)
    if (keys.length) return keys
  } catch { /* 缺文件/坏 JSON ⇒ 回落 */ }
  return DEFAULT_INVENTORY_HOSTS
}

function dashboardsRoot() {
  // 测试可指向夹具目录；生产恒为 DSH home 下的 storages/dashboards。
  return process.env.DSH_DASHBOARDS_STORAGE_ROOT || join(HOME, 'storages/dashboards')
}
function tsMs(ts) {
  // 2026-12-10 修：`new Date(null).getTime()` 是 0（1970），不是 NaN ⇒ 降级文档的
  // capturedAt:null 会被算成“5 万天前”。缺值必须先返回 null（V2：缺≠1970）。
  if (ts == null || ts === '') return null
  const n = Date.parse(String(ts))
  return Number.isFinite(n) ? n : null
}
function fmtAgeSec(sec) {
  if (sec == null || !Number.isFinite(sec)) return null
  if (sec < 60) return `${Math.round(sec)}s`
  if (sec < 3600) return `${Math.round(sec / 60)}m`
  if (sec < 86400) return `${(sec / 3600).toFixed(1)}h`
  return `${(sec / 86400).toFixed(1)}d`
}
/** ISO → 「刚刚 / N 分钟前 / N 小时前 / N 天前」；缺值 null（渲染 —）。 */
function fmtSince(iso) {
  const t = tsMs(iso)
  return t == null ? null : agoWord(t, Date.now())
}
function fmtG(bytes) {
  if (bytes == null || !Number.isFinite(Number(bytes))) return null
  return `${(Number(bytes) / 1024 ** 3).toFixed(1)}G`
}
function fmtUptime(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return null
  const s = Number(sec)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`
}
function pctText(v) {
  if (v == null || !Number.isFinite(Number(v))) return null
  return `${Number(v).toFixed(1)}%`
}

/** errors 只透出 {table,kind}：msg 可能含绝对路径/命令输出，渲染层不需要。 */
function sanitizeErrors(doc) {
  return Array.isArray(doc?.errors)
    ? doc.errors.slice(0, 10).map((e) => ({ table: String(e?.table ?? ''), kind: String(e?.kind ?? '') }))
    : []
}

/**
 * 读一台主机的 inventory 快照。只读，绝不创建/修复文件。
 * @returns {{hostKey:string,host:string,label:string,ok:boolean,reason:string|null,
 *   capturedAt:string|null,ageSec:number|null,stale:boolean|null,
 *   coverage:object|null,doc:object|null,v?:any}}
 */
export function readInventoryHost(hostKey, nowMs = Date.now()) {
  const base = {
    hostKey,
    host: hostKey,
    label: hostKey,
    ok: false,
    reason: null,
    capturedAt: null,
    ageSec: null,
    stale: null,
    coverage: null,
    doc: null,
  }
  let raw
  try {
    raw = readFileSync(join(dashboardsRoot(), hostKey, 'inventory', 'latest.json'), 'utf8')
  } catch {
    return { ...base, reason: 'missing' }
  }
  let doc
  try {
    doc = JSON.parse(raw)
  } catch {
    return { ...base, reason: 'bad-json' }
  }
  if (!doc || typeof doc !== 'object' || doc.v !== 1) {
    return { ...base, reason: 'incompatible-v', v: doc && typeof doc === 'object' ? doc.v ?? null : null }
  }
  // 采集端自己说 ok:false（含 fleet-collect 写的降级文档）⇒ 不沿用数字，也不要求 envelope。
  if (doc.ok === false) {
    return {
      ...base,
      host: typeof doc.host === 'string' && doc.host ? doc.host : hostKey,
      label: typeof doc.host === 'string' && doc.host ? doc.host : hostKey,
      capturedAt: typeof doc.capturedAt === 'string' ? doc.capturedAt : null,
      stale: true,
      coverage: doc.coverage ?? null,
      partial: doc.partial === true,
      errors: sanitizeErrors(doc),
      doc,
      ok: false,
      reason: 'remote-not-ok',
    }
  }
  // 形状校验：v1 + ok:true 但没有 tables/summary 的文档不能当“三行都空”渲染（那是缺数据不是没有）。
  if (!doc.tables || typeof doc.tables !== 'object' || Array.isArray(doc.tables)
    || !doc.summary || typeof doc.summary !== 'object' || Array.isArray(doc.summary)
    || !Array.isArray(doc.tables.system)) {
    return { ...base, host: doc.host ?? hostKey, label: doc.host ?? hostKey, reason: 'bad-shape' }
  }
  const system = Array.isArray(doc.tables?.system) ? doc.tables.system[0] ?? null : null
  const label = typeof doc.host === 'string' && doc.host ? doc.host : system?.hostname || hostKey
  const capturedAt = typeof doc.capturedAt === 'string' ? doc.capturedAt : null
  const t = tsMs(capturedAt)
  const ageSec = t == null ? null : Math.max(0, Math.round((nowMs - t) / 1000))
  const stale = ageSec == null ? true : ageSec * 1000 > INVENTORY_STALE_MS
  const common = {
    ...base,
    host: label,
    label,
    capturedAt,
    ageSec,
    stale,
    coverage: doc.coverage ?? null,
    partial: doc.partial === true,
    errors: sanitizeErrors(doc),
    doc,
    ok: true,
  }
  return common
}

function hostStateOf(inv) {
  if (inv.reason === 'missing') return 'missing'
  if (!inv.ok) return 'error'
  return inv.stale ? 'stale' : 'ok'
}

function hostStates(list) {
  return list.map((h) => ({
    host: h.label,
    hostKey: h.hostKey,
    ok: h.ok,
    reason: h.reason,
    state: hostStateOf(h),
    ageSec: h.ageSec,
    capturedAt: h.capturedAt,
    coverage: h.coverage,
    partial: h.partial === true,
    errors: h.errors ?? [],
  }))
}

/** hardware：三台 system + 现有心跳样本的实时负载/CPU/内存/磁盘/心跳。 */
const ALERT_METRICS = { cpuUsedPct: 'CPU', memUsedPct: '内存', diskUsedPct: '磁盘' }
const ALERT_RANK = { ok: 0, unknown: 1, warn: 2, critical: 3 }

/** 每台机 alert-state.json 的最后一次判定（fleetAlertTimer 每 60s 写）；读不到返回 null。 */
export function readAlertState(hostKey) {
  try {
    return JSON.parse(readFileSync(join(dashboardsRoot(), hostKey, 'alert-state.json'), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 当前告警 → TableCell（不重算阈值，只读现成判定）。
 * 状态文件本身过期（>10min）⇒ 判不了，不拿旧判定当“正常”。
 */
export function alertCellFor(hostKey, nowMs = Date.now()) {
  const st = readAlertState(hostKey)
  if (!st || !st.states || typeof st.states !== 'object') return { text: '—', status: 'idle' }
  const asOf = Date.parse(String(st.ts ?? ''))
  if (!Number.isFinite(asOf) || nowMs - asOf > INVENTORY_STALE_MS) return { text: '判不了（告警状态过期）', status: 'idle' }
  let worst = 'ok'
  let worstKeys = []
  for (const [key, v] of Object.entries(st.states)) {
    const s = typeof v?.state === 'string' ? v.state : 'unknown'
    if ((ALERT_RANK[s] ?? 1) > (ALERT_RANK[worst] ?? 0)) { worst = s; worstKeys = [key] }
    else if (s === worst) worstKeys.push(key)
  }
  if (worst === 'ok') return { text: '正常', status: 'done' }
  const values = worstKeys.map((k) => `${ALERT_METRICS[k] ?? k} ${st.states[k]?.value ?? '—'}`).join('、')
  return {
    text: `${worst === 'critical' ? '严重' : worst === 'warn' ? '警告' : '判不了'}：${values}`,
    status: worst === 'critical' ? 'error' : worst === 'warn' ? 'warning' : 'idle',
  }
}

export function collectInventoryHardware(nowMs = Date.now()) {
  let fleet = []
  try {
    fleet = collectFleetHosts().hosts
  } catch {
    fleet = []
  }
  const fleetBy = new Map(fleet.map((h) => [h.host, h]))
  const hosts = inventoryHosts().map((key) => readInventoryHost(key, nowMs))
  const rows = hosts.map((inv) => {
    const sys = inv.ok ? inv.doc.tables?.system?.[0] ?? null : null
    const live = fleetBy.get(inv.hostKey) ?? null
    const disk = sys?.diskTotalBytes != null && sys?.diskFreeBytes != null
      ? `${fmtG(sys.diskFreeBytes)} 可用 / ${fmtG(sys.diskTotalBytes)}`
      : null
    return {
      host: inv.label,
      hostKey: inv.hostKey,
      model: sys?.model ?? null,
      os: sys ? [sys.osName, sys.osVersion, sys.osBuild ? `(${sys.osBuild})` : null].filter(Boolean).join(' ') : null,
      uptime: fmtUptime(sys?.uptimeSec),
      mem: fmtG(sys?.memTotalBytes),
      disk,
      load: live?.load1 != null ? Number(live.load1).toFixed(1) : null,
      cpu: pctText(live?.cpuUsedPct),
      memPct: pctText(live?.memUsedPct),
      diskPct: pctText(live?.diskUsedPct),
      heartbeat: fmtAgeSec(live?.ageSec),
      alert: alertCellFor(inv.hostKey, nowMs),
      state: hostStateOf(inv),
      reason: inv.reason,
      capturedAt: inv.capturedAt,
      ageSec: inv.ageSec,
    }
  })
  return {
    hosts: hostStates(hosts),
    tables: [{
      name: 'hardware',
      title: '设备与硬件',
      columns: [
        { key: 'host', label: '设备' },
        { key: 'model', label: '机型' },
        { key: 'os', label: '系统' },
        { key: 'uptime', label: '运行时长', align: 'right' },
        { key: 'mem', label: '内存', align: 'right' },
        { key: 'disk', label: '磁盘', align: 'right' },
        { key: 'load', label: '负载', align: 'right' },
        { key: 'cpu', label: 'CPU', align: 'right' },
        { key: 'memPct', label: '内存%', align: 'right' },
        { key: 'diskPct', label: '磁盘%', align: 'right' },
        { key: 'heartbeat', label: '心跳', align: 'right' },
        { key: 'alert', label: '告警' },
        { key: 'state', label: '状态' },
      ],
      rows,
    }],
  }
}

/** services：三台 services 全量 + 每台 summary.services。 */
export function collectInventoryServices(nowMs = Date.now()) {
  const hosts = inventoryHosts().map((key) => readInventoryHost(key, nowMs))
  const rows = []
  const summary = []
  for (const inv of hosts) {
    const services = inv.ok && Array.isArray(inv.doc.tables?.services) ? inv.doc.tables.services : []
    const s = inv.ok ? inv.doc.summary?.services ?? null : null
    summary.push({
      host: inv.label,
      hostKey: inv.hostKey,
      ok: inv.ok,
      reason: inv.reason,
      state: hostStateOf(inv),
      ageSec: inv.ageSec,
      services: s,
      total: inv.ok ? inv.doc.summary?.servicesTotal ?? services.length : null,
    })
    for (const svc of services) {
      if (!svc || typeof svc.name !== 'string') continue
      rows.push({
        host: inv.label,
        hostKey: inv.hostKey,
        name: svc.name,
        status: svc.status ?? null,
        detail: svc.detail ?? null,
        key: !!svc.key,
        lastExitCode: svc.lastExitCode ?? null,
        // P1（2026-12-10）：没有时间的“失败”分不清是 2 分钟前还是 20 天前。
        // macOS 只有 runs（launchctl print），Windows 有 LastRunTime；缺就是 —。
        runs: Number.isInteger(svc.runs) ? svc.runs : null,
        lastRun: fmtSince(svc.lastRunAt),
      })
    }
  }
  return {
    hosts: hostStates(hosts),
    summary,
    tables: [{
      name: 'services',
      title: '设备服务',
      columns: [
        { key: 'host', label: '设备' },
        { key: 'name', label: '服务' },
        { key: 'status', label: '状态' },
        { key: 'detail', label: '说明' },
        { key: 'lastRun', label: '上次运行' },
        { key: 'runs', label: '次数', align: 'right' },
        { key: 'key', label: '关键' },
      ],
      rows,
    }],
  }
}

function alertsTable(rows) {
  return {
    name: 'alerts',
    title: '设备告警',
    columns: [
      { key: 'at', label: '时间' },
      { key: 'host', label: '设备' },
      { key: 'metric', label: '指标' },
      { key: 'from', label: '从' },
      { key: 'to', label: '到' },
      { key: 'value', label: '值', align: 'right' },
    ],
    rows,
  }
}

/**
 * 设备告警历史（2026-12-10 P1）：alerts.jsonl 的唯一写者是 fleetAlertTimer，
 * 这里只读最近 200 行、取最近的 30 条状态变化；不重算阈值、不新建 timer。
 * 缺文件 = 还没发生过告警（空表，不是故障）；读不了 = error。
 */
export function collectInventoryAlerts() {
  let raw
  try {
    raw = readFileSync(join(dashboardsRoot(), 'alerts.jsonl'), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return { hosts: [], tables: [alertsTable([])] }
    return { error: `读取 alerts.jsonl 失败: ${String(e?.message ?? e)}` }
  }
  const rows = []
  for (const line of raw.split('\n').filter(Boolean).slice(-200)) {
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    const ts = Date.parse(String(entry?.ts ?? ''))
    if (!Number.isFinite(ts)) continue
    const at = fmtLocal(entry.ts) || String(entry.ts ?? '')
    for (const c of Array.isArray(entry.changes) ? entry.changes : []) {
      rows.push({
        _ts: ts,
        at,
        host: entry.host ?? '?',
        metric: ALERT_METRICS[c?.metric] ?? c?.metric ?? '?',
        from: c?.from ?? '—',
        to: c?.to ?? '—',
        value: c?.value ?? null,
      })
    }
    if (entry.resume) {
      rows.push({
        _ts: ts,
        at,
        host: entry.host ?? '?',
        metric: '采样中断',
        from: '—',
        to: '恢复',
        value: entry.resume.gapSec != null ? `${Math.round(Number(entry.resume.gapSec))}s` : null,
      })
    }
  }
  rows.sort((a, b) => b._ts - a._ts)
  const capped = rows.slice(0, 30).map(({ _ts, ...rest }) => rest)
  return { hosts: [], tables: [alertsTable(capped)] }
}

/** 远端 24h 趋势：10min 桶 × 24h = 145 点/台；只读既有 samples，不新增采集。 */
const FLEET_HISTORY_WINDOW_MS = 24 * 3600e3
const FLEET_HISTORY_BUCKET_MS = 10 * 60e3

/** 样本文件按**本地日期**命名（fleet-collect 的 date +%Y%m%d）；24h 窗口最多跨两天。 */
function sampleDayKeys(nowMs) {
  const keys = []
  for (let i = 0; i < 2; i += 1) {
    const d = new Date(nowMs - i * 86400e3)
    keys.push(`${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`)
  }
  return keys
}

export function collectFleetHistory(nowMs = Date.now()) {
  const root = dashboardsRoot()
  const hosts = []
  for (const hostKey of inventoryHosts()) {
    const rows = []
    for (const day of sampleDayKeys(nowMs)) {
      let raw
      try { raw = readFileSync(join(root, hostKey, 'samples', `${day}.jsonl`), 'utf8') } catch { continue }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try { rows.push(JSON.parse(line)) } catch { /* 坏行只跳过该行（与采集端同口径） */ }
      }
    }
    const agg = aggregateSamples(rows, { now: nowMs, windowMs: FLEET_HISTORY_WINDOW_MS, bucketMs: FLEET_HISTORY_BUCKET_MS })
    const last = rows.length ? rows[rows.length - 1] : null
    hosts.push({
      hostKey,
      host: typeof last?.host === 'string' && last.host ? last.host : hostKey,
      platform: last?.platform ?? null,
      ...agg,
    })
  }
  return {
    v: SNAPSHOT_VERSION,
    ts: isoNow(),
    bucketMs: FLEET_HISTORY_BUCKET_MS,
    windowStart: hosts[0]?.windowStart ?? null,
    windowEnd: hosts[0]?.windowEnd ?? null,
    hosts,
  }
}

function agentCell(agent) {
  if (!agent || !agent.installed) return { text: '—', status: 'idle' }
  const ver = agent.version ?? '?'
  if (agent.authAgeSec != null) return { text: `${ver} · ${fmtAgeSec(agent.authAgeSec)} 前`, status: 'done' }
  if (agent.authSource === 'keychain-unknown') return { text: `${ver} · Keychain`, status: 'done' }
  if (agent.authSource === null && agent.status === 'no-auth-file') return { text: `${ver} · 未登录`, status: 'warning' }
  if (agent.authSource === null) return { text: `${ver} · 无授权探针`, status: 'warning' }
  return { text: `${ver} · ?`, status: 'warning' }
}

/** agents：7 个 Agent × 三台矩阵 + M1 的 DSH 插件表 + 各机 MCP/skills 计数。 */
export function collectInventoryAgents(nowMs = Date.now()) {
  const hosts = inventoryHosts().map((key) => readInventoryHost(key, nowMs))
  const columns = [{ key: 'agent', label: 'Agent' }].concat(
    hosts.map((h) => ({ key: h.hostKey, label: h.label, align: 'left' })),
  )
  const rows = AGENT_ORDER.map((name) => {
    const row = { agent: name }
    for (const inv of hosts) {
      const list = inv.ok && Array.isArray(inv.doc.tables?.agents) ? inv.doc.tables.agents : []
      row[inv.hostKey] = agentCell(list.find((a) => a && a.name === name) ?? null)
    }
    return row
  })

  const m1 = hosts[0]
  const plugins = m1.ok && Array.isArray(m1.doc.tables?.dshPlugins)
    ? m1.doc.tables.dshPlugins
      .filter((p) => p && typeof p.name === 'string')
      .map((p) => ({ name: p.name, version: p.version ?? null, enabled: !!p.enabled, source: p.source ?? null }))
      .sort((a, b) => a.name.localeCompare(b.name))
    : []

  const counts = hosts.map((inv) => {
    const d = inv.ok ? inv.doc : null
    const agents = Array.isArray(d?.tables?.agents) ? d.tables.agents : []
    return {
      host: inv.label,
      hostKey: inv.hostKey,
      state: hostStateOf(inv),
      agentsInstalled: d ? agents.filter((a) => a && a.installed).length : null,
      mcpServers: d ? (Array.isArray(d.tables?.mcpServers) ? d.tables.mcpServers.length : null) : null,
      skills: d ? d.summary?.skills ?? null : null,
      dshPluginsEnabled: d ? d.summary?.dshPluginsEnabled ?? null : null,
    }
  })

  return {
    hosts: hostStates(hosts),
    tables: [
      { name: 'agent-matrix', title: 'Agent × 设备', columns, rows },
      {
        name: 'dsh-plugins',
        title: 'DSH 插件（Echers-Mbp）',
        columns: [
          { key: 'name', label: '插件' },
          { key: 'version', label: '版本', align: 'right' },
          { key: 'enabled', label: '启用' },
          { key: 'source', label: '来源' },
        ],
        rows: plugins,
      },
      {
        name: 'inventory-counts',
        title: '软件计数',
        columns: [
          { key: 'host', label: '设备' },
          { key: 'agentsInstalled', label: 'Agent', align: 'right' },
          { key: 'mcpServers', label: 'MCP', align: 'right' },
          { key: 'skills', label: 'skills', align: 'right' },
          { key: 'dshPluginsEnabled', label: 'DSH 插件', align: 'right' },
        ],
        rows: counts,
      },
    ],
  }
}

function collectFleetHosts() {
  const root = dashboardsRoot()
  let names = []
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch { return { hosts: [] } }
  const d = new Date()
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  const hosts = []
  for (const name of names) {
    const file = join(root, name, 'samples', `${day}.jsonl`)
    let rows = []
    try {
      rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-5).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { continue }
    if (!rows.length) continue
    const last = rows[rows.length - 1]
    const tsMs = new Date(last.ts).getTime()
    // 双采样差异（2026-12-02）：单次采样不下结论，把与上一条的差一并给出，
    // 让「CPU 78%」能自己说明是持续高位还是刚从 20% 冲上来。
    const prev = rows.length > 1 ? rows[rows.length - 2] : null
    const numDiff = (a, b) => (typeof a === 'number' && typeof b === 'number') ? Math.round((a - b) * 10) / 10 : null
    const delta = prev ? {
      dtSec: Number.isFinite(new Date(prev.ts).getTime()) ? Math.round((tsMs - new Date(prev.ts).getTime()) / 1000) : null,
      load1: numDiff(last.load1, prev.load1),
      cpuUsedPct: numDiff(last.cpuUsedPct, prev.cpuUsedPct),
      memUsedPct: numDiff(last.memUsedPct, prev.memUsedPct),
    } : null
    hosts.push({
      host: name,
      label: last.host ?? name,
      platform: last.platform ?? null,
      ts: last.ts,
      ageSec: Number.isFinite(tsMs) ? Math.max(0, Math.round((Date.now() - tsMs) / 1000)) : null,
      load1: last.load1 ?? null,
      cpuUsedPct: last.cpuUsedPct ?? null,
      memUsedPct: last.memUsedPct ?? null,
      diskUsedPct: last.diskUsedPct ?? null,
      netInBps: last.netInBps ?? null,
      netOutBps: last.netOutBps ?? null,
      loadKind: last.loadKind ?? null,
      cores: last.cores ?? null,
      delta,
      samples: rows.length,
    })
  }
  hosts.sort((a, b) => String(a.host).localeCompare(String(b.host)))
  return { hosts }
}

/** ── 插件主体 ─────────────────────────────────────────────────────── */
export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  // 磁盘 probe 与 collectMacos 是模块级函数（apply 之外），编译失败时需要 logger 出口；
  // 不注入的话「为什么 purgeable 是 —」在运维面完全看不到。
  moduleLogger = ctx.logger
  // mirror 实例在创建任何 poller/timer/文件写入之前就分流走（见 registerMirror 注释）
  if (cfg.role === 'mirror') {
    registerMirror(ctx, cfg)
    return
  }
  const tokens = resolveTokens(cfg)

  // ── P1 注册 seam（2026-12-09）──────────────────────────────────────────
  // 第三方插件经 `ctx.get('dashboards').registerWidget(...)` 注册看板卡。
  // 注册卡**不进 DEFAULT_WIDGETS、不 bump 版本**；合并顺序：内置/用户 store → 注册卡。
  // 用户 store 里已有同 id 时用户配置优先；用户显式删掉的注册卡记进 removedDefaults，
  // 不会被下一次注册复活（与内置卡的处置一致）。
  const registeredPollers = new Map()
  const widgetRegistry = createWidgetRegistry({
    reservedIds: new Set(DEFAULT_WIDGETS.map((w) => w.id)),
    onChange: () => syncRegisteredPollers(),
  })

  function registeredPollerFor(endpoint) {
    for (const rec of registeredPollers.values()) if (rec.endpoint === endpoint) return rec.poller
    return null
  }

  /** 注册卡只允许同源 `/plugins/` 路径（registry 已校验），这里用宿主回环地址取数。 */
  async function collectRegisteredEndpoint(endpoint) {
    const base = String(cfg.hostUrl ?? '').replace(/\/+$/, '')
    const res = await fetch(base + endpoint, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw new Error(`${endpoint} HTTP ${res.status}`)
    return await res.json()
  }

  /** 与注册表同步动态 poller：注册→起（立即首刷）；撤销/卸载→停。被拒的注册不会走到这里。 */
  function syncRegisteredPollers() {
    const wanted = new Map(widgetRegistry.listWidgets().map((w) => [w.id, w]))
    for (const [id, rec] of [...registeredPollers]) {
      if (!wanted.has(id)) {
        clearInterval(rec.timer)
        registeredPollers.delete(id)
      }
    }
    for (const [id, w] of wanted) {
      if (registeredPollers.has(id)) continue
      const poller = makePoller({
        id: `registered:${id}`,
        collect: () => collectRegisteredEndpoint(w.endpoint),
        intervalMs: w.refreshMs,
        timeoutMs: 5000,
      })
      const timer = startPoller(poller, w.refreshMs, { immediate: true })
      registeredPollers.set(id, { poller, timer, endpoint: w.endpoint })
    }
  }

  /** 生效的 widget 列表：内置/用户 store + 注册卡（用户已删的不复活；僵尸 /plugins/ 卡丢弃）。 */
  function loadEffectiveWidgets() {
    const store = loadWidgetStore()
    const base = store.widgets ?? []
    const removed = new Set(store.removedDefaults ?? [])
    const baseIds = new Set(base.map((w) => w?.id))
    const cleaned = base.filter((w) => {
      if (!w || typeof w.endpoint !== 'string') return false
      if (!w.endpoint.startsWith('/plugins/')) return true
      return ALLOWED_ENDPOINTS.has(w.endpoint) || widgetRegistry.hasEndpoint(w.endpoint)
    })
    const extra = widgetRegistry.listWidgets()
      .filter((r) => !baseIds.has(r.id) && !removed.has(r.id))
      .map((r) => ({ id: r.id, type: r.type, endpoint: r.endpoint, title: r.title, refreshMs: r.refreshMs }))
    return [...cleaned, ...extra]
  }

  try {
    ctx.effect(() => ctx.provide('dashboards', {
      registerWidget: (reg) => widgetRegistry.register(reg),
      listWidgets: () => widgetRegistry.listWidgets(),
    }))
    moduleLogger?.info?.('[dsh-dashboards] service provided: dashboards')
  } catch (error) {
    // 已被别的 fiber 提供/宿主版本不认 provide 时只降级，不拖垮整树
    moduleLogger?.warn?.(`[dsh-dashboards] cannot provide dashboards service: ${error instanceof Error ? error.message : String(error)}`)
  }

  // 各后端轮询器（los 按子路径各自缓存；macos/probe/glances/kuma 各一）
  // 声明式 DataSource（lib/poller.mjs 基座）：统一 stale-while-revalidate /
  // 超时兜底 / stats 观测；collect 闭包捕获 cfg/tokens。
  // 2026-12-02：单列 20s 超时。实测 los /usage/summary 本体 0.3-0.5s（operator token
  // 直连两次），插件内成功耗时 0.57s；三次 12s 超时（00:58 / 02:19 / 02:20）都落在
  // 本机被 gitleaks 全历史扫描（514% CPU、load 96）抢满的窗口里，是事件循环被饿，
  // 不是 los 慢。12s 默认值把「本机资源争抢」误报成「los-usage 超时」。
  const losUsage = makePoller({ id: 'los-usage', collect: () => collectLosUsage(cfg, tokens), intervalMs: cfg.losPollMs, timeoutMs: 20_000 })
  const losTrends = makePoller({ id: 'los-trends', collect: () => collectLosTrends(cfg, tokens), intervalMs: Math.max(cfg.losPollMs, 120000) })
  const losMetrics = makePoller({ id: 'los-metrics', collect: () => collectLosMetrics(cfg, tokens), intervalMs: Math.max(cfg.losPollMs, 120000) })
  const losNodes = makePoller({ id: 'los-nodes', collect: () => collectLosNodes(cfg, tokens), intervalMs: Math.max(cfg.losPollMs, 90000) })
  const losTasks = makePoller({ id: 'los-tasks', collect: () => collectLosTasks(cfg, tokens), intervalMs: Math.max(cfg.losPollMs, 30000) })
  // 跨项目事实面：变化慢（投影每小时刷新）⇒ 5 分钟足够，不必跟着 losPollMs
  const xprojSessions = makePoller({ id: 'xproj-sessions', collect: () => collectXprojSessions(cfg, tokens), intervalMs: 300000 })
  const xprojPain = makePoller({ id: 'xproj-pain', collect: () => collectXprojPain(cfg, tokens), intervalMs: 300000 })
  // 网络观测（A 批）：读入口是外部脚本（spawn），给足 15s 超时；数据源每小时 1 条 ⇒ 5 分钟足够
  const netSummary = makePoller({ id: 'net-summary', collect: () => collectNetSummary(), intervalMs: 300000, timeoutMs: 20000 })
  const netTrend = makePoller({ id: 'net-trend', collect: () => collectNetTrend(), intervalMs: 300000, timeoutMs: 20000 })
  const gateReasons = makePoller({ id: 'gate-reasons', collect: () => collectGateReasons(), intervalMs: 60000, timeoutMs: 10000 })
  const superagent = makePoller({ id: 'superagent', collect: () => collectSuperagentStatus(), intervalMs: 60000, timeoutMs: 10000 })
  // 看门狗：单次采集整体 12s 硬上限（基座 timeoutMs 兜底），df/iostat 卡挂载也只降级该拍
  const macos = makePoller({ id: 'macos', collect: () => collectMacos(cfg), intervalMs: cfg.macos.pollMs, timeoutMs: PROBE_TOTAL_TIMEOUT_MS })
  const probe = makePoller({ id: 'probe', collect: () => collectProbe(cfg), intervalMs: cfg.probe.pollMs })
  const glances = makePoller({
    id: 'glances',
    intervalMs: cfg.glances.pollMs,
    collect: async () => {
      if (!cfg.glances.enabled) return { enabled: false, reason: 'glances 未启用（Config.glances.enabled）' }
      if (!egressEnabled(cfg, 'glances')) return { enabled: false, reason: 'glances 出网已关闭（Config.egress.glances=false）' }
      const res = await fetch(`${cfg.glances.url}/api/4/all`, { signal: AbortSignal.timeout(6000) })
      if (!res.ok) return { enabled: true, error: `glances HTTP ${res.status}` }
      const d = await res.json()
      return { enabled: true, cpu: d.cpu ?? null, mem: d.mem ?? null, load: d.load ?? null, fs: d.fs ?? [], net: d.net ?? null }
    },
  })
  const kuma = makePoller({
    id: 'kuma',
    intervalMs: cfg.kuma.pollMs,
    collect: async () => {
      if (!cfg.kuma.enabled) return { enabled: false, reason: 'kuma 未启用（Config.kuma.enabled；配置 url+token 后启用）' }
      if (!egressEnabled(cfg, 'kuma')) return { enabled: false, reason: 'kuma 出网已关闭（Config.egress.kuma=false）' }
      if (!cfg.kuma.url || !cfg.kuma.token) return { enabled: true, error: 'kuma 缺 url/token' }
      // Kuma 2.x 无 /api/v1 REST；唯一鉴权数据端点 = /metrics（Prometheus 文本）。
      // API key 以 Basic auth 密码传入（username 任意，kuma apiAuthorizer 取 password）。
      const auth = `Basic ${Buffer.from(`apikey:${cfg.kuma.token}`).toString('base64')}`
      const res = await fetch(`${cfg.kuma.url.replace(/\/+$/, '')}/metrics`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) return { enabled: true, error: `kuma /metrics HTTP ${res.status}` }
      return { enabled: true, monitors: parseKumaMetrics(await res.text()) }
    },
  })
  // feed 摘要（读本机报告文件，成本低；60s 节奏 + 快照缓存即可）
  const feedDigests = makePoller({ id: 'feed', collect: collectFeedDigests, intervalMs: 60000 })
  // 极空间 Z4Pro 设备健康（SSH 采集：负载/内存/6 盘 SMART/池/VM/VNC/frp；120s 节奏）
  // 采集全程只读；脚本缺失或 SSH 不通时降级为 error 展示，不影响其它 widget
  /**
   * 宿主自身（2026-10-26）：重启按钮的落地席位。数据**不在本插件重算**——
   * turns/pending/daemon 的唯一实现是 dsh-web-host-restart 的 `/host-restart/status`，
   * 这里只做同源回环读取。两处各算一份，会让卡片上的"在跑 N 个"与按钮真正的判断
   * 依据分叉，而这正是最不该不一致的地方。
   */
  const hostRestart = makePoller({
    id: 'host-restart',
    collect: () => collectHostRestart(cfg),
    intervalMs: 15_000,
    timeoutMs: 6_000,
  })

  // 健康摘要（2026-10-28）：只做形态适配，采集仍归 dsh-health-panel 的 /health-panel/status
  // （同源回环）。失败必须返回一行「读不到」而不是空 results —— 空数组会被渲染成「无异常」，
  // 正是本项目反复登记的反模式。
  // 健康摘要（2026-10-28，第二版）。
  //
  // 第一版走跨插件 HTTP（fetch /health-panel/status），实测**三行全红**：
  //   · health-panel 内部调 `/api/pluginInventory/list` 是 RPC 网关、需要鉴权，裸 fetch
  //     拿到纯文本 "unauthorized"，`res.json()` 抛 SyntaxError ⇒「读不到插件树」永久红；
  //   · `/health-panel/status` 不带 `?session=` ⇒ 无 cwd ⇒ 无 project ⇒「未匹配到项目」永久红；
  //   · 日志行判据是「有 error 行就红」，DSH 每天都在写 error ⇒ 永久红。
  // 三行全红的健康卡比没有卡更糟（违反「空态与故障态两句」与「卡片状态点与告警同一判定」）。
  //
  // 第二版改为**全部读同进程快照**，零跨插件 HTTP、零鉴权依赖：
  //   ①宿主进程 ②回合/待写盘（都来自 host-restart 快照）③本插件数据源失败数。
  // 这三件是「DSH 现在好不好」的最小充分集，每行都有可复算判据。
  const healthPanel = makePoller({
    id: 'health-panel',
    collect: async () => {
      const rows = []
      try {
        const snap = await hostRestart.get()
        const d = snap?.data ?? {}
        const phase = d.daemon?.phase ?? 'unknown'
        const busy = phase === 'starting' || phase === 'child-exited' || phase === 'auto-reload'
        const upMin = Number.isFinite(d.host?.uptimeMs) ? Math.round(d.host.uptimeMs / 60000) : null
        rows.push({
          name: '宿主进程',
          ok: phase === 'healthy',
          degraded: busy,
          detail:
            `${phase === 'healthy' ? '运行正常' : phase}` +
            `${upMin !== null ? ` · 已运行 ${upMin} 分钟` : ''}` +
            ` · 累计重启 ${d.daemon?.restarts ?? '—'} 次` +
            `${d.daemon?.alert ? ` · ⚠️ ${d.daemon.alert}` : ''}`,
        })
        const pending = d.pending?.count
        rows.push({
          name: '回合 / 待写盘',
          ok: (pending ?? 0) === 0,
          degraded: false,
          detail: `运行中回合 ${d.turns?.running ?? '—'} · 待写盘 ${pending ?? '—'} 条`,
        })
      } catch (e) {
        rows.push({ name: '宿主进程', ok: false, detail: `读不到宿主状态：${String(e).slice(0, 100)}` })
      }
      try {
        const st = dashStatus()
        const flat = []
        const walk = (v) => {
          if (Array.isArray(v)) { v.forEach(walk); return }
          if (!v || typeof v !== 'object') return
          if (v.stats && typeof v.stats === 'object') { flat.push(v); return }
          for (const [k, x] of Object.entries(v)) { if (k !== 'stats') walk(x) }
        }
        walk(st.backends ?? {})
        // 判据只看「真的失败过」（consecutiveFails > 0）。
        // `hasData === false` 单独不能算异常：本插件是**懒轮询**（没人打开看板就不采），
        // 而且宿主刚重启时所有后端都是 refreshCount=0 ⇒ 拿 hasData 当判据会让这一行
        // **常年红灯**（2026-10-28 实测：重启后立刻报「14 个后端 14 个异常」，而每个
        // 后端都是 fails=0 / refresh=0 = 从未采样）。「尚未采样」是事实，不是故障。
        const failed = flat.filter((b) => (b.stats?.consecutiveFails ?? 0) > 0)
        const cold = flat.filter((b) => b.hasData === false && (b.stats?.consecutiveFails ?? 0) === 0)
        rows.push({
          name: '数据源',
          ok: failed.length === 0,
          // 1-2 个后端失败 = 降级（部分卡片没数据），3 个以上才算故障
          degraded: failed.length > 0 && failed.length <= 2,
          detail:
            `${flat.length} 个后端 · ${failed.length} 个失败` +
            (failed.length ? `：${failed.slice(0, 3).map((b) => b.stats?.id ?? '?').join(', ')}` : '') +
            (cold.length ? ` · ${cold.length} 个尚未采样（看板懒轮询，打开后才采）` : ''),
        })
      } catch (e) {
        rows.push({ name: '数据源', ok: false, detail: `读不到后端状态：${String(e).slice(0, 100)}` })
      }
      return { results: rows }
    },
    intervalMs: 60_000,
    timeoutMs: 8_000,
  })
  const z4pro = makePoller({
    id: 'z4pro',
    collect: () => collectZ4Pro(cfg),
    intervalMs: cfg.z4pro.pollMs,
    timeoutMs: cfg.z4pro.timeoutMs,
  })
  // Surge AI 节点信誉（读本机 state 文件 + 事件流，成本低）
  const surgeRep = makePoller({ id: 'surge-rep', collect: () => collectSurgeRep(cfg), intervalMs: cfg.surgeRep.pollMs })
  const packyProbe = makePoller({ id: 'packy-probe', collect: () => collectPackyProbe(cfg), intervalMs: cfg.packyProbe.pollMs })
  // AI 额度（多渠道：余额 API + quota-axi 订阅窗口；5min 节奏，独立于 los）
  // timeoutMs 放宽到 30s：quota-axi spawn（15s 上限）+ Grok 自动续期（最多 12s）
  const aiQuota = makePoller({ id: 'ai-quota', collect: () => collectAiQuota(cfg), intervalMs: cfg.aiQuota.pollMs, timeoutMs: 30_000 })
  // DSH 本地会话 usage 聚合（P5：只读 ~/.dsh/sessions 派生投影，无副作用）
  // 2026-09-01：15min 节奏（原 120s——7 天窗口聚合全量扫 ~18s CPU，120s 轮询 ≈15% 核
  // 常驻占用且是冷开 /dashboards/snapshot 的主阻塞源；增量缓存后单次 <1s，
  // 15min 节奏对「7d 消耗」展示无感知差异）。timeoutMs 覆盖脚本内部 20s 上限。
  // 2026-10-08：脚本内超时 20s→40s（窗口预剪枝后全量 7.4s / 增量 0.1s），
  // 轮询基座硬超时同步放宽到 45s 且必须 > 内层，让内层的可读错误先返回。
  const dshUsage = makePoller({ id: 'dsh-usage', collect: collectDshUsage, intervalMs: 15 * 60_000, timeoutMs: 45_000 })
  // 统一消耗对账（P6：DSH + los + 配额 三源合并；5min——los/ai 各自 60s 已足够新）
  const usageReconcile = makePoller({ id: 'usage-reconcile', collect: () => collectUsageReconcile(dshUsage, losUsage, aiQuota), intervalMs: 5 * 60_000 })

  // ── macOS 滚动短趋势（持久化 jsonl + 内存窗口；按 ts 去重，30s 采样节奏 → 120 点 = 1h 窗口）
  // 2026-08-19 P2：重启从磁盘加载（不因插件重启清零）；断档由 fillGapPoints 标注。
  // 2026-08-27 B1：变化门控写入——指标无实质变化（HISTORY_WRITE_TOLERANCE 容差内）时
  //   跳过磁盘 append（内存窗口仍保留全部点，曲线连续）；镜像 mac-performance-monitor
  //   SampleStore.lastWritten 的 change-gated inserts（~94% 空闲拍不再写行）。
  // 2026-08-27 B3：push 时同步累加 minute/hour 聚合桶（内存 Map + 周期落盘），
  //   history 端点按 ?window= 选档（1h raw / 6h-24h minute / 7d hour）。
  const history = loadHistoryFromDisk(cfg.macos.historyPoints)
  const minBuckets = loadAggregates(HISTORY_MIN_FILE)
  const hourBuckets = loadAggregates(HISTORY_HOUR_FILE)
  let lastAggFlushAt = Date.now()
  let lastWrittenPoint = null
  const pushHistory = (snap) => {
    const d = snap?.data
    if (!d) return
    if (history.length && history[history.length - 1].ts === snap.ts) return
    // P0-4：写入侧同样过合理性边界。采样时刻本身出错（NTP 跳变/时钟回拨）时
    // 不进内存窗口、不进聚合桶、不落盘——否则一个脏点会永久污染 7d/90d 长窗口。
    const tsMs = new Date(snap.ts).getTime()
    if (!plausibleTimestamp(tsMs)) { bumpSanity('historyLiveImplausible'); return }
    const point = {
      ts: snap.ts,
      load1: d.loadavg?.load1 ?? null,
      cpuUsedPct: d.cpu?.usedPct ?? null,
      memUsedPct: d.memory?.usedPct ?? null,
      netInBps: d.net?.inBps ?? null,
      netOutBps: d.net?.outBps ?? null,
    }
    history.push(point)
    // B3：同步累加聚合桶（raw 点 → minute/hour；bucket 幂等由时间锚定保证）
    const minKey = bucketKey(tsMs, AGG_MIN_MS)
    minBuckets.set(minKey, accumulateBucket(minBuckets.get(minKey), point))
    const hourKey = bucketKey(tsMs, AGG_HOUR_MS)
    hourBuckets.set(hourKey, accumulateBucket(hourBuckets.get(hourKey), point))
    if (cfg.macos.writeGate) {
      // 门控：与上次实际写入磁盘的点无实质变化 → 只留内存窗口，跳过磁盘写
      if (lastWrittenPoint === null || historyPointChanged(lastWrittenPoint, point)) {
        appendHistoryToDisk(point)
        lastWrittenPoint = point
      }
    } else {
      appendHistoryToDisk(point)
      lastWrittenPoint = point
    }
    if (history.length > cfg.macos.historyPoints) history.shift()
  }
  // 聚合桶周期落盘（minute 5min / hour 30min；全量重写 + 保留窗口裁剪）
  const flushAggregates = () => {
    const now = Date.now()
    if (now - lastAggFlushAt >= AGG_MIN_FLUSH_MS) {
      saveAggregates(HISTORY_MIN_FILE, minBuckets, AGG_MIN_RETENTION_MS)
      saveAggregates(HISTORY_HOUR_FILE, hourBuckets, AGG_HOUR_RETENTION_MS)
      lastAggFlushAt = now
    }
  }
  // 2026-12-02：不再用 isIdle() 提前返回。原实现让「记录」依赖「有人看看板」：
  // 无人访问 3 分钟后 pushHistory 与 flushAggregates 一起停，min/hour 两档自 9-19 起
  // 整段停写（history.jsonl 只在有人请求时被动补点）。快照来自缓存，
  // 每 3s 取一次成本可忽略；写入放大由 writeGate 承担。
  const macosTimer = setInterval(() => {
    pushHistory(macos.snapshot())
    flushAggregates()
  }, 3000)
  macosTimer.unref?.()
  // history 端点（非 makePoller；聚合端点同构快照；gap 填充 + 窗口元信息）
  // ?window=1h（默认，raw）| 6h | 24h | 7d（minute/hour 聚合 + 绝对时间锚定降采样 B5）
  const historyPoller = {
    get: async (searchParams) => {
      pushHistory(macos.snapshot())
      const windowArg = searchParams?.get?.('window') ?? '1h'
      // P0-1：raw 档固定切最近 60 点——把「窗口里共有多少点」一并告知，
      // 客户端才能区分「1h 只有 60 点」与「有 300 点只画了 60 点」。
      const raw = history.slice(-60)
      if (windowArg === '1h') {
        return {
          ts: new Date().toISOString(),
          data: {
            points: fillGapPoints(raw, cfg.macos.pollMs),
            sampleMs: cfg.macos.pollMs,
            windowStart: raw[0]?.ts ?? null,
            windowEnd: raw[raw.length - 1]?.ts ?? null,
            pointsAvailable: history.length,
            pointsTruncated: history.length > raw.length,
            pointLimit: 60,
          },
          error: null,
        }
      }
      // 长窗口：选档聚合 → 绝对时间锚定降采样到 ≤120 点（B5：mem 取峰值保尖峰）
      const WINDOWS = {
        '6h': { ms: 6 * 3600_000, buckets: minBuckets, sampleMs: AGG_MIN_MS },
        '24h': { ms: 24 * 3600_000, buckets: minBuckets, sampleMs: AGG_MIN_MS },
        '7d': { ms: 7 * 86_400_000, buckets: hourBuckets, sampleMs: AGG_HOUR_MS },
      }
      const win = WINDOWS[windowArg] ?? WINDOWS['24h']
      const pts = aggregatesToPoints(win.buckets, win.ms)
      const downsampled = downsampleAnchored(pts, win.ms, 120)
      return {
        ts: new Date().toISOString(),
        data: {
          points: fillGapPoints(downsampled, win.sampleMs * 2),
          sampleMs: win.sampleMs,
          granularity: win.sampleMs === AGG_MIN_MS ? 'minute' : 'hour',
          windowStart: pts[0]?.ts ?? null,
          windowEnd: pts[pts.length - 1]?.ts ?? null,
          // 聚合桶是首过降采样（绝对时间锚定），这里再降到 ≤120 点：两段都要可见
          pointsAvailable: pts.length,
          pointsTruncated: pts.length > downsampled.length,
          pointLimit: 120,
        },
        error: null,
      }
    },
  }
  // B8: 趋势分析端点（基于聚合历史运行检测器；纯函数，读时计算）
  // 借鉴 mac-performance-monitor Analysis/：LeakDetector / ChangeDetector /
  // ThermalDrift 的阈值保守语义（宁缺毋滥）。窗口越大越可信：growth/drift
  // 用 7d hour 聚合，step 用 24h minute 聚合。
  const insightsPoller = {
    get: async () => {
      pushHistory(macos.snapshot())
      const hourPts = aggregatesToPoints(hourBuckets, 7 * 86_400_000)
      const minPts = aggregatesToPoints(minBuckets, 24 * 3600_000)
      const findings = []
      const growth = detectSustainedGrowth(hourPts)
      if (growth) findings.push(growth)
      const drift = detectTrendDrift(hourPts)
      if (drift) findings.push(drift)
      const step = detectStepChange(minPts)
      if (step) findings.push({ kind: 'step', ...step })
      return {
        ts: new Date().toISOString(),
        data: {
          findings,
          sampleBasis: { hourPoints: hourPts.length, minutePoints: minPts.length },
        },
        error: null,
      }
    },
  }
  // endpoint → poller 映射（/dashboards/snapshot 聚合用）

/**
 * 「调度面」卡片采集器（2026-11-19）。
 *
 * 铁律：**每个源单独 try**，读不到就 `{ok:false}` ⇒ 卡片显示"判不了"，绝不当成 0/绿。
 * 这里只读现成产物，不重算 backlog、不重跑门禁、不重算治理（判据各有唯一生产者）。
 */
function collectSchedulerSurfaces() {
  const root = process.env.DASHBOARDS_SCHEDULER_ROOT || homedir()
  const tryJson = (file) => {
    try {
      if (!existsSync(file)) return { ok: false, error: `缺文件 ${file}` }
      return { ok: true, data: JSON.parse(readFileSync(file, 'utf8')) }
    } catch (e) { return { ok: false, error: `解析失败 ${file}: ${e.message}` } }
  }
  const tryLines = (file) => {
    try {
      if (!existsSync(file)) return { ok: false, error: `缺文件 ${file}` }
      const out = []
      let lastBad = null
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          out.push(JSON.parse(line))
          lastBad = null
        } catch {
          // 末行坏 ⇒ 不能沿用上一条（可能是绿）当结论；必须在卡片上显示判不了。
          lastBad = line.slice(0, 120)
        }
      }
      if (lastBad !== null) return { ok: false, error: `台账末行解析失败（${lastBad}）` }
      return { ok: true, data: out }
    } catch (e) { return { ok: false, error: `读取失败 ${file}: ${e.message}` } }
  }
  /** 读 JSON 并带上 mtime，供“每日结论是否过期”判据（nightly-pending）。 */
  const tryJsonWithMtime = (file) => {
    const r = tryJson(file)
    if (!r.ok) return r
    try { return { ...r, mtimeMs: statSync(file).mtimeMs } } catch { return r }
  }
  const dsfolder = process.env.DASHBOARDS_DSFOLDER || join(homedir(), 'syncfolder/project/dsfolder')
  // 治理快照：取最新一份（governance-cases.mjs report --json --out 写）
  let governance = { ok: false, error: '缺治理快照' }
  try {
    const govFile = join(root, '.dsh/governance/summary.json')
    governance = tryJson(govFile)
  } catch (e) { governance = { ok: false, error: String(e.message ?? e) } }
  // 夜间提醒状态：取最新一份 nightly-pending-*.json（带 mtime：结论也会过期）
  let nightlyPending = { ok: false, error: '缺 nightly-pending 状态' }
  try {
    const dir = join(root, '.dsh/scheduler-reports')
    if (existsSync(dir)) {
      const files = readdirSync(dir).filter((n) => /^nightly-pending-\d{8}\.json$/.test(n)).sort()
      if (files.length) nightlyPending = tryJsonWithMtime(join(dir, files[files.length - 1]))
      else nightlyPending = { ok: false, error: '目录里没有 nightly-pending-*.json' }
    }
  } catch (e) { nightlyPending = { ok: false, error: String(e.message ?? e) } }

  return buildSchedulerSurfaces({
    now: Date.now(),
    jobs: tryJson(join(root, '.dsh/storages/dsh-scheduler/jobs.json')),
    // daily-obs（07:45）落的现成结论：launchd 注册门禁 + 作业活性 + 自动化作业红榜。
    // 以前这张卡只比较 registry.count 与 jobs.length（同源自证），与这两份结论互相矛盾。
    schedulerStatus: tryJson(join(dsfolder, 'SCHEDULER-STATUS.json')),
    registry: tryJson(join(dsfolder, '.scheduler/registry.json')),
    schedule: tryJson(join(root, '.dsh/storages/schedule.json')),
    nightlyPending,
    verdicts: tryLines(join(dsfolder, '.rust-los-gov/daily-verdicts.jsonl')),
    governance,
  })
}

  const schedulerSurfaces = makePoller({ id: 'scheduler-surfaces', collect: () => collectSchedulerSurfaces(), intervalMs: 60000, timeoutMs: 8000 })
  // 设备与软件看板（P0-3）：纯文件读取（本地 latest.json，已经由 fleet-collect 汇总），
  // 5s 超时只是兜底——读三份 ~20KB JSON 实测 < 10ms。节奏与采集端一致：
  // hardware/services 60s，agents 120s（Agent 版本与插件表是慢变量）。
  const inventoryHardware = makePoller({ id: 'inventory-hardware', collect: () => collectInventoryHardware(), intervalMs: 60000, timeoutMs: 5000 })
  const inventoryServices = makePoller({ id: 'inventory-services', collect: () => collectInventoryServices(), intervalMs: 60000, timeoutMs: 5000 })
  const inventoryAgents = makePoller({ id: 'inventory-agents', collect: () => collectInventoryAgents(), intervalMs: 120000, timeoutMs: 5000 })
  // 告警台账每 60s 可能追加多行；60s 轮询足够（卡片只展示最近 30 条）。
  const inventoryAlerts = makePoller({ id: 'inventory-alerts', collect: () => collectInventoryAlerts(), intervalMs: 60000, timeoutMs: 5000 })
  // 24h 趋势：读 2 个日文件（最多 ~1MB），120s 一次足够（样本 60s，趋势是慢变量）。
  const inventoryHistory = makePoller({ id: 'inventory-history', collect: () => collectFleetHistory(), intervalMs: 120000, timeoutMs: 6000 })

/** ── 设备心跳（fleet）：读各机推送/汇总到 storages/dashboards/<host>/samples/ 的样本 ──
 * 采集端是各机的廉价脚本（sysctl/vm_stat/CIM，60s 一条）；本插件只读文件、不做网络。
 * 目录按 host 分列，天然支持「一台机一个列」。 */
/** ── fleet 告警判定（第一阶段：只记录，不通知）────────────────────────
 * 判定是幂等的：每次从最近若干条样本重新算「末尾连续越线几个」，
 * 不依赖增量状态，所以恢复一定跟得上（不会卡在 critical）。
 * 阈值取需求文档 4 节的默认值；两周后按真实样本校准。
 * 只把「状态发生变化」写进 alerts.jsonl，不重复写同一状态。
 */
const ALERT_THRESHOLDS = {
  cpuUsedPct: { warn: 80, crit: 95 },
  memUsedPct: { warn: 85, crit: 95 },
  diskUsedPct: { warn: 88, crit: 93 },
}
const ALERT_RUN = 3
const ALERT_STALE_MS = 10 * 60_000

function trailingRun(rows, key, threshold) {
  let n = 0
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const v = rows[i][key]
    if (typeof v !== 'number') break
    if (v >= threshold) n += 1
    else break
  }
  return n
}

function trailingRunBelow(rows, key, threshold) {
  let n = 0
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const v = rows[i][key]
    if (typeof v !== 'number') break
    if (v < threshold) n += 1
    else break
  }
  return n
}

function evalHostAlerts(hostDir, rows, nowMs, prevStates = null) {
  const result = {}
  const last = rows[rows.length - 1]
  const ageMs = last ? nowMs - new Date(last.ts).getTime() : Infinity
  for (const [key, th] of Object.entries(ALERT_THRESHOLDS)) {
    if (!rows.length) { result[key] = { state: 'unknown', run: 0 } }
    else if (ageMs > ALERT_STALE_MS) { result[key] = { state: 'unknown', run: 0 } }
    else {
      const critRun = trailingRun(rows, key, th.crit)
      const warnRun = trailingRun(rows, key, th.warn)
      // 回落到 ok 需要连续 2 个样本低于 warn 线（滞回），避免在阈值附近来回抖。
      const okRun = trailingRunBelow(rows, key, th.warn)
      const prevState = prevStates?.[key]?.state ?? null
      let state
      if (critRun >= ALERT_RUN) state = 'critical'
      else if (warnRun >= ALERT_RUN) state = 'warn'
      else if (okRun >= 2 || prevState === null) state = 'ok'
      else state = prevState
      result[key] = { state, run: Math.max(critRun, warnRun), okRun, value: rows[rows.length - 1][key] ?? null }
    }
  }
  return { states: result, ageSec: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null }
}

function collectFleetAlerts() {
  const root = join(HOME, 'storages/dashboards')
  const alertsFile = join(root, 'alerts.jsonl')
  const nowMs = Date.now()
  let names = []
  try { names = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return { hosts: {}, alerts: [] } }
  const d = new Date()
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  const hosts = {}
  for (const name of names) {
    const dir = join(root, name)
    const file = join(dir, 'samples', `${day}.jsonl`)
    let rows = []
    try {
      rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-12).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { rows = [] }
    if (!rows.length) continue
    const stateFile = join(dir, 'alert-state.json')
    let prev = {}
    try { prev = JSON.parse(readFileSync(stateFile, 'utf8')) } catch { prev = {} }
    const evaluated = evalHostAlerts(dir, rows, nowMs, prev.states ?? null)
    const changes = []
    for (const [key, cur] of Object.entries(evaluated.states)) {
      const before = prev.states?.[key]?.state ?? null
      if (before !== cur.state) changes.push({ metric: key, from: before, to: cur.state, value: cur.value ?? null })
    }
    const lastRow = rows[rows.length - 1]
    const resume = lastRow?.kind === 'resume' ? { gapSec: lastRow.gapSec ?? null } : null
    if (changes.length || resume) {
      const payload = { ts: new Date(nowMs).toISOString(), host: name, changes, resume, ageSec: evaluated.ageSec }
      try { appendFileSync(alertsFile, JSON.stringify(payload) + '\n') } catch { /* 落盘失败不阻塞判定 */ }
    }
    try { writeJsonAtomic(stateFile, JSON.stringify({ ts: new Date(nowMs).toISOString(), states: evaluated.states }, null, 2)) } catch { /* 状态写失败下一步重建 */ }
    hosts[name] = { states: evaluated.states, ageSec: evaluated.ageSec }
  }
  return { hosts }
}

const fleetSnapshot = () => {
  const data = collectFleetHosts()
  const hosts = Array.isArray(data?.hosts) ? data.hosts : []
  // dataTs = 最新心跳样本的时间，不是读取时间：心跳 60s 一次，15s 轮询之间
  // ETag 才能命中 304；用 now 等于每次都说“新数据”，条件请求永远失效。
  const newest = newestSampleTs(hosts)
  return {
    v: SNAPSHOT_VERSION,
    ts: isoNow(),
    attemptedAt: isoNow(),
    // 空源不伪造“刚采到”：没有样本就是 dataTs:null（卡片显示空态），不是 now。
    dataTs: newest ? new Date(newest).toISOString() : null,
    data,
    error: null,
    stale: false,
  }
}
// 让 snapshot 聚合器能像 poller 一样取它（get + snapshot 两个方法就够）
const fleetAdapter = { get: async () => fleetSnapshot(), snapshot: () => fleetSnapshot() }


  const pollerByEndpoint = {
    '/dashboards/los/usage': losUsage,
    '/dashboards/los/trends': losTrends,
    '/dashboards/los/metrics': losMetrics,
    '/dashboards/los/nodes': losNodes,
    '/dashboards/los/tasks': losTasks,
    '/dashboards/xproj/sessions': xprojSessions,
    '/dashboards/xproj/pain': xprojPain,
    '/dashboards/net/summary': netSummary,
    '/dashboards/gate/reasons': gateReasons,
    '/dashboards/superagent': superagent,
    '/dashboards/net/trend': netTrend,
    '/dashboards/macos': macos,
    '/dashboards/fleet': fleetAdapter,
    '/dashboards/macos/history': historyPoller,
    '/dashboards/macos/insights': insightsPoller,
    '/dashboards/probe': probe,
    '/dashboards/glances': glances,
    '/dashboards/kuma': kuma,
    '/dashboards/feed/digests': feedDigests,
    '/dashboards/surge/ai-reputation': surgeRep,
    '/dashboards/surge/packy': packyProbe,
    '/dashboards/ai-quota': aiQuota,
    '/dashboards/dsh/usage': dshUsage,
    '/dashboards/usage/reconcile': usageReconcile,
    '/dashboards/z4pro': z4pro,
    '/dashboards/host-restart': hostRestart,
    '/dashboards/health': healthPanel,
    '/dashboards/scheduler': schedulerSurfaces,
    '/dashboards/inventory/hardware': inventoryHardware,
    '/dashboards/inventory/services': inventoryServices,
    '/dashboards/inventory/agents': inventoryAgents,
    '/dashboards/inventory/alerts': inventoryAlerts,
    '/dashboards/inventory/history': inventoryHistory,
  }

  // 告警判定第一阶段：每 60 秒跑一次，只写 alerts.jsonl 与 alert-state.json，不通知。
  // 判定是幂等的（从最近样本重算），所以主机恢复后一定跟得上。
  const fleetAlertTimer = setInterval(() => {
    try { collectFleetAlerts() } catch { /* 判定失败不影响看板 */ }
  }, 60_000)
  fleetAlertTimer.unref?.()

  const timers = [
    startPoller(schedulerSurfaces, 60000),
    startPoller(inventoryHardware, 60000),
    startPoller(inventoryServices, 60000),
    startPoller(inventoryAgents, 120000),
    startPoller(inventoryAlerts, 60000),
    startPoller(inventoryHistory, 120000),
    startPoller(losUsage, cfg.losPollMs),
    startPoller(losTrends, Math.max(cfg.losPollMs, 120000)),
    startPoller(losMetrics, Math.max(cfg.losPollMs, 120000)),
    startPoller(losNodes, Math.max(cfg.losPollMs, 90000)),
    startPoller(losTasks, Math.max(cfg.losPollMs, 30000)),
    startPoller(macos, cfg.macos.pollMs, { idleIntervalMs: 60_000 }),
    startPoller(probe, cfg.probe.pollMs),
    startPoller(glances, cfg.glances.pollMs),
    startPoller(kuma, cfg.kuma.pollMs),
    startPoller(feedDigests, 60000),
    startPoller(surgeRep, cfg.surgeRep.pollMs),
    startPoller(packyProbe, cfg.packyProbe.pollMs),
    startPoller(aiQuota, cfg.aiQuota.pollMs),
    startPoller(dshUsage, 15 * 60_000),
    startPoller(usageReconcile, 5 * 60_000),
    startPoller(z4pro, cfg.z4pro.pollMs),
    // 15s：重启期间 child-exited → starting → healthy 变得很快，慢了卡片会显示旧
    // child pid，读起来像"按钮没生效"。
    startPoller(hostRestart, 15_000),
    startPoller(healthPanel, 60_000),
  ]

  // ── 磁盘告警（独立于看板 idle 门控：看板未打开也持续检查，主动推飞书） ──
  // 2026-10-22 方案 A：判据从「capacity% ≥ 阈值」换成「两个缓冲是否见底」，并且与看板读
  // **同一个** readDiskSnapshot()（30s 内同一份）——告警与卡片不可能再给出不同的事实。
  // 为什么不用百分比：APFS 上 df 的 capacity 分母含 TM 快照钉住的块，会随保留策略漂移
  // （同一时刻 93% 与 81.4% 都真），拿它当阈值就会周期性误报（同句 10 天发 54 次）。
  // 状态：{ lastAlertAt, lastLevelRank, lastAvailBytes }；冷却期内同级不重推，
  // 等级升高或硬可用又少 5 GiB 时跨档推送（decideAlert 纯函数，带单测）。
  const diskAlertState = { lastAlertAt: 0, lastLevelRank: 0, lastAvailBytes: null }
  let diskWasAlerting = false

  // ── 磁盘趋势采样 ────────────────────────────────────────────────────────
  // 2026-10-22：样本从 {t, pct} 扩成 {t, pct, availBytes} —— 百分比会漂，真正可外推的是
  // 「硬可用还剩多少字节」；旧样本没有 availBytes 时退回 pp 口径（不丢已有历史）。
  // ⚠️ 只服务文案与 daysToFloor，**不**参与冷却判定（冷却属投递频率问题）。
  const DISK_SAMPLE_MAX_AGE_MS = 7 * 24 * 3600_000
  const DISK_SAMPLE_MIN_GAP_MS = 3600_000
  function readDiskSamples() {
    try {
      const arr = JSON.parse(readFileSync(DISK_SAMPLE_FILE, 'utf8'))
      return Array.isArray(arr)
        ? arr.filter((x) => x && Number.isFinite(x.t) && (Number.isFinite(x.pct) || Number.isFinite(x.availBytes)))
        : []
    } catch { return [] }
  }
  function recordDiskSample(snap, now) {
    const kept = readDiskSamples().filter((x) => x.t >= now - DISK_SAMPLE_MAX_AGE_MS)
    const last = kept[kept.length - 1]
    if (!last || now - last.t >= DISK_SAMPLE_MIN_GAP_MS) {
      kept.push({ t: now, pct: snap.effectiveUsedPct ?? null, availBytes: snap.availableBytes ?? null })
    }
    try {
      mkdirSync(DEFAULTS_DIR, { recursive: true })
      const tmp = `${DISK_SAMPLE_FILE}.tmp`
      writeFileSync(tmp, `${JSON.stringify(kept.slice(-200))}\n`, 'utf8')
      renameSync(tmp, DISK_SAMPLE_FILE)
    } catch { /* 采样尽力而为：写不进去就不写趋势行，绝不影响告警本身 */ }
    return kept
  }
  /** ~24 小时前的百分比采样点（容忍 18–30h）——probe 不可用、拿不到字节时的降级趋势。 */
  function diskTrendFromPct(samples, pct, now) {
    if (!Number.isFinite(pct)) return null
    let best = null
    for (const s of samples) {
      if (!s || !Number.isFinite(s.t) || !Number.isFinite(s.pct)) continue
      const h = (now - s.t) / 3600_000
      if (h < 18 || h > 30) continue
      if (!best || Math.abs(h - 24) < Math.abs(best.h - 24)) best = { h, pct: s.pct }
    }
    if (!best) return null
    return { hours: Math.round(best.h), refPct: best.pct, delta: pct - best.pct }
  }
  async function checkDiskAlert() {
    if (!cfg.macos.enabled) return
    const floors = {
      hardFreeGb: cfg.macos.diskAlertHardFreeGb,
      purgeableFloorGb: cfg.macos.diskAlertPurgeableFloorGb,
      hardFreeGuardGb: cfg.macos.diskAlertHardFreeGuardGb,
      // 废弃项：只在被显式配置（>0）时生效，且以 hardUsedPct 判，不看含可清除的 capacity
      pctCeiling: cfg.macos.diskAlertPct > 0 ? cfg.macos.diskAlertPct : null,
      cooldownMs: cfg.macos.diskAlertCooldownMs,
    }
    const snap = await readDiskSnapshot()
    if (!snap || snap.availableBytes == null) return
    const now = Date.now()
    // 每次都采样（函数内保证每小时最多一个）——否则「24 小时前的采样」只在告警频繁时
    // 才存在，趋势行会长期退化成「采样不足 24 小时」，等于没加。
    const samples = recordDiskSample(snap, now)
    const hardFloorBytes = floors.hardFreeGb * GIB_BYTES
    const trend = diskTrendFromFree(samples, snap.availableBytes, now, hardFloorBytes)
    const judgement = judgeDiskAlert({ snap, cfg: floors, trend, now })
    const decision = decideAlert(diskAlertState, judgement, snap, floors, now)
    Object.assign(diskAlertState, decision.next)

    if (!decision.emit) {
      // 恢复时留一行日志（否则"从没响过"与"响过又好了"在日志里长得一样）
      if (judgement.level === 'ok' && diskWasAlerting) ctx.logger.info?.(`[dsh-dashboards] 磁盘告警恢复: 硬可用 ${formatGiB(snap.availableBytes)}`)
      diskWasAlerting = judgement.level === 'warn' || judgement.level === 'critical'
      return
    }
    diskWasAlerting = true
    const pctTrend = trend ? null : diskTrendFromPct(samples, snap.effectiveUsedPct, now)
    const text = formatDiskAlert({ snap, judgement, trend, pctTrend }).join('\n')
    // P0-6：推送走飞书 webhook（本插件唯一的「往外部发内容」路径），单独可关。
    // 关闭时仍记状态（冷却照走），只跳过推送本身。
    if (egressEnabled(cfg, 'diskAlert')) {
      execFile('bash', [join(HOME, 'scripts/feishu-push.sh'), text], { timeout: 20000 }, (err) => {
        if (err) ctx.logger.warn?.(`[dsh-dashboards] 磁盘告警推送失败: ${err.message}`)
      })
    } else {
      ctx.logger.info?.(`[dsh-dashboards] 磁盘告警推送已关闭（Config.egress.diskAlert=false），跳过: ${judgement.reasons.join(',')}`)
    }
    ctx.logger.info?.(`[dsh-dashboards] 磁盘告警: level=${judgement.level} reasons=${judgement.reasons.join(',')} hard=${formatGiB(snap.availableBytes)} purge=${formatGiB(snap.purgeableBytes)} source=${snap.source}${snap.degraded ? ` degraded=${snap.reasons.join('|')}` : ''}`)
  }
  const diskAlertTimer = setInterval(() => { void checkDiskAlert() }, cfg.macos.diskAlertCheckMs)
  diskAlertTimer.unref?.()
  timers.push(diskAlertTimer)

  // /plugins/<id>/status 统一约定（2026-08-23）：内部状态只读折叠（exact 独立路由）
  const dashStatus = () => {
    const s = (p) => {
      const snap = p.snapshot()
      // stats（2026-09-01 轮询基座观测）：刷新次数/成败/最近耗时/最近错误/连续失败
      const stats = p.stats?.() ?? null
      // P0-5：把「数据时间」与「尝试时间」分开暴露，并显式给出 stale——
      // 失败后数据仍在但已过期，运维面必须一眼看出来（而不是靠 ts 猜）。
      return {
        ts: snap.ts,
        attemptedAt: snap.attemptedAt ?? null,
        stale: !!snap.stale,
        error: snap.error ?? null,
        hasData: snap.data !== null,
        stats,
      }
    }
    return {
      ts: new Date().toISOString(),
      // P0-4 观测：脏数据丢弃计数（全 0 = 采集链路干净）
      sanity: { ...sanityDropped },
      // P0-6 观测：出网清单与开关状态（哪些外呼被关掉了）
      egress: { disabled: egressInventory(cfg).filter((f) => !f.enabled).map((f) => f.id), total: egressInventory(cfg).length },
      backends: {
        los: { usage: s(losUsage), trends: s(losTrends), metrics: s(losMetrics), nodes: s(losNodes), tasks: s(losTasks) },
        macos: { ...s(macos), enabled: cfg.macos.enabled },
        probe: s(probe),
        glances: { enabled: cfg.glances.enabled, ...s(glances) },
        kuma: { enabled: cfg.kuma.enabled, ...s(kuma) },
        feed: s(feedDigests),
        surgeRep: s(surgeRep),
        packyProbe: s(packyProbe),
        dsh: { usage: s(dshUsage), reconcile: s(usageReconcile) },
      },
      widgets: loadEffectiveWidgets().length,
      // P1 注册 seam：注册了哪些卡、拒绝了哪些（拒绝原因永远可见，不静默）
      registry: widgetRegistry.status(),
    }
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-dashboards/status',
    handler: (_req, res) => {
      const status = dashStatus()
      const backends = status.backends ?? {}
      const healthy = (b) => (b && b.error === null && b.hasData) ? 1 : 0
      // 最近一次失败（2026-10-08）：原实现 lastError 硬编码 null ⇒ 间歇性故障在
      // 状态端点上只剩 failCount，成功一次后根因彻底消失（dsh-usage 7 连败就是这么
      // 变得不可回溯的）。改用轮询基座的失败考古字段（成功不清空）。
      const failures = []
      const walk = (v) => {
        if (Array.isArray(v)) { v.forEach(walk); return }
        if (!v || typeof v !== 'object') return
        for (const [k, x] of Object.entries(v)) {
          if (k === 'stats' && x && typeof x === 'object') {
            const err = x.lastFailError ?? x.recentFailures?.[0]?.error
            if (err) failures.push({ backend: x.id, at: x.lastFailAt ?? x.recentFailures?.[0]?.at ?? null, error: err, failCount: x.failCount, consecutiveFails: x.consecutiveFails })
          } else walk(x)
        }
      }
      walk(backends)
      failures.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
      sendJson(res, 200, {
        ok: true,
        plugin: 'dsh-dashboards',
        version: readPluginVersion(),
        counts: {
          widgets: status.widgets ?? 0,
          backendsOk: healthy(backends.probe) + healthy(backends.macos) + healthy(backends.los?.usage),
        },
        lastError: failures[0]?.error ?? null,
        detail: { backends, widgets: status.widgets ?? 0, recentFailures: failures.slice(0, 5), registry: status.registry ?? null },
      })
    },
  }), 'dsh-dashboards: route /plugins/dsh-dashboards/status')

  // GUI（mirror）上的“重启宿主”按钮：卡片数据来自 web 宿主，动作也必须打到同一个宿主。
  // 客户端改调这里；primary 再转发给 cfg.hostUrl。exact 路由优先于 /dashboards prefix
  // （webserver 先查 exact 表），因此不会被 prefix 吞掉；mirror 由 prefix 原样反代到 primary。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dashboards/host-restart/request',
    handler: async (req, res) => {
      touchActivity()
      if ((req.method ?? 'GET') !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      const { buf, tooLarge } = await readRawBodyLimited(req, 4096)
      if (tooLarge) { sendJson(res, 413, { ok: false, error: '请求体超过 4KB' }); return }
      if (req.headers['x-dsh-host-restart'] !== '1') {
        sendJson(res, 403, { ok: false, code: 'missing-marker', reason: 'send the x-dsh-host-restart: 1 header (cross-site pages cannot)' })
        return
      }
      const target = `${String(cfg.hostUrl).replace(/\/+$/, '')}/host-restart/request`
      try {
        const upstream = await fetch(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-host-restart': '1' },
          body: buf,
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        })
        const text = await upstream.text()
        res.writeHead(upstream.status, {
          'Content-Type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(text)
      } catch (e) {
        sendJson(res, 502, { ok: false, error: '宿主重启能力不可达', detail: String(e?.message ?? e) })
      }
    },
  }), 'dsh-dashboards: route POST /dashboards/host-restart/request')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dashboards',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'
      const path = url.pathname
      // 任何 /dashboards 请求 = 活动信号（活动门控据此续命后台轮询）
      touchActivity()
      try {
        // 聚合快照：一次请求返回全部 widget 的配置+数据（client 单 ticker 15s 拉一次，往返 7→1）
        // 2026-09-01 per-widget deadline：单个后端再慢（get 的 freshWaitCapMs 兜底之外）
        // 也不拖全量——超时回该 poller 当前快照并标记 deadlineExceeded（数据可能旧）。
        if (method === 'GET' && path === '/dashboards/snapshot') {
          const widgets = loadEffectiveWidgets()
          const boundedGet = async (p) => {
            const snap = await Promise.race([
              p.get(),
              sleep(SNAPSHOT_WIDGET_DEADLINE_MS).then(() => ({ ...p.snapshot(), deadlineExceeded: true })),
            ])
            return snap
          }
          const items = await Promise.all(widgets.map(async (w) => {
            const p = pollerByEndpoint[w.endpoint] ?? registeredPollerFor(w.endpoint)
            if (!p) {
              return { id: w.id, type: w.type, endpoint: w.endpoint, title: w.title, refreshMs: w.refreshMs, snap: { ts: null, data: null, error: `未知 endpoint ${w.endpoint}` } }
            }
            const snap = await boundedGet(p)
            return { id: w.id, type: w.type, endpoint: w.endpoint, title: w.title, refreshMs: w.refreshMs, snap }
          }))
          // 条件请求：数据身份没变就 304，不重复传 100KB+（client 保留当前 widgets）。
          const etag = snapshotEtag(items)
          const inm = String(req.headers['if-none-match'] ?? '').trim()
          if (inm && inm === etag) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' })
            res.end()
            return
          }
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache',
            ETag: etag,
          })
          res.end(JSON.stringify({ ts: new Date().toISOString(), widgets: items }))
          return
        }
        if (method === 'GET' && path === '/dashboards/status') {
          sendJson(res, 200, dashStatus())
          return
        }
        // P1 注册清单（只读）：谁注册了什么、被拒了什么。
        if (method === 'GET' && path === '/dashboards/registry') {
          sendJson(res, 200, {
            ts: new Date().toISOString(),
            ...widgetRegistry.status(),
            widgets: widgetRegistry.listWidgets(),
          })
          return
        }
        if (method === 'GET' && path === '/dashboards/los/usage') { sendJson(res, 200, await losUsage.get()); return }
        if (method === 'GET' && path === '/dashboards/los/trends') { sendJson(res, 200, await losTrends.get()); return }
        if (method === 'GET' && path === '/dashboards/los/metrics') { sendJson(res, 200, await losMetrics.get()); return }
        if (method === 'GET' && path === '/dashboards/los/nodes') { sendJson(res, 200, await losNodes.get()); return }
        if (method === 'GET' && path === '/dashboards/los/tasks') { sendJson(res, 200, await losTasks.get()); return }
        if (method === 'GET' && path === '/dashboards/xproj/sessions') { sendJson(res, 200, await xprojSessions.get()); return }
        if (method === 'GET' && path === '/dashboards/xproj/pain') { sendJson(res, 200, await xprojPain.get()); return }
        if (method === 'GET' && path === '/dashboards/net/summary') { sendJson(res, 200, await netSummary.get()); return }
        if (method === 'GET' && path === '/dashboards/gate/reasons') { sendJson(res, 200, await gateReasons.get()); return }
        if (method === 'GET' && path === '/dashboards/superagent') { sendJson(res, 200, await superagent.get()); return }
        if (method === 'GET' && path === '/dashboards/scheduler') { sendJson(res, 200, await schedulerSurfaces.get()); return }
        if (method === 'GET' && path === '/dashboards/inventory/hardware') { sendJson(res, 200, await inventoryHardware.get()); return }
        if (method === 'GET' && path === '/dashboards/inventory/services') { sendJson(res, 200, await inventoryServices.get()); return }
        if (method === 'GET' && path === '/dashboards/inventory/agents') { sendJson(res, 200, await inventoryAgents.get()); return }
        if (method === 'GET' && path === '/dashboards/inventory/alerts') { sendJson(res, 200, await inventoryAlerts.get()); return }
        if (method === 'GET' && path === '/dashboards/inventory/history') { sendJson(res, 200, await inventoryHistory.get()); return }
        if (method === 'GET' && path === '/dashboards/net/trend') { sendJson(res, 200, await netTrend.get()); return }
        if (method === 'GET' && path === '/dashboards/fleet') { sendJson(res, 200, await fleetAdapter.get()); return }
        if (method === 'GET' && path === '/dashboards/fleet/alerts') { sendJson(res, 200, { v: SNAPSHOT_VERSION, ts: isoNow(), data: collectFleetAlerts() }); return }
        if (method === 'GET' && path === '/dashboards/macos') { const s = await macos.get(); if (cfg.macos.enabled && !s.data) await macos.refresh(); sendJson(res, 200, s); return }
        if (method === 'GET' && path === '/dashboards/macos/history') {
          // 统一走 historyPoller（含 gap 填充 + sampleMs/window 元信息，与 snapshot 聚合同构）
          sendJson(res, 200, await historyPoller.get(url.searchParams))
          return
        }
        if (method === 'GET' && path === '/dashboards/macos/insights') {
          sendJson(res, 200, await insightsPoller.get())
          return
        }
        if (method === 'GET' && path === '/dashboards/probe') { sendJson(res, 200, await probe.get()); return }
        if (method === 'GET' && path === '/dashboards/probe-targets') {
          const store = loadProbeStore()
          const targets = loadProbeTargets(cfg)
          const source = store.exists
            ? 'store'
            : (Array.isArray(cfg.probe?.targets) && cfg.probe.targets.length ? 'config' : 'default')
          sendJson(res, 200, { ts: new Date().toISOString(), targets, source, revision: store.revision })
          return
        }
        if (method === 'PUT' && path === '/dashboards/probe-targets') {
          const { body, tooLarge } = await readJsonBodyLimited(req, PROBE_TARGETS_BODY_LIMIT)
          if (tooLarge) { sendJson(res, 413, { ok: false, error: '请求体过大（上限 64 KB）' }); return }
          // revision 可选：带上即启用『乐观并发』（不匹配回 409 + 当前值），
          // 不带保持旧的最后写入者获胜语义（老客户端不受影响）。
          const saved = saveProbeTargets(body.targets, body.revision)
          if (saved.conflict) {
            sendJson(res, 409, { ok: false, error: 'revision 冲突（store 已被其他写者更新）', revision: saved.revision, currentRevision: saved.currentRevision, targets: saved.targets })
            return
          }
          if (!saved.ok) {
            sendJson(res, 500, { ok: false, error: saved.error ?? '写入失败', revision: saved.revision })
            return
          }
          await probe.refresh()
          sendJson(res, 200, { ok: true, targets: saved.targets, revision: saved.revision, reset: !!saved.reset, snap: probe.snapshot() })
          return
        }
        if (method === 'GET' && path === '/dashboards/glances') { sendJson(res, 200, await glances.get()); return }
        if (method === 'GET' && path === '/dashboards/kuma') { sendJson(res, 200, await kuma.get()); return }
        if (method === 'GET' && path === '/dashboards/feed/digests') { sendJson(res, 200, await feedDigests.get()); return }
        if (method === 'GET' && path === '/dashboards/surge/ai-reputation') { sendJson(res, 200, await surgeRep.get()); return }
        if (method === 'GET' && path === '/dashboards/surge/packy') { sendJson(res, 200, await packyProbe.get()); return }
        if (method === 'GET' && path === '/dashboards/ai-quota') { sendJson(res, 200, await aiQuota.get()); return }
        if (method === 'GET' && path === '/dashboards/dsh/usage') { sendJson(res, 200, await dshUsage.get()); return }
        if (method === 'GET' && path === '/dashboards/usage/reconcile') { sendJson(res, 200, await usageReconcile.get()); return }
        if (method === 'GET' && path === '/dashboards/z4pro') { sendJson(res, 200, await z4pro.get()); return }
        if (method === 'GET' && path === '/dashboards/host-restart') { sendJson(res, 200, await hostRestart.get()); return }
        if (method === 'GET' && path === '/dashboards/health') { sendJson(res, 200, await healthPanel.get()); return }
        if (method === 'GET' && path === '/dashboards/widgets') {
          const store = loadWidgetStore()
          sendJson(res, 200, {
            ts: new Date().toISOString(),
            widgets: loadEffectiveWidgets(),
            revision: store.revision,
            source: store.exists ? 'store' : 'default',
            registered: widgetRegistry.status().count,
          })
          return
        }
        if (method === 'PUT' && path === '/dashboards/widgets') {
          const { body, tooLarge } = await readJsonBodyLimited(req, WIDGETS_BODY_LIMIT)
          if (tooLarge) { sendJson(res, 413, { ok: false, error: '请求体过大（上限 256 KB）' }); return }
          const widgets = Array.isArray(body.widgets) ? body.widgets : (Array.isArray(body) ? body : [])
          const extraEndpoints = new Set(widgetRegistry.listWidgets().map((w) => w.endpoint))
          const saved = saveWidgets(widgets, body.revision, extraEndpoints, widgetRegistry.listWidgets())
          if (saved.conflict) {
            sendJson(res, 409, { ok: false, error: 'revision 冲突（widget 配置已被其他写者更新）', revision: saved.revision, currentRevision: saved.currentRevision, widgets: saved.widgets })
            return
          }
          if (!saved.ok) {
            sendJson(res, 500, { ok: false, error: saved.error ?? '写入失败', revision: saved.revision })
            return
          }
          sendJson(res, 200, { ok: true, widgets: saved.widgets, revision: saved.revision })
          return
        }
        // 出网清单（P0-6）：有哪些外呼、去哪、为什么、用什么凭据、当前是否开启
        if (method === 'GET' && path === '/dashboards/egress') {
          sendJson(res, 200, { ts: new Date().toISOString(), features: egressInventory(cfg) })
          return
        }
        sendJson(res, 404, { error: 'not found', path })
      } catch (e) {
        sendJson(res, 500, { error: String(e) })
      }
    },
  }), 'dsh-dashboards: route /dashboards')

  ctx.on('dispose', () => {
    for (const t of timers) clearInterval(t)
    clearInterval(macosTimer)
    // P1：注册卡动态 poller 的 timer 不在 timers 数组里，单独收
    for (const rec of registeredPollers.values()) clearInterval(rec.timer)
    registeredPollers.clear()
  })

  ctx.logger.info(`[dsh-dashboards] API mounted at /dashboards (los=${cfg.losUrl} macos=${cfg.macos.enabled} kuma=${cfg.kuma.enabled} glances=${cfg.glances.enabled})`)
}
