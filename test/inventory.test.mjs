import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  collectInventoryHardware,
  collectInventoryServices,
  collectInventoryAgents,
  collectInventoryAlerts,
  alertCellFor,
  readInventoryHost,
} from '../index.mjs'

/**
 * 夹具：三台的 latest.json 放在临时根目录（DSH_DASHBOARDS_STORAGE_ROOT），
 * 生产读路径不变。每个用例只描述"某台坏了会怎样"，断言必须能区分
 * missing / bad-json / incompatible-v / remote-not-ok / stale 五态——
 * 它们都"没有数字"，但处置完全不同（V2：缺值不是 0，未知不是失败）。
 */

const HOSTS = ['Echers-Mbp', 'm3', 'win']
const nowIso = (offsetSec = 30) => new Date(Date.now() - offsetSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')

function makeDoc(hostKey, patch = {}) {
  const base = {
    v: 1,
    hostKey,
    host: hostKey === 'win' ? 'DESKTOP-R45553O' : hostKey,
    platform: hostKey === 'win' ? 'win32' : 'darwin',
    capturedAt: nowIso(),
    capturedAtEpoch: Math.floor(Date.now() / 1000) - 30,
    elapsedMs: 100,
    ok: true,
    coverage: {
      system: true, agents: true, packages: true, dshPlugins: true,
      mcpServers: true, skills: true, services: true, ports: true,
    },
    summary: {
      agentsTotal: 7,
      agentsInstalled: 2,
      packages: 1,
      dshPlugins: 2,
      dshPluginsEnabled: 2,
      mcpServers: 3,
      skills: 4,
      services: { running: 1, exited: 1, failed: 1, disabled: 0, neverRun: 0 },
      servicesTotal: 3,
      listeningPorts: 5,
      keyPortsListening: 1,
    },
    tables: {
      system: [{
        hostname: hostKey, model: 'MacBookPro18,1', osName: 'macOS', osVersion: '27.2.1',
        osBuild: '26B131', arch: 'arm64', kernel: '27.2.0', uptimeSec: 3600,
        memTotalBytes: 34359738368, diskTotalBytes: 494384795648, diskFreeBytes: 53687091200,
        batteryPct: 80, batteryState: 'ac',
      }],
      agents: [
        { name: 'claude', command: 'claude', installed: true, version: '2.1.333', authAgeSec: null, authSource: 'keychain-unknown', status: 'keychain-unknown' },
        { name: 'codex', command: 'codex', installed: true, version: '0.172.0', authAgeSec: 3600, authSource: 'file', status: 'ok' },
        { name: 'gemini', command: 'gemini', installed: false, version: null, authAgeSec: null, authSource: null, status: 'not-installed' },
      ],
      packages: [{ manager: 'brew', name: 'node', version: '26.12.1', scope: 'global', category: 'toolchain' }],
      dshPlugins: [
        { name: 'dsh-x', version: '0.1.0', spec: 'link:/secret/path', source: 'link', enabled: true, profiles: ['desktop'], disabledIn: [] },
        { name: 'dsh-y', version: '0.2.0', spec: 'github:a/b#c', source: 'github', enabled: false, profiles: ['desktop'], disabledIn: ['desktop'] },
      ],
      mcpServers: [{ name: 'm1', source: 'claude', configured: true, status: 'configured' }],
      skills: [],
      services: [
        { name: 'svc-a', kind: 'launchd', status: 'running', detail: 'pid 1', pid: 1, lastExitCode: 0, key: true },
        { name: 'svc-b', kind: 'launchd', status: 'failed', detail: 'last exit 1', pid: null, lastExitCode: 1, key: false },
        { name: 'svc-c', kind: 'launchd', status: 'exited', detail: 'last exit 0', pid: null, lastExitCode: 0, key: false },
      ],
      ports: [],
    },
    errors: [],
  }
  return { ...base, ...patch }
}

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-inv-'))
  return root
}
function writeHost(root, hostKey, doc) {
  const dir = join(root, hostKey, 'inventory')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'latest.json'), typeof doc === 'string' ? doc : JSON.stringify(doc))
}
function writeSample(root, hostKey, line) {
  const dir = join(root, hostKey, 'samples')
  mkdirSync(dir, { recursive: true })
  const d = new Date()
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  writeFileSync(join(dir, `${day}.jsonl`), JSON.stringify(line) + '\n')
}

