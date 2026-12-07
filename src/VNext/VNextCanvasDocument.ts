/**
 * Quasar vNext — Cursor-Native CanvasDocument & OwnedVNextCanvasHost
 *
 * Replaces legacy `Reconciler/CanvasDocument.ts` + `Reconciler/CanvasHistory.ts`
 * directly over `VNextDocumentRevision`, `VNextDocumentStore`, `VNextHistoryController`,
 * `VNextBlockPatcher`, `VNextCanvasPositions`, and `VNextSurgicalReconciler`.
 *
 * Single source of truth (Roslyn workspace view):
 *  - `VNextCanvasHost` owns the canonical `VNextDocumentRevision`.
 *  - `VNextCanvasDocument` paints incrementally via `patchVNextBlocksInto`,
 *    watches ONLY user-dirtied top-level blocks via `MutationObserver`, and
 *    reconciles edits back into a conflict-free `VNextEditPlan`.
 *  - Zero `RedNode`, `HTMLRenderer`, `BBCodeExporter`, or legacy `BlockPatcher`.
 */

import type { BackendRevisionDelta } from './backendContract'
import type { DialectConfig, Utf16Edit } from './contracts'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { findVNextNodeView } from './VNextCommands'
import {
  clearVNextPatchState,
  patchVNextBlocksInto,
  type VNextPatchStats,
} from './VNextBlockPatcher'
import {
  domPointOfSourceOffsetVNext,
  readElementOccurrenceId,
  sourceOffsetOfDomPointVNext,
} from './VNextCanvasPositions'
import { VNextDocumentStore } from './VNextDocumentStore'
import {
  applyUtf16EditsToString,
  createEditPlan,
  VNextHistoryController,
  type VNextEditPlan,
  type VNextHistoryOptions,
  type VNextSelection,
} from './VNextEditPlan'
import { renderVNextDocumentHtml, type VNextRenderOptions } from './VNextRenderer'
import {
  computeUtf16Delta,
  reconcileVNextDomToEditPlan,
  type VNextReconcileResult,
} from './VNextSurgicalReconciler'

// ─── Canvas Host Contract ────────────────────────────────────────────────────

/** Workspace host backing a `VNextCanvasDocument` view. */
export interface VNextCanvasHost {
  /** Current authoritative revision of the document. */
  current(): VNextDocumentRevision
  /**
   * Synchronously applies `plan` to the document (or refuses it if read-only).
   * When `apply` returns, `current()` reflects what the document accepted.
   */
  apply(plan: VNextEditPlan): void
}

/**
 * Self-contained host for a standalone WYSIWYG canvas (e.g., comment box,
 * FloatingColorizer, or tests), backed by `VNextDocumentStore` and
 * `VNextHistoryController` (replacing legacy `OwnedCanvasHost` + `CanvasHistory`).
 */
export class OwnedVNextCanvasHost implements VNextCanvasHost {
  private _store: VNextDocumentStore
  private _history: VNextHistoryController
  private readonly dialectConfig?: DialectConfig
  private readonly historyOptions?: VNextHistoryOptions

  constructor(
    initialSource = '',
    options?: {
      readonly dialectConfig?: DialectConfig
      readonly historyOptions?: VNextHistoryOptions
    },
  ) {
    this.dialectConfig = options?.dialectConfig
    this.historyOptions = options?.historyOptions
    this._store = VNextDocumentStore.open(initialSource, this.dialectConfig)
    this._history = new VNextHistoryController(this._store, this.historyOptions)
  }

  get store(): VNextDocumentStore {
    return this._store
  }

  get history(): VNextHistoryController {
    return this._history
  }

  get canUndo(): boolean {
    return this._history.canUndo
  }

  get canRedo(): boolean {
    return this._history.canRedo
  }

  current(): VNextDocumentRevision {
    return this._store.current
  }

  apply(plan: VNextEditPlan): void {
    this._history.applyPlan(plan)
  }

  /** Replaces the document with a brand-new revision (clears history). */
  load(source: string): VNextDocumentRevision {
    this._store = VNextDocumentStore.open(source, this.dialectConfig)
    this._history = new VNextHistoryController(this._store, this.historyOptions)
    return this._store.current
  }

  /** Incrementally syncs an external text update as one minimal edit. */
  sync(nextSource: string): boolean {
    const rev = this._store.current
    const cur = rev.source.slice(0, rev.source.utf16Length)
    const delta = computeUtf16Delta(cur, nextSource)
    if (delta.length === 0) return false
    const plan = createEditPlan(rev, delta, { label: 'External sync', origin: 'sync' })
    const res = this._history.applyPlan(plan)
    return res.ok
  }

