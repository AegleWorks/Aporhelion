/**
 * Quasar vNext — Structural Tree Differ (Chunk-Skipping & OccurrenceId-Native)
 *
 * Replaces legacy `Diff/TreeDiffer.ts` directly over `VNextDocumentRevision`
 * and `VNextSyntaxSnapshot` with zero `RedNode` / `GreenNode` allocation:
 *
 *  1. Skips structurally shared `VNextChildBranch`, `VNextContainerNode`, and
 *     `VNextSyntaxChunk` subtrees by `ChunkId` / reference identity in O(1),
 *     measuring exact `chunksSkipped` and `preserves`.
 *  2. Matches surviving nodes by permanent `OccurrenceId` (detecting `preserve`,
 *     `move`, and `update` accurately across splits, merges, and structural moves).
 *  3. Pairs unmatched inserts and deletes by structural content equivalence
 *     (`kindName`, source text, attributes, children).
 */

import type { OccurrenceId, SourceSnapshot, Utf16Offset } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import {
  readChunkColumnsInternal,
  type VNextChildBranch,
  type VNextContainerNode,
  type VNextSyntaxChunk,
  type VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import { getVNextRootView, type VNextNodeView } from './VNextCommands'
import { extractSourceAttrText } from './SyntaxCursor'

// ─── Diff Operation Types ────────────────────────────────────────────────────

export type VNextDiffKind = 'insert' | 'delete' | 'update' | 'move' | 'preserve'

export interface VNextDiffOperation {
  readonly kind: VNextDiffKind
  readonly node: VNextNodeView
  readonly oldNode?: VNextNodeView
  readonly oldIndex?: number
  readonly newIndex?: number
  readonly parentOccurrenceId: OccurrenceId
}

export interface VNextDiffStats {
  inserts: number
  deletes: number
  updates: number
  moves: number
  preserves: number
  chunksSkipped: number
}

export interface VNextDiffResult {
  readonly operations: readonly VNextDiffOperation[]
  readonly stats: Readonly<VNextDiffStats>
  readonly durationMs: number
}

// ─── Structural Tree Item Helpers ────────────────────────────────────────────

type VNextBranchItem = VNextSyntaxChunk | VNextContainerNode | VNextChildBranch

function itemNodeCount(item: VNextBranchItem): number {
  return item.kind === 'chunk' ? item.rowCount : item.nodeCount
}

function itemDirectChildCount(item: VNextBranchItem): number {
  if (item.kind === 'chunk') return item.rootCount
  if (item.kind === 'container') return 1
  return item.directChildCount
}

function itemChunkCount(item: VNextBranchItem): number {
  return item.kind === 'chunk' ? 1 : item.chunkCount
}

function sameItem(a: VNextBranchItem, b: VNextBranchItem): boolean {
  return a === b || (a.kind === b.kind && a.chunkId === b.chunkId)
}

function materializeBranchItem(
  snapshot: VNextSyntaxSnapshot,
  item: VNextBranchItem,
  baseOff: Utf16Offset,
  out: VNextNodeView[],
): void {
  if (item.kind === 'branch') {
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      materializeBranchItem(snapshot, c, off, out)
      off += c.utf16Width
    }
    return
  }

  if (item.kind === 'container') {
    out.push(makeContainerView(snapshot, item, baseOff))
    return
  }

  for (let r = 0; r < item.rootCount; r++) {
    out.push(makeChunkView(snapshot, item, item.rootSlot(r), baseOff))
  }
}

class ChunkDiffNodeView implements VNextNodeView {
  readonly kindName: string
  readonly occurrenceId: OccurrenceId
  readonly utf16Start: Utf16Offset
  readonly utf16End: Utf16Offset
  readonly leading: number
  readonly trailing: number
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly flags: number
  readonly isContainer = false as const
  private readonly _snapshot: VNextSyntaxSnapshot
  private readonly _chunk: VNextSyntaxChunk
  private readonly _slot: number
  private readonly _chunkBase: Utf16Offset
  private readonly _endSlot: number

  constructor(
    snapshot: VNextSyntaxSnapshot,
    chunk: VNextSyntaxChunk,
    slot: number,
    chunkBase: Utf16Offset,
  ) {
    const cols = readChunkColumnsInternal(chunk)
    const s = chunkBase + cols.startDelta[slot]
    const w = cols.width[slot]
    const l = cols.leading[slot]
    const t = cols.trailing[slot]
    this.kindName = snapshot.kinds[cols.kindIds[slot]]
    this.occurrenceId = chunk.occContiguous ? ((chunk.occMin + slot) as OccurrenceId) : chunk.occurrenceId(slot)
    this.utf16Start = s
    this.utf16End = s + w
    this.leading = l
    this.trailing = t
    this.innerStart = s + l
    this.innerEnd = s + w - t
    this.flags = cols.flags !== null ? cols.flags[slot] : 0
    this._snapshot = snapshot
    this._chunk = chunk
    this._slot = slot
    this._chunkBase = chunkBase
    this._endSlot = slot + cols.subtreeSize[slot]
  }

  attrText(source?: SourceSnapshot): string | undefined {
    return this._chunk.attrText(this._slot) ?? (source ? extractSourceAttrText(source, this.utf16Start, this.leading) : undefined)
  }

