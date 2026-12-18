/**
 * Quasar vNext — Phase 6A: VNextSyntaxBackend
 *
 * Implements the neutral `DocumentSyntaxBackend` contract over `VNextDocumentStore`.
 * Guarantees:
 * - Single authoritative engine (`kind = 'vnext'`), zero GreenNode/RedNode materialization.
 * - Atomic single-edit and multi-edit transactions with strict UTF-16 validation and
 *   reverse-offset application (no offset drift, clean rollback on failure).
 * - Revision-stamped async diagnostics (`scheduleDiagnostics` / `analyzeAsync`) that
 *   discard stale results whenever a newer revision has been committed or on disposal.
 * - Strictly read-only, frozen `CompatRedNodeView` projection for transitional consumers.
 */

import type {
  BackendDiagnostic,
  BackendEventListener,
  BackendEventMap,
  BackendEventName,
  BackendNodeView,
  BackendRevisionDelta,
  BackendSnapshotHandle,
  BackendTransactionOutcome,
  DocumentSyntaxBackend,
} from './backendContract'
import {
  EXPERIMENTAL_REFERENCE_LAYOUT,
  type DialectConfig,
  type OccurrenceId,
  type RepairScope,
  type RevisionId,
  type Utf16Edit,
  type Utf16Offset,
  type Utf16Span,
  type VNextLayoutConfig,
} from './contracts'
import { hasParsedTokens, type VNextDocumentRevision } from './DocumentRevision'
import {
  findAncestorsAtOffset,
  findAtOffset,
  findByOccurrenceId,
  findEnclosingRenderedOccurrenceId,
  queryFormatsAtRange,
  resolveRenderedIdRunsForRanges,
  walkPreorder,
  type VNextAlignment,
  type VNextCursor,
  type VNextToggleFormat,
} from './SyntaxCursor'
import type { DiagnosticsOverlayOptions } from './VNextDiagnostics'
import { VNextDocumentStore, type VNextHibernateResult } from './VNextDocumentStore'
import { exportVNextBBCodeDetailed } from './VNextExporter'
import {
  VNextDifferentialChunkStore,
  type DifferentialSaveMetrics,
} from './VNextPersistence'
import type { VNextRenderOptions } from './VNextRenderer'

function toSnapshotHandle(rev: VNextDocumentRevision): BackendSnapshotHandle {
  // Consumers can keep handles after history eviction or disposal. A source
  // slice must not keep the revision's syntax tree or token index alive.
  const source = rev.source
  return {
    revisionId: rev.id,
    parentRevisionId: rev.parentRevisionId,
    historyBranchId: rev.historyBranchId,
    utf16Length: source.utf16Length,
    nodeCount: rev.syntax.root.nodeCount,
    dialectConfig: rev.dialectConfig,
    sliceSource(start: Utf16Offset, end: Utf16Offset): string {
      return source.slice(start, end)
    },
  }
}

function toNodeView(
  rev: VNextDocumentRevision,
  cursor: VNextCursor | null,
): BackendNodeView | null {
  if (!cursor) return null
  return {
    occurrenceId: cursor.occurrenceId,
    kind: cursor.kindName,
    start: cursor.utf16Start,
    end: cursor.utf16End,
    innerStart: cursor.innerStart,
    innerEnd: cursor.innerEnd,
    attrText: cursor.attrText(rev.source),
  }
}

export class VNextSyntaxBackend implements DocumentSyntaxBackend {
  readonly kind = 'vnext' as const
  readonly store: VNextDocumentStore

  private _disposed = false
  private _cachedHandleRevId: RevisionId | null = null
  private _cachedHandle: BackendSnapshotHandle | null = null
  private _lastDiagnosticsRevisionId: RevisionId | null = null
  private _lastDiagnostics: readonly BackendDiagnostic[] = []
  private _lastDiagPluginReg: unknown = undefined
  private _lastDiagPluginVer = -1
  private _lastDiagTokens: unknown = undefined
  private _lastDiagTokenVer: number | undefined = undefined
  private _lastDiagMaxUtf16: number | undefined = undefined
  private _pendingDiagTimer: ReturnType<typeof setTimeout> | null = null
  private _staleDropsCount = 0
  private readonly listeners: { [K in BackendEventName]: Set<BackendEventListener<K>> } = {
    revision_changed: new Set(),
    diagnostics_updated: new Set(),
    config_changed: new Set(),
    disposed: new Set(),
  }

