/**
 * Quasar vNext — Pure OKLab Perceptual Gradient Sequence Classifier
 *
 * Standalone, AST-agnostic gradient detection over `#rrggbb` color sequences.
 * Zero dependency on legacy `Analysis/` or `GreenNode`/`RedNode`.
 */

import { hexToOklabCached, hexToRgb, mixOklabToHex, perceptualDistanceOklab } from '../Utils/ColorMath'

const MIN_SEQUENCE_LENGTH = 3
const SIGMOID_STEEPNESS = 6
const SEQUENCE_CACHE_LIMIT = 1024

interface GradientStop {
  readonly color: string
  readonly position: number
}

interface GradientMetrics {
  readonly uniformSpacing: boolean
  readonly monotonic: boolean
  readonly plateauCount: number
  readonly maxPerceptualError: number
  readonly stopCount: number
  readonly maxStepDelta: number
  readonly avgStepDelta: number
}

const stopsCache = new Map<string, GradientStop[]>()
const metricsCache = new Map<string, GradientMetrics>()

function sigmoid(x: number, k: number): number {
  return 1 / (1 + Math.exp(-x * k))
}

function detectStops(colors: string[]): GradientStop[] {
  const key = colors.join(',')
  const cached = stopsCache.get(key)
  if (cached !== undefined) return cached

  const n = colors.length
  if (n <= 2) {
    return colors.map((c, i) => ({ color: c, position: n === 1 ? 0 : i / (n - 1) }))
  }

  const oklab = colors.map(c => hexToOklabCached(c))
  const rgb = colors.map(h => {
    const [r, g, b] = hexToRgb(h)
    return [r / 255, g / 255, b / 255]
  })

  const deltas: number[] = []
  for (let i = 1; i < n; i++) {
    deltas.push(perceptualDistanceOklab(oklab[i - 1], oklab[i]))
  }

  const detectedIndices = new Set<number>([0, n - 1])
  for (let i = 1; i < n - 1; i++) {
    const curr = deltas[i]
    const prev = deltas[i - 1]
    if (curr > prev * 1.5 && curr > 0.08) detectedIndices.add(i)
  }

  function checkChord(startIdx: number, endIdx: number): void {
    if (endIdx - startIdx <= 1) return
    const aR = rgb[startIdx], bR = rgb[endIdx]
    const abRLenSq = (bR[0] - aR[0]) ** 2 + (bR[1] - aR[1]) ** 2 + (bR[2] - aR[2]) ** 2
    const aO = oklab[startIdx], bO = oklab[endIdx]
    const abOLenSq = (bO[0] - aO[0]) ** 2 + (bO[1] - aO[1]) ** 2 + (bO[2] - aO[2]) ** 2

    let maxDev = 0
    let maxIdx = -1
    for (let i = startIdx + 1; i < endIdx; i++) {
      let dR = 0
      if (abRLenSq > 1e-7) {
        const tR = Math.max(0, Math.min(1, ((rgb[i][0] - aR[0]) * (bR[0] - aR[0]) + (rgb[i][1] - aR[1]) * (bR[1] - aR[1]) + (rgb[i][2] - aR[2]) * (bR[2] - aR[2])) / abRLenSq))
        dR = Math.hypot(rgb[i][0] - (aR[0] + tR * (bR[0] - aR[0])), rgb[i][1] - (aR[1] + tR * (bR[1] - aR[1])), rgb[i][2] - (aR[2] + tR * (bR[2] - aR[2])))
      } else {
        dR = Math.hypot(rgb[i][0] - aR[0], rgb[i][1] - aR[1], rgb[i][2] - aR[2])
      }
      let dO = 0
      if (abOLenSq > 1e-7) {
        const tO = Math.max(0, Math.min(1, ((oklab[i][0] - aO[0]) * (bO[0] - aO[0]) + (oklab[i][1] - aO[1]) * (bO[1] - aO[1]) + (oklab[i][2] - aO[2]) * (bO[2] - aO[2])) / abOLenSq))
        dO = Math.hypot(oklab[i][0] - (aO[0] + tO * (bO[0] - aO[0])), oklab[i][1] - (aO[1] + tO * (bO[1] - aO[1])), oklab[i][2] - (aO[2] + tO * (bO[2] - aO[2])))
      } else {
        dO = Math.hypot(oklab[i][0] - aO[0], oklab[i][1] - aO[1], oklab[i][2] - aO[2])
      }
      const dev = Math.min(dR / 0.05, dO / 0.08)
      if (dev > maxDev) { maxDev = dev; maxIdx = i }
    }
    if (maxDev > 1.0 && maxIdx !== -1) {
      detectedIndices.add(maxIdx)
      checkChord(startIdx, maxIdx)
      checkChord(maxIdx, endIdx)
    }
  }

  checkChord(0, n - 1)
  const sorted = Array.from(detectedIndices).sort((a, b) => a - b)
  const stops = sorted.map(idx => ({ color: colors[idx], position: idx / (n - 1) }))
  if (stopsCache.size >= SEQUENCE_CACHE_LIMIT) stopsCache.clear()
  stopsCache.set(key, stops)
  return stops
}