/** 每条用例自建根目录，用例结束恢复 env。 */
function withRoot(fn) {
  const root = makeRoot()
  const prev = process.env.DSH_DASHBOARDS_STORAGE_ROOT
  process.env.DSH_DASHBOARDS_STORAGE_ROOT = root
  try {
    fn(root)
  } finally {
    if (prev === undefined) delete process.env.DSH_DASHBOARDS_STORAGE_ROOT
    else process.env.DSH_DASHBOARDS_STORAGE_ROOT = prev
    rmSync(root, { recursive: true, force: true })
  }
}

test('hardware：三台固定顺序、实时值与 inventory 型号合并', () => {
  withRoot((root) => {
    for (const h of HOSTS) writeHost(root, h, makeDoc(h))
    writeSample(root, 'Echers-Mbp', { ts: nowIso(10), host: 'Echers-Mbp', load1: 1.5, cpuUsedPct: 12.5, memUsedPct: 55.5, diskUsedPct: 70 })
    const d = collectInventoryHardware()
    assert.deepEqual(d.tables.map((t) => t.name), ['hardware'])
    const t = d.tables[0]
    assert.equal(t.rows.length, 3)
    assert.deepEqual(t.rows.map((r) => r.hostKey), HOSTS)
    // 型号来自 inventory；实时值来自心跳样本（只有 M1 有）
    assert.equal(t.rows[0].model, 'MacBookPro18,1')
    assert.equal(t.rows[0].cpu, '12.5%')
    assert.equal(t.rows[1].cpu, null)
    // 列形状是契约
    assert.ok(t.columns.every((c) => typeof c.key === 'string' && typeof c.label === 'string'))
  })
})

test('hardware：缺文件 → state=missing 且数字全 null（不写 0）', () => {
  withRoot((root) => {
    writeHost(root, 'Echers-Mbp', makeDoc('Echers-Mbp'))
    writeHost(root, 'm3', makeDoc('m3'))
    const d = collectInventoryHardware()
    const win = d.tables[0].rows.find((r) => r.hostKey === 'win')
    assert.equal(win.state, 'missing')
    assert.equal(win.model, null)
    assert.equal(win.mem, null)
    assert.equal(win.cpu, null)
    assert.equal(win.reason, 'missing')
    assert.equal(d.hosts.find((h) => h.hostKey === 'win').state, 'missing')
  })
})

test('hardware：坏 JSON → ok:false + reason=bad-json（不是 0）', () => {
  withRoot((root) => {
    writeHost(root, 'Echers-Mbp', makeDoc('Echers-Mbp'))
    writeHost(root, 'm3', '{broken json')
    const d = collectInventoryHardware()
    const m3 = d.tables[0].rows.find((r) => r.hostKey === 'm3')
    assert.equal(m3.state, 'error')
    assert.equal(m3.reason, 'bad-json')
    assert.equal(m3.model, null)
    assert.equal(d.hosts.find((h) => h.hostKey === 'm3').ok, false)
  })
})

test('hardware：未知 v → 契约不兼容，不渲染任何数字', () => {
  withRoot((root) => {
    writeHost(root, 'Echers-Mbp', makeDoc('Echers-Mbp'))
    writeHost(root, 'm3', makeDoc('m3', { v: 2 }))
    const inv = readInventoryHost('m3')
    assert.equal(inv.ok, false)
    assert.equal(inv.reason, 'incompatible-v')
    const d = collectInventoryHardware()
    const m3 = d.tables[0].rows.find((r) => r.hostKey === 'm3')
    assert.equal(m3.state, 'error')
    assert.equal(m3.model, null)
    assert.equal(m3.os, null)
    assert.equal(m3.mem, null)
  })
})

