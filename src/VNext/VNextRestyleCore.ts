/**
 * Quasar vNext — Pure Native Restyle Core (Unicode Symbol Scanner + OKLab Palette Remapper)
 *
 * Standalone, zero-legacy-Analysis implementation of decorative glyph/divider
 * scanning and OKLab perceptual palette remapping.
 */

import { ease, hexToOklabCached, mixOklabToHex, perceptualDistanceOklab } from '../Utils/ColorMath'

// ─── Public Types (structurally compatible with PaletteRemapDecision) ───────

export interface VNextPalette {
  readonly colors: readonly string[]
  readonly symbols: readonly string[]
  readonly separators: readonly string[]
}

export interface VNextPaletteRemapOptions {
  readonly minConfidence?: number
}

export interface VNextRemapAction {
  readonly kind: 'recolor' | 'regradient' | 'resymbol' | 'reseparator'
  readonly payload: {
    readonly range: { readonly start: number; readonly end: number }
    readonly replacement: string
    readonly from: string
    readonly to: string
    readonly confidence: number
    readonly recommended: boolean
    readonly gradient?: boolean
    readonly stops?: {
      readonly from: readonly string[]
      readonly to: readonly string[]
      readonly positions: readonly number[]
    }
  }
}

export interface VNextColorUsage {
  readonly hex: string
  readonly openStart: number
  readonly openEnd: number
  readonly confidence: number
}

export interface VNextGradientTagStop {
  readonly hex: string
  readonly position: number
  readonly start: number
  readonly end: number
}

export interface VNextGradientTag {
  readonly attribute: string
  readonly attributeStart: number
  readonly attributeEnd: number
  readonly stops: readonly VNextGradientTagStop[]
  readonly confidence: number
}

export interface VNextBoxAccent {
  readonly hex: string
  readonly start: number
  readonly end: number
  readonly confidence: number
}

export interface VNextSymbolGlyph {
  readonly char: string
  readonly codePoint: number
  readonly block: string
  readonly start: number
  readonly end: number
}

export interface VNextSymbolRun {
  readonly text: string
  readonly glyphs: readonly VNextSymbolGlyph[]
  readonly blocks: readonly string[]
  readonly length: number
  readonly isSeparator: boolean
  readonly start: number
  readonly end: number
  readonly confidence: number
}

export interface VNextRestyleFindings {
  readonly colors: VNextColorUsage[]
  readonly gradientTags: VNextGradientTag[]
  readonly boxAccents: VNextBoxAccent[]
  readonly symbols: VNextSymbolRun[]
  readonly separators: VNextSymbolRun[]
}

export function canonicalVNextStopHex(token: string): string {
  const body = token.slice(1)
  const full = body.length === 3 ? body.replace(/./g, c => c + c) : body
  return `#${full.toUpperCase()}`
}

// ─── Unicode Symbol / Divider Scanner ────────────────────────────────────────

const MIN_SEPARATOR_LENGTH = 3
const SEPARATOR_BONUS = 0.25
const MAX_CONFIDENCE = 0.99
const MIN_ASCII_DIVIDER_LENGTH = 4

interface SymbolBlock {
  readonly name: string
  readonly first: number
  readonly last: number
  readonly confidence: number
}

const SYMBOL_BLOCKS: readonly SymbolBlock[] = [
  { name: 'arrows',           first: 0x2190,  last: 0x21ff,  confidence: 0.65 },
  { name: 'math-operators',   first: 0x2200,  last: 0x22ff,  confidence: 0.60 },
  { name: 'technical',        first: 0x2300,  last: 0x23ff,  confidence: 0.80 },
  { name: 'box-drawing',      first: 0x2500,  last: 0x257f,  confidence: 0.95 },
  { name: 'block-elements',   first: 0x2580,  last: 0x259f,  confidence: 0.90 },
  { name: 'geometric',        first: 0x25a0,  last: 0x25ff,  confidence: 0.90 },
  { name: 'misc-symbols',     first: 0x2600,  last: 0x26ff,  confidence: 0.90 },
  { name: 'dingbats',         first: 0x2700,  last: 0x27bf,  confidence: 0.95 },
  { name: 'math-symbols-a',   first: 0x27c0,  last: 0x27ef,  confidence: 0.85 },
  { name: 'math-symbols-b',   first: 0x2980,  last: 0x29ff,  confidence: 0.80 },
  { name: 'math-supp',        first: 0x2a00,  last: 0x2aff,  confidence: 0.75 },
  { name: 'symbols-arrows',   first: 0x2b00,  last: 0x2bff,  confidence: 0.90 },
  { name: 'ornaments',        first: 0xa9c1,  last: 0xa9c2,  confidence: 0.90 },
  { name: 'pictographs',      first: 0x1f300, last: 0x1f5ff, confidence: 0.85 },
  { name: 'emoticons',        first: 0x1f600, last: 0x1f64f, confidence: 0.85 },
  { name: 'transport',        first: 0x1f680, last: 0x1f6ff, confidence: 0.85 },
  { name: 'supplemental',     first: 0x1f900, last: 0x1f9ff, confidence: 0.85 },
  { name: 'emoji-ext-a',      first: 0x1fa70, last: 0x1faff, confidence: 0.85 },
]

