/**
 * Quasar vNext — Pure Visual & Layout Diff Engine
 *
 * Framework-agnostic pixel + browser-layout comparison helpers consumed by
 * `scripts/scan/visualDiff.mjs` (Playwright/Chromium + sharp) and unit-tested
 * directly in Vitest.
 */

export interface ElementBoxMetric {
  readonly tag: string
  readonly cls: string
  readonly src: string
  readonly href: string
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly display: string
}

export interface PageLayoutTelemetry {
  readonly width: number
  readonly height: number
  readonly scrollWidth: number
  readonly clientWidth: number
  readonly hasHorizontalOverflow: boolean
  readonly media: readonly ElementBoxMetric[]
  readonly imagemapLinks: readonly ElementBoxMetric[]
  readonly brokenImages: number
}

export interface LayoutIssue {
  readonly kind:
    | 'height-mismatch'
    | 'horizontal-overflow'
    | 'broken-image'
    | 'media-count'
    | 'media-geometry'
    | 'imagemap-link-count'
    | 'imagemap-link-geometry'
  readonly detail: string
}

export interface PixelDiffResult {
  readonly width: number
  readonly height: number
  readonly heightA: number
  readonly heightB: number
  readonly totalPixels: number
  readonly diffPixels: number
  readonly diffRatio: number
  readonly maxChannelDelta: number
  readonly heatmap?: Uint8Array
}

/**
 * Exact RGBA pixel diff across two screenshots of the same width (possibly
 * differing in height). Any vertical overflow pixels beyond the shorter image
 * are counted as 100% differing pixels so height regressions never pass silently.
 */
export function diffRawRgbaBuffers(
  bufA: Uint8Array,
  widthA: number,
  heightA: number,
  bufB: Uint8Array,
  widthB: number,
  heightB: number,
  options?: { readonly channelTolerance?: number; readonly buildHeatmap?: boolean },
): PixelDiffResult {
  const tolerance = options?.channelTolerance ?? 8
  const buildHeatmap = options?.buildHeatmap === true
  const width = Math.max(widthA, widthB)
  const height = Math.max(heightA, heightB)
  const totalPixels = width * height
  const heatmap = buildHeatmap ? new Uint8Array(totalPixels * 4) : undefined

  let diffPixels = 0
  let maxChannelDelta = 0

  for (let y = 0; y < height; y++) {
    const inA = y < heightA
    const inB = y < heightB
    for (let x = 0; x < width; x++) {
      const outIdx = (y * width + x) * 4
      const hasA = inA && x < widthA
      const hasB = inB && x < widthB

      if (!hasA || !hasB) {
        diffPixels++
        maxChannelDelta = 255
        if (heatmap) {
          heatmap[outIdx] = 255
          heatmap[outIdx + 1] = 48
          heatmap[outIdx + 2] = 160
          heatmap[outIdx + 3] = 255
        }
        continue
      }

      const idxA = (y * widthA + x) * 4
      const idxB = (y * widthB + x) * 4
      const dr = Math.abs(bufA[idxA] - bufB[idxB])
      const dg = Math.abs(bufA[idxA + 1] - bufB[idxB + 1])
      const db = Math.abs(bufA[idxA + 2] - bufB[idxB + 2])
      const da = Math.abs(bufA[idxA + 3] - bufB[idxB + 3])
      const delta = Math.max(dr, dg, db, da)
      if (delta > maxChannelDelta) maxChannelDelta = delta

      if (delta > tolerance) {
        diffPixels++
        if (heatmap) {
          heatmap[outIdx] = 255
          heatmap[outIdx + 1] = 40
          heatmap[outIdx + 2] = 72
          heatmap[outIdx + 3] = 255
        }
      } else if (heatmap) {
        // Dimmed grayscale backdrop of preview pixel so red diff pops clearly.
        const luma = Math.round((bufA[idxA] * 0.299 + bufA[idxA + 1] * 0.587 + bufA[idxA + 2] * 0.114) * 0.35)
        heatmap[outIdx] = luma
        heatmap[outIdx + 1] = luma
        heatmap[outIdx + 2] = luma
        heatmap[outIdx + 3] = 255
      }
    }
  }

  return {
    width,
    height,
    heightA,
    heightB,
    totalPixels,
    diffPixels,
    diffRatio: totalPixels === 0 ? 0 : diffPixels / totalPixels,
    maxChannelDelta,
    ...(heatmap ? { heatmap } : null),
  }
}

