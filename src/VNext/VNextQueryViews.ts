/**
 * Quasar vNext — Phase 5 & vNext-Native Sub-µs Query Views
 *
 * Replaces raw-string re-parsing and unpruned AST walks with exact monoidal
 * O(1) pruning (`landmarkCount`, `flagsMask`, `extFlagsMask`) + chunk-identity
 * `WeakMap<VNextSyntaxChunk>` + snapshot-identity `WeakMap<VNextSyntaxSnapshot>`
 * caching directly over `VNextDocumentRevision`.
 */

import {
  VNEXT_EXT_HAS_EMAIL,
  VNEXT_EXT_HAS_GRADIENT,
  VNEXT_EXT_HAS_IMAGEMAP,
  VNEXT_EXT_HAS_OSU_CARD,
  VNEXT_FLAG_HAS_CENTER,
  VNEXT_FLAG_HAS_CODE,
  VNEXT_FLAG_HAS_COLOR,
  VNEXT_FLAG_HAS_DOLLAR,
  VNEXT_FLAG_HAS_LANDMARK,
  VNEXT_FLAG_HAS_LIST,
  VNEXT_FLAG_HAS_MULTILINE_BLOCK,
  VNEXT_FLAG_HAS_URL,
  VNEXT_KIND_COLOR,
} from './VNextParser'
import type { OccurrenceId, Utf16Edit, Utf16Offset } from './contracts'
import { hasParsedTokens, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, walkPreorder } from './SyntaxCursor'
import {
  readChunkColumnsInternal,
  type VNextChildBranch,
  type VNextContainerNode,
  type VNextSyntaxChunk,
  type VNextSyntaxSnapshot,
} from './SyntaxSnapshot'

export interface OutlineEntry {
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly label: string
}

export interface DetectedSection {
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly title: string
}

export interface ColorSpan {
  readonly occurrenceId: OccurrenceId
  readonly color: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
}

export interface LinkEntry {
  readonly occurrenceId: OccurrenceId
  readonly kind: 'url' | 'email'
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly target: string
}

export interface ImagemapEntry {
  readonly occurrenceId: OccurrenceId
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
}

export interface FoldingSpan {
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
}

export interface CodeLensTarget {
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly attrText: string | undefined
}

export interface TokenCensusEntry {
  readonly token: string
  readonly count: number
  readonly spans: readonly { readonly start: Utf16Offset; readonly end: Utf16Offset }[]
}

export interface GradientTagEntry {
  readonly occurrenceId: OccurrenceId
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly attrText: string | undefined
}

export interface DocumentStatsView {
  readonly nodeCount: number
  readonly chunkCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly utf16Length: number
}

const OUTLINE_KINDS = new Set(['heading', 'box', 'boxw', 'spoilerbox', 'notice', 'quote', 'composition'])
const SECTION_KINDS = new Set(['heading', 'box', 'boxw', 'spoilerbox', 'notice', 'center'])
const LINK_KINDS = new Set(['url', 'email'])
const IMAGEMAP_KINDS = new Set(['imagemap'])
const GRADIENT_KINDS = new Set(['gradient'])
const CODELENS_KINDS = new Set([
  'box', 'boxw', 'spoilerbox', 'imagemap', 'gradient', 'composition',
  'code', 'list', 'quote', 'notice', 'heading', 'profilecard', 'beatmap', 'score', 'progress',
])
const FOLDABLE_KINDS = new Set([
  'box', 'boxw', 'spoilerbox', 'quote', 'notice', 'code', 'list', 'imagemap',
  'center', 'left', 'right', 'align', 'composition', 'tables', 'gallery', 'columns', 'scroll', 'container',
])

const CODELENS_FLAG_MASK = VNEXT_FLAG_HAS_LANDMARK | VNEXT_FLAG_HAS_CODE | VNEXT_FLAG_HAS_LIST
const CODELENS_EXT_MASK = VNEXT_EXT_HAS_IMAGEMAP | VNEXT_EXT_HAS_GRADIENT | VNEXT_EXT_HAS_OSU_CARD
const TOKEN_NAME_RE = /\$[a-zA-Z_][a-zA-Z0-9_.-]*/g

const EMPTY_OUTLINE: readonly OutlineEntry[] = Object.freeze([])
const EMPTY_SECTIONS: readonly DetectedSection[] = Object.freeze([])
const EMPTY_COLORS: readonly ColorSpan[] = Object.freeze([])
const EMPTY_LINKS: readonly LinkEntry[] = Object.freeze([])
const EMPTY_IMAGEMAPS: readonly ImagemapEntry[] = Object.freeze([])
const EMPTY_FOLDS: readonly FoldingSpan[] = Object.freeze([])
const EMPTY_CODELENS: readonly CodeLensTarget[] = Object.freeze([])
const EMPTY_TOKENS: readonly TokenCensusEntry[] = Object.freeze([])
const EMPTY_GRADIENTS: readonly GradientTagEntry[] = Object.freeze([])
const EMPTY_EDITS: readonly Utf16Edit[] = Object.freeze([])