const EMOJI_FLAG_BLOCK: SymbolBlock = { name: 'emoji-flag', first: 0x1f1e6, last: 0x1f1ff, confidence: 0.55 }
const ASCII_DIVIDER_BLOCK: SymbolBlock = { name: 'ascii-divider', first: 0x2a, last: 0x7e, confidence: 0.65 }
const UNICODE_DASH_BLOCK: SymbolBlock = { name: 'unicode-dash', first: 0x2013, last: 0xfe4f, confidence: 0.65 }
const BULLET_BLOCK: SymbolBlock = { name: 'bullet', first: 0x2022, last: 0x2023, confidence: 0.65 }

const MAYBE_SYMBOL = /[\u2014-\uFFFF]|[-=_~*]{4}|(?:[-=_~*][ \t]){3}[-=_~*]/

function blockOf(cp: number): SymbolBlock | null {
  for (let i = 0; i < SYMBOL_BLOCKS.length; i++) {
    const b = SYMBOL_BLOCKS[i]
    if (cp >= b.first && cp <= b.last) return b
  }
  if (cp === 0x2022 || cp === 0x2023) return BULLET_BLOCK
  return null
}

function blockConfidence(blockName: string): number {
  for (let i = 0; i < SYMBOL_BLOCKS.length; i++) {
    if (SYMBOL_BLOCKS[i].name === blockName) return SYMBOL_BLOCKS[i].confidence
  }
  if (blockName === EMOJI_FLAG_BLOCK.name) return EMOJI_FLAG_BLOCK.confidence
  if (blockName === ASCII_DIVIDER_BLOCK.name) return ASCII_DIVIDER_BLOCK.confidence
  if (blockName === UNICODE_DASH_BLOCK.name) return UNICODE_DASH_BLOCK.confidence
  if (blockName === BULLET_BLOCK.name) return BULLET_BLOCK.confidence
  return 0.7
}

function isRegionalIndicator(cp: number): boolean { return cp >= 0x1f1e6 && cp <= 0x1f1ff }
function isSkinTone(cp: number): boolean { return cp >= 0x1f3fb && cp <= 0x1f3ff }
function isVariationSelector(cp: number): boolean { return cp === 0xfe0f || cp === 0xfe0e }
function isUnicodeDash(cp: number): boolean {
  return cp === 0x2014 || cp === 0x2015 || cp === 0x2017 || cp === 0x2e3b || cp === 0x3030 || cp === 0xfe4f
}
function isAsciiDividerChar(cp: number): boolean {
  return cp === 0x2d || cp === 0x3d || cp === 0x5f || cp === 0x7e || cp === 0x2a
}
function isLineSpace(cp: number): boolean {
  return cp === 0x20 || cp === 0x09 || cp === 0x2800 || cp === 0x3000
}

function consumeEmojiClusterEnd(text: string, afterBase: number): number {
  let end = afterBase
  while (end < text.length) {
    const next = text.codePointAt(end)!
    const w = next > 0xffff ? 2 : 1
    if (isVariationSelector(next) || isSkinTone(next)) { end += w; continue }
    if (next === 0x200d && end + 1 < text.length) {
      const joined = text.codePointAt(end + 1)!
      const jw = joined > 0xffff ? 2 : 1
      if (blockOf(joined) !== null || isRegionalIndicator(joined)) { end += 1 + jw; continue }
    }
    break
  }
  return end
}

