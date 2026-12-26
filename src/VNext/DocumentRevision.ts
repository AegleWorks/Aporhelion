/**
 * Quasar vNext — Phase 2: DocumentRevision & Authoritative Persistent Operations
 *
 * Parses BBCode directly into VNextSyntaxSnapshot (zero GreenNode / RedNode),
 * including tag attributes, rich box title subtrees, synthetic non-source trees,
 * incremental CoW edits, structural moves, chunk compaction, and history branching.
 */

import {
  BoundedIdAllocator,
  EXPERIMENTAL_REFERENCE_LAYOUT,
  type ChunkId,
  type DialectConfig,
  type DocumentRevision,
  type HistoryBranchId,
  type OccurrenceId,
  type RepairScope,
  type RevisionDelta,
  type RevisionId,
  type Utf16Edit,
  type VNextLayoutConfig,
} from './contracts'
import { hasPhysicalCloser, VNextSourceSnapshot } from './SourceSnapshot'
import { findAtOffset } from './SyntaxCursor'
import {
  allocateCompactChunkColumns,
  allocateCompactUintArray,
  buildVNextBranchTree,
  computeCompactChunkLayout,
  demoteContainerToChunk,
  promoteChunkToContainer,
  readChunkColumnsInternal,
  UNSAFE_PROSE_ANCESTORS,
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import {
  OSU_TAG_BIT,
  summarizeTokenBuffer,
  tokenMonoidsEqual,
  VNextTokenIndex,
  type TokenSpliceTelemetry,
} from './TokenIndex'
import {
  acquireScratchTokenBuffer,
  releaseScratchTokenBuffer,
  scanVNextTokens,
  VNEXT_FIRST_DYNAMIC_TAG_ID,
  VNEXT_TAG_AUDIO,
  VNEXT_TAG_B,
  VNEXT_TAG_BOX,
  VNEXT_TAG_BOXW,
  VNEXT_TAG_C,
  VNEXT_TAG_CENTER,
  VNEXT_TAG_CODE,
  VNEXT_TAG_COLOUR,
  VNEXT_TAG_EMAIL,
  VNEXT_TAG_HEADING,
  VNEXT_TAG_HR,
  VNEXT_TAG_IMAGEMAP,
  VNEXT_TAG_IMG,
  VNEXT_TAG_LIST,
  VNEXT_TAG_OSU_BIT,
  VNEXT_TAG_PROFILE,
  VNEXT_TAG_QUOTE,
  VNEXT_TAG_S,
  VNEXT_TAG_SEPARATOR,
  VNEXT_TAG_SPOILERBOX,
  VNEXT_TAG_STAR,
  VNEXT_TAG_URL,
  VNEXT_TAG_YOUTUBE,
  VNEXT_TOK_CLOSE,
  VNEXT_TOK_FLAG_DEMOTED,
  VNEXT_TOK_FLAG_FAST_HEX_COLOR,
  VNEXT_TOK_FLAG_HAS_UPPER,
  VNEXT_TOK_FLAG_RAW,
  VNEXT_TOK_FLAG_TEXT_BRACKET,
  VNEXT_TOK_NEWLINE,
  VNEXT_TOK_OPEN,
  VNEXT_TOK_TEXT,
  VNEXT_TAG_STRIKE,
  type VNextTokenBuffer,
} from './VNextLexer'
import {
  acquireScratchCollector,
  applyVNextOsuPairing,
  COL_ATTR_END,
  COL_ATTR_START,
  COL_BLOCKS,
  COL_CHILD_COUNT,
  COL_EXT_FLAGS,
  COL_FIRST_CHILD,
  COL_FLAGS,
  COL_KIND,
  COL_LANDMARKS,
  COL_LEADING,
  COL_MAX_LT,
  COL_SIZE,
  COL_TRAILING,
  COL_WIDTH,
  computeDirectCloseFlags,
  getVNextDialectTagTable,
  isFastCleanHex6Attr,
  isFastCleanUrlAttr,
  isKnownVNextTagId,
  isVNextCountedBlockKind,
  isVNextLandmarkKind,
  parseVNextTokens,
  releaseScratchCollector,
  resolveVNextTagKindIdByName,
  VNEXT_BUILTIN_KIND_NAMES,
  VNEXT_EXT_HAS_BOX_MISSING_EQ,
  VNEXT_EXT_HAS_DEEP_NEST,
  VNEXT_EXT_HAS_DEPRECATED,
  VNEXT_EXT_HAS_DIAG_ATTR,
  VNEXT_EXT_HAS_EMPTY_TAG,
  VNEXT_EXT_HAS_LITERAL_BRACKET,
  VNEXT_EXT_HAS_RICH_TITLE,
  VNEXT_EXT_HAS_ROOT_COLOR,
  VNEXT_EXT_HAS_SYNTHETIC,
  VNEXT_EXT_HAS_UNBALANCED,
  VNEXT_FLAG_HAS_BOLD,
  VNEXT_FLAG_HAS_COLOR,
  VNEXT_FLAG_HAS_COLOR_RUN,
  VNEXT_FLAG_HAS_CROSSING,
  VNEXT_FLAG_HAS_FRAGMENT_URL,
  VNEXT_FLAG_HAS_ITALIC,
  VNEXT_FLAG_HAS_LANDMARK,
  VNEXT_FLAG_HAS_MULTILINE_BLOCK,
  VNEXT_FLAG_HAS_NEWLINE,
  VNEXT_FLAG_HAS_SAME_NAME_NEST,
  VNEXT_FLAG_HAS_UNDERLINE,
  VNEXT_FLAG_HAS_URL,
  VNEXT_FLAG_LINT_UNCLEAN,
  VNEXT_FLAG_NON_CANONICAL_EXPORT,
  VNEXT_KIND_BOLD,
  VNEXT_KIND_BOX,
  VNEXT_KIND_BOXW,
  VNEXT_KIND_BREAKS_PARAGRAPH,
  VNEXT_KIND_COLOR,
  VNEXT_KIND_CUSTOM,
  VNEXT_KIND_DOCUMENT,
  VNEXT_KIND_EMPTY_CHECK,
  VNEXT_KIND_EMPTY_LINE,
  VNEXT_KIND_EXT_FLAG,
  VNEXT_KIND_IMAGE,
  VNEXT_KIND_IS_BLOCK_DIAG_TARGET,
  VNEXT_KIND_IS_COUNTED_BLOCK,
  VNEXT_KIND_IS_INLINE_DIAG_PARENT,
  VNEXT_KIND_IS_LANDMARK,
  VNEXT_KIND_ITALIC,
  VNEXT_KIND_LIST,
  VNEXT_KIND_NO_CLOSE_REQUIRED,
  VNEXT_KIND_OSU_SINGLE_LINE,
  VNEXT_KIND_PARAGRAPH,
  VNEXT_KIND_PROFILE,
  VNEXT_KIND_SPACING,
  VNEXT_KIND_SPOILERBOX,
  VNEXT_KIND_STRIKETHROUGH,
  VNEXT_KIND_TEXT,
  VNEXT_KIND_UNDERLINE,
  VNEXT_KIND_URL,
  VNEXT_TAG_IS_SPECIAL_OPEN,
  VNextNativeCollector,
  type VNextParseOptions,
} from './VNextParser'

const COLS = 7
const U32_BYTES = Uint32Array.BYTES_PER_ELEMENT
const RICH_TITLE_KINDS: ReadonlySet<string> = new Set(['box', 'boxw', 'spoilerbox'])
function isRichTitleKindId(kid: number): boolean {
  return kid === VNEXT_KIND_BOX || kid === VNEXT_KIND_BOXW || kid === VNEXT_KIND_SPOILERBOX
}

const revisionIdAllocator = new BoundedIdAllocator<RevisionId>('RevisionId')
const branchIdAllocator = new BoundedIdAllocator<HistoryBranchId>('HistoryBranchId')

// ─── Direct VNextNativeCollector -> VNextSyntaxSnapshot Builder ──────────────

/** Extract clean attribute payload from parser text (e.g. `=#ff0000`, `=[b]Title[/b]`). */
function extractAttrIfNonLeaf(kind: string, text: string): string | undefined {
  if (!text || kind === 'text' || kind === 'spacing' || kind === 'empty_line' || kind === 'document') return undefined
  return text
}

/** Parse rich box title (`[box=[b]Title[/b]]`) into a first-class VNextSyntaxSnapshot. */
function parseRichTitleSubtree(
  attrText: string,
  dialectConfig: DialectConfig,
  layoutConfig: VNextLayoutConfig,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
): VNextSyntaxSnapshot | undefined {
  // Only parse rich title if it contains BBCode brackets `[`
  if (!attrText.includes('[')) return undefined
  const titleSource = attrText.startsWith('=') ? attrText.slice(1) : attrText
  if (!titleSource) return undefined
  const col = new VNextNativeCollector(titleSource)
  const rootRow = parseIntoCollector(titleSource, dialectConfig, false, col)
  const metrics = { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }
  const root = buildContainerFromCollector(col, rootRow, dialectConfig, layoutConfig, occAlloc, metrics, false)
  return new VNextSyntaxSnapshot({
    revisionId: 0 as RevisionId,
    root,
    kinds: col.kinds,
    config: layoutConfig,
    nextOccurrenceId: occAlloc.peekNext as OccurrenceId,
  })
}

const BUILTIN_KIND_COUNT = VNEXT_BUILTIN_KIND_NAMES.length

// Reentrant module-level scratch stacks for zero-closure iterative chunk packing.
let packStackCap = 512
let packRowStack = new Uint32Array(packStackCap)
let packParentStack = new Int32Array(packStackCap)
let packOffStack = new Uint32Array(packStackCap)
let packStackTop = 0

function growPackStacks(needed: number): void {
  let nextCap = packStackCap * 2
  while (nextCap < needed) nextCap *= 2
  const nr = new Uint32Array(nextCap); nr.set(packRowStack); packRowStack = nr
  const np = new Int32Array(nextCap); np.set(packParentStack); packParentStack = np
  const no = new Uint32Array(nextCap); no.set(packOffStack); packOffStack = no
  packStackCap = nextCap
}

/**
 * Forward recursive monomorphic subtree packer (99.9% of all chunks: depth <= 64, U16/U8/U32 layout).
 * Eliminates backward `cEndOff` double-reads of `nodes[cRow]` and all `packRowStack`/`packParentStack`/`packOffStack` writes.
 */
function packMonoSubtree(
  nodes: Uint32Array,
  colChildren: Uint32Array,
  postRow: number,
  parentSlot: number,
  offset: number,
  cursor: number,
  mStart: Uint16Array,
  mWidth: Uint16Array,
  mLead: Uint8Array,
  mTrail: Uint8Array,
  mSub: Uint8Array,
  mPar: Uint8Array,
  mFlags: Uint32Array,
  mKinds: Uint8Array,
): number {
  const pb = postRow << 4
  const slot = cursor++
  const w = nodes[pb + COL_WIDTH]
  const l = nodes[pb + COL_LEADING]
  mStart[slot] = offset
  mWidth[slot] = w
  mLead[slot] = l
  mTrail[slot] = nodes[pb + COL_TRAILING]
  mSub[slot] = nodes[pb + COL_SIZE]
  mPar[slot] = parentSlot < 0 ? 0 : slot - parentSlot
  mFlags[slot] = nodes[pb + COL_FLAGS]
  mKinds[slot] = nodes[pb + COL_KIND]

  const count = nodes[pb + COL_CHILD_COUNT]
  if (count > 0) {
    const first = nodes[pb + COL_FIRST_CHILD]
    let childOff = offset + l
    for (let c = 0; c < count; c++) {
      const cRow = colChildren[first + c]
      const cb = cRow << 4
      const cw = nodes[cb + COL_WIDTH]
      const cCount = nodes[cb + COL_CHILD_COUNT]
      if (cCount === 0) {
        const cSlot = cursor++
        mStart[cSlot] = childOff
        mWidth[cSlot] = cw
        mLead[cSlot] = nodes[cb + COL_LEADING]
        mTrail[cSlot] = nodes[cb + COL_TRAILING]
        mSub[cSlot] = 1
        mPar[cSlot] = cSlot - slot
        mFlags[cSlot] = nodes[cb + COL_FLAGS]
        mKinds[cSlot] = nodes[cb + COL_KIND]
      } else {
        cursor = packMonoSubtree(
          nodes, colChildren, cRow, slot, childOff, cursor,
          mStart, mWidth, mLead, mTrail, mSub, mPar, mFlags, mKinds,
        )
      }
      childOff += cw
    }
  }
  return cursor
}

function packSubtreesToVNextChunk(
  col: VNextNativeCollector,
  rootsArr: Uint32Array,
  rootsStart: number,
  rootLen: number,
  totalRows: number,
  totalWidth: number,
  totalBlocks: number,
  totalLandmarks: number,
  totalFlags: number,
  totalExtFlags: number,
  maxLT: number,
  dialectConfig: DialectConfig,
  layoutConfig: VNextLayoutConfig,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; bytesAllocated: number },
  parseRichTitles: boolean,
): VNextSyntaxChunk {
  const nodes = col.nodes
  const colChildren = col.children

  const layout = computeCompactChunkLayout(totalRows, totalWidth, maxLT, totalFlags)
  const alloc = allocateCompactChunkColumns(totalRows, layout)
  const { buffer, startDelta, width, leading, trailing, subtreeSize, parentDelta, flags } = alloc
  const kindIds = col.kinds.length <= 256 ? new Uint8Array(totalRows) : new Uint16Array(totalRows)
  const rootSlots = allocateCompactUintArray(rootLen, totalRows)

  const occStart = occAlloc.allocateRangeStart(totalRows)
  const occEnd = (occStart + totalRows - 1) as OccurrenceId
  // Source-backed nodes decode attrText on-demand from source.slice(start, start + leading).
  // #attrTexts is reserved exclusively for synthetic/non-source nodes!
  let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null
  const mayHaveRichTitles = parseRichTitles && (totalExtFlags & VNEXT_EXT_HAS_RICH_TITLE) !== 0
  let cursor = 0
  let relOffset = 0

  // Monomorphic hot-path (99.9% of all chunks): forward recursive zero-stack packer!
  if (
    !mayHaveRichTitles &&
    (totalExtFlags & VNEXT_EXT_HAS_DEEP_NEST) === 0 &&
    layout.offsetStride === 2 &&
    layout.ltStride === 1 &&
    layout.rowStride === 1 &&
    layout.flagsStride === 4 &&
    kindIds instanceof Uint8Array &&
    rootSlots instanceof Uint8Array
  ) {
    const mStart = startDelta as Uint16Array
    const mWidth = width as Uint16Array
    const mLead = leading as Uint8Array
    const mTrail = trailing as Uint8Array
    const mSub = subtreeSize as Uint8Array
    const mPar = parentDelta as Uint8Array
    const mFlags = flags as Uint32Array
    const mKinds = kindIds
    const mRoots = rootSlots

    for (let i = 0; i < rootLen; i++) {
      const rootRow = rootsArr[rootsStart + i]
      mRoots[i] = cursor
      const rb = rootRow << 4
      const w = nodes[rb + COL_WIDTH]
      if (nodes[rb + COL_CHILD_COUNT] === 0) {
        const slot = cursor++
        mStart[slot] = relOffset
        mWidth[slot] = w
        mLead[slot] = nodes[rb + COL_LEADING]
        mTrail[slot] = nodes[rb + COL_TRAILING]
        mSub[slot] = 1
        mPar[slot] = 0
        mFlags[slot] = nodes[rb + COL_FLAGS]
        mKinds[slot] = nodes[rb + COL_KIND]
      } else {
        cursor = packMonoSubtree(
          nodes, colChildren, rootRow, -1, relOffset, cursor,
          mStart, mWidth, mLead, mTrail, mSub, mPar, mFlags, mKinds,
        )
      }
      relOffset += w
    }
  } else {
    const baseTop = packStackTop
    let rowSt = packRowStack
    let parSt = packParentStack
    let offSt = packOffStack
    for (let i = 0; i < rootLen; i++) {
      const rootRow = rootsArr[rootsStart + i]
      rootSlots[i] = cursor
      const rb = rootRow << 4
      const rCount = nodes[rb + COL_CHILD_COUNT]
      if (rCount === 0) {
        // Zero-stack fast path for leaf roots (spacing, empty_line, bare text — ~50% of all roots!)
        const slot = cursor++
        const w = nodes[rb + COL_WIDTH]
        startDelta[slot] = relOffset
        width[slot] = w
        leading[slot] = nodes[rb + COL_LEADING]
        trailing[slot] = nodes[rb + COL_TRAILING]
        subtreeSize[slot] = 1
        parentDelta[slot] = 0
        if (flags !== null) flags[slot] = nodes[rb + COL_FLAGS]
        kindIds[slot] = nodes[rb + COL_KIND]
        relOffset += w
        continue
      }

      if (baseTop + 1 > packStackCap) {
        growPackStacks(baseTop + 1)
        rowSt = packRowStack; parSt = packParentStack; offSt = packOffStack
      }
      let top = baseTop
      rowSt[top] = rootRow
      parSt[top] = -1
      offSt[top] = relOffset
      top++

      while (top > baseTop) {
        top--
        const postRow = rowSt[top]
        const parentSlot = parSt[top]
        const offset = offSt[top]
        const pb = postRow << 4

        const slot = cursor++
        const w = nodes[pb + COL_WIDTH]
        const l = nodes[pb + COL_LEADING]
        const t = nodes[pb + COL_TRAILING]
        startDelta[slot] = offset
        width[slot] = w
        leading[slot] = l
        trailing[slot] = t
        subtreeSize[slot] = nodes[pb + COL_SIZE]
        parentDelta[slot] = parentSlot < 0 ? 0 : slot - parentSlot
        if (flags !== null) flags[slot] = nodes[pb + COL_FLAGS]
        const kid = nodes[pb + COL_KIND]
        kindIds[slot] = kid

        if (mayHaveRichTitles && isRichTitleKindId(kid) && col.attrHasBracket(postRow)) {
          const attr = col.attrTextOf(postRow)
          if (attr) {
            packStackTop = top
            const titleSnap = parseRichTitleSubtree(attr, dialectConfig, layoutConfig, occAlloc)
            packStackTop = baseTop
            rowSt = packRowStack; parSt = packParentStack; offSt = packOffStack
            if (titleSnap) (titleSubtrees ??= new Map()).set(slot, titleSnap)
          }
        }

        const count = nodes[pb + COL_CHILD_COUNT]
        if (count > 0) {
          const first = nodes[pb + COL_FIRST_CHILD]
          if (top + count > packStackCap) {
            growPackStacks(top + count)
            rowSt = packRowStack; parSt = packParentStack; offSt = packOffStack
          }
          if (count === 1) {
            rowSt[top] = colChildren[first]
            parSt[top] = slot
            offSt[top] = offset + l
            top++
          } else {
            let cEndOff = offset + w - t
            for (let c = count - 1; c >= 0; c--) {
              const cRow = colChildren[first + c]
              cEndOff -= nodes[(cRow << 4) + COL_WIDTH]
              rowSt[top] = cRow
              parSt[top] = slot
              offSt[top] = cEndOff
              top++
            }
          }
        }
      }
      relOffset += nodes[rb + COL_WIDTH]
    }
    packStackTop = baseTop
  }

  const chunk = new VNextSyntaxChunk({
    rowCount: totalRows,
    rootCount: rootLen,
    utf16Width: totalWidth,
    blockCount: totalBlocks,
    landmarkCount: totalLandmarks,
    flagsMask: totalFlags,
    extFlagsMask: totalExtFlags,
    occMin: occStart,
    occMax: occEnd,
    occContiguous: true,
    buffer,
    layout,
    boundCols: alloc,
    kindIds,
    occIds: null,
    rootSlots,
    attrTexts: null,
    titleSubtrees,
  })
  metrics.chunksCreated++
  metrics.bytesAllocated += chunk.byteLength
  return chunk
}

function buildItemsFromCollector(
  col: VNextNativeCollector,
  parent: number,
  dialectConfig: DialectConfig,
  layoutConfig: VNextLayoutConfig,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; branchesCreated: number; bytesAllocated: number },
  parseRichTitles: boolean,
): (VNextSyntaxChunk | VNextContainerNode)[] {
  const items: (VNextSyntaxChunk | VNextContainerNode)[] = []
  const nodes = col.nodes
  const pb = parent << 4
  const first = nodes[pb + COL_FIRST_CHILD]
  const count = nodes[pb + COL_CHILD_COUNT]
  const children = col.children
  const cap = layoutConfig.chunkCapacity
  let batchStart = first
  let batchLen = 0
  let batchSize = 0
  let batchWidth = 0
  let batchBlocks = 0
  let batchLandmarks = 0
  let batchFlags = 0
  let batchExtFlags = 0
  let batchMaxLT = 0

  for (let i = 0; i < count; i++) {
    const idx = first + i
    const row = children[idx]
    const rb = row << 4
    const sz = nodes[rb + COL_SIZE]
    if (sz > cap) {
      if (batchLen > 0) {
        items.push(packSubtreesToVNextChunk(
          col, children, batchStart, batchLen,
          batchSize, batchWidth, batchBlocks, batchLandmarks, batchFlags, batchExtFlags, batchMaxLT,
          dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles,
        ))
        batchLen = 0; batchSize = 0; batchWidth = 0; batchBlocks = 0
        batchLandmarks = 0; batchFlags = 0; batchExtFlags = 0; batchMaxLT = 0
      }
      items.push(buildContainerFromCollector(col, row, dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles))
      batchStart = idx + 1
    } else {
      if (batchSize + sz > cap && batchLen > 0) {
        items.push(packSubtreesToVNextChunk(
          col, children, batchStart, batchLen,
          batchSize, batchWidth, batchBlocks, batchLandmarks, batchFlags, batchExtFlags, batchMaxLT,
          dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles,
        ))
        batchStart = idx
        batchLen = 0; batchSize = 0; batchWidth = 0; batchBlocks = 0
        batchLandmarks = 0; batchFlags = 0; batchExtFlags = 0; batchMaxLT = 0
      }
      batchLen++
      batchSize += sz
      batchWidth += nodes[rb + COL_WIDTH]
      batchBlocks += nodes[rb + COL_BLOCKS]
      batchLandmarks += nodes[rb + COL_LANDMARKS]
      batchFlags |= nodes[rb + COL_FLAGS]
      batchExtFlags |= nodes[rb + COL_EXT_FLAGS]
      if (nodes[rb + COL_KIND] === VNEXT_KIND_COLOR) batchExtFlags |= VNEXT_EXT_HAS_ROOT_COLOR
      const m = nodes[rb + COL_MAX_LT]
      if (m > batchMaxLT) batchMaxLT = m
    }
  }
  if (batchLen > 0) {
    items.push(packSubtreesToVNextChunk(
      col, children, batchStart, batchLen,
      batchSize, batchWidth, batchBlocks, batchLandmarks, batchFlags, batchExtFlags, batchMaxLT,
      dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles,
    ))
  }
  return items
}

