/**
 * Quasar vNext — Phase 6.0: Summary-Guided Lossless BBCode Exporter
 *
 * Uses O(1) root monoid summaries to detect when zero export rewrites or
 * synthetic overrides apply, and explicitly separates:
 *  (1) decisionMs    — O(1) cost of proving pass-through eligibility
 *  (2) materializeMs — cost of materializing a full UTF-16 string from EditedText
 */

import type { SourceSnapshot, Utf16Offset } from './contracts'
import type { VNextChildBranch, VNextContainerNode, VNextSyntaxChunk, VNextSyntaxSnapshot } from './SyntaxSnapshot'
import { evaluateEffect, parseEffectParams, type EffectKind, type StyledSegment } from '../Utils/EffectMath'
import { clampFontSizeValue } from '../Utils/FontSizeLimits'
import { toTokenResolver, type TokenResolverFn, type TokenSource } from '../Tokens'
import { VNextSourceSnapshot } from './SourceSnapshot'

export interface VNextExportOptions {
  readonly target?: 'miliastry' | 'osu' | 'lyne'
  readonly tokens?: TokenSource
  readonly resolveTokens?: boolean
}

export type VNextExportTarget = NonNullable<VNextExportOptions['target']>

const TOKEN_REF_RE = /\$([\p{L}_][\p{L}\p{M}\p{N}_-]*)/gu

function expandTokenRefs(text: string, resolve: TokenResolverFn): string {
  if (text.indexOf('$') === -1) return text
  return text.replace(TOKEN_REF_RE, (match, name: string) => {
    const resolved = resolve(name) ?? resolve(match)
    return resolved !== undefined ? resolved : match
  })
}

export interface VNextExportResult {
  readonly text: string
  readonly passedThrough: boolean
  readonly decisionMs: number
  readonly materializeMs: number
}

function hasAnySyntheticText(item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch): boolean {
  if (item.kind === 'chunk') return item.auxSyntheticCount > 0
  if (item.kind === 'container') {
    if (item.syntheticText !== undefined) return true
    return hasAnySyntheticText(item.body)
  }
  for (let i = 0; i < item.children.length; i++) {
    if (hasAnySyntheticText(item.children[i])) return true
  }
  return false
}

const SYNTHETIC_TRANSPARENT_KINDS: ReadonlySet<string> = new Set([
  'document',
  'paragraph',
  'text',
  'spacing',
  'empty_line',
])

const SYNTHETIC_TAG_ALIASES: Readonly<Record<string, string>> = {
  bold: 'b',
  italic: 'i',
  underline: 'u',
  strikethrough: 's',
  inline_code: 'c',
  image: 'img',
}

function wrapSyntheticBBCode(kind: string, attr: string, inner: string): string {
  if (SYNTHETIC_TRANSPARENT_KINDS.has(kind)) return inner
  if (kind === 'list_item') return `[*]${inner}`
  const tag = SYNTHETIC_TAG_ALIASES[kind] ?? kind
  return `[${tag}${attr}]${inner}[/${tag}]`
}

const OSU_EFFECT_KINDS: ReadonlySet<string> = new Set<EffectKind>([
  'gradient',
  'grow',
  'sinewave',
  'rainbow',
  'paint',
])

const OSU_UNWRAP_KINDS: ReadonlySet<string> = new Set([
  // Miliastry-only tags
  'font', 'zalgo', 'aesthetic', 'sparkle', 'bubble', 'flower', 'svg', 'group',
  'profilecard', 'beatmap', 'progress', 'divider', 'score', 'composition', 'pane',
  // Lyne-only tags
  'boxw', 'wnotice', 'tables', 'table_row', 'table_col', 'table_th', 'gallery',
  'columns', 'column', 'separator', 'scroll', 'sup', 'sub', 'abbr', 'mark', 'kbd',
  'tooltip', 'flip', 'raw', 'plain', 'guild', 'map', 'align', 'effect', 'anim',
  'container', 'style_tag', 'neon', 'shimmer', 'glitch', 'typewriter', 'wave',
  'fire', 'ice', 'ghost', 'glow', 'outline', 'emboss', 'engrave', 'pulse',
  'bounce', 'shake', 'levitate', 'fade-in', 'fade-out', 'card', 'glass',
  'neon-box', 'square', 'row', 'col', 'th', 'bg', 'hr', 'table', 'tr', 'td',
  // `video` and `audio` are absent on purpose: they are osu!'s own [youtube] and [audio].
])

