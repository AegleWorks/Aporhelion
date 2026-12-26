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
import {
  VNEXT_BUILTIN_KIND_NAMES,
  VNEXT_EXT_ALL_MASK,
  VNEXT_EXT_HAS_BOX_MISSING_EQ,
  VNEXT_EXT_HAS_DEPRECATED,
  VNEXT_EXT_HAS_EMPTY_TAG,
  VNEXT_EXT_HAS_RICH_TITLE,
  VNEXT_EXT_HAS_SYNTHETIC,
  VNEXT_EXT_HAS_UNBALANCED,
  VNEXT_FLAG_HAS_MULTILINE_BLOCK,
  VNEXT_FLAG_HAS_NEWLINE,
  VNEXT_FLAG_HAS_SAME_NAME_NEST,
  VNEXT_KIND_BOX,
  VNEXT_KIND_CODE,
  VNEXT_KIND_COLOR,
  VNEXT_KIND_DOCUMENT,
  VNEXT_KIND_EMPTY_CHECK,
  VNEXT_KIND_EMPTY_LINE,
  VNEXT_KIND_EXT_FLAG,
  VNEXT_KIND_IMAGEMAP,
  VNEXT_KIND_IS_COUNTED_BLOCK,
  VNEXT_KIND_IS_LANDMARK,
  VNEXT_KIND_NO_CLOSE_REQUIRED,
  VNEXT_KIND_PARAGRAPH,
  VNEXT_KIND_RAW,
  VNEXT_KIND_SAME_NAME_FLAG,
  VNEXT_KIND_SPACING,
  VNEXT_KIND_SPOILERBOX,
  VNEXT_KIND_STRIKETHROUGH,
  VNEXT_KIND_TEXT,
  isVNextCountedBlockKind,
  isVNextLandmarkKind,
} from './VNextParser'

const U32_BYTES = Uint32Array.BYTES_PER_ELEMENT

export type UintArray = Uint8Array | Uint16Array | Uint32Array

export interface CompactChunkLayout {
  readonly offsetStride: 2 | 4
  readonly ltStride: 1 | 2 | 4
  readonly rowStride: 1 | 2 | 4
  readonly flagsStride: 0 | 1 | 2 | 4
}

export const LEGACY_U32_CHUNK_LAYOUT: CompactChunkLayout = {
  offsetStride: 4,
  ltStride: 4,
  rowStride: 4,
  flagsStride: 4,
}

const INTERNED_LAYOUTS: CompactChunkLayout[] = []
for (const offsetStride of [2, 4] as const) {
  for (const ltStride of [1, 2, 4] as const) {
    for (const rowStride of [1, 2, 4] as const) {
      for (const flagsStride of [0, 1, 2, 4] as const) {
        INTERNED_LAYOUTS.push(Object.freeze({ offsetStride, ltStride, rowStride, flagsStride }))
      }
    }
  }
}

export function computeCompactChunkLayout(
  rowCount: number,
  utf16Width: number,
  maxLeadingTrailing: number,
  flagsMask: number,
): CompactChunkLayout {
  const oi = utf16Width <= 0xffff ? 0 : 1
  const li = maxLeadingTrailing <= 0xff ? 0 : maxLeadingTrailing <= 0xffff ? 1 : 2
  const ri = rowCount <= 0xff ? 0 : rowCount <= 0xffff ? 1 : 2
  const fi = flagsMask === 0 ? 0 : flagsMask <= 0xff ? 1 : flagsMask <= 0xffff ? 2 : 3
  return INTERNED_LAYOUTS[((oi * 3 + li) * 3 + ri) * 4 + fi]
}

function alignOffset(offset: number, stride: number): number {
  return stride <= 1 ? offset : (offset + stride - 1) & ~(stride - 1)
}

function createUintView(buffer: ArrayBuffer, byteOffset: number, len: number, stride: 1 | 2 | 4): UintArray {
  if (stride === 1) return new Uint8Array(buffer, byteOffset, len)
  if (stride === 2) return new Uint16Array(buffer, byteOffset, len)
  return new Uint32Array(buffer, byteOffset, len)
}

export interface BoundCompactChunkColumns {
  readonly startDelta: UintArray
  readonly width: UintArray
  readonly leading: UintArray
  readonly trailing: UintArray
  readonly subtreeSize: UintArray
  readonly parentDelta: UintArray
  readonly flags: UintArray | null
}

/** Package-internal zero-overhead snapshot of a hydrated chunk's columnar views. */
export interface InternalChunkColumns extends BoundCompactChunkColumns {
  readonly kindIds: Uint8Array | Uint16Array
  readonly rootSlots: UintArray
  readonly occIds: Uint32Array | null
  readonly attrTexts: ReadonlyMap<number, string> | null
  readonly syntheticTexts: ReadonlyMap<number, string> | null
  readonly titleSubtrees: ReadonlyMap<number, VNextSyntaxSnapshot> | null
}

const INTERNAL_CHUNK_COLS_SYM = Symbol('vnext.chunkColumns')

/** Package-internal helper: hydrates `chunk` once and returns its direct typed views. */
export function readChunkColumnsInternal(chunk: VNextSyntaxChunk): InternalChunkColumns {
  return chunk[INTERNAL_CHUNK_COLS_SYM]()
}

function hasUnsafeRawBodyChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 91 /* [ */ || c === 93 /* ] */ || c === 10 /* \n */ || c === 13 /* \r */ || c === 36 /* $ */) {
      return true
    }
  }
  return false
}

function hasUnsafeProseSyntaxChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 91 || c === 93 || c === 10 || c === 13 || c === 64 || c === 92 || c === 60 || c === 62) {
      return true
    }
  }
  return false
}

function hasRiskyLeafMarker(slice: string): boolean {
  const len = slice.length
  for (let i = 0; i < len; i++) {
    const c = slice.charCodeAt(i)
    if (c === 64 || c === 91 || c === 93) return true // @ [ ]
    if (c === 58 && i + 2 < len && slice.charCodeAt(i + 1) === 47 && slice.charCodeAt(i + 2) === 47) return true // ://
    if ((c === 119 || c === 87) && i + 3 < len) {
      const c1 = slice.charCodeAt(i + 1)
      const c2 = slice.charCodeAt(i + 2)
      if ((c1 === 119 || c1 === 87) && (c2 === 119 || c2 === 87) && slice.charCodeAt(i + 3) === 46) return true // www.
    }
  }
  return false
}

function defaultContainerSelfExtFlags(
  kindId: number,
  leading: number,
  trailing: number,
  bodyWidth: number,
  hasSynthetic: boolean,
  hasRichTitle: boolean,
): number {
  const isBuiltin = kindId < VNEXT_BUILTIN_KIND_NAMES.length
  let ext = isBuiltin ? VNEXT_KIND_EXT_FLAG[kindId] : 0
  if (leading > 0 && trailing === 0 && (!isBuiltin || VNEXT_KIND_NO_CLOSE_REQUIRED[kindId] === 0)) {
    ext |= VNEXT_EXT_HAS_UNBALANCED
  }
  if (isBuiltin && VNEXT_KIND_EMPTY_CHECK[kindId] === 1 && leading > 0 && bodyWidth === 0) {
    ext |= VNEXT_EXT_HAS_EMPTY_TAG
  }
  if (hasSynthetic) ext |= VNEXT_EXT_HAS_SYNTHETIC
  if (hasRichTitle) ext |= VNEXT_EXT_HAS_RICH_TITLE
  if (leading >= 8 && (kindId === VNEXT_KIND_COLOR || kindId === VNEXT_KIND_STRIKETHROUGH)) {
    ext |= VNEXT_EXT_HAS_DEPRECATED
  }
  if ((kindId === VNEXT_KIND_BOX || kindId === VNEXT_KIND_SPOILERBOX) && leading > 0) {
    ext |= VNEXT_EXT_HAS_BOX_MISSING_EQ
  }
  return ext
}

export function bindCompactChunkColumns(
  buffer: ArrayBuffer,
  n: number,
  layout: CompactChunkLayout,
): BoundCompactChunkColumns {
  let off = 0
  const startDelta = createUintView(buffer, off, n, layout.offsetStride)
  off += n * layout.offsetStride
  const width = createUintView(buffer, off, n, layout.offsetStride)
  off += n * layout.offsetStride

  off = alignOffset(off, layout.ltStride)
  const leading = createUintView(buffer, off, n, layout.ltStride)
  off += n * layout.ltStride
  const trailing = createUintView(buffer, off, n, layout.ltStride)
  off += n * layout.ltStride

  off = alignOffset(off, layout.rowStride)
  const subtreeSize = createUintView(buffer, off, n, layout.rowStride)
  off += n * layout.rowStride
  const parentDelta = createUintView(buffer, off, n, layout.rowStride)
  off += n * layout.rowStride

  let flags: UintArray | null = null
  const flagsStride = layout.flagsStride
  if (flagsStride !== 0) {
    off = alignOffset(off, flagsStride)
    flags = createUintView(buffer, off, n, flagsStride)
  }

  return { startDelta, width, leading, trailing, subtreeSize, parentDelta, flags }
}

export function compactChunkBufferByteLength(n: number, layout: CompactChunkLayout): number {
  let off = 2 * n * layout.offsetStride
  off = alignOffset(off, layout.ltStride) + 2 * n * layout.ltStride
  off = alignOffset(off, layout.rowStride) + 2 * n * layout.rowStride
  if (layout.flagsStride > 0) {
    off = alignOffset(off, layout.flagsStride) + n * layout.flagsStride
  }
  return off
}

