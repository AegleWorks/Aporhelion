/**
 * Quasar vNext — Universal Edit Plan Algebra & Coalescing History Controller
 *
 * Single pure editing IR shared by every vNext-native command, optimizer rule,
 * code fix, refactoring, nesting repair, and formatter:
 *
 *   `(rev: VNextDocumentRevision, args) => VNextEditPlan`
 *
 * Responsibilities:
 *  1. Conflict-free deterministic edit arbitration (`resolveVNextEditPlan`),
 *     order-independent via total priority ordering + Fenwick-indexed interval checks.
 *  2. Multi-pass edit composition (`composeUtf16EditPasses`) so fixpoint passes
 *     collapse into ONE atomic `Utf16Edit[]` against the base revision.
 *  3. Stale-offset and edit rebasing (`changedUtf16Region`, `rebaseUtf16Offset`,
 *     `rebaseUtf16Edits`) for diagnostics computed on an older revision.
 *  4. Atomic application to `VNextDocumentRevision` and `VNextDocumentStore`.
 *  5. `VNextHistoryController`: time/origin coalescing and explicit transaction
 *     groups over `VNextDocumentStore`'s immutable branching DAG (replacing
 *     legacy `Transactions/` and `UndoManager`).
 */

import type {
  RevisionId,
  SourceSnapshot,
  TransactionResult,
  Utf16Edit,
  Utf16Offset,
} from './contracts'
import {
  applyBatchEditsToRevision,
  type VNextDocumentRevision,
} from './DocumentRevision'
import type { VNextDocumentStore } from './VNextDocumentStore'
import { EditedText, type SourceReader } from '../Source/EditedText'

// ─── Core Edit Plan Types ────────────────────────────────────────────────────

export interface VNextSelection {
  readonly start: Utf16Offset
  readonly end: Utf16Offset
}

export interface VNextPlannedEdit extends Utf16Edit {
  /** Identifies the rule/command that produced this edit; final tie-breaker. */
  readonly ruleId: string
  /** Higher wins in conflict arbitration. */
  readonly priority: number
  /** Human-readable description of the edit intent. */
  readonly label?: string
}

export interface VNextEditPlan {
  readonly baseRevisionId: RevisionId
  /** Pairwise conflict-free edits against `baseRevisionId`. */
  readonly edits: readonly Utf16Edit[]
  /** Optional resulting selection in the post-edit document. */
  readonly selection?: VNextSelection
  /** Human-readable description of the plan. */
  readonly label?: string
  /** Logical origin for history coalescing (e.g., 'typing', 'format', 'fix'). */
  readonly origin?: string
}

export type VNextEditRejectionReason = 'invalid-range' | 'subsumed' | 'straddle'

export interface VNextRejectedEdit {
  readonly edit: VNextPlannedEdit
  readonly reason: VNextEditRejectionReason
  readonly winner?: VNextPlannedEdit
}

export interface VNextResolvedEditPlan {
  /** Pairwise conflict-free edits sorted by ascending `start`. */
  readonly accepted: readonly VNextPlannedEdit[]
  /** Dropped edits with rejection reason and winning edit (when applicable). */
  readonly rejected: readonly VNextRejectedEdit[]
}

export type Utf16OverlapRelation = 'disjoint' | 'subsumption' | 'straddle'

// ─── Overlap Geometry & Priority Arbitration ─────────────────────────────────

/**
 * Classifies how two half-open UTF-16 ranges `[start, end)` interact.
 * Touching ranges (`a.end === b.start`) are disjoint; coincident insertions
 * or insertions strictly inside a replacement are classified as `subsumption`.
 */
