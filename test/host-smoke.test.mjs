/**
 * dsh-dashboards — host 入口冒烟测试（跨版本门禁）。
 *
 * 用**运行中 profile 的真实宿主库**（@deepseek-ai/schemastery）加载插件入口
 * index.mjs，用桩 ctx 驱动 apply()，再以假 req/res 走真实路由处理器。这样锁住：
 *   - 模块能加载（语法/导入/Config schema 构建）
 *   - 路由注册齐全（/dashboards 前缀 + /plugins/<id>/status）
 *   - P0 批次新增行为在**真实入口**上生效（truncated / revision / egress / sanity）
 *
 * 设计要点（沿用 dsh-undo harness-compat 先例）：
 *   - 依赖从 profile 解析（test/fixtures/resolve-host.mjs），不赌本机软链；
 *   - 解析不到宿主库 ⇒ skip 并打印原因，而不是假装通过（防空转）；
 *   - **DSH_HOME 指向临时目录**，绝不触碰用户真实 storages（写盘类用例必须隔离）。
 *
 * 运行：node --test test/host-smoke.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 宿主库探测链：显式 env → ~/.dsh/profiles（link 插件的公共层）→ web profile。 */
function findHostRoot() {
  const candidates = [
    process.env.DSH_HOST_MODULES,
    process.env.DSH_PROFILE_ROOT,
    join(homedir(), '.dsh', 'profiles'),
    join(homedir(), '.dsh', 'profiles', 'web'),
  ].filter(Boolean)
  for (const root of candidates) {
    if (existsSync(join(root, 'node_modules', '@deepseek-ai', 'schemastery'))) return root
  }
  return null
}

const HOST_ROOT = findHostRoot()

/**
 * 桩 webServer：复刻真实服务语义 —— 重复 (kind, path) 抛错、register 返回 disposer。
 * 真实实现见 harness packages/host/webserver/src/index.ts:163-171。
 * 不复制这条语义，「路由未随 fiber 回收 → config 重放撞 duplicate route」这类缺陷
 * 在门禁里就是隐形的（2026-10-05 dsh-scheduler 实证）。
 */
function makeWebServer() {
  const tables = { exact: new Map(), prefix: new Map() }
  const routes = []
  return {
    routes,
    register: (r) => {
      const table = r.kind === 'exact' ? tables.exact : tables.prefix
      if (table.has(r.path)) throw new Error(`webserver: duplicate ${r.kind} route "${r.path}"`)
      table.set(r.path, r)
      routes.push(r)
      return () => { table.delete(r.path) }
    },
    /** 当前仍注册的路由数 —— 「重放安全」的直接判据。 */
    get size() { return tables.exact.size + tables.prefix.size },
  }
}

/**
 * 桩 ctx：捕获路由与日志，提供 dispose 句柄。
 * `effect` 按真实 cordis 语义收集 disposer（vendor/cordis/src/fiber.ts:418），
 * dispose 时逆序执行；不这么做，注册泄漏就测不出来。
 */
function makeCtx(webServer = makeWebServer()) {
  const logs = []
  const effectDisposers = []
  const disposeHandlers = []
  const services = new Map()
  const ctx = {
    routes: webServer.routes,
    logs,
    webServer,
    logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)) },
    on: (event, fn) => { if (event === 'dispose') disposeHandlers.push(fn) },
    // P1 注册 seam：cordis 的 provide/get 最小语义（provide 返回 disposer，由 effect 收）
    provide: (name, value) => {
      if (services.has(name)) throw new Error(`service "${name}" already provided`)
      services.set(name, value)
      return () => services.delete(name)
    },
    get: (name) => services.get(name),
    effect: (fn) => {
      const result = fn?.()
      const dispose = typeof result === 'function' ? result : undefined
      if (dispose) effectDisposers.push(dispose)
      return dispose
    },
    dispose: () => {
      for (const d of effectDisposers.splice(0).reverse()) { try { d() } catch { /* ignore */ } }
      for (const h of disposeHandlers.splice(0).reverse()) { try { h() } catch { /* ignore */ } }
      services.clear()
    },
  }
  return ctx
}

function fakeRes() {
  const res = {
    statusCode: 0,
    body: '',
    writeHead(code) { res.statusCode = code },
    end(chunk) { res.body = chunk ?? '' },
  }
  return res
}

function fakeReq(url, method = 'GET', body) {
  const req = new EventEmitter()
  req.url = url
  req.method = method
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
  return req
}

/** 加载插件入口：DSH_HOME 必须先指向临时目录（index.mjs 顶层就把它算进路径常量）。 */
async function loadPlugin(dshHome) {
  process.env.DSH_HOME = dshHome
  process.env.DSH_HOST_MODULES = HOST_ROOT
  register(new URL('./fixtures/resolve-host.mjs', import.meta.url).href)
  const mod = await import(`../index.mjs?smoke=${Date.now()}`)
  // feed 摘要目录也指向临时目录，避免读到真实报告（只读，但保持隔离）
  return mod
}

const callRoute = async (route, url, method = 'GET', body) => {
  const res = fakeRes()
  await route.handler(fakeReq(url, method, body), res)
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null }
}

const findRoute = (routes, path) => routes.find((r) => r.path === path)