function buildContainerFromCollector(
  col: VNextNativeCollector,
  postRow: number,
  dialectConfig: DialectConfig,
  layoutConfig: VNextLayoutConfig,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; branchesCreated: number; bytesAllocated: number },
  parseRichTitles: boolean,
  occId = occAlloc.allocate(),
): VNextContainerNode {
  const children = buildItemsFromCollector(col, postRow, dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles)
  const body = buildVNextBranchTree(children, layoutConfig.branchFactor, metrics)
  const nodes = col.nodes
  const pb = postRow << 4
  const kid = nodes[pb + COL_KIND]
  const isBuiltin = kid < BUILTIN_KIND_COUNT
  const leading = nodes[pb + COL_LEADING]
  const trailing = nodes[pb + COL_TRAILING]
  const width = nodes[pb + COL_WIDTH]
  const attrStart = nodes[pb + COL_ATTR_START]
  const attrEnd = nodes[pb + COL_ATTR_END]
  const titleSubtree = parseRichTitles && isRichTitleKindId(kid) && col.attrHasBracket(postRow)
    ? parseRichTitleSubtree(col.attrTextOf(postRow), dialectConfig, layoutConfig, occAlloc)
    : undefined

  let selfExtFlags = isBuiltin ? VNEXT_KIND_EXT_FLAG[kid] : 0
  if (leading > 0 && trailing === 0 && (!isBuiltin || VNEXT_KIND_NO_CLOSE_REQUIRED[kid] === 0)) {
    selfExtFlags |= VNEXT_EXT_HAS_UNBALANCED
  }
  if (isBuiltin && VNEXT_KIND_EMPTY_CHECK[kid] === 1 && leading > 0 && width === leading + trailing) {
    selfExtFlags |= VNEXT_EXT_HAS_EMPTY_TAG
  }
  if ((kid === VNEXT_KIND_BOX || kid === VNEXT_KIND_SPOILERBOX) && leading > 0 && attrEnd <= attrStart) {
    selfExtFlags |= VNEXT_EXT_HAS_BOX_MISSING_EQ
  }
  if (titleSubtree !== undefined) selfExtFlags |= VNEXT_EXT_HAS_RICH_TITLE
  if (kid === VNEXT_KIND_COLOR) selfExtFlags |= VNEXT_EXT_HAS_ROOT_COLOR | VNEXT_EXT_HAS_DIAG_ATTR
  if (kid === 18 /* VNEXT_KIND_URL */) selfExtFlags |= VNEXT_EXT_HAS_DIAG_ATTR
  if (leading >= 8 && (kid === VNEXT_KIND_COLOR || kid === VNEXT_KIND_STRIKETHROUGH)) {
    if (leading - (attrEnd - attrStart) >= 8) {
      selfExtFlags |= VNEXT_EXT_HAS_DEPRECATED
    }
  }

  return new VNextContainerNode({
    occurrenceId: occId,
    kindId: kid,
    leading,
    trailing,
    selfFlags: nodes[pb + COL_FLAGS],
    selfExtFlags,
    isBlock: isBuiltin ? VNEXT_KIND_IS_COUNTED_BLOCK[kid] === 1 : isVNextCountedBlockKind(col.kinds[kid]) > 0,
    isLandmark: isBuiltin ? VNEXT_KIND_IS_LANDMARK[kid] === 1 : isVNextLandmarkKind(col.kinds[kid]) > 0,
    // Source-backed ContainerNodes decode attrText on-demand from source.slice(start, start + leading)
    attrText: undefined,
    titleSubtree,
    body,
  })
}

export interface VNextDocumentRevision extends DocumentRevision {
  readonly source: VNextSourceSnapshot
  readonly syntax: VNextSyntaxSnapshot
  readonly tokenIndex: VNextTokenIndex
  /** True when this revision originated from a parsed source (not a synthetic tree), without forcing lazy tokenIndex hydration. */
  readonly hasParsedTokenIndex?: boolean
  readonly tokenTelemetry?: TokenSpliceTelemetry
  readonly occAllocator: BoundedIdAllocator<OccurrenceId>
}

/** O(1) check for whether `rev` has parsed token coverage without hydrating a lazy `tokenIndex`. */
export function hasParsedTokens(rev: VNextDocumentRevision): boolean {
  if (rev.hasParsedTokenIndex !== undefined) return rev.hasParsedTokenIndex
  return rev.tokenIndex.root.pageCount > 0
}

/** Assign a runtime revision ID when a persisted snapshot becomes a live document (preserving lazy tokenIndex). */
export function rebaseArchivedRevision(revision: VNextDocumentRevision): VNextDocumentRevision {
  const id = revisionIdAllocator.allocate()
  const rebased: VNextDocumentRevision = {
    id,
    parentRevisionId: null,
    historyBranchId: branchIdAllocator.allocate(),
    source: revision.source,
    syntax: new VNextSyntaxSnapshot({ ...revision.syntax, revisionId: id }),
    tokenIndex: undefined as unknown as VNextTokenIndex,
    ...(revision.hasParsedTokenIndex !== undefined ? { hasParsedTokenIndex: revision.hasParsedTokenIndex } : {}),
    ...(revision.tokenTelemetry !== undefined ? { tokenTelemetry: revision.tokenTelemetry } : {}),
    deltaFromParent: null,
    dialectConfig: revision.dialectConfig,
    occAllocator: new BoundedIdAllocator<OccurrenceId>('OccurrenceId', revision.syntax.nextOccurrenceId),
  }
  const desc = Object.getOwnPropertyDescriptor(revision, 'tokenIndex')
  if (desc && desc.get) {
    Object.defineProperty(rebased, 'tokenIndex', {
      get: desc.get,
      enumerable: true,
      configurable: true,
    })
  } else {
    ;(rebased as { tokenIndex: VNextTokenIndex }).tokenIndex = revision.tokenIndex
  }
  return rebased
}

/** Reuse tokens from indexing or isolation checks when available. */
function parseIntoCollector(
  input: string | VNextTokenBuffer,
  dialectConfig: DialectConfig,
  normalizeParagraphs: boolean,
  col: VNextNativeCollector,
  parseStateOut?: VNextParseOptions['parseStateOut'],
): number {
  const buf = typeof input === 'string' ? scanVNextTokens(input, { pairing: dialectConfig.pairing }) : input
  return parseVNextTokens(buf, {
    dialect: dialectConfig.dialect,
    strictMode: dialectConfig.strictMode,
    pairing: dialectConfig.pairing,
    normalizeParagraphs,
    parseStateOut,
  }, col)
}

// ─── Single-Pass Pre-Order Direct Chunk Streamer (Zero Collector) ────────────
// Streams clean Quasar documents straight from `VNextTokenBuffer` into tight
// `VNextSyntaxChunk`s in one L1-cache-resident pre-order pass — eliminating the
// 45 MB `VNextNativeCollector`, `cChildren`, `childStack`, and tree-pack pass.
// Bails cleanly (`return null`) on any rare edge case (root > chunkCapacity,
// unbalanced/auto-closed tags, custom tags, rich titles, `$`, depth >= 16).

const dirStart = new Uint32Array(256)
const dirWidth = new Uint32Array(256)
const dirLead = new Uint32Array(256)
const dirTrail = new Uint32Array(256)
const dirSub = new Uint8Array(256)
const dirPar = new Uint8Array(256)
const dirFlags = new Uint32Array(256)
const dirKind = new Uint8Array(256)
const dirRoots = new Uint8Array(256)

// Single cache-line-aligned stack buffer (`sp << 4`, 16 i32 slots/frame) — 1 pointer instead of 14!
const DST_SLOT = 0
const DST_TAG = 1
const DST_KIND = 2
const DST_OFLAGS = 3
const DST_AS = 4
const DST_AE = 5
const DST_LEAD = 6
const DST_CCOUNT = 7
const DST_COLORS = 8
const DST_CFLAGS = 9
const DST_CEXT = 10
const DST_BLOCKS = 11
const DST_LANDMARKS = 12
const DST_MAXLT = 13
const dirSt = new Int32Array(20 << 4)

function isHexCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

function flushDirectScratchChunk(
  rows: number,
  rootCount: number,
  totalWidth: number,
  totalBlocks: number,
  totalLandmarks: number,
  totalFlags: number,
  totalExtFlags: number,
  maxLT: number,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; bytesAllocated: number },
): VNextSyntaxChunk {
  const layout = computeCompactChunkLayout(rows, totalWidth, maxLT, totalFlags)
  const alloc = allocateCompactChunkColumns(rows, layout)
  const { buffer, startDelta, width, leading, trailing, subtreeSize, parentDelta, flags } = alloc
  const kindIds = new Uint8Array(rows)
  const rootSlots = new Uint8Array(rootCount)

  if (layout.offsetStride === 2 && layout.ltStride === 1 && layout.rowStride === 1 && layout.flagsStride === 4) {
    const mStart = startDelta as Uint16Array
    const mWidth = width as Uint16Array
    const mLead = leading as Uint8Array
    const mTrail = trailing as Uint8Array
    const mSub = subtreeSize as Uint8Array
    const mPar = parentDelta as Uint8Array
    const mFlags = flags as Uint32Array
    for (let r = 0; r < rows; r++) {
      mStart[r] = dirStart[r]
      mWidth[r] = dirWidth[r]
      mLead[r] = dirLead[r]
      mTrail[r] = dirTrail[r]
      mSub[r] = dirSub[r]
      mPar[r] = dirPar[r]
      mFlags[r] = dirFlags[r]
      kindIds[r] = dirKind[r]
    }
    for (let r = 0; r < rootCount; r++) rootSlots[r] = dirRoots[r]
  } else {
    for (let r = 0; r < rows; r++) {
      startDelta[r] = dirStart[r]
      width[r] = dirWidth[r]
      leading[r] = dirLead[r]
      trailing[r] = dirTrail[r]
      subtreeSize[r] = dirSub[r]
      parentDelta[r] = dirPar[r]
      if (flags !== null) flags[r] = dirFlags[r]
      kindIds[r] = dirKind[r]
    }
    for (let r = 0; r < rootCount; r++) rootSlots[r] = dirRoots[r]
  }

  const occStart = occAlloc.allocateRangeStart(rows)
  const occEnd = (occStart + rows - 1) as OccurrenceId
  const chunk = new VNextSyntaxChunk({
    rowCount: rows,
    rootCount,
    utf16Width: totalWidth,
    blockCount: totalBlocks,
    landmarkCount: totalLandmarks,
    flagsMask: totalFlags,
    extFlagsMask: totalExtFlags,
    occMin: occStart,
    occMax: occEnd,
    occContiguous: true,
    buffer,
    layout,
    boundCols: alloc,
    kindIds,
    occIds: null,
    rootSlots,
    attrTexts: null,
    titleSubtrees: null,
  })
  metrics.chunksCreated++
  metrics.bytesAllocated += chunk.byteLength
  return chunk
}

let coldCloseExtOut = 0