  private constructor(store: VNextDocumentStore) {
    this.store = store
  }

  static open(
    source: string,
    dialectConfig?: DialectConfig,
    layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
    maxHistoryRevisions = 256,
  ): VNextSyntaxBackend {
    return new VNextSyntaxBackend(VNextDocumentStore.open(source, dialectConfig, layoutConfig, maxHistoryRevisions))
  }

  static reopenArchive(
    binaryArchive: Uint8Array,
    knownSource?: string,
    maxHistoryRevisions = 256,
  ): VNextSyntaxBackend {
    return new VNextSyntaxBackend(VNextDocumentStore.reopen(binaryArchive, knownSource, maxHistoryRevisions))
  }

  static reopenDifferential(
    chunkStore: VNextDifferentialChunkStore,
    docId: string,
    sourceText: string,
  ): VNextSyntaxBackend {
    const store = VNextDocumentStore.fromArchivedRevision(chunkStore.loadDifferential(docId, sourceText))
    return new VNextSyntaxBackend(store)
  }

  get current(): BackendSnapshotHandle {
    const rev = this.store.current
    if (this._cachedHandle !== null && this._cachedHandleRevId === rev.id) {
      return this._cachedHandle
    }
    const handle = toSnapshotHandle(rev)
    this._cachedHandleRevId = rev.id
    this._cachedHandle = handle
    return handle
  }

  get isDisposed(): boolean {
    return this._disposed
  }

  get canUndo(): boolean {
    return !this._disposed && this.store.canUndo
  }

  get canRedo(): boolean {
    return !this._disposed && this.store.canRedo
  }

  /** Telemetry counter: how many stale async diagnostic emissions were safely dropped. */
  get staleDiagnosticsDropped(): number {
    return this._staleDropsCount
  }

  /** Last diagnostics committed for a revision (always stamped with its RevisionId). */
  get lastDiagnosticsState(): { readonly revisionId: RevisionId | null; readonly diagnostics: readonly BackendDiagnostic[] } {
    return {
      revisionId: this._lastDiagnosticsRevisionId,
      diagnostics: this._lastDiagnostics,
    }
  }

  getSnapshot(id: RevisionId): BackendSnapshotHandle | undefined {
    const rev = this.store.getRevision(id)
    return rev ? toSnapshotHandle(rev) : undefined
  }

  getChildRevisions(id: RevisionId): readonly RevisionId[] {
    return this.store.getChildRevisions(id)
  }

  undo(): BackendSnapshotHandle | null {
    if (this._disposed) return null
    const prev = this.current
    const rev = this.store.undo()
    if (!rev) return null
    this.cancelPendingDiagnostics()
    const next = toSnapshotHandle(rev)
    this.emit('revision_changed', { previous: prev, current: next, delta: null })
    return next
  }

  redo(branchIndex?: number): BackendSnapshotHandle | null {
    if (this._disposed) return null
    const prev = this.current
    const rev = this.store.redo(branchIndex)
    if (!rev) return null
    this.cancelPendingDiagnostics()
    const next = toSnapshotHandle(rev)
    this.emit('revision_changed', { previous: prev, current: next, delta: null })
    return next
  }

  checkout(id: RevisionId): BackendSnapshotHandle | null {
    if (this._disposed) return null
    const prev = this.current
    const rev = this.store.checkout(id)
    if (!rev) return null
    this.cancelPendingDiagnostics()
    const next = toSnapshotHandle(rev)
    this.emit('revision_changed', { previous: prev, current: next, delta: null })
    return next
  }

  applyEdit(edit: Utf16Edit): BackendTransactionOutcome {
    return this.applyEdits([edit])
  }

