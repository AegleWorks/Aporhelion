/**
 * Quasar vNext — Experimental Isolated Prototype: Chunked Columnar B-Tree
 *
 * Pure TypeScript prototype implementing v2.1 design:
 *  - Encapsulated private #buffer ArrayBuffer per SyntaxChunk (no raw TypedArray leak)
 *  - Strict boundary invariant: parentDelta and subtreeSize NEVER cross SyntaxChunk boundaries
 *  - Persistent B-Tree (ChildBranch + ContainerNode) with monoidal summaries
 *  - Tripartite identity: OccurrenceId (logical), ChunkId (storage), CursorPath (ephemeral)
 *  - Direct parser integration via Quasar's real createBBCodeScanner + parseTokensWithOutput
 *  - Two competing OccurrenceId lookup strategies (+ naive lazy baseline) with maintenance metrics
 */

import { createBBCodeScanner } from '../../Lexer/BBCodeLexer'
import { parseTokensWithOutput, type ParserOutput, type ParseOptions } from '../../BBCode/Parser'
import { type SourceReader } from '../../Source/EditedText'
import { isCountedBlockKind } from '../../Syntax/blockKinds'
import {
  computeStructuralSelfFlags,
  defaultSelfExportFlags,
  GREEN_EXPORT_FLAGS_MASK,
  GREEN_FLAG_HAS_CROSSING,
  isLandmarkKind,
} from '../../Syntax/GreenNode'

export interface TreeLayoutConfig {
  /** Max nodes per SyntaxChunk (C). Tunable hypothesis (e.g. 64, 128, 256, 512). */
  readonly chunkCapacity: number
  /** Max children per ChildBranch (B). Tunable hypothesis (e.g. 8, 16, 32, 64). */
  readonly branchFactor: number
}

export const DEFAULT_LAYOUT_CONFIG: TreeLayoutConfig = {
  chunkCapacity: 128,
  branchFactor: 16,
}

const SYNTAX_CHAR_RE = /[\[\]\r\n@\\<>]/
const RISKY_LEAF_RE = /:\/\/|www\.|@|\[|\]/i
const UNSAFE_PROSE_ANCESTORS: ReadonlySet<string> = new Set([
  'image', 'audio', 'video', 'profile', 'imagemap',
  'code', 'youtube', 'box_title', 'autolink', 'flag', 'osu_icon',
  'divider', 'composition', 'pane', 'error', 'discarded_tag',
  'url', 'email',
])

export type OccurrenceId = number
export type ChunkId = number

let nextChunkId = 1

const COLS = 7 // startDelta, utf16Width, leading, trailing, subtreeSize, parentDelta, flags
const U32_BYTES = Uint32Array.BYTES_PER_ELEMENT

/**
 * Immutable columnar leaf chunk (<= C nodes).
 * All parentDelta and subtreeSize values are strictly local to this chunk.
 */
export class SyntaxChunk {
  readonly kind = 'chunk' as const
  readonly chunkId: ChunkId
  readonly rowCount: number
  readonly rootCount: number
  readonly utf16Width: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occContiguous: boolean
  readonly byteLength: number

  readonly #buffer: ArrayBuffer
  readonly #startDelta: Uint32Array
  readonly #width: Uint32Array
  readonly #leading: Uint32Array
  readonly #trailing: Uint32Array
  readonly #subtreeSize: Uint32Array
  readonly #parentDelta: Uint32Array
  readonly #flags: Uint32Array
  readonly #kindIds: Uint16Array
  readonly #occIds: Uint32Array | null // null when contiguous [occMin .. occMin + rowCount - 1]
  readonly #rootSlots: Uint32Array
  readonly #syntheticTexts: ReadonlyMap<number, string> | null

  constructor(params: {
    rowCount: number
    rootCount: number
    utf16Width: number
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
    syntheticTexts: ReadonlyMap<number, string> | null
  }) {
    this.chunkId = nextChunkId++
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
    this.#syntheticTexts = params.syntheticTexts
    this.byteLength =
      params.buffer.byteLength +
      params.kindIds.byteLength +
      (params.occIds ? params.occIds.byteLength : 0) +
      params.rootSlots.byteLength
  }

