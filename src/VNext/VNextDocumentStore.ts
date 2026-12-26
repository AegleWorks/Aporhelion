/**
 * Quasar vNext — Phase 3: End-to-End Vertical Slice DocumentStore
 *
 * Full lifecycle on canonical DocumentRevision (isolated in src/VNext/):
 *   open -> edit (atomic + conservative repair) -> render -> save (binary)
 *        -> undo / redo with branching DAG -> reopen (with integrity verification)
 */

import {
  EXPERIMENTAL_REFERENCE_LAYOUT,
  type DialectConfig,
  type RepairScope,
  type RevisionId,
  type TransactionResult,
  type Utf16Edit,
  type Utf16Offset,
  type VNextLayoutConfig,
} from './contracts'
import {
  applyBatchEditsToRevision,
  applyEditToRevision,
  branchFromRevision,
  compactSyntaxSnapshot,
  createDocumentRevision,
  rebaseArchivedRevision,
  type VNextDocumentRevision,
} from './DocumentRevision'
import { executeAtomicTransaction } from './invariants'
import { VNextDedicatedQueries, type SemanticReadTelemetry } from './SemanticOverlays'
import type { ChunkStorageBreakdown } from './SyntaxSnapshot'
import { VNextContextInterner } from './TokenIndex'
import { VNextDiagnosticsOverlay, type DiagnosticsOverlayOptions, type DiagnosticsRunResult } from './VNextDiagnostics'
import { exportVNextBBCode } from './VNextExporter'
import { deserializeVNextRevision, evictViewportHtmlString, serializeVNextRevision, tryGetCachedViewportHtml } from './VNextPersistence'
import { VNextPluginRegistry } from './VNextPlugins'
import { beginChunkHtmlEvictionBatch, evictChunkHtmlCacheFor, renderVNextDocumentHtml, type VNextRenderOptions } from './VNextRenderer'

export interface VNextHibernateResult {
  readonly chunksDehydrated: number
  readonly titlesDehydrated: number
  readonly revisionsPruned: number
  readonly estimatedBytesFreed: number
}

export interface RepairTelemetry {
  fastProse: number
  localChunk: number
  escalatedContainer: number
  fullDocument: number
}

export interface EscalatedEditTelemetry {
  totalEscalated: number
  causes: {
    osuPairingDialect: number
    crossChunkBoundary: number
    structuralBracketEdit: number
    other: number
  }
  maxDurationMs: number
  totalDurationMs: number
}

export interface VNextStoreTelemetry {
  readonly currentRevisionId: RevisionId
  readonly totalRevisionsInHistory: number
  readonly repairCounts: Readonly<RepairTelemetry>
  readonly escalatedEdits: Readonly<EscalatedEditTelemetry>
  readonly semanticRead: Readonly<SemanticReadTelemetry>
  readonly storage: ChunkStorageBreakdown
}

export class VNextDocumentStore {
  private _current: VNextDocumentRevision
  private _savedRevisionId: RevisionId
  private readonly revisions = new Map<RevisionId, VNextDocumentRevision>()
  /** Parent -> ordered child revision IDs (supports branching undo/redo DAG). */
  private readonly children = new Map<RevisionId, RevisionId[]>()
  /** Active redo cursor per parent (remembers last visited child branch). */
  private readonly preferredChild = new Map<RevisionId, RevisionId>()
  /** Bounded retention cap for long-running sessions (default 256 revisions; evicts oldest non-current). */
  private readonly maxHistoryRevisions: number
  readonly dedicatedQueries = new VNextDedicatedQueries()
  readonly contextInterner = new VNextContextInterner()
  readonly diagnosticsOverlay = new VNextDiagnosticsOverlay()
  readonly pluginRegistry = new VNextPluginRegistry()
  private structuralEditsSinceCompact = 0
  private readonly repairs: RepairTelemetry = {
    fastProse: 0,
    localChunk: 0,
    escalatedContainer: 0,
    fullDocument: 0,
  }
  private readonly escalated: EscalatedEditTelemetry = {
    totalEscalated: 0,
    causes: {
      osuPairingDialect: 0,
      crossChunkBoundary: 0,
      structuralBracketEdit: 0,
      other: 0,
    },
    maxDurationMs: 0,
    totalDurationMs: 0,
  }

