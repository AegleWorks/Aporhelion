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

export function planVNextPaletteRemap(
  findings: VNextRestyleFindings,
  palette: VNextPalette,
  options: VNextPaletteRemapOptions = {},
): readonly VNextRemapAction[] {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE
  const paletteOklab = palette.colors.map(hexToOklabCached)
  const nearestCache = new Map<string, string>()
  const colorTagCache = new Map<string, string>()
  const actions: VNextRemapAction[] = []

  const colorTagFor = (hex: string): string => {
    let tag = colorTagCache.get(hex)
    if (tag === undefined) {
      tag = `[color=${hex}]`
      colorTagCache.set(hex, tag)
    }
    return tag
  }

  const samplePalette = (t: number): string => {
    const colors = palette.colors
    if (colors.length === 1) return colors[0].toUpperCase()
    const clamped = Math.max(0, Math.min(1, t))
    const scaled = clamped * (colors.length - 1)
    const index = Math.floor(scaled)
    if (index >= colors.length - 1) return colors[colors.length - 1].toUpperCase()
    return mixOklabToHex(paletteOklab[index], paletteOklab[index + 1], scaled - index).toUpperCase()
  }

  const nearestPaletteColor = (hex: string): string => {
    const cached = nearestCache.get(hex)
    if (cached !== undefined) return cached
    const target = hexToOklabCached(hex)
    let best = palette.colors[0]
    let bestDist = Infinity
    for (let i = 0; i < palette.colors.length; i++) {
      const dist = perceptualDistanceOklab(target, paletteOklab[i])
      if (dist < bestDist) { bestDist = dist; best = palette.colors[i] }
    }
    const result = best.toUpperCase()
    nearestCache.set(hex, result)
    return result
  }

  // 1. Standalone [color=#HEX]
  if (palette.colors.length > 0) {
    for (let i = 0; i < findings.colors.length; i++) {
      const c = findings.colors[i]
      const to = nearestPaletteColor(c.hex)
      if (to === c.hex) continue
      actions.push({
        kind: 'recolor',
        payload: {
          range: { start: c.openStart, end: c.openEnd },
          replacement: colorTagFor(to),
          from: c.hex,
          to,
          confidence: c.confidence,
          recommended: c.confidence >= minConfidence,
          gradient: false,
        },
      })
    }

    // 2. Native [gradient=...] tags
    for (let i = 0; i < findings.gradientTags.length; i++) {
      const tag = findings.gradientTags[i]
      const from = tag.stops.map(s => s.hex)
      const to = tag.stops.map(s => samplePalette(ease(s.position, 'linear')))
      if (to.every((hex, idx) => hex === from[idx])) continue
      let replacement = ''
      let cursor = 0
      for (let s = 0; s < tag.stops.length; s++) {
        const stop = tag.stops[s]
        const start = stop.start - tag.attributeStart
        replacement += tag.attribute.slice(cursor, start) + to[s]
        cursor = stop.end - tag.attributeStart
      }
      replacement += tag.attribute.slice(cursor)
      actions.push({
        kind: 'regradient',
        payload: {
          range: { start: tag.attributeStart, end: tag.attributeEnd },
          replacement,
          from: from.join(', '),
          to: to.join(', '),
          confidence: tag.confidence,
          recommended: tag.confidence >= minConfidence,
          gradient: true,
          stops: { from, to, positions: tag.stops.map(s => s.position) },
        },
      })
    }

    // 3. Box accents ([box=Title:#hex])
    for (let i = 0; i < findings.boxAccents.length; i++) {
      const a = findings.boxAccents[i]
      const to = nearestPaletteColor(a.hex)
      if (to === a.hex) continue
      actions.push({
        kind: 'recolor',
        payload: {
          range: { start: a.start, end: a.end },
          replacement: to,
          from: a.hex,
          to,
          confidence: a.confidence,
          recommended: a.confidence >= minConfidence,
        },
      })
    }
  }

  const substitute = (table: Map<string, string>, taken: Set<string>, source: string, replacements: readonly string[]): string => {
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

  // 4. Decorative symbols
  if (palette.symbols.length > 0 && findings.symbols.length > 0) {
    const symbolMap = new Map<string, string>()
    const symbolTaken = new Set<string>()
    const repSet = new Set(palette.symbols)
    for (let i = 0; i < findings.symbols.length; i++) {
      const glyphs = findings.symbols[i].glyphs
      for (let j = 0; j < glyphs.length; j++) {
        if (STRUCTURAL_GLYPH_BLOCKS.has(glyphs[j].block)) continue
        const ch = glyphs[j].char
        if (!symbolMap.has(ch) && repSet.has(ch)) { symbolMap.set(ch, ch); symbolTaken.add(ch) }
      }
    }
    for (let i = 0; i < findings.symbols.length; i++) {
      const run = findings.symbols[i]
      let replacement = ''
      for (let j = 0; j < run.glyphs.length; j++) {
        if (STRUCTURAL_GLYPH_BLOCKS.has(run.glyphs[j].block)) replacement += run.glyphs[j].char
        else replacement += substitute(symbolMap, symbolTaken, run.glyphs[j].char, palette.symbols)
      }
      if (replacement === run.text) continue
      actions.push({
        kind: 'resymbol',
        payload: {
          range: { start: run.start, end: run.end },
          replacement,
          from: run.text,
          to: replacement,
          confidence: run.confidence,
          recommended: run.confidence >= minConfidence,
        },
      })
    }
  }

  // 5. Separator lines
  if (palette.separators.length > 0 && findings.separators.length > 0) {
    const sepMap = new Map<string, string>()
    const sepTaken = new Set<string>()
    const repSet = new Set(palette.separators)
    for (let i = 0; i < findings.separators.length; i++) {
      const text = findings.separators[i].text
      if (!sepMap.has(text) && repSet.has(text)) { sepMap.set(text, text); sepTaken.add(text) }
    }
    for (let i = 0; i < findings.separators.length; i++) {
      const run = findings.separators[i]
      const replacement = substitute(sepMap, sepTaken, run.text, palette.separators)
      if (replacement === run.text) continue
      actions.push({
        kind: 'reseparator',
        payload: {
          range: { start: run.start, end: run.end },
          replacement,
          from: run.text,
          to: replacement,
          confidence: run.confidence,
          recommended: run.confidence >= minConfidence,
        },
      })
    }
  }

  // Ensure source order
  let sorted = true
  for (let i = 1; i < actions.length; i++) {
    if (actions[i].payload.range.start < actions[i - 1].payload.range.start) { sorted = false; break }
  }
  if (!sorted) actions.sort((a, b) => a.payload.range.start - b.payload.range.start)
  return Object.freeze(actions)
}