function computeColdCloseDirect(
  fKindId: number,
  tagId: number,
  openTokFlags: number,
  closeHasUpper: boolean,
  aStart: number,
  aEnd: number,
  leadW: number,
  closeW: number,
  w: number,
  len: number,
  childFlags: number,
  childExt: number,
  colors: number,
  source: string,
  slot: number,
  closeTokStart: number,
): number {
  const summary = computeDirectCloseFlags(
    fKindId, tagId, openTokFlags, closeHasUpper, aStart, aEnd, leadW, closeW,
    len, childFlags, colors, VNEXT_KIND_IS_COUNTED_BLOCK[fKindId], source,
  )
  if (VNEXT_KIND_EMPTY_CHECK[fKindId] === 1 && leadW > 0 && w === leadW + closeW) {
    childExt |= VNEXT_EXT_HAS_EMPTY_TAG
  }
  if ((openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0 || closeHasUpper) {
    childExt |= VNEXT_EXT_HAS_DIAG_ATTR
  }
  if (fKindId < VNEXT_KIND_OSU_SINGLE_LINE.length && VNEXT_KIND_OSU_SINGLE_LINE[fKindId] === 1 && (childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) {
    childExt |= VNEXT_EXT_HAS_DIAG_ATTR
  }
  if (fKindId === VNEXT_KIND_BOX && leadW > 0 && aEnd <= aStart) {
    childExt |= VNEXT_EXT_HAS_BOX_MISSING_EQ
  }
  if (fKindId === VNEXT_KIND_SPOILERBOX && leadW > 0 && aEnd > aStart) {
    childExt |= VNEXT_EXT_HAS_DIAG_ATTR
  }
  if (fKindId === VNEXT_KIND_COLOR && leadW > 0 && (openTokFlags & VNEXT_TOK_FLAG_FAST_HEX_COLOR) === 0) {
    if (!isFastCleanHex6Attr(source, aStart, aEnd)) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
  } else if (fKindId === VNEXT_KIND_URL && leadW > 0) {
    if (!isFastCleanUrlAttr(source, aStart, aEnd, len, childFlags)) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
  } else if (fKindId === VNEXT_KIND_IMAGE && leadW > 0) {
    if (
      aEnd > aStart ||
      len !== 1 ||
      (childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0 ||
      (childExt & VNEXT_EXT_HAS_LITERAL_BRACKET) !== 0 ||
      dirKind[slot + 1] !== VNEXT_KIND_TEXT
    ) {
      childExt |= VNEXT_EXT_HAS_DIAG_ATTR
    } else {
      const bodyLen = w - leadW - closeW
      const bodyStart = closeTokStart - bodyLen
      for (let j = bodyStart; j < closeTokStart; j++) {
        const ch = source.charCodeAt(j)
        if (ch === 91 /* [ */ || ch > 0x7f) { childExt |= VNEXT_EXT_HAS_DIAG_ATTR; break }
      }
    }
  } else if (fKindId === VNEXT_KIND_PROFILE && leadW > 0) {
    if (aEnd > aStart || len === 0) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
  }
  coldCloseExtOut = childExt
  return summary
}

function shiftDirectScratch(comRows: number, comWidth: number, cursor: number, sp: number): number {
  const rem = cursor - comRows
  for (let r = 0; r < rem; r++) {
    const src = comRows + r
    dirStart[r] = dirStart[src] - comWidth
    dirWidth[r] = dirWidth[src]
    dirLead[r] = dirLead[src]
    dirTrail[r] = dirTrail[src]
    dirSub[r] = dirSub[src]
    dirPar[r] = dirPar[src]
    dirFlags[r] = dirFlags[src]
    dirKind[r] = dirKind[src]
  }
  for (let s = 0; s < sp; s++) dirSt[(s << 4) + DST_SLOT] -= comRows
  return rem
}

// Reusable 16-slot state vector for zero-closure direct chunk streaming.
// [0:cursor, 1:relOffset, 2:sp, 3:inPara, 4:comRows, 5:comRoots, 6:comWidth, 7:comBlocks,
//  8:comLandmarks, 9:comFlags, 10:comExtFlags, 11:comMaxLT, 12:nextHash, 13:hasAnyHash]
const dirState = new Int32Array(16)

function flushDirectBuffer(
  chunks: VNextSyntaxChunk[],
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; bytesAllocated: number },
): boolean {
  const comRoots = dirState[5]
  if (comRoots === 0) return false
  const comRows = dirState[4]
  const comWidth = dirState[6]
  chunks.push(flushDirectScratchChunk(
    comRows, comRoots, comWidth, dirState[7], dirState[8], dirState[9], dirState[10], dirState[11],
    occAlloc, metrics,
  ))
  const cursor = dirState[0]
  const sp = dirState[2]
  if (cursor > comRows) {
    dirState[0] = shiftDirectScratch(comRows, comWidth, cursor, sp)
    dirState[1] -= comWidth
  } else {
    dirState[0] = 0
    dirState[1] = 0
  }
  dirState[4] = 0; dirState[5] = 0; dirState[6] = 0; dirState[7] = 0
  dirState[8] = 0; dirState[9] = 0; dirState[10] = 0; dirState[11] = 0
  return true
}

function openDirectParagraph(
  cap: number,
  chunks: VNextSyntaxChunk[],
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; bytesAllocated: number },
): boolean {
  if (dirState[0] + 2 > cap && !flushDirectBuffer(chunks, occAlloc, metrics)) return false
  const pSlot = dirState[0]++
  dirStart[pSlot] = dirState[1]
  dirLead[pSlot] = 0
  dirTrail[pSlot] = 0
  dirPar[pSlot] = 0
  dirKind[pSlot] = VNEXT_KIND_PARAGRAPH
  dirSt[DST_SLOT] = pSlot
  dirSt[DST_TAG] = 0
  dirSt[DST_KIND] = VNEXT_KIND_PARAGRAPH
  dirSt[DST_CCOUNT] = 0
  dirSt[DST_COLORS] = 0
  dirSt[DST_CFLAGS] = 0
  dirSt[DST_CEXT] = 0
  dirSt[DST_BLOCKS] = 1
  dirSt[DST_LANDMARKS] = 0
  dirSt[DST_MAXLT] = 0
  dirState[2] = 1
  dirState[3] = 1
  return true
}

function closeDirectParagraph(): void {
  dirState[2] = 0
  dirState[3] = 0
  const cursor = dirState[0]
  const pSlot = dirSt[DST_SLOT]
  const pWidth = dirState[1] - dirStart[pSlot]
  const cFlags = dirSt[DST_CFLAGS]
  let pFlags = cFlags
  if (dirSt[DST_COLORS] >= 3) pFlags |= VNEXT_FLAG_HAS_COLOR_RUN
  if ((cFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) pFlags |= VNEXT_FLAG_HAS_MULTILINE_BLOCK
  dirWidth[pSlot] = pWidth
  dirSub[pSlot] = cursor - pSlot
  dirFlags[pSlot] = pFlags
  dirRoots[dirState[5]++] = pSlot
  dirState[4] = cursor
  dirState[6] += pWidth
  dirState[7] += dirSt[DST_BLOCKS]
  dirState[8] += dirSt[DST_LANDMARKS]
  dirState[9] |= pFlags
  dirState[10] |= dirSt[DST_CEXT]
  const m = dirSt[DST_MAXLT]
  if (m > dirState[11]) dirState[11] = m
}

/**
 * Process a bounded slice `[startIdx, endIdx)` of `VNextTokenBuffer`.
 * Calling in 8K-token slices triggers V8 entry-point TurboFan compilation within the first
 * ~1% of a 12M document — eliminating OSR deopt traps and interpreter fallbacks completely!
 * Returns the next token index (may exceed `endIdx` slightly if a newline run straddles `endIdx`),
 * or `-1` to bail to the general collector path.
 */
function streamQuasarDirectSlice(
  buf: VNextTokenBuffer,
  source: string,
  dialectTable: Uint16Array,
  cap: number,
  startIdx: number,
  endIdx: number,
  n: number,
  chunks: VNextSyntaxChunk[],
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; bytesAllocated: number },
): number {
  const kinds = buf.kinds
  const flags = buf.flags
  const tagIds = buf.tagIds
  const starts = buf.starts
  const ends = buf.ends
  const attrStarts = buf.attrStarts
  const attrEnds = buf.attrEnds
  const srcLen = source.length
  let nextHash = dirState[12]
  const hasAnyHash = dirState[13] !== 0

  let cursor = dirState[0]
  let relOffset = dirState[1]
  let sp = dirState[2]
  let inPara = dirState[3]

  let i = startIdx
  while (i < endIdx) {
    const k = kinds[i]
    const f = flags[i]

    if (k === VNEXT_TOK_TEXT) {
      const s = starts[i]
      const e = ends[i]
      const w = e - s
      let tf = 0
      let ext = 0
      if ((f & (VNEXT_TOK_FLAG_RAW | VNEXT_TOK_FLAG_TEXT_BRACKET)) !== 0) {
        if ((f & VNEXT_TOK_FLAG_RAW) !== 0) {
          for (let p = s; p < e; p++) {
            const c = source.charCodeAt(p)
            if (c === 10 || c === 13) { tf |= VNEXT_FLAG_HAS_NEWLINE; break }
          }
        }
        if (w >= 3) {
          const c0 = source.charCodeAt(s)
          if (c0 === 91) {
            ext = VNEXT_EXT_HAS_LITERAL_BRACKET
            if (source.charCodeAt(e - 1) === 93) tf |= VNEXT_FLAG_LINT_UNCLEAN
          } else if ((f & VNEXT_TOK_FLAG_RAW) !== 0 && c0 <= 32 && w <= 64) {
            const bi = source.indexOf('[', s)
            if (bi !== -1 && bi < e) ext = VNEXT_EXT_HAS_LITERAL_BRACKET
          }
        }
      }
      if (sp === 0) {
        dirState[0] = cursor; dirState[1] = relOffset; dirState[2] = sp; dirState[3] = inPara
        if (!openDirectParagraph(cap, chunks, occAlloc, metrics)) return -1
        cursor = dirState[0]; relOffset = dirState[1]; sp = dirState[2]; inPara = dirState[3]
      } else if (cursor >= cap) {
        dirState[0] = cursor; dirState[1] = relOffset; dirState[2] = sp
        if (!flushDirectBuffer(chunks, occAlloc, metrics)) return -1
        cursor = dirState[0]; relOffset = dirState[1]
      }
      const pb = (sp - 1) << 4
      const slot = cursor++
      dirStart[slot] = relOffset
      dirWidth[slot] = w
      dirLead[slot] = 0
      dirTrail[slot] = 0
      dirSub[slot] = 1
      dirPar[slot] = slot - dirSt[pb + DST_SLOT]
      dirFlags[slot] = tf
      dirKind[slot] = VNEXT_KIND_TEXT
      dirSt[pb + DST_CCOUNT]++
      if (tf !== 0) dirSt[pb + DST_CFLAGS] |= tf
      if (ext !== 0) dirSt[pb + DST_CEXT] |= ext
      relOffset += w
      i++
      continue
    }

    if (k === VNEXT_TOK_NEWLINE) {
      if (inPara !== 0 && sp === 1) {
        dirState[0] = cursor; dirState[1] = relOffset
        closeDirectParagraph()
        sp = 0; inPara = 0
      }
      let firstNl = true
      while (i < n && kinds[i] === VNEXT_TOK_NEWLINE) {
        const w = ends[i] - starts[i]
        const nlKind = firstNl ? VNEXT_KIND_SPACING : VNEXT_KIND_EMPTY_LINE
        const nlFlags = w === 1 ? VNEXT_FLAG_HAS_NEWLINE : (VNEXT_FLAG_HAS_NEWLINE | VNEXT_FLAG_NON_CANONICAL_EXPORT)
        if (cursor >= cap) {
          dirState[0] = cursor; dirState[1] = relOffset; dirState[2] = sp
          if (!flushDirectBuffer(chunks, occAlloc, metrics)) return -1
          cursor = dirState[0]; relOffset = dirState[1]
        }
        const slot = cursor++
        dirStart[slot] = relOffset
        dirWidth[slot] = w
        dirLead[slot] = 0
        dirTrail[slot] = 0
        dirSub[slot] = 1
        dirFlags[slot] = nlFlags
        dirKind[slot] = nlKind
        if (sp === 0) {
          dirPar[slot] = 0
          dirRoots[dirState[5]++] = slot
          dirState[4] = cursor
          dirState[6] += w
          dirState[9] |= nlFlags
        } else {
          const pb = (sp - 1) << 4
          dirPar[slot] = slot - dirSt[pb + DST_SLOT]
          dirSt[pb + DST_CCOUNT]++
          dirSt[pb + DST_CFLAGS] |= nlFlags
        }
        relOffset += w
        firstNl = false
        i++
      }
      continue
    }

    if (k === VNEXT_TOK_OPEN) {
      const tagId = tagIds[i]
      if (tagId >= VNEXT_FIRST_DYNAMIC_TAG_ID || VNEXT_TAG_IS_SPECIAL_OPEN[tagId] !== 0) return -1
      const kindId = dialectTable[tagId]
      if (kindId === VNEXT_KIND_CUSTOM) return -1

      if (inPara !== 0 && sp === 1 && VNEXT_KIND_BREAKS_PARAGRAPH[kindId] === 1) {
        dirState[0] = cursor; dirState[1] = relOffset
        closeDirectParagraph()
        sp = 0; inPara = 0
      } else if (sp === 0 && VNEXT_KIND_BREAKS_PARAGRAPH[kindId] === 0) {
        dirState[0] = cursor; dirState[1] = relOffset; dirState[2] = sp; dirState[3] = inPara
        if (!openDirectParagraph(cap, chunks, occAlloc, metrics)) return -1
        cursor = dirState[0]; relOffset = dirState[1]; sp = dirState[2]; inPara = dirState[3]
      }

      if (sp >= 16) return -1
      if (cursor >= cap) {
        dirState[0] = cursor; dirState[1] = relOffset; dirState[2] = sp
        if (!flushDirectBuffer(chunks, occAlloc, metrics)) return -1
        cursor = dirState[0]; relOffset = dirState[1]
      }

      const leadW = ends[i] - starts[i]
      const as = attrStarts[i]
      const ae = attrEnds[i]
      let openTokFlags = f
      if (kindId === VNEXT_KIND_URL && ae > as) {
        if (!hasAnyHash) {
          openTokFlags |= 1024
        } else {
          if (nextHash < as) { nextHash = source.indexOf('#', as); if (nextHash === -1) nextHash = srcLen }
          if (nextHash >= ae) openTokFlags |= 1024
        }
      }
      let selfExt = VNEXT_KIND_EXT_FLAG[kindId]
      if (tagId === VNEXT_TAG_STRIKE || tagId === VNEXT_TAG_COLOUR || tagId === VNEXT_TAG_CENTER) selfExt |= VNEXT_EXT_HAS_DEPRECATED
      if ((openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) selfExt |= VNEXT_EXT_HAS_DIAG_ATTR
      if (sp > 0 && VNEXT_KIND_IS_BLOCK_DIAG_TARGET[kindId] === 1) {
        for (let s = sp - 1; s >= 0; s--) {
          if (VNEXT_KIND_IS_INLINE_DIAG_PARENT[dirSt[(s << 4) + DST_KIND]] === 1) { selfExt |= VNEXT_EXT_HAS_DIAG_ATTR; break }
        }
      }

      const slot = cursor++
      dirStart[slot] = relOffset
      dirLead[slot] = leadW
      dirPar[slot] = sp === 0 ? 0 : slot - dirSt[((sp - 1) << 4) + DST_SLOT]
      dirKind[slot] = kindId
      const sb = sp << 4
      dirSt[sb + DST_SLOT] = slot
      dirSt[sb + DST_TAG] = tagId
      dirSt[sb + DST_KIND] = kindId
      dirSt[sb + DST_OFLAGS] = openTokFlags
      dirSt[sb + DST_AS] = as
      dirSt[sb + DST_AE] = ae
      dirSt[sb + DST_LEAD] = leadW
      dirSt[sb + DST_CCOUNT] = 0
      dirSt[sb + DST_COLORS] = 0
      dirSt[sb + DST_CFLAGS] = 0
      dirSt[sb + DST_CEXT] = selfExt
      dirSt[sb + DST_BLOCKS] = VNEXT_KIND_IS_COUNTED_BLOCK[kindId]
      dirSt[sb + DST_LANDMARKS] = VNEXT_KIND_IS_LANDMARK[kindId]
      dirSt[sb + DST_MAXLT] = leadW
      sp++
      relOffset += leadW
      i++
      continue
    }

    if (k === VNEXT_TOK_CLOSE) {
      const tagId = tagIds[i]
      if (sp === 0) return -1
      const fb = (sp - 1) << 4
      if (dirSt[fb + DST_TAG] !== tagId) return -1
      sp--
      const closeW = ends[i] - starts[i]
      const closeHasUpper = (f & VNEXT_TOK_FLAG_HAS_UPPER) !== 0
      const slot = dirSt[fb + DST_SLOT]
      const fKindId = dirSt[fb + DST_KIND]
      const openTokFlags = dirSt[fb + DST_OFLAGS]
      const openHasUpper = (openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0
      const aStart = dirSt[fb + DST_AS]
      const aEnd = dirSt[fb + DST_AE]
      const leadW = dirSt[fb + DST_LEAD]
      const len = dirSt[fb + DST_CCOUNT]
      const colors = dirSt[fb + DST_COLORS]
      const childFlags = dirSt[fb + DST_CFLAGS]
      let childExt = dirSt[fb + DST_CEXT]
      let maxLT = dirSt[fb + DST_MAXLT]
      if (closeW > maxLT) maxLT = closeW
      relOffset += closeW
      const w = relOffset - dirStart[slot]
      const sub = cursor - slot

      let summary = childFlags
      if (!openHasUpper && !closeHasUpper && fKindId === VNEXT_KIND_BOX) {
        summary |= VNEXT_FLAG_HAS_LANDMARK
        if ((childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) summary |= VNEXT_FLAG_HAS_MULTILINE_BLOCK
        if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
        const aLen = aEnd - aStart
        if (aLen === 0) {
          summary |= VNEXT_FLAG_LINT_UNCLEAN
          if (leadW !== 5 || closeW !== 6) summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
          if (leadW > 0) childExt |= VNEXT_EXT_HAS_BOX_MISSING_EQ
        } else {
          if (len === 0 || aLen <= 1 || source.charCodeAt(aStart) !== 61) {
            summary |= VNEXT_FLAG_LINT_UNCLEAN | VNEXT_FLAG_NON_CANONICAL_EXPORT
          } else if (leadW !== 5 + aLen || closeW !== 6) {
            summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
          } else {
            const c1 = source.charCodeAt(aStart + 1)
            if (c1 === 34 || c1 === 39) {
              summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
            } else {
              for (let j = aStart + 1; j < aEnd; j++) {
                const cj = source.charCodeAt(j)
                if (cj === 58 || cj === 91) { summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT; break }
              }
            }
          }
        }
      } else if (!openHasUpper && !closeHasUpper && fKindId === VNEXT_KIND_URL) {
        if ((childFlags & VNEXT_FLAG_HAS_URL) !== 0) summary |= VNEXT_FLAG_HAS_SAME_NAME_NEST
        summary |= VNEXT_FLAG_HAS_URL | VNEXT_FLAG_LINT_UNCLEAN
        if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
        const aLen = aEnd - aStart
        const c0 = aLen > 0 ? source.charCodeAt(aStart) : 0
        if (aLen <= 1 || c0 !== 61 || leadW !== 5 + aLen || closeW !== 6) {
          summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
        } else {
          const c1 = source.charCodeAt(aStart + 1)
          if (c1 === 34 || c1 === 39 || c1 === 32 || source.charCodeAt(aEnd - 1) === 32) {
            summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
          }
        }
        if (aLen > 0 && (openTokFlags & 1024) === 0) {
          for (let j = aStart; j < aEnd; j++) {
            if (source.charCodeAt(j) === 35) { summary |= VNEXT_FLAG_HAS_FRAGMENT_URL; break }
          }
        }
        if (!isFastCleanUrlAttr(source, aStart, aEnd, len, childFlags)) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
      } else if (!openHasUpper && !closeHasUpper && fKindId === VNEXT_KIND_COLOR && (openTokFlags & VNEXT_TOK_FLAG_FAST_HEX_COLOR) !== 0 && closeW === 8) {
        if ((childFlags & VNEXT_FLAG_HAS_COLOR) !== 0) summary |= VNEXT_FLAG_HAS_SAME_NAME_NEST
        summary |= VNEXT_FLAG_HAS_COLOR
        if (len === 0) { summary |= VNEXT_FLAG_LINT_UNCLEAN; childExt |= VNEXT_EXT_HAS_EMPTY_TAG }
        else if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
      } else if (!openHasUpper && !closeHasUpper && fKindId >= VNEXT_KIND_BOLD && fKindId <= VNEXT_KIND_UNDERLINE && leadW === 3 && closeW === 4) {
        const selfBit = fKindId === VNEXT_KIND_BOLD ? VNEXT_FLAG_HAS_BOLD : fKindId === VNEXT_KIND_ITALIC ? VNEXT_FLAG_HAS_ITALIC : VNEXT_FLAG_HAS_UNDERLINE
        if ((childFlags & selfBit) !== 0) summary |= VNEXT_FLAG_HAS_SAME_NAME_NEST | VNEXT_FLAG_LINT_UNCLEAN
        summary |= selfBit
        if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
        if (len === 0) { summary |= VNEXT_FLAG_LINT_UNCLEAN; childExt |= VNEXT_EXT_HAS_EMPTY_TAG }
      } else {
        summary = computeColdCloseDirect(
          fKindId, tagId, openTokFlags, closeHasUpper, aStart, aEnd, leadW, closeW,
          w, len, childFlags, childExt, colors, source, slot, starts[i],
        )
        childExt = coldCloseExtOut
      }

      dirWidth[slot] = w
      dirTrail[slot] = closeW
      dirSub[slot] = sub
      dirFlags[slot] = summary

      if (sp === 0) {
        dirRoots[dirState[5]++] = slot
        dirState[4] = cursor
        dirState[6] += w
        dirState[7] += dirSt[fb + DST_BLOCKS]
        dirState[8] += dirSt[fb + DST_LANDMARKS]
        dirState[9] |= summary
        dirState[10] |= childExt
        if (fKindId === VNEXT_KIND_COLOR) dirState[10] |= VNEXT_EXT_HAS_ROOT_COLOR
        if (maxLT > dirState[11]) dirState[11] = maxLT
      } else {
        const pb = (sp - 1) << 4
        dirSt[pb + DST_CCOUNT]++
        if (fKindId === VNEXT_KIND_COLOR && dirSt[pb + DST_COLORS] < 3) dirSt[pb + DST_COLORS]++
        dirSt[pb + DST_CFLAGS] |= summary
        dirSt[pb + DST_CEXT] |= childExt
        dirSt[pb + DST_BLOCKS] += dirSt[fb + DST_BLOCKS]
        dirSt[pb + DST_LANDMARKS] += dirSt[fb + DST_LANDMARKS]
        if (maxLT > dirSt[pb + DST_MAXLT]) dirSt[pb + DST_MAXLT] = maxLT
      }
      i++
      continue
    }

    return -1
  }

  dirState[0] = cursor
  dirState[1] = relOffset
  dirState[2] = sp
  dirState[3] = inPara
  dirState[12] = nextHash
  return i
}

function tryBuildQuasarRootDirect(
  buf: VNextTokenBuffer,
  dialectConfig: DialectConfig,
  layoutConfig: VNextLayoutConfig,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; branchesCreated: number; bytesAllocated: number },
): VNextContainerNode | null {
  const cap = layoutConfig.chunkCapacity
  if (
    dialectConfig.pairing !== 'quasar' ||
    dialectConfig.strictMode ||
    cap > 255 ||
    cap < 16 ||
    buf.hasAttrBracket ||
    buf.hasAttrNewline
  ) {
    return null
  }
  const source = buf.source
  const n = buf.count
  if (n === 0 || source.indexOf('$') !== -1) return null

  const dialectTable = getVNextDialectTagTable(dialectConfig.dialect)
  const nextHash = source.indexOf('#')
  const docOccId = occAlloc.allocate()
  const chunks: VNextSyntaxChunk[] = []
  dirState.fill(0)
  dirState[12] = nextHash === -1 ? source.length : nextHash
  dirState[13] = nextHash === -1 ? 0 : 1

  let i = 0
  while (i < n) {
    const sliceEnd = i + 8192 < n ? i + 8192 : n
    i = streamQuasarDirectSlice(buf, source, dialectTable, cap, i, sliceEnd, n, chunks, occAlloc, metrics)
    if (i < 0) return null
  }

  if (dirState[3] !== 0 && dirState[2] === 1) {
    closeDirectParagraph()
  }
  if (dirState[2] > 0) return null
  if (dirState[5] > 0) {
    chunks.push(flushDirectScratchChunk(
      dirState[4], dirState[5], dirState[6], dirState[7], dirState[8], dirState[9], dirState[10], dirState[11],
      occAlloc, metrics,
    ))
  }

  const body = buildVNextBranchTree(chunks, layoutConfig.branchFactor, metrics)
  return new VNextContainerNode({
    occurrenceId: docOccId,
    kindId: VNEXT_KIND_DOCUMENT,
    leading: 0,
    trailing: 0,
    selfFlags: body.flagsMask,
    selfExtFlags: 0,
    isBlock: false,
    isLandmark: false,
    attrText: undefined,
    titleSubtree: undefined,
    body,
  })
}

export function createDocumentRevision(
  sourceText: string,
  dialectConfig: DialectConfig = { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 },
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  const source = VNextSourceSnapshot.fromString(sourceText)
  // Native SoA: Scan ONCE into pooled flat typed arrays, feed BOTH VNextTokenIndex and VNextParser!
  const initTokCap = sourceText.length < 256 ? 64 : Math.min(Math.max(256, (sourceText.length >> 3) + (sourceText.length >> 5)), 1 << 23)
  const tokenBuf = acquireScratchTokenBuffer(sourceText, initTokCap)
  let col: VNextNativeCollector | null = null
  try {
    scanVNextTokens(sourceText, { pairing: dialectConfig.pairing, reuseBuf: tokenBuf })
    const tokenIndex = VNextTokenIndex.fromBuffer(tokenBuf, dialectConfig.pairing, layoutConfig, sourceText.length)
    let occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId')
    const metrics = { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }
    let root = tryBuildQuasarRootDirect(tokenBuf, dialectConfig, layoutConfig, occAlloc, metrics)
    let kinds: readonly string[]
    if (root !== null) {
      kinds = VNEXT_BUILTIN_KIND_NAMES
    } else {
      occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId')
      const estNodes = Math.min(Math.max(256, ((tokenBuf.count * 3) >>> 2) + 64), 1 << 23)
      col = acquireScratchCollector(sourceText, undefined, estNodes)
      const rootPostRow = parseIntoCollector(tokenBuf, dialectConfig, true, col)
      root = buildContainerFromCollector(col, rootPostRow, dialectConfig, layoutConfig, occAlloc, metrics, true)
      kinds = col.snapshotKinds()
    }
    const revId = revisionIdAllocator.allocate()
    const branchId = branchIdAllocator.allocate()

    const syntax = new VNextSyntaxSnapshot({
      revisionId: revId,
      root,
      kinds,
      config: layoutConfig,
      nextOccurrenceId: occAlloc.peekNext as OccurrenceId,
    })
    return {
      id: revId,
      parentRevisionId: null,
      historyBranchId: branchId,
      source,
      syntax,
      tokenIndex,
      hasParsedTokenIndex: true,
      deltaFromParent: null,
      dialectConfig,
      occAllocator: occAlloc,
    }
  } finally {
    if (col !== null) releaseScratchCollector(col)
    releaseScratchTokenBuffer(tokenBuf)
  }
}

// ─── Incremental Persistent Edit (Fast-Prose + Local CoW Splice) ─────────────

function collectBranchLeaves(
  items: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[],
  out: (VNextSyntaxChunk | VNextContainerNode)[],
): void {
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'branch') {
      collectBranchLeaves(it.children, out)
    } else {
      out.push(it)
    }
  }
}

function spliceBranchByOffset(
  branch: VNextChildBranch,
  baseOffset: number,
  editStart: number,
  editEnd: number,
  replacementItems: readonly (VNextSyntaxChunk | VNextContainerNode)[],
  branchFactor: number,
  metrics: { branchesCreated: number; replacedChunkIds: ChunkId[]; insertedChunkIds: ChunkId[] },
): VNextChildBranch {
  if (branch.height === 0) {
    let off = baseOffset
    let firstAffected = -1
    let lastAffected = -1
    for (let i = 0; i < branch.children.length; i++) {
      const c = branch.children[i]
      const cEnd = off + c.utf16Width
      const overlaps = editStart === editEnd
        ? (editStart >= off && (editStart < cEnd || (i === branch.children.length - 1 && editStart === cEnd)))
        : (cEnd > editStart && off < editEnd)
      if (overlaps) {
        if (firstAffected === -1) firstAffected = i
        lastAffected = i
        metrics.replacedChunkIds.push(c.chunkId)
      }
      off = cEnd
    }
    if (firstAffected === -1) {
      if (replacementItems.length === 0) return branch
      firstAffected = branch.children.length
      lastAffected = branch.children.length - 1
    }
    for (let r = 0; r < replacementItems.length; r++) metrics.insertedChunkIds.push(replacementItems[r].chunkId)
    if (firstAffected === lastAffected && replacementItems.length === 1) {
      const nextChildren = branch.children.slice() as (VNextSyntaxChunk | VNextContainerNode)[]
      nextChildren[firstAffected] = replacementItems[0]
      metrics.branchesCreated++
      return new VNextChildBranch(0, nextChildren)
    }
    const nextChildren = [
      ...branch.children.slice(0, firstAffected),
      ...replacementItems,
      ...branch.children.slice(lastAffected + 1),
    ] as (VNextSyntaxChunk | VNextContainerNode)[]
    if (nextChildren.length === 0) {
      metrics.branchesCreated++
      return new VNextChildBranch(0, [])
    }
    return buildVNextBranchTree(nextChildren, branchFactor, metrics)
  }

  let off = baseOffset
  const expectedChildHeight = branch.height - 1
  const nextChildren: VNextChildBranch[] = []
  let inserted = false
  let heightMismatch = false
  for (let i = 0; i < branch.children.length; i++) {
    const child = branch.children[i] as VNextChildBranch
    const cEnd = off + child.utf16Width
    const overlaps = editStart === editEnd
      ? (editStart >= off && (editStart < cEnd || (i === branch.children.length - 1 && editStart === cEnd)))
      : (cEnd > editStart && off < editEnd)
    if (!overlaps) {
      if (child.height !== expectedChildHeight) heightMismatch = true
      nextChildren.push(child)
    } else {
      // Recurse into every overlapping child: insert replacements in the first,
      // and splice out only the overlapped prefix of subsequent overlapping children
      // so untouched trailing chunks after `editEnd` are preserved.
      const subReplacement = !inserted ? replacementItems : []
      inserted = true
      const sub = spliceBranchByOffset(child, off, editStart, editEnd, subReplacement, branchFactor, metrics)
      if (sub.children.length > 0) {
        if (sub.height === expectedChildHeight) {
          nextChildren.push(sub)
        } else if (sub.height === branch.height) {
          // O(branchFactor) B-Tree split propagation: unpack uniform children directly.
          for (let k = 0; k < sub.children.length; k++) {
            const grand = sub.children[k] as VNextChildBranch
            if (grand.height !== expectedChildHeight) heightMismatch = true
            nextChildren.push(grand)
          }
        } else {
          heightMismatch = true
          nextChildren.push(sub)
        }
      }
    }
    off = cEnd
  }

  if (nextChildren.length === 0) {
    metrics.branchesCreated++
    return new VNextChildBranch(0, [])
  }
  if (heightMismatch) {
    const leaves: (VNextSyntaxChunk | VNextContainerNode)[] = []
    collectBranchLeaves(nextChildren, leaves)
    return buildVNextBranchTree(leaves, branchFactor, metrics)
  }
  if (nextChildren.length <= branchFactor) {
    metrics.branchesCreated++
    return new VNextChildBranch(branch.height, nextChildren)
  }

  // Propagate overflow upward preserving uniform B-Tree height.
  let level: VNextChildBranch[] = nextChildren
  let curHeight = branch.height
  while (level.length > branchFactor) {
    const grouped: VNextChildBranch[] = []
    for (let i = 0; i < level.length; i += branchFactor) {
      metrics.branchesCreated++
      grouped.push(new VNextChildBranch(curHeight, level.slice(i, i + branchFactor)))
    }
    level = grouped
    curHeight++
  }
  if (level.length === 1) return level[0]
  metrics.branchesCreated++
  return new VNextChildBranch(curHeight, level)
}

function findSpanForEdit(
  branch: VNextChildBranch,
  baseOffset: number,
  editStart: number,
  editEnd: number,
): {
  start: number
  end: number
  singleChunk?: VNextSyntaxChunk
  containerDescent?: { container: VNextContainerNode; containerStart: number }
  containerOpener?: { container: VNextContainerNode; containerStart: number }
} {
  let off = baseOffset
  let start = -1
  let end = -1
  let singleChunk: VNextSyntaxChunk | undefined
  let hits = 0
  for (let i = 0; i < branch.children.length; i++) {
    const c = branch.children[i]
    const cEnd = off + c.utf16Width
    const overlaps = editStart === editEnd
      ? (editStart >= off && (editStart < cEnd || (i === branch.children.length - 1 && editStart === cEnd)))
      : (cEnd > editStart && off < editEnd)
    if (overlaps) {
      if (c.kind === 'branch') {
        const sub = findSpanForEdit(c, off, editStart, editEnd)
        if ((sub.containerDescent || sub.containerOpener) && start === -1 && editEnd <= cEnd) return sub
        if (start === -1) { start = sub.start; singleChunk = sub.singleChunk }
        else singleChunk = undefined
        end = sub.end
        hits++
      } else if (c.kind === 'container' && editStart >= off + c.leading && editEnd <= cEnd - c.trailing) {
        return { start: off, end: cEnd, containerDescent: { container: c, containerStart: off } }
      } else if (c.kind === 'container' && c.leading > 2 && editStart > off && editEnd < off + c.leading) {
        return { start: off, end: cEnd, containerOpener: { container: c, containerStart: off } }
      } else {
        if (start === -1) { start = off; singleChunk = c.kind === 'chunk' ? c : undefined }
        else singleChunk = undefined
        end = cEnd
        hits++
      }
    }
    off = cEnd
  }
  if (start === -1) return { start: baseOffset, end: baseOffset }
  return { start, end, singleChunk: hits === 1 ? singleChunk : undefined }
}

const RAW_OR_GLOBAL_TAG_RE = /\[\/?(?:code|imagemap|raw|noparse)\b/i
const QUASAR_RAW_TAG_RE = /\[\/?(?:code|raw|noparse)\b/i
const OSU_COUNT_OR_RAW_TAG_RE = /\[\/?(?:code|imagemap|raw|noparse|quote|list)\b|\[\*\]/i
const OSU_NONLOCAL_TAG_RE = /\[\/?(?:code|imagemap|raw|noparse|quote|list|box|boxw|spoilerbox|url|email|img|heading|audio|profile|youtube|c)\b|\[\*\]/i

const OSU_GLOBAL_TAG_TABLE = new Uint8Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
for (const tid of [
  VNEXT_TAG_CODE, VNEXT_TAG_IMAGEMAP, VNEXT_TAG_QUOTE, VNEXT_TAG_LIST, VNEXT_TAG_STAR,
  VNEXT_TAG_BOX, VNEXT_TAG_BOXW, VNEXT_TAG_SPOILERBOX, VNEXT_TAG_URL, VNEXT_TAG_EMAIL,
  VNEXT_TAG_IMG, VNEXT_TAG_HEADING, VNEXT_TAG_AUDIO, VNEXT_TAG_PROFILE, VNEXT_TAG_YOUTUBE, VNEXT_TAG_C,
]) {
  OSU_GLOBAL_TAG_TABLE[tid] = 1
}

const OSU_NON_DOTALL_TAG_TABLE = new Uint8Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
for (const tid of [
  VNEXT_TAG_HEADING, VNEXT_TAG_AUDIO, VNEXT_TAG_PROFILE, VNEXT_TAG_EMAIL, VNEXT_TAG_URL, VNEXT_TAG_YOUTUBE, VNEXT_TAG_C,
]) {
  OSU_NON_DOTALL_TAG_TABLE[tid] = 1
}

function isNewlineCode(c: number): boolean {
  return c === 10 || c === 13
}

function isListItemPrefix(s: string): boolean {
  return s.length >= 3 && s.charCodeAt(0) === 91 && s.charCodeAt(1) === 42 && s.charCodeAt(2) === 93
}

function isAsciiAlnum(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

function isAllAsciiAlnum(s: string): boolean {
  if (s.length === 0) return false
  for (let i = 0; i < s.length; i++) {
    if (!isAsciiAlnum(s.charCodeAt(i))) return false
  }
  return true
}

/**
 * O(log N) check: does ANY subtree strictly before `targetOffset` (excluding enclosing
 * ancestors of `targetOffset` whose balanced wrappers are tracked separately) contain
 * an unbalanced tag or a crossed tag?
 */
function hasFlagBeforeOffset(
  root: VNextContainerNode,
  targetOffset: number,
  flagMask: number,
  extMask: number,
): boolean {
  if (targetOffset <= 0) return false
  if ((root.flagsMask & flagMask) === 0 && (root.extFlagsMask & extMask) === 0) return false
  let item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk = root
  let baseOff = 0
  while (true) {
    if ((item.flagsMask & flagMask) === 0 && (item.extFlagsMask & extMask) === 0) return false
    if (item.kind === 'chunk') {
      const cols = readChunkColumnsInternal(item)
      const localTarget = targetOffset - baseOff
      const sd = cols.startDelta
      const n = item.rowCount
      if (flagMask !== 0 && cols.flags !== null) {
        const f = cols.flags
        for (let i = 0; i < n; i++) {
          if (sd[i] >= localTarget) break
          if ((f[i] & flagMask) !== 0) return true
        }
      }
      if (extMask !== 0 && (item.extFlagsMask & extMask) !== 0) {
        // Conservative within the target chunk: check if any row strictly before localTarget is unbalanced
        const lead = cols.leading
        const trail = cols.trailing
        const kIds = cols.kindIds
        for (let i = 0; i < n; i++) {
          if (sd[i] >= localTarget) break
          const kid = kIds[i]
          if (lead[i] > 0 && trail[i] === 0 && (kid >= BUILTIN_KIND_COUNT || VNEXT_KIND_NO_CLOSE_REQUIRED[kid] === 0)) {
            return true
          }
          if ((extMask & VNEXT_EXT_HAS_UNBALANCED) !== 0 && (kid === 32 || kid === 33)) return true
        }
      }
      return false
    }
    if (item.kind === 'container') {
      // If an enclosing container itself is unclosed (trailing === 0), we cannot assume clean prefix
      if ((extMask & VNEXT_EXT_HAS_UNBALANCED) !== 0 && item.leading > 0 && item.trailing === 0) {
        return true
      }
      baseOff += item.leading
      item = item.body
      continue
    }
    const children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = item.children
    let next: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch | null = null
    let off = baseOff
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      const cEnd = off + c.utf16Width
      if (cEnd <= targetOffset) {
        if ((c.flagsMask & flagMask) !== 0 || (c.extFlagsMask & extMask) !== 0) return true
      } else {
        next = c
        baseOff = off
        break
      }
      off = cEnd
    }
    if (next === null) return false
    item = next
  }
}

function hasCrossingBeforeOffset(root: VNextContainerNode, targetOffset: number): boolean {
  return hasFlagBeforeOffset(root, targetOffset, VNEXT_FLAG_HAS_CROSSING, 0)
}

/**
 * O(log N) right-to-left descent returning the maximum end offset <= `targetOffset`
 * of any unbalanced node of kind `targetKindId` inside a crossing subtree before `targetOffset`
 * (or -1 if no such tag could possibly have been auto-closed before `targetOffset`).
 *
 * Soundness: `VNextParser` adds `innerTid` to `autoClosed` ONLY when closing a node
 * that leaves an inner `innerTid` frame with `leading > 0 && trailing === 0` (which sets
 * `VNEXT_EXT_HAS_UNBALANCED` on every ancestor and has `kindId === targetKindId`).
 */
function findLastCrossingEndBeforeForKind(
  root: VNextContainerNode,
  targetOffset: number,
  targetKindId: number,
): number {
  if (
    targetOffset <= 0 ||
    (root.flagsMask & VNEXT_FLAG_HAS_CROSSING) === 0 ||
    (root.extFlagsMask & VNEXT_EXT_HAS_UNBALANCED) === 0
  ) {
    return -1
  }
  const visit = (item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk, baseOff: number): number => {
    if (
      baseOff >= targetOffset ||
      (item.extFlagsMask & VNEXT_EXT_HAS_UNBALANCED) === 0
    ) {
      return -1
    }
    if (item.kind === 'chunk') {
      const cols = readChunkColumnsInternal(item)
      const sd = cols.startDelta
      const w = cols.width
      const lead = cols.leading
      const trail = cols.trailing
      const kIds = cols.kindIds
      const localTarget = targetOffset - baseOff
      let best = -1
      for (let i = item.rowCount - 1; i >= 0; i--) {
        if (kIds[i] !== targetKindId) continue
        if (lead[i] === 0 || trail[i] !== 0) continue
        const end = sd[i] + w[i]
        if (end <= localTarget && baseOff + end > best) {
          best = baseOff + end
        }
      }
      return best
    }
    if (item.kind === 'container') {
      const cEnd = baseOff + item.utf16Width
      if (item.kindId === targetKindId && item.leading > 0 && item.trailing === 0 && cEnd <= targetOffset) {
        return cEnd
      }
      return visit(item.body, baseOff + item.leading)
    }
    const children = item.children
    let off = baseOff
    const starts = new Array<number>(children.length)
    for (let i = 0; i < children.length; i++) {
      starts[i] = off
      off += children[i].utf16Width
    }
    for (let i = children.length - 1; i >= 0; i--) {
      if (starts[i] >= targetOffset) continue
      const c = children[i]
      if ((c.extFlagsMask & VNEXT_EXT_HAS_UNBALANCED) === 0) continue
      const hit = visit(c, starts[i])
      if (hit !== -1) return hit
    }
    return -1
  }
  return visit(root, 0)
}

function isTagNameCharCode(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 45 || c === 42
}

function endsWithIncompleteCloseTag(sliceText: string): boolean {
  let i = sliceText.length - 1
  if (i < 1) return false
  while (i >= 1 && isTagNameCharCode(sliceText.charCodeAt(i))) i--
  return i >= 1 && sliceText.charCodeAt(i) === 47 /* / */ && sliceText.charCodeAt(i - 1) === 91 /* [ */
}

function escapeRegExpLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isVerifiedOpenTagAt(rev: VNextDocumentRevision, offset: number, tagName: string): boolean {
  const len = rev.source.utf16Length
  if (offset < 0 || offset + 1 + tagName.length >= len) return false
  if (rev.source.reader.charCodeAt(offset) !== 91 /* [ */) return false
  const afterChar = rev.source.reader.charCodeAt(offset + 1 + tagName.length)
  if (isTagNameCharCode(afterChar)) return false
  if (rev.source.slice(offset + 1, offset + 1 + tagName.length).toLowerCase() !== tagName) return false
  const hit = findAtOffset(rev.syntax, offset)
  return (
    hit !== null &&
    hit.utf16Start === offset &&
    hit.leading > 0 &&
    hit.kindName !== 'text' &&
    hit.kindName !== 'error' &&
    hit.kindName !== 'discarded_tag' &&
    hit.kindName !== 'discarded_box_close'
  )
}

const OPEN_TAG_RE_CACHE = new Map<string, RegExp>()
const OPEN_OR_CLOSE_TAG_RE_CACHE = new Map<string, RegExp>()

function getCachedOpenTagRe(tagName: string): RegExp {
  let re = OPEN_TAG_RE_CACHE.get(tagName)
  if (re === undefined) {
    re = new RegExp(`\\[${escapeRegExpLiteral(tagName)}(?=[\\s=\\]])`, 'gi')
    OPEN_TAG_RE_CACHE.set(tagName, re)
  }
  re.lastIndex = 0
  return re
}

function getCachedOpenOrCloseTagRe(tagName: string): RegExp {
  let re = OPEN_OR_CLOSE_TAG_RE_CACHE.get(tagName)
  if (re === undefined) {
    re = new RegExp(`\\[(\\/?)${escapeRegExpLiteral(tagName)}(?=[\\s=\\]])`, 'gi')
    OPEN_OR_CLOSE_TAG_RE_CACHE.set(tagName, re)
  }
  re.lastIndex = 0
  return re
}

/**
 * Proves `tagName` CANNOT be in `incomingAutoClosed` at `sStart` by finding a verified
 * parsed opener `[tagName...]` strictly after `lastCrossingEnd` and strictly before `sStart`
 * (executing `autoClosed.delete(tagId)` with zero subsequent crossings before `sStart`).
 */
function isTagNotInIncomingAutoClosed(
  rev: VNextDocumentRevision,
  sStart: number,
  lastCrossingEnd: number,
  tagName: string,
): boolean {
  if (lastCrossingEnd < 0) return true
  if ((rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_DEEP_NEST) !== 0) return false
  if (sStart <= lastCrossingEnd) return false
  const maxWinStart = Math.max(lastCrossingEnd, sStart - 32_768)
  const re = getCachedOpenTagRe(tagName)
  // Progressive backward windowing: probe nearest 2 KB first (99% hit rate), expand to 32 KB only if needed.
  let segEnd = sStart
  let winSize = 2_048
  while (segEnd > maxWinStart) {
    const segStart = Math.max(maxWinStart, segEnd - winSize)
    const slice = rev.source.slice(segStart, segEnd)
    re.lastIndex = 0
    let lastVerified = -1
    let m: RegExpExecArray | null
    while ((m = re.exec(slice)) !== null) {
      lastVerified = m.index
    }
    if (lastVerified !== -1) {
      if (isVerifiedOpenTagAt(rev, segStart + lastVerified, tagName)) return true
      re.lastIndex = 0
      const matches: number[] = []
      while ((m = re.exec(slice)) !== null) matches.push(m.index)
      for (let i = matches.length - 2; i >= 0; i--) {
        if (isVerifiedOpenTagAt(rev, segStart + matches[i], tagName)) return true
      }
    }
    segEnd = segStart
    winSize = 32_768
  }
  return false
}

/**
 * Proves an `autoClosed` difference for `tagName` at `sEnd` can NEVER be observed in
 * `[sEnd, docEnd)`: either a verified `[tagName...]` opener executes `autoClosed.delete(tagId)`
 * strictly before any `[/tagName]` closer, or no physical `[/tagName]` exists in `[sEnd, docEnd)`.
 */
function isAutoCloseKilledOrUnusedAfter(
  rev: VNextDocumentRevision,
  sEnd: number,
  tagName: string,
): boolean {
  const docLen = rev.source.utf16Length
  if (sEnd >= docLen) return true
  if ((rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_DEEP_NEST) !== 0) return false
  const maxWinEnd = Math.min(docLen, sEnd + 32_768)
  const re = getCachedOpenOrCloseTagRe(tagName)
  // Progressive forward windowing: probe nearest 2 KB first, expand to 32 KB only if inconclusive.
  let segStart = sEnd
  let winSize = 2_048
  while (segStart < maxWinEnd) {
    const segEnd = Math.min(maxWinEnd, segStart + winSize)
    const slice = rev.source.slice(segStart, segEnd)
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(slice)) !== null) {
      const isClose = m[1] === '/'
      if (isClose) {
        if (slice.charCodeAt(m.index + 2 + tagName.length) === 93 /* ] */) return false
      } else {
        if (isVerifiedOpenTagAt(rev, segStart + m.index, tagName)) return true
      }
    }
    segStart = segEnd
    winSize = 32_768
  }
  return false
}

function autoClosedDiffNames(
  oldEnd: readonly string[] | null,
  newEnd: readonly string[] | null,
): string[] {
  if (oldEnd === null && newEnd === null) return []
  const diff: string[] = []
  if (oldEnd !== null) {
    for (let i = 0; i < oldEnd.length; i++) {
      if (newEnd === null || !newEnd.includes(oldEnd[i])) diff.push(oldEnd[i])
    }
  }
  if (newEnd !== null) {
    for (let i = 0; i < newEnd.length; i++) {
      if (oldEnd === null || !oldEnd.includes(newEnd[i])) diff.push(newEnd[i])
    }
  }
  return diff
}

interface QuasarConvergenceCandidate {
  readonly buf: VNextTokenBuffer
  readonly openedTags: ReadonlySet<number>
  readonly observedCloses: ReadonlySet<number>
}

function isDocParagraphBreakingTag(tid: number, dialect: 'osu' | 'miliastry' | 'lyne'): boolean {
  if (tid === VNEXT_TAG_STAR || tid >= VNEXT_FIRST_DYNAMIC_TAG_ID) return false
  const kindId = getVNextDialectTagTable(dialect)[tid]
  return kindId !== 0 && VNEXT_KIND_BREAKS_PARAGRAPH[kindId] === 1
}

function collectorRootBreaksParagraph(col: VNextNativeCollector, rootRow: number): boolean {
  const rb = rootRow << 4
  const fc = col.nodes[rb + COL_FIRST_CHILD]
  const cc = col.nodes[rb + COL_CHILD_COUNT]
  for (let i = 0; i < cc; i++) {
    const childRow = col.children[fc + i]
    const ck = col.nodes[(childRow << 4) + COL_KIND]
    if (ck < BUILTIN_KIND_COUNT && VNEXT_KIND_BREAKS_PARAGRAPH[ck] === 1) return true
  }
  return false
}

/**
 * Algebraic Quasar convergence candidate check:
 * Proves boundaries & lexer brackets are isolated (supporting stray `]` and unclosed `[` via
 * exact TokenIndex bracket monoids), no closer escapes to an enclosing ancestor container,
 * and tracks `openedTags` + `observedCloses` for targeted `autoClosed` convergence.
 */
function scanConvergedQuasarCandidate(
  rev: VNextDocumentRevision,
  sliceText: string,
  sStart: number,
  sEnd: number,
  dialect: 'osu' | 'miliastry' | 'lyne',
  atDocStart: boolean,
  atDocEnd: boolean,
  prevChar: number,
  nextChar: number,
  inDocument: boolean,
  ancestorKindIds: readonly number[],
): QuasarConvergenceCandidate | null {
  if (QUASAR_RAW_TAG_RE.test(sliceText)) return null
  const len = sliceText.length
  let needLeftBlock = false
  let needRightBlock = false
  if (len === 0) {
    if (!atDocStart && !atDocEnd && isNewlineCode(prevChar) === isNewlineCode(nextChar)) {
      return null
    }
  } else {
    const c0 = sliceText.charCodeAt(0)
    const cLast = sliceText.charCodeAt(len - 1)
    if (!atDocStart) {
      if (isNewlineCode(prevChar) && isNewlineCode(c0)) return null
      const cleanLeft = inDocument
        ? (c0 === 10 || c0 === 13 || c0 === 91 || prevChar === 10 || prevChar === 13)
        : (c0 === 10 || c0 === 13 || c0 === 91 || prevChar === 10 || prevChar === 13 || prevChar === 93)
      if (!cleanLeft) return null
      if (inDocument && !isNewlineCode(prevChar) && !isNewlineCode(c0)) {
        needLeftBlock = true
      }
    }
    if (!atDocEnd) {
      if (isNewlineCode(nextChar) && isNewlineCode(cLast)) return null
      if (cLast === 91 /* [ */) return null
      if ((nextChar === 93 || isTagNameCharCode(nextChar)) && endsWithIncompleteCloseTag(sliceText)) return null
      const cleanRight = inDocument
        ? (cLast === 10 || cLast === 13 || cLast === 93 || nextChar === 10 || nextChar === 13)
        : (cLast === 10 || cLast === 13 || cLast === 93 || nextChar === 10 || nextChar === 13 || nextChar === 91)
      if (!cleanRight) return null
      if (inDocument && !isNewlineCode(nextChar) && !isNewlineCode(cLast)) {
        needRightBlock = true
      }
    }
  }

  let bracketNet = 0
  let bracketMinPref = 0
  for (let i = 0; i < len; i++) {
    const c = sliceText.charCodeAt(i)
    if (c === 91) bracketNet++
    else if (c === 93) {
      bracketNet--
      if (bracketNet < bracketMinPref) bracketMinPref = bracketNet
    }
  }
  if (bracketMinPref < 0 && !atDocStart && rev.tokenIndex.hasUnclosedBracketBeforeOffset(sStart)) {
    return null
  }

  const buf = scanVNextTokens(sliceText, { pairing: 'quasar' })
  if (buf.hasUnclosedBracket && !atDocEnd && !rev.tokenIndex.suffixHasNoUnmatchedCloseBracket(rev.source.reader, sEnd)) {
    return null
  }
  if (needLeftBlock) {
    if (
      buf.count === 0 ||
      buf.starts[0] !== 0 ||
      buf.kinds[0] !== VNEXT_TOK_OPEN ||
      !isDocParagraphBreakingTag(buf.tagIds[0], dialect)
    ) {
      return null
    }
  }

  const stack: number[] = []
  const openedTags = new Set<number>()
  const observedCloses = new Set<number>()
  let rightClosesTopBlock = false

  for (let i = 0; i < buf.count; i++) {
    const k = buf.kinds[i]
    const isLastTok = i === buf.count - 1 && buf.ends[i] === len
    if (k === VNEXT_TOK_OPEN) {
      const tid = buf.tagIds[i]
      if (tid === VNEXT_TAG_HR || tid === VNEXT_TAG_SEPARATOR) {
        if (isLastTok && stack.length === 0 && isDocParagraphBreakingTag(tid, dialect)) {
          rightClosesTopBlock = true
        }
      } else if (tid !== VNEXT_TAG_STAR && isKnownVNextTagId(tid, dialect)) {
        stack.push(tid)
        openedTags.add(tid)
      }
    } else if (k === VNEXT_TOK_CLOSE) {
      const tid = buf.tagIds[i]
      if (!isKnownVNextTagId(tid, dialect)) continue
      const found = stack.lastIndexOf(tid)
      if (found !== -1) {
        stack.length = found
        if (isLastTok && stack.length === 0 && isDocParagraphBreakingTag(tid, dialect)) {
          rightClosesTopBlock = true
        }
      } else {
        if (ancestorKindIds.length > 0) {
          const tagName = buf.tagNameOf(tid)
          for (let a = 0; a < ancestorKindIds.length; a++) {
            const ak = ancestorKindIds[a]
            if (ak === VNEXT_KIND_BOX && (tagName === 'box' || tagName === 'boxw')) return null
            if (ak === VNEXT_KIND_BOXW && tagName === 'boxw') return null
            if (ak === VNEXT_KIND_SPOILERBOX && tagName === 'spoilerbox') return null
            if (ak === VNEXT_KIND_LIST && tagName === 'list') return null
            if (VNEXT_BUILTIN_KIND_NAMES[ak] === tagName) return null
            if (ak === 15 && (tagName === 'centre' || tagName === 'center')) return null
            if (ak === 11 && tagName === 'size') return null
            if (ak === 6 && tagName === 'b') return null
            if (ak === 7 && tagName === 'i') return null
            if (ak === 8 && tagName === 'u') return null
            if (ak === 9 && (tagName === 's' || tagName === 'strike')) return null
            if (ak === 10 && (tagName === 'color' || tagName === 'colour')) return null
            if (ak === 12 && tagName === 'c') return null
          }
        }
        if (!openedTags.has(tid)) observedCloses.add(tid)
      }
    }
  }
  if (needRightBlock && !rightClosesTopBlock) return null
  return { buf, openedTags, observedCloses }
}

function verifyQuasarIncomingAutoClosedIsolation(
  rev: VNextDocumentRevision,
  sStart: number,
  sEnd: number,
  oldCand: QuasarConvergenceCandidate,
  newCand: QuasarConvergenceCandidate,
): boolean {
  // O(1) monoid short-circuit FIRST — before ANY RegExp or B-Tree work!
  if ((rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_CROSSING) === 0) return true
  const dialect = rev.dialectConfig.dialect
  const checked = new Set<string>()
  const checkTag = (tagName: string, checkAfterKill: boolean): boolean => {
    if (checked.has(tagName)) return true
    checked.add(tagName)
    // O(log N) ~50ns B-Tree check FIRST: if no crossing of this kind exists before sStart,
    // `tagName` can NEVER be in `incomingAutoClosed` — skip ALL 2KB-32KB RegExp scans!
    const targetKindId = resolveVNextTagKindIdByName(tagName, dialect)
    const lastCrossingEnd = findLastCrossingEndBeforeForKind(rev.syntax.root, sStart, targetKindId)
    if (lastCrossingEnd < 0) return true
    if (checkAfterKill && isAutoCloseKilledOrUnusedAfter(rev, sEnd, tagName)) return true
    return isTagNotInIncomingAutoClosed(rev, sStart, lastCrossingEnd, tagName)
  }

  for (const tid of oldCand.observedCloses) {
    if (!checkTag(oldCand.buf.tagNameOf(tid), false)) return false
  }
  for (const tid of newCand.observedCloses) {
    if (!checkTag(newCand.buf.tagNameOf(tid), false)) return false
  }
  for (const tid of oldCand.openedTags) {
    if (!newCand.openedTags.has(tid)) {
      if (!checkTag(oldCand.buf.tagNameOf(tid), true)) return false
    }
  }
  for (const tid of newCand.openedTags) {
    if (!oldCand.openedTags.has(tid)) {
      if (!checkTag(newCand.buf.tagNameOf(tid), true)) return false
    }
  }
  return true
}

function verifyQuasarOutgoingAutoClosedIsolation(
  rev: VNextDocumentRevision,
  sEnd: number,
  oldEndAutoClosed: readonly string[] | null,
  newEndAutoClosed: readonly string[] | null,
): boolean {
  const diff = autoClosedDiffNames(oldEndAutoClosed, newEndAutoClosed)
  for (let i = 0; i < diff.length; i++) {
    if (!isAutoCloseKilledOrUnusedAfter(rev, sEnd, diff[i])) return false
  }
  return true
}

/** Return reusable tokens only if brackets, tags and paragraph boundaries are isolated. */
function scanIsolatedSlice(
  sliceText: string,
  pairing: 'quasar' | 'osu',
  dialect: 'osu' | 'miliastry' | 'lyne',
  atDocStart: boolean,
  atDocEnd: boolean,
  prevChar = -1,
  nextChar = -1,
  inDocument = true,
  allowOrphanClosers = false,
  inListContainer = false,
): VNextTokenBuffer | null {
  if ((pairing === 'osu' ? RAW_OR_GLOBAL_TAG_RE : QUASAR_RAW_TAG_RE).test(sliceText)) return null

  const len = sliceText.length
  let needLeftBlock = false
  let needRightBlock = false
  if (len === 0) {
    if (!atDocStart && !atDocEnd && isNewlineCode(prevChar) === isNewlineCode(nextChar)) {
      return null
    }
  } else {
    const c0 = sliceText.charCodeAt(0)
    const cLast = sliceText.charCodeAt(len - 1)
    if (!atDocStart) {
      // Never split a `\n\n` or `\r\n` run across boundaries (spacing vs empty_line parity).
      if (isNewlineCode(prevChar) && isNewlineCode(c0)) return null
      if (inListContainer) {
        if (!isListItemPrefix(sliceText)) return null
      } else if (inDocument) {
        const cleanLeft = c0 === 10 || c0 === 13 || c0 === 91 || prevChar === 10 || prevChar === 13
        if (!cleanLeft) return null
        if (!isNewlineCode(prevChar) && !isNewlineCode(c0)) {
          if (pairing === 'osu') return null
          needLeftBlock = true
        }
      } else {
        const cleanLeft = c0 === 10 || c0 === 13 || c0 === 91 || prevChar === 10 || prevChar === 13 || prevChar === 93
        if (!cleanLeft) return null
      }
    }
    if (!atDocEnd) {
      if (isNewlineCode(nextChar) && isNewlineCode(cLast)) return null
      if (!inListContainer) {
        if (inDocument) {
          const cleanRight = cLast === 10 || cLast === 13 || cLast === 93 || nextChar === 10 || nextChar === 13
          if (!cleanRight) return null
          if (!isNewlineCode(nextChar) && !isNewlineCode(cLast)) {
            if (pairing === 'osu') return null
            needRightBlock = true
          }
        } else {
          const cleanRight = cLast === 10 || cLast === 13 || cLast === 93 || nextChar === 10 || nextChar === 13 || nextChar === 91
          if (!cleanRight) return null
        }
      }
    }
  }

  // Verify balanced brackets
  let bracketDepth = 0
  for (let i = 0; i < len; i++) {
    const c = sliceText.charCodeAt(i)
    if (c === 91 /* [ */) bracketDepth++
    else if (c === 93 /* ] */) {
      bracketDepth--
      if (bracketDepth < 0) return null
    }
  }
  if (bracketDepth !== 0) return null

  // Verify strictly balanced open/close BBCode tag stack (zero orphan opens, zero crossed closes!)
  // Unknown tags (e.g. `[600DPI 1000Hz]`) are emitted as literal text by VNextParser and never push onto the stack.
  const buf = scanVNextTokens(sliceText, { pairing })
  if (needLeftBlock) {
    if (
      buf.count === 0 ||
      buf.starts[0] !== 0 ||
      buf.kinds[0] !== VNEXT_TOK_OPEN ||
      !isDocParagraphBreakingTag(buf.tagIds[0], dialect)
    ) {
      return null
    }
  }

  const stack: number[] = []
  let nonDotallDepth = 0
  let rightClosesTopBlock = false
  for (let i = 0; i < buf.count; i++) {
    const k = buf.kinds[i]
    const isLastTok = i === buf.count - 1 && buf.ends[i] === len
    if (k === VNEXT_TOK_OPEN) {
      const tid = buf.tagIds[i]
      if (tid === VNEXT_TAG_HR || tid === VNEXT_TAG_SEPARATOR) {
        if (isLastTok && stack.length === 0 && isDocParagraphBreakingTag(tid, dialect)) {
          rightClosesTopBlock = true
        }
        continue
      }
      if (tid === VNEXT_TAG_STAR) continue
      if (!isKnownVNextTagId(tid, dialect)) continue
      if (pairing === 'osu' && tid < VNEXT_FIRST_DYNAMIC_TAG_ID && OSU_NON_DOTALL_TAG_TABLE[tid] === 1) {
        nonDotallDepth++
      }
      stack.push(tid)
    } else if (k === VNEXT_TOK_CLOSE) {
      const tid = buf.tagIds[i]
      if (!isKnownVNextTagId(tid, dialect)) continue
      if (stack.length === 0) {
        if (allowOrphanClosers) continue
        return null
      }
      if (stack[stack.length - 1] !== tid) return null
      if (pairing === 'osu' && tid < VNEXT_FIRST_DYNAMIC_TAG_ID && OSU_NON_DOTALL_TAG_TABLE[tid] === 1 && nonDotallDepth > 0) {
        nonDotallDepth--
      }
      stack.pop()
      if (isLastTok && stack.length === 0 && isDocParagraphBreakingTag(tid, dialect)) {
        rightClosesTopBlock = true
      }
    } else if (k === VNEXT_TOK_NEWLINE && nonDotallDepth > 0) {
      // In osu! mode, a newline inside a NON_DOTALL tag (e.g. [heading]) changes global pairing!
      return null
    }
  }
  if (stack.length !== 0) return null
  if (needRightBlock && !rightClosesTopBlock) return null
  return buf
}

function hasIdenticalOsuGlobalSkeleton(oldSlice: VNextTokenBuffer, newSlice: VNextTokenBuffer): boolean {
  const extract = (buf: VNextTokenBuffer): string[] => {
    const sig: string[] = []
    for (let i = 0; i < buf.count; i++) {
      const k = buf.kinds[i]
      if (k === VNEXT_TOK_OPEN) {
        const tid = buf.tagIds[i]
        if (tid < VNEXT_FIRST_DYNAMIC_TAG_ID && OSU_GLOBAL_TAG_TABLE[tid] === 1) {
          const tag = buf.tagNameOf(tid)
          const attrs = buf.attrSlice(i)
          sig.push(`+${tag}:${classifyOsuAttrSemantics(tag, attrs || undefined)}`)
        }
      } else if (k === VNEXT_TOK_CLOSE) {
        const tid = buf.tagIds[i]
        if (tid < VNEXT_FIRST_DYNAMIC_TAG_ID && OSU_GLOBAL_TAG_TABLE[tid] === 1) {
          sig.push('-' + buf.tagNameOf(tid))
        }
      }
    }
    return sig
  }
  const a = extract(oldSlice)
  const b = extract(newSlice)
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function collectTouchedOsuTagMask(buf: VNextTokenBuffer): number {
  if (buf.hasAttrBracket) return -1
  const kinds = buf.kinds
  const flags = buf.flags
  const tagIds = buf.tagIds
  let mask = 0
  for (let i = 0; i < buf.count; i++) {
    const k = kinds[i]
    if (k !== VNEXT_TOK_OPEN && k !== VNEXT_TOK_CLOSE) continue
    const tid = tagIds[i]
    if (tid >= VNEXT_FIRST_DYNAMIC_TAG_ID) continue
    if (tid === VNEXT_TAG_CENTER || tid === VNEXT_TAG_COLOUR) return -1
    const bit = VNEXT_TAG_OSU_BIT[tid]
    if (bit === 0) continue
    if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) return -1
    mask |= bit
  }
  return mask
}

function hasDemotedOsuTag(buf: VNextTokenBuffer): boolean {
  const kinds = buf.kinds
  const flags = buf.flags
  const tagIds = buf.tagIds
  for (let i = 0; i < buf.count; i++) {
    const k = kinds[i]
    if (k !== VNEXT_TOK_OPEN && k !== VNEXT_TOK_CLOSE) continue
    const tid = tagIds[i]
    if (tid >= VNEXT_FIRST_DYNAMIC_TAG_ID || VNEXT_TAG_OSU_BIT[tid] === 0) continue
    if ((flags[i] & VNEXT_TOK_FLAG_DEMOTED) !== 0) return true
  }
  return false
}

const OSU_SAFE_INCONTAINER_ANCESTOR_KINDS = new Set([
  'box', 'boxw', 'spoilerbox', 'centre', 'center', 'left', 'right', 'quote', 'notice', 'pane', 'columns', 'card',
])

function isOsuDisjointBalancedInlineEdit(
  oldTokens: VNextTokenBuffer,
  tokens: VNextTokenBuffer,
  ancestorKindIds: readonly number[],
  kinds: readonly string[],
): boolean {
  if (ancestorKindIds.length === 0) return false
  for (let i = 0; i < ancestorKindIds.length; i++) {
    if (!OSU_SAFE_INCONTAINER_ANCESTOR_KINDS.has(kinds[ancestorKindIds[i]])) return false
  }
  const checkBuf = (buf: VNextTokenBuffer): boolean => {
    if (buf.hasAttrBracket || buf.hasAttrNewline) return false
    const kArr = buf.kinds
    const tArr = buf.tagIds
    const fArr = buf.flags
    for (let i = 0; i < buf.count; i++) {
      const k = kArr[i]
      if (k !== VNEXT_TOK_OPEN && k !== VNEXT_TOK_CLOSE) continue
      const tid = tArr[i]
      if (tid >= VNEXT_FIRST_DYNAMIC_TAG_ID) return false
      if (tid === VNEXT_TAG_CENTER || tid === VNEXT_TAG_COLOUR) return false
      if (OSU_GLOBAL_TAG_TABLE[tid] === 1) return false
      if ((fArr[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) return false
    }
    return true
  }
  if (!checkBuf(oldTokens) || !checkBuf(tokens)) return false
  applyVNextOsuPairing(oldTokens)
  if (hasDemotedOsuTag(oldTokens)) return false
  return true
}

function scanIsolatedEdit(
  before: string, after: string, pairing: 'quasar' | 'osu', dialect: 'osu' | 'miliastry' | 'lyne',
  atStart: boolean, atEnd: boolean, boundaryIsolated: boolean,
  prevChar = -1, nextChar = -1, inDocument = true, allowOrphanClosers = false, inListContainer = false,
  osuRev?: VNextDocumentRevision, osuSliceStart?: number, ancestorKindIds?: readonly number[],
): { tokens: VNextTokenBuffer; monoidUnchanged: boolean; tokenCountDelta: number; verifyNoDemotedOsu?: boolean } | null {
  const oldTokens = scanIsolatedSlice(before, pairing, dialect, atStart, atEnd, prevChar, nextChar, inDocument, allowOrphanClosers, inListContainer)
  if (!oldTokens) return null
  const tokens = scanIsolatedSlice(after, pairing, dialect, atStart, atEnd, prevChar, nextChar, inDocument, allowOrphanClosers, inListContainer)
  if (!tokens) return null
  const osuMode = pairing === 'osu'
  const monoidUnchanged = tokenMonoidsEqual(
    summarizeTokenBuffer(oldTokens, 0, oldTokens.count, undefined, osuMode),
    summarizeTokenBuffer(tokens, 0, tokens.count, undefined, osuMode),
  )
  let verifyNoDemotedOsu = false
  if (osuMode) {
    if (!boundaryIsolated) return null
    // Deleting or shifting a line break mid-line in osu! mode can re-pair a
    // previously demoted single-line tag ([url], [img], [heading], [c], etc.)
    // whose opener sits earlier on the same line and closer sits later on the
    // merged line. Escalate to the enclosing container / full line instead.
    const prevMidLine = !atStart && prevChar !== 10 && prevChar !== 13
    const nextMidLine = !atEnd && nextChar !== 10 && nextChar !== 13
    if ((prevMidLine || nextMidLine) && (before.includes('\n') || before.includes('\r'))) {
      return null
    }
    // In osu! pairing, even balanced inline tags like [b]...[/b] are non-nesting
    // and steal an enclosing/preceding open tag's closer. Allow local repair inside
    // structural containers (box/centre/quote/notice) ONLY when the touched tags are
    // pure balanced non-global inline tags disjoint from every enclosing ancestor and
    // the document has zero rich titles and a clean prefix before `osuSliceStart`.
    if (before.includes('[') || after.includes('[')) {
      const hasTagToken = (buf: VNextTokenBuffer): boolean => {
        for (let i = 0; i < buf.count; i++) {
          const k = buf.kinds[i]
          if (k === VNEXT_TOK_OPEN || k === VNEXT_TOK_CLOSE) return true
        }
        return false
      }
      if (hasTagToken(oldTokens) || hasTagToken(tokens)) {
        if (
          osuRev &&
          osuSliceStart !== undefined &&
          hasFlagBeforeOffset(osuRev.syntax.root, osuSliceStart, 0, VNEXT_EXT_HAS_LITERAL_BRACKET | VNEXT_EXT_HAS_UNBALANCED)
        ) {
          return null
        }
        if (!inDocument) {
          if (
            !monoidUnchanged ||
            !osuRev ||
            osuSliceStart === undefined ||
            !ancestorKindIds ||
            (osuRev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_RICH_TITLE) !== 0 ||
            !isOsuDisjointBalancedInlineEdit(oldTokens, tokens, ancestorKindIds, osuRev.syntax.kinds)
          ) {
            return null
          }
          verifyNoDemotedOsu = true
        }
      }
    }
    const hasNonLocal = OSU_NONLOCAL_TAG_RE.test(before) || OSU_NONLOCAL_TAG_RE.test(after)
    if (hasNonLocal && !hasIdenticalOsuGlobalSkeleton(oldTokens, tokens)) {
      if (!osuRev || osuSliceStart === undefined) return null
      if (OSU_COUNT_OR_RAW_TAG_RE.test(before) || OSU_COUNT_OR_RAW_TAG_RE.test(after)) return null
      if ((osuRev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_RICH_TITLE) !== 0) return null
      if (
        osuRev.tokenIndex.root.summary.listOpens > 0 &&
        hasFlagBeforeOffset(osuRev.syntax.root, osuSliceStart, 0, VNEXT_EXT_HAS_UNBALANCED)
      ) {
        return null
      }
      const oldMask = collectTouchedOsuTagMask(oldTokens)
      if (oldMask < 0) return null
      const newMask = collectTouchedOsuTagMask(tokens)
      if (newMask < 0) return null
      const touched = oldMask | newMask | OSU_TAG_BIT.code | OSU_TAG_BIT.imagemap
      const cleanRootPrefix =
        inDocument &&
        !hasFlagBeforeOffset(osuRev.syntax.root, osuSliceStart, 0, VNEXT_EXT_HAS_LITERAL_BRACKET | VNEXT_EXT_HAS_UNBALANCED)
      const outIf0 = cleanRootPrefix
        ? 0
        : osuRev.tokenIndex.osuOutIf0AtOffset(osuRev.source.reader, osuSliceStart)
      if ((outIf0 & touched) !== 0) return null
      applyVNextOsuPairing(oldTokens)
      if (hasDemotedOsuTag(oldTokens)) return null
      verifyNoDemotedOsu = true
    }
  }
  return { tokens, monoidUnchanged, tokenCountDelta: tokens.count - oldTokens.count, verifyNoDemotedOsu }
}

/** A fragment that first opens each tag is independent of incoming auto-closes. */
function inlineTagMask(tokens: VNextTokenBuffer): number {
  let mask = 0
  for (let i = 0; i < tokens.count; i++) {
    if (tokens.kinds[i] !== VNEXT_TOK_OPEN && tokens.kinds[i] !== VNEXT_TOK_CLOSE) continue
    const tag = tokens.tagIds[i]
    if (tag < VNEXT_TAG_B || tag > VNEXT_TAG_S) return -1
    const bit = 1 << tag
    if (tokens.kinds[i] === VNEXT_TOK_CLOSE && (mask & bit) === 0) return -1
    mask |= bit
  }
  return mask
}

// Only the inline grammar that resets its pending close on each opener.
const INLINE_FRAGMENT = /^(?:[^\[\]]|\[\/?[bius]\])*$/i
const INLINE_NAMES = ['b', 'i', 'u', 's']

function reparseInlineFragment(
  prev: VNextDocumentRevision, next: VNextSourceSnapshot, edit: Utf16Edit,
  chunk: VNextSyntaxChunk, base: number, kinds: readonly string[],
) {
  const delta = next.utf16Length - prev.source.utf16Length
  const cut = (root: number) => base + chunk.startDelta(chunk.rootSlot(root))
  const fence = (root: number) => {
    const kind = kinds[chunk.kindId(chunk.rootSlot(root))]
    return kind === 'spacing' || kind === 'empty_line'
  }
  let left = chunk.rootCount - 1
  while (left > 0 && cut(left) > edit.start) left--
  let right = left + 1
  while (right < chunk.rootCount && (cut(right) < edit.end || !fence(right))) right++
  if (right === chunk.rootCount) return undefined

  const parse = (source: string) => {
    if (!source || /^[\r\n]|[\r\n]$/.test(source) || !INLINE_FRAGMENT.test(source)) return undefined
    const tokens = scanVNextTokens(source)
    const mask = inlineTagMask(tokens)
    if (mask < 0) return undefined
    const state = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null }
    const col = new VNextNativeCollector(source, kinds)
    const root = parseIntoCollector(tokens, prev.dialectConfig, true, col, state)
    if (state.stackDepthAtEnd > 0) return undefined
    let pending = 0
    for (const name of state.endAutoClosed ?? []) pending |= 1 << (VNEXT_TAG_B + INLINE_NAMES.indexOf(name))
    return { col, root, mask, pending }
  }

  for (; left > 0; left--) {
    if (!fence(left - 1)) continue
    const from = cut(left)
    for (let last = right; last < chunk.rootCount; last++) {
      if (!fence(last)) continue
      const to = cut(last)
      if (to - from + Math.max(0, delta) > (1 << 16)) break
      const before = parse(prev.source.slice(from, to))
      const after = before && parse(next.slice(from, to + delta))
      if (!before || !after) break
      // An unvisited tag could have pending state on entry. Differences can
      // escape the splice only if the unchanged suffix can read them.
      const changed = (before.mask ^ after.mask) | (before.pending ^ after.pending)
      const noClosers = INLINE_NAMES.filter((_, i) => (changed & (1 << (VNEXT_TAG_B + i))) !== 0)
      const previous = prev.deltaFromParent?.tagBalanceWindow
      const unchecked = previous && previous.end <= to ? noClosers.filter(name => !previous.noClosers.includes(name)) : noClosers
      if (unchecked.length > 0 && hasPhysicalCloser(prev.source, unchecked, to)) continue
      let tagBalanceUnchanged = true
      for (let row = chunk.rootSlot(left); row < chunk.rootSlot(last); row++) {
        if (kinds[chunk.kindId(row)] === 'discarded_tag' || (chunk.leading(row) > 0 && chunk.trailing(row) === 0)) {
          tagBalanceUnchanged = false
          break
        }
      }
      for (let row = 0; tagBalanceUnchanged && row < after.root; row++) {
        const rb = row << 4
        tagBalanceUnchanged = after.col.kinds[after.col.nodes[rb + COL_KIND]] !== 'discarded_tag' &&
          (after.col.nodes[rb + COL_LEADING] === 0 || after.col.nodes[rb + COL_TRAILING] > 0)
      }
      return { ...after, left, right: last, from, to, noClosers, tagBalanceUnchanged }
    }
  }
  return undefined
}

/**
 * Phase 7B.1: Verifies that two slices (`oldSlice` and `newSlice`) have identical
 * tag-nesting skeleton for count-limited / osu!-global tags (`quote`, `list`, `box`,
 * `boxw`, `spoilerbox`, `url`, `email`, `img`) when `boundaryMonoidUnchanged === true`.
 * Guarantees bounded semantic convergence without sacrificing conservative fallback.
 */
const OSU_HEX_COLOR_RE = /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i
const OSU_NAMED_COLOR_RE = /^[a-z]+$/i
const OSU_SIZE_RE = /^\d{1,3}$/
const OSU_URL_RE = /^https?:\/\/\S+$/i

function classifyOsuAttrSemantics(tag: string, rawAttr: string | undefined): string {
  if (rawAttr === undefined) return 'none'
  const val = rawAttr.trim()
  if (val.length === 0) return 'empty'
  if (val.includes('[') || val.includes(']')) return 'nested-bracket'
  switch (tag) {
    case 'color':
    case 'colour':
      return (OSU_HEX_COLOR_RE.test(val) || OSU_NAMED_COLOR_RE.test(val)) ? 'color:valid' : 'color:invalid'
    case 'size':
      return OSU_SIZE_RE.test(val) ? 'size:valid' : 'size:invalid'
    case 'url':
      return OSU_URL_RE.test(val) ? 'url:valid' : 'url:other'
    case 'box':
    case 'boxw':
    case 'spoilerbox':
    case 'quote':
    case 'profile':
    case 'email':
    case 'img':
      return 'attr:present'
    default:
      return 'attr:present'
  }
}

function hasIdenticalOsuTagSkeleton(oldSlice: VNextTokenBuffer, newSlice: VNextTokenBuffer): boolean {
  const extract = (buf: VNextTokenBuffer): string[] => {
    const sig: string[] = []
    for (let i = 0; i < buf.count; i++) {
      const k = buf.kinds[i]
      if (k === VNEXT_TOK_OPEN) {
        const tag = buf.tagNameOf(buf.tagIds[i])
        const attrs = buf.attrSlice(i)
        sig.push(`+${tag}:${classifyOsuAttrSemantics(tag, attrs || undefined)}`)
      } else if (k === VNEXT_TOK_CLOSE) {
        sig.push('-' + buf.tagNameOf(buf.tagIds[i]))
      } else if (k === VNEXT_TOK_NEWLINE) {
        sig.push('\\n')
      }
    }
    return sig
  }
  const a = extract(oldSlice)
  const b = extract(newSlice)
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function fullReparseRevision(
  prev: VNextDocumentRevision,
  nextSource: VNextSourceSnapshot,
  edits: readonly Utf16Edit[],
  overrideBranchId?: HistoryBranchId,
  splice?: { index: VNextTokenIndex; telemetry: TokenSpliceTelemetry },
  preserveRootId = !splice,
): VNextDocumentRevision {
  const fullText = nextSource.slice(0, nextSource.utf16Length)
  const { pairing } = prev.dialectConfig
  const initTokCap = fullText.length < 256 ? 64 : Math.min(Math.max(256, (fullText.length >> 3) + (fullText.length >> 5)), 1 << 23)
  const tokens = acquireScratchTokenBuffer(fullText, initTokCap)
  let col: VNextNativeCollector | null = null
  try {
    scanVNextTokens(fullText, { pairing, reuseBuf: tokens })
    // Build the index before osu pairing can demote tokens in place.
    const tokenIndex = splice?.index ?? VNextTokenIndex.fromBuffer(tokens, pairing, prev.syntax.config, fullText.length)
    let occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', prev.occAllocator.peekNext)
    const metrics = { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }
    // Batch transactions retain the document root ID. Single-edit fallback
    // historically allocates a fresh root along with its descendants, so it can
    // use the single-pass direct chunk builder when eligible.
    const rootId = preserveRootId ? prev.syntax.root.occurrenceId : undefined
    let root = rootId === undefined
      ? tryBuildQuasarRootDirect(tokens, prev.dialectConfig, prev.syntax.config, occAlloc, metrics)
      : null
    let kinds: readonly string[]
    if (root !== null) {
      kinds = VNEXT_BUILTIN_KIND_NAMES
    } else {
      occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', prev.occAllocator.peekNext)
      const estNodes = Math.min(Math.max(256, ((tokens.count * 3) >>> 2) + 64), 1 << 23)
      col = acquireScratchCollector(fullText, undefined, estNodes)
      const rootPostRow = parseIntoCollector(tokens, prev.dialectConfig, true, col)
      root = buildContainerFromCollector(col, rootPostRow, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true, rootId)
      kinds = col.snapshotKinds()
    }
    const revId = revisionIdAllocator.allocate()
    const syntax = new VNextSyntaxSnapshot({
      revisionId: revId,
      root,
      kinds,
      config: prev.syntax.config,
      nextOccurrenceId: occAlloc.peekNext as OccurrenceId,
    })
    return {
      id: revId,
      parentRevisionId: prev.id,
      historyBranchId: overrideBranchId ?? prev.historyBranchId,
      source: nextSource,
      syntax,
      tokenIndex,
      tokenTelemetry: splice?.telemetry ?? {
        pagesRebuilt: tokenIndex.root.pageCount,
        pagesReused: 0,
        physicalTokensResummarized: tokenIndex.root.summary.tokenCount,
        semanticTokensScanned: tokenIndex.root.summary.tokenCount,
        contextsRecomputed: 1,
        boundaryMonoidUnchanged: false,
      },
      deltaFromParent: {
        baseRevisionId: prev.id,
        targetRevisionId: revId,
        editKind: 'full-reparse',
        repairScope: 'full-document',
        utf16Edits: edits,
        replacedChunkIds: [prev.syntax.root.chunkId],
        insertedChunkIds: [root.chunkId],
        movedOccurrences: [],
        chunksCreated: metrics.chunksCreated,
        branchesCreated: metrics.branchesCreated,
        bytesAllocated: metrics.bytesAllocated,
      },
      dialectConfig: prev.dialectConfig,
      occAllocator: occAlloc,
    }
  } finally {
    if (col !== null) releaseScratchCollector(col)
    releaseScratchTokenBuffer(tokens)
  }
}

export function applyEditToRevision(
  prev: VNextDocumentRevision,
  edit: Utf16Edit,
  overrideBranchId?: HistoryBranchId,
): VNextDocumentRevision {
  return repairEdit(prev, edit, overrideBranchId)!
}

function repairEdit(
  prev: VNextDocumentRevision,
  edit: Utf16Edit,
  overrideBranchId: HistoryBranchId | undefined,
  batchEdits?: readonly Utf16Edit[],
  proseDraft = false,
): VNextDocumentRevision | null {
  const nextSource = prev.source.replace(edit.start, edit.end, edit.insertedText)
  const delta = edit.insertedText.length - (edit.end - edit.start)
  let kinds: readonly string[] = prev.syntax.kinds
  const appendNewKinds = (colKinds: readonly string[]) => {
    if (colKinds.length > kinds.length) {
      const next = kinds.slice()
      for (let i = kinds.length; i < colKinds.length; i++) next.push(colKinds[i])
      kinds = next
    }
  }
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', prev.occAllocator.peekNext)
  const metrics = {
    chunksCreated: 0,
    branchesCreated: 0,
    bytesAllocated: 0,
    replacedChunkIds: [] as ChunkId[],
    insertedChunkIds: [] as ChunkId[],
    repairScope: 'local-chunk' as RepairScope,
    tagBalanceUnchanged: undefined as true | undefined,
    tagBalanceWindow: undefined as RevisionDelta['tagBalanceWindow'],
    tokenMonoidUnchanged: false,
    tokenCountDelta: 0,
  }
  const docCleanForOrphans =
    prev.dialectConfig.pairing === 'quasar' &&
    (prev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_UNBALANCED) === 0 &&
    (prev.syntax.root.flagsMask & VNEXT_FLAG_HAS_CROSSING) === 0

  const ancestorKindIds: number[] = []

  /**
   * Returns updated ContainerNode, or null if isolation cannot be proven
   * (triggering conservative escalation to enclosing container or full document).
   */
  const spliceContainer = (
    container: VNextContainerNode,
    containerStart: number,
    inUnsafe: boolean,
  ): VNextContainerNode | null => {
    const bodyStart = containerStart + container.leading
    const bodyEnd = containerStart + container.utf16Width - container.trailing
    const kindName = kinds[container.kindId]
    const inParagraph = container.kindId === VNEXT_KIND_PARAGRAPH
    const isContainerBlock = container.kindId < BUILTIN_KIND_COUNT
      ? VNEXT_KIND_IS_COUNTED_BLOCK[container.kindId] === 1
      : isVNextCountedBlockKind(kindName) > 0
    const isContainerLandmark = container.kindId < BUILTIN_KIND_COUNT
      ? VNEXT_KIND_IS_LANDMARK[container.kindId] === 1
      : isVNextLandmarkKind(kindName) > 0

    // If edit touches container's own leading/trailing wrapper, escalate to parent!
    if (edit.start < bodyStart || edit.end > bodyEnd) {
      return null
    }

    const unsafeHere = inUnsafe || UNSAFE_PROSE_ANCESTORS.has(kindName)
    // Before a tag or line break, typing continues the prose on its left.
    // Probe that leaf even when the tag starts a separate container.
    const at = edit.start
    const cAt = at === edit.end && at > bodyStart && at < prev.source.utf16Length ? prev.source.reader.charCodeAt(at) : 0
    let continuesText = false
    if (cAt === 91 || cAt === 10 || cAt === 13) {
      const cPrev = prev.source.reader.charCodeAt(at - 1)
      if (isAsciiAlnum(cPrev) && isAllAsciiAlnum(edit.insertedText)) {
        continuesText = true
      } else if (
        // Spaces and accented letters also extend prose before a closing tag.
        // Keep line breaks and opening tags on the conservative path.
        cAt === 91 && prev.source.reader.charCodeAt(at + 1) === 47 &&
        /^[\p{L}\p{N} ]+$/u.test(edit.insertedText) &&
        /[\p{L}\p{N} ]/u.test(prev.source.slice(at - 1, at))
      ) {
        continuesText = true
      }
    }
    const probeStart = continuesText ? edit.start - 1 : edit.start
    const span = findSpanForEdit(container.body, bodyStart, probeStart, edit.end)

    // 0) O(1) Container Opener Patch ([box=Title], [color=#...], [size=...], [url=...])
    // Preserves the container's entire body B-Tree + OccurrenceId without reparsing children!
    if (span.containerOpener && !batchEdits && !proseDraft) {
      const target = span.containerOpener.container
      const targetStart = span.containerOpener.containerStart
      const oldOpen = prev.source.slice(targetStart, targetStart + target.leading)
      const newOpen = nextSource.slice(targetStart, targetStart + target.leading + delta)
      const pairing = prev.dialectConfig.pairing
      const oldBuf = scanVNextTokens(oldOpen, { pairing })
      const newBuf = scanVNextTokens(newOpen, { pairing })
      if (
        oldBuf.count === 1 && newBuf.count === 1 &&
        oldBuf.kinds[0] === VNEXT_TOK_OPEN && newBuf.kinds[0] === VNEXT_TOK_OPEN &&
        newBuf.starts[0] === 0 && newBuf.ends[0] === newOpen.length &&
        oldBuf.tagIds[0] === newBuf.tagIds[0] &&
        oldBuf.tagIds[0] !== VNEXT_TAG_CODE && oldBuf.tagIds[0] !== VNEXT_TAG_IMAGEMAP &&
        !(pairing === 'osu' && (
          oldBuf.tagIds[0] === VNEXT_TAG_LIST ||
          oldBuf.hasAttrBracket || newBuf.hasAttrBracket ||
          oldBuf.hasAttrNewline || newBuf.hasAttrNewline ||
          (oldBuf.flags[0] & VNEXT_TOK_FLAG_HAS_UPPER) !== (newBuf.flags[0] & VNEXT_TOK_FLAG_HAS_UPPER) ||
          classifyOsuAttrSemantics(oldBuf.tagNameOf(oldBuf.tagIds[0]), oldBuf.attrSlice(0) || undefined) !==
            classifyOsuAttrSemantics(newBuf.tagNameOf(newBuf.tagIds[0]), newBuf.attrSlice(0) || undefined)
        ))
      ) {
        const closeTag = target.trailing > 0
          ? prev.source.slice(targetStart + target.utf16Width - target.trailing, targetStart + target.utf16Width)
          : ''
        const probeSrc = target.body.utf16Width > 0 ? `${newOpen}x${closeTag}` : `${newOpen}${closeTag}`
        const probeCol = new VNextNativeCollector(probeSrc, kinds, 8)
        const probeRoot = parseIntoCollector(probeSrc, prev.dialectConfig, false, probeCol)
        if (probeCol.nodes[(probeRoot << 4) + COL_CHILD_COUNT] === 1) {
          const probeNode = probeCol.children[probeCol.nodes[(probeRoot << 4) + COL_FIRST_CHILD]]
          const pnb = probeNode << 4
          if (probeCol.nodes[pnb + COL_KIND] === target.kindId) {
            const tKindName = kinds[target.kindId]
            const tIsBlock = target.kindId < BUILTIN_KIND_COUNT
              ? VNEXT_KIND_IS_COUNTED_BLOCK[target.kindId] === 1
              : isVNextCountedBlockKind(tKindName) > 0
            const tIsLandmark = target.kindId < BUILTIN_KIND_COUNT
              ? VNEXT_KIND_IS_LANDMARK[target.kindId] === 1
              : isVNextLandmarkKind(tKindName) > 0
            let nextSelfFlags = probeCol.nodes[pnb + COL_FLAGS] | (target.selfFlags & VNEXT_FLAG_HAS_CROSSING) | target.body.flagsMask
            if (tIsBlock && (nextSelfFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) {
              nextSelfFlags |= VNEXT_FLAG_HAS_MULTILINE_BLOCK
            }
            const nextTitle = isRichTitleKindId(target.kindId) && newBuf.hasAttrBracket
              ? parseRichTitleSubtree(newBuf.attrSlice(0), prev.dialectConfig, prev.syntax.config, occAlloc)
              : undefined
            let nextSelfExt = (target.selfExtFlags & ~(VNEXT_EXT_HAS_RICH_TITLE | VNEXT_EXT_HAS_BOX_MISSING_EQ | VNEXT_EXT_HAS_DEPRECATED)) |
              (probeCol.nodes[pnb + COL_EXT_FLAGS] & (VNEXT_EXT_HAS_RICH_TITLE | VNEXT_EXT_HAS_BOX_MISSING_EQ | VNEXT_EXT_HAS_DEPRECATED))
            if (nextTitle !== undefined) nextSelfExt |= VNEXT_EXT_HAS_RICH_TITLE
            const patchedContainer = new VNextContainerNode({
              occurrenceId: target.occurrenceId,
              kindId: target.kindId,
              leading: newOpen.length,
              trailing: target.trailing,
              selfFlags: nextSelfFlags,
              selfExtFlags: nextSelfExt,
              isBlock: tIsBlock,
              isLandmark: tIsLandmark,
              attrText: target.attrText,
              syntheticText: target.syntheticText,
              titleSubtree: nextTitle,
              body: target.body,
            })
            if (tokenMonoidsEqual(summarizeTokenBuffer(oldBuf, 0, 1), summarizeTokenBuffer(newBuf, 0, 1))) {
              metrics.tokenMonoidUnchanged = true
              metrics.tokenCountDelta = 0
            }
            metrics.repairScope = 'local-chunk'
            const body = spliceBranchByOffset(
              container.body, bodyStart, targetStart, targetStart + target.utf16Width, [patchedContainer], prev.syntax.config.branchFactor, metrics,
            )
            return new VNextContainerNode({
              occurrenceId: container.occurrenceId,
              kindId: container.kindId,
              leading: container.leading,
              trailing: container.trailing,
              selfFlags: container.selfFlags,
              selfExtFlags: container.selfExtFlags,
              isBlock: isContainerBlock,
              isLandmark: isContainerLandmark,
              attrText: container.attrText,
              syntheticText: container.syntheticText,
              titleSubtree: container.titleSubtree,
              body,
            })
          }
        }
      }
    }

    if (span.containerDescent) {
      if (batchEdits) return null
      const target = span.containerDescent.container
      const targetStart = span.containerDescent.containerStart
      ancestorKindIds.push(target.kindId)
      const updated = spliceContainer(target, targetStart, unsafeHere)
      ancestorKindIds.pop()
      if (updated) {
        const body = spliceBranchByOffset(
          container.body, bodyStart, targetStart, targetStart + target.utf16Width, [updated], prev.syntax.config.branchFactor, metrics,
        )
        return new VNextContainerNode({
          occurrenceId: container.occurrenceId,
          kindId: container.kindId,
          leading: container.leading,
          trailing: container.trailing,
          selfFlags: container.selfFlags,
          selfExtFlags: container.selfExtFlags,
          isBlock: isContainerBlock,
          isLandmark: isContainerLandmark,
          attrText: container.attrText,
          syntheticText: container.syntheticText,
          titleSubtree: container.titleSubtree,
          body,
        })
      }
      if (proseDraft) return null
      // Child container could NOT prove isolation -> escalate to re-parsing THIS container's full body
      // if THIS container itself is not root and its own full span is provably isolated!
      const oldContainerSlice = prev.source.slice(targetStart, targetStart + target.utf16Width)
      const newContainerSlice = nextSource.slice(targetStart, targetStart + target.utf16Width + delta)
      const cPrevChar = targetStart > bodyStart ? prev.source.reader.charCodeAt(targetStart - 1) : -1
      const cNextChar = targetStart + target.utf16Width < bodyEnd ? prev.source.reader.charCodeAt(targetStart + target.utf16Width) : -1
      const osuIso = prev.dialectConfig.pairing === 'osu'
        ? Boolean(nonProseTokenSplice().telemetry.osuContextIsolated || nonProseTokenSplice().telemetry.boundaryMonoidUnchanged)
        : true
      const scanned = scanIsolatedEdit(
        oldContainerSlice, newContainerSlice, prev.dialectConfig.pairing, prev.dialectConfig.dialect,
        targetStart === bodyStart, targetStart + target.utf16Width === bodyEnd,
        osuIso, cPrevChar, cNextChar, kindName === 'document',
        docCleanForOrphans && container === prev.syntax.root, false,
        prev, targetStart, ancestorKindIds,
      )
      let escalatedBuf: VNextTokenBuffer | null = scanned?.tokens ?? null
      let escalatedMonoidUnchanged = scanned?.monoidUnchanged ?? false
      let escalatedTokDelta = scanned?.tokenCountDelta ?? 0
      let escalatedOldAutoClosed: readonly string[] | null = null
      const targetEnd = targetStart + target.utf16Width
      if (!escalatedBuf && prev.dialectConfig.pairing === 'quasar') {
        const oldCand = scanConvergedQuasarCandidate(
          prev, oldContainerSlice, targetStart, targetEnd, prev.dialectConfig.dialect,
          targetStart === bodyStart, targetEnd === bodyEnd,
          cPrevChar, cNextChar, kindName === 'document', ancestorKindIds,
        )
        const newCand = oldCand
          ? scanConvergedQuasarCandidate(
              prev, newContainerSlice, targetStart, targetEnd, prev.dialectConfig.dialect,
              targetStart === bodyStart, targetEnd === bodyEnd,
              cPrevChar, cNextChar, kindName === 'document', ancestorKindIds,
            )
          : null
        if (oldCand && newCand && verifyQuasarIncomingAutoClosedIsolation(prev, targetStart, targetEnd, oldCand, newCand)) {
          const oldCheckCol = acquireScratchCollector(oldContainerSlice, kinds, Math.max(16, oldCand.buf.count + 8))
          const oldCheckState = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null, topOpenTagId: 0 }
          try {
            parseIntoCollector(oldCand.buf, prev.dialectConfig, kindName === 'document', oldCheckCol, oldCheckState)
          } finally {
            releaseScratchCollector(oldCheckCol)
          }
          if (oldCheckState.stackDepthAtEnd === 0) {
            escalatedBuf = newCand.buf
            escalatedOldAutoClosed = oldCheckState.endAutoClosed
          }
        }
      }
      if (escalatedBuf) {
        const col = acquireScratchCollector(newContainerSlice, kinds, Math.max(32, escalatedBuf.count + 8))
        try {
          const parseStateOut = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null, topOpenTagId: 0 }
          const fragRoot = parseIntoCollector(escalatedBuf, prev.dialectConfig, kindName === 'document', col, parseStateOut)
          if (
            !(scanned?.verifyNoDemotedOsu && hasDemotedOsuTag(escalatedBuf)) &&
            !(inParagraph && collectorRootBreaksParagraph(col, fragRoot)) &&
            parseStateOut.stackDepthAtEnd === 0 &&
            ((parseStateOut.endAutoClosed === null && escalatedOldAutoClosed === null) ||
              (prev.dialectConfig.pairing === 'quasar' &&
                verifyQuasarOutgoingAutoClosedIsolation(prev, targetEnd, escalatedOldAutoClosed, parseStateOut.endAutoClosed)))
          ) {
            appendNewKinds(col.kinds)
            if (escalatedMonoidUnchanged) {
              metrics.tokenMonoidUnchanged = true
              metrics.tokenCountDelta = escalatedTokDelta
            }
            const replacement = buildItemsFromCollector(col, fragRoot, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
            metrics.repairScope = 'escalated-container'
            const body = spliceBranchByOffset(
              container.body, bodyStart, targetStart, targetStart + target.utf16Width, replacement, prev.syntax.config.branchFactor, metrics,
            )
            if (inParagraph && body.utf16Width === 0) return null
            return new VNextContainerNode({
              occurrenceId: container.occurrenceId,
              kindId: container.kindId,
              leading: container.leading,
              trailing: container.trailing,
              selfFlags: container.selfFlags,
              selfExtFlags: container.selfExtFlags,
              isBlock: isContainerBlock,
              isLandmark: isContainerLandmark,
              attrText: container.attrText,
              syntheticText: container.syntheticText,
              titleSubtree: container.titleSubtree,
              body,
            })
          }
        } finally {
          releaseScratchCollector(col)
        }
      }
      return null
    }

    // 1) Fast-prose CoW path (shared by BOTH pairing: 'quasar' AND pairing: 'osu'!)
    // Safe interior prose edit cannot alter any tag, bracket, newline, or link -> 0 global pairing impact!
    if (span.singleChunk && edit.start >= span.start && edit.end <= span.end) {
      const outerClosedRawContainer =
        !inUnsafe &&
        container.trailing > 0 &&
        (kindName === 'code' || kindName === 'imagemap' || kindName === 'raw')
      const fastChunk = !unsafeHere
        ? (
            span.singleChunk.tryPatchTextLeaf(
              edit.start - span.start,
              edit.end - span.start,
              delta,
              edit.insertedText,
              nextSource.reader,
              span.start,
              kinds,
              probeStart - span.start,
            ) ??
            span.singleChunk.tryPatchRawBodyLeaf(
              edit.start - span.start,
              edit.end - span.start,
              delta,
              edit.insertedText,
              prev.source.reader,
              span.start,
              kinds,
              false,
              probeStart - span.start,
            )
          )
        : outerClosedRawContainer
          ? span.singleChunk.tryPatchRawBodyLeaf(
              edit.start - span.start,
              edit.end - span.start,
              delta,
              edit.insertedText,
              prev.source.reader,
              span.start,
              kinds,
              true,
              probeStart - span.start,
            )
          : null
      if (fastChunk) {
        metrics.chunksCreated++
        metrics.bytesAllocated += fastChunk.byteLength
        metrics.repairScope = 'fast-prose'
        const body = spliceBranchByOffset(
          container.body, bodyStart, span.start, span.end, [fastChunk], prev.syntax.config.branchFactor, metrics,
        )
        return new VNextContainerNode({
          occurrenceId: container.occurrenceId,
          kindId: container.kindId,
          leading: container.leading,
          trailing: container.trailing,
          selfFlags: container.selfFlags,
          selfExtFlags: container.selfExtFlags,
          isBlock: isContainerBlock,
          isLandmark: isContainerLandmark,
          attrText: container.attrText,
          syntheticText: container.syntheticText,
          titleSubtree: container.titleSubtree,
          body,
        })
      }

      // 1b) Fast-newline CoW path (Enter inside a clean interior text leaf or after spacing/empty_line
      //     within a non-paragraph, non-document container — zero lexing, zero parsing, zero collector!)
      if (
        !unsafeHere &&
        !inParagraph &&
        !batchEdits &&
        !proseDraft &&
        prev.dialectConfig.pairing !== 'osu' &&
        edit.start === edit.end &&
        edit.insertedText === '\n'
      ) {
        const nlRes = span.singleChunk.tryPatchNewlineInTextLeaf(
          edit.start - span.start,
          nextSource.reader,
          span.start,
          kinds,
          prev.syntax.config.chunkCapacity,
          occAlloc,
        )
        if (nlRes) {
          for (let ci = 0; ci < nlRes.chunks.length; ci++) {
            metrics.chunksCreated++
            metrics.bytesAllocated += nlRes.chunks[ci].byteLength
          }
          metrics.tokenMonoidUnchanged = true
          metrics.tokenCountDelta = nlRes.tokenCountDelta
          metrics.tagBalanceUnchanged = true
          metrics.repairScope = 'local-chunk'
          const body = spliceBranchByOffset(
            container.body, bodyStart, span.start, span.end, nlRes.chunks, prev.syntax.config.branchFactor, metrics,
          )
          const nextSelfFlags = isContainerBlock
            ? (container.selfFlags | VNEXT_FLAG_HAS_NEWLINE | VNEXT_FLAG_HAS_MULTILINE_BLOCK)
            : (container.selfFlags | VNEXT_FLAG_HAS_NEWLINE)
          return new VNextContainerNode({
            occurrenceId: container.occurrenceId,
            kindId: container.kindId,
            leading: container.leading,
            trailing: container.trailing,
            selfFlags: nextSelfFlags,
            selfExtFlags: container.selfExtFlags,
            isBlock: isContainerBlock,
            isLandmark: isContainerLandmark,
            attrText: container.attrText,
            syntheticText: container.syntheticText,
            titleSubtree: container.titleSubtree,
            body,
          })
        }
      }
    }

    if (proseDraft) return null

    // 2) Conservative local chunk repair (shared by quasar & osu!):
    // For osu!, requires tokenSplice.telemetry.osuContextIsolated (or boundaryMonoidUnchanged)!
    if (batchEdits) {
      if (span.end - span.start + delta > MAX_WRAP_REPAIR_UTF16) return null
      // Paragraph parsing labels only the first break in a run "spacing".
      // Restarting inside that run would turn a blank line into another spacer.
      const lineBreak = (at: number) => {
        const c = prev.source.reader.charCodeAt(at)
        return c === 10 || c === 13
      }
      if ((lineBreak(span.start - 1) && lineBreak(span.start)) ||
          (lineBreak(span.end - 1) && lineBreak(span.end))) return null
    }
    // Isolation rejects either side containing raw/global markup. For a wide
    // root edit across chunks there is no enclosing restart or inline fragment
    // to try: avoid building two huge slice strings and re-lexing token pages
    // just to discard that work before the inevitable whole-document parse.
    const wideRootSpan = wideReplacement && container === prev.syntax.root && !span.singleChunk
    if (wideRootSpan && RAW_OR_GLOBAL_TAG_RE.test(edit.insertedText)) return null

    const { pairing, dialect } = prev.dialectConfig
    const inDocument = kindName === 'document'
    const allowOrphans = docCleanForOrphans && container === prev.syntax.root
    const inListContainer = container.kindId === VNEXT_KIND_LIST && pairing === 'quasar'
    if (pairing === 'osu') {
      const tel = nonProseTokenSplice().telemetry
      if (!tel.boundaryMonoidUnchanged && !tel.osuContextIsolated) return null
    }

    const chunk = span.singleChunk
    // 2a) Sub-chunk root-level splice: isolate only the 1..2 roots touched inside a multi-root chunk!
    // Keeps Enter & local edits ~5-15x faster AND avoids false rejections from unrelated sibling [imagemap]/[code] roots.
    if (!batchEdits && chunk && chunk.rootCount > 1 && edit.start >= span.start && edit.end <= span.end) {
      const cols = readChunkColumnsInternal(chunk)
      const rootSlots = cols.rootSlots
      const startDelta = cols.startDelta
      const width = cols.width
      const kindIds = cols.kindIds
      const rCount = chunk.rootCount
      const localS = edit.start - span.start
      const localE = edit.end - span.start
      // Binary search for first root containing localS
      let lo = 0, hi = rCount - 1, rLeft = 0
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const slot = rootSlots[mid]
        const s = startDelta[slot]
        const e = s + width[slot]
        if (localS < s) hi = mid - 1
        else if (localS >= e && mid < rCount - 1) lo = mid + 1
        else { rLeft = mid; break }
      }
      let rRight = rLeft + 1
      while (rRight < rCount && startDelta[rootSlots[rRight]] < localE) rRight++
      // Include neighbor if edit touches exact boundary
      if (rLeft > 0 && localS === startDelta[rootSlots[rLeft]]) rLeft--
      if (rRight < rCount && localE === startDelta[rootSlots[rRight]]) rRight++
      // Never split a spacing/empty_line newline run at either cut
      const isBreakRoot = (r: number) => {
        const k = kinds[kindIds[rootSlots[r]]]
        return k === 'spacing' || k === 'empty_line'
      }
      while (rLeft > 0 && isBreakRoot(rLeft) && isBreakRoot(rLeft - 1)) rLeft--
      while (rRight < rCount && isBreakRoot(rRight) && isBreakRoot(rRight - 1)) rRight++

      if (rLeft > 0 || rRight < rCount) {
        const subStart = span.start + startDelta[rootSlots[rLeft]]
        const subEnd = rRight < rCount ? span.start + startDelta[rootSlots[rRight]] : span.end
        const subOld = prev.source.slice(subStart, subEnd)
        const subNew = nextSource.slice(subStart, subEnd + delta)
        const subAtStart = subStart === bodyStart
        const subAtEnd = subEnd === bodyEnd
        const subPrevChar = subAtStart ? -1 : prev.source.reader.charCodeAt(subStart - 1)
        const subNextChar = subAtEnd ? -1 : prev.source.reader.charCodeAt(subEnd)
        const subListNextOk = !inListContainer || subAtEnd ||
          (subNextChar === 91 && nextSource.slice(subEnd + delta, subEnd + delta + 3) === '[*]')
        const subScanned = subListNextOk
          ? scanIsolatedEdit(
              subOld, subNew, pairing, dialect, subAtStart, subAtEnd, true,
              subPrevChar, subNextChar, inDocument, allowOrphans, inListContainer,
              prev, subStart, ancestorKindIds,
            )
          : null
        const crossingGuardOk = pairing === 'osu' ||
          !hasCrossingBeforeOffset(prev.syntax.root, subStart) ||
          (subScanned !== null && subScanned.monoidUnchanged)
        if (subScanned && crossingGuardOk) {
          const subCol = acquireScratchCollector(subNew, kinds, Math.max(32, subScanned.tokens.count + 8))
          try {
            const subState = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null, topOpenTagId: 0 }
            const subRoot = parseIntoCollector(subScanned.tokens, prev.dialectConfig, inDocument, subCol, subState)
            const subStackOk =
              !(subScanned.verifyNoDemotedOsu && hasDemotedOsuTag(subScanned.tokens)) &&
              !(inParagraph && collectorRootBreaksParagraph(subCol, subRoot)) &&
              subState.endAutoClosed === null && (
                subState.stackDepthAtEnd === 0 ||
                (inListContainer && subState.stackDepthAtEnd === 1 && subState.topOpenTagId === VNEXT_TAG_STAR)
              )
            if (subStackOk) {
              appendNewKinds(subCol.kinds)
              if (subScanned.monoidUnchanged) {
                metrics.tokenMonoidUnchanged = true
                metrics.tokenCountDelta = subScanned.tokenCountDelta
              }
              // Check whether tag balance inside the replaced sub-roots remained clean
              if ((subCol.nodes[(subRoot << 4) + COL_EXT_FLAGS] & VNEXT_EXT_HAS_UNBALANCED) === 0) {
                let oldClean = (chunk.extFlagsMask & VNEXT_EXT_HAS_UNBALANCED) === 0
                if (!oldClean) {
                  oldClean = true
                  const sFrom = rootSlots[rLeft]
                  const sTo = rRight < rCount ? rootSlots[rRight] : chunk.rowCount
                  for (let row = sFrom; row < sTo; row++) {
                    const k = kinds[kindIds[row]]
                    if (k === 'discarded_tag' || k === 'discarded_box_close' || (cols.leading[row] > 0 && cols.trailing[row] === 0)) {
                      oldClean = false
                      break
                    }
                  }
                }
                if (oldClean) metrics.tagBalanceUnchanged = true
              }
              const subRep = buildItemsFromCollector(subCol, subRoot, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
              const block = (id: number) => id < BUILTIN_KIND_COUNT ? VNEXT_KIND_IS_COUNTED_BLOCK[id] === 1 : isVNextCountedBlockKind(kinds[id]) > 0
              const landmark = (id: number) => id < BUILTIN_KIND_COUNT ? VNEXT_KIND_IS_LANDMARK[id] === 1 : isVNextLandmarkKind(kinds[id]) > 0
              const sFrom = rootSlots[rLeft]
              const sTo = rRight < rCount ? rootSlots[rRight] : chunk.rowCount
              const replacedRows = sTo - sFrom
              let mergedRep: (VNextSyntaxChunk | VNextContainerNode)[]
              if (
                subRep.length === 1 &&
                subRep[0].kind === 'chunk' &&
                chunk.rowCount - replacedRows + subRep[0].rowCount <= prev.syntax.config.chunkCapacity
              ) {
                const spliced = chunk.replaceRootRange(rLeft, rRight, subRep[0], block, landmark)
                metrics.chunksCreated++
                metrics.bytesAllocated += spliced.byteLength
                mergedRep = [spliced]
              } else {
                const prefix = rLeft > 0 ? chunk.sliceRoots(0, rLeft, block, landmark) : null
                const suffix = rRight < rCount ? chunk.sliceRoots(rRight, rCount, block, landmark) : null
                if (prefix) { metrics.chunksCreated++; metrics.bytesAllocated += prefix.byteLength }
                if (suffix) { metrics.chunksCreated++; metrics.bytesAllocated += suffix.byteLength }
                const assembled: (VNextSyntaxChunk | VNextContainerNode)[] = []
                if (prefix) assembled.push(prefix)
                for (let i = 0; i < subRep.length; i++) assembled.push(subRep[i])
                if (suffix) assembled.push(suffix)
                mergedRep = assembled
                if (assembled.every(item => item.kind === 'chunk')) {
                  const chunks = assembled as VNextSyntaxChunk[]
                  let totalRows = 0
                  for (let i = 0; i < chunks.length; i++) totalRows += chunks[i].rowCount
                  if (totalRows <= prev.syntax.config.chunkCapacity && chunks.length > 1) {
                    let acc = chunks[0]
                    for (let i = 1; i < chunks.length; i++) {
                      acc = VNextSyntaxChunk.merge(acc, chunks[i])
                      metrics.chunksCreated++
                      metrics.bytesAllocated += acc.byteLength
                    }
                    mergedRep = [acc]
                  }
                }
              }
              const body = spliceBranchByOffset(
                container.body, bodyStart, span.start, span.end, mergedRep, prev.syntax.config.branchFactor, metrics,
              )
              if (inParagraph && body.utf16Width === 0) return null
              return new VNextContainerNode({
                occurrenceId: container.occurrenceId,
                kindId: container.kindId,
                leading: container.leading,
                trailing: container.trailing,
                selfFlags: container.selfFlags,
                selfExtFlags: container.selfExtFlags,
                isBlock: isContainerBlock,
                isLandmark: isContainerLandmark,
                attrText: container.attrText,
                syntheticText: container.syntheticText,
                titleSubtree: container.titleSubtree,
                body,
              })
            }
          } finally {
            releaseScratchCollector(subCol)
          }
        }
      }
    }

    const oldSliceText = prev.source.slice(span.start, span.end)
    if (wideRootSpan && RAW_OR_GLOBAL_TAG_RE.test(oldSliceText)) return null
    const newSliceText = nextSource.slice(span.start, span.end + delta)
    const atStart = span.start === bodyStart
    const atEnd = span.end === bodyEnd
    const prevChar = atStart ? -1 : prev.source.reader.charCodeAt(span.start - 1)
    const nextChar = atEnd ? -1 : prev.source.reader.charCodeAt(span.end)
    const listNextOk = !inListContainer || atEnd ||
      (nextChar === 91 && nextSource.slice(span.end + delta, span.end + delta + 3) === '[*]')

    // An implicitly closed box can fill the final chunk of its parent.
    // Inserting plain text or line breaks at a line boundary inside it cannot
    // move its implicit close. Prove isolation of the body, excluding the
    // unchanged opener, and verify the same open frame after parsing.
    const prevSlot = chunk && edit.start > span.start ? chunk.findSlotAtLocalOffset(edit.start - span.start - 1) : -1
    const openBox = prev.dialectConfig.pairing === 'quasar' && !unsafeHere && atEnd &&
      chunk?.rootCount === 1 && chunk.trailing(0) === 0 && chunk.leading(0) > 0 &&
      RICH_TITLE_KINDS.has(kinds[chunk.kindId(0)]) &&
      edit.start === edit.end && edit.start > span.start + chunk.leading(0) &&
      prevSlot > 0 && chunk.parentDelta(prevSlot) === prevSlot &&
      ['spacing', 'empty_line'].includes(kinds[chunk.kindId(prevSlot)]) &&
      oldSliceText[edit.start - span.start - 1] === '\n' &&
      /^(?:[a-zA-Z0-9]+|\n+)$/.test(edit.insertedText)
    const scanned = openBox
      ? scanIsolatedEdit(oldSliceText.slice(chunk.leading(0)), newSliceText.slice(chunk.leading(0)), pairing, dialect, true, true, false, -1, -1, false, false, false)
      : (listNextOk
          ? scanIsolatedEdit(oldSliceText, newSliceText, pairing, dialect, atStart, atEnd, true, prevChar, nextChar, inDocument, allowOrphans, inListContainer, prev, span.start, ancestorKindIds)
          : null)
    let converged: ReturnType<typeof reparseInlineFragment> | undefined
    if (!batchEdits && !scanned && chunk && inDocument && pairing === 'quasar') {
      converged = reparseInlineFragment(prev, nextSource, edit, chunk, span.start, kinds)
    }

    // 2c) Generalized Quasar Convergence Proof:
    // Every sibling before span.start has already popped off the parser stack; the ONLY live
    // stack frames are `ancestorKindIds`. Targeted incoming/outgoing `autoClosed` isolation +
    // exact TokenIndex bracket monoids prove 100% bit-for-bit convergence without escalating
    // to full-document on broken tags, stray brackets, or unrelated earlier crossings.
    let convergedQuasarBuf: VNextTokenBuffer | null = null
    let convergedOldAutoClosed: readonly string[] | null = null
    let convergedPreParsed: { col: VNextNativeCollector; root: number; endAutoClosed: readonly string[] | null } | null = null
    let convergedMonoidUnchanged = false
    let convergedTokDelta = 0
    let spliceSpanStart = span.start
    let spliceSpanEnd = span.end
    let spliceNewSlice = newSliceText
    if (!batchEdits && !scanned && !converged && pairing === 'quasar' && !openBox && !inListContainer) {
      const tryConverge = (
        sStart: number, sEnd: number, oldTxt: string, newTxt: string,
      ): { buf: VNextTokenBuffer; oldBuf: VNextTokenBuffer; oldAutoClosed: readonly string[] | null } | null => {
        const sAtStart = sStart === bodyStart
        const sAtEnd = sEnd === bodyEnd
        const sPrev = sAtStart ? -1 : prev.source.reader.charCodeAt(sStart - 1)
        const sNext = sAtEnd ? -1 : prev.source.reader.charCodeAt(sEnd)
        const oldCand = scanConvergedQuasarCandidate(prev, oldTxt, sStart, sEnd, dialect, sAtStart, sAtEnd, sPrev, sNext, inDocument, ancestorKindIds)
        const newCand = oldCand
          ? scanConvergedQuasarCandidate(prev, newTxt, sStart, sEnd, dialect, sAtStart, sAtEnd, sPrev, sNext, inDocument, ancestorKindIds)
          : null
        if (!oldCand || !newCand) return null
        if (!verifyQuasarIncomingAutoClosedIsolation(prev, sStart, sEnd, oldCand, newCand)) return null
        const oldCheckCol = acquireScratchCollector(oldTxt, kinds, Math.max(32, oldCand.buf.count + 8))
        let oldOk = false
        let oldEndAuto: readonly string[] | null = null
        try {
          const oldCheckState = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null, topOpenTagId: 0 }
          parseIntoCollector(oldCand.buf, prev.dialectConfig, inDocument, oldCheckCol, oldCheckState)
          oldOk = oldCheckState.stackDepthAtEnd === 0
          oldEndAuto = oldCheckState.endAutoClosed
        } finally {
          releaseScratchCollector(oldCheckCol)
        }
        if (!oldOk) return null
        return { buf: newCand.buf, oldBuf: oldCand.buf, oldAutoClosed: oldEndAuto }
      }
      const cand = tryConverge(span.start, span.end, oldSliceText, newSliceText)
      if (cand !== null) {
        // Parse newSliceText ONCE and reuse `testCol` directly on convergence!
        const testCol = new VNextNativeCollector(newSliceText, kinds, Math.max(32, cand.buf.count + 8))
        const testState = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null, topOpenTagId: 0 }
        const testRoot = parseIntoCollector(cand.buf, prev.dialectConfig, inDocument, testCol, testState)
        if (
          testState.stackDepthAtEnd === 0 &&
          verifyQuasarOutgoingAutoClosedIsolation(prev, span.end, cand.oldAutoClosed, testState.endAutoClosed)
        ) {
          convergedQuasarBuf = cand.buf
          convergedOldAutoClosed = cand.oldAutoClosed
          convergedPreParsed = { col: testCol, root: testRoot, endAutoClosed: testState.endAutoClosed }
          convergedMonoidUnchanged = tokenMonoidsEqual(
            summarizeTokenBuffer(cand.oldBuf, 0, cand.oldBuf.count),
            summarizeTokenBuffer(cand.buf, 0, cand.buf.count),
          )
          convergedTokDelta = cand.buf.count - cand.oldBuf.count
        } else if (span.end < bodyEnd) {
          const widened = findSpanForEdit(container.body, bodyStart, span.start, Math.min(bodyEnd, span.end + 1))
          if (widened.end > span.end && widened.end - widened.start + Math.max(0, delta) <= 16_384) {
            const wOld = prev.source.slice(widened.start, widened.end)
            const wNew = nextSource.slice(widened.start, widened.end + delta)
            const wCand = tryConverge(widened.start, widened.end, wOld, wNew)
            if (wCand !== null) {
              convergedQuasarBuf = wCand.buf
              convergedOldAutoClosed = wCand.oldAutoClosed
              convergedMonoidUnchanged = tokenMonoidsEqual(
                summarizeTokenBuffer(wCand.oldBuf, 0, wCand.oldBuf.count),
                summarizeTokenBuffer(wCand.buf, 0, wCand.buf.count),
              )
              convergedTokDelta = wCand.buf.count - wCand.oldBuf.count
              spliceSpanStart = widened.start
              spliceSpanEnd = widened.end
              spliceNewSlice = wNew
            }
          }
        }
      }
    }

    if (!scanned && !converged && !convergedQuasarBuf) return null

    const col = converged?.col ?? convergedPreParsed?.col ?? new VNextNativeCollector(spliceNewSlice, kinds)
    const parseStateOut = {
      stackDepthAtEnd: 0,
      endAutoClosed: (convergedPreParsed?.endAutoClosed ?? null) as readonly string[] | null,
      topOpenTagId: 0,
    }
    const fragRoot = converged?.root ?? convergedPreParsed?.root ??
      parseIntoCollector(openBox ? newSliceText : (scanned?.tokens ?? convergedQuasarBuf!), prev.dialectConfig, inDocument, col, parseStateOut)
    if (scanned?.verifyNoDemotedOsu && hasDemotedOsuTag(scanned.tokens)) return null
    if (inParagraph && collectorRootBreaksParagraph(col, fragRoot)) return null
    const outgoingAutoClosedOk =
      convergedPreParsed !== null ||
      (parseStateOut.endAutoClosed === null && convergedOldAutoClosed === null) ||
      (convergedQuasarBuf !== null &&
        verifyQuasarOutgoingAutoClosedIsolation(prev, spliceSpanEnd, convergedOldAutoClosed, parseStateOut.endAutoClosed))
    const fullChunkStackOk = converged !== undefined || convergedPreParsed !== null || (
      outgoingAutoClosedOk && (
        parseStateOut.stackDepthAtEnd === (openBox ? 1 : 0) ||
        (inListContainer && parseStateOut.stackDepthAtEnd === 1 && parseStateOut.topOpenTagId === VNEXT_TAG_STAR)
      )
    )
    if (!fullChunkStackOk) return null
    if (scanned?.monoidUnchanged) {
      metrics.tokenMonoidUnchanged = true
      metrics.tokenCountDelta = scanned.tokenCountDelta
    } else if (convergedMonoidUnchanged) {
      metrics.tokenMonoidUnchanged = true
      metrics.tokenCountDelta = convergedTokDelta
    }
    appendNewKinds(col.kinds)
    if (scanned?.monoidUnchanged && !openBox) metrics.tokenMonoidUnchanged = true

    if (openBox) {
      const fb = fragRoot << 4
      const root = col.children[col.nodes[fb + COL_FIRST_CHILD]]
      const rb = root << 4
      if (col.nodes[fb + COL_CHILD_COUNT] !== 1 || col.nodes[rb + COL_KIND] !== chunk.kindId(0) ||
          col.nodes[rb + COL_LEADING] !== chunk.leading(0) || col.nodes[rb + COL_TRAILING] !== 0) return null
    }
    const replacement = buildItemsFromCollector(col, fragRoot, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
    if (converged && chunk) {
      const block = (id: number) => isVNextCountedBlockKind(kinds[id]) > 0
      const landmark = (id: number) => isVNextLandmarkKind(kinds[id]) > 0
      const prefix = chunk.sliceRoots(0, converged.left, block, landmark)
      const suffix = chunk.sliceRoots(converged.right, chunk.rootCount, block, landmark)
      // Keep a one-chunk splice one chunk when it fits, including its restart fences.
      if (replacement.length === 1 && replacement[0].kind === 'chunk' &&
          prefix.rowCount + replacement[0].rowCount + suffix.rowCount <= prev.syntax.config.chunkCapacity) {
        const merged = VNextSyntaxChunk.merge(prefix, replacement[0])
        replacement[0] = VNextSyntaxChunk.merge(merged, suffix)
        metrics.chunksCreated += 2
        metrics.bytesAllocated += merged.byteLength + replacement[0].byteLength
      } else {
        replacement.unshift(prefix)
        replacement.push(suffix)
      }
      metrics.chunksCreated += 2
      metrics.bytesAllocated += prefix.byteLength + suffix.byteLength
      metrics.tagBalanceUnchanged = converged.tagBalanceUnchanged ? true : undefined
      if (delta === 0) metrics.tagBalanceWindow = { start: converged.from, end: converged.to, noClosers: converged.noClosers }
    } else if (span.singleChunk && spliceSpanStart === span.start && spliceSpanEnd === span.end && replacement.length === 1 && replacement[0].kind === 'chunk') {
      replacement[0] = replacement[0].reuseOpenerEditIds(span.singleChunk, edit.start - span.start, edit.end - span.start)
    }
    const body = spliceBranchByOffset(
      container.body, bodyStart, spliceSpanStart, spliceSpanEnd, replacement, prev.syntax.config.branchFactor, metrics,
    )
    if (inParagraph && body.utf16Width === 0) return null
    return new VNextContainerNode({
      occurrenceId: container.occurrenceId,
      kindId: container.kindId,
      leading: container.leading,
      trailing: container.trailing,
      selfFlags: container.selfFlags,
      selfExtFlags: container.selfExtFlags,
      isBlock: isVNextCountedBlockKind(kindName) > 0,
      isLandmark: isVNextLandmarkKind(kindName) > 0,
      attrText: container.attrText,
      syntheticText: container.syntheticText,
      titleSubtree: container.titleSubtree,
      body,
    })
  }

  let cachedNonProseSplice: { index: VNextTokenIndex; telemetry: TokenSpliceTelemetry } | null = null
  const nonProseTokenSplice = () =>
    (cachedNonProseSplice ??= prev.tokenIndex.spliceEdit(nextSource.reader, edit.start, edit.end, delta, false))

  // Small interactive edits must keep the rope and the single-page hot path.
  const removedWidth = edit.end - edit.start
  const wideReplacement = !batchEdits && !proseDraft && removedWidth >= 16384 &&
    removedWidth * 2 >= prev.source.utf16Length
  const nextRoot = spliceContainer(prev.syntax.root, 0, false)
  if (!nextRoot) {
    if (batchEdits || proseDraft) return null
    if (wideReplacement) {
      // Complete replacement already owns its full input; partial changes keep
      // the shared rope, not a whole flat copy per retained undo revision.
      const source = edit.start === 0 && edit.end === prev.source.utf16Length
        ? VNextSourceSnapshot.fromString(edit.insertedText) : nextSource
      return fullReparseRevision(prev, source, [edit], overrideBranchId, undefined, false)
    }
    return fullReparseRevision(prev, nextSource, [edit], overrideBranchId, nonProseTokenSplice())
  }

  // Equal-width certified prose replacements change neither tokens nor page widths.
  const tokSplice = proseDraft && delta === 0
    ? { index: prev.tokenIndex, telemetry: { semanticTokensScanned: 0, physicalTokensResummarized: 0,
      pagesRebuilt: 0, pagesReused: prev.tokenIndex.root.pageCount, contextsRecomputed: 0, boundaryMonoidUnchanged: true } }
    : (metrics.repairScope === 'fast-prose' || metrics.tokenMonoidUnchanged) && cachedNonProseSplice === null
    ? prev.tokenIndex.spliceEdit(nextSource.reader, edit.start, edit.end, delta, true, metrics.repairScope === 'fast-prose' ? 0 : metrics.tokenCountDelta)
    : nonProseTokenSplice()

  // A private batch draft is never published or assigned a revision ID.
  const revId = proseDraft ? prev.id : revisionIdAllocator.allocate()
  const editKind =
    metrics.repairScope === 'fast-prose' ? 'fast-prose' :
    metrics.repairScope === 'escalated-container' ? 'escalated-container' : 'local-splice'
  const deltaFromParent: RevisionDelta = {
    baseRevisionId: prev.id,
    targetRevisionId: revId,
    editKind,
    repairScope: metrics.repairScope,
    ...(metrics.tagBalanceUnchanged ? { tagBalanceUnchanged: true as const } : {}),
    ...(metrics.tagBalanceWindow ? { tagBalanceWindow: metrics.tagBalanceWindow } : {}),
    utf16Edits: batchEdits ?? [edit],
    replacedChunkIds: metrics.replacedChunkIds,
    insertedChunkIds: metrics.insertedChunkIds,
    movedOccurrences: [],
    chunksCreated: metrics.chunksCreated,
    branchesCreated: metrics.branchesCreated,
    bytesAllocated: metrics.bytesAllocated,
  }
  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root: nextRoot,
    kinds,
    config: prev.syntax.config,
    nextOccurrenceId: occAlloc.peekNext as OccurrenceId,
  })
  return {
    id: revId,
    parentRevisionId: prev.id,
    historyBranchId: overrideBranchId ?? prev.historyBranchId,
    source: nextSource,
    syntax,
    tokenIndex: tokSplice.index,
    tokenTelemetry: tokSplice.telemetry,
    deltaFromParent,
    dialectConfig: prev.dialectConfig,
    occAllocator: occAlloc,
  }
}

const MAX_WRAP_REPAIR_UTF16 = 1 << 14

function tryRepairInlineWrap(
  prev: VNextDocumentRevision,
  edits: readonly Utf16Edit[],
  originalEdits: readonly Utf16Edit[],
  overrideBranchId: HistoryBranchId | undefined,
): VNextDocumentRevision | null {
  if (edits.length !== 2 || prev.source.utf16Length <= MAX_WRAP_REPAIR_UTF16 ||
      prev.dialectConfig.pairing !== 'quasar' ||
      (prev.syntax.root.flagsMask & VNEXT_FLAG_HAS_CROSSING) !== 0 || !hasParsedTokens(prev)) return null
  const [close, open] = edits
  if (open.start !== open.end || close.start !== close.end ||
      !Number.isInteger(open.start) || !Number.isInteger(close.start) ||
      open.start < 0 || close.start > prev.source.utf16Length || close.start <= open.start ||
      close.start - open.start > MAX_WRAP_REPAIR_UTF16 || !/^\[[bius]\]$/.test(open.insertedText) ||
      close.insertedText !== '[/' + open.insertedText[1] + ']') return null

  // A source-backed top-level prose leaf has no live outer tag to affect.
  const leaf = findAtOffset(prev.syntax, open.start)
  if (!leaf || leaf.kindName !== 'text' || leaf.depth !== 1 || close.start > leaf.utf16End ||
      leaf.utf16End - leaf.utf16Start > MAX_WRAP_REPAIR_UTF16 || leaf.syntheticText() !== undefined ||
      leaf.target.kind !== 'chunk') return null
  const parent = leaf.slot - leaf.target.parentDelta(leaf.slot)
  if (parent === leaf.slot || leaf.target.parentDelta(parent) !== 0 ||
      prev.syntax.kinds[leaf.target.kindId(parent)] !== 'paragraph' ||
      /[\[\]]/.test(prev.source.slice(leaf.utf16Start, leaf.utf16End))) return null

  // Bound the second, token-page rescan independently from the syntax chunk.
  if (!prev.tokenIndex.canRelexPageSpan(prev.source.reader, open.start, close.start, MAX_WRAP_REPAIR_UTF16)) return null
  const text = prev.source.slice(open.start, close.start)
  return repairEdit(prev, {
    start: open.start,
    end: close.start,
    insertedText: open.insertedText + text + close.insertedText,
  }, overrideBranchId, originalEdits)
}

// Bound speculative work before the ordinary batch fallback, including the
// proof for edits on one huge leaf. Exclude syntax-bearing characters
// (`[ ] \n \r $ : / @ # * < > \`) while permitting ordinary prose punctuation
// so multi-cursor & find-and-replace stay incremental in O(K log N).
const BATCH_PROSE_LEAF = /^[\p{L}\p{M}\p{N}\p{So} ,.!?;'"()\-_+=]+$/u
const MAX_BATCH_PROSE_EDITS = 128
const MAX_BATCH_PROSE_LEAF = 4096

function tryRepairProseBatch(
  prev: VNextDocumentRevision, edits: readonly Utf16Edit[], originalEdits: readonly Utf16Edit[],
  overrideBranchId?: HistoryBranchId,
): VNextDocumentRevision | null {
  if (edits.length > MAX_BATCH_PROSE_EDITS || !hasParsedTokens(prev)) return null
  let draft = prev
  let limit = prev.source.utf16Length
  let chunksCreated = 0, branchesCreated = 0, bytesAllocated = 0, pagesRebuilt = 0
  const removed = new Set<ChunkId>(), added = new Set<ChunkId>()
  for (const edit of edits) {
    const { start, end, insertedText } = edit
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start ||
        end > limit || insertedText.length > MAX_BATCH_PROSE_LEAF) return null
    limit = start

    // Check the *whole* source-backed leaf, before and after, including seams
    // formed by earlier edits in this transaction. Refuse ambiguous boundaries.
    const leaf = findAtOffset(draft.syntax, start)
    if (!leaf || leaf.kindName !== 'text' || leaf.syntheticText() !== undefined ||
        start < leaf.utf16Start || end > leaf.utf16End || start >= leaf.utf16End ||
        leaf.utf16End - leaf.utf16Start > MAX_BATCH_PROSE_LEAF ||
        draft.source.reader.charCodeAt(leaf.utf16Start - 1) === 91) return null
    const old = leaf.text(draft.source)
    const next = old.slice(0, start - leaf.utf16Start) + insertedText + old.slice(end - leaf.utf16Start)
    if (next.length > MAX_BATCH_PROSE_LEAF || !BATCH_PROSE_LEAF.test(old) || !BATCH_PROSE_LEAF.test(next) ||
        !old.trim() || !next.trim()) return null

    const step = repairEdit(draft, edit, overrideBranchId, undefined, true)
    if (!step || step.tokenTelemetry!.physicalTokensResummarized !== 0 ||
        !step.tokenTelemetry!.boundaryMonoidUnchanged) return null
    const delta = step.deltaFromParent!
    for (const id of delta.replacedChunkIds) if (!added.delete(id)) removed.add(id)
    for (const id of delta.insertedChunkIds) added.add(id)
    chunksCreated += delta.chunksCreated
    branchesCreated += delta.branchesCreated
    bytesAllocated += delta.bytesAllocated
    pagesRebuilt += step.tokenTelemetry!.pagesRebuilt
    draft = step
  }

  const id = revisionIdAllocator.allocate()
  return {
    ...draft, id, parentRevisionId: prev.id,
    syntax: new VNextSyntaxSnapshot({ ...draft.syntax, revisionId: id }),
    // Rebuilt is total page work; the retained count is a conservative lower
    // bound when more than one edit touched the same token page.
    tokenTelemetry: { ...draft.tokenTelemetry!, pagesRebuilt,
      pagesReused: Math.max(0, prev.tokenIndex.root.pageCount - pagesRebuilt) },
    // Single-leaf tag-balance/DOM consumers must not apply only the first edit.
    deltaFromParent: { baseRevisionId: prev.id, targetRevisionId: id,
      editKind: 'local-splice', repairScope: 'local-chunk', utf16Edits: originalEdits,
      replacedChunkIds: [...removed], insertedChunkIds: [...added], movedOccurrences: [],
      chunksCreated, branchesCreated, bytesAllocated },
  }
}

/**
 * Phase 7B.1 Front 3: Batched multi-edit consolidation.
 * Applies N validated, non-overlapping UTF-16 edits (sorted descending by start)
 * in ONE consolidated pass producing ONE `VNextDocumentRevision`, ONE `RevisionDelta`,
 * and ONE undo step — eliminating N× redundant intermediate chunk/token rebuilds!
 */
export function applyBatchEditsToRevision(
  prev: VNextDocumentRevision,
  descendingEdits: readonly Utf16Edit[],
  originalEdits: readonly Utf16Edit[],
  overrideBranchId?: HistoryBranchId,
): VNextDocumentRevision {
  if (descendingEdits.length === 0) return fullReparseRevision(prev, prev.source, originalEdits, overrideBranchId)
  if (descendingEdits.length === 1) return applyEditToRevision(prev, descendingEdits[0], overrideBranchId)

  const repaired = tryRepairInlineWrap(prev, descendingEdits, originalEdits, overrideBranchId)
  if (repaired) return repaired

  const prose = tryRepairProseBatch(prev, descendingEdits, originalEdits, overrideBranchId)
  if (prose) return prose

  // A full reparse needs flat text anyway. Read the unchanged spans once.
  const { source } = prev
  const text = source.slice(0, source.utf16Length)
  const parts: string[] = []
  let cursor = 0
  for (let i = descendingEdits.length - 1; i >= 0; i--) {
    const { start, end, insertedText } = descendingEdits[i]
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end < start || end > text.length) {
      // Preserve sequential replacement for direct callers supplying other coordinates.
      let next = source
      for (const edit of descendingEdits) next = next.replace(edit.start, edit.end, edit.insertedText)
      return fullReparseRevision(prev, next, originalEdits, overrideBranchId)
    }
    if (start > cursor) parts.push(text.slice(cursor, start))
    if (insertedText) parts.push(insertedText)
    cursor = end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))

  return fullReparseRevision(prev, VNextSourceSnapshot.fromString(parts.join('')), originalEdits, overrideBranchId)
}

