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

import { GREEN_FLAG_HAS_CROSSING } from '../Syntax/GreenNode'
import { sanitizeColor, sanitizeFontSize } from '../Syntax/nodeAttr'
import { toTokenResolver, resolveTokenValue, type TokenSource } from '../Tokens'
import { maxFontSizeFor } from '../Utils/FontSizeLimits'
import { isCollapsibleColorSequence } from '../Analysis/Passes/Analysis/GradientAnalyzer'
import type { ChunkId, OccurrenceId, Utf16Offset } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText } from './SyntaxCursor'
import type { VNextChildBranch, VNextContainerNode, VNextSyntaxChunk } from './SyntaxSnapshot'
import type { VNextPluginRegistry } from './VNextPlugins'

export type VNextDiagnosticSeverity = 'error' | 'warning' | 'info'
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

export class VNextDiagnosticsOverlay {
  private readonly localCache = new Map<string, readonly RelativeDiagnostic[]>()
  private readonly contextualCache = new Map<string, readonly RelativeDiagnostic[]>()
  private readonly maxCacheEntries = 4096

  private setBounded<T>(cache: Map<string, T>, key: string, value: T): void {
    if (cache.size >= this.maxCacheEntries) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
  }

  clearCache(): void {
    this.localCache.clear()
    this.contextualCache.clear()
  }

  get cacheSizes(): { readonly local: number; readonly contextual: number } {
    return { local: this.localCache.size, contextual: this.contextualCache.size }
  }