export function classifyUtf16Overlap(a: Utf16Edit, b: Utf16Edit): Utf16OverlapRelation {
  const aEmpty = a.start === a.end
  const bEmpty = b.start === b.end

  if (aEmpty && bEmpty) {
    return a.start === b.start ? 'subsumption' : 'disjoint'
  }

  const lo = Math.max(a.start, b.start)
  const hi = Math.min(a.end, b.end)

  if (lo >= hi) {
    if (aEmpty && b.start < a.start && a.start < b.end) return 'subsumption'
    if (bEmpty && a.start < b.start && b.start < a.end) return 'subsumption'
    return 'disjoint'
  }

  const aContainsB = a.start <= b.start && b.end <= a.end
  const bContainsA = b.start <= a.start && a.end <= b.end
  return aContainsB || bContainsA ? 'subsumption' : 'straddle'
}

export function utf16EditsConflict(a: Utf16Edit, b: Utf16Edit): boolean {
  return classifyUtf16Overlap(a, b) !== 'disjoint'
}

/**
 * Total, order-independent comparator for edit arbitration.
 * Negative means `a` has higher priority and wins conflicts against `b`.
 */
export function compareVNextEditPriority(a: VNextPlannedEdit, b: VNextPlannedEdit): number {
  if (a.priority !== b.priority) return b.priority - a.priority

  const aWidth = a.end - a.start
  const bWidth = b.end - b.start
  if (aWidth !== bWidth) return bWidth - aWidth

  if (a.start !== b.start) return a.start - b.start
  if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1
  if (a.insertedText !== b.insertedText) return a.insertedText < b.insertedText ? -1 : 1
  return 0
}

const REJECTION_FOR: Readonly<Record<Exclude<Utf16OverlapRelation, 'disjoint'>, VNextEditRejectionReason>> = {
  subsumption: 'subsumed',
  straddle: 'straddle',
}

function isValidUtf16Range(edit: Utf16Edit, sourceLength: number): boolean {
  return (
    Number.isInteger(edit.start) &&
    Number.isInteger(edit.end) &&
    edit.start >= 0 &&
    edit.end >= edit.start &&
    edit.end <= sourceLength
  )
}

/** Fenwick tree over document-order indices for O(log N) neighbor lookup. */
class AcceptedIndexTree {
  private readonly counts: Uint32Array
  private readonly highestBit: number

  constructor(size: number) {
    this.counts = new Uint32Array(size + 1)
    this.highestBit = size > 0 ? 2 ** Math.floor(Math.log2(size)) : 0
  }

  add(pos: number): void {
    for (let i = pos + 1; i < this.counts.length; i += i & -i) this.counts[i]++
  }

  countBefore(pos: number): number {
    let sum = 0
    for (let i = pos; i > 0; i -= i & -i) sum += this.counts[i]
    return sum
  }

  positionAt(rank: number): number {
    let pos = 0
    for (let bit = this.highestBit; bit > 0; bit >>>= 1) {
      const next = pos + bit
      if (next < this.counts.length && this.counts[next] <= rank) {
        rank -= this.counts[next]
        pos = next
      }
    }
    return pos
  }
}

/**
 * Deterministic, order-independent greedy conflict arbitration.
 * Shuffling `edits` produces the exact same `accepted` set.
 */