/** Create a divergent history branch from any retained ancestor revision. */
export function branchFromRevision(ancestor: VNextDocumentRevision, edit: Utf16Edit): VNextDocumentRevision {
  const newBranch = branchIdAllocator.allocate()
  return applyEditToRevision(ancestor, edit, newBranch)
}

/** Flatten top-level items (chunks/containers) of root.body. */
function flattenTopLevel(branch: VNextChildBranch): (VNextSyntaxChunk | VNextContainerNode)[] {
  const out: (VNextSyntaxChunk | VNextContainerNode)[] = []
  const visit = (b: VNextChildBranch) => {
    for (let i = 0; i < b.children.length; i++) {
      const c = b.children[i]
      if (c.kind === 'branch') visit(c)
      else out.push(c)
    }
  }
  visit(branch)
  return out
}

/**
 * Persistent structural cut/paste preserving 100% of OccurrenceIds (compatible lexical contexts).
 */
export function moveTopLevelItem(prev: VNextDocumentRevision, fromIdx: number, toIdx: number): VNextDocumentRevision {
  const flat = flattenTopLevel(prev.syntax.root.body)
  const [moved] = flat.splice(fromIdx, 1)
  flat.splice(toIdx, 0, moved)

  const metrics = { branchesCreated: 0 }
  const nextBody = buildVNextBranchTree(flat, prev.syntax.config.branchFactor, metrics)
  const nextRoot = new VNextContainerNode({
    occurrenceId: prev.syntax.root.occurrenceId,
    kindId: prev.syntax.root.kindId,
    leading: prev.syntax.root.leading,
    trailing: prev.syntax.root.trailing,
    selfFlags: prev.syntax.root.selfFlags,
    selfExtFlags: prev.syntax.root.selfExtFlags,
    isBlock: false,
    isLandmark: false,
    body: nextBody,
  })
  const revId = revisionIdAllocator.allocate()
  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root: nextRoot,
    kinds: prev.syntax.kinds,
    config: prev.syntax.config,
    nextOccurrenceId: prev.syntax.nextOccurrenceId,
  })
  return {
    id: revId,
    parentRevisionId: prev.id,
    historyBranchId: prev.historyBranchId,
    source: prev.source,
    syntax,
    tokenIndex: prev.tokenIndex,
    deltaFromParent: {
      baseRevisionId: prev.id,
      targetRevisionId: revId,
      editKind: 'structural-move',
      utf16Edits: [],
      replacedChunkIds: [],
      insertedChunkIds: [],
      movedOccurrences: [],
      chunksCreated: 0,
      branchesCreated: metrics.branchesCreated,
      bytesAllocated: 0,
    },
    dialectConfig: prev.dialectConfig,
    occAllocator: prev.occAllocator,
  }
}

