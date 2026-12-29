/**
 * Quasar vNext — Phase 6.0: Summary-Guided Lossless BBCode Exporter
 *
 * Uses O(1) root monoid summaries to detect when zero export rewrites or
 * synthetic overrides apply, and explicitly separates:
 *  (1) decisionMs    — O(1) cost of proving pass-through eligibility
 *  (2) materializeMs — cost of materializing a full UTF-16 string from EditedText
 */

import type { SourceSnapshot, Utf16Offset } from './contracts'
import { readChunkColumnsInternal, type VNextChildBranch, type VNextContainerNode, type VNextSyntaxChunk, type VNextSyntaxSnapshot } from './SyntaxSnapshot'
import {
  VNEXT_EXT_HAS_DEPRECATED,
  VNEXT_EXT_HAS_DIAG_ATTR,
  VNEXT_EXT_HAS_EFFECT,
  VNEXT_EXT_HAS_IMAGEMAP,
  VNEXT_EXT_HAS_OSU_UNWRAP,
  VNEXT_EXT_HAS_RICH_TITLE,
  VNEXT_EXT_HAS_SYNTHETIC,
  VNEXT_EXT_HAS_UNBALANCED,
  VNEXT_FLAG_HAS_DOLLAR,
  VNEXT_FLAG_HAS_FONT_SIZE,
  VNEXT_FLAG_HAS_HEADING,
  VNEXT_FLAG_HAS_SAME_NAME_NEST,
} from './VNextParser'
import { evaluateEffect, parseEffectParams, type ColorUnder, type EffectKind, type StyledSegment } from '../Utils/EffectMath'
import { opaqueHex } from '../Syntax/nodeAttr'
import { clampFontSizeValue } from '../Utils/FontSizeLimits'
import { toTokenResolver, type TokenResolverFn, type TokenSource } from '../Tokens'
import { availableOsuCompositionWidth } from '../Composition/compositionSpec'
import { VNextSourceSnapshot } from './SourceSnapshot'
import { makeChunkNodeView, makeContainerNodeView } from './VNextCommands'
import { compileVNextCompositionFromSource } from './VNextComposition'
import { createDocumentRevision } from './DocumentRevision'
import { splitBoxAccent } from './VNextBoxAccent'
import { discardedTagRule } from '../Semantic/osu/newlineRules'
import { groupNumber, splitMods } from '../Visitors/osuCards'

export interface VNextExportOptions {
  readonly target?: 'miliastry' | 'osu' | 'lyne'
  readonly tokens?: TokenSource
  readonly resolveTokens?: boolean
  /**
   * How the tree was paired; `'quasar'` by default. Quasar forgives a tag left
   * open or closed out of order, and osu! prints it, so an export to osu! writes
   * the pairs the tree has. An osu!-paired tree already is osu!'s reading: its
   * strays stay as they were typed.
   */
  readonly pairing?: 'quasar' | 'osu'
}

export type VNextExportTarget = NonNullable<VNextExportOptions['target']>

const TOKEN_REF_RE = /\$([\p{L}_][\p{L}\p{M}\p{N}_-]*)/gu

type ExportSource = Pick<SourceSnapshot, 'slice'>

/**
 * A full export reads many nearby spans from the edited rope. Reuse a small
 * local view so each text leaf does not traverse the whole piece tree again.
 * Views only live for this export; the document reader stays unflattened.
 */
function sourceForExport(source: SourceSnapshot): ExportSource {
  const reader = source.reader
  if (typeof reader === 'string' || reader.isMaterialized) return source

  const windowSize = 16_384
  let start = 0
  let end = 0
  let text = ''
  return {
    slice(from: Utf16Offset, to: Utf16Offset): string {
      if (from < 0 || to > source.utf16Length || to < from || to - from >= windowSize) {
        return source.slice(from, to)
      }
      if (from < start || to > end) {
        start = from
        end = Math.min(source.utf16Length, from + windowSize)
        text = source.slice(start, end)
      }
      return text.slice(from - start, to - start)
    },
  }
}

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

const OSU_REWRITE_EXT_MASK =
  VNEXT_EXT_HAS_SYNTHETIC |
  VNEXT_EXT_HAS_OSU_UNWRAP |
  VNEXT_EXT_HAS_EFFECT |
  VNEXT_EXT_HAS_IMAGEMAP |
  VNEXT_EXT_HAS_RICH_TITLE |
  VNEXT_EXT_HAS_DEPRECATED |
  VNEXT_EXT_HAS_DIAG_ATTR |
  VNEXT_EXT_HAS_UNBALANCED

const OSU_REWRITE_FLAG_MASK =
  VNEXT_FLAG_HAS_HEADING |
  VNEXT_FLAG_HAS_FONT_SIZE |
  VNEXT_FLAG_HAS_SAME_NAME_NEST

function hasAnySyntheticText(item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch): boolean {
  return (item.extFlagsMask & VNEXT_EXT_HAS_SYNTHETIC) !== 0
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

/**
 * Kinds an effect does not paint inside. `[color]` is handled next to it: the
 * nearest colour wins, and osu! deletes the text of a [color] nested in another.
 */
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
  while (cursor < paint.text.length && (paint.text.charCodeAt(cursor) === 0x0a || paint.text.charCodeAt(cursor) === 0x0d)) {
    cursor++
    if (paint.text.startsWith(text, cursor)) {
      paint.cursor = cursor
      return true
    }
  }
  return false
}