test('services：ok:false 的主机不出行；summary 标 ok:false', () => {
  withRoot((root) => {
    writeHost(root, 'Echers-Mbp', makeDoc('Echers-Mbp'))
    writeHost(root, 'm3', makeDoc('m3', { ok: false, tables: { system: [], agents: [], packages: [], dshPlugins: [], mcpServers: [], skills: [], services: [], ports: [] } }))
    const d = collectInventoryServices()
    const hostsWithRows = new Set(d.tables[0].rows.map((r) => r.hostKey))
    assert.equal(hostsWithRows.has('m3'), false)
    const m3 = d.summary.find((s) => s.hostKey === 'm3')
    assert.equal(m3.ok, false)
    assert.equal(m3.reason, 'remote-not-ok')
    assert.equal(m3.services, null)
    // 正常主机的 3 行都在，key/failed 标记保留
    const rows = d.tables[0].rows.filter((r) => r.hostKey === 'Echers-Mbp')
    assert.equal(rows.length, 3)
    assert.equal(rows.find((r) => r.name === 'svc-a').key, true)
    assert.equal(rows.find((r) => r.name === 'svc-b').status, 'failed')
  })
})

test('services：summary.services 三态计数来自采集端，不在插件里重算', () => {
  withRoot((root) => {
    writeHost(root, 'Echers-Mbp', makeDoc('Echers-Mbp'))
    const d = collectInventoryServices()
    const s = d.summary.find((x) => x.hostKey === 'Echers-Mbp')
    assert.deepEqual(s.services, { running: 1, exited: 1, failed: 1, disabled: 0, neverRun: 0 })
    assert.equal(s.total, 3)
  })
})

test('降级文档（capturedAt:null）⇒ remote-not-ok + ageSec null（不是 1970）', () => {
  withRoot((root) => {
    writeHost(root, 'm3', {
      v: 1, hostKey: 'm3', host: 'm3', platform: 'darwin',
      capturedAt: null, capturedAtEpoch: null, degradedAt: '2026-12-10T06:00:00Z',
      ok: false, partial: true,
      coverage: { system: false, agents: false, packages: false, dshPlugins: false, mcpServers: false, skills: false, services: false, ports: false },
      summary: null,
      tables: { system: [], agents: [], packages: [], dshPlugins: [], mcpServers: [], skills: [], services: [], ports: [] },
      errors: [{ table: '*', kind: 'degraded', msg: '/Users/someone/secret/path' }],
    })
    const inv = readInventoryHost('m3')
    assert.equal(inv.ok, false)
    assert.equal(inv.reason, 'remote-not-ok')
    assert.equal(inv.ageSec, null)
    assert.equal(inv.stale, true)
    // errors 只透出 {table,kind}，不把 msg（可能含路径）送进 UI
    assert.deepEqual(inv.errors, [{ table: '*', kind: 'degraded' }])
  })
})

test('v1 但缺 tables/summary ⇒ bad-shape（不是“三行都空”）', () => {
  withRoot((root) => {
    const doc = makeDoc('m3')
    doc.tables = null
    writeHost(root, 'm3', doc)
    const inv = readInventoryHost('m3')
    assert.equal(inv.ok, false)
    assert.equal(inv.reason, 'bad-shape')
  })
})

test('services：runs / lastRunAt 透出（macOS 只有 runs，Windows 有时间）', () => {
  withRoot((root) => {
    const doc = makeDoc('m3')
    doc.tables.services[0].runs = 12
    doc.tables.services[1].runs = 3
    doc.tables.services[1].lastRunAt = new Date(Date.now() - 3600e3).toISOString()
    writeHost(root, 'm3', doc)
    const d = collectInventoryServices()
    const a = d.tables[0].rows.find((r) => r.name === 'svc-a')
    const b = d.tables[0].rows.find((r) => r.name === 'svc-b')
    assert.equal(a.runs, 12)
    assert.equal(a.lastRun, null) // launchd 没有“上次运行时间”，只给次数
    assert.equal(b.runs, 3)
    assert.match(b.lastRun, /小时前/)
    const cols = d.tables[0].columns.map((c) => c.key)
    assert.ok(cols.includes('lastRun'))
    assert.ok(cols.includes('runs'))
  })
})

