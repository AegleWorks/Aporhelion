/**
 * Quasar vNext — Phase 2: Authoritative SyntaxSnapshot (Chunked Columnar B-Tree)
 *
 * Single authoritative syntax IR in pure TypeScript:
 *  - SyntaxChunk: encapsulated private #buffer ArrayBuffer (<= C nodes), strictly local
 *    parentDelta and subtreeSize, sparse attrTexts / syntheticTexts / titleSubtrees.
 *  - ChildBranch & ContainerNode: persistent B-Tree with monoidal summaries.
 *  - Identity-preserving transitions: splitChunk, mergeChunks, promoteChunkRootToContainer,
 *    demoteContainerToChunk — all preserve 100% of OccurrenceIds.
 *  - Zero 256K row cap (BoundedIdAllocator up to 4.29B occurrences).
 *  - Zero GreenNode / RedNode creation.
 */

import {
  BoundedIdAllocator,
  type ChildBranchView,
  type ChunkId,
  type ContainerNodeView,
  type OccurrenceId,
  type RevisionId,
  type SyntaxChunkView,
  type SyntaxSnapshot as ISyntaxSnapshot,
  type SyntaxTreeItem,
  type Utf16Length,
  type Utf16Offset,
  type VNextLayoutConfig,
} from './contracts'
import type { SourceReader } from '../Source/EditedText'
import { VNEXT_BUILTIN_KIND_NAMES, VNEXT_KIND_TEXT } from './VNextParser'

const COLS = 7 // startDelta, utf16Width, leading, trailing, subtreeSize, parentDelta, flags
const U32_BYTES = Uint32Array.BYTES_PER_ELEMENT

const SYNTAX_CHAR_RE = /[\[\]\r\n@\\<>]/
const RISKY_LEAF_RE = /:\/\/|www\.|@|\[|\]/i
export const UNSAFE_PROSE_ANCESTORS: ReadonlySet<string> = new Set([
  'image', 'audio', 'video', 'profile', 'imagemap',
  'code', 'youtube', 'box_title', 'autolink', 'flag', 'osu_icon',
  'divider', 'composition', 'pane', 'error', 'discarded_tag',
  'url', 'email',
])
const UNSAFE_PROSE_KIND_TABLE = new Uint8Array(VNEXT_BUILTIN_KIND_NAMES.length)
for (let i = 0; i < VNEXT_BUILTIN_KIND_NAMES.length; i++) {
  if (UNSAFE_PROSE_ANCESTORS.has(VNEXT_BUILTIN_KIND_NAMES[i])) UNSAFE_PROSE_KIND_TABLE[i] = 1
}

export const chunkIdAllocator = new BoundedIdAllocator<ChunkId>('ChunkId')

export interface ChunkStorageBreakdown {
  readonly denseBufferBytes: number
  readonly kindAndRootBytes: number
  readonly occArrayBytes: number
  readonly auxAttrEntries: number
  readonly auxSyntheticEntries: number
  readonly auxTitleEntries: number
  readonly chunkCount: number
  readonly branchCount: number
  readonly containerCount: number
  readonly totalNodes: number
  readonly bytesPerNodeDense: number
}

/**
 * Immutable columnar leaf chunk (<= C nodes).
 * Private #buffer ownership: raw TypedArrays are NEVER exposed publicly.
 */
export class VNextSyntaxChunk implements SyntaxChunkView {
  readonly kind = 'chunk' as const
  readonly chunkId: ChunkId
  readonly rowCount: number
  readonly rootCount: number
  readonly utf16Width: Utf16Length
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occContiguous: boolean
  readonly byteLength: number

  readonly #buffer: ArrayBuffer
  #checkedProseSlot = -1
  readonly #startDelta: Uint32Array
  readonly #width: Uint32Array
  readonly #leading: Uint32Array
  readonly #trailing: Uint32Array
  readonly #subtreeSize: Uint32Array
  readonly #parentDelta: Uint32Array
  readonly #flags: Uint32Array
  readonly #kindIds: Uint16Array
  readonly #occIds: Uint32Array | null // null when strictly contiguous [occMin..occMax]
  readonly #rootSlots: Uint32Array
  readonly #attrTexts: ReadonlyMap<number, string> | null
  readonly #syntheticTexts: ReadonlyMap<number, string> | null
  readonly #titleSubtrees: ReadonlyMap<number, VNextSyntaxSnapshot> | null