/** 1. Outline query directly over VNextDocumentRevision (O(1) empty fast-exit + monoidal pruning!). */
export function extractOutlineView(rev: VNextDocumentRevision): OutlineEntry[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && rev.syntax.root.landmarkCount === 0) return []
  const out: OutlineEntry[] = []
  walkPreorder(rev.syntax, (n) => {
    const rawAttr = n.attrText ? (n.attrText.startsWith('=') ? n.attrText.slice(1) : n.attrText) : ''
    const label = rawAttr || rev.source.slice(n.utf16Start + n.leading, Math.min(n.utf16End - n.trailing, n.utf16Start + n.leading + 40)).trim()
    out.push({ occurrenceId: n.occurrenceId, kind: n.kindName, start: n.utf16Start, end: n.utf16End, label })
  }, rev.source, undefined, { kinds: OUTLINE_KINDS, parsed })
  return out
}

/** 2. Section detector directly over VNextDocumentRevision (O(1) empty fast-exit + monoidal pruning!). */
export function detectSectionsView(rev: VNextDocumentRevision): DetectedSection[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && rev.syntax.root.landmarkCount === 0 && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_CENTER) === 0) {
    return []
  }
  const out: DetectedSection[] = []
  walkPreorder(rev.syntax, (n) => {
    const title = n.attrText ? (n.attrText.startsWith('=') ? n.attrText.slice(1) : n.attrText) : n.kindName
    out.push({ occurrenceId: n.occurrenceId, kind: n.kindName, start: n.utf16Start, end: n.utf16End, title })
  }, rev.source, undefined, { kinds: SECTION_KINDS, parsed })
  return out
}

/** 3. Color span extractor directly over VNextDocumentRevision (O(1) empty fast-exit!). */
export function extractColorSpansView(rev: VNextDocumentRevision): ColorSpan[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_COLOR) === 0) return []
  const out: ColorSpan[] = []
  walkPreorder(rev.syntax, (n) => {
    const color = n.attrText ? (n.attrText.startsWith('=') ? n.attrText.slice(1) : n.attrText).trim() : ''
    if (color) {
      out.push({ occurrenceId: n.occurrenceId, color, start: n.utf16Start, end: n.utf16End })
    }
  }, rev.source, undefined, { kinds: new Set(['color']), parsed })
  return out
}

/** 4. O(1) document stats from canonical SyntaxSnapshot monoids (0 re-parsing, 0 tree walk!). */
export function extractDocumentStatsView(rev: VNextDocumentRevision): DocumentStatsView {
  return {
    nodeCount: rev.syntax.nodeCount,
    chunkCount: rev.syntax.chunkCount,
    blockCount: rev.syntax.root.blockCount,
    landmarkCount: rev.syntax.root.landmarkCount,
    utf16Length: rev.source.utf16Length,
  }
}

/** 5. O(1)-pruned Links view (url + email). */
export function extractLinksView(rev: VNextDocumentRevision): readonly LinkEntry[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_URL) === 0 && (rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_EMAIL) === 0) {
    return EMPTY_LINKS
  }
  const out: LinkEntry[] = []
  walkPreorder(rev.syntax, (n) => {
    const rawAttr = n.attrText ? (n.attrText.startsWith('=') ? n.attrText.slice(1) : n.attrText).trim() : ''
    const target = rawAttr || rev.source.slice(n.utf16Start + n.leading, n.utf16End - n.trailing).trim()
    if (target) {
      out.push({
        occurrenceId: n.occurrenceId,
        kind: n.kindName as 'url' | 'email',
        start: n.utf16Start,
        end: n.utf16End,
        target,
      })
    }
  }, rev.source, undefined, { kinds: LINK_KINDS, parsed })
  return out
}

/** 6. O(1)-pruned Imagemaps view. */
export function extractImagemapsView(rev: VNextDocumentRevision): readonly ImagemapEntry[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && (rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_IMAGEMAP) === 0) return EMPTY_IMAGEMAPS
  const out: ImagemapEntry[] = []
  walkPreorder(rev.syntax, (n) => {
    out.push({
      occurrenceId: n.occurrenceId,
      start: n.utf16Start,
      end: n.utf16End,
      innerStart: n.utf16Start + n.leading,
      innerEnd: n.utf16End - n.trailing,
    })
  }, undefined, undefined, { kinds: IMAGEMAP_KINDS, parsed })
  return out
}

/** 7. O(1)-pruned Multiline Folding Ranges view. */
export function extractFoldingRangesView(rev: VNextDocumentRevision): readonly FoldingSpan[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_MULTILINE_BLOCK) === 0) return EMPTY_FOLDS
  const out: FoldingSpan[] = []
  const kinds = rev.syntax.kinds
  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
    if (parsed && (item.flagsMask & VNEXT_FLAG_HAS_MULTILINE_BLOCK) === 0) return
    if (item.kind === 'chunk') {
      const cols = readChunkColumnsInternal(item)
      const cFlags = cols.flags
      const cKinds = cols.kindIds
      const cStart = cols.startDelta
      const cWidth = cols.width
      const cOcc = cols.occIds
      const occMin = item.occMin
      const occContig = item.occContiguous
      const n = item.rowCount
      for (let s = 0; s < n; s++) {
        if (parsed && cFlags !== null && (cFlags[s] & VNEXT_FLAG_HAS_MULTILINE_BLOCK) === 0) continue
        const k = kinds[cKinds[s]]
        if (!FOLDABLE_KINDS.has(k)) continue
        const st = baseOff + cStart[s]
        const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
        out.push({ occurrenceId: occId, kind: k, start: st, end: st + cWidth[s] })
      }
    } else if (item.kind === 'container') {
      const k = kinds[item.kindId]
      if (FOLDABLE_KINDS.has(k)) {
        out.push({ occurrenceId: item.occurrenceId, kind: k, start: baseOff, end: baseOff + item.utf16Width })
      }
      visit(item.body, baseOff + item.leading)
    } else {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        visit(item.children[i], off)
        off += item.children[i].utf16Width
      }
    }
  }
  visit(rev.syntax.root, 0)
  return out
}