/**
 * In-place revision-ID-preserving syntax compaction: merges adjacent underfilled
 * SyntaxChunks (sum <= chunkCapacity) and demotes tiny containers (<= chunkCapacity / 2)
 * while preserving 100% of OccurrenceIds, `source`, `tokenIndex`, and `revisionId`.
 */
export function compactSyntaxSnapshot(prev: VNextDocumentRevision): {
  readonly syntax: VNextSyntaxSnapshot
  readonly chunksCreated: number
  readonly branchesCreated: number
  readonly changed: boolean
} {
  const flat = flattenTopLevel(prev.syntax.root.body)
  const cap = prev.syntax.config.chunkCapacity
  const kinds = prev.syntax.kinds
  const isBlock = (id: number) => isVNextCountedBlockKind(kinds[id]) > 0
  const isLandmark = (id: number) => isVNextLandmarkKind(kinds[id]) > 0

  const compacted: (VNextSyntaxChunk | VNextContainerNode)[] = []
  let chunksCreated = 0

  for (let i = 0; i < flat.length; i++) {
    let cur = flat[i]
    if (cur.kind === 'container' && cur.nodeCount <= (cap >>> 1)) {
      const demoted = demoteContainerToChunk(cur, cap, isBlock, isLandmark)
      if (demoted) { cur = demoted; chunksCreated++ }
    }
    const last = compacted[compacted.length - 1]
    if (last && last.kind === 'chunk' && cur.kind === 'chunk' && last.rowCount + cur.rowCount <= cap) {
      compacted[compacted.length - 1] = VNextSyntaxChunk.merge(last, cur)
      chunksCreated++
    } else {
      compacted.push(cur)
    }
  }

  if (chunksCreated === 0 && compacted.length === flat.length) {
    return { syntax: prev.syntax, chunksCreated: 0, branchesCreated: 0, changed: false }
  }

  const metrics = { branchesCreated: 0 }
  const nextBody = buildVNextBranchTree(compacted, prev.syntax.config.branchFactor, metrics)
  const nextRoot = new VNextContainerNode({
    occurrenceId: prev.syntax.root.occurrenceId,
    kindId: prev.syntax.root.kindId,
    leading: prev.syntax.root.leading,
    trailing: prev.syntax.root.trailing,
    selfFlags: prev.syntax.root.selfFlags,
    selfExtFlags: prev.syntax.root.selfExtFlags,
    isBlock: false,
    isLandmark: false,
    body: nextBody,
  })
  return {
    syntax: new VNextSyntaxSnapshot({
      revisionId: prev.id,
      root: nextRoot,
      kinds,
      config: prev.syntax.config,
      nextOccurrenceId: prev.syntax.nextOccurrenceId,
    }),
    chunksCreated,
    branchesCreated: metrics.branchesCreated,
    changed: true,
  }
}

