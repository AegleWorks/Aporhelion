/**
 * Quasar vNext — Phase 5: Full Feature-Parity Single-Path HTML Renderer
 *
 * Reads directly from VNextSyntaxSnapshot + SourceSnapshot with:
 *  - On-demand attrText extraction
 *  - OsuSemanticOverlay (`computeBoxTitleClaims` — renders claimed closers with original tag spelling)
 *  - VNextPluginRegistry custom tag handlers
 *  - Design Tokens (`toTokenResolver` / `resolveTokenValue`)
 *  - EffectMath (`gradient`, `grow`, `sinewave`, `rainbow`, `paint`)
 *  - osu! Cards (`profilecard`, `beatmap`, `progress`, `score`)
 *  - Composition / Pane layout (`parseCompositionSpec` / `parsePaneSpec` / `placePanes`)
 *  - External resolvers (`mediaProxy`, `entityLinkResolver`, `mentionResolver`, `timestampResolver`)
 */

import { opaqueHex, parseImgAttr, sanitizeColor, sanitizeFontSize, sanitizeFontFamily } from '../Syntax/nodeAttr'
import { clampFontSizeForRender } from '../Utils/FontSizeLimits'
import { osuPurifiedHref } from '../Osu/osuUrl'
import { OSU_LINK_RE, mayLinkifyOsuText } from '../Visitors/OsuLinkProjection'
import { NEWLINE_RULES, WIDTHLESS_CLOSE, WIDTHLESS_OPEN } from '../Semantic/osu/newlineRules'
import { isBlockKind } from '../Syntax/blockKinds'
import type { NodeKind } from '../Types/core'
import { VNextNewlineCarry } from './VNextNewlineCarry'
import { splitBoxAccent } from './VNextBoxAccent'
import {
  CODE_LEAF_PREFIX,
  SWALLOWED_NEWLINE_ATTR,
  TEXT_LEAF_ATTR,
  TITLE_LEAF_PREFIX,
  editableCodeEdges,
} from '../Visitors/domMarkers'
import { toTokenResolver, resolveTokenValue, type TokenResolverFn } from '../Tokens'
import { attributeVocabularyFor } from '../Utils/TagVocabulary'
import { evaluateEffect, parseEffectParams, type ColorUnder, type EffectKind, type StyledSegment } from '../Utils/EffectMath'
import { beatmapCardHTML, dividerHTML, profileCardHTML, progressHTML, scoreHTML } from '../Visitors/osuCards'
import { availableOsuCompositionWidth, parseCompositionSpec, parsePaneSpec, parseSvgWidth, placePanes, type CompositionAncestor, type PaneFrame, type PaneSpec } from '../Composition/compositionSpec'
import type { DialectConfig, OccurrenceId, SourceSnapshot, Utf16Length, Utf16Offset } from './contracts'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { VNextDedicatedQueries } from './SemanticOverlays'
import { extractSourceAttrText, extractSourceTagSpec, findAtOffset, findByOccurrenceId } from './SyntaxCursor'
import { findVNextAncestorChain, type VNextNodeView } from './VNextCommands'
import {
  readChunkColumnsInternal,
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import {
  VNEXT_BUILTIN_KIND_NAMES,
  VNEXT_EXT_HAS_AUDIO,
  VNEXT_EXT_HAS_EFFECT,
  VNEXT_EXT_HAS_IMAGE,
  VNEXT_EXT_HAS_IMAGEMAP,
  VNEXT_EXT_HAS_OSU_CARD,
  VNEXT_EXT_HAS_RICH_TITLE,
  VNEXT_EXT_HAS_VIDEO,
  VNEXT_FLAG_HAS_DOLLAR,
} from './VNextParser'
import type { VNextExternalResolvers } from './VNextPlugins'
import { VNextSourceSnapshot } from './SourceSnapshot'

interface ChunkHtmlCacheEntry {
  readonly key: number
  readonly html: string
  readonly trailingBreak: string
  readonly pureInline: boolean
  readonly eatOut: number
  readonly crossedOut: boolean
  readonly lineOpenOut: boolean
  readonly chars: number
}

/**
 * Global byte-budgeted LRU cache for rendered chunk HTML.
 *
 * Replaces the former unbounded WeakMap (which pinned ~5.5 MB of UTF-16 HTML strings
 * per open 500 KB tab indefinitely) with a strict global cap (~3 MB max across all tabs)
 * and explicit eviction hooks for hibernation / disposal.
 */
const CHUNK_HTML_CACHE_MAX_CHARS = 12_000_000
const CHUNK_HTML_CACHE_MAX_ENTRIES = 8_192
const MEDIA_PROXY_EXT_MASK =
  VNEXT_EXT_HAS_IMAGE |
  VNEXT_EXT_HAS_VIDEO |
  VNEXT_EXT_HAS_AUDIO |
  VNEXT_EXT_HAS_IMAGEMAP |
  VNEXT_EXT_HAS_OSU_CARD
const STYLE_ALLOWED_PROPS = new Set([
  'display', 'opacity', 'color', 'background', 'background-color', 'padding', 'margin',
  'border', 'border-radius', 'font-weight', 'font-size', 'text-align', 'gap',
  'flex-direction', 'align-items', 'justify-content',
])
type CachedHtmlOwner = VNextSyntaxChunk | VNextContainerNode
const CHUNK_HTML_CACHE = new Map<CachedHtmlOwner, ChunkHtmlCacheEntry>()
let chunkHtmlCacheTotalChars = 0

function getCachedChunkHtml(owner: CachedHtmlOwner): ChunkHtmlCacheEntry | undefined {
  const hit = CHUNK_HTML_CACHE.get(owner)
  if (hit !== undefined) {
    // Refresh LRU order in O(1)
    CHUNK_HTML_CACHE.delete(owner)
    CHUNK_HTML_CACHE.set(owner, hit)
  }
  return hit
}

function setCachedChunkHtml(owner: CachedHtmlOwner, entry: Omit<ChunkHtmlCacheEntry, 'chars'>): void {
  const chars = entry.html.length + entry.trailingBreak.length
  if (chars > CHUNK_HTML_CACHE_MAX_CHARS) return
  const prev = CHUNK_HTML_CACHE.get(owner)
  if (prev !== undefined) {
    chunkHtmlCacheTotalChars -= prev.chars
    CHUNK_HTML_CACHE.delete(owner)
  }
  while (
    CHUNK_HTML_CACHE.size >= CHUNK_HTML_CACHE_MAX_ENTRIES ||
    chunkHtmlCacheTotalChars + chars > CHUNK_HTML_CACHE_MAX_CHARS
  ) {
    const oldest = CHUNK_HTML_CACHE.entries().next().value as [CachedHtmlOwner, ChunkHtmlCacheEntry] | undefined
    if (!oldest) break
    CHUNK_HTML_CACHE.delete(oldest[0])
    chunkHtmlCacheTotalChars -= oldest[1].chars
  }
  CHUNK_HTML_CACHE.set(owner, { ...entry, chars })
  chunkHtmlCacheTotalChars += chars
}

type ChunkHtmlTree = VNextSyntaxChunk | VNextContainerNode | VNextChildBranch

/** Evict cached chunk HTML entries belonging to `snapshot`, optionally keeping chunks overlapping `keepRange`. */
export function evictChunkHtmlCacheFor(
  snapshot: VNextSyntaxSnapshot,
  keepRange?: { readonly start: Utf16Offset; readonly end: Utf16Offset },
): number {
  return evictChunkHtmlTree(snapshot.root, keepRange)
}

/** Internal to a synchronous history cleanup, with no intervening cache writes. */
export function beginChunkHtmlEvictionBatch(): (snapshot: VNextSyntaxSnapshot) => number {
  let previous: VNextSyntaxSnapshot | undefined
  return snapshot => {
    // Full reparses use a new kind table. Don't pair their disjoint trees.
    const prior = previous?.kinds === snapshot.kinds ? previous.root : undefined
    const bytes = prior ? evictChunkHtmlDiff(snapshot.root, prior) : evictChunkHtmlCacheFor(snapshot)
    previous = snapshot
    return bytes
  }
}

function evictChunkHtmlDiff(item: ChunkHtmlTree, prior?: ChunkHtmlTree): number {
  if (item === prior || CHUNK_HTML_CACHE.size === 0) return 0
  if (item.kind === 'container' && prior?.kind === 'container') {
    let bytes = 0
    const hit = CHUNK_HTML_CACHE.get(item)
    if (hit !== undefined) {
      CHUNK_HTML_CACHE.delete(item)
      chunkHtmlCacheTotalChars -= hit.chars
      bytes += hit.chars * 2
    }
    return bytes + evictChunkHtmlDiff(item.body, prior.body)
  }
  if (item.kind === 'branch' && prior?.kind === 'branch' && item.height === prior.height) {
    let bytes = 0
    for (let i = 0; i < item.children.length; i++) bytes += evictChunkHtmlDiff(item.children[i], prior.children[i])
    return bytes
  }
  return evictChunkHtmlTree(item)
}

function evictChunkHtmlTree(
  root: ChunkHtmlTree,
  keepRange?: { readonly start: Utf16Offset; readonly end: Utf16Offset },
): number {
  if (CHUNK_HTML_CACHE.size === 0) return 0
  let freedChars = 0
  const visit = (item: ChunkHtmlTree, baseOff: number) => {
    const endOff = baseOff + item.utf16Width
    if (keepRange && endOff > keepRange.start && baseOff < keepRange.end) {
      if (item.kind === 'chunk') return
      if (item.kind === 'container') {
        visit(item.body, baseOff + item.leading)
        return
      }
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        const c = item.children[i]
        visit(c, off)
        off += c.utf16Width
      }
      return
    }
    if (item.kind === 'chunk') {
      const hit = CHUNK_HTML_CACHE.get(item)
      if (hit !== undefined) {
        CHUNK_HTML_CACHE.delete(item)
        chunkHtmlCacheTotalChars -= hit.chars
        freedChars += hit.chars
      }
      return
    }
    if (item.kind === 'container') {
      const hit = CHUNK_HTML_CACHE.get(item)
      if (hit !== undefined) {
        CHUNK_HTML_CACHE.delete(item)
        chunkHtmlCacheTotalChars -= hit.chars
        freedChars += hit.chars
      }
      visit(item.body, baseOff + item.leading)
      return
    }
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      visit(c, off)
      off += c.utf16Width
    }
  }
  visit(root, 0)
  return freedChars * 2
}

/** Clear the entire global chunk HTML cache (returns estimated bytes freed). */
export function clearChunkHtmlCache(): number {
  const freedBytes = chunkHtmlCacheTotalChars * 2
  CHUNK_HTML_CACHE.clear()
  chunkHtmlCacheTotalChars = 0
  return freedBytes
}

export function getChunkHtmlCacheStats(): { readonly entries: number; readonly totalChars: number; readonly estimatedBytes: number } {
  return {
    entries: CHUNK_HTML_CACHE.size,
    totalChars: chunkHtmlCacheTotalChars,
    estimatedBytes: chunkHtmlCacheTotalChars * 2,
  }
}

export const VNEXT_RENDERER_COVERAGE = Object.freeze({
  implemented: [
    'bold', 'italic', 'underline', 'strikethrough', 'color (sanitized + Design Tokens)',
    'font_size (sanitized + Design Tokens)', 'url (scheme-sanitized)', 'email', 'image (with mediaProxy)',
    'audio (player widget with global 20% default + Lyne theme)', 'inline_code', 'code', 'quote', 'notice',
    'center', 'left', 'right', 'heading', 'list', 'list_item',
    'box / boxw / spoilerbox (with rich titleSubtree + OsuTitleClaims overlay)', 'spoiler',
    'osu! block-closing newline-eating', 'Lyne / osu / miliastry theme CSS classes',
    'paragraph', 'spacing', 'empty_line', 'text (HTML-escaped + mentionResolver + timestampResolver)',
    'EffectMath (gradient, grow, sinewave, rainbow, paint)', 'osu! cards (profilecard, beatmap, progress, score)',
    'composition / pane layout', 'VNextPluginRegistry custom tags', 'entityLinkResolver (profile, guild, map)',
    'data-occ-id markers',
  ],
  remainingNuances: [],
})

const BLOCK_NEWLINE_EATER_KINDS: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'quote', 'notice', 'center', 'left', 'right', 'heading', 'list', 'code', 'imagemap',
])

const BLOCK_OPEN_NEWLINE_EATER_KINDS: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'notice', 'center', 'left', 'right', 'quote', 'heading',
])

const BLOCK_INNER_EDGE_TRIM_KINDS: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'notice',
])

const AUTOLINK_SUPPRESS_KINDS: ReadonlySet<string> = new Set([
  'url', 'email', 'profile', 'code', 'inline_code', 'audio', 'image', 'imagemap',
])

const MEDIA_CHILD_KINDS: ReadonlySet<string> = new Set([
  'image', 'imagemap', 'video', 'audio',
])

const OSU_CUT_BLOCK_KINDS: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'notice', 'wnotice', 'quote', 'heading', 'code',
  'list', 'list_item', 'center', 'right', 'left', 'imagemap', 'composition', 'pane', 'svg',
])

const OSU_REOPEN_INLINE_KINDS: ReadonlySet<string> = new Set([
  'bold', 'italic', 'underline', 'strikethrough', 'inline_code',
])

const OSU_NONREOPEN_INLINE_KINDS: ReadonlySet<string> = new Set([
  'color', 'font_size', 'heading', 'spoiler',
])

const EFFECT_KINDS: ReadonlySet<string> = new Set(['gradient', 'grow', 'sinewave', 'rainbow', 'paint'])

/**
 * An effect whose body holds tags (`[gradient]ab[b]cd[/b][/gradient]`): the
 * ramp is laid over the body's plain text, and each text leaf takes the
 * colours of its own characters as the children render. Same model as the
 * osu! exporter's `PaintState`.
 */
interface EffectPaint {
  text: string
  segments: StyledSegment[]
  segmentOf: Uint32Array
  cursor: number
}