/** 8. O(1)-pruned CodeLens targets view. */
export function extractCodeLensTargetsView(rev: VNextDocumentRevision): readonly CodeLensTarget[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && (rev.syntax.root.flagsMask & CODELENS_FLAG_MASK) === 0 && (rev.syntax.root.extFlagsMask & CODELENS_EXT_MASK) === 0) {
    return EMPTY_CODELENS
  }
  const out: CodeLensTarget[] = []
  const kinds = rev.syntax.kinds
  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
    if (parsed && (item.flagsMask & CODELENS_FLAG_MASK) === 0 && (item.extFlagsMask & CODELENS_EXT_MASK) === 0) return
    if (item.kind === 'chunk') {
      const cols = readChunkColumnsInternal(item)
      const cKinds = cols.kindIds
      const cStart = cols.startDelta
      const cWidth = cols.width
      const cLead = cols.leading
      const cOcc = cols.occIds
      const cAttr = cols.attrTexts
      const occMin = item.occMin
      const occContig = item.occContiguous
      const n = item.rowCount
      for (let s = 0; s < n; s++) {
        const k = kinds[cKinds[s]]
        if (!CODELENS_KINDS.has(k)) continue
        const st = baseOff + cStart[s]
        const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
        out.push({
          occurrenceId: occId,
          kind: k,
          start: st,
          end: st + cWidth[s],
          attrText: cAttr?.get(s) ?? extractSourceAttrText(rev.source, st, cLead[s]),
        })
      }
    } else if (item.kind === 'container') {
      const k = kinds[item.kindId]
      if (CODELENS_KINDS.has(k)) {
        out.push({
          occurrenceId: item.occurrenceId,
          kind: k,
          start: baseOff,
          end: baseOff + item.utf16Width,
          attrText: item.attrText ?? extractSourceAttrText(rev.source, baseOff, item.leading),
        })
      }
      visit(item.body, baseOff + item.leading)
    } else {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        visit(item.children[i], off)
        off += item.children[i].utf16Width
      }
    }
  }
  visit(rev.syntax.root, 0)
  return out
}

/** 9. O(1)-pruned Design Token Census (`$token` occurrences across attributes & text). */
export function extractTokenCensusView(rev: VNextDocumentRevision): readonly TokenCensusEntry[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_DOLLAR) === 0) return EMPTY_TOKENS
  const byToken = new Map<string, { start: Utf16Offset; end: Utf16Offset }[]>()
  const scanSlice = (absStart: number, text: string) => {
    if (text.indexOf('$') === -1) return
    TOKEN_NAME_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = TOKEN_NAME_RE.exec(text)) !== null) {
      const name = m[0]
      let list = byToken.get(name)
      if (!list) { list = []; byToken.set(name, list) }
      list.push({ start: absStart + m.index, end: absStart + m.index + name.length })
    }
  }
  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
    if (parsed && (item.flagsMask & VNEXT_FLAG_HAS_DOLLAR) === 0) return
    if (item.kind === 'chunk') {
      const cols = readChunkColumnsInternal(item)
      const cFlags = cols.flags
      const cStart = cols.startDelta
      const cWidth = cols.width
      const cLead = cols.leading
      const cSub = cols.subtreeSize
      const n = item.rowCount
      for (let s = 0; s < n; s++) {
        if (parsed && cFlags !== null && (cFlags[s] & VNEXT_FLAG_HAS_DOLLAR) === 0) {
          s += cSub[s] - 1
          continue
        }
        const st = baseOff + cStart[s]
        if (cSub[s] === 1) {
          scanSlice(st, rev.source.slice(st, st + cWidth[s]))
        } else if (cLead[s] > 0) {
          scanSlice(st, rev.source.slice(st, st + cLead[s]))
        }
      }
    } else if (item.kind === 'container') {
      if (item.leading > 0) scanSlice(baseOff, rev.source.slice(baseOff, baseOff + item.leading))
      visit(item.body, baseOff + item.leading)
    } else {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        visit(item.children[i], off)
        off += item.children[i].utf16Width
      }
    }
  }
  visit(rev.syntax.root, 0)
  if (byToken.size === 0) return EMPTY_TOKENS
  const out: TokenCensusEntry[] = []
  for (const [token, spans] of byToken) {
    out.push({ token, count: spans.length, spans })
  }
  return out
}