/**
 * Compaction: merges adjacent underfilled SyntaxChunks (sum <= chunkCapacity) and
 * demotes tiny containers (<= chunkCapacity / 2) while preserving 100% of OccurrenceIds!
 */
export function compactRevision(prev: VNextDocumentRevision): VNextDocumentRevision {
  const res = compactSyntaxSnapshot(prev)
  const revId = revisionIdAllocator.allocate()
  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root: res.syntax.root,
    kinds: prev.syntax.kinds,
    config: prev.syntax.config,
    nextOccurrenceId: prev.syntax.nextOccurrenceId,
  })
  return {
    id: revId,
    parentRevisionId: prev.id,
    historyBranchId: prev.historyBranchId,
    source: prev.source,
    syntax,
    tokenIndex: prev.tokenIndex,
    deltaFromParent: {
      baseRevisionId: prev.id,
      targetRevisionId: revId,
      editKind: 'local-splice',
      utf16Edits: [],
      replacedChunkIds: [],
      insertedChunkIds: [],
      movedOccurrences: [],
      chunksCreated: res.chunksCreated,
      branchesCreated: res.branchesCreated,
      bytesAllocated: 0,
    },
    dialectConfig: prev.dialectConfig,
    occAllocator: prev.occAllocator,
  }
}

/**
 * Promote a specific top-level SyntaxChunk to a ContainerNode (testing explicit Chunk -> Container
 * identity-preserving transition).
 */
