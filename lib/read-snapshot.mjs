export async function readSnapshot(etag, signal) {
  const timeout = AbortSignal.timeout(15000)
  const response = await fetch('/dashboards/snapshot', {
    headers: etag ? { 'if-none-match': etag } : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (response.status === 304 && etag) return null
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = await response.json()
  if (!Array.isArray(body?.widgets) || !body.widgets.every(widget => typeof widget?.id === 'string' && typeof widget.type === 'string')) {
    throw new Error('Invalid dashboard snapshot')
  }
  return { widgets: body.widgets, etag: response.headers.get('etag') }
}