  children(): VNextNodeView[] {
    if (this._endSlot === this._slot + 1) return []
    const out: VNextNodeView[] = []
    const cols = readChunkColumnsInternal(this._chunk)
    let c = this._slot + 1
    while (c < this._endSlot) {
      out.push(new ChunkDiffNodeView(this._snapshot, this._chunk, c, this._chunkBase))
      c += cols.subtreeSize[c]
    }
    return out
  }
}

function makeChunkView(
  snapshot: VNextSyntaxSnapshot,
  chunk: VNextSyntaxChunk,
  slot: number,
  chunkBase: Utf16Offset,
): VNextNodeView {
  return new ChunkDiffNodeView(snapshot, chunk, slot, chunkBase)
}

interface InternalDiffNodeView extends VNextNodeView {
  readonly _container?: VNextContainerNode
}

class ContainerDiffNodeView implements InternalDiffNodeView {
  readonly kindName: string
  readonly occurrenceId: OccurrenceId
  readonly utf16Start: Utf16Offset
  readonly utf16End: Utf16Offset
  readonly leading: number
  readonly trailing: number
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly flags: number
  readonly isContainer = true as const
  readonly _container: VNextContainerNode
  private readonly _snapshot: VNextSyntaxSnapshot

  constructor(
    snapshot: VNextSyntaxSnapshot,
    container: VNextContainerNode,
    baseOff: Utf16Offset,
  ) {
    const e = baseOff + container.utf16Width
    this.kindName = snapshot.kinds[container.kindId]
    this.occurrenceId = container.occurrenceId
    this.utf16Start = baseOff
    this.utf16End = e
    this.leading = container.leading
    this.trailing = container.trailing
    this.innerStart = baseOff + container.leading
    this.innerEnd = e - container.trailing
    this.flags = container.flagsMask
    this._container = container
    this._snapshot = snapshot
  }

  attrText(source?: SourceSnapshot): string | undefined {
    return this._container.attrText ?? (source ? extractSourceAttrText(source, this.utf16Start, this.leading) : undefined)
  }

  children(): VNextNodeView[] {
    const out: VNextNodeView[] = []
    materializeBranchItem(this._snapshot, this._container.body, this.innerStart, out)
    return out
  }
}

function makeContainerView(
  snapshot: VNextSyntaxSnapshot,
  container: VNextContainerNode,
  baseOff: Utf16Offset,
): InternalDiffNodeView {
  return new ContainerDiffNodeView(snapshot, container, baseOff)
}

interface EditBounds {
  readonly oldStart: number
  readonly oldEnd: number
  readonly delta: number
}

function extractEditBounds(oldRev: VNextDocumentRevision, newRev: VNextDocumentRevision): EditBounds | null {
  if (newRev.parentRevisionId !== oldRev.id) return null
  const delta = newRev.deltaFromParent
  if (!delta || delta.utf16Edits.length === 0) return null
  let oldStart = Infinity
  let oldEnd = -1
  let totalDelta = 0
  for (let i = 0; i < delta.utf16Edits.length; i++) {
    const e = delta.utf16Edits[i]
    if (e.start < oldStart) oldStart = e.start
    if (e.end > oldEnd) oldEnd = e.end
    totalDelta += e.insertedText.length - (e.end - e.start)
  }
  return { oldStart, oldEnd, delta: totalDelta }
}

// ─── VNextTreeDiffer ─────────────────────────────────────────────────────────

export class VNextTreeDiffer {
  diff(oldRev: VNextDocumentRevision, newRev: VNextDocumentRevision): VNextDiffResult {
    const t0 = performance.now()
    const ops: VNextDiffOperation[] = []
    const stats: VNextDiffStats = {
      inserts: 0,
      deletes: 0,
      updates: 0,
      moves: 0,
      preserves: 0,
      chunksSkipped: 0,
    }

    if (oldRev === newRev || oldRev.syntax.root.chunkId === newRev.syntax.root.chunkId) {
      stats.preserves += Math.max(0, oldRev.syntax.nodeCount - 1)
      stats.chunksSkipped += oldRev.syntax.chunkCount
      return { operations: ops, stats, durationMs: performance.now() - t0 }
    }

    const shareOccurrenceLineage =
      oldRev.historyBranchId === newRev.historyBranchId ||
      newRev.parentRevisionId === oldRev.id ||
      oldRev.parentRevisionId === newRev.id
    const editBounds = shareOccurrenceLineage ? extractEditBounds(oldRev, newRev) : null

    this.diffContainerBodies(
      oldRev,
      newRev,
      oldRev.syntax.root,
      newRev.syntax.root,
      oldRev.syntax.root.leading,
      newRev.syntax.root.leading,
      newRev.syntax.root.occurrenceId,
      shareOccurrenceLineage,
      editBounds,
      ops,
      stats,
    )

    return { operations: ops, stats, durationMs: performance.now() - t0 }
  }

