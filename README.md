# dsh-dashboards

DSH 看板插件：**应用级面板**（中心列 `main` 里的一块，侧栏有一行「看板」，侧栏折叠时贴着侧栏的 dock 按钮也能进），按 widget 配置展示：

- **los 第一方**：LLM 用量/成本（`/usage/summary`）、provider 延迟趋势（`/metrics/trends`）、任务统计（`/metrics` Prometheus）、**执行节点矩阵**（`/nodes`，含 load/mem 快照与心跳）
- **macOS 原生探针**（零安装）：loadavg / 内存（vm_stat，含可回收缓存口径）/ CPU（iostat）/ 磁盘（df）/ 网络速率（netstat 差分）/ 进程数，内存滚动 120 点短趋势
- **服务探活**：本机关键服务 HTTP/TCP（目标列表可经 `/dashboards/probe-targets` 编辑）
- **Uptime Kuma**（可选，默认关）：配置 `kuma.url` + `kuma.token` 即启用（REST v1 `/api/v1/monitors`）
- **Glances**（可选，默认关）：`brew install glances && glances -w` 后配置 `glances.url`
- **feed 采集摘要**：读 `~/.dsh/scheduler-reports/feed-digest-*.md`（scheduler job「多平台 feed 采集摘要」落盘）最新 5 份，卡片内点击展开正文

## 独立测试

在干净检出中使用 Node.js 22 和 Python 3。`index.mjs` 在加载时就构建配置 schema，因此即使不启动 DSH，也需要安装宿主提供的 `@deepseek-ai/schemastery`。下列命令仅用于独立测试目录，不要在已链接宿主依赖的插件目录运行安装命令。

```sh
npm install --no-save --ignore-scripts --legacy-peer-deps @deepseek-ai/schemastery@3.19.0
DSH_HOST_MODULES="$PWD" npm test
```

`DSH_HOST_MODULES` 指向含 `node_modules` 的目录，让入口和镜像测试用真实 schema 库及模拟路由运行。轮询测试使用受控时钟检查等待上限和采集超时，不依赖宿主进程维持事件循环。

## 架构

- **host 半包**（`index.mjs`）：`ctx.webServer` 挂 `/dashboards/*` 同源聚合 API；每后端独立轮询缓存（single-flight）；los 双 token 解析链（Bearer 用量 + `x-los-operator-token` 节点，均不写明文，从环境/credentials/losEnvFile 读取）；widget 配置存 `~/.dsh/storages/dsh-dashboards/widgets.json`（PUT 校验 endpoint 白名单防注入）。
- **client 半包**（`src/client/`）：注册三处座位 —— `main`（key=`dashboard`，面板本体）、`sidebar.panellist`（侧栏一行，order=5）、`shell.leading.actions`（侧栏折叠时的入口）；locale NS `dashboard` zh/en。样式只用 `--dsw-alias-*` 白名单令牌。

## 布局契约（2026-11-19 改版）

面板从 `conversation.view` 搬到 `main` 之后，**滚动由面板自己负责**：中心列 `.centerCol` 是
「定高 + `overflow: hidden`」的 flex 列，只裁切不滚动（会话标签里能滚是因为会话壳自带滚动容器）。
所以 `.root` 必须写 `height: 100%; min-height: 0; overflow-y: auto`，否则超出一屏的内容既看不见也
滚不动，而且**不会报错**（实测：内容 2845px / 可见 900px，滚轮前后 `scrollTop` 恒 0）。

信息结构（改这些等于改"人先看到什么"，所以都在 lib/ 里带 test）：

| 层 | 实现 | 判据 |
| --- | --- | --- |
| 顶部状态条 | `lib/summary.mjs` 的 `buildStrip()`：宿主 / 服务 / 调度 / 磁盘 / 网络，各一个词 + 一个数 + 一个状态点 | 缺数据渲染 `—` + 灰点（V2：读不到 ≠ 是 0）；时长渲染成词（V1）；负时长夹到 0 |
| 分段 | `lib/groups.mjs` 的 `groupWidgets()`：①现在有没有事 ②机队与网络 ③软件与 Agent ④用量与花费 ⑤本机资源 ⑥跨项目与外部输入 | **新加内置卡必须在这里登记**；未登记的按类型兜底，绝不丢卡；段内保持 store 顺序 |
| 段展开态 | 首屏只展开第一段，其余收起；展开集合存 localStorage `dsh-dashboards:open-groups:v1` | 刷新后保持；编辑模式强制全展开（否则收起的段里点不到 ✕） |
| 长卡折叠 | 正文 > 240px 出「展开」，底部有渐隐遮罩表示"还有下文" | 展开是本次阅读的临时动作，不写回 store |
| 宽表跨列 | `matrix` / `surge` / `usage` / `table` 卡在段宽 ≥700px 时占两列（容器查询） | 不支持容器查询时退化成单列，不会溢出 |

