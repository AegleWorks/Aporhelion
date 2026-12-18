/**
 * Quasar vNext — Phase 1: Formal Contracts (Pure TypeScript)
 *
 * Defines the canonical, immutable revision model, tripartite identity with
 * explicit exhaustion guards, UTF-16 coordinates, RevisionDelta, SemanticContext
 * (monoidal + dedicated non-monoidal queries), atomic transactions, history
 * branching, and the 3-tier benchmark classification contract.
 *
 * NOTE: Production files remain untouched during Phase 1.
 */

import type { SourceReader } from '../Source/EditedText'

// ─── 1. Nominal Branded Identifiers & Exhaustion Policy ──────────────────────

declare const RevisionIdBrand: unique symbol
declare const OccurrenceIdBrand: unique symbol
declare const ChunkIdBrand: unique symbol
declare const ContextIdBrand: unique symbol
declare const BranchIdBrand: unique symbol

/** Monotonic identifier of an immutable DocumentRevision. */
export type RevisionId = number & { readonly [RevisionIdBrand]: true }

/**
 * Permanent logical identity of a syntax occurrence.
 * Independent of physical storage location (survives chunk splits, merges,
 * compaction, and compatible structural cut/paste).
 */
export type OccurrenceId = number & { readonly [OccurrenceIdBrand]: true }

/** Immutable physical storage identity of a SyntaxChunk, ChildBranch, or ContainerNode. */
export type ChunkId = number & { readonly [ChunkIdBrand]: true }

/** Interned canonical ID for exact value equality of monoidal SemanticContext. */
export type ContextId = number & { readonly [ContextIdBrand]: true }

/** Identifier of a history branch in a branching undo/redo DAG. */
export type HistoryBranchId = number & { readonly [BranchIdBrand]: true }

export const MAX_U32_ID = 0xffffffff

export class IdentifierExhaustionError extends Error {
  readonly domain: string
  readonly limit: number
  constructor(domain: string, limit: number) {
    super(`[Quasar vNext] Identifier exhaustion in domain "${domain}" (limit=${limit})`)
    this.name = 'IdentifierExhaustionError'
    this.domain = domain
    this.limit = limit
  }
}

/**
 * Explicit monotonic ID allocator with hard fail-fast exhaustion protection.
 * Never wraps silently to 0 or emits duplicate IDs.
 */
export class BoundedIdAllocator<T extends number> {
  readonly domain: string
  readonly limit: number
  private nextValue: number

  constructor(domain: string, start = 1, limit = MAX_U32_ID) {
    if (!Number.isInteger(start) || start < 1 || !Number.isInteger(limit) || limit < start || limit > Number.MAX_SAFE_INTEGER) {
      throw new RangeError(`Invalid allocator bounds for "${domain}": start=${start}, limit=${limit}`)
    }
    this.domain = domain
    this.limit = limit
    this.nextValue = start
  }

  get peekNext(): number { return this.nextValue }
  get remaining(): number { return Math.max(0, this.limit - this.nextValue + 1) }

  allocate(): T {
    if (this.nextValue > this.limit) {
      throw new IdentifierExhaustionError(this.domain, this.limit)
    }
    return (this.nextValue++) as T
  }

  allocateRange(count: number): { readonly start: T; readonly end: T } {
    const start = this.allocateRangeStart(count)
    return { start, end: (start + count - 1) as T }
  }

  /** Zero-allocation monotonic range reservation; returns the first allocated ID (end is `start + count - 1`). */
  allocateRangeStart(count: number): T {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`Invalid allocation range count: ${count}`)
    }
    if (count === 0) return this.nextValue as T
    if (this.nextValue + count - 1 > this.limit) {
      throw new IdentifierExhaustionError(this.domain, this.limit)
    }
    const start = this.nextValue as T
    this.nextValue += count
    return start
  }
}

// ─── 2. Explicit UTF-16 Coordinates ──────────────────────────────────────────

/** Zero-based offset measured strictly in UTF-16 code units (matches JS string.length). */
export type Utf16Offset = number
/** Non-negative length measured strictly in UTF-16 code units. */
export type Utf16Length = number

export interface Utf16Span {
  readonly start: Utf16Offset
  readonly end: Utf16Offset
}

export interface Utf16Edit {
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly insertedText: string
}

// ─── 3. Experimental Reference Layout Configuration (Non-Frozen) ─────────────

export interface VNextLayoutConfig {
  /** Max nodes per SyntaxChunk (C). Experimental reference: 128 (tunable, not frozen). */
  readonly chunkCapacity: number
  /** Max children per ChildBranch (B). Experimental reference: 16 (tunable, not frozen). */
  readonly branchFactor: number
  /** Tokens per TokenPage. Experimental reference: 1024 (tunable, not frozen). */
  readonly tokensPerPage: number
}