  startDelta(slot: number): number { return this.#startDelta[slot] }
  width(slot: number): number { return this.#width[slot] }
  leading(slot: number): number { return this.#leading[slot] }
  trailing(slot: number): number { return this.#trailing[slot] }
  subtreeSize(slot: number): number { return this.#subtreeSize[slot] }
  parentDelta(slot: number): number { return this.#parentDelta[slot] }
  flags(slot: number): number { return this.#flags[slot] }
  kindId(slot: number): number { return this.#kindIds[slot] }
  rootSlot(rootIdx: number): number { return this.#rootSlots[rootIdx] }
  syntheticText(slot: number): string | undefined { return this.#syntheticTexts?.get(slot) }

  occurrenceId(slot: number): OccurrenceId {
    return this.#occIds === null ? this.occMin + slot : this.#occIds[slot]
  }

  /** O(1) if contiguous, O(rowCount) if non-contiguous (bounded by C <= 256). */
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

  /** Binary search among chunk roots + descent within chunk (O(log rootCount + depth_in_chunk)). */
  findSlotAtLocalOffset(localOffset: number): number {
    if (this.rowCount === 0) return -1
    // Binary search rootSlots
    let lo = 0
    let hi = this.rootCount - 1
    let rootIdx = 0
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const slot = this.#rootSlots[mid]
      const s = this.#startDelta[slot]
      const e = s + this.#width[slot]
      if (localOffset < s) {
        hi = mid - 1
      } else if (localOffset >= e && mid < this.rootCount - 1) {
        lo = mid + 1
      } else {
        rootIdx = mid
        break
      }
    }
    let cur = this.#rootSlots[rootIdx]
    // Descend into deepest child covering localOffset
    while (this.#subtreeSize[cur] > 1) {
      const endRow = cur + this.#subtreeSize[cur]
      let child = cur + 1
      let found = -1
      while (child < endRow) {
        const cs = this.#startDelta[child]
        const ce = cs + this.#width[child]
        if (localOffset >= cs && localOffset < ce) {
          found = child
          break
        }
        child += this.#subtreeSize[child]
      }
      if (found === -1) break
      cur = found
    }
    return cur
  }

  /** Direct serialization without JSON re-encoding. */
  cloneBuffer(): ArrayBuffer {
    return this.#buffer.slice(0)
  }

  /** FNV-1a checksum over private #buffer bytes for immutability verification tests. */
  checksum(): number {
    const bytes = new Uint8Array(this.#buffer)
    let h = 0x811c9dc5
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i]
      h = Math.imul(h, 0x01000193)
    }
    return h >>> 0
  }

  /**
   * Immutable CoW in-chunk text-leaf fast-path.
   * Returns a new SyntaxChunk with updated local widths/startDeltas and 100% preserved
   * OccurrenceIds if the edit is strictly interior to a safe text leaf; otherwise returns null
   * so the caller falls through to the standard chunk re-parse path (zero duplicated semantics).
   */
  tryPatchTextLeaf(
    localStart: number,
    localEnd: number,
    delta: number,
    insertText: string,
    newSource: SourceReader,
    chunkBaseOffset: number,
    kinds: readonly string[],
  ): SyntaxChunk | null {
    if (this.rowCount === 0) return null
    if (SYNTAX_CHAR_RE.test(insertText)) return null

    const probeOff = localStart > 0 && localStart === this.utf16Width ? localStart - 1 : localStart
    const slot = this.findSlotAtLocalOffset(probeOff)
    if (slot < 0) return null
    if (this.#subtreeSize[slot] !== 1) return null
    if (kinds[this.#kindIds[slot]] !== 'text') return null

    const leafStart = this.#startDelta[slot]
    const leafWidth = this.#width[slot]
    const leafEnd = leafStart + leafWidth
    // Must stay strictly within this single text leaf and not delete it to empty
    if (localStart < leafStart || localEnd > leafEnd) return null
    if (leafWidth + delta <= 0) return null

    // Check ancestors inside this chunk for unsafe prose containers
    let cur = slot
    while (this.#parentDelta[cur] > 0) {
      cur -= this.#parentDelta[cur]
      if (UNSAFE_PROSE_ANCESTORS.has(kinds[this.#kindIds[cur]])) return null
    }

    // Verify the edited leaf text cannot form autolinks/emails/tags
    const absLeafStart = chunkBaseOffset + leafStart
    const newLeafText = newSource.slice(absLeafStart, absLeafStart + leafWidth + delta)
    if (RISKY_LEAF_RE.test(newLeafText)) return null

    // CoW clone ONLY this chunk's private ArrayBuffer (original chunk untouched!)
    const nextBuf = this.#buffer.slice(0)
    const n = this.rowCount
    const nextStart = new Uint32Array(nextBuf, 0 * n * U32_BYTES, n)
    const nextWidth = new Uint32Array(nextBuf, 1 * n * U32_BYTES, n)

    // Update leaf width and all in-chunk ancestors' width
    nextWidth[slot] += delta
    let anc = slot
    while (this.#parentDelta[anc] > 0) {
      anc -= this.#parentDelta[anc]
      nextWidth[anc] += delta
    }
    // Every row after `slot` in preorder is strictly to the right of this leaf
    for (let j = slot + 1; j < n; j++) {
      nextStart[j] += delta
    }

    return new SyntaxChunk({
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
      kindIds: this.#kindIds, // immutable, shared zero-copy
      occIds: this.#occIds,   // immutable, 100% OccurrenceId preserved
      rootSlots: this.#rootSlots, // immutable, shared zero-copy
      syntheticTexts: this.#syntheticTexts,
    })
  }
}

export type TreeItem = SyntaxChunk | ContainerNode | ChildBranch

export interface MonoidSummary {
  readonly utf16Width: number
  readonly nodeCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occDisjoint: boolean
  readonly chunkCount: number
}

export class ChildBranch implements MonoidSummary {
  readonly kind = 'branch' as const
  readonly chunkId: ChunkId
  readonly height: number
  readonly children: readonly (SyntaxChunk | ContainerNode | ChildBranch)[]
  readonly utf16Width: number
  readonly nodeCount: number
  readonly blockCount: number
  readonly landmarkCount: number
  readonly flagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occDisjoint: boolean
  readonly chunkCount: number

  constructor(height: number, children: readonly (SyntaxChunk | ContainerNode | ChildBranch)[]) {
    this.chunkId = nextChunkId++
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
      if (c.kind === 'branch' && !c.occDisjoint) occDisjoint = false
      if (c.kind === 'container' && !c.occDisjoint) occDisjoint = false
      if (c.occMin <= prevMax) occDisjoint = false
      if (c.occMax > prevMax) prevMax = c.occMax
      chunkCount += c.kind === 'chunk' ? 1 : c.chunkCount
    }
    this.utf16Width = utf16Width
    this.nodeCount = nodeCount
    this.blockCount = blockCount
    this.landmarkCount = landmarkCount
    this.flagsMask = flagsMask
    this.occMin = occMin === 0xffffffff ? 0 : occMin
    this.occMax = occMax
    this.occDisjoint = occDisjoint
    this.chunkCount = chunkCount
  }
}

export class ContainerNode implements MonoidSummary {
  readonly kind = 'container' as const
  readonly chunkId: ChunkId
  readonly occurrenceId: OccurrenceId
  readonly kindId: number
  readonly leading: number
  readonly trailing: number
  readonly selfFlags: number
  readonly body: ChildBranch
  readonly utf16Width: number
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
    leading: number
    trailing: number
    selfFlags: number
    isBlock: boolean
    isLandmark: boolean
    body: ChildBranch
  }) {
    this.chunkId = nextChunkId++
    this.occurrenceId = params.occurrenceId
    this.kindId = params.kindId
    this.leading = params.leading
    this.trailing = params.trailing
    this.selfFlags = params.selfFlags
    this.body = params.body
    this.utf16Width = params.leading + params.body.utf16Width + params.trailing
    this.nodeCount = 1 + params.body.nodeCount
    this.blockCount = (params.isBlock ? 1 : 0) + params.body.blockCount
    this.landmarkCount = (params.isLandmark ? 1 : 0) + params.body.landmarkCount
    this.flagsMask = params.selfFlags | params.body.flagsMask
    this.occMin = Math.min(params.occurrenceId, params.body.occMin || params.occurrenceId)
    this.occMax = Math.max(params.occurrenceId, params.body.occMax)
    this.occDisjoint = params.body.occDisjoint && (params.body.nodeCount === 0 || params.occurrenceId < params.body.occMin)
    this.chunkCount = params.body.chunkCount
  }
}

export interface CursorPath {
  readonly snapshot: SyntaxSnapshot
  readonly target: SyntaxChunk | ContainerNode
  readonly slot: number // -1 if target is a ContainerNode itself
  readonly utf16Start: number
  readonly utf16End: number
  readonly occurrenceId: OccurrenceId
  readonly kindName: string
  readonly depth: number
}

export interface WriteMetrics {
  readonly chunksCreated: number
  readonly branchesCreated: number
  readonly containersCreated: number
  readonly bytesAllocated: number
  readonly nodesReparsed: number
  readonly fastPathUsed?: boolean
}

export class SyntaxSnapshot {
  readonly revisionId: number
  readonly root: ContainerNode
  readonly kinds: readonly string[]
  readonly nextOccurrenceId: OccurrenceId
  readonly config: TreeLayoutConfig
  /** Sparse persistent map of chunks containing moved/non-monotonic OccurrenceIds (Strategy 1). */
  readonly movedOccChunks: ReadonlyMap<OccurrenceId, ChunkId>

  constructor(params: {
    revisionId: number
    root: ContainerNode
    kinds: readonly string[]
    nextOccurrenceId: OccurrenceId
    config: TreeLayoutConfig
    movedOccChunks?: ReadonlyMap<OccurrenceId, ChunkId>
  }) {
    this.revisionId = params.revisionId
    this.root = params.root
    this.kinds = params.kinds
    this.nextOccurrenceId = params.nextOccurrenceId
    this.config = params.config
    this.movedOccChunks = params.movedOccChunks ?? EMPTY_MOVED_MAP
  }

  get utf16Width(): number { return this.root.utf16Width }
  get nodeCount(): number { return this.root.nodeCount }
  get chunkCount(): number { return this.root.chunkCount }

  /** Compute combined FNV-1a checksum of all chunks in this snapshot (for immutability tests). */
  checksumAllChunks(): number {
    let h = 0x811c9dc5
    const visit = (item: TreeItem) => {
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

  /** Total TypedArray bytes held by all SyntaxChunks in this snapshot. */
  totalChunkBytes(): number {
    let bytes = 0
    const visit = (item: TreeItem) => {
      if (item.kind === 'chunk') bytes += item.byteLength
      else if (item.kind === 'container') visit(item.body)
      else for (let i = 0; i < item.children.length; i++) visit(item.children[i])
    }
    visit(this.root)
    return bytes
  }
}

const EMPTY_MOVED_MAP: ReadonlyMap<OccurrenceId, ChunkId> = new Map()

// ─── Direct ParserOutput -> Chunked Columnar B-Tree Builder ──────────────────

class PostorderCollector implements ParserOutput<number> {
  readonly kinds: string[]
  private readonly kindIndex: Map<string, number>
  kindIds: Uint16Array
  widths: Uint32Array
  leading: Uint32Array
  trailing: Uint32Array
  firstChild: Uint32Array
  childCounts: Uint32Array
  sizes: Uint32Array
  blocks: Uint32Array
  landmarks: Uint32Array
  flags: Uint32Array
  children: number[] = []
  count = 0

  constructor(sourceWidth: number, existingKinds?: readonly string[]) {
    this.kinds = existingKinds ? [...existingKinds] : []
    this.kindIndex = new Map()
    for (let i = 0; i < this.kinds.length; i++) this.kindIndex.set(this.kinds[i], i)
    const cap = Math.max(64, Math.min(65536, sourceWidth >>> 3))
    this.kindIds = new Uint16Array(cap)
    this.widths = new Uint32Array(cap)
    this.leading = new Uint32Array(cap)
    this.trailing = new Uint32Array(cap)
    this.firstChild = new Uint32Array(cap)
    this.childCounts = new Uint32Array(cap)
    this.sizes = new Uint32Array(cap)
    this.blocks = new Uint32Array(cap)
    this.landmarks = new Uint32Array(cap)
    this.flags = new Uint32Array(cap)
  }

  private grow(newCap: number): void {
    const growU32 = (a: Uint32Array) => { const n = new Uint32Array(newCap); n.set(a); return n }
    const nKind = new Uint16Array(newCap); nKind.set(this.kindIds); this.kindIds = nKind
    this.widths = growU32(this.widths)
    this.leading = growU32(this.leading)
    this.trailing = growU32(this.trailing)
    this.firstChild = growU32(this.firstChild)
    this.childCounts = growU32(this.childCounts)
    this.sizes = growU32(this.sizes)
    this.blocks = growU32(this.blocks)
    this.landmarks = growU32(this.landmarks)
    this.flags = growU32(this.flags)
  }

  private internKind(kind: string): number {
    let id = this.kindIndex.get(kind)
    if (id === undefined) {
      id = this.kinds.length
      this.kindIndex.set(kind, id)
      this.kinds.push(kind)
    }
    return id
  }

  kind(node: number): string { return this.kinds[this.kindIds[node]] }
  text(_node: number): string { return '' }
  width(node: number): number { return this.widths[node] }
  innerWidth(node: number): number { return this.widths[node] - this.leading[node] - this.trailing[node] }

  node(kind: string, text: string, children: number[], leading: number, trailing: number, flags: number): number {
    const first = this.children.length
    let width = leading + trailing
    let size = 1
    let blocks = isCountedBlockKind(kind)
    let landmarks = isLandmarkKind(kind)
    let childFlags = 0
    let colors = 0
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      this.children.push(c)
      width += this.widths[c]
      size += this.sizes[c]
      blocks += this.blocks[c]
      landmarks += this.landmarks[c]
      childFlags |= this.flags[c]
      if (colors < 3 && this.kinds[this.kindIds[c]] === 'color') colors++
    }
    const selfExport = flags < 0 ? defaultSelfExportFlags(kind, text, width - leading - trailing) : flags & GREEN_EXPORT_FLAGS_MASK
    let summary = childFlags | selfExport | computeStructuralSelfFlags(kind, text, children.length, childFlags, colors, null)
    const last = children[children.length - 1]
    if (trailing > 0 && last !== undefined && this.leading[last] > 0 && this.trailing[last] === 0) {
      summary |= GREEN_FLAG_HAS_CROSSING
    }
    return this.append(kind, width, leading, trailing, first, children.length, size, blocks, landmarks, summary)
  }

  leaf(kind: string, text: string, width: number): number {
    const f = defaultSelfExportFlags(kind, text, width) | computeStructuralSelfFlags(kind, text, 0, 0, 0, null)
    return this.append(kind, width, 0, 0, 0, 0, 1, isCountedBlockKind(kind), isLandmarkKind(kind), f)
  }

  neutral(text: string): number {
    return this.leaf('text', text, text.length)
  }

  frame(node: number): number { return node }
  paragraphFrame(node: number): number { return node }

  private append(
    kind: string, width: number, leading: number, trailing: number,
    first: number, count: number, size: number, blocks: number, landmarks: number, flags: number,
  ): number {
    const idx = this.count++
    if (idx === this.widths.length) this.grow(idx * 2)
    this.kindIds[idx] = this.internKind(kind)
    this.widths[idx] = width
    this.leading[idx] = leading
    this.trailing[idx] = trailing
    this.firstChild[idx] = first
    this.childCounts[idx] = count
    this.sizes[idx] = size
    this.blocks[idx] = blocks
    this.landmarks[idx] = landmarks
    this.flags[idx] = flags
    return idx
  }
}

export function buildBranchTree(
  items: readonly (SyntaxChunk | ContainerNode)[],
  branchFactor: number,
  metrics?: { branchesCreated: number },
): ChildBranch {
  if (items.length === 0) {
    if (metrics) metrics.branchesCreated++
    return new ChildBranch(0, [])
  }
  let level: (SyntaxChunk | ContainerNode | ChildBranch)[] = [...items]
  let height = 0
  while (level.length > branchFactor || height === 0) {
    const next: ChildBranch[] = []
    for (let i = 0; i < level.length; i += branchFactor) {
      const end = Math.min(i + branchFactor, level.length)
      next.push(new ChildBranch(height, level.slice(i, end)))
      if (metrics) metrics.branchesCreated++
    }
    if (next.length === 1) return next[0]
    level = next
    height++
  }
  if (metrics) metrics.branchesCreated++
  return new ChildBranch(height, level)
}

function packSubtreesIntoChunk(
  col: PostorderCollector,
  roots: readonly number[],
  occCounter: { next: OccurrenceId },
  metrics: { chunksCreated: number; bytesAllocated: number },
): SyntaxChunk {
  let totalRows = 0
  let totalWidth = 0
  let totalBlocks = 0
  let totalLandmarks = 0
  let totalFlags = 0
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i]
    totalRows += col.sizes[r]
    totalWidth += col.widths[r]
    totalBlocks += col.blocks[r]
    totalLandmarks += col.landmarks[r]
    totalFlags |= col.flags[r]
  }

  const buffer = new ArrayBuffer(totalRows * COLS * U32_BYTES)
  const startDelta = new Uint32Array(buffer, 0 * totalRows * U32_BYTES, totalRows)
  const width = new Uint32Array(buffer, 1 * totalRows * U32_BYTES, totalRows)
  const leading = new Uint32Array(buffer, 2 * totalRows * U32_BYTES, totalRows)
  const trailing = new Uint32Array(buffer, 3 * totalRows * U32_BYTES, totalRows)
  const subtreeSize = new Uint32Array(buffer, 4 * totalRows * U32_BYTES, totalRows)
  const parentDelta = new Uint32Array(buffer, 5 * totalRows * U32_BYTES, totalRows)
  const flags = new Uint32Array(buffer, 6 * totalRows * U32_BYTES, totalRows)
  const kindIds = new Uint16Array(totalRows)
  const rootSlots = new Uint32Array(roots.length)

  const occMin = occCounter.next
  let cursor = 0
  let relOffset = 0

  const emitPreorder = (postRow: number, parentSlot: number, offset: number): void => {
    const slot = cursor++
    startDelta[slot] = offset
    width[slot] = col.widths[postRow]
    leading[slot] = col.leading[postRow]
    trailing[slot] = col.trailing[postRow]
    subtreeSize[slot] = col.sizes[postRow]
    parentDelta[slot] = parentSlot < 0 ? 0 : slot - parentSlot
    flags[slot] = col.flags[postRow]
    kindIds[slot] = col.kindIds[postRow]

    const first = col.firstChild[postRow]
    const count = col.childCounts[postRow]
    let childOff = offset + col.leading[postRow]
    for (let i = 0; i < count; i++) {
      const cRow = col.children[first + i]
      emitPreorder(cRow, slot, childOff)
      childOff += col.widths[cRow]
    }
  }

  for (let i = 0; i < roots.length; i++) {
    rootSlots[i] = cursor
    emitPreorder(roots[i], -1, relOffset)
    relOffset += col.widths[roots[i]]
  }

  occCounter.next += totalRows
  const chunk = new SyntaxChunk({
    rowCount: totalRows,
    rootCount: roots.length,
    utf16Width: totalWidth,
    blockCount: totalBlocks,
    landmarkCount: totalLandmarks,
    flagsMask: totalFlags,
    occMin,
    occMax: occMin + totalRows - 1,
    occContiguous: true,
    buffer,
    kindIds,
    occIds: null,
    rootSlots,
    syntheticTexts: null,
  })
  metrics.chunksCreated++
  metrics.bytesAllocated += chunk.byteLength
  return chunk
}

function buildContainerChildren(
  col: PostorderCollector,
  childRows: readonly number[],
  config: TreeLayoutConfig,
  occCounter: { next: OccurrenceId },
  metrics: { chunksCreated: number; branchesCreated: number; containersCreated: number; bytesAllocated: number },
): (SyntaxChunk | ContainerNode)[] {
  const items: (SyntaxChunk | ContainerNode)[] = []
  let batch: number[] = []
  let batchSize = 0

  const flushBatch = () => {
    if (batch.length === 0) return
    items.push(packSubtreesIntoChunk(col, batch, occCounter, metrics))
    batch = []
    batchSize = 0
  }

  for (let i = 0; i < childRows.length; i++) {
    const row = childRows[i]
    const sz = col.sizes[row]
    if (sz > config.chunkCapacity) {
      flushBatch()
      items.push(buildLargeContainer(col, row, config, occCounter, metrics))
    } else {
      if (batchSize + sz > config.chunkCapacity) flushBatch()
      batch.push(row)
      batchSize += sz
    }
  }
  flushBatch()
  return items
}

function buildLargeContainer(
  col: PostorderCollector,
  postRow: number,
  config: TreeLayoutConfig,
  occCounter: { next: OccurrenceId },
  metrics: { chunksCreated: number; branchesCreated: number; containersCreated: number; bytesAllocated: number },
): ContainerNode {
  const occId = occCounter.next++
  const first = col.firstChild[postRow]
  const count = col.childCounts[postRow]
  const childRows = new Array<number>(count)
  for (let i = 0; i < count; i++) childRows[i] = col.children[first + i]
  const children = buildContainerChildren(col, childRows, config, occCounter, metrics)
  const body = buildBranchTree(children, config.branchFactor, metrics)
  const kindName = col.kinds[col.kindIds[postRow]]
  metrics.containersCreated++
  return new ContainerNode({
    occurrenceId: occId,
    kindId: col.kindIds[postRow],
    leading: col.leading[postRow],
    trailing: col.trailing[postRow],
    selfFlags: col.flags[postRow],
    isBlock: isCountedBlockKind(kindName) > 0,
    isLandmark: isLandmarkKind(kindName) > 0,
    body,
  })
}

/** Parse BBCode source directly into an immutable Chunked Columnar B-Tree SyntaxSnapshot. */
export function parseToVNextSnapshot(
  source: string,
  options: Omit<ParseOptions, 'interner' | 'frameResume'> = {},
  config: TreeLayoutConfig = DEFAULT_LAYOUT_CONFIG,
  revisionId = 1,
): { snapshot: SyntaxSnapshot; metrics: WriteMetrics } {
  const col = new PostorderCollector(source.length)
  const scanner = createBBCodeScanner(source, { pairing: options.pairing, reuseToken: options.pairing !== 'osu' })
  const rootPostRow = parseTokensWithOutput(scanner, source, options, col)

  const occCounter = { next: 1 }
  const metrics = { chunksCreated: 0, branchesCreated: 0, containersCreated: 0, bytesAllocated: 0, nodesReparsed: col.count }
  const root = buildLargeContainer(col, rootPostRow, config, occCounter, metrics)
  return {
    snapshot: new SyntaxSnapshot({
      revisionId,
      root,
      kinds: col.kinds,
      nextOccurrenceId: occCounter.next,
      config,
    }),
    metrics,
  }
}

// ─── Incremental CoW Splice & Structural Move ────────────────────────────────

/** Flatten top-level items (chunks/containers) of a ChildBranch covering [startOff, endOff). */
function spliceBranchByOffset(
  branch: ChildBranch,
  baseOffset: number,
  editStart: number,
  editEnd: number,
  replacementItems: readonly (SyntaxChunk | ContainerNode)[],
  branchFactor: number,
  metrics: { branchesCreated: number },
): { branch: ChildBranch; oldSliceStart: number; oldSliceEnd: number } {
  // Base leaf branch (height === 0): children are SyntaxChunk | ContainerNode
  if (branch.height === 0) {
    let off = baseOffset
    let firstAffected = -1
    let lastAffected = -1
    let sliceStart = editStart
    let sliceEnd = editEnd

    for (let i = 0; i < branch.children.length; i++) {
      const c = branch.children[i]
      const cEnd = off + c.utf16Width
      const overlaps = editStart === editEnd
        ? (editStart >= off && (editStart < cEnd || (i === branch.children.length - 1 && editStart === cEnd)))
        : (cEnd > editStart && off < editEnd)
      if (overlaps) {
        if (firstAffected === -1) {
          firstAffected = i
          sliceStart = off
        }
        lastAffected = i
        sliceEnd = cEnd
      }
      off = cEnd
    }
    if (firstAffected === -1) {
      firstAffected = branch.children.length
      lastAffected = branch.children.length - 1
      sliceStart = off
      sliceEnd = off
    }
    const nextChildren = [
      ...branch.children.slice(0, firstAffected),
      ...replacementItems,
      ...branch.children.slice(lastAffected + 1),
    ] as (SyntaxChunk | ContainerNode)[]
    return {
      branch: buildBranchTree(nextChildren, branchFactor, metrics),
      oldSliceStart: sliceStart,
      oldSliceEnd: sliceEnd,
    }
  }

  // Internal branch: descend ONLY into overlapping children (O(log_B W) path-copying!)
  let off = baseOffset
  const nextChildren: (SyntaxChunk | ContainerNode | ChildBranch)[] = []
  let inserted = false
  let sliceStart = editStart
  let sliceEnd = editEnd

  for (let i = 0; i < branch.children.length; i++) {
    const child = branch.children[i] as ChildBranch
    const cEnd = off + child.utf16Width
    const overlaps = editStart === editEnd
      ? (editStart >= off && (editStart < cEnd || (i === branch.children.length - 1 && editStart === cEnd)))
      : (cEnd > editStart && off < editEnd)
    if (!overlaps) {
      // Untouched subtree: REUSE BY REFERENCE (zero copy!)
      nextChildren.push(child)
    } else if (!inserted) {
      inserted = true
      const sub = spliceBranchByOffset(child, off, editStart, editEnd, replacementItems, branchFactor, metrics)
      sliceStart = sub.oldSliceStart
      sliceEnd = sub.oldSliceEnd
      nextChildren.push(sub.branch)
    } else {
      // Multiple branches overlapped a range edit: drop replaced sub-branch
      sliceEnd = Math.max(sliceEnd, cEnd)
    }
    off = cEnd
  }
  metrics.branchesCreated++
  return { branch: new ChildBranch(branch.height, nextChildren), oldSliceStart: sliceStart, oldSliceEnd: sliceEnd }
}

/** Find the exact [sliceStart, sliceEnd) of the minimal leaf chunk(s) overlapping [editStart, editEnd]. */
function findChunkSpanForEdit(
  branch: ChildBranch,
  baseOffset: number,
  editStart: number,
  editEnd: number,
): {
  start: number
  end: number
  singleChunk?: SyntaxChunk
  containerDescent?: { container: ContainerNode; containerStart: number; childIndexPath: number[] }
} {
  let off = baseOffset
  let start = -1
  let end = -1
  let singleChunk: SyntaxChunk | undefined
  let hitCount = 0
  for (let i = 0; i < branch.children.length; i++) {
    const c = branch.children[i]
    const cEnd = off + c.utf16Width
    const overlaps = editStart === editEnd
      ? (editStart >= off && (editStart < cEnd || (i === branch.children.length - 1 && editStart === cEnd)))
      : (cEnd > editStart && off < editEnd)
    if (overlaps) {
      if (c.kind === 'branch') {
        const sub = findChunkSpanForEdit(c, off, editStart, editEnd)
        if (sub.containerDescent && start === -1 && editEnd <= cEnd) return sub
        if (start === -1) {
          start = sub.start
          singleChunk = sub.singleChunk
        } else {
          singleChunk = undefined
        }
        end = sub.end
        hitCount++
      } else if (c.kind === 'container' && editStart >= off + c.leading && editEnd <= cEnd - c.trailing) {
        // Edit is strictly INSIDE a large ContainerNode! Descend into it (zero sibling chunk writes!)
        return { start: off, end: cEnd, containerDescent: { container: c, containerStart: off, childIndexPath: [i] } }
      } else {
        if (start === -1) {
          start = off
          singleChunk = c.kind === 'chunk' ? c : undefined
        } else {
          singleChunk = undefined
        }
        end = cEnd
        hitCount++
      }
    }
    off = cEnd
  }
  if (start === -1) return { start: baseOffset, end: baseOffset }
  return { start, end, singleChunk: hitCount === 1 ? singleChunk : undefined }
}

function spliceContainerInPlace(
  container: ContainerNode,
  containerStart: number,
  newSource: SourceReader,
  editStart: number,
  editEnd: number,
  delta: number,
  insertText: string,
  options: Omit<ParseOptions, 'interner' | 'frameResume'>,
  config: TreeLayoutConfig,
  kinds: string[],
  occCounter: { next: OccurrenceId },
  metrics: {
    chunksCreated: number; branchesCreated: number; containersCreated: number;
    bytesAllocated: number; nodesReparsed: number; fastPathUsed: boolean
  },
  inUnsafeAncestor: boolean,
): ContainerNode {
  const bodyStart = containerStart + container.leading
  const unsafeHere = inUnsafeAncestor || UNSAFE_PROSE_ANCESTORS.has(kinds[container.kindId])
  const span = findChunkSpanForEdit(container.body, bodyStart, editStart, editEnd)

  if (span.containerDescent) {
    // Recurse into nested large ContainerNode (O(D * log_B W))
    const target = span.containerDescent.container
    const targetStart = span.containerDescent.containerStart
    const updatedNested = spliceContainerInPlace(
      target, targetStart, newSource, editStart, editEnd, delta, insertText, options, config, kinds, occCounter, metrics, unsafeHere,
    )
    const patched = spliceBranchByOffset(
      container.body, bodyStart, targetStart, targetStart + target.utf16Width, [updatedNested], config.branchFactor, metrics,
    )
    metrics.containersCreated++
    return new ContainerNode({
      occurrenceId: container.occurrenceId,
      kindId: container.kindId,
      leading: container.leading,
      trailing: container.trailing,
      selfFlags: container.selfFlags,
      isBlock: isCountedBlockKind(kinds[container.kindId]) > 0,
      isLandmark: isLandmarkKind(kinds[container.kindId]) > 0,
      body: patched.branch,
    })
  }

  // Fast-path: immutable CoW in-chunk text leaf patch (zero re-lex, zero re-parse, 100% OccurrenceIds preserved)
  if (!unsafeHere && span.singleChunk && editStart >= span.start && editEnd <= span.end) {
    const fastChunk = span.singleChunk.tryPatchTextLeaf(
      editStart - span.start,
      editEnd - span.start,
      delta,
      insertText,
      newSource,
      span.start,
      kinds,
    )
    if (fastChunk) {
      metrics.chunksCreated++
      metrics.bytesAllocated += fastChunk.byteLength
      metrics.fastPathUsed = true
      const patched = spliceBranchByOffset(
        container.body, bodyStart, span.start, span.end, [fastChunk], config.branchFactor, metrics,
      )
      metrics.containersCreated++
      return new ContainerNode({
        occurrenceId: container.occurrenceId,
        kindId: container.kindId,
        leading: container.leading,
        trailing: container.trailing,
        selfFlags: container.selfFlags,
        isBlock: isCountedBlockKind(kinds[container.kindId]) > 0,
        isLandmark: isLandmarkKind(kinds[container.kindId]) > 0,
        body: patched.branch,
      })
    }
  }

  // Standard path: reparse ONLY the local slice [span.start, span.end + delta)
  const sliceNewEnd = span.end + delta
  const sliceText = newSource.slice(span.start, sliceNewEnd)
  const col = new PostorderCollector(sliceText.length, kinds)
  const scanner = createBBCodeScanner(sliceText, { pairing: options.pairing, reuseToken: options.pairing !== 'osu' })
  const fragRoot = parseTokensWithOutput(scanner, sliceText, { ...options, normalizeParagraphs: kinds[container.kindId] === 'document' }, col)
  // Copy back any newly interned kinds
  for (let i = kinds.length; i < col.kinds.length; i++) kinds.push(col.kinds[i])
  metrics.nodesReparsed += col.count

  const first = col.firstChild[fragRoot]
  const count = col.childCounts[fragRoot]
  const childRows = new Array<number>(count)
  for (let i = 0; i < count; i++) childRows[i] = col.children[first + i]
  const replacementItems = buildContainerChildren(col, childRows, config, occCounter, metrics)

  const patched = spliceBranchByOffset(
    container.body, bodyStart, span.start, span.end, replacementItems, config.branchFactor, metrics,
  )
  metrics.containersCreated++
  return new ContainerNode({
    occurrenceId: container.occurrenceId,
    kindId: container.kindId,
    leading: container.leading,
    trailing: container.trailing,
    selfFlags: container.selfFlags,
    isBlock: isCountedBlockKind(kinds[container.kindId]) > 0,
    isLandmark: isLandmarkKind(kinds[container.kindId]) > 0,
    body: patched.branch,
  })
}

/**
 * Apply an incremental local edit to SyntaxSnapshot via CoW B-Tree splicing.
 * Guaranteed not to mutate ANY buffer or node of `prev`.
 */
export function applyLocalEditVNext(
  prev: SyntaxSnapshot,
  newSource: SourceReader,
  editStart: number,
  editEnd: number,
  delta: number,
  options: Omit<ParseOptions, 'interner' | 'frameResume'> = {},
): { snapshot: SyntaxSnapshot; metrics: WriteMetrics } {
  const kinds = [...prev.kinds]
  const occCounter = { next: prev.nextOccurrenceId }
  const insertText = delta > 0 ? newSource.slice(editStart, editEnd + delta) : ''
  const metrics = {
    chunksCreated: 0,
    branchesCreated: 0,
    containersCreated: 0,
    bytesAllocated: 0,
    nodesReparsed: 0,
    fastPathUsed: false,
  }

  const nextRoot = spliceContainerInPlace(
    prev.root, 0, newSource, editStart, editEnd, delta, insertText, options, prev.config, kinds, occCounter, metrics, false,
  )
  return {
    snapshot: new SyntaxSnapshot({
      revisionId: prev.revisionId + 1,
      root: nextRoot,
      kinds,
      nextOccurrenceId: occCounter.next,
      config: prev.config,
      movedOccChunks: prev.movedOccChunks,
    }),
    metrics,
  }
}

/**
 * Structural cut/paste of a top-level item (SyntaxChunk or ContainerNode) under compatible lexical context.
 * Preserves 100% of OccurrenceIds without rewriting internal buffers!
 */
export function moveTopLevelItemVNext(
  prev: SyntaxSnapshot,
  fromFlatIndex: number,
  toFlatIndex: number,
): { snapshot: SyntaxSnapshot; metrics: WriteMetrics; movedOccCount: number } {
  // Collect top-level items (chunks/containers) from root.body
  const flat: (SyntaxChunk | ContainerNode)[] = []
  const collect = (b: ChildBranch) => {
    for (let i = 0; i < b.children.length; i++) {
      const c = b.children[i]
      if (c.kind === 'branch') collect(c)
      else flat.push(c)
    }
  }
  collect(prev.root.body)

  const [moved] = flat.splice(fromFlatIndex, 1)
  flat.splice(toFlatIndex, 0, moved)

  const metrics = { chunksCreated: 0, branchesCreated: 0, containersCreated: 1, bytesAllocated: 0, nodesReparsed: 0 }
  const nextBody = buildBranchTree(flat, prev.config.branchFactor, metrics)

  // Record moved occurrences in sparse persistent movedOccChunks (Strategy 1)
  const movedOccs = new Map(prev.movedOccChunks)
  let movedOccCount = 0
  const recordMoved = (item: TreeItem) => {
    if (item.kind === 'chunk') {
      for (let s = 0; s < item.rowCount; s++) {
        movedOccs.set(item.occurrenceId(s), item.chunkId)
      }
      movedOccCount += item.rowCount
    } else if (item.kind === 'container') {
      movedOccs.set(item.occurrenceId, item.chunkId)
      movedOccCount++
      recordMoved(item.body)
    } else {
      for (let i = 0; i < item.children.length; i++) recordMoved(item.children[i])
    }
  }
  recordMoved(moved)

  const nextRoot = new ContainerNode({
    occurrenceId: prev.root.occurrenceId,
    kindId: prev.root.kindId,
    leading: prev.root.leading,
    trailing: prev.root.trailing,
    selfFlags: prev.root.selfFlags,
    isBlock: false,
    isLandmark: false,
    body: nextBody,
  })
  return {
    snapshot: new SyntaxSnapshot({
      revisionId: prev.revisionId + 1,
      root: nextRoot,
      kinds: prev.kinds,
      nextOccurrenceId: prev.nextOccurrenceId,
      config: prev.config,
      movedOccChunks: movedOccs,
    }),
    metrics,
    movedOccCount,
  }
}

// ─── Navigation & Competing OccurrenceId Lookup Strategies ───────────────────

export function findAtOffsetVNext(snapshot: SyntaxSnapshot, utf16Offset: number): CursorPath | null {
  let depth = 0
  const descend = (item: TreeItem, baseOff: number): CursorPath | null => {
    if (item.kind === 'chunk') {
      const slot = item.findSlotAtLocalOffset(utf16Offset - baseOff)
      if (slot < 0) return null
      const s = baseOff + item.startDelta(slot)
      return {
        snapshot,
        target: item,
        slot,
        utf16Start: s,
        utf16End: s + item.width(slot),
        occurrenceId: item.occurrenceId(slot),
        kindName: snapshot.kinds[item.kindId(slot)],
        depth,
      }
    }
    if (item.kind === 'container') {
      depth++
      const bodyStart = baseOff + item.leading
      const bodyEnd = bodyStart + item.body.utf16Width
      if (utf16Offset < bodyStart || utf16Offset >= bodyEnd) {
        return {
          snapshot,
          target: item,
          slot: -1,
          utf16Start: baseOff,
          utf16End: baseOff + item.utf16Width,
          occurrenceId: item.occurrenceId,
          kindName: snapshot.kinds[item.kindId],
          depth,
        }
      }
      return descend(item.body, bodyStart)
    }
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      const cEnd = off + c.utf16Width
      if (utf16Offset < cEnd || i === item.children.length - 1) {
        return descend(c, off)
      }
      off = cEnd
    }
    return null
  }
  return descend(snapshot.root, 0)
}

/**
 * Strategy 1: B-Tree Guided Search using [occMin, occMax] + sparse movedOccs fallback.
 * Returns full CursorPath + exact utf16Start with ZERO global index maintenance on normal edits!
 */
export function findByOccurrenceIdGuided(snapshot: SyntaxSnapshot, occId: OccurrenceId): { path: CursorPath | null; nodesVisited: number } {
  let nodesVisited = 0
  let depth = 0
  const search = (item: TreeItem, baseOff: number): CursorPath | null => {
    nodesVisited++
    if (occId < item.occMin || occId > item.occMax) return null
    if (item.kind === 'chunk') {
      const slot = item.findSlotByOccurrenceId(occId)
      if (slot < 0) return null
      const s = baseOff + item.startDelta(slot)
      return {
        snapshot,
        target: item,
        slot,
        utf16Start: s,
        utf16End: s + item.width(slot),
        occurrenceId: occId,
        kindName: snapshot.kinds[item.kindId(slot)],
        depth,
      }
    }
    if (item.kind === 'container') {
      depth++
      if (item.occurrenceId === occId) {
        return {
          snapshot,
          target: item,
          slot: -1,
          utf16Start: baseOff,
          utf16End: baseOff + item.utf16Width,
          occurrenceId: occId,
          kindName: snapshot.kinds[item.kindId],
          depth,
        }
      }
      const res = search(item.body, baseOff + item.leading)
      depth--
      return res
    }
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      if (occId >= c.occMin && occId <= c.occMax) {
        const res = search(c, off)
        if (res) return res
      }
      off += c.utf16Width
    }
    return null
  }
  return { path: search(snapshot.root, 0), nodesVisited }
}

/**
 * Strategy 2: Differential Persistent Occurrence Index (chunk-level map updated on edits).
 * Measures BOTH update maintenance cost AND lookup cost honestly.
 */
export class DifferentialOccurrenceIndex {
  private readonly chunkMap = new Map<ChunkId, { item: SyntaxChunk | ContainerNode; utf16Start: number }>()
  private readonly occToChunk = new Map<OccurrenceId, { chunkId: ChunkId; slot: number }>()
  private lastBranchIds = new Set<ChunkId>()

  /** Initial O(N) build or differential update touching only new branches/chunks. */
  sync(snapshot: SyntaxSnapshot): { entriesTouched: number } {
    let entriesTouched = 0
    const nextBranchIds = new Set<ChunkId>()

    const visit = (item: TreeItem, baseOff: number) => {
      if (item.kind === 'branch') {
        nextBranchIds.add(item.chunkId)
        // Even if branch is unchanged, utf16Start may have shifted if an earlier sibling changed!
        // That is an honest limitation of storing absolute utf16Start in a secondary index:
        // we can skip re-indexing occToChunk for unchanged chunks, but offset resolution still
        // needs either B-Tree descent or relative chunk offsets.
        if (this.lastBranchIds.has(item.chunkId)) {
          return
        }
        let off = baseOff
        for (let i = 0; i < item.children.length; i++) {
          const c = item.children[i]
          visit(c, off)
          off += c.utf16Width
        }
        return
      }
      if (item.kind === 'container') {
        nextBranchIds.add(item.chunkId)
        if (!this.lastBranchIds.has(item.chunkId)) {
          this.chunkMap.set(item.chunkId, { item, utf16Start: baseOff })
          this.occToChunk.set(item.occurrenceId, { chunkId: item.chunkId, slot: -1 })
          entriesTouched++
          visit(item.body, baseOff + item.leading)
        }
        return
      }
      if (!this.chunkMap.has(item.chunkId)) {
        this.chunkMap.set(item.chunkId, { item, utf16Start: baseOff })
        for (let s = 0; s < item.rowCount; s++) {
          this.occToChunk.set(item.occurrenceId(s), { chunkId: item.chunkId, slot: s })
        }
        entriesTouched += item.rowCount
      }
    }

    visit(snapshot.root, 0)
    this.lastBranchIds = nextBranchIds
    return { entriesTouched }
  }

  lookup(occId: OccurrenceId): { chunkId: ChunkId; slot: number } | undefined {
    return this.occToChunk.get(occId)
  }
}

/** Single-path HTML renderer reading directly from SyntaxSnapshot without GreenNode/RedNode. */
export function renderVNextHtml(snapshot: SyntaxSnapshot, source: string): string {
  const out: string[] = []
  const kinds = snapshot.kinds

  const openTag = (kind: string): string => {
    switch (kind) {
      case 'bold': return '<strong>'
      case 'italic': return '<em>'
      case 'underline': return '<u>'
      case 'strikethrough': return '<s>'
      case 'center': return '<div class="bb-center">'
      case 'box':
      case 'spoilerbox': return '<div class="bb-box">'
      case 'quote': return '<blockquote>'
      case 'code': return '<pre><code>'
      case 'paragraph': return '<span class="bb-p">'
      default: return ''
    }
  }
  const closeTag = (kind: string): string => {
    switch (kind) {
      case 'bold': return '</strong>'
      case 'italic': return '</em>'
      case 'underline': return '</u>'
      case 'strikethrough': return '</s>'
      case 'center': return '</div>'
      case 'box':
      case 'spoilerbox': return '</div>'
      case 'quote': return '</blockquote>'
      case 'code': return '</code></pre>'
      case 'paragraph': return '</span>'
      default: return ''
    }
  }

  const renderChunk = (chunk: SyntaxChunk, baseOff: number) => {
    const emit = (slot: number) => {
      const k = kinds[chunk.kindId(slot)]
      const sz = chunk.subtreeSize(slot)
      if (sz === 1) {
        if (k === 'text') {
          const s = baseOff + chunk.startDelta(slot)
          out.push(source.slice(s, s + chunk.width(slot)))
        } else if (k === 'spacing' || k === 'empty_line') {
          out.push('<br>')
        }
        return
      }
      const o = openTag(k)
      if (o) out.push(o)
      let child = slot + 1
      const end = slot + sz
      while (child < end) {
        emit(child)
        child += chunk.subtreeSize(child)
      }
      const cl = closeTag(k)
      if (cl) out.push(cl)
    }
    for (let r = 0; r < chunk.rootCount; r++) emit(chunk.rootSlot(r))
  }

  const visit = (item: TreeItem, baseOff: number) => {
    if (item.kind === 'chunk') {
      renderChunk(item, baseOff)
    } else if (item.kind === 'container') {
      const k = kinds[item.kindId]
      const o = openTag(k)
      if (o) out.push(o)
      visit(item.body, baseOff + item.leading)
      const cl = closeTag(k)
      if (cl) out.push(cl)
    } else {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        visit(item.children[i], off)
        off += item.children[i].utf16Width
      }
    }
  }

  visit(snapshot.root, 0)
  return out.join('')
}
