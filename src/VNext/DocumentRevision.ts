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
  UNSAFE_PROSE_ANCESTORS,
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import {
  summarizeTokenBuffer,
  tokenMonoidsEqual,
  VNextTokenIndex,
  type TokenSpliceTelemetry,
} from './TokenIndex'
import {
  scanVNextTokens,
  VNEXT_TAG_HR,
  VNEXT_TAG_B,
  VNEXT_TAG_S,
  VNEXT_TAG_SEPARATOR,
  VNEXT_TAG_STAR,
  VNEXT_TOK_CLOSE,
  VNEXT_TOK_NEWLINE,
  VNEXT_TOK_OPEN,
  type VNextTokenBuffer,
} from './VNextLexer'
import {
  isVNextCountedBlockKind,
  isVNextLandmarkKind,
  parseVNextTokens,
  VNEXT_KIND_BOX,
  VNEXT_KIND_BOXW,
  VNEXT_KIND_SPOILERBOX,
  VNEXT_FLAG_HAS_CROSSING,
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

function packSubtreesToVNextChunk(
  col: VNextNativeCollector,
  roots: readonly number[],
  dialectConfig: DialectConfig,
  layoutConfig: VNextLayoutConfig,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; bytesAllocated: number },
  parseRichTitles: boolean,
): VNextSyntaxChunk {
  let totalRows = 0
  let totalWidth = 0
  let totalBlocks = 0
  let totalLandmarks = 0
  let totalFlags = 0
  let maxLT = 0
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i]
    totalRows += col.sizes[r]
    totalWidth += col.widths[r]
    totalBlocks += col.blocks[r]
    totalLandmarks += col.landmarks[r]
    totalFlags |= col.flags[r]
  }
  const scanMaxLT = (postRow: number): void => {
    const l = col.leading[postRow]
    const t = col.trailing[postRow]
    if (l > maxLT) maxLT = l
    if (t > maxLT) maxLT = t
    const first = col.firstChild[postRow]
    const count = col.childCounts[postRow]
    for (let i = 0; i < count; i++) scanMaxLT(col.children[first + i])
  }
  for (let i = 0; i < roots.length; i++) scanMaxLT(roots[i])

  const layout = computeCompactChunkLayout(totalRows, totalWidth, maxLT, totalFlags)
  const { buffer, startDelta, width, leading, trailing, subtreeSize, parentDelta, flags } =
    allocateCompactChunkColumns(totalRows, layout)
  const kindIds = col.kinds.length <= 256 ? new Uint8Array(totalRows) : new Uint16Array(totalRows)
  const rootSlots = allocateCompactUintArray(roots.length, totalRows)

  const range = occAlloc.allocateRange(totalRows)
  // Source-backed nodes decode attrText on-demand from source.slice(start, start + leading).
  // #attrTexts is reserved exclusively for synthetic/non-source nodes!
  let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null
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
    if (flags !== null) flags[slot] = col.flags[postRow]
    const kid = col.kindIds[postRow]
    kindIds[slot] = kid

    if (parseRichTitles && isRichTitleKindId(kid) && col.attrHasBracket(postRow)) {
      const attr = col.attrTextOf(postRow)
      if (attr) {
        const titleSnap = parseRichTitleSubtree(attr, dialectConfig, layoutConfig, occAlloc)
        if (titleSnap) (titleSubtrees ??= new Map()).set(slot, titleSnap)
      }
    }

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

  const chunk = new VNextSyntaxChunk({
    rowCount: totalRows,
    rootCount: roots.length,
    utf16Width: totalWidth,
    blockCount: totalBlocks,
    landmarkCount: totalLandmarks,
    flagsMask: totalFlags,
    occMin: range.start,
    occMax: range.end,
    occContiguous: true,
    buffer,
    layout,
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
  let batch: number[] = []
  let batchSize = 0

  const flush = () => {
    if (batch.length === 0) return
    items.push(packSubtreesToVNextChunk(col, batch, dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles))
    batch = []
    batchSize = 0
  }

  const first = col.firstChild[parent]
  const count = col.childCounts[parent]
  for (let i = 0; i < count; i++) {
    const row = col.children[first + i]
    const sz = col.sizes[row]
    if (sz > layoutConfig.chunkCapacity) {
      flush()
      items.push(buildContainerFromCollector(col, row, dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles))
    } else {
      if (batchSize + sz > layoutConfig.chunkCapacity) flush()
      batch.push(row)
      batchSize += sz
    }
  }
  flush()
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
  const kid = col.kindIds[postRow]
  const kindName = col.kinds[kid]
  const titleSubtree = parseRichTitles && isRichTitleKindId(kid) && col.attrHasBracket(postRow)
    ? parseRichTitleSubtree(col.attrTextOf(postRow), dialectConfig, layoutConfig, occAlloc)
    : undefined

  return new VNextContainerNode({
    occurrenceId: occId,
    kindId: col.kindIds[postRow],
    leading: col.leading[postRow],
    trailing: col.trailing[postRow],
    selfFlags: col.flags[postRow],
    isBlock: isVNextCountedBlockKind(kindName) > 0,
    isLandmark: isVNextLandmarkKind(kindName) > 0,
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

export function createDocumentRevision(
  sourceText: string,
  dialectConfig: DialectConfig = { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 },
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  const source = VNextSourceSnapshot.fromString(sourceText)
  // Native SoA: Scan ONCE into flat typed arrays, feed BOTH VNextTokenIndex and VNextParser!
  const tokenBuf = scanVNextTokens(sourceText, { pairing: dialectConfig.pairing })
  const tokenIndex = VNextTokenIndex.fromBuffer(tokenBuf, dialectConfig.pairing, layoutConfig, sourceText.length)
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId')
  const col = new VNextNativeCollector(sourceText)
  const rootPostRow = parseIntoCollector(tokenBuf, dialectConfig, true, col)
  const metrics = { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }
  const root = buildContainerFromCollector(col, rootPostRow, dialectConfig, layoutConfig, occAlloc, metrics, true)
  const revId = revisionIdAllocator.allocate()
  const branchId = branchIdAllocator.allocate()

  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root,
    kinds: col.kinds,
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
}

// ─── Incremental Persistent Edit (Fast-Prose + Local CoW Splice) ─────────────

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
      firstAffected = branch.children.length
      lastAffected = branch.children.length - 1
    }
    for (let r = 0; r < replacementItems.length; r++) metrics.insertedChunkIds.push(replacementItems[r].chunkId)
    const nextChildren = [
      ...branch.children.slice(0, firstAffected),
      ...replacementItems,
      ...branch.children.slice(lastAffected + 1),
    ] as (VNextSyntaxChunk | VNextContainerNode)[]
    return buildVNextBranchTree(nextChildren, branchFactor, metrics)
  }

  let off = baseOffset
  const nextChildren: (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = []
  let inserted = false
  for (let i = 0; i < branch.children.length; i++) {
    const child = branch.children[i] as VNextChildBranch
    const cEnd = off + child.utf16Width
    const overlaps = editStart === editEnd
      ? (editStart >= off && (editStart < cEnd || (i === branch.children.length - 1 && editStart === cEnd)))
      : (cEnd > editStart && off < editEnd)
    if (!overlaps) {
      nextChildren.push(child)
    } else if (!inserted) {
      inserted = true
      nextChildren.push(spliceBranchByOffset(child, off, editStart, editEnd, replacementItems, branchFactor, metrics))
    }
    off = cEnd
  }
  metrics.branchesCreated++
  return new VNextChildBranch(branch.height, nextChildren)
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
        if (sub.containerDescent && start === -1 && editEnd <= cEnd) return sub
        if (start === -1) { start = sub.start; singleChunk = sub.singleChunk }
        else singleChunk = undefined
        end = sub.end
        hits++
      } else if (c.kind === 'container' && editStart >= off + c.leading && editEnd <= cEnd - c.trailing) {
        return { start: off, end: cEnd, containerDescent: { container: c, containerStart: off } }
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
const OSU_NONLOCAL_TAG_RE = /\[\/?(?:code|imagemap|raw|noparse|quote|list|box|boxw|spoilerbox|url|email|img)\b|\[\*\]/i

/** Return reusable tokens only if brackets, tags and paragraph boundaries are isolated. */
function scanIsolatedSlice(
  sliceText: string,
  pairing: 'quasar' | 'osu',
  atDocStart: boolean,
  atDocEnd: boolean,
): VNextTokenBuffer | null {
  if (RAW_OR_GLOBAL_TAG_RE.test(sliceText)) return null
  // If not at doc start/end, require clean newline boundaries so paragraphs cannot merge across chunks
  if (!atDocStart && sliceText.length > 0 && sliceText.charCodeAt(0) !== 10 && sliceText.charCodeAt(0) !== 91 /* [ */) {
    return null
  }
  if (!atDocEnd && sliceText.length > 0 && sliceText.charCodeAt(sliceText.length - 1) !== 10 && sliceText.charCodeAt(sliceText.length - 1) !== 93 /* ] */) {
    return null
  }

  // Verify balanced brackets
  let bracketDepth = 0
  for (let i = 0; i < sliceText.length; i++) {
    const c = sliceText.charCodeAt(i)
    if (c === 91 /* [ */) bracketDepth++
    else if (c === 93 /* ] */) {
      bracketDepth--
      if (bracketDepth < 0) return null
    }
  }
  if (bracketDepth !== 0) return null

  // Verify strictly balanced open/close BBCode tag stack (zero orphan opens, zero orphan closes!)
  const buf = scanVNextTokens(sliceText, { pairing })
  const stack: number[] = []
  for (let i = 0; i < buf.count; i++) {
    const k = buf.kinds[i]
    if (k === VNEXT_TOK_OPEN) {
      const tid = buf.tagIds[i]
      if (tid === VNEXT_TAG_STAR || tid === VNEXT_TAG_HR || tid === VNEXT_TAG_SEPARATOR) continue
      stack.push(tid)
    } else if (k === VNEXT_TOK_CLOSE) {
      const tid = buf.tagIds[i]
      if (stack.length === 0 || stack[stack.length - 1] !== tid) return null
      stack.pop()
    }
  }
  return stack.length === 0 ? buf : null
}

function scanIsolatedEdit(
  before: string, after: string, pairing: 'quasar' | 'osu',
  atStart: boolean, atEnd: boolean, boundaryUnchanged: boolean,
): { tokens: VNextTokenBuffer; monoidUnchanged: boolean } | null {
  const oldTokens = scanIsolatedSlice(before, pairing, atStart, atEnd)
  if (!oldTokens) return null
  const tokens = scanIsolatedSlice(after, pairing, atStart, atEnd)
  if (!tokens) return null
  if (pairing === 'osu' && (OSU_NONLOCAL_TAG_RE.test(before) || OSU_NONLOCAL_TAG_RE.test(after)) &&
      (!boundaryUnchanged || !hasIdenticalOsuTagSkeleton(oldTokens, tokens))) return null
  const monoidUnchanged = oldTokens.count === tokens.count &&
    tokenMonoidsEqual(
      summarizeTokenBuffer(oldTokens, 0, oldTokens.count),
      summarizeTokenBuffer(tokens, 0, tokens.count),
    )
  return { tokens, monoidUnchanged }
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
        tagBalanceUnchanged = after.col.kinds[after.col.kindIds[row]] !== 'discarded_tag' &&
          (after.col.leading[row] === 0 || after.col.trailing[row] > 0)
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
  const tokens = scanVNextTokens(fullText, { pairing })
  // Build the index before osu pairing can demote tokens in place.
  const tokenIndex = splice?.index ?? VNextTokenIndex.fromBuffer(tokens, pairing, prev.syntax.config, fullText.length)
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', prev.occAllocator.peekNext)
  const col = new VNextNativeCollector(fullText)
  const rootPostRow = parseIntoCollector(tokens, prev.dialectConfig, true, col)
  const metrics = { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }
  // Batch transactions retain the document root ID. Single-edit fallback
  // historically allocates a fresh root along with its descendants.
  const rootId = preserveRootId ? prev.syntax.root.occurrenceId : undefined
  const root = buildContainerFromCollector(col, rootPostRow, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true, rootId)
  const revId = revisionIdAllocator.allocate()
  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root,
    kinds: col.kinds,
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
  }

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

    // If edit touches container's own leading/trailing wrapper, escalate to parent!
    if (edit.start < bodyStart || edit.end > bodyEnd) {
      return null
    }

    const unsafeHere = inUnsafe || UNSAFE_PROSE_ANCESTORS.has(kindName)
    // Before a tag or line break, typing continues the prose on its left.
    // Probe that leaf even when the tag starts a separate container.
    const at = edit.start
    const cAt = at === edit.end && at > bodyStart && at < prev.source.utf16Length ? prev.source.reader.charCodeAt(at) : 0
    const continuesText = (cAt === 91 || cAt === 10 || cAt === 13) &&
      ((
        /^[a-zA-Z0-9]+$/.test(edit.insertedText) &&
        /[a-zA-Z0-9][\[\r\n]/.test(prev.source.slice(at - 1, at + 1))
      ) || (
        // Spaces and accented letters also extend prose before a closing tag.
        // Keep line breaks and opening tags on the conservative path.
        cAt === 91 && prev.source.reader.charCodeAt(at + 1) === 47 &&
        /^[\p{L}\p{N} ]+$/u.test(edit.insertedText) &&
        /[\p{L}\p{N} ]/u.test(prev.source.slice(at - 1, at))
      ))
    const probeStart = continuesText ? edit.start - 1 : edit.start
    const span = findSpanForEdit(container.body, bodyStart, probeStart, edit.end)

    if (span.containerDescent) {
      if (batchEdits) return null
      const target = span.containerDescent.container
      const targetStart = span.containerDescent.containerStart
      const updated = spliceContainer(target, targetStart, unsafeHere)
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
          isBlock: isVNextCountedBlockKind(kindName) > 0,
          isLandmark: isVNextLandmarkKind(kindName) > 0,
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
      const scanned = scanIsolatedEdit(
        oldContainerSlice, newContainerSlice, prev.dialectConfig.pairing,
        targetStart === 0, targetStart + target.utf16Width === prev.source.utf16Length,
        prev.dialectConfig.pairing === 'osu' && nonProseTokenSplice().telemetry.boundaryMonoidUnchanged,
      )
      if (scanned) {
        const col = new VNextNativeCollector(newContainerSlice, kinds)
        const parseStateOut = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null }
        const fragRoot = parseIntoCollector(scanned.tokens, prev.dialectConfig, kindName === 'document', col, parseStateOut)
        if (parseStateOut.stackDepthAtEnd === 0 && parseStateOut.endAutoClosed === null) {
          appendNewKinds(col.kinds)
          if (scanned.monoidUnchanged) metrics.tokenMonoidUnchanged = true
          const replacement = buildItemsFromCollector(col, fragRoot, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
          metrics.repairScope = 'escalated-container'
          const body = spliceBranchByOffset(
            container.body, bodyStart, targetStart, targetStart + target.utf16Width, replacement, prev.syntax.config.branchFactor, metrics,
          )
          return new VNextContainerNode({
            occurrenceId: container.occurrenceId,
            kindId: container.kindId,
            leading: container.leading,
            trailing: container.trailing,
            selfFlags: container.selfFlags,
            isBlock: isVNextCountedBlockKind(kindName) > 0,
            isLandmark: isVNextLandmarkKind(kindName) > 0,
            attrText: container.attrText,
            syntheticText: container.syntheticText,
            titleSubtree: container.titleSubtree,
            body,
          })
        }
      }
      return null
    }

    // 1) Fast-prose CoW path (shared by BOTH pairing: 'quasar' AND pairing: 'osu'!)
    // Safe interior prose edit cannot alter any tag, bracket, newline, or link -> 0 global pairing impact!
    if (!unsafeHere && span.singleChunk && edit.start >= span.start && edit.end <= span.end) {
      const fastChunk = span.singleChunk.tryPatchTextLeaf(
        edit.start - span.start,
        edit.end - span.start,
        delta,
        edit.insertedText,
        nextSource.reader,
        span.start,
        kinds,
        probeStart - span.start,
      )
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
          isBlock: isVNextCountedBlockKind(kindName) > 0,
          isLandmark: isVNextLandmarkKind(kindName) > 0,
          attrText: container.attrText,
          syntheticText: container.syntheticText,
          titleSubtree: container.titleSubtree,
          body,
        })
      }
    }

    if (proseDraft) return null

    // 2) Conservative local chunk repair (shared by quasar & osu!):
    // For osu!, ALSO requires tokenSplice.telemetry.boundaryMonoidUnchanged === true!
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
    const oldSliceText = prev.source.slice(span.start, span.end)
    if (wideRootSpan && RAW_OR_GLOBAL_TAG_RE.test(oldSliceText)) return null
    const newSliceText = nextSource.slice(span.start, span.end + delta)
    const atStart = span.start === bodyStart
    const atEnd = span.end === bodyEnd

    const { pairing } = prev.dialectConfig
    if (pairing === 'osu' && !nonProseTokenSplice().telemetry.boundaryMonoidUnchanged) return null

    // An implicitly closed box can fill the final chunk of its parent.
    // Inserting plain text or line breaks at a line boundary inside it cannot
    // move its implicit close. Prove isolation of the body, excluding the
    // unchanged opener, and verify the same open frame after parsing.
    const chunk = span.singleChunk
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
      ? scanIsolatedEdit(oldSliceText.slice(chunk.leading(0)), newSliceText.slice(chunk.leading(0)), pairing, true, true, false)
      : scanIsolatedEdit(oldSliceText, newSliceText, pairing, atStart, atEnd, true)
    const converged = !batchEdits && !scanned && chunk && kindName === 'document' && pairing === 'quasar'
      ? reparseInlineFragment(prev, nextSource, edit, chunk, span.start, kinds)
      : undefined
    if (!scanned && !converged) return null

    const col = converged?.col ?? new VNextNativeCollector(newSliceText, kinds)
    const parseStateOut = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null }
    const fragRoot = converged?.root ??
      parseIntoCollector(openBox ? newSliceText : scanned!.tokens, prev.dialectConfig, kindName === 'document', col, parseStateOut)
    if (!converged && (parseStateOut.stackDepthAtEnd !== (openBox ? 1 : 0) || parseStateOut.endAutoClosed !== null)) return null
    appendNewKinds(col.kinds)
    if (scanned?.monoidUnchanged && !openBox) metrics.tokenMonoidUnchanged = true

    if (openBox) {
      const root = col.children[col.firstChild[fragRoot]]
      if (col.childCounts[fragRoot] !== 1 || col.kindIds[root] !== chunk.kindId(0) ||
          col.leading[root] !== chunk.leading(0) || col.trailing[root] !== 0) return null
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
    } else if (span.singleChunk && replacement.length === 1 && replacement[0].kind === 'chunk') {
      replacement[0] = replacement[0].reuseOpenerEditIds(span.singleChunk, edit.start - span.start, edit.end - span.start)
    }
    const body = spliceBranchByOffset(
      container.body, bodyStart, span.start, span.end, replacement, prev.syntax.config.branchFactor, metrics,
    )
    return new VNextContainerNode({
      occurrenceId: container.occurrenceId,
      kindId: container.kindId,
      leading: container.leading,
      trailing: container.trailing,
      selfFlags: container.selfFlags,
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
    ? prev.tokenIndex.spliceEdit(nextSource.reader, edit.start, edit.end, delta, true)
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
// proof for edits on one huge leaf. Do not widen to arbitrary "non-brackets":
// $, line breaks, whitespace-only list prefixes, literal tags and link bodies
// have source-dependent parser/export semantics.
const BATCH_PROSE_LEAF = /^[\p{L}\p{M}\p{N}\p{So} ]+$/u
const MAX_BATCH_PROSE_EDITS = 16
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
  if (repaired) {
    // Preserve the batch callers' flat-source reads (notably Canvas edit).
    // Only source is materialized; the cold token/syntax work stays local.
    const text = repaired.source.slice(0, repaired.source.utf16Length)
    return { ...repaired, source: VNextSourceSnapshot.fromString(text) }
  }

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
 * Compaction: merges adjacent underfilled SyntaxChunks (sum <= chunkCapacity) and
 * demotes tiny containers (<= chunkCapacity / 2) while preserving 100% of OccurrenceIds!
 */
export function compactRevision(prev: VNextDocumentRevision): VNextDocumentRevision {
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

  const metrics = { branchesCreated: 0 }
  const nextBody = buildVNextBranchTree(compacted, prev.syntax.config.branchFactor, metrics)
  const nextRoot = new VNextContainerNode({
    occurrenceId: prev.syntax.root.occurrenceId,
    kindId: prev.syntax.root.kindId,
    leading: prev.syntax.root.leading,
    trailing: prev.syntax.root.trailing,
    selfFlags: prev.syntax.root.selfFlags,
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
    deltaFromParent: {
      baseRevisionId: prev.id,
      targetRevisionId: revId,
      editKind: 'local-splice',
      utf16Edits: [],
      replacedChunkIds: [],
      insertedChunkIds: [],
      movedOccurrences: [],
      chunksCreated,
      branchesCreated: metrics.branchesCreated,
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
  const { buffer, startDelta, width, leading, trailing, subtreeSize, parentDelta } =
    allocateCompactChunkColumns(totalRows, layout)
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
    occMin: range.start,
    occMax: range.end,
    occContiguous: true,
    buffer,
    layout,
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
