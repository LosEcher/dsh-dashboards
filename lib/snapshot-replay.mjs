import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { indexSnapshot } from './snapshot-changes.mjs'

function identity(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('base64url')
}

export function makePatch(previous, current) {
  const before = indexSnapshot(previous)
  const after = indexSnapshot(current)
  const { widgets, ...meta } = current
  return {
    base: identity(previous), target: identity(current), meta,
    order: [...after.keys()],
    changed: widgets.filter(widget => before.get(widget.id)?.json !== after.get(widget.id).json),
  }
}

export function restoreSnapshot(previous, patch) {
  if (!previous || !patch || patch.base !== identity(previous)) return null
  if (!Array.isArray(patch.order) || !Array.isArray(patch.changed) || !patch.meta || typeof patch.meta !== 'object') return null
  const ids = new Set(patch.order)
  if (ids.size !== patch.order.length) return null
  const cards = new Map(previous.widgets.map(widget => [widget.id, widget]))
  const seen = new Set()
  for (const widget of patch.changed) {
    if (!ids.has(widget?.id) || seen.has(widget.id)) return null
    seen.add(widget.id)
    cards.set(widget.id, widget)
  }
  if (patch.order.some(id => !cards.has(id))) return null
  const body = { ...patch.meta, widgets: patch.order.map(id => cards.get(id)) }
  return identity(body) === patch.target ? body : null
}

export function replaySnapshot(previous, current) {
  const full = JSON.stringify(current)
  const fullGzip = gzipSync(full).length
  if (!previous) return { mode: 'initial', fullGzip, sentGzip: fullGzip }
  const start = performance.now()
  const encoded = JSON.stringify(makePatch(previous, current))
  const built = performance.now()
  const restored = restoreSnapshot(previous, JSON.parse(encoded))
  const end = performance.now()
  if (!restored || JSON.stringify(restored) !== full) throw new Error('snapshot reconstruction mismatch')
  const patchGzip = gzipSync(encoded).length
  return {
    mode: patchGzip < fullGzip ? 'patch' : 'full', fullGzip, patchGzip,
    sentGzip: Math.min(fullGzip, patchGzip),
    buildMs: Number((built - start).toFixed(3)), restoreMs: Number((end - built).toFixed(3)),
  }
}