function createEffectPaint(text: string, segments: StyledSegment[]): EffectPaint | null {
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

/** Moves the cursor onto `text`, past the newlines the `<br>` leaves stand for. */
function alignEffectPaint(paint: EffectPaint, text: string): boolean {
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

function skipEffectPaint(paint: EffectPaint, text: string): void {
  if (alignEffectPaint(paint, text)) paint.cursor += text.length
}

/** `text` as coloured/sized runs combining independent colour and size channels. */
function paintEffectHtml(
  colorPaint: EffectPaint | null,
  sizePaint: EffectPaint | null,
  text: string,
): string | null {
  const useColor = colorPaint !== null && alignEffectPaint(colorPaint, text)
  const useSize = sizePaint !== null && alignEffectPaint(sizePaint, text)
  if (!useColor && !useSize) return null
  let html = ''
  let i = 0
  while (i < text.length) {
    const cSeg = useColor ? colorPaint.segments[colorPaint.segmentOf[colorPaint.cursor + i]] : undefined
    const sSeg = useSize ? sizePaint.segments[sizePaint.segmentOf[sizePaint.cursor + i]] : undefined
    const col = cSeg?.color
    const sz = sSeg?.size
    let end = i + 1
    while (end < text.length) {
      const nc = useColor ? colorPaint.segments[colorPaint.segmentOf[colorPaint.cursor + end]]?.color : undefined
      const ns = useSize ? sizePaint.segments[sizePaint.segmentOf[sizePaint.cursor + end]]?.size : undefined
      if (nc !== col || ns !== sz) break
      end++
    }
    const escaped = escapeHtml(text.slice(i, end)).replace(/\r\n|\r|\n/g, '<br>')
    const styles: string[] = []
    if (col) styles.push(`color:${escapeHtml(col)}`)
    if (sz) styles.push(`font-size:${sz}%`)
    html += styles.length > 0 ? `<span style="${styles.join(';')}">${escaped}</span>` : escaped
    i = end
  }
  if (useColor) colorPaint.cursor += text.length
  if (useSize) sizePaint.cursor += text.length
  return html
}

function isSizeEffectKind(kind: string): boolean {
  return kind === 'grow' || kind === 'sinewave'
}

const ENTITY_KINDS: ReadonlySet<string> = new Set(['profile', 'guild', 'map'])

const EMPTY_LINE_OPEN = '<div class="bb-empty-line"'
const EMPTY_LINE_END = '><br></div>'
const SWALLOWED_OPEN = `<span ${SWALLOWED_NEWLINE_ATTR} hidden`
const SWALLOWED_END = '></span>'

const enum BreakTag { None, Drawn, Swallowed }

/** The line break whose tag ends at `end`, or `None`. Two characters rule out most pieces. */
function breakTagEndingAt(html: string, end: number): BreakTag {
  if (html.charCodeAt(end - 1) !== 62 /* > */) return BreakTag.None
  switch (html.charCodeAt(end - 2)) {
    case 118 /* </div> */:
      return html.charCodeAt(end - 7) === 62 && html.endsWith(EMPTY_LINE_END, end) &&
        html.startsWith(EMPTY_LINE_OPEN, html.lastIndexOf('<', end - EMPTY_LINE_END.length))
        ? BreakTag.Drawn : BreakTag.None
    case 110 /* </span> */:
      return html.charCodeAt(end - 8) === 62 && html.endsWith(SWALLOWED_END, end) &&
        html.startsWith(SWALLOWED_OPEN, html.lastIndexOf('<', end - SWALLOWED_END.length))
        ? BreakTag.Swallowed : BreakTag.None
    case 114 /* <br> */:
      return html.startsWith('<br>', end - 4) ? BreakTag.Drawn : BreakTag.None
    case 34 /* <br …"> */:
      return html.startsWith('<br ', html.lastIndexOf('<', end - 1)) ? BreakTag.Drawn : BreakTag.None
    default:
      return BreakTag.None
  }
}

/** What a node leaves of the line it was drawn on: its content decides, or it is always open or ended. */
const LINE_FROM_CONTENT = 0
const LINE_OPEN = 1
const LINE_ENDED = 2

const lineAfterKind = (kind: string): number => {
  if (DRAWN_ON_THE_LINE.has(kind)) return LINE_OPEN
  return isBlockKind(kind as NodeKind) && !WIDTHLESS_OPEN.has(kind) ? LINE_ENDED : LINE_FROM_CONTENT
}

/** Inline kinds drawn whole: whatever follows them shares their line. */
const DRAWN_ON_THE_LINE: ReadonlySet<string> = new Set([
  ...EFFECT_KINDS, 'image', 'video', 'audio', 'beatmap', 'progress', 'score',
])

/** Kinds that draw something, and so end a run of newlines, even with nothing inside. */
const DRAWN_WHEN_CHILDLESS: ReadonlySet<string> = new Set([
  ...EFFECT_KINDS, 'divider', 'profilecard', 'beatmap', 'progress', 'score', 'video', 'audio', 'code', 'imagemap', 'image',
  'box', 'boxw', 'spoilerbox', 'pane', 'composition',
])

// Precomputed O(1) integer kindId bitmask tables (eliminates ~8 Set.has(k) + NEWLINE_RULES[k] per node)
const KF_WIDTHLESS_OPEN = 1 << 0
const KF_WIDTHLESS_CLOSE = 1 << 1
const KF_INNER_EDGE_TRIM = 1 << 2
const KF_AUTOLINK_SUPPRESS = 1 << 3
const KF_OSU_CUT_BLOCK = 1 << 4
const KF_OSU_REOPEN_INLINE = 1 << 5
const KF_OSU_NONREOPEN_INLINE = 1 << 6
const KF_BEFORE_CLOSE = 1 << 7

const BUILTIN_KIND_COUNT = VNEXT_BUILTIN_KIND_NAMES.length
const BUILTIN_KIND_FLAGS = new Uint8Array(BUILTIN_KIND_COUNT)
const BUILTIN_AFTER_OPEN = new Uint8Array(BUILTIN_KIND_COUNT) // 255 = Infinity
const BUILTIN_AFTER_CLOSE = new Uint8Array(BUILTIN_KIND_COUNT)
const BUILTIN_LINE_AFTER = new Uint8Array(BUILTIN_KIND_COUNT)
for (let i = 0; i < BUILTIN_KIND_COUNT; i++) {
  const k = VNEXT_BUILTIN_KIND_NAMES[i]
  BUILTIN_LINE_AFTER[i] = lineAfterKind(k)
  let f = 0
  if (WIDTHLESS_OPEN.has(k)) f |= KF_WIDTHLESS_OPEN
  if (WIDTHLESS_CLOSE.has(k)) f |= KF_WIDTHLESS_CLOSE
  if (BLOCK_INNER_EDGE_TRIM_KINDS.has(k)) f |= KF_INNER_EDGE_TRIM
  if (AUTOLINK_SUPPRESS_KINDS.has(k)) f |= KF_AUTOLINK_SUPPRESS
  if (OSU_CUT_BLOCK_KINDS.has(k)) f |= KF_OSU_CUT_BLOCK
  if (OSU_REOPEN_INLINE_KINDS.has(k)) f |= KF_OSU_REOPEN_INLINE
  if (OSU_NONREOPEN_INLINE_KINDS.has(k)) f |= KF_OSU_NONREOPEN_INLINE
  const r = NEWLINE_RULES[k]
  if (r?.beforeClose === 'all' || r?.beforeClose === 'whitespace' || k === 'list_item') f |= KF_BEFORE_CLOSE
  BUILTIN_KIND_FLAGS[i] = f
  BUILTIN_AFTER_OPEN[i] = r ? (r.afterOpen === 'all' || r.afterOpen === 'whitespace' ? 255 : r.afterOpen === 'one' ? 1 : 0) : 0
  BUILTIN_AFTER_CLOSE[i] = r ? r.afterClose : (BLOCK_NEWLINE_EATER_KINDS.has(k) ? 1 : 0)
}

/**
 * Whether rendered HTML has a `<div>` that is not inside another element: a
 * block in a box title, which stretches the title to the full width
 * (`data-block-title` in `osu.css`).
 */
function hasTopLevelDiv(html: string): boolean {
  if (html.indexOf('<div') === -1) return false
  let depth = 0
  for (const [, close, name] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)(?:"[^"]*"|'[^']*'|[^'">])*>/gi)) {
    if (close) depth--
    else if (depth === 0 && name === 'div') return true
    else if (!/^(?:br|img|hr|input|source|area|wbr)$/i.test(name!)) depth++
  }
  return false
}

function escapeHtml(str: string): string {
  const len = str.length
  let i = 0
  // Fast scan: 99% of text leaves have no HTML special chars -> zero allocation, zero RegExp!
  for (; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c === 38 || c === 60 || c === 62 || c === 34 || c === 39) break
  }
  if (i === len) return str
  let out = i > 0 ? str.slice(0, i) : ''
  let last = i
  for (; i < len; i++) {
    const c = str.charCodeAt(i)
    let rep: string | null = null
    if (c === 38 /* & */) rep = '&amp;'
    else if (c === 60 /* < */) rep = '&lt;'
    else if (c === 62 /* > */) rep = '&gt;'
    else if (c === 34 /* " */) rep = '&quot;'
    else if (c === 39 /* ' */) rep = '&#39;'
    if (rep !== null) {
      if (i > last) out += str.slice(last, i)
      out += rep
      last = i + 1
    }
  }
  return last < len ? out + str.slice(last) : out
}

function stripAttrEq(raw: string | undefined): string {
  if (!raw) return ''
  return raw.startsWith('=') ? raw.slice(1) : raw
}

function unquoteAttribute(value: string): string {
  const text = value.trim()
  const quote = text[0]
  return text.length > 1 && (quote === '"' || quote === "'") && text.endsWith(quote) ? text.slice(1, -1) : text
}

/** Single-slice attribute value reader (avoids extractSourceAttrText + stripAttrEq double-slice). */
function readAttrValue(
  source: SourceSnapshot,
  start: Utf16Offset,
  leading: Utf16Length,
  storedAttr: string | undefined,
): string {
  if (storedAttr !== undefined) return storedAttr.startsWith('=') ? storedAttr.slice(1) : storedAttr
  if (leading < 4) return ''
  const reader = source.reader
  const end = start + leading - 1
  if (reader.charCodeAt(end) !== 93 /* ] */) return ''
  // Locate '=' directly without allocating the full `[tag=value]` slice
  const limit = Math.min(end, start + 24)
  for (let i = start + 2; i < limit; i++) {
    if (reader.charCodeAt(i) === 61 /* = */) return reader.slice(i + 1, end)
  }
  const openTag = reader.slice(start, end)
  const eq = openTag.indexOf('=')
  return eq >= 2 ? openTag.slice(eq + 1) : ''
}

function safeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) {
    return escapeHtml(trimmed)
  }
  return null
}

const PANE_VALIGN_CSS = { top: 'normal', middle: 'center', bottom: 'end' } as const

/**
 * The CSS of a pane inside an image. The panes of a row share its height, so
 * two boxes side by side match; `valign` moves what is inside them.
 */
function paneFrameCss(frame: PaneFrame, resolver?: TokenResolverFn): string {
  const bg = frame.bg === null ? null : sanitizeColor(frame.bg, resolver)
  const border = frame.border
  let css = ';box-sizing:border-box;align-content:var(--pane-valign,normal)'
  if (frame.pad > 0) css += `;padding:${frame.pad}px`
  if (bg) css += `;background-color:${bg}`
  if (border) css += `;border:${border.width}px solid ${(border.color && sanitizeColor(border.color, resolver)) ?? 'currentColor'}`
  if (frame.radius > 0) {
    // With no box to round, the corners are those of the pane's pictures (`osu.css`).
    css += frame.bg || border ? `;border-radius:${frame.radius}px;overflow:hidden` : `;--pane-radius:${frame.radius}px`
  }
  return css
}

function linkifyOsuUrls(html: string): string {
  return html.replace(OSU_LINK_RE, (_whole, prefix: string, target: string) => {
    const raw = target.startsWith('www.') ? `http://${target}`
      : target.includes(':') ? target
      : `mailto:${target}`
    const href = osuPurifiedHref(raw)
    return `${prefix}<a${href ? ` href="${href}"` : ''} rel="nofollow">${target}</a>`
  })
}

function startsWithAt(str: string, prefix: string, at: number): boolean {
  if (at + prefix.length > str.length) return false
  for (let i = 0; i < prefix.length; i++) {
    if (str.charCodeAt(at + i) !== prefix.charCodeAt(i)) return false
  }
  return true
}

function isAsciiBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 12 && c !== 11 && c !== 13) return false
  }
  return true
}

function isIndentedLine(line: string, text: string): boolean {
  let at = 0
  while (at < line.length) {
    const c = line.charCodeAt(at)
    if (c !== 32 && c !== 9 && c !== 12 && c !== 11 && c !== 13) break
    at++
  }
  return line.length - at === text.length && startsWithAt(line, text, at)
}

function isHttpLine(line: string): boolean {
  let at = 0
  while (at < line.length) {
    const c = line.charCodeAt(at)
    if (c !== 32 && c !== 9 && c !== 12 && c !== 11 && c !== 13) break
    at++
  }
  return (line.length > at + 8 && startsWithAt(line, 'https://', at))
    || (line.length > at + 7 && startsWithAt(line, 'http://', at))
}

function isOsuImagemapAreaLine(line: string): boolean {
  const n = line.length
  let at = 0
  while (at < n) {
    const c = line.charCodeAt(at)
    if (c !== 32 && c !== 9 && c !== 12 && c !== 11 && c !== 13) break
    at++
  }
  if (at === n) return false
  for (let field = 0; field < 4; field++) {
    const start = at
    while (at < n) {
      const c = line.charCodeAt(at)
      if ((c < 48 || c > 57) && c !== 46) break
      at++
    }
    if (at === start || line.charCodeAt(at) !== 32) return false
    at++
  }
  if (line.charCodeAt(at) === 35 /* # */) return true
  for (const scheme of ['https://', 'http://', 'mailto:']) {
    const from = at + scheme.length
    if (!startsWithAt(line, scheme, at) || from >= n) continue
    let i = from
    while (i < n) {
      const c = line.charCodeAt(i)
      if (c === 32 || c === 9 || c === 12 || c === 11 || c === 13) break
      i++
    }
    return i > from
  }
  return false
}

export function isOsuImagemapBody(rawText: string): boolean {
  const lines = `[imagemap]${rawText}[/imagemap]`.split('\n')
  if (lines[0] !== '[imagemap]' || !isIndentedLine(lines[lines.length - 1], '[/imagemap]')) return false
  let i = 1
  const last = lines.length - 1
  while (i < last && isAsciiBlankLine(lines[i])) i++
  if (i >= last || !isHttpLine(lines[i])) return false
  i++
  let areas = 0
  for (; i < last; i++) {
    if (isAsciiBlankLine(lines[i])) continue
    if (!isOsuImagemapAreaLine(lines[i])) return false
    areas++
  }
  return areas > 0
}

export function parseImagemapFields(line: string): {
  x: number; y: number; w: number; h: number; url: string; label: string
} | null {
  const n = line.length
  let at = 0
  let field = 0
  let a = '', b = '', c = '', d = '', e = ''
  let labelAt = n
  while (field < 5) {
    let end = at
    while (end < n) {
      const ch = line.charCodeAt(end)
      if (ch === 32 || ch === 9) break
      end += 1
    }
    const value = line.slice(at, end)
    if (value === '') return null
    switch (field) {
      case 0: a = value; break
      case 1: b = value; break
      case 2: c = value; break
      case 3: d = value; break
      default: e = value
    }
    field++
    at = end
    while (at < n) {
      const ch = line.charCodeAt(at)
      if (ch !== 32 && ch !== 9) break
      at += 1
    }
    if (field >= 4) labelAt = at
  }
  let label = ''
  if (labelAt < n) {
    label = line.slice(labelAt)
    if (label.includes('  ') || label.includes('\t')) label = label.split(/[ \t]+/).join(' ')
  }
  return { x: parseFloat(a), y: parseFloat(b), w: parseFloat(c), h: parseFloat(d), url: e, label }
}

function renderImagemapHtml(
  rawText: string,
  idAttr: string,
  isOsu: boolean,
  mediaProxy?: (url: string) => string,
  areaAttr?: (offset: number) => string,
): string {
  if (isOsu && !isOsuImagemapBody(rawText)) {
    return `<span${idAttr}>${escapeHtml(`[imagemap]${rawText}[/imagemap]`)}</span>`
  }
  const textLines = [...rawText.matchAll(/[^\r\n]+/g)].filter((line) => line[0].trim())
  if (textLines.length === 0) {
    return `<div class="media-error" data-bb-empty="imagemap">[imagemap] missing image URL</div>`
  }
  const rawImageUrl = textLines[0][0].trim()
  if (!rawImageUrl.startsWith('http://') && !rawImageUrl.startsWith('https://')) {
    return `<div class="media-error" data-bb-empty="imagemap">[imagemap] invalid image URL: ${escapeHtml(rawImageUrl)}</div>`
  }
  const imageUrl = mediaProxy ? mediaProxy(rawImageUrl) : rawImageUrl
  let areas = ''
  for (let i = 1; i < textLines.length; i++) {
    const fields = parseImagemapFields(textLines[i][0].trim())
    if (fields === null) continue
    const { x, y, w, h, url, label } = fields
    if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(w) || Number.isNaN(h)) continue
    const attr = areaAttr?.(textLines[i].index) ?? ''
    let areaUrl = url
    if (areaUrl && !areaUrl.startsWith('http://') && !areaUrl.startsWith('https://') && !areaUrl.startsWith('mailto:')) {
      areaUrl = 'https://' + areaUrl
    }
    if (isOsu) {
      const pos = `left:${x}%;top:${y}%;width:${w}%;height:${h}%;`
      const title = ` title="${escapeHtml(label)}"`
      const href = osuPurifiedHref(areaUrl)
      areas += url === '#'
        ? `<span class="imagemap__link"${attr} style="${pos}"${title}></span>`
        : `<a class="imagemap__link"${attr}${href ? ` href="${escapeHtml(href)}" target="_blank" rel="noopener"` : ''} style="${pos}"${title}></a>`
    } else {
      areas += `<a href="${escapeHtml(areaUrl)}" target="_blank" rel="noopener" class="imagemap-area bbcode-imap-area"${attr} style="position:absolute;left:${x}%;top:${y}%;width:${w}%;height:${h}%;" title="${escapeHtml(label || 'Link')}"></a>`
    }
  }
  if (isOsu) {
    return `<div${idAttr} class="imagemap"><img class="imagemap__image" loading="lazy" src="${escapeHtml(imageUrl)}" alt="">${areas}</div>`
  }
  return `<div${idAttr} class="imagemap-container bbcode-imagemap" style="position:relative;display:inline-block;"><img src="${escapeHtml(imageUrl)}" alt="imagemap" style="max-width:100%;height:auto;display:block;">${areas}</div>`
}