function buildMetrics(colors: string[], stops: GradientStop[]): GradientMetrics {
  const key = colors.join(',')
  const cached = metricsCache.get(key)
  if (cached !== undefined) return cached

  const n = colors.length
  const oklabArray = colors.map(c => hexToOklabCached(c))
  const pDiffs: number[] = []
  for (let i = 1; i < n; i++) pDiffs.push(perceptualDistanceOklab(oklabArray[i - 1], oklabArray[i]))
  const avgDiff = pDiffs.length > 0 ? pDiffs.reduce((a, b) => a + b, 0) / pDiffs.length : 0
  const maxStepDelta = pDiffs.length > 0 ? Math.max(...pDiffs) : 0
  const diffVariance = pDiffs.length > 0 ? pDiffs.reduce((s, d) => s + (d - avgDiff) ** 2, 0) / pDiffs.length : 0

  const first = oklabArray[0], last = oklabArray[n - 1]
  const totalDist = perceptualDistanceOklab(first, last)
  const lSpan = last[0] - first[0], aSpan = last[1] - first[1], bSpan = last[2] - first[2]
  const lDir = Math.abs(lSpan) > 0.02 ? Math.sign(lSpan) : 0
  const aDir = Math.abs(aSpan) > 0.02 ? Math.sign(aSpan) : 0
  const bDir = Math.abs(bSpan) > 0.02 ? Math.sign(bSpan) : 0

  let violations = 0
  for (let i = 1; i < n; i++) {
    const curr = oklabArray[i], prev = oklabArray[i - 1]
    if (lDir !== 0 && Math.sign(curr[0] - prev[0]) !== lDir && Math.abs(curr[0] - prev[0]) > 0.005) violations++
    if (aDir !== 0 && Math.sign(curr[1] - prev[1]) !== aDir && Math.abs(curr[1] - prev[1]) > 0.005) violations++
    if (bDir !== 0 && Math.sign(curr[2] - prev[2]) !== bDir && Math.abs(curr[2] - prev[2]) > 0.005) violations++
    if (lDir === 0 && Math.abs(curr[0] - first[0]) > 0.04) violations++
    if (aDir === 0 && Math.abs(curr[1] - first[1]) > 0.04) violations++
    if (bDir === 0 && Math.abs(curr[2] - first[2]) > 0.04) violations++
  }

  const isShort = n <= 4
  const isLoopOrBounce = totalDist < 0.04 && maxStepDelta > 0.04
  const monotonic = !isLoopOrBounce && (isShort ? violations === 0 && (lDir !== 0 || aDir !== 0 || bDir !== 0) : violations < n * 0.2)
  const uniformSpacing = diffVariance < 0.001 && avgDiff <= (isShort ? 0.28 : 0.25) && maxStepDelta <= (isShort ? 0.30 : 0.35) && (!isShort || monotonic)

  let plateauCount = 0
  for (let i = 0; i < pDiffs.length; i++) if (pDiffs[i] < 0.01) plateauCount++

  let maxPerceptualError = 0
  if (n >= 3 && stops.length >= 2) {
    const stopOklabs = stops.map(s => hexToOklabCached(s.color))
    for (let i = 0; i < n; i++) {
      const t = n > 1 ? i / (n - 1) : 0
      let segIdx = 0
      while (segIdx < stops.length - 2 && stops[segIdx + 1].position < t) segIdx++
      const s0 = stops[segIdx], s1 = stops[segIdx + 1]
      const segSpan = s1.position - s0.position
      const segT = segSpan > 0 ? Math.max(0, Math.min(1, (t - s0.position) / segSpan)) : 0
      const ideal = mixOklabToHex(stopOklabs[segIdx], stopOklabs[segIdx + 1], segT)
      maxPerceptualError = Math.max(maxPerceptualError, perceptualDistanceOklab(hexToOklabCached(ideal), oklabArray[i]))
    }
  }

  const result: GradientMetrics = { uniformSpacing, monotonic, plateauCount, maxPerceptualError, stopCount: stops.length, maxStepDelta, avgStepDelta: avgDiff }
  if (metricsCache.size >= SEQUENCE_CACHE_LIMIT) metricsCache.clear()
  metricsCache.set(key, result)
  return result
}

export function isVNextCollapsibleColorSequence(
  colors: string[],
  hasBreaks = false,
  minConfidence = 0.6,
): boolean {
  if (colors.length < MIN_SEQUENCE_LENGTH) return false
  const stops = detectStops(colors)
  if (stops.length < 2) return false
  const diag = buildMetrics(colors, stops)
  const minCharsPerSegment = (colors.length - 1) / (stops.length - 1)
  const valid = colors.length > 3
    ? minCharsPerSegment >= 1.5 && diag.maxPerceptualError < 0.12 && diag.maxStepDelta <= 0.45
    : stops.length === 2 && diag.monotonic && diag.maxPerceptualError < 0.10 && diag.maxStepDelta <= 0.40
  if (!valid) return false

  let score = 0.25 // contiguousWrappers
  score += diag.uniformSpacing ? 0.30 : -0.15
  if (!hasBreaks) score += 0.15
  score += diag.monotonic ? 0.20 : -0.06
  if (diag.maxPerceptualError < 0.02) score += 0.10
  else if (diag.maxPerceptualError < 0.05) score += 0.05
  return sigmoid(score, SIGMOID_STEEPNESS) >= minConfidence
}
