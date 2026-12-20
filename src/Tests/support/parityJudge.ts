/**
 * Quasar vNext — Myers-Aligned Parity Judge & Diagnostics Oracle
 *
 * Replaces legacy `scripts/scan/severity.ts` with a sound, zero-blindspot judge:
 *  1. True Myers O(ND) shortest-edit-script line diff (handles arbitrary m-to-n
 *     block shifts without desyncing the rest of the page).
 *  2. Order-preserving classification: `content` (including `reordered`), `media`
 *     (images, imagemap links, audio, iframes), `structure` (containers & line breaks),
 *     `style` (inline formatting, color, compounded font-size, href, spoiler, code),
 *     and `spacing` (blank lines only).
 *  3. Per-window known-cause attribution (never masks unrelated bugs on the same page).
 *  4. Diagnostics oracle cross-check: verifies `VNextDiagnosticsOverlay` (in both
 *     `osu` and `miliastry` dialects) catches real osu-web breakages in the golden.
 */

import type { VNextDocumentRevision } from '../../VNext/DocumentRevision'
import { VNextDiagnosticsOverlay, type VNextDiagnostic } from '../../VNext/VNextDiagnostics'
import {
  firstDifference,
  isMediaToken,
  phpTrim,
  previewHTML,
  unwrapOsuHtml,
  visibleLines,
  vNextMiliastryRevision,
  vNextOsuRevision,
} from './visibleLines'

export type SeverityKind = 'content' | 'media' | 'structure' | 'style' | 'spacing'

export const SEVERITY_RANK: Readonly<Record<SeverityKind, number>> = {
  content: 4,
  media: 3,
  structure: 2,
  style: 1,
  spacing: 0,
}

export type ContentDirection = 'preview-missing' | 'preview-extra' | 'mixed' | 'reordered'
export type KnownWindowCause = 'profile-name-resolution' | 'parseColour-swallow'

export interface ParityWindow {
  readonly kind: SeverityKind
  readonly direction?: ContentDirection
  readonly previewLine: number
  readonly osuLine: number
  readonly previewLines: number
  readonly osuLines: number
  readonly detail: string
  readonly signature: string
  readonly lineBreakShift: boolean
  readonly knownCause: KnownWindowCause | null
}

export interface PageRenderParity {
  readonly match: boolean
  readonly windows: readonly ParityWindow[]
  readonly unexplainedWindows: readonly ParityWindow[]
  readonly worst: SeverityKind | null
  readonly worstUnexplained: SeverityKind | null
  readonly worstUnexplainedWindow: ParityWindow | null
  readonly firstDiff: string | null
}

export interface DiagnosticsParityVerdict {
  readonly leakedKnownTags: readonly string[]
  readonly spanBlockWipes: number
  readonly osuMissedLeak: boolean
  readonly miliastryMissedLeak: boolean
  readonly osuMissedSpanWipe: boolean
  readonly miliastryMissedSpanWipe: boolean
  readonly selfSuggestCount: number
  readonly knownAsUnknownCount: number
  readonly osuCodes: Readonly<Record<string, number>>
  readonly miliastryCodes: Readonly<Record<string, number>>
}

interface Cell {
  readonly key: string
  readonly text: string
}

export interface ParsedVisibleLine {
  readonly raw: string
  readonly ctx: string
  readonly cells: readonly Cell[]
  readonly text: string
  readonly proseText: string
  readonly mediaTokens: readonly string[]
  readonly styled: string
}

const MEDIA_ATOM_RE = /\uE000\[[^\uE001]*\]\uE001/g