function scanLine(
  text: string,
  lineStart: number,
  lineEnd: number,
  textStart: number,
  symbolsOut: VNextSymbolRun[],
  separatorsOut: VNextSymbolRun[],
): void {
  const emitRun = (glyphs: VNextSymbolGlyph[], forceSeparator: boolean): void => {
    if (glyphs.length === 0) return
    const start = glyphs[0].start
    const end = glyphs[glyphs.length - 1].end
    const isSeparator = forceSeparator || glyphs.length >= MIN_SEPARATOR_LENGTH
    const blocks: string[] = []
    let minConf = 1
    for (let i = 0; i < glyphs.length; i++) {
      const b = glyphs[i].block
      if (!blocks.includes(b)) blocks.push(b)
      const c = blockConfidence(b)
      if (c < minConf) minConf = c
    }
    const confidence = isSeparator ? Math.min(MAX_CONFIDENCE, minConf + SEPARATOR_BONUS) : minConf
    const runObj: VNextSymbolRun = {
      text: text.slice(start - textStart, end - textStart),
      glyphs,
      blocks,
      length: glyphs.length,
      isSeparator,
      start,
      end,
      confidence,
    }
    if (isSeparator) separatorsOut.push(runObj)
    else symbolsOut.push(runObj)
  }

  let lineIsPureDivider = true
  const lineRuns: Array<{ glyphs: VNextSymbolGlyph[]; forceSeparator: boolean }> = []
  let run: VNextSymbolGlyph[] = []
  let runForceSep = false

  const flushRun = (): void => {
    if (run.length === 0) return
    lineRuns.push({ glyphs: run, forceSeparator: runForceSep })
    run = []
    runForceSep = false
  }

  let i = lineStart
  while (i < lineEnd) {
    const codePoint = text.codePointAt(i)!
    const width = codePoint > 0xffff ? 2 : 1

    if (isRegionalIndicator(codePoint) && i + width < lineEnd) {
      const next = text.codePointAt(i + width)!
      if (isRegionalIndicator(next)) {
        const end = i + width + (next > 0xffff ? 2 : 1)
        run.push({ char: text.slice(i, end), codePoint, block: EMOJI_FLAG_BLOCK.name, start: textStart + i, end: textStart + end })
        i = end
        continue
      }
    }

    const block = blockOf(codePoint)
    if (block) {
      const clusterEnd = consumeEmojiClusterEnd(text, i + width)
      run.push({ char: text.slice(i, clusterEnd), codePoint, block: block.name, start: textStart + i, end: textStart + clusterEnd })
      i = clusterEnd
      continue
    }

    if (isUnicodeDash(codePoint)) {
      let j = i + width
      let count = 1
      while (j < lineEnd) {
        const next = text.codePointAt(j)!
        if (!isUnicodeDash(next)) break
        j += next > 0xffff ? 2 : 1
        count++
      }
      if (count >= MIN_SEPARATOR_LENGTH || codePoint === 0x2e3b || run.length > 0) {
        let k = i
        while (k < j) {
          const cp = text.codePointAt(k)!
          const w = cp > 0xffff ? 2 : 1
          run.push({ char: text.slice(k, k + w), codePoint: cp, block: UNICODE_DASH_BLOCK.name, start: textStart + k, end: textStart + k + w })
          k += w
        }
        if (codePoint === 0x2e3b) runForceSep = true
        i = j
        continue
      }
      lineIsPureDivider = false
      flushRun()
      i = j
      continue
    }

    if (isAsciiDividerChar(codePoint)) {
      let j = i + 1
      while (j < lineEnd && isAsciiDividerChar(text.charCodeAt(j))) j++
      const len = j - i
      const prevOk = i === lineStart || isLineSpace(text.codePointAt(i - 1)!) || run.length > 0
      const nextOk = j === lineEnd || isLineSpace(text.codePointAt(j)!)
      if (len >= MIN_ASCII_DIVIDER_LENGTH && prevOk && nextOk) {
        for (let k = i; k < j; k++) {
          const cp = text.charCodeAt(k)
          run.push({ char: text[k], codePoint: cp, block: ASCII_DIVIDER_BLOCK.name, start: textStart + k, end: textStart + k + 1 })
        }
        runForceSep = true
        i = j
        continue
      }
      lineIsPureDivider = false
      flushRun()
      i = j
      continue
    }

    if (isLineSpace(codePoint)) {
      flushRun()
      i += width
      continue
    }

    lineIsPureDivider = false
    flushRun()
    i += width
  }

  flushRun()
  if (lineRuns.length === 0) return

  if (lineIsPureDivider && lineRuns.length >= 3) {
    const sliceOf = (r: { glyphs: VNextSymbolGlyph[] }) =>
      text.slice(r.glyphs[0].start - textStart, r.glyphs[r.glyphs.length - 1].end - textStart)
    const firstText = sliceOf(lineRuns[0])
    const lastText = sliceOf(lineRuns[lineRuns.length - 1])
    let allSame = true
    for (let r = 1; r < lineRuns.length; r++) {
      if (sliceOf(lineRuns[r]) !== firstText) { allSame = false; break }
    }
    if (firstText === lastText || allSame) {
      const merged: VNextSymbolGlyph[] = []
      for (let r = 0; r < lineRuns.length; r++) {
        const g = lineRuns[r].glyphs
        for (let k = 0; k < g.length; k++) merged.push(g[k])
      }
      emitRun(merged, true)
      return
    }
  }

  for (let r = 0; r < lineRuns.length; r++) {
    emitRun(lineRuns[r].glyphs, lineRuns[r].forceSeparator)
  }
}