  constructor(params: {
    rowCount: number
    rootCount: number
    utf16Width: Utf16Length
    blockCount: number
    landmarkCount: number
    flagsMask: number
    occMin: OccurrenceId
    occMax: OccurrenceId
    occContiguous: boolean
    buffer: ArrayBuffer
    kindIds: Uint16Array
    occIds: Uint32Array | null
    rootSlots: Uint32Array
    attrTexts?: ReadonlyMap<number, string> | null
    syntheticTexts?: ReadonlyMap<number, string> | null
    titleSubtrees?: ReadonlyMap<number, VNextSyntaxSnapshot> | null
  }) {
    this.chunkId = chunkIdAllocator.allocate()
    this.rowCount = params.rowCount
    this.rootCount = params.rootCount
    this.utf16Width = params.utf16Width
    this.blockCount = params.blockCount
    this.landmarkCount = params.landmarkCount
    this.flagsMask = params.flagsMask
    this.occMin = params.occMin
    this.occMax = params.occMax
    this.occContiguous = params.occContiguous
    this.#buffer = params.buffer
    const n = params.rowCount
    this.#startDelta = new Uint32Array(params.buffer, 0 * n * U32_BYTES, n)
    this.#width = new Uint32Array(params.buffer, 1 * n * U32_BYTES, n)
    this.#leading = new Uint32Array(params.buffer, 2 * n * U32_BYTES, n)
    this.#trailing = new Uint32Array(params.buffer, 3 * n * U32_BYTES, n)
    this.#subtreeSize = new Uint32Array(params.buffer, 4 * n * U32_BYTES, n)
    this.#parentDelta = new Uint32Array(params.buffer, 5 * n * U32_BYTES, n)
    this.#flags = new Uint32Array(params.buffer, 6 * n * U32_BYTES, n)
    this.#kindIds = params.kindIds
    this.#occIds = params.occIds
    this.#rootSlots = params.rootSlots
    this.#attrTexts = params.attrTexts && params.attrTexts.size > 0 ? params.attrTexts : null
    this.#syntheticTexts = params.syntheticTexts && params.syntheticTexts.size > 0 ? params.syntheticTexts : null
    this.#titleSubtrees = params.titleSubtrees && params.titleSubtrees.size > 0 ? params.titleSubtrees : null
    this.byteLength =
      params.buffer.byteLength +
      params.kindIds.byteLength +
      (params.occIds ? params.occIds.byteLength : 0) +
      params.rootSlots.byteLength
  }