function chunkSubtreeHasMedia(
  chunk: VNextSyntaxChunk,
  slot: number,
  sz: number,
  kinds: readonly string[],
): boolean {
  const end = slot + sz
  for (let i = slot + 1; i < end; i++) {
    if (MEDIA_CHILD_KINDS.has(kinds[chunk.kindId(i)])) return true
  }
  return false
}

function branchHasMedia(
  item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
  kinds: readonly string[],
): boolean {
  if (item.kind === 'chunk') {
    for (let r = 0; r < item.rootCount; r++) {
      const slot = item.rootSlot(r)
      if (MEDIA_CHILD_KINDS.has(kinds[item.kindId(slot)])) return true
      if (chunkSubtreeHasMedia(item, slot, item.subtreeSize(slot), kinds)) return true
    }
    return false
  }
  if (item.kind === 'container') {
    if (MEDIA_CHILD_KINDS.has(kinds[item.kindId])) return true
    return branchHasMedia(item.body, kinds)
  }
  for (let i = 0; i < item.children.length; i++) {
    if (branchHasMedia(item.children[i], kinds)) return true
  }
  return false
}

function parseKeyValuePairs(raw: string): Record<string, string> {
  const map: Record<string, string> = {}
  const parts = raw.split(/[|\n;]/)
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    // If the segment has multiple space-separated key=value pairs (e.g. `user="Dos Palabras" pp=9876`), parse them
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

export interface VNextRenderOptions extends VNextExternalResolvers {
  /** Emit `data-occ-id="<OccurrenceId>"` on block/container elements for DOM reconciliation. */
  readonly emitOccurrenceIds?: boolean
  /**
   * Emit `data-node-id="<OccurrenceId>"` directly on rendered HTML elements
   * (blocks, inlines, media, empty lines) for bidirectional editor ↔ preview
   * navigation and highlighting, without adding extra wrapper elements.
   */
  readonly emitNodeIds?: boolean
  /**
   * Folio editable mode: emits `data-node-id="<OccurrenceId>"` on elements,
   * `<span data-bb-leaf="<OccurrenceId>">` on text leaves, `title:` leaf spans
   * on plain box titles, and `data-bb-swallowed` markers on swallowed newlines.
   */
  readonly folioMode?: boolean
  /**
   * Explicitly allow safe `blob:` image URLs for transient local preview surfaces ONLY.
   * Defaults to `false` so standard rendering and exports NEVER emit temporary `blob:` URLs.
   */
  readonly allowBlobImages?: boolean
  /** Render author-entered newlines in box titles as visible breaks. */
  readonly boxTitleLineBreaks?: boolean
  /** Whose markup the page is written in; see {@link vNextLookOf}. Default: 'osu'. */
  readonly theme?: VNextLook
  /** Optional revision + dedicatedQueries to enable OsuSemanticOverlay (OsuTitleClaims). */
  readonly revision?: VNextDocumentRevision
  readonly dedicatedQueries?: VNextDedicatedQueries
  /**
   * Render ONLY the single subtree matching `onlyOccurrenceId` in O(log N),
   * used by the delta-driven fast-prose DOM patcher to avoid full-document HTML rendering.
   */
  readonly onlyOccurrenceId?: OccurrenceId
  /**
   * Render ONLY top-level subtrees overlapping `[start, end)` in UTF-16 coordinates,
   * used by native vNext windowing on very large documents.
   */
  readonly windowRange?: { readonly start: Utf16Offset; readonly end: Utf16Offset }
}

/** Static HTML rendering for a standalone BBCode string. */
/** Whose page the HTML looks like. */
export type VNextLook = 'osu' | 'lyne'

/**
 * The look a dialect is shown with. Miliastry's dialect adds tags to osu!'s and
 * is published there, so it has no look of its own: what the editor shows is
 * what osu! will print (`Tests/PublishedLook.test.ts`).
 */
export const vNextLookOf = (dialect: DialectConfig['dialect']): VNextLook => (dialect === 'lyne' ? 'lyne' : 'osu')

export function renderVNextSourceHtml(
  source: string,
  options: VNextRenderOptions & Partial<DialectConfig> = {},
): string {
  const {
    dialect = 'miliastry',
    pairing = 'quasar',
    strictMode = false,
    tagRegistryVersion = options.pluginRegistry?.version ?? 1,
    theme = vNextLookOf(dialect),
  } = options
  const revision = createDocumentRevision(source, { dialect, pairing, strictMode, tagRegistryVersion })
  const dedicatedQueries =
    options.dedicatedQueries ?? (pairing === 'osu' ? new VNextDedicatedQueries() : undefined)
  return renderVNextDocumentHtml(revision.syntax, revision.source, {
    ...options,
    theme,
    revision: options.revision ?? revision,
    dedicatedQueries,
  })
}

export function renderVNextDocumentHtml(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  options: VNextRenderOptions = {},
): string {
  // A broad, fragmented edit followed by a full render performs thousands
  // of nearby attribute/leaf reads. A call-local string avoids those rope
  // walks without attaching an extra full string to each undo revision.
  if (!options.windowRange && options.onlyOccurrenceId === undefined && options.revision?.source === source &&
      typeof source.reader !== 'string' && !source.reader.isMaterialized) {
    const delta = options.revision.deltaFromParent
    if (delta?.repairScope === 'full-document' && delta.utf16Edits.length === 1) {
      const e = delta.utf16Edits[0], removed = e.end - e.start
      const oldLength = source.utf16Length - e.insertedText.length + removed
      if (removed >= 16384 && removed * 2 >= oldLength) {
        source = VNextSourceSnapshot.fromReader(source.slice(0, source.utf16Length))
      }
    }
  }
  const out: string[] = []
  const kinds = snapshot.kinds
  const emitIds = options.emitOccurrenceIds === true
  const folioMode = options.folioMode === true
  const emitNodeIds = options.emitNodeIds === true || folioMode
  const nodeAndOccAttr = (id: OccurrenceId) =>
    emitNodeIds
      ? (emitIds ? ` data-node-id="${id}" data-occ-id="${id}"` : ` data-node-id="${id}"`)
      : (emitIds ? ` data-occ-id="${id}"` : '')
  const renderMap = (bodyStart: number, bodyEnd: number, id: OccurrenceId) =>
    renderImagemapHtml(source.slice(bodyStart, bodyEnd), nodeAndOccAttr(id), isOsu, options.mediaProxy,
      folioMode ? (offset) => {
        const leaf = findAtOffset(snapshot, bodyStart + offset)
        return leaf?.kindName === 'text' ? nodeAndOccAttr(leaf.occurrenceId) : ''
      } : undefined)
  const inlineNodeAttr = (id: OccurrenceId) => (emitNodeIds ? ` data-node-id="${id}"` : '')
  const theme = options.theme ?? 'osu'
  const isLyne = theme === 'lyne'
  const isOsu = !isLyne
  // `[box=Title:#hex]` is not osu!'s: a page in its own dialect prints it as typed.
  const readsBoxAccent = isLyne || options.revision?.dialectConfig.dialect !== 'osu'
  const tokenResolver = options.tokens ? toTokenResolver(options.tokens) : null
  const plugins = options.pluginRegistry
  const hasOsuTitleClaims = Boolean(
    options.revision &&
    options.dedicatedQueries &&
    options.revision.dialectConfig.pairing === 'osu' &&
    (options.revision.hasParsedTokenIndex === false || (snapshot.root.extFlagsMask & VNEXT_EXT_HAS_RICH_TITLE) !== 0),
  )
  const canUseChunkCacheBase =
    (!plugins || plugins.isEmpty) &&
    !options.mentionResolver &&
    !options.timestampResolver &&
    !options.entityLinkResolver
  const baseRenderKey =
    (isLyne ? 8 : 0) |
    (emitIds ? 4 : 0) |
    (emitNodeIds ? 2 : 0) |
    (folioMode ? 1 : 0) |
    (options.allowBlobImages === true ? 1024 : 0) |
    (options.boxTitleLineBreaks === false ? 2048 : 0) |
    (readsBoxAccent ? 0 : 4096)
  const activeClaimedTags = new Map<OccurrenceId, string>()
  const carry = new VNextNewlineCarry()
  let suppressAutolinkDepth = 0
  /** Active colour-channel and size-channel effects (independent so nesting never drops one). */
  let activeColorPaint: EffectPaint | null = null
  /** `[color]` tags open inside it: the nearest colour wins, so they mute it. `[size]` multiplies instead. */
  let colorMuteDepth = 0
  let activeSizePaint: EffectPaint | null = null
  /** `[color]` tags open around the current node, nearest last; `null` is one an effect cannot mix with. */
  const solidColors: (string | null)[] = []
  const solidOf = (start: Utf16Offset, leading: number, storedAttr: string | undefined): string | null => {
    const raw = unquoteAttribute(readAttrValue(source, start, leading, storedAttr))
    return opaqueHex(tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw)
  }
  /** A cached fragment knows nothing of the `[color]` around it, which an effect inside may mix with. */
  const mixesWithOuter = (extFlags: number) => solidColors.length > 0 && (extFlags & VNEXT_EXT_HAS_EFFECT) !== 0
  /** What an effect over `text` lies on, read before the paint around it moves past `text`. */
  const colorUnder = (text: string): ColorUnder | undefined => {
    const paint = activeColorPaint
    if (paint === null || colorMuteDepth > 0) {
      const solid = solidColors.at(-1)
      return solid ? () => solid : undefined
    }
    if (!alignEffectPaint(paint, text)) return undefined
    const at = paint.cursor
    return (offset) => paint.segments[paint.segmentOf[at + offset]]?.color ?? null
  }
  const hasActivePaint = () => activeColorPaint !== null || activeSizePaint !== null
  const paintActiveChannels = (text: string): string | null => {
    const colorP = activeColorPaint !== null && colorMuteDepth === 0 ? activeColorPaint : null
    if (activeColorPaint !== null && colorMuteDepth > 0) skipEffectPaint(activeColorPaint, text)
    if (colorP === null && activeSizePaint === null) return null
    return paintEffectHtml(colorP, activeSizePaint, text)
  }
  const compositionAncestors: CompositionAncestor[] = []
  const COMPOSITION_INSET_KINDS = new Set(['notice', 'box', 'spoilerbox', 'quote', 'list'])
  /** What `kind` does to the room of the compositions inside it; `null` when nothing. */
  const compositionAncestorOf = (kind: string, start: Utf16Offset, leading: Utf16Length): CompositionAncestor | null => {
    if (kind === 'svg') {
      return { svgWidth: parseSvgWidth(extractSourceTagSpec(source, start, leading), availableOsuCompositionWidth(compositionAncestors)) }
    }
    return COMPOSITION_INSET_KINDS.has(kind) ? kind : null
  }
  /**
   * What a pane does to the room of what is inside it. In an image it is a page
   * of its own, so columns within columns share its width, not the image's.
   */
  const paneAncestorOf = (slotWidth: number, { pad, border }: PaneFrame): CompositionAncestor =>
    ({ svgWidth: Math.max(1, slotWidth - 2 * (pad + (border?.width ?? 0))) })
  const isInsideImage = (): boolean => compositionAncestors.some((a) => typeof a !== 'string')
  let youtubeEmbeds = 0
  let minMutatedOutIdx = Infinity
  let imBlockCutCount = 0
  // Direct-emit osu! inline-markup stack (replaces OsuInlineMarkup.inline + capture() without slice/join/closures)
  const imOpenings: string[] = []
  const imClosings: string[] = []
  const imMayReopen: boolean[] = []
  let imClosed = 0
  const imEnterInline = (open: string, close: string, reopen: boolean): number => {
    const d = imOpenings.length
    imOpenings.push(open)
    imClosings.push(close)
    imMayReopen.push(reopen)
    return d
  }
  const imExitInline = (d: number, reopen: boolean): boolean => {
    const needsClose = reopen || d >= imClosed
    imOpenings.length = d
    imClosings.length = d
    imMayReopen.length = d
    if (d < imClosed) imClosed = d
    return needsClose
  }
  const imEnterBlock = (): string => {
    imBlockCutCount++
    const count = imOpenings.length
    let closers = ''
    for (let i = count - 1; i >= 0; i--) {
      if (i < imClosed && !imMayReopen[i]) continue
      closers += imClosings[i]
    }
    imClosed = count
    let reopens = ''
    let reopenClosers = ''
    for (let i = 0; i < count; i++) {
      if (!imMayReopen[i]) continue
      reopens += imOpenings[i]
      reopenClosers = imClosings[i] + reopenClosers
    }
    if (closers) out.push(closers)
    if (reopens) out.push(reopens)
    return reopenClosers + reopens
  }

  const afterOpenBudget = (kind: string): number => {
    const r = NEWLINE_RULES[kind]
    if (!r) return 0
    if (r.afterOpen === 'all' || r.afterOpen === 'whitespace') return Infinity
    if (r.afterOpen === 'one') return 1
    return 0
  }

  const afterCloseBudget = (kind: string): number => {
    const r = NEWLINE_RULES[kind]
    if (r) return r.afterClose
    return BLOCK_NEWLINE_EATER_KINDS.has(kind) ? 1 : 0
  }

  const isWidthlessOpen = (kid: number, kind: string): boolean =>
    kid < BUILTIN_KIND_COUNT ? (BUILTIN_KIND_FLAGS[kid] & KF_WIDTHLESS_OPEN) !== 0 : WIDTHLESS_OPEN.has(kind)

  const isWidthlessClose = (kid: number, kind: string): boolean =>
    kid < BUILTIN_KIND_COUNT ? (BUILTIN_KIND_FLAGS[kid] & KF_WIDTHLESS_CLOSE) !== 0 : WIDTHLESS_CLOSE.has(kind)

  const lineAfter = (kid: number, kind: string): number =>
    kid < BUILTIN_KIND_COUNT ? BUILTIN_LINE_AFTER[kid] : lineAfterKind(kind)

  // ── Newline carry: every change a node makes to it goes through these, drawn or skipped ──

  /** The carry at a node's opening side. */
  const enterNode = (kid: number, kind: string): void => {
    if (isWidthlessOpen(kid, kind)) return
    carry.clear()
    if (lineAfter(kid, kind) === LINE_ENDED) carry.lineOpen = false
  }

  /** The carry after a node's closing side. False when that side has no source text. */
  const leaveNode = (kid: number, kind: string): boolean => {
    if (plugins?.getByKind(kind)) {
      carry.release()
      return true
    }
    if (isWidthlessClose(kid, kind)) return false
    carry.leave(kid < BUILTIN_KIND_COUNT ? BUILTIN_AFTER_CLOSE[kid] : afterCloseBudget(kind))
    const line = lineAfter(kid, kind)
    // osu! draws an image map on the line, so what follows it shares that line.
    if (kind === 'imagemap') carry.lineOpen = !isLyne
    else if (line !== LINE_FROM_CONTENT) carry.lineOpen = line === LINE_OPEN
    return true
  }

  const isBlankText = (start: Utf16Offset, width: Utf16Length): boolean => {
    for (let at = start; at < start + width; at++) {
      const code = source.reader.charCodeAt(at)
      if (code !== 32 && (code < 9 || code > 13)) return false
    }
    return true
  }

  /** The block a discarded closer names: `[/centre]` → `center`. */
  const discardedKind = (start: Utf16Offset, width: Utf16Length): string => {
    const tag = /^\[\/([a-z0-9_-]+)\]$/i.exec(source.slice(start, start + width))?.[1].toLowerCase() ?? ''
    return tag === 'centre' ? 'center' : tag
  }

  /** Whether this leaf swallows the newlines before it: `[*]`, or a discarded `[/box]`. */
  const swallowsBefore = (kind: string, start: Utf16Offset, width: Utf16Length): boolean => {
    if (isLyne) return false
    if (kind === 'list_item') return true
    if (kind !== 'discarded_tag' && kind !== 'discarded_box_close') return false
    const edge = NEWLINE_RULES[discardedKind(start, width)]?.beforeClose
    return edge === 'all' || edge === 'whitespace'
  }

  /** The carry after a childless leaf. False when what came before still matters. */
  const leaveLeaf = (kind: string, start: Utf16Offset, width: Utf16Length): boolean => {
    if (kind === 'text') {
      carry.clear()
      if (isBlankText(start, width)) return false
      carry.lineOpen = true
      return true
    }
    if (kind === 'list_item' || kind === 'separator' || kind === 'hr') {
      carry.release()
      return true
    }
    // Every theme: a closer that draws nothing still swallows its newlines,
    // exactly like the closer of a block that was drawn (see `leaveNode`).
    if (kind === 'discarded_tag' || kind === 'discarded_box_close') {
      const budget = afterCloseBudget(discardedKind(start, width))
      if (budget > 0) carry.leaveDiscarded(budget, kind === 'discarded_tag')
    }
    return false
  }

  /** One newline leaf goes by. True when a tag swallowed it. */
  const passNewline = (kind: string, width: Utf16Length): boolean => {
    if (kind === 'spacing' && width !== 1) {
      carry.release()
      return false
    }
    if (!carry.take()) return false
    if (kind === 'empty_line' && isLyne && !folioMode) {
      carry.release()
      return false
    }
    return true
  }

  type SyntaxItem = VNextSyntaxChunk | VNextContainerNode | VNextChildBranch
  /** A change to the carry that depends on what came before it. */
  type CarryStep = () => void

  const slotChildren = (chunk: VNextSyntaxChunk, slot: number): number[] => {
    const children: number[] = []
    const end = slot + chunk.subtreeSize(slot)
    for (let child = slot + 1; child < end; child += chunk.subtreeSize(child)) children.push(child)
    return children
  }

  /**
   * Reads a skipped node from its end, back to the point that decides the carry
   * on its own. The changes passed on the way are kept in `steps`, last first,
   * because what they do depends on what came before them.
   */
  const settleNode = (kid: number, kind: string, steps: CarryStep[], settleBody: () => boolean): boolean => {
    const passesThrough = isWidthlessClose(kid, kind)
    const line = lineAfter(kid, kind)
    if (!passesThrough && (line !== LINE_FROM_CONTENT || plugins?.getByKind(kind))) return leaveNode(kid, kind)
    if (!passesThrough) steps.push(() => leaveNode(kid, kind))
    if (settleBody()) return true
    if (isWidthlessOpen(kid, kind)) return false
    if (line === LINE_ENDED) {
      enterNode(kid, kind)
      return true
    }
    steps.push(() => enterNode(kid, kind))
    return false
  }

  const settleSlot = (chunk: VNextSyntaxChunk, slot: number, base: Utf16Offset, steps: CarryStep[]): boolean => {
    const kid = chunk.kindId(slot)
    const kind = kinds[kid]
    if (kind === 'spacing' || kind === 'empty_line') {
      const width = chunk.width(slot)
      steps.push(() => passNewline(kind, width))
      return false
    }
    if (chunk.subtreeSize(slot) === 1 && !DRAWN_WHEN_CHILDLESS.has(kind) && !plugins?.getByKind(kind)) {
      const start = base + chunk.startDelta(slot)
      const width = chunk.width(slot)
      if (leaveLeaf(kind, start, width)) return true
      steps.push(() => leaveLeaf(kind, start, width))
      return false
    }
    return settleNode(kid, kind, steps, () => {
      const children = slotChildren(chunk, slot)
      for (let i = children.length - 1; i >= 0; i--) if (settleSlot(chunk, children[i], base, steps)) return true
      return false
    })
  }

  const settleItem = (item: SyntaxItem, base: Utf16Offset, steps: CarryStep[]): boolean => {
    if (item.kind === 'chunk') {
      for (let r = item.rootCount - 1; r >= 0; r--) {
        if (settleSlot(item, item.rootSlot(r), base, steps)) return true
      }
      return false
    }
    if (item.kind === 'container') {
      return settleNode(item.kindId, kinds[item.kindId], steps, () => settleItem(item.body, base + item.leading, steps))
    }
    let end = base + item.utf16Width
    for (let i = item.children.length - 1; i >= 0; i--) {
      end -= item.children[i].utf16Width
      if (settleItem(item.children[i], end, steps)) return true
    }
    return false
  }

  /**
   * Leaves the carry as drawing the skipped siblings would have. `settle`
   * reads the `index`-th one; it stops at the nearest that decides, so the
   * cost is the run of blank lines before the window, not the page.
   */
  const settleSkipped = (count: number, settle: (index: number, steps: CarryStep[]) => boolean): void => {
    const steps: CarryStep[] = []
    for (let i = count - 1; i >= 0; i--) if (settle(i, steps)) break
    for (let i = steps.length - 1; i >= 0; i--) steps[i]()
  }

  /**
   * A tag can swallow the newlines before it, so the breaks that end a window
   * depend on the first node after it that is not a newline.
   */
  let readsAhead = options.windowRange !== undefined && !isLyne
  const readAhead = (kind: string, start: Utf16Offset, width: Utf16Length): void => {
    if (kind === 'spacing' || kind === 'empty_line') return
    readsAhead = false
    if (swallowsBefore(kind, start, width)) convertTrailingBreaksToSwallowed(0, false)
  }
  const readItemAhead = (item: SyntaxItem, start: Utf16Offset): void => {
    if (item.kind === 'container') readAhead(kinds[item.kindId], start, item.utf16Width)
    else if (item.kind === 'chunk') {
      for (let r = 0; readsAhead && r < item.rootCount; r++) {
        const slot = item.rootSlot(r)
        readAhead(kinds[item.kindId(slot)], start + item.startDelta(slot), item.width(slot))
      }
    } else {
      for (let i = 0; readsAhead && i < item.children.length; i++) {
        readItemAhead(item.children[i], start)
        start += item.children[i].utf16Width
      }
    }
  }

  const LEADING_SWALLOWED_RE = /^<span data-bb-nl hidden[^>]*><\/span>/
  const ALL_SWALLOWED_RE = /<span data-bb-nl hidden[^>]*><\/span>/g
  const stripLeadingSwallowed = (idx: number): void => {
    if (out.length > idx && out[idx].startsWith(`<span ${SWALLOWED_NEWLINE_ATTR} hidden`)) {
      out[idx] = out[idx].replace(LEADING_SWALLOWED_RE, '')
    }
  }

  /**
   * osu! renders `[list]` preamble content before the first `[*]` (or a `[list]`
   * with zero `[*]` items) inside `<ul class="bbcode__list-title"><li>...</li></ul>`.
   * Rewrites `out[openIdx .. out.length)` in-place when `isOsu` sees visible preamble.
   */
  const rewriteOsuListPreamble = (openIdx: number, bodyStartIdx: number): boolean => {
    if (!isOsu || bodyStartIdx >= out.length) return false
    // Locate first `<li` across emitted body pieces (including collapsed cached chunks).
    let firstLiPiece = -1
    let firstLiOffset = -1
    for (let i = bodyStartIdx; i < out.length; i++) {
      const piece = out[i]
      if (!piece) continue
      if (piece.startsWith('<li') && (piece.length === 3 || piece[3] === '>' || piece[3] === ' ')) {
        firstLiPiece = i
        firstLiOffset = 0
        break
      }
      const m = /<li[\s>]/.exec(piece)
      if (m) {
        firstLiPiece = i
        firstLiOffset = m.index
        break
      }
    }

    const preambleParts: string[] = []
    if (firstLiPiece === -1) {
      for (let i = bodyStartIdx; i < out.length; i++) if (out[i]) preambleParts.push(out[i])
    } else {
      for (let i = bodyStartIdx; i < firstLiPiece; i++) if (out[i]) preambleParts.push(out[i])
      if (firstLiOffset > 0) preambleParts.push(out[firstLiPiece].slice(0, firstLiOffset))
    }

    const preambleHtml = preambleParts.join('')
    if (preambleHtml.replace(ALL_SWALLOWED_RE, '').trim() === '') return false

    const openTag = out[openIdx]
    if (firstLiPiece === -1) {
      // No `[*]` items at all: replace `<ul/ol ...>` with `<ul class="bbcode__list-title" ...><li>...</li></ul>`.
      const openAttrs = openTag.replace(/^<(?:ul|ol)\b/, '').replace(/>$/, '')
      out.length = openIdx
      out.push(`<ul class="bbcode__list-title"${openAttrs}><li>${preambleHtml}</li></ul>`)
      return true
    }

    // Preamble followed by real `[*]` items: emit `<ul class="bbcode__list-title"><li>...</li></ul>` before `<ul/ol>`.
    const restParts: string[] = []
    if (firstLiOffset > 0) restParts.push(out[firstLiPiece].slice(firstLiOffset))
    else restParts.push(out[firstLiPiece])
    for (let i = firstLiPiece + 1; i < out.length; i++) if (out[i]) restParts.push(out[i])

    out.length = openIdx
    out.push(`<ul class="bbcode__list-title"><li>${preambleHtml}</li></ul>`)
    out.push(openTag)
    for (const part of restParts) out.push(part)
    return false
  }

  const convertTrailingBreaksToSwallowed = (startIdx: number, trimOneOsuEdge: boolean): void => {
    // Turns the `<br>` and blank lines right before a tag into swallowed-newline
    // markers. A piece can be a whole cached chunk, so it is read from its end:
    // what it begins with says nothing about how it ends.
    //
    // A drawn break right before a swallowed one ends the run: only a closer that
    // draws nothing can stand between them, and osu! trims just what follows it.
    let beforeSwallowed = false
    for (let idx = out.length - 1; idx >= startIdx; idx--) {
      const piece = out[idx]
      let end = piece.length
      let tail = ''
      let changed = false
      while (end > 0) {
        const tag = breakTagEndingAt(piece, end)
        if (tag === BreakTag.None || (tag === BreakTag.Drawn && beforeSwallowed)) break
        if (tag === BreakTag.Swallowed) {
          const start = piece.lastIndexOf('<', end - SWALLOWED_END.length)
          tail = piece.slice(start, end) + tail
          beforeSwallowed = true
          end = start
          continue
        }
        const isLine = piece.charCodeAt(end - 2) === 118
        const start = piece.lastIndexOf('<', isLine ? end - EMPTY_LINE_END.length : end - 1)
        const ids = isLine
          ? piece.slice(start + EMPTY_LINE_OPEN.length, end - EMPTY_LINE_END.length)
          : piece.slice(start + 3, end - 1)
        tail = SWALLOWED_OPEN + ids + SWALLOWED_END + tail
        changed = true
        end = start
      }
      if (changed) {
        out[idx] = end > 0 ? piece.slice(0, end) + tail : tail
        if (idx < minMutatedOutIdx) minMutatedOutIdx = idx
      }
      if (end > 0) break
    }
    if (trimOneOsuEdge && out.length > startIdx) {
      const at = out.length - 1
      const last = out[at]
      if (breakTagEndingAt(last, last.length) === BreakTag.Swallowed) {
        const open = last.lastIndexOf('<', last.length - SWALLOWED_END.length)
        if (at < minMutatedOutIdx) minMutatedOutIdx = at
        if (open === 0) out.pop()
        else out[at] = last.slice(0, open)
      }
    }
  }

  const renderTextWithResolvers = (rawText: string): string => {
    let html = escapeHtml(rawText)
    if (isOsu && suppressAutolinkDepth === 0 && mayLinkifyOsuText(rawText)) {
      html = linkifyOsuUrls(html)
    }
    if (!options.mentionResolver && !options.timestampResolver) return html
    if (options.mentionResolver) {
      html = html.replace(/@([A-Za-z0-9_-]{2,32})/g, (full, name: string) => {
        const res = options.mentionResolver!(name)
        return res ? `<a class="bbcode-mention" href="${escapeHtml(res.href)}">@${escapeHtml(name)}</a>` : full
      })
    }
    if (options.timestampResolver) {
      html = html.replace(/\b(\d{1,2}):(\d{2})(?::(\d{3}))?\b/g, (full, m: string, s: string, ms?: string) => {
        const totalMs = (Number(m) * 60 + Number(s)) * 1000 + (ms ? Number(ms) : 0)
        const res = options.timestampResolver!(totalMs, full)
        return res ? `<a class="bbcode-timestamp" href="${escapeHtml(res.href)}">${escapeHtml(full)}</a>` : full
      })
    }
    return html
  }

  const renderEffect = (kind: string, attrRaw: string, innerText: string, occId: OccurrenceId, leafId?: OccurrenceId, under?: ColorUnder): string => {
    const params = parseEffectParams(attrRaw)
    const segments = evaluateEffect(innerText, kind as EffectKind, params, undefined, under)
    let html = `<span${inlineNodeAttr(occId)} class="bb-effect-${kind} bbcode-effect bbcode-effect--${kind}">`
    if (leafId !== undefined) html += `<span class="bb-line" data-node-id="${leafId}" ${TEXT_LEAF_ATTR}="${leafId}">`
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      const escaped = escapeHtml(seg.text).replace(/\r\n|\r|\n/g, '<br>')
      const styles: string[] = []
      if (seg.color) styles.push(`color:${escapeHtml(seg.color)}`)
      if (seg.size) styles.push(`font-size:${seg.size}%`)
      html += styles.length > 0
        ? `<span style="${styles.join(';')}">${escaped}</span>`
        : escaped
    }
    if (innerText.endsWith('\n')) {
      html += '<span data-bb-tail="1">\u200B</span>'
    }
    if (leafId !== undefined) html += '</span>'
    return html + '</span>'
  }

  const renderCard = (kind: string, attrRaw: string, innerText: string, idAttr: string): string => {
    const kv = parseKeyValuePairs(`${attrRaw}\n${innerText}`)
    if (kind === 'profilecard') {
      return profileCardHTML({
        id: idAttr,
        user: kv.username ?? kv.user ?? (innerText.trim() || 'Player'),
        country: kv.country ?? '',
        rank: kv.rank ?? '',
        countryRank: kv.countryrank ?? '',
        pp: kv.pp ?? '',
        acc: kv.acc ?? '',
        avatar: kv.avatar ? (options.mediaProxy ? options.mediaProxy(kv.avatar) : kv.avatar) : '',
        cover: kv.cover ? (options.mediaProxy ? options.mediaProxy(kv.cover) : kv.cover) : '',
        body: '',
      }, escapeHtml)
    }
    if (kind === 'beatmap') {
      return beatmapCardHTML({
        id: idAttr,
        title: kv.title ?? (innerText.trim() || 'Beatmap'),
        artist: kv.artist ?? '',
        diff: kv.diff ?? '',
        mapper: kv.creator ?? kv.mapper ?? '',
        sr: kv.sr ?? kv.stars ?? '',
        status: kv.status ?? 'ranked',
        cover: kv.cover ? (options.mediaProxy ? options.mediaProxy(kv.cover) : kv.cover) : '',
        bpm: kv.bpm ?? '',
        length: kv.length ?? '',
        body: '',
      }, escapeHtml)
    }
    if (kind === 'progress') {
      const positional = /^(-?\d+(?:\.\d+)?)(?=\s|$)/.exec(attrRaw)?.[1]
      const val = Number(kv.value ?? positional ?? '50')
      return progressHTML({
        id: idAttr,
        percent: Number.isFinite(val) ? Math.max(0, Math.min(100, val)) : 50,
        label: kv.label ?? innerText.trim(),
        level: kv.level ?? '',
        color: kv.color ?? '',
      }, escapeHtml)
    }
    return scoreHTML({
      id: idAttr,
      grade: kv.grade ?? kv.rank ?? 'S',
      artist: kv.artist ?? '',
      title: kv.beatmap ?? kv.map ?? kv.title ?? (innerText.trim() || 'Score'),
      diff: kv.diff ?? '',
      mapper: kv.mapper ?? '',
      mods: kv.mods ?? '',
      acc: kv.acc ?? '',
      combo: kv.combo ?? '',
      pp: kv.pp ?? '',
    }, escapeHtml)
  }

  type RenderCompositionChild = (
    kind: string,
    start: Utf16Offset,
    width: Utf16Length,
    leading: Utf16Length,
    render: () => void,
  ) => void

  const renderCompositionBody = (
    start: Utf16Offset,
    leading: Utf16Length,
    renderChildren: (renderChild: RenderCompositionChild) => void,
  ) => {
    const bodyStart = out.length
    const spec = parseCompositionSpec(
      extractSourceTagSpec(source, start, leading),
      availableOsuCompositionWidth(compositionAncestors),
    )
    const paneSpecs: PaneSpec[] = []
    renderChildren((kind, childStart, _width, childLeading) => {
      if (kind === 'pane') paneSpecs.push(parsePaneSpec(extractSourceTagSpec(source, childStart, childLeading)))
    })
    const slots = placePanes(spec, paneSpecs)
    const image = spec.mode === 'svg' || isInsideImage()
    const panes: string[] = []
    const loose: string[] = []
    let hasLooseContent = false
    renderChildren((kind, childStart, width, _childLeading, render) => {
      const paneInImage = image && kind === 'pane'
      if (paneInImage) compositionAncestors.push(paneAncestorOf(slots[panes.length].width, paneSpecs[panes.length].frame))
      render()
      if (paneInImage) compositionAncestors.pop()
      const html = out.splice(bodyStart).join('')
      if (kind === 'pane') {
        panes.push(html)
      } else {
        loose.push(html)
        hasLooseContent ||= source.slice(childStart, childStart + width).trim() !== ''
      }
    })
    if (panes.length === 0) {
      out.push(loose.join(''))
      return
    }
    const tracks = slots.map(({ width }) => `minmax(0,${Math.min(100, (width / spec.width) * 100).toFixed(6)}%)`).join(' ')
    const gap = `${((spec.gap / spec.width) * 100).toFixed(6)}%`
    out.push(`<div class="bbcode-composition-grid" style="display:grid;align-items:${image ? 'stretch' : 'start'};grid-template-columns:${tracks};column-gap:${gap}${image ? `;--pane-valign:${PANE_VALIGN_CSS[spec.valign]}${spec.height > 0 ? `;min-height:${spec.height}px` : ''}` : ''}">`)
    out.push(...panes)
    out.push('</div>')
    // The compiler also places loose content after the columns. Keep formatting
    // breaks available to the preview's source mapping without creating grid cells.
    if (loose.length > 0) {
      out.push(hasLooseContent ? loose.join('') : `<div hidden>${loose.join('')}</div>`)
    }
  }

  /**
   * A node rendered on its own is drawn as it is inside the document: a pane
   * keeps its box and a composition its room, or a live patch would change them.
   */
  const enterCompositionContext = (target: OccurrenceId, at: Utf16Offset): void => {
    const chain = findVNextAncestorChain(snapshot, at)
    const specOf = (node: VNextNodeView) => extractSourceTagSpec(source, node.utf16Start, node.leading)
    for (let i = 0; i < chain.length && chain[i].occurrenceId !== target; i++) {
      const node = chain[i]
      const ancestor = compositionAncestorOf(node.kindName, node.utf16Start, node.leading)
      if (ancestor !== null) compositionAncestors.push(ancestor)
      const pane = chain[i + 1]
      if (node.kindName !== 'composition' || pane?.kindName !== 'pane') continue
      const spec = parseCompositionSpec(specOf(node), availableOsuCompositionWidth(compositionAncestors))
      if (spec.mode !== 'svg' && !isInsideImage()) continue
      const panes = node.children().filter((child) => child.kindName === 'pane')
      const paneSpecs = panes.map((child) => parsePaneSpec(specOf(child)))
      const index = panes.findIndex((child) => child.occurrenceId === pane.occurrenceId)
      if (index >= 0) compositionAncestors.push(paneAncestorOf(placePanes(spec, paneSpecs)[index].width, paneSpecs[index].frame))
    }
  }

  const openAndClose = (
    kind: string,
    occId: OccurrenceId,
    start: Utf16Offset,
    leading: Utf16Length,
    storedAttr: string | undefined,
    titleSubtree: VNextSyntaxSnapshot | undefined,
    hasMediaChild = false,
    innerFallbackText?: string,
  ): [string, string] => {
    const idAttr = nodeAndOccAttr(occId)
    const inlineIdAttr = inlineNodeAttr(occId)
    switch (kind) {
      case 'bold': return [`<strong${inlineIdAttr}>`, '</strong>']
      case 'italic': return [`<em${inlineIdAttr}>`, '</em>']
      case 'underline': return [`<u${inlineIdAttr}>`, '</u>']
      case 'strikethrough': return [`<s${inlineIdAttr}>`, '</s>']
      case 'spoiler': return [`<span class="spoiler"${inlineIdAttr}>`, '</span>']
      case 'inline_code': return [`<code class="inline"${inlineIdAttr}>`, '</code>']
      case 'code':
        return [`<pre class="${isLyne ? 'lyne-code' : 'bbcode-code'}"${idAttr}><code>`, '</code></pre>']
      case 'quote': {
        if (isOsu) {
          const raw = unquoteAttribute(stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading)))
          const header = raw ? `<div style="margin-bottom:8px"><strong>${escapeHtml(raw)} wrote:</strong></div>` : ''
          return [`<blockquote${idAttr}>${header}`, '</blockquote>']
        }
        return [`<blockquote class="lyne-quote"${idAttr}>`, '</blockquote>']
      }
      case 'notice':
        return isOsu
          ? [`<div${idAttr} class="well">`, '</div>']
          : [`<div class="lyne-notice notice"${idAttr}>`, '</div>']
      // `data-text-align` repeats the style for lyne.css: a `:has()` that reads
      // `style` makes Chrome restyle the page on every inline style write.
      case 'center': return [isOsu ? `<div class="bbcode__align-centre"${idAttr}>` : `<div style="text-align:center;" data-text-align="center"${idAttr}>`, '</div>']
      case 'left': return [isOsu ? `<div class="bbcode__align-left"${idAttr}>` : `<div style="text-align:left;" data-text-align="left"${idAttr}>`, '</div>']
      case 'right': return [isOsu ? `<div class="bbcode__align-right"${idAttr}>` : `<div style="text-align:right;" data-text-align="right"${idAttr}>`, '</div>']
      case 'heading': {
        if (isOsu) {
          const rawWithEq = (storedAttr ?? extractSourceAttrText(source, start, leading)) ?? ''
          const bareAttr = rawWithEq.startsWith('=') && rawWithEq.length > 1 ? '' : ' data-bare-level="1"'
          return [`<h2${idAttr}${bareAttr}>`, '</h2>']
        }
        return [`<h2 class="lyne-heading"${idAttr}>`, '</h2>']
      }
      case 'list': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const tag = raw.length > 0 ? 'ol' : 'ul'
        return isOsu
          ? [`<${tag}${idAttr}>`, `</${tag}>`]
          : [`<${tag} class="bbcode-list"${idAttr}>`, `</${tag}>`]
      }
      case 'list_item': return [`<li${inlineIdAttr}>`, '</li>']
      case 'imagemap': return [`<div class="bbcode-imagemap"${idAttr}>`, '</div>']
      case 'paragraph': return [`<span class="bb-paragraph"${idAttr}>`, '</span>']
      case 'color': {
        const raw = unquoteAttribute(readAttrValue(source, start, leading, storedAttr))
        const resolved = tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw
        const safe = sanitizeColor(resolved)
        return safe ? [`<span${inlineIdAttr} style="color:${safe};">`, '</span>'] : [`<span${inlineIdAttr}>`, '</span>']
      }
      case 'font_size': {
        const raw = unquoteAttribute(readAttrValue(source, start, leading, storedAttr))
        const resolved = tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw
        const clamped = isLyne ? resolved : clampFontSizeForRender(resolved, 'osu')
        const safe = sanitizeFontSize(clamped)
        return safe ? [`<span${inlineIdAttr} style="font-size:${safe}%;">`, '</span>'] : [`<span${inlineIdAttr}>`, '</span>']
      }
      case 'url': {
        const raw = readAttrValue(source, start, leading, storedAttr)
        const candidate = raw || (innerFallbackText?.trim() ?? '')
        const safe = safeHref(candidate)
        const href = isOsu && safe ? osuPurifiedHref(candidate.trim()) : safe
        const imgCls = hasMediaChild ? ' class="bb-link-img"' : ''
        return href
          ? [`<a${inlineIdAttr}${imgCls} href="${isOsu ? escapeHtml(href) : href}" target="_blank" rel="noopener">`, '</a>']
          : [`<span${inlineIdAttr} class="bbcode-url">`, '</span>']
      }
      case 'email': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        return raw ? [`<a${inlineIdAttr} href="mailto:${escapeHtml(raw)}">`, '</a>'] : [`<span${inlineIdAttr}>`, '</span>']
      }
      case 'profile': {
        const val = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const innerText = innerFallbackText ?? ''
        const entity = ` data-entity="profile"${val ? ` data-entity-value="${escapeHtml(val)}"` : ''}`
        if (isOsu) {
          const key = val || `@${innerText}`
          const href = osuPurifiedHref(`https://osu.ppy.sh/users/${encodeURIComponent(key)}`)
          return [
            `<a${inlineIdAttr}${entity} class="user-name js-usercard" data-user-id="${escapeHtml(key)}"${href ? ` href="${href}"` : ''}>`,
            '</a>',
          ]
        }
        const url = `/u/${encodeURIComponent(val || innerText)}`
        return [`<strong${entity}><a${inlineIdAttr} href="${url}" target="_blank" rel="noopener">`, '</a></strong>']
      }
      case 'box':
      case 'boxw':
      case 'spoilerbox': {
        // Populate OsuSemanticOverlay title claims purely on entry to this box
        let claimedTitleClosers: string[] | null = null
        if (options.revision && options.dedicatedQueries && options.revision.dialectConfig.pairing === 'osu') {
          const claims = options.dedicatedQueries.computeBoxTitleClaims(options.revision, occId)
          if (claims.size > 0) {
            claimedTitleClosers = []
            for (const [claimedOcc, tagSpelling] of claims) {
              activeClaimedTags.set(claimedOcc, tagSpelling)
              claimedTitleClosers.push(tagSpelling)
            }
          }
        }
        const rawAttr = readAttrValue(source, start, leading, storedAttr)
        const hasExplicitEq = storedAttr !== undefined
          ? storedAttr.startsWith('=')
          : (rawAttr.length > 0 || (leading >= 5 && source.reader.charCodeAt(start + leading - 2) === 61 /* = */))
        const defaultLabel = isOsu ? 'SPOILER' : 'Spoiler'
        let displayTitle = hasExplicitEq ? (isOsu ? rawAttr : unquoteAttribute(rawAttr)) : (rawAttr || defaultLabel)
        let boxAccentColor: string | null = null
        let titleAttrForSubtree = rawAttr
        if (readsBoxAccent && hasExplicitEq) {
          const accented = splitBoxAccent(displayTitle, tokenResolver)
          if (accented) {
            boxAccentColor = accented.color
            displayTitle = accented.title
            if (titleSubtree) titleAttrForSubtree = splitBoxAccent(rawAttr, tokenResolver)?.title ?? rawAttr
          }
        }
        const bareTitleAttr = rawAttr === '' ? ' data-bare-title="1"' : ''
        const paintPlainTitle = (text: string): string => {
          if (hasActivePaint()) {
            return paintActiveChannels(text) ?? escapeHtml(text)
          }
          return escapeHtml(text)
        }
        const synthesizedTitleAttr =
          isOsu && claimedTitleClosers && claimedTitleClosers.length > 0
            ? titleAttrForSubtree + claimedTitleClosers.map((t) => `[/${t}]`).join('')
            : titleAttrForSubtree
        const effectiveTitleSubtree =
          synthesizedTitleAttr !== titleAttrForSubtree
            ? createDocumentRevision(synthesizedTitleAttr, options.revision?.dialectConfig).syntax
            : titleSubtree && titleAttrForSubtree === rawAttr
              ? titleSubtree
              : titleSubtree && titleAttrForSubtree.length > 0
                ? createDocumentRevision(titleAttrForSubtree, options.revision?.dialectConfig).syntax
                : undefined
        const rawTitleHtml = effectiveTitleSubtree
          ? renderVNextDocumentHtml(effectiveTitleSubtree, {
              utf16Length: synthesizedTitleAttr.length,
              reader: synthesizedTitleAttr,
              slice: (s, e) => synthesizedTitleAttr.slice(s, e),
              checksumUtf16: () => 0,
            }, { ...options, emitOccurrenceIds: false, emitNodeIds: false, revision: undefined, dedicatedQueries: undefined, windowRange: undefined, onlyOccurrenceId: undefined })
          : folioMode
            ? `<span ${TEXT_LEAF_ATTR}="${TITLE_LEAF_PREFIX}${occId}">${paintPlainTitle(displayTitle)}</span>`
            : paintPlainTitle(displayTitle)
        const titleHtml = options.boxTitleLineBreaks === false
          ? (rawTitleHtml.indexOf('<br') !== -1 ? rawTitleHtml.replace(/<br\s*\/?>/g, '\n') : rawTitleHtml)
          : (rawTitleHtml.indexOf('\n') !== -1 || rawTitleHtml.indexOf('\r') !== -1 ? rawTitleHtml.replace(/\r\n?|\n/g, '<br>') : rawTitleHtml)
        const bodyNodeAttr = options.emitNodeIds === true && !folioMode ? ` data-node-id="${occId}:body"` : ''
        if (isOsu) {
          const paintedTitle = boxAccentColor ? `<span style="color:${boxAccentColor};">${titleHtml}</span>` : titleHtml
          const blockTitleAttr = hasTopLevelDiv(titleHtml) ? ' data-block-title="1"' : ''
          return [
            `<div${idAttr} class="js-spoilerbox bbcode-spoilerbox"${bareTitleAttr}><a class="js-spoilerbox__link bbcode-spoilerbox__link" href="#"${blockTitleAttr}><span class="bbcode-spoilerbox__link-icon"></span><span class="bbcode-spoilerbox__link-text">${paintedTitle}</span></a><div${bodyNodeAttr} class="js-spoilerbox__body bbcode-spoilerbox__body">`,
            '</div></div>',
          ]
        }
        const lyneStyle = boxAccentColor
          ? ` style="--box-accent:${boxAccentColor};--box-border:initial;--box-bg:initial;"`
          : ''
        return [
          `<details class="lyne-box"${idAttr}${lyneStyle}><summary>${titleHtml}</summary><div${bodyNodeAttr} class="lyne-box__body">`,
          '</div></details>',
        ]
      }
      case 'composition': {
        const spec = parseCompositionSpec(
          extractSourceTagSpec(source, start, leading),
          availableOsuCompositionWidth(compositionAncestors),
        )
        // Published as an image, it goes inside a [centre].
        const centred = spec.mode === 'svg' ? ';margin-inline:auto' : ''
        const placed = isInsideImage() ? `${spec.top > 0 ? `;margin-top:${spec.top}px` : ''}${spec.grow !== 1 ? `;flex-grow:${spec.grow}` : ''}` : ''
        return [`<div class="bbcode-composition" data-mode="${spec.mode}" data-width="${spec.width}" style="width:${spec.width}px;max-width:100%${centred}${placed}"${idAttr}>`, '</div>']
      }
      case 'svg': {
        const width = parseSvgWidth(extractSourceTagSpec(source, start, leading), availableOsuCompositionWidth(compositionAncestors))
        return [`<div class="bbcode-svg" data-width="${width}" style="width:${width}px;max-width:100%;margin-inline:auto"${idAttr}>`, '</div>']
      }
      case 'pane': {
        const { align, frame, fill } = parsePaneSpec(extractSourceTagSpec(source, start, leading))
        const textAlign = align === 'centre' ? 'center' : align
        // As text osu! has no boxes, so the preview draws them only where they are published.
        const image = isInsideImage()
        const roundsMedia = image && frame.radius > 0 && !frame.bg && !frame.border
        return [`<div class="bbcode-pane"${roundsMedia ? ' data-round-media' : ''}${image && frame.bg ? ' data-ground' : ''}${image && fill ? ' data-fill' : ''} data-align="${align}" style="text-align:${textAlign};overflow-wrap:anywhere${image ? paneFrameCss(frame, tokenResolver ?? undefined) : ''}" data-text-align="${textAlign}"${idAttr}>`, '</div>']
      }
      case 'font': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const resolved = tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw
        const safe = sanitizeFontFamily(resolved)
        return safe ? [`<span${inlineIdAttr} style="font-family:${escapeHtml(safe)}">`, '</span>'] : [`<span${inlineIdAttr}>`, '</span>']
      }
      case 'effect': {
        const openTag = source.slice(start, start + leading)
        const tagMatch = /^\[([a-z0-9_-]+)/i.exec(openTag)
        const tagName = tagMatch ? tagMatch[1].toLowerCase() : 'effect'
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        if (tagName !== 'effect') {
          if (tagName === 'glow') {
            const resolved = tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw
            const c = sanitizeColor(resolved) || '#ffffff'
            return [`<span class="bb-glow" style="text-shadow:0 0 4px ${c}">`, '</span>']
          }
          return [`<span class="bb-${escapeHtml(tagName)}">`, '</span>']
        }
        const [variantRaw, param] = raw.split(':')
        const variant = (variantRaw ?? '').toLowerCase()
        const vocab = attributeVocabularyFor('effect')
        const isKnown = vocab ? vocab.values.includes(variant) && variant !== vocab.fallback : false
        if (!isKnown) return ['<span class="bb-effect">', '</span>']
        if (variant === 'glow') {
          const c = param ? sanitizeColor(tokenResolver ? (resolveTokenValue(param, tokenResolver) ?? param) : param) : '#ffffff'
          return [`<span class="bb-glow" style="text-shadow:0 0 4px ${c || '#ffffff'}">`, '</span>']
        }
        return [`<span class="bb-${escapeHtml(variant)}">`, '</span>']
      }
      case 'glow': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const resolved = tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw
        const c = sanitizeColor(resolved) || '#ffffff'
        return [`<span class="bb-glow" style="text-shadow:0 0 4px ${c}">`, '</span>']
      }
      case 'shimmer':
      case 'neon':
      case 'fire':
      case 'ice':
      case 'shadow':
      case 'outline': {
        return [`<span class="bb-${kind}">`, '</span>']
      }
      case 'anim': {
        const openTag = source.slice(start, start + leading)
        const tagMatch = /^\[([a-z0-9_-]+)/i.exec(openTag)
        const tagName = tagMatch ? tagMatch[1].toLowerCase() : 'anim'
        if (tagName !== 'anim') {
          return [`<span class="bb-${escapeHtml(tagName)}">`, '</span>']
        }
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading)).toLowerCase()
        const variant = raw.split(':')[0]
        const vocab = attributeVocabularyFor('anim')
        const isKnown = vocab ? vocab.values.includes(variant) && variant !== vocab.fallback : false
        return isKnown ? [`<span class="bb-${escapeHtml(variant)}">`, '</span>'] : ['<span class="bb-anim">', '</span>']
      }
      case 'wave':
      case 'glitch':
      case 'typewriter':
      case 'pulse':
      case 'bounce':
      case 'shake':
      case 'sparkle':
      case 'levitate': {
        return [`<span class="bb-${kind}">`, '</span>']
      }
      case 'container': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const [variantRaw, accentRaw] = raw.split(':')
        const variant = (variantRaw ?? '').trim().toLowerCase()
        const vocab = attributeVocabularyFor('container')
        const isKnown = vocab ? vocab.values.includes(variant) && variant !== vocab.fallback : false
        if (!isKnown) return [`<div class="bb-container"${idAttr}>`, '</div>']
        const accent = accentRaw ? sanitizeColor(tokenResolver ? (resolveTokenValue(accentRaw, tokenResolver) ?? accentRaw) : accentRaw) : null
        const styleAttr = accent ? ` style="--neon-color:${accent};"` : ''
        const cls = variant === 'card' || variant === 'neon-box' || variant === 'neonbox' || variant === 'glass'
          ? `bb-cut-panel bb-${variant === 'neonbox' ? 'neon-box' : variant}`
          : `bb-container bb-${escapeHtml(variant)}`
        return [`<div class="${cls}"${styleAttr}${idAttr}>`, '</div>']
      }
      case 'neon_box':
      case 'neon-box': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const accent = raw ? sanitizeColor(tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw) : null
        const styleAttr = accent ? ` style="--neon-color:${accent};"` : ''
        return [`<div class="bb-cut-panel bb-neon-box"${styleAttr}${idAttr}>`, '</div>']
      }
      case 'style':
      case 'style_tag':
      case 'custom_style': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading)).replace(/^["']|["']$/g, '')
        const safeParts: string[] = []
        for (const decl of raw.split(';')) {
          const idx = decl.indexOf(':')
          if (idx <= 0) continue
          const prop = decl.slice(0, idx).trim().toLowerCase()
          const val = decl.slice(idx + 1).trim()
          if (!STYLE_ALLOWED_PROPS.has(prop) || /expression\s*\(|javascript:|url\s*\(/i.test(val)) continue
          safeParts.push(`${prop}:${val}`)
        }
        const textAlign = safeParts.map((part) => /^text-align:(center|left|right)/.exec(part)?.[1]).filter(Boolean).pop()
        return safeParts.length > 0
          ? [`<span style="${escapeHtml(safeParts.join(';'))}"${textAlign ? ` data-text-align="${textAlign}"` : ''}>`, '</span>']
          : ['<span>', '</span>']
      }
      case 'wnotice': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const color = raw ? sanitizeColor(tokenResolver ? (resolveTokenValue(raw, tokenResolver) ?? raw) : raw) : null
        const styleAttr = color ? ` style="border-left-color:${color};"` : ''
        return [`<div class="bb-wnotice"${styleAttr}${idAttr}><span class="bb-wnotice-icon">⚠</span>`, '</div>']
      }
      case 'tables': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading)).toLowerCase()
        const vocab = attributeVocabularyFor('tables')
        const mods = raw.split(',').map((m) => m.trim()).filter((m) => m && vocab?.values.includes(m) && m !== vocab.fallback)
        const cls = mods.length > 0
          ? `bb-table ${mods.map((m) => `bb-table-${escapeHtml(m)}`).join(' ')}`
          : 'bb-table'
        return [`<table class="${cls}"${idAttr}><tbody>`, '</tbody></table>']
      }
      case 'row': return ['<tr class="bb-tr">', '</tr>']
      case 'th': return ['<th class="bb-th">', '</th>']
      case 'col': return ['<td class="bb-td">', '</td>']
      case 'columns': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const [countRaw, accentRaw] = raw.split(':')
        const cols = Math.max(1, Math.min(6, parseInt(countRaw || '2', 10) || 2))
        const accent = accentRaw ? sanitizeColor(tokenResolver ? (resolveTokenValue(accentRaw, tokenResolver) ?? accentRaw) : accentRaw) : null
        return accent
          ? [`<div class="bb-columns bb-columns-surface" data-columns="${cols}" style="column-count:${cols};--columns-accent:${accent};"${idAttr}>`, '</div>']
          : [`<div class="bb-columns" data-columns="${cols}" style="column-count:${cols};"${idAttr}>`, '</div>']
      }
      case 'gallery': return [`<div class="bb-gallery"${idAttr}>`, '</div>']
      case 'scroll': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading))
        const h = Math.max(40, Math.min(2000, parseInt(raw || '200', 10) || 200))
        return [`<div class="bb-scroll" style="max-height:${h}px;"${idAttr}>`, '</div>']
      }
      case 'separator': {
        const raw = stripAttrEq(storedAttr ?? extractSourceAttrText(source, start, leading)).toLowerCase()
        const vocab = attributeVocabularyFor('separator')
        const isKnown = vocab ? vocab.values.includes(raw) && raw !== vocab.fallback : false
        if (raw === 'stars') return [`<div class="bb-separator bb-separator-stars"${idAttr}>✦ ✦ ✦</div>`, '']
        if (raw === 'dots') return [`<div class="bb-separator bb-separator-dots"${idAttr}>• • •</div>`, '']
        return isKnown
          ? [`<hr class="bb-separator bb-separator-${escapeHtml(raw)}"${idAttr} />`, '']
          : [`<hr class="bb-separator"${idAttr} />`, '']
      }
      case 'hr': return [`<hr class="bb-hr"${idAttr} />`, '']
      default:
        return ['', '']
    }
  }

  const renderChunk = (chunk: VNextSyntaxChunk, baseOff: Utf16Offset, singleSlot?: number) => {
    const win = options.windowRange
    const chunkInsideWindow =
      singleSlot === undefined &&
      (!win || (baseOff > win.start && baseOff + chunk.utf16Width < win.end))
    const cacheEligible =
      singleSlot === undefined &&
      canUseChunkCacheBase &&
      (!tokenResolver || (chunk.flagsMask & VNEXT_FLAG_HAS_DOLLAR) === 0) &&
      (!options.mediaProxy || (chunk.extFlagsMask & MEDIA_PROXY_EXT_MASK) === 0) &&
      chunkInsideWindow &&
      suppressAutolinkDepth === 0 &&
      !hasActivePaint() &&
      !mixesWithOuter(chunk.extFlagsMask) &&
      activeClaimedTags.size === 0 &&
      (!hasOsuTitleClaims || (chunk.extFlagsMask & VNEXT_EXT_HAS_RICH_TITLE) === 0)
    let stateKey = -1
    let chunkStartIdx = -1
    let prevMinMutated = Infinity
    const ytBefore = youtubeEmbeds
    const imDepthBefore = imOpenings.length
    const imClosedBefore = imClosed
    const imCutBefore = imBlockCutCount
    if (cacheEligible) {
      const eatIn = carry.budget === Infinity ? 3 : (carry.budget > 2 ? 2 : carry.budget)
      stateKey = baseRenderKey | (eatIn << 6) | (carry.crossed ? 256 : 0) | (carry.lineOpen ? 512 : 0)
      const hit = getCachedChunkHtml(chunk)
      if (hit !== undefined && hit.key === stateKey && (hit.pureInline || imDepthBefore === 0)) {
        if (hit.html) out.push(hit.html)
        if (hit.trailingBreak) out.push(hit.trailingBreak)
        carry.budget = hit.eatOut
        carry.crossed = hit.crossedOut
        carry.lineOpen = hit.lineOpenOut
        return
      }
      chunkStartIdx = out.length
      prevMinMutated = minMutatedOutIdx
      minMutatedOutIdx = chunkStartIdx
    }

    const cols = readChunkColumnsInternal(chunk)
    const {
      kindIds: cKinds,
      subtreeSize: cSub,
      startDelta: cStart,
      width: cWidth,
      leading: cLead,
      trailing: cTrail,
      rootSlots: cRoots,
      attrTexts: cAttr,
      syntheticTexts: cSyn,
      titleSubtrees: cTitle,
    } = cols

    /** The prose an effect's body reads as: its text and newline leaves, tags left out. */
    const effectPlainText = (slot: number): string => {
      let text = ''
      const visitSlot = (idx: number) => {
        const size = cSub[idx]
        if (size === 1) {
          const kind = kinds[cKinds[idx]]
          if (kind !== 'text' && kind !== 'spacing' && kind !== 'empty_line') return
          const at = baseOff + cStart[idx]
          text += cSyn?.get(idx) ?? source.slice(at, at + cWidth[idx])
          return
        }
        for (let child = idx + 1; child < idx + size; child += cSub[child]) visitSlot(child)
      }
      for (let child = slot + 1; child < slot + cSub[slot]; child += cSub[child]) visitSlot(child)
      return text
    }
    const emit = (slot: number) => {
      const kid = cKinds[slot]
      const k = kinds[kid]
      const sz = cSub[slot]
      const s = baseOff + cStart[slot]
      const w = cWidth[slot]
      const l = cLead[slot]
      const t = cTrail[slot]
      const occId = chunk.occurrenceId(slot)

      // Custom plugin tag handler
      const pluginDef = plugins?.getByKind(k)
      if (pluginDef) {
        const childParts: string[] = []
        let child = slot + 1
        const end = slot + sz
        const savedLen = out.length
        while (child < end) { emit(child); child += chunk.subtreeSize(child) }
        while (out.length > savedLen) childParts.unshift(out.pop()!)
        out.push(pluginDef.render({
          occurrenceId: occId,
          kindName: k,
          utf16Start: s,
          utf16End: s + w,
          attrText: chunk.attrText(slot) ?? extractSourceAttrText(source, s, l),
          innerText: source.slice(s + l, s + w - t),
          childrenHtml: childParts.join(''),
        }))
        leaveNode(kid, k)
        return
      }

      // EffectMath tags
      if (EFFECT_KINDS.has(k)) {
        const attrRaw = stripAttrEq(chunk.attrText(slot) ?? extractSourceAttrText(source, s, l))
        const inner = source.slice(s + l, s + w - t)
        const end = slot + sz
        let nested = false
        for (let child = slot + 1; child < end; child += chunk.subtreeSize(child)) {
          if (chunk.subtreeSize(child) > 1) { nested = true; break }
        }
        const isSize = isSizeEffectKind(k)
        const otherChannelActive = isSize ? activeColorPaint !== null : activeSizePaint !== null
        const useChildPaint = nested || otherChannelActive || (folioMode && sz > 2)
        const plain = useChildPaint ? effectPlainText(slot) : inner
        const under = isSize ? undefined : colorUnder(plain)
        const paint = useChildPaint ? createEffectPaint(plain, evaluateEffect(plain, k as EffectKind, parseEffectParams(attrRaw), undefined, under)) : null
        // An outer same-channel effect still counts these characters so its ramp carries on after them.
        if (isSize) {
          if (activeSizePaint) skipEffectPaint(activeSizePaint, plain)
        } else {
          if (activeColorPaint) skipEffectPaint(activeColorPaint, plain)
        }
        if (!paint) {
          // The fast path paints the string directly without visiting its child.
          // Retain that child's identity so Folio can select the painted text.
          const leafId = folioMode && sz === 2 && kinds[chunk.kindId(slot + 1)] === 'text'
            ? chunk.occurrenceId(slot + 1)
            : undefined
          out.push(renderEffect(k, attrRaw, inner, occId, leafId, plain === inner ? under : undefined))
          leaveNode(kid, k)
          return
        }
        const outerPaint = isSize ? activeSizePaint : activeColorPaint
        const outerMute = colorMuteDepth
        if (isSize) {
          activeSizePaint = paint
        } else {
          activeColorPaint = paint
          colorMuteDepth = 0
        }
        out.push(`<span${inlineNodeAttr(occId)} class="bb-effect-${k} bbcode-effect bbcode-effect--${k}">`)
        for (let child = slot + 1; child < end; child += chunk.subtreeSize(child)) emit(child)
        out.push('</span>')
        if (isSize) {
          activeSizePaint = outerPaint
        } else {
          activeColorPaint = outerPaint
          colorMuteDepth = outerMute
        }
        leaveNode(kid, k)
        return
      }

      if (k === 'divider') {
        const label = stripAttrEq(chunk.attrText(slot) ?? extractSourceAttrText(source, s, l || w))
        out.push(dividerHTML(nodeAndOccAttr(occId), label, escapeHtml))
        leaveNode(kid, k)
        return
      }

      // osu! Card tags
      if (k === 'profilecard' || k === 'beatmap' || k === 'progress' || k === 'score') {
        const openDelim = l > 0 ? source.slice(s, s + l) : ''
        const spaceIdx = openDelim.search(/\s/)
        const openKv = spaceIdx > 0 && openDelim.endsWith(']') ? openDelim.slice(spaceIdx, -1) : ''
        const attr = stripAttrEq(chunk.attrText(slot) ?? extractSourceAttrText(source, s, l))
        const attrRaw = k === 'progress' && /^\[progress=/i.test(openDelim) ? attr : openKv || attr
        const inner = source.slice(s + l, s + w - t)
        out.push(renderCard(k, attrRaw, inner, nodeAndOccAttr(occId)))
        leaveNode(kid, k)
        return
      }

      // Entity link resolver (profile / guild / map)
      if (ENTITY_KINDS.has(k) && options.entityLinkResolver) {
        const rawVal = stripAttrEq(chunk.attrText(slot) ?? extractSourceAttrText(source, s, l)) || source.slice(s + l, s + w - t).trim()
        const resolved = options.entityLinkResolver(k, rawVal)
        if (resolved) {
          out.push(`<a${inlineNodeAttr(occId)} class="bbcode-entity bbcode-entity--${k}" href="${escapeHtml(resolved.href)}">${escapeHtml(source.slice(s + l, s + w - t) || rawVal)}</a>`)
          leaveNode(kid, k)
          return
        }
      }

      // Video / YouTube embed tag
      if (k === 'video') {
        leaveNode(kid, k)
        const idPart = nodeAndOccAttr(occId)
        const rawAttr = stripAttrEq(chunk.attrText(slot) ?? extractSourceAttrText(source, s, l))
        let id = rawAttr || source.slice(s + l, s + w - t).trim()
        if (!id) {
          out.push(`<div class="media-error" data-bb-empty="youtube">[youtube] missing video ID</div>`)
          return
        }
        const ytMatch = /(?:youtu\.be\/|v=|\/embed\/|\/shorts\/)([\w-]{11})/.exec(id)
        if (ytMatch) id = ytMatch[1]
        if (isOsu) {
          youtubeEmbeds += 1
          if (youtubeEmbeds >= 10) {
            const href = osuPurifiedHref(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}`)
            out.push(`<a${idPart}${href ? ` href="${href}"` : ''} rel="nofollow">See in YouTube (${escapeHtml(id)})</a>`)
            return
          }
        }
        const cls = isOsu ? 'u-embed-wide u-embed-wide--bbcode' : 'bb-youtube'
        const rel = isOsu ? '?rel=0' : ''
        out.push(`<iframe${idPart} class="${cls}" data-youtube="${escapeHtml(id)}" src="https://www.youtube.com/embed/${escapeHtml(id)}${rel}" frameborder="0" allowfullscreen></iframe>`)
        return
      }

      // Audio player widget (global 20% default volume + Lyne theme support)
      if (k === 'audio') {
        leaveNode(kid, k)
        const inner = source.slice(s + l, s + w - t).trim()
        const proxied = options.mediaProxy ? options.mediaProxy(inner) : inner
        const href = isOsu ? (() => { const p = osuPurifiedHref(proxied); return p ? escapeHtml(p) : null })() : safeHref(proxied)
        if (href) {
          const idPart = inlineNodeAttr(occId)
          out.push(
            isLyne
              ? `<div class="lx-audio lyne-audio-player" data-volume="0.2"${idPart}><audio controls preload="none" src="${href}"></audio></div>`
              : `<span class="bbcode-audio-player" style="display:inline-block" data-volume="0.2"${idPart}><audio controls preload="none" src="${href}"></audio></span>`,
          )
        }
        return
      }

      // Code block in Folio editable mode (or empty [code][/code]): single editable leaf with trimmed edges
      if (k === 'code' && (folioMode || sz === 1)) {
        const idPart = nodeAndOccAttr(occId)
        const cls = isLyne ? 'lyne-code' : 'bbcode-code'
        if (folioMode && sz === 2 && kinds[chunk.kindId(slot + 1)] === 'text') {
          const textOccId = chunk.occurrenceId(slot + 1)
          const raw = chunk.syntheticText(slot + 1) ?? source.slice(s + l, s + w - t)
          const { lead, trail } = editableCodeEdges(raw)
          const body = raw.slice(lead, raw.length - trail)
          const held = body === '' || body.endsWith('\n') ? '\u200B' : ''
          const html = escapeHtml(body).replace(/\r\n|\r|\n/g, '<br>') + held
          out.push(`<pre class="${cls}"${idPart}><code><span ${TEXT_LEAF_ATTR}="${CODE_LEAF_PREFIX}${textOccId}">${html}</span></code></pre>`)
        } else if (sz === 1) {
          out.push(`<pre class="${cls}"${idPart}><code></code></pre>`)
        } else {
          const raw = source.slice(s + l, s + w - t)
          const { lead, trail } = editableCodeEdges(raw)
          const body = raw.slice(lead, raw.length - trail)
          const held = body === '' || body.endsWith('\n') ? '\u200B' : ''
          const html = escapeHtml(body).replace(/\r\n|\r|\n/g, '<br>') + held
          out.push(`<pre class="${cls}"${idPart}><code><span ${TEXT_LEAF_ATTR}="${CODE_LEAF_PREFIX}${occId}">${html}</span></code></pre>`)
        }
        leaveNode(kid, k)
        return
      }

      // Imagemap tag (raw coordinate lines, handle before generic child loop!)
      if (k === 'imagemap') {
        const html = renderMap(s + l, s + w - t, occId)
        if (isOsu && imOpenings.length > 0) {
          const tail = imEnterBlock()
          out.push(html)
          if (tail) out.push(tail)
        } else {
          out.push(html)
        }
        leaveNode(kid, k)
        return
      }

      // Image tag (may have 1 text child, so handle before sz === 1!)
      if (k === 'image') {
        leaveNode(kid, k)
        const idPart = inlineNodeAttr(occId)
        const rawAttr = stripAttrEq(chunk.attrText(slot) ?? extractSourceAttrText(source, s, l))
        const inner = source.slice(s + l, s + w - t).trim()
        if (!inner) {
          if (isOsu) out.push(`<img${idPart} class="bb-img" src="" alt="">`)
          return
        }
        const proxied = options.mediaProxy ? options.mediaProxy(inner) : inner
        const isSafeLocalBlob =
          options.allowBlobImages === true &&
          /^blob:(?:https?:\/\/[^\s"'<>]+|null\/[^\s"'<>]+|[a-zA-Z0-9._-]+)$/.test(proxied)
        const purifiedOsu = isOsu ? osuPurifiedHref(proxied) : null
        const href = isSafeLocalBlob
          ? escapeHtml(proxied)
          : isOsu
            ? (purifiedOsu !== null ? escapeHtml(purifiedOsu) : null)
            : safeHref(proxied)
        if (href) {
          const imgAttr = parseImgAttr(rawAttr || null)
          const styles: string[] = []
          if (imgAttr.w) styles.push(`width:${imgAttr.w}px`)
          if (imgAttr.h) styles.push(`height:${imgAttr.h}px`)
          if (imgAttr.round) {
            styles.push('border-radius:50%', 'object-fit:cover')
            if (!imgAttr.w) styles.push('width:120px')
            if (!imgAttr.h) styles.push('height:120px')
          }
          if (imgAttr.shadow) styles.push('box-shadow:0 0 15px rgba(0,0,0,0.5)')
          if (imgAttr.float) styles.push('float:left', 'margin:0 8px 8px 0')
          if (styles.length === 0) {
            styles.push('max-width:100%', 'height:auto', 'display:inline-block')
          }
          const cls = imgAttr.round ? '' : ' class="bb-img"'
          const attr = rawAttr ? ` data-img-attr="${escapeHtml(rawAttr)}"` : ''
          out.push(`<img${idPart}${cls}${attr} src="${href}" alt="" style="${styles.join(';')};">`)
        }
        return
      }

      // A childless box still has a title and needs the normal block wrapper.
      if (sz === 1 && k !== 'box' && k !== 'boxw' && k !== 'spoilerbox' && k !== 'pane' && k !== 'composition') {
        if (k === 'text') {
          leaveLeaf(k, s, w)
          // OsuTitleClaims overlay: in real osu! (BBCodeForDB -> BBCodeFromDB -> HTMLPurifier),
          // inline formatting tags opened in `[box=...]` and closed in the box body are closed
          // inside the title span and the stray closer in the body is consumed cleanly.
          const claimedSpelling = activeClaimedTags.get(occId)
          if (claimedSpelling !== undefined) {
            return
          }
          const raw = chunk.syntheticText(slot) ?? source.slice(s, s + w)
          let rendered: string | null = null
          if (hasActivePaint()) {
            rendered = paintActiveChannels(raw)
          }
          if (rendered === null) rendered = renderTextWithResolvers(raw)
          if (folioMode) {
            out.push(`<span class="bb-line" data-node-id="${occId}" data-bb-leaf="${occId}">${rendered}</span>`)
          } else {
            out.push(rendered)
          }
        } else if (k === 'spacing') {
          const idPart = nodeAndOccAttr(occId)
          if (passNewline(k, w)) {
            if (!isLyne || folioMode) out.push(`<span ${SWALLOWED_NEWLINE_ATTR} hidden${idPart}></span>`)
            return
          }
          out.push(`<br${idPart}>`)
        } else if (k === 'empty_line') {
          const idPart = nodeAndOccAttr(occId)
          const endsLine = carry.lineOpen
          if (passNewline(k, w)) {
            out.push(`<span ${SWALLOWED_NEWLINE_ATTR} hidden${idPart}></span>`)
            return
          }
          // The newline before it was swallowed by a closer that drew nothing,
          // so this one ends the line instead of adding a blank one.
          if (endsLine) {
            out.push(`<br${idPart}>`)
            return
          }
          out.push(`<div class="bb-empty-line"${idPart}><br></div>`)
        } else if (k === 'discarded_tag' || k === 'discarded_box_close') {
          if (swallowsBefore(k, s, w)) convertTrailingBreaksToSwallowed(0, false)
          leaveLeaf(k, s, w)
        } else if (k === 'list_item') {
          if (!isLyne) convertTrailingBreaksToSwallowed(0, false)
          leaveLeaf(k, s, w)
          out.push(emitNodeIds ? `<li data-node-id="${occId}"></li>` : '<li></li>')
        } else if (k === 'separator' || k === 'hr') {
          leaveLeaf(k, s, w)
          const [o] = openAndClose(k, occId, s, l || w, chunk.attrText(slot), undefined)
          if (o) out.push(o)
        }
        return
      }

      const kf = kid < BUILTIN_KIND_COUNT ? BUILTIN_KIND_FLAGS[kid] : 0
      if (k === 'list_item' && !isLyne) {
        convertTrailingBreaksToSwallowed(0, false)
      }
      enterNode(kid, k)
      const hasMedia = k === 'url' ? chunkSubtreeHasMedia(chunk, slot, sz, kinds) : false
      const storedAttr = cAttr?.get(slot)
      const innerFallback = (k === 'url' || k === 'profile') &&
        !(storedAttr && storedAttr.length > 1) &&
        !(l > 5 && source.reader.charCodeAt(s + (k === 'url' ? 4 : 8)) === 61)
        ? source.slice(s + l, s + w - t) : undefined
      const [o, cl] = openAndClose(k, occId, s, l, storedAttr, cTitle?.get(slot), hasMedia, innerFallback)

      const cutsOuterInline = isOsu && imOpenings.length > 0 && ((kf & KF_OSU_CUT_BLOCK) !== 0 || (kid >= BUILTIN_KIND_COUNT && OSU_CUT_BLOCK_KINDS.has(k)))
      const isReopenInline = isOsu && (kf & KF_OSU_REOPEN_INLINE) !== 0 && o.length > 0 && cl.length > 0
      const isNonReopenInline = isOsu && (kf & KF_OSU_NONREOPEN_INLINE) !== 0 && o.length > 0 && cl.length > 0

      let blockTail = ''
      let inlineDepth = -1
      if (cutsOuterInline) {
        blockTail = imEnterBlock()
        if (isNonReopenInline) inlineDepth = imEnterInline(o, cl, false)
      } else if (isReopenInline || isNonReopenInline) {
        inlineDepth = imEnterInline(o, cl, isReopenInline)
      }
      const openIdx = out.length
      if (o) out.push(o)

      const trimInner = isOsu && (kf & KF_INNER_EDGE_TRIM) !== 0
      const bodyStartIdx = out.length
      if (!isLyne || k === 'pane') {
        carry.open(kid < BUILTIN_KIND_COUNT
          ? (BUILTIN_AFTER_OPEN[kid] === 255 ? Infinity : BUILTIN_AFTER_OPEN[kid])
          : afterOpenBudget(k))
      }
      const suppressesAutolink = (kf & KF_AUTOLINK_SUPPRESS) !== 0
      if (suppressesAutolink) suppressAutolinkDepth++
      const mutesColor = activeColorPaint !== null && k === 'color'
      if (mutesColor) colorMuteDepth++
      if (k === 'color') solidColors.push(solidOf(s, l, storedAttr))
      const ancestor = compositionAncestorOf(k, s, l)
      if (ancestor !== null) compositionAncestors.push(ancestor)
      let child = slot + 1
      const end = slot + sz
      if (k === 'composition') {
        renderCompositionBody(s, l, (renderChild) => {
          for (let i = child; i < end; i += cSub[i]) {
            renderChild(kinds[cKinds[i]], baseOff + cStart[i], cWidth[i], cLead[i], () => emit(i))
          }
        })
      } else {
        while (child < end) {
          emit(child)
          child += cSub[child]
        }
      }
      if (ancestor !== null) compositionAncestors.pop()
      if (mutesColor) colorMuteDepth--
      if (k === 'color') solidColors.pop()
      if (suppressesAutolink) suppressAutolinkDepth--
      if ((!isLyne || k === 'pane') && (kf & KF_BEFORE_CLOSE) !== 0) {
        if (trimInner) stripLeadingSwallowed(bodyStartIdx)
        convertTrailingBreaksToSwallowed(bodyStartIdx, trimInner)
      } else if (trimInner) {
        stripLeadingSwallowed(bodyStartIdx)
      }

      const listClosedByTitle = isOsu && k === 'list' && o.length > 0 && rewriteOsuListPreamble(openIdx, bodyStartIdx)

      if (inlineDepth >= 0) {
        if (imExitInline(inlineDepth, isReopenInline && !cutsOuterInline)) out.push(cl)
      } else if (cl && !listClosedByTitle) {
        out.push(cl)
      }
      if (blockTail) out.push(blockTail)
      leaveNode(kid, k)
    }
    if (singleSlot !== undefined) {
      emit(singleSlot)
      return
    }
    for (let r = 0; r < chunk.rootCount; r++) {
      const slot = cRoots[r]
      if (win && !chunkInsideWindow) {
        const rs = baseOff + cStart[slot]
        const re = rs + cWidth[slot]
        if (rs >= win.end) {
          if (!readsAhead) break
          readAhead(kinds[cKinds[slot]], rs, cWidth[slot])
          continue
        }
        if (re <= win.start) continue
        if (r > 0 && rs <= win.start) {
          settleSkipped(r, (i, steps) => settleSlot(chunk, cRoots[i], baseOff, steps))
        }
      }
      emit(slot)
    }
    if (cacheEligible) {
      const mutatedBefore = minMutatedOutIdx < chunkStartIdx
      if (prevMinMutated < minMutatedOutIdx) minMutatedOutIdx = prevMinMutated
      const pureInline = imBlockCutCount === imCutBefore && imOpenings.length === imDepthBefore && imClosed === imClosedBefore
      if (
        !mutatedBefore &&
        (pureInline || imDepthBefore === 0) &&
        imOpenings.length === imDepthBefore &&
        suppressAutolinkDepth === 0 &&
        youtubeEmbeds === ytBefore &&
        activeClaimedTags.size === 0
      ) {
        let trailingBreak = ''
        if (out.length > chunkStartIdx) {
          const last = out[out.length - 1]
          if (last === '<br>' || (last.startsWith('<br ') && last.endsWith('>')) || last.startsWith('<div class="bb-empty-line"')) {
            trailingBreak = out.pop()!
          }
        }
        const html = out.length === chunkStartIdx
          ? ''
          : (out.length === chunkStartIdx + 1 ? out[chunkStartIdx] : out.slice(chunkStartIdx).join(''))
        out.length = chunkStartIdx
        if (html) out.push(html)
        if (trailingBreak) out.push(trailingBreak)
        setCachedChunkHtml(chunk, {
          key: stateKey,
          html,
          trailingBreak,
          pureInline,
          eatOut: carry.budget,
          crossedOut: carry.crossed,
          lineOpenOut: carry.lineOpen,
        })
      }
    }
  }

  const extractBranchPlainText = (
    branch: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk,
    baseOff: Utf16Offset,
  ): string => {
    const parts: string[] = []
    const walkPlain = (
      item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk,
      off: Utf16Offset,
    ): void => {
      if (item.kind === 'chunk') {
        const cols = readChunkColumnsInternal(item)
        const n = item.rowCount
        for (let i = 0; i < n; i++) {
          if (cols.subtreeSize[i] === 1) {
            const kind = kinds[cols.kindIds[i]]
            if (kind === 'text' || kind === 'spacing' || kind === 'empty_line') {
              const at = off + cols.startDelta[i]
              parts.push(cols.syntheticTexts?.get(i) ?? source.slice(at, at + cols.width[i]))
            }
          }
        }
        return
      }
      if (item.kind === 'container') {
        walkPlain(item.body, off + item.leading)
        return
      }
      let cur = off
      for (let i = 0; i < item.children.length; i++) {
        const c = item.children[i]
        walkPlain(c, cur)
        cur += c.utf16Width
      }
    }
    walkPlain(branch, baseOff)
    return parts.join('')
  }

  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
    if (item.kind === 'chunk') {
      renderChunk(item, baseOff)
    } else if (item.kind === 'container') {
      const k = kinds[item.kindId]
      const win = options.windowRange
      const containerInsideWindow = !win || (baseOff > win.start && baseOff + item.utf16Width < win.end)
      const containerCacheEligible =
        item !== snapshot.root &&
        options.onlyOccurrenceId === undefined &&
        canUseChunkCacheBase &&
        k !== 'list_item' &&
        containerInsideWindow &&
        (!tokenResolver || (item.flagsMask & VNEXT_FLAG_HAS_DOLLAR) === 0) &&
        (!options.mediaProxy || (item.extFlagsMask & MEDIA_PROXY_EXT_MASK) === 0) &&
        suppressAutolinkDepth === 0 &&
        !hasActivePaint() &&
        !mixesWithOuter(item.extFlagsMask) &&
        activeClaimedTags.size === 0 &&
        imOpenings.length === 0 &&
        compositionAncestors.length === 0 &&
        (!hasOsuTitleClaims || (item.extFlagsMask & VNEXT_EXT_HAS_RICH_TITLE) === 0)
      let cStateKey = -1
      let cStartIdx = -1
      let cPrevMinMutated = Infinity
      const cYtBefore = youtubeEmbeds
      const cImCutBefore = imBlockCutCount
      if (containerCacheEligible) {
        const eatIn = carry.budget === Infinity ? 3 : (carry.budget > 2 ? 2 : carry.budget)
        cStateKey = baseRenderKey | (eatIn << 6) | (carry.crossed ? 256 : 0) | (carry.lineOpen ? 512 : 0)
        const hit = getCachedChunkHtml(item)
        if (hit !== undefined && hit.key === cStateKey) {
          if (hit.html) out.push(hit.html)
          if (hit.trailingBreak) out.push(hit.trailingBreak)
          carry.budget = hit.eatOut
          carry.crossed = hit.crossedOut
          carry.lineOpen = hit.lineOpenOut
          return
        }
        cStartIdx = out.length
        cPrevMinMutated = minMutatedOutIdx
        minMutatedOutIdx = cStartIdx
      }

      const emitContainer = () => {
        const pluginDef = plugins?.getByKind(k)
        if (pluginDef) {
          const savedLen = out.length
          visit(item.body, baseOff + item.leading)
          const childrenHtml = out.splice(savedLen).join('')
          out.push(pluginDef.render({
            occurrenceId: item.occurrenceId,
            kindName: k,
            utf16Start: baseOff,
            utf16End: baseOff + item.utf16Width,
            attrText: item.attrText ?? extractSourceAttrText(source, baseOff, item.leading),
            innerText: source.slice(baseOff + item.leading, baseOff + item.utf16Width - item.trailing),
            childrenHtml,
          }))
          leaveNode(item.kindId, k)
          return
        }
        if (EFFECT_KINDS.has(k)) {
          const isSize = isSizeEffectKind(k)
          const attrRaw = stripAttrEq(item.attrText ?? extractSourceAttrText(source, baseOff, item.leading))
          const plain = extractBranchPlainText(item.body, baseOff + item.leading)
          const under = isSize ? undefined : colorUnder(plain)
          const paint = createEffectPaint(plain, evaluateEffect(plain, k as EffectKind, parseEffectParams(attrRaw), undefined, under))
          if (isSize) {
            if (activeSizePaint) skipEffectPaint(activeSizePaint, plain)
          } else {
            if (activeColorPaint) skipEffectPaint(activeColorPaint, plain)
          }
          const outerPaint = isSize ? activeSizePaint : activeColorPaint
          const outerMute = colorMuteDepth
          if (isSize) {
            activeSizePaint = paint
          } else {
            activeColorPaint = paint
            colorMuteDepth = 0
          }
          out.push(`<span${inlineNodeAttr(item.occurrenceId)} class="bb-effect-${k} bbcode-effect bbcode-effect--${k}">`)
          visit(item.body, baseOff + item.leading)
          out.push('</span>')
          if (isSize) {
            activeSizePaint = outerPaint
          } else {
            activeColorPaint = outerPaint
            colorMuteDepth = outerMute
          }
          leaveNode(item.kindId, k)
          return
        }
        if (k === 'imagemap') {
          const html = renderMap(baseOff + item.leading, baseOff + item.utf16Width - item.trailing, item.occurrenceId)
          if (isOsu && imOpenings.length > 0) {
            const tail = imEnterBlock()
            out.push(html)
            if (tail) out.push(tail)
          } else {
            out.push(html)
          }
          leaveNode(item.kindId, k)
          return
        }
        const kid = item.kindId
        const kf = kid < BUILTIN_KIND_COUNT ? BUILTIN_KIND_FLAGS[kid] : 0
        if (k === 'list_item' && !isLyne) {
          convertTrailingBreaksToSwallowed(0, false)
        }
        enterNode(kid, k)
        const hasMedia = k === 'url' ? branchHasMedia(item.body, kinds) : false
        const innerFallback = (k === 'url' || k === 'profile') &&
          !(item.attrText && item.attrText.length > 1) &&
          !(item.leading > 5 && source.reader.charCodeAt(baseOff + (k === 'url' ? 4 : 8)) === 61)
          ? source.slice(baseOff + item.leading, baseOff + item.utf16Width - item.trailing) : undefined
        const [o, cl] = openAndClose(k, item.occurrenceId, baseOff, item.leading, item.attrText, item.titleSubtree, hasMedia, innerFallback)

        const cutsOuterInline = isOsu && imOpenings.length > 0 && ((kf & KF_OSU_CUT_BLOCK) !== 0 || (kid >= BUILTIN_KIND_COUNT && OSU_CUT_BLOCK_KINDS.has(k)))
        const isReopenInline = isOsu && (kf & KF_OSU_REOPEN_INLINE) !== 0 && o.length > 0 && cl.length > 0
        const isNonReopenInline = isOsu && (kf & KF_OSU_NONREOPEN_INLINE) !== 0 && o.length > 0 && cl.length > 0

        let blockTail = ''
        let inlineDepth = -1
        if (cutsOuterInline) {
          blockTail = imEnterBlock()
          if (isNonReopenInline) inlineDepth = imEnterInline(o, cl, false)
        } else if (isReopenInline || isNonReopenInline) {
          inlineDepth = imEnterInline(o, cl, isReopenInline)
        }
        const openIdx = out.length
        if (o) out.push(o)

        const trimInner = isOsu && (kf & KF_INNER_EDGE_TRIM) !== 0
        const bodyStartIdx = out.length
        if (!isLyne || k === 'pane') {
          carry.open(kid < BUILTIN_KIND_COUNT
            ? (BUILTIN_AFTER_OPEN[kid] === 255 ? Infinity : BUILTIN_AFTER_OPEN[kid])
            : afterOpenBudget(k))
        }
        const suppressesAutolink = (kf & KF_AUTOLINK_SUPPRESS) !== 0
        if (suppressesAutolink) suppressAutolinkDepth++
        const mutesColor = activeColorPaint !== null && k === 'color'
        if (mutesColor) colorMuteDepth++
        if (k === 'color') solidColors.push(solidOf(baseOff, item.leading, item.attrText))
        const ancestor = compositionAncestorOf(k, baseOff, item.leading)
        if (ancestor !== null) compositionAncestors.push(ancestor)
        if (k === 'composition') {
          renderCompositionBody(baseOff, item.leading, (renderChild) => {
            const visitChildren = (tree: ChunkHtmlTree, at: Utf16Offset): void => {
              if (tree.kind === 'branch') {
                for (const child of tree.children) {
                  visitChildren(child, at)
                  at += child.utf16Width
                }
              } else if (tree.kind === 'container') {
                renderChild(kinds[tree.kindId], at, tree.utf16Width, tree.leading, () => visit(tree, at))
              } else {
                for (let i = 0; i < tree.rootCount; i++) {
                  const slot = tree.rootSlot(i)
                  renderChild(kinds[tree.kindId(slot)], at + tree.startDelta(slot), tree.width(slot), tree.leading(slot),
                    () => renderChunk(tree, at, slot))
                }
              }
            }
            visitChildren(item.body, baseOff + item.leading)
          })
        } else {
          visit(item.body, baseOff + item.leading)
        }
        if (ancestor !== null) compositionAncestors.pop()
        if (mutesColor) colorMuteDepth--
        if (k === 'color') solidColors.pop()
        if (suppressesAutolink) suppressAutolinkDepth--
        if ((!isLyne || k === 'pane') && (kf & KF_BEFORE_CLOSE) !== 0) {
          if (trimInner) stripLeadingSwallowed(bodyStartIdx)
          convertTrailingBreaksToSwallowed(bodyStartIdx, trimInner)
        } else if (trimInner) {
          stripLeadingSwallowed(bodyStartIdx)
        }

        const listClosedByTitle = isOsu && k === 'list' && o.length > 0 && rewriteOsuListPreamble(openIdx, bodyStartIdx)

        if (inlineDepth >= 0) {
          if (imExitInline(inlineDepth, isReopenInline && !cutsOuterInline)) out.push(cl)
        } else if (cl && !listClosedByTitle) {
          out.push(cl)
        }
        if (blockTail) out.push(blockTail)
        leaveNode(kid, k)
      }

      emitContainer()

      if (containerCacheEligible) {
        const mutatedBefore = minMutatedOutIdx < cStartIdx
        minMutatedOutIdx = Math.min(cPrevMinMutated, minMutatedOutIdx)
        if (
          !mutatedBefore &&
          imOpenings.length === 0 &&
          suppressAutolinkDepth === 0 &&
          youtubeEmbeds === cYtBefore &&
          activeClaimedTags.size === 0 &&
          compositionAncestors.length === 0 &&
          !hasActivePaint()
        ) {
          let trailingBreak = ''
          if (out.length > cStartIdx) {
            const last = out[out.length - 1]
            if (last === '<br>' || (last.startsWith('<br ') && last.endsWith('>')) || last.startsWith('<div class="bb-empty-line"')) {
              trailingBreak = out.pop()!
            }
          }
          const html = out.length === cStartIdx
            ? ''
            : (out.length === cStartIdx + 1 ? out[cStartIdx] : out.slice(cStartIdx).join(''))
          out.length = cStartIdx
          if (html) out.push(html)
          if (trailingBreak) out.push(trailingBreak)
          setCachedChunkHtml(item, {
            key: cStateKey,
            html,
            trailingBreak,
            pureInline: imBlockCutCount === cImCutBefore,
            eatOut: carry.budget,
            crossedOut: carry.crossed,
            lineOpenOut: carry.lineOpen,
          })
        }
      }
    } else {
      const win = options.windowRange
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        const c = item.children[i]
        const cEnd = off + c.utf16Width
        if (win && off >= win.end) {
          if (!readsAhead) break
          readItemAhead(c, off)
        } else if (!win || cEnd > win.start) {
          if (win && i > 0 && off <= win.start) {
            let end = off
            settleSkipped(i, (at, steps) => {
              end -= item.children[at].utf16Width
              return settleItem(item.children[at], end, steps)
            })
          }
          visit(c, off)
        }
        off = cEnd
      }
    }
  }

  if (options.onlyOccurrenceId !== undefined) {
    const { cursor } = findByOccurrenceId(snapshot, options.onlyOccurrenceId)
    if (cursor) enterCompositionContext(options.onlyOccurrenceId, cursor.utf16Start)
    if (cursor?.target.kind === 'chunk') {
      renderChunk(cursor.target, cursor.utf16Start - cursor.target.startDelta(cursor.slot), cursor.slot)
    } else if (cursor) visit(cursor.target, cursor.utf16Start)
  } else {
    visit(snapshot.root, 0)
  }
  return out.join('')
}

/** Render a mounted block with the same occurrence IDs as its owning document. */
export function renderVNextCanvasBlock(
  revision: VNextDocumentRevision,
  onlyOccurrenceId: OccurrenceId,
  options?: VNextRenderOptions,
): string {
  return renderVNextDocumentHtml(revision.syntax, revision.source, {
    ...options, revision, onlyOccurrenceId, emitOccurrenceIds: true,
  })
}

export interface VNextTopLevelUnit {
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly kind: 'chunk' | 'container'
}

/**
 * Collect contiguous, non-overlapping top-level atomic units of `snapshot.root.body`
 * in O(top-level items) while hydrating ZERO lazy chunks.
 *
 * Each unit is an indivisible top-level `VNextContainerNode` or `VNextSyntaxChunk`.
 * Progressive schedulers group one or more consecutive units into a single frame-budgeted
 * `windowRange` without ever splitting a container across slices.
 */
export function collectVNextTopLevelUnits(
  snapshot: VNextSyntaxSnapshot,
): readonly VNextTopLevelUnit[] {
  const units: VNextTopLevelUnit[] = []
  let off = 0
  const walk = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch): void => {
    if (item.kind === 'branch') {
      const children = item.children
      for (let i = 0; i < children.length; i++) walk(children[i])
      return
    }
    const start = off
    off += item.utf16Width
    if (off > start) {
      units.push({
        start: start as Utf16Offset,
        end: off as Utf16Offset,
        kind: item.kind,
      })
    }
  }
  walk(snapshot.root.body)
  return units
}

/**
 * Partition a syntax snapshot into contiguous, non-overlapping UTF-16 ranges aligned
 * strictly to top-level child boundaries of `snapshot.root.body` (O(top-level items),
 * hydrating zero lazy chunks).
 */
export function planVNextProgressiveSlices(
  snapshot: VNextSyntaxSnapshot,
  headTargetUtf16 = 16_000,
  sliceTargetUtf16 = 128_000,
): readonly { readonly start: Utf16Offset; readonly end: Utf16Offset }[] {
  const total = snapshot.utf16Width
  if (total <= headTargetUtf16) {
    return [{ start: 0 as Utf16Offset, end: total as Utf16Offset }]
  }
  const units = collectVNextTopLevelUnits(snapshot)
  const slices: { readonly start: Utf16Offset; readonly end: Utf16Offset }[] = []
  let sliceStart = 0
  let target = headTargetUtf16

  for (let i = 0; i < units.length; i++) {
    const end = units[i].end
    if (end >= target && end > sliceStart) {
      slices.push({ start: sliceStart as Utf16Offset, end })
      sliceStart = end
      target = end + sliceTargetUtf16
    }
  }
  if (sliceStart < total) {
    slices.push({ start: sliceStart as Utf16Offset, end: total as Utf16Offset })
  }
  return slices
}