export function allocateCompactChunkColumns(
  n: number,
  layout: CompactChunkLayout,
): {
  readonly buffer: ArrayBuffer
  readonly startDelta: UintArray
  readonly width: UintArray
  readonly leading: UintArray
  readonly trailing: UintArray
  readonly subtreeSize: UintArray
  readonly parentDelta: UintArray
  readonly flags: UintArray | null
} {
  const os = layout.offsetStride
  const ls = layout.ltStride
  const rs = layout.rowStride
  const fs = layout.flagsStride
  // Hot 99% monomorphic path: U16 offsets, U8 lt/row, U32 flags (zero spread, zero helper calls)
  if (os === 2 && ls === 1 && rs === 1 && fs === 4) {
    const offWidth = n << 1
    const offLead = n << 2
    const offTrail = offLead + n
    const offSub = offTrail + n
    const offPar = offSub + n
    const offFlags = (offPar + n + 3) & ~3
    const buffer = new ArrayBuffer(offFlags + (n << 2))
    return {
      buffer,
      startDelta: new Uint16Array(buffer, 0, n),
      width: new Uint16Array(buffer, offWidth, n),
      leading: new Uint8Array(buffer, offLead, n),
      trailing: new Uint8Array(buffer, offTrail, n),
      subtreeSize: new Uint8Array(buffer, offSub, n),
      parentDelta: new Uint8Array(buffer, offPar, n),
      flags: new Uint32Array(buffer, offFlags, n),
    }
  }
  const buffer = new ArrayBuffer(compactChunkBufferByteLength(n, layout))
  let off = 0
  const startDelta = createUintView(buffer, off, n, os)
  off += n * os
  const width = createUintView(buffer, off, n, os)
  off += n * os
  off = alignOffset(off, ls)
  const leading = createUintView(buffer, off, n, ls)
  off += n * ls
  const trailing = createUintView(buffer, off, n, ls)
  off += n * ls
  off = alignOffset(off, rs)
  const subtreeSize = createUintView(buffer, off, n, rs)
  off += n * rs
  const parentDelta = createUintView(buffer, off, n, rs)
  off += n * rs
  let flags: UintArray | null = null
  if (fs !== 0) {
    off = alignOffset(off, fs)
    flags = createUintView(buffer, off, n, fs)
  }
  return { buffer, startDelta, width, leading, trailing, subtreeSize, parentDelta, flags }
}

export function allocateCompactUintArray(len: number, maxValue: number): UintArray {
  if (maxValue <= 0xff) return new Uint8Array(len)
  if (maxValue <= 0xffff) return new Uint16Array(len)
  return new Uint32Array(len)
}

export interface HydratedChunkColumns {
  readonly buffer: ArrayBuffer
  readonly layout: CompactChunkLayout
  readonly kindIds: Uint8Array | Uint16Array
  readonly occIds: Uint32Array | null
  readonly rootSlots: UintArray
  readonly attrTexts?: ReadonlyMap<number, string> | null
  readonly syntheticTexts?: ReadonlyMap<number, string> | null
  readonly titleSubtrees?: ReadonlyMap<number, VNextSyntaxSnapshot> | null
}

/** Shared closure-free decoder pool for demand-hydrated `VNextSyntaxChunk`s. */
export interface LazyChunkPool {
  decode(
    poolIdx: number,
    rowCount: number,
    rootCount: number,
    utf16Width: number,
    flagsMask: number,
  ): HydratedChunkColumns
  peekBytes(poolIdx: number): Uint8Array
  /** Drop cached decoded columns for `poolIdx` so V8 GC can reclaim the ArrayBuffer on dehydration. */
  evict?(poolIdx: number): void
}

