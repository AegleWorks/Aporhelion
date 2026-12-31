/**
 * Quasar vNext — Phase 5.1: Full-Parity DiagnosticsOverlay with 3-Tier Sufficiency
 *
 * Explicitly separates diagnostic rules by dependency scope to guarantee sufficiency:
 *  1. LOCAL rules      -> cached by `(chunkId, configKey)` (depends ONLY on chunk + config)
 *  2. CONTEXTUAL rules -> cached by `(chunkId, configKey, ancestorContextKey)` (invalidated
 *                         whenever outer ancestor nesting, quote depth, or boundary changes!)
 *  3. GLOBAL rules     -> evaluated at document root (never cached per-chunk)
 *
 * Covers all 17 SemanticAnalyzer diagnostic codes with zero WeakMap side-effects.
 */

import { BLOCKS_CUT_BY_FORMAT, BLOCKS_CUT_BY_LINK, BLOCKS_CUT_BY_SPAN, ONE_LINE_KINDS } from '../BBCode/contentModel'
import { osuCssColor, sanitizeColor, sanitizeFontSize } from '../Syntax/nodeAttr'
import { imageOnlyLayoutAttrs, OSU_USERPAGE_WIDTH, parseCompositionSpec } from '../Composition/compositionSpec'
import { toTokenResolver, resolveTokenValue, type TokenSource } from '../Tokens'
import { clampFontSizeValue, maxFontSizeFor } from '../Utils/FontSizeLimits'
import { osuPublishOutcomeFor } from '../Utils/TagVocabulary'
import { isVNextCollapsibleColorSequence } from './VNextGradientDetect'
import type { ChunkId, OccurrenceId, Utf16Offset, Utf16Span } from './contracts'
import { hasParsedTokens, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, extractSourceTagSpec, visitAncestorsAtOffset } from './SyntaxCursor'
import { readChunkColumnsInternal, type VNextChildBranch, type VNextContainerNode, type VNextSyntaxChunk } from './SyntaxSnapshot'
import type { VNextPluginRegistry } from './VNextPlugins'
import { CLOSING_NAME_RE, TagBalanceIndex, type TagBalanceShift } from './TagBalanceDiagnostics'
import {
  VNEXT_BUILTIN_KIND_NAMES,
  VNEXT_EXT_HAS_BOX_MISSING_EQ,
  VNEXT_EXT_HAS_COMPOSITION,
  VNEXT_EXT_HAS_CUSTOM,
  VNEXT_EXT_HAS_DEEP_NEST,
  VNEXT_EXT_HAS_DEPRECATED,
  VNEXT_EXT_HAS_DIAG_ATTR,
  VNEXT_EXT_HAS_EMAIL,
  VNEXT_EXT_HAS_EMPTY_TAG,
  VNEXT_EXT_HAS_FONT,
  VNEXT_EXT_HAS_IMAGEMAP,
  VNEXT_EXT_HAS_LITERAL_BRACKET,
  VNEXT_EXT_HAS_OSU_UNWRAP,
  VNEXT_EXT_HAS_QUOTE,
  VNEXT_EXT_HAS_ROOT_COLOR,
  VNEXT_EXT_HAS_UNBALANCED,
  VNEXT_FLAG_HAS_CODE,
  VNEXT_FLAG_HAS_COLOR,
  VNEXT_FLAG_HAS_COLOR_RUN,
  VNEXT_FLAG_HAS_CROSSING,
  VNEXT_FLAG_HAS_DOLLAR,
  VNEXT_FLAG_HAS_FONT_SIZE,
  VNEXT_FLAG_HAS_SAME_NAME_NEST,
  VNEXT_KIND_COLOR,
} from './VNextParser'

const DIAG_DIRTY_FLAGS =
  VNEXT_FLAG_HAS_SAME_NAME_NEST |
  VNEXT_FLAG_HAS_CROSSING |
  VNEXT_FLAG_HAS_DOLLAR |
  VNEXT_FLAG_HAS_COLOR_RUN |
  VNEXT_FLAG_HAS_CODE |
  VNEXT_FLAG_HAS_FONT_SIZE

const DIAG_DIRTY_EXT =
  VNEXT_EXT_HAS_UNBALANCED |
  VNEXT_EXT_HAS_LITERAL_BRACKET |
  VNEXT_EXT_HAS_EMPTY_TAG |
  VNEXT_EXT_HAS_DEPRECATED |
  VNEXT_EXT_HAS_FONT |
  VNEXT_EXT_HAS_CUSTOM |
  VNEXT_EXT_HAS_BOX_MISSING_EQ |
  VNEXT_EXT_HAS_COMPOSITION |
  VNEXT_EXT_HAS_EMAIL |
  VNEXT_EXT_HAS_QUOTE |
  VNEXT_EXT_HAS_DEEP_NEST |
  VNEXT_EXT_HAS_DIAG_ATTR |
  VNEXT_EXT_HAS_ROOT_COLOR |
  VNEXT_EXT_HAS_IMAGEMAP

export type VNextDiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint'
export type DiagnosticRuleTier = 'local' | 'contextual' | 'global'

export interface VNextDiagnostic {
  readonly code: string
  readonly tier: DiagnosticRuleTier
  readonly severity: VNextDiagnosticSeverity
  readonly message: string
  readonly occurrenceId: OccurrenceId
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly nodeKind?: string
  readonly data?: unknown
  readonly fixes?: readonly import('../Types/diagnostics').DiagnosticFix[]
  readonly related?: readonly { readonly message: string; readonly start: Utf16Offset; readonly end: Utf16Offset }[]
}

export interface DiagnosticsOverlayOptions {
  readonly pluginRegistry?: VNextPluginRegistry
  readonly tokens?: TokenSource
  readonly tokenVersion?: number
  /** Optional global character budget warning threshold. */
  readonly maxDocumentUtf16?: number
}

export interface DiagnosticsRunResult {
  readonly diagnostics: readonly VNextDiagnostic[]
  readonly localChunksReused: number
  readonly localChunksAnalyzed: number
  readonly contextualChunksReused: number
  readonly contextualChunksAnalyzed: number
  readonly tierCounts: { readonly local: number; readonly contextual: number; readonly global: number }
}

interface RelativeDiagnostic {
  readonly code: string
  readonly tier: DiagnosticRuleTier
  readonly severity: VNextDiagnosticSeverity
  readonly message: string
  readonly occurrenceId: OccurrenceId
  readonly relStart: number
  readonly relEnd: number
  /** On a node published as one image: where the node ends. */
  readonly relImageEnd?: number
  readonly nodeKind?: string
  readonly data?: unknown
  readonly fixes?: readonly import('../Types/diagnostics').DiagnosticFix[]
  readonly related?: readonly { readonly message: string; readonly start: Utf16Offset; readonly end: Utf16Offset }[]
}

interface AncestorContext {
  readonly depth: number
  readonly quoteDepth: number
  readonly activeFormattingMask: number
  readonly activeStructureMask: number
  readonly inlineMask: number
  readonly osuWidth: number
  readonly outerSizePct: number
}

const FMT_BIT: Readonly<Record<string, number>> = {
  bold: 1 << 0,
  italic: 1 << 1,
  underline: 1 << 2,
  strikethrough: 1 << 3,
  center: 1 << 4,
  left: 1 << 5,
  right: 1 << 6,
}

/**
 * Findings about what osu! does with a tag. Inside a node published as an
 * image they do not hold: osu! never reads those tags.
 */
const OSU_READS_TAG_CODES: ReadonlySet<string> = new Set([
  'osu-tag-lost', 'osu-tag-becomes-image', 'osu-unsupported-nesting', 'osu-composition-overflow', 'osu-needs-image',
])

const ALIGN_FMT_MASK = FMT_BIT.center | FMT_BIT.left | FMT_BIT.right

const STRUCT_BIT: Readonly<Record<string, number>> = {
  url: 1 << 0,
  email: 1 << 1,
  spoiler: 1 << 2,
  heading: 1 << 3,
  notice: 1 << 4,
  inline_code: 1 << 5,
  font_size: 1 << 6,
  color: 1 << 7,
  composition: 1 << 8,
}

const OSU_NON_NESTING_STRUCT_MASK = STRUCT_BIT.notice | STRUCT_BIT.inline_code | STRUCT_BIT.font_size

const INLINE_BIT_SPAN = 1 << 0 // color, font_size, spoiler — HTMLPurifier closes <span> before any block
const INLINE_BIT_LINK = 1 << 1 // url, email — HTMLPurifier strips nested <a> (breaks box headers/links)
const INLINE_BIT_FMT = 1 << 2  // bold, italic, underline, strikethrough
const INLINE_BIT_HEADING = 1 << 3 // heading — HTMLPurifier closes <h2> before any block

const INLINE_BIT_FOR_KIND: Readonly<Record<string, number>> = {
  color: INLINE_BIT_SPAN,
  font_size: INLINE_BIT_SPAN,
  spoiler: INLINE_BIT_SPAN,
  url: INLINE_BIT_LINK,
  email: INLINE_BIT_LINK,
  // osu-web renders [box=...] titles inside `<a class="bbcode-spoilerbox__link"><span class="bbcode-spoilerbox__link-text">`.
  // Any block tag or link inside a box title causes HTMLPurifier to split the <a>/<span> wrapper.
  box_title: INLINE_BIT_SPAN | INLINE_BIT_LINK,
  bold: INLINE_BIT_FMT,
  italic: INLINE_BIT_FMT,
  underline: INLINE_BIT_FMT,
  strikethrough: INLINE_BIT_FMT,
  heading: INLINE_BIT_HEADING,
}

const EMPTY_CHECK_KINDS = new Set(['bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size', 'spoiler', 'heading', 'notice', 'list_item'])
const OSU_NATIVE_KINDS = new Set([
  'bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size',
  'inline_code', 'code', 'spoiler', 'center', 'left', 'right',
  'url', 'email', 'profile', 'image', 'video', 'audio',
  'imagemap', 'quote', 'notice', 'spoilerbox', 'box', 'list', 'heading',
])
const BUILTIN_KIND_COUNT = VNEXT_BUILTIN_KIND_NAMES.length
const FMT_BIT_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
const STRUCT_BIT_BY_KIND = new Uint16Array(BUILTIN_KIND_COUNT)
const BLOCK_TARGET_MASK_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
const INLINE_BIT_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
const EMPTY_CHECK_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
// 0 = native or expands (silent), 1 = lost on osu!, 2 = becomes an image on osu!
const OSU_OUTCOME_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
for (let i = 0; i < BUILTIN_KIND_COUNT; i++) {
  const k = VNEXT_BUILTIN_KIND_NAMES[i]
  FMT_BIT_BY_KIND[i] = FMT_BIT[k] ?? 0
  STRUCT_BIT_BY_KIND[i] = STRUCT_BIT[k] ?? 0
  let bm = 0
  if (BLOCKS_CUT_BY_SPAN.has(k)) bm |= INLINE_BIT_SPAN
  if (k !== 'heading' && BLOCKS_CUT_BY_SPAN.has(k)) bm |= INLINE_BIT_HEADING
  if (BLOCKS_CUT_BY_LINK.has(k)) bm |= INLINE_BIT_LINK
  if (BLOCKS_CUT_BY_FORMAT.has(k)) bm |= INLINE_BIT_FMT
  BLOCK_TARGET_MASK_BY_KIND[i] = bm
  INLINE_BIT_BY_KIND[i] = INLINE_BIT_FOR_KIND[k] ?? 0
  if (EMPTY_CHECK_KINDS.has(k)) EMPTY_CHECK_BY_KIND[i] = 1
  const outcome = osuPublishOutcomeFor(k)
  if (outcome === 'lost') OSU_OUTCOME_BY_KIND[i] = 1
  else if (outcome === 'image') OSU_OUTCOME_BY_KIND[i] = 2
}
const DEPRECATED_TAG_RE = /^\[(strike|colour|center)(?:=|\])/i
const LITERAL_OPEN_RE = /^\[([a-z][a-z0-9_-]*)(?:=[^\]]*)?\]$/i
const OSU_URL_RE = /^(?:https?|ftp):\/\/.+$/i
const OSU_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z-]+$/
const OSU_IMAGEMAP_BODY_RE = /^\n\s*https?:\/\/.+\n(?:\s*(?:[0-9.]+ ){4}(?:#|https?:\/\/[^\s]+|mailto:[^\s]+)(?: .*)?\n)+\s*$/
const OSU_QUOTE_ATTR_RE = /^="[^"]+"$/
const MD_LINK_RE = /\[(https?:\/\/[^\]\s]+)\]\((https?:\/\/[^)\s]+)\)/i
const PAREN_URL_RE = /\((https?:\/\/[^)\s]+)\)/i