/**
 * Block containers in osu! that HTMLPurifier refuses to keep inside an inline
 * `<span>` (`[color]`, `[size]`), wiping the outer span to empty before the block.
 */
const OSU_BLOCK_CONTAINERS: ReadonlySet<string> = new Set([
  'center',
  'left',
  'right',
  'notice',
  'box',
  'spoilerbox',
  'quote',
  'list',
  'list_item',
  'heading',
  'code',
  'imagemap',
])

const OSU_CANONICAL_TAG_RENAMES: Readonly<Record<string, string>> = {
  center: 'centre',
  colour: 'color',
  strike: 's',
}

const OSU_KNOWN_LOWER_TAGS: ReadonlySet<string> = new Set([
  'b', 'i', 'u', 's', 'color', 'size', 'c', 'code', 'spoiler',
  'centre', 'left', 'right', 'url', 'email', 'profile', 'img', 'youtube',
  'audio', 'imagemap', 'quote', 'notice', 'spoilerbox', 'box', 'list', 'heading',
])

/**
 * Canonicalizes a known osu! opening/closing tag pair to lowercase and maps
 * osu-unsupported aliases (`[center]` -> `[centre]`, `[colour]` -> `[color]`,
 * `[strike]` -> `[s]`), preserving attribute values verbatim.
 */
function canonicalizeOsuOpenClose(openRaw: string, closeRaw: string): [string, string] {
  let nextOpen = openRaw
  let nextClose = closeRaw
  if (openRaw.startsWith('[') && openRaw.endsWith(']')) {
    const inner = openRaw.slice(1, -1)
    const eq = inner.indexOf('=')
    const rawName = eq >= 0 ? inner.slice(0, eq) : inner
    const lower = rawName.toLowerCase()
    const mapped = OSU_CANONICAL_TAG_RENAMES[lower] ?? lower
    if (OSU_KNOWN_LOWER_TAGS.has(mapped) && mapped !== rawName) {
      nextOpen = eq >= 0 ? `[${mapped}${inner.slice(eq)}]` : `[${mapped}]`
    }
  }
  if (closeRaw.startsWith('[/') && closeRaw.endsWith(']')) {
    const rawName = closeRaw.slice(2, -1)
    const lower = rawName.toLowerCase()
    const mapped = OSU_CANONICAL_TAG_RENAMES[lower] ?? lower
    if (OSU_KNOWN_LOWER_TAGS.has(mapped) && mapped !== rawName) {
      nextClose = `[/${mapped}]`
    }
  }
  return [nextOpen, nextClose]
}

/** osu! tags that take no value: `[b=x]` is not a tag there, and prints as typed. */
const OSU_BARE_TAGS: ReadonlySet<string> = new Set([
  'b', 'i', 'u', 's', 'c', 'code', 'spoiler', 'centre', 'left', 'right', 'notice', 'img', 'imagemap',
])

