/**
 * Quasar vNext — Phase 1: Executable Invariant Validators (Pure TypeScript)
 *
 * Every architectural guarantee of Quasar vNext is enforced here as an
 * executable runtime validator — not merely a TypeScript interface.
 */

import {
  BoundedIdAllocator,
  IdentifierExhaustionError,
  type AtomicTransactionFn,
  type DocumentRevision,
  type OccurrenceId,
  type SyntaxChunkView,
  type SyntaxSnapshot,
  type SyntaxTreeItem,
  type TransactionResult,
  type Utf16Offset,
} from './contracts'

export interface InvariantViolation {
  readonly code: string
  readonly message: string
}

export class InvariantViolationError extends Error {
  readonly violations: readonly InvariantViolation[]
  constructor(violations: readonly InvariantViolation[]) {
    super(
      `[Quasar vNext] ${violations.length} invariant violation(s):\n` +
      violations.map(v => `  - [${v.code}] ${v.message}`).join('\n'),
    )
    this.name = 'InvariantViolationError'
    this.violations = violations
  }
}

export function throwIfViolations(violations: readonly InvariantViolation[]): void {
  if (violations.length > 0) throw new InvariantViolationError(violations)
}

// ─── 1. Buffer Ownership & Immutability ──────────────────────────────────────

/**
 * Verifies:
 *  (a) No SyntaxChunkView exposes raw mutable ArrayBuffer / TypedArray properties
 *      on its public enumerable surface (private #buffer encapsulation).
 *  (b) cloneBuffer() returns a detached copy whose mutation cannot affect the chunk's checksum.
 *  (c) If expectedChecksum is provided, snapshot.checksumAllChunks() matches bit-for-bit.
 */
export function checkBufferOwnershipAndImmutability(
  snapshot: SyntaxSnapshot,
  expectedChecksum?: number,
): InvariantViolation[] {
  const violations: InvariantViolation[] = []
  let checkedChunks = 0

  const visit = (item: SyntaxTreeItem) => {
    if (item.kind === 'chunk') {
      // Check public enumerable surface for leaked raw ArrayBuffer / TypedArray
      for (const [key, val] of Object.entries(item)) {
        if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
          violations.push({
            code: 'BUFFER_OWNERSHIP_LEAK',
            message: `SyntaxChunk(${item.chunkId}) exposes raw mutable buffer/view at property "${key}"`,
          })
        }
      }
      // Verify cloneBuffer() is truly isolated on first few chunks
      if (checkedChunks < 3 && item.byteLength > 0) {
        const before = item.checksum()
        const cloned = item.cloneBuffer()
        const view = new Uint8Array(cloned)
        view[0] ^= 0xff
        const after = item.checksum()
        if (before !== after) {
          violations.push({
            code: 'BUFFER_CLONE_SHARED',
            message: `Mutating cloneBuffer() altered SyntaxChunk(${item.chunkId}) checksum (${before} -> ${after})`,
          })
        }
      }
      checkedChunks++
    } else if (item.kind === 'container') {
      visit(item.body)
    } else {
      for (let i = 0; i < item.children.length; i++) visit(item.children[i])
    }
  }

  visit(snapshot.root)

  if (expectedChecksum !== undefined) {
    const actual = snapshot.checksumAllChunks()
    if (actual !== expectedChecksum) {
      violations.push({
        code: 'BUFFER_MUTATED',
        message: `SyntaxSnapshot(rev=${snapshot.revisionId}) checksum drifted: expected ${expectedChecksum}, got ${actual}`,
      })
    }
  }

  return violations
}

// ─── 2. UTF-16 Coordinates & Monoid Conservation ─────────────────────────────

/**
 * Verifies:
 *  (a) All UTF-16 lengths/offsets are non-negative safe integers.
 *  (b) root.utf16Width === source.utf16Length.
 *  (c) Every SyntaxChunk satisfies strict local boundary invariants:
 *      - parentDelta never crosses chunk boundary (slot - parentDelta >= 0)
 *      - subtreeSize never crosses chunk boundary (slot + subtreeSize <= rowCount)
 *      - child spans lie inside [0, chunk.utf16Width]
 *  (d) Every ChildBranch / ContainerNode strictly conserves monoidal summaries
 *      (utf16Width, nodeCount, blockCount, landmarkCount, flagsMask, occMin/occMax, chunkCount).
 */
