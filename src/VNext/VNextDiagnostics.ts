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

import { sanitizeColor, sanitizeFontSize } from '../Syntax/nodeAttr'
import { toTokenResolver, resolveTokenValue, type TokenSource } from '../Tokens'
import { maxFontSizeFor } from '../Utils/FontSizeLimits'
import { isVNextCollapsibleColorSequence } from './VNextGradientDetect'
import type { ChunkId, OccurrenceId, Utf16Offset, Utf16Span } from './contracts'
import { hasParsedTokens, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText } from './SyntaxCursor'
import { readChunkColumnsInternal, type VNextChildBranch, type VNextContainerNode, type VNextSyntaxChunk } from './SyntaxSnapshot'
import type { VNextPluginRegistry } from './VNextPlugins'
import { CLOSING_NAME_RE, TagBalanceIndex, type TagBalanceShift } from './TagBalanceDiagnostics'
import {
  VNEXT_BUILTIN_KIND_NAMES,
  VNEXT_EXT_HAS_BOX_MISSING_EQ,
  VNEXT_EXT_HAS_CUSTOM,
  VNEXT_EXT_HAS_DEEP_NEST,
  VNEXT_EXT_HAS_DEPRECATED,
  VNEXT_EXT_HAS_DIAG_ATTR,
  VNEXT_EXT_HAS_EMAIL,
  VNEXT_EXT_HAS_EMPTY_TAG,
  VNEXT_EXT_HAS_FONT,
  VNEXT_EXT_HAS_LITERAL_BRACKET,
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
  VNEXT_EXT_HAS_EMAIL |
  VNEXT_EXT_HAS_QUOTE |
  VNEXT_EXT_HAS_DEEP_NEST |
  VNEXT_EXT_HAS_DIAG_ATTR |
  VNEXT_EXT_HAS_ROOT_COLOR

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
  readonly insideInline: boolean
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

const STRUCT_BIT: Readonly<Record<string, number>> = {
  url: 1 << 0,
  email: 1 << 1,
  spoiler: 1 << 2,
  heading: 1 << 3,
}

const BLOCK_IN_INLINE_KINDS = new Set(['box', 'boxw', 'spoilerbox', 'quote', 'list', 'notice', 'heading'])
const INLINE_WRAPPER_KINDS = new Set(['bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size', 'url', 'email'])
const EMPTY_CHECK_KINDS = new Set(['bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size', 'spoiler', 'heading', 'notice', 'list_item'])
const BUILTIN_KIND_COUNT = VNEXT_BUILTIN_KIND_NAMES.length
const FMT_BIT_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
const STRUCT_BIT_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
const BLOCK_IN_INLINE_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
const INLINE_WRAPPER_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
const EMPTY_CHECK_BY_KIND = new Uint8Array(BUILTIN_KIND_COUNT)
for (let i = 0; i < BUILTIN_KIND_COUNT; i++) {
  const k = VNEXT_BUILTIN_KIND_NAMES[i]
  FMT_BIT_BY_KIND[i] = FMT_BIT[k] ?? 0
  STRUCT_BIT_BY_KIND[i] = STRUCT_BIT[k] ?? 0
  if (BLOCK_IN_INLINE_KINDS.has(k)) BLOCK_IN_INLINE_BY_KIND[i] = 1
  if (INLINE_WRAPPER_KINDS.has(k)) INLINE_WRAPPER_BY_KIND[i] = 1
  if (EMPTY_CHECK_KINDS.has(k)) EMPTY_CHECK_BY_KIND[i] = 1
}
const DEPRECATED_TAG_RE = /^\[(strike|colour)(?:=|\])/i
const ORPHAN_CLOSE_RE = /^\[\/([a-z0-9_-]+)\]$/i
const LITERAL_OPEN_RE = /^\[([a-z][a-z0-9_-]*)(?:=[^\]]*)?\]$/i