为什么不用 CSS 多列（原实现）：多列是**竖着填满再换列**，配置里第 9 张卡可能出现在第 2 张卡
左边；换成 grid 后阅读顺序是左上→右上→下一行。代价是行高按该行最高卡对齐，所以长卡必须折叠，
否则一屏被 651/740px 的高卡撑出大片空白。

## 图表口径（2026-12-29）

- 机队 24h 趋势的 CPU / 内存 / 磁盘共用固定 **0–100%** 纵轴（`Sparkline` 的 `domain`），图例用实线 / 虚线 / 点线补充颜色；只影响 `fleetTrend`，延迟和负载等其他 sparkline 继续自动量纲。
- 所有 sparkline 的 `null` 都保留原始时间槽并断段，不压缩横轴；孤立点单独画点，末桶缺测时图例标「末点 —」。
- 系列身份色只在 `DashboardView.module.css` 的 `--dash-series-1..3` 映射宿主的 `--dsw-alias-chart-messages / tools / system`，不借用 `state-*` 状态色。由于 `chart-system` 对比度偏低，线型是必需的冗余编码。
- 纯几何在 `lib/sparkline.mjs`，回归在 `test/sparkline.test.mjs`。

## API

```
GET /dashboards/status        后端健康 + widget 数（含 sanity 丢弃计数 / egress 关停项 / 各后端 stale）
GET /dashboards/los/usage      GET /dashboards/los/trends   GET /dashboards/los/metrics
GET /dashboards/los/nodes      GET /dashboards/macos        GET /dashboards/macos/history
GET /dashboards/probe          GET /dashboards/glances      GET /dashboards/kuma
GET /dashboards/inventory/hardware   三台设备/机型/OS/运行时长/内存/磁盘 + 实时心跳（type=table）
GET /dashboards/inventory/services   三台 services + 每台 summary.services（type=table）
GET /dashboards/inventory/agents     7×3 Agent 版本/授权矩阵 + DSH 插件表 + 计数（type=table）
GET /dashboards/inventory/alerts     alerts.jsonl 最近 30 条状态变化（只读；不重算阈值）
GET /dashboards/inventory/history    三台 24h 趋势（10min 桶 × 145 点，只读 samples，type=fleetTrend）
GET /dashboards/host-restart         宿主状态（同源回环读 dsh-web-host-restart）
POST /dashboards/host-restart/request 重启请求（转发到 hostUrl；必须带 x-dsh-host-restart: 1，body ≤4KB）
GET /dashboards/registry     第三方注册卡只读清单 + 拒绝原因（P1 seam）
GET /dashboards/feed/digests  feed 采集摘要报告（scheduler-reports/feed-digest-*.md）
GET /dashboards/egress        出网清单（每项外呼的目标/用途/凭据 + 当前开关）
GET/PUT /dashboards/widgets   widget 配置（PUT 带 {widgets:[…], revision?}；revision 不匹配回 409）
GET/PUT /dashboards/probe-targets  服务探活目标（PUT 带 {targets:[…], revision?}；空数组=重置回默认；revision 不匹配回 409）
```

> `/dashboards/snapshot` 支持条件请求（2026-12-10）：ETag 只由**卡片配置 + 各 poller 的 `dataTs` +
> error/stale/deadline 标记**计算，外层 `ts` 与 `ageSec` 这类派生字段不参与；客户端带
> `If-None-Match`，命中回 304 并保留当前 widgets。
>
> ⚠️ 这是 **best-effort，不是带宽优化**：poller 错峰刷新，15s 看板负载下实测 **12/12 都是 200（0×304）**；
> 只有“刚刷新完立刻再请求”的静默窗口才会 304。真要把传输降下来，得做 **per-widget 增量**（客户端带
> `id→rev`，宿主只回变化的卡），不是全局 ETag。（`fleet-hosts` 的 `dataTs` 用最新心跳样本时间，不用读取时间。）