export function resolveVNextEditPlan(
  edits: readonly VNextPlannedEdit[],
  sourceLength: number,
): VNextResolvedEditPlan {
  const valid: VNextPlannedEdit[] = []
  const rejected: VNextRejectedEdit[] = []

  for (const edit of edits) {
    if (!isValidUtf16Range(edit, sourceLength)) {
      rejected.push({ edit, reason: 'invalid-range' })
    } else {
      valid.push(edit)
    }
  }

  if (valid.length === 0) {
    return { accepted: [], rejected }
  }

  const docOrder = valid
    .map((edit, idx) => ({ edit, idx }))
    .sort((a, b) =>
      a.edit.start - b.edit.start ||
      a.edit.end - b.edit.end ||
      compareVNextEditPriority(a.edit, b.edit),
    )

  // A sorted, non-overlapping batch needs no priority arbitration.
  if (docOrder.every(({ edit }, pos) => pos === 0 || !utf16EditsConflict(docOrder[pos - 1].edit, edit))) {
    return { accepted: docOrder.map(({ edit }) => edit), rejected }
  }

  const docPosOf = new Int32Array(valid.length)
  for (let pos = 0; pos < docOrder.length; pos++) {
    docPosOf[docOrder[pos].idx] = pos
  }

  const priorityOrder = valid
    .map((edit, idx) => ({ edit, idx }))
    .sort((a, b) => compareVNextEditPriority(a.edit, b.edit))

  const tree = new AcceptedIndexTree(valid.length)
  const acceptedFlags = new Uint8Array(valid.length)
  let acceptedCount = 0

  for (const { edit, idx } of priorityOrder) {
    const pos = docPosOf[idx]
    const before = tree.countBefore(pos)

    let conflictWinner: VNextPlannedEdit | undefined
    let conflictRel: Exclude<Utf16OverlapRelation, 'disjoint'> | undefined

    // Check immediate predecessor in document order
    if (before > 0) {
      const prevPos = tree.positionAt(before - 1)
      const prevEdit = docOrder[prevPos].edit
      const rel = classifyUtf16Overlap(prevEdit, edit)
      if (rel !== 'disjoint') {
        conflictWinner = prevEdit
        conflictRel = rel
      }
    }

    // Check successors while they could overlap `[edit.start, edit.end)`
    if (!conflictWinner && before < acceptedCount) {
      for (let rank = before; rank < acceptedCount; rank++) {
        const nextPos = tree.positionAt(rank)
        const nextEdit = docOrder[nextPos].edit
        if (nextEdit.start > edit.end) break
        const rel = classifyUtf16Overlap(nextEdit, edit)
        if (rel !== 'disjoint') {
          conflictWinner = nextEdit
          conflictRel = rel
          break
        }
        if (nextEdit.start === edit.end && nextEdit.start < nextEdit.end) break
      }
    }

    if (conflictWinner && conflictRel) {
      rejected.push({ edit, reason: REJECTION_FOR[conflictRel], winner: conflictWinner })
    } else {
      tree.add(pos)
      acceptedFlags[pos] = 1
      acceptedCount++
    }
  }

  const accepted: VNextPlannedEdit[] = []
  for (let pos = 0; pos < docOrder.length; pos++) {
    if (acceptedFlags[pos] === 1) {
      accepted.push(docOrder[pos].edit)
    }
  }

  return { accepted, rejected }
}

// ─── String Application & Multi-Pass Composition ─────────────────────────────

/** Applies pairwise-disjoint UTF-16 edits to `source` in O(source + inserted). */
export function applyUtf16EditsToString(source: string, edits: readonly Utf16Edit[]): string {
  if (edits.length === 0) return source
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end)
  const parts: string[] = []
  let cursor = 0
  for (const edit of sorted) {
    if (edit.start > cursor) parts.push(source.slice(cursor, edit.start))
    if (edit.insertedText.length > 0) parts.push(edit.insertedText)
    cursor = edit.end
  }
  if (cursor < source.length) parts.push(source.slice(cursor))
  return parts.join('')
}

/**
 * Normalizes a batch of non-overlapping edits (merges touching edits, drops
 * pure no-ops where `source.slice(start, end) === insertedText`).
 */
export function normalizeUtf16Edits(source: string | SourceSnapshot, edits: readonly Utf16Edit[]): Utf16Edit[] {
  if (edits.length === 0) return []
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Utf16Edit[] = []

  for (const e of sorted) {
    if (e.start === e.end && e.insertedText.length === 0) continue
    const prev = merged[merged.length - 1]
    if (prev && prev.end === e.start) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: e.end,
        insertedText: prev.insertedText + e.insertedText,
      }
    } else {
      merged.push({ start: e.start, end: e.end, insertedText: e.insertedText })
    }
  }

  return merged.filter(e => e.end - e.start !== e.insertedText.length || source.slice(e.start, e.end) !== e.insertedText)
}

interface ComposedPiece {
  readonly kind: 'orig' | 'ins'
  /** For 'orig': start offset in original source. */
  readonly origStart: number
  /** For 'orig': length in original source. */
  readonly origLen: number
  /** For 'ins': literal inserted text. */
  readonly text: string
}

