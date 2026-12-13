export function createSnapshotReader(read, publish, fail) {
  let etag = null
  let inFlight = null
  let queued = false
  let disposed = false

  const load = async () => {
    if (disposed || inFlight) return
    const controller = new AbortController()
    inFlight = controller
    try {
      do {
        queued = false
        let next
        try {
          next = await read(etag, controller.signal)
        } catch (error) {
          if (!controller.signal.aborted) fail(error)
          continue
        }
        if (controller.signal.aborted) return
        if (next !== null) etag = next.etag
        publish(next)
      } while (queued && !controller.signal.aborted)
    } finally {
      if (inFlight === controller) inFlight = null
    }
  }

  return {
    load,
    refresh() {
      if (inFlight) queued = true
      else return load()
    },
    afterSave() {
      inFlight?.abort()
      inFlight = null
      etag = null
      return load()
    },
    dispose() {
      disposed = true
      inFlight?.abort()
    },
  }
}
