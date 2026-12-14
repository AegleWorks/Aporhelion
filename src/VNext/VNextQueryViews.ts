/**
 * Quasar vNext — Phase 5: Experimental Migration of the 4 FlatSyntaxArena Consumers
 *
 * Replaces raw-string re-parsing in FlatSyntaxArena with direct queries over the
 * canonical VNextDocumentRevision:
 *  1. extractOutlineView        (replaces outlineModel.ts)
 *  2. detectSectionsView        (replaces detectSections.ts)
 *  3. extractColorSpansView     (replaces FloatingColorizerView.tsx)
 *  4. extractDocumentStatsView  (replaces QuasarEngineService.ts)
 */

import { VNEXT_FLAG_HAS_COLOR } from './VNextParser'
import type { OccurrenceId, Utf16Offset } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, walkPreorder } from './SyntaxCursor'
import type { VNextChildBranch, VNextContainerNode, VNextSyntaxChunk } from './SyntaxSnapshot'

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

export interface DocumentStatsView {
  readonly nodeCount: number
  readonly chunkCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly utf16Length: number
}

const OUTLINE_KINDS = new Set(['heading', 'box', 'boxw', 'spoilerbox', 'notice', 'quote', 'composition'])
const SECTION_KINDS = new Set(['heading', 'box', 'boxw', 'spoilerbox', 'notice', 'center'])

/** 1. Outline query directly over VNextDocumentRevision (0 re-parsing!). */
export function extractOutlineView(rev: VNextDocumentRevision): OutlineEntry[] {
  const out: OutlineEntry[] = []
  walkPreorder(rev.syntax, (n) => {
    if (!OUTLINE_KINDS.has(n.kindName)) return
    const rawAttr = n.attrText ? (n.attrText.startsWith('=') ? n.attrText.slice(1) : n.attrText) : ''
    const label = rawAttr || rev.source.slice(n.utf16Start + n.leading, Math.min(n.utf16End - n.trailing, n.utf16Start + n.leading + 40)).trim()
    out.push({ occurrenceId: n.occurrenceId, kind: n.kindName, start: n.utf16Start, end: n.utf16End, label })
  }, rev.source)
  return out
}

/** 2. Section detector directly over VNextDocumentRevision (0 re-parsing!). */
export function detectSectionsView(rev: VNextDocumentRevision): DetectedSection[] {
  const out: DetectedSection[] = []
  walkPreorder(rev.syntax, (n) => {
    if (!SECTION_KINDS.has(n.kindName)) return
    const title = n.attrText ? (n.attrText.startsWith('=') ? n.attrText.slice(1) : n.attrText) : n.kindName
    out.push({ occurrenceId: n.occurrenceId, kind: n.kindName, start: n.utf16Start, end: n.utf16End, title })
  }, rev.source)
  return out
}