  undo(): { readonly revision: VNextDocumentRevision; readonly selection?: VNextSelection } | null {
    return this._history.undo()
  }

  redo(): { readonly revision: VNextDocumentRevision; readonly selection?: VNextSelection } | null {
    return this._history.redo()
  }
}

// ─── VNextCanvasDocument ─────────────────────────────────────────────────────

export interface VNextCanvasDocumentOptions {
  readonly host: VNextCanvasHost
  readonly renderOptions?: VNextRenderOptions
}

export interface VNextShowOptions {
  /** Force a full rebuild (e.g. after switching documents or dialects). */
  readonly repaint?: boolean
}

function buildBackendDelta(
  prev: VNextDocumentRevision | null,
  next: VNextDocumentRevision,
): BackendRevisionDelta | null {
  if (!prev) return null
  const d = next.deltaFromParent
  if (d && d.baseRevisionId === prev.id) {
    return {
      baseRevisionId: prev.id,
      targetRevisionId: next.id,
      utf16Edits: d.utf16Edits,
      repairScope: d.repairScope ?? 'local-chunk',
      chunksCreated: d.chunksCreated,
      bytesAllocated: d.bytesAllocated,
    }
  }
  const prevSrc = prev.source.slice(0, prev.source.utf16Length)
  const nextSrc = next.source.slice(0, next.source.utf16Length)
  const edits = computeUtf16Delta(prevSrc, nextSrc)
  if (edits.length === 0) return null
  return {
    baseRevisionId: prev.id,
    targetRevisionId: next.id,
    utf16Edits: edits,
    repairScope: 'local-chunk',
    chunksCreated: 0,
    bytesAllocated: 0,
  }
}

/**
 * Incremental WYSIWYG canvas controller natively backed by Quasar vNext.
 */
export class VNextCanvasDocument {
  private painted: VNextDocumentRevision | null = null
  private stale = false
  private readonly observer: MutationObserver | null
  private readonly dirty = new Set<Node>()
  private structural = false

  /** Number of dirty top-level blocks inspected in the last `reconcile()` (null if full/structural). */
  lastDirtyBlocks: number | null = null