export function scanVNextSymbolText(
  text: string,
  textStart: number,
  symbolsOut: VNextSymbolRun[],
  separatorsOut: VNextSymbolRun[],
): void {
  if (!MAYBE_SYMBOL.test(text)) return
  let lineStart = 0
  while (lineStart <= text.length) {
    const nl = text.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? text.length : nl
    if (lineEnd > lineStart) scanLine(text, lineStart, lineEnd, textStart, symbolsOut, separatorsOut)
    if (nl === -1) break
    lineStart = nl + 1
  }
}

// ─── OKLab Palette Remap Planner ─────────────────────────────────────────────

const DEFAULT_MIN_CONFIDENCE = 0.7
const STRUCTURAL_GLYPH_BLOCKS: ReadonlySet<string> = new Set(['box-drawing', 'block-elements'])

interface CachedGradientRemap {
  readonly unchanged: boolean
  readonly replacement: string
  readonly fromStr: string
  readonly toStr: string
  readonly stops: {
    readonly from: readonly string[]
    readonly to: readonly string[]
    readonly positions: readonly number[]
  }
}

const MAX_REMAP_OFFSET = 0x7fff_ffff

/**
 * Compact Data-Oriented compiled index for a `VNextRestyleFindings` snapshot.
 * Built once on first `planVNextPaletteRemap(findings, ...)` and memoized via `WeakMap`:
 *  - Pre-merges the 5 streams into source order ONCE (eliminating 2.1M merge comparisons/switch)
 *  - Interns distinct colors, gradients, accents, symbols, and separators into tiny dense ID tables
 *    so subsequent theme switches remap O(distinct) values (~0.02 ms) and emit actions in a single
 *    sequential TypedArray pass with zero Map lookups, zero string compares, and zero prescans!
 */
export interface CompiledRemapIndex {
  readonly count: number
  /** 0=color, 1=gradient, 2=boxAccent, 3=symbol, 4=separator */
  readonly kinds: Uint8Array
  readonly starts: Int32Array
  readonly ends: Int32Array
  readonly valIds: Uint32Array
  readonly confs: Float64Array
  readonly distinctColorHex: readonly string[]
  readonly distinctGrads: readonly VNextGradientTag[]
  readonly distinctAccentHex: readonly string[]
  readonly distinctSymRuns: readonly VNextSymbolRun[]
  readonly distinctSymTexts: readonly string[]
  readonly distinctSepTexts: readonly string[]
  readonly hasColors: boolean
  readonly hasGrads: boolean
  readonly hasAccents: boolean
  readonly hasSyms: boolean
  readonly hasSeps: boolean
}

const compiledRemapCache = new WeakMap<VNextRestyleFindings, CompiledRemapIndex>()

