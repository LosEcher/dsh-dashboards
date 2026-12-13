import assert from 'node:assert/strict'
import { accessSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bundle = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const source = process.env.DSH_SOURCE ?? join(homedir(), '.dsh/source/current')
let scripts, browser
try {
  const web = createRequire(join(source, 'packages/client/web/package.json'))
  scripts = ['react', 'react-dom'].map(name => join(web.resolve(`${name}/package.json`), '..', 'umd', `${name}.production.min.js`))
  for (const path of [...scripts, bundle]) accessSync(path)
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
  browser = await chromium.launch({ headless: true })
} catch (error) {
  console.error('cannot judge:', error.message)
  process.exit(3)
}

function snapshot(stale) {
  const results = [{ name: 'fixture-service', ok: true, latencyMs: stale ? 91 : 37 }]
  const data = { enabled: true, total: 1, ok: 1, down: 0, degraded: 0, results }
  return { widgets: [{ id: 'svc-probe', type: 'list', title: '探活', snap: { data, stale } }] }
}

async function checkSave(page, conflict) {
  const writes = []
  const kept = { id: 'extra', type: 'stat', endpoint: '/dashboards/macos', title: '额外卡片', refreshMs: 30000 }
  const removed = { ...kept, id: 'svc-probe', title: '探活' }
  const targets = [{ name: '保留', port: 8000 }]
  let snapshots = 0
  let probeWrites = 0
  let widgetReads = 0
  await page.route('https://dashboard.invalid/dashboards/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET') {
      if (path === '/dashboards/widgets') {
        widgetReads++
        if (conflict && widgetReads === 2) return route.fulfill({ json: { widgets: [kept], revision: 8 } })
        return route.fulfill({ json: { widgets: [removed, kept], revision: widgetReads === 1 ? 7 : undefined } })
      }
      if (path === '/dashboards/probe-targets') {
        const latest = [{ name: '其他窗口新增', port: 8002 }]
        return route.fulfill({ json: { targets: [...targets, { name: '临时', port: 8001 }, ...(probeWrites ? latest : [])], revision: probeWrites ? 5 : 3 } })
      }
      if (path === '/dashboards/snapshot') {
        snapshots++
        return route.fulfill({ json: { widgets: [kept] } })
      }
    }
    if (request.method() !== 'PUT') return route.abort()
    writes.push({ path, body: request.postDataJSON() })
    if (path === '/dashboards/widgets') return route.fulfill({ json: { ok: true, revision: 8, widgets: [kept] } })
    if (path !== '/dashboards/probe-targets') return route.abort()
    if (++probeWrites === 1) return route.fulfill({ status: conflict ? 409 : 503 })
    return route.fulfill({ json: { ok: true, revision: conflict ? 6 : 4, targets: request.postDataJSON().targets } })
  })
  const button = name => page.getByRole('button', { name, exact: true })
  await button('编辑').click()
  await button('移除 探活').click()
  await button('移除 临时').click()
  await button('保存').click()
  await page.getByText(/卡片配置已保存/).waitFor()
  await page.getByText(conflict ? /探针目标已被其他窗口修改/ : /探针目标保存未确认.*503/).waitFor()
  await button('移除 临时').waitFor({ state: 'detached' })
  await page.getByText('额外卡片', { exact: true }).waitFor()
  assert.equal(snapshots, 1)
  const probe = { path: '/dashboards/probe-targets', body: { revision: 3, targets } }
  const expected = [{ path: '/dashboards/widgets', body: { revision: 7, widgets: [kept] } }, probe]
  if (conflict) {
    assert.equal(await button('保存').isDisabled(), true)
    assert.equal(await button('重置为默认').isDisabled(), true)
    await button('载入最新配置并恢复草稿').click()
    await page.getByText(/已载入最新配置并恢复草稿/).waitFor()
    await button('移除 其他窗口新增').waitFor()
    assert.equal(await button('移除 临时').count(), 0)
    assert.deepEqual(writes, expected)
    await button('保存').click()
    expected.push({ path: probe.path, body: { revision: 5, targets: [...targets, { name: '其他窗口新增', port: 8002 }] } })
  } else {
    await button('保存').click()
    expected.push(probe)
  }
  await button('编辑').waitFor()
  await button('编辑').click()
  await page.getByText(/配置读取失败.*版本无效/).waitFor()
  assert.equal(await button('保存').isDisabled(), true)
  assert.equal(await button('重置为默认').isDisabled(), true)
  await button('取消').click()
  assert.deepEqual(writes, expected)
}