const UNKNOWN_TAG_ALIASES: Record<string, string> = {
  bold: 'b',
  strong: 'b',
  italic: 'i',
  italics: 'i',
  em: 'i',
  underline: 'u',
  strike: 's',
  strikethrough: 's',
  strikeout: 's',
  del: 's',
  image: 'img',
  picture: 'img',
  pic: 'img',
  header: 'heading',
  title: 'heading',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  link: 'url',
  video: 'youtube',
  yt: 'youtube',
  hide: 'spoiler',
  colour: 'color',
  center: 'centre',
  spoilerbox: 'box',
}

const KNOWN_OSU_TAGS = [
  'b', 'i', 'u', 's', 'color', 'size', 'url', 'email', 'img', 'audio', 'c', 'code',
  'spoiler', 'quote', 'notice', 'centre', 'left', 'right', 'heading', 'list', 'box',
  'spoilerbox', 'imagemap', 'profile', 'youtube',
]

const KNOWN_OSU_TAG_SET = new Set([...KNOWN_OSU_TAGS, 'strike', 'center', 'colour'])

const OSU_TAG_TO_KIND_NAME: Readonly<Record<string, string>> = {
  b: 'bold',
  i: 'italic',
  u: 'underline',
  s: 'strikethrough',
  strike: 'strikethrough',
  color: 'color',
  colour: 'color',
  size: 'font_size',
  c: 'inline_code',
  code: 'code',
  spoiler: 'spoiler',
  centre: 'center',
  center: 'center',
  left: 'left',
  right: 'right',
  url: 'url',
  email: 'email',
  profile: 'profile',
  img: 'image',
  youtube: 'video',
  audio: 'audio',
  imagemap: 'imagemap',
  quote: 'quote',
  notice: 'notice',
  spoilerbox: 'spoilerbox',
  box: 'box',
  list: 'list',
  heading: 'heading',
}

const KIND_DISPLAY_TAG: Readonly<Record<string, string>> = {
  bold: 'b',
  italic: 'i',
  underline: 'u',
  strikethrough: 's',
  font_size: 'size',
  inline_code: 'c',
  center: 'centre',
  image: 'img',
  video: 'youtube',
}

function displayTagForKind(kind: string): string {
  return KIND_DISPLAY_TAG[kind] ?? kind
}

function hasAsciiUpperSpan(s: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i)
    if (c >= 65 && c <= 90) return true
  }
  return false
}

function hasNonAsciiInSource(source: { charCodeAt(offset: number): number }, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (source.charCodeAt(i) > 0x7f) return true
  }
  return false
}

function withoutTrackingParams(url: string): string {
  const q = url.indexOf('?')
  if (q < 0) return url
  const kept = url.slice(q + 1).split('&').filter((p) => p && !/^utm_/i.test(p))
  return kept.length ? `${url.slice(0, q)}?${kept.join('&')}` : url.slice(0, q)
}

function intendedMarkdownUrl(href: string): string | null {
  const md = MD_LINK_RE.exec(href)
  if (md) return withoutTrackingParams(md[1])
  const paren = PAREN_URL_RE.exec(href)
  if (paren) return withoutTrackingParams(paren[1])
  return null
}

function findStyledUrlsRel(text: string, relBase: number): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = []
  let ascii = true
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) { ascii = false; break }
  }
  if (ascii) return out
  const token = /[^\s[\]=]+/g
  let m: RegExpExecArray | null
  while ((m = token.exec(text)) !== null) {
    const raw = m[0]
    let nonAscii = false
    for (let i = 0; i < raw.length; i++) {
      if (raw.charCodeAt(i) > 0x7f) { nonAscii = true; break }
    }
    if (!nonAscii) continue
    const plain = raw.normalize('NFKC')
    if (plain === raw || !/^(?:https?:\/\/|mailto:)/i.test(plain)) continue
    out.push({ start: relBase + m.index, end: relBase + m.index + raw.length, text: plain })
  }
  return out
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[] = new Array(n + 1)
  for (let j = 0; j <= n; j++) dp[j] = j
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]
      dp[j] = a.charCodeAt(i - 1) === b.charCodeAt(j - 1)
        ? prev
        : 1 + Math.min(prev, dp[j], dp[j - 1])
      prev = tmp
    }
  }
  return dp[n]
}

function suggestKnownTag(tag: string): string | undefined {
  const lower = tag.toLowerCase()
  if (UNKNOWN_TAG_ALIASES[lower]) return UNKNOWN_TAG_ALIASES[lower]
  if (KNOWN_OSU_TAG_SET.has(lower)) return undefined
  if (lower.length < 4) return undefined
  let best: string | undefined
  let bestDist = 3
  for (const candidate of KNOWN_OSU_TAGS) {
    if (candidate === lower) continue
    if (Math.abs(candidate.length - lower.length) > 2) continue
    const d = levenshtein(lower, candidate)
    if (d < bestDist) {
      bestDist = d
      best = candidate
    }
  }
  return best
}

function ancestorContextKey(ctx: AncestorContext): string {
  return `${ctx.depth}:${ctx.quoteDepth}:${ctx.activeFormattingMask}:${ctx.activeStructureMask}:${ctx.inlineMask}:${ctx.osuWidth}:${ctx.outerSizePct}`
}

function nextOsuWidth(osuWidth: number, quoteDepth: number, kind: string): number {
  let w = osuWidth
  if (kind === 'notice') w -= 42
  else if (kind === 'box' || kind === 'spoilerbox' || kind === 'list') w -= 20
  else if (kind === 'quote' && quoteDepth < 4) w -= 20
  return w < 120 ? 120 : w
}

function parseFontSizePct(rawAttr: string | undefined): number | null {
  if (!rawAttr) return null
  const cleaned = rawAttr.startsWith('=') ? rawAttr.slice(1).trim().replace(/^['"]|['"]$/g, '') : rawAttr.trim()
  const n = Number.parseFloat(cleaned)
  return Number.isFinite(n) && n > 0 ? n : null
}

function pushAncestor(ctx: AncestorContext, kind: string, sizePct?: number | null): AncestorContext {
  let outerSizePct = ctx.outerSizePct
  if (kind === 'font_size' && sizePct && Number.isFinite(sizePct)) {
    outerSizePct = Math.max(10, Math.min(1000, Math.round((ctx.outerSizePct * sizePct) / 100)))
  }
  return {
    depth: ctx.depth + 1,
    quoteDepth: ctx.quoteDepth + (kind === 'quote' ? 1 : 0),
    activeFormattingMask: ctx.activeFormattingMask | (FMT_BIT[kind] ?? 0),
    activeStructureMask: ctx.activeStructureMask | (STRUCT_BIT[kind] ?? 0),
    inlineMask: ctx.inlineMask | (INLINE_BIT_FOR_KIND[kind] ?? 0),
    osuWidth: nextOsuWidth(ctx.osuWidth, ctx.quoteDepth, kind),
    outerSizePct,
  }
}

interface RelativeLiteralTag {
  readonly occId: OccurrenceId
  readonly tagName: string
  readonly relStart: number
  readonly relEnd: number
  readonly relNameStart: number
  readonly relNameEnd: number
}

interface LocalChunkEntry {
  readonly diagnostics: readonly RelativeDiagnostic[]
  readonly literalOpeners: readonly RelativeLiteralTag[]
  readonly literalClosers: readonly RelativeLiteralTag[]
}

const EMPTY_LITERAL_TAGS: readonly RelativeLiteralTag[] = Object.freeze([])

function materializeDiagData(raw: unknown, offset: Utf16Offset): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const obj = raw as Record<string, unknown>
  if (obj.__relRange && typeof obj.__relRange === 'object') {
    const r = obj.__relRange as { start: number; end: number }
    const out: Record<string, unknown> = { range: { start: offset + r.start, end: offset + r.end } }
    if (obj.url !== undefined) out.url = obj.url
    if (obj.color !== undefined) out.color = obj.color
    if (obj.openTag !== undefined) out.openTag = obj.openTag
    return out
  }
  if (obj.__relOpenRange && typeof obj.__relOpenRange === 'object') {
    const o = obj.__relOpenRange as { start: number; end: number }
    const c = obj.__relCloseRange as { start: number; end: number } | null
    const out: Record<string, unknown> = {
      openRange: { start: offset + o.start, end: offset + o.end },
      closeRange: c ? { start: offset + c.start, end: offset + c.end } : null,
    }
    if (obj.spelling !== undefined) out.spelling = obj.spelling
    if (obj.replacement !== undefined) out.replacement = obj.replacement
    if (obj.name !== undefined) out.name = obj.name
    if (obj.width !== undefined) out.width = obj.width
    if (obj.availableWidth !== undefined) out.availableWidth = obj.availableWidth
    return out
  }
  if (obj.__relSpoilerOpen && typeof obj.__relSpoilerOpen === 'object') {
    const o = obj.__relSpoilerOpen as { start: number; end: number }
    const c = obj.__relSpoilerClose as { start: number; end: number } | null
    return c
      ? { open: { start: offset + o.start, end: offset + o.end }, close: { start: offset + c.start, end: offset + c.end } }
      : undefined
  }
  if (Array.isArray(obj.__relEdits)) {
    const edits = (obj.__relEdits as { start: number; end: number; text: string }[]).map((e) => ({
      start: offset + e.start,
      end: offset + e.end,
      text: e.text,
    }))
    return { edits }
  }
  return raw
}

// A full forward scan must not evict entries it has not yet reached. When
// saturated, bypass misses for this pass and reclaim unseen entries afterwards.
// No second map of pending values, no document-sized result cache.
class DiagnosticScanCache<T> {
  private static readonly capacity = 1024
  private readonly entries = new Map<string, { value: T; seen: number }>()
  get size(): number { return this.entries.size }
  clear(): void { this.entries.clear() }

  get(key: string, pass: number): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    entry.seen = pass
    return entry.value
  }

  admit(key: string, value: T, pass: number): void {
    if (this.entries.size < DiagnosticScanCache.capacity) this.entries.set(key, { value, seen: pass })
  }

  finish(pass: number): void {
    if (this.entries.size < DiagnosticScanCache.capacity) return
    for (const [key, entry] of this.entries) {
      if (entry.seen !== pass) this.entries.delete(key)
    }
  }
}

// Versions are local to an input object. Remember only the last source, weakly;
// switching A -> B -> A can miss, but equal version numbers can never alias.
class DiagnosticInputIdentity {
  private last?: WeakRef<object>
  private generation = 0

  key(input?: object): number {
    if (!input) return 0
    if (this.last?.deref() !== input) {
      this.last = new WeakRef(input)
      this.generation++
    }
    return this.generation
  }
}

export class VNextDiagnosticsOverlay {
  private readonly localCache = new DiagnosticScanCache<LocalChunkEntry>()
  private readonly contextualCache = new DiagnosticScanCache<readonly RelativeDiagnostic[]>()
  private scan = 0
  private readonly pluginId = new DiagnosticInputIdentity()
  private readonly tokenId = new DiagnosticInputIdentity()
  private tagBalance?: {
    revision: VNextDocumentRevision
    index: TagBalanceIndex
    // Undefined is original geometry. Null resolves dispersed edits in the syntax tree.
    shift?: TagBalanceShift | null
  }

  clearCache(): void {
    this.localCache.clear()
    this.contextualCache.clear()
    this.tagBalance = undefined
  }

  get cacheSizes(): { readonly local: number; readonly contextual: number } {
    return { local: this.localCache.size, contextual: this.contextualCache.size }
  }

  advanceTagBalance(rev: VNextDocumentRevision): void {
    const cached = this.tagBalance
    if (!cached) return
    const backward = cached.revision.deltaFromParent?.baseRevisionId === rev.id
    const delta = backward ? cached.revision.deltaFromParent : rev.deltaFromParent
    if (!delta || (!backward && delta.baseRevisionId !== cached.revision.id)) return
    if (delta.repairScope !== 'fast-prose' && !delta.tagBalanceUnchanged) {
      if (cached.shift === undefined && delta.tagBalanceWindow &&
          cached.index.replaceWindow(cached.revision, rev, delta.tagBalanceWindow)) cached.revision = rev
      return
    }
    const [edit] = delta.utf16Edits
    const width = edit.insertedText.length - (edit.end - edit.start)
    if (backward && width !== 0) return
    cached.revision = rev
    if (width === 0) return
    const shift = cached.shift
    // A typing run inside the inserted prose collapses into a single offset shift.
    const nextShift = shift === undefined ? { offset: edit.start, delta: width }
      : shift && shift.delta > 0 && edit.start >= shift.offset && edit.end <= shift.offset + shift.delta
        ? { offset: shift.offset, delta: shift.delta + width }
        : null
    cached.shift = nextShift?.delta === 0 ? undefined : nextShift
  }