> ⚠️ `PUT /dashboards/probe-targets {targets:[]}` 是**破坏性**语义（删 store）。2026-10-12
> 该端点被当成"探鉴权面"的空请求打过一次，整张探针表当场消失且无副本可恢复。现在删除前
> 会先落 `probe-targets.json.bak-<yyyymmdd-HHMMSS>`（与 `widgets.json.bak-*` 同惯例）。
> 判"某个插件路由是否免鉴权"请用 GET/OPTIONS，**不要**用有副作用的 PUT。

> 写路由 body 上限（2026-12-10 评审）：`PUT /dashboards/widgets` **256 KB**、
> `PUT /dashboards/probe-targets` **64 KB**，超限回 **413** 且不落盘；
> mirror 反代 64 KB、host-restart 4 KB 是另外两道独立上限。

### 设备与软件看板（fleet-inventory，2026-12-09）

数据面**不在本插件**：dsfolder 的 `scripts/fleet-probe/` 在三台机各自 300s 产出
`latest.json`，M1 的 `fleet-collect.sh` 汇总到 `~/.dsh/storages/dashboards/<host>/inventory/latest.json`。
主机清单读 `~/.dsh/storages/dashboards/hosts.json`（缺/坏时回落 `Echers-Mbp` / `m3` / `win`）；
**加第四台只改登记表 + 在第四台装采集器，本插件不改代码**。本插件只读这份文件，**不 SSH、不采集、不重算 coverage**。

**两个 `tables` 形状，别混用**：

| 位置 | 形状 |
|---|---|
| 采集层 `latest.json`（dsfolder 契约） | `tables` 是**对象**：`{system:[…], agents:[…], …}`，`v` 仍为 `1`（有意变体，见采集仓 README） |
| 本插件三个端点 `data.tables` | **数组**：`[{name,title,columns:[{key,label,align?}],rows:[{…}]}]`，供通用 `TableCard` 渲染 |

**五态（都必须和"有数字"区分开）**：

| 状态 | 触发 | 呈现 |
|---|---|---|
| `ok` | 文件可读、`v===1`、`ok:true`、`capturedAt` ≤10 分钟 | 数字 |
| `stale` | 同上但 `capturedAt` >10 分钟 | 数字照显 + 黄点/「已过期」 |
| `missing` | 文件不存在（该主机从未交付） | 全 `—`，不写 0 |
| `bad-json` | 文件存在但解析失败 | 全 `—` + 红点 |
| `incompatible-v` | `v !== 1`（契约变了） | **不渲染任何数字** |
| `bad-shape` | v1 + ok:true 但缺 `tables/summary` | 全 `—` + 红点（采集端契约坏了） |
| `remote-not-ok` | 采集端自己写 `ok:false` | 该主机不出行（不沿用上次值） |

**五张卡**（`DEFAULT_WIDGETS_VERSION` 10 → 11 → 12 → 13，已有 store 会按声明位置补齐）：

| id | group | type | 端点 | 刷新 | 默认过滤 |
|---|---|---|---|---|---|
| `fleet-hardware` | fleet | table | `/dashboards/inventory/hardware` | 60s | —（三行：型号/OS/运行时长/内存/磁盘 + 实时 CPU/内存/磁盘/心跳/当前告警） |
| `fleet-services` | status | table | `/dashboards/inventory/services` | 60s | 只看 `key=true` 或 `status ∈ failed/inconclusive/killed`，以及 `reported` 且 `lastExitCode=2`（业务判决=判不了）；顶部显示每台 `summary.services`；可「显示全部」 |
| `fleet-alerts` | status | table | `/dashboards/inventory/alerts` | 60s | 最近 30 条 `alerts.jsonl` 状态变化（含采样中断） |
| `fleet-trend` | fleet | fleetTrend | `/dashboards/inventory/history` | 120s | 每台一条 CPU/内存/磁盘 24h 曲线（null 断档不直连） |
| `agent-inventory` | software | table | `/dashboards/inventory/agents` | 120s | 插件表只看 `enabled`；7×3 Agent 矩阵与计数表恒显；可展开全部 |