test('coverage=false + errors 透传：部分行仍保留，缺口可见', () => {
  withRoot((root) => {
    const doc = makeDoc('m3', { partial: true })
    doc.coverage.packages = false
    doc.errors = [{ table: 'packages', kind: 'bad-json', msg: '/abs/path' }]
    writeHost(root, 'm3', doc)
    const d = collectInventoryServices()
    const host = d.hosts.find((h) => h.hostKey === 'm3')
    assert.equal(host.coverage.packages, false)
    assert.equal(host.partial, true)
    assert.deepEqual(host.errors, [{ table: 'packages', kind: 'bad-json' }])
    assert.equal(d.tables[0].rows.filter((r) => r.hostKey === 'm3').length, 3)
  })
})

test('agents：7×3 矩阵、M1 插件表只保留 source 类型、计数表三行', () => {
  withRoot((root) => {
    for (const h of HOSTS) writeHost(root, h, makeDoc(h))
    const d = collectInventoryAgents()
    const names = d.tables.map((t) => t.name)
    assert.deepEqual(names, ['agent-matrix', 'dsh-plugins', 'inventory-counts'])
    const matrix = d.tables[0]
    assert.equal(matrix.rows.length, 7)
    assert.deepEqual(Object.keys(matrix.rows[0]), ['agent', ...HOSTS])
    const claude = matrix.rows.find((r) => r.agent === 'claude')
    assert.equal(claude['Echers-Mbp'].status, 'done')
    assert.equal(claude['Echers-Mbp'].text, '2.1.333 · Keychain')
    const gemini = matrix.rows.find((r) => r.agent === 'gemini')
    assert.equal(gemini['Echers-Mbp'].text, '—')
    // 插件表：只有 source 类型，绝不带本机绝对路径（spec）
    const plugins = d.tables[1]
    assert.equal(plugins.rows.length, 2)
    for (const p of plugins.rows) {
      assert.deepEqual(Object.keys(p).sort(), ['enabled', 'name', 'source', 'version'])
      assert.equal(JSON.stringify(p).includes('/secret/path'), false)
    }
    const counts = d.tables[2]
    assert.deepEqual(counts.rows.map((r) => r.hostKey), HOSTS)
    assert.equal(counts.rows[0].mcpServers, 1)
    assert.equal(counts.rows[0].skills, 4)
  })
})

test('stale：capturedAt 超过 10 分钟标 stale（数字仍显示）', () => {
  withRoot((root) => {
    writeHost(root, 'Echers-Mbp', makeDoc('Echers-Mbp', { capturedAt: nowIso(11 * 60) }))
    const inv = readInventoryHost('Echers-Mbp')
    assert.equal(inv.ok, true)
    assert.equal(inv.stale, true)
    const d = collectInventoryHardware()
    const row = d.tables[0].rows.find((r) => r.hostKey === 'Echers-Mbp')
    assert.equal(row.state, 'stale')
    assert.equal(row.model, 'MacBookPro18,1') // stale 不等于隐藏数字
  })
})

test('tables 形状：每张表都有 name/title/columns/rows，rows 是数组', () => {
  withRoot((root) => {
    for (const h of HOSTS) writeHost(root, h, makeDoc(h))
    for (const collect of [collectInventoryHardware, collectInventoryServices, collectInventoryAgents]) {
      const d = collect()
      assert.ok(Array.isArray(d.tables) && d.tables.length > 0)
      for (const t of d.tables) {
        assert.equal(typeof t.name, 'string')
        assert.equal(typeof t.title, 'string')
        assert.ok(Array.isArray(t.columns) && Array.isArray(t.rows))
      }
    }
  })
})

test('主机顺序固定：Echers-Mbp / m3 / win（不按字母排序，便于稳定对照）', () => {
  withRoot((root) => {
    for (const h of HOSTS) writeHost(root, h, makeDoc(h))
    assert.deepEqual(collectInventoryHardware().hosts.map((h) => h.hostKey), HOSTS)
    assert.deepEqual(collectInventoryServices().hosts.map((h) => h.hostKey), HOSTS)
    assert.deepEqual(collectInventoryAgents().hosts.map((h) => h.hostKey), HOSTS)
  })
})