  /**
   * Skips identical prefix and suffix `VNextBranchItem`s (chunks/containers/branches)
   * by `ChunkId` / reference identity in O(1) before diffing the differing middle window.
   */
  private diffContainerBodies(
    oldRev: VNextDocumentRevision,
    newRev: VNextDocumentRevision,
    oldContainer: VNextContainerNode,
    newContainer: VNextContainerNode,
    oldBaseOff: Utf16Offset,
    newBaseOff: Utf16Offset,
    parentOccId: OccurrenceId,
    shareOccurrenceLineage: boolean,
    editBounds: EditBounds | null,
    ops: VNextDiffOperation[],
    stats: VNextDiffStats,
  ): void {
    const oldBody = oldContainer.body
    const newBody = newContainer.body

    if (sameItem(oldBody, newBody)) {
      stats.preserves += oldBody.nodeCount
      stats.chunksSkipped += oldBody.chunkCount
      return
    }

    this.diffBranches(
      oldRev,
      newRev,
      oldBody.children,
      newBody.children,
      oldBaseOff,
      newBaseOff,
      0,
      parentOccId,
      shareOccurrenceLineage,
      editBounds,
      ops,
      stats,
    )
  }

  private diffBranches(
    oldRev: VNextDocumentRevision,
    newRev: VNextDocumentRevision,
    aItems: readonly VNextBranchItem[],
    bItems: readonly VNextBranchItem[],
    aBase: Utf16Offset,
    bBase: Utf16Offset,
    idxBase: number,
    parentOccId: OccurrenceId,
    shareOccurrenceLineage: boolean,
    editBounds: EditBounds | null,
    ops: VNextDiffOperation[],
    stats: VNextDiffStats,
  ): void {
    let pre = 0
    let aOff = aBase
    let bOff = bBase
    let curIdx = idxBase
    const minLen = Math.min(aItems.length, bItems.length)
    while (pre < minLen && sameItem(aItems[pre], bItems[pre])) {
      stats.preserves += itemNodeCount(aItems[pre])
      stats.chunksSkipped += itemChunkCount(aItems[pre])
      curIdx += itemDirectChildCount(aItems[pre])
      aOff += aItems[pre].utf16Width
      bOff += bItems[pre].utf16Width
      pre++
    }

    let aEnd = aItems.length
    let bEnd = bItems.length
    while (aEnd > pre && bEnd > pre && sameItem(aItems[aEnd - 1], bItems[bEnd - 1])) {
      aEnd--
      bEnd--
      stats.preserves += itemNodeCount(aItems[aEnd])
      stats.chunksSkipped += itemChunkCount(aItems[aEnd])
    }

    if (pre === aEnd && pre === bEnd) return

    // If any differing middle item is a ChildBranch (including 1->2 branch splits when a chunk splits),
    // unwrap only the differing branch layer so untouched sibling chunks still skip in O(1) by `===`!
    let anyBranch = false
    let allBranches = true
    for (let i = pre; i < aEnd; i++) {
      if (aItems[i].kind === 'branch') anyBranch = true
      else allBranches = false
    }
    for (let i = pre; i < bEnd; i++) {
      if (bItems[i].kind === 'branch') anyBranch = true
      else allBranches = false
    }
    if (anyBranch) {
      if (aEnd - pre === 1 && bEnd - pre === 1 && allBranches) {
        this.diffBranches(
          oldRev,
          newRev,
          (aItems[pre] as VNextChildBranch).children,
          (bItems[pre] as VNextChildBranch).children,
          aOff,
          bOff,
          curIdx,
          parentOccId,
          shareOccurrenceLineage,
          editBounds,
          ops,
          stats,
        )
        return
      }
      const flatA: (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = []
      const flatB: (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = []
      for (let i = pre; i < aEnd; i++) {
        const it = aItems[i]
        if (it.kind === 'branch') {
          const kids = it.children
          for (let k = 0; k < kids.length; k++) flatA.push(kids[k])
        } else {
          flatA.push(it)
        }
      }
      for (let i = pre; i < bEnd; i++) {
        const it = bItems[i]
        if (it.kind === 'branch') {
          const kids = it.children
          for (let k = 0; k < kids.length; k++) flatB.push(kids[k])
        } else {
          flatB.push(it)
        }
      }
      this.diffBranches(
        oldRev,
        newRev,
        flatA,
        flatB,
        aOff,
        bOff,
        curIdx,
        parentOccId,
        shareOccurrenceLineage,
        editBounds,
        ops,
        stats,
      )
      return
    }

    // Fast columnar chunk-internal prefix/suffix skip + direct 1-vs-1 slot diff when a single chunk changed
    // OR when a single chunk split/merged into 2..3 adjacent chunks!
    if (editBounds !== null) {
      let allChunks = true
      for (let i = pre; i < aEnd; i++) if (aItems[i].kind !== 'chunk') { allChunks = false; break }
      if (allChunks) {
        for (let i = pre; i < bEnd; i++) if (bItems[i].kind !== 'chunk') { allChunks = false; break }
      }
      if (allChunks && (aEnd - pre > 1 || bEnd - pre > 1)) {
        // Zero-allocation parallel left/right cursor scan across split/merged chunks (e.g. 1->2 or 2->1)
        const editOldStart = editBounds.oldStart
        const editOldEnd = editBounds.oldEnd
        const editDelta = editBounds.delta

        let oTotalRoots = 0
        let aTotalW = 0
        for (let i = pre; i < aEnd; i++) {
          const ch = aItems[i] as VNextSyntaxChunk
          oTotalRoots += ch.rootCount
          aTotalW += ch.utf16Width
        }
        let nTotalRoots = 0
        let bTotalW = 0
        for (let i = pre; i < bEnd; i++) {
          const ch = bItems[i] as VNextSyntaxChunk
          nTotalRoots += ch.rootCount
          bTotalW += ch.utf16Width
        }

        // Advance left cursors to first non-empty chunk
        let ai = pre
        let ar = 0
        let aCurOff = aOff
        while (ai < aEnd && (aItems[ai] as VNextSyntaxChunk).rootCount === 0) {
          aCurOff += aItems[ai].utf16Width
          ai++
        }
        let bi = pre
        let br = 0
        let bCurOff = bOff
        while (bi < bEnd && (bItems[bi] as VNextSyntaxChunk).rootCount === 0) {
          bCurOff += bItems[bi].utf16Width
          bi++
        }

        let oChunk = ai < aEnd ? (aItems[ai] as VNextSyntaxChunk) : null
        let oCols = oChunk !== null ? readChunkColumnsInternal(oChunk) : null
        let nChunk = bi < bEnd ? (bItems[bi] as VNextSyntaxChunk) : null
        let nCols = nChunk !== null ? readChunkColumnsInternal(nChunk) : null

        let rp = 0
        const minR = oTotalRoots < nTotalRoots ? oTotalRoots : nTotalRoots
        while (rp < minR && oChunk !== null && nChunk !== null) {
          const os = oCols!.rootSlots[ar]
          const ns = nCols!.rootSlots[br]
          const oAbsStart = aCurOff + oCols!.startDelta[os]
          const ow = oCols!.width[os]
          if (
            oAbsStart + ow <= editOldStart &&
            oAbsStart === bCurOff + nCols!.startDelta[ns] &&
            ow === nCols!.width[ns] &&
            oCols!.kindIds[os] === nCols!.kindIds[ns] &&
            (oChunk.occContiguous ? oChunk.occMin + os : oChunk.occurrenceId(os)) ===
              (nChunk.occContiguous ? nChunk.occMin + ns : nChunk.occurrenceId(ns))
          ) {
            stats.preserves += oCols!.subtreeSize[os]
            rp++
            ar++
            while (ai < aEnd && ar >= oChunk.rootCount) {
              aCurOff += oChunk.utf16Width
              ai++
              ar = 0
              if (ai < aEnd) {
                oChunk = aItems[ai] as VNextSyntaxChunk
                oCols = readChunkColumnsInternal(oChunk)
              } else {
                oChunk = null
                oCols = null
                break
              }
            }
            br++
            while (bi < bEnd && br >= nChunk.rootCount) {
              bCurOff += nChunk.utf16Width
              bi++
              br = 0
              if (bi < bEnd) {
                nChunk = bItems[bi] as VNextSyntaxChunk
                nCols = readChunkColumnsInternal(nChunk)
              } else {
                nChunk = null
                nCols = null
                break
              }
            }
          } else {
            break
          }
        }

        let oRem = oTotalRoots - rp
        let nRem = nTotalRoots - rp

        if (oRem > 0 && nRem > 0) {
          let aEndI = aEnd - 1
          let aEndOff = aOff + aTotalW - aItems[aEndI].utf16Width
          while (aEndI >= pre && (aItems[aEndI] as VNextSyntaxChunk).rootCount === 0) {
            aEndI--
            if (aEndI >= pre) aEndOff -= aItems[aEndI].utf16Width
          }
          let bEndI = bEnd - 1
          let bEndOff = bOff + bTotalW - bItems[bEndI].utf16Width
          while (bEndI >= pre && (bItems[bEndI] as VNextSyntaxChunk).rootCount === 0) {
            bEndI--
            if (bEndI >= pre) bEndOff -= bItems[bEndI].utf16Width
          }
          let oEndCh = aEndI >= pre ? (aItems[aEndI] as VNextSyntaxChunk) : null
          let oEndCols = oEndCh !== null ? readChunkColumnsInternal(oEndCh) : null
          let aEndR = oEndCh !== null ? oEndCh.rootCount - 1 : -1
          let nEndCh = bEndI >= pre ? (bItems[bEndI] as VNextSyntaxChunk) : null
          let nEndCols = nEndCh !== null ? readChunkColumnsInternal(nEndCh) : null
          let bEndR = nEndCh !== null ? nEndCh.rootCount - 1 : -1

          while (oRem > 0 && nRem > 0 && oEndCh !== null && nEndCh !== null) {
            const os = oEndCols!.rootSlots[aEndR]
            const ns = nEndCols!.rootSlots[bEndR]
            const oAbsStart = aEndOff + oEndCols!.startDelta[os]
            const ow = oEndCols!.width[os]
            if (
              oAbsStart >= editOldEnd &&
              bEndOff + nEndCols!.startDelta[ns] === oAbsStart + editDelta &&
              ow === nEndCols!.width[ns] &&
              oEndCols!.kindIds[os] === nEndCols!.kindIds[ns] &&
              (oEndCh.occContiguous ? oEndCh.occMin + os : oEndCh.occurrenceId(os)) ===
                (nEndCh.occContiguous ? nEndCh.occMin + ns : nEndCh.occurrenceId(ns))
            ) {
              stats.preserves += oEndCols!.subtreeSize[os]
              oRem--
              nRem--
              aEndR--
              while (aEndR < 0 && aEndI > pre) {
                aEndI--
                oEndCh = aItems[aEndI] as VNextSyntaxChunk
                aEndOff -= oEndCh.utf16Width
                if (oEndCh.rootCount > 0) {
                  oEndCols = readChunkColumnsInternal(oEndCh)
                  aEndR = oEndCh.rootCount - 1
                }
              }
              bEndR--
              while (bEndR < 0 && bEndI > pre) {
                bEndI--
                nEndCh = bItems[bEndI] as VNextSyntaxChunk
                bEndOff -= nEndCh.utf16Width
                if (nEndCh.rootCount > 0) {
                  nEndCols = readChunkColumnsInternal(nEndCh)
                  bEndR = nEndCh.rootCount - 1
                }
              }
            } else {
              break
            }
          }
        }

        if (oRem === 0 && nRem === 0) return

        if (oRem === 1 && nRem === 1 && shareOccurrenceLineage && oChunk !== null && nChunk !== null) {
          this.diffSingleChunkSlotPair(
            oldRev, newRev, oChunk, nChunk, oCols!.rootSlots[ar], nCols!.rootSlots[br], aCurOff, bCurOff,
            curIdx + rp, parentOccId, editBounds, ops, stats,
          )
          return
        }

        const oldSlice: VNextNodeView[] = []
        let rem = oRem
        while (rem > 0 && oChunk !== null) {
          oldSlice.push(new ChunkDiffNodeView(oldRev.syntax, oChunk, oCols!.rootSlots[ar], aCurOff))
          rem--
          ar++
          while (rem > 0 && oChunk !== null && ar >= oChunk.rootCount) {
            aCurOff += oChunk.utf16Width
            ai++
            ar = 0
            oChunk = ai < aEnd ? (aItems[ai] as VNextSyntaxChunk) : null
            oCols = oChunk !== null ? readChunkColumnsInternal(oChunk) : null
          }
        }
        const newSlice: VNextNodeView[] = []
        rem = nRem
        while (rem > 0 && nChunk !== null) {
          newSlice.push(new ChunkDiffNodeView(newRev.syntax, nChunk, nCols!.rootSlots[br], bCurOff))
          rem--
          br++
          while (rem > 0 && nChunk !== null && br >= nChunk.rootCount) {
            bCurOff += nChunk.utf16Width
            bi++
            br = 0
            nChunk = bi < bEnd ? (bItems[bi] as VNextSyntaxChunk) : null
            nCols = nChunk !== null ? readChunkColumnsInternal(nChunk) : null
          }
        }
        this.diffChildren(oldRev, newRev, oldSlice, newSlice, parentOccId, shareOccurrenceLineage, editBounds, ops, stats, curIdx + rp)
        return
      }
    }

    if (
      editBounds !== null &&
      aEnd - pre === 1 &&
      bEnd - pre === 1 &&
      aItems[pre].kind === 'chunk' &&
      bItems[pre].kind === 'chunk'
    ) {
      const oldChunk = aItems[pre] as VNextSyntaxChunk
      const newChunk = bItems[pre] as VNextSyntaxChunk
      const oCols = readChunkColumnsInternal(oldChunk)
      const nCols = readChunkColumnsInternal(newChunk)
      const oRoots = oCols.rootSlots
      const nRoots = nCols.rootSlots
      const oSD = oCols.startDelta
      const nSD = nCols.startDelta
      const oW = oCols.width
      const nW = nCols.width
      const oK = oCols.kindIds
      const nK = nCols.kindIds
      const oSub = oCols.subtreeSize
      const oContig = oldChunk.occContiguous
      const nContig = newChunk.occContiguous
      const oOccMin = oldChunk.occMin
      const nOccMin = newChunk.occMin
      const editOldStart = editBounds.oldStart
      const editOldEnd = editBounds.oldEnd
      const editDelta = editBounds.delta

      let rp = 0
      const minR = Math.min(oldChunk.rootCount, newChunk.rootCount)
      while (rp < minR) {
        const os = oRoots[rp]
        const ns = nRoots[rp]
        const oAbsStart = aOff + oSD[os]
        const ow = oW[os]
        if (
          oAbsStart + ow <= editOldStart &&
          oAbsStart === bOff + nSD[ns] &&
          ow === nW[ns] &&
          oK[os] === nK[ns] &&
          (oContig ? oOccMin + os : oldChunk.occurrenceId(os)) === (nContig ? nOccMin + ns : newChunk.occurrenceId(ns))
        ) {
          stats.preserves += oSub[os]
          rp++
        } else {
          break
        }
      }
      let oREnd = oldChunk.rootCount
      let nREnd = newChunk.rootCount
      while (oREnd > rp && nREnd > rp) {
        const os = oRoots[oREnd - 1]
        const ns = nRoots[nREnd - 1]
        const oAbsStart = aOff + oSD[os]
        const ow = oW[os]
        if (
          oAbsStart >= editOldEnd &&
          bOff + nSD[ns] === oAbsStart + editDelta &&
          ow === nW[ns] &&
          oK[os] === nK[ns] &&
          (oContig ? oOccMin + os : oldChunk.occurrenceId(os)) === (nContig ? nOccMin + ns : newChunk.occurrenceId(ns))
        ) {
          stats.preserves += oSub[os]
          oREnd--
          nREnd--
        } else {
          break
        }
      }

      // Ultra-fast 1-vs-1 columnar slot diff (zero Map, zero Uint8Array, zero closure, zero unnecessary slice!)
      if (oREnd - rp === 1 && nREnd - rp === 1 && shareOccurrenceLineage) {
        this.diffSingleChunkSlotPair(
          oldRev, newRev, oldChunk, newChunk,
          oRoots[rp], nRoots[rp], aOff, bOff,
          curIdx + rp, parentOccId, editBounds, ops, stats,
        )
        return
      }

      const oldSlice: VNextNodeView[] = []
      for (let r = rp; r < oREnd; r++) oldSlice.push(new ChunkDiffNodeView(oldRev.syntax, oldChunk, oRoots[r], aOff))
      const newSlice: VNextNodeView[] = []
      for (let r = rp; r < nREnd; r++) newSlice.push(new ChunkDiffNodeView(newRev.syntax, newChunk, nRoots[r], bOff))
      this.diffChildren(
        oldRev,
        newRev,
        oldSlice,
        newSlice,
        parentOccId,
        shareOccurrenceLineage,
        editBounds,
        ops,
        stats,
        curIdx + rp,
      )
      return
    }

    const oldSlice: VNextNodeView[] = []
    let oCur = aOff
    for (let i = pre; i < aEnd; i++) {
      materializeBranchItem(oldRev.syntax, aItems[i], oCur, oldSlice)
      oCur += aItems[i].utf16Width
    }

    const newSlice: VNextNodeView[] = []
    let nCur = bOff
    for (let i = pre; i < bEnd; i++) {
      materializeBranchItem(newRev.syntax, bItems[i], nCur, newSlice)
      nCur += bItems[i].utf16Width
    }

    this.diffChildren(
      oldRev,
      newRev,
      oldSlice,
      newSlice,
      parentOccId,
      shareOccurrenceLineage,
      editBounds,
      ops,
      stats,
      curIdx,
    )
  }

  /**
   * Direct columnar 1-vs-1 diff inside a single edited chunk.
   * Handles both same-OccurrenceId (`fast-prose` update + columnar child diff) and
   * replaced-OccurrenceId (`local-chunk` structural edit) with zero Map/Uint8Array allocations
   * and zero `source.slice` calls when widths/kinds already prove inequality.
   */
  private diffSingleChunkSlotPair(
    oldRev: VNextDocumentRevision,
    newRev: VNextDocumentRevision,
    oldChunk: VNextSyntaxChunk,
    newChunk: VNextSyntaxChunk,
    os: number,
    ns: number,
    aOff: Utf16Offset,
    bOff: Utf16Offset,
    childIdx: number,
    parentOccId: OccurrenceId,
    editBounds: EditBounds,
    ops: VNextDiffOperation[],
    stats: VNextDiffStats,
  ): void {
    const oCols = readChunkColumnsInternal(oldChunk)
    const nCols = readChunkColumnsInternal(newChunk)
    const oOcc = oldChunk.occContiguous ? ((oldChunk.occMin + os) as OccurrenceId) : oldChunk.occurrenceId(os)
    const nOcc = newChunk.occContiguous ? ((newChunk.occMin + ns) as OccurrenceId) : newChunk.occurrenceId(ns)
    const oldView = new ChunkDiffNodeView(oldRev.syntax, oldChunk, os, aOff)
    const newView = new ChunkDiffNodeView(newRev.syntax, newChunk, ns, bOff)

    if (oOcc === nOcc) {
      const changed = this.nodeChanged(oldRev, newRev, oldView, newView, editBounds)
      if (changed) {
        ops.push({
          kind: 'update',
          node: newView,
          oldNode: oldView,
          oldIndex: childIdx,
          newIndex: childIdx,
          parentOccurrenceId: parentOccId,
        })
        stats.updates++
        const oEnd = os + oCols.subtreeSize[os]
        const nEnd = ns + nCols.subtreeSize[ns]
        if (oEnd > os + 1 || nEnd > ns + 1) {
          this.diffChunkDirectChildren(
            oldRev, newRev, oldChunk, newChunk,
            os, oEnd, ns, nEnd, aOff, bOff,
            nOcc, editBounds, ops, stats,
          )
        }
      } else {
        ops.push({
          kind: 'preserve',
          node: newView,
          oldNode: oldView,
          oldIndex: childIdx,
          newIndex: childIdx,
          parentOccurrenceId: parentOccId,
        })
        stats.preserves++
      }
      return
    }

    // Different OccurrenceId: check content equivalence ONLY if kindName and width match!
    const ow = oCols.width[os]
    const nw = nCols.width[ns]
    if (
      ow === nw &&
      oldView.kindName === newView.kindName &&
      oldRev.source.slice(oldView.utf16Start, oldView.utf16End) === newRev.source.slice(newView.utf16Start, newView.utf16End)
    ) {
      ops.push({
        kind: 'update',
        node: newView,
        oldNode: oldView,
        oldIndex: childIdx,
        newIndex: childIdx,
        parentOccurrenceId: parentOccId,
      })
      stats.updates++
      const oEnd = os + oCols.subtreeSize[os]
      const nEnd = ns + nCols.subtreeSize[ns]
      if (oEnd > os + 1 || nEnd > ns + 1) {
        this.diffChunkDirectChildren(
          oldRev, newRev, oldChunk, newChunk,
          os, oEnd, ns, nEnd, aOff, bOff,
          nOcc, editBounds, ops, stats,
        )
      }
      return
    }

    ops.push({
      kind: 'insert',
      node: newView,
      newIndex: childIdx,
      parentOccurrenceId: parentOccId,
    })
    stats.inserts++
    ops.push({
      kind: 'delete',
      node: oldView,
      oldIndex: childIdx,
      parentOccurrenceId: parentOccId,
    })
    stats.deletes++
  }

  /**
   * Zero-Map columnar diff of direct children of two matched chunk slots when child OccurrenceIds
   * stay aligned (the 99% `fast-prose` case); falls back to `diffChildren` if child structure diverged.
   */
  private diffChunkDirectChildren(
    oldRev: VNextDocumentRevision,
    newRev: VNextDocumentRevision,
    oldChunk: VNextSyntaxChunk,
    newChunk: VNextSyntaxChunk,
    oParentSlot: number,
    oParentEnd: number,
    nParentSlot: number,
    nParentEnd: number,
    aOff: Utf16Offset,
    bOff: Utf16Offset,
    parentOccId: OccurrenceId,
    editBounds: EditBounds,
    ops: VNextDiffOperation[],
    stats: VNextDiffStats,
  ): void {
    const oCols = readChunkColumnsInternal(oldChunk)
    const nCols = readChunkColumnsInternal(newChunk)
    const oSub = oCols.subtreeSize
    const nSub = nCols.subtreeSize
    const oContig = oldChunk.occContiguous
    const nContig = newChunk.occContiguous
    const oOccMin = oldChunk.occMin
    const nOccMin = newChunk.occMin

    // Verify 1:1 aligned OccurrenceId sequence across direct children before taking fast path
    let oc = oParentSlot + 1
    let nc = nParentSlot + 1
    let aligned = true
    while (oc < oParentEnd && nc < nParentEnd) {
      const oo = oContig ? oOccMin + oc : oldChunk.occurrenceId(oc)
      const no = nContig ? nOccMin + nc : newChunk.occurrenceId(nc)
      if (oo !== no) { aligned = false; break }
      oc += oSub[oc]
      nc += nSub[nc]
    }
    if (!aligned || oc !== oParentEnd || nc !== nParentEnd) {
      const oldKids: VNextNodeView[] = []
      for (let c = oParentSlot + 1; c < oParentEnd; c += oSub[c]) {
        oldKids.push(new ChunkDiffNodeView(oldRev.syntax, oldChunk, c, aOff))
      }
      const newKids: VNextNodeView[] = []
      for (let c = nParentSlot + 1; c < nParentEnd; c += nSub[c]) {
        newKids.push(new ChunkDiffNodeView(newRev.syntax, newChunk, c, bOff))
      }
      this.diffChildren(oldRev, newRev, oldKids, newKids, parentOccId, true, editBounds, ops, stats, 0)
      return
    }

    // Aligned direct children: emit preserve/update directly from columns with zero Map/Uint8Array!
    oc = oParentSlot + 1
    nc = nParentSlot + 1
    let idx = 0
    while (oc < oParentEnd) {
      this.diffSingleChunkSlotPair(
        oldRev, newRev, oldChunk, newChunk,
        oc, nc, aOff, bOff,
        idx, parentOccId, editBounds, ops, stats,
      )
      oc += oSub[oc]
      nc += nSub[nc]
      idx++
    }
  }

  private diffChildren(
    oldRev: VNextDocumentRevision,
    newRev: VNextDocumentRevision,
    oldChildren: readonly VNextNodeView[],
    newChildren: readonly VNextNodeView[],
    parentOccId: OccurrenceId,
    shareOccurrenceLineage: boolean,
    editBounds: EditBounds | null,
    ops: VNextDiffOperation[],
    stats: VNextDiffStats,
    indexBase: number,
  ): void {
    const matched = new Uint8Array(oldChildren.length)
    const unmatchedNew: number[] = []

    if (shareOccurrenceLineage) {
      const oldIndexByOcc = new Map<OccurrenceId, number>()
      for (let i = 0; i < oldChildren.length; i++) oldIndexByOcc.set(oldChildren[i].occurrenceId, i)

      // 1. Match nodes that preserved their permanent OccurrenceId
      for (let i = 0; i < newChildren.length; i++) {
        const newChild = newChildren[i]
        const newIdx = indexBase + i
        const oldPos = oldIndexByOcc.get(newChild.occurrenceId)
        if (oldPos === undefined) {
          unmatchedNew.push(i)
          continue
        }

        const oldChild = oldChildren[oldPos]
        const oldIdx = indexBase + oldPos
        matched[oldPos] = 1
        const changed = this.nodeChanged(oldRev, newRev, oldChild, newChild, editBounds)

        if (oldIdx !== newIdx) {
          ops.push({
            kind: changed ? 'update' : 'move',
            node: newChild,
            oldNode: oldChild,
            oldIndex: oldIdx,
            newIndex: newIdx,
            parentOccurrenceId: parentOccId,
          })
          if (changed) stats.updates++
          else stats.moves++
        } else if (changed) {
          ops.push({
            kind: 'update',
            node: newChild,
            oldNode: oldChild,
            oldIndex: oldIdx,
            newIndex: newIdx,
            parentOccurrenceId: parentOccId,
          })
          stats.updates++
        } else {
          ops.push({
            kind: 'preserve',
            node: newChild,
            oldNode: oldChild,
            oldIndex: oldIdx,
            newIndex: newIdx,
            parentOccurrenceId: parentOccId,
          })
          stats.preserves++
        }

        if (changed) {
          const oldCont = (oldChild as InternalDiffNodeView)._container
          const newCont = (newChild as InternalDiffNodeView)._container
          if (oldCont !== undefined && newCont !== undefined) {
            this.diffContainerBodies(
              oldRev, newRev, oldCont, newCont,
              oldChild.innerStart, newChild.innerStart, newChild.occurrenceId,
              shareOccurrenceLineage, editBounds, ops, stats,
            )
          } else {
            const oldKids = oldChild.children()
            const newKids = newChild.children()
            if (oldKids.length > 0 || newKids.length > 0) {
              this.diffChildren(oldRev, newRev, oldKids, newKids, newChild.occurrenceId, shareOccurrenceLineage, editBounds, ops, stats, 0)
            }
          }
        }
      }
    } else {
      // Independent documents (separate OccurrenceId allocators): pair strictly by content equivalence
      for (let i = 0; i < newChildren.length; i++) unmatchedNew.push(i)
    }

    // 2. Pair unmatched inserts/deletes by content equivalence
    const kindAndWidth = (node: VNextNodeView) => `${node.utf16End - node.utf16Start}:${node.kindName}`
    let byKind: Map<string, Map<string, number[]>> | undefined

    for (const newPos of unmatchedNew) {
      const newChild = newChildren[newPos]
      const newIdx = indexBase + newPos
      const same = oldChildren[newPos]
      const text = newRev.source.slice(newChild.utf16Start, newChild.utf16End)
      const kind = kindAndWidth(newChild)
      let oldPos: number | undefined
      if (same && !matched[newPos] && kindAndWidth(same) === kind &&
          oldRev.source.slice(same.utf16Start, same.utf16End) === text) {
        oldPos = newPos
      } else {
        // Aligned documents only need the direct check. Index the fallback on demand.
        if (!byKind) {
          byKind = new Map()
          for (let i = oldChildren.length - 1; i >= 0; i--) {
            if (matched[i]) continue
            const node = oldChildren[i]
            const kind = kindAndWidth(node)
            const text = oldRev.source.slice(node.utf16Start, node.utf16End)
            let byText = byKind.get(kind)
            if (!byText) byKind.set(kind, byText = new Map())
            let bucket = byText.get(text)
            if (!bucket) byText.set(text, bucket = [])
            bucket.push(i)
          }
        }
        const bucket = byKind.get(kind)?.get(text)
        // Pop in document order, skipping entries already matched at their own index.
        do oldPos = bucket?.pop()
        while (oldPos !== undefined && matched[oldPos])
      }

      if (oldPos !== undefined) {
        const matchedOld = oldChildren[oldPos]
        matched[oldPos] = 1
        const oldIdx = indexBase + oldPos
        const moved = oldIdx !== newIdx
        const kind: VNextDiffKind = moved ? 'move' : shareOccurrenceLineage ? 'update' : 'preserve'
        ops.push({
          kind,
          node: newChild,
          oldNode: matchedOld,
          oldIndex: oldIdx,
          newIndex: newIdx,
          parentOccurrenceId: parentOccId,
        })
        if (kind === 'move') stats.moves++
        else if (kind === 'update') stats.updates++
        else stats.preserves++

        if (kind !== 'preserve') {
          const oldKids = matchedOld.children()
          const newKids = newChild.children()
          if (oldKids.length > 0 || newKids.length > 0) {
            this.diffChildren(oldRev, newRev, oldKids, newKids, newChild.occurrenceId, shareOccurrenceLineage, editBounds, ops, stats, 0)
          }
        }
      } else {
        ops.push({
          kind: 'insert',
          node: newChild,
          newIndex: newIdx,
          parentOccurrenceId: parentOccId,
        })
        stats.inserts++
      }
    }

    // 3. Emit remaining unmatched deletes
    for (let i = 0; i < oldChildren.length; i++) {
      if (matched[i]) continue
      const node = oldChildren[i]
      ops.push({
        kind: 'delete',
        node,
        oldIndex: indexBase + i,
        parentOccurrenceId: parentOccId,
      })
      stats.deletes++
    }
  }

  private nodeChanged(
    oldRev: VNextDocumentRevision,
    newRev: VNextDocumentRevision,
    oldNode: VNextNodeView,
    newNode: VNextNodeView,
    editBounds: EditBounds | null,
  ): boolean {
    if (oldNode.kindName !== newNode.kindName) return true
    if (oldNode.leading !== newNode.leading || oldNode.trailing !== newNode.trailing) return true
    if (oldNode.utf16End - oldNode.utf16Start !== newNode.utf16End - newNode.utf16Start) return true

    if (editBounds !== null) {
      if (oldNode.utf16End <= editBounds.oldStart && newNode.utf16Start === oldNode.utf16Start) {
        return false
      }
      if (oldNode.utf16Start >= editBounds.oldEnd && newNode.utf16Start === oldNode.utf16Start + editBounds.delta) {
        return false
      }
    }

    const oldText = oldRev.source.slice(oldNode.utf16Start, oldNode.utf16End)
    const newText = newRev.source.slice(newNode.utf16Start, newNode.utf16End)
    return oldText !== newText
  }
}

const sharedDiffer = new VNextTreeDiffer()

/** Convenience function diffing two `VNextDocumentRevision`s structurally. */
export function diffVNextRevisions(
  oldRev: VNextDocumentRevision,
  newRev: VNextDocumentRevision,
): VNextDiffResult {
  return sharedDiffer.diff(oldRev, newRev)
}

export { getVNextRootView }