/**
 * Folds an ordered sequence of fixpoint passes (where pass `k` is addressed to
 * the output of pass `k - 1`) into ONE conflict-free `Utf16Edit[]` addressed
 * strictly to `originalSource`.
 *
 * Guarantees: `applyUtf16EditsToString(originalSource, composed)` equals the
 * sequential application of every pass.
 */
export function composeUtf16EditPasses(
  originalSource: string,
  passes: readonly (readonly Utf16Edit[])[],
): Utf16Edit[] {
  const nonEmpty = passes.filter((p) => p.length > 0)
  if (nonEmpty.length === 0) return []
  if (nonEmpty.length === 1) return normalizeUtf16Edits(originalSource, nonEmpty[0])

  let pieces: ComposedPiece[] = originalSource.length > 0
    ? [{ kind: 'orig', origStart: 0, origLen: originalSource.length, text: '' }]
    : []

  const pieceLen = (p: ComposedPiece): number => (p.kind === 'orig' ? p.origLen : p.text.length)

  for (const pass of nonEmpty) {
    const sorted = [...pass].sort((a, b) => a.start - b.start || a.end - b.end)
    const next: ComposedPiece[] = []
    let index = 0
    let cursor = 0
    let pieceStart = 0

    // Read the previous pass once, alternating retained spans and replacements.
    const advanceTo = (end: number, retain: boolean): void => {
      while (cursor < end && index < pieces.length) {
        const piece = pieces[index]
        const pieceEnd = pieceStart + pieceLen(piece)
        const stop = Math.min(end, pieceEnd)
        if (retain && cursor === pieceStart && stop === pieceEnd) {
          next.push(piece)
        } else if (retain) {
          const from = cursor - pieceStart
          next.push(piece.kind === 'orig'
            ? { kind: 'orig', origStart: piece.origStart + from, origLen: stop - cursor, text: '' }
            : { kind: 'ins', origStart: 0, origLen: 0, text: piece.text.slice(from, stop - pieceStart) })
        }
        cursor = stop
        if (cursor === pieceEnd) {
          index++
          pieceStart = cursor
        }
      }
    }
    for (const edit of sorted) {
      advanceTo(edit.start, true)
      advanceTo(edit.end, false)
      if (edit.insertedText.length > 0) {
        next.push({ kind: 'ins', origStart: 0, origLen: 0, text: edit.insertedText })
      }
    }
    advanceTo(Infinity, true)

    // Coalesce adjacent compatible pieces
    const coalesced: ComposedPiece[] = []
    for (const p of next) {
      const prev = coalesced[coalesced.length - 1]
      if (
        prev &&
        prev.kind === 'orig' &&
        p.kind === 'orig' &&
        prev.origStart + prev.origLen === p.origStart
      ) {
        coalesced[coalesced.length - 1] = {
          kind: 'orig',
          origStart: prev.origStart,
          origLen: prev.origLen + p.origLen,
          text: '',
        }
      } else if (prev && prev.kind === 'ins' && p.kind === 'ins') {
        coalesced[coalesced.length - 1] = {
          kind: 'ins',
          origStart: 0,
          origLen: 0,
          text: prev.text + p.text,
        }
      } else {
        coalesced.push(p)
      }
    }
    pieces = coalesced
  }

  // Extract edits by reading gaps between retained original spans
  const result: Utf16Edit[] = []
  let origCursor = 0
  let pendingIns = ''

  for (const p of pieces) {
    if (p.kind === 'ins') {
      pendingIns += p.text
    } else {
      if (p.origStart > origCursor || pendingIns.length > 0) {
        result.push({ start: origCursor, end: p.origStart, insertedText: pendingIns })
        pendingIns = ''
      }
      origCursor = p.origStart + p.origLen
    }
  }
  if (origCursor < originalSource.length || pendingIns.length > 0) {
    result.push({ start: origCursor, end: originalSource.length, insertedText: pendingIns })
  }

  return normalizeUtf16Edits(originalSource, result)
}

// ─── Stale Offset & Edit Rebasing ────────────────────────────────────────────

