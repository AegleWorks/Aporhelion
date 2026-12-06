/**
 * Quasar vNext — Phase 2: DocumentRevision & Authoritative Persistent Operations
 *
 * Parses BBCode directly into VNextSyntaxSnapshot (zero GreenNode / RedNode),
 * including tag attributes, rich box title subtrees, synthetic non-source trees,
 * incremental CoW edits, structural moves, chunk compaction, and history branching.
 */

import { createBBCodeScanner, scanBBCode, type BBCodeToken } from '../Lexer/BBCodeLexer'
import { parseTokensWithOutput, type ParserOutput, type ParseOptions } from '../BBCode/Parser'
import { isCountedBlockKind } from '../Syntax/blockKinds'
import {
  computeStructuralSelfFlags,
  defaultSelfExportFlags,
  GREEN_EXPORT_FLAGS_MASK,
  GREEN_FLAG_HAS_CROSSING,
  isLandmarkKind,
} from '../Syntax/GreenNode'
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
import { VNextSourceSnapshot } from './SourceSnapshot'
import {
  buildVNextBranchTree,
  demoteContainerToChunk,
  promoteChunkToContainer,
  UNSAFE_PROSE_ANCESTORS,
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import { VNextTokenIndex, type TokenSpliceTelemetry } from './TokenIndex'

const COLS = 7
const U32_BYTES = Uint32Array.BYTES_PER_ELEMENT
const RICH_TITLE_KINDS: ReadonlySet<string> = new Set(['box', 'boxw', 'spoilerbox'])

const revisionIdAllocator = new BoundedIdAllocator<RevisionId>('RevisionId')
const branchIdAllocator = new BoundedIdAllocator<HistoryBranchId>('HistoryBranchId')

// ─── Direct ParserOutput -> VNextSyntaxSnapshot Builder ──────────────────────

class VNextPostorderCollector implements ParserOutput<number> {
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
  readonly texts: string[] = []
  readonly children: number[] = []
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
  text(node: number): string { return this.texts[node] }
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
    return this.append(kind, text, width, leading, trailing, first, children.length, size, blocks, landmarks, summary)
  }

  leaf(kind: string, text: string, width: number): number {
    const f = defaultSelfExportFlags(kind, text, width) | computeStructuralSelfFlags(kind, text, 0, 0, 0, null)
    return this.append(kind, text, width, 0, 0, 0, 0, 1, isCountedBlockKind(kind), isLandmarkKind(kind), f)
  }

  neutral(text: string): number {
    return this.leaf('text', text, text.length)
  }

  frame(node: number): number { return node }
  paragraphFrame(node: number): number { return node }

  private append(
    kind: string, text: string, width: number, leading: number, trailing: number,
    first: number, count: number, size: number, blocks: number, landmarks: number, flags: number,
  ): number {
    const idx = this.count++
    if (idx === this.widths.length) this.grow(idx * 2)
    this.kindIds[idx] = this.internKind(kind)
    this.texts.push(text)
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
  const col = new VNextPostorderCollector(titleSource.length)
  const scanner = createBBCodeScanner(titleSource, { pairing: dialectConfig.pairing, reuseToken: dialectConfig.pairing !== 'osu' })
  const rootRow = parseTokensWithOutput(scanner, titleSource, {
    dialect: dialectConfig.dialect,
    strictMode: dialectConfig.strictMode,
    pairing: dialectConfig.pairing,
    normalizeParagraphs: false,
  }, col)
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
  col: VNextPostorderCollector,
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
    flags[slot] = col.flags[postRow]
    kindIds[slot] = col.kindIds[postRow]

    const kindName = col.kinds[col.kindIds[postRow]]
    if (parseRichTitles && RICH_TITLE_KINDS.has(kindName)) {
      const attr = extractAttrIfNonLeaf(kindName, col.texts[postRow])
      if (attr !== undefined) {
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
  col: VNextPostorderCollector,
  childRows: readonly number[],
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

  for (let i = 0; i < childRows.length; i++) {
    const row = childRows[i]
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
  col: VNextPostorderCollector,
  postRow: number,
  dialectConfig: DialectConfig,
  layoutConfig: VNextLayoutConfig,
  occAlloc: BoundedIdAllocator<OccurrenceId>,
  metrics: { chunksCreated: number; branchesCreated: number; bytesAllocated: number },
  parseRichTitles: boolean,
): VNextContainerNode {
  const occId = occAlloc.allocate()
  const first = col.firstChild[postRow]
  const count = col.childCounts[postRow]
  const childRows = new Array<number>(count)
  for (let i = 0; i < count; i++) childRows[i] = col.children[first + i]
  const children = buildItemsFromCollector(col, childRows, dialectConfig, layoutConfig, occAlloc, metrics, parseRichTitles)
  const body = buildVNextBranchTree(children, layoutConfig.branchFactor, metrics)
  const kindName = col.kinds[col.kindIds[postRow]]
  const attrText = extractAttrIfNonLeaf(kindName, col.texts[postRow])
  const titleSubtree = parseRichTitles && attrText && RICH_TITLE_KINDS.has(kindName)
    ? parseRichTitleSubtree(attrText, dialectConfig, layoutConfig, occAlloc)
    : undefined

  return new VNextContainerNode({
    occurrenceId: occId,
    kindId: col.kindIds[postRow],
    leading: col.leading[postRow],
    trailing: col.trailing[postRow],
    selfFlags: col.flags[postRow],
    isBlock: isCountedBlockKind(kindName) > 0,
    isLandmark: isLandmarkKind(kindName) > 0,
    // Source-backed ContainerNodes decode attrText on-demand from source.slice(start, start + leading)
    attrText: undefined,
    titleSubtree,
    body,
  })
}

/** Parse tokens into VNextPostorderCollector using either quasar or osu! pairing (unified parser entry). */
function parseTextIntoCollector(
  text: string,
  dialectConfig: DialectConfig,
  normalizeParagraphs: boolean,
  col: VNextPostorderCollector,
  parseStateOut?: ParseOptions['parseStateOut'],
): number {
  const scanner = createBBCodeScanner(text, {
    pairing: dialectConfig.pairing,
    reuseToken: dialectConfig.pairing !== 'osu',
  })
  return parseTokensWithOutput(scanner, text, {
    dialect: dialectConfig.dialect,
    strictMode: dialectConfig.strictMode,
    pairing: dialectConfig.pairing,
    normalizeParagraphs,
    parseStateOut,
  }, col)
}

export interface VNextDocumentRevision extends DocumentRevision {
  readonly source: VNextSourceSnapshot
  readonly syntax: VNextSyntaxSnapshot
  readonly tokenIndex: VNextTokenIndex
  readonly tokenTelemetry?: TokenSpliceTelemetry
  readonly occAllocator: BoundedIdAllocator<OccurrenceId>
}

/** Phase 7A: Shared single-pass tokenization feeding BOTH VNextTokenIndex and Parser! */
function parsePreScannedTokensIntoCollector(
  tokens: readonly BBCodeToken[],
  text: string,
  dialectConfig: DialectConfig,
  normalizeParagraphs: boolean,
  col: VNextPostorderCollector,
  parseStateOut?: ParseOptions['parseStateOut'],
): number {
  let idx = 0
  const cursor = { next: (): BBCodeToken | null => (idx < tokens.length ? tokens[idx++] : null) }
  return parseTokensWithOutput(cursor, text, {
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
  // Phase 7A: Scan ONCE, share exact token array between VNextTokenIndex and Parser!
  const rawTokens = scanBBCode(sourceText, { pairing: dialectConfig.pairing })
  const tokenIndex = VNextTokenIndex.fromTokens(rawTokens, dialectConfig.pairing, layoutConfig, sourceText.length)
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId')
  const col = new VNextPostorderCollector(sourceText.length)
  const rootPostRow = parsePreScannedTokensIntoCollector(rawTokens, sourceText, dialectConfig, true, col)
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

/**
 * Conservative isolation proof for a local BBCode slice.
 * Returns true ONLY if:
 *  - Every `[` and `]` bracket in the slice is balanced
 *  - Every open tag is matched by a close tag strictly inside the slice (no orphan opens or closes)
 *  - No raw/code/imagemap/noparse block leaks out of the slice
 *  - No leading/trailing paragraph-merging seam risk (slice starts/ends cleanly on block/newline boundaries)
 *
 * If ANY condition cannot be proven, returns false so the caller escalates to the enclosing
 * container or full document re-parse. NEVER publishes an unverified revision.
 */
const RAW_OR_GLOBAL_TAG_RE = /\[\/?(?:code|imagemap|raw|noparse)\b/i
const OSU_NONLOCAL_TAG_RE = /\[\/?(?:code|imagemap|raw|noparse|quote|list|box|boxw|spoilerbox|url|email|img)\b|\[\*\]/i

function isSliceProvablyIsolated(
  sliceText: string,
  pairing: 'quasar' | 'osu',
  atDocStart: boolean,
  atDocEnd: boolean,
  boundaryMonoidUnchanged = false,
): boolean {
  if (RAW_OR_GLOBAL_TAG_RE.test(sliceText)) {
    return false
  }
  if (pairing === 'osu' && !boundaryMonoidUnchanged && OSU_NONLOCAL_TAG_RE.test(sliceText)) {
    return false
  }
  // If not at doc start/end, require clean newline boundaries so paragraphs cannot merge across chunks
  if (!atDocStart && sliceText.length > 0 && sliceText.charCodeAt(0) !== 10 && sliceText.charCodeAt(0) !== 91 /* [ */) {
    return false
  }
  if (!atDocEnd && sliceText.length > 0 && sliceText.charCodeAt(sliceText.length - 1) !== 10 && sliceText.charCodeAt(sliceText.length - 1) !== 93 /* ] */) {
    return false
  }

  // Verify balanced brackets
  let bracketDepth = 0
  for (let i = 0; i < sliceText.length; i++) {
    const c = sliceText.charCodeAt(i)
    if (c === 91 /* [ */) bracketDepth++
    else if (c === 93 /* ] */) {
      bracketDepth--
      if (bracketDepth < 0) return false
    }
  }
  if (bracketDepth !== 0) return false

  // Verify strictly balanced open/close BBCode tag stack (zero orphan opens, zero orphan closes!)
  const scanner = createBBCodeScanner(sliceText, { pairing, reuseToken: false })
  const stack: string[] = []
  for (;;) {
    const tok = scanner.next()
    if (!tok) break
    if (tok.kind === 'open') {
      const tag = tok.tag.toLowerCase()
      if (tag === '*' || tag === 'hr' || tag === 'separator') continue
      stack.push(tag)
    } else if (tok.kind === 'close') {
      const tag = tok.tag.toLowerCase()
      if (stack.length === 0 || stack[stack.length - 1] !== tag) return false
      stack.pop()
    }
  }
  return stack.length === 0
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

function hasIdenticalOsuTagSkeleton(oldSlice: string, newSlice: string): boolean {
  const extract = (text: string): string[] | null => {
    if (RAW_OR_GLOBAL_TAG_RE.test(text)) return null
    const scanner = createBBCodeScanner(text, { pairing: 'osu', reuseToken: false })
    const sig: string[] = []
    for (;;) {
      const tok = scanner.next()
      if (!tok) break
      if (tok.kind === 'open') {
        const tag = tok.tag.toLowerCase()
        sig.push(`+${tag}:${classifyOsuAttrSemantics(tag, tok.attrs || undefined)}`)
      } else if (tok.kind === 'close') {
        sig.push('-' + tok.tag.toLowerCase())
      } else if (tok.kind === 'newline') {
        sig.push('\\n')
      }
    }
    return sig
  }
  const a = extract(oldSlice)
  const b = extract(newSlice)
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function fullReparseRevision(
  prev: VNextDocumentRevision,
  nextSource: VNextSourceSnapshot,
  nextTokenIndex: VNextTokenIndex,
  tokenTelemetry: TokenSpliceTelemetry,
  edit: Utf16Edit,
  overrideBranchId?: HistoryBranchId,
): VNextDocumentRevision {
  const fullText = nextSource.slice(0, nextSource.utf16Length)
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', prev.occAllocator.peekNext)
  const col = new VNextPostorderCollector(fullText.length)
  const rootPostRow = parseTextIntoCollector(fullText, prev.dialectConfig, true, col)
  const metrics = { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }
  const root = buildContainerFromCollector(col, rootPostRow, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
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
    tokenIndex: nextTokenIndex,
    tokenTelemetry,
    deltaFromParent: {
      baseRevisionId: prev.id,
      targetRevisionId: revId,
      editKind: 'full-reparse',
      repairScope: 'full-document',
      utf16Edits: [edit],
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
  const nextSource = prev.source.replace(edit.start, edit.end, edit.insertedText)
  const delta = edit.insertedText.length - (edit.end - edit.start)
  const kinds = [...prev.syntax.kinds]
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', prev.occAllocator.peekNext)
  const metrics = {
    chunksCreated: 0,
    branchesCreated: 0,
    bytesAllocated: 0,
    replacedChunkIds: [] as ChunkId[],
    insertedChunkIds: [] as ChunkId[],
    repairScope: 'local-chunk' as RepairScope,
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
    const span = findSpanForEdit(container.body, bodyStart, edit.start, edit.end)

    if (span.containerDescent) {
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
          isBlock: isCountedBlockKind(kindName) > 0,
          isLandmark: isLandmarkKind(kindName) > 0,
          attrText: container.attrText,
          syntheticText: container.syntheticText,
          titleSubtree: container.titleSubtree,
          body,
        })
      }
      // Child container could NOT prove isolation -> escalate to re-parsing THIS container's full body
      // if THIS container itself is not root and its own full span is provably isolated!
      const oldContainerSlice = prev.source.slice(targetStart, targetStart + target.utf16Width)
      const newContainerSlice = nextSource.slice(targetStart, targetStart + target.utf16Width + delta)
      const osuMonoidOk = prev.dialectConfig.pairing === 'osu'
        ? (nonProseTokenSplice().telemetry.boundaryMonoidUnchanged && hasIdenticalOsuTagSkeleton(oldContainerSlice, newContainerSlice))
        : false
      if (
        isSliceProvablyIsolated(oldContainerSlice, prev.dialectConfig.pairing, targetStart === 0, targetStart + target.utf16Width === prev.source.utf16Length, osuMonoidOk) &&
        isSliceProvablyIsolated(newContainerSlice, prev.dialectConfig.pairing, targetStart === 0, targetStart + target.utf16Width + delta === nextSource.utf16Length, osuMonoidOk)
      ) {
        const col = new VNextPostorderCollector(newContainerSlice.length, kinds)
        const parseStateOut = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null }
        const fragRoot = parseTextIntoCollector(newContainerSlice, prev.dialectConfig, kindName === 'document', col, parseStateOut)
        if (parseStateOut.stackDepthAtEnd === 0 && parseStateOut.endAutoClosed === null) {
          for (let i = kinds.length; i < col.kinds.length; i++) kinds.push(col.kinds[i])
          const first = col.firstChild[fragRoot]
          const count = col.childCounts[fragRoot]
          const childRows = new Array<number>(count)
          for (let i = 0; i < count; i++) childRows[i] = col.children[first + i]
          const replacement = buildItemsFromCollector(col, childRows, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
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
            isBlock: isCountedBlockKind(kindName) > 0,
            isLandmark: isLandmarkKind(kindName) > 0,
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
          isBlock: isCountedBlockKind(kindName) > 0,
          isLandmark: isLandmarkKind(kindName) > 0,
          attrText: container.attrText,
          syntheticText: container.syntheticText,
          titleSubtree: container.titleSubtree,
          body,
        })
      }
    }

    // 2) Conservative local chunk repair (shared by quasar & osu!):
    // For osu!, ALSO requires tokenSplice.telemetry.boundaryMonoidUnchanged === true!
    const oldSliceText = prev.source.slice(span.start, span.end)
    const newSliceText = nextSource.slice(span.start, span.end + delta)
    const atStart = span.start === bodyStart
    const atEnd = span.end === bodyEnd

    const osuLocalMonoidOk = prev.dialectConfig.pairing === 'osu'
      ? (nonProseTokenSplice().telemetry.boundaryMonoidUnchanged && hasIdenticalOsuTagSkeleton(oldSliceText, newSliceText))
      : false

    if (
      (prev.dialectConfig.pairing === 'osu' && !nonProseTokenSplice().telemetry.boundaryMonoidUnchanged) ||
      !isSliceProvablyIsolated(oldSliceText, prev.dialectConfig.pairing, atStart, atEnd, osuLocalMonoidOk) ||
      !isSliceProvablyIsolated(newSliceText, prev.dialectConfig.pairing, atStart, atEnd, osuLocalMonoidOk)
    ) {
      return null
    }

    const col = new VNextPostorderCollector(newSliceText.length, kinds)
    const parseStateOut = { stackDepthAtEnd: 0, endAutoClosed: null as readonly string[] | null }
    const fragRoot = parseTextIntoCollector(newSliceText, prev.dialectConfig, kindName === 'document', col, parseStateOut)
    if (parseStateOut.stackDepthAtEnd !== 0 || parseStateOut.endAutoClosed !== null) {
      return null
    }
    for (let i = kinds.length; i < col.kinds.length; i++) kinds.push(col.kinds[i])

    const first = col.firstChild[fragRoot]
    const count = col.childCounts[fragRoot]
    const childRows = new Array<number>(count)
    for (let i = 0; i < count; i++) childRows[i] = col.children[first + i]
    const replacement = buildItemsFromCollector(col, childRows, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
    const body = spliceBranchByOffset(
      container.body, bodyStart, span.start, span.end, replacement, prev.syntax.config.branchFactor, metrics,
    )
    return new VNextContainerNode({
      occurrenceId: container.occurrenceId,
      kindId: container.kindId,
      leading: container.leading,
      trailing: container.trailing,
      selfFlags: container.selfFlags,
      isBlock: isCountedBlockKind(kindName) > 0,
      isLandmark: isLandmarkKind(kindName) > 0,
      attrText: container.attrText,
      syntheticText: container.syntheticText,
      titleSubtree: container.titleSubtree,
      body,
    })
  }

  let cachedNonProseSplice: { index: VNextTokenIndex; telemetry: TokenSpliceTelemetry } | null = null
  const nonProseTokenSplice = () =>
    (cachedNonProseSplice ??= prev.tokenIndex.spliceEdit(nextSource.reader, edit.start, edit.end, delta, false))

  const nextRoot = spliceContainer(prev.syntax.root, 0, false)
  if (!nextRoot) {
    const tokSplice = nonProseTokenSplice()
    return fullReparseRevision(prev, nextSource, tokSplice.index, tokSplice.telemetry, edit, overrideBranchId)
  }

  const tokSplice = metrics.repairScope === 'fast-prose'
    ? prev.tokenIndex.spliceEdit(nextSource.reader, edit.start, edit.end, delta, true)
    : nonProseTokenSplice()

  const revId = revisionIdAllocator.allocate()
  const editKind =
    metrics.repairScope === 'fast-prose' ? 'fast-prose' :
    metrics.repairScope === 'escalated-container' ? 'escalated-container' : 'local-splice'
  const deltaFromParent: RevisionDelta = {
    baseRevisionId: prev.id,
    targetRevisionId: revId,
    editKind,
    repairScope: metrics.repairScope,
    utf16Edits: [edit],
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
  if (descendingEdits.length === 1) {
    return applyEditToRevision(prev, descendingEdits[0], overrideBranchId)
  }

  // Apply all N edits to SourceSnapshot in a single descending pass (no offset drift)
  let nextSource = prev.source
  for (let i = 0; i < descendingEdits.length; i++) {
    const e = descendingEdits[i]
    nextSource = nextSource.replace(e.start, e.end, e.insertedText)
  }

  // Single consolidated parse + single TokenIndex build (1 pass instead of N!)
  const fullText = nextSource.slice(0, nextSource.utf16Length)
  const occAlloc = new BoundedIdAllocator<OccurrenceId>('OccurrenceId', prev.occAllocator.peekNext)
  const col = new VNextPostorderCollector(fullText.length)
  const rootPostRow = parseTextIntoCollector(fullText, prev.dialectConfig, true, col)
  const metrics = { chunksCreated: 0, branchesCreated: 0, bytesAllocated: 0 }
  const first = col.firstChild[rootPostRow]
  const count = col.childCounts[rootPostRow]
  const childRows = new Array<number>(count)
  for (let i = 0; i < count; i++) childRows[i] = col.children[first + i]
  const items = buildItemsFromCollector(col, childRows, prev.dialectConfig, prev.syntax.config, occAlloc, metrics, true)
  const body = buildVNextBranchTree(items, prev.syntax.config.branchFactor, metrics)
  const root = new VNextContainerNode({
    occurrenceId: prev.syntax.root.occurrenceId,
    kindId: col.kindIds[rootPostRow],
    leading: col.leading[rootPostRow],
    trailing: col.trailing[rootPostRow],
    selfFlags: col.flags[rootPostRow],
    isBlock: false,
    isLandmark: false,
    body,
  })
  const revId = revisionIdAllocator.allocate()
  const syntax = new VNextSyntaxSnapshot({
    revisionId: revId,
    root,
    kinds: col.kinds,
    config: prev.syntax.config,
    nextOccurrenceId: occAlloc.peekNext as OccurrenceId,
  })
  const tokenIndex = VNextTokenIndex.build(fullText, prev.dialectConfig.pairing, prev.syntax.config)
  const tokenTelemetry: TokenSpliceTelemetry = {
    pagesRebuilt: tokenIndex.root.pageCount,
    pagesReused: 0,
    physicalTokensResummarized: tokenIndex.root.summary.tokenCount,
    semanticTokensScanned: tokenIndex.root.summary.tokenCount,
    contextsRecomputed: 1,
    boundaryMonoidUnchanged: false,
  }
  return {
    id: revId,
    parentRevisionId: prev.id,
    historyBranchId: overrideBranchId ?? prev.historyBranchId,
    source: nextSource,
    syntax,
    tokenIndex,
    tokenTelemetry,
    deltaFromParent: {
      baseRevisionId: prev.id,
      targetRevisionId: revId,
      editKind: 'full-reparse',
      repairScope: 'full-document',
      utf16Edits: originalEdits,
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
  const isBlock = (id: number) => isCountedBlockKind(kinds[id]) > 0
  const isLandmark = (id: number) => isLandmarkKind(kinds[id]) > 0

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
    (id) => isCountedBlockKind(kinds[id]) > 0,
    (id) => isLandmarkKind(kinds[id]) > 0,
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

  const buffer = new ArrayBuffer(totalRows * COLS * U32_BYTES)
  const startDelta = new Uint32Array(buffer, 0 * totalRows * U32_BYTES, totalRows)
  const width = new Uint32Array(buffer, 1 * totalRows * U32_BYTES, totalRows)
  const leading = new Uint32Array(buffer, 2 * totalRows * U32_BYTES, totalRows)
  const trailing = new Uint32Array(buffer, 3 * totalRows * U32_BYTES, totalRows)
  const subtreeSize = new Uint32Array(buffer, 4 * totalRows * U32_BYTES, totalRows)
  const parentDelta = new Uint32Array(buffer, 5 * totalRows * U32_BYTES, totalRows)
  const flags = new Uint32Array(buffer, 6 * totalRows * U32_BYTES, totalRows)
  const kindIds = new Uint16Array(totalRows)
  const rootSlots = new Uint32Array(children.length)
  const syntheticTexts = new Map<number, string>()
  const attrTexts = new Map<number, string>()

  const rootOcc = occAlloc.allocate()
  const range = occAlloc.allocateRange(totalRows)
  let cursor = 0
  let off = 0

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
    flags[slot] = 0
    kindIds[slot] = intern(node.kind)
    if (node.text !== undefined) syntheticTexts.set(slot, node.text)
    if (node.attrText !== undefined) attrTexts.set(slot, node.attrText)
    if (node.children) {
      let cOff = relOff
      for (const ch of node.children) cOff += emit(ch, slot, cOff)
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
    source: VNextSourceSnapshot.fromString(' '.repeat(totalWidth)),
    syntax,
    tokenIndex: new VNextTokenIndex([], dialectConfig.pairing, layoutConfig),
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
  const col = new VNextPostorderCollector(sourceText.length)
  const rootPostRow = parseTextIntoCollector(sourceText, dialectConfig, true, col)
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