export interface LayoutDiffThresholds {
  readonly maxHeightDeltaPx?: number
  readonly maxMediaRectDeltaPx?: number
  readonly maxImagemapRectDeltaPx?: number
}

/**
 * Compare real Chromium layout telemetry between Quasar preview and osu-web golden.
 */
export function diffLayoutTelemetry(
  preview: PageLayoutTelemetry,
  osu: PageLayoutTelemetry,
  thresholds?: LayoutDiffThresholds,
): LayoutIssue[] {
  const maxHeightDeltaPx = thresholds?.maxHeightDeltaPx ?? 4
  const maxMediaRectDeltaPx = thresholds?.maxMediaRectDeltaPx ?? 4
  const maxImagemapRectDeltaPx = thresholds?.maxImagemapRectDeltaPx ?? 3
  const issues: LayoutIssue[] = []

  const heightDelta = Math.abs(preview.height - osu.height)
  if (heightDelta > maxHeightDeltaPx) {
    issues.push({
      kind: 'height-mismatch',
      detail: `height preview=${preview.height}px vs osu=${osu.height}px (delta=${heightDelta}px)`,
    })
  }

  if (preview.hasHorizontalOverflow !== osu.hasHorizontalOverflow) {
    issues.push({
      kind: 'horizontal-overflow',
      detail: `overflow preview=${preview.scrollWidth}/${preview.clientWidth} vs osu=${osu.scrollWidth}/${osu.clientWidth}`,
    })
  }

  if (preview.brokenImages !== osu.brokenImages) {
    issues.push({
      kind: 'broken-image',
      detail: `broken images preview=${preview.brokenImages} vs osu=${osu.brokenImages}`,
    })
  }

  if (preview.media.length !== osu.media.length) {
    issues.push({
      kind: 'media-count',
      detail: `media elements preview=${preview.media.length} vs osu=${osu.media.length}`,
    })
  } else {
    for (let i = 0; i < preview.media.length; i++) {
      const a = preview.media[i]
      const b = osu.media[i]
      const dx = Math.abs(a.x - b.x)
      const dy = Math.abs(a.y - b.y)
      const dw = Math.abs(a.w - b.w)
      const dh = Math.abs(a.h - b.h)
      if (a.tag !== b.tag || a.src !== b.src || Math.max(dx, dy, dw, dh) > maxMediaRectDeltaPx) {
        issues.push({
          kind: 'media-geometry',
          detail: `media[${i}] ${a.tag}(${a.x},${a.y},${a.w}x${a.h}) vs ${b.tag}(${b.x},${b.y},${b.w}x${b.h})`,
        })
        break
      }
    }
  }

  if (preview.imagemapLinks.length !== osu.imagemapLinks.length) {
    issues.push({
      kind: 'imagemap-link-count',
      detail: `imagemap links preview=${preview.imagemapLinks.length} vs osu=${osu.imagemapLinks.length}`,
    })
  } else {
    for (let i = 0; i < preview.imagemapLinks.length; i++) {
      const a = preview.imagemapLinks[i]
      const b = osu.imagemapLinks[i]
      const dx = Math.abs(a.x - b.x)
      const dy = Math.abs(a.y - b.y)
      const dw = Math.abs(a.w - b.w)
      const dh = Math.abs(a.h - b.h)
      if (a.href !== b.href || Math.max(dx, dy, dw, dh) > maxImagemapRectDeltaPx) {
        issues.push({
          kind: 'imagemap-link-geometry',
          detail: `imagemap__link[${i}] (${a.x},${a.y},${a.w}x${a.h} ${a.href}) vs (${b.x},${b.y},${b.w}x${b.h} ${b.href})`,
        })
        break
      }
    }
  }

  return issues
}