  private constructor(initial: VNextDocumentRevision, maxHistoryRevisions = 256) {
    this._current = initial
    this._savedRevisionId = initial.id
    this.maxHistoryRevisions = maxHistoryRevisions
    this.revisions.set(initial.id, initial)
  }

  static open(
    source: string,
    dialectConfig?: DialectConfig,
    layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
    maxHistoryRevisions = 256,
  ): VNextDocumentStore {
    return new VNextDocumentStore(createDocumentRevision(source, dialectConfig, layoutConfig), maxHistoryRevisions)
  }

  static reopen(binaryArchive: Uint8Array, knownSource?: string, maxHistoryRevisions = 256): VNextDocumentStore {
    return VNextDocumentStore.fromArchivedRevision(deserializeVNextRevision(binaryArchive, knownSource), maxHistoryRevisions)
  }

  static fromArchivedRevision(revision: VNextDocumentRevision, maxHistoryRevisions = 256): VNextDocumentStore {
    return new VNextDocumentStore(rebaseArchivedRevision(revision), maxHistoryRevisions)
  }

  get current(): VNextDocumentRevision { return this._current }
  get canUndo(): boolean { return this._current.parentRevisionId !== null }
  get canRedo(): boolean { return (this.children.get(this._current.id)?.length ?? 0) > 0 }
  get isDirty(): boolean { return this._current.id !== this._savedRevisionId }
  markSaved(): void { this._savedRevisionId = this._current.id }

  getRevision(id: RevisionId): VNextDocumentRevision | undefined {
    return this.revisions.get(id)
  }

  getChildRevisions(id: RevisionId): readonly RevisionId[] {
    return this.children.get(id) ?? []
  }

  /**
   * Apply an edit atomically. If the current revision already has children (i.e. we undid),
   * automatically forks a new history branch without mutating or losing existing branches!
   */
  edit(utf16Edit: Utf16Edit, options?: { validateInvariants?: boolean }): TransactionResult {
    const base = this._current
    const isBranching = (this.children.get(base.id)?.length ?? 0) > 0

    const tEdit0 = performance.now()
    const result = executeAtomicTransaction(
      base,
      () => (isBranching ? branchFromRevision(base, utf16Edit) : applyEditToRevision(base, utf16Edit)),
      options?.validateInvariants ?? false,
    )
    const editDurationMs = performance.now() - tEdit0

    if (result.ok) {
      const next = result.revision as VNextDocumentRevision
      this.revisions.set(next.id, next)
      const list = this.children.get(base.id) ?? []
      list.push(next.id)
      this.children.set(base.id, list)
      this.preferredChild.set(base.id, next.id)
      this._current = next
      this.diagnosticsOverlay.advanceTagBalance(next)
      this.pruneHistoryIfNeeded()
      const scope = next.deltaFromParent?.repairScope
      this.recordRepairScope(scope)
      if (scope === 'local-chunk' || scope === 'escalated-container') {
        this.structuralEditsSinceCompact++
        if (this.structuralEditsSinceCompact >= 512) {
          this.compactIfFragmented()
        }
      } else if (scope === 'full-document') {
        this.structuralEditsSinceCompact = 0
      }
      if (scope === 'escalated-container' || scope === 'full-document') {
        this.recordEscalatedCause(base, utf16Edit, editDurationMs)
      }
      if (next.tokenTelemetry) {
        this.dedicatedQueries.telemetry.semanticTokensScanned += next.tokenTelemetry.semanticTokensScanned
        this.dedicatedQueries.telemetry.physicalTokensResummarized += next.tokenTelemetry.physicalTokensResummarized
        this.dedicatedQueries.telemetry.contextsRecomputed += next.tokenTelemetry.contextsRecomputed
      }
    }
    return result
  }