/** 10. O(1)-pruned Rename Token planner (`$oldToken` -> `$newToken`). */
export function planRenameTokenView(rev: VNextDocumentRevision, oldToken: string, newToken: string): readonly Utf16Edit[] {
  if (!oldToken || oldToken === newToken) return EMPTY_EDITS
  if (hasParsedTokens(rev) && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_DOLLAR) === 0) return EMPTY_EDITS
  const normalizedOld = oldToken.startsWith('$') ? oldToken : `$${oldToken}`
  const normalizedNew = newToken.startsWith('$') ? newToken : `$${newToken}`
  const census = extractTokenCensusView(rev)
  for (let i = 0; i < census.length; i++) {
    if (census[i].token === normalizedOld) {
      return census[i].spans.map(sp => ({ start: sp.start, end: sp.end, insertedText: normalizedNew }))
    }
  }
  return EMPTY_EDITS
}

/** 11. O(1)-pruned Gradient tag extractor. */
export function extractGradientTagsView(rev: VNextDocumentRevision): readonly GradientTagEntry[] {
  const parsed = hasParsedTokens(rev)
  if (parsed && (rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_GRADIENT) === 0) return EMPTY_GRADIENTS
  const out: GradientTagEntry[] = []
  walkPreorder(rev.syntax, (n) => {
    out.push({ occurrenceId: n.occurrenceId, start: n.utf16Start, end: n.utf16End, attrText: n.attrText })
  }, rev.source, undefined, { kinds: GRADIENT_KINDS, parsed })
  return out
}

// ─── Phase 7A + vNext-Native: Monoidal Pruning + Chunk & Snapshot Memoization ──

export interface FusedQueryViewsResult {
  readonly outline: readonly OutlineEntry[]
  readonly sections: readonly DetectedSection[]
  readonly colors: readonly ColorSpan[]
  readonly stats: DocumentStatsView
  readonly chunksReused: number
  readonly chunksScanned: number
  readonly branchesPruned: number
}

type ColorVisitor = (color: string, start: number, end: number) => void

interface RelativeOutlineEntry {
  readonly occId: OccurrenceId
  readonly kind: string
  readonly relStart: number
  readonly relEnd: number
  readonly label: string
}

interface RelativeLinkEntry {
  readonly occId: OccurrenceId
  readonly kind: 'url' | 'email'
  readonly relStart: number
  readonly relEnd: number
  readonly target: string
}

interface RelativeFoldingEntry {
  readonly occId: OccurrenceId
  readonly kind: string
  readonly relStart: number
  readonly relEnd: number
}

interface RelativeImagemapEntry {
  readonly occId: OccurrenceId
  readonly relStart: number
  readonly relEnd: number
  readonly relInnerStart: number
  readonly relInnerEnd: number
}

interface RelativeCodeLensEntry {
  readonly occId: OccurrenceId
  readonly kind: string
  readonly relStart: number
  readonly relEnd: number
  readonly attrText: string | undefined
}

interface RelativeChunkViews {
  readonly outline: readonly RelativeOutlineEntry[]
  readonly sections: readonly { occId: OccurrenceId; kind: string; relStart: number; relEnd: number; title: string }[]
  readonly colors: readonly { occId: OccurrenceId; color: string; relStart: number; relEnd: number }[]
}

/**
 * vNext-Native QueryViewsCache:
 *  - Per-chunk `WeakMap<VNextSyntaxChunk>` memoization (untouched chunks across edits cost 0 re-scan!)
 *  - Per-snapshot `WeakMap<VNextSyntaxSnapshot>` memoization (repeat queries on same revision cost ~30 ns!)
 *  - Exact monoidal branch pruning (`landmarkCount`, `flagsMask`, `extFlagsMask`)
 */
export class VNextQueryViewsCache {
  private byChunk = new WeakMap<VNextSyntaxChunk, RelativeChunkViews>()
  private outlineByChunk = new WeakMap<VNextSyntaxChunk, readonly RelativeOutlineEntry[]>()
  private linksByChunk = new WeakMap<VNextSyntaxChunk, readonly RelativeLinkEntry[]>()
  private foldsByChunk = new WeakMap<VNextSyntaxChunk, readonly RelativeFoldingEntry[]>()
  private imagemapsByChunk = new WeakMap<VNextSyntaxChunk, readonly RelativeImagemapEntry[]>()
  private codelensByChunk = new WeakMap<VNextSyntaxChunk, readonly RelativeCodeLensEntry[]>()
  private outlineBySnap = new WeakMap<VNextSyntaxSnapshot, { outline: OutlineEntry[]; branchesPruned: number; chunksScanned: number }>()
  private linksBySnap = new WeakMap<VNextSyntaxSnapshot, readonly LinkEntry[]>()
  private foldsBySnap = new WeakMap<VNextSyntaxSnapshot, readonly FoldingSpan[]>()
  private imagemapsBySnap = new WeakMap<VNextSyntaxSnapshot, readonly ImagemapEntry[]>()
  private codelensBySnap = new WeakMap<VNextSyntaxSnapshot, readonly CodeLensTarget[]>()
  private fusedBySnap = new WeakMap<VNextSyntaxSnapshot, FusedQueryViewsResult>()