export interface Utf16ChangedRegion {
  readonly oldStart: Utf16Offset
  readonly oldEnd: Utf16Offset
  readonly newEnd: Utf16Offset
  readonly delta: number
}

/**
 * Computes the minimal single changed span between `from` and `to`.
 * Returns `null` when both texts are identical.
 */
export function changedUtf16Region(from: SourceReader, to: SourceReader): Utf16ChangedRegion | null {
  const { prefix: oldStart, suffixStartA: oldEnd, suffixStartB: newEnd } = EditedText.commonPrefixSuffix(from, to)
  if (oldStart === from.length && oldStart === to.length) return null
  return { oldStart, oldEnd, newEnd, delta: newEnd - oldEnd }
}

/**
 * Maps an offset from an older revision forward across `region`.
 * Returns `null` if the offset fell strictly inside the replaced span.
 */
export function rebaseUtf16Offset(
  offset: Utf16Offset,
  region: Utf16ChangedRegion | null,
): Utf16Offset | null {
  if (!region) return offset
  if (region.oldStart === region.oldEnd) {
    return offset < region.oldStart ? offset : offset + region.delta
  }
  if (offset <= region.oldStart) return offset
  if (offset >= region.oldEnd) return offset + region.delta
  return null
}

/**
 * Maps an offset forward through a sorted batch of disjoint edits.
 * `bias`: `'right'` moves past insertions at `offset`, `'left'` stays before them.
 */
export function mapOffsetThroughEdits(
  offset: Utf16Offset,
  edits: readonly Utf16Edit[],
  bias: 'left' | 'right' = 'right',
): Utf16Offset {
  if (edits.length === 0) return offset
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end)
  let delta = 0
  for (const e of sorted) {
    if (offset < e.start) break
    if (offset === e.start) {
      if (e.start === e.end) {
        if (bias === 'right') delta += e.insertedText.length
      }
      break
    }
    if (offset <= e.end) {
      return e.start + delta + (bias === 'right' ? e.insertedText.length : 0)
    }
    delta += e.insertedText.length - (e.end - e.start)
  }
  return offset + delta
}

/**
 * Rebases an edit list computed against an older revision forward across `region`.
 * Returns `null` if any edit collides with the intervening change.
 */
export function rebaseUtf16Edits(
  edits: readonly Utf16Edit[],
  region: Utf16ChangedRegion | null,
): Utf16Edit[] | null {
  if (!region) return [...edits]
  const out: Utf16Edit[] = []
  for (const edit of edits) {
    // Reject if the intervening region touched the edit's span
    const touches =
      edit.start === edit.end
        ? (edit.start > region.oldStart && edit.start < region.oldEnd) ||
          (region.oldStart === region.oldEnd && edit.start === region.oldStart)
        : edit.start < region.oldEnd && edit.end > region.oldStart
    if (touches) return null

    const start = edit.start >= region.oldEnd ? edit.start + region.delta : edit.start
    const end = edit.end >= region.oldEnd ? edit.end + region.delta : edit.end
    out.push({ start, end, insertedText: edit.insertedText })
  }
  return out
}

/** Convenience wrapper: rebases `edits` from `from` directly to `to`. */
export function rebaseUtf16EditsBetween(
  edits: readonly Utf16Edit[],
  from: SourceReader,
  to: SourceReader,
): Utf16Edit[] | null {
  return rebaseUtf16Edits(edits, changedUtf16Region(from, to))
}

// ─── Plan Construction & Revision Application ────────────────────────────────

export function createEditPlan(
  rev: VNextDocumentRevision,
  edits: readonly Utf16Edit[],
  options?: {
    readonly selection?: VNextSelection
    readonly label?: string
    readonly origin?: string
  },
): VNextEditPlan {
  const normalized = normalizeUtf16Edits(rev.source, edits)
  return {
    baseRevisionId: rev.id,
    edits: normalized,
    selection: options?.selection,
    label: options?.label,
    origin: options?.origin,
  }
}