  /**
   * Phase 7B.1 Front 3: Apply N validated non-overlapping edits as ONE consolidated
   * revision, ONE RevisionDelta, and ONE undo step (eliminating N× intermediate rebuilds).
   */
  editBatch(
    descendingEdits: readonly Utf16Edit[],
    originalEdits: readonly Utf16Edit[],
    options?: { validateInvariants?: boolean },
  ): TransactionResult {
    const base = this._current
    const tEdit0 = performance.now()
    const result = executeAtomicTransaction(
      base,
      () => applyBatchEditsToRevision(base, descendingEdits, originalEdits),
      options?.validateInvariants ?? false,
    )
    const editDurationMs = performance.now() - tEdit0
    if (result.ok) {
      const next = result.revision as VNextDocumentRevision
      this.revisions.set(next.id, next)
      const list = this.children.get(base.id) ?? []
      list.push(next.id)
      this.children.set(base.id, list)
      this.preferredChild.set(base.id, next.id)
      this._current = next
      this.diagnosticsOverlay.advanceTagBalance(next)
      this.pruneHistoryIfNeeded()
      const scope = next.deltaFromParent?.repairScope
      this.recordRepairScope(scope)
      if (scope === 'local-chunk' || scope === 'escalated-container') {
        this.structuralEditsSinceCompact++
        if (this.structuralEditsSinceCompact >= 512) {
          this.compactIfFragmented()
        }
      } else if (scope === 'full-document') {
        this.structuralEditsSinceCompact = 0
      }
      if (scope === 'escalated-container' || scope === 'full-document') {
        this.recordEscalatedCause(base, originalEdits[0], editDurationMs)
      }
      if (next.tokenTelemetry) {
        this.dedicatedQueries.telemetry.semanticTokensScanned += next.tokenTelemetry.semanticTokensScanned
        this.dedicatedQueries.telemetry.physicalTokensResummarized += next.tokenTelemetry.physicalTokensResummarized
        this.dedicatedQueries.telemetry.contextsRecomputed += next.tokenTelemetry.contextsRecomputed
      }
    }
    return result
  }

  /** Evict oldest revisions beyond `maxHistoryRevisions` (never evicting `_current`) + clear caches on dispose. */
  private pruneHistoryIfNeeded(): void {
    if (this.revisions.size <= this.maxHistoryRevisions) return
    const toRemove = this.revisions.size - this.maxHistoryRevisions
    const evictHtml = toRemove > 1 ? beginChunkHtmlEvictionBatch() : evictChunkHtmlCacheFor
    let removed = 0
    for (const id of this.revisions.keys()) {
      if (id === this._current.id) continue
      const evicted = this.revisions.get(id)
      if (evicted) evictHtml(evicted.syntax)
      this.revisions.delete(id)
      this.children.delete(id)
      this.preferredChild.delete(id)
      removed++
      if (removed >= toRemove) break
    }
  }

  /**
   * Compact fragmented underfilled chunks (< 25% average fill across > 64 chunks) in place
   * while preserving 100% of OccurrenceIds, `revisionId`, `source`, and `tokenIndex`.
   */
  compactIfFragmented(force = false): boolean {
    const rev = this._current
    const syn = rev.syntax
    const cap = syn.config.chunkCapacity
    const isFragmented =
      syn.chunkCount > 64 &&
      syn.nodeCount < syn.chunkCount * Math.max(1, cap >>> 2)
    if (!force && !isFragmented) {
      if (this.structuralEditsSinceCompact >= 512) this.structuralEditsSinceCompact = 0
      return false
    }
    const res = compactSyntaxSnapshot(rev)
    this.structuralEditsSinceCompact = 0
    if (!res.changed) return false
    evictChunkHtmlCacheFor(syn)
    const compacted: VNextDocumentRevision = { ...rev, syntax: res.syntax }
    this._current = compacted
    this.revisions.set(compacted.id, compacted)
    return true
  }