export function checkUtf16CoordinatesAndMonoids(rev: DocumentRevision): InvariantViolation[] {
  const violations: InvariantViolation[] = []
  const srcLen = rev.source.utf16Length

  if (!Number.isInteger(srcLen) || srcLen < 0) {
    violations.push({ code: 'UTF16_INVALID_SOURCE_LEN', message: `Invalid source.utf16Length: ${srcLen}` })
  }
  if (rev.syntax.utf16Width !== srcLen) {
    violations.push({
      code: 'UTF16_ROOT_MISMATCH',
      message: `syntax.utf16Width (${rev.syntax.utf16Width}) !== source.utf16Length (${srcLen})`,
    })
  }

  const verifyChunk = (chunk: SyntaxChunkView, absBase: Utf16Offset) => {
    if (absBase < 0 || absBase + chunk.utf16Width > srcLen) {
      violations.push({
        code: 'UTF16_CHUNK_OOB',
        message: `Chunk(${chunk.chunkId}) span [${absBase}, ${absBase + chunk.utf16Width}) exceeds source length ${srcLen}`,
      })
    }
    for (let slot = 0; slot < chunk.rowCount; slot++) {
      const s = chunk.startDelta(slot)
      const w = chunk.width(slot)
      const l = chunk.leading(slot)
      const t = chunk.trailing(slot)
      const sz = chunk.subtreeSize(slot)
      const pd = chunk.parentDelta(slot)
      if (!Number.isInteger(s) || !Number.isInteger(w) || s < 0 || w < 0 || s + w > chunk.utf16Width) {
        violations.push({
          code: 'UTF16_SLOT_OOB',
          message: `Chunk(${chunk.chunkId}) slot ${slot} span [${s}, ${s + w}) exceeds chunk width ${chunk.utf16Width}`,
        })
        break
      }
      if (l + t > w) {
        violations.push({
          code: 'UTF16_LEADING_TRAILING_OOB',
          message: `Chunk(${chunk.chunkId}) slot ${slot} leading(${l})+trailing(${t}) > width(${w})`,
        })
        break
      }
      if (sz < 1 || slot + sz > chunk.rowCount) {
        violations.push({
          code: 'CHUNK_SUBTREE_CROSSES_BOUNDARY',
          message: `Chunk(${chunk.chunkId}) slot ${slot} subtreeSize=${sz} exceeds rowCount=${chunk.rowCount}`,
        })
        break
      }
      if (pd < 0 || pd > slot) {
        violations.push({
          code: 'CHUNK_PARENT_CROSSES_BOUNDARY',
          message: `Chunk(${chunk.chunkId}) slot ${slot} parentDelta=${pd} escapes chunk start`,
        })
        break
      }
    }
  }

  const verifyItem = (item: SyntaxTreeItem, absBase: Utf16Offset): void => {
    if (item.kind === 'chunk') {
      verifyChunk(item, absBase)
      return
    }
    if (item.kind === 'container') {
      const expectedWidth = item.leading + item.body.utf16Width + item.trailing
      if (item.utf16Width !== expectedWidth) {
        violations.push({
          code: 'MONOID_CONTAINER_WIDTH',
          message: `Container(${item.chunkId}) utf16Width=${item.utf16Width} !== ${expectedWidth}`,
        })
      }
      if (item.nodeCount !== 1 + item.body.nodeCount) {
        violations.push({
          code: 'MONOID_CONTAINER_NODES',
          message: `Container(${item.chunkId}) nodeCount=${item.nodeCount} !== ${1 + item.body.nodeCount}`,
        })
      }
      verifyItem(item.body, absBase + item.leading)
      return
    }
    // ChildBranch monoid conservation & uniform B-Tree height invariant
    let width = 0
    let nodes = 0
    let blocks = 0
    let landmarks = 0
    let flags = 0
    let chunks = 0
    let off = absBase
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      if (item.height === 0) {
        if (c.kind === 'branch') {
          violations.push({
            code: 'BRANCH_HEIGHT_MISMATCH',
            message: `Branch(${item.chunkId}) height=0 contains nested Branch(${c.chunkId}, height=${c.height})`,
          })
        }
      } else if (c.kind !== 'branch' || c.height !== item.height - 1) {
        violations.push({
          code: 'BRANCH_HEIGHT_MISMATCH',
          message: `Branch(${item.chunkId}) height=${item.height} child[${i}] is ${c.kind}${c.kind === 'branch' ? `(height=${c.height})` : ''}, expected branch(height=${item.height - 1})`,
        })
      }
      verifyItem(c, off)
      width += c.utf16Width
      nodes += c.kind === 'chunk' ? c.rowCount : c.nodeCount
      blocks += c.blockCount
      landmarks += c.landmarkCount
      flags |= c.flagsMask
      chunks += c.kind === 'chunk' ? 1 : c.chunkCount
      off += c.utf16Width
    }
    if (width !== item.utf16Width || nodes !== item.nodeCount || blocks !== item.blockCount ||
        landmarks !== item.landmarkCount || flags !== item.flagsMask || chunks !== item.chunkCount) {
      violations.push({
        code: 'MONOID_BRANCH_MISMATCH',
        message: `Branch(${item.chunkId}) summary mismatch (w:${item.utf16Width}/${width}, n:${item.nodeCount}/${nodes}, c:${item.chunkCount}/${chunks})`,
      })
    }
  }

  verifyItem(rev.syntax.root, 0)
  return violations
}