  startDelta(slot: number): Utf16Offset { return this.#startDelta[slot] }
  width(slot: number): Utf16Length { return this.#width[slot] }
  leading(slot: number): Utf16Length { return this.#leading[slot] }
  trailing(slot: number): Utf16Length { return this.#trailing[slot] }
  subtreeSize(slot: number): number { return this.#subtreeSize[slot] }
  parentDelta(slot: number): number { return this.#parentDelta[slot] }
  flags(slot: number): number { return this.#flags[slot] }
  kindId(slot: number): number { return this.#kindIds[slot] }
  rootSlot(rootIdx: number): number { return this.#rootSlots[rootIdx] }
  attrText(slot: number): string | undefined { return this.#attrTexts?.get(slot) }
  syntheticText(slot: number): string | undefined { return this.#syntheticTexts?.get(slot) }
  titleSubtree(slot: number): VNextSyntaxSnapshot | undefined { return this.#titleSubtrees?.get(slot) }

  occurrenceId(slot: number): OccurrenceId {
    return (this.#occIds === null ? this.occMin + slot : this.#occIds[slot]) as OccurrenceId
  }

  get denseBufferBytes(): number { return this.#buffer.byteLength }
  get kindAndRootBytes(): number { return this.#kindIds.byteLength + this.#rootSlots.byteLength }
  get occArrayBytes(): number { return this.#occIds ? this.#occIds.byteLength : 0 }
  get auxAttrCount(): number { return this.#attrTexts ? this.#attrTexts.size : 0 }
  get auxSyntheticCount(): number { return this.#syntheticTexts ? this.#syntheticTexts.size : 0 }
  get auxTitleCount(): number { return this.#titleSubtrees ? this.#titleSubtrees.size : 0 }

  findSlotByOccurrenceId(occId: OccurrenceId): number {
    if (occId < this.occMin || occId > this.occMax) return -1
    if (this.#occIds === null) {
      const slot = occId - this.occMin
      return slot >= 0 && slot < this.rowCount ? slot : -1
    }
    const arr = this.#occIds
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] === occId) return i
    }
    return -1
  }

  findSlotAtLocalOffset(localOffset: Utf16Offset): number {
    if (this.rowCount === 0) return -1
    let lo = 0
    let hi = this.rootCount - 1
    let rootIdx = 0
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const slot = this.#rootSlots[mid]
      const s = this.#startDelta[slot]
      const e = s + this.#width[slot]
      if (localOffset < s) hi = mid - 1
      else if (localOffset >= e && mid < this.rootCount - 1) lo = mid + 1
      else { rootIdx = mid; break }
    }
    let cur = this.#rootSlots[rootIdx]
    while (this.#subtreeSize[cur] > 1) {
      const endRow = cur + this.#subtreeSize[cur]
      let child = cur + 1
      let found = -1
      while (child < endRow) {
        const cs = this.#startDelta[child]
        const ce = cs + this.#width[child]
        if (localOffset >= cs && localOffset < ce) { found = child; break }
        child += this.#subtreeSize[child]
      }
      if (found === -1) break
      cur = found
    }
    return cur
  }

  /** A title edit can reparse a chunk without changing any of its nodes. */
  reuseOpenerEditIds(previous: VNextSyntaxChunk, start: number, end: number): VNextSyntaxChunk {
    if (this.rowCount !== previous.rowCount) return this
    const delta = this.utf16Width - previous.utf16Width
    let inOpener = false
    for (let i = 0; i < this.rowCount; i++) {
      const from = previous.startDelta(i)
      const to = from + previous.width(i)
      const edited = from < start && end < from + previous.leading(i)
      if (edited) inOpener = true
      if (this.kindId(i) !== previous.kindId(i) ||
          this.parentDelta(i) !== previous.parentDelta(i) ||
          this.startDelta(i) !== from + (from >= end ? delta : 0) ||
          this.width(i) !== previous.width(i) + (from < start && to > end ? delta : 0) ||
          this.leading(i) !== previous.leading(i) + (edited ? delta : 0) ||
          this.trailing(i) !== previous.trailing(i)) return this
    }
    if (!inOpener) return this
    return new VNextSyntaxChunk({
      ...this,
      occMin: previous.occMin,
      occMax: previous.occMax,
      occContiguous: previous.occContiguous,
      occIds: previous.#occIds,
      buffer: this.#buffer,
      kindIds: this.#kindIds,
      rootSlots: this.#rootSlots,
      attrTexts: this.#attrTexts,
      syntheticTexts: this.#syntheticTexts,
      titleSubtrees: this.#titleSubtrees,
    })
  }

  /** Immutable CoW in-chunk text leaf patch preserving 100% of OccurrenceIds. */
  tryPatchTextLeaf(
    localStart: Utf16Offset,
    localEnd: Utf16Offset,
    delta: number,
    insertText: string,
    newSource: SourceReader,
    chunkBaseOffset: Utf16Offset,
    kinds: readonly string[],
    probeStart = localStart,
  ): VNextSyntaxChunk | null {
    if (this.rowCount === 0) return null
    if (SYNTAX_CHAR_RE.test(insertText)) return null

    const probeOff = probeStart > 0 && probeStart === this.utf16Width ? probeStart - 1 : probeStart
    const slot = this.findSlotAtLocalOffset(probeOff)
    if (slot < 0 || this.#subtreeSize[slot] !== 1) return null
    if (this.#kindIds[slot] !== VNEXT_KIND_TEXT && kinds[this.#kindIds[slot]] !== 'text') return null
    if (this.#syntheticTexts?.has(slot)) return null

    const leafStart = this.#startDelta[slot]
    const leafWidth = this.#width[slot]
    if (localStart < leafStart || localEnd > leafStart + leafWidth) return null
    if (leafWidth + delta <= 0) return null

    let cur = slot
    while (this.#parentDelta[cur] > 0) {
      cur -= this.#parentDelta[cur]
      const ckid = this.#kindIds[cur]
      if (ckid < UNSAFE_PROSE_KIND_TABLE.length ? UNSAFE_PROSE_KIND_TABLE[ckid] === 1 : UNSAFE_PROSE_ANCESTORS.has(kinds[ckid])) {
        return null
      }
    }

    const absLeafStart = chunkBaseOffset + leafStart
    const absLeafEnd = absLeafStart + leafWidth + delta
    // After a successful patch the entire leaf is known clean. A new match
    // must touch the edit or cross a deletion seam. The longest marker in
    // RISKY_LEAF_RE is "www.", so three characters on each side suffice.
    const checked = this.#checkedProseSlot === slot
    const at = chunkBaseOffset + localStart
    const from = checked ? Math.max(absLeafStart, at - 3) : absLeafStart
    const to = checked ? Math.min(absLeafEnd, at + insertText.length + 3) : absLeafEnd
    if (RISKY_LEAF_RE.test(newSource.slice(from, to))) return null

    const nextBuf = this.#buffer.slice(0)
    const n = this.rowCount
    const nextStart = new Uint32Array(nextBuf, 0 * n * U32_BYTES, n)
    const nextWidth = new Uint32Array(nextBuf, 1 * n * U32_BYTES, n)

    nextWidth[slot] += delta
    let anc = slot
    while (this.#parentDelta[anc] > 0) {
      anc -= this.#parentDelta[anc]
      nextWidth[anc] += delta
    }
    for (let j = slot + 1; j < n; j++) nextStart[j] += delta

    const patched = new VNextSyntaxChunk({
      rowCount: this.rowCount,
      rootCount: this.rootCount,
      utf16Width: this.utf16Width + delta,
      blockCount: this.blockCount,
      landmarkCount: this.landmarkCount,
      flagsMask: this.flagsMask,
      occMin: this.occMin,
      occMax: this.occMax,
      occContiguous: this.occContiguous,
      buffer: nextBuf,
      kindIds: this.#kindIds,
      occIds: this.#occIds,
      rootSlots: this.#rootSlots,
      attrTexts: this.#attrTexts,
      syntheticTexts: this.#syntheticTexts,
      titleSubtrees: this.#titleSubtrees,
    })
    patched.#checkedProseSlot = slot
    return patched
  }

  /**
   * Slice a contiguous range of top-level roots [fromRoot, toRoot) into a new immutable SyntaxChunk
   * while preserving 100% of OccurrenceIds, attrs, syntheticTexts, and titleSubtrees.
   */
  sliceRoots(fromRoot: number, toRoot: number, isBlockFn: (kindId: number) => boolean, isLandmarkFn: (kindId: number) => boolean): VNextSyntaxChunk {
    const startSlot = this.#rootSlots[fromRoot]
    const endSlot = toRoot < this.rootCount ? this.#rootSlots[toRoot] : this.rowCount
    const n = endSlot - startSlot
    const baseStart = this.#startDelta[startSlot]
    const rCount = toRoot - fromRoot

    const buffer = new ArrayBuffer(n * COLS * U32_BYTES)
    const sDelta = new Uint32Array(buffer, 0 * n * U32_BYTES, n)
    const width = new Uint32Array(buffer, 1 * n * U32_BYTES, n)
    const leading = new Uint32Array(buffer, 2 * n * U32_BYTES, n)
    const trailing = new Uint32Array(buffer, 3 * n * U32_BYTES, n)
    const subtree = new Uint32Array(buffer, 4 * n * U32_BYTES, n)
    const parent = new Uint32Array(buffer, 5 * n * U32_BYTES, n)
    const flags = new Uint32Array(buffer, 6 * n * U32_BYTES, n)
    const kindIds = new Uint16Array(n)
    const rootSlots = new Uint32Array(rCount)
    const occIdsArr = this.#occIds ? new Uint32Array(n) : null

    let attrTexts: Map<number, string> | null = null
    let syntheticTexts: Map<number, string> | null = null
    let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null

    let totalWidth = 0
    let blockCount = 0
    let landmarkCount = 0
    let flagsMask = 0
    let occMin = 0xffffffff
    let occMax = 0
    let contiguous = true

    for (let r = 0; r < rCount; r++) {
      const oldRootSlot = this.#rootSlots[fromRoot + r]
      rootSlots[r] = oldRootSlot - startSlot
      totalWidth += this.#width[oldRootSlot]
    }

    for (let i = 0; i < n; i++) {
      const old = startSlot + i
      sDelta[i] = this.#startDelta[old] - baseStart
      width[i] = this.#width[old]
      leading[i] = this.#leading[old]
      trailing[i] = this.#trailing[old]
      subtree[i] = this.#subtreeSize[old]
      parent[i] = this.#parentDelta[old]
      flags[i] = this.#flags[old]
      kindIds[i] = this.#kindIds[old]
      flagsMask |= flags[i]
      if (isBlockFn(kindIds[i])) blockCount++
      if (isLandmarkFn(kindIds[i])) landmarkCount++

      const occ = this.occurrenceId(old)
      if (occIdsArr) occIdsArr[i] = occ
      if (occ < occMin) occMin = occ
      if (occ > occMax) occMax = occ
      if (i > 0 && occ !== this.occurrenceId(old - 1) + 1) contiguous = false

      const attr = this.#attrTexts?.get(old)
      if (attr !== undefined) (attrTexts ??= new Map()).set(i, attr)
      const syn = this.#syntheticTexts?.get(old)
      if (syn !== undefined) (syntheticTexts ??= new Map()).set(i, syn)
      const title = this.#titleSubtrees?.get(old)
      if (title !== undefined) (titleSubtrees ??= new Map()).set(i, title)
    }

    return new VNextSyntaxChunk({
      rowCount: n,
      rootCount: rCount,
      utf16Width: totalWidth,
      blockCount,
      landmarkCount,
      flagsMask,
      occMin: (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId,
      occMax: occMax as OccurrenceId,
      occContiguous: contiguous,
      buffer,
      kindIds,
      occIds: contiguous ? null : occIdsArr,
      rootSlots,
      attrTexts,
      syntheticTexts,
      titleSubtrees,
    })
  }

  /** Split a multi-root SyntaxChunk into two halves preserving 100% of OccurrenceIds. */
  split(isBlockFn: (kindId: number) => boolean, isLandmarkFn: (kindId: number) => boolean): [VNextSyntaxChunk, VNextSyntaxChunk] | null {
    if (this.rootCount < 2) return null
    const mid = this.rootCount >>> 1
    return [
      this.sliceRoots(0, mid, isBlockFn, isLandmarkFn),
      this.sliceRoots(mid, this.rootCount, isBlockFn, isLandmarkFn),
    ]
  }

  /**
   * Merge two adjacent SyntaxChunks into one immutable chunk preserving 100% of OccurrenceIds
   * (uses explicit occIds Uint32Array whenever the merged ranges are non-contiguous).
   */
  static merge(left: VNextSyntaxChunk, right: VNextSyntaxChunk): VNextSyntaxChunk {
    const nL = left.rowCount
    const nR = right.rowCount
    const n = nL + nR
    const rCount = left.rootCount + right.rootCount

    const buffer = new ArrayBuffer(n * COLS * U32_BYTES)
    const sDelta = new Uint32Array(buffer, 0 * n * U32_BYTES, n)
    const width = new Uint32Array(buffer, 1 * n * U32_BYTES, n)
    const leading = new Uint32Array(buffer, 2 * n * U32_BYTES, n)
    const trailing = new Uint32Array(buffer, 3 * n * U32_BYTES, n)
    const subtree = new Uint32Array(buffer, 4 * n * U32_BYTES, n)
    const parent = new Uint32Array(buffer, 5 * n * U32_BYTES, n)
    const flags = new Uint32Array(buffer, 6 * n * U32_BYTES, n)
    const kindIds = new Uint16Array(n)
    const rootSlots = new Uint32Array(rCount)

    const contiguous = left.occContiguous && right.occContiguous && (nL === 0 || nR === 0 || right.occMin === left.occMax + 1)
    const occIds = contiguous ? null : new Uint32Array(n)

    let attrTexts: Map<number, string> | null = null
    let syntheticTexts: Map<number, string> | null = null
    let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null

    for (let r = 0; r < left.rootCount; r++) rootSlots[r] = left.rootSlot(r)
    for (let r = 0; r < right.rootCount; r++) rootSlots[left.rootCount + r] = nL + right.rootSlot(r)

    for (let i = 0; i < nL; i++) {
      sDelta[i] = left.startDelta(i)
      width[i] = left.width(i)
      leading[i] = left.leading(i)
      trailing[i] = left.trailing(i)
      subtree[i] = left.subtreeSize(i)
      parent[i] = left.parentDelta(i)
      flags[i] = left.flags(i)
      kindIds[i] = left.kindId(i)
      if (occIds) occIds[i] = left.occurrenceId(i)
      const a = left.attrText(i); if (a !== undefined) (attrTexts ??= new Map()).set(i, a)
      const s = left.syntheticText(i); if (s !== undefined) (syntheticTexts ??= new Map()).set(i, s)
      const t = left.titleSubtree(i); if (t !== undefined) (titleSubtrees ??= new Map()).set(i, t)
    }

    const rightBase = left.utf16Width
    for (let i = 0; i < nR; i++) {
      const dst = nL + i
      sDelta[dst] = rightBase + right.startDelta(i)
      width[dst] = right.width(i)
      leading[dst] = right.leading(i)
      trailing[dst] = right.trailing(i)
      subtree[dst] = right.subtreeSize(i)
      parent[dst] = right.parentDelta(i)
      flags[dst] = right.flags(i)
      kindIds[dst] = right.kindId(i)
      if (occIds) occIds[dst] = right.occurrenceId(i)
      const a = right.attrText(i); if (a !== undefined) (attrTexts ??= new Map()).set(dst, a)
      const s = right.syntheticText(i); if (s !== undefined) (syntheticTexts ??= new Map()).set(dst, s)
      const t = right.titleSubtree(i); if (t !== undefined) (titleSubtrees ??= new Map()).set(dst, t)
    }

    return new VNextSyntaxChunk({
      rowCount: n,
      rootCount: rCount,
      utf16Width: left.utf16Width + right.utf16Width,
      blockCount: left.blockCount + right.blockCount,
      landmarkCount: left.landmarkCount + right.landmarkCount,
      flagsMask: left.flagsMask | right.flagsMask,
      occMin: Math.min(left.occMin, right.occMin) as OccurrenceId,
      occMax: Math.max(left.occMax, right.occMax) as OccurrenceId,
      occContiguous: contiguous,
      buffer,
      kindIds,
      occIds,
      rootSlots,
      attrTexts,
      syntheticTexts,
      titleSubtrees,
    })
  }

  cloneBuffer(): ArrayBuffer {
    return this.#buffer.slice(0)
  }

  checksum(): number {
    const bytes = new Uint8Array(this.#buffer)
    let h = 0x811c9dc5
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i]
      h = Math.imul(h, 0x01000193)
    }
    return h >>> 0
  }
}

export class VNextChildBranch implements ChildBranchView {
  readonly kind = 'branch' as const
  readonly chunkId: ChunkId
  readonly height: number
  readonly children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[]
  readonly utf16Width: Utf16Length
  readonly nodeCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occDisjoint: boolean
  readonly chunkCount: number

  constructor(height: number, children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[]) {
    this.chunkId = chunkIdAllocator.allocate()
    this.height = height
    this.children = children
    let utf16Width = 0
    let nodeCount = 0
    let blockCount = 0
    let landmarkCount = 0
    let flagsMask = 0
    let occMin = 0xffffffff
    let occMax = 0
    let occDisjoint = true
    let prevMax = -1
    let chunkCount = 0

    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      utf16Width += c.utf16Width
      nodeCount += c.kind === 'chunk' ? c.rowCount : c.nodeCount
      blockCount += c.blockCount
      landmarkCount += c.landmarkCount
      flagsMask |= c.flagsMask
      if (c.occMin < occMin) occMin = c.occMin
      if (c.occMax > occMax) occMax = c.occMax
      if (c.kind !== 'chunk' && !c.occDisjoint) occDisjoint = false
      if (c.occMin <= prevMax) occDisjoint = false
      if (c.occMax > prevMax) prevMax = c.occMax
      chunkCount += c.kind === 'chunk' ? 1 : c.chunkCount
    }

    this.utf16Width = utf16Width
    this.nodeCount = nodeCount
    this.blockCount = blockCount
    this.landmarkCount = landmarkCount
    this.flagsMask = flagsMask
    this.occMin = (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId
    this.occMax = occMax as OccurrenceId
    this.occDisjoint = occDisjoint
    this.chunkCount = chunkCount
  }
}

export class VNextContainerNode implements ContainerNodeView {
  readonly kind = 'container' as const
  readonly chunkId: ChunkId
  readonly occurrenceId: OccurrenceId
  readonly kindId: number
  readonly leading: Utf16Length
  readonly trailing: Utf16Length
  readonly selfFlags: number
  readonly attrText: string | undefined
  readonly syntheticText: string | undefined
  readonly titleSubtree: VNextSyntaxSnapshot | undefined
  readonly body: VNextChildBranch
  readonly utf16Width: Utf16Length
  readonly nodeCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occDisjoint: boolean
  readonly chunkCount: number

  constructor(params: {
    occurrenceId: OccurrenceId
    kindId: number
    leading: Utf16Length
    trailing: Utf16Length
    selfFlags: number
    isBlock: boolean
    isLandmark: boolean
    attrText?: string
    syntheticText?: string
    titleSubtree?: VNextSyntaxSnapshot
    body: VNextChildBranch
  }) {
    this.chunkId = chunkIdAllocator.allocate()
    this.occurrenceId = params.occurrenceId
    this.kindId = params.kindId
    this.leading = params.leading
    this.trailing = params.trailing
    this.selfFlags = params.selfFlags
    this.attrText = params.attrText
    this.syntheticText = params.syntheticText
    this.titleSubtree = params.titleSubtree
    this.body = params.body
    this.utf16Width = params.leading + params.body.utf16Width + params.trailing
    this.nodeCount = 1 + params.body.nodeCount
    this.blockCount = (params.isBlock ? 1 : 0) + params.body.blockCount
    this.landmarkCount = (params.isLandmark ? 1 : 0) + params.body.landmarkCount
    this.flagsMask = params.selfFlags | params.body.flagsMask
    this.occMin = Math.min(params.occurrenceId, params.body.nodeCount > 0 ? params.body.occMin : params.occurrenceId) as OccurrenceId
    this.occMax = Math.max(params.occurrenceId, params.body.occMax) as OccurrenceId
    this.occDisjoint = params.body.occDisjoint && (params.body.nodeCount === 0 || params.occurrenceId < params.body.occMin)
    this.chunkCount = params.body.chunkCount
  }
}

export function buildVNextBranchTree(
  items: readonly (VNextSyntaxChunk | VNextContainerNode)[],
  branchFactor: number,
  metrics?: { branchesCreated: number },
): VNextChildBranch {
  if (items.length === 0) {
    if (metrics) metrics.branchesCreated++
    return new VNextChildBranch(0, [])
  }
  let level: (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = [...items]
  let height = 0
  while (level.length > branchFactor || height === 0) {
    const next: VNextChildBranch[] = []
    for (let i = 0; i < level.length; i += branchFactor) {
      next.push(new VNextChildBranch(height, level.slice(i, Math.min(i + branchFactor, level.length))))
      if (metrics) metrics.branchesCreated++
    }
    if (next.length === 1) return next[0]
    level = next
    height++
  }
  if (metrics) metrics.branchesCreated++
  return new VNextChildBranch(height, level)
}

/**
 * Identity-preserving transition: Promote a single-root SyntaxChunk into a ContainerNode
 * (e.g. when a box grows beyond chunkCapacity). Preserves 100% of OccurrenceIds!
 */
export function promoteChunkToContainer(
  chunk: VNextSyntaxChunk,
  branchFactor: number,
  isBlockFn: (kindId: number) => boolean,
  isLandmarkFn: (kindId: number) => boolean,
): VNextContainerNode | null {
  if (chunk.rootCount !== 1 || chunk.rowCount < 2) return null
  const rootSlot = chunk.rootSlot(0)
  const rootEnd = rootSlot + chunk.subtreeSize(rootSlot)
  const childCount = rootEnd - (rootSlot + 1)
  if (childCount <= 0) return null

  // Collect direct child slots of rootSlot
  const childRootSlots: number[] = []
  let c = rootSlot + 1
  while (c < rootEnd) {
    childRootSlots.push(c)
    c += chunk.subtreeSize(c)
  }

  // Pack children into a SyntaxChunk (preserving exact OccurrenceIds and attrs!)
  const n = childCount
  const baseStart = chunk.startDelta(rootSlot) + chunk.leading(rootSlot)
  const buffer = new ArrayBuffer(n * COLS * U32_BYTES)
  const sDelta = new Uint32Array(buffer, 0 * n * U32_BYTES, n)
  const width = new Uint32Array(buffer, 1 * n * U32_BYTES, n)
  const leading = new Uint32Array(buffer, 2 * n * U32_BYTES, n)
  const trailing = new Uint32Array(buffer, 3 * n * U32_BYTES, n)
  const subtree = new Uint32Array(buffer, 4 * n * U32_BYTES, n)
  const parent = new Uint32Array(buffer, 5 * n * U32_BYTES, n)
  const flags = new Uint32Array(buffer, 6 * n * U32_BYTES, n)
  const kindIds = new Uint16Array(n)
  const rootSlots = new Uint32Array(childRootSlots.length)
  const occIds = new Uint32Array(n)

  let attrTexts: Map<number, string> | null = null
  let syntheticTexts: Map<number, string> | null = null
  let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null
  let bodyWidth = 0
  let blocks = 0
  let landmarks = 0
  let flagsMask = 0
  let occMin = 0xffffffff
  let occMax = 0
  let contiguous = true

  for (let r = 0; r < childRootSlots.length; r++) {
    rootSlots[r] = childRootSlots[r] - (rootSlot + 1)
    bodyWidth += chunk.width(childRootSlots[r])
  }

  for (let i = 0; i < n; i++) {
    const old = rootSlot + 1 + i
    sDelta[i] = chunk.startDelta(old) - baseStart
    width[i] = chunk.width(old)
    leading[i] = chunk.leading(old)
    trailing[i] = chunk.trailing(old)
    subtree[i] = chunk.subtreeSize(old)
    // Direct children of promoted root become roots of the child chunk (parentDelta = 0)
    const oldParent = old - chunk.parentDelta(old)
    parent[i] = oldParent === rootSlot ? 0 : chunk.parentDelta(old)
    flags[i] = chunk.flags(old)
    kindIds[i] = chunk.kindId(old)
    flagsMask |= flags[i]
    if (isBlockFn(kindIds[i])) blocks++
    if (isLandmarkFn(kindIds[i])) landmarks++

    const occ = chunk.occurrenceId(old)
    occIds[i] = occ
    if (occ < occMin) occMin = occ
    if (occ > occMax) occMax = occ
    if (i > 0 && occ !== occIds[i - 1] + 1) contiguous = false

    const a = chunk.attrText(old); if (a !== undefined) (attrTexts ??= new Map()).set(i, a)
    const s = chunk.syntheticText(old); if (s !== undefined) (syntheticTexts ??= new Map()).set(i, s)
    const t = chunk.titleSubtree(old); if (t !== undefined) (titleSubtrees ??= new Map()).set(i, t)
  }

  const bodyChunk = new VNextSyntaxChunk({
    rowCount: n,
    rootCount: childRootSlots.length,
    utf16Width: bodyWidth,
    blockCount: blocks,
    landmarkCount: landmarks,
    flagsMask,
    occMin: (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId,
    occMax: occMax as OccurrenceId,
    occContiguous: contiguous,
    buffer,
    kindIds,
    occIds: contiguous ? null : occIds,
    rootSlots,
    attrTexts,
    syntheticTexts,
    titleSubtrees,
  })

  return new VNextContainerNode({
    occurrenceId: chunk.occurrenceId(rootSlot),
    kindId: chunk.kindId(rootSlot),
    leading: chunk.leading(rootSlot),
    trailing: chunk.trailing(rootSlot),
    selfFlags: chunk.flags(rootSlot),
    isBlock: isBlockFn(chunk.kindId(rootSlot)),
    isLandmark: isLandmarkFn(chunk.kindId(rootSlot)),
    attrText: chunk.attrText(rootSlot),
    syntheticText: chunk.syntheticText(rootSlot),
    titleSubtree: chunk.titleSubtree(rootSlot),
    body: buildVNextBranchTree([bodyChunk], branchFactor),
  })
}

/**
 * Identity-preserving transition: Demote a small ContainerNode (<= maxChunkSize nodes)
 * back into a single SyntaxChunk, preserving 100% of OccurrenceIds, attrs, and titles!
 */
export function demoteContainerToChunk(
  container: VNextContainerNode,
  maxChunkSize: number,
  isBlockFn: (kindId: number) => boolean,
  isLandmarkFn: (kindId: number) => boolean,
): VNextSyntaxChunk | null {
  if (container.nodeCount > maxChunkSize) return null
  const n = container.nodeCount
  const buffer = new ArrayBuffer(n * COLS * U32_BYTES)
  const sDelta = new Uint32Array(buffer, 0 * n * U32_BYTES, n)
  const width = new Uint32Array(buffer, 1 * n * U32_BYTES, n)
  const leading = new Uint32Array(buffer, 2 * n * U32_BYTES, n)
  const trailing = new Uint32Array(buffer, 3 * n * U32_BYTES, n)
  const subtree = new Uint32Array(buffer, 4 * n * U32_BYTES, n)
  const parent = new Uint32Array(buffer, 5 * n * U32_BYTES, n)
  const flags = new Uint32Array(buffer, 6 * n * U32_BYTES, n)
  const kindIds = new Uint16Array(n)
  const rootSlots = new Uint32Array([0])
  const occIds = new Uint32Array(n)

  let attrTexts: Map<number, string> | null = null
  let syntheticTexts: Map<number, string> | null = null
  let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null
  let cursor = 0
  let blocks = 0
  let landmarks = 0
  let flagsMask = 0
  let occMin = 0xffffffff
  let occMax = 0
  let contiguous = true

  const emitContainer = (node: VNextContainerNode, parentSlot: number, relOff: number) => {
    const slot = cursor++
    sDelta[slot] = relOff
    width[slot] = node.utf16Width
    leading[slot] = node.leading
    trailing[slot] = node.trailing
    subtree[slot] = node.nodeCount
    parent[slot] = parentSlot < 0 ? 0 : slot - parentSlot
    flags[slot] = node.selfFlags
    kindIds[slot] = node.kindId
    occIds[slot] = node.occurrenceId
    flagsMask |= node.selfFlags
    if (isBlockFn(node.kindId)) blocks++
    if (isLandmarkFn(node.kindId)) landmarks++
    if (node.occurrenceId < occMin) occMin = node.occurrenceId
    if (node.occurrenceId > occMax) occMax = node.occurrenceId
    if (slot > 0 && occIds[slot] !== occIds[slot - 1] + 1) contiguous = false
    if (node.attrText !== undefined) (attrTexts ??= new Map()).set(slot, node.attrText)
    if (node.syntheticText !== undefined) (syntheticTexts ??= new Map()).set(slot, node.syntheticText)
    if (node.titleSubtree !== undefined) (titleSubtrees ??= new Map()).set(slot, node.titleSubtree)
    emitBranch(node.body, slot, relOff + node.leading)
  }

  const emitChunk = (ch: VNextSyntaxChunk, parentSlot: number, relOff: number) => {
    const base = cursor
    for (let i = 0; i < ch.rowCount; i++) {
      const slot = cursor++
      sDelta[slot] = relOff + ch.startDelta(i)
      width[slot] = ch.width(i)
      leading[slot] = ch.leading(i)
      trailing[slot] = ch.trailing(i)
      subtree[slot] = ch.subtreeSize(i)
      const pd = ch.parentDelta(i)
      parent[slot] = pd === 0 ? slot - parentSlot : pd
      flags[slot] = ch.flags(i)
      kindIds[slot] = ch.kindId(i)
      const occ = ch.occurrenceId(i)
      occIds[slot] = occ
      flagsMask |= flags[slot]
      if (isBlockFn(kindIds[slot])) blocks++
      if (isLandmarkFn(kindIds[slot])) landmarks++
      if (occ < occMin) occMin = occ
      if (occ > occMax) occMax = occ
      if (slot > 0 && occIds[slot] !== occIds[slot - 1] + 1) contiguous = false
      const a = ch.attrText(i); if (a !== undefined) (attrTexts ??= new Map()).set(slot, a)
      const s = ch.syntheticText(i); if (s !== undefined) (syntheticTexts ??= new Map()).set(slot, s)
      const t = ch.titleSubtree(i); if (t !== undefined) (titleSubtrees ??= new Map()).set(slot, t)
    }
    void base
  }

  const emitBranch = (b: VNextChildBranch, parentSlot: number, relOff: number) => {
    let off = relOff
    for (let i = 0; i < b.children.length; i++) {
      const c = b.children[i]
      if (c.kind === 'branch') emitBranch(c, parentSlot, off)
      else if (c.kind === 'container') emitContainer(c, parentSlot, off)
      else emitChunk(c, parentSlot, off)
      off += c.utf16Width
    }
  }

  emitContainer(container, -1, 0)

  return new VNextSyntaxChunk({
    rowCount: n,
    rootCount: 1,
    utf16Width: container.utf16Width,
    blockCount: blocks,
    landmarkCount: landmarks,
    flagsMask,
    occMin: (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId,
    occMax: occMax as OccurrenceId,
    occContiguous: contiguous,
    buffer,
    kindIds,
    occIds: contiguous ? null : occIds,
    rootSlots,
    attrTexts,
    syntheticTexts,
    titleSubtrees,
  })
}

export class VNextSyntaxSnapshot implements ISyntaxSnapshot {
  readonly revisionId: RevisionId
  readonly root: VNextContainerNode
  readonly kinds: readonly string[]
  readonly config: VNextLayoutConfig
  readonly nextOccurrenceId: OccurrenceId

  constructor(params: {
    revisionId: RevisionId
    root: VNextContainerNode
    kinds: readonly string[]
    config: VNextLayoutConfig
    nextOccurrenceId: OccurrenceId
  }) {
    this.revisionId = params.revisionId
    this.root = params.root
    this.kinds = params.kinds
    this.config = params.config
    this.nextOccurrenceId = params.nextOccurrenceId
  }

  get utf16Width(): Utf16Length { return this.root.utf16Width }
  get nodeCount(): number { return this.root.nodeCount }
  get chunkCount(): number { return this.root.chunkCount }

  checksumAllChunks(): number {
    let h = 0x811c9dc5
    const visit = (item: SyntaxTreeItem) => {
      if (item.kind === 'chunk') {
        h ^= item.checksum()
        h = Math.imul(h, 0x01000193)
      } else if (item.kind === 'container') {
        visit(item.body)
      } else {
        for (let i = 0; i < item.children.length; i++) visit(item.children[i])
      }
    }
    visit(this.root)
    return h >>> 0
  }

  /** Honest storage breakdown: dense TypedArrays vs auxiliary sparse maps & B-Tree overhead. */
  measureStorageBreakdown(): ChunkStorageBreakdown {
    let denseBufferBytes = 0
    let kindAndRootBytes = 0
    let occArrayBytes = 0
    let auxAttrEntries = 0
    let auxSyntheticEntries = 0
    let auxTitleEntries = 0
    let chunkCount = 0
    let branchCount = 0
    let containerCount = 0

    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch) => {
      if (item.kind === 'chunk') {
        chunkCount++
        denseBufferBytes += item.denseBufferBytes
        kindAndRootBytes += item.kindAndRootBytes
        occArrayBytes += item.occArrayBytes
        auxAttrEntries += item.auxAttrCount
        auxSyntheticEntries += item.auxSyntheticCount
        auxTitleEntries += item.auxTitleCount
      } else if (item.kind === 'container') {
        containerCount++
        if (item.attrText !== undefined) auxAttrEntries++
        if (item.syntheticText !== undefined) auxSyntheticEntries++
        if (item.titleSubtree !== undefined) auxTitleEntries++
        visit(item.body)
      } else {
        branchCount++
        for (let i = 0; i < item.children.length; i++) visit(item.children[i])
      }
    }
    visit(this.root)

    const totalNodes = this.nodeCount
    const totalDense = denseBufferBytes + kindAndRootBytes + occArrayBytes
    return {
      denseBufferBytes,
      kindAndRootBytes,
      occArrayBytes,
      auxAttrEntries,
      auxSyntheticEntries,
      auxTitleEntries,
      chunkCount,
      branchCount,
      containerCount,
      totalNodes,
      bytesPerNodeDense: totalNodes > 0 ? +(totalDense / totalNodes).toFixed(2) : 0,
    }
  }
}