  /**
   * Release decoded syntax columns, cached HTML strings, diagnostic caches, and stale history
   * without losing document state (pool-backed chunks re-hydrate transparently in ~0.03 ms).
   * When `keepRange` is given, syntax chunks and cached HTML overlapping `[start, end)` remain hot in RAM.
   */
  hibernate(
    keepRange?: { readonly start: Utf16Offset; readonly end: Utf16Offset },
    options?: { readonly retainRevisions?: number },
  ): VNextHibernateResult {
    // Full tab hibernation is the ideal zero-jank window to compact fragmented edited trees.
    if (!keepRange && this.structuralEditsSinceCompact > 0) {
      this.compactIfFragmented()
    }
    const { chunksDehydrated, titlesDehydrated, bytesFreed } = this._current.syntax.dehydrate(keepRange)
    const retain = options?.retainRevisions ?? (keepRange ? this.maxHistoryRevisions : 8)
    const htmlCacheFreed = evictChunkHtmlCacheFor(this._current.syntax, keepRange)
    const viewportHtmlFreed = keepRange ? 0 : evictViewportHtmlString(this._current)
    // Only wipe diagnostics cache on full hibernation; scroll-driven keepRange hibernation keeps diagnostics hot.
    if (!keepRange) {
      this.diagnosticsOverlay.clearCache()
    }

    let revisionsPruned = 0
    if (this.revisions.size > retain) {
      const toRemove = this.revisions.size - retain
      const evictHistoryHtml = toRemove > 1 ? beginChunkHtmlEvictionBatch() : evictChunkHtmlCacheFor
      for (const id of this.revisions.keys()) {
        if (id === this._current.id) continue
        const evicted = this.revisions.get(id)
        if (evicted) evictHistoryHtml(evicted.syntax)
        this.revisions.delete(id)
        this.children.delete(id)
        this.preferredChild.delete(id)
        revisionsPruned++
        if (revisionsPruned >= toRemove) break
      }
    }

    return {
      chunksDehydrated,
      titlesDehydrated,
      revisionsPruned,
      estimatedBytesFreed: bytesFreed + htmlCacheFreed + viewportHtmlFreed,
    }
  }

  dispose(): void {
    const evictHtml = this.revisions.size > 1 ? beginChunkHtmlEvictionBatch() : evictChunkHtmlCacheFor
    for (const rev of this.revisions.values()) {
      evictHtml(rev.syntax)
    }
    this.revisions.clear()
    this.children.clear()
    this.preferredChild.clear()
    this.diagnosticsOverlay.clearCache()
  }

  private recordRepairScope(scope: RepairScope | undefined): void {
    if (scope === 'fast-prose') this.repairs.fastProse++
    else if (scope === 'local-chunk') this.repairs.localChunk++
    else if (scope === 'escalated-container') this.repairs.escalatedContainer++
    else if (scope === 'full-document') this.repairs.fullDocument++
  }

  private recordEscalatedCause(base: VNextDocumentRevision, edit: Utf16Edit, durationMs: number): void {
    this.escalated.totalEscalated++
    this.escalated.totalDurationMs += durationMs
    if (durationMs > this.escalated.maxDurationMs) this.escalated.maxDurationMs = durationMs
    const replacedEnd = Math.min(edit.end, edit.start + 4096)
    const replaced = replacedEnd > edit.start ? base.source.slice(edit.start, replacedEnd) : ''
    const insSample = edit.insertedText.length > 4096 ? edit.insertedText.slice(0, 4096) : edit.insertedText
    const hasBrackets = /[\[\]\n]/.test(insSample) || /[\[\]\n]/.test(replaced)
    if (hasBrackets) {
      this.escalated.causes.structuralBracketEdit++
    } else if (base.dialectConfig.pairing === 'osu') {
      this.escalated.causes.osuPairingDialect++
    } else if (edit.end > edit.start) {
      this.escalated.causes.crossChunkBoundary++
    } else {
      this.escalated.causes.other++
    }
  }