`TableCard` 的单元格是 `string | number | boolean | null`，或 `{text, status, href}`（`status` 走 StateDot：
`done/warning/error/idle`）；缺值一律 `—`。`dshPlugins` 只透出 `name/version/enabled/source`，
**不渲染本机绝对路径**（采集层的 `spec` 字段在端点里被丢弃）。

**链接 cell（2026-12-10，`lib/link-cell.mjs` + `test/link-cell.test.mjs`）**：`{text, href}`
（`label` 可代替 `text`）渲染成 `<a target="_blank" rel="noopener noreferrer">`；href 只放行
**绝对 `http(s)`**，`javascript:`/`data:`/`mailto:`/`//host`/相对路径/带空白一律拒绝并回落为纯文本
（文字不隐藏）。判定是纯函数，第三方注册卡按同一份语义产出链接，不在前端手写第二套规则。

2026-12-10 起，服务状态按**作业自己登记的 `exitSemantics.okCodes`** 解释（采集端实现）：
登记过的非零是业务判决（`reported`），0 = `exited`；未登记的 `2` = `inconclusive`、负数 = `killed`，
未登记按 `[0]` 回落。`reported` 不混进 `exited`——否则 attention-scan 的“2=判不了”会被读成“已退出”。
`coverage`/`partial`/`errors[{table,kind}]` 透出到 cards：某张表没采到时表头写「未采集」，主机的
chips 上带 `packages✗` 与「N 条采集告警」；不再把「采不到」画成空表或 0。

`fleet-services` 另有「上次运行 / 次数」两列（2026-12-10 P1）：Windows 用计划任务的
`LastRunTime/NextRunTime`，macOS 只有 `runs`（`launchctl print` 累计次数，没有时间），缺值一律 `—`。
没有时间的“失败”分不清 2 分钟前还是 20 天前（实测 win 的 `dsh_k3` 是 2026-08-16 的旧失败）。

设备告警这两个面都只**消费** `fleetAlertTimer` 的现成产物，不新建 threshold/timer：
- `fleet-hardware` 的「告警」列读每台 `alert-state.json` 的最后判定（状态文件 >10min ⇒ 判不了）；
- `fleet-alerts` 读 `alerts.jsonl` 最近 30 条变化（缺文件 = 还没发生过告警，空表不是故障）。

`fleet-trend`（2026-12-10 P1）：读每台 `samples/YYYYMMDD.jsonl` 最近 24h，按 10min 平均成 145 点；
缺失桶用 `null`（曲线断开，不把两端直连），`kind:"resume"` 只占断档、不参与平均。每张卡三台分三段，
只读既有样本、不新增采集器。

### 调度面（2026-12-10 改版）

7 行：`dsh-scheduler` / `launchd 注册门禁` / `launchd 作业活性` / 原生 schedule / 未落地补丁 /
rust 门禁 / 治理案件。每行 `state ∈ ok|warn|error|unknown`；unknown 是灰点，**不是红**。

- 作业行按 `lastStatus=failed / consecutiveFailures>0 / state=paused` 判红，原因取
  `SCHEDULER-STATUS.json` 的 `automationJobs.red[]`（红榜 name 被截断时按前缀关联；对不上就不写原因）。
- launchd 两行读 daily-obs（07:45）的 `SCHEDULER-STATUS.json`：**不再**用
  `registry.count === jobs.length` 自证；结论超过 30h 或时间戳非法/在未来 ⇒ 判不了。
- `merged_rc` 只接受整数 0/1/2：`null` 不得被 `Number()` 读成 0；2 = 判不了，认损只作用于 1。
- 夜间补丁的结论本身带 48h 新鲜度：作业停跑后「0 张未落地」不会永久绿。

### 刷新失败时保留数据（2026-12-10）

poller 失败会保留旧快照并置 `stale`。客户端不再整卡替换成一行 ⚠️：数据仍在时加一条黄条
（「数据已过期（上次成功 N 分钟前）」/「本次刷新超时」/「采集失败：…」），只有**从未拿到数据**
才整卡故障。文案与判定在 `lib/banner.mjs`（`test/banner.test.mjs`）。