test('host 冒烟：真实宿主库加载入口 + 路由注册 + P0 行为', { skip: HOST_ROOT ? false : '未找到宿主 node_modules（profile 未安装 @deepseek-ai/schemastery），跳过而非假装通过' }, async context => {
  const requests = []
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([options.method, String(url)])
    return new Response(null, { status: 200 })
  })
  const dshHome = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-smoke-'))
  // 预置一份 feed 报告，验证 truncated 字段真的按真实条数上报
  mkdirSync(join(dshHome, 'scheduler-reports'), { recursive: true })
  writeFileSync(join(dshHome, 'scheduler-reports', 'feed-digest-20260919-0900.md'), '# 测试摘要\n正文一行\n')

  // P1-2：Packy 出口探测状态（形状与 surge-auto scripts/packy-probe.py 一致）。
  // 刻意让两个出口一个 ok 一个 403 —— 这个卡片存在的全部理由就是"403 不能算可达"。
  const packyState = join(dshHome, 'packy-probe-state.json')
  writeFileSync(packyState, JSON.stringify({
    capturedAt: new Date().toISOString(),
    probeUrl: 'https://www.packyapi.ai/v1/models',
    probeKind: 'authenticated',
    keySource: 'keychain:PACKYCODE_API_KEY',
    samples: 3,
    okCount: 1,
    standbyCandidates: ['tencent-sin-mesh'],
    results: [
      { policy: 'tencent-sin-mesh', verdict: 'ok', statuses: [200, 200, 200], median_ms: 300 },
      { policy: 'www.packyapi.com', verdict: 'blocked', statuses: [403, 403, 403], median_ms: 90 },
    ],
  }, null, 2))

  // P1-2 附带修复：ai-node-reputation 事件的 ts 是 ISO 串，曾被 Number() 判成不可信而**全部丢弃**。
  // 一份「1 条可信 + 1 条脏时间」的夹具同时钉住"不再全丢"和"脏时间仍然丢"。
  const surgeEvents = join(dshHome, 'health-watch-events.jsonl')
  writeFileSync(surgeEvents, [
    JSON.stringify({ ts: new Date().toISOString(), source: 'ai-node-reputation', type: 'quarantine', node: 'n1' }),
    JSON.stringify({ ts: 'not-a-timestamp', source: 'ai-node-reputation', type: 'quarantine', node: 'n2' }),
    JSON.stringify({ ts: new Date().toISOString(), source: 'other', type: 'ignored' }),
  ].join('\n') + '\n')
  const surgeState = join(dshHome, 'ai-reputation-state.json')
  writeFileSync(surgeState, JSON.stringify({
    lastRunAt: new Date().toISOString(), lastReport: { probeResults: {} }, quarantined: {},
  }))

  const ctx = makeCtx()
  try {
    const mod = await loadPlugin(dshHome)
    assert.equal(mod.name, 'dsh-dashboards')
    assert.deepEqual(mod.inject, ['webServer'])
    assert.ok(mod.Config, 'Config schema 应导出')

    // apply 不应抛（Config 校验 + 路由注册 + 定时器建立）
    mod.apply(ctx, {
      probe: { targets: [{ name: 'config', url: 'https://probe.invalid/config' }] },
      packyProbe: { stateFile: packyState },
      surgeRep: { eventsFile: surgeEvents, stateFile: surgeState },
    })

    const dash = findRoute(ctx.routes, '/dashboards')
    const status = findRoute(ctx.routes, '/plugins/dsh-dashboards/status')
    assert.ok(dash, '/dashboards 前缀路由应注册')
    assert.ok(status, '/plugins/dsh-dashboards/status 路由应注册')
    assert.equal(dash.kind, 'prefix')
    assert.equal(status.kind, 'exact')

    // ── P0-6 egress 清单 ──
    const eg = await callRoute(dash, '/dashboards/egress')
    assert.equal(eg.status, 200)
    assert.equal(eg.json.features.length, 10) // 2026-10-10：9 → 10，+kimiRefresh（900s 短命 token 须自动续期）
    assert.ok(eg.json.features.some((f) => f.id === 'kimiRefresh'), '新增的续期外呼必须出现在出网清单里')
    assert.equal(eg.json.features.every((f) => f.enabled), true, '默认全开（未配置 egress 时保持既有行为）')

    // ── P0-3 widget store revision ──
    const w1 = await callRoute(dash, '/dashboards/widgets')
    assert.equal(w1.status, 200)
    assert.equal(typeof w1.json.revision, 'number')
    assert.ok(Array.isArray(w1.json.widgets) && w1.json.widgets.length > 0)

    // 带正确 revision ⇒ 成功并递增
    const one = w1.json.widgets[0]
    const put1 = await callRoute(dash, '/dashboards/widgets', 'PUT', { widgets: [one], revision: w1.json.revision })
    assert.equal(put1.status, 200)
    assert.equal(put1.json.ok, true)
    assert.equal(put1.json.revision, w1.json.revision + 1)

    // 带陈旧 revision ⇒ 409 且不写盘（防丢更新的关键路径）
    const put2 = await callRoute(dash, '/dashboards/widgets', 'PUT', { widgets: [one, one], revision: w1.json.revision })
    assert.equal(put2.status, 409)
    assert.equal(put2.json.ok, false)
    assert.equal(put2.json.currentRevision, w1.json.revision + 1)
    const w2 = await callRoute(dash, '/dashboards/widgets')
    assert.equal(w2.json.widgets.length, 1, '冲突请求不得落盘')

    // 不带 revision ⇒ 保持旧的最后写入者获胜语义（老客户端兼容）
    const put3 = await callRoute(dash, '/dashboards/widgets', 'PUT', { widgets: [one] })
    assert.equal(put3.status, 200)
    assert.equal(put3.json.revision, w1.json.revision + 2)

    // ── P0-3 探针目标 revision + reset ──
    const p1 = await callRoute(dash, '/dashboards/probe-targets')
    assert.equal(p1.status, 200)
    assert.ok(['default', 'config', 'store'].includes(p1.json.source))
    assert.equal(typeof p1.json.revision, 'number')
    const putP = await callRoute(dash, '/dashboards/probe-targets', 'PUT', { targets: [{ name: 'x', url: 'https://probe.invalid/store' }], revision: p1.json.revision })
    assert.equal(putP.status, 200)
    assert.equal(putP.json.revision, 1)
    const staleP = await callRoute(dash, '/dashboards/probe-targets', 'PUT', { targets: [{ name: 'y', port: 4321 }], revision: 0 })
    assert.equal(staleP.status, 409)
    const resetP = await callRoute(dash, '/dashboards/probe-targets', 'PUT', { targets: [], revision: 1 })
    assert.equal(resetP.status, 200)
    assert.equal(resetP.json.reset, true)
    assert.deepEqual(requests, [['HEAD', 'https://probe.invalid/store'], ['HEAD', 'https://probe.invalid/config']])

    // ── 2026-12-10 评审：写路由 body 上限（413，且不落盘）──
    const hugeW = await callRoute(dash, '/dashboards/widgets', 'PUT', { widgets: [], pad: 'x'.repeat(300 * 1024) })
    assert.equal(hugeW.status, 413)
    const hugeP = await callRoute(dash, '/dashboards/probe-targets', 'PUT', { targets: [], pad: 'x'.repeat(80 * 1024) })
    assert.equal(hugeP.status, 413)

    // ── P0-4 sanity + P0-5 stale 观测面 ──
    const st = await callRoute(dash, '/dashboards/status')
    assert.equal(st.status, 200)
    assert.ok(st.json.sanity && typeof st.json.sanity.historyImplausible === 'number', 'status 应暴露 sanity 计数')
    assert.ok(st.json.egress && typeof st.json.egress.total === 'number')
    const macos = st.json.backends.macos
    assert.equal(typeof macos.stale, 'boolean', '每个后端应暴露 stale')
    assert.ok('attemptedAt' in macos)
    assert.equal(macos.stats.v, 2, 'poller stats 应带形状版本戳')

    // 插件状态约定路由
    const ps = await callRoute(status, '/plugins/dsh-dashboards/status')
    assert.equal(ps.status, 200)
    assert.equal(ps.json.ok, true)
    assert.equal(ps.json.plugin, 'dsh-dashboards')

    // ── P0-1 feed 截断上报（真实读临时目录里的 1 份报告） ──
    const feed = await callRoute(dash, '/dashboards/feed/digests')
    assert.equal(feed.status, 200)
    const fd = feed.json.data
    assert.equal(fd.available, 1)
    assert.equal(fd.truncated, false)
    assert.equal(fd.digests[0].textTruncated, false)
    assert.equal(fd.digests[0].textTotalChars > 0, true)

    // ── P1-2 Packy 出口可达性：端点级判定，403 与 ok 必须分开 ──
    const pk = await callRoute(dash, '/dashboards/surge/packy')
    assert.equal(pk.status, 200)
    const pd = pk.json.data
    // 探针强度必须由 state 自曝：探针报什么就显示什么。硬编码成 unauthenticated
    // 会在探针已经升级为带凭据的业务级探测时，让卡片继续低估（声明与生效不一致）。
    assert.equal(pd.probeKind, 'authenticated')
    assert.equal(pd.keySource, 'keychain:PACKYCODE_API_KEY')
    assert.equal(pd.stale, false)
    assert.deepEqual(pd.standbyCandidates, ['tencent-sin-mesh'])
    assert.equal(pd.probeUrl, 'https://www.packyapi.ai/v1/models')
    const blocked = pd.results.find((r) => r.policy === 'www.packyapi.com')
    assert.equal(blocked.verdict, 'blocked', '403 不得被当成可达（这正是分组健康检查做不到的事）')
    assert.equal(blocked.statuses[0], 403)

    // ── 附带修复：surge 事件的 ISO ts 不再被全量判成不可信 ──
    const sr = await callRoute(dash, '/dashboards/surge/ai-reputation')
    assert.equal(sr.status, 200)
    const sd = sr.json.data
    assert.equal(sd.eventsAvailable, 2, '只统计 source=ai-node-reputation 的事件')
    assert.equal(sd.eventsImplausible, 1, '脏时间仍须被丢弃并计数（不能矫枉过正）')
    assert.equal(sd.recentEvents.length, 1)
    assert.equal(sd.recentEvents[0].type, 'quarantine')
    assert.equal(sd.recentEvents[0].node, 'n1')

    // 未注册路径仍 404（前缀路由不得吞掉一切）
    const nf = await callRoute(dash, '/dashboards/definitely-not-a-route')
    assert.equal(nf.status, 404)
  } finally {
    try { ctx.dispose() } catch { /* ignore */ }
    rmSync(dshHome, { recursive: true, force: true })
  }
})