  /**
   * Atomic multi-edit transaction in base-revision UTF-16 coordinates:
   * 1. Rejects out-of-bounds, non-integer, inverted, or overlapping ranges.
   * 2. Applies edits in reverse offset order so earlier UTF-16 coordinates stay exact.
   * 3. Rolls back to `baseRevId` if any step fails; emits exactly one `revision_changed`
   *    event on success.
   */
  applyEdits(edits: readonly Utf16Edit[]): BackendTransactionOutcome {
    if (this._disposed) {
      return { ok: false, snapshot: this.current, error: new Error('VNextSyntaxBackend is disposed') }
    }
    const baseRev = this.store.current
    const prevHandle = toSnapshotHandle(baseRev)
    if (edits.length === 0) {
      return { ok: true, snapshot: prevHandle, delta: null }
    }

    const docLen = baseRev.source.utf16Length
    for (const edit of edits) {
      if (
        !Number.isInteger(edit.start) ||
        !Number.isInteger(edit.end) ||
        edit.start < 0 ||
        edit.end < edit.start ||
        edit.end > docLen
      ) {
        return {
          ok: false,
          snapshot: prevHandle,
          error: new RangeError(`Invalid UTF-16 edit range [${edit.start}, ${edit.end}) for length ${docLen}`),
        }
      }
    }

    // Validate non-overlapping ranges in ascending order
    const ascending = [...edits].sort((a, b) => a.start - b.start)
    for (let i = 1; i < ascending.length; i++) {
      const prev = ascending[i - 1]
      const curr = ascending[i]
      if (curr.start < prev.end) {
        return {
          ok: false,
          snapshot: prevHandle,
          error: new RangeError(
            `Overlapping UTF-16 edits: [${prev.start}, ${prev.end}) overlaps [${curr.start}, ${curr.end})`,
          ),
        }
      }
    }

    // Apply in descending start order as ONE consolidated revision & ONE undo step!
    const res = ascending.length === 1
      ? this.store.edit(ascending[0])
      : this.store.editBatch(ascending.reverse(), edits)
    if (!res.ok) {
      this.store.checkout(baseRev.id)
      return { ok: false, snapshot: prevHandle, error: res.error }
    }

    this.cancelPendingDiagnostics()
    const nextRev = this.store.current
    const nextHandle = toSnapshotHandle(nextRev)
    const d = nextRev.deltaFromParent
    const delta: BackendRevisionDelta = {
      baseRevisionId: baseRev.id,
      targetRevisionId: nextRev.id,
      repairScope: d?.repairScope ?? 'full-document',
      utf16Edits: edits,
      chunksCreated: d?.chunksCreated ?? 0,
      bytesAllocated: d?.bytesAllocated ?? 0,
    }
    this.emit('revision_changed', { previous: prevHandle, current: nextHandle, delta })
    return { ok: true, snapshot: nextHandle, delta }
  }

  findAtOffset(utf16Offset: Utf16Offset): BackendNodeView | null {
    const rev = this.store.current
    return toNodeView(rev, findAtOffset(rev.syntax, utf16Offset))
  }

  findByOccurrenceId(occId: OccurrenceId): BackendNodeView | null {
    const rev = this.store.current
    return toNodeView(rev, findByOccurrenceId(rev.syntax, occId).cursor)
  }

  /**
   * Native vNext O(log N) enclosing rendered element lookup for a UTF-16 offset.
   * Returns the `OccurrenceId` emitted as `data-node-id` in Preview, or `null`.
   */
  findEnclosingRenderedIdAtOffset(utf16Offset: Utf16Offset): OccurrenceId | null {
    return findEnclosingRenderedOccurrenceId(this.store.current.syntax, utf16Offset)
  }

  /**
   * Native vNext O(log N + K) block-id run resolution for Monaco selection ranges.
   * Returns stringified `OccurrenceId`s matching `data-node-id` in Preview DOM.
   */
  resolveBlockIdRuns(ranges: readonly { readonly start: number; readonly end: number }[]): string[][] {
    return resolveRenderedIdRunsForRanges(this.store.current.syntax, ranges)
  }

  /**
   * Native vNext O(log N) query for active inline formats and direct alignment
   * covering `[start, end)` — used by PreviewNodeMenu without `RedNode`.
   */
  queryFormatsAtRange(
    start: Utf16Offset,
    end: Utf16Offset = start,
  ): { readonly formats: VNextToggleFormat[]; readonly alignment: VNextAlignment | null } {
    return queryFormatsAtRange(this.store.current.syntax, start, end)
  }

  /**
   * Native vNext O(log N) innermost-first ancestor chain at `utf16Offset`.
   * Zero `RedNode` / `GreenNode` allocation.
   */
  findAncestorsAtOffset(utf16Offset: Utf16Offset): BackendNodeView[] {
    const rev = this.store.current
    return findAncestorsAtOffset(rev.syntax, utf16Offset)
      .map((c) => toNodeView(rev, c))
      .filter((v): v is BackendNodeView => v !== null)
  }