  /** O(1) immutable revision swap to parent. */
  undo(): VNextDocumentRevision | null {
    const parentId = this._current.parentRevisionId
    if (parentId === null) return null
    const parent = this.revisions.get(parentId)
    if (!parent) return null
    this.preferredChild.set(parentId, this._current.id)
    this._current = parent
    this.diagnosticsOverlay.advanceTagBalance(parent)
    return parent
  }

  /** O(1) immutable revision swap to child branch (defaults to most recently visited branch). */
  redo(branchIndex?: number): VNextDocumentRevision | null {
    const list = this.children.get(this._current.id)
    if (!list || list.length === 0) return null
    const targetId = branchIndex !== undefined
      ? list[branchIndex]
      : (this.preferredChild.get(this._current.id) ?? list[list.length - 1])
    if (targetId === undefined) return null
    const target = this.revisions.get(targetId)
    if (!target) return null
    this._current = target
    this.diagnosticsOverlay.advanceTagBalance(target)
    return target
  }

  checkout(revisionId: RevisionId): VNextDocumentRevision | null {
    const target = this.revisions.get(revisionId)
    if (!target) return null
    this._current = target
    this.diagnosticsOverlay.advanceTagBalance(target)
    return target
  }

  /**
   * Re-evaluate configuration (dialect / pairing / strictMode / tagRegistryVersion)
   * WITHOUT editing document text — creates a new immutable revision on the DAG!
   */
  updateDialectConfig(nextConfig: DialectConfig): VNextDocumentRevision {
    const base = this._current
    const fullText = base.source.slice(0, base.source.utf16Length)
    const reparsed = createDocumentRevision(fullText, nextConfig, base.syntax.config)
    const next: VNextDocumentRevision = {
      ...reparsed,
      parentRevisionId: base.id,
      historyBranchId: base.historyBranchId,
    }
    this.revisions.set(next.id, next)
    const list = this.children.get(base.id) ?? []
    list.push(next.id)
    this.children.set(base.id, list)
    this.preferredChild.set(base.id, next.id)
    this._current = next
    return next
  }

  diagnostics(options?: DiagnosticsOverlayOptions): DiagnosticsRunResult {
    return this.diagnosticsOverlay.analyze(this._current, {
      pluginRegistry: options?.pluginRegistry ?? this.pluginRegistry,
      tokens: options?.tokens,
      tokenVersion: options?.tokenVersion,
      maxDocumentUtf16: options?.maxDocumentUtf16,
    })
  }

  renderHtml(options?: VNextRenderOptions): string {
    const merged: VNextRenderOptions = {
      pluginRegistry: this.pluginRegistry,
      revision: this._current,
      dedicatedQueries: this.dedicatedQueries,
      ...options,
    }
    const cached = tryGetCachedViewportHtml(this._current, merged)
    if (cached !== null) return cached
    return renderVNextDocumentHtml(this._current.syntax, this._current.source, merged)
  }

  exportBBCode(): string {
    return exportVNextBBCode(this._current.syntax, this._current.source)
  }

  saveBinary(): Uint8Array {
    return serializeVNextRevision(this._current)
  }

  telemetry(): VNextStoreTelemetry {
    return {
      currentRevisionId: this._current.id,
      totalRevisionsInHistory: this.revisions.size,
      repairCounts: { ...this.repairs },
      escalatedEdits: {
        totalEscalated: this.escalated.totalEscalated,
        causes: { ...this.escalated.causes },
        maxDurationMs: Number(this.escalated.maxDurationMs.toFixed(3)),
        totalDurationMs: Number(this.escalated.totalDurationMs.toFixed(3)),
      },
      semanticRead: { ...this.dedicatedQueries.telemetry },
      storage: this._current.syntax.measureStorageBreakdown(),
    }
  }
}