export function promoteTopLevelChunk(prev: VNextDocumentRevision, itemIndex: number): VNextDocumentRevision | null {
  const flat = flattenTopLevel(prev.syntax.root.body)
  const target = flat[itemIndex]
  if (!target || target.kind !== 'chunk') return null
  const kinds = prev.syntax.kinds
  const promoted = promoteChunkToContainer(
    target,
    prev.syntax.config.branchFactor,
    (id) => isVNextCountedBlockKind(kinds[id]) > 0,
    (id) => isVNextLandmarkKind(kinds[id]) > 0,
  )
  if (!promoted) return null
  flat[itemIndex] = promoted
  const nextBody = buildVNextBranchTree(flat, prev.syntax.config.branchFactor)
  const nextRoot = new VNextContainerNode({
    occurrenceId: prev.syntax.root.occurrenceId,
    kindId: prev.syntax.root.kindId,
    leading: prev.syntax.root.leading,
    trailing: prev.syntax.root.trailing,
    selfFlags: prev.syntax.root.selfFlags,
    selfExtFlags: prev.syntax.root.selfExtFlags,
    isBlock: false,
    isLandmark: false,
    body: nextBody,
  })
  const revId = revisionIdAllocator.allocate()
  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root: nextRoot,
    kinds,
    config: prev.syntax.config,
    nextOccurrenceId: prev.syntax.nextOccurrenceId,
  })
  return {
    id: revId,
    parentRevisionId: prev.id,
    historyBranchId: prev.historyBranchId,
    source: prev.source,
    syntax,
    tokenIndex: prev.tokenIndex,
    deltaFromParent: null,
    dialectConfig: prev.dialectConfig,
    occAllocator: prev.occAllocator,
  }
}