function compileRemapIndex(findings: VNextRestyleFindings): CompiledRemapIndex {
  const colors = findings.colors
  const gradTags = findings.gradientTags
  const accents = findings.boxAccents
  const syms = findings.symbols
  const seps = findings.separators

  const cLen = colors.length
  const gLen = gradTags.length
  const aLen = accents.length
  const sLen = syms.length
  const pLen = seps.length
  const total = cLen + gLen + aLen + sLen + pLen

  const kinds = new Uint8Array(total)
  const starts = new Int32Array(total)
  const ends = new Int32Array(total)
  const valIds = new Uint32Array(total)
  const confs = new Float64Array(total)

  const distinctColorHex: string[] = []
  const colorIdMap = new Map<string, number>()
  const distinctGrads: VNextGradientTag[] = []
  const gradIdMap = new Map<string, number>()
  const distinctAccentHex: string[] = []
  const accentIdMap = new Map<string, number>()
  const distinctSymRuns: VNextSymbolRun[] = []
  const distinctSymTexts: string[] = []
  const symIdMap = new Map<string, number>()
  const distinctSepTexts: string[] = []
  const sepIdMap = new Map<string, number>()

  let ic = 0, ig = 0, ia = 0, is = 0, ip = 0
  let sc = cLen > 0 ? colors[0].openStart : MAX_REMAP_OFFSET
  let sg = gLen > 0 ? gradTags[0].attributeStart : MAX_REMAP_OFFSET
  let sa = aLen > 0 ? accents[0].start : MAX_REMAP_OFFSET
  let ss = sLen > 0 ? syms[0].start : MAX_REMAP_OFFSET
  let sp = pLen > 0 ? seps[0].start : MAX_REMAP_OFFSET

  let lastCHex = '', lastCId = 0
  let lastGAttr = '', lastGId = 0
  let lastAHex = '', lastAId = 0
  let lastSText = '', lastSId = 0
  let lastPText = '', lastPId = 0

  let out = 0
  let prevStart = -1
  let sorted = true

  while (out < total) {
    let best = 0
    let minStart = sc
    if (sg < minStart) { minStart = sg; best = 1 }
    if (sa < minStart) { minStart = sa; best = 2 }
    if (ss < minStart) { minStart = ss; best = 3 }
    if (sp < minStart) { minStart = sp; best = 4 }
    if (minStart === MAX_REMAP_OFFSET) break
    if (minStart < prevStart) sorted = false
    prevStart = minStart

    kinds[out] = best
    if (best === 0) {
      const c = colors[ic++]
      sc = ic < cLen ? colors[ic].openStart : MAX_REMAP_OFFSET
      const hex = c.hex
      let vid: number
      if (hex === lastCHex && distinctColorHex.length > 0) {
        vid = lastCId
      } else {
        const existing = colorIdMap.get(hex)
        if (existing !== undefined) vid = existing
        else { vid = distinctColorHex.length; distinctColorHex.push(hex); colorIdMap.set(hex, vid) }
        lastCHex = hex; lastCId = vid
      }
      starts[out] = c.openStart
      ends[out] = c.openEnd
      valIds[out] = vid
      confs[out] = c.confidence
    } else if (best === 1) {
      const g = gradTags[ig++]
      sg = ig < gLen ? gradTags[ig].attributeStart : MAX_REMAP_OFFSET
      const attr = g.attribute
      let vid: number
      if (attr === lastGAttr && distinctGrads.length > 0) {
        vid = lastGId
      } else {
        const existing = gradIdMap.get(attr)
        if (existing !== undefined) vid = existing
        else { vid = distinctGrads.length; distinctGrads.push(g); gradIdMap.set(attr, vid) }
        lastGAttr = attr; lastGId = vid
      }
      starts[out] = g.attributeStart
      ends[out] = g.attributeEnd
      valIds[out] = vid
      confs[out] = g.confidence
    } else if (best === 2) {
      const a = accents[ia++]
      sa = ia < aLen ? accents[ia].start : MAX_REMAP_OFFSET
      const hex = a.hex
      let vid: number
      if (hex === lastAHex && distinctAccentHex.length > 0) {
        vid = lastAId
      } else {
        const existing = accentIdMap.get(hex)
        if (existing !== undefined) vid = existing
        else { vid = distinctAccentHex.length; distinctAccentHex.push(hex); accentIdMap.set(hex, vid) }
        lastAHex = hex; lastAId = vid
      }
      starts[out] = a.start
      ends[out] = a.end
      valIds[out] = vid
      confs[out] = a.confidence
    } else if (best === 3) {
      const r = syms[is++]
      ss = is < sLen ? syms[is].start : MAX_REMAP_OFFSET
      const text = r.text
      let vid: number
      if (text === lastSText && distinctSymRuns.length > 0) {
        vid = lastSId
      } else {
        const existing = symIdMap.get(text)
        if (existing !== undefined) vid = existing
        else { vid = distinctSymRuns.length; distinctSymRuns.push(r); distinctSymTexts.push(text); symIdMap.set(text, vid) }
        lastSText = text; lastSId = vid
      }
      starts[out] = r.start
      ends[out] = r.end
      valIds[out] = vid
      confs[out] = r.confidence
    } else {
      const r = seps[ip++]
      sp = ip < pLen ? seps[ip].start : MAX_REMAP_OFFSET
      const text = r.text
      let vid: number
      if (text === lastPText && distinctSepTexts.length > 0) {
        vid = lastPId
      } else {
        const existing = sepIdMap.get(text)
        if (existing !== undefined) vid = existing
        else { vid = distinctSepTexts.length; distinctSepTexts.push(text); sepIdMap.set(text, vid) }
        lastPText = text; lastPId = vid
      }
      starts[out] = r.start
      ends[out] = r.end
      valIds[out] = vid
      confs[out] = r.confidence
    }
    out++
  }

  // Rare fallback if a caller passed unsorted findings arrays
  if (!sorted) {
    const order = new Int32Array(out)
    for (let i = 0; i < out; i++) order[i] = i
    order.sort((a, b) => starts[a] - starts[b])
    const nk = new Uint8Array(out), ns = new Int32Array(out), ne = new Int32Array(out)
    const nv = new Uint32Array(out), nc = new Float64Array(out)
    for (let i = 0; i < out; i++) {
      const src = order[i]
      nk[i] = kinds[src]; ns[i] = starts[src]; ne[i] = ends[src]; nv[i] = valIds[src]; nc[i] = confs[src]
    }
    return {
      count: out, kinds: nk, starts: ns, ends: ne, valIds: nv, confs: nc,
      distinctColorHex, distinctGrads, distinctAccentHex, distinctSymRuns, distinctSymTexts, distinctSepTexts,
      hasColors: cLen > 0, hasGrads: gLen > 0, hasAccents: aLen > 0, hasSyms: sLen > 0, hasSeps: pLen > 0,
    }
  }

  return {
    count: out, kinds, starts, ends, valIds, confs,
    distinctColorHex, distinctGrads, distinctAccentHex, distinctSymRuns, distinctSymTexts, distinctSepTexts,
    hasColors: cLen > 0, hasGrads: gLen > 0, hasAccents: aLen > 0, hasSyms: sLen > 0, hasSeps: pLen > 0,
  }
}