  /** Exact global tag pairing, materialized only for openers overlapping a half-open range. */
  analyzeTagBalance(rev: VNextDocumentRevision, range: Utf16Span): readonly VNextDiagnostic[] {
    if (range.start >= range.end) return []
    if (this.tagBalance?.revision !== rev) {
      this.advanceTagBalance(rev)
      if (this.tagBalance?.revision !== rev) {
        this.tagBalance = { revision: rev, index: TagBalanceIndex.fromRevision(rev) }
      }
    }
    const out: VNextDiagnostic[] = []
    const { index, shift } = this.tagBalance
    index.appendDiagnostics(out, range, shift !== undefined ? rev.syntax : undefined, shift ?? undefined)
    return out
  }

  analyze(rev: VNextDocumentRevision, options: DiagnosticsOverlayOptions = {}): DiagnosticsRunResult {
    const dialect = rev.dialectConfig.dialect
    const dirtyExt = dialect === 'miliastry'
      ? (DIAG_DIRTY_EXT | VNEXT_EXT_HAS_OSU_UNWRAP)
      : DIAG_DIRTY_EXT
    const canPruneClean = hasParsedTokens(rev)
    const rootClean = canPruneClean &&
      (rev.syntax.root.flagsMask & DIAG_DIRTY_FLAGS) === 0 &&
      (rev.syntax.root.extFlagsMask & dirtyExt) === 0

    // O(1) fast-exit when the entire document is provably free of all local/contextual/balance rules!
    if (rootClean) {
      const outClean: VNextDiagnostic[] = []
      let gCount = 0
      if (options.maxDocumentUtf16 !== undefined && rev.source.utf16Length > options.maxDocumentUtf16) {
        gCount = 1
        outClean.push({
          code: 'document-length-limit',
          tier: 'global',
          severity: 'warning',
          message: `Document length (${rev.source.utf16Length}) exceeds limit (${options.maxDocumentUtf16})`,
          data: { length: rev.source.utf16Length, max: options.maxDocumentUtf16 },
          occurrenceId: rev.syntax.root.occurrenceId,
          start: 0,
          end: rev.source.utf16Length,
        })
      }
      return {
        diagnostics: outClean,
        localChunksReused: 0,
        localChunksAnalyzed: 0,
        contextualChunksReused: 0,
        contextualChunksAnalyzed: 0,
        tierCounts: { local: 0, contextual: 0, global: gCount },
      }
    }

    const isOsuTarget = dialect === 'osu' || dialect === 'miliastry'
    const pluginVer = options.pluginRegistry?.version ?? rev.dialectConfig.tagRegistryVersion
    const pass = ++this.scan
    // A mutable resolver/palette without a version cannot safely reuse local facts.
    const cacheLocal = options.tokens === undefined || options.tokenVersion !== undefined
    const tokVer = options.tokenVersion ?? 0
    const configKey = `${dialect}|${rev.dialectConfig.pairing}|${rev.dialectConfig.strictMode ? 1 : 0}|p${this.pluginId.key(options.pluginRegistry)}:${pluginVer}|t${cacheLocal ? this.tokenId.key(options.tokens) : 0}:${tokVer}`
    const tokenResolver = options.tokens ? toTokenResolver(options.tokens) : null
    const maxSize = maxFontSizeFor(dialect)
    const kinds = rev.syntax.kinds

    const out: VNextDiagnostic[] = []
    let localChunksReused = 0
    let localChunksAnalyzed = 0
    let contextualChunksReused = 0
    let contextualChunksAnalyzed = 0
    /** Nodes published as one image, tag to tag. */
    const imageSpans: Utf16Span[] = []
    let localCount = 0
    let contextualCount = 0
    let globalCount = 0

    this.advanceTagBalance(rev)
    const cachedTagBalance = this.tagBalance?.revision === rev && this.tagBalance.shift !== null
      ? this.tagBalance : undefined
    const newTagBalance = cachedTagBalance ? undefined : new TagBalanceIndex()
    const literalOpeners: { occId: OccurrenceId; tagName: string; start: Utf16Offset; end: Utf16Offset; nameStart: Utf16Offset; nameEnd: Utf16Offset }[] = []
    const literalClosers: { occId: OccurrenceId; tagName: string; start: Utf16Offset; end: Utf16Offset; nameStart: Utf16Offset; nameEnd: Utf16Offset }[] = []

    // ── Tier 1: Local Rules (depend ONLY on node + configKey) ──
    // Full repairs keep the new rope; reading its tiny tag spans one by one
    // would repeatedly descend it. Borrow a bounded window, never flatten it.
    const sourceReader = rev.source.reader
    let windowStart = 0, windowText = ''
    const source = typeof sourceReader === 'string' || sourceReader.isMaterialized ? sourceReader.toString() : {
      slice(start: number, end: number): string {
        if (end - start > 16_384) return sourceReader.slice(start, end)
        if (start < windowStart || end > windowStart + windowText.length) {
          windowStart = start
          windowText = sourceReader.slice(start, Math.min(start + 16_384, sourceReader.length))
        }
        return windowText.slice(start - windowStart, end - windowStart)
      },
      charCodeAt(offset: number): number {
        if (offset < windowStart || offset >= windowStart + windowText.length) {
          windowStart = offset
          windowText = sourceReader.slice(offset, Math.min(offset + 16_384, sourceReader.length))
        }
        return windowText.charCodeAt(offset - windowStart)
      },
    }
    // Slots are overwritten before a child can read them. Reuse work arrays
    // across sequential chunks, not across documents, callbacks or analyses.
    let inCodeWork = new Uint8Array(0)
    let contextWork: {
      depth: Uint16Array
      quote: Uint16Array
      fmt: Uint8Array
      struct: Uint16Array
      inline: Uint8Array
      osuWidth: Uint16Array
      sizePct: Uint16Array
    } | undefined

    const runLocalNode = (
      kind: string,
      kid: number,
      occId: OccurrenceId,
      relStart: number,
      width: number,
      leading: number,
      trailing: number,
      absStart: number,
      storedAttr: string | undefined,
      target: RelativeDiagnostic[],
    ): string | undefined => {
      // (unclosed-tag & crossed-tags are collected once per chunk/container and paired in Tier 3)
      // 3. empty-tag (store chunk-relative offsets in data so localCache stays valid across baseOff shifts!)
      if ((kid < BUILTIN_KIND_COUNT ? EMPTY_CHECK_BY_KIND[kid] === 1 : EMPTY_CHECK_KINDS.has(kind)) && leading > 0 && width === leading + trailing) {
        target.push({ code: 'empty-tag', tier: 'local', severity: 'hint', message: `Empty [${kind}] tag has no visible content`, occurrenceId: occId, relStart, relEnd: relStart + width, nodeKind: kind, data: { __relRange: { start: relStart, end: relStart + width } } })
      }
      // 3b. empty [code] renders as literal text in osu! (BBCodeForDB::parseCode uses `.+?`)
      if (isOsuTarget && kind === 'code' && leading > 0 && trailing > 0 && width === leading + trailing) {
        target.push({ code: 'empty-tag', tier: 'local', severity: 'warning', message: 'Empty [code] tag renders as literal text in osu!', occurrenceId: occId, relStart, relEnd: relStart + width, nodeKind: 'code', data: { __relRange: { start: relStart, end: relStart + width } } })
      }
      // 4. deprecated-tag ([strike], [colour], [center]) with chunk-relative Fix-All offsets
      if (leading >= 8 && (kind === 'strikethrough' || kind === 'color' || kind === 'center')) {
        const probe = kind === 'color'
          ? source.charCodeAt(absStart + 5) // 'u'/'U' in [colour
          : kind === 'center'
            ? source.charCodeAt(absStart + 5) // 'e'/'E' in [center (vs 'r' in [centre)
            : source.charCodeAt(absStart + 2) // 't'/'T' in [strike
        if (
          (kind === 'color' && (probe === 117 || probe === 85)) ||
          (kind === 'center' && (probe === 101 || probe === 69)) ||
          (kind === 'strikethrough' && (probe === 116 || probe === 84))
        ) {
          const openTag = source.slice(absStart, absStart + Math.min(leading, 10))
          const dm = DEPRECATED_TAG_RE.exec(openTag)
          if (dm) {
            const spelling = dm[1].toLowerCase()
            const replacement = spelling === 'strike' ? 's' : spelling === 'center' ? 'centre' : 'color'
            const relOpenRange = { start: relStart + 1, end: relStart + 1 + spelling.length }
            const relCloseRange = trailing >= spelling.length + 3
              ? { start: relStart + width - trailing + 2, end: relStart + width - trailing + 2 + spelling.length }
              : null
            const breaksInOsu = isOsuTarget && (spelling === 'center' || spelling === 'colour')
            target.push({
              code: 'deprecated-tag',
              tier: 'local',
              severity: breaksInOsu ? 'warning' : 'info',
              message: breaksInOsu
                ? `Deprecated tag [${spelling}] is not recognized by osu!; use [${replacement}] instead`
                : `Deprecated tag [${spelling}]; use [${replacement}] instead`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
              nodeKind: kind,
              data: { spelling, replacement, __relOpenRange: relOpenRange, __relCloseRange: relCloseRange },
            })
          }
        }
      }
      // 4b. osu-uppercase-tag: osu! BBCode is strictly case-sensitive
      if (isOsuTarget && leading >= 3 && OSU_NATIVE_KINDS.has(kind)) {
        const openEnd = Math.min(leading, 20)
        let nameLen = 0
        let openUpper = false
        for (let i = 1; i < openEnd; i++) {
          const c = source.charCodeAt(absStart + i)
          if (c === 61 || c === 93 || c === 32) break
          if (c >= 65 && c <= 90) openUpper = true
          nameLen++
        }
        let closeUpper = false
        let closeNameLen = 0
        if (trailing >= 4) {
          const closeAbs = absStart + width - trailing
          const closeEnd = Math.min(trailing, 20)
          for (let i = 2; i < closeEnd; i++) {
            const c = source.charCodeAt(closeAbs + i)
            if (c === 93) break
            if (c >= 65 && c <= 90) closeUpper = true
            closeNameLen++
          }
        }
        if (openUpper || closeUpper) {
          const rawName = source.slice(absStart + 1, absStart + 1 + nameLen)
          const lowerName = rawName.toLowerCase()
          target.push({
            code: 'osu-uppercase-tag',
            tier: 'local',
            severity: 'warning',
            message: `[${rawName}] uses uppercase letters — osu! BBCode is case-sensitive and renders it as literal text`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
            nodeKind: kind,
            data: {
              spelling: rawName,
              replacement: lowerName,
              __relOpenRange: { start: relStart + 1, end: relStart + 1 + nameLen },
              __relCloseRange: closeNameLen > 0
                ? { start: relStart + width - trailing + 2, end: relStart + width - trailing + 2 + closeNameLen }
                : null,
            },
          })
        }
      }
      // 5. unsupported [font] in osu! (orphan-closing-tag & unknown-tag are paired in Tier 3 to respect [code] & literal pairs)
      if (dialect === 'osu' && kind === 'text' && width >= 4) {
        const c = source.charCodeAt(absStart)
        // Unicode whitespace (including BOM) is handled by the original trim.
        if ((c === 91 || c <= 32 || c >= 127) &&
            /^\[font(?:=|\])/i.test(source.slice(absStart, absStart + Math.min(width, 32)).trim())) {
          target.push({ code: 'UNSUPPORTED_TAG_IN_DIALECT', tier: 'local', severity: 'warning', message: `[font] is not supported in osu!`, occurrenceId: occId, relStart, relEnd: relStart + width })
        }
      }
      // 5b. nested-tags-in-code
      if (kind === 'code' && width > leading + trailing) {
        const inner = source.slice(absStart + leading, absStart + width - trailing)
        if (/\[\/?[a-z][a-z0-9_-]*(?:=[^\]]*)?\]/i.test(inner)) {
          target.push({
            code: 'nested-tags-in-code',
            tier: 'local',
            severity: 'info',
            message: 'BBCode tags inside [code] are rendered as literal text',
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: 'code',
          })
        }
      }
      if (kind === 'font' && dialect === 'osu') {
        target.push({ code: 'UNSUPPORTED_TAG_IN_DIALECT', tier: 'local', severity: 'warning', message: `[font] is not supported in osu!`, occurrenceId: occId, relStart, relEnd: relStart + leading })
      }
      // 5c. Miliastry extra tag osu! publishing outcome (never for Lyne, never for expanding tags)
      if (dialect === 'miliastry') {
        const outcomeCode = kid < BUILTIN_KIND_COUNT
          ? OSU_OUTCOME_BY_KIND[kid]
          : (() => {
              const o = osuPublishOutcomeFor(kind)
              return o === 'lost' ? 1 : o === 'image' ? 2 : 0
            })()
        if (outcomeCode === 1 || outcomeCode === 2) {
          const spanLen = leading > 0 ? leading : width
          const openHead = spanLen > 2 ? source.slice(absStart, absStart + Math.min(spanLen, 32)) : ''
          const tagLabel = (/^\[([a-z0-9_-]+)/i.exec(openHead)?.[1] ?? displayTagForKind(kind)).toLowerCase()
          if (outcomeCode === 1) {
            target.push({
              code: 'osu-tag-lost',
              tier: 'local',
              severity: 'info',
              message: `[${tagLabel}] is lost when published to osu!`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + spanLen,
              nodeKind: kind,
            })
          } else {
            target.push({
              code: 'osu-tag-becomes-image',
              tier: 'local',
              severity: 'info',
              message: `[${tagLabel}] becomes an image when published to osu!`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + spanLen,
              relImageEnd: relStart + width,
              nodeKind: kind,
            })
          }
        } else if (kind === 'composition' && leading > 0) {
          const spec = parseCompositionSpec(extractSourceTagSpec(source, absStart, leading))
          if (spec.mode === 'svg') {
            target.push({
              code: 'osu-tag-becomes-image',
              tier: 'local',
              severity: 'info',
              message: '[composition] becomes an image when published to osu!',
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
              relImageEnd: relStart + width,
              nodeKind: 'composition',
            })
          }
        }
        // 5d. Boxes and vertical alignment: an image shows them, osu! text cannot.
        if ((kind === 'composition' || kind === 'pane') && leading > 0) {
          const spec = extractSourceTagSpec(source, absStart, leading)
          const attrs = imageOnlyLayoutAttrs(kind, spec).join(', ')
          if (attrs !== '' && !(kind === 'composition' && parseCompositionSpec(spec).mode === 'svg')) {
            target.push({
              code: 'osu-needs-image',
              tier: 'local',
              severity: 'info',
              message: `Only an [svg] can show this in osu!: ${attrs}`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
              nodeKind: kind,
              data: { attrs },
            })
          }
        }
      }
      // 6. unknown-tag (respecting VNextPluginRegistry)
      if (kind === 'custom' && leading > 0) {
        const openTag = source.slice(absStart, absStart + leading)
        const tagName = /^\[([a-z0-9_-]+)/i.exec(openTag)?.[1] ?? ''
        if (tagName && !options.pluginRegistry?.hasTag(tagName)) {
          target.push({ code: 'unknown-tag', tier: 'local', severity: 'warning', message: `Unknown tag [${tagName}]`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        }
      }
      // 7. box-missing-equals (only [box] requires '='; [spoilerbox] forbids '=')
      if (kind === 'box' && leading > 0) {
        const hasFastEq = storedAttr === undefined && leading >= 6 &&
          source.charCodeAt(absStart + 4) === 61 /* = */
        if (!hasFastEq) {
          const attr = storedAttr ?? extractSourceAttrText(source, absStart, leading)
          if (!attr) {
            const openTag = source.slice(absStart, absStart + leading)
            target.push({
              code: 'box-missing-equals',
              tier: 'local',
              severity: 'warning',
              message: `[box] without '=' title does not collapse in osu!`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
              data: openTag.endsWith(']') ? { openTag, __relRange: { start: relStart, end: relStart + leading } } : undefined,
            })
          }
        }
      }
      // 7b. osu-titled-spoilerbox: [spoilerbox=Title] does not exist in osu!
      if (isOsuTarget && kind === 'spoilerbox' && leading > 12) {
        const attr = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        if (attr) {
          const hasClose = trailing === 13 && source.slice(absStart + width - trailing, absStart + width).toLowerCase() === '[/spoilerbox]'
          target.push({
            code: 'osu-titled-spoilerbox',
            tier: 'local',
            severity: dialect === 'osu' ? 'warning' : 'info',
            message: '[spoilerbox=...] does not exist in osu! — use [box=...] instead',
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
            nodeKind: 'spoilerbox',
            data: hasClose
              ? {
                  __relSpoilerOpen: { start: relStart, end: relStart + 11 },
                  __relSpoilerClose: { start: relStart + width - trailing, end: relStart + width },
                }
              : undefined,
          })
        }
      }
      // 8. color: hash-before-token, unresolved-token, INVALID_COLOR
      if (kind === 'color' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const rawAfterEq = raw ? (raw.startsWith('=') ? raw.slice(1) : raw) : ''
        const val = rawAfterEq.trim()
        if (val.startsWith('#$')) {
          target.push({ code: 'hash-before-token', tier: 'local', severity: 'warning', message: `Remove '#' before design token '${val.slice(1)}'`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        } else if (val.startsWith('$')) {
          const resolved = tokenResolver ? resolveTokenValue(val, tokenResolver) : undefined
          if (!resolved || resolved === val) {
            target.push({ code: 'unresolved-token', tier: 'local', severity: 'warning', message: `Unresolved design token '${val}'`, occurrenceId: occId, relStart, relEnd: relStart + leading, data: { token: val } })
          }
        } else if (val) {
          const valid = isOsuTarget ? osuCssColor(rawAfterEq) !== null : sanitizeColor(val) !== null
          if (!valid) {
            target.push({
              code: 'INVALID_COLOR',
              tier: 'local',
              severity: 'warning',
              message: isOsuTarget
                ? `Invalid osu! color '${rawAfterEq}' (osu! requires #RRGGBB or a CSS color name)`
                : `Invalid color value '${val}'`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
              data: { value: isOsuTarget ? rawAfterEq : val },
            })
          }
        } else if (isOsuTarget) {
          target.push({ code: 'INVALID_COLOR', tier: 'local', severity: 'warning', message: 'Missing color value in [color]', occurrenceId: occId, relStart, relEnd: relStart + leading })
        }
        return val
      }
      // 9. font_size: INVALID_SIZE, SIZE_EXCEEDS_DIALECT_CAP
      if (kind === 'font_size' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const rawAfterEq = raw ? (raw.startsWith('=') ? raw.slice(1) : raw) : ''
        const val = rawAfterEq.trim()
        const resolved = tokenResolver ? (resolveTokenValue(val, tokenResolver) ?? val) : val
        const safe = isOsuTarget
          ? (/^\d+$/.test(resolved) && (val.startsWith('$') || rawAfterEq === val) ? resolved : null)
          : sanitizeFontSize(resolved)
        if (!safe) {
          target.push({
            code: 'INVALID_SIZE',
            tier: 'local',
            severity: 'warning',
            message: isOsuTarget
              ? `Invalid osu! [size] value '${rawAfterEq}' (must be an integer)`
              : `Invalid [size] value '${val}'`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
            data: { value: isOsuTarget ? rawAfterEq : val },
          })
        } else if (maxSize !== null && Number(safe) > maxSize) {
          target.push({ code: 'SIZE_EXCEEDS_DIALECT_CAP', tier: 'local', severity: 'info', message: `[size=${safe}] exceeds ${dialect} cap of ${maxSize}`, occurrenceId: occId, relStart, relEnd: relStart + leading, data: { value: Number(safe), max: maxSize } })
        }
      }
      // 9b. osu-multiline-tag: BBCodeForDB parses these without /s (dotall), so any newline renders literal tags
      if (isOsuTarget && ONE_LINE_KINDS.has(kind) && width > leading + trailing) {
        const body = source.slice(absStart + leading, absStart + width - trailing)
        if (body.indexOf('\n') !== -1 || body.indexOf('\r') !== -1) {
          const tagLabel = displayTagForKind(kind)
          target.push({
            code: 'osu-multiline-tag',
            tier: 'local',
            severity: 'warning',
            message: `[${tagLabel}] cannot span multiple lines in osu! — it renders as literal text`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: kind,
          })
        }
      }
      // 10. url / email: url-markdown-link, unicode-url, empty-link, invalid-url-protocol
      if ((kind === 'url' || kind === 'email') && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const attrVal = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
        const bodyVal = source.slice(absStart + leading, absStart + width - trailing).trim()
        const targetUrl = attrVal || bodyVal
        if (kind === 'url' && attrVal && (attrVal.includes('[') || attrVal.includes(']('))) {
          const idx = source.slice(absStart, absStart + leading).indexOf(attrVal)
          const rStart = idx >= 0 ? relStart + idx : relStart
          const rEnd = idx >= 0 ? rStart + attrVal.length : relStart + leading
          const recovered = intendedMarkdownUrl(attrVal)
          target.push({
            code: 'url-markdown-link',
            tier: 'local',
            severity: 'error',
            message: 'This link carries Markdown ([text](address)): osu! cuts the address at the first "]", so the link breaks',
            occurrenceId: occId,
            relStart: rStart,
            relEnd: rEnd,
            nodeKind: 'url',
            data: recovered && idx >= 0 ? { __relRange: { start: rStart, end: rEnd }, url: recovered } : undefined,
          })
        } else if (kind === 'url' && hasNonAsciiInSource(source, absStart, absStart + width)) {
          const edits = findStyledUrlsRel(source.slice(absStart, absStart + width), relStart)
          if (edits.length > 0) {
            target.push({
              code: 'unicode-url',
              tier: 'local',
              severity: 'error',
              message: 'Address written in styled Unicode letters — osu! only recognises plain ASCII https://',
              occurrenceId: occId,
              relStart: edits[0].start,
              relEnd: edits[edits.length - 1].end,
              nodeKind: 'url',
              data: { __relEdits: edits },
            })
          }
        }
        if (!targetUrl || (isOsuTarget && !bodyVal)) {
          target.push({ code: 'empty-link', tier: 'local', severity: 'warning', message: `Empty [${kind}] link`, occurrenceId: occId, relStart, relEnd: relStart + width })
        } else if (kind === 'url') {
          const protoOk = isOsuTarget ? OSU_URL_RE.test(targetUrl) : /^(?:https?:\/\/|mailto:|\/|#)/i.test(targetUrl)
          if (!protoOk && !(attrVal && (attrVal.includes('[') || attrVal.includes('](')))) {
            target.push({
              code: 'invalid-url-protocol',
              tier: 'local',
              severity: 'warning',
              message: isOsuTarget
                ? `Invalid osu! URL '${targetUrl.slice(0, 32)}' (must start with http://, https://, or ftp://)`
                : `Unsafe or invalid URL protocol in '${targetUrl.slice(0, 32)}'`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
            })
          }
        } else if (kind === 'email' && isOsuTarget && !OSU_EMAIL_RE.test(targetUrl)) {
          target.push({
            code: 'invalid-url-protocol',
            tier: 'local',
            severity: 'warning',
            message: `Invalid email address '${targetUrl.slice(0, 32)}' for osu! [email]`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
          })
        }
      }
      // 10b. image: osu! [img] rejects attributes, empty body, '[' or nested tags, newlines, styled Unicode URLs
      if (isOsuTarget && kind === 'image' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const body = source.slice(absStart + leading, absStart + width - trailing)
        if (raw) {
          target.push({
            code: 'osu-invalid-img',
            tier: 'local',
            severity: 'warning',
            message: '[img=...] attributes are not supported in osu! — it renders as literal text',
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
            nodeKind: 'image',
          })
        } else if (body.length === 0) {
          target.push({
            code: 'osu-invalid-img',
            tier: 'local',
            severity: 'warning',
            message: 'Empty [img] tag renders as literal text in osu!',
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: 'image',
          })
        } else if (body.indexOf('[') !== -1) {
          target.push({
            code: 'osu-invalid-img',
            tier: 'local',
            severity: 'warning',
            message: "[img] cannot contain '[' or nested tags in osu! — it renders as literal text",
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: 'image',
          })
        } else if (body.indexOf('\n') !== -1 || body.indexOf('\r') !== -1) {
          target.push({
            code: 'osu-invalid-img',
            tier: 'local',
            severity: 'warning',
            message: '[img] URL contains a line break and breaks in osu!',
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: 'image',
          })
        } else if (hasNonAsciiInSource(source, absStart + leading, absStart + width - trailing)) {
          const edits = findStyledUrlsRel(body, relStart + leading)
          if (edits.length > 0) {
            target.push({
              code: 'unicode-url',
              tier: 'local',
              severity: 'error',
              message: 'Image URL written in styled Unicode letters — osu! only recognises plain ASCII https://',
              occurrenceId: occId,
              relStart: edits[0].start,
              relEnd: edits[edits.length - 1].end,
              nodeKind: 'image',
              data: { __relEdits: edits },
            })
          }
        }
      }
      // 10c. quote: osu! requires double quotes around author ([quote="Author"])
      if (isOsuTarget && kind === 'quote' && leading > 7) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        if (raw && !OSU_QUOTE_ATTR_RE.test(raw)) {
          target.push({
            code: 'osu-invalid-quote',
            tier: 'local',
            severity: 'warning',
            message: '[quote=...] requires double quotes in osu! (use [quote="Author"])',
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
            nodeKind: 'quote',
          })
        }
      }
      // 10d. profile: osu! [profile=ID] requires numeric ID and non-empty username
      if (isOsuTarget && kind === 'profile' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const idVal = raw ? (raw.startsWith('=') ? raw.slice(1) : raw) : ''
        const bodyLen = width - leading - trailing
        if (raw && !/^[0-9]+$/.test(idVal)) {
          target.push({
            code: 'osu-invalid-profile',
            tier: 'local',
            severity: 'warning',
            message: `[profile=${idVal}] requires a numeric user ID in osu!`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
            nodeKind: 'profile',
          })
        } else if (bodyLen <= 0) {
          target.push({
            code: 'osu-invalid-profile',
            tier: 'local',
            severity: 'warning',
            message: 'Empty [profile] tag renders as literal text in osu!',
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: 'profile',
          })
        }
      }
      // 10e. imagemap: strict osu! BBCodeFromDB grammar validation + unicode-url check
      if (isOsuTarget && kind === 'imagemap' && leading > 0 && trailing > 0) {
        const rawBody = source.slice(absStart + leading, absStart + width - trailing)
        const unified = rawBody.indexOf('\r') !== -1 ? rawBody.replace(/\r\n?/g, '\n') : rawBody
        if (hasNonAsciiInSource(source, absStart + leading, absStart + width - trailing)) {
          const edits = findStyledUrlsRel(rawBody, relStart + leading)
          if (edits.length > 0) {
            target.push({
              code: 'unicode-url',
              tier: 'local',
              severity: 'error',
              message: 'Imagemap URL written in styled Unicode letters — osu! renders the whole [imagemap] as raw text',
              occurrenceId: occId,
              relStart: edits[0].start,
              relEnd: edits[edits.length - 1].end,
              nodeKind: 'imagemap',
              data: { __relEdits: edits },
            })
          }
        }
        // Miliastry's osu! exporter normalizes leading/trailing newlines around [imagemap],
        // whereas raw osu! BBCode requires them verbatim.
        const toTest = dialect === 'miliastry'
          ? `${unified.startsWith('\n') ? '' : '\n'}${unified}${unified.endsWith('\n') ? '' : '\n'}`
          : unified
        if (!OSU_IMAGEMAP_BODY_RE.test(toTest)) {
          let detail = 'Invalid [imagemap] syntax — osu! renders the entire block as literal text'
          if (dialect === 'osu' && (!unified.startsWith('\n') || !unified.endsWith('\n'))) {
            detail = '[imagemap] must start and end on its own line in osu! — otherwise it renders as literal text'
          }
          target.push({
            code: 'osu-invalid-imagemap',
            tier: 'local',
            severity: 'warning',
            message: detail,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: 'imagemap',
          })
        }
      }
      return undefined
    }

    // ── Tier 2: Contextual Rules (depend on AncestorContext!) ──
    const runContextualNode = (
      kind: string,
      occId: OccurrenceId,
      relStart: number,
      width: number,
      leading: number,
      trailing: number,
      baseOff: Utf16Offset,
      attrText: string | undefined,
      ctx: AncestorContext,
      target: RelativeDiagnostic[],
    ) => {
      // 11. redundant-nesting & osu-nested-alignment
      const fBit = FMT_BIT[kind]
      if (fBit && (ctx.activeFormattingMask & fBit) !== 0) {
        if (isOsuTarget && (fBit & ALIGN_FMT_MASK) !== 0) {
          const tagLabel = displayTagForKind(kind)
          target.push({
            code: 'osu-nested-alignment',
            tier: 'contextual',
            severity: 'warning',
            message: `[${tagLabel}] inside another [${tagLabel}] breaks in osu! — the first closer ends the outer tag and prints literal tags`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: kind,
            data: leading > 0 && trailing > 0
              ? {
                  __relOpenRange: { start: relStart, end: relStart + leading },
                  __relCloseRange: { start: relStart + width - trailing, end: relStart + width },
                }
              : undefined,
          })
        } else {
          const tagLabel = displayTagForKind(kind)
          target.push({
            code: 'redundant-nesting',
            tier: 'contextual',
            severity: isOsuTarget ? 'warning' : 'info',
            message: isOsuTarget
              ? `Nested [${tagLabel}] breaks in osu! — osu! pairs the outer tag with the first closer and prints literal tags`
              : `Redundant nested [${kind}]`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: kind,
            data: leading > 0 && trailing > 0
              ? {
                  name: tagLabel,
                  __relOpenRange: { start: relStart, end: relStart + leading },
                  __relCloseRange: { start: relStart + width - trailing, end: relStart + width },
                }
              : undefined,
          })
        }
      }
      // 12. nested-structure & osu non-nesting tags ([size], [notice], [c])
      const sBit = STRUCT_BIT[kind]
      if (sBit && sBit !== STRUCT_BIT.composition && (ctx.activeStructureMask & sBit) !== 0) {
        if (sBit === STRUCT_BIT.color) {
          // Miliastry's osu! exporter splits outer [color] around inner [color]; only raw osu! breaks.
          if (dialect === 'osu') {
            target.push({
              code: 'osu-unsupported-nesting',
              tier: 'contextual',
              severity: 'warning',
              message: '[color] inside another [color] breaks in osu! and deletes the inner text',
              occurrenceId: occId,
              relStart,
              relEnd: relStart + width,
              nodeKind: kind,
            })
          }
        } else if ((sBit & OSU_NON_NESTING_STRUCT_MASK) !== 0) {
          if (isOsuTarget) {
            const tagLabel = displayTagForKind(kind)
            let message = `[${tagLabel}] inside another [${tagLabel}] cannot be published to osu! — the inner tag is printed as text and steals the outer closing tag`
            let data: { inner: number; outer: number; composed: number; px: string } | undefined
            if (kind === 'font_size' && dialect === 'miliastry') {
              const rawAttr = attrText ?? (leading > 0 ? extractSourceAttrText(source, baseOff + relStart, leading) : undefined)
              const innerPct = parseFontSizePct(rawAttr)
              if (innerPct !== null) {
                const composed = Number(clampFontSizeValue(String(Math.round((ctx.outerSizePct * innerPct) / 100)), 'osu'))
                const px = ((14 * composed) / 100).toFixed(1).replace(/\.0$/, '')
                message = `Nested [size=${innerPct}] inside [size=${ctx.outerSizePct}] breaks in raw osu! — Miliastry exports it flattened as [size=${composed}] (${px}px)`
                data = { inner: innerPct, outer: ctx.outerSizePct, composed, px }
              }
            }
            target.push({
              code: 'osu-unsupported-nesting',
              tier: 'contextual',
              severity: 'warning',
              message,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + width,
              nodeKind: kind,
              data,
            })
          }
        } else {
          target.push({ code: 'nested-structure', tier: 'contextual', severity: 'warning', message: `Nested [${kind}] inside [${kind}]`, occurrenceId: occId, relStart, relEnd: relStart + width, nodeKind: kind })
        }
      }
      // 13. osu-unsupported-nesting (block inside inline wrapper — HTMLPurifier drops <span> styles / breaks <a> links)
      if (isOsuTarget && ctx.inlineMask !== 0) {
        const spanBreak = (ctx.inlineMask & INLINE_BIT_SPAN) !== 0 && BLOCKS_CUT_BY_SPAN.has(kind)
        const linkBreak = (ctx.inlineMask & INLINE_BIT_LINK) !== 0 && BLOCKS_CUT_BY_LINK.has(kind)
        const fmtBreak = (ctx.inlineMask & INLINE_BIT_FMT) !== 0 && BLOCKS_CUT_BY_FORMAT.has(kind)
        const headingBreak = (ctx.inlineMask & INLINE_BIT_HEADING) !== 0 && kind !== 'heading' && BLOCKS_CUT_BY_SPAN.has(kind)
        if (spanBreak || linkBreak || fmtBreak || headingBreak) {
          const tagLabel = displayTagForKind(kind)
          const msg = headingBreak
            ? `Block [${tagLabel}] inside [heading] takes its text out of the heading in osu! (put the heading inside [${tagLabel}])`
            : spanBreak
            ? `Block [${tagLabel}] inside [color]/[size]/[spoiler] loses its formatting in osu! (HTMLPurifier closes <span> before the block)`
            : linkBreak
              ? `[${tagLabel}] inside [url]/[email] breaks links in osu! (nested <a> is stripped by HTMLPurifier)`
              : `Block [${tagLabel}] nested inside inline tag in osu!`
          target.push({
            code: 'osu-unsupported-nesting',
            tier: 'contextual',
            severity: 'warning',
            message: msg,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + width,
            nodeKind: kind,
          })
        }
      }
      // 14. nesting-too-deep
      if (ctx.depth > 16) {
        target.push({ code: 'nesting-too-deep', tier: 'contextual', severity: 'warning', message: `Nesting depth ${ctx.depth} exceeds recommended limit (16)`, occurrenceId: occId, relStart, relEnd: relStart + width, data: { depth: ctx.depth, max: 16 } })
      }
      // 15. max-quote-depth
      if (kind === 'quote' && ctx.quoteDepth >= 3) {
        target.push({ code: 'max-quote-depth', tier: 'contextual', severity: 'warning', message: `Quote nesting depth ${ctx.quoteDepth + 1} exceeds osu! limit (3)`, occurrenceId: occId, relStart, relEnd: relStart + width })
      }
      // 16. osu-composition-overflow — explicit [composition width=N] wider than its enclosing osu! container
      if (isOsuTarget && kind === 'composition' && leading > 0) {
        const rawSpec = extractSourceTagSpec(source, baseOff + relStart, leading)
        const spec = parseCompositionSpec(rawSpec, ctx.osuWidth)
        if (spec.width > ctx.osuWidth) {
          target.push({
            code: 'osu-composition-overflow',
            tier: 'contextual',
            severity: 'warning',
            message: `In osu!, this [composition] (${spec.width}px) is wider than its container (${ctx.osuWidth}px) — columns will wrap onto new lines`,
            occurrenceId: occId,
            relStart,
            relEnd: relStart + leading,
            nodeKind: 'composition',
            data: {
              width: spec.width,
              availableWidth: ctx.osuWidth,
              __relOpenRange: { start: relStart, end: relStart + leading },
            },
          })
        }
      }
      // 16b. standalone [pane] outside [composition] is lost when published to osu!
      if (dialect === 'miliastry' && kind === 'pane' && (ctx.activeStructureMask & STRUCT_BIT.composition) === 0) {
        const spanLen = leading > 0 ? leading : width
        target.push({
          code: 'osu-tag-lost',
          tier: 'contextual',
          severity: 'info',
          message: '[pane] is lost when published to osu!',
          occurrenceId: occId,
          relStart,
          relEnd: relStart + spanLen,
          nodeKind: 'pane',
        })
      }
    }

    type ActiveColorRun = { hexes: string[]; firstOccId: OccurrenceId; firstAbsStart: Utf16Offset; lastAbsEnd: Utf16Offset }
    const flushAbsColorRun = (run: ActiveColorRun | null): null => {
      if (run && run.hexes.length >= 3 && isVNextCollapsibleColorSequence(run.hexes, false, 0.6)) {
        localCount++
        out.push({
          code: 'collapsible-gradient',
          tier: 'local',
          severity: 'info',
          message: `Sequence of ${run.hexes.length} colors can be collapsed into [gradient]`,
          occurrenceId: run.firstOccId,
          start: run.firstAbsStart,
          end: run.lastAbsEnd,
          nodeKind: 'color',
        })
      }
      return null
    }

    const analyzeChunk = (
      chunk: VNextSyntaxChunk,
      baseOff: Utf16Offset,
      incomingCtx: AncestorContext,
      containerRunBox: { current: ActiveColorRun | null },
    ) => {
      const n = chunk.rowCount
      const cols = readChunkColumnsInternal(chunk)
      const cKindIds = cols.kindIds
      const cStartDelta = cols.startDelta
      const cWidth = cols.width
      const cLeading = cols.leading
      const cTrailing = cols.trailing
      const cParentDelta = cols.parentDelta
      const cSubtreeSize = cols.subtreeSize
      const cRootSlots = cols.rootSlots
      const cOccIds = cols.occIds
      const cAttrTexts = cols.attrTexts
      const occMin = chunk.occMin
      const occContig = chunk.occContiguous
      const hasColors = (chunk.flagsMask & VNEXT_FLAG_HAS_COLOR) !== 0
      const hasUnbalanced = (chunk.extFlagsMask & VNEXT_EXT_HAS_UNBALANCED) !== 0
      const hasLiteralBrackets = (chunk.extFlagsMask & VNEXT_EXT_HAS_LITERAL_BRACKET) !== 0
      const localKey = `${chunk.chunkId as ChunkId}:${configKey}`
      let localEntry = cacheLocal ? this.localCache.get(localKey, pass) : undefined

      if (localEntry !== undefined) {
        localChunksReused++
        // Re-hydrate chunk-relative literal openers/closers in O(literals) instead of O(chunk.rowCount)!
        for (let i = 0; i < localEntry.literalOpeners.length; i++) {
          const op = localEntry.literalOpeners[i]
          literalOpeners.push({ occId: op.occId, tagName: op.tagName, start: baseOff + op.relStart, end: baseOff + op.relEnd, nameStart: baseOff + op.relNameStart, nameEnd: baseOff + op.relNameEnd })
        }
        for (let i = 0; i < localEntry.literalClosers.length; i++) {
          const cl = localEntry.literalClosers[i]
          literalClosers.push({ occId: cl.occId, tagName: cl.tagName, start: baseOff + cl.relStart, end: baseOff + cl.relEnd, nameStart: baseOff + cl.relNameStart, nameEnd: baseOff + cl.relNameEnd })
        }
        // Only walk chunk rows for TagBalance if TagBalance is NOT cached AND this chunk has unbalanced tags!
        if (newTagBalance && hasUnbalanced) {
          const inCodeSlot = inCodeWork.length >= n ? inCodeWork : (inCodeWork = new Uint8Array(n))
          for (let slot = 0; slot < n; slot++) {
            const kind = kinds[cKindIds[slot]]
            const pDelta = cParentDelta[slot]
            const parentInCode = pDelta === 0 ? 0 : inCodeSlot[slot - pDelta]
            inCodeSlot[slot] = parentInCode || (kind === 'code' ? 1 : 0)
            if (parentInCode === 0) {
              const l = cLeading[slot]
              const t = cTrailing[slot]
              if (kind === 'discarded_tag' || (l > 0 && t === 0)) {
                const occId = (occContig || cOccIds === null ? occMin + slot : cOccIds[slot]) as OccurrenceId
                newTagBalance.record(rev.source, kind, occId, baseOff + cStartDelta[slot], cWidth[slot], l, t)
              }
            }
          }
        }
        // Cross-chunk direct-child color runs: iterate ONLY chunk.rootCount (top-level roots), NOT all chunk.rowCount!
        if ((chunk.extFlagsMask & VNEXT_EXT_HAS_ROOT_COLOR) !== 0 || containerRunBox.current !== null) {
          for (let r = 0; r < chunk.rootCount; r++) {
            const slot = cRootSlots[r]
            const kid = cKindIds[slot]
            const kind = kinds[kid]
            const absStart = baseOff + cStartDelta[slot]
            const w = cWidth[slot]
            if (kid === VNEXT_KIND_COLOR || kind === 'color') {
              const rawAttr = cAttrTexts?.get(slot) ?? extractSourceAttrText(source, absStart, cLeading[slot])
              const hex = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr).trim().toLowerCase() : ''
              if (/^#[0-9a-f]{6}$/.test(hex)) {
                if (containerRunBox.current) {
                  containerRunBox.current.hexes.push(hex)
                  containerRunBox.current.lastAbsEnd = absStart + w
                } else {
                  const occId = (occContig || cOccIds === null ? occMin + slot : cOccIds[slot]) as OccurrenceId
                  containerRunBox.current = { hexes: [hex], firstOccId: occId, firstAbsStart: absStart, lastAbsEnd: absStart + w }
                }
              } else {
                containerRunBox.current = flushAbsColorRun(containerRunBox.current)
              }
            } else if (containerRunBox.current && (kind !== 'text' || source.slice(absStart, absStart + w).trim().length > 0)) {
              containerRunBox.current = flushAbsColorRun(containerRunBox.current)
            }
          }
        }
      } else {
        // FUSED SINGLE PASS: local rules + literal openers/closers + TagBalance + chunk-internal & cross-chunk color runs!
        localChunksAnalyzed++
        const list: RelativeDiagnostic[] = []
        let chunkLitOpen: RelativeLiteralTag[] | null = null
        let chunkLitClose: RelativeLiteralTag[] | null = null
        const needInCode = hasLiteralBrackets || (newTagBalance !== undefined && hasUnbalanced)
        const inCodeSlot = needInCode ? (inCodeWork.length >= n ? inCodeWork : (inCodeWork = new Uint8Array(n))) : inCodeWork
        let siblingColorRuns: Map<number, { hexes: string[]; firstSlot: number; firstRelStart: number; lastRelEnd: number }> | null = null
        const flushColorRun = (pSlot: number) => {
          const run = siblingColorRuns?.get(pSlot)
          if (!run) return
          if (run.hexes.length >= 3 && isVNextCollapsibleColorSequence(run.hexes, false, 0.6)) {
            const firstSlot = run.firstSlot
            const occId = (occContig || cOccIds === null ? occMin + firstSlot : cOccIds[firstSlot]) as OccurrenceId
            list.push({
              code: 'collapsible-gradient',
              tier: 'local',
              severity: 'info',
              message: `Sequence of ${run.hexes.length} colors can be collapsed into [gradient]`,
              occurrenceId: occId,
              relStart: run.firstRelStart,
              relEnd: run.lastRelEnd,
              nodeKind: 'color',
            })
          }
          siblingColorRuns!.delete(pSlot)
        }

        for (let slot = 0; slot < n; slot++) {
          const kid = cKindIds[slot]
          const kind = kinds[kid]
          const s = cStartDelta[slot]
          const w = cWidth[slot]
          const l = cLeading[slot]
          const t = cTrailing[slot]
          const absStart = baseOff + s
          const pDelta = cParentDelta[slot]
          const pSlot = pDelta === 0 ? -1 : slot - pDelta
          const occId = (occContig || cOccIds === null ? occMin + slot : cOccIds[slot]) as OccurrenceId
          if (needInCode) {
            const parentInCode = pDelta === 0 ? 0 : inCodeSlot[pSlot]
            inCodeSlot[slot] = parentInCode || (kind === 'code' ? 1 : 0)
            if (parentInCode === 0) {
              if (hasLiteralBrackets && kind === 'text' && w >= 3 && w <= 512) {
                const c0 = source.charCodeAt(absStart)
                if (c0 === 91 /* [ */ || (c0 <= 32 && w <= 64)) {
                  const raw = source.slice(absStart, absStart + w)
                  const om = c0 === 91 ? LITERAL_OPEN_RE.exec(raw) : null
                  if (om && !options.pluginRegistry?.hasTag(om[1])) {
                    const tagName = om[1].toLowerCase()
                    ;(chunkLitOpen ??= []).push({ occId, tagName, relStart: s, relEnd: s + w, relNameStart: s + 1, relNameEnd: s + 1 + om[1].length })
                    literalOpeners.push({ occId, tagName, start: absStart, end: absStart + w, nameStart: absStart + 1, nameEnd: absStart + 1 + om[1].length })
                  } else if (w <= 64) {
                    const cm = CLOSING_NAME_RE.exec(raw.trim())
                    if (cm) {
                      const trimLead = raw.indexOf('[')
                      const relCStart = s + (trimLead >= 0 ? trimLead : 0)
                      const tagName = cm[1].toLowerCase()
                      ;(chunkLitClose ??= []).push({ occId, tagName, relStart: relCStart, relEnd: relCStart + cm[0].length, relNameStart: relCStart + 2, relNameEnd: relCStart + 2 + cm[1].length })
                      literalClosers.push({ occId, tagName, start: baseOff + relCStart, end: baseOff + relCStart + cm[0].length, nameStart: baseOff + relCStart + 2, nameEnd: baseOff + relCStart + 2 + cm[1].length })
                    }
                  }
                }
              } else if (newTagBalance && hasUnbalanced && (kind === 'discarded_tag' || (l > 0 && t === 0))) {
                newTagBalance.record(rev.source, kind, occId, absStart, w, l, t)
              }
            }
          }

          // Short text cannot trigger [font] (the only local rule on text).
          const colorVal = kind === 'text' && (dialect !== 'osu' || w < 4 || !hasLiteralBrackets) ? undefined : runLocalNode(
            kind, kid, occId, s, w, l, t,
            absStart, cAttrTexts?.get(slot), list,
          )

          // Reuse `colorVal` extracted ONCE in `runLocalNode` for both cross-chunk & chunk-internal gradient runs!
          if (pDelta === 0) {
            if (kid === VNEXT_KIND_COLOR || kind === 'color') {
              const hex = (colorVal ?? '').toLowerCase()
              if (hex.length === 7 && /^#[0-9a-f]{6}$/.test(hex)) {
                if (containerRunBox.current) {
                  containerRunBox.current.hexes.push(hex)
                  containerRunBox.current.lastAbsEnd = absStart + w
                } else {
                  containerRunBox.current = { hexes: [hex], firstOccId: occId, firstAbsStart: absStart, lastAbsEnd: absStart + w }
                }
              } else {
                containerRunBox.current = flushAbsColorRun(containerRunBox.current)
              }
            } else if (containerRunBox.current && (kind !== 'text' || source.slice(absStart, absStart + w).trim().length > 0)) {
              containerRunBox.current = flushAbsColorRun(containerRunBox.current)
            }
          } else if (hasColors) {
            if (kid === VNEXT_KIND_COLOR || kind === 'color') {
              const hex = (colorVal ?? '').toLowerCase()
              if (hex.length === 7 && /^#[0-9a-f]{6}$/.test(hex)) {
                siblingColorRuns ??= new Map()
                const existing = siblingColorRuns.get(pSlot)
                if (existing) {
                  existing.hexes.push(hex)
                  existing.lastRelEnd = s + w
                } else {
                  siblingColorRuns.set(pSlot, { hexes: [hex], firstSlot: slot, firstRelStart: s, lastRelEnd: s + w })
                }
              } else {
                flushColorRun(pSlot)
              }
            } else if (siblingColorRuns?.has(pSlot) && (kind !== 'text' || source.slice(absStart, absStart + w).trim().length > 0)) {
              flushColorRun(pSlot)
            }
          }
        }
        if (siblingColorRuns !== null) {
          for (const pSlot of siblingColorRuns.keys()) flushColorRun(pSlot)
        }
        localEntry = {
          diagnostics: list,
          literalOpeners: chunkLitOpen ?? EMPTY_LITERAL_TAGS,
          literalClosers: chunkLitClose ?? EMPTY_LITERAL_TAGS,
        }
        if (cacheLocal) this.localCache.admit(localKey, localEntry, pass)
      }
      const localList = localEntry.diagnostics

      // B. Contextual cache: keyed by (chunkId, configKey, ancestorContextKey) — SUFFICIENT!
      const ctxKey = `${localKey}:${ancestorContextKey(incomingCtx)}`
      let ctxList = this.contextualCache.get(ctxKey, pass)
      if (ctxList !== undefined) {
        contextualChunksReused++
      } else {
        contextualChunksAnalyzed++
        const list: RelativeDiagnostic[] = []
        if (!contextWork || contextWork.depth.length < n) {
          contextWork = {
            depth: new Uint16Array(n),
            quote: new Uint16Array(n),
            fmt: new Uint8Array(n),
            struct: new Uint16Array(n),
            inline: new Uint8Array(n),
            osuWidth: new Uint16Array(n),
            sizePct: new Uint16Array(n),
          }
        }
        const {
          depth: sDepth,
          quote: sQuote,
          fmt: sFmt,
          struct: sStruct,
          inline: sInline,
          osuWidth: sOsuWidth,
          sizePct: sSizePct,
        } = contextWork
        const incDepth = incomingCtx.depth
        const incQuote = incomingCtx.quoteDepth
        const incFmt = incomingCtx.activeFormattingMask
        const incStruct = incomingCtx.activeStructureMask
        const incInline = incomingCtx.inlineMask
        const incOsuWidth = incomingCtx.osuWidth
        const incSizePct = incomingCtx.outerSizePct
        for (let slot = 0; slot < n; slot++) {
          const pd = cParentDelta[slot]
          const pSlot = pd === 0 ? -1 : slot - pd
          const depth = pSlot < 0 ? incDepth : sDepth[pSlot]
          const qDepth = pSlot < 0 ? incQuote : sQuote[pSlot]
          const fmtMask = pSlot < 0 ? incFmt : sFmt[pSlot]
          const structMask = pSlot < 0 ? incStruct : sStruct[pSlot]
          const inInline = pSlot < 0 ? incInline : sInline[pSlot]
          const osuWidth = pSlot < 0 ? incOsuWidth : sOsuWidth[pSlot]
          const outerSizePct = pSlot < 0 ? incSizePct : sSizePct[pSlot]
          const kid = cKindIds[slot]
          const kName = kinds[kid]
          const fBit = kid < BUILTIN_KIND_COUNT ? FMT_BIT_BY_KIND[kid] : (FMT_BIT[kName] ?? 0)
          const sBit = kid < BUILTIN_KIND_COUNT ? STRUCT_BIT_BY_KIND[kid] : (STRUCT_BIT[kName] ?? 0)
          const blockTargetMask = kid < BUILTIN_KIND_COUNT ? BLOCK_TARGET_MASK_BY_KIND[kid] : 0
          const isBlockInInline = isOsuTarget && (inInline & blockTargetMask) !== 0
          if (
            (fBit !== 0 && (fmtMask & fBit) !== 0) ||
            (sBit !== 0 && sBit !== STRUCT_BIT.composition && (structMask & sBit) !== 0) ||
            isBlockInInline ||
            depth > 16 ||
            (qDepth >= 3 && kName === 'quote') ||
            (isOsuTarget && kName === 'composition') ||
            (dialect === 'miliastry' && kName === 'pane' && (structMask & STRUCT_BIT.composition) === 0)
          ) {
            const occId = (occContig || cOccIds === null ? occMin + slot : cOccIds[slot]) as OccurrenceId
            runContextualNode(
              kName, occId, cStartDelta[slot], cWidth[slot], cLeading[slot], cTrailing[slot],
              baseOff, cAttrTexts?.get(slot),
              { depth, quoteDepth: qDepth, activeFormattingMask: fmtMask, activeStructureMask: structMask, inlineMask: inInline, osuWidth, outerSizePct },
              list,
            )
          }
          if (cSubtreeSize[slot] > 1) {
            sDepth[slot] = depth + 1
            sQuote[slot] = qDepth + (kName === 'quote' ? 1 : 0)
            sFmt[slot] = fmtMask | fBit
            sStruct[slot] = structMask | sBit
            sInline[slot] = inInline | (kid < BUILTIN_KIND_COUNT ? INLINE_BIT_BY_KIND[kid] : (INLINE_BIT_FOR_KIND[kName] ?? 0))
            sOsuWidth[slot] = nextOsuWidth(osuWidth, qDepth, kName)
            let nextSize = outerSizePct
            if (kName === 'font_size') {
              const rawAttr = cAttrTexts?.get(slot) ?? (cLeading[slot] > 0 ? extractSourceAttrText(source, baseOff + cStartDelta[slot], cLeading[slot]) : undefined)
              const pct = parseFontSizePct(rawAttr)
              if (pct !== null) nextSize = Math.max(10, Math.min(1000, Math.round((outerSizePct * pct) / 100)))
            }
            sSizePct[slot] = nextSize
          }
        }
        ctxList = list
        this.contextualCache.admit(ctxKey, ctxList, pass)
      }

      for (let i = 0; i < localList.length; i++) {
        const d = localList[i]
        localCount++
        if (d.relImageEnd !== undefined) imageSpans.push({ start: baseOff + d.relStart, end: baseOff + d.relImageEnd })
        out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: materializeDiagData(d.data, baseOff), related: d.related })
      }
      for (let i = 0; i < ctxList.length; i++) {
        const d = ctxList[i]
        contextualCount++
        out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: materializeDiagData(d.data, baseOff), related: d.related })
      }
    }

    const visit = (
      item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
      baseOff: Utf16Offset,
      ctx: AncestorContext,
      parentColorRun: { current: ActiveColorRun | null },
    ) => {
      // Exact O(1) monoidal subtree prune when incoming context is clean and no color run is open!
      if (
        canPruneClean &&
        parentColorRun.current === null &&
        ctx.depth === 0 &&
        ctx.quoteDepth === 0 &&
        ctx.activeFormattingMask === 0 &&
        ctx.activeStructureMask === 0 &&
        ctx.inlineMask === 0 &&
        (item.flagsMask & DIAG_DIRTY_FLAGS) === 0 &&
        (item.extFlagsMask & dirtyExt) === 0
      ) {
        return
      }
      if (item.kind === 'chunk') {
        analyzeChunk(item, baseOff, ctx, parentColorRun)
      } else if (item.kind === 'container') {
        const kind = kinds[item.kindId]
        // Direct container child breaks any active sibling color run unless it's a color container itself
        if (kind === 'color') {
          const rawAttr = item.attrText ?? extractSourceAttrText(source, baseOff, item.leading)
          const hex = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr).trim().toLowerCase() : ''
          if (/^#[0-9a-f]{6}$/.test(hex)) {
            if (parentColorRun.current) {
              parentColorRun.current.hexes.push(hex)
              parentColorRun.current.lastAbsEnd = baseOff + item.utf16Width
            } else {
              parentColorRun.current = { hexes: [hex], firstOccId: item.occurrenceId, firstAbsStart: baseOff, lastAbsEnd: baseOff + item.utf16Width }
            }
          } else {
            parentColorRun.current = flushAbsColorRun(parentColorRun.current)
          }
        } else if (kind !== 'document') {
          parentColorRun.current = flushAbsColorRun(parentColorRun.current)
        }

        const localTmp: RelativeDiagnostic[] = []
        const ctxTmp: RelativeDiagnostic[] = []
        newTagBalance?.record(rev.source, kind, item.occurrenceId, baseOff, item.utf16Width, item.leading, item.trailing)
        runLocalNode(kind, item.kindId, item.occurrenceId, 0, item.utf16Width, item.leading, item.trailing, baseOff, item.attrText, localTmp)
        if (kind !== 'document') runContextualNode(kind, item.occurrenceId, 0, item.utf16Width, item.leading, item.trailing, baseOff, item.attrText, ctx, ctxTmp)
        for (const d of localTmp) {
          localCount++
          if (d.relImageEnd !== undefined) imageSpans.push({ start: baseOff + d.relStart, end: baseOff + d.relImageEnd })
          out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: materializeDiagData(d.data, baseOff), related: d.related })
        }
        for (const d of ctxTmp) {
          contextualCount++
          out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: materializeDiagData(d.data, baseOff), related: d.related })
        }
        const sizePct = kind === 'font_size'
          ? parseFontSizePct(item.attrText ?? (item.leading > 0 ? extractSourceAttrText(source, baseOff, item.leading) : undefined))
          : null
        const childCtx = kind === 'document' ? ctx : pushAncestor(ctx, kind, sizePct)
        const ownColorRun: { current: ActiveColorRun | null } = { current: null }
        visit(item.body, baseOff + item.leading, childCtx, ownColorRun)
        ownColorRun.current = flushAbsColorRun(ownColorRun.current)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          visit(item.children[i], off, ctx, parentColorRun)
          off += item.children[i].utf16Width
        }
      }
    }

    const rootCtx: AncestorContext = {
      depth: 0,
      quoteDepth: 0,
      activeFormattingMask: 0,
      activeStructureMask: 0,
      inlineMask: 0,
      osuWidth: OSU_USERPAGE_WIDTH,
      outerSizePct: 100,
    }
    const rootColorRun: { current: ActiveColorRun | null } = { current: null }
    visit(rev.syntax.root, 0, rootCtx, rootColorRun)
    rootColorRun.current = flushAbsColorRun(rootColorRun.current)
    if (cacheLocal) this.localCache.finish(pass)
    this.contextualCache.finish(pass)

    if (imageSpans.length > 0) {
      // Spans come in source order and nest: keep the outermost ones, then
      // look each finding up among them.
      const roots: Utf16Span[] = []
      for (const span of imageSpans.sort((a, b) => a.start - b.start || b.end - a.end)) {
        if (roots.length === 0 || span.start >= roots[roots.length - 1].end) roots.push(span)
      }
      const insideImage = (start: Utf16Offset): boolean => {
        let lo = 0
        let hi = roots.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (roots[mid].start < start) lo = mid + 1
          else hi = mid
        }
        return lo > 0 && start < roots[lo - 1].end
      }
      let kept = 0
      for (const d of out) {
        if (OSU_READS_TAG_CODES.has(d.code) && insideImage(d.start)) {
          if (d.tier === 'local') localCount--
          else contextualCount--
        } else {
          out[kept++] = d
        }
      }
      out.length = kept
    }

    const tagBalance = cachedTagBalance ?? { revision: rev, index: newTagBalance!.finish() }
    this.tagBalance = tagBalance
    const beforeTagBalance = out.length
    tagBalance.index.appendDiagnostics(out, undefined, tagBalance.shift ? rev.syntax : undefined, tagBalance.shift ?? undefined)
    globalCount += out.length - beforeTagBalance

    // ── Tier 3b: Demoted known osu! tags vs truly unknown tags vs orphan closers ──
    // Literal leaves are in source order. Pop each tag's earliest closer,
    // skipping those that are too early for this and all subsequent leaves.
    const literalClosersByTag = new Map<string, (typeof literalClosers)[number][]>()
    for (let i = literalClosers.length - 1; i >= 0; i--) {
      const closer = literalClosers[i]
      const matches = literalClosersByTag.get(closer.tagName)
      if (matches) matches.push(closer)
      else literalClosersByTag.set(closer.tagName, [closer])
    }
    const usedLiteralClosers = new Set<(typeof literalClosers)[number]>()
    // Source may alternate several unknown spellings. Cache negative answers too,
    // but never keep a document-sized dictionary or retain it across passes.
    const suggestions = new Map<string, string | null>()
    const hasAncestorKindAt = (offset: Utf16Offset, targetKind: string): boolean => {
      let found = false
      visitAncestorsAtOffset(rev.syntax, offset, (k) => {
        if (k === targetKind) found = true
      })
      return found
    }

    for (const op of literalOpeners) {
      const matches = literalClosersByTag.get(op.tagName)
      let cl = matches?.pop()
      while (cl && cl.start < op.end) cl = matches?.pop()

      // Known osu! tags that ended up as literal text were demoted by osu! pairing
      // (uppercase, invalid attr, multiline, non-nesting, unclosed, etc.).
      // Diagnose the exact osu! cause instead of misreporting them as `unknown-tag`
      // or silently dropping unclosed/nested demoted openers!
      if (isOsuTarget && KNOWN_OSU_TAG_SET.has(op.tagName)) {
        if (cl) usedLiteralClosers.add(cl)
        const rawOpen = source.slice(op.start, op.end)
        const rawTagName = source.slice(op.nameStart, op.nameEnd)
        const eqIdx = rawOpen.indexOf('=')
        const rawAttr = eqIdx >= 0 ? rawOpen.slice(eqIdx + 1, -1) : ''
        const hasAttr = eqIdx >= 0
        const hasUpperOpen = hasAsciiUpperSpan(rawTagName, 0, rawTagName.length)
        const hasUpperClose = cl ? hasAsciiUpperSpan(source.slice(cl.nameStart, cl.nameEnd), 0, cl.nameEnd - cl.nameStart) : false
        const targetKind = OSU_TAG_TO_KIND_NAME[op.tagName]
        const related = cl ? [{ message: `Matching closing [/${cl.tagName}]`, start: cl.start, end: cl.end }] : undefined
        const bodySlice = cl && cl.start > op.end && cl.start - op.end <= 8192 ? source.slice(op.end, cl.start) : ''
        const bodyHasNewline = cl !== undefined && cl.start > op.end && (
          cl.start - op.end <= 8192
            ? (bodySlice.indexOf('\n') !== -1 || bodySlice.indexOf('\r') !== -1)
            : source.slice(op.end, op.end + 8192).indexOf('\n') !== -1
        )
        const emitDemoted = (code: string, message: string, severity: VNextDiagnosticSeverity = 'warning', data?: unknown, end: Utf16Offset = op.end) => {
          globalCount++
          out.push({ code, tier: 'global', severity, message, occurrenceId: op.occId, start: op.start, end, nodeKind: targetKind ?? 'text', related, data })
        }

        if (op.tagName === 'center' || op.tagName === 'colour') {
          const replacement = op.tagName === 'center' ? 'centre' : 'color'
          emitDemoted(
            'deprecated-tag',
            `Deprecated tag [${op.tagName}] is not recognized by osu!; use [${replacement}] instead`,
            'warning',
            {
              spelling: op.tagName,
              replacement,
              openRange: { start: op.nameStart, end: op.nameEnd },
              closeRange: cl ? { start: cl.nameStart, end: cl.nameEnd } : null,
            },
          )
        } else if (hasUpperOpen || hasUpperClose) {
          emitDemoted(
            'osu-uppercase-tag',
            `[${rawTagName}] uses uppercase letters — osu! BBCode is case-sensitive and renders it as literal text`,
            'warning',
            {
              spelling: rawTagName,
              replacement: op.tagName,
              openRange: { start: op.nameStart, end: op.nameEnd },
              closeRange: cl ? { start: cl.nameStart, end: cl.nameEnd } : null,
            },
          )
        } else if (op.tagName === 'box' && !hasAttr) {
          emitDemoted(
            'box-missing-equals',
            `[box] without '=' title does not collapse in osu!`,
            'warning',
            { openTag: rawOpen, range: { start: op.start, end: op.end } },
          )
        } else if (op.tagName === 'spoilerbox' && hasAttr) {
          emitDemoted(
            'osu-titled-spoilerbox',
            '[spoilerbox=...] does not exist in osu! — use [box=...] instead',
            'warning',
            cl ? { open: { start: op.start, end: op.start + 11 }, close: { start: cl.start, end: cl.end } } : undefined,
          )
        } else if (op.tagName === 'color') {
          const val = rawAttr.trim()
          if (val.startsWith('#$')) {
            emitDemoted('hash-before-token', `Remove '#' before design token '${val.slice(1)}'`)
          } else if (val.startsWith('$')) {
            const resolved = tokenResolver ? resolveTokenValue(val, tokenResolver) : undefined
            if (!resolved || resolved === val) emitDemoted('unresolved-token', `Unresolved design token '${val}'`, 'warning', { token: val })
            else if (hasAncestorKindAt(op.start, 'color')) emitDemoted('osu-unsupported-nesting', '[color] inside another [color] breaks in osu! and deletes the inner text')
            else emitDemoted('unclosed-tag', 'Unclosed [color] tag — osu! renders it as literal text', 'warning', { name: 'color', position: op.end })
          } else if (!hasAttr || osuCssColor(rawAttr) === null) {
            emitDemoted('INVALID_COLOR', `Invalid osu! color '${rawAttr}' (osu! requires #RRGGBB or a CSS color name)`, 'warning', { value: rawAttr })
          } else if (hasAncestorKindAt(op.start, 'color')) {
            emitDemoted('osu-unsupported-nesting', '[color] inside another [color] breaks in osu! and deletes the inner text')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [color] tag — osu! renders it as literal text', 'warning', { name: 'color', position: op.end })
          }
        } else if (op.tagName === 'size') {
          if (!hasAttr || !/^\d+$/.test(rawAttr)) {
            emitDemoted('INVALID_SIZE', `Invalid osu! [size] value '${rawAttr}' (must be an integer)`, 'warning', { value: rawAttr })
          } else if (hasAncestorKindAt(op.start, 'font_size')) {
            emitDemoted('osu-unsupported-nesting', '[size] inside another [size] cannot be published to osu! — the inner tag is printed as text and steals the outer closing tag')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [size] tag — osu! renders it as literal text', 'warning', { name: 'size', position: op.end })
          }
        } else if (op.tagName === 'url') {
          const urlTarget = hasAttr ? rawAttr : bodySlice.trim()
          if (hasAttr && (rawAttr.includes('[') || rawAttr.includes(']('))) {
            const recovered = intendedMarkdownUrl(rawAttr)
            const rStart = op.start + eqIdx + 1
            const rEnd = op.end - 1
            emitDemoted('url-markdown-link', 'This link carries Markdown ([text](address)): osu! cuts the address at the first "]", so the link breaks', 'error', recovered ? { range: { start: rStart, end: rEnd }, url: recovered } : undefined)
          } else if (cl && cl.start === op.end) {
            emitDemoted('empty-link', 'Empty [url] link')
          } else if (bodyHasNewline) {
            emitDemoted('osu-multiline-tag', '[url] cannot span multiple lines in osu! — it renders as literal text')
          } else if (urlTarget && !OSU_URL_RE.test(urlTarget)) {
            emitDemoted('invalid-url-protocol', `Invalid osu! URL '${urlTarget.slice(0, 32)}' (must start with http://, https://, or ftp://)`)
          } else if (hasAncestorKindAt(op.start, 'url')) {
            emitDemoted('nested-structure', 'Nested [url] inside [url]')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [url] tag — osu! renders it as literal text', 'warning', { name: 'url', position: op.end })
          }
        } else if (op.tagName === 'email') {
          const emailTarget = hasAttr ? rawAttr : bodySlice.trim()
          if (cl && cl.start === op.end) {
            emitDemoted('empty-link', 'Empty [email] link')
          } else if (bodyHasNewline) {
            emitDemoted('osu-multiline-tag', '[email] cannot span multiple lines in osu! — it renders as literal text')
          } else if (emailTarget && !OSU_EMAIL_RE.test(emailTarget)) {
            emitDemoted('invalid-url-protocol', `Invalid email address '${emailTarget.slice(0, 32)}' for osu! [email]`)
          } else if (hasAncestorKindAt(op.start, 'email')) {
            emitDemoted('nested-structure', 'Nested [email] inside [email]')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [email] tag — osu! renders it as literal text', 'warning', { name: 'email', position: op.end })
          }
        } else if (op.tagName === 'img') {
          if (hasAttr) {
            emitDemoted('osu-invalid-img', '[img=...] attributes are not supported in osu! — it renders as literal text')
          } else if (cl && cl.start === op.end) {
            emitDemoted('osu-invalid-img', 'Empty [img] tag renders as literal text in osu!')
          } else if (cl && bodySlice.indexOf('[') !== -1) {
            emitDemoted('osu-invalid-img', "[img] cannot contain '[' or nested tags in osu! — it renders as literal text")
          } else if (cl) {
            emitDemoted('osu-invalid-img', 'Invalid [img] tag renders as literal text in osu!')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [img] tag — osu! renders it as literal text', 'warning', { name: 'img', position: op.end })
          }
        } else if (op.tagName === 'imagemap') {
          if (cl) {
            emitDemoted('osu-invalid-imagemap', 'Invalid [imagemap] syntax — osu! renders the entire block as literal text')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [imagemap] tag — osu! renders it as literal text', 'warning', { name: 'imagemap', position: op.end })
          }
        } else if (op.tagName === 'quote') {
          if (hasAttr && !OSU_QUOTE_ATTR_RE.test(`=${rawAttr}`)) {
            emitDemoted('osu-invalid-quote', '[quote=...] requires double quotes in osu! (use [quote="Author"])')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [quote] tag — osu! renders it as literal text', 'warning', { name: 'quote', position: op.end })
          }
        } else if (op.tagName === 'profile') {
          if (hasAttr && !/^[0-9]+$/.test(rawAttr)) {
            emitDemoted('osu-invalid-profile', `[profile=${rawAttr}] requires a numeric user ID in osu!`)
          } else if (cl && cl.start === op.end) {
            emitDemoted('osu-invalid-profile', 'Empty [profile] tag renders as literal text in osu!')
          } else if (bodyHasNewline) {
            emitDemoted('osu-multiline-tag', '[profile] cannot span multiple lines in osu! — it renders as literal text')
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [profile] tag — osu! renders it as literal text', 'warning', { name: 'profile', position: op.end })
          }
        } else if (op.tagName === 'code') {
          if (cl && cl.start === op.end) {
            emitDemoted('empty-tag', 'Empty [code] tag renders as literal text in osu!', 'warning', { range: { start: op.start, end: cl.end } }, cl.end)
          } else {
            emitDemoted('unclosed-tag', 'Unclosed [code] tag — osu! renders it as literal text', 'warning', { name: 'code', position: op.end })
          }
        } else if (
          (op.tagName === 'heading' || op.tagName === 'c' || op.tagName === 'audio' || op.tagName === 'youtube') &&
          bodyHasNewline
        ) {
          emitDemoted('osu-multiline-tag', `[${op.tagName}] cannot span multiple lines in osu! — it renders as literal text`)
        } else if ((op.tagName === 'centre' || op.tagName === 'left' || op.tagName === 'right') && targetKind && hasAncestorKindAt(op.start, targetKind)) {
          emitDemoted(
            'osu-nested-alignment',
            `[${op.tagName}] inside another [${op.tagName}] breaks in osu! — the first closer ends the outer tag and prints literal tags`,
            'warning',
            cl ? { openRange: { start: op.start, end: op.end }, closeRange: { start: cl.start, end: cl.end } } : undefined,
          )
        } else if (
          (op.tagName === 'b' || op.tagName === 'i' || op.tagName === 'u' || op.tagName === 's' || op.tagName === 'strike') &&
          targetKind &&
          hasAncestorKindAt(op.start, targetKind)
        ) {
          emitDemoted(
            'redundant-nesting',
            `Nested [${op.tagName}] breaks in osu! — osu! pairs the outer tag with the first closer and prints literal tags`,
            'warning',
            cl ? { name: op.tagName, openRange: { start: op.start, end: op.end }, closeRange: { start: cl.start, end: cl.end } } : undefined,
          )
        } else if (
          (op.tagName === 'notice' || op.tagName === 'heading' || op.tagName === 'c' || op.tagName === 'spoiler') &&
          targetKind &&
          hasAncestorKindAt(op.start, targetKind)
        ) {
          emitDemoted(
            op.tagName === 'spoiler' || op.tagName === 'heading' ? 'nested-structure' : 'osu-unsupported-nesting',
            `[${op.tagName}] inside another [${op.tagName}] cannot be published to osu! — the inner tag is printed as text and steals the outer closing tag`,
          )
        } else {
          emitDemoted('unclosed-tag', `Unclosed [${op.tagName}] tag — osu! renders it as literal text`, 'warning', { name: op.tagName, position: op.end })
        }
        continue
      }

      if (cl) {
        usedLiteralClosers.add(cl)
        let cached = suggestions.get(op.tagName)
        if (cached === undefined) {
          cached = suggestKnownTag(op.tagName) ?? null
          if (suggestions.size < 32) suggestions.set(op.tagName, cached)
        }
        const suggestion = cached ?? undefined
        globalCount++
        out.push({
          code: 'unknown-tag',
          tier: 'global',
          severity: 'warning',
          message: suggestion
            ? `Unknown tag [${op.tagName}] renders as literal text; did you mean [${suggestion}]?`
            : `Unknown tag [${op.tagName}] renders as literal text`,
          occurrenceId: op.occId,
          start: op.start,
          end: op.end,
          nodeKind: 'text',
          related: [{ message: `Matching closing [/${cl.tagName}]`, start: cl.start, end: cl.end }],
          data: {
            tag: op.tagName,
            suggestion,
            openerName: { start: op.nameStart, end: op.nameEnd },
            closerName: { start: cl.nameStart, end: cl.nameEnd },
          },
        })
      }
    }
    for (const cl of literalClosers) {
      if (usedLiteralClosers.has(cl)) continue
      globalCount++
      out.push({
        code: 'orphan-closing-tag',
        tier: 'global',
        severity: 'warning',
        message: `Orphan closing tag [/${cl.tagName}] — osu! discards it as literal text`,
        occurrenceId: cl.occId,
        start: cl.start,
        end: cl.end,
        nodeKind: 'text',
        data: { tag: cl.tagName, range: { start: cl.start, end: cl.end } },
      })
    }

    // ── Tier 3: Global Document Rules (never cached per-chunk) ──
    if (options.maxDocumentUtf16 !== undefined && rev.source.utf16Length > options.maxDocumentUtf16) {
      globalCount++
      out.push({
        code: 'document-length-limit',
        tier: 'global',
        severity: 'warning',
        message: `Document length (${rev.source.utf16Length}) exceeds limit (${options.maxDocumentUtf16})`,
        data: { length: rev.source.utf16Length, max: options.maxDocumentUtf16 },
        occurrenceId: rev.syntax.root.occurrenceId,
        start: 0,
        end: rev.source.utf16Length,
      })
    }

    return {
      diagnostics: out,
      localChunksReused,
      localChunksAnalyzed,
      contextualChunksReused,
      contextualChunksAnalyzed,
      tierCounts: { local: localCount, contextual: contextualCount, global: globalCount },
    }
  }
}