function sortDescendingEdits(edits: readonly Utf16Edit[]): Utf16Edit[] {
  return [...edits].sort((a, b) => b.start - a.start || b.end - a.end)
}

export function applyEditPlanToRevision(
  rev: VNextDocumentRevision,
  plan: VNextEditPlan,
): VNextDocumentRevision {
  if (plan.baseRevisionId !== rev.id) {
    throw new Error(
      `[Quasar vNext] EditPlan baseRevisionId (${plan.baseRevisionId}) does not match revision (${rev.id})`,
    )
  }
  if (plan.edits.length === 0) return rev
  return applyBatchEditsToRevision(rev, sortDescendingEdits(plan.edits), plan.edits)
}

export function applyEditPlanToStore(
  store: VNextDocumentStore,
  plan: VNextEditPlan,
  options?: { readonly validateInvariants?: boolean },
): TransactionResult {
  if (plan.baseRevisionId !== store.current.id) {
    return {
      ok: false,
      baseRevision: store.current,
      error: new Error(
        `[Quasar vNext] EditPlan baseRevisionId (${plan.baseRevisionId}) does not match store current (${store.current.id})`,
      ),
    }
  }
  if (plan.edits.length === 0) {
    return { ok: true, revision: store.current }
  }
  return store.editBatch(sortDescendingEdits(plan.edits), plan.edits, options)
}

// ─── Coalescing History & Transaction Group Controller ───────────────────────

export interface VNextHistoryOptions {
  /** Max elapsed ms between consecutive edits of the same origin to coalesce. Default: 400. */
  readonly coalesceWindowMs?: number
  /** Origins eligible for time-based coalescing. Default: `['typing', 'delete']`. */
  readonly coalescableOrigins?: readonly string[]
  /** Clock provider for deterministic testing. */
  readonly now?: () => number
}

interface HistoryStop {
  readonly beforeRevisionId: RevisionId
  afterRevisionId: RevisionId
  readonly origin: string
  readonly label?: string
  timestamp: number
  selectionBefore?: VNextSelection
  selectionAfter?: VNextSelection
}

/**
 * Replaces legacy `Transactions/Transaction.ts` + `Transactions/UndoManager.ts`.
 * Layers time/origin coalescing and explicit atomic transaction groups directly
 * over `VNextDocumentStore`'s immutable revision DAG.
 */
export class VNextHistoryController {
  readonly store: VNextDocumentStore
  private readonly coalesceWindowMs: number
  private readonly coalescableOrigins: ReadonlySet<string>
  private readonly now: () => number

  private readonly undoStack: HistoryStop[] = []
  private readonly redoStack: HistoryStop[] = []

  private activeGroup: {
    readonly baseRevisionId: RevisionId
    readonly label?: string
    readonly origin: string
    readonly selectionBefore?: VNextSelection
    readonly pendingEdits: Utf16Edit[]
    selectionAfter?: VNextSelection
  } | null = null

  constructor(store: VNextDocumentStore, options: VNextHistoryOptions = {}) {
    this.store = store
    this.coalesceWindowMs = options.coalesceWindowMs ?? 400
    this.coalescableOrigins = new Set(options.coalescableOrigins ?? ['typing', 'delete'])
    this.now = options.now ?? (() => Date.now())
  }

  get head(): VNextDocumentRevision {
    return this.store.current
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0
  }

  get undoDepth(): number {
    return this.undoStack.length
  }

  get redoDepth(): number {
    return this.redoStack.length
  }

  get inGroup(): boolean {
    return this.activeGroup !== null
  }

  /**
   * Begins an atomic multi-step transaction group. All plans applied until
   * `commitGroup()` become ONE undo stop; `abortGroup()` restores the exact
   * pre-group revision via `store.checkout(...)`.
   */
  beginGroup(label?: string, origin = 'group', selectionBefore?: VNextSelection): void {
    if (this.activeGroup !== null) {
      throw new Error('[Quasar vNext] Nested transaction groups are not supported')
    }
    this.activeGroup = {
      baseRevisionId: this.store.current.id,
      label,
      origin,
      selectionBefore,
      pendingEdits: [],
    }
  }