function samplePaletteAt(
  paletteUpper: readonly string[],
  paletteOklab: readonly ReturnType<typeof hexToOklabCached>[],
  t: number,
): string {
  const n = paletteUpper.length
  if (n === 1) return paletteUpper[0]
  const clamped = t < 0 ? 0 : t > 1 ? 1 : t
  const scaled = clamped * (n - 1)
  const index = scaled | 0
  if (index >= n - 1) return paletteUpper[n - 1]
  return mixOklabToHex(paletteOklab[index], paletteOklab[index + 1], scaled - index).toUpperCase()
}

function nearestPaletteColorCached(
  hex: string,
  nearestCache: Map<string, string>,
  paletteUpper: readonly string[],
  paletteOklab: readonly ReturnType<typeof hexToOklabCached>[],
): string {
  const cached = nearestCache.get(hex)
  if (cached !== undefined) return cached
  const target = hexToOklabCached(hex)
  let bestIdx = 0
  let bestDist = Infinity
  for (let i = 0; i < paletteOklab.length; i++) {
    const dist = perceptualDistanceOklab(target, paletteOklab[i])
    if (dist < bestDist) { bestDist = dist; bestIdx = i }
  }
  const result = paletteUpper[bestIdx]
  nearestCache.set(hex, result)
  return result
}

function substituteGlyph(
  table: Map<string, string>,
  taken: Set<string>,
  source: string,
  replacements: readonly string[],
): string {
  const existing = table.get(source)
  if (existing !== undefined) return existing
  let chosen: string | undefined
  for (let i = 0; i < replacements.length; i++) {
    if (!taken.has(replacements[i])) { chosen = replacements[i]; break }
  }
  if (chosen === undefined) chosen = replacements[table.size % replacements.length]
  table.set(source, chosen)
  taken.add(chosen)
  return chosen
}

/**
 * Emit a bounded slice `[from, to)` of compiled remap actions directly into `actions`.
 * Zero Map lookups, zero string compares, zero 5-way merge — pure sequential TypedArray scan!
 */