  analyze(rev: VNextDocumentRevision, options: DiagnosticsOverlayOptions = {}): DiagnosticsRunResult {
    const dialect = rev.dialectConfig.dialect
    const pluginVer = options.pluginRegistry?.version ?? rev.dialectConfig.tagRegistryVersion
    const tokVer = options.tokenVersion ?? 0
    const configKey = `${dialect}|${rev.dialectConfig.pairing}|${rev.dialectConfig.strictMode ? 1 : 0}|p${pluginVer}|t${tokVer}`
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

    const unclosedOpeners: { occId: OccurrenceId; kind: string; tagName: string; start: Utf16Offset; openEnd: Utf16Offset; end: Utf16Offset }[] = []
    const discardedClosers: { occId: OccurrenceId; tagName: string; start: Utf16Offset; end: Utf16Offset }[] = []
    const literalOpeners: { occId: OccurrenceId; tagName: string; start: Utf16Offset; end: Utf16Offset; nameStart: Utf16Offset; nameEnd: Utf16Offset }[] = []
    const literalClosers: { occId: OccurrenceId; tagName: string; start: Utf16Offset; end: Utf16Offset; nameStart: Utf16Offset; nameEnd: Utf16Offset }[] = []
    const NO_CLOSE_KINDS = new Set(['list_item', 'separator', 'document', 'paragraph', 'text', 'spacing', 'empty_line', 'discarded_tag', 'hr'])
    const OPENING_NAME_RE = /^\[([a-z0-9_-]+)/i
    const CLOSING_NAME_RE = /^\[\/([a-z0-9_-]+)\]$/i

    // ── Tier 1: Local Rules (depend ONLY on node + configKey) ──
    const runLocalNode = (
      kind: string,
      occId: OccurrenceId,
      relStart: number,
      width: number,
      leading: number,
      trailing: number,
      _flags: number,
      absStart: number,
      storedAttr: string | undefined,
      _isLeafMostCrossing: boolean,
      target: RelativeDiagnostic[],
    ) => {
      // (unclosed-tag & crossed-tags are collected once per chunk/container and paired in Tier 3)
      // 3. empty-tag (store chunk-relative offsets in data so localCache stays valid across baseOff shifts!)
      if (EMPTY_CHECK_KINDS.has(kind) && leading > 0 && width === leading + trailing) {
        target.push({ code: 'empty-tag', tier: 'local', severity: 'info', message: `Empty [${kind}] tag has no visible content`, occurrenceId: occId, relStart, relEnd: relStart + width, nodeKind: kind, data: { __relRange: { start: relStart, end: relStart + width } } })
      }
      // 4. deprecated-tag ([strike], [colour]) with chunk-relative Fix-All offsets
      if (leading >= 8 && (kind === 'strikethrough' || kind === 'color')) {
        const openTag = rev.source.slice(absStart, absStart + Math.min(leading, 10))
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
      // 5. unsupported [font] in osu! (orphan-closing-tag & unknown-tag are paired in Tier 3 to respect [code] & literal pairs)
      if (kind === 'text' && width >= 4) {
        const txt = rev.source.slice(absStart, absStart + Math.min(width, 32)).trim()
        if (dialect === 'osu' && /^\[font(?:=|\])/i.test(txt)) {
          target.push({ code: 'UNSUPPORTED_TAG_IN_DIALECT', tier: 'local', severity: 'warning', message: `[font] is not supported in osu!`, occurrenceId: occId, relStart, relEnd: relStart + width })
        }
      }
      // 5b. nested-tags-in-code
      if (kind === 'code' && width > leading + trailing) {
        const inner = rev.source.slice(absStart + leading, absStart + width - trailing)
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
        const openTag = rev.source.slice(absStart, absStart + leading)
        const tagName = /^\[([a-z0-9_-]+)/i.exec(openTag)?.[1] ?? ''
        if (tagName && !options.pluginRegistry?.hasTag(tagName)) {
          target.push({ code: 'unknown-tag', tier: 'local', severity: 'warning', message: `Unknown tag [${tagName}]`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        }
      }
      // 7. box-missing-equals
      if ((kind === 'box' || kind === 'spoilerbox') && leading > 0) {
        const attr = storedAttr ?? extractSourceAttrText(rev.source, absStart, leading)
        if (!attr) {
          const openTag = rev.source.slice(absStart, absStart + leading)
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
      // 8. color: hash-before-token, unresolved-token, INVALID_COLOR
      if (kind === 'color' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(rev.source, absStart, leading)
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
      }
      // 9. font_size: INVALID_SIZE, SIZE_EXCEEDS_DIALECT_CAP
      if (kind === 'font_size' && leading > 0) {
        const raw = storedAttr ?? extractSourceAttrText(rev.source, absStart, leading)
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
        const raw = storedAttr ?? extractSourceAttrText(rev.source, absStart, leading)
        const attrVal = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
        const inner = rev.source.slice(absStart + leading, absStart + width - trailing).trim()
        const targetUrl = attrVal || inner
        if (!targetUrl) {
          target.push({ code: 'empty-link', tier: 'local', severity: 'warning', message: `Empty [${kind}] link`, occurrenceId: occId, relStart, relEnd: relStart + width })
        } else if (kind === 'url' && !/^(?:https?:\/\/|mailto:|\/|#)/i.test(targetUrl)) {
          target.push({ code: 'invalid-url-protocol', tier: 'local', severity: 'warning', message: `Unsafe or invalid URL protocol in '${targetUrl.slice(0, 32)}'`, occurrenceId: occId, relStart, relEnd: relStart + leading })
        }
      }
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
      if (run && run.hexes.length >= 3 && isCollapsibleColorSequence(run.hexes, false, 0.6)) {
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
      // Collect unclosed openers / discarded closers / literal unknown tags & cross-chunk color runs
      // even on local cache hits so global pairing & cross-chunk gradients are always exact.
      const inCodeSlot: boolean[] = new Array(chunk.rowCount)
      for (let slot = 0; slot < chunk.rowCount; slot++) {
        const kind = kinds[chunk.kindId(slot)]
        const s = chunk.startDelta(slot)
        const w = chunk.width(slot)
        const l = chunk.leading(slot)
        const t = chunk.trailing(slot)
        const absStart = baseOff + s
        const pDelta = chunk.parentDelta(slot)
        const parentInCode = pDelta === 0 ? false : inCodeSlot[slot - pDelta]
        inCodeSlot[slot] = parentInCode || kind === 'code' || kind === 'inline_code'

        if (!parentInCode) {
          if (kind === 'discarded_tag' && w >= 4) {
            const raw = rev.source.slice(absStart, absStart + w).trim()
            const m = CLOSING_NAME_RE.exec(raw)
            if (m) discardedClosers.push({ occId: chunk.occurrenceId(slot), tagName: m[1].toLowerCase(), start: absStart, end: absStart + w })
          } else if (kind === 'text' && w >= 3 && w <= 64) {
            const raw = rev.source.slice(absStart, absStart + w)
            const om = LITERAL_OPEN_RE.exec(raw)
            if (om && !options.pluginRegistry?.hasTag(om[1])) {
              literalOpeners.push({
                occId: chunk.occurrenceId(slot),
                tagName: om[1].toLowerCase(),
                start: absStart,
                end: absStart + w,
                nameStart: absStart + 1,
                nameEnd: absStart + 1 + om[1].length,
              })
            } else {
              const cm = CLOSING_NAME_RE.exec(raw.trim())
              if (cm) {
                const trimLead = raw.indexOf('[')
                const cStart = absStart + (trimLead >= 0 ? trimLead : 0)
                literalClosers.push({
                  occId: chunk.occurrenceId(slot),
                  tagName: cm[1].toLowerCase(),
                  start: cStart,
                  end: cStart + cm[0].length,
                  nameStart: cStart + 2,
                  nameEnd: cStart + 2 + cm[1].length,
                })
              }
            }
          } else if (l > 0 && t === 0 && !NO_CLOSE_KINDS.has(kind)) {
            const openTag = rev.source.slice(absStart, absStart + Math.min(l, 64))
            const m = OPENING_NAME_RE.exec(openTag)
            if (m) {
              const firstBracket = openTag.indexOf(']')
              const exactOpenEnd = firstBracket > 0 ? absStart + firstBracket + 1 : absStart + l
              unclosedOpeners.push({
                occId: chunk.occurrenceId(slot),
                kind,
                tagName: m[1].toLowerCase(),
                start: absStart,
                openEnd: exactOpenEnd,
                end: absStart + w,
              })
            }
          }
        }

        // Cross-chunk direct-child color run for parent ContainerNode (pDelta === 0)
        if (pDelta === 0) {
          if (kind === 'color') {
            const rawAttr = chunk.attrText(slot) ?? extractSourceAttrText(rev.source, absStart, l)
            const hex = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr).trim().toLowerCase() : ''
            if (/^#[0-9a-f]{6}$/.test(hex)) {
              if (containerRunBox.current) {
                containerRunBox.current.hexes.push(hex)
                containerRunBox.current.lastAbsEnd = absStart + w
              } else {
                containerRunBox.current = { hexes: [hex], firstOccId: chunk.occurrenceId(slot), firstAbsStart: absStart, lastAbsEnd: absStart + w }
              }
            } else {
              containerRunBox.current = flushAbsColorRun(containerRunBox.current)
            }
          } else if (kind !== 'text' || rev.source.slice(absStart, absStart + w).trim().length > 0) {
            containerRunBox.current = flushAbsColorRun(containerRunBox.current)
          }
        }
      }

      // A. Local cache: keyed ONLY by (chunkId, configKey)
      const localKey = `${chunk.chunkId as ChunkId}:${configKey}`
      let localList = this.localCache.get(localKey)
      if (localList !== undefined) {
        localChunksReused++
      } else {
        localChunksAnalyzed++
        const list: RelativeDiagnostic[] = []
        // Track direct-sibling [color=#hex] runs for chunk-internal parents (pSlot >= 0)
        const siblingColorRuns = new Map<number, { hexes: string[]; firstSlot: number; firstRelStart: number; lastRelEnd: number }>()
        const flushColorRun = (pSlot: number) => {
          const run = siblingColorRuns.get(pSlot)
          if (!run) return
          if (run.hexes.length >= 3 && isCollapsibleColorSequence(run.hexes, false, 0.6)) {
            list.push({
              code: 'collapsible-gradient',
              tier: 'local',
              severity: 'info',
              message: `Sequence of ${run.hexes.length} colors can be collapsed into [gradient]`,
              occurrenceId: chunk.occurrenceId(run.firstSlot),
              relStart: run.firstRelStart,
              relEnd: run.lastRelEnd,
              nodeKind: 'color',
            })
          }
          siblingColorRuns.delete(pSlot)
        }
        for (let slot = 0; slot < chunk.rowCount; slot++) {
          const kind = kinds[chunk.kindId(slot)]
          const s = chunk.startDelta(slot)
          const fl = chunk.flags(slot)
          const pDelta = chunk.parentDelta(slot)
          const pSlot = pDelta === 0 ? -1 : slot - pDelta
          runLocalNode(
            kind, chunk.occurrenceId(slot), s, chunk.width(slot),
            chunk.leading(slot), chunk.trailing(slot), fl,
            baseOff + s, chunk.attrText(slot), false, list,
          )
          // 16. collapsible-gradient for chunk-internal parents (pSlot >= 0); pSlot === -1 is stitched across sibling chunks!
          if (pSlot >= 0) {
            if (kind === 'color') {
              const rawAttr = chunk.attrText(slot) ?? extractSourceAttrText(rev.source, baseOff + s, chunk.leading(slot))
              const hex = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr).trim().toLowerCase() : ''
              if (/^#[0-9a-f]{6}$/.test(hex)) {
                const existing = siblingColorRuns.get(pSlot)
                if (existing) {
                  existing.hexes.push(hex)
                  existing.lastRelEnd = s + chunk.width(slot)
                } else {
                  siblingColorRuns.set(pSlot, { hexes: [hex], firstSlot: slot, firstRelStart: s, lastRelEnd: s + chunk.width(slot) })
                }
              } else {
                flushColorRun(pSlot)
              }
            } else if (kind !== 'text' || rev.source.slice(baseOff + s, baseOff + s + chunk.width(slot)).trim().length > 0) {
              flushColorRun(pSlot)
            }
          }
        }
        for (const pSlot of siblingColorRuns.keys()) {
          flushColorRun(pSlot)
        }
        localList = list
        this.setBounded(this.localCache, localKey, localList)
      }

      // B. Contextual cache: keyed by (chunkId, configKey, ancestorContextKey) — SUFFICIENT!
      const ctxKey = `${localKey}:${ancestorContextKey(incomingCtx)}`
      let ctxList = this.contextualCache.get(ctxKey)
      if (ctxList !== undefined) {
        contextualChunksReused++
      } else {
        contextualChunksAnalyzed++
        const list: RelativeDiagnostic[] = []
        const slotCtx: AncestorContext[] = new Array(chunk.rowCount)
        for (let slot = 0; slot < chunk.rowCount; slot++) {
          const pd = chunk.parentDelta(slot)
          const parentCtx = pd === 0 ? incomingCtx : slotCtx[slot - pd]
          const kind = kinds[chunk.kindId(slot)]
          runContextualNode(kind, chunk.occurrenceId(slot), chunk.startDelta(slot), chunk.width(slot), parentCtx, list)
          slotCtx[slot] = pushAncestor(parentCtx, kind)
        }
        ctxList = list
        this.setBounded(this.contextualCache, ctxKey, ctxList)
      }

      const materializeData = (raw: unknown, offset: Utf16Offset): unknown => {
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

      for (let i = 0; i < localList.length; i++) {
        const d = localList[i]
        localCount++
        out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: materializeData(d.data, baseOff), related: d.related })
      }
      for (let i = 0; i < ctxList.length; i++) {
        const d = ctxList[i]
        contextualCount++
        out.push({ code: d.code, tier: d.tier, severity: d.severity, message: d.message, occurrenceId: d.occurrenceId, start: baseOff + d.relStart, end: baseOff + d.relEnd, nodeKind: d.nodeKind, data: materializeData(d.data, baseOff), related: d.related })
      }
    }

    const visit = (
      item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
      baseOff: Utf16Offset,
      ctx: AncestorContext,
      parentColorRun: { current: ActiveColorRun | null },
    ) => {
      if (item.kind === 'chunk') {
        analyzeChunk(item, baseOff, ctx, parentColorRun)
      } else if (item.kind === 'container') {
        const kind = kinds[item.kindId]
        // Direct container child breaks any active sibling color run unless it's a color container itself
        if (kind === 'color') {
          const rawAttr = item.attrText ?? extractSourceAttrText(rev.source, baseOff, item.leading)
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
        // Collect unclosed container openers / discarded closers once per container
        if (kind === 'discarded_tag' && item.utf16Width >= 4) {
          const raw = rev.source.slice(baseOff, baseOff + item.utf16Width).trim()
          const m = CLOSING_NAME_RE.exec(raw)
          if (m) discardedClosers.push({ occId: item.occurrenceId, tagName: m[1].toLowerCase(), start: baseOff, end: baseOff + item.utf16Width })
        } else if (item.leading > 0 && item.trailing === 0 && !NO_CLOSE_KINDS.has(kind)) {
          const openTag = rev.source.slice(baseOff, baseOff + Math.min(item.leading, 64))
          const m = OPENING_NAME_RE.exec(openTag)
          if (m) {
            const firstBracket = openTag.indexOf(']')
            const exactOpenEnd = firstBracket > 0 ? baseOff + firstBracket + 1 : baseOff + item.leading
            unclosedOpeners.push({
              occId: item.occurrenceId,
              kind,
              tagName: m[1].toLowerCase(),
              start: baseOff,
              openEnd: exactOpenEnd,
              end: baseOff + item.utf16Width,
            })
          }
        }
        runLocalNode(kind, item.occurrenceId, 0, item.utf16Width, item.leading, item.trailing, item.selfFlags, baseOff, item.attrText, false, localTmp)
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

    // ── Tier 3: Global Pairing (crossed-tags vs unclosed-tag) + Global Document Rules ──
    // Pair each unclosed opener with the earliest matching discarded closer after it (SemanticAnalyzer parity).
    const usedClosers = new Set<number>()
    for (const opener of unclosedOpeners) {
      let matchedIdx = -1
      for (let i = 0; i < discardedClosers.length; i++) {
        if (usedClosers.has(i)) continue
        const c = discardedClosers[i]
        if (c.tagName === opener.tagName && c.start >= opener.end) {
          matchedIdx = i
          break
        }
      }
      if (matchedIdx !== -1) {
        usedClosers.add(matchedIdx)
        const closer = discardedClosers[matchedIdx]
        globalCount++
        out.push({
          code: 'crossed-tags',
          tier: 'global',
          severity: 'warning',
          message: `[${opener.tagName}] is closed out of order by [/${opener.tagName}]`,
          occurrenceId: opener.occId,
          start: opener.start,
          end: opener.openEnd,
          nodeKind: opener.kind,
          related: [{ message: `Closing [/${opener.tagName}] ignored here`, start: closer.start, end: closer.end }],
          data: { tag: opener.tagName, at: opener.end, closerRange: { start: closer.start, end: closer.end } },
        })
      } else {
        globalCount++
        out.push({
          code: 'unclosed-tag',
          tier: 'global',
          severity: 'warning',
          message: `Unclosed [${opener.tagName}] tag`,
          occurrenceId: opener.occId,
          start: opener.start,
          end: opener.openEnd,
          nodeKind: opener.kind,
          data: { name: opener.tagName, position: opener.end },
        })
      }
    }

    // ── Tier 3b: Literal unknown-tag pairing vs orphan-closing-tag ──
    const usedLiteralClosers = new Set<number>()
    for (const op of literalOpeners) {
      let matchedIdx = -1
      for (let i = 0; i < literalClosers.length; i++) {
        if (usedLiteralClosers.has(i)) continue
        const cl = literalClosers[i]
        if (cl.tagName === op.tagName && cl.start >= op.end) {
          matchedIdx = i
          break
        }
      }
      if (matchedIdx !== -1) {
        usedLiteralClosers.add(matchedIdx)
        const cl = literalClosers[matchedIdx]
        const suggestion = suggestKnownTag(op.tagName)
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
    for (let i = 0; i < literalClosers.length; i++) {
      if (usedLiteralClosers.has(i)) continue
      const cl = literalClosers[i]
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