  /**
   * Native vNext zero-RedNode preorder query for all nodes matching `kinds`.
   */
  findNodesByKind(kinds: ReadonlySet<string>): BackendNodeView[] {
    const rev = this.store.current
    const out: BackendNodeView[] = []
    walkPreorder(
      rev.syntax,
      (n) => {
        out.push({
          occurrenceId: n.occurrenceId,
          kind: n.kindName,
          start: n.utf16Start,
          end: n.utf16End,
          innerStart: n.utf16Start + n.leading,
          innerEnd: n.utf16End - n.trailing,
          attrText: n.attrText,
        })
      },
      rev.source,
      undefined,
      { kinds, parsed: hasParsedTokens(rev) },
    )
    return out
  }

  renderHtml(options?: VNextRenderOptions): string {
    return this.store.renderHtml(options)
  }

  exportBBCode(): { readonly text: string; readonly passedThrough: boolean } {
    const detailed = exportVNextBBCodeDetailed(this.store.current.syntax, this.store.current.source)
    return { text: detailed.text, passedThrough: detailed.passedThrough }
  }

  /** Returns crossed and unclosed tag diagnostics whose opener intersects the range. */
  tagBalanceDiagnostics(range: Utf16Span): readonly BackendDiagnostic[] {
    return this.store.diagnosticsOverlay.analyzeTagBalance(this.store.current, range)
  }