function keyEnd(s: string): number {
  let inString = false
  let escaped = false
  for (let i = 1; i < s.length; i++) {
    const ch = s[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (!inString && ch === '}') return i
  }
  return s.length
}

export function parseVisibleLine(line: string): ParsedVisibleLine {
  const bar = line.indexOf('|')
  const ctx = bar === -1 ? line : line.slice(0, bar)
  const cells: Cell[] = []
  let rest = bar === -1 ? '' : line.slice(bar + 1)
  let key = ''
  while (rest.length > 0) {
    if (rest[0] === '{') {
      const end = keyEnd(rest)
      key = rest.slice(1, end)
      rest = rest.slice(end + 1)
      continue
    }
    const next = rest.indexOf('{')
    cells.push({ key, text: next === -1 ? rest : rest.slice(0, next) })
    rest = next === -1 ? '' : rest.slice(next)
  }
  const text = cells.map((c) => c.text).join('')
  const mediaTokens = isMediaToken(text) ? (text.match(MEDIA_ATOM_RE) ?? []) : []
  const proseText = mediaTokens.length > 0 ? text.replace(MEDIA_ATOM_RE, '').trim() : text
  return {
    raw: line,
    ctx,
    cells,
    text,
    proseText,
    mediaTokens,
    styled: cells.map((c) => `${c.key}\u0000${c.text}`).join('\u0001'),
  }
}

const sameLine = (a: ParsedVisibleLine, b: ParsedVisibleLine): boolean =>
  a.ctx === b.ctx && a.styled === b.styled

const isBlankLine = (l: ParsedVisibleLine): boolean =>
  l.proseText.trim() === '' && l.mediaTokens.length === 0

/**
 * True Myers O(ND) shortest edit script over visible lines, returning minimal
 * aligned change windows `{ pv, os, pvAt, osAt }`.
 *
 * Bounded by `maxD` so pathological multi-thousand-line completely divergent
 * pages stay fast and collapse cleanly into a single tail window.
 */
export function diffLinesMyers(
  pv: readonly ParsedVisibleLine[],
  os: readonly ParsedVisibleLine[],
  maxD = 400,
): Array<{ pv: ParsedVisibleLine[]; os: ParsedVisibleLine[]; pvAt: number; osAt: number }> {
  // Trim common prefix and suffix first (fast O(min(N,M)) for mostly matching pages).
  let start = 0
  let pvEnd = pv.length
  let osEnd = os.length
  while (start < pvEnd && start < osEnd && sameLine(pv[start], os[start])) start++
  while (pvEnd > start && osEnd > start && sameLine(pv[pvEnd - 1], os[osEnd - 1])) {
    pvEnd--
    osEnd--
  }
  if (start === pvEnd && start === osEnd) return []

  const a = pv.slice(start, pvEnd)
  const b = os.slice(start, osEnd)
  const n = a.length
  const m = b.length
  const limit = Math.min(maxD, n + m)
  const offset = limit
  const v = new Int32Array(2 * limit + 1)
  const trace: Int32Array[] = []

  let foundD = -1
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset]
      } else {
        x = v[k - 1 + offset] + 1
      }
      let y = x - k
      while (x < n && y < m && sameLine(a[x], b[y])) {
        x++
        y++
      }
      v[k + offset] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD !== -1) break
  }

  if (foundD === -1) {
    return [{ pv: a, os: b, pvAt: start, osAt: start }]
  }

  // Backtrack edit operations: 'eq' | 'del' (pv only) | 'ins' (os only).
  type Op = { kind: 'eq' | 'del' | 'ins'; x: number; y: number }
  const ops: Op[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d]
    const k = x - y
    const prevK = k === -d || (k !== d && prev[k - 1 + offset] < prev[k + 1 + offset]) ? k + 1 : k - 1
    const prevX = prev[prevK + offset]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      ops.push({ kind: 'eq', x, y })
    }
    if (x === prevX) {
      y--
      ops.push({ kind: 'ins', x, y })
    } else {
      x--
      ops.push({ kind: 'del', x, y })
    }
  }
  while (x > 0 && y > 0) {
    x--
    y--
    ops.push({ kind: 'eq', x, y })
  }
  ops.reverse()

  // Group contiguous non-'eq' runs into aligned windows.
  const windows: Array<{ pv: ParsedVisibleLine[]; os: ParsedVisibleLine[]; pvAt: number; osAt: number }> = []
  let curPv: ParsedVisibleLine[] = []
  let curOs: ParsedVisibleLine[] = []
  let curPvAt = -1
  let curOsAt = -1
  const flush = () => {
    if (curPv.length === 0 && curOs.length === 0) return
    windows.push({ pv: curPv, os: curOs, pvAt: curPvAt, osAt: curOsAt })
    curPv = []
    curOs = []
    curPvAt = -1
    curOsAt = -1
  }
  for (const op of ops) {
    if (op.kind === 'eq') {
      flush()
      continue
    }
    if (curPvAt === -1) {
      curPvAt = start + op.x
      curOsAt = start + op.y
    }
    if (op.kind === 'del') curPv.push(a[op.x])
    else curOs.push(b[op.y])
  }
  flush()
  return windows
}

