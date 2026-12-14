/**
 * Quasar vNext — Phase 6A Preparation: Neutral DocumentSyntaxBackend Contract
 *
 * Strictly decoupled from both legacy (`GreenNode`/`RedNode`) and vNext-internal
 * (`VNextSyntaxSnapshot`) storage types. Enforces ONE authoritative backend per
 * document instance — never dual-engine synchronization.
 */

import type {
  DialectConfig,
  HistoryBranchId,
  OccurrenceId,
  RepairScope,
  RevisionId,
  Utf16Edit,
  Utf16Length,
  Utf16Offset,
  Utf16Span,
} from './contracts'

/** Opaque, immutable revision handle exposed by any backend. */
export interface BackendSnapshotHandle {
  readonly revisionId: RevisionId
  readonly parentRevisionId: RevisionId | null
  readonly historyBranchId: HistoryBranchId
  readonly utf16Length: Utf16Length
  readonly nodeCount: number
  readonly dialectConfig: DialectConfig
  sliceSource(start: Utf16Offset, end: Utf16Offset): string
}

/** Neutral read-only node projection returned by backend navigation. */
export interface BackendNodeView {
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly attrText: string | undefined
}

/** Neutral differential change record between two consecutive revisions. */
export interface BackendRevisionDelta {
  readonly baseRevisionId: RevisionId
  readonly targetRevisionId: RevisionId
  readonly repairScope: RepairScope
  readonly utf16Edits: readonly Utf16Edit[]
  readonly chunksCreated: number
  readonly bytesAllocated: number
}

export interface BackendDiagnostic {
  readonly code: string
  readonly tier: 'local' | 'contextual' | 'global'
  readonly severity: 'error' | 'warning' | 'info' | 'hint'
  readonly message: string
  readonly occurrenceId: OccurrenceId
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly nodeKind?: string
  readonly data?: unknown
  readonly fixes?: readonly import('../Types/diagnostics').DiagnosticFix[]
  readonly related?: readonly { readonly message: string; readonly start: Utf16Offset; readonly end: Utf16Offset }[]
}

export type BackendEventMap = {
  revision_changed: { readonly previous: BackendSnapshotHandle; readonly current: BackendSnapshotHandle; readonly delta: BackendRevisionDelta | null }
  diagnostics_updated: { readonly revisionId: RevisionId; readonly diagnostics: readonly BackendDiagnostic[] }
  config_changed: { readonly revisionId: RevisionId; readonly config: DialectConfig }
  disposed: { readonly lastRevisionId: RevisionId }
}

export type BackendEventName = keyof BackendEventMap
export type BackendEventListener<K extends BackendEventName> = (event: BackendEventMap[K]) => void

export type BackendTransactionOutcome =
  | { readonly ok: true; readonly snapshot: BackendSnapshotHandle; readonly delta: BackendRevisionDelta | null }
  | { readonly ok: false; readonly snapshot: BackendSnapshotHandle; readonly error: Error }

/**
 * Read-only queries and edit transactions for the native syntax backend.
 */
export interface DocumentSyntaxBackend {
  readonly kind: 'vnext'
  readonly current: BackendSnapshotHandle
  readonly isDisposed: boolean

  // ── Snapshots & Branching History ──
  readonly canUndo: boolean
  readonly canRedo: boolean
  getSnapshot(id: RevisionId): BackendSnapshotHandle | undefined
  getChildRevisions(id: RevisionId): readonly RevisionId[]
  undo(): BackendSnapshotHandle | null
  redo(branchIndex?: number): BackendSnapshotHandle | null
  checkout(id: RevisionId): BackendSnapshotHandle | null

  // ── Atomic Single & Multi-Edit Transactions ──
  applyEdit(edit: Utf16Edit): BackendTransactionOutcome
  applyEdits(edits: readonly Utf16Edit[]): BackendTransactionOutcome

  // ── Navigation (neutral cursor/offset/local-occurrence) ──
  findAtOffset(utf16Offset: Utf16Offset): BackendNodeView | null
  findByOccurrenceId(occId: OccurrenceId): BackendNodeView | null

  // ── Projections (render, export, diagnostics) ──
  renderHtml(options?: { readonly theme?: 'osu' | 'lyne' | 'miliastry'; readonly emitOccurrenceIds?: boolean; readonly emitNodeIds?: boolean }): string
  exportBBCode(): { readonly text: string; readonly passedThrough: boolean }
  diagnostics(): readonly BackendDiagnostic[]
  /** Crossed and unclosed tags with an opener overlapping the half-open range. */
  tagBalanceDiagnostics?(range: Utf16Span): readonly BackendDiagnostic[]

  // ── Configuration & Invalidation (without text edits) ──
  updateDialectConfig(next: DialectConfig): BackendSnapshotHandle

  // ── Events & Lifecycle ──
  on<K extends BackendEventName>(event: K, listener: BackendEventListener<K>): () => void
  dispose(): void
}