const NEWLINE_LEAF_RE = /^\r?\n$/
/** What leaves the next text on a line of its own: a newline or the end of a block. */
const OSU_LINE_END_RE = /(?:\n|\[\/(?:box|spoilerbox|notice|quote|list|centre|left|right|code|heading|imagemap)\])$/
/** A value osu! would not read as the editor does, which no flag of the tree reports. */
const UNREAD_VALUE_RE = /\[(?:(?:b|i|u|s|c|code|spoiler|centre|left|right|notice|imagemap)=|quote=(?!"[^"\]]*"\])|box=[^\]\n]*:#[0-9a-f]{3,6}\])/i
const LAST_CLOSER_RE = /\[\/[a-z]+\]$/
const TAG_NAME_RE = /^\[([a-z]+)/

/**
 * The pair osu! needs for a tag Quasar understood: closed, with no value on a
 * tag that takes none, and the author of a quote between quotation marks.
 */
function repairOsuPair(open: string, close: string): [string, string] {
  const name = TAG_NAME_RE.exec(open)?.[1]
  if (name === undefined || !OSU_KNOWN_LOWER_TAGS.has(name)) return [open, close]
  let nextOpen = open
  if (OSU_BARE_TAGS.has(name)) {
    nextOpen = `[${name}]`
  } else if (name === 'quote' && open !== '[quote]') {
    const author = extractRawAttr(undefined, open)
    nextOpen = author ? `[quote="${author}"]` : '[quote]'
  }
  return [nextOpen, close || `[/${name}]`]
}

/** `text` in `color`, or as it is when no outer `[color]` is waiting to be applied. */
function inColor(color: string | null, text: string): string {
  return color !== null && text.length > 0 ? `[color=${color}]${text}[/color]` : text
}

/** `text` in `size`, or as it is when no outer `[size]` is waiting to be applied. */
function inSize(size: string | null, text: string): string {
  return size !== null && text.length > 0 ? `[size=${size}]${text}[/size]` : text
}

/** Applies pending split `[color]` and `[size]` around a text run (outermost color, inner size). */
function inPendingStyles(color: string | null, size: string | null, text: string): string {
  if (text.length === 0) return ''
  return inColor(color, inSize(size, text))
}

/**
 * Composes an inner `[size=Y]` inside a split outer `[size=X]` the way CSS
 * multiplies nested percentage font-sizes (`150% × 50% = 75%`), clamped to osu!.
 */
function composeOsuSize(outerSize: string | null, rawInner: string): string {
  const innerNum = Number.parseFloat(rawInner)
  if (!Number.isFinite(innerNum)) {
    return outerSize ?? String(clampFontSizeValue(rawInner, 'osu'))
  }
  const outerNum = outerSize !== null ? Number.parseFloat(outerSize) : 100
  const combined = Number.isFinite(outerNum) ? Math.round((outerNum * innerNum) / 100) : innerNum
  return String(clampFontSizeValue(String(combined), 'osu'))
}

function isSizeEffectKind(kind: string): boolean {
  return kind === 'grow' || kind === 'sinewave'
}

/**
 * `text` in the active colour and/or size effect's runs. `outerColor` / `outerSize`
 * are split outer tags around the effect: runs an effect leaves unstyled inherit them.
 */
function paintText(
  colorPaint: PaintState | null,
  sizePaint: PaintState | null,
  text: string,
  outerColor: string | null = null,
  outerSize: string | null = null,
): string {
  const useColor = colorPaint !== null && alignPaintCursor(colorPaint, text)
  const useSize = sizePaint !== null && alignPaintCursor(sizePaint, text)
  if (!useColor && !useSize) return inPendingStyles(outerColor, outerSize, text)
  let out = ''
  let i = 0
  while (i < text.length) {
    const cSeg = useColor ? colorPaint.segments[colorPaint.segmentOf[colorPaint.cursor + i]] : undefined
    const sSeg = useSize ? sizePaint.segments[sizePaint.segmentOf[sizePaint.cursor + i]] : undefined
    const col = cSeg?.color ?? outerColor
    const sz = sSeg?.size !== undefined ? String(sSeg.size) : outerSize
    let end = i + 1
    while (end < text.length) {
      const nc = (useColor ? colorPaint.segments[colorPaint.segmentOf[colorPaint.cursor + end]]?.color : undefined) ?? outerColor
      const nsRaw = useSize ? sizePaint.segments[sizePaint.segmentOf[sizePaint.cursor + end]]?.size : undefined
      const ns = nsRaw !== undefined ? String(nsRaw) : outerSize
      if (nc !== col || ns !== sz) break
      end++
    }
    out += inPendingStyles(col, sz, text.slice(i, end))
    i = end
  }
  if (useColor) colorPaint.cursor += text.length
  if (useSize) sizePaint.cursor += text.length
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
  source: ExportSource,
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
  source: ExportSource,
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

/** Whether anything under `item` forces an outer `[color]` to split: nested `[color]`, effect, or osu! block container. */
function itemNeedsColorSplit(
  snapshot: VNextSyntaxSnapshot,
  item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
): boolean {
  const splits = (kindId: number) => {
    const k = snapshot.kinds[kindId]
    return k === 'color' || OSU_EFFECT_KINDS.has(k) || OSU_BLOCK_CONTAINERS.has(k)
  }
  if (item.kind === 'chunk') {
    for (let r = 0; r < item.rootCount; r++) {
      const root = item.rootSlot(r)
      for (let idx = root; idx < root + item.subtreeSize(root); idx++) if (splits(item.kindId(idx))) return true
    }
    return false
  }
  if (item.kind === 'container') return splits(item.kindId) || itemNeedsColorSplit(snapshot, item.body)
  return item.children.some((c) => itemNeedsColorSplit(snapshot, c))
}

/** Whether anything under `item` forces an outer `[size]` to split: nested `[size]`, sizing effect, or osu! block container. */
function itemNeedsSizeSplit(
  snapshot: VNextSyntaxSnapshot,
  item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
): boolean {
  const splits = (kindId: number) => {
    const k = snapshot.kinds[kindId]
    return k === 'font_size' || k === 'grow' || k === 'sinewave' || OSU_BLOCK_CONTAINERS.has(k)
  }
  if (item.kind === 'chunk') {
    for (let r = 0; r < item.rootCount; r++) {
      const root = item.rootSlot(r)
      for (let idx = root; idx < root + item.subtreeSize(root); idx++) if (splits(item.kindId(idx))) return true
    }
    return false
  }
  if (item.kind === 'container') return splits(item.kindId) || itemNeedsSizeSplit(snapshot, item.body)
  return item.children.some((c) => itemNeedsSizeSplit(snapshot, c))
}

const OSU_CARD_FALLBACK_KINDS: ReadonlySet<string> = new Set([
  'divider',
  'progress',
  'profilecard',
  'beatmap',
  'score',
])

function parseCardKeyValues(raw: string): Record<string, string> {
  const map: Record<string, string> = {}
  const parts = raw.split(/[|\n;]/)
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const kvMatches = [...trimmed.matchAll(/([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s|\n;\]]+))/g)]
    if (kvMatches.length >= 2) {
      for (const m of kvMatches) {
        map[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').trim()
      }
      continue
    }
    const eq = trimmed.indexOf('=')
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim().toLowerCase()
      if (/^[a-z0-9_-]+$/.test(k)) {
        map[k] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
      }
    }
  }
  return map
}