async function checkWriteGuards(page) {
  const button = name => page.getByRole('button', { name, exact: true })
  const recover = button('载入最新配置并恢复草稿')
  const widget = { id: 'extra', title: '额外卡片', type: 'stat', endpoint: '/dashboards/macos', refreshMs: 30000 }
  const writes = []
  let widgetReads = 0
  let resetReads = 0
  await page.route('https://dashboard.invalid/dashboards/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'PUT') {
      writes.push({ path, body: request.postDataJSON() })
      if (path === '/dashboards/widgets') return route.fulfill({ status: 409 })
      return route.fulfill({ json: { ok: true, reset: true, revision: 0, targets: [] } })
    }
    if (path === '/dashboards/widgets') {
      widgetReads++
      if (widgetReads === 2 || widgetReads === 5) return route.fulfill({ status: 503 })
      if (widgetReads === 4) return route.fulfill({ json: { widgets: [widget, widget], revision: 4 } })
      const latest = widgetReads === 3 ? { ...widget, title: '其他窗口改名' } : widget
      return route.fulfill({ json: { widgets: [latest], revision: widgetReads } })
    }
    if (path === '/dashboards/probe-targets') {
      if (writes.length === 2) {
        if (++resetReads === 1) return route.fulfill({ status: 503 })
        return route.fulfill({ json: { targets: [{ name: '静态目标', port: 80 }], revision: 0, source: 'config' } })
      }
      return route.fulfill({ json: { targets: [{ name: '旧目标', port: 81 }], revision: 4 } })
    }
    if (path === '/dashboards/snapshot') return route.fulfill({ json: { widgets: [widget] } })
    return route.abort()
  })
  await button('编辑').click()
  await button('移除 额外卡片').click()
  await button('移除 旧目标').click()
  await button('保存').click()
  await page.getByText(/请添加探针目标/).waitFor()
  assert.deepEqual(writes, [])
  await page.getByPlaceholder('名称').fill('本地新增')
  await page.getByPlaceholder('端口').fill('65536')
  await button('添加').click()
  await page.getByText(/端口必须是/).waitFor()
  await page.getByPlaceholder('端口').fill('82')
  await button('添加').click()
  await button('保存').click()
  await page.getByText(/卡片配置已被其他窗口修改/).waitFor()
  await recover.click()
  await page.getByText(/原草稿仍在，可重试/).waitFor()
  await recover.click()
  await page.getByText(/同一项存在冲突/).waitFor()
  await page.getByText(/卡片重叠：extra/).waitFor()
  const summary = page.getByRole('region', { name: '配置差异' })
  assert.doesNotMatch(await summary.innerText(), /其他窗口改名|\/dashboards|:81|:82/)
  assert.ok(await summary.evaluate(node => node.scrollWidth <= node.clientWidth))
  assert.equal(await page.getByText(/探针本地：旧目标、本地新增/).count(), 1)
  await recover.click()
  await summary.getByText(/卡片：标识重复或无效/).waitFor()
  await recover.click()
  await page.getByText(/原草稿仍在，可重试/).waitFor()
  assert.equal(await summary.count(), 0)
  assert.equal(await button('移除 本地新增').isDisabled(), true)
  assert.equal(await button('保存').isDisabled(), true)
  assert.deepEqual(writes, [{ path: '/dashboards/widgets', body: { revision: 1, widgets: [] } }])
  await button('取消').click()
  await button('编辑').click()
  await button('重置为默认').click()
  await page.getByText(/重置已确认，当前配置读取失败/).waitFor()
  assert.equal(await button('保存').isDisabled(), true)
  assert.equal(await button('重置为默认').isDisabled(), true)
  await recover.click()
  await button('移除 静态目标').waitFor()
  await button('保存').click()
  await button('编辑').waitFor()
  assert.equal(resetReads, 2)
  assert.equal(writes.length, 2)
  assert.deepEqual(writes[1], { path: '/dashboards/probe-targets', body: { targets: [], revision: 4 } })
}