function segmentsToOsuBBCode(segments: readonly StyledSegment[]): string {
  let out = ''
  for (const s of segments) {
    let text = s.text
    if (s.color !== undefined) text = `[color=${s.color}]${text}[/color]`
    if (s.size !== undefined) text = `[size=${s.size}]${text}[/size]`
    out += text
  }
  return out
}

const UNPAINTED_KINDS: ReadonlySet<string> = new Set([
  'image',
  'video',
  'audio',
  'imagemap',
  'svg',
  'code',
])

const PROSE_LEAF_KINDS: ReadonlySet<string> = new Set([
  'text',
  'spacing',
  'empty_line',
])

interface PaintState {
  text: string
  segments: StyledSegment[]
  segmentOf: Uint32Array
  cursor: number
}

function createPaintState(text: string, segments: StyledSegment[]): PaintState | null {
  const segmentOf = new Uint32Array(text.length)
  let at = 0
  for (let i = 0; i < segments.length; i++) {
    const length = segments[i].text.length
    if (!text.startsWith(segments[i].text, at)) return null
    segmentOf.fill(i, at, at + length)
    at += length
  }
  return at === text.length ? { text, segments, segmentOf, cursor: 0 } : null
}

function alignPaintCursor(paint: PaintState, text: string): boolean {
  if (text.length === 0 || paint.text.startsWith(text, paint.cursor)) return true
  let cursor = paint.cursor
  while (cursor < paint.text.length && paint.text.charCodeAt(cursor) === 0x0a) {
    cursor++
    if (paint.text.startsWith(text, cursor)) {
      paint.cursor = cursor
      return true
    }
  }
  return false
}

function paintText(paint: PaintState, text: string): string {
  if (!alignPaintCursor(paint, text)) return text
  let out = ''
  let i = 0
  while (i < text.length) {
    const index = paint.segmentOf[paint.cursor + i]
    const segment = paint.segments[index]
    let end = i + 1
    while (end < text.length && paint.segmentOf[paint.cursor + end] === index) end++
    const run = text.slice(i, end)
    if (segment.color !== undefined) out += `[color=${segment.color}]${run}[/color]`
    else if (segment.size !== undefined) out += `[size=${segment.size}]${run}[/size]`
    else out += run
    i = end
  }
  paint.cursor += text.length
  return out
}

function stripAttrQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function extractRawAttr(attrText: string | undefined, openingTag: string): string {
  if (attrText !== undefined) {
    const raw = attrText.startsWith('=') ? attrText.slice(1) : attrText
    return stripAttrQuotes(raw)
  }
  const eq = openingTag.indexOf('=')
  if (eq < 0) return ''
  const close = openingTag.lastIndexOf(']')
  const raw = close > eq ? openingTag.slice(eq + 1, close) : openingTag.slice(eq + 1)
  return stripAttrQuotes(raw)
}

/**
 * The text a box's rich title was parsed from (see `parseRichTitleSubtree`):
 * everything after the first `=` of the opening tag, quotes included.
 */
function richTitleSource(attrText: string | undefined, openingTag: string): string {
  if (attrText !== undefined) return attrText.startsWith('=') ? attrText.slice(1) : attrText
  const eq = openingTag.indexOf('=')
  if (eq < 0 || !openingTag.endsWith(']')) return ''
  return openingTag.slice(eq + 1, -1)
}

function extractSlotPlainText(
  snapshot: VNextSyntaxSnapshot,
  chunk: VNextSyntaxChunk,
  source: SourceSnapshot,
  slot: number,
  baseOff: Utf16Offset,
): string {
  const out: string[] = []
  const visit = (idx: number) => {
    const sz = chunk.subtreeSize(idx)
    if (sz === 1) {
      const kind = snapshot.kinds[chunk.kindId(idx)] ?? 'text'
      if (!PROSE_LEAF_KINDS.has(kind)) return
      const syn = chunk.syntheticText(idx)
      if (syn !== undefined) {
        out.push(syn)
      } else {
        const s = baseOff + chunk.startDelta(idx)
        out.push(source.slice(s, s + chunk.width(idx)))
      }
      return
    }
    let child = idx + 1
    const end = idx + sz
    while (child < end) {
      visit(child)
      child += chunk.subtreeSize(child)
    }
  }
  let child = slot + 1
  const end = slot + chunk.subtreeSize(slot)
  while (child < end) {
    visit(child)
    child += chunk.subtreeSize(child)
  }
  return out.join('')
}

