import { describe, it, expect } from 'vitest'
import { EditedText, type SourceReader } from '../Source/EditedText'
import {
  parseToVNextSnapshot,
  applyLocalEditVNext,
  moveTopLevelItemVNext,
  findAtOffsetVNext,
  renderVNextHtml,
  type SyntaxSnapshot as ProtoSnapshot,
} from '../Experiments/vNext/ChunkedColumnarTree'
import {
  BoundedIdAllocator,
  EXPERIMENTAL_REFERENCE_LAYOUT,
  IdentifierExhaustionError,
  MAX_U32_ID,
  type DocumentRevision,
  type HistoryBranchId,
  type OccurrenceId,
  type RevisionId,
  type SourceSnapshot,
  type SyntaxSnapshot,
} from './contracts'
import {
  assertRevisionInvariants,
  captureRevisionGuard,
  checkBufferOwnershipAndImmutability,
  checkHistoryBranching,
  checkIdExhaustionGuard,
  checkIdentityStability,
  checkQueryPurity,
  checkRevisionIsolation,
  checkUtf16CoordinatesAndMonoids,
  executeAtomicTransaction,
} from './invariants'
import { verifyTwoStateMonoidExhaustively } from './monoidProof'

function makeSourceSnapshot(reader: SourceReader): SourceSnapshot {
  return {
    utf16Length: reader.length,
    reader,
    slice: (s, e) => reader.slice(s, e),
    checksumUtf16: () => {
      const str = reader.slice(0, reader.length)
      let h = 0x811c9dc5
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i)
        h ^= c & 0xff
        h = Math.imul(h, 0x01000193)
        h ^= (c >>> 8) & 0xff
        h = Math.imul(h, 0x01000193)
      }
      return h >>> 0
    },
  }
}

function wrapProtoRevision(
  id: number,
  parentId: number | null,
  branchId: number,
  reader: SourceReader,
  proto: ProtoSnapshot,
): DocumentRevision {
  const syntax: SyntaxSnapshot = {
    revisionId: id as RevisionId,
    root: proto.root as unknown as SyntaxSnapshot['root'],
    kinds: proto.kinds,
    utf16Width: proto.utf16Width,
    nodeCount: proto.nodeCount,
    chunkCount: proto.chunkCount,
    config: {
      chunkCapacity: proto.config.chunkCapacity,
      branchFactor: proto.config.branchFactor,
      tokensPerPage: EXPERIMENTAL_REFERENCE_LAYOUT.tokensPerPage,
    },
    checksumAllChunks: () => proto.checksumAllChunks(),
  }
  return {
    id: id as RevisionId,
    parentRevisionId: parentId as RevisionId | null,
    historyBranchId: branchId as HistoryBranchId,
    source: makeSourceSnapshot(reader),
    syntax,
    deltaFromParent: null,
    dialectConfig: { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 },
  }
}