function emitCompiledRemapSlice(
  idx: CompiledRemapIndex,
  from: number,
  to: number,
  actions: VNextRemapAction[],
  outIdx: number,
  colorTo: readonly string[],
  colorTag: readonly string[],
  gradRemaps: readonly CachedGradientRemap[],
  accentTo: readonly string[],
  symRep: readonly string[],
  sepRep: readonly string[],
  minConfidence: number,
): number {
  const kinds = idx.kinds
  const starts = idx.starts
  const ends = idx.ends
  const valIds = idx.valIds
  const confs = idx.confs
  const dColorHex = idx.distinctColorHex
  const dAccentHex = idx.distinctAccentHex
  const dSymTexts = idx.distinctSymTexts
  const dSepTexts = idx.distinctSepTexts
  const hasC = colorTo.length > 0
  const hasG = gradRemaps.length > 0
  const hasA = accentTo.length > 0
  const hasS = symRep.length > 0
  const hasP = sepRep.length > 0

  for (let i = from; i < to; i++) {
    const k = kinds[i]
    const vid = valIds[i]
    if (k === 0) {
      if (!hasC) continue
      const tag = colorTag[vid]
      if (tag.length === 0) continue
      const conf = confs[i]
      actions[outIdx++] = {
        kind: 'recolor',
        payload: {
          range: { start: starts[i], end: ends[i] },
          replacement: tag,
          from: dColorHex[vid],
          to: colorTo[vid],
          confidence: conf,
          recommended: conf >= minConfidence,
          gradient: false,
        },
      }
    } else if (k === 1) {
      if (!hasG) continue
      const gr = gradRemaps[vid]
      if (gr.unchanged) continue
      const conf = confs[i]
      actions[outIdx++] = {
        kind: 'regradient',
        payload: {
          range: { start: starts[i], end: ends[i] },
          replacement: gr.replacement,
          from: gr.fromStr,
          to: gr.toStr,
          confidence: conf,
          recommended: conf >= minConfidence,
          gradient: true,
          stops: gr.stops,
        },
      }
    } else if (k === 2) {
      if (!hasA) continue
      const t = accentTo[vid]
      if (t.length === 0) continue
      const conf = confs[i]
      actions[outIdx++] = {
        kind: 'recolor',
        payload: {
          range: { start: starts[i], end: ends[i] },
          replacement: t,
          from: dAccentHex[vid],
          to: t,
          confidence: conf,
          recommended: conf >= minConfidence,
        },
      }
    } else if (k === 3) {
      if (!hasS) continue
      const rep = symRep[vid]
      if (rep.length === 0) continue
      const conf = confs[i]
      actions[outIdx++] = {
        kind: 'resymbol',
        payload: {
          range: { start: starts[i], end: ends[i] },
          replacement: rep,
          from: dSymTexts[vid],
          to: rep,
          confidence: conf,
          recommended: conf >= minConfidence,
        },
      }
    } else {
      if (!hasP) continue
      const rep = sepRep[vid]
      if (rep.length === 0) continue
      const conf = confs[i]
      actions[outIdx++] = {
        kind: 'reseparator',
        payload: {
          range: { start: starts[i], end: ends[i] },
          replacement: rep,
          from: dSepTexts[vid],
          to: rep,
          confidence: conf,
          recommended: conf >= minConfidence,
        },
      }
    }
  }
  return outIdx
}

export function planVNextPaletteRemap(
  findings: VNextRestyleFindings,
  palette: VNextPalette,
  options: VNextPaletteRemapOptions = {},
): readonly VNextRemapAction[] {
  let idx = compiledRemapCache.get(findings)
  if (idx === undefined) {
    idx = compileRemapIndex(findings)
    compiledRemapCache.set(findings, idx)
  }
  return planVNextPaletteRemapFromIndex(idx, palette, options)
}