function extractItemPlainText(
  snapshot: VNextSyntaxSnapshot,
  item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
  source: SourceSnapshot,
  baseOff: Utf16Offset,
): string {
  if (item.kind === 'chunk') {
    const out: string[] = []
    for (let r = 0; r < item.rootCount; r++) {
      const slot = item.rootSlot(r)
      if (item.subtreeSize(slot) === 1) {
        const kind = snapshot.kinds[item.kindId(slot)] ?? 'text'
        if (!PROSE_LEAF_KINDS.has(kind)) continue
        const syn = item.syntheticText(slot)
        out.push(syn ?? source.slice(baseOff + item.startDelta(slot), baseOff + item.startDelta(slot) + item.width(slot)))
      } else {
        out.push(extractSlotPlainText(snapshot, item, source, slot, baseOff))
      }
    }
    return out.join('')
  }
  if (item.kind === 'container') {
    return extractItemPlainText(snapshot, item.body, source, baseOff + item.leading)
  }
  const out: string[] = []
  let off = baseOff
  for (let i = 0; i < item.children.length; i++) {
    const c = item.children[i]
    out.push(extractItemPlainText(snapshot, c, source, off))
    off += c.utf16Width
  }
  return out.join('')
}

function formatElementForTarget(
  kind: string,
  attr: string,
  openRaw: string,
  closeRaw: string,
  inner: string,
  target: VNextExportTarget,
  tokenResolver?: TokenResolverFn,
): string {
  const resolvedAttr = tokenResolver && attr ? expandTokenRefs(attr, tokenResolver) : attr
  const resolvedOpen = tokenResolver && openRaw ? expandTokenRefs(openRaw, tokenResolver) : openRaw

  if (target === 'osu') {
    if (OSU_UNWRAP_KINDS.has(kind)) {
      return inner
    }
    if (kind === 'heading') {
      return `[heading]${inner}[/heading]`
    }
    if (kind === 'spoilerbox') {
      const rawAttr = resolvedAttr || (resolvedOpen.includes('=') ? `=${extractRawAttr(undefined, resolvedOpen)}` : '')
      if (rawAttr) return `[box${rawAttr}]${inner}[/box]`
    }
    if (kind === 'font_size' && (resolvedAttr || resolvedOpen.includes('='))) {
      const val = extractRawAttr(resolvedAttr || undefined, resolvedOpen)
      if (val) {
        const clamped = clampFontSizeValue(val, 'osu')
        return `[size=${clamped}]${inner}[/size]`
      }
    }
    if (kind === 'imagemap' && inner !== '') {
      const head = inner.startsWith('\n') ? '' : '\n'
      const tail = inner.endsWith('\n') ? '' : '\n'
      return `${resolvedOpen || '[imagemap]'}${head}${inner}${tail}${closeRaw || '[/imagemap]'}`
    }
  } else if (target === 'lyne') {
    if (kind === 'effect' || kind === 'anim' || kind === 'container') {
      let canonicalAttr = resolvedAttr
      if (!canonicalAttr && resolvedOpen.startsWith('[')) {
        const closeIdx = resolvedOpen.lastIndexOf(']')
        const head = closeIdx > 1 ? resolvedOpen.slice(1, closeIdx) : resolvedOpen.slice(1)
        const eqIdx = head.indexOf('=')
        const rawTag = (eqIdx >= 0 ? head.slice(0, eqIdx) : head).trim().toLowerCase()
        const rawParam = eqIdx >= 0 ? head.slice(eqIdx + 1) : ''
        if (rawTag && rawTag !== kind) {
          canonicalAttr = rawParam ? `=${rawTag}:${rawParam}` : `=${rawTag}`
        } else if (rawParam) {
          canonicalAttr = `=${rawParam}`
        }
      }
      if (canonicalAttr) {
        return `[${kind}${canonicalAttr}]${inner}[/${kind}]`
      }
    }
  }
  if (resolvedOpen || closeRaw) {
    return `${resolvedOpen}${inner}${closeRaw}`
  }
  return wrapSyntheticBBCode(kind, resolvedAttr, inner)
}