test('hardware：inventory 缺失时实时心跳仍显示（型号 null，CPU 不 null）', () => {
  withRoot((root) => {
    // win 没有 inventory，但有心跳样本 —— 卡片应仍能看到实时值，只是型号/OS 为 —
    writeSample(root, 'win', { ts: nowIso(5), host: 'DESKTOP-R45553O', load1: 0.2, cpuUsedPct: 7, memUsedPct: 73, diskUsedPct: 70 })
    const d = collectInventoryHardware()
    const win = d.tables[0].rows.find((r) => r.hostKey === 'win')
    assert.equal(win.state, 'missing')
    assert.equal(win.model, null)
    assert.equal(win.cpu, '7.0%')
    assert.equal(win.memPct, '73.0%')
  })
})

test('全部缺失：三行都是 missing，绝不出现 0', () => {
  withRoot(() => {
    const d = collectInventoryHardware()
    assert.deepEqual(d.tables[0].rows.map((r) => r.state), ['missing', 'missing', 'missing'])
    for (const r of d.tables[0].rows) {
      assert.equal(r.model, null)
      assert.equal(r.mem, null)
    }
    assert.deepEqual(collectInventoryServices().tables[0].rows, [])
  })
})

test('告警台账：只读最近变化 + resume，坏行跳过；缺文件=空表', () => {
  withRoot((root) => {
    writeFileSync(join(root, 'alerts.jsonl'), [
      JSON.stringify({ ts: '2026-12-10T06:00:00Z', host: 'm3', changes: [{ metric: 'diskUsedPct', from: 'warn', to: 'critical', value: 94 }] }),
      'not-json',
      JSON.stringify({ ts: '2026-12-10T07:00:00Z', host: 'win', changes: [], resume: { gapSec: 430 } }),
    ].join('\n') + '\n')
    const rows = collectInventoryAlerts().tables[0].rows
    assert.equal(rows.length, 2)
    assert.equal(rows[0].host, 'win')
    assert.equal(rows[0].metric, '采样中断')
    assert.equal(rows[1].metric, '磁盘')
    assert.equal(rows[1].to, 'critical')
  })
  withRoot(() => {
    assert.deepEqual(collectInventoryAlerts().tables[0].rows, [])
  })
})

test('当前告警：critical 红、状态过期判不了、缺文件 —', () => {
  withRoot((root) => {
    const dir = join(root, 'm3')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'alert-state.json'), JSON.stringify({
      ts: new Date().toISOString(),
      states: { cpuUsedPct: { state: 'ok', value: 4 }, diskUsedPct: { state: 'critical', value: 94 } },
    }))
    const cell = alertCellFor('m3')
    assert.equal(cell.status, 'error')
    assert.match(cell.text, /磁盘 94/)

    writeFileSync(join(dir, 'alert-state.json'), JSON.stringify({
      ts: new Date(Date.now() - 3600e3).toISOString(),
      states: { diskUsedPct: { state: 'critical', value: 94 } },
    }))
    const stale = alertCellFor('m3')
    assert.equal(stale.status, 'idle')
    assert.match(stale.text, /过期/)

    assert.equal(alertCellFor('nope').text, '—')
  })
})

test('host 登记表：加第四台只改 hosts.json（顺序即展示顺序）', () => {
  withRoot((root) => {
    writeFileSync(join(root, 'hosts.json'), JSON.stringify({
      v: 1,
      hosts: [{ key: 'm3' }, { key: 'win' }, { key: 'Echers-Mbp' }, { key: 'm4', label: '第四台' }],
    }))
    const rows = collectInventoryHardware().tables[0].rows
    assert.deepEqual(rows.map((r) => r.hostKey), ['m3', 'win', 'Echers-Mbp', 'm4'])
    assert.equal(rows[3].state, 'missing') // 没快照不写 0
  })
})