describe('Phase 1 — Executable Contracts & Invariants', () => {
  it('1. Buffer ownership & immutability: no raw TypedArray/ArrayBuffer leaked, cloneBuffer isolated, checksum stable', () => {
    const src = '[b]alpha[/b]\n[box=T][i]beta[/i][/box]\n'.repeat(80)
    const reader = EditedText.from(src)
    const proto = parseToVNextSnapshot(src, { dialect: 'miliastry' }, EXPERIMENTAL_REFERENCE_LAYOUT).snapshot
    const rev = wrapProtoRevision(1, null, 1, reader, proto)

    const checksum = rev.syntax.checksumAllChunks()
    expect(checkBufferOwnershipAndImmutability(rev.syntax, checksum)).toEqual([])
    expect(() => assertRevisionInvariants(rev)).not.toThrow()
  })

  it('2. UTF-16 coordinates & monoid conservation (including surrogate pairs / emoji UTF-16 code units)', () => {
    // Surrogate pairs (`🌌` = 2 UTF-16 code units) must be measured in UTF-16 code units!
    const src = '[b]🌌 Quasar 🚀[/b]\n[box=✨Title✨]body 🌟[/box]'
    const reader = EditedText.from(src)
    const proto = parseToVNextSnapshot(src, { dialect: 'miliastry' }, EXPERIMENTAL_REFERENCE_LAYOUT).snapshot
    const rev = wrapProtoRevision(1, null, 1, reader, proto)

    expect(rev.source.utf16Length).toBe(src.length)
    expect(rev.syntax.utf16Width).toBe(src.length)
    expect(checkUtf16CoordinatesAndMonoids(rev)).toEqual([])
  })

  it('3. Revision isolation & branching history DAG (rev0 -> rev1 vs rev0 -> rev2)', () => {
    const src0 = '[b]first[/b]\n[b]second[/b]\n[b]third[/b]'.repeat(20)
    const reader0 = EditedText.from(src0)
    const proto0 = parseToVNextSnapshot(src0, { dialect: 'miliastry' }, EXPERIMENTAL_REFERENCE_LAYOUT).snapshot
    const rev0 = wrapProtoRevision(1, null, 1, reader0, proto0)
    const guard0 = captureRevisionGuard(rev0)

    // Branch A: edit at start
    const readerA = EditedText.replace(reader0, 3, 3, 'AAA')
    const protoA = applyLocalEditVNext(proto0, readerA, 3, 3, 3, { dialect: 'miliastry' }).snapshot
    const revA = wrapProtoRevision(2, 1, 1, readerA, protoA)
    const guardA = captureRevisionGuard(revA)

    // Branch B: undo to rev0 and diverge with different edit on a new historyBranchId
    const readerB = EditedText.replace(reader0, 3, 3, 'BBBBBB')
    const protoB = applyLocalEditVNext(proto0, readerB, 3, 3, 6, { dialect: 'miliastry' }).snapshot
    const revB = wrapProtoRevision(3, 1, 2, readerB, protoB)
    const guardB = captureRevisionGuard(revB)

    // Verify branching DAG contract & mutual isolation across all 3 revisions
    expect(checkHistoryBranching(rev0, revA, revB, guard0)).toEqual([])
    expect(checkRevisionIsolation([guard0, guardA, guardB])).toEqual([])
    expect(rev0.source.slice(0, 15)).toBe('[b]first[/b]\n[b')
    expect(revA.source.slice(0, 15)).toBe('[b]AAAfirst[/b]')
    expect(revB.source.slice(0, 18)).toBe('[b]BBBBBBfirst[/b]')
  })

  it('4. Transaction atomicity: throwing or invalid transaction leaves baseRevision 100% untouched', () => {
    const src0 = '[b]atomic[/b]\n[i]test[/i]'
    const reader0 = EditedText.from(src0)
    const proto0 = parseToVNextSnapshot(src0, { dialect: 'miliastry' }, EXPERIMENTAL_REFERENCE_LAYOUT).snapshot
    const rev0 = wrapProtoRevision(1, null, 1, reader0, proto0)

    // Failing transaction (throws mid-flight)
    const failed = executeAtomicTransaction(rev0, () => {
      throw new Error('simulated mid-transaction failure')
    })
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.baseRevision).toBe(rev0)

    // Invalid transaction (returns mismatched UTF-16 source vs syntax width)
    const invalid = executeAtomicTransaction(rev0, (base) => ({
      ...base,
      id: 2 as RevisionId,
      source: makeSourceSnapshot(EditedText.from(src0 + 'EXTRA_UNPARSED')),
    }))
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.error.message).toContain('UTF16_ROOT_MISMATCH')
      expect(invalid.baseRevision).toBe(rev0)
    }

    // Valid transaction commits cleanly
    const committed = executeAtomicTransaction(rev0, (base) => {
      const r1 = EditedText.replace(base.source.reader, 3, 3, 'OK')
      const p1 = applyLocalEditVNext(proto0, r1, 3, 3, 2, { dialect: 'miliastry' }).snapshot
      return wrapProtoRevision(2, 1, 1, r1, p1)
    })
    expect(committed.ok).toBe(true)
  })

  it('5. Identity stability & uniqueness across fast-prose edits and structural moves', () => {
    const src = '[box=A]\n[b]one[/b]\n[/box]\n[box=B]\n[b]two[/b]\n[/box]'.repeat(20)
    const reader0 = EditedText.from(src)
    const proto0 = parseToVNextSnapshot(src, { dialect: 'miliastry' }, EXPERIMENTAL_REFERENCE_LAYOUT).snapshot
    const probe = findAtOffsetVNext(proto0, src.indexOf('one') + 1)!
    const occ = probe.occurrenceId as OccurrenceId

    // Fast-prose edit preserves OccurrenceId
    const reader1 = EditedText.replace(reader0, src.indexOf('one') + 1, src.indexOf('one') + 1, 'X')
    const proto1 = applyLocalEditVNext(proto0, reader1, src.indexOf('one') + 1, src.indexOf('one') + 1, 1, { dialect: 'miliastry' }).snapshot
    const rev1 = wrapProtoRevision(2, 1, 1, reader1, proto1)
    expect(checkIdentityStability(rev1, [occ])).toEqual([])

    // Structural move preserves OccurrenceId
    const proto2 = moveTopLevelItemVNext(proto1, 0, 2).snapshot
    const rev2 = wrapProtoRevision(3, 2, 1, reader1, proto2)
    expect(checkIdentityStability(rev2, [occ])).toEqual([])
  })

  it('6. Identifier exhaustion guard: BoundedIdAllocator fails fast with IdentifierExhaustionError (never wraps)', () => {
    expect(checkIdExhaustionGuard('OccurrenceId', MAX_U32_ID)).toEqual([])
    expect(checkIdExhaustionGuard('ChunkId', 100)).toEqual([])

    const alloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', 98, 100)
    expect(alloc.allocateRange(3)).toEqual({ start: 98, end: 100 })
    expect(alloc.remaining).toBe(0)
    expect(() => alloc.allocate()).toThrow(IdentifierExhaustionError)
    expect(() => alloc.allocateRange(1)).toThrow(IdentifierExhaustionError)
  })

  it('7. Query purity: warm vs cache-cleared query returns identical output and mutates 0 buffers', () => {
    const src = '[b]pure[/b]\n[i]query[/i]'.repeat(30)
    const reader = EditedText.from(src)
    const proto = parseToVNextSnapshot(src, { dialect: 'miliastry' }, EXPERIMENTAL_REFERENCE_LAYOUT).snapshot
    const rev = wrapProtoRevision(1, null, 1, reader, proto)

    const cache = new Map<number, string>()
    const violations = checkQueryPurity(
      rev,
      (r) => {
        const hit = cache.get(r.id)
        if (hit !== undefined) return hit
        const computed = renderVNextHtml(proto, r.source.slice(0, r.source.utf16Length))
        cache.set(r.id, computed)
        return computed
      },
      () => cache.clear(),
    )
    expect(violations).toEqual([])
  })

  it('8. Exhaustive algebraic proof of the 2-state bidirectional monoid (ALL reachable states, ALL M³ triples, ALL 21,845 sequences len 0..7)', () => {
    const proof = verifyTwoStateMonoidExhaustively(7)
    console.log('[Phase 1 Exhaustive 2-State Monoid Proof]', proof)
    expect(proof.closureVerified).toBe(true)
    expect(proof.identityVerified).toBe(true)
    expect(proof.associativityVerified).toBe(true)
    expect(proof.sequentialSoundnessVerified).toBe(true)
    expect(proof.sequencesChecked).toBe(21845)
  })
})