function serializeVNextSnapshotToBBCode(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  target: VNextExportTarget = 'miliastry',
  tokenResolver?: TokenResolverFn,
): string {
  const parts: string[] = []
  let activePaint: PaintState | null = null

  const runEffectPaint = (
    kind: string,
    rawAttr: string,
    plainText: string,
    emitBody: () => void,
  ): void => {
    const params = parseEffectParams(rawAttr)
    const segments = evaluateEffect(plainText, kind as EffectKind, params)
    const nextPaint = createPaintState(plainText, segments)
    if (!nextPaint) {
      parts.push(segmentsToOsuBBCode(segments))
      return
    }
    const prevPaint = activePaint
    activePaint = nextPaint
    try {
      emitBody()
    } finally {
      activePaint = prevPaint
      if (prevPaint !== null && alignPaintCursor(prevPaint, plainText)) {
        prevPaint.cursor += plainText.length
      }
    }
  }

  // osu! renders tags inside a box title, but not Miliastry's effects: export the
  // title through this same serializer so a [gradient] there becomes [color] runs.
  const osuBoxTitleAttr = (
    kind: string,
    titleSubtree: VNextSyntaxSnapshot | undefined,
    attr: string,
    openRaw: string,
  ): string | undefined => {
    if (target !== 'osu' || titleSubtree === undefined || (kind !== 'box' && kind !== 'spoilerbox')) return undefined
    const title = richTitleSource(attr || undefined, openRaw)
    if (title.length !== titleSubtree.utf16Width) return undefined
    return `=${serializeVNextSnapshotToBBCode(titleSubtree, VNextSourceSnapshot.fromString(title), target, tokenResolver)}`
  }

  const runUnpainted = (getPlainText: () => string, emitNode: () => void): void => {
    const prevPaint = activePaint
    activePaint = null
    try {
      emitNode()
    } finally {
      activePaint = prevPaint
      if (prevPaint !== null) {
        const skipped = getPlainText()
        if (alignPaintCursor(prevPaint, skipped)) {
          prevPaint.cursor += skipped.length
        }
      }
    }
  }

  const emitChunk = (chunk: VNextSyntaxChunk, baseOff: Utf16Offset) => {
    const emitSlot = (slot: number) => {
      const s = baseOff + chunk.startDelta(slot)
      const w = chunk.width(slot)
      const sz = chunk.subtreeSize(slot)
      if (sz === 1) {
        const kind = snapshot.kinds[chunk.kindId(slot)] ?? 'text'
        const syn = chunk.syntheticText(slot)
        if (syn !== undefined) {
          const text = tokenResolver && kind === 'text' ? expandTokenRefs(syn, tokenResolver) : syn
          parts.push(activePaint !== null && kind === 'text' && text.length > 0 ? paintText(activePaint, text) : text)
          return
        }
        const attr = chunk.attrText(slot) ?? ''
        if (w === 0 && chunk.leading(slot) === 0 && chunk.trailing(slot) === 0) {
          parts.push(formatElementForTarget(kind, attr, '', '', '', target, tokenResolver))
          return
        }
        if (target === 'osu' && OSU_UNWRAP_KINDS.has(kind)) {
          return
        }
        const raw = source.slice(s, s + w)
        const text = tokenResolver && kind === 'text' ? expandTokenRefs(raw, tokenResolver) : raw
        if (activePaint !== null && kind === 'text' && text.length > 0) {
          parts.push(paintText(activePaint, text))
          return
        }
        parts.push(text)
        return
      }
      const l = chunk.leading(slot)
      const t = chunk.trailing(slot)
      const kind = snapshot.kinds[chunk.kindId(slot)] ?? 'document'
      const attr = chunk.attrText(slot) ?? ''
      const openRaw = l > 0 ? source.slice(s, s + l) : ''
      const closeRaw = t > 0 ? source.slice(s + w - t, s + w) : ''
      const emitChildren = () => {
        let child = slot + 1
        const end = slot + sz
        while (child < end) {
          emitSlot(child)
          child += chunk.subtreeSize(child)
        }
      }

      if (target === 'osu' && OSU_EFFECT_KINDS.has(kind)) {
        const rawAttr0 = extractRawAttr(attr || undefined, openRaw)
        const rawAttr = tokenResolver ? expandTokenRefs(rawAttr0, tokenResolver) : rawAttr0
        const plainText0 = extractSlotPlainText(snapshot, chunk, source, slot, baseOff)
        const plainText = tokenResolver ? expandTokenRefs(plainText0, tokenResolver) : plainText0
        runEffectPaint(kind, rawAttr, plainText, emitChildren)
        return
      }

      const emitWrapped = () => {
        const before = parts.length
        emitChildren()
        const inner = parts.splice(before).join('')
        const titleAttr = osuBoxTitleAttr(kind, chunk.titleSubtree(slot), attr, openRaw)
        parts.push(titleAttr !== undefined
          ? `[box${titleAttr}]${inner}[/box]`
          : formatElementForTarget(kind, attr, openRaw, closeRaw, inner, target, tokenResolver))
      }

      if (activePaint !== null && UNPAINTED_KINDS.has(kind)) {
        runUnpainted(() => extractSlotPlainText(snapshot, chunk, source, slot, baseOff), emitWrapped)
        return
      }

      emitWrapped()
    }
    for (let r = 0; r < chunk.rootCount; r++) emitSlot(chunk.rootSlot(r))
  }

  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
    if (item.kind === 'chunk') {
      emitChunk(item, baseOff)
    } else if (item.kind === 'container') {
      const kind = snapshot.kinds[item.kindId] ?? 'document'
      const attr = item.attrText ?? ''
      const openRaw = item.leading > 0 ? source.slice(baseOff, baseOff + item.leading) : ''
      const e = baseOff + item.utf16Width
      const closeRaw = item.trailing > 0 ? source.slice(e - item.trailing, e) : ''
      const emitBody = () => visit(item.body, baseOff + item.leading)

      if (target === 'osu' && OSU_EFFECT_KINDS.has(kind)) {
        const rawAttr0 = extractRawAttr(attr || undefined, openRaw)
        const rawAttr = tokenResolver ? expandTokenRefs(rawAttr0, tokenResolver) : rawAttr0
        const plainText0 = extractItemPlainText(snapshot, item.body, source, baseOff + item.leading)
        const plainText = tokenResolver ? expandTokenRefs(plainText0, tokenResolver) : plainText0
        runEffectPaint(kind, rawAttr, plainText, emitBody)
        return
      }

      const emitWrapped = () => {
        const before = parts.length
        emitBody()
        const inner = parts.splice(before).join('')
        const titleAttr = osuBoxTitleAttr(kind, item.titleSubtree, attr, openRaw)
        parts.push(titleAttr !== undefined
          ? `[box${titleAttr}]${inner}[/box]`
          : formatElementForTarget(kind, attr, openRaw, closeRaw, inner, target, tokenResolver))
      }

      if (activePaint !== null && UNPAINTED_KINDS.has(kind)) {
        runUnpainted(() => extractItemPlainText(snapshot, item.body, source, baseOff + item.leading), emitWrapped)
        return
      }

      emitWrapped()
    } else {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        const c = item.children[i]
        visit(c, off)
        off += c.utf16Width
      }
    }
  }
  visit(snapshot.root, 0)
  return parts.join('')
}