  clear(): void {
    this.byChunk = new WeakMap()
    this.outlineByChunk = new WeakMap()
    this.linksByChunk = new WeakMap()
    this.foldsByChunk = new WeakMap()
    this.imagemapsByChunk = new WeakMap()
    this.codelensByChunk = new WeakMap()
    this.outlineBySnap = new WeakMap()
    this.linksBySnap = new WeakMap()
    this.foldsBySnap = new WeakMap()
    this.imagemapsBySnap = new WeakMap()
    this.codelensBySnap = new WeakMap()
    this.fusedBySnap = new WeakMap()
  }

  forEachColor(rev: VNextDocumentRevision, visit: ColorVisitor): void {
    if (hasParsedTokens(rev) && !(rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_COLOR)) return
    this.collect(rev, visit)
  }

  /** Monoidally pruned + chunk/snapshot cached outline query. */
  extractOutlinePruned(rev: VNextDocumentRevision): { outline: OutlineEntry[]; branchesPruned: number; chunksScanned: number } {
    const parsed = hasParsedTokens(rev)
    if (parsed && rev.syntax.root.landmarkCount === 0) {
      return { outline: [], branchesPruned: 1, chunksScanned: 0 }
    }
    const memo = this.outlineBySnap.get(rev.syntax)
    if (memo !== undefined) return memo

    const outline: OutlineEntry[] = []
    let branchesPruned = 0
    let chunksScanned = 0
    const kinds = rev.syntax.kinds

    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
      if (item.landmarkCount === 0) {
        if (item.kind === 'branch') branchesPruned++
        return
      }
      if (item.kind === 'chunk') {
        const cachedList = this.byChunk.get(item)?.outline ?? this.outlineByChunk.get(item)
        if (cachedList !== undefined) {
          for (let i = 0; i < cachedList.length; i++) {
            const e = cachedList[i]
            outline.push({ occurrenceId: e.occId, kind: e.kind, start: baseOff + e.relStart, end: baseOff + e.relEnd, label: e.label })
          }
          return
        }
        chunksScanned++
        const cols = readChunkColumnsInternal(item)
        const cKinds = cols.kindIds
        const cStart = cols.startDelta
        const cWidth = cols.width
        const cLead = cols.leading
        const cOcc = cols.occIds
        const cAttr = cols.attrTexts
        const occMin = item.occMin
        const occContig = item.occContiguous
        const n = item.rowCount
        const chunkOut: RelativeOutlineEntry[] = []
        for (let s = 0; s < n; s++) {
          const k = kinds[cKinds[s]]
          if (!OUTLINE_KINDS.has(k)) continue
          const relStart = cStart[s]
          const relEnd = relStart + cWidth[s]
          const st = baseOff + relStart
          const l = cLead[s]
          const raw = cAttr?.get(s) ?? extractSourceAttrText(rev.source, st, l)
          const label = raw ? (raw.startsWith('=') ? raw.slice(1) : raw) : k
          const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
          chunkOut.push({ occId, kind: k, relStart, relEnd, label })
          outline.push({ occurrenceId: occId, kind: k, start: st, end: baseOff + relEnd, label })
        }
        this.outlineByChunk.set(item, chunkOut)
      } else if (item.kind === 'container') {
        const k = kinds[item.kindId]
        if (OUTLINE_KINDS.has(k)) {
          const raw = item.attrText ?? extractSourceAttrText(rev.source, baseOff, item.leading)
          const label = raw ? (raw.startsWith('=') ? raw.slice(1) : raw) : k
          outline.push({ occurrenceId: item.occurrenceId, kind: k, start: baseOff, end: baseOff + item.utf16Width, label })
        }
        visit(item.body, baseOff + item.leading)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          visit(item.children[i], off)
          off += item.children[i].utf16Width
        }
      }
    }

    visit(rev.syntax.root, 0)
    const res = { outline, branchesPruned, chunksScanned }
    this.outlineBySnap.set(rev.syntax, res)
    return res
  }

  extractLinks(rev: VNextDocumentRevision): readonly LinkEntry[] {
    const parsed = hasParsedTokens(rev)
    if (parsed && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_URL) === 0 && (rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_EMAIL) === 0) {
      return EMPTY_LINKS
    }
    const memo = this.linksBySnap.get(rev.syntax)
    if (memo !== undefined) return memo

    const out: LinkEntry[] = []
    const kinds = rev.syntax.kinds
    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
      if (parsed && (item.flagsMask & VNEXT_FLAG_HAS_URL) === 0 && (item.extFlagsMask & VNEXT_EXT_HAS_EMAIL) === 0) return
      if (item.kind === 'chunk') {
        let cached = this.linksByChunk.get(item)
        if (cached === undefined) {
          const cols = readChunkColumnsInternal(item)
          const cKinds = cols.kindIds
          const cStart = cols.startDelta
          const cWidth = cols.width
          const cLead = cols.leading
          const cTrail = cols.trailing
          const cOcc = cols.occIds
          const cAttr = cols.attrTexts
          const occMin = item.occMin
          const occContig = item.occContiguous
          const n = item.rowCount
          const entries: RelativeLinkEntry[] = []
          for (let s = 0; s < n; s++) {
            const k = kinds[cKinds[s]]
            if (!LINK_KINDS.has(k)) continue
            const relStart = cStart[s]
            const relEnd = relStart + cWidth[s]
            const absStart = baseOff + relStart
            const l = cLead[s]
            const rawAttr = cAttr?.get(s) ?? extractSourceAttrText(rev.source, absStart, l)
            const attrVal = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr).trim() : ''
            const target = attrVal || rev.source.slice(absStart + l, baseOff + relEnd - cTrail[s]).trim()
            if (!target) continue
            const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
            entries.push({ occId, kind: k as 'url' | 'email', relStart, relEnd, target })
          }
          cached = entries
          this.linksByChunk.set(item, cached)
        }
        for (let i = 0; i < cached.length; i++) {
          const e = cached[i]
          out.push({ occurrenceId: e.occId, kind: e.kind, start: baseOff + e.relStart, end: baseOff + e.relEnd, target: e.target })
        }
      } else if (item.kind === 'container') {
        const k = kinds[item.kindId]
        if (LINK_KINDS.has(k)) {
          const rawAttr = item.attrText ?? extractSourceAttrText(rev.source, baseOff, item.leading)
          const attrVal = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr).trim() : ''
          const target = attrVal || rev.source.slice(baseOff + item.leading, baseOff + item.utf16Width - item.trailing).trim()
          if (target) {
            out.push({ occurrenceId: item.occurrenceId, kind: k as 'url' | 'email', start: baseOff, end: baseOff + item.utf16Width, target })
          }
        }
        visit(item.body, baseOff + item.leading)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          visit(item.children[i], off)
          off += item.children[i].utf16Width
        }
      }
    }
    visit(rev.syntax.root, 0)
    this.linksBySnap.set(rev.syntax, out)
    return out
  }

  extractFoldingRanges(rev: VNextDocumentRevision): readonly FoldingSpan[] {
    const parsed = hasParsedTokens(rev)
    if (parsed && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_MULTILINE_BLOCK) === 0) {
      return EMPTY_FOLDS
    }
    const memo = this.foldsBySnap.get(rev.syntax)
    if (memo !== undefined) return memo

    const out: FoldingSpan[] = []
    const kinds = rev.syntax.kinds
    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
      if (parsed && (item.flagsMask & VNEXT_FLAG_HAS_MULTILINE_BLOCK) === 0) return
      if (item.kind === 'chunk') {
        let cached = this.foldsByChunk.get(item)
        if (cached === undefined) {
          const cols = readChunkColumnsInternal(item)
          const cFlags = cols.flags
          const cKinds = cols.kindIds
          const cStart = cols.startDelta
          const cWidth = cols.width
          const cOcc = cols.occIds
          const occMin = item.occMin
          const occContig = item.occContiguous
          const n = item.rowCount
          const entries: RelativeFoldingEntry[] = []
          for (let s = 0; s < n; s++) {
            if (parsed && cFlags !== null && (cFlags[s] & VNEXT_FLAG_HAS_MULTILINE_BLOCK) === 0) continue
            const k = kinds[cKinds[s]]
            if (!FOLDABLE_KINDS.has(k)) continue
            const relStart = cStart[s]
            const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
            entries.push({ occId, kind: k, relStart, relEnd: relStart + cWidth[s] })
          }
          cached = entries
          this.foldsByChunk.set(item, cached)
        }
        for (let i = 0; i < cached.length; i++) {
          const e = cached[i]
          out.push({ occurrenceId: e.occId, kind: e.kind, start: baseOff + e.relStart, end: baseOff + e.relEnd })
        }
      } else if (item.kind === 'container') {
        const k = kinds[item.kindId]
        if (FOLDABLE_KINDS.has(k)) {
          out.push({ occurrenceId: item.occurrenceId, kind: k, start: baseOff, end: baseOff + item.utf16Width })
        }
        visit(item.body, baseOff + item.leading)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          visit(item.children[i], off)
          off += item.children[i].utf16Width
        }
      }
    }
    visit(rev.syntax.root, 0)
    this.foldsBySnap.set(rev.syntax, out)
    return out
  }

  extractImagemaps(rev: VNextDocumentRevision): readonly ImagemapEntry[] {
    const parsed = hasParsedTokens(rev)
    if (parsed && (rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_IMAGEMAP) === 0) {
      return EMPTY_IMAGEMAPS
    }
    const memo = this.imagemapsBySnap.get(rev.syntax)
    if (memo !== undefined) return memo

    const out: ImagemapEntry[] = []
    const kinds = rev.syntax.kinds
    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
      if (parsed && (item.extFlagsMask & VNEXT_EXT_HAS_IMAGEMAP) === 0) return
      if (item.kind === 'chunk') {
        let cached = this.imagemapsByChunk.get(item)
        if (cached === undefined) {
          const cols = readChunkColumnsInternal(item)
          const cKinds = cols.kindIds
          const cStart = cols.startDelta
          const cWidth = cols.width
          const cLead = cols.leading
          const cTrail = cols.trailing
          const cOcc = cols.occIds
          const occMin = item.occMin
          const occContig = item.occContiguous
          const n = item.rowCount
          const entries: RelativeImagemapEntry[] = []
          for (let s = 0; s < n; s++) {
            const k = kinds[cKinds[s]]
            if (!IMAGEMAP_KINDS.has(k)) continue
            const relStart = cStart[s]
            const relEnd = relStart + cWidth[s]
            const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
            entries.push({ occId, relStart, relEnd, relInnerStart: relStart + cLead[s], relInnerEnd: relEnd - cTrail[s] })
          }
          cached = entries
          this.imagemapsByChunk.set(item, cached)
        }
        for (let i = 0; i < cached.length; i++) {
          const e = cached[i]
          out.push({
            occurrenceId: e.occId,
            start: baseOff + e.relStart,
            end: baseOff + e.relEnd,
            innerStart: baseOff + e.relInnerStart,
            innerEnd: baseOff + e.relInnerEnd,
          })
        }
      } else if (item.kind === 'container') {
        const k = kinds[item.kindId]
        if (IMAGEMAP_KINDS.has(k)) {
          out.push({
            occurrenceId: item.occurrenceId,
            start: baseOff,
            end: baseOff + item.utf16Width,
            innerStart: baseOff + item.leading,
            innerEnd: baseOff + item.utf16Width - item.trailing,
          })
        }
        visit(item.body, baseOff + item.leading)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          visit(item.children[i], off)
          off += item.children[i].utf16Width
        }
      }
    }
    visit(rev.syntax.root, 0)
    this.imagemapsBySnap.set(rev.syntax, out)
    return out
  }

  extractCodeLensTargets(rev: VNextDocumentRevision): readonly CodeLensTarget[] {
    const parsed = hasParsedTokens(rev)
    if (parsed && (rev.syntax.root.flagsMask & CODELENS_FLAG_MASK) === 0 && (rev.syntax.root.extFlagsMask & CODELENS_EXT_MASK) === 0) {
      return EMPTY_CODELENS
    }
    const memo = this.codelensBySnap.get(rev.syntax)
    if (memo !== undefined) return memo

    const out: CodeLensTarget[] = []
    const kinds = rev.syntax.kinds
    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
      if (parsed && (item.flagsMask & CODELENS_FLAG_MASK) === 0 && (item.extFlagsMask & CODELENS_EXT_MASK) === 0) return
      if (item.kind === 'chunk') {
        let cached = this.codelensByChunk.get(item)
        if (cached === undefined) {
          const cols = readChunkColumnsInternal(item)
          const cKinds = cols.kindIds
          const cStart = cols.startDelta
          const cWidth = cols.width
          const cLead = cols.leading
          const cOcc = cols.occIds
          const cAttr = cols.attrTexts
          const occMin = item.occMin
          const occContig = item.occContiguous
          const n = item.rowCount
          const entries: RelativeCodeLensEntry[] = []
          for (let s = 0; s < n; s++) {
            const k = kinds[cKinds[s]]
            if (!CODELENS_KINDS.has(k)) continue
            const relStart = cStart[s]
            const st = baseOff + relStart
            const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
            entries.push({
              occId,
              kind: k,
              relStart,
              relEnd: relStart + cWidth[s],
              attrText: cAttr?.get(s) ?? extractSourceAttrText(rev.source, st, cLead[s]),
            })
          }
          cached = entries
          this.codelensByChunk.set(item, cached)
        }
        for (let i = 0; i < cached.length; i++) {
          const e = cached[i]
          out.push({ occurrenceId: e.occId, kind: e.kind, start: baseOff + e.relStart, end: baseOff + e.relEnd, attrText: e.attrText })
        }
      } else if (item.kind === 'container') {
        const k = kinds[item.kindId]
        if (CODELENS_KINDS.has(k)) {
          out.push({
            occurrenceId: item.occurrenceId,
            kind: k,
            start: baseOff,
            end: baseOff + item.utf16Width,
            attrText: item.attrText ?? extractSourceAttrText(rev.source, baseOff, item.leading),
          })
        }
        visit(item.body, baseOff + item.leading)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          visit(item.children[i], off)
          off += item.children[i].utf16Width
        }
      }
    }
    visit(rev.syntax.root, 0)
    this.codelensBySnap.set(rev.syntax, out)
    return out
  }

  /** Fused single-pass extraction of ALL 4 views with per-chunk & per-snapshot memoization. */
  extractAllViewsFused(rev: VNextDocumentRevision): FusedQueryViewsResult {
    const cached = this.fusedBySnap.get(rev.syntax)
    if (cached !== undefined) {
      return {
        ...cached,
        chunksReused: rev.syntax.chunkCount,
        chunksScanned: 0,
      }
    }
    const res = this.collect(rev)
    this.fusedBySnap.set(rev.syntax, res)
    return res
  }

  private collect(rev: VNextDocumentRevision, onColor?: ColorVisitor): FusedQueryViewsResult {
    // Synthetic trees have no token pages or parser flags.
    const parsed = hasParsedTokens(rev)
    const pruneColors = Boolean(onColor) && parsed
    const outline: OutlineEntry[] = []
    const sections: DetectedSection[] = []
    const colors: ColorSpan[] = []
    const kinds = rev.syntax.kinds
    let chunksReused = 0
    let chunksScanned = 0
    let branchesPruned = 0

    const scanChunk = (chunk: VNextSyntaxChunk, baseOff: Utf16Offset): RelativeChunkViews => {
      const cached = this.byChunk.get(chunk)
      if (cached !== undefined) {
        chunksReused++
        return cached
      }
      chunksScanned++
      const cOut: { occId: OccurrenceId; kind: string; relStart: number; relEnd: number; label: string }[] = []
      const cSec: { occId: OccurrenceId; kind: string; relStart: number; relEnd: number; title: string }[] = []
      const cCol: { occId: OccurrenceId; color: string; relStart: number; relEnd: number }[] = []

      const cols = readChunkColumnsInternal(chunk)
      const cKinds = cols.kindIds
      const cStart = cols.startDelta
      const cWidth = cols.width
      const cLead = cols.leading
      const cOcc = cols.occIds
      const cAttr = cols.attrTexts
      const occMin = chunk.occMin
      const occContig = chunk.occContiguous
      const n = chunk.rowCount
      for (let s = 0; s < n; s++) {
        const kid = cKinds[s]
        const k = kinds[kid]
        const isCol = kid === VNEXT_KIND_COLOR || k === 'color'
        const isOut = !isCol && OUTLINE_KINDS.has(k)
        const isSec = !isCol && SECTION_KINDS.has(k)
        if (!isOut && !isSec && !isCol) continue
        const relS = cStart[s]
        const relE = relS + cWidth[s]
        const absS = baseOff + relS
        const l = cLead[s]
        const raw = cAttr?.get(s) ?? extractSourceAttrText(rev.source, absS, l)
        const val = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
        const occId = (occContig || cOcc === null ? occMin + s : cOcc[s]) as OccurrenceId
        if (isOut) cOut.push({ occId, kind: k, relStart: relS, relEnd: relE, label: val || k })
        if (isSec) cSec.push({ occId, kind: k, relStart: relS, relEnd: relE, title: val || k })
        if (isCol && val) cCol.push({ occId, color: val, relStart: relS, relEnd: relE })
      }

      const views: RelativeChunkViews = { outline: cOut, sections: cSec, colors: cCol }
      this.byChunk.set(chunk, views)
      return views
    }

    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
      if (pruneColors && !(item.flagsMask & VNEXT_FLAG_HAS_COLOR)) {
        if (item.kind === 'branch') branchesPruned++
        return
      }
      if (!onColor && parsed && item.landmarkCount === 0 && (item.flagsMask & (VNEXT_FLAG_HAS_COLOR | VNEXT_FLAG_HAS_CENTER)) === 0) {
        if (item.kind === 'branch') branchesPruned++
        return
      }
      if (item.kind === 'chunk') {
        const v = scanChunk(item, baseOff)
        for (let i = 0; i < v.colors.length; i++) {
          const c = v.colors[i]
          const start = baseOff + c.relStart
          const end = baseOff + c.relEnd
          if (onColor) onColor(c.color, start, end)
          else colors.push({ occurrenceId: c.occId, color: c.color, start, end })
        }
        if (onColor) return
        for (let i = 0; i < v.outline.length; i++) {
          const e = v.outline[i]
          outline.push({ occurrenceId: e.occId, kind: e.kind, start: baseOff + e.relStart, end: baseOff + e.relEnd, label: e.label })
        }
        for (let i = 0; i < v.sections.length; i++) {
          const e = v.sections[i]
          sections.push({ occurrenceId: e.occId, kind: e.kind, start: baseOff + e.relStart, end: baseOff + e.relEnd, title: e.title })
        }
      } else if (item.kind === 'container') {
        const k = kinds[item.kindId]
        if (k === 'color' || (!onColor && (OUTLINE_KINDS.has(k) || SECTION_KINDS.has(k)))) {
          const raw = item.attrText ?? extractSourceAttrText(rev.source, baseOff, item.leading)
          const val = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
          if (OUTLINE_KINDS.has(k)) outline.push({ occurrenceId: item.occurrenceId, kind: k, start: baseOff, end: baseOff + item.utf16Width, label: val || k })
          if (SECTION_KINDS.has(k)) sections.push({ occurrenceId: item.occurrenceId, kind: k, start: baseOff, end: baseOff + item.utf16Width, title: val || k })
          if (onColor && val) onColor(val, baseOff, baseOff + item.utf16Width)
          else if (k === 'color' && val) colors.push({ occurrenceId: item.occurrenceId, color: val, start: baseOff, end: baseOff + item.utf16Width })
        }
        visit(item.body, baseOff + item.leading)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          visit(item.children[i], off)
          off += item.children[i].utf16Width
        }
      }
    }

    visit(rev.syntax.root, 0)
    return {
      outline: outline.length > 0 ? outline : (EMPTY_OUTLINE as OutlineEntry[]),
      sections: sections.length > 0 ? sections : (EMPTY_SECTIONS as DetectedSection[]),
      colors: colors.length > 0 ? colors : (EMPTY_COLORS as ColorSpan[]),
      stats: extractDocumentStatsView(rev),
      chunksReused,
      chunksScanned,
      branchesPruned,
    }
  }
}