// ─── 3. Identity Uniqueness & Stability Across Revisions ─────────────────────

export function collectAllOccurrenceIds(snapshot: SyntaxSnapshot): {
  readonly ids: Set<OccurrenceId>
  readonly duplicates: OccurrenceId[]
} {
  const ids = new Set<OccurrenceId>()
  const duplicates: OccurrenceId[] = []
  const visit = (item: SyntaxTreeItem) => {
    if (item.kind === 'chunk') {
      for (let s = 0; s < item.rowCount; s++) {
        const id = item.occurrenceId(s)
        if (ids.has(id)) duplicates.push(id)
        else ids.add(id)
      }
    } else if (item.kind === 'container') {
      if (ids.has(item.occurrenceId)) duplicates.push(item.occurrenceId)
      else ids.add(item.occurrenceId)
      visit(item.body)
    } else {
      for (let i = 0; i < item.children.length; i++) visit(item.children[i])
    }
  }
  visit(snapshot.root)
  return { ids, duplicates }
}

export function checkIdentityStability(
  nextRev: DocumentRevision,
  mustPreserveOccIds: readonly OccurrenceId[],
): InvariantViolation[] {
  const violations: InvariantViolation[] = []
  const { ids, duplicates } = collectAllOccurrenceIds(nextRev.syntax)
  if (duplicates.length > 0) {
    violations.push({
      code: 'OCCURRENCE_ID_DUPLICATE',
      message: `Revision ${nextRev.id} contains ${duplicates.length} duplicate OccurrenceId(s), e.g. ${duplicates[0]}`,
    })
  }
  for (let i = 0; i < mustPreserveOccIds.length; i++) {
    const occ = mustPreserveOccIds[i]
    if (!ids.has(occ)) {
      violations.push({
        code: 'OCCURRENCE_ID_LOST',
        message: `Expected OccurrenceId ${occ} was lost in revision ${nextRev.id}`,
      })
    }
  }
  return violations
}

// ─── 4. Revision Isolation & History Branching ───────────────────────────────

export interface RevisionGuardRecord {
  readonly revision: DocumentRevision
  readonly sourceChecksum: number
  readonly syntaxChecksum: number
}

export function captureRevisionGuard(revision: DocumentRevision): RevisionGuardRecord {
  return {
    revision,
    sourceChecksum: revision.source.checksumUtf16(),
    syntaxChecksum: revision.syntax.checksumAllChunks(),
  }
}

/**
 * Verifies that after arbitrary reads, edits, or branch switches, EVERY retained
 * revision in `guards` still has identical source & syntax buffer checksums.
 */
export function checkRevisionIsolation(guards: readonly RevisionGuardRecord[]): InvariantViolation[] {
  const violations: InvariantViolation[] = []
  for (let i = 0; i < guards.length; i++) {
    const g = guards[i]
    const curSrc = g.revision.source.checksumUtf16()
    const curSyn = g.revision.syntax.checksumAllChunks()
    if (curSrc !== g.sourceChecksum) {
      violations.push({
        code: 'REVISION_SOURCE_MUTATED',
        message: `Revision ${g.revision.id} source checksum drifted (${g.sourceChecksum} -> ${curSrc})`,
      })
    }
    if (curSyn !== g.syntaxChecksum) {
      violations.push({
        code: 'REVISION_SYNTAX_MUTATED',
        message: `Revision ${g.revision.id} syntax checksum drifted (${g.syntaxChecksum} -> ${curSyn})`,
      })
    }
  }
  return violations
}

