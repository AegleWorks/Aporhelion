/**
 * Quasar vNext — Single-Page Parity & Diagnostics Scanner
 *
 * Bundled by `run.mjs` and invoked once per `*.bbcode` page across parallel workers.
 * Measures BOTH:
 *   1. Render parity (Quasar vNext osu! preview vs real osu-web golden HTML) via
 *      Myers-aligned `judgeHtmlParity` (covering text, containers, styles, compounded
 *      font sizes, `<pre>` whitespace, and media/void elements).
 *   2. Diagnostics parity (`VNextDiagnosticsOverlay` in both `osu` and `miliastry`
 *      dialects cross-checked against real osu-web breakages in the golden).
 */

import { VNextDiagnosticsOverlay } from '../../src/VNext/VNextDiagnostics'
import {
  judgeDiagnosticsAgainstOsuGolden,
  judgeHtmlParity,
  type KnownWindowCause,
  type SeverityKind,
} from '../../src/Tests/support/parityJudge'
import {
  exportMiliastryToOsu,
  renderVNextOsuHtml,
  unwrapOsuHtml,
  vNextMiliastryRevision,
  vNextOsuRevision,
} from '../../src/Tests/support/visibleLines'

export interface PageResult {
  name: string
  bytes: number
  osuParseMs: number
  renderMs: number
  analyzeMs: number
  judgeMs: number
  tags: Record<string, number>
  codes: Record<string, number>
  miliastryCodes: Record<string, number>
  osu: 'match' | 'diverges' | 'no-golden' | 'osu-error'
  worst: SeverityKind | null
  worstUnexplained: SeverityKind | null
  windowCount: number
  unexplainedWindowCount: number
  knownCauses: KnownWindowCause[]
  signature?: string
  firstDiff?: string
  osuError?: string
  diagnostics?: {
    leakedKnownTags: readonly string[]
    spanBlockWipes: number
    osuMissedLeak: boolean
    miliastryMissedLeak: boolean
    osuMissedSpanWipe: boolean
    miliastryMissedSpanWipe: boolean
    selfSuggestCount: number
    knownAsUnknownCount: number
  }
  exportLeakedEffects?: boolean
  error?: string
}

const OPEN_TAG = /\[([a-z*][a-z0-9_*]*)(?=[=\s\]])/gi
const LEAKED_MILIASTRY_TAG_RE =
  /\[\/?(?:gradient|rainbow|grow|sinewave|paint|composition|pane|boxw|divider|profilecard|beatmap|progress|score|sparkle|flower|zalgo|aesthetic|bubble|gallery|columns|wnotice)(?:=|\s|\])/gi
const ms = (t0: number) => Math.round((performance.now() - t0) * 100) / 100

export function findLeakedMiliastryTags(exported: string): string[] {
  // Ignore raw [code]...[/code] blocks when checking for leaked Miliastry tags.
  const withoutCode = exported.replace(/\[code\][\s\S]*?\[\/code\]/gi, '')
  const hits = new Set<string>()
  LEAKED_MILIASTRY_TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = LEAKED_MILIASTRY_TAG_RE.exec(withoutCode)) !== null) {
    const tag = m[0].replace(/^\[\/?/, '').replace(/[=\s\]].*$/, '').toLowerCase()
    hits.add(tag)
  }
  return [...hits].sort()
}

export interface ExportRoundtripResult {
  name: string
  changedOnExport: boolean
  leakedMiliastryTags: string[]
  osu: 'match' | 'diverges' | 'osu-error'
  worst: SeverityKind | null
  worstUnexplained: SeverityKind | null
  windowCount: number
  unexplainedWindowCount: number
  knownCauses: KnownWindowCause[]
  signature?: string
  firstDiff?: string
  osuError?: string
  diagnostics?: {
    leakedKnownTags: readonly string[]
    spanBlockWipes: number
    osuMissedLeak: boolean
    miliastryMissedLeak: boolean
    osuMissedSpanWipe: boolean
    miliastryMissedSpanWipe: boolean
    selfSuggestCount: number
    knownAsUnknownCount: number
  }
  error?: string
}

/**
 * Full Miliastry -> export(osu) -> osu-web PHP roundtrip judge.
 *
 * Compares what the author sees in Miliastry (`vNextMiliastryRevision` rendered
 * with osu! theme) against what osu-web actually publishes when fed the exported
 * osu! BBCode (`exportedSource` -> `osuGolden`), AND verifies zero leaked
 * Miliastry-only tags and Error Checker consistency.
 */