### 服务探活（2026-12-10）

- 整轮共享 9s 绝对预算，单目标 3s；**传输失败重试一次**（250ms 后），4xx/5xx 是服务自己的答复、不重试。
- **连续两轮失败才 `confirmed`**：顶部状态条先黄“疑似，等下一轮确认”，确认后才红；`probe` 卡片的详情
  也标“疑似（等下一轮确认）”。依据：2026-12-10 实测宿主 load 68 时一次 4.5s 卡顿把 dsh-web/los-gateway
  同时判成 unreachable，4 分钟后自愈——单次采样不足以判死。
- 目标解析链不变（UI store → `Config.probe.targets` → `DEFAULT_TARGETS`）；退役目标要及时从配置里删，
  否则会长期占一个红点（2026-12-10 删了本机 `kimi-bridge:10086` 的遗留项）。

### 注册 seam（P1，2026-12-09）

其它插件可以把自己的卡注册进看板，**不需要改本插件**、不需要 bump `DEFAULT_WIDGETS_VERSION`：

```js
// 在插件 apply 里（可选依赖：服务不在时子 fiber 挂起，不崩也不假装成功）
ctx.inject(['dashboards'], (c) => {
  const res = c.get('dashboards').registerWidget({
    plugin: 'dsh-lot2-metrics',
    id: 'lot2-metrics',              // 全局唯一、kebab-case，不得撞内置卡
    title: 'lot2 指标',
    group: 'software',               // status|fleet|software|cost|local|input
    type: 'table',                   // table|list|stat
    endpoint: '/plugins/dsh-lot2-metrics/dashboard',  // 必须同源 /plugins/<plugin>/
    refreshMs: 60000,                // 15s–900s
    order: 200,
    schemaVersion: 1,
  })
  if (!res.ok) ctx.logger.warn(res.error)  // 被拒原因也会进 /dashboards/status
  c.effect(() => () => res.dispose())      // 卸载/重载即撤卡
})
```

规则（实现见 `lib/registry.mjs`，逐条有 test）：

| 校验 | 拒绝示例 |
|---|---|
| `endpoint` 同源且以 `/plugins/<plugin>/` 开头 | `/dashboards/fleet`、`https://…`、带 `?query` |
| `id` 唯一且不与内置卡撞名 | 重复注册、`host-restart` |
| `type ∈ {table,list,stat}` | `chart` |
| `group ∈ GROUP_ORDER` | `unknown` |
| `refreshMs ∈ [15000, 900000]` | `5000`、`'soon'` |

- **合并顺序**：内置/用户 store → 注册卡。注册卡不写进 `DEFAULT_WIDGETS`；用户 store 里同 id 的条目优先，
  用户显式删掉的注册卡记进 `removedDefaults`，不会被下一次注册复活。
- **轮询**：每条被接受的注册生成一个动态 poller（单飞 + stale-while-revalidate），只取
  `cfg.hostUrl + endpoint` 的同源 JSON；被拒/撤卡的端点**不轮询**。插件卸载时 timer 一并清理。
- **可观测**：`GET /dashboards/status` 的 `registry: {count, rejected[]}` 暴露注册数与**每条拒绝原因**；
  `GET /dashboards/registry` 返回只读清单（含 endpoint/group/order）。
- **边界**：注册卡的数据契约由注册方拥有（本插件只呈现）；`/plugins/` 前缀同时防冒名与外链。

### 角色：`primary`（默认）与 `mirror`（2026-10-12）

第二个 DSH 宿主（例如 Electron 桌面档）想显示同一块看板时，把这一行配成 `mirror`：

```yaml
- id: dashboards
  config:
    role: mirror
    upstreamUrl: http://127.0.0.1:3080   # 常驻的 primary 宿主
```

mirror 实例**不建任何 poller/timer、不写任何文件、不发出任何外呼**，只把 `/dashboards/*`
（含 PUT 编辑）透明反代给 `upstreamUrl`，并额外提供
`GET /plugins/dsh-dashboards/status` 报告 `mode/upstream/counts.proxied/counts.failed`。

为什么需要这个开关：两个宿主共用同一个 `~/.dsh`，各自采集会