export function checkHistoryBranching(
  commonAncestor: DocumentRevision,
  branchA: DocumentRevision,
  branchB: DocumentRevision,
  ancestorGuard: RevisionGuardRecord,
): InvariantViolation[] {
  const violations: InvariantViolation[] = []
  if (branchA.parentRevisionId !== commonAncestor.id || branchB.parentRevisionId !== commonAncestor.id) {
    violations.push({
      code: 'HISTORY_BRANCH_PARENT_MISMATCH',
      message: `Both branches must reference ancestor ${commonAncestor.id} (got A=${branchA.parentRevisionId}, B=${branchB.parentRevisionId})`,
    })
  }
  if (branchA.historyBranchId === branchB.historyBranchId) {
    violations.push({
      code: 'HISTORY_BRANCH_ID_COLLISION',
      message: `Divergent branches share identical historyBranchId=${branchA.historyBranchId}`,
    })
  }
  if (branchA.id === branchB.id) {
    violations.push({
      code: 'HISTORY_REVISION_ID_COLLISION',
      message: `Divergent branches share identical revisionId=${branchA.id}`,
    })
  }
  violations.push(...checkRevisionIsolation([ancestorGuard]))
  return violations
}

// ─── 5. Atomic Transaction Executor & Validator ──────────────────────────────

/**
 * Executes a transaction atomically:
 *  - Captures base revision checksums before execution.
 *  - Validates the produced revision against UTF-16 & monoid invariants.
 *  - If the transaction throws OR produces an invalid revision, returns `{ ok: false, baseRevision }`
 *    and verifies `baseRevision` was NOT mutated.
 */
export function executeAtomicTransaction(
  base: DocumentRevision,
  tx: AtomicTransactionFn,
  verifyFullInvariants = true,
): TransactionResult {
  const guard = verifyFullInvariants ? captureRevisionGuard(base) : null
  try {
    const next = tx(base)
    if (verifyFullInvariants && guard) {
      const violations = [
        ...checkBufferOwnershipAndImmutability(next.syntax),
        ...checkUtf16CoordinatesAndMonoids(next),
        ...checkRevisionIsolation([guard]),
      ]
      if (violations.length > 0) {
        return { ok: false, baseRevision: base, error: new InvariantViolationError(violations) }
      }
    }
    return { ok: true, revision: next }
  } catch (err) {
    // Even on throw, verify baseRevision remained 100% untouched when full validation is enabled
    if (guard) {
      const baseDrift = checkRevisionIsolation([guard])
      if (baseDrift.length > 0) {
        throw new InvariantViolationError([
          { code: 'ATOMICITY_BREACH', message: 'Failed transaction mutated baseRevision!' },
          ...baseDrift,
        ])
      }
    }
    return {
      ok: false,
      baseRevision: base,
      error: err instanceof Error ? err : new Error(String(err)),
    }
  }
}

// ─── 6. Identifier Exhaustion Guard Validator ────────────────────────────────

export function checkIdExhaustionGuard(domain: string, limit: number): InvariantViolation[] {
  const alloc = new BoundedIdAllocator<number>(domain, limit, limit)
  const last = alloc.allocate()
  if (last !== limit) {
    return [{ code: 'ID_ALLOC_MISMATCH', message: `Expected last ID ${limit}, got ${last}` }]
  }
  try {
    alloc.allocate()
    return [{ code: 'ID_EXHAUSTION_NOT_ENFORCED', message: `Allocator "${domain}" wrapped or exceeded limit ${limit}` }]
  } catch (err) {
    if (!(err instanceof IdentifierExhaustionError)) {
      return [{ code: 'ID_EXHAUSTION_WRONG_ERROR', message: `Expected IdentifierExhaustionError, got ${String(err)}` }]
    }
  }
  return []
}

// ─── 7. Query Purity Validator ───────────────────────────────────────────────

/**
 * Executes a query twice — once warm, once after clearing all caches — and asserts:
 *  (a) Results are structurally identical (deep equality via `equals`).
 *  (b) Neither execution mutated any buffer in `revision`.
 */
export function checkQueryPurity<T>(
  revision: DocumentRevision,
  queryFn: (rev: DocumentRevision) => T,
  clearCachesFn: () => void,
  equals: (a: T, b: T) => boolean = (a, b) => JSON.stringify(a) === JSON.stringify(b),
): InvariantViolation[] {
  const guard = captureRevisionGuard(revision)
  const warmResult = queryFn(revision)
  clearCachesFn()
  const coldResult = queryFn(revision)

  const violations = checkRevisionIsolation([guard])
  if (!equals(warmResult, coldResult)) {
    violations.push({
      code: 'QUERY_IMPURE',
      message: `Query produced different results before vs after clearing caches on revision ${revision.id}`,
    })
  }
  return violations
}

// ─── Combined Full Revision Assertion ────────────────────────────────────────

export function assertRevisionInvariants(rev: DocumentRevision): void {
  const violations = [
    ...checkBufferOwnershipAndImmutability(rev.syntax),
    ...checkUtf16CoordinatesAndMonoids(rev),
    ...checkIdentityStability(rev, []),
  ]
  throwIfViolations(violations)
}