function openTagSpec(openRaw: string): string {
  if (!openRaw.startsWith('[')) return ''
  const end = openRaw.endsWith(']') ? openRaw.length - 1 : openRaw.length
  const head = openRaw.slice(1, end)
  const sep = head.search(/[\s=]/)
  return sep < 0 ? '' : head.slice(sep).trim()
}

/**
 * Readable osu! BBCode fallback for rasterizable cards/dividers when exported
 * directly without image rasterization, so nothing vanishes silently.
 */
function formatOsuCardFallback(
  kind: string,
  attr: string,
  openRaw: string,
  inner: string,
  tokenResolver?: TokenResolverFn,
): string | null {
  if (!OSU_CARD_FALLBACK_KINDS.has(kind)) return null
  const rawSpec = openTagSpec(openRaw) || attr
  const resolvedSpec = tokenResolver && rawSpec ? expandTokenRefs(rawSpec, tokenResolver) : rawSpec
  const innerTrim = inner.trim()

  if (kind === 'divider') {
    let label = ''
    if (resolvedSpec.startsWith('=')) {
      label = stripAttrQuotes(resolvedSpec.slice(1))
    } else if (resolvedSpec) {
      const kv = parseCardKeyValues(resolvedSpec)
      label = kv.label ?? stripAttrQuotes(resolvedSpec)
    }
    return label ? `─── [b]${label}[/b] ───` : '───────────────'
  }

  const attrBody = resolvedSpec.startsWith('=') ? resolvedSpec.slice(1).trim() : resolvedSpec
  const openKv = parseCardKeyValues(attrBody)
  const innerIsKv = Object.keys(openKv).length === 0 && innerTrim.includes('=')
  const kv = innerIsKv ? parseCardKeyValues(innerTrim) : openKv
  const proseBody = innerIsKv ? '' : innerTrim

  if (kind === 'progress') {
    const positional = /^(-?\d+(?:\.\d+)?)(?=\s|$)/.exec(attrBody)?.[1]
    const num = Number(kv.value ?? positional ?? '50')
    const clamped = Number.isFinite(num) ? Math.max(0, Math.min(100, num)) : 50
    const pct = `${Math.round(clamped * 10) / 10}%`
    const label = kv.label || proseBody || (kv.level ? `Level ${kv.level}` : 'Progress')
    return kv.level && (kv.label || proseBody)
      ? `Level ${kv.level} · ${label} — ${pct}`
      : `${label} — ${pct}`
  }

  if (kind === 'profilecard') {
    const user = kv.username ?? kv.user ?? ''
    const country = kv.country ?? ''
    const rank = kv.rank ? `#${groupNumber(kv.rank.replace(/^#/, ''))}` : ''
    const pp = kv.pp ? `${groupNumber(kv.pp)}pp` : ''
    const acc = kv.acc ? (kv.acc.endsWith('%') ? kv.acc : `${kv.acc}%`) : ''
    const who = [
      user ? `[b]${user}[/b]` : '',
      country ? `(${/^[a-z]{2}$/i.test(country) ? country.toUpperCase() : country})` : '',
    ].filter(Boolean).join(' ')
    const stats = [rank, pp, acc].filter(Boolean).join(' · ')
    const header = [who, stats].filter(Boolean).join(' · ')
    if (header && proseBody) return `${header}\n${proseBody}`
    return header || proseBody || '[b]Player[/b]'
  }

  if (kind === 'beatmap') {
    const artist = kv.artist ?? ''
    const title = kv.title ?? ''
    const diff = kv.diff ?? ''
    const sr = kv.sr ?? kv.stars ?? ''
    const status = kv.status ?? ''
    const mapper = kv.creator ?? kv.mapper ?? ''
    const name = artist && title ? `${artist} - ${title}` : (title || artist)
    const head = [name ? `[b]${name}[/b]` : '', diff ? `[${diff}]` : ''].filter(Boolean).join(' ')
    const srNum = parseFloat(sr)
    const meta = [
      sr ? `★ ${Number.isFinite(srNum) ? srNum.toFixed(2) : sr}` : '',
      status,
      mapper ? `mapped by ${mapper}` : '',
    ].filter(Boolean).join(' · ')
    const line = [head, meta ? `(${meta})` : ''].filter(Boolean).join(' ')
    if (line && proseBody) return `${line}\n${proseBody}`
    return line || proseBody || '[b]Beatmap[/b]'
  }

  // score
  const grade = (kv.grade ?? kv.rank ?? 'S').toUpperCase()
  const artist = kv.artist ?? ''
  const title = kv.beatmap ?? kv.map ?? kv.title ?? ''
  const diff = kv.diff ?? ''
  const mods = splitMods(kv.mods ?? '')
  const acc = kv.acc ? (kv.acc.endsWith('%') ? kv.acc : `${kv.acc}%`) : ''
  const combo = kv.combo ?? ''
  const pp = kv.pp ? `${groupNumber(kv.pp)}pp` : ''
  const name = artist && title ? `${artist} - ${title}` : (title || artist)
  const main = [
    `[b][${grade}][/b]`,
    name,
    diff ? `[${diff}]` : '',
    mods.length ? `+${mods.join('')}` : '',
  ].filter(Boolean).join(' ')
  const stats = [acc, combo, pp].filter(Boolean).join(' · ')
  return [main, stats].filter(Boolean).join(' · ') || proseBody || '[b]Score[/b]'
}