| 面 | 双 primary 的后果 |
|---|---|
| 13 路 poller | 重复外呼（idle 门控只挡"没开看板"的情形，两个 tab 同时开就双份） |
| `diskAlertTimer` | **不受 idle 门控** ⇒ 重复飞书告警（各自 6h 冷却，不共享） |
| `storages/dsh-dashboards/*` | `history*.jsonl` / `probe-targets.json` / `widgets.json` 是同一批文件且无跨进程锁 ⇒ 重复点 + "读全量→截断→原子重写"丢更新 |

判据（`test/mirror.test.mjs` 机械咬住）：mirror 期间 `setInterval` 调用数 **= 0**、
`DSH_HOME` 下**不产生 `storages/`**、注册路由恰好 2 条。

### 诚实性契约（2026-09-19，借鉴 Infomarchy 第一批加固）

报告：`dsfolder/INFOMARCHY-ANALYSIS-2026-09-19.md`。六项约定，改动此处代码时必须保持：

1. **截断必须显式上报**：列表/文本被 cap 时随响应给出 `available`/`totalChars` 与 `truncated`
   （feed 摘要、surge 事件、history 点数都遵守）；不允许静默 slice 后把截断值当总数。
2. **差分基线的样本时刻必须与字节数对应**（`lib/safety.mjs:publishNetSample`）：不允许把
   `Date.now()` 当采样时刻写进基线；dt 过小不出速率，过期发布直接拒绝。
3. **store 写入一律原子 + revision 守卫**（`writeJsonAtomic` / `saveEnvelopeReplace`）：
   tmp→rename（0600），PUT 带 `revision` 时做乐观并发（不匹配 409 + 回当前值）；
   新增任何"读-改-整表写"的 store 都必须走这两个原语。
4. **时间戳过合理性边界**（`plausibleTimestamp`：≥2000-01-01 且 ≤now+60s）：脏时间不得进入
   窗口切片、聚合桶或排序；丢弃计数走 `/dashboards/status` 的 `sanity`。
5. **失败不得伪装新鲜**：poller 快照 `ts`/`dataTs` 只在成功时推进，失败只推进 `attemptedAt`
   并置 `stale=true`；形状变更时递增 `SNAPSHOT_VERSION` 使旧缓存失效。
6. **出网清单化 + 逐项开关**：每一项外呼在 `lib/safety.mjs:EGRESS_FEATURES` 登记，并由
   `Config.egress.<id>=false` 单独关闭；拦断面放在最靠近 socket 的函数里（调用点判断只是省事）。
7. **GET 的唯一写副作用是 widgetsVersion 迁移**（`revision` 守卫、幂等；版本已最新时零写入）。
   这是刻意保留的一次性自愈，不另设迁移接口；除此之外 GET 必须只读。

```yaml
# 逐项关闭外呼（缺省全开；关闭只停外呼，不影响读本机文件的采集）
- id: dashboards
  config:
    egress:
      quotaApis: false   # zenmux/packy/deepseek/openrouter 余额 API
      diskAlert: false   # 飞书 webhook 推送
```

### 磁盘口径（2026-10-22，方案 A：一源 / 一模型 / 一消费者）

macOS 上「可用空间」有三个都真、含义不同的数（本机实测：硬可用 34.1 GiB、可清除 51.6 GiB、
有效可用 85.7 GiB）。三者相差 50 GiB，于是同一台机器上「iStat 说还有 91 GB」与「看板说 93% 已满」
长期并存，85% 水位阈值在含可清除口径下 10 天误报 54 次。现在的约定：

1. **一个量只有一个用途**：`availableBytes`（硬可用）只判「余量是否见底」；`purgeableBytes`
   只判「系统还有没有东西可回收」；`effectiveBytes`（= available + purgeable = NSURL important）
   只用于展示「已用 %」。**不并列展示三个「可用空间」数字**——并列会逼人做减法，等于再造
   一个第四种口径。卡片给的是**一条容量条的三段分解**（已用 / 可清除 / 空闲，和为总容量），
   再加**一个**可写数字，不是三个互相竞争的「剩余」。
2. **唯一读盘入口 `readDiskSnapshot()`**（`index.mjs`，30s 内复用同一份）：`collectMacos` 与
   `checkDiskAlert` 都读它，两者不可能给出不同的事实（此前它们各自跑一次 `df`）。