/**
 * Detailed lossless BBCode export measuring pass-through decision vs.
 * full string materialization from EditedText separately.
 */
export function exportVNextBBCodeDetailed(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  assumeSourceBacked = true,
): VNextExportResult {
  const t0 = performance.now()
  // O(1) check when revision is known source-backed (or fast chunk metadata check if synthetic possible)
  const canPassThrough =
    snapshot.utf16Width === source.utf16Length &&
    (assumeSourceBacked || !hasAnySyntheticText(snapshot.root))
  const decisionMs = performance.now() - t0

  const t1 = performance.now()
  const text = canPassThrough
    ? source.slice(0, source.utf16Length)
    : serializeVNextSnapshotToBBCode(snapshot, source)
  const materializeMs = performance.now() - t1

  return { text, passedThrough: canPassThrough, decisionMs, materializeMs }
}

/** Lossless (or target-degraded) BBCode export directly from SyntaxSnapshot + SourceSnapshot. */
export function exportVNextBBCode(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  options?: VNextExportOptions,
): string {
  const target: VNextExportTarget = options?.target ?? 'miliastry'
  const shouldResolve = options?.resolveTokens !== undefined ? options.resolveTokens : target === 'osu'
  const tokenResolver = shouldResolve ? toTokenResolver(options?.tokens) : undefined
  if (target === 'osu' || target === 'lyne' || tokenResolver !== undefined) {
    return serializeVNextSnapshotToBBCode(snapshot, source, target, tokenResolver)
  }
  return exportVNextBBCodeDetailed(snapshot, source, !hasAnySyntheticText(snapshot.root)).text
}