const UNKNOWN_TAG_ALIASES: Record<string, string> = {
  bold: 'b',
  italic: 'i',
  underline: 'u',
  strike: 's',
  strikethrough: 's',
  image: 'img',
  header: 'heading',
  link: 'url',
  colour: 'color',
  center: 'centre',
  spoilerbox: 'box',
}

const KNOWN_OSU_TAGS = [
  'b', 'i', 'u', 's', 'color', 'size', 'url', 'email', 'img', 'audio', 'c', 'code',
  'spoiler', 'quote', 'notice', 'centre', 'heading', 'list', 'box', 'imagemap', 'profile', 'youtube',
]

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
  if (lower.length < 4) return undefined
  let best: string | undefined
  let bestDist = 3
  for (const candidate of KNOWN_OSU_TAGS) {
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
  return `${ctx.depth}:${ctx.quoteDepth}:${ctx.activeFormattingMask}:${ctx.activeStructureMask}:${ctx.insideInline ? 1 : 0}`
}

function pushAncestor(ctx: AncestorContext, kind: string): AncestorContext {
  return {
    depth: ctx.depth + 1,
    quoteDepth: ctx.quoteDepth + (kind === 'quote' ? 1 : 0),
    activeFormattingMask: ctx.activeFormattingMask | (FMT_BIT[kind] ?? 0),
    activeStructureMask: ctx.activeStructureMask | (STRUCT_BIT[kind] ?? 0),
    insideInline: ctx.insideInline || INLINE_WRAPPER_KINDS.has(kind),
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
    return { range: { start: offset + r.start, end: offset + r.end } }
  }
  if (obj.__relOpenRange && typeof obj.__relOpenRange === 'object') {
    const o = obj.__relOpenRange as { start: number; end: number }
    const c = obj.__relCloseRange as { start: number; end: number } | null
    return {
      spelling: obj.spelling,
      replacement: obj.replacement,
      openRange: { start: offset + o.start, end: offset + o.end },
      closeRange: c ? { start: offset + c.start, end: offset + c.end } : null,
    }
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
    const canPruneClean = hasParsedTokens(rev)
    const rootClean = canPruneClean &&
      (rev.syntax.root.flagsMask & DIAG_DIRTY_FLAGS) === 0 &&
      (rev.syntax.root.extFlagsMask & DIAG_DIRTY_EXT) === 0

    // O(1) fast-exit when the entire document is provably free of all 17 local/contextual/balance rules!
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

    const dialect = rev.dialectConfig.dialect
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
    let contextWork: { depth: Uint16Array; quote: Uint16Array; fmt: Uint8Array; struct: Uint8Array; inline: Uint8Array } | undefined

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
      // 4. deprecated-tag ([strike], [colour]) with chunk-relative Fix-All offsets
      if (leading >= 8 && (kind === 'strikethrough' || kind === 'color')) {
        const probe = kind === 'color'
          ? source.charCodeAt(absStart + 5) // 'u'/'U' in [colour
          : source.charCodeAt(absStart + 2) // 't'/'T' in [strike
        if ((kind === 'color' && (probe === 117 || probe === 85)) || (kind === 'strikethrough' && (probe === 116 || probe === 84))) {
          const openTag = source.slice(absStart, absStart + Math.min(leading, 10))
          const dm = DEPRECATED_TAG_RE.exec(openTag)
          if (dm) {
            const spelling = dm[1].toLowerCase()
            const replacement = spelling === 'strike' ? 's' : 'color'
            const relOpenRange = { start: relStart + 1, end: relStart + 1 + spelling.length }
            const relCloseRange = trailing >= spelling.length + 3
              ? { start: relStart + width - trailing + 2, end: relStart + width - trailing + 2 + spelling.length }
              : null
            target.push({
              code: 'deprecated-tag',
              tier: 'local',
              severity: 'info',
              message: `Deprecated tag [${spelling}]; use [${replacement}] instead`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
              nodeKind: kind,
              data: { spelling, replacement, __relOpenRange: relOpenRange, __relCloseRange: relCloseRange },
            })
          }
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
      // 6. unknown-tag (respecting VNextPluginRegistry)
      if (kind === 'custom' && leading > 0) {
        const openTag = source.slice(absStart, absStart + leading)
        const tagName = /^\[([a-z0-9_-]+)/i.exec(openTag)?.[1] ?? ''
        if (tagName && !options.pluginRegistry?.hasTag(tagName)) {
          target.push({ code: 'unknown-tag', tier: 'local', severity: 'warning', message: `Unknown tag [${tagName}]`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        }
      }
      // 7. box-missing-equals
      if ((kind === 'box' || kind === 'spoilerbox') && leading > 0) {
        const hasFastEq = storedAttr === undefined && leading >= kind.length + 3 &&
          source.charCodeAt(absStart + kind.length + 1) === 61 /* = */
        if (!hasFastEq) {
          const attr = storedAttr ?? extractSourceAttrText(source, absStart, leading)
          if (!attr) {
            const openTag = source.slice(absStart, absStart + leading)
            target.push({
              code: 'box-missing-equals',
              tier: 'local',
              severity: 'warning',
              message: `[${kind}] without '=' title does not collapse in osu!`,
              occurrenceId: occId,
              relStart,
              relEnd: relStart + leading,
              data: openTag.endsWith(']') ? { openTag } : undefined,
            })
          }
        }
      }
      // 8. color: hash-before-token, unresolved-token, INVALID_COLOR
      if (kind === 'color' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const val = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
        if (val.startsWith('#$')) {
          target.push({ code: 'hash-before-token', tier: 'local', severity: 'warning', message: `Remove '#' before design token '${val.slice(1)}'`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        } else if (val.startsWith('$')) {
          const resolved = tokenResolver ? resolveTokenValue(val, tokenResolver) : undefined
          if (!resolved || resolved === val) {
            target.push({ code: 'unresolved-token', tier: 'local', severity: 'warning', message: `Unresolved design token '${val}'`, occurrenceId: occId, relStart, relEnd: relStart + leading })
          }
        } else if (val && !sanitizeColor(val)) {
          target.push({ code: 'INVALID_COLOR', tier: 'local', severity: 'warning', message: `Invalid color value '${val}'`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        }
        return val
      }
      // 9. font_size: INVALID_SIZE, SIZE_EXCEEDS_DIALECT_CAP
      if (kind === 'font_size' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const val = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
        const resolved = tokenResolver ? (resolveTokenValue(val, tokenResolver) ?? val) : val
        const safe = sanitizeFontSize(resolved)
        if (!safe) {
          target.push({ code: 'INVALID_SIZE', tier: 'local', severity: 'warning', message: `Invalid [size] value '${val}'`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        } else if (maxSize !== null && Number(safe) > maxSize) {
          target.push({ code: 'SIZE_EXCEEDS_DIALECT_CAP', tier: 'local', severity: 'info', message: `[size=${safe}] exceeds ${dialect} cap of ${maxSize}`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        }
      }
      // 10. url / email: empty-link & invalid-url-protocol
      if ((kind === 'url' || kind === 'email') && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(source, absStart, leading)
        const attrVal = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
        const targetUrl = attrVal || source.slice(absStart + leading, absStart + width - trailing).trim()
        if (!targetUrl) {
          target.push({ code: 'empty-link', tier: 'local', severity: 'warning', message: `Empty [${kind}] link`, occurrenceId: occId, relStart, relEnd: relStart + width })
        } else if (kind === 'url' && !/^(?:https?:\/\/|mailto:|\/|#)/i.test(targetUrl)) {
          target.push({ code: 'invalid-url-protocol', tier: 'local', severity: 'warning', message: `Unsafe or invalid URL protocol in '${targetUrl.slice(0, 32)}'`, occurrenceId: occId, relStart, relEnd: relStart + leading })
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
      ctx: AncestorContext,
      target: RelativeDiagnostic[],
    ) => {
      // 11. redundant-nesting
      const fBit = FMT_BIT[kind]
      if (fBit && (ctx.activeFormattingMask & fBit) !== 0) {
        target.push({ code: 'redundant-nesting', tier: 'contextual', severity: 'info', message: `Redundant nested [${kind}]`, occurrenceId: occId, relStart, relEnd: relStart + width })
      }
      // 12. nested-structure
      const sBit = STRUCT_BIT[kind]
      if (sBit && (ctx.activeStructureMask & sBit) !== 0) {
        target.push({ code: 'nested-structure', tier: 'contextual', severity: 'warning', message: `Nested [${kind}] inside [${kind}]`, occurrenceId: occId, relStart, relEnd: relStart + width })
      }
      // 13. osu-unsupported-nesting
      if (dialect === 'osu' && ctx.insideInline && BLOCK_IN_INLINE_KINDS.has(kind)) {
        target.push({ code: 'osu-unsupported-nesting', tier: 'contextual', severity: 'warning', message: `Block [${kind}] nested inside inline tag in osu!`, occurrenceId: occId, relStart, relEnd: relStart + width })
      }
      // 14. nesting-too-deep
      if (ctx.depth > 16) {
        target.push({ code: 'nesting-too-deep', tier: 'contextual', severity: 'warning', message: `Nesting depth ${ctx.depth} exceeds recommended limit (16)`, occurrenceId: occId, relStart, relEnd: relStart + width })
      }
      // 15. max-quote-depth
      if (kind === 'quote' && ctx.quoteDepth >= 3) {
        target.push({ code: 'max-quote-depth', tier: 'contextual', severity: 'warning', message: `Quote nesting depth ${ctx.quoteDepth + 1} exceeds osu! limit (3)`, occurrenceId: occId, relStart, relEnd: relStart + width })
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
            inCodeSlot[slot] = parentInCode || (kind === 'code' || kind === 'inline_code' ? 1 : 0)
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
            inCodeSlot[slot] = parentInCode || (kind === 'code' || kind === 'inline_code' ? 1 : 0)
            if (parentInCode === 0) {
              if (hasLiteralBrackets && kind === 'text' && w >= 3 && w <= 64) {
                const c0 = source.charCodeAt(absStart)
                if (c0 === 91 /* [ */ || c0 <= 32) {
                  const raw = source.slice(absStart, absStart + w)
                  const om = c0 === 91 ? LITERAL_OPEN_RE.exec(raw) : null
                  if (om && !options.pluginRegistry?.hasTag(om[1])) {
                    const tagName = om[1].toLowerCase()
                    ;(chunkLitOpen ??= []).push({ occId, tagName, relStart: s, relEnd: s + w, relNameStart: s + 1, relNameEnd: s + 1 + om[1].length })
                    literalOpeners.push({ occId, tagName, start: absStart, end: absStart + w, nameStart: absStart + 1, nameEnd: absStart + 1 + om[1].length })
                  } else {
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
          contextWork = { depth: new Uint16Array(n), quote: new Uint16Array(n), fmt: new Uint8Array(n),
            struct: new Uint8Array(n), inline: new Uint8Array(n) }
        }
        const { depth: sDepth, quote: sQuote, fmt: sFmt, struct: sStruct, inline: sInline } = contextWork
        const incDepth = incomingCtx.depth
        const incQuote = incomingCtx.quoteDepth
        const incFmt = incomingCtx.activeFormattingMask
        const incStruct = incomingCtx.activeStructureMask
        const incInline = incomingCtx.insideInline ? 1 : 0
        const isOsuDialect = dialect === 'osu'
        for (let slot = 0; slot < n; slot++) {
          const pd = cParentDelta[slot]
          const pSlot = pd === 0 ? -1 : slot - pd
          const depth = pSlot < 0 ? incDepth : sDepth[pSlot]
          const qDepth = pSlot < 0 ? incQuote : sQuote[pSlot]
          const fmtMask = pSlot < 0 ? incFmt : sFmt[pSlot]
          const structMask = pSlot < 0 ? incStruct : sStruct[pSlot]
          const inInline = pSlot < 0 ? incInline : sInline[pSlot]
          const kid = cKindIds[slot]
          const fBit = kid < BUILTIN_KIND_COUNT ? FMT_BIT_BY_KIND[kid] : (FMT_BIT[kinds[kid]] ?? 0)
          const sBit = kid < BUILTIN_KIND_COUNT ? STRUCT_BIT_BY_KIND[kid] : (STRUCT_BIT[kinds[kid]] ?? 0)
          const isBlockInInline = isOsuDialect && inInline === 1 && (kid < BUILTIN_KIND_COUNT ? BLOCK_IN_INLINE_BY_KIND[kid] === 1 : BLOCK_IN_INLINE_KINDS.has(kinds[kid]))
          if (
            (fBit !== 0 && (fmtMask & fBit) !== 0) ||
            (sBit !== 0 && (structMask & sBit) !== 0) ||
            isBlockInInline ||
            depth > 16 ||
            (qDepth >= 3 && kinds[kid] === 'quote')
          ) {
            const occId = (occContig || cOccIds === null ? occMin + slot : cOccIds[slot]) as OccurrenceId
            runContextualNode(
              kinds[kid], occId, cStartDelta[slot], cWidth[slot],
              { depth, quoteDepth: qDepth, activeFormattingMask: fmtMask, activeStructureMask: structMask, insideInline: inInline === 1 },
              list,
            )
          }
          if (cSubtreeSize[slot] > 1) {
            sDepth[slot] = depth + 1
            sQuote[slot] = qDepth + (kinds[kid] === 'quote' ? 1 : 0)
            sFmt[slot] = fmtMask | fBit
            sStruct[slot] = structMask | sBit
            sInline[slot] = inInline | (kid < BUILTIN_KIND_COUNT ? INLINE_WRAPPER_BY_KIND[kid] : (INLINE_WRAPPER_KINDS.has(kinds[kid]) ? 1 : 0))
          }
        }
        ctxList = list
        this.contextualCache.admit(ctxKey, ctxList, pass)
      }

      for (let i = 0; i < localList.length; i++) {
        const d = localList[i]
        localCount++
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
        !ctx.insideInline &&
        (item.flagsMask & DIAG_DIRTY_FLAGS) === 0 &&
        (item.extFlagsMask & DIAG_DIRTY_EXT) === 0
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
        if (kind !== 'document') runContextualNode(kind, item.occurrenceId, 0, item.utf16Width, ctx, ctxTmp)
        for (const d of localTmp) {
          localCount++
          out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: d.data, related: d.related })
        }
        for (const d of ctxTmp) {
          contextualCount++
          out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: d.data, related: d.related })
        }
        const childCtx = kind === 'document' ? ctx : pushAncestor(ctx, kind)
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

    const rootCtx: AncestorContext = { depth: 0, quoteDepth: 0, activeFormattingMask: 0, activeStructureMask: 0, insideInline: false }
    const rootColorRun: { current: ActiveColorRun | null } = { current: null }
    visit(rev.syntax.root, 0, rootCtx, rootColorRun)
    rootColorRun.current = flushAbsColorRun(rootColorRun.current)
    if (cacheLocal) this.localCache.finish(pass)
    this.contextualCache.finish(pass)

    const tagBalance = cachedTagBalance ?? { revision: rev, index: newTagBalance!.finish() }
    this.tagBalance = tagBalance
    const beforeTagBalance = out.length
    tagBalance.index.appendDiagnostics(out, undefined, tagBalance.shift ? rev.syntax : undefined, tagBalance.shift ?? undefined)
    globalCount += out.length - beforeTagBalance

    // ── Tier 3b: Literal unknown-tag pairing vs orphan-closing-tag ──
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
    for (const op of literalOpeners) {
      const matches = literalClosersByTag.get(op.tagName)
      let cl = matches?.pop()
      while (cl && cl.start < op.end) cl = matches?.pop()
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