function formatElementForTarget(
  kind: string,
  attr: string,
  openRaw: string,
  closeRaw: string,
  inner: string,
  target: VNextExportTarget,
  tokenResolver?: TokenResolverFn,
  repairPairs = false,
): string {
  const resolvedAttr = tokenResolver && attr ? expandTokenRefs(attr, tokenResolver) : attr
  const resolvedOpen = tokenResolver && openRaw ? expandTokenRefs(openRaw, tokenResolver) : openRaw

  if (target === 'osu') {
    if (OSU_UNWRAP_KINDS.has(kind)) {
      const fallback = formatOsuCardFallback(kind, resolvedAttr, resolvedOpen, inner, tokenResolver)
      return fallback ?? inner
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
      const [canonOpen, canonClose] = canonicalizeOsuOpenClose(repairPairs ? '[imagemap]' : resolvedOpen || '[imagemap]', closeRaw || '[/imagemap]')
      return `${canonOpen}${head}${inner}${tail}${canonClose}`
    }
    if (resolvedOpen || closeRaw) {
      const canon = canonicalizeOsuOpenClose(resolvedOpen, closeRaw)
      const [canonOpen, canonClose] = repairPairs ? repairOsuPair(canon[0], canon[1]) : canon
      return `${canonOpen}${inner}${canonClose}`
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
  sourceSnapshot: SourceSnapshot,
  target: VNextExportTarget = 'miliastry',
  tokenResolver?: TokenResolverFn,
  repairPairs = false,
): string {
  const source = sourceForExport(sourceSnapshot)
  const parts: string[] = []
  let activeColorPaint: PaintState | null = null
  let activeSizePaint: PaintState | null = null
  const compositionAncestors: string[] = []
  const COMPOSITION_INSET_KINDS = new Set(['notice', 'box', 'spoilerbox', 'quote', 'list'])

  /** What an effect over `text` lies on, read before the paint around it moves past `text`. */
  const colorUnder = (text: string): ColorUnder | undefined => {
    const paint = activeColorPaint
    if (paint === null) {
      const solid = pendingColor === null ? null : opaqueHex(pendingColor)
      return solid === null ? undefined : () => solid
    }
    if (!alignPaintCursor(paint, text)) return undefined
    const at = paint.cursor
    return (offset) => paint.segments[paint.segmentOf[at + offset]]?.color ?? null
  }

  const runEffectPaint = (
    kind: string,
    rawAttr: string,
    plainText: string,
    emitBody: () => void,
  ): void => {
    const isSize = isSizeEffectKind(kind)
    const params = parseEffectParams(rawAttr)
    const segments = evaluateEffect(plainText, kind as EffectKind, params, undefined, isSize ? undefined : colorUnder(plainText))
    const nextPaint = createPaintState(plainText, segments)
    if (!nextPaint) {
      parts.push(segmentsToOsuBBCode(segments))
      return
    }
    const prevPaint = isSize ? activeSizePaint : activeColorPaint
    if (isSize) activeSizePaint = nextPaint
    else activeColorPaint = nextPaint
    try {
      emitBody()
    } finally {
      if (isSize) activeSizePaint = prevPaint
      else activeColorPaint = prevPaint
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
    if (target !== 'osu' || (kind !== 'box' && kind !== 'spoilerbox')) return undefined
    const accented = repairPairs ? splitBoxAccent(richTitleSource(attr || undefined, openRaw), tokenResolver) : null
    if (accented) {
      const colored = createDocumentRevision(`[color=${accented.color}]${accented.title}[/color]`)
      return `=${serializeVNextSnapshotToBBCode(colored.syntax, colored.source, target, tokenResolver, true)}`
    }
    if (titleSubtree === undefined) return undefined
    const title = richTitleSource(attr || undefined, openRaw)
    if (title.length !== titleSubtree.utf16Width) return undefined
    return `=${serializeVNextSnapshotToBBCode(titleSubtree, VNextSourceSnapshot.fromString(title), target, tokenResolver, repairPairs)}`
  }

  /**
   * Split `[color]` and `[size]` state for `target === 'osu'`.
   * osu! deletes nested `[color]` text, leaks nested `[size]`, and HTMLPurifier
   * wipes `<span style="color/font-size">` wrapped around block containers.
   * When an outer `[color]` or `[size]` wraps any of those, we lift it here and
   * re-apply it cleanly on each unstyled inline run.
   */
  let pendingColor: string | null = null
  let pendingSize: string | null = null
  let centerDepth = 0
  let leftDepth = 0
  let rightDepth = 0

  /** Kinds whose content must stay verbatim: a split style wraps them whole (never inside). */
  const keepsContentVerbatim = (kind: string, attr: string, openRaw: string): boolean =>
    UNPAINTED_KINDS.has(kind) ||
    ((kind === 'url' || kind === 'profile') && extractRawAttr(attr || undefined, openRaw) === '')

  const emitStyleScoped = (
    kind: string,
    attr: string,
    openRaw: string,
    needsColorSplit: () => boolean,
    needsSizeSplit: () => boolean,
    emitBody: () => void,
    emitWrapped: () => void,
  ): void => {
    // osu! BBCodeForDB::parseAlignment uses non-greedy regexes that break when
    // [centre]/[left]/[right] is nested inside the same alignment tag, leaking
    // the inner tag as literal text. Unwrap redundant nested same-alignment tags.
    if (target === 'osu') {
      if (kind === 'center') {
        if (centerDepth > 0) {
          emitBody()
          return
        }
        centerDepth++
        try {
          emitWrapped()
        } finally {
          centerDepth--
        }
        return
      }
      if (kind === 'left') {
        if (leftDepth > 0) {
          emitBody()
          return
        }
        leftDepth++
        try {
          emitWrapped()
        } finally {
          leftDepth--
        }
        return
      }
      if (kind === 'right') {
        if (rightDepth > 0) {
          emitBody()
          return
        }
        rightDepth++
        try {
          emitWrapped()
        } finally {
          rightDepth--
        }
        return
      }
    }

    const outerColor = pendingColor
    const outerSize = pendingSize

    if (target === 'osu' && kind === 'color' && needsColorSplit()) {
      const raw = extractRawAttr(attr || undefined, openRaw)
      pendingColor = (tokenResolver ? expandTokenRefs(raw, tokenResolver) : raw) || outerColor
      try {
        emitBody()
      } finally {
        pendingColor = outerColor
      }
      return
    }

    if (target === 'osu' && kind === 'font_size' && needsSizeSplit()) {
      const raw = extractRawAttr(attr || undefined, openRaw)
      const val = tokenResolver ? expandTokenRefs(raw, tokenResolver) : raw
      pendingSize = val ? composeOsuSize(outerSize, val) : outerSize
      try {
        emitBody()
      } finally {
        pendingSize = outerSize
      }
      return
    }

    if (outerColor === null && outerSize === null) {
      emitWrapped()
      return
    }

    // Never wrap block containers or verbatim media in an outer inline span;
    // block containers keep pending styles flowing into their inner text runs.
    const verbatim = keepsContentVerbatim(kind, attr, openRaw)
    if (kind === 'color') {
      pendingColor = null
      try {
        emitWrapped()
      } finally {
        pendingColor = outerColor
      }
      return
    }
    if (kind === 'font_size') {
      const raw = extractRawAttr(attr || undefined, openRaw)
      const val = tokenResolver ? expandTokenRefs(raw, tokenResolver) : raw
      const composed = val ? composeOsuSize(outerSize, val) : outerSize
      pendingSize = null
      const before = parts.length
      try {
        emitBody()
      } finally {
        pendingSize = outerSize
      }
      const inner = parts.splice(before).join('')
      parts.push(composed ? `[size=${composed}]${inner}[/size]` : inner)
      return
    }
    if (!verbatim) {
      emitWrapped()
      return
    }
    // Verbatim inline content (`[url]https://...[/url]`, `[profile]user[/profile]`) takes pending styles whole;
    // opaque media/code (`[img]`, `[imagemap]`, `[code]`) stay clean without empty wrapper spans.
    const wrapVerbatim = !UNPAINTED_KINDS.has(kind)
    pendingColor = null
    pendingSize = null
    const before = parts.length
    try {
      emitWrapped()
    } finally {
      pendingColor = outerColor
      pendingSize = outerSize
    }
    if (wrapVerbatim) {
      parts.push(inPendingStyles(outerColor, outerSize, parts.splice(before).join('')))
    }
  }

  const runUnpainted = (
    mode: 'both' | 'color',
    getPlainText: () => string,
    emitNode: () => void,
  ): void => {
    const prevColor = activeColorPaint
    const prevSize = activeSizePaint
    activeColorPaint = null
    if (mode === 'both') activeSizePaint = null
    try {
      emitNode()
    } finally {
      activeColorPaint = prevColor
      activeSizePaint = prevSize
      const skipped = getPlainText()
      if (prevColor !== null && alignPaintCursor(prevColor, skipped)) {
        prevColor.cursor += skipped.length
      }
      if (mode === 'both' && prevSize !== null && alignPaintCursor(prevSize, skipped)) {
        prevSize.cursor += skipped.length
      }
    }
  }

  // A crossed closer is left out: its tag was already closed where the tree ends
  // it. The newlines osu! would have swallowed around it go with it.
  let owedNewlines = 0
  let keepsFirstNewline = false
  let bodyStart = 0

  const dropCrossedCloser = (text: string): void => {
    const rule = discardedTagRule(text, 'miliastry')
    if (rule === null) return
    if (rule.beforeClose !== 'none') {
      let dropped = 0
      while (parts.length > bodyStart && NEWLINE_LEAF_RE.test(parts[parts.length - 1])) {
        parts.pop()
        dropped++
      }
      // The block before it swallows its own share of them, and must still find it.
      const block = dropped > 0 && parts.length > 0 ? LAST_CLOSER_RE.exec(parts[parts.length - 1]) : null
      const share = block ? discardedTagRule(block[0], 'miliastry')?.afterClose ?? 0 : 0
      for (let i = Math.min(share, dropped); i > 0; i--) parts.push('\n')
    }
    owedNewlines = rule.afterClose
    // It ends the line it stands on, so that line's own newline stays.
    const before = parts.length > 0 ? parts[parts.length - 1] : ''
    keepsFirstNewline = before !== '' && !OSU_LINE_END_RE.test(before)
  }

  /** Whether a dropped closer had already swallowed this leaf. */
  const swallowsLeaf = (kind: string, text: string): boolean => {
    if (owedNewlines === 0) return false
    if ((kind !== 'spacing' && kind !== 'empty_line') || !NEWLINE_LEAF_RE.test(text)) {
      owedNewlines = 0
      return false
    }
    owedNewlines--
    const kept = keepsFirstNewline
    keepsFirstNewline = false
    return !kept
  }

  const emitChunk = (chunk: VNextSyntaxChunk, baseOff: Utf16Offset) => {
    const cols = readChunkColumnsInternal(chunk)
    const cStart = cols.startDelta
    const cWidth = cols.width
    const cLead = cols.leading
    const cTrail = cols.trailing
    const cSub = cols.subtreeSize
    const cKinds = cols.kindIds
    const cAttr = cols.attrTexts
    const cSyn = cols.syntheticTexts
    const cTitle = cols.titleSubtrees
    const cRoots = cols.rootSlots
    const kinds = snapshot.kinds

    const emitSlot = (slot: number) => {
      const s = baseOff + cStart[slot]
      const w = cWidth[slot]
      const sz = cSub[slot]
      if (sz === 1) {
        const kind = kinds[cKinds[slot]] ?? 'text'
        const syn = cSyn?.get(slot)
        if (syn !== undefined) {
          const text = tokenResolver && kind === 'text' ? expandTokenRefs(syn, tokenResolver) : syn
          parts.push(kind !== 'text' || text.length === 0 ? text
            : (activeColorPaint !== null || activeSizePaint !== null)
              ? paintText(activeColorPaint, activeSizePaint, text, pendingColor, pendingSize)
              : inPendingStyles(pendingColor, pendingSize, text))
          return
        }
        const attr = cAttr?.get(slot) ?? ''
        if (w === 0 && cLead[slot] === 0 && cTrail[slot] === 0) {
          parts.push(formatElementForTarget(kind, attr, '', '', '', target, tokenResolver))
          return
        }
        if (target === 'osu' && OSU_UNWRAP_KINDS.has(kind)) {
          const lead = cLead[slot]
          const openRaw = lead > 0 ? source.slice(s, s + lead) : source.slice(s, s + w)
          const fallback = formatOsuCardFallback(kind, attr, openRaw, '', tokenResolver)
          if (fallback) parts.push(fallback)
          return
        }
        if (repairPairs) {
          if (kind === 'discarded_tag' || kind === 'discarded_box_close') {
            dropCrossedCloser(source.slice(s, s + w))
            return
          }
          if (swallowsLeaf(kind, source.slice(s, s + w))) return
          const lead = cLead[slot]
          if (lead > 0 && kind !== 'text') {
            const tail = s + w - cTrail[slot]
            parts.push(formatElementForTarget(
              kind, attr, source.slice(s, s + lead), source.slice(tail, s + w), source.slice(s + lead, tail),
              target, tokenResolver, true,
            ))
            return
          }
        }
        const raw = source.slice(s, s + w)
        const text = tokenResolver && kind === 'text' ? expandTokenRefs(raw, tokenResolver) : raw
        if ((activeColorPaint !== null || activeSizePaint !== null) && kind === 'text' && text.length > 0) {
          parts.push(paintText(activeColorPaint, activeSizePaint, text, pendingColor, pendingSize))
          return
        }
        parts.push(kind === 'text' ? inPendingStyles(pendingColor, pendingSize, text) : text)
        return
      }
      const l = cLead[slot]
      const t = cTrail[slot]
      const kind = kinds[cKinds[slot]] ?? 'document'
      const attr = cAttr?.get(slot) ?? ''
      const openRaw = l > 0 ? source.slice(s, s + l) : ''
      const closeRaw = t > 0 ? source.slice(s + w - t, s + w) : ''
      const emitChildren = () => {
        const trackInset = COMPOSITION_INSET_KINDS.has(kind)
        if (trackInset) compositionAncestors.push(kind)
        try {
          let child = slot + 1
          const end = slot + sz
          while (child < end) {
            emitSlot(child)
            child += cSub[child]
          }
        } finally {
          if (trackInset) compositionAncestors.pop()
        }
      }

      if (target === 'osu' && kind === 'composition') {
        const nodeView = makeChunkNodeView(snapshot, chunk, slot, baseOff)
        const maxWidth = availableOsuCompositionWidth(compositionAncestors)
        const compiled = compileVNextCompositionFromSource(sourceSnapshot, nodeView, tokenResolver, maxWidth)
        if (activeColorPaint !== null || activeSizePaint !== null) {
          const skipped = extractSlotPlainText(snapshot, chunk, source, slot, baseOff)
          if (activeColorPaint !== null && alignPaintCursor(activeColorPaint, skipped)) activeColorPaint.cursor += skipped.length
          if (activeSizePaint !== null && alignPaintCursor(activeSizePaint, skipped)) activeSizePaint.cursor += skipped.length
        }
        parts.push(compiled.bbcode)
        return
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
        const outerStart = bodyStart
        bodyStart = before
        owedNewlines = 0
        emitChildren()
        bodyStart = outerStart
        owedNewlines = 0
        const inner = parts.splice(before).join('')
        const titleAttr = osuBoxTitleAttr(kind, cTitle?.get(slot), attr, openRaw)
        parts.push(titleAttr !== undefined
          ? `[box${titleAttr}]${inner}[/box]`
          : formatElementForTarget(kind, attr, openRaw, closeRaw, inner, target, tokenResolver, repairPairs))
      }

      const emitNode = () => emitStyleScoped(
        kind,
        attr,
        openRaw,
        () => {
          for (let idx = slot + 1; idx < slot + sz; idx++) {
            const k = kinds[cKinds[idx]]
            if (k === 'color' || OSU_EFFECT_KINDS.has(k) || OSU_BLOCK_CONTAINERS.has(k)) return true
          }
          return false
        },
        () => {
          for (let idx = slot + 1; idx < slot + sz; idx++) {
            const k = kinds[cKinds[idx]]
            if (k === 'font_size' || k === 'grow' || k === 'sinewave' || OSU_BLOCK_CONTAINERS.has(k)) return true
          }
          return false
        },
        emitChildren,
        emitWrapped,
      )

      if (UNPAINTED_KINDS.has(kind) && (activeColorPaint !== null || activeSizePaint !== null)) {
        runUnpainted('both', () => extractSlotPlainText(snapshot, chunk, source, slot, baseOff), emitNode)
        return
      }
      if (kind === 'color' && activeColorPaint !== null) {
        runUnpainted('color', () => extractSlotPlainText(snapshot, chunk, source, slot, baseOff), emitNode)
        return
      }

      emitNode()
    }
    for (let r = 0; r < chunk.rootCount; r++) emitSlot(cRoots[r])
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
      const emitBody = () => {
        const trackInset = COMPOSITION_INSET_KINDS.has(kind)
        if (trackInset) compositionAncestors.push(kind)
        try {
          visit(item.body, baseOff + item.leading)
        } finally {
          if (trackInset) compositionAncestors.pop()
        }
      }

      if (target === 'osu' && kind === 'composition') {
        const nodeView = makeContainerNodeView(snapshot, item, baseOff)
        const maxWidth = availableOsuCompositionWidth(compositionAncestors)
        const compiled = compileVNextCompositionFromSource(sourceSnapshot, nodeView, tokenResolver, maxWidth)
        if (activeColorPaint !== null || activeSizePaint !== null) {
          const skipped = extractItemPlainText(snapshot, item.body, source, baseOff + item.leading)
          if (activeColorPaint !== null && alignPaintCursor(activeColorPaint, skipped)) activeColorPaint.cursor += skipped.length
          if (activeSizePaint !== null && alignPaintCursor(activeSizePaint, skipped)) activeSizePaint.cursor += skipped.length
        }
        parts.push(compiled.bbcode)
        return
      }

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
        const outerStart = bodyStart
        bodyStart = before
        owedNewlines = 0
        emitBody()
        bodyStart = outerStart
        owedNewlines = 0
        const inner = parts.splice(before).join('')
        const titleAttr = osuBoxTitleAttr(kind, item.titleSubtree, attr, openRaw)
        parts.push(titleAttr !== undefined
          ? `[box${titleAttr}]${inner}[/box]`
          : formatElementForTarget(kind, attr, openRaw, closeRaw, inner, target, tokenResolver, repairPairs))
      }

      const emitNode = () => emitStyleScoped(
        kind,
        attr,
        openRaw,
        () => itemNeedsColorSplit(snapshot, item.body),
        () => itemNeedsSizeSplit(snapshot, item.body),
        emitBody,
        emitWrapped,
      )

      if (UNPAINTED_KINDS.has(kind) && (activeColorPaint !== null || activeSizePaint !== null)) {
        runUnpainted('both', () => extractItemPlainText(snapshot, item.body, source, baseOff + item.leading), emitNode)
        return
      }
      if (kind === 'color' && activeColorPaint !== null) {
        runUnpainted('color', () => extractItemPlainText(snapshot, item.body, source, baseOff + item.leading), emitNode)
        return
      }

      emitNode()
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

function readSourcePassThrough(source: SourceSnapshot): string {
  const len = source.utf16Length
  if (len === 0) return ''
  const reader = source.reader
  if (typeof reader === 'string' || reader.isMaterialized || len <= 16_384) {
    return source.slice(0, len)
  }
  const parts: string[] = []
  for (let off = 0; off < len; off += 16_384) {
    parts.push(source.slice(off, Math.min(len, off + 16_384)))
  }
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
    ? readSourcePassThrough(source)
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
  const root = snapshot.root
  const needsTokens = tokenResolver !== undefined && (root.flagsMask & VNEXT_FLAG_HAS_DOLLAR) !== 0
  if (target === 'osu') {
    const repairPairs = options?.pairing !== 'osu'
    if (
      !needsTokens &&
      snapshot.utf16Width === source.utf16Length &&
      (root.extFlagsMask & OSU_REWRITE_EXT_MASK) === 0 &&
      (root.flagsMask & OSU_REWRITE_FLAG_MASK) === 0
    ) {
      const text = readSourcePassThrough(source)
      if (!repairPairs || !UNREAD_VALUE_RE.test(text)) return text
    }
    return serializeVNextSnapshotToBBCode(snapshot, source, target, tokenResolver, repairPairs)
  }
  if (target === 'lyne' || needsTokens) {
    return serializeVNextSnapshotToBBCode(snapshot, source, target, tokenResolver)
  }
  return exportVNextBBCodeDetailed(snapshot, source, !hasAnySyntheticText(root)).text
}