export function planVNextPaletteRemapFromIndex(
  idx: CompiledRemapIndex,
  palette: VNextPalette,
  options: VNextPaletteRemapOptions = {},
): readonly VNextRemapAction[] {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE
  if (idx.count === 0) return []

  const hasPalColors = palette.colors.length > 0
  const paletteOklab = hasPalColors ? palette.colors.map(hexToOklabCached) : []
  const paletteUpper = hasPalColors ? palette.colors.map(c => c.toUpperCase()) : []
  const nearestCache = new Map<string, string>()

  // 1. Pre-remap O(distinct) colors, gradients, box accents
  let colorTo: string[] = []
  let colorTag: string[] = []
  let gradRemaps: CachedGradientRemap[] = []
  let accentTo: string[] = []
  if (hasPalColors) {
    if (idx.hasColors) {
      const d = idx.distinctColorHex
      colorTo = new Array<string>(d.length)
      colorTag = new Array<string>(d.length)
      for (let i = 0; i < d.length; i++) {
        const hex = d[i]
        const to = nearestPaletteColorCached(hex, nearestCache, paletteUpper, paletteOklab)
        colorTo[i] = to
        colorTag[i] = to === hex ? '' : `[color=${to}]`
      }
    }
    if (idx.hasGrads) {
      const d = idx.distinctGrads
      gradRemaps = new Array<CachedGradientRemap>(d.length)
      for (let i = 0; i < d.length; i++) {
        const tag = d[i]
        const stopLen = tag.stops.length
        const from = new Array<string>(stopLen)
        const to = new Array<string>(stopLen)
        const positions = new Array<number>(stopLen)
        let allSame = true
        for (let s = 0; s < stopLen; s++) {
          const st = tag.stops[s]
          from[s] = st.hex
          positions[s] = st.position
          const sampled = samplePaletteAt(paletteUpper, paletteOklab, ease(st.position, 'linear'))
          to[s] = sampled
          if (sampled !== st.hex) allSame = false
        }
        if (allSame) {
          gradRemaps[i] = { unchanged: true, replacement: '', fromStr: '', toStr: '', stops: { from, to, positions } }
        } else {
          let replacement = ''
          let cursor = 0
          for (let s = 0; s < stopLen; s++) {
            const stop = tag.stops[s]
            const start = stop.start - tag.attributeStart
            replacement += tag.attribute.slice(cursor, start) + to[s]
            cursor = stop.end - tag.attributeStart
          }
          replacement += tag.attribute.slice(cursor)
          gradRemaps[i] = {
            unchanged: false,
            replacement,
            fromStr: from.join(', '),
            toStr: to.join(', '),
            stops: { from, to, positions },
          }
        }
      }
    }
    if (idx.hasAccents) {
      const d = idx.distinctAccentHex
      accentTo = new Array<string>(d.length)
      for (let i = 0; i < d.length; i++) {
        const hex = d[i]
        const to = nearestPaletteColorCached(hex, nearestCache, paletteUpper, paletteOklab)
        accentTo[i] = to === hex ? '' : to
      }
    }
  }

  // 2. Pre-remap O(distinct) symbols
  let symRep: string[] = []
  if (palette.symbols.length > 0 && idx.hasSyms) {
    const d = idx.distinctSymRuns
    const symbolMap = new Map<string, string>()
    const symbolTaken = new Set<string>()
    const repSet = new Set(palette.symbols)
    for (let i = 0; i < d.length; i++) {
      const glyphs = d[i].glyphs
      for (let j = 0; j < glyphs.length; j++) {
        if (STRUCTURAL_GLYPH_BLOCKS.has(glyphs[j].block)) continue
        const ch = glyphs[j].char
        if (!symbolMap.has(ch) && repSet.has(ch)) { symbolMap.set(ch, ch); symbolTaken.add(ch) }
      }
    }
    symRep = new Array<string>(d.length)
    for (let i = 0; i < d.length; i++) {
      const run = d[i]
      let replacement = ''
      const glyphs = run.glyphs
      for (let j = 0; j < glyphs.length; j++) {
        if (STRUCTURAL_GLYPH_BLOCKS.has(glyphs[j].block)) replacement += glyphs[j].char
        else replacement += substituteGlyph(symbolMap, symbolTaken, glyphs[j].char, palette.symbols)
      }
      symRep[i] = replacement === run.text ? '' : replacement
    }
  }

  // 3. Pre-remap O(distinct) separators
  let sepRep: string[] = []
  if (palette.separators.length > 0 && idx.hasSeps) {
    const d = idx.distinctSepTexts
    const sepMap = new Map<string, string>()
    const sepTaken = new Set<string>()
    const repSet = new Set(palette.separators)
    for (let i = 0; i < d.length; i++) {
      const text = d[i]
      if (!sepMap.has(text) && repSet.has(text)) { sepMap.set(text, text); sepTaken.add(text) }
    }
    sepRep = new Array<string>(d.length)
    for (let i = 0; i < d.length; i++) {
      const text = d[i]
      const replacement = substituteGlyph(sepMap, sepTaken, text, palette.separators)
      sepRep[i] = replacement === text ? '' : replacement
    }
  }

  // 4. Emit actions in 8K batches (instant entry-point TurboFan, zero OSR!)
  const total = idx.count
  const actions: VNextRemapAction[] = new Array(total)
  let outIdx = 0
  for (let base = 0; base < total; base += 8192) {
    const end = base + 8192 < total ? base + 8192 : total
    outIdx = emitCompiledRemapSlice(
      idx, base, end, actions, outIdx,
      colorTo, colorTag, gradRemaps, accentTo, symRep, sepRep, minConfidence,
    )
  }
  if (outIdx < total) actions.length = outIdx
  return actions
}