function elide(text: string): string {
  const clean = text.replace(/\uE000|\uE001/g, '')
  return clean.length > 120 ? `${clean.slice(0, 120)}…` : clean
}

function fold(text: string): string {
  return text
    .replace(/\uE000|\uE001/g, '')
    .replace(/[A-Za-zÀ-ÿ0-9_]+/g, (word) => (/\d/.test(word) ? '#' : 'w'))
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenizeWords(lines: readonly ParsedVisibleLine[]): string[] {
  const out: string[] = []
  for (const l of lines) {
    const trimmed = l.proseText.trim()
    if (!trimmed) continue
    for (const tok of trimmed.split(/\s+/)) out.push(tok)
  }
  return out
}

function sameSequence(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameMultiset(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const counts = new Map<string, number>()
  for (const t of a) counts.set(t, (counts.get(t) ?? 0) + 1)
  for (const t of b) {
    const n = counts.get(t)
    if (!n) return false
    counts.set(t, n - 1)
  }
  return true
}

function parseStyleProps(key: string): string[] {
  try {
    const parsed = JSON.parse(key) as Array<[string, string]>
    return parsed.map(([name, value]) => `${name}=${value}`)
  } catch {
    return []
  }
}

function stylePropsOf(lines: readonly ParsedVisibleLine[]): string[] {
  const keys = new Set<string>()
  for (const l of lines) for (const c of l.cells) keys.add(c.key)
  return [...keys].flatMap(parseStyleProps)
}

function styleDiffSummary(pv: readonly ParsedVisibleLine[], os: readonly ParsedVisibleLine[]): string {
  const left = stylePropsOf(pv)
  const right = stylePropsOf(os)
  const onlyPv = left.filter((p) => !right.includes(p))
  const onlyOs = right.filter((p) => !left.includes(p))
  const show = (list: string[]) => {
    if (list.length === 0) return '∅'
    const eq = list[0].indexOf('=')
    return `${list[0].slice(0, eq)}=${fold(list[0].slice(eq + 1))}`
  }
  return `${show(onlyPv)} ⇢ ${show(onlyOs)}`
}

function containerDiffSummary(pv: readonly ParsedVisibleLine[], os: readonly ParsedVisibleLine[]): string {
  const pvCtxs = pv.map((l) => l.ctx)
  const osCtxs = os.map((l) => l.ctx)
  const left = pvCtxs.find((c) => !osCtxs.includes(c))
  const right = osCtxs.find((c) => !pvCtxs.includes(c))
  return `${left ?? '∅'} ⇢ ${right ?? '∅'}`
}

function classifyWindow(
  pv: readonly ParsedVisibleLine[],
  os: readonly ParsedVisibleLine[],
): { kind: SeverityKind; direction?: ContentDirection; lineBreakShift: boolean } {
  const pvNonBlank = pv.filter((l) => !isBlankLine(l))
  const osNonBlank = os.filter((l) => !isBlankLine(l))

  // 1. Pure blank-line movement: identical ordered non-blank lines (ctx + styled + media).
  if (
    pvNonBlank.length === osNonBlank.length &&
    pvNonBlank.every((l, i) => sameLine(l, osNonBlank[i]))
  ) {
    return { kind: 'spacing', lineBreakShift: false }
  }

  const pvWords = tokenizeWords(pvNonBlank)
  const osWords = tokenizeWords(osNonBlank)
  const pvMedia = pvNonBlank.flatMap((l) => l.mediaTokens)
  const osMedia = osNonBlank.flatMap((l) => l.mediaTokens)

  // 2. Check prose words in ORDER.
  if (!sameSequence(pvWords, osWords)) {
    if (sameMultiset(pvWords, osWords)) {
      return { kind: 'content', direction: 'reordered', lineBreakShift: false }
    }
    const pvSet = new Set(pvWords)
    const osSet = new Set(osWords)
    const missing = osWords.some((w) => !pvSet.has(w))
    const extra = pvWords.some((w) => !osSet.has(w))
    const direction: ContentDirection = missing && extra ? 'mixed' : missing ? 'preview-missing' : 'preview-extra'
    return { kind: 'content', direction, lineBreakShift: false }
  }

  // 3. Prose words match in exact order; check media tokens (images, imagemap links, audio, iframes).
  if (!sameSequence(pvMedia, osMedia)) {
    return { kind: 'media', lineBreakShift: false }
  }

  // 4. Same ordered prose & media: check if line breaks moved (merged/split lines).
  const pvJoinedLines = pvNonBlank.map((l) => l.text)
  const osJoinedLines = osNonBlank.map((l) => l.text)
  const lineBreakShift = !sameSequence(pvJoinedLines, osJoinedLines)
  if (lineBreakShift) {
    return { kind: 'structure', lineBreakShift: true }
  }

  // 5. Exact same lines of text & media: check containers vs inline styles.
  const sameCtx = pvNonBlank.every((l, i) => l.ctx === osNonBlank[i].ctx)
  return { kind: sameCtx ? 'style' : 'structure', lineBreakShift: false }
}

function windowDetail(
  pv: readonly ParsedVisibleLine[],
  os: readonly ParsedVisibleLine[],
  kind: SeverityKind,
): string {
  if (kind === 'style') return `styles: ${styleDiffSummary(pv, os)}`
  if (kind === 'structure') {
    const pvLines = pv.filter((l) => !isBlankLine(l)).map((l) => l.text)
    const osLines = os.filter((l) => !isBlankLine(l)).map((l) => l.text)
    if (sameSequence(pvLines, osLines)) return `ctx: ${containerDiffSummary(pv, os)}`
  }
  for (let k = 0; k < Math.max(pv.length, os.length); k++) {
    const a = pv[k]
    const b = os[k]
    if (a && b && a.text === b.text) continue
    return `preview: ${elide(a?.text ?? '(none)')} ⇢ osu!: ${elide(b?.text ?? '(none)')}`
  }
  return `ctx: ${containerDiffSummary(pv, os)}`
}

function windowSignature(
  pv: readonly ParsedVisibleLine[],
  os: readonly ParsedVisibleLine[],
  kind: SeverityKind,
): string {
  if (kind === 'spacing') return 'spacing: blank-line-shift'
  if (kind === 'style') {
    const names = (ls: readonly ParsedVisibleLine[]) =>
      [...new Set(stylePropsOf(ls).map((p) => p.slice(0, p.indexOf('='))))]
    const left = names(pv)
    const right = names(os)
    const onlyPv = left.filter((n) => !right.includes(n))
    const onlyOs = right.filter((n) => !left.includes(n))
    if (onlyPv.length > 0 || onlyOs.length > 0) {
      return `style: ${onlyPv.join('+') || '∅'} ⇢ ${onlyOs.join('+') || '∅'}`
    }
    return `style-val: ${styleDiffSummary(pv, os)}`
  }
  if (kind === 'structure') {
    const pvLines = pv.filter((l) => !isBlankLine(l)).map((l) => l.text)
    const osLines = os.filter((l) => !isBlankLine(l)).map((l) => l.text)
    if (sameSequence(pvLines, osLines)) return `ctx: ${containerDiffSummary(pv, os)}`
    return 'structure: line-break-shift'
  }
  if (kind === 'media') {
    const countKinds = (ls: readonly ParsedVisibleLine[]): Map<string, number> => {
      const m = new Map<string, number>()
      for (const l of ls) {
        for (const tok of l.mediaTokens) {
          const km = /^\uE000\[([a-z-]+)/.exec(tok)
          const k = km ? km[1] : 'media'
          m.set(k, (m.get(k) ?? 0) + 1)
        }
      }
      return m
    }
    const pm = countKinds(pv)
    const om = countKinds(os)
    const allKinds = [...new Set([...pm.keys(), ...om.keys()])].sort()
    const parts = allKinds.map((k) => `${k}(${pm.get(k) ?? 0}⇢${om.get(k) ?? 0})`)
    return `media: ${parts.join(' ') || '∅'}`
  }
  // For content diffs, compare proseText so media atoms don't masquerade as folded `[w w=w://...` text.
  const a = pv.map((l) => l.proseText).join('\n').replace(/\n+/g, '\n')
  const b = os.map((l) => l.proseText).join('\n').replace(/\n+/g, '\n')
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const from = Math.max(0, i - 16)
  const side = (s: string) => fold(s.slice(from, i + 28)) || '∅'
  return `${side(a)} ⇢ ${side(b)}`
}

/**
 * Per-window known-cause check (NEVER masks unrelated windows on the same page).
 */
function knownCauseForWindow(
  pv: readonly ParsedVisibleLine[],
  os: readonly ParsedVisibleLine[],
  kind: SeverityKind,
  source: string,
): KnownWindowCause | null {
  // 1. parseColour-swallow: BBCodeFromDB::parseColour's `[^:]+` crosses `]` and eats
  //    an unsealed `[color=...` literal inside THIS exact window.
  if (kind === 'content') {
    const pvText = pv.map((l) => l.proseText).join('\n')
    const osText = os.map((l) => l.proseText).join('\n')
    if (pvText.includes('[color=') && !osText.includes('[color=')) {
      return 'parseColour-swallow'
    }
  }

  // 2. profile-name-resolution: `[profile]` resolved against osu!'s users DB in THIS window
  //    (either href `/users/@name` vs `/users/<id>`, or renamed current username).
  if (/\[profile[=\]]/.test(source)) {
    const pvProps = stylePropsOf(pv)
    const osProps = stylePropsOf(os)
    const hasUserHref = (props: string[]) => props.some((p) => p.startsWith('href=') && p.includes('/users/'))
    if (hasUserHref(pvProps) && hasUserHref(osProps)) {
      if (kind === 'style') {
        const nonHrefDiff = (a: string[], b: string[]) =>
          a.filter((p) => !p.startsWith('href=') && !b.includes(p)).length > 0
        if (!nonHrefDiff(pvProps, osProps) && !nonHrefDiff(osProps, pvProps)) {
          return 'profile-name-resolution'
        }
      } else if (kind === 'content') {
        // Check if every osu!-only word in this window is absent from source (DB username rename).
        const pvWords = new Set(tokenizeWords(pv))
        const osWords = tokenizeWords(os)
        const extraOs = osWords.filter((w) => !pvWords.has(w))
        if (extraOs.length > 0 && extraOs.every((w) => !source.includes(w))) {
          return 'profile-name-resolution'
        }
      }
    }
  }

  return null
}

/** Compare two HTML fragments directly (preview HTML vs unwrapped osu! golden HTML). */
export function judgeHtmlParity(
  previewHtml: string,
  osuHtml: string,
  source: string,
): PageRenderParity {
  const pvRaw = visibleLines(previewHtml)
  const osRaw = visibleLines(osuHtml)
  const pv = pvRaw.map(parseVisibleLine)
  const os = osRaw.map(parseVisibleLine)
  const rawWindows = diffLinesMyers(pv, os)
  if (rawWindows.length === 0) {
    return {
      match: true,
      windows: [],
      unexplainedWindows: [],
      worst: null,
      worstUnexplained: null,
      worstUnexplainedWindow: null,
      firstDiff: null,
    }
  }

  const windows: ParityWindow[] = rawWindows.map(({ pv: a, os: b, pvAt, osAt }) => {
    const { kind, direction, lineBreakShift } = classifyWindow(a, b)
    const knownCause = knownCauseForWindow(a, b, kind, source)
    return {
      kind,
      ...(direction ? { direction } : null),
      previewLine: pvAt + 1,
      osuLine: osAt + 1,
      previewLines: a.length,
      osuLines: b.length,
      detail: windowDetail(a, b, kind),
      signature: windowSignature(a, b, kind),
      lineBreakShift,
      knownCause,
    }
  })

  const unexplainedWindows = windows.filter((w) => w.knownCause === null)
  const pickWorstWindow = (list: readonly ParityWindow[]): ParityWindow | null => {
    if (list.length === 0) return null
    let best = list[0]
    for (let i = 1; i < list.length; i++) {
      if (SEVERITY_RANK[list[i].kind] > SEVERITY_RANK[best.kind]) best = list[i]
    }
    return best
  }

  const worstWindow = pickWorstWindow(windows)
  const worstUnexplainedWindow = pickWorstWindow(unexplainedWindows)

  return {
    match: false,
    windows,
    unexplainedWindows,
    worst: worstWindow?.kind ?? null,
    worstUnexplained: worstUnexplainedWindow?.kind ?? null,
    worstUnexplainedWindow,
    firstDiff: firstDifference(pvRaw, osRaw),
  }
}

/** Compare Quasar vNext osu! preview against an osu-web golden HTML file. */
export function judgeOsuPageParity(source: string, goldenHtml: string): PageRenderParity {
  const trimmed = phpTrim(source)
  return judgeHtmlParity(previewHTML(trimmed), unwrapOsuHtml(goldenHtml), trimmed)
}

// ── Diagnostics Oracle Cross-Check ───────────────────────────────────────────

const KNOWN_OSU_TAG_SET = new Set([
  'b', 'i', 'u', 's', 'strike', 'color', 'colour', 'size', 'c', 'code', 'spoiler',
  'centre', 'center', 'left', 'right', 'url', 'email', 'profile', 'img', 'youtube',
  'audio', 'imagemap', 'quote', 'notice', 'spoilerbox', 'box', 'list', 'heading',
])

const KNOWN_TAG_LEAK_RE =
  /\[\/?(b|i|u|s|strike|color|colour|size|c|code|spoiler|centre|center|left|right|url|email|profile|img|youtube|audio|imagemap|quote|notice|spoilerbox|box|list|heading)(?:=[^\]]*)?\]/gi

const EMPTY_SPAN_BLOCK_RE =
  /<span (?:style="(?:color|font-size):[^"]*"|class="spoiler")><\/span><(?:div|h2|blockquote|pre|ol|ul)\b/gi

function stripPreAndCode(html: string): string {
  return html.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, '').replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, '')
}

