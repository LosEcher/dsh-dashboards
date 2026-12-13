import { snapshotEtag } from './etag.mjs'

export function indexSnapshot(body) {
  if (!Array.isArray(body?.widgets)) throw new Error('invalid widget list')
  const cards = new Map()
  for (const widget of body.widgets) {
    const id = widget?.id
    if (typeof id !== 'string' || !id || cards.has(id)) throw new Error('missing or duplicate widget id')
    const json = JSON.stringify(widget)
    cards.set(id, { tag: snapshotEtag([widget]), json, bytes: Buffer.byteLength(json) })
  }
  return cards
}

export function snapshotChanges(previous, current) {
  let added = 0
  let changed = 0
  let changedBytes = 0
  let jsonChanged = 0
  let jsonChangedBytes = 0
  let cardBytes = 0
  for (const [id, card] of current) {
    const old = previous.get(id)
    cardBytes += card.bytes
    if (!old) added++
    if (old?.tag !== card.tag) {
      changed++
      changedBytes += card.bytes
    }
    if (old?.json !== card.json) {
      jsonChanged++
      jsonChangedBytes += card.bytes
    }
  }
  const removed = previous.size + added - current.size
  const retained = [...previous.keys()].filter(id => current.has(id))
  const reordered = [...current.keys()].filter(id => previous.has(id)).some((id, index) => id !== retained[index])
  return { added, removed, reordered, changed, changedBytes, jsonChanged, jsonChangedBytes, cardBytes }
}