/**
 * Non-source synthetic tree builder (proves Markdown / HTML / AST transform readiness
 * without GreenNode or RedNode!).
 */
export interface SyntheticNodeInput {
  readonly kind: string
  readonly text?: string
  readonly attrText?: string
  readonly children?: readonly SyntheticNodeInput[]
}

export function createSyntheticRevision(
  children: readonly SyntheticNodeInput[],
  dialectConfig: DialectConfig = { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 },
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  const kinds: string[] = ['document']
  const kindMap = new Map<string, number>([['document', 0]])
  const intern = (k: string): number => {
    let id = kindMap.get(k)
    if (id === undefined) { id = kinds.length; kindMap.set(k, id); kinds.push(k) }
    return id
  }
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId')
  const countSubtree = (n: SyntheticNodeInput): number => {
    let total = 1
    if (n.children) for (const c of n.children) total += countSubtree(c)
    return total
  }
  const measureWidth = (n: SyntheticNodeInput): number => {
    if (!n.children || n.children.length === 0) return n.text?.length ?? 0
    let w = 0
    for (const c of n.children) w += measureWidth(c)
    return w
  }

  let totalRows = 0
  let totalWidth = 0
  for (const c of children) {
    totalRows += countSubtree(c)
    totalWidth += measureWidth(c)
  }

  const layout = computeCompactChunkLayout(totalRows, totalWidth, 0, 0)
  const alloc = allocateCompactChunkColumns(totalRows, layout)
  const { buffer, startDelta, width, leading, trailing, subtreeSize, parentDelta } = alloc
  const kindIds = kinds.length <= 256 ? new Uint8Array(totalRows) : new Uint16Array(totalRows)
  const rootSlots = allocateCompactUintArray(children.length, totalRows)
  const syntheticTexts = new Map<number, string>()
  const attrTexts = new Map<number, string>()

  const rootOcc = occAlloc.allocate()
  const range = occAlloc.allocateRange(totalRows)
  let cursor = 0
  let off = 0
  const sourceParts: string[] = []

  const emit = (node: SyntheticNodeInput, parentSlot: number, relOff: number): number => {
    const slot = cursor++
    const sz = countSubtree(node)
    const w = measureWidth(node)
    startDelta[slot] = relOff
    width[slot] = w
    leading[slot] = 0
    trailing[slot] = 0
    subtreeSize[slot] = sz
    parentDelta[slot] = parentSlot < 0 ? 0 : slot - parentSlot
    kindIds[slot] = intern(node.kind)
    if (node.text !== undefined) syntheticTexts.set(slot, node.text)
    if (node.attrText !== undefined) attrTexts.set(slot, node.attrText)
    if (node.children?.length) {
      let cOff = relOff
      for (const ch of node.children) cOff += emit(ch, slot, cOff)
    } else if (node.text) {
      sourceParts.push(node.text)
    }
    return w
  }

  for (let i = 0; i < children.length; i++) {
    rootSlots[i] = cursor
    off += emit(children[i], -1, off)
  }

  const chunk = new VNextSyntaxChunk({
    rowCount: totalRows,
    rootCount: children.length,
    utf16Width: totalWidth,
    blockCount: 0,
    landmarkCount: 0,
    flagsMask: 0,
    extFlagsMask: syntheticTexts.size > 0 ? VNEXT_EXT_HAS_SYNTHETIC : 0,
    occMin: range.start,
    occMax: range.end,
    occContiguous: true,
    buffer,
    layout,
    boundCols: alloc,
    kindIds,
    occIds: null,
    rootSlots,
    attrTexts,
    syntheticTexts,
  })
  const root = new VNextContainerNode({
    occurrenceId: rootOcc,
    kindId: 0,
    leading: 0,
    trailing: 0,
    selfFlags: 0,
    selfExtFlags: 0,
    isBlock: false,
    isLandmark: false,
    body: buildVNextBranchTree([chunk], layoutConfig.branchFactor),
  })
  const revId = revisionIdAllocator.allocate()
  const branchId = branchIdAllocator.allocate()
  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root,
    kinds,
    config: layoutConfig,
    nextOccurrenceId: occAlloc.peekNext as OccurrenceId,
  })
  return {
    id: revId,
    parentRevisionId: null,
    historyBranchId: branchId,
    source: VNextSourceSnapshot.fromString(sourceParts.join('')),
    syntax,
    tokenIndex: new VNextTokenIndex([], dialectConfig.pairing, layoutConfig),
    hasParsedTokenIndex: false,
    deltaFromParent: null,
    dialectConfig,
    occAllocator: occAlloc,
  }
}

/**
 * Profiles the exact ms breakdown of createDocumentRevision:
 *  - tokenIndexBuildMs (Layer 1)
 *  - parseCollectorMs (lexer + parser + texts[] retention)
 *  - packWithTitlesMs (chunk packing + eager rich box titleSubtree parsing)
 *  - packWithoutTitlesMs (chunk packing WITHOUT eager rich box titleSubtree parsing — for profiling only!)
 */
export function profileParseBreakdown(
  sourceText: string,
  dialectConfig: DialectConfig = { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 },
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): {
  tokenIndexBuildMs: number
  parseCollectorMs: number
  packWithTitlesMs: number
  packWithoutTitlesMs: number
  eagerRichTitlesDeltaMs: number
} {
  const t0 = performance.now()
  VNextTokenIndex.build(sourceText, dialectConfig.pairing, layoutConfig)
  const tokenIndexBuildMs = performance.now() - t0

  const t1 = performance.now()
  const col = new VNextNativeCollector(sourceText)
  const rootPostRow = parseIntoCollector(sourceText, dialectConfig, true, col)
  const parseCollectorMs = performance.now() - t1

  const t2 = performance.now()
  buildContainerFromCollector(col, rootPostRow, dialectConfig, layoutConfig, new BoundedIdAllocator<OccurrenceId>('Occ'), { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }, true)
  const packWithTitlesMs = performance.now() - t2

  const t3 = performance.now()
  buildContainerFromCollector(col, rootPostRow, dialectConfig, layoutConfig, new BoundedIdAllocator<OccurrenceId>('Occ'), { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }, false)
  const packWithoutTitlesMs = performance.now() - t3

  return {
    tokenIndexBuildMs: +tokenIndexBuildMs.toFixed(2),
    parseCollectorMs: +parseCollectorMs.toFixed(2),
    packWithTitlesMs: +packWithTitlesMs.toFixed(2),
    packWithoutTitlesMs: +packWithoutTitlesMs.toFixed(2),
    eagerRichTitlesDeltaMs: +(packWithTitlesMs - packWithoutTitlesMs).toFixed(2),
  }
}