test('host 冒烟：z4pro 巡检脚本默认路径取自 homedir()，不是 DSH home', { skip: HOST_ROOT ? false : '未找到宿主 node_modules，跳过而非假装通过' }, async () => {
  const dshHome = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-z4path-'))
  const ctx = makeCtx()
  try {
    const mod = await loadPlugin(dshHome)
    // 断言挂在真实入口上（loadPlugin 已把 DSH_HOME 指向临时目录，复现当时的运行条件）
    mod.apply(ctx, {})
    const src = readFileSync(new URL('../index.mjs', import.meta.url), 'utf8')
    assert.match(src, /join\(homedir\(\),\s*'syncfolder\//,
      'z4pro 默认脚本路径必须由 homedir() 拼（脚本住在用户真实家目录）')
    assert.doesNotMatch(src, /join\(HOME,\s*'syncfolder\//,
      '不得用 HOME（=DSH home ~/.dsh）拼 syncfolder/ 路径——那会解析到 ~/.dsh/syncfolder/... 这个不存在的路径，卡片永远显示「脚本不存在」')
  } finally {
    try { ctx.dispose() } catch { /* ignore */ }
    rmSync(dshHome, { recursive: true, force: true })
  }
})

/**
 * P1-2 补：**新增内置 widget 必须进入既有 store**。
 *
 * 这条门禁存在的理由是一个真实缺口：store 一旦存在就完全取代 DEFAULT_WIDGETS，
 * 于是 `z4pro-health`（更早加）与 `surge-packy`（本次加）在新装的机器上有、在已有
 * 安装上没有——HTTP 200、路由正常、测试全绿，**只有 GUI 里少两张卡**。
 * "新内置项对已有安装可见"此前没有任何断言，所以它静默了很久。
 *
 * 四个方向都要钉住：补齐缺失项 / 不复活用户删过的 / 已最新则零写入 /
 * 反向控制（用户没见过的项不得被误记为"已删除"，否则它永远进不来）。
 */
test('host 冒烟：新增内置 widget 迁移进既有 store + 用户删除不复活', { skip: HOST_ROOT ? false : '未找到宿主 node_modules，跳过而非假装通过' }, async () => {
  const dshHome = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-migrate-'))
  const storeDir = join(dshHome, 'storages', 'dsh-dashboards')
  mkdirSync(storeDir, { recursive: true })
  const storePath = join(storeDir, 'widgets.json')

  // 夹具 = 本机真实形态：2026-08-22 的 store 快照，无 widgetsVersion，
  // 且缺 z4pro-health 与 surge-packy（这正是 GUI 里少卡的全部原因）。
  const legacy = [
    { id: 'los-usage', type: 'stat', endpoint: '/dashboards/los/usage', title: 'LLM 用量 24h', refreshMs: 60000 },
    { id: 'surge-ai-rep', type: 'surge', endpoint: '/dashboards/surge/ai-reputation', title: 'Surge 节点信誉', refreshMs: 30000 },
  ]
  writeFileSync(storePath, JSON.stringify({ revision: 7, updatedAt: '2026-08-22T15:53:00.000Z', widgets: legacy }, null, 2))

  const packyState = join(dshHome, 'packy-probe-state.json')
  writeFileSync(packyState, JSON.stringify({
    capturedAt: new Date().toISOString(), probeKind: 'authenticated',
    keySource: 'keychain:PACKYCODE_API_KEY', samples: 1, results: [],
  }))

  const ctx = makeCtx()
  try {
    const mod = await loadPlugin(dshHome)
    mod.apply(ctx, { packyProbe: { stateFile: packyState } })
    const dash = findRoute(ctx.routes, '/dashboards')

    const w1 = await callRoute(dash, '/dashboards/widgets')
    assert.equal(w1.status, 200)
    const ids = w1.json.widgets.map((x) => x.id)
    assert.ok(ids.includes('surge-packy'), '新增内置 widget 必须进入既有 store，否则 GUI 永远看不到卡片')
    assert.ok(ids.includes('z4pro-health'), '更早新增的内置项同样必须补齐（同一缺陷的另一半）')
    // 2026-10-08（v1→v2）：跨项目两张卡必须同样进入既有 store
    assert.ok(ids.includes('xproj-sessions'), 'v2 新增的 xproj-sessions 必须补齐进既有 store')
    assert.ok(ids.includes('xproj-pain'), 'v2 新增的 xproj-pain 必须补齐进既有 store')
    assert.ok(ids.includes('los-tasks'), 'v3 新增的 los-tasks 必须补齐进既有 store')
    assert.ok(ids.includes('mbp-disk'), 'v4 新增的 mbp-disk 必须补齐进既有 store')
    assert.ok(ids.includes('net-summary'), 'v5 新增的 net-summary 必须补齐进既有 store')
    assert.ok(ids.includes('net-trend'), 'v5 新增的 net-trend 必须补齐进既有 store')
    // v6：内置项插在**声明位置**，不再一律追加（追加会让"放最前面"的卡片跑到末尾，
    // 用户当场找不到按钮）。host-restart 声明在 0，所以它在最前；既有项相对顺序不变。
    assert.equal(ids[0], 'host-restart', 'v6 的 host-restart 必须落在声明位置 0')
    // 规则断言而非逐位断言：新内置项插在**声明位置**（los-nodes 在 los-usage 之后，
    // 于是它落在两者之间），而既有项之间的**相对顺序**必须保持。
    assert.ok(ids.indexOf('los-usage') < ids.indexOf('surge-ai-rep'), '既有项相对顺序不得被迁移改动')
    assert.ok(ids.indexOf('los-usage') < ids.indexOf('los-nodes'), '新内置项按声明顺序插入，不是追加到末尾')
    assert.equal(w1.json.widgets.find((x) => x.id === 'surge-ai-rep').title, 'Surge 节点信誉')
    assert.ok(ids.includes('gate-reasons'), 'v7 新增的 gate-reasons 必须出现在迁移后的清单里')
    assert.ok(ids.includes('fleet-hardware'), 'v11 新增的 fleet-hardware 必须出现在迁移后的清单里')
    assert.ok(ids.includes('fleet-services'), 'v11 新增的 fleet-services 必须出现在迁移后的清单里')
    assert.ok(ids.includes('agent-inventory'), 'v11 新增的 agent-inventory 必须出现在迁移后的清单里')
    assert.ok(ids.includes('fleet-alerts'), 'v12 新增的 fleet-alerts 必须出现在迁移后的清单里')
    assert.ok(ids.includes('fleet-trend'), 'v13 新增的 fleet-trend 必须出现在迁移后的清单里')

    const disk1 = JSON.parse(readFileSync(storePath, 'utf8'))
    assert.equal(disk1.widgetsVersion, 13, '迁移必须把版本写进信封（否则每次读都重迁）；2026-12-10 12→13 因新增 fleet-trend')
    assert.equal(disk1.revision, 8, '迁移应走同一个 revision 守卫写，递增而非重置（夹具 revision=7 ⇒ +1）')

    // 幂等：版本已最新 ⇒ 第二次读不得再写盘
    const w2 = await callRoute(dash, '/dashboards/widgets')
    const disk2 = JSON.parse(readFileSync(storePath, 'utf8'))
    assert.equal(disk2.revision, 8, '已最新的 store 不得被 GET 反复 churn revision')
    assert.deepEqual(w2.json.widgets.map((x) => x.id), ids)

    // 用户显式删掉一个内置项 ⇒ 记进 removedDefaults，且不得被迁移复活
    const keep = w2.json.widgets.filter((x) => x.id !== 'surge-packy')
    const put = await callRoute(dash, '/dashboards/widgets', 'PUT', { widgets: keep, revision: w2.json.revision })
    assert.equal(put.status, 200)
    const disk3 = JSON.parse(readFileSync(storePath, 'utf8'))
    assert.ok(disk3.removedDefaults.includes('surge-packy'), '删除必须被记录')
    assert.ok(!disk3.removedDefaults.includes('z4pro-health'),
      '反向控制：用户没见过的内置项不得被误记为"已删除"，否则它永远进不来')
    const w3 = await callRoute(dash, '/dashboards/widgets')
    assert.ok(!w3.json.widgets.map((x) => x.id).includes('surge-packy'), '用户删过的内置项不得复活')
    assert.ok(w3.json.widgets.map((x) => x.id).includes('z4pro-health'), '未删除的内置项应保持在场')
  } finally {
    try { ctx.dispose() } catch { /* ignore */ }
    rmSync(dshHome, { recursive: true, force: true })
  }
})

/**
 * 回归守卫（2026-10-05）：路由注册必须随插件 fiber 回收。
 *
 * 复现路径：宿主对插件做 config-only 重放时，先销毁旧实例再 apply 新实例。
 * 只要旧实例的路由没被注销，新实例注册同一 (kind, path) 就抛 duplicate route，
 * 整次 reapply 被放弃（dsh-scheduler 已因此假活过一次：状态接口 200、任务不再触发）。
 * 本用例在同一个 webServer 上跑 apply → dispose → apply，断言全程不抛、无残留。
 */
test('host 冒烟：内置卡插在声明位置，但不动用户自己的卡', { skip: HOST_ROOT ? false : '未找到宿主 node_modules，跳过而非假装通过' }, async () => {
  const dshHome = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-insert-'))
  const storeDir = join(dshHome, 'storages', 'dsh-dashboards')
  mkdirSync(storeDir, { recursive: true })
  // 用户自己加的卡在最前，且 store 里一条内置卡都没有。
  const legacy = [
    { id: 'mine-uptime', type: 'list', endpoint: '/dashboards/probe', title: '我的探活', refreshMs: 30000 },
    { id: 'los-usage', type: 'stat', endpoint: '/dashboards/los/usage', title: 'LLM 用量 24h', refreshMs: 60000 },
  ]
  writeFileSync(join(storeDir, 'widgets.json'), JSON.stringify({ revision: 3, widgets: legacy }, null, 2))
  const ctx = makeCtx()
  try {
    const mod = await loadPlugin(dshHome)
    mod.apply(ctx, {})
    const dash = findRoute(ctx.routes, '/dashboards')
    const res = await callRoute(dash, '/dashboards/widgets')
    const ids = res.json.widgets.map((x) => x.id)
    // 新内置项落在"下一个已存在的内置项"之前（这里是 los-usage），所以用户自己摆在前面的
    // 自定义卡**不会被顶下去**——这是刻意的：默认卡的"合理位置"不该覆盖用户的手工排序。
    assert.equal(ids[0], 'mine-uptime', '用户自己加的卡保持在最前')
    assert.equal(ids[1], 'host-restart', '新内置项插在下一个已存在的内置项之前')
    assert.equal(ids[2], 'los-usage')
    assert.ok(ids.indexOf('mine-uptime') < ids.indexOf('los-usage'), '用户卡的相对顺序必须保留')
    assert.equal(res.json.widgets.find((x) => x.id === 'mine-uptime').title, '我的探活')
    const onDisk = JSON.parse(readFileSync(join(storeDir, 'widgets.json'), 'utf8'))
    assert.equal(onDisk.widgetsVersion, 13)
  } finally {
    try { ctx.dispose() } catch { /* ignore */ }
    rmSync(dshHome, { recursive: true, force: true })
  }
})

test('host 冒烟：inventory 三端点返回三台（缺文件=未采集，不写 0）', { skip: HOST_ROOT ? false : '未找到宿主 node_modules，跳过而非假装通过' }, async () => {
  const dshHome = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-inv-'))
  const root = join(dshHome, 'storages', 'dashboards')
  const doc = (hostKey, host) => ({
    v: 1,
    hostKey,
    host,
    platform: hostKey === 'win' ? 'win32' : 'darwin',
    capturedAt: new Date().toISOString(),
    capturedAtEpoch: Math.floor(Date.now() / 1000),
    elapsedMs: 1,
    ok: true,
    coverage: { system: true, agents: true, packages: true, dshPlugins: true, mcpServers: true, skills: true, services: true, ports: true },
    summary: {
      agentsTotal: 7, agentsInstalled: 2, packages: 1, dshPlugins: 1, dshPluginsEnabled: 1,
      mcpServers: 1, skills: 2, services: { running: 1, exited: 0, failed: 0, disabled: 0, neverRun: 0 },
      servicesTotal: 1, listeningPorts: 3, keyPortsListening: 1,
    },
    tables: {
      system: [{ hostname: host, model: 'Fixture', osName: 'macOS', osVersion: '1.0', osBuild: 'B', arch: 'arm64', uptimeSec: 60, memTotalBytes: 1024, diskTotalBytes: 2048, diskFreeBytes: 1024 }],
      agents: [{ name: 'claude', installed: true, version: '9.9.9', authAgeSec: 60, authSource: 'file', status: 'ok' }],
      packages: [], dshPlugins: [{ name: 'dsh-x', version: '1.0.0', enabled: true, source: 'link' }],
      mcpServers: [], skills: [], ports: [],
      services: [{ name: 'svc', kind: 'launchd', status: 'running', detail: 'pid 1', pid: 1, lastExitCode: 0, key: true }],
    },
    errors: [],
  })
  for (const [key, host] of [['Echers-Mbp', 'Echers-Mbp'], ['win', 'DESKTOP-R45553O']]) {
    const dir = join(root, key, 'inventory')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(doc(key, host)))
  }
  const prevRoot = process.env.DSH_DASHBOARDS_STORAGE_ROOT
  process.env.DSH_DASHBOARDS_STORAGE_ROOT = root
  const ctx = makeCtx()
  try {
    const mod = await loadPlugin(dshHome)
    mod.apply(ctx, {})
    const dash = findRoute(ctx.routes, '/dashboards')
    for (const [path, name] of [
      ['/dashboards/inventory/hardware', 'hardware'],
      ['/dashboards/inventory/services', 'services'],
      ['/dashboards/inventory/agents', 'agent-matrix'],
    ]) {
      const res = await callRoute(dash, path)
      assert.equal(res.status, 200, `${path} 必须是 200`)
      // 快照信封：v / ts / attemptedAt / dataTs / stale / data / error
      for (const k of ['v', 'ts', 'attemptedAt', 'dataTs', 'stale', 'data', 'error']) {
        assert.ok(k in res.json, `${path} 缺少信封字段 ${k}`)
      }
      assert.deepEqual(res.json.data.hosts.map((h) => h.hostKey), ['Echers-Mbp', 'm3', 'win'])
      assert.equal(res.json.data.hosts.find((h) => h.hostKey === 'm3').state, 'missing')
      const table = res.json.data.tables.find((t) => t.name === name)
      assert.ok(table, `${path} 应包含 ${name} 表`)
      assert.ok(Array.isArray(table.columns) && Array.isArray(table.rows))
    }
  } finally {
    if (prevRoot === undefined) delete process.env.DSH_DASHBOARDS_STORAGE_ROOT
    else process.env.DSH_DASHBOARDS_STORAGE_ROOT = prevRoot
    try { ctx.dispose() } catch { /* ignore */ }
    rmSync(dshHome, { recursive: true, force: true })
  }
})

test('host 冒烟：注册 seam —— 接受/拒绝/撤卡/status', { skip: HOST_ROOT ? false : '未找到宿主 node_modules，跳过而非假装通过' }, async () => {
  const dshHome = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-reg-'))
  const ctx = makeCtx()
  try {
    const mod = await loadPlugin(dshHome)
    // hostUrl 指向关闭端口：注册卡的动态 poller 会立刻失败，不会打到真实宿主
    mod.apply(ctx, { hostUrl: 'http://127.0.0.1:9' })
    const svc = ctx.get('dashboards')
    assert.ok(svc && typeof svc.registerWidget === 'function', 'apply 必须提供 dashboards 服务')
    assert.ok(typeof svc.listWidgets === 'function')

    const reg = {
      plugin: 'dsh-lot2-metrics', id: 'lot2-metrics', title: 'lot2 指标',
      group: 'software', type: 'table', endpoint: '/plugins/dsh-lot2-metrics/dashboard',
      refreshMs: 60000, order: 200, schemaVersion: 1,
    }
    const accepted = svc.registerWidget(reg)
    assert.equal(accepted.ok, true)

    const dash = findRoute(ctx.routes, '/dashboards')
    const w1 = await callRoute(dash, '/dashboards/widgets')
    assert.equal(w1.status, 200)
    assert.ok(w1.json.widgets.some((x) => x.id === 'lot2-metrics'), '注册卡必须出现在 widgets 列表')
    assert.equal(w1.json.registered, 1)

    const st1 = await callRoute(dash, '/dashboards/status')
    assert.equal(st1.json.registry.count, 1)
    assert.deepEqual(st1.json.registry.rejected, [])

    const regList = await callRoute(dash, '/dashboards/registry')
    assert.equal(regList.status, 200)
    assert.equal(regList.json.widgets[0].endpoint, '/plugins/dsh-lot2-metrics/dashboard')

    // 拒绝两条：前缀不符 + 重复 id —— 都必须进 rejected[]，且不产生 poller/卡片
    assert.equal(svc.registerWidget({ ...reg, id: 'bad-prefix', endpoint: '/plugins/other/x' }).ok, false)
    assert.equal(svc.registerWidget({ ...reg, title: 'dup' }).ok, false)
    const st2 = await callRoute(dash, '/dashboards/status')
    assert.equal(st2.json.registry.count, 1)
    assert.equal(st2.json.registry.rejected.length, 2)

    // 撤卡：卡片从列表消失（卸载/重载语义）
    accepted.dispose()
    const w2 = await callRoute(dash, '/dashboards/widgets')
    assert.equal(w2.json.widgets.some((x) => x.id === 'lot2-metrics'), false)
    assert.equal((await callRoute(dash, '/dashboards/status')).json.registry.count, 0)
  } finally {
    try { ctx.dispose() } catch { /* ignore */ }
    rmSync(dshHome, { recursive: true, force: true })
  }
})

test('host 冒烟：config 重放安全 —— apply → dispose → apply 不得留下残留路由', { skip: HOST_ROOT ? false : '未找到宿主 node_modules（profile 未安装 @deepseek-ai/schemastery），跳过而非假装通过' }, async () => {
  const dshHome = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-route-'))
  try {
    const mod = await loadPlugin(dshHome)
    const webServer = makeWebServer()

    const ctx1 = makeCtx(webServer)
    mod.apply(ctx1, {})
    const afterApply = webServer.size
    assert.ok(afterApply > 0, 'apply 后应有路由注册')

    ctx1.dispose()
    assert.equal(webServer.size, 0, 'dispose 后路由必须全部注销，否则 config 重放必然撞 duplicate route')

    const ctx2 = makeCtx(webServer)
    assert.doesNotThrow(() => mod.apply(ctx2, {}), 'config 重放（第二次 apply）不得抛 duplicate route')
    assert.equal(webServer.size, afterApply, '重放后路由数应与首次一致')

    ctx2.dispose()
    assert.equal(webServer.size, 0)
  } finally {
    rmSync(dshHome, { recursive: true, force: true })
  }
})

/**
 * 网络观测两卡（A 批，2026-10-25）。
 *
 * 判据不是"路由 200"，而是三件：
 *   ① 真数据能正确映射到 list 行（信号级 + 台账健康行 + 计数行）；
 *   ② **helper 缺失时必须是 degraded.reasons，不能是 500，也不能是"全 0 看着正常"**；
 *   ③ helper 说"判不了"（state=unknown）时，卡片行必须写明判不了，不得画成 pass。
 * 两条负向控制（②③）是这组测试存在的理由 —— 少了它们，"读不到数据"会被静默渲染成"一切正常"。
 */
test('host 冒烟：网络两卡（真数据映射 / helper 缺失降级 / 判不了不冒充正常）', { skip: HOST_ROOT ? false : '未找到宿主 node_modules，跳过而非假装通过' }, async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'dsh-dash-net-'))
  const dshHome = join(root, 'dsh'); mkdirSync(dshHome, { recursive: true })
  const helper = join(root, 'helpers'); mkdirSync(helper, { recursive: true })
  const prevEnv = process.env.DSH_DASHBOARDS_NET_DIR

  // 夹具 helper：只吐固定 JSON（模拟真实读入口的 --json 形状）
  writeFileSync(join(helper, 'net-history.mjs'), `process.stdout.write(JSON.stringify({
    schemaVersion: 1, state: 'degraded', freshness: 'ok', asOf: '2026-10-25T14:19:37.000Z', ageMs: 60000,
    rows: 30, parseErrors: 0, gaps: [], byProfile: { light: 28, full: 2 },
    latest: { ts: '2026-10-25T14:19:37.000Z', signals: { surge: 'pass', dns: 'pass', quota_jms: 'warn', lan: 'unknown' },
              counts: { pass: 2, warn: 1, fail: 0, unknown: 1 } },
  }))
  // ★ 关键夹具性质：读入口的退出码是语义（1=有问题），不是「跑挂了」。
  process.exitCode = 1\n`)
  writeFileSync(join(helper, 'net-rollup.mjs'), `process.stdout.write(JSON.stringify({
    schemaVersion: 1, dir: '/x', hours: 168, bucketMs: 86400000,
    buckets: [
      { schemaVersion: 1, bucket: '2026-10-24T00:00:00.000Z', bucketMs: 86400000, rows: 15, lastTs: '2026-10-24T23:19:23.000Z',
        signalCounts: { pass: 69, warn: 11, fail: 0, unknown: 0 },
        traffic: { valid: true, inBytesDelta: 1342177280, outBytesDelta: 1084479244 } },
      { schemaVersion: 1, bucket: '2026-10-25T00:00:00.000Z', bucketMs: 86400000, rows: 15, lastTs: '2026-10-25T14:19:37.000Z',
        signalCounts: { pass: 70, warn: 10, fail: 1, unknown: 0 },
        traffic: { valid: false, inBytesDelta: null, outBytesDelta: null, note: '相邻桶缺流量面' } },
    ],
  }))\n`)

  try {
    // 这一条同时是回归：读入口在 degraded 时退出码是 1，若把它当失败就会把
    // 真实数据整块丢掉（首版就是那样，摘要卡直接空）。
    process.env.DSH_DASHBOARDS_NET_DIR = helper
    const mod = await loadPlugin(dshHome)
    const ctx = makeCtx()
    mod.apply(ctx, {})
    const dash = findRoute(ctx.routes, '/dashboards')

    // ① 真数据 → 行映射
    const s1 = await callRoute(dash, '/dashboards/net/summary')
    assert.equal(s1.status, 200)
    assert.equal(s1.json.data.degraded, null, '有真数据时不得报 degraded')
    const names = s1.json.data.results.map((r) => r.name)
    assert.equal(names[0], '台账', '第一行必须是"台账是否可信"，读者不该先看信号再猜数据新不新鲜')
    assert.ok(names.includes('quota_jms') && names.includes('lan'), '每个信号都要有自己一行')
    const warnRow = s1.json.data.results.find((r) => r.name === 'quota_jms')
    assert.equal(warnRow.degraded, true, 'warn 必须渲染成 degraded')
    const unknownRow = s1.json.data.results.find((r) => r.name === 'lan')
    assert.equal(unknownRow.ok, false, '未知信号不得渲染成 up')
    assert.match(unknownRow.detail, /判不了/, '未知信号必须在 detail 里明说判不了（负向控制）')

    const t1 = await callRoute(dash, '/dashboards/net/trend')
    assert.equal(t1.status, 200)
    assert.equal(t1.json.data.results.length, 2)
    assert.match(t1.json.data.results[0].detail, /↑1\.25 GB ↓1\.01 GB/, '日桶流量必须按字节换算显示')
    assert.match(t1.json.data.results[1].detail, /流量面不可得/, '无效流量面必须明说不可得，不得显示 0')
    assert.equal(t1.json.data.results[1].ok, false, '有 fail 信号的桶不得判 up')

    ctx.dispose()

    // ② 负向控制：helper 目录不存在 ⇒ degraded + 空 results（不是 500、不是全 0）
    process.env.DSH_DASHBOARDS_NET_DIR = join(root, 'no-such-dir')
    const mod2 = await import(`../index.mjs?netmissing=${Date.now()}`)
    const ctx2 = makeCtx()
    mod2.apply(ctx2, {})
    const dash2 = findRoute(ctx2.routes, '/dashboards')
    const s2 = await callRoute(dash2, '/dashboards/net/summary')
    assert.equal(s2.status, 200, '缺 helper 也要 200（让卡片说话，而不是把整块看板打 500）')
    assert.equal(s2.json.data.degraded?.reasons?.length, 1, '必须给出可读原因')
    assert.equal(s2.json.data.results.length, 0, '不得伪造行')
    assert.notEqual(s2.json.data.total, 1, '不得把"读不到"画成一行正常数据（负向控制）')
    ctx2.dispose()

    // ③ 负向控制：helper 说判不了（state=unknown，无任何信号）⇒ 不得渲染成正常
    const unk = join(root, 'helpers-unknown'); mkdirSync(unk, { recursive: true })
    writeFileSync(join(unk, 'net-history.mjs'), `process.stdout.write(JSON.stringify({ state: 'unknown', freshness: 'expired', rows: 0, gaps: [], parseErrors: 0, latest: null }))\n`)
    writeFileSync(join(unk, 'net-rollup.mjs'), `process.stdout.write(JSON.stringify({ buckets: [] }))\n`)
    process.env.DSH_DASHBOARDS_NET_DIR = unk
    const mod3 = await import(`../index.mjs?netunknown=${Date.now()}`)
    const ctx3 = makeCtx()
    mod3.apply(ctx3, {})
    const dash3 = findRoute(ctx3.routes, '/dashboards')
    const s3 = await callRoute(dash3, '/dashboards/net/summary')
    assert.equal(s3.status, 200)
    assert.equal(s3.json.data.state, 'unknown', 'state 必须原样透传（不许在呈现层"修正"成 ok）')
    const ledgerRow = s3.json.data.results[0]
    assert.equal(ledgerRow.ok, false, '判不了时台账行不得是 up（负向控制）')
    assert.match(ledgerRow.detail, /新鲜度 expired/, '必须把判不了的原因写出来')
    ctx3.dispose()
  } finally {
    if (prevEnv === undefined) delete process.env.DSH_DASHBOARDS_NET_DIR
    else process.env.DSH_DASHBOARDS_NET_DIR = prevEnv
    rmSync(root, { recursive: true, force: true })
  }
})
