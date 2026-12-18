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

interface GradientMetrics {
  readonly uniformSpacing: boolean
  readonly monotonic: boolean
  readonly maxPerceptualError: number
}

type Lab = ReturnType<typeof hexToOklabCached>
const metricsCache = new Map<string, GradientMetrics | null>()

function sigmoid(x: number, k: number): number {
  return 1 / (1 + Math.exp(-x * k))
}

function detectStops(colors: string[], oklab: Lab[], deltas: number[], maxStops: number): number[] | null {
  const n = colors.length
  const detectedIndices = new Set<number>([0, n - 1])
  for (let i = 1; i < n - 1; i++) {
    const curr = deltas[i]
    const prev = deltas[i - 1]
    if (curr > prev * 1.5 && curr > 0.08) detectedIndices.add(i)
  }

  if (detectedIndices.size > maxStops) return null

  const rgb = colors.map(h => {
    const [r, g, b] = hexToRgb(h)
    return [r / 255, g / 255, b / 255]
  })

  // Depth-first subdivision; keep the deferred right chords off the call stack.
  const pending = [0, n - 1]
  while (pending.length > 0) {
    const endIdx = pending.pop()!
    const startIdx = pending.pop()!
    if (endIdx - startIdx <= 1) continue
    const aR = rgb[startIdx], bR = rgb[endIdx]
    const abRLenSq = (bR[0] - aR[0]) ** 2 + (bR[1] - aR[1]) ** 2 + (bR[2] - aR[2]) ** 2
    const aO = oklab[startIdx], bO = oklab[endIdx]
    const abOLenSq = (bO[0] - aO[0]) ** 2 + (bO[1] - aO[1]) ** 2 + (bO[2] - aO[2]) ** 2

    // Chords only split above 1. A lower bound lets us skip the second
    // distance whenever the first one already rules out this point.
    let maxDev = 1
    let maxIdx = -1
    for (let i = startIdx + 1; i < endIdx; i++) {
      let dR = 0
      if (abRLenSq > 1e-7) {
        const tR = Math.max(0, Math.min(1, ((rgb[i][0] - aR[0]) * (bR[0] - aR[0]) + (rgb[i][1] - aR[1]) * (bR[1] - aR[1]) + (rgb[i][2] - aR[2]) * (bR[2] - aR[2])) / abRLenSq))
        dR = Math.hypot(rgb[i][0] - (aR[0] + tR * (bR[0] - aR[0])), rgb[i][1] - (aR[1] + tR * (bR[1] - aR[1])), rgb[i][2] - (aR[2] + tR * (bR[2] - aR[2])))
      } else {
        dR = Math.hypot(rgb[i][0] - aR[0], rgb[i][1] - aR[1], rgb[i][2] - aR[2])
      }
      const devR = dR / 0.05
      if (devR <= maxDev) continue
      let dO = 0
      if (abOLenSq > 1e-7) {
        const tO = Math.max(0, Math.min(1, ((oklab[i][0] - aO[0]) * (bO[0] - aO[0]) + (oklab[i][1] - aO[1]) * (bO[1] - aO[1]) + (oklab[i][2] - aO[2]) * (bO[2] - aO[2])) / abOLenSq))
        dO = Math.hypot(oklab[i][0] - (aO[0] + tO * (bO[0] - aO[0])), oklab[i][1] - (aO[1] + tO * (bO[1] - aO[1])), oklab[i][2] - (aO[2] + tO * (bO[2] - aO[2])))
      } else {
        dO = Math.hypot(oklab[i][0] - aO[0], oklab[i][1] - aO[1], oklab[i][2] - aO[2])
      }
      const dev = Math.min(devR, dO / 0.08)
      if (dev > maxDev) { maxDev = dev; maxIdx = i }
    }
    if (maxIdx !== -1) {
      detectedIndices.add(maxIdx)
      // Additional subdivision can only add stops, never restore a valid ratio.
      if (detectedIndices.size > maxStops) return null
      pending.push(maxIdx, endIdx, startIdx, maxIdx)
    }
  }

  return Array.from(detectedIndices).sort((a, b) => a - b)
}

function buildMetrics(colors: string[]): GradientMetrics | null {
  const n = colors.length
  const maxStep = n > 3 ? 0.45 : 0.40
  const oklabArray = new Array<Lab>(n)
  const pDiffs = new Array<number>(n - 1)
  let sumDiff = 0
  let maxStepDelta = 0
  oklabArray[0] = hexToOklabCached(colors[0])
  for (let i = 1; i < n; i++) {
    const color = hexToOklabCached(colors[i])
    const delta = perceptualDistanceOklab(oklabArray[i - 1], color)
    if (delta > maxStep) return null
    oklabArray[i] = color
    pDiffs[i - 1] = delta
    maxStepDelta = Math.max(maxStepDelta, delta)
    sumDiff += delta
  }
  const avgDiff = sumDiff / (n - 1)
  const diffVariance = pDiffs.reduce((sum, d) => sum + (d - avgDiff) ** 2, 0) / (n - 1)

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

  if (n === 3 && !monotonic) return null

  // The existing classifier requires (n - 1) / (stops - 1) >= 1.5,
  // or exactly two stops for a three-color sequence.
  const maxStops = n > 3 ? Math.floor(2 * (n - 1) / 3) + 1 : 2
  const stops = detectStops(colors, oklabArray, pDiffs, maxStops)
  if (!stops) return null

  let maxPerceptualError = 0
  const errorLimit = n > 3 ? 0.12 : 0.10
  let segIdx = 0
  for (let i = 0; i < n; i++) {
    // Both positions and samples are in increasing order. Never revisit earlier segments.
    while (segIdx < stops.length - 2 && stops[segIdx + 1] < i) segIdx++
    const firstStop = stops[segIdx], lastStop = stops[segIdx + 1]
    const t = i / (n - 1)
    const start = firstStop / (n - 1)
    const end = lastStop / (n - 1)
    const segT = Math.max(0, Math.min(1, (t - start) / (end - start)))
    const s0 = oklabArray[firstStop]
    const s1 = oklabArray[lastStop]
    const curr = oklabArray[i]
    const dL = (s0[0] + (s1[0] - s0[0]) * segT) - curr[0]
    const dA = (s0[1] + (s1[1] - s0[1]) * segT) - curr[1]
    const dB = (s0[2] + (s1[2] - s0[2]) * segT) - curr[2]
    const error = Math.sqrt(dL * dL + dA * dA + dB * dB)
    if (error >= errorLimit) return null
    maxPerceptualError = Math.max(maxPerceptualError, error)
  }

  return { uniformSpacing, monotonic, maxPerceptualError }
}

export function isVNextCollapsibleColorSequence(
  colors: string[],
  hasBreaks = false,
  minConfidence = 0.6,
): boolean {
  if (colors.length < MIN_SEQUENCE_LENGTH) return false
  const key = colors.join(',')
  let diag = metricsCache.get(key)
  if (diag === undefined) {
    diag = buildMetrics(colors)
    if (metricsCache.size >= SEQUENCE_CACHE_LIMIT) metricsCache.clear()
    metricsCache.set(key, diag)
  }
  if (!diag) return false

  let score = 0.25 // contiguousWrappers
  score += diag.uniformSpacing ? 0.30 : -0.15
  if (!hasBreaks) score += 0.15
  score += diag.monotonic ? 0.20 : -0.06
  if (diag.maxPerceptualError < 0.02) score += 0.10
  else if (diag.maxPerceptualError < 0.05) score += 0.05
  return sigmoid(score, SIGMOID_STEEPNESS) >= minConfidence
}