  constructor(
    readonly container: HTMLElement,
    private options: VNextCanvasDocumentOptions,
  ) {
    const MO = (container.ownerDocument?.defaultView as (Window & typeof globalThis) | null)?.MutationObserver
    this.observer = MO ? new MO((records) => this.note(records)) : null
    this.observer?.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    })
  }

  get revision(): VNextDocumentRevision | null {
    return this.painted
  }

  get source(): string {
    if (!this.painted) return ''
    return this.painted.source.slice(0, this.painted.source.utf16Length)
  }

  get host(): VNextCanvasHost {
    return this.options.host
  }

  configure(options: VNextCanvasDocumentOptions): void {
    if (options.host !== this.options.host || options.renderOptions !== this.options.renderOptions) {
      this.stale = true
    }
    this.options = options
  }

  /**
   * Brings the canvas DOM into sync with `host.current()` incrementally via
   * `patchVNextBlocksInto`. Returns `null` when the painted revision already matches.
   */
  show(options: VNextShowOptions = {}): VNextPatchStats | null {
    const next = this.options.host.current()
    const prev = this.painted
    const repaint = Boolean(options.repaint || this.stale || !prev)
    if (!repaint && prev && next.id === prev.id && next.syntax.root.chunkId === prev.syntax.root.chunkId) {
      return null
    }

    this.painted = next
    this.stale = false
    const delta = repaint ? null : buildBackendDelta(prev, next)
    return this.patch(next, { forceRebuild: repaint, delta })
  }

  /**
   * Sends a `VNextEditPlan` (or raw `Utf16Edit[]`) to the host and updates the DOM.
   * If the host refuses the edit (read-only), repaints the DOM back to the host's truth.
   */
  edit(planOrEdits: VNextEditPlan | readonly Utf16Edit[]): VNextPatchStats | null {
    if (!this.painted) return null
    const plan: VNextEditPlan = Array.isArray(planOrEdits)
      ? createEditPlan(this.painted, planOrEdits as readonly Utf16Edit[], { origin: 'canvas' })
      : (planOrEdits as VNextEditPlan)
    if (plan.edits.length === 0) return null

    const expected = applyUtf16EditsToString(this.source, plan.edits)
    this.options.host.apply(plan)
    const stats = this.show()
    if (this.source !== expected) {
      return this.patch(this.painted, { forceRebuild: true, delta: null })
    }
    return stats
  }

  /** Reconciles ONLY user-dirtied DOM blocks back into a `VNextEditPlan`. */
  reconcile(): VNextReconcileResult {
    this.collect()
    const rev = this.painted ?? this.options.host.current()
    const dirtyList = this.structural ? undefined : [...this.dirty]
    this.lastDirtyBlocks = dirtyList ? dirtyList.length : null
    const result = reconcileVNextDomToEditPlan(rev, this.container, {
      dirty: dirtyList,
      renderOptions: this.options.renderOptions,
    })
    this.dirty.clear()
    this.structural = false
    return result
  }

  /**
   * Reverts uncommitted DOM mutations (e.g. after IME composition ends) back to
   * the painted revision without touching clean blocks when possible.
   */
  discardDomEdits(): void {
    this.collect()
    const rev = this.painted
    if (!rev) return
    if (this.structural || this.dirty.size === 0) {
      if (this.structural) this.patch(rev, { forceRebuild: true, delta: null })
      return
    }

    for (const block of this.dirty) {
      if (block.nodeType !== 1) {
        this.patch(rev, { forceRebuild: true, delta: null })
        return
      }
      const el = block as HTMLElement
      const occId = readElementOccurrenceId(el)
      const node = occId !== null ? findVNextNodeView(rev.syntax, occId) : null
      if (!node) {
        this.patch(rev, { forceRebuild: true, delta: null })
        return
      }
      const slice = rev.source.slice(node.utf16Start, node.utf16End)
      const subRev = createDocumentRevision(slice, rev.dialectConfig)
      const html = renderVNextDocumentHtml(subRev.syntax, subRev.source, {
        ...this.options.renderOptions,
        emitOccurrenceIds: true,
      })
      if (el.hasAttribute('data-vnext-block')) {
        el.innerHTML = html
      } else {
        const tmp = el.ownerDocument.createElement('div')
        tmp.innerHTML = html
        if (tmp.firstElementChild) {
          el.innerHTML = tmp.firstElementChild.innerHTML
        } else {
          this.patch(rev, { forceRebuild: true, delta: null })
          return
        }
      }
    }

    this.observer?.takeRecords()
    this.dirty.clear()
  }

  /** Reads the active DOM Selection inside `container` as UTF-16 source offsets. */
  readSelection(): VNextSelection | null {
    const rev = this.painted
    const win = this.container.ownerDocument?.defaultView
    const sel = win?.getSelection?.()
    if (!rev || !sel || sel.rangeCount === 0) return null
    const range = sel.getRangeAt(0)
    const start = sourceOffsetOfDomPointVNext(rev, this.container, range.startContainer, range.startOffset)
    const end = sourceOffsetOfDomPointVNext(rev, this.container, range.endContainer, range.endOffset)
    if (start === null || end === null) return null
    return start <= end ? { start, end } : { start: end, end: start }
  }

  /** Restores a UTF-16 source selection onto the canvas DOM Selection. */
  restoreSelection(selection: VNextSelection): boolean {
    const rev = this.painted
    const doc = this.container.ownerDocument
    const win = doc?.defaultView
    const sel = win?.getSelection?.()
    if (!rev || !doc || !sel) return false

    const startPt = domPointOfSourceOffsetVNext(rev, this.container, selection.start)
    const endPt =
      selection.end === selection.start
        ? startPt
        : domPointOfSourceOffsetVNext(rev, this.container, selection.end)
    if (!startPt || !endPt) return false

    const range = doc.createRange()
    range.setStart(startPt.node, startPt.offset)
    range.setEnd(endPt.node, endPt.offset)
    sel.removeAllRanges()
    sel.addRange(range)
    return true
  }

  dispose(): void {
    this.observer?.disconnect()
    clearVNextPatchState(this.container)
    this.dirty.clear()
    this.painted = null
  }

  private patch(
    rev: VNextDocumentRevision,
    extra: { readonly forceRebuild: boolean; readonly delta: BackendRevisionDelta | null },
  ): VNextPatchStats {
    this.collect()
    const stats = patchVNextBlocksInto(this.container, rev, {
      delta: extra.delta,
      forceRebuild: extra.forceRebuild,
      renderOptions: {
        ...this.options.renderOptions,
        emitOccurrenceIds: true,
      },
    })
    this.observer?.takeRecords()
    this.dirty.clear()
    this.structural = false
    return stats
  }

  private collect(): void {
    if (this.observer) this.note(this.observer.takeRecords())
  }

  private note(records: MutationRecord[]): void {
    for (const r of records) {
      if (r.type === 'attributes' && r.attributeName === 'open') continue
      if (r.type === 'childList' && r.target === this.container) {
        this.structural = true
        continue
      }
      let n: Node | null = r.target
      while (n && n.parentNode !== this.container) n = n.parentNode
      if (n) this.dirty.add(n)
      else this.structural = true
    }
  }
}