  diagnostics(options?: DiagnosticsOverlayOptions): readonly BackendDiagnostic[] {
    const rev = this.store.current
    const pluginReg = options?.pluginRegistry ?? this.store.pluginRegistry
    const pluginVer = pluginReg?.version ?? rev.dialectConfig.tagRegistryVersion
    const cacheable = options?.tokens === undefined || options?.tokenVersion !== undefined
    if (
      cacheable &&
      this._lastDiagnosticsRevisionId === rev.id &&
      this._lastDiagPluginReg === pluginReg &&
      this._lastDiagPluginVer === pluginVer &&
      this._lastDiagTokens === options?.tokens &&
      this._lastDiagTokenVer === options?.tokenVersion &&
      this._lastDiagMaxUtf16 === options?.maxDocumentUtf16
    ) {
      return this._lastDiagnostics
    }
    const run = this.store.diagnostics(options)
    const src = rev.source
    const mapped: BackendDiagnostic[] = run.diagnostics.map((d) => {
      let fixes = d.fixes
      let data = d.data
      if (d.code === 'box-missing-equals') {
        const openTag = src.slice(d.start, d.end)
        if (openTag.endsWith(']')) {
          data = { ...(typeof data === 'object' && data ? data : {}), range: { start: d.start, end: d.end } }
          if (!fixes) {
            fixes = [{
              description: `Add '=' to ${openTag}`,
              isAutomatic: true,
              operations: [{ kind: 'replace_text', range: { start: d.start, end: d.end }, newText: `${openTag.slice(0, -1)}=]` }],
            }]
          }
        }
      } else if (d.code === 'collapsible-gradient') {
        const slice = src.slice(d.start, d.end)
        const segRe = /\[color=(#[0-9a-fA-F]{6})\]([\s\S]*?)\[\/color\]/gi
        const hexes: string[] = []
        let plain = ''
        let m: RegExpExecArray | null
        while ((m = segRe.exec(slice)) !== null) {
          hexes.push(m[1])
          plain += m[2]
        }
        if (hexes.length >= 2 && plain.length > 0) {
          const replacementText = `[gradient=${hexes[0]},${hexes[hexes.length - 1]}]${plain}[/gradient]`
          data = { ...(typeof data === 'object' && data ? data : {}), range: { start: d.start, end: d.end }, replacementText }
          if (!fixes) {
            fixes = [{
              description: 'Collapse into [gradient]',
              isAutomatic: false,
              operations: [{ kind: 'replace_text', range: { start: d.start, end: d.end }, newText: replacementText }],
            }]
          }
        }
      }
      return {
        code: d.code,
        tier: d.tier,
        severity: d.severity,
        message: d.message,
        occurrenceId: d.occurrenceId,
        start: d.start,
        end: d.end,
        nodeKind: d.nodeKind,
        data,
        fixes,
        related: d.related,
      }
    })
    this._lastDiagnosticsRevisionId = rev.id
    this._lastDiagnostics = mapped
    this._lastDiagPluginReg = pluginReg
    this._lastDiagPluginVer = pluginVer
    this._lastDiagTokens = options?.tokens
    this._lastDiagTokenVer = options?.tokenVersion
    this._lastDiagMaxUtf16 = options?.maxDocumentUtf16
    return mapped
  }

  /**
   * Revision-stamped async diagnostics (timer-based debounce).
   * If the document advances to a newer revision or is disposed before the timer
   * fires, the stale result is discarded and NEVER emitted.
   */
  scheduleDiagnostics(delayMs = 10, options?: DiagnosticsOverlayOptions): RevisionId {
    const targetRevId = this.store.current.id
    this.cancelPendingDiagnostics()
    this._pendingDiagTimer = setTimeout(() => {
      this._pendingDiagTimer = null
      if (this._disposed || this.store.current.id !== targetRevId) {
        this._staleDropsCount++
        return
      }
      const diags = this.diagnostics(options)
      // Re-verify revision identity before emitting
      if (this._disposed || this.store.current.id !== targetRevId) {
        this._staleDropsCount++
        return
      }
      this.emit('diagnostics_updated', { revisionId: targetRevId, diagnostics: diags })
    }, delayMs)
    return targetRevId
  }

  /**
   * Revision-stamped Promise-based async diagnostics (e.g. worker / microtask boundary).
   * Returns `null` and suppresses `diagnostics_updated` if superseded by a newer revision.
   */
  async analyzeAsync(
    options?: DiagnosticsOverlayOptions,
    delayMs = 0,
  ): Promise<{ readonly revisionId: RevisionId; readonly diagnostics: readonly BackendDiagnostic[] } | null> {
    const targetRevId = this.store.current.id
    if (delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
    } else {
      await Promise.resolve()
    }
    if (this._disposed || this.store.current.id !== targetRevId) {
      this._staleDropsCount++
      return null
    }
    const diags = this.diagnostics(options)
    if (this._disposed || this.store.current.id !== targetRevId) {
      this._staleDropsCount++
      return null
    }
    const payload = { revisionId: targetRevId, diagnostics: diags }
    this.emit('diagnostics_updated', payload)
    return payload
  }

  updateDialectConfig(next: DialectConfig): BackendSnapshotHandle {
    if (this._disposed) {
      throw new Error('Cannot updateDialectConfig on a disposed VNextSyntaxBackend')
    }
    this.cancelPendingDiagnostics()
    const prev = this.current
    const rev = this.store.updateDialectConfig(next)
    const handle = toSnapshotHandle(rev)
    this.emit('config_changed', { revisionId: rev.id, config: rev.dialectConfig })
    this.emit('revision_changed', { previous: prev, current: handle, delta: null })
    return handle
  }

  saveArchive(): Uint8Array {
    return this.store.saveBinary()
  }

  saveDifferential(chunkStore: VNextDifferentialChunkStore, docId = 'default'): DifferentialSaveMetrics {
    return chunkStore.saveDifferential(docId, this.store.current)
  }

  on<K extends BackendEventName>(event: K, listener: BackendEventListener<K>): () => void {
    const set = this.listeners[event] as Set<BackendEventListener<K>>
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  /**
   * Release off-screen or background-tab RAM (dehydrates pool-backed chunks/titles,
   * evicts cached chunk HTML & diagnostic caches) while keeping document semantics 100% intact.
   */
  hibernate(
    keepRange?: { readonly start: Utf16Offset; readonly end: Utf16Offset },
    options?: { readonly retainRevisions?: number },
  ): VNextHibernateResult {
    if (this._disposed) {
      return { chunksDehydrated: 0, titlesDehydrated: 0, revisionsPruned: 0, estimatedBytesFreed: 0 }
    }
    return this.store.hibernate(keepRange, options)
  }

  dispose(): void {
    if (this._disposed) return
    this.cancelPendingDiagnostics()
    const lastRevisionId = this.store.current.id
    this._disposed = true
    this.emit('disposed', { lastRevisionId })
    this.listeners.revision_changed.clear()
    this.listeners.diagnostics_updated.clear()
    this.listeners.config_changed.clear()
    this.listeners.disposed.clear()
    this.store.dispose()
  }

  private cancelPendingDiagnostics(): void {
    if (this._pendingDiagTimer !== null) {
      clearTimeout(this._pendingDiagTimer)
      this._pendingDiagTimer = null
    }
  }

  private emit<K extends BackendEventName>(event: K, payload: BackendEventMap[K]): void {
    const set = this.listeners[event] as Set<BackendEventListener<K>>
    for (const listener of set) {
      listener(payload)
    }
  }
}
