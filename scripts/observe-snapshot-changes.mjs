import { setTimeout as delay } from 'node:timers/promises'
import { indexSnapshot, snapshotChanges } from '../lib/snapshot-changes.mjs'
import { replaySnapshot } from '../lib/snapshot-replay.mjs'

const endpoint = 'http://127.0.0.1:3080/dashboards/snapshot'
const samples = Number(process.argv[2] ?? 5)

async function observe() {
  if (!Number.isInteger(samples) || samples < 2 || samples > 60) throw new Error('expected 2–60 samples')
  let previous = null
  let baseline = null
  const replay = process.argv.includes('--replay')
  let etag = null
  let lastStart = 0
  for (let index = 0; index < samples; index++) {
    if (index) await delay(Math.max(0, 15000 - (performance.now() - lastStart)))
    lastStart = performance.now()
    const at = new Date().toISOString()
    const response = await fetch(endpoint, {
      headers: etag ? { 'if-none-match': etag } : {},
      signal: AbortSignal.timeout(15000), redirect: 'error',
    })
    const status = response.status
    if (status === 304 && previous && etag) {
      console.log(JSON.stringify({ at, status, cards: previous.size, bodyBytes: 0 }))
      continue
    }
    if (status !== 200) throw new Error(`HTTP ${status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    let body
    try { body = JSON.parse(bytes.toString('utf8')) } catch { throw new Error('invalid snapshot JSON') }
    const current = indexSnapshot(body)
    const delta = previous ? snapshotChanges(previous, current) : null
    const comparison = replay ? replaySnapshot(baseline, body) : undefined
    console.log(JSON.stringify({ at, status, cards: current.size, bodyBytes: bytes.length, delta, comparison }))
    if (replay) baseline = body
    etag = response.headers.get('etag')
    previous = current
  }
}

observe().catch(error => {
  console.error('cannot judge snapshot changes:', error.message)
  process.exitCode = error.message === 'snapshot reconstruction mismatch' ? 1 : 2
})
