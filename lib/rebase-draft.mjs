function uniqueBy(rows, key) {
  const entries = new Map()
  for (const row of rows) {
    const id = row?.[key]
    if (typeof id !== 'string' || !id.trim() || entries.has(id)) return null
    entries.set(id, row)
  }
  return entries
}

export function validTarget(target) {
  if (typeof target?.name !== 'string' || !target.name || target.name !== target.name.trim()) return false
  if (target.url !== undefined) return typeof target.url === 'string' && target.url.trim() !== '' && target.port === undefined
  return Number.isInteger(target.port) && target.port > 0 && target.port <= 65535
    && (target.host === undefined || (typeof target.host === 'string' && target.host.trim() !== ''))
}

function sameTarget(left, right) {
  return left.url === right.url && left.port === right.port && (left.host ?? '127.0.0.1') === (right.host ?? '127.0.0.1')
}

function sameWidget(left, right) {
  return ['title', 'type', 'endpoint', 'refreshMs'].every(key => left[key] === right[key])
}

function changes(base, draft, latest, key, equal) {
  const original = uniqueBy(base, key)
  const pending = uniqueBy(draft, key)
  const current = uniqueBy(latest, key)
  if (!original || !pending || !current) return null
  const changed = candidate => [...new Set([...original.keys(), ...candidate.keys()])].filter(id =>
    !original.has(id) || !candidate.has(id) || !equal(original.get(id), candidate.get(id)))
  const local = changed(pending)
  const remote = changed(current)
  const remoteKeys = new Set(remote)
  return { local, remote, overlap: local.filter(id => remoteKeys.has(id)) }
}

export function summarizeTargetConflict(base, draft, latest) {
  if (![base, draft, latest].every(rows => Array.isArray(rows) && rows.every(validTarget))) return null
  return changes(base, draft, latest, 'name', sameTarget)
}

export function summarizeWidgetConflict(base, draft, latest) {
  return changes(base, draft, latest, 'id', sameWidget)
}

export function rebaseTargets(base, draft, latest) {
  if (![base, draft, latest].every(rows => Array.isArray(rows) && rows.every(validTarget))) return null
  const original = uniqueBy(base, 'name')
  const local = uniqueBy(draft, 'name')
  const remote = uniqueBy(latest, 'name')
  if (!original || !local || !remote || draft.length === 0) return null
  for (const [name, previous] of original) {
    const target = local.get(name)
    if (target && sameTarget(previous, target)) continue
    const current = remote.get(name)
    if (current && sameTarget(current, previous)) remote.delete(name)
    else if (current || target) return null
  }
  for (const [name, target] of local) {
    if (remote.has(name)) {
      if (!original.has(name) && !sameTarget(remote.get(name), target)) return null
    } else if (!original.has(name) || !sameTarget(original.get(name), target)) {
      remote.set(name, target)
    }
  }
  return remote.size ? [...remote.values()] : null
}

export function rebaseRemovals(base, removed, latest) {
  const original = uniqueBy(base, 'id')
  const remote = uniqueBy(latest, 'id')
  if (!original || !remote) return null
  const remaining = new Set()
  for (const id of removed) {
    if (!remote.has(id)) continue
    const previous = original.get(id)
    if (!previous || !sameWidget(previous, remote.get(id))) return null
    remaining.add(id)
  }
  return remaining
}