export function judgeExportRoundtrip(
  name: string,
  source: string,
  exportedSource: string,
  osuGolden: string | null,
  osuError: string | null,
): ExportRoundtripResult {
  const res: ExportRoundtripResult = {
    name,
    changedOnExport: exportedSource !== source,
    leakedMiliastryTags: findLeakedMiliastryTags(exportedSource),
    osu: osuError ? 'osu-error' : 'match',
    worst: null,
    worstUnexplained: null,
    windowCount: 0,
    unexplainedWindowCount: 0,
    knownCauses: [],
  }
  try {
    if (osuError) {
      res.osuError = osuError
      return res
    }
    const miliRev = vNextMiliastryRevision(source)
    const miliPreviewHtml = renderVNextOsuHtml(miliRev)
    const unwrapped = unwrapOsuHtml(osuGolden ?? '')
    const parity = judgeHtmlParity(miliPreviewHtml, unwrapped, exportedSource)
    res.windowCount = parity.windows.length
    res.unexplainedWindowCount = parity.unexplainedWindows.length
    res.worst = parity.worst
    res.worstUnexplained = parity.worstUnexplained
    res.knownCauses = [
      ...new Set(parity.windows.map((w) => w.knownCause).filter((c): c is KnownWindowCause => c !== null)),
    ]
    if (!parity.match) {
      res.osu = 'diverges'
      const focus = parity.worstUnexplainedWindow ?? parity.windows[0]
      res.signature = `[${focus.kind}${focus.direction ? `:${focus.direction}` : ''}] ${focus.signature}`
      res.firstDiff = parity.firstDiff ?? undefined
    }
    const diag = judgeDiagnosticsAgainstOsuGolden(exportedSource, osuGolden ?? '', sharedOverlays)
    res.diagnostics = {
      leakedKnownTags: diag.leakedKnownTags,
      spanBlockWipes: diag.spanBlockWipes,
      osuMissedLeak: diag.osuMissedLeak,
      miliastryMissedLeak: diag.miliastryMissedLeak,
      osuMissedSpanWipe: diag.osuMissedSpanWipe,
      miliastryMissedSpanWipe: diag.miliastryMissedSpanWipe,
      selfSuggestCount: diag.selfSuggestCount,
      knownAsUnknownCount: diag.knownAsUnknownCount,
    }
  } catch (e) {
    res.error = String((e as Error)?.stack ?? e).split('\n').slice(0, 3).join(' | ')
  }
  return res
}

export { diffLayoutTelemetry, diffRawRgbaBuffers } from '../../src/Tests/support/visualMetrics'

/** Export helper bundled for CLI scripts (`exportRoundtrip.mjs` and `visualDiff.mjs`). */
export function renderForVisualHarness(
  source: string,
  mode: 'osu' | 'miliastry' = 'osu',
): { previewHtml: string; exportedOsu: string } {
  const rev = mode === 'miliastry' ? vNextMiliastryRevision(source) : vNextOsuRevision(source)
  return {
    previewHtml: renderVNextOsuHtml(rev),
    exportedOsu: exportMiliastryToOsu(source),
  }
}

const sharedOverlays = {
  osu: new VNextDiagnosticsOverlay(),
  miliastry: new VNextDiagnosticsOverlay(),
}

export function scanPage(
  name: string,
  source: string,
  golden: string | null,
  osuError: string | null,
  checkExport = false,
): PageResult {
  const res: PageResult = {
    name,
    bytes: Buffer.byteLength(source),
    osuParseMs: 0,
    renderMs: 0,
    analyzeMs: 0,
    judgeMs: 0,
    tags: {},
    codes: {},
    miliastryCodes: {},
    osu: 'no-golden',
    worst: null,
    worstUnexplained: null,
    windowCount: 0,
    unexplainedWindowCount: 0,
    knownCauses: [],
  }

  try {
    for (const m of source.matchAll(OPEN_TAG)) {
      const tag = m[1].toLowerCase()
      res.tags[tag] = (res.tags[tag] ?? 0) + 1
    }

    let t = performance.now()
    const rev = vNextOsuRevision(source)
    res.osuParseMs = ms(t)

    t = performance.now()
    const html = renderVNextOsuHtml(rev)
    res.renderMs = ms(t)

    if (checkExport) {
      const exported = exportMiliastryToOsu(source)
      res.exportLeakedEffects = findLeakedMiliastryTags(exported).length > 0
    }

    if (osuError) {
      res.osu = 'osu-error'
      res.osuError = osuError
    } else if (golden !== null) {
      t = performance.now()
      const unwrapped = unwrapOsuHtml(golden)
      const parity = judgeHtmlParity(html, unwrapped, source)
      res.judgeMs = ms(t)

      res.windowCount = parity.windows.length
      res.unexplainedWindowCount = parity.unexplainedWindows.length
      res.worst = parity.worst
      res.worstUnexplained = parity.worstUnexplained
      res.knownCauses = [
        ...new Set(parity.windows.map((w) => w.knownCause).filter((c): c is KnownWindowCause => c !== null)),
      ]

      if (parity.match) {
        res.osu = 'match'
      } else {
        res.osu = 'diverges'
        const focus = parity.worstUnexplainedWindow ?? parity.windows[0]
        res.signature = `[${focus.kind}${focus.direction ? `:${focus.direction}` : ''}] ${focus.signature}`
        res.firstDiff = parity.firstDiff ?? undefined
      }

      t = performance.now()
      const diag = judgeDiagnosticsAgainstOsuGolden(source, golden, sharedOverlays, rev)
      res.analyzeMs = ms(t)
      res.codes = { ...diag.osuCodes }
      res.miliastryCodes = { ...diag.miliastryCodes }
      res.diagnostics = {
        leakedKnownTags: diag.leakedKnownTags,
        spanBlockWipes: diag.spanBlockWipes,
        osuMissedLeak: diag.osuMissedLeak,
        miliastryMissedLeak: diag.miliastryMissedLeak,
        osuMissedSpanWipe: diag.osuMissedSpanWipe,
        miliastryMissedSpanWipe: diag.miliastryMissedSpanWipe,
        selfSuggestCount: diag.selfSuggestCount,
        knownAsUnknownCount: diag.knownAsUnknownCount,
      }
    } else {
      t = performance.now()
      const osuDiags = sharedOverlays.osu.analyze(rev).diagnostics
      res.analyzeMs = ms(t)
      for (const d of osuDiags) res.codes[d.code] = (res.codes[d.code] ?? 0) + 1
    }
  } catch (e) {
    res.error = String((e as Error)?.stack ?? e).split('\n').slice(0, 3).join(' | ')
  }

  return res
}