  commitGroup(): VNextDocumentRevision {
    if (!this.activeGroup) {
      throw new Error('[Quasar vNext] commitGroup() called without an active group')
    }
    const group = this.activeGroup
    this.activeGroup = null

    if (this.store.current.id !== group.baseRevisionId) {
      this.redoStack.length = 0
      this.undoStack.push({
        beforeRevisionId: group.baseRevisionId,
        afterRevisionId: this.store.current.id,
        origin: group.origin,
        label: group.label,
        timestamp: this.now(),
        selectionBefore: group.selectionBefore,
        selectionAfter: group.selectionAfter,
      })
    }
    return this.store.current
  }

  abortGroup(): VNextDocumentRevision {
    if (!this.activeGroup) {
      throw new Error('[Quasar vNext] abortGroup() called without an active group')
    }
    const baseId = this.activeGroup.baseRevisionId
    this.activeGroup = null
    return this.store.checkout(baseId) ?? this.store.current
  }

  /** Convenience wrapper executing `fn` inside an atomic group (rolls back on throw). */
  transaction<T>(
    label: string,
    fn: () => T,
    origin = 'transaction',
    selectionBefore?: VNextSelection,
  ): T {
    this.beginGroup(label, origin, selectionBefore)
    try {
      const value = fn()
      this.commitGroup()
      return value
    } catch (err) {
      this.abortGroup()
      throw err
    }
  }

  /** Applies a `VNextEditPlan` and records/coalesces it on the undo stack. */
  applyPlan(
    plan: VNextEditPlan,
    options?: {
      readonly selectionBefore?: VNextSelection
      readonly validateInvariants?: boolean
    },
  ): TransactionResult {
    const beforeId = this.store.current.id
    const result = applyEditPlanToStore(this.store, plan, {
      validateInvariants: options?.validateInvariants,
    })
    if (!result.ok || result.revision.id === beforeId) {
      return result
    }

    if (this.activeGroup) {
      this.activeGroup.pendingEdits.push(...plan.edits)
      if (plan.selection) this.activeGroup.selectionAfter = plan.selection
      return result
    }

    const origin = plan.origin ?? 'command'
    const ts = this.now()
    const top = this.undoStack[this.undoStack.length - 1]
    const shouldCoalesce =
      top !== undefined &&
      this.coalescableOrigins.has(origin) &&
      top.origin === origin &&
      top.afterRevisionId === beforeId &&
      ts - top.timestamp <= this.coalesceWindowMs

    this.redoStack.length = 0
    if (shouldCoalesce) {
      top.afterRevisionId = result.revision.id
      top.timestamp = ts
      top.selectionAfter = plan.selection
    } else {
      this.undoStack.push({
        beforeRevisionId: beforeId,
        afterRevisionId: result.revision.id,
        origin,
        label: plan.label,
        timestamp: ts,
        selectionBefore: options?.selectionBefore,
        selectionAfter: plan.selection,
      })
    }

    return result
  }

  /** Breaks any open coalescing window so the next edit starts a fresh undo stop. */
  breakCoalescing(): void {
    const top = this.undoStack[this.undoStack.length - 1]
    if (top) top.timestamp = -Infinity
  }

  undo(): { readonly revision: VNextDocumentRevision; readonly selection?: VNextSelection } | null {
    if (this.activeGroup) this.abortGroup()
    const stop = this.undoStack.pop()
    if (!stop) return null
    const restored = this.store.checkout(stop.beforeRevisionId)
    if (!restored) return null
    this.redoStack.push(stop)
    return { revision: restored, selection: stop.selectionBefore }
  }

  redo(): { readonly revision: VNextDocumentRevision; readonly selection?: VNextSelection } | null {
    if (this.activeGroup) this.abortGroup()
    const stop = this.redoStack.pop()
    if (!stop) return null
    const restored = this.store.checkout(stop.afterRevisionId)
    if (!restored) return null
    this.undoStack.push(stop)
    return { revision: restored, selection: stop.selectionAfter }
  }
}