/** 3. Color span extractor directly over VNextDocumentRevision (0 re-parsing!). */
export function extractColorSpansView(rev: VNextDocumentRevision): ColorSpan[] {
  const out: ColorSpan[] = []
  walkPreorder(rev.syntax, (n) => {
    if (n.kindName !== 'color') return
    const color = n.attrText ? (n.attrText.startsWith('=') ? n.attrText.slice(1) : n.attrText).trim() : ''
    if (color) {
      out.push({ occurrenceId: n.occurrenceId, color, start: n.utf16Start, end: n.utf16End })
    }
  }, rev.source)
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

// ─── Phase 7A: Monoidal Pruning + Fused Single-Pass + Selective Chunk Memoization ──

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

interface RelativeChunkViews {
  readonly outline: readonly { occId: OccurrenceId; kind: string; relStart: number; relEnd: number; label: string }[]
  readonly sections: readonly { occId: OccurrenceId; kind: string; relStart: number; relEnd: number; title: string }[]
  readonly colors: readonly { occId: OccurrenceId; color: string; relStart: number; relEnd: number }[]
}

/**
 * Phase 7A: Fused single-pass query view extractor with:
 *  - Selective per-chunk memoization (untouched chunks across revisions cost 0 re-scan!)
 *  - Monoidal branch pruning for landmark-only queries (`extractOutlinePruned`)
 */
export class VNextQueryViewsCache {
  private byChunk = new WeakMap<VNextSyntaxChunk, RelativeChunkViews>()

  clear(): void { this.byChunk = new WeakMap() }

  forEachColor(rev: VNextDocumentRevision, visit: ColorVisitor): void {
    if (rev.tokenIndex.root.pageCount > 0 && !(rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_COLOR)) return
    this.collect(rev, visit)
  }

  /** Monoidally pruned outline query: skips any branch with landmarkCount === 0 in O(1)! */
  extractOutlinePruned(rev: VNextDocumentRevision): { outline: OutlineEntry[]; branchesPruned: number; chunksScanned: number } {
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
        chunksScanned++
        for (let s = 0; s < item.rowCount; s++) {
          const k = kinds[item.kindId(s)]
          if (!OUTLINE_KINDS.has(k)) continue
          const st = baseOff + item.startDelta(s)
          const l = item.leading(s)
          const raw = item.attrText(s) ?? extractSourceAttrText(rev.source, st, l)
          const label = raw ? (raw.startsWith('=') ? raw.slice(1) : raw) : k
          outline.push({ occurrenceId: item.occurrenceId(s), kind: k, start: st, end: st + item.width(s), label })
        }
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
    return { outline, branchesPruned, chunksScanned }
  }

  /** Fused single-pass extraction of ALL 4 views with per-chunk memoization. */
  extractAllViewsFused(rev: VNextDocumentRevision): FusedQueryViewsResult {
    return this.collect(rev)
  }

  private collect(rev: VNextDocumentRevision, onColor?: ColorVisitor): FusedQueryViewsResult {
    // Synthetic trees have no token pages or parser flags.
    const pruneColors = onColor && rev.tokenIndex.root.pageCount > 0
    const outline: OutlineEntry[] = []
    const sections: DetectedSection[] = []
    const colors: ColorSpan[] = []
    const kinds = rev.syntax.kinds
    let chunksReused = 0
    let chunksScanned = 0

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

      for (let s = 0; s < chunk.rowCount; s++) {
        const k = kinds[chunk.kindId(s)]
        const isOut = OUTLINE_KINDS.has(k)
        const isSec = SECTION_KINDS.has(k)
        const isCol = k === 'color'
        if (!isOut && !isSec && !isCol) continue
        const relS = chunk.startDelta(s)
        const relE = relS + chunk.width(s)
        const absS = baseOff + relS
        const l = chunk.leading(s)
        const raw = chunk.attrText(s) ?? extractSourceAttrText(rev.source, absS, l)
        const val = raw ? (raw.startsWith('=') ? raw.slice(1) : raw).trim() : ''
        const occId = chunk.occurrenceId(s)
        if (isOut) cOut.push({ occId, kind: k, relStart: relS, relEnd: relE, label: val || k })
        if (isSec) cSec.push({ occId, kind: k, relStart: relS, relEnd: relE, title: val || k })
        if (isCol && val) cCol.push({ occId, color: val, relStart: relS, relEnd: relE })
      }

      const views: RelativeChunkViews = { outline: cOut, sections: cSec, colors: cCol }
      this.byChunk.set(chunk, views)
      return views
    }

    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
      if (pruneColors && !(item.flagsMask & VNEXT_FLAG_HAS_COLOR)) return
      if (item.kind === 'chunk') {
        const v = scanChunk(item, baseOff)
        for (const c of v.colors) {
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
      outline,
      sections,
      colors,
      stats: extractDocumentStatsView(rev),
      chunksReused,
      chunksScanned,
      branchesPruned: 0,
    }
  }
}