/**
 * Experimental reference configuration calibrated in Round 2.
 * Explicitly NOT a frozen architectural constant — must remain configurable.
 */
export const EXPERIMENTAL_REFERENCE_LAYOUT: Readonly<VNextLayoutConfig> = Object.freeze({
  chunkCapacity: 128,
  branchFactor: 16,
  tokensPerPage: 1024,
})

// ─── 4. SourceSnapshot ───────────────────────────────────────────────────────

/** Immutable UTF-16 source snapshot backed by EditedText (zero ConsString flattening). */
export interface SourceSnapshot {
  readonly utf16Length: Utf16Length
  readonly reader: SourceReader
  slice(start: Utf16Offset, end: Utf16Offset): string
  /** FNV-1a checksum over UTF-16 code units for immutability verification. */
  checksumUtf16(): number
}

// ─── 5. SyntaxSnapshot, Buffer-Owned Views & CursorPath ──────────────────────

/**
 * Read-only view of an immutable SyntaxChunk.
 * Private #buffer ownership contract: implementations MUST NOT expose raw mutable
 * TypedArray or ArrayBuffer references; serialization uses explicit `cloneBuffer()`.
 */
export interface SyntaxChunkView {
  readonly kind: 'chunk'
  readonly chunkId: ChunkId
  readonly rowCount: number
  readonly rootCount: number
  readonly utf16Width: Utf16Length
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly extFlagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occContiguous: boolean
  readonly byteLength: number
  startDelta(slot: number): Utf16Offset
  width(slot: number): Utf16Length
  leading(slot: number): Utf16Length
  trailing(slot: number): Utf16Length
  subtreeSize(slot: number): number
  parentDelta(slot: number): number
  flags(slot: number): number
  kindId(slot: number): number
  occurrenceId(slot: number): OccurrenceId
  /** Explicit copy for direct binary persistence without JSON re-encoding. */
  cloneBuffer(): ArrayBuffer
  /** FNV-1a checksum of private backing buffer bytes. */
  checksum(): number
}

export interface ChildBranchView {
  readonly kind: 'branch'
  readonly chunkId: ChunkId
  readonly height: number
  readonly children: readonly (SyntaxChunkView | ContainerNodeView | ChildBranchView)[]
  readonly utf16Width: Utf16Length
  readonly nodeCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly extFlagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occDisjoint: boolean
  readonly chunkCount: number
}

export interface ContainerNodeView {
  readonly kind: 'container'
  readonly chunkId: ChunkId
  readonly occurrenceId: OccurrenceId
  readonly kindId: number
  readonly leading: Utf16Length
  readonly trailing: Utf16Length
  readonly selfFlags: number
  readonly body: ChildBranchView
  readonly utf16Width: Utf16Length
  readonly nodeCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly extFlagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occDisjoint: boolean
  readonly chunkCount: number
}

export type SyntaxTreeItem = SyntaxChunkView | ContainerNodeView | ChildBranchView

/** Immutable canonical syntax IR for a single DocumentRevision. */
export interface SyntaxSnapshot {
  readonly revisionId: RevisionId
  readonly root: ContainerNodeView
  readonly kinds: readonly string[]
  readonly utf16Width: Utf16Length
  readonly nodeCount: number
  readonly chunkCount: number
  readonly config: VNextLayoutConfig
  checksumAllChunks(): number
}

/**
 * Ephemeral location of a node inside ONE specific SyntaxSnapshot.
 * Valid only for `snapshot.revisionId`; never persisted across revisions.
 */
export interface CursorPath {
  readonly revisionId: RevisionId
  readonly target: SyntaxChunkView | ContainerNodeView
  readonly slot: number // -1 when target is a ContainerNodeView itself
  readonly utf16Start: Utf16Offset
  readonly utf16End: Utf16Offset
  readonly occurrenceId: OccurrenceId
  readonly kindName: string
  readonly depth: number
}

// ─── 6. RevisionDelta ────────────────────────────────────────────────────────

export type RevisionEditKind =
  | 'initial-parse'
  | 'fast-prose'
  | 'local-splice'
  | 'escalated-container'
  | 'full-reparse'
  | 'structural-move'
  | 'history-restore'

export type RepairScope =
  | 'fast-prose'
  | 'local-chunk'
  | 'escalated-container'
  | 'full-document'