3. **数据源是 `tools/diskprobe.swift`**（NSURL 的 `volumeAvailableCapacityForImportantUsage`
   一对值，与 Finder / iStat 同源），首次运行编译到 `~/.dsh/storages/dsh-dashboards/bin/`
   （sha256 为缓存键，改源码自动重编）。**不用 `df` 当主源**（它没有 purgeable）；也**不用
   osascript**（JXA 的 `resourceValuesForKeys` 实测返回空字典）。
4. **降级只降不编**：拿不到 probe 时用 `df` 的硬可用，`purgeable`/`effective` 记 `null` 并渲染
   `—`，**绝不填 0**（0 会被读成"没有可清除空间"，把一个测量缺口伪装成坏消息）；
   probe 与 df 的硬可用相差超过 `max(3%, 1 GiB)` 时记 `degraded: ['df-mismatch']`。
5. **告警按「两个缓冲」判，不按百分比**：`diskAlertHardFreeGb`（缺省 15 GiB，低于即 critical）/
   `diskAlertPurgeableFloorGb`（2 GiB）配 `diskAlertHardFreeGuardGb`（30 GiB），外加 24h 趋势外推
   `daysToFloor ≤ 3`。`diskAlertPct` 保留但**默认 0=关闭**，显式配置时也只按 `hardUsedPct` 判。
6. 口径计算全在 `lib/disk.mjs`（纯函数、零依赖），单测 `test/disk.test.mjs` 锁住上述六条。
7. **看板卡片 `mbp-disk`（type=`disk`，2026-10-22 第二步）**：一条三段容量条 = 真正已用 /
   可清除 / 空闲（三段之和 == 总容量），左上角是「已用 %（含可清除）」，下面只给
   **一个**可写数字（不回收任何东西时能写多少），外加「可清除 N GiB · M 个本机 TM 快照
   （最近 HH:MM）」的来源归因。**刻意不把 `effectiveBytes` 也显示成一个"可用"值** ——
   卡片上出现两个「可用」正是这次要消掉的困惑源（读者会开始做减法）。
   状态点由 host 用**与告警同一个** `judgeDiskAlert` 算出（`disk.level`），客户端不另写阈值；
   所以「卡片绿灯、告警却发出去」这种自我矛盾在结构上不可能发生。
   快照计数来自 `tmutil listlocalsnapshots /`（用户态可读、300s 缓存、解析在
   `lib/disk.mjs::parseLocalSnapshots`），**只做归因、不参与判据**；取不到就渲染
   「快照来源未知」，不编数字。
   ⚠️ 新增内置卡片的完整契约 = `ALLOWED_ENDPOINTS` + `DEFAULT_WIDGETS` + `pollerByEndpoint`
   + 客户端 `type` 分派 + **`DEFAULT_WIDGETS_VERSION` 必须 +1**（store 一旦存在就完全取代
   内置列表，不 bump ⇒ 对已有安装静默不可见）。

8. **看板卡片 `host-restart`（type=`host`，2026-10-26，v5→v6）**：宿主自己的状态 + 一个
   「重启宿主」按钮（卡内两步确认）。三个事实——`turns` / `pending` / `daemon`——**只有一份
   实现**：`dsh-web-host-restart` 的 `/host-restart/status`，本卡的 host 采集器只是**同源回环
   读取**（15s）。在这里重算会让卡片的「在跑 1 个」与按钮真正的判断依据分叉，而这正是最
   不该不一致的地方。那个插件没装/被禁用 ⇒ 端点 404 ⇒ 卡片明确说「能力不可用 + 原因」，
   不用空数据伪装"一切正常"。拒绝理由按服务端 code 翻成本地文案并把原句放 `title`
   （`t()` 在本视图**不做变量插值**，占位符替换在 `translateCode` 里做）。

   确认态三按钮**竖排**（`hostConfirmActions`）：卡片只有 ~400px，"取消/确认重启/仍然重启"横排会
   挤出卡外，实测 Playwright 的点击被侧栏宽度手柄拦下——那是命中区被压出可视范围，不是测试问题。
   真机点击实测（2026-10-26 11:16）：确认文案正确 → `仍然重启` → 卡片显示"已受理" → 台账
   `result:accepted / forced:true / reason:"dashboards card"` → 新宿主 child 9050、`pending` 归 0。

   ⚠️ **合并语义在本版改了（v6）**：新内置项不再一律**追加**到末尾，而是插在**声明位置**
   （锚点 = 它前面最近一个"已存在"的内置项；否则插到下一个已存在内置项之前）。理由：用户
   装完找不到按钮，正是因为"声明在 0"的卡被追加到 21 张卡的末尾。用户自己摆在前面的自定义卡
   **不会被顶下去**（锚点规则保证），`removedDefaults` 仍然不复活。