function countByCode(diags: readonly VNextDiagnostic[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const d of diags) counts[d.code] = (counts[d.code] ?? 0) + 1
  return counts
}

/**
 * Cross-check Quasar vNext's Error Checker (`osu` and `miliastry` dialects)
 * against observable osu-web breakages in the real golden HTML.
 */
export function judgeDiagnosticsAgainstOsuGolden(
  source: string,
  goldenHtml: string,
  overlays?: { readonly osu: VNextDiagnosticsOverlay; readonly miliastry: VNextDiagnosticsOverlay },
  preparsedOsuRev?: VNextDocumentRevision,
): DiagnosticsParityVerdict {
  const trimmed = phpTrim(source)
  const strippedHtml = stripPreAndCode(goldenHtml)

  KNOWN_TAG_LEAK_RE.lastIndex = 0
  const leaks: string[] = []
  let m: RegExpExecArray | null
  while ((m = KNOWN_TAG_LEAK_RE.exec(strippedHtml)) !== null) {
    leaks.push(m[1].toLowerCase())
  }

  EMPTY_SPAN_BLOCK_RE.lastIndex = 0
  let spanBlockWipes = 0
  while (EMPTY_SPAN_BLOCK_RE.exec(strippedHtml) !== null) spanBlockWipes++

  const osuOverlay = overlays?.osu ?? new VNextDiagnosticsOverlay()
  const miliOverlay = overlays?.miliastry ?? new VNextDiagnosticsOverlay()
  const osuDiags = osuOverlay.analyze(preparsedOsuRev ?? vNextOsuRevision(trimmed)).diagnostics
  const miliDiags = miliOverlay.analyze(vNextMiliastryRevision(trimmed)).diagnostics

  const hasWarn = (list: readonly VNextDiagnostic[]) =>
    list.some((d) => d.severity === 'warning' || d.severity === 'error')
  const hasSpanDiag = (list: readonly VNextDiagnostic[]) =>
    list.some((d) => d.code === 'osu-unsupported-nesting' || d.code === 'empty-tag')

  let selfSuggestCount = 0
  let knownAsUnknownCount = 0
  for (const d of osuDiags) {
    if (d.code !== 'unknown-tag') continue
    const data = d.data as { tag?: string; suggestion?: string } | undefined
    if (data?.tag && data.suggestion === data.tag) selfSuggestCount++
    if (data?.tag && KNOWN_OSU_TAG_SET.has(data.tag)) knownAsUnknownCount++
  }

  return {
    leakedKnownTags: [...new Set(leaks)],
    spanBlockWipes,
    osuMissedLeak: leaks.length > 0 && !hasWarn(osuDiags),
    miliastryMissedLeak: leaks.length > 0 && !hasWarn(miliDiags),
    osuMissedSpanWipe: spanBlockWipes > 0 && !hasSpanDiag(osuDiags),
    miliastryMissedSpanWipe: spanBlockWipes > 0 && !hasSpanDiag(miliDiags),
    selfSuggestCount,
    knownAsUnknownCount,
    osuCodes: countByCode(osuDiags),
    miliastryCodes: countByCode(miliDiags),
  }
}
