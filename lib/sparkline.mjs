/**
 * Pure geometry for compact SVG sparklines.
 *
 * x keeps the original sample index: null/NaN samples are gaps, not removed
 * points, so idle windows stay visible instead of compressing time. With a
 * `domain`, every series in a chart shares one value scale; without one each
 * series keeps its historical auto-scale behaviour.
 */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function buildSparkline(values, { width = 300, height = 56, pad = 3, domain } = {}) {
  if (!Array.isArray(values) || values.length === 0) {
    return { segments: [], lastPoint: null, lastValue: null, lastMissing: false, domain: null }
  }

  const nums = values.filter(finiteNumber)
  if (nums.length === 0) {
    return { segments: [], lastPoint: null, lastValue: null, lastMissing: true, domain: null }
  }

  let min
  let max
  if (domain && Number.isFinite(domain.min) && Number.isFinite(domain.max) && domain.max > domain.min) {
    min = domain.min
    max = domain.max
  } else {
    min = Math.min(...nums, 0)
    max = Math.max(...nums, 1e-6)
    if (!(max > min)) max = min + 1
  }

  const range = max - min
  const n = values.length
  const left = pad
  const right = width - pad
  const top = pad
  const bottom = height - pad
  const xFor = (i) => (n <= 1 ? width / 2 : left + (i / (n - 1)) * (right - left))
  const yFor = (v) => bottom - ((v - min) / range) * (bottom - top)

  const segments = []
  let current = []
  let lastPoint = null
  let lastIndex = -1

  values.forEach((raw, i) => {
    if (!finiteNumber(raw)) {
      if (current.length) {
        segments.push(current)
        current = []
      }
      return
    }
    const point = {
      x: Number(xFor(i).toFixed(3)),
      y: Number(yFor(raw).toFixed(3)),
      value: raw,
      index: i,
    }
    current.push(point)
    lastPoint = point
    lastIndex = i
  })
  if (current.length) segments.push(current)

  return {
    segments,
    lastPoint,
    lastValue: lastPoint ? lastPoint.value : null,
    lastMissing: lastIndex !== n - 1,
    domain: { min, max },
  }
}