export interface RevisionDelta {
  readonly baseRevisionId: RevisionId
  readonly targetRevisionId: RevisionId
  readonly editKind: RevisionEditKind
  readonly repairScope?: RepairScope
  /** The repaired region contributed no openers or discarded closers to tag-balance diagnostics. */
  readonly tagBalanceUnchanged?: true
  /** Equal-width parser splice bounded by root-level restart fences. */
  readonly tagBalanceWindow?: Utf16Span & { readonly noClosers: readonly string[] }
  readonly utf16Edits: readonly Utf16Edit[]
  readonly replacedChunkIds: readonly ChunkId[]
  readonly insertedChunkIds: readonly ChunkId[]
  readonly movedOccurrences: readonly OccurrenceId[]
  readonly chunksCreated: number
  readonly branchesCreated: number
  readonly bytesAllocated: number
}

// ─── 7. SemanticContext (Monoidal + Dedicated Non-Monoidal Queries) ──────────

export interface DialectConfig {
  readonly dialect: 'osu' | 'miliastry' | 'lyne'
  readonly pairing: 'quasar' | 'osu'
  readonly strictMode: boolean
  readonly tagRegistryVersion: number
}

/**
 * Compact bidirectional monoidal context (exact equality via ContextId interning).
 * Covers associative 2-state lazy/non-dotall transitions + count-limited/protection counters.
 */
export interface MonoidalBoundaryContext {
  readonly contextId: ContextId
  readonly configVersion: number
  readonly incomingDanglingOpeners: number
  readonly outgoingClosableMask: number
  readonly pQuoteOpens: number
  readonly pQuoteCloses: number
  readonly pListOpens: number
  readonly pListCloses: number
  readonly pCodeOpens: number
  readonly pCodeCloses: number
  readonly pImagemapOpens: number
  readonly pImagemapCloses: number
  readonly sQuoteOpens: number
  readonly sQuoteCloses: number
  readonly sListOpens: number
  readonly sListCloses: number
  readonly sCodeCloses: number
  readonly sImagemapCloses: number
}

/**
 * Dedicated queries for osu! / dialect rules that do NOT admit a compact
 * sufficient monoidal summary (kept explicitly separate from MonoidalBoundaryContext).
 */
export interface DedicatedSemanticQueries {
  /** Validates bare `[url]...[/url]` / `[email]...[/email]` body text across spans. */
  validateBareLinkBody(revision: DocumentRevision, occurrenceId: OccurrenceId): boolean
  /** Computes box title tag claims (`[box=[size=85]T]body[/size][/box]`) purely without side-effects. */
  computeBoxTitleClaims(revision: DocumentRevision, boxOccurrenceId: OccurrenceId): ReadonlyMap<OccurrenceId, string>
  /** Resolves cross-box osu! list carriers (`findListCarriers`). */
  resolveCrossBoxListCarriers(revision: DocumentRevision): ReadonlyMap<OccurrenceId, OccurrenceId>
}

export interface SemanticContext {
  readonly monoidal: MonoidalBoundaryContext
  readonly dedicated: DedicatedSemanticQueries
}

// ─── 8. DocumentRevision & Atomic Transactions ───────────────────────────────

/**
 * Immutable, self-contained document revision.
 * Forms a branching history DAG via `parentRevisionId` and `historyBranchId`.
 */
export interface DocumentRevision {
  readonly id: RevisionId
  readonly parentRevisionId: RevisionId | null
  readonly historyBranchId: HistoryBranchId
  readonly source: SourceSnapshot
  readonly syntax: SyntaxSnapshot
  readonly deltaFromParent: RevisionDelta | null
  readonly dialectConfig: DialectConfig
}

export type TransactionResult =
  | { readonly ok: true; readonly revision: DocumentRevision }
  | { readonly ok: false; readonly baseRevision: DocumentRevision; readonly error: Error }

/**
 * Atomic transaction executor contract:
 * Either commits a complete invariant-valid DocumentRevision or returns `ok: false`
 * with `baseRevision` guaranteed bit-identical (zero partial mutation).
 */
export type AtomicTransactionFn = (base: DocumentRevision) => DocumentRevision

// ─── 9. Three-Tier Benchmark Classification Contract ─────────────────────────

export type BenchmarkTier =
  | 'tier1-storage-primitives'
  | 'tier2-full-syntax-semantic-engine'
  | 'tier3-miliastry-e2e-pipeline'

export interface BenchmarkEntry {
  readonly tier: BenchmarkTier
  readonly name: string
  readonly corpusLabel: string
  readonly utf16Length: Utf16Length
  readonly p50Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
  readonly avgBytesAllocated?: number
  readonly notes?: string
}