/** Shared closure-free decoder for demand-hydrated `VNextContainerNode.titleSubtree`s. */
export interface LazyTitleDecoder {
  decode(bytes: Uint8Array): VNextSyntaxSnapshot
}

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
  readonly extFlagsMask: number
  readonly occMin: OccurrenceId
  readonly occMax: OccurrenceId
  readonly occContiguous: boolean

  #buffer: ArrayBuffer | null
  #layout: CompactChunkLayout
  #checkedProseSlot = -1
  #startDelta: UintArray | null
  #width: UintArray | null
  #leading: UintArray | null
  #trailing: UintArray | null
  #subtreeSize: UintArray | null
  #parentDelta: UintArray | null
  #flags: UintArray | null
  #kindIds: Uint8Array | Uint16Array | null
  #occIds: Uint32Array | null // null when strictly contiguous [occMin..occMax]
  #rootSlots: UintArray | null
  #attrTexts: ReadonlyMap<number, string> | null
  #syntheticTexts: ReadonlyMap<number, string> | null
  #titleSubtrees: ReadonlyMap<number, VNextSyntaxSnapshot> | null
  #cachedCols: InternalChunkColumns | null = null
  /** @internal Fast direct slot for raw `VNextSearch` chunk data (zero WeakMap ephemeron overhead). */
  _searchCache: unknown = null
  #loader: (() => HydratedChunkColumns) | null
  #lazyPool: LazyChunkPool | null
  #lazyPoolIdx: number
  #lazyBytes: Uint8Array | null
  #lazyAuxCounts: { readonly attr: number; readonly syn: number; readonly title: number } | null

  constructor(params: {
    rowCount: number
    rootCount: number
    utf16Width: Utf16Length
    blockCount: number
    landmarkCount: number
    flagsMask: number
    extFlagsMask?: number
    occMin: OccurrenceId
    occMax: OccurrenceId
    occContiguous: boolean
    buffer?: ArrayBuffer
    layout?: CompactChunkLayout
    boundCols?: BoundCompactChunkColumns
    kindIds?: Uint8Array | Uint16Array
    occIds?: Uint32Array | null
    rootSlots?: UintArray
    attrTexts?: ReadonlyMap<number, string> | null
    syntheticTexts?: ReadonlyMap<number, string> | null
    titleSubtrees?: ReadonlyMap<number, VNextSyntaxSnapshot> | null
    lazyLoader?: () => HydratedChunkColumns
    lazyPool?: LazyChunkPool
    lazyPoolIdx?: number
    lazyBytes?: Uint8Array | null
    lazyAuxCounts?: { readonly attr: number; readonly syn: number; readonly title: number } | null
  }) {
    this.chunkId = chunkIdAllocator.allocate()
    this.rowCount = params.rowCount
    this.rootCount = params.rootCount
    this.utf16Width = params.utf16Width
    this.blockCount = params.blockCount
    this.landmarkCount = params.landmarkCount
    this.flagsMask = params.flagsMask
    let ext = params.extFlagsMask ?? VNEXT_EXT_ALL_MASK
    if (params.syntheticTexts && params.syntheticTexts.size > 0) ext |= VNEXT_EXT_HAS_SYNTHETIC
    if (params.titleSubtrees && params.titleSubtrees.size > 0) ext |= VNEXT_EXT_HAS_RICH_TITLE
    if (params.lazyAuxCounts) {
      if (params.lazyAuxCounts.syn > 0) ext |= VNEXT_EXT_HAS_SYNTHETIC
      if (params.lazyAuxCounts.title > 0) ext |= VNEXT_EXT_HAS_RICH_TITLE
    }
    this.extFlagsMask = ext
    this.occMin = params.occMin
    this.occMax = params.occMax
    this.occContiguous = params.occContiguous

    if (params.lazyPool || params.lazyLoader) {
      this.#lazyPool = params.lazyPool ?? null
      this.#lazyPoolIdx = params.lazyPoolIdx ?? -1
      this.#loader = params.lazyLoader ?? null
      this.#lazyBytes = params.lazyBytes ?? null
      this.#lazyAuxCounts = params.lazyAuxCounts ?? null
      this.#buffer = null
      this.#layout = LEGACY_U32_CHUNK_LAYOUT
      this.#startDelta = null
      this.#width = null
      this.#leading = null
      this.#trailing = null
      this.#subtreeSize = null
      this.#parentDelta = null
      this.#flags = null
      this.#kindIds = null
      this.#occIds = params.occIds ?? null
      this.#rootSlots = null
      this.#attrTexts = null
      this.#syntheticTexts = null
      this.#titleSubtrees = null
      return
    }

    this.#lazyPool = null
    this.#lazyPoolIdx = -1
    this.#loader = null
    this.#lazyBytes = null
    this.#lazyAuxCounts = null
    const buffer = params.buffer!
    const layout = params.layout ?? LEGACY_U32_CHUNK_LAYOUT
    this.#buffer = buffer
    this.#layout = layout
    const cols = params.boundCols ?? bindCompactChunkColumns(buffer, params.rowCount, layout)
    this.#startDelta = cols.startDelta
    this.#width = cols.width
    this.#leading = cols.leading
    this.#trailing = cols.trailing
    this.#subtreeSize = cols.subtreeSize
    this.#parentDelta = cols.parentDelta
    this.#flags = cols.flags
    this.#kindIds = params.kindIds!
    this.#occIds = params.occIds ?? null
    this.#rootSlots = params.rootSlots!
    this.#attrTexts = params.attrTexts && params.attrTexts.size > 0 ? params.attrTexts : null
    this.#syntheticTexts = params.syntheticTexts && params.syntheticTexts.size > 0 ? params.syntheticTexts : null
    this.#titleSubtrees = params.titleSubtrees && params.titleSubtrees.size > 0 ? params.titleSubtrees : null
  }

  [INTERNAL_CHUNK_COLS_SYM](): InternalChunkColumns {
    if (this.#buffer === null) this.#hydrate()
    let c = this.#cachedCols
    if (c === null) {
      c = {
        startDelta: this.#startDelta!,
        width: this.#width!,
        leading: this.#leading!,
        trailing: this.#trailing!,
        subtreeSize: this.#subtreeSize!,
        parentDelta: this.#parentDelta!,
        flags: this.#flags,
        kindIds: this.#kindIds!,
        rootSlots: this.#rootSlots!,
        occIds: this.#occIds,
        attrTexts: this.#attrTexts,
        syntheticTexts: this.#syntheticTexts,
        titleSubtrees: this.#titleSubtrees,
      }
      this.#cachedCols = c
    }
    return c
  }

  #hydrate(): void {
    const pool = this.#lazyPool
    const loader = this.#loader
    if (pool === null && loader === null) return
    const data = pool !== null
      ? pool.decode(this.#lazyPoolIdx, this.rowCount, this.rootCount, this.utf16Width, this.flagsMask)
      : loader!()
    // Retain `#lazyPool` + `#lazyPoolIdx` + `#lazyAuxCounts` so immutable persisted chunks
    // can be bidirectionally dehydrated back to 0 bytes of decoded RAM when off-screen or hibernated!
    if (pool === null) {
      this.#loader = null
      this.#lazyBytes = null
      this.#lazyAuxCounts = null
    }
    this.#buffer = data.buffer
    this.#layout = data.layout
    const cols = bindCompactChunkColumns(data.buffer, this.rowCount, data.layout)
    this.#startDelta = cols.startDelta
    this.#width = cols.width
    this.#leading = cols.leading
    this.#trailing = cols.trailing
    this.#subtreeSize = cols.subtreeSize
    this.#parentDelta = cols.parentDelta
    this.#flags = cols.flags
    this.#kindIds = data.kindIds
    if (this.#occIds === null && data.occIds !== null) this.#occIds = data.occIds
    this.#rootSlots = data.rootSlots
    this.#attrTexts = data.attrTexts && data.attrTexts.size > 0 ? data.attrTexts : null
    this.#syntheticTexts = data.syntheticTexts && data.syntheticTexts.size > 0 ? data.syntheticTexts : null
    this.#titleSubtrees = data.titleSubtrees && data.titleSubtrees.size > 0 ? data.titleSubtrees : null
  }

  /**
   * Release decoded dense TypedArrays & auxiliary maps back to GC while keeping the
   * compact `#lazyPool` wire reference intact. Future reads transparently re-hydrate in ~0.03 ms.
   * Returns estimated dense bytes released (0 if not pool-backed or already dehydrated).
   */
  dehydrate(): number {
    if (this.#buffer === null || this.#lazyPool === null) return 0
    const freed =
      this.#buffer.byteLength +
      (this.#kindIds ? this.#kindIds.byteLength : 0) +
      (this.#rootSlots ? this.#rootSlots.byteLength : 0)
    this.#lazyPool.evict?.(this.#lazyPoolIdx)
    this.#buffer = null
    this.#layout = LEGACY_U32_CHUNK_LAYOUT
    this.#startDelta = null
    this.#width = null
    this.#leading = null
    this.#trailing = null
    this.#subtreeSize = null
    this.#parentDelta = null
    this.#flags = null
    this.#kindIds = null
    this.#rootSlots = null
    this.#attrTexts = null
    this.#syntheticTexts = null
    this.#titleSubtrees = null
    this.#cachedCols = null
    return freed
  }

  get isDehydratable(): boolean { return this.#lazyPool !== null }

  get isHydrated(): boolean { return this.#buffer !== null }

  get byteLength(): number {
    if (this.#buffer === null) {
      const lazy = this.peekLazyBytes()
      return (lazy ? lazy.byteLength : 0) + (this.#occIds ? this.#occIds.byteLength : 0)
    }
    return (
      this.#buffer.byteLength +
      this.#kindIds!.byteLength +
      (this.#occIds ? this.#occIds.byteLength : 0) +
      this.#rootSlots!.byteLength
    )
  }

  /** Internal persistence hook: returns raw lazy payload when unhydrated without decoding. */
  peekLazyBytes(): Uint8Array | null {
    if (this.#buffer !== null) return null
    if (this.#lazyBytes !== null) return this.#lazyBytes
    return this.#lazyPool !== null ? this.#lazyPool.peekBytes(this.#lazyPoolIdx) : null
  }

  startDelta(slot: number): Utf16Offset { if (this.#buffer === null) this.#hydrate(); return this.#startDelta![slot] }
  width(slot: number): Utf16Length { if (this.#buffer === null) this.#hydrate(); return this.#width![slot] }
  leading(slot: number): Utf16Length { if (this.#buffer === null) this.#hydrate(); return this.#leading![slot] }
  trailing(slot: number): Utf16Length { if (this.#buffer === null) this.#hydrate(); return this.#trailing![slot] }
  subtreeSize(slot: number): number { if (this.#buffer === null) this.#hydrate(); return this.#subtreeSize![slot] }
  parentDelta(slot: number): number { if (this.#buffer === null) this.#hydrate(); return this.#parentDelta![slot] }
  flags(slot: number): number { if (this.#buffer === null) this.#hydrate(); return this.#flags !== null ? this.#flags[slot] : 0 }
  kindId(slot: number): number { if (this.#buffer === null) this.#hydrate(); return this.#kindIds![slot] }
  rootSlot(rootIdx: number): number { if (this.#buffer === null) this.#hydrate(); return this.#rootSlots![rootIdx] }
  attrText(slot: number): string | undefined { if (this.#buffer === null) this.#hydrate(); return this.#attrTexts?.get(slot) }
  syntheticText(slot: number): string | undefined { if (this.#buffer === null) this.#hydrate(); return this.#syntheticTexts?.get(slot) }
  titleSubtree(slot: number): VNextSyntaxSnapshot | undefined { if (this.#buffer === null) this.#hydrate(); return this.#titleSubtrees?.get(slot) }

  occurrenceId(slot: number): OccurrenceId {
    if (this.occContiguous) return (this.occMin + slot) as OccurrenceId
    if (this.#buffer === null) this.#hydrate()
    return (this.#occIds === null ? this.occMin + slot : this.#occIds[slot]) as OccurrenceId
  }

  get denseBufferBytes(): number {
    if (this.#buffer === null) {
      const lazy = this.peekLazyBytes()
      return lazy ? lazy.byteLength : 0
    }
    return this.#buffer.byteLength
  }
  get kindAndRootBytes(): number {
    if (this.#buffer === null) return 0
    return this.#kindIds!.byteLength + this.#rootSlots!.byteLength
  }
  get occArrayBytes(): number { return this.#occIds ? this.#occIds.byteLength : 0 }
  get auxAttrCount(): number {
    if (this.#buffer === null) return this.#lazyAuxCounts?.attr ?? 0
    return this.#attrTexts ? this.#attrTexts.size : 0
  }
  get auxSyntheticCount(): number {
    if (this.#buffer === null) return this.#lazyAuxCounts?.syn ?? 0
    return this.#syntheticTexts ? this.#syntheticTexts.size : 0
  }
  get auxTitleCount(): number {
    if (this.#buffer === null) return this.#lazyAuxCounts?.title ?? 0
    return this.#titleSubtrees ? this.#titleSubtrees.size : 0
  }

  findSlotByOccurrenceId(occId: OccurrenceId): number {
    if (occId < this.occMin || occId > this.occMax) return -1
    if (this.occContiguous) {
      const slot = occId - this.occMin
      return slot >= 0 && slot < this.rowCount ? slot : -1
    }
    if (this.#buffer === null) this.#hydrate()
    const arr = this.#occIds
    if (arr === null) {
      const slot = occId - this.occMin
      return slot >= 0 && slot < this.rowCount ? slot : -1
    }
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] === occId) return i
    }
    return -1
  }

  findSlotAtLocalOffset(localOffset: Utf16Offset): number {
    if (this.rowCount === 0) return -1
    if (this.#buffer === null) this.#hydrate()
    const rootSlots = this.#rootSlots!
    const startDelta = this.#startDelta!
    const width = this.#width!
    const subtreeSize = this.#subtreeSize!
    let lo = 0
    let hi = this.rootCount - 1
    let rootIdx = 0
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const slot = rootSlots[mid]
      const s = startDelta[slot]
      const e = s + width[slot]
      if (localOffset < s) hi = mid - 1
      else if (localOffset >= e && mid < this.rootCount - 1) lo = mid + 1
      else { rootIdx = mid; break }
    }
    let cur = rootSlots[rootIdx]
    while (subtreeSize[cur] > 1) {
      const endRow = cur + subtreeSize[cur]
      let child = cur + 1
      let found = -1
      while (child < endRow) {
        const cs = startDelta[child]
        const ce = cs + width[child]
        if (localOffset >= cs && localOffset < ce) { found = child; break }
        child += subtreeSize[child]
      }
      if (found === -1) break
      cur = found
    }
    return cur
  }

  /** A title edit can reparse a chunk without changing any of its nodes. */
  reuseOpenerEditIds(previous: VNextSyntaxChunk, start: number, end: number): VNextSyntaxChunk {
    if (this.rowCount !== previous.rowCount) return this
    if (this.#buffer === null) this.#hydrate()
    if (previous.#buffer === null) previous.#hydrate()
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
      rowCount: this.rowCount,
      rootCount: this.rootCount,
      utf16Width: this.utf16Width,
      blockCount: this.blockCount,
      landmarkCount: this.landmarkCount,
      flagsMask: this.flagsMask,
      extFlagsMask: this.extFlagsMask,
      occMin: previous.occMin,
      occMax: previous.occMax,
      occContiguous: previous.occContiguous,
      occIds: previous.#occIds,
      buffer: this.#buffer!,
      layout: this.#layout,
      boundCols: this[INTERNAL_CHUNK_COLS_SYM](),
      kindIds: this.#kindIds!,
      rootSlots: this.#rootSlots!,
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
    if (hasUnsafeProseSyntaxChar(insertText)) return null
    if (this.#buffer === null) this.#hydrate()

    const startDelta = this.#startDelta!
    const width = this.#width!
    const subtreeSize = this.#subtreeSize!
    const parentDelta = this.#parentDelta!
    const kindIds = this.#kindIds!

    const probeOff = probeStart > 0 && probeStart === this.utf16Width ? probeStart - 1 : probeStart
    const slot = this.findSlotAtLocalOffset(probeOff)
    if (slot < 0 || subtreeSize[slot] !== 1) return null
    if (kindIds[slot] !== VNEXT_KIND_TEXT && kinds[kindIds[slot]] !== 'text') return null
    if (this.#syntheticTexts?.has(slot)) return null

    const leafStart = startDelta[slot]
    const leafWidth = width[slot]
    if (localStart < leafStart || localEnd > leafStart + leafWidth) return null
    if (leafWidth + delta <= 0) return null

    let cur = slot
    while (parentDelta[cur] > 0) {
      cur -= parentDelta[cur]
      const ckid = kindIds[cur]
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
    if (hasRiskyLeafMarker(newSource.slice(from, to))) return null

    const n = this.rowCount
    const nextUtf16Width = this.utf16Width + delta
    let nextBuf: ArrayBuffer
    let nextLayout: CompactChunkLayout = this.#layout
    let boundCols: BoundCompactChunkColumns
    let nextStart: UintArray
    let nextWidth: UintArray

    if (nextLayout.offsetStride === 2 && nextUtf16Width > 0xffff) {
      // Promote offset columns from u16 to u32 when chunk width grows past 64 KB
      nextLayout = { ...nextLayout, offsetStride: 4 }
      const alloc = allocateCompactChunkColumns(n, nextLayout)
      nextBuf = alloc.buffer
      boundCols = alloc
      nextStart = alloc.startDelta
      nextWidth = alloc.width
      nextStart.set(startDelta)
      nextWidth.set(width)
      alloc.leading.set(this.#leading!)
      alloc.trailing.set(this.#trailing!)
      alloc.subtreeSize.set(subtreeSize)
      alloc.parentDelta.set(parentDelta)
      if (alloc.flags && this.#flags) alloc.flags.set(this.#flags)
    } else {
      nextBuf = this.#buffer!.slice(0)
      boundCols = bindCompactChunkColumns(nextBuf, n, nextLayout)
      nextStart = boundCols.startDelta
      nextWidth = boundCols.width
    }

    nextWidth[slot] += delta
    let anc = slot
    while (parentDelta[anc] > 0) {
      anc -= parentDelta[anc]
      nextWidth[anc] += delta
    }
    for (let j = slot + 1; j < n; j++) nextStart[j] += delta

    const patched = new VNextSyntaxChunk({
      rowCount: this.rowCount,
      rootCount: this.rootCount,
      utf16Width: nextUtf16Width,
      blockCount: this.blockCount,
      landmarkCount: this.landmarkCount,
      flagsMask: this.flagsMask,
      extFlagsMask: this.extFlagsMask,
      occMin: this.occMin,
      occMax: this.occMax,
      occContiguous: this.occContiguous,
      buffer: nextBuf,
      layout: nextLayout,
      boundCols,
      kindIds,
      occIds: this.#occIds,
      rootSlots: this.#rootSlots!,
      attrTexts: this.#attrTexts,
      syntheticTexts: this.#syntheticTexts,
      titleSubtrees: this.#titleSubtrees,
    })
    patched.#checkedProseSlot = slot
    return patched
  }

  /**
   * Immutable CoW patch for an interior text edit strictly inside a closed raw block
   * (`[code]...[/code]`, `[imagemap]...[/imagemap]`, `[raw]...[/raw]`) preserving 100%
   * of OccurrenceIds and token monoids with zero full-document reparse.
   */
  tryPatchRawBodyLeaf(
    localStart: Utf16Offset,
    localEnd: Utf16Offset,
    delta: number,
    insertText: string,
    prevSource: SourceReader,
    chunkBaseOffset: Utf16Offset,
    kinds: readonly string[],
    outerClosedRawContainer: boolean,
    probeStart = localStart,
  ): VNextSyntaxChunk | null {
    if (this.rowCount === 0) return null
    if (hasUnsafeRawBodyChar(insertText)) return null
    if (localEnd > localStart && hasUnsafeRawBodyChar(prevSource.slice(chunkBaseOffset + localStart, chunkBaseOffset + localEnd))) {
      return null
    }
    if (this.#buffer === null) this.#hydrate()

    const startDelta = this.#startDelta!
    const width = this.#width!
    const trailing = this.#trailing!
    const subtreeSize = this.#subtreeSize!
    const parentDelta = this.#parentDelta!
    const kindIds = this.#kindIds!

    const probeOff = probeStart > 0 && probeStart === this.utf16Width ? probeStart - 1 : probeStart
    const slot = this.findSlotAtLocalOffset(probeOff)
    if (slot < 0 || subtreeSize[slot] !== 1) return null
    if (kindIds[slot] !== VNEXT_KIND_TEXT && kinds[kindIds[slot]] !== 'text') return null
    if (this.#syntheticTexts?.has(slot)) return null

    const leafStart = startDelta[slot]
    const leafWidth = width[slot]
    if (localStart < leafStart || localEnd > leafStart + leafWidth) return null
    if (leafWidth + delta <= 0) return null

    let insideClosedRaw = outerClosedRawContainer
    let cur = slot
    while (parentDelta[cur] > 0) {
      cur -= parentDelta[cur]
      const ckid = kindIds[cur]
      const isRawKind =
        ckid === VNEXT_KIND_CODE ||
        ckid === VNEXT_KIND_IMAGEMAP ||
        ckid === VNEXT_KIND_RAW
      if (isRawKind) {
        if (trailing[cur] === 0) return null
        insideClosedRaw = true
        continue
      }
      if (ckid < UNSAFE_PROSE_KIND_TABLE.length ? UNSAFE_PROSE_KIND_TABLE[ckid] === 1 : UNSAFE_PROSE_ANCESTORS.has(kinds[ckid])) {
        return null
      }
    }
    if (!insideClosedRaw) return null

    const n = this.rowCount
    const nextUtf16Width = this.utf16Width + delta
    let nextBuf: ArrayBuffer
    let nextLayout: CompactChunkLayout = this.#layout
    let boundCols: BoundCompactChunkColumns
    let nextStart: UintArray
    let nextWidth: UintArray

    if (nextLayout.offsetStride === 2 && nextUtf16Width > 0xffff) {
      nextLayout = { ...nextLayout, offsetStride: 4 }
      const alloc = allocateCompactChunkColumns(n, nextLayout)
      nextBuf = alloc.buffer
      boundCols = alloc
      nextStart = alloc.startDelta
      nextWidth = alloc.width
      nextStart.set(startDelta)
      nextWidth.set(width)
      alloc.leading.set(this.#leading!)
      alloc.trailing.set(trailing)
      alloc.subtreeSize.set(subtreeSize)
      alloc.parentDelta.set(parentDelta)
      if (alloc.flags && this.#flags) alloc.flags.set(this.#flags)
    } else {
      nextBuf = this.#buffer!.slice(0)
      boundCols = bindCompactChunkColumns(nextBuf, n, nextLayout)
      nextStart = boundCols.startDelta
      nextWidth = boundCols.width
    }

    nextWidth[slot] += delta
    let anc = slot
    while (parentDelta[anc] > 0) {
      anc -= parentDelta[anc]
      nextWidth[anc] += delta
    }
    for (let j = slot + 1; j < n; j++) nextStart[j] += delta

    return new VNextSyntaxChunk({
      rowCount: this.rowCount,
      rootCount: this.rootCount,
      utf16Width: nextUtf16Width,
      blockCount: this.blockCount,
      landmarkCount: this.landmarkCount,
      flagsMask: this.flagsMask,
      extFlagsMask: this.extFlagsMask,
      occMin: this.occMin,
      occMax: this.occMax,
      occContiguous: this.occContiguous,
      buffer: nextBuf,
      layout: nextLayout,
      boundCols,
      kindIds,
      occIds: this.#occIds,
      rootSlots: this.#rootSlots!,
      attrTexts: this.#attrTexts,
      syntheticTexts: this.#syntheticTexts,
      titleSubtrees: this.#titleSubtrees,
    })
  }

  /**
   * Immutable zero-lex, zero-parse CoW fast-path for single `'\n'` (Enter) insertions
   * inside a safe interior text leaf or immediately after an existing `spacing`/`empty_line`
   * within a non-paragraph, non-document container (e.g. `[box]`, `[quote]`, `[color]`, `[b]`).
   * Preserves 100% of untouched OccurrenceIds and automatically performs a balanced 50/50 split
   * when adding 1-2 rows would exceed `chunkCapacity`.
   */
  tryPatchNewlineInTextLeaf(
    localPos: Utf16Offset,
    newSource: SourceReader,
    chunkBaseOffset: Utf16Offset,
    kinds: readonly string[],
    chunkCapacity: number,
    occAlloc: BoundedIdAllocator<OccurrenceId>,
  ): { readonly chunks: readonly VNextSyntaxChunk[]; readonly tokenCountDelta: number } | null {
    if (this.rowCount === 0 || localPos <= 0 || localPos >= this.utf16Width) return null
    if (this.#buffer === null) this.#hydrate()
    // Keep sparse maps simple: fall back to local splice if this chunk has sparse aux maps.
    if (this.#attrTexts !== null || this.#syntheticTexts !== null || this.#titleSubtrees !== null) return null

    const startDelta = this.#startDelta!
    const width = this.#width!
    const leading = this.#leading!
    const trailing = this.#trailing!
    const subtreeSize = this.#subtreeSize!
    const parentDelta = this.#parentDelta!
    const kindIds = this.#kindIds!
    const oldFlags = this.#flags

    const slot = this.findSlotAtLocalOffset(localPos)
    if (slot < 0 || parentDelta[slot] === 0) return null

    const parentSlot = slot - parentDelta[slot]
    // Verify all ancestors up to chunk root are safe (never paragraph, document, or unsafe prose ancestors).
    let anc = slot
    let rootSlot = slot
    while (parentDelta[anc] > 0) {
      anc -= parentDelta[anc]
      rootSlot = anc
      const ak = kindIds[anc]
      if (ak === VNEXT_KIND_PARAGRAPH || ak === VNEXT_KIND_DOCUMENT) return null
      const akName = kinds[ak]
      if (akName === 'heading' || akName === 'list' || akName === 'ordered_list' || akName === 'list_item') return null
      if (ak < UNSAFE_PROSE_KIND_TABLE.length ? UNSAFE_PROSE_KIND_TABLE[ak] === 1 : UNSAFE_PROSE_ANCESTORS.has(akName)) {
        return null
      }
    }

    const absPos = chunkBaseOffset + localPos
    const prevCh = newSource.charCodeAt(absPos - 1)
    const nextCh = newSource.charCodeAt(absPos + 1)
    if (prevCh === 13 || nextCh === 13) return null // avoid CRLF merging

    const slotStart = startDelta[slot]
    const slotWidth = width[slot]
    let mode: 1 | 2 = 1 // 1 = split text leaf (+2 rows), 2 = insert empty_line after spacing/empty_line (+1 row)
    if (
      subtreeSize[slot] === 1 &&
      kindIds[slot] === VNEXT_KIND_TEXT &&
      localPos > slotStart &&
      localPos < slotStart + slotWidth
    ) {
      if (prevCh === 10 || nextCh === 10) return null
      if (oldFlags !== null && oldFlags[slot] !== 0) return null
      const absLeafStart = chunkBaseOffset + slotStart
      if (hasRiskyLeafMarker(newSource.slice(absLeafStart, absLeafStart + slotWidth + 1))) return null
      mode = 1
    } else if (
      localPos === slotStart &&
      slot > 0 &&
      prevCh === 10 &&
      subtreeSize[slot - 1] === 1 &&
      parentDelta[slot - 1] > 0 &&
      (slot - 1) - parentDelta[slot - 1] === parentSlot &&
      (kindIds[slot - 1] === VNEXT_KIND_SPACING || kindIds[slot - 1] === VNEXT_KIND_EMPTY_LINE)
    ) {
      mode = 2
    } else {
      return null
    }

    const addedRows = mode === 1 ? 2 : 1
    const n = this.rowCount

    // If inserting would overflow chunkCapacity, perform a clean balanced 50/50 split on roots first!
    if (n + addedRows > chunkCapacity) {
      if (this.rootCount <= 1) return null
      const rootSlots = this.#rootSlots!
      const midRoot = this.rootCount >> 1
      const isBlockFn = (id: number) => id < VNEXT_BUILTIN_KIND_NAMES.length
        ? VNEXT_KIND_IS_COUNTED_BLOCK[id] === 1 : isVNextCountedBlockKind(kinds[id]) > 0
      const isLandmarkFn = (id: number) => id < VNEXT_BUILTIN_KIND_NAMES.length
        ? VNEXT_KIND_IS_LANDMARK[id] === 1 : isVNextLandmarkKind(kinds[id]) > 0
      const left = this.sliceRoots(0, midRoot, isBlockFn, isLandmarkFn)
      const right = this.sliceRoots(midRoot, this.rootCount, isBlockFn, isLandmarkFn)
      if (localPos < left.utf16Width) {
        const res = left.tryPatchNewlineInTextLeaf(localPos, newSource, chunkBaseOffset, kinds, chunkCapacity, occAlloc)
        if (!res) return null
        return { chunks: [...res.chunks, right], tokenCountDelta: res.tokenCountDelta }
      } else {
        const res = right.tryPatchNewlineInTextLeaf(
          localPos - left.utf16Width, newSource, chunkBaseOffset + left.utf16Width, kinds, chunkCapacity, occAlloc,
        )
        if (!res) return null
        return { chunks: [left, ...res.chunks], tokenCountDelta: res.tokenCountDelta }
      }
    }

    const nextN = n + addedRows
    const nextUtf16Width = this.utf16Width + 1
    let nextFlagsMask = this.flagsMask | VNEXT_FLAG_HAS_NEWLINE
    // Check if any ancestor is a counted block -> sets VNEXT_FLAG_HAS_MULTILINE_BLOCK
    let ancCheck = slot
    while (parentDelta[ancCheck] > 0) {
      ancCheck -= parentDelta[ancCheck]
      const ak = kindIds[ancCheck]
      if (ak < VNEXT_BUILTIN_KIND_NAMES.length ? VNEXT_KIND_IS_COUNTED_BLOCK[ak] === 1 : isVNextCountedBlockKind(kinds[ak]) > 0) {
        nextFlagsMask |= VNEXT_FLAG_HAS_MULTILINE_BLOCK
      }
    }

    const maxLT = this.#layout.ltStride === 1 ? 0xff : this.#layout.ltStride === 2 ? 0xffff : 0x10000
    const nextLayout = computeCompactChunkLayout(nextN, nextUtf16Width, maxLT, nextFlagsMask)
    const alloc = allocateCompactChunkColumns(nextN, nextLayout)
    const { buffer: nextBuf, startDelta: nStart, width: nWidth, leading: nLead, trailing: nTrail, subtreeSize: nSub, parentDelta: nPar, flags: nFlags } = alloc
    const nKinds = kindIds instanceof Uint8Array ? new Uint8Array(nextN) : new Uint16Array(nextN)
    const nOcc = new Uint32Array(nextN)
    const oldOccIds = this.#occIds
    const oldOccMin = this.occMin

    const insPos = mode === 1 ? slot + 1 : slot
    // 1) Copy prefix [0..insPos-1]
    for (let j = 0; j < insPos; j++) {
      nStart[j] = startDelta[j]
      nWidth[j] = width[j]
      nLead[j] = leading[j]
      nTrail[j] = trailing[j]
      nSub[j] = subtreeSize[j]
      nPar[j] = parentDelta[j]
      if (nFlags !== null) nFlags[j] = oldFlags !== null ? oldFlags[j] : 0
      nKinds[j] = kindIds[j]
      nOcc[j] = oldOccIds !== null ? oldOccIds[j] : oldOccMin + j
    }

    // 2) Emit inserted row(s)
    const newOccStart = occAlloc.allocateRangeStart(addedRows)
    if (mode === 1) {
      const leftW = localPos - slotStart
      const rightW = slotWidth - leftW
      nWidth[slot] = leftW
      // spacing at slot + 1
      const spSlot = slot + 1
      nStart[spSlot] = localPos
      nWidth[spSlot] = 1
      nLead[spSlot] = 0
      nTrail[spSlot] = 0
      nSub[spSlot] = 1
      nPar[spSlot] = spSlot - parentSlot
      if (nFlags !== null) nFlags[spSlot] = VNEXT_FLAG_HAS_NEWLINE
      nKinds[spSlot] = VNEXT_KIND_SPACING
      nOcc[spSlot] = newOccStart
      // right text at slot + 2
      const rtSlot = slot + 2
      nStart[rtSlot] = localPos + 1
      nWidth[rtSlot] = rightW
      nLead[rtSlot] = 0
      nTrail[rtSlot] = 0
      nSub[rtSlot] = 1
      nPar[rtSlot] = rtSlot - parentSlot
      if (nFlags !== null) nFlags[rtSlot] = 0
      nKinds[rtSlot] = VNEXT_KIND_TEXT
      nOcc[rtSlot] = newOccStart + 1
    } else {
      // empty_line at insPos (= slot)
      nStart[insPos] = localPos
      nWidth[insPos] = 1
      nLead[insPos] = 0
      nTrail[insPos] = 0
      nSub[insPos] = 1
      nPar[insPos] = insPos - parentSlot
      if (nFlags !== null) nFlags[insPos] = VNEXT_FLAG_HAS_NEWLINE
      nKinds[insPos] = VNEXT_KIND_EMPTY_LINE
      nOcc[insPos] = newOccStart
    }

    // 3) Copy suffix [insPos..n-1] shifted by +addedRows and +1 offset
    for (let j = insPos; j < n; j++) {
      const dst = j + addedRows
      nStart[dst] = startDelta[j] + 1
      nWidth[dst] = width[j]
      nLead[dst] = leading[j]
      nTrail[dst] = trailing[j]
      nSub[dst] = subtreeSize[j]
      const oldPd = parentDelta[j]
      nPar[dst] = oldPd === 0 ? 0 : (j - oldPd < insPos ? oldPd + addedRows : oldPd)
      if (nFlags !== null) nFlags[dst] = oldFlags !== null ? oldFlags[j] : 0
      nKinds[dst] = kindIds[j]
      nOcc[dst] = oldOccIds !== null ? oldOccIds[j] : oldOccMin + j
    }

    // 4) Update ancestors (all strictly < insPos, so their indices did NOT move!)
    let cur = slot
    while (parentDelta[cur] > 0) {
      cur -= parentDelta[cur]
      nWidth[cur] += 1
      nSub[cur] += addedRows
      if (nFlags !== null) {
        const ak = kindIds[cur]
        const isBlk = ak < VNEXT_BUILTIN_KIND_NAMES.length
          ? VNEXT_KIND_IS_COUNTED_BLOCK[ak] === 1
          : isVNextCountedBlockKind(kinds[ak]) > 0
        nFlags[cur] |= isBlk ? (VNEXT_FLAG_HAS_NEWLINE | VNEXT_FLAG_HAS_MULTILINE_BLOCK) : VNEXT_FLAG_HAS_NEWLINE
      }
    }

    // 5) Shift rootSlots after rootSlot
    const oldRootSlots = this.#rootSlots!
    const rCount = this.rootCount
    const nRootSlots = allocateCompactUintArray(rCount, nextN)
    for (let r = 0; r < rCount; r++) {
      const rs = oldRootSlots[r]
      nRootSlots[r] = rs > rootSlot ? rs + addedRows : rs
    }

    const newOccEnd = (newOccStart + addedRows - 1) as OccurrenceId
    const nextOccMin = (newOccStart < this.occMin ? newOccStart : this.occMin) as OccurrenceId
    const nextOccMax = (newOccEnd > this.occMax ? newOccEnd : this.occMax) as OccurrenceId

    const patched = new VNextSyntaxChunk({
      rowCount: nextN,
      rootCount: rCount,
      utf16Width: nextUtf16Width,
      blockCount: this.blockCount,
      landmarkCount: this.landmarkCount,
      flagsMask: nextFlagsMask,
      extFlagsMask: this.extFlagsMask,
      occMin: nextOccMin,
      occMax: nextOccMax,
      occContiguous: false,
      buffer: nextBuf,
      layout: nextLayout,
      boundCols: alloc,
      kindIds: nKinds,
      occIds: nOcc,
      rootSlots: nRootSlots,
      attrTexts: null,
      syntheticTexts: null,
      titleSubtrees: null,
    })
    return { chunks: [patched], tokenCountDelta: addedRows }
  }

  /**
   * Slice a contiguous range of top-level roots [fromRoot, toRoot) into a new immutable SyntaxChunk
   * while preserving 100% of OccurrenceIds, attrs, syntheticTexts, and titleSubtrees.
   */
  sliceRoots(fromRoot: number, toRoot: number, isBlockFn: (kindId: number) => boolean, isLandmarkFn: (kindId: number) => boolean): VNextSyntaxChunk {
    if (this.#buffer === null) this.#hydrate()
    const srcRootSlots = this.#rootSlots!
    const srcStart = this.#startDelta!
    const srcWidth = this.#width!
    const srcLeading = this.#leading!
    const srcTrailing = this.#trailing!
    const srcSubtree = this.#subtreeSize!
    const srcParent = this.#parentDelta!
    const srcFlags = this.#flags
    const srcKinds = this.#kindIds!

    const startSlot = srcRootSlots[fromRoot]
    const endSlot = toRoot < this.rootCount ? srcRootSlots[toRoot] : this.rowCount
    const n = endSlot - startSlot
    const baseStart = srcStart[startSlot]
    const rCount = toRoot - fromRoot

    let totalWidth = 0
    for (let r = 0; r < rCount; r++) {
      totalWidth += srcWidth[srcRootSlots[fromRoot + r]]
    }
    let maxLT = 0
    let maxKind = 0
    let flagsMask = 0
    for (let i = 0; i < n; i++) {
      const old = startSlot + i
      const l = srcLeading[old]
      const t = srcTrailing[old]
      if (l > maxLT) maxLT = l
      if (t > maxLT) maxLT = t
      const k = srcKinds[old]
      if (k > maxKind) maxKind = k
      if (srcFlags !== null) flagsMask |= srcFlags[old]
    }

    const layout = computeCompactChunkLayout(n, totalWidth, maxLT, flagsMask)
    const alloc = allocateCompactChunkColumns(n, layout)
    const { buffer, startDelta: sDelta, width, leading, trailing, subtreeSize: subtree, parentDelta: parent, flags } = alloc
    const kindIds = maxKind <= 0xff ? new Uint8Array(n) : new Uint16Array(n)
    const rootSlots = allocateCompactUintArray(rCount, n)
    const occIdsArr = this.#occIds ? new Uint32Array(n) : null

    let attrTexts: Map<number, string> | null = null
    let syntheticTexts: Map<number, string> | null = null
    let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null

    let blockCount = 0
    let landmarkCount = 0
    let occMin = 0xffffffff
    let occMax = 0
    let contiguous = true

    for (let r = 0; r < rCount; r++) {
      rootSlots[r] = srcRootSlots[fromRoot + r] - startSlot
    }

    for (let i = 0; i < n; i++) {
      const old = startSlot + i
      sDelta[i] = srcStart[old] - baseStart
      width[i] = srcWidth[old]
      leading[i] = srcLeading[old]
      trailing[i] = srcTrailing[old]
      subtree[i] = srcSubtree[old]
      parent[i] = srcParent[old]
      if (flags !== null) flags[i] = srcFlags !== null ? srcFlags[old] : 0
      const kid = srcKinds[old]
      kindIds[i] = kid
      if (isBlockFn(kid)) blockCount++
      if (isLandmarkFn(kid)) landmarkCount++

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

    let sliceExt = this.extFlagsMask
    if (syntheticTexts === null) sliceExt &= ~VNEXT_EXT_HAS_SYNTHETIC
    if (titleSubtrees === null) sliceExt &= ~VNEXT_EXT_HAS_RICH_TITLE

    return new VNextSyntaxChunk({
      rowCount: n,
      rootCount: rCount,
      utf16Width: totalWidth,
      blockCount,
      landmarkCount,
      flagsMask,
      extFlagsMask: sliceExt,
      occMin: (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId,
      occMax: occMax as OccurrenceId,
      occContiguous: contiguous,
      buffer,
      layout,
      boundCols: alloc,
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
    if (left.#buffer === null) left.#hydrate()
    if (right.#buffer === null) right.#hydrate()
    const nL = left.rowCount
    const nR = right.rowCount
    const n = nL + nR
    const rCount = left.rootCount + right.rootCount
    const totalWidth = left.utf16Width + right.utf16Width
    const flagsMask = left.flagsMask | right.flagsMask

    let maxLT = 0
    let maxKind = 0
    for (let i = 0; i < nL; i++) {
      const l = left.leading(i); if (l > maxLT) maxLT = l
      const t = left.trailing(i); if (t > maxLT) maxLT = t
      const k = left.kindId(i); if (k > maxKind) maxKind = k
    }
    for (let i = 0; i < nR; i++) {
      const l = right.leading(i); if (l > maxLT) maxLT = l
      const t = right.trailing(i); if (t > maxLT) maxLT = t
      const k = right.kindId(i); if (k > maxKind) maxKind = k
    }

    const layout = computeCompactChunkLayout(n, totalWidth, maxLT, flagsMask)
    const alloc = allocateCompactChunkColumns(n, layout)
    const { buffer, startDelta: sDelta, width, leading, trailing, subtreeSize: subtree, parentDelta: parent, flags } = alloc
    const kindIds = maxKind <= 0xff ? new Uint8Array(n) : new Uint16Array(n)
    const rootSlots = allocateCompactUintArray(rCount, n)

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
      if (flags !== null) flags[i] = left.flags(i)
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
      if (flags !== null) flags[dst] = right.flags(i)
      kindIds[dst] = right.kindId(i)
      if (occIds) occIds[dst] = right.occurrenceId(i)
      const a = right.attrText(i); if (a !== undefined) (attrTexts ??= new Map()).set(dst, a)
      const s = right.syntheticText(i); if (s !== undefined) (syntheticTexts ??= new Map()).set(dst, s)
      const t = right.titleSubtree(i); if (t !== undefined) (titleSubtrees ??= new Map()).set(dst, t)
    }

    return new VNextSyntaxChunk({
      rowCount: n,
      rootCount: rCount,
      utf16Width: totalWidth,
      blockCount: left.blockCount + right.blockCount,
      landmarkCount: left.landmarkCount + right.landmarkCount,
      flagsMask,
      extFlagsMask: left.extFlagsMask | right.extFlagsMask,
      occMin: Math.min(left.occMin, right.occMin) as OccurrenceId,
      occMax: Math.max(left.occMax, right.occMax) as OccurrenceId,
      occContiguous: contiguous,
      buffer,
      layout,
      boundCols: alloc,
      kindIds,
      occIds,
      rootSlots,
      attrTexts,
      syntheticTexts,
      titleSubtrees,
    })
  }

  /**
   * Single-allocation CoW replacement of root range `[fromRoot, toRoot)` with `mid`.
   * Replaces 4 intermediate chunk allocations (`sliceRoots` x2 + `merge` x2) with 1 compact pass.
   */
  replaceRootRange(
    fromRoot: number,
    toRoot: number,
    mid: VNextSyntaxChunk,
    isBlockFn: (kindId: number) => boolean,
    isLandmarkFn: (kindId: number) => boolean,
  ): VNextSyntaxChunk {
    if (this.#buffer === null) this.#hydrate()
    if (mid.#buffer === null) mid.#hydrate()
    const srcRootSlots = this.#rootSlots!
    const srcStart = this.#startDelta!
    const srcWidth = this.#width!
    const srcLeading = this.#leading!
    const srcTrailing = this.#trailing!
    const srcSubtree = this.#subtreeSize!
    const srcParent = this.#parentDelta!
    const srcFlags = this.#flags
    const srcKinds = this.#kindIds!

    const midStart = mid.#startDelta!
    const midWidth = mid.#width!
    const midLeading = mid.#leading!
    const midTrailing = mid.#trailing!
    const midSubtree = mid.#subtreeSize!
    const midParent = mid.#parentDelta!
    const midFlags = mid.#flags
    const midKinds = mid.#kindIds!
    const midRootSlots = mid.#rootSlots!

    const startSlot = srcRootSlots[fromRoot]
    const endSlot = toRoot < this.rootCount ? srcRootSlots[toRoot] : this.rowCount
    const preRows = startSlot
    const midRows = mid.rowCount
    const sufRows = this.rowCount - endSlot
    const n = preRows + midRows + sufRows
    const rCount = fromRoot + mid.rootCount + (this.rootCount - toRoot)

    const midBaseOff = startSlot < this.rowCount ? srcStart[startSlot] : this.utf16Width
    const oldEndOff = endSlot < this.rowCount ? srcStart[endSlot] : this.utf16Width
    const replacedWidth = oldEndOff - midBaseOff
    const widthDelta = mid.utf16Width - replacedWidth
    const totalWidth = this.utf16Width + widthDelta
    const flagsMask = this.flagsMask | mid.flagsMask

    let maxLT = 0
    let maxKind = 0
    for (let i = 0; i < preRows; i++) {
      const l = srcLeading[i]; if (l > maxLT) maxLT = l
      const t = srcTrailing[i]; if (t > maxLT) maxLT = t
      const k = srcKinds[i]; if (k > maxKind) maxKind = k
    }
    for (let i = 0; i < midRows; i++) {
      const l = midLeading[i]; if (l > maxLT) maxLT = l
      const t = midTrailing[i]; if (t > maxLT) maxLT = t
      const k = midKinds[i]; if (k > maxKind) maxKind = k
    }
    for (let i = endSlot; i < this.rowCount; i++) {
      const l = srcLeading[i]; if (l > maxLT) maxLT = l
      const t = srcTrailing[i]; if (t > maxLT) maxLT = t
      const k = srcKinds[i]; if (k > maxKind) maxKind = k
    }

    let removedBlocks = 0
    let removedLandmarks = 0
    for (let i = startSlot; i < endSlot; i++) {
      const k = srcKinds[i]
      if (isBlockFn(k)) removedBlocks++
      if (isLandmarkFn(k)) removedLandmarks++
    }

    const layout = computeCompactChunkLayout(n, totalWidth, maxLT, flagsMask)
    const alloc = allocateCompactChunkColumns(n, layout)
    const { buffer, startDelta: sDelta, width, leading, trailing, subtreeSize: subtree, parentDelta: parent, flags } = alloc
    const kindIds = maxKind <= 0xff ? new Uint8Array(n) : new Uint16Array(n)
    const rootSlots = allocateCompactUintArray(rCount, n)
    const occIds = new Uint32Array(n)

    for (let r = 0; r < fromRoot; r++) rootSlots[r] = srcRootSlots[r]
    for (let r = 0; r < mid.rootCount; r++) rootSlots[fromRoot + r] = preRows + midRootSlots[r]
    const sufSlotShift = preRows + midRows - endSlot
    for (let r = toRoot; r < this.rootCount; r++) rootSlots[fromRoot + mid.rootCount + (r - toRoot)] = srcRootSlots[r] + sufSlotShift

    let attrTexts: Map<number, string> | null = null
    let syntheticTexts: Map<number, string> | null = null
    let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null
    const srcAttrs = this.#attrTexts
    const srcSyns = this.#syntheticTexts
    const srcTitles = this.#titleSubtrees
    const midAttrs = mid.#attrTexts
    const midSyns = mid.#syntheticTexts
    const midTitles = mid.#titleSubtrees

    let occMin = 0xffffffff
    let occMax = 0
    for (let i = 0; i < preRows; i++) {
      sDelta[i] = srcStart[i]
      width[i] = srcWidth[i]
      leading[i] = srcLeading[i]
      trailing[i] = srcTrailing[i]
      subtree[i] = srcSubtree[i]
      parent[i] = srcParent[i]
      if (flags !== null) flags[i] = srcFlags !== null ? srcFlags[i] : 0
      kindIds[i] = srcKinds[i]
      const occ = this.occurrenceId(i)
      occIds[i] = occ
      if (occ < occMin) occMin = occ
      if (occ > occMax) occMax = occ
    }
    for (let i = 0; i < midRows; i++) {
      const dst = preRows + i
      sDelta[dst] = midBaseOff + midStart[i]
      width[dst] = midWidth[i]
      leading[dst] = midLeading[i]
      trailing[dst] = midTrailing[i]
      subtree[dst] = midSubtree[i]
      parent[dst] = midParent[i]
      if (flags !== null) flags[dst] = midFlags !== null ? midFlags[i] : 0
      kindIds[dst] = midKinds[i]
      const occ = mid.occurrenceId(i)
      occIds[dst] = occ
      if (occ < occMin) occMin = occ
      if (occ > occMax) occMax = occ
    }
    for (let i = endSlot; i < this.rowCount; i++) {
      const dst = i + sufSlotShift
      sDelta[dst] = srcStart[i] + widthDelta
      width[dst] = srcWidth[i]
      leading[dst] = srcLeading[i]
      trailing[dst] = srcTrailing[i]
      subtree[dst] = srcSubtree[i]
      parent[dst] = srcParent[i]
      if (flags !== null) flags[dst] = srcFlags !== null ? srcFlags[i] : 0
      kindIds[dst] = srcKinds[i]
      const occ = this.occurrenceId(i)
      occIds[dst] = occ
      if (occ < occMin) occMin = occ
      if (occ > occMax) occMax = occ
    }

    if (srcAttrs !== null) {
      for (const [k, v] of srcAttrs) {
        if (k < startSlot) (attrTexts ??= new Map()).set(k, v)
        else if (k >= endSlot) (attrTexts ??= new Map()).set(k + sufSlotShift, v)
      }
    }
    if (midAttrs !== null) {
      for (const [k, v] of midAttrs) (attrTexts ??= new Map()).set(preRows + k, v)
    }
    if (srcSyns !== null) {
      for (const [k, v] of srcSyns) {
        if (k < startSlot) (syntheticTexts ??= new Map()).set(k, v)
        else if (k >= endSlot) (syntheticTexts ??= new Map()).set(k + sufSlotShift, v)
      }
    }
    if (midSyns !== null) {
      for (const [k, v] of midSyns) (syntheticTexts ??= new Map()).set(preRows + k, v)
    }
    if (srcTitles !== null) {
      for (const [k, v] of srcTitles) {
        if (k < startSlot) (titleSubtrees ??= new Map()).set(k, v)
        else if (k >= endSlot) (titleSubtrees ??= new Map()).set(k + sufSlotShift, v)
      }
    }
    if (midTitles !== null) {
      for (const [k, v] of midTitles) (titleSubtrees ??= new Map()).set(preRows + k, v)
    }

    let ext = this.extFlagsMask | mid.extFlagsMask
    if (syntheticTexts === null) ext &= ~VNEXT_EXT_HAS_SYNTHETIC
    if (titleSubtrees === null) ext &= ~VNEXT_EXT_HAS_RICH_TITLE

    return new VNextSyntaxChunk({
      rowCount: n,
      rootCount: rCount,
      utf16Width: totalWidth,
      blockCount: this.blockCount - removedBlocks + mid.blockCount,
      landmarkCount: this.landmarkCount - removedLandmarks + mid.landmarkCount,
      flagsMask,
      extFlagsMask: ext,
      occMin: (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId,
      occMax: occMax as OccurrenceId,
      occContiguous: false,
      buffer,
      layout,
      boundCols: alloc,
      kindIds,
      occIds,
      rootSlots,
      attrTexts,
      syntheticTexts,
      titleSubtrees,
    })
  }

  /** Export canonical 7xUint32 column layout for v1 binary compatibility or external callers. */
  cloneBuffer(): ArrayBuffer {
    if (this.#buffer === null) this.#hydrate()
    return this.#buffer!.slice(0)
  }

  /** Export canonical 7xUint32 column layout (rowCount * 28 bytes) for legacy v1 persistence. */
  exportLegacyU32Buffer(): ArrayBuffer {
    if (this.#buffer === null) this.#hydrate()
    const n = this.rowCount
    if (
      this.#layout.offsetStride === 4 &&
      this.#layout.ltStride === 4 &&
      this.#layout.rowStride === 4 &&
      this.#layout.flagsStride === 4
    ) {
      return this.#buffer!.slice(0)
    }
    const out = new ArrayBuffer(n * 7 * U32_BYTES)
    new Uint32Array(out, 0 * n * U32_BYTES, n).set(this.#startDelta!)
    new Uint32Array(out, 1 * n * U32_BYTES, n).set(this.#width!)
    new Uint32Array(out, 2 * n * U32_BYTES, n).set(this.#leading!)
    new Uint32Array(out, 3 * n * U32_BYTES, n).set(this.#trailing!)
    new Uint32Array(out, 4 * n * U32_BYTES, n).set(this.#subtreeSize!)
    new Uint32Array(out, 5 * n * U32_BYTES, n).set(this.#parentDelta!)
    if (this.#flags !== null) new Uint32Array(out, 6 * n * U32_BYTES, n).set(this.#flags)
    return out
  }

  checksum(): number {
    if (this.#buffer === null) this.#hydrate()
    const bytes = new Uint8Array(this.#buffer!)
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
  readonly extFlagsMask: number
  readonly directChildCount: number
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
    let extFlagsMask = 0
    let directChildCount = 0
    let occMin = 0xffffffff
    let occMax = 0
    let occDisjoint = true
    let prevMax = -1
    let chunkCount = 0

    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      utf16Width += c.utf16Width
      if (c.kind === 'chunk') {
        nodeCount += c.rowCount
        directChildCount += c.rootCount
        chunkCount += 1
      } else if (c.kind === 'container') {
        nodeCount += c.nodeCount
        directChildCount += 1
        chunkCount += c.chunkCount
        if (!c.occDisjoint) occDisjoint = false
      } else {
        nodeCount += c.nodeCount
        directChildCount += c.directChildCount
        chunkCount += c.chunkCount
        if (!c.occDisjoint) occDisjoint = false
      }
      blockCount += c.blockCount
      landmarkCount += c.landmarkCount
      flagsMask |= c.flagsMask
      extFlagsMask |= c.extFlagsMask
      if (c.occMin < occMin) occMin = c.occMin
      if (c.occMax > occMax) occMax = c.occMax
      if (c.occMin <= prevMax) occDisjoint = false
      if (c.occMax > prevMax) prevMax = c.occMax
    }

    this.utf16Width = utf16Width
    this.nodeCount = nodeCount
    this.blockCount = blockCount
    this.landmarkCount = landmarkCount
    this.flagsMask = flagsMask
    this.extFlagsMask = extFlagsMask
    this.directChildCount = directChildCount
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
  readonly selfExtFlags: number
  readonly attrText: string | undefined
  readonly syntheticText: string | undefined
  readonly body: VNextChildBranch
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

  #titleSubtree: VNextSyntaxSnapshot | undefined
  #lazyTitleDecoder: LazyTitleDecoder | null
  #lazyTitleBytes: Uint8Array | null

  constructor(params: {
    occurrenceId: OccurrenceId
    kindId: number
    leading: Utf16Length
    trailing: Utf16Length
    selfFlags: number
    selfExtFlags?: number
    isBlock: boolean
    isLandmark: boolean
    attrText?: string
    syntheticText?: string
    titleSubtree?: VNextSyntaxSnapshot
    lazyTitleDecoder?: LazyTitleDecoder
    lazyTitleBytes?: Uint8Array
    body: VNextChildBranch
  }) {
    this.chunkId = chunkIdAllocator.allocate()
    this.occurrenceId = params.occurrenceId
    this.kindId = params.kindId
    this.leading = params.leading
    this.trailing = params.trailing
    this.selfFlags = params.selfFlags
    const selfExt = params.selfExtFlags ?? defaultContainerSelfExtFlags(
      params.kindId,
      params.leading,
      params.trailing,
      params.body.utf16Width,
      params.syntheticText !== undefined,
      params.titleSubtree !== undefined || params.lazyTitleBytes !== undefined,
    )
    this.selfExtFlags = selfExt
    this.attrText = params.attrText
    this.syntheticText = params.syntheticText
    this.#titleSubtree = params.titleSubtree
    this.#lazyTitleDecoder = params.lazyTitleDecoder ?? null
    this.#lazyTitleBytes = params.lazyTitleBytes ?? null
    this.body = params.body
    this.utf16Width = params.leading + params.body.utf16Width + params.trailing
    this.nodeCount = 1 + params.body.nodeCount
    this.blockCount = (params.isBlock ? 1 : 0) + params.body.blockCount
    this.landmarkCount = (params.isLandmark ? 1 : 0) + params.body.landmarkCount
    const containerTagBit = params.kindId < VNEXT_KIND_SAME_NAME_FLAG.length ? VNEXT_KIND_SAME_NAME_FLAG[params.kindId] : 0
    const containerSameNameBit =
      containerTagBit !== 0 && (params.body.flagsMask & containerTagBit) !== 0
        ? VNEXT_FLAG_HAS_SAME_NAME_NEST
        : 0
    this.flagsMask = params.selfFlags | params.body.flagsMask | containerSameNameBit
    this.extFlagsMask = selfExt | params.body.extFlagsMask
    this.occMin = Math.min(params.occurrenceId, params.body.nodeCount > 0 ? params.body.occMin : params.occurrenceId) as OccurrenceId
    this.occMax = Math.max(params.occurrenceId, params.body.occMax) as OccurrenceId
    this.occDisjoint = params.body.occDisjoint && (params.body.nodeCount === 0 || params.occurrenceId < params.body.occMin)
    this.chunkCount = params.body.chunkCount
  }

  get hasTitleSubtree(): boolean {
    return this.#titleSubtree !== undefined || this.#lazyTitleBytes !== null
  }

  get titleSubtree(): VNextSyntaxSnapshot | undefined {
    if (this.#titleSubtree === undefined && this.#lazyTitleDecoder !== null && this.#lazyTitleBytes !== null) {
      this.#titleSubtree = this.#lazyTitleDecoder.decode(this.#lazyTitleBytes)
    }
    return this.#titleSubtree
  }

  /** Drop decoded titleSubtree snapshot when backed by compact lazy bytes. */
  dehydrateTitle(): boolean {
    if (this.#titleSubtree === undefined || this.#lazyTitleBytes === null || this.#lazyTitleDecoder === null) {
      return false
    }
    this.#titleSubtree = undefined
    return true
  }

  peekLazyTitleBytes(): Uint8Array | null {
    return this.#lazyTitleBytes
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
  let bodyWidth = 0
  for (let r = 0; r < childRootSlots.length; r++) {
    bodyWidth += chunk.width(childRootSlots[r])
  }
  let maxLT = 0
  let maxKind = 0
  let flagsMask = 0
  for (let i = 0; i < n; i++) {
    const old = rootSlot + 1 + i
    const l = chunk.leading(old); if (l > maxLT) maxLT = l
    const t = chunk.trailing(old); if (t > maxLT) maxLT = t
    const k = chunk.kindId(old); if (k > maxKind) maxKind = k
    flagsMask |= chunk.flags(old)
  }

  const layout = computeCompactChunkLayout(n, bodyWidth, maxLT, flagsMask)
  const alloc = allocateCompactChunkColumns(n, layout)
  const { buffer, startDelta: sDelta, width, leading, trailing, subtreeSize: subtree, parentDelta: parent, flags } = alloc
  const kindIds = maxKind <= 0xff ? new Uint8Array(n) : new Uint16Array(n)
  const rootSlots = allocateCompactUintArray(childRootSlots.length, n)
  const occIds = new Uint32Array(n)

  let attrTexts: Map<number, string> | null = null
  let syntheticTexts: Map<number, string> | null = null
  let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null
  let blocks = 0
  let landmarks = 0
  let occMin = 0xffffffff
  let occMax = 0
  let contiguous = true

  for (let r = 0; r < childRootSlots.length; r++) {
    rootSlots[r] = childRootSlots[r] - (rootSlot + 1)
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
    if (flags !== null) flags[i] = chunk.flags(old)
    kindIds[i] = chunk.kindId(old)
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

  let bodyExt = chunk.extFlagsMask
  if (syntheticTexts === null) bodyExt &= ~VNEXT_EXT_HAS_SYNTHETIC
  if (titleSubtrees === null) bodyExt &= ~VNEXT_EXT_HAS_RICH_TITLE

  const bodyChunk = new VNextSyntaxChunk({
    rowCount: n,
    rootCount: childRootSlots.length,
    utf16Width: bodyWidth,
    blockCount: blocks,
    landmarkCount: landmarks,
    flagsMask,
    extFlagsMask: bodyExt,
    occMin: (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId,
    occMax: occMax as OccurrenceId,
    occContiguous: contiguous,
    buffer,
    layout,
    boundCols: alloc,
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

  let maxLT = Math.max(container.leading, container.trailing)
  let maxKind = container.kindId
  const scanBounds = (b: VNextChildBranch) => {
    for (let i = 0; i < b.children.length; i++) {
      const c = b.children[i]
      if (c.kind === 'branch') scanBounds(c)
      else if (c.kind === 'container') {
        if (c.leading > maxLT) maxLT = c.leading
        if (c.trailing > maxLT) maxLT = c.trailing
        if (c.kindId > maxKind) maxKind = c.kindId
        scanBounds(c.body)
      } else {
        for (let s = 0; s < c.rowCount; s++) {
          const l = c.leading(s); if (l > maxLT) maxLT = l
          const t = c.trailing(s); if (t > maxLT) maxLT = t
          const k = c.kindId(s); if (k > maxKind) maxKind = k
        }
      }
    }
  }
  scanBounds(container.body)

  const layout = computeCompactChunkLayout(n, container.utf16Width, maxLT, container.flagsMask)
  const alloc = allocateCompactChunkColumns(n, layout)
  const { buffer, startDelta: sDelta, width, leading, trailing, subtreeSize: subtree, parentDelta: parent, flags } = alloc
  const kindIds = maxKind <= 0xff ? new Uint8Array(n) : new Uint16Array(n)
  const rootSlots = allocateCompactUintArray(1, n)
  rootSlots[0] = 0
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
    if (flags !== null) flags[slot] = node.selfFlags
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
      const f = ch.flags(i)
      if (flags !== null) flags[slot] = f
      kindIds[slot] = ch.kindId(i)
      const occ = ch.occurrenceId(i)
      occIds[slot] = occ
      flagsMask |= f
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
    extFlagsMask: container.extFlagsMask,
    occMin: (occMin === 0xffffffff ? 0 : occMin) as OccurrenceId,
    occMax: occMax as OccurrenceId,
    occContiguous: contiguous,
    buffer,
    layout,
    boundCols: alloc,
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

  /**
   * Bidirectionally dehydrate pool-backed chunks and lazy container titles back to compact
   * wire slices (0 decoded RAM). When `keepRange` is given, items overlapping `[start, end)`
   * stay hot in RAM while off-screen items go to sleep.
   */
  dehydrate(
    keepRange?: { readonly start: Utf16Offset; readonly end: Utf16Offset },
  ): { readonly chunksDehydrated: number; readonly titlesDehydrated: number; readonly bytesFreed: number } {
    let chunksDehydrated = 0
    let titlesDehydrated = 0
    let bytesFreed = 0

    const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: number) => {
      const endOff = baseOff + item.utf16Width
      if (keepRange && endOff > keepRange.start && baseOff < keepRange.end) {
        // Overlapping keepRange: descend into branch/container to dehydrate non-overlapping siblings
        if (item.kind === 'chunk') return
        if (item.kind === 'container') {
          visit(item.body, baseOff + item.leading)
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
      if (item.kind === 'chunk') {
        const freed = item.dehydrate()
        if (freed > 0) {
          chunksDehydrated++
          bytesFreed += freed
        }
        return
      }
      if (item.kind === 'container') {
        if (item.dehydrateTitle()) titlesDehydrated++
        visit(item.body, baseOff + item.leading)
        return
      }
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        const c = item.children[i]
        visit(c, off)
        off += c.utf16Width
      }
    }

    visit(this.root, 0)
    return { chunksDehydrated, titlesDehydrated, bytesFreed }
  }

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
        if (item.hasTitleSubtree) auxTitleEntries++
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
