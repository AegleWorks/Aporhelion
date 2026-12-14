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
import type {
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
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
  let sum = 0
  for (let i = 0; i < item.children.length; i++) sum += itemDirectChildCount(item.children[i])
  return sum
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

const noChildren = (): VNextNodeView[] => []

function makeChunkView(
  snapshot: VNextSyntaxSnapshot,
  chunk: VNextSyntaxChunk,
  slot: number,
  chunkBase: Utf16Offset,
): VNextNodeView {
  const s = chunkBase + chunk.startDelta(slot)
  const w = chunk.width(slot)
  const l = chunk.leading(slot)
  const t = chunk.trailing(slot)
  const end = slot + chunk.subtreeSize(slot)
  return {
    kindName: snapshot.kinds[chunk.kindId(slot)],
    occurrenceId: chunk.occurrenceId(slot),
    utf16Start: s,
    utf16End: s + w,
    leading: l,
    trailing: t,
    innerStart: s + l,
    innerEnd: s + w - t,
    flags: chunk.flags(slot),
    isContainer: false,
    attrText: (source?: SourceSnapshot) =>
      chunk.attrText(slot) ?? (source ? extractSourceAttrText(source, s, l) : undefined),
    children: end === slot + 1 ? noChildren : () => {
      const out: VNextNodeView[] = []
      let c = slot + 1
      while (c < end) {
        out.push(makeChunkView(snapshot, chunk, c, chunkBase))
        c += chunk.subtreeSize(c)
      }
      return out
    },
  }
}

function makeContainerView(
  snapshot: VNextSyntaxSnapshot,
  container: VNextContainerNode,
  baseOff: Utf16Offset,
): VNextNodeView {
  const s = baseOff
  const e = s + container.utf16Width
  const l = container.leading
  const t = container.trailing
  return {
    kindName: snapshot.kinds[container.kindId],
    occurrenceId: container.occurrenceId,
    utf16Start: s,
    utf16End: e,
    leading: l,
    trailing: t,
    innerStart: s + l,
    innerEnd: e - t,
    flags: container.flagsMask,
    isContainer: true,
    attrText: (source?: SourceSnapshot) =>
      container.attrText ?? (source ? extractSourceAttrText(source, s, l) : undefined),
    children: () => {
      const out: VNextNodeView[] = []
      materializeBranchItem(snapshot, container.body, s + l, out)
      return out
    },
  }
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

    this.diffContainerBodies(
      oldRev,
      newRev,
      oldRev.syntax.root,
      newRev.syntax.root,
      oldRev.syntax.root.leading,
      newRev.syntax.root.leading,
      newRev.syntax.root.occurrenceId,
      shareOccurrenceLineage,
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

    // Skip shared prefix items by ChunkId (recursing into differing same-height branches)
    const diffBranches = (
      aItems: readonly VNextBranchItem[],
      bItems: readonly VNextBranchItem[],
      aBase: Utf16Offset,
      bBase: Utf16Offset,
      idxBase: number,
    ): void => {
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

      // If the differing middle is a single pair of ChildBranches, descend recursively in O(log N)
      if (
        aEnd - pre === 1 &&
        bEnd - pre === 1 &&
        aItems[pre].kind === 'branch' &&
        bItems[pre].kind === 'branch'
      ) {
        diffBranches(
          (aItems[pre] as VNextChildBranch).children,
          (bItems[pre] as VNextChildBranch).children,
          aOff,
          bOff,
          curIdx,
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
        ops,
        stats,
        curIdx,
      )
    }

    diffBranches(oldBody.children, newBody.children, oldBaseOff, newBaseOff, 0)
  }

  private diffChildren(
    oldRev: VNextDocumentRevision,
    newRev: VNextDocumentRevision,
    oldChildren: readonly VNextNodeView[],
    newChildren: readonly VNextNodeView[],
    parentOccId: OccurrenceId,
    shareOccurrenceLineage: boolean,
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
        const changed = this.nodeChanged(oldRev, newRev, oldChild, newChild)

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

        const oldKids = oldChild.children()
        const newKids = newChild.children()
        if (oldKids.length > 0 || newKids.length > 0) {
          this.diffChildren(oldRev, newRev, oldKids, newKids, newChild.occurrenceId, shareOccurrenceLineage, ops, stats, 0)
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
            this.diffChildren(oldRev, newRev, oldKids, newKids, newChild.occurrenceId, shareOccurrenceLineage, ops, stats, 0)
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
  ): boolean {
    if (oldNode.kindName !== newNode.kindName) return true
    if (oldNode.leading !== newNode.leading || oldNode.trailing !== newNode.trailing) return true
    if (oldNode.utf16End - oldNode.utf16Start !== newNode.utf16End - newNode.utf16Start) return true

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
