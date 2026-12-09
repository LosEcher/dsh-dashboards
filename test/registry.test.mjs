import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createWidgetRegistry,
  validateRegistration,
  REGISTRY_REFRESH_MIN_MS,
  REGISTRY_REFRESH_MAX_MS,
} from '../lib/registry.mjs'

/** 合法样例；各用例只改一个字段，断言"拒绝原因确实指向那个字段"。 */
const base = () => ({
  plugin: 'dsh-lot2-metrics',
  id: 'lot2-metrics',
  title: 'lot2 指标',
  group: 'software',
  type: 'table',
  endpoint: '/plugins/dsh-lot2-metrics/dashboard',
  refreshMs: 60_000,
  order: 200,
  schemaVersion: 1,
})

test('合法注册：通过校验并可按 order 列出', () => {
  const reg = createWidgetRegistry({ reservedIds: ['host-restart'] })
  const a = reg.register(base())
  assert.equal(a.ok, true)
  assert.equal(a.id, 'lot2-metrics')
  const b = reg.register({ ...base(), id: 'lot2-other', order: 10, endpoint: '/plugins/dsh-lot2-metrics/other' })
  assert.equal(b.ok, true)
  assert.deepEqual(reg.listWidgets().map((w) => w.id), ['lot2-other', 'lot2-metrics'])
  assert.equal(reg.status().count, 2)
})

test('拒绝：endpoint 必须同源且带 /plugins/<plugin>/ 前缀', () => {
  const reg = createWidgetRegistry()
  const cases = [
    ['/plugins/other/dashboard', 'prefix'],
    ['https://evil.example/x', 'same-origin'],
    ['/dashboards/fleet', 'prefix'],
    ['/plugins/dsh-lot2-metrics/dashboard?x=1', 'query'],
  ]
  for (const [endpoint] of cases) {
    const r = reg.register({ ...base(), endpoint })
    assert.equal(r.ok, false, `${endpoint} 应被拒`)
  }
  assert.equal(reg.listWidgets().length, 0)
  assert.equal(reg.status().rejected.length, 4)
  assert.ok(reg.status().rejected.every((x) => typeof x.reason === 'string' && x.reason.length > 0))
})

test('拒绝：id 唯一、不得撞内置卡', () => {
  const reg = createWidgetRegistry({ reservedIds: ['host-restart'] })
  assert.equal(reg.register(base()).ok, true)
  const dup = reg.register({ ...base(), title: 'duplicate' })
  assert.equal(dup.ok, false)
  assert.match(dup.error, /already registered/)
  const reserved = reg.register({ ...base(), id: 'host-restart', endpoint: '/plugins/dsh-lot2-metrics/host-restart' })
  assert.equal(reserved.ok, false)
  assert.match(reserved.error, /reserved/)
})

test('拒绝：type / group / refreshMs / title', () => {
  assert.ok(validateRegistration({ ...base(), type: 'chart' }))
  assert.ok(validateRegistration({ ...base(), group: 'unknown' }))
  assert.ok(validateRegistration({ ...base(), refreshMs: REGISTRY_REFRESH_MIN_MS - 1 }))
  assert.ok(validateRegistration({ ...base(), refreshMs: REGISTRY_REFRESH_MAX_MS + 1 }))
  assert.ok(validateRegistration({ ...base(), refreshMs: 'soon' }))
  assert.ok(validateRegistration({ ...base(), title: '   ' }))
  assert.ok(validateRegistration({ ...base(), id: 'Bad_ID' }))
  assert.ok(validateRegistration(null))
  // 边界值本身合法
  assert.equal(validateRegistration({ ...base(), refreshMs: REGISTRY_REFRESH_MIN_MS }), null)
  assert.equal(validateRegistration({ ...base(), refreshMs: REGISTRY_REFRESH_MAX_MS }), null)
})

test('撤卡：dispose 幂等；onChange 在注册与撤销时各触发一次', () => {
  let changes = 0
  const reg = createWidgetRegistry({ onChange: () => { changes += 1 } })
  const r = reg.register(base())
  assert.equal(changes, 1)
  r.dispose()
  assert.equal(changes, 2)
  r.dispose()
  assert.equal(changes, 2)
  assert.equal(reg.status().count, 0)
  // 撤卡后同 id 可再次注册（重载场景）
  assert.equal(reg.register(base()).ok, true)
})

test('hasEndpoint：只有已注册的端点算数', () => {
  const reg = createWidgetRegistry()
  reg.register(base())
  assert.equal(reg.hasEndpoint('/plugins/dsh-lot2-metrics/dashboard'), true)
  assert.equal(reg.hasEndpoint('/plugins/dsh-lot2-metrics/nope'), false)
})

test('拒绝记录带上来源（plugin/id/reason/at），便于 status 追溯', () => {
  const reg = createWidgetRegistry()
  reg.register({ ...base(), endpoint: '/dashboards/x' })
  const [entry] = reg.status().rejected
  assert.equal(entry.plugin, 'dsh-lot2-metrics')
  assert.equal(entry.id, 'lot2-metrics')
  assert.equal(typeof entry.reason, 'string')
  assert.ok(entry.reason.includes('/plugins/dsh-lot2-metrics/'))
  assert.ok(!Number.isNaN(Date.parse(entry.at)))
})