async function run(width, conflict) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, offline: true })
  const page = await context.newPage()
  const errors = []
  const validators = []
  const slow = Promise.withResolvers()
  const replies = [
    { status: 503 },
    { json: snapshot(false), headers: { etag: '"v1"' } },
    { status: 503, headers: { etag: '"bad"' } },
    { status: 304 },
    { json: snapshot(true), headers: { etag: '"v2"' } },
    slow.promise,
    { json: snapshot(false), headers: { etag: '"v3"' } },
    { status: 503 },
  ]
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => errors.push(error.message))
  await context.route('**/*', async route => {
    const request = route.request()
    if (request.url() === 'https://dashboard.invalid/') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' })
    }
    if (request.method() !== 'GET' || request.url() !== 'https://dashboard.invalid/dashboards/snapshot') return route.abort()
    validators.push(await request.headerValue('if-none-match'))
    return route.fulfill(await (replies.shift() ?? { status: 500 }))
  })
  await page.goto('https://dashboard.invalid/')
  for (const path of scripts) await page.addScriptTag({ path })
  await page.evaluate(() => {
    const jsx = (type, props, key) => React.createElement(type, { ...props, key })
    const modules = {
      react: React,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: React.Fragment },
      '@deepseek-ai/dsh-client-ui-primitives': {
        StateDot: ({ state }) => React.createElement('span', { 'data-dot': state }),
      },
    }
    window.__ModuleLoader__ = { load: ({ factory }) => { window.plugin = factory(name => modules[name]) } }
    const interval = window.setInterval.bind(window)
    window.setInterval = (callback, delay, ...args) => {
      if (delay !== 15000) return interval(callback, delay, ...args)
      if (window.poll) throw new Error('duplicate snapshot poller')
      window.poll = callback
      return -1
    }
  })
  await page.addScriptTag({ path: bundle })
  await page.evaluate(() => {
    let labels, main
    window.plugin.apply({
      effect: setup => setup(),
      locale: { register: (_, dictionaries) => { labels = dictionaries.zh }, bind: () => key => labels[key] ?? key },
      slots: {
        inject: (name, setup) => { if (name === 'main') setup() },
        register: (options, component) => { if (options.key === 'dashboard') main = component },
      },
    })
    window.dashboardRoot = ReactDOM.createRoot(document.querySelector('#root'))
    window.dashboardRoot.render(React.createElement(main))
  })

  const tick = () => page.evaluate(() => window.poll())
  const status = page.getByRole('status')
  const strip = page.getByRole('list', { name: '系统状态' })
  const service = strip.getByRole('listitem').filter({ hasText: '服务' })
  const checkValue = async (state, latency) => {
    await service.locator(`[data-dot="${state}"]`).waitFor({ state: 'attached' })
    assert.match(await service.innerText(), /1\/1/)
    await page.getByText(latency, { exact: true }).waitFor()
    assert.equal(await strip.locator('[data-dot="idle"]').count(), 4)
  }
  await status.filter({ hasText: /看板快照读取失败.*503/ }).waitFor()
  assert.equal(await strip.count(), 0)
  await tick()
  await checkValue('done', '37ms')
  assert.equal(await status.count(), 0)
  await tick()
  await status.filter({ hasText: /上次确认的快照（.+）.*503/ }).waitFor()
  await checkValue('warning', '37ms')
  assert.ok(await status.evaluate(node => {
    const box = node.getBoundingClientRect()
    return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && node.scrollWidth <= node.clientWidth
  }), `cached warning clipped at ${width}px`)
  await tick()
  await status.waitFor({ state: 'detached' })
  await checkValue('done', '37ms')
  await tick()
  await checkValue('warning', '91ms')
  await page.locator('section p').filter({ hasText: '数据已过期' }).waitFor()
  assert.equal(await status.count(), 0)
  assert.deepEqual(validators, [null, null, '"v1"', '"v1"', '"v1"'])
  const refresh = page.getByRole('button', { name: '刷新', exact: true })
  const requested = page.waitForRequest('**/dashboards/snapshot')
  await tick()
  await requested
  await refresh.click()
  await refresh.click()
  await tick()
  assert.equal(validators.length, 6)
  slow.resolve({ status: 304 })
  await checkValue('done', '37ms')
  await refresh.click()
  await status.filter({ hasText: /上次确认的快照（.+）.*503/ }).waitFor()
  await checkValue('warning', '37ms')
  assert.deepEqual(validators.slice(5), ['"v2"', '"v2"', '"v3"'])
  await checkSave(page, conflict)
  if (conflict) await checkWriteGuards(page)
  await page.evaluate(() => window.dashboardRoot.unmount())
  assert.deepEqual(errors, [])
  await context.close()
  console.log(`${width}px: recovery, queued refresh, ETag continuity, stale warning, partial save ${conflict ? '409' : '503'} and unmount verified`)
}

try {
  for (const width of [1440, 390]) {
    for (const conflict of [false, true]) await run(width, conflict)
  }
} finally {
  await browser.close()
}