```yaml
- id: dashboards
  config:
    macos:
      diskAlertHardFreeGb: 15      # 硬可用地板
      diskAlertPurgeableFloorGb: 2 # 可清除地板
      diskAlertHardFreeGuardGb: 30 # 可清除见底时的硬可用 guard
```



### AI 额度渠道（`/dashboards/ai-quota`，widget type=quota）

统一输出 `channels[]`（保留 legacy `zenmux`/`packy` 字段供对账卡消费）。数据源分三类：

1. **余额 API（官方直连，需 `~/.dsh/.credentials.yaml` 对应 key）**
   - ZenMux（`ZENMUX_MANAGEMENT_API_KEY`）：PAYG 余额 + 订阅 5h/7d/月 窗口
   - Packy（`PACKY_SYSTEM_TOKEN` + `PACKY_USER_ID`）：`quota÷500000=USD`；Cloudflare 防护，被拦自动节流
   - DeepSeek（`DEEPSEEK_API_KEY`）：GET api.deepseek.com/user/balance
   - OpenRouter（`OPENROUTER_API_KEY`）：GET /api/v1/auth/key（免费档无预存余额只显示用量）
2. **订阅窗口（quota-axi 本地采集内核，schema v5）**：codex/cursor/claude/kimi/grok/copilot
   - 安装：`cd dsh-dashboards && npm install --no-save quota-axi@0.1.29`（运行时 spawn 本插件 node_modules 内二进制）
   - 依赖官方 CLI/App 本机登录态（`~/.codex/auth.json`、`~/.grok/auth.json`、`~/.kimi-code/credentials/kimi-code.json`、Keychain 等）；未登录渠道显示 `auth` + 恢复命令
   - 子集：`Config.aiQuota.quotaAxiProviders`（cordis.patch.yml）或默认全六家
3. **站内/控制台型（kimi 会员、NVIDIA build 等）无公开 API**，不做自动采集

刷新节奏：`Config.aiQuota.pollMs`（默认 5min；活动门控 + single-flight，看板未开零采集）。终端汇总：`~/.dsh/scripts/quota-all.mjs`（`--json` 机器可读）。

> Grok 本地登录态自动续期：`Config.aiQuota.autoRefreshGrok`（默认开）——采集前发现 `~/.grok/auth.json` 的 key 距过期 <1h 时，用同文件 `refresh_token` 走 `auth.x.ai/oauth2/token` 换新并原子写回（Grok CLI 同款 OIDC 流程，token 不落日志）；无需重新登录。Kimi 的 token 由其官方 CLI 自行续期（若长闲置过期，跑一次 `kimi login` 即可）。

探针目标解析链：UI 编辑 store（`~/.dsh/storages/dsh-dashboards/probe-targets.json`，PUT 落盘）→ `Config.probe.targets`（cordis.patch.yml）→ `DEFAULT_TARGETS`（index.mjs）。看板 tab 右上角「编辑」可增删探针目标与移除 widget，保存即时生效（client bundle 需刷新页面加载）。

## 安装

```bash
# profile 依赖 + bundles + cordis.patch.yml（参考 dsh-health-panel 接线）
pnpm dsh --profile web --dump-config   # 验证 dashboards 行合并
# 重启 dsh web（manifest touch 触发 daemon AUTO-RELOAD）
```

## 开发

```bash
node --check index.mjs
DSH_SOURCE=/path/to/deepseek-harness node scripts/build.mjs   # client bundle（jsx automatic）
```

## 验证

- 插件树：`include:dashboards` fiberPhase=active
- `curl http://127.0.0.1:3080/dashboards/status`
- 侧栏点「看板」（或折叠侧栏后点 dock 按钮）查看面板；滚轮能滚到底、长卡有「展开」、段标题能点开/收起
