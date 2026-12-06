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
} from './contracts'

export type EngineBackendKind = 'aporhelion' | 'vnext'

/**
 * Single authoritative resolver for engine backend selection (Phase 6D.1B).
 *
 * Precedence:
 *  1. Explicit URL query override (`?engineBackend=vnext|aporhelion`) — instant rollback.
 *  2. Explicit `localStorage.getItem('miliastry.engineBackend')` override.
 *  3. Explicit `process.env.QUASAR_TEST_BACKEND` (`vnext` | `aporhelion`).
 *  4. Development default (`process.env.NODE_ENV === 'development'`) → `'vnext'`.
 *  5. Beta, production, and unspecified test environments → strictly `'aporhelion'`.
 */
export function resolveConfiguredEngineBackend(): EngineBackendKind {
  if (typeof window !== 'undefined') {
    try {
      const param = new URLSearchParams(window.location.search).get('engineBackend')
      if (param === 'vnext') return 'vnext'
      if (param === 'aporhelion') return 'aporhelion'
    } catch { /* ignore */ }
    try {
      const stored = window.localStorage?.getItem('miliastry.engineBackend')
      if (stored === 'vnext') return 'vnext'
      if (stored === 'aporhelion') return 'aporhelion'
    } catch { /* ignore */ }
  }
  if (typeof process !== 'undefined') {
    if (process.env?.QUASAR_TEST_BACKEND === 'vnext') return 'vnext'
    if (process.env?.QUASAR_TEST_BACKEND === 'aporhelion') return 'aporhelion'
    if (process.env?.NODE_ENV === 'development') return 'vnext'
  }
  return 'aporhelion'
}

const pendingEditFlushers = new Set<() => void>()

/**
 * Register a synchronous flush callback for buffered UI edits (e.g. Folio's rAF
 * batch queue) so pending edits are consolidated to durable storage BEFORE any
 * backend rollback, reload, or pagehide transition.
 */
export function registerPendingEditFlusher(flusher: () => void): () => void {
  pendingEditFlushers.add(flusher)
  return () => {
    pendingEditFlushers.delete(flusher)
  }
}

/**
 * Synchronously consolidate all registered pending edit buffers before a
 * backend rollback or page unload/reload.
 */
export function flushPendingEditsBeforeTransition(): number {
  let flushed = 0
  for (const fn of [...pendingEditFlushers]) {
    try {
      fn()
      flushed++
    } catch {
      // Never abort remaining flushers on a single surface error.
    }
  }
  return flushed
}

let backendTransitionInProgress = false
const transitionListeners = new Set<(inProgress: boolean) => void>()

/** True while an explicit backend transition (flush -> durable save -> switch) is active. */
export function isBackendTransitionInProgress(): boolean {
  return backendTransitionInProgress
}

/** Subscribe to critical-section transition state so UI surfaces can block edits during save. */
export function subscribeBackendTransition(listener: (inProgress: boolean) => void): () => void {
  transitionListeners.add(listener)
  return () => {
    transitionListeners.delete(listener)
  }
}

function setTransitionState(next: boolean): void {
  backendTransitionInProgress = next
  for (const l of [...transitionListeners]) {
    try {
      l(next)
    } catch { /* ignore */ }
  }
}

export interface SafeBackendTransitionOptions {
  readonly targetBackend: EngineBackendKind
  /** Persist active document durably (e.g. IndexedDB/file save). Returning `false` or throwing aborts transition. */
  readonly saveDurable: () => Promise<boolean>
  /** Perform target backend activation/reload ONLY after durable save is confirmed. */
  readonly applyAndReload: (target: EngineBackendKind) => void | Promise<void>
}

export type SafeBackendTransitionResult =
  | { readonly ok: true; readonly targetBackend: EngineBackendKind; readonly flushedBuffers: number }
  | { readonly ok: false; readonly reason: 'already_in_progress' | 'save_failed'; readonly error?: unknown }

/**
 * P0 Safe Explicit Backend Transition Protocol (Phase 6D.1B):
 *  1. Rejects re-entrant transitions and locks mutations (`isBackendTransitionInProgress() === true`).
 *  2. Consolidates all registered pending edit buffers synchronously (`flushPendingEditsBeforeTransition`).
 *  3. Awaits confirmed durable persistence (`saveDurable()`).
 *  4. If durable save fails or returns `false`, CANCELS the transition, unlocks mutations,
 *     and preserves the active document intact (never reloads or switches backend).
 *  5. Only on confirmed durable save, invokes `applyAndReload(targetBackend)`.
 */
export async function executeSafeBackendTransition(
  options: SafeBackendTransitionOptions,
): Promise<SafeBackendTransitionResult> {
  if (backendTransitionInProgress) {
    return { ok: false, reason: 'already_in_progress' }
  }
  setTransitionState(true)
  try {
    const flushedBuffers = flushPendingEditsBeforeTransition()
    let saved = false
    try {
      saved = await options.saveDurable()
    } catch (error) {
      return { ok: false, reason: 'save_failed', error }
    }
    if (!saved) {
      return { ok: false, reason: 'save_failed' }
    }
    await options.applyAndReload(options.targetBackend)
    return { ok: true, targetBackend: options.targetBackend, flushedBuffers }
  } finally {
    setTransitionState(false)
  }
}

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
  readonly severity: 'error' | 'warning' | 'info'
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
 * Neutral authoritative syntax backend contract for BBCodeDocumentModel.
 * Exactly ONE implementation owns a document at runtime (`'aporhelion'` OR `'vnext'`).
 */
export interface DocumentSyntaxBackend {
  readonly kind: EngineBackendKind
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

  // ── Configuration & Invalidation (without text edits) ──
  updateDialectConfig(next: DialectConfig): BackendSnapshotHandle

  // ── Events & Lifecycle ──
  on<K extends BackendEventName>(event: K, listener: BackendEventListener<K>): () => void
  dispose(): void
}
