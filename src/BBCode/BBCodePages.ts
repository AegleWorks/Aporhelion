import {
  GreenNode,
  GREEN_FLAG_HAS_DOLLAR,
  GREEN_FLAG_HAS_NEWLINE,
  GREEN_FLAG_NON_CANONICAL_EXPORT,
  greenLeaf,
  greenNodeOwned,
} from '../Syntax/GreenNode'
import { buildGreenSumTree, SUM_TREE_THRESHOLD, type GreenSumNode } from '../Syntax/ChildSumTree'
import { isPlainDocument, literalLineTreeMask, rememberLiteralLineMask, rememberPlainDocument } from '../Syntax/PlainBlocks'
import type { RootParseCheckpoint } from './Parser'
import { parseNativeBBCode, type NativeBBCodeSyntax } from './NativeBBCodeSyntax'
import type { BBCodeDialect } from './BBCodeToGreenNode'
import { blockBoundaryKind, closesBlockBoundary, rememberBlockBoundaries } from './BlockBoundaries'
import { frameIndex, rememberDeferredFrame, rememberFrame, rememberFrameIndex, type FrameCheckpoint } from './FrameCheckpoints'
import { ParseCheckpoints, type CheckpointSlice } from '../Incremental/ParseCheckpoints'
import {
  compileLiteralResidentSyntax, compileNativeResidentSyntax, hasCompleteResidentRanges, MAX_RESIDENT_NODES,
  residentIdentityRuns, residentRangeReader, residentRowReader, restoreResidentIdentities,
  type ResidentIdentityRun, type ResidentSyntax,
} from '../Syntax/ResidentSyntax'

// Bump when the on-disk format or the parser's Green syntax changes. The BBCode
// source is always authoritative; these records are a regenerable cache.
export const BBCODE_PAGE_FORMAT = 11
const FANOUT = 64
const LINES_PER_MARK = 64
// Height, UTF-16 width, node and line counts, child/page range, absolute leaf
// start, visual boundary count, boundary/line mask, content block count,
// structural syntax flags, subtree GreenNode count, direct color count (0..3),
// and outline landmark count.
const STRIDE = 14
// The optional native section has its own revision. The older layouts still open.
export const MIN_PAGED_SOURCE = 8192

/** Metadata keyed by physical slot. Branch directory ranks are relative to the owning node. */
export type NativeFrameSlices = readonly CheckpointSlice<FrameCheckpoint>[]
export interface NativeBBCodePageMetadata {
  readonly texts: readonly string[]
  readonly textRows: Uint32Array
  /** Packed as 16 bits for the physical slot, 8 for the opener-relative start and 8 for the width. */
  readonly sourceTexts?: Uint32Array
  /** Sparse triples for source text spans that exceed the packed layout. */
  readonly wideSourceTexts?: Uint32Array
  readonly flagOverrides: Uint32Array
  readonly branches: readonly (readonly [slot: number, directory: Uint32Array])[]
  readonly frames: readonly (readonly [
    slot: number, tag: string, points?: readonly FrameCheckpoint[], slices?: NativeFrameSlices,
  ])[]
}

interface NativeHeaderBase {
  readonly plain: boolean
  readonly autoClosed: readonly (readonly string[] | null)[]
}

type NativeHeader = NativeHeaderBase & (
  | (NativeBBCodePageMetadata & { readonly format: 1 })
  | { readonly format: 2 | 3; readonly metadata: ReadonlyMap<string, NativeBBCodePageMetadata> }
)

export interface BBCodePages {
  readonly format: number
  readonly source: string
  readonly dialect: string
  readonly directory: Uint32Array
  readonly words: Uint32Array
  readonly checkpoints: Uint32Array
  readonly lineStarts: Uint32Array
  readonly residentSyntax?: ResidentSyntax
  readonly literalIdentities?: readonly ResidentIdentityRun[]
  readonly native?: NativeHeader
  /** Fill literal words on demand when the store has only hydrated some packs. */
  readonly ensureWords?: (from: number, to: number) => void
  readonly mixed?: {
    readonly pages: readonly string[]
    readonly nodeCount: number
    readonly plain: boolean
    readonly autoClosed: readonly (readonly string[] | null)[]
    readonly branches: readonly Uint32Array[]
    readonly rootPoints: readonly FrameCheckpoint[]
    readonly readRootPoints?: () => readonly FrameCheckpoint[] | undefined
    /** Resolves a page if a local store has only hydrated the visible packs. */
    readonly readPage?: (index: number) => string
  }
}

const pagedRoots = new WeakSet<GreenNode>()
const nativePageHeaders = new WeakMap<GreenNode, BBCodePages>()
const nativeSaveWork = new WeakMap<BBCodePages, { metadataRows: number; ranges: number; retainedMetadataPages: number }>()
type ResidentRange = ResidentSyntax['pages'][number]
const nativeOrigins = new WeakMap<ResidentRange['page'], NativeBBCodePageMetadata>()

function buildPageMetadata() {
  const texts: string[] = []
  const textIds = new Map<string, number>()
  const textRows: number[] = []
  const sourceTexts: number[] = []
  const wideSourceTexts: number[] = []
  const flagOverrides: number[] = []
  const branches: NativeBBCodePageMetadata['branches'][number][] = []
  const frames: NativeBBCodePageMetadata['frames'][number][] = []
  return {
    text(slot: number, value: string, opening?: string) {
      if (opening !== undefined && value.length >= 2) {
        const offset = opening.indexOf(value)
        if (offset !== -1) {
          if (slot <= 0xffff && offset <= 0xff && value.length <= 0xff) {
            sourceTexts.push((slot << 16) | (offset << 8) | value.length)
          } else {
            wideSourceTexts.push(slot, offset, value.length)
          }
          return
        }
      }
      let id = textIds.get(value)
      if (id === undefined) {
        id = texts.length
        textIds.set(value, id)
        texts.push(value)
      }
      textRows.push(slot, id)
    },
    flagOverrides, branches, frames,
    finish(): NativeBBCodePageMetadata {
      return { texts, textRows: Uint32Array.from(textRows), flagOverrides: Uint32Array.from(flagOverrides), branches, frames,
        ...(sourceTexts.length && { sourceTexts: Uint32Array.from(sourceTexts) }),
        ...(wideSourceTexts.length && { wideSourceTexts: Uint32Array.from(wideSourceTexts) }) }
    },
  }
}

/** Import the old revision-wide tables once. Subsequent saves forward immutable page payloads. */
export function nativeMetadataPages(pages: BBCodePages): ReadonlyMap<string, NativeBBCodePageMetadata> {
  const header = pages.native
  if (!header || !pages.residentSyntax) return new Map()
  if (header.format !== 1) return header.metadata
  const builders = new Map<ResidentRange['page'], ReturnType<typeof buildPageMetadata>>()
  const metadata = new Map<string, NativeBBCodePageMetadata>()
  let text = 0
  let flags = 0
  let branch = 0
  let frame = 0
  const { textRows, flagOverrides, branches, frames, texts } = header
  for (const { page, from, to, firstRow } of pages.residentSyntax.pages) {
    const known = nativeOrigins.get(page)
    if (known) metadata.set(page.id, known)
    let builder = builders.get(page)
    if (!known && !builder && !('literalWords' in page)) {
      builder = buildPageMetadata()
      builders.set(page, builder)
    }
    const end = firstRow + to - from
    while (true) {
      const textRow = textRows[text] ?? Infinity
      const flagRow = flagOverrides[flags] ?? Infinity
      const branchRow = branches[branch]?.[0] ?? Infinity
      const frameRow = frames[frame]?.[0] ?? Infinity
      const row = Math.min(textRow, flagRow, branchRow, frameRow)
      if (row >= end) break
      const slot = from + row - firstRow
      if (builder) {
        if (textRow === row) builder.text(slot, texts[textRows[text + 1]])
        if (flagRow === row) builder.flagOverrides.push(slot, flagOverrides[flags + 1])
        if (branchRow === row) builder.branches.push([slot, shiftDirectoryRows(branches[branch][1], -row)])
        if (frameRow === row) builder.frames.push([slot, frames[frame][1], frames[frame][2]])
      }
      if (textRow === row) text += 2
      if (flagRow === row) flags += 2
      if (branchRow === row) branch++
      if (frameRow === row) frame++
    }
  }
  for (const [page, builder] of builders) {
    const value = builder.finish()
    nativeOrigins.set(page, value)
    metadata.set(page.id, value)
  }
  return metadata
}
export function isPagedBBCode(root: GreenNode): boolean { return pagedRoots.has(root) }
export function bbCodeNativeSaveWork(pages: BBCodePages) { return nativeSaveWork.get(pages) }

/** Compile the tag-free grammar into widths and line markers, without tokens or AST objects. */
export function compileLiteralBBCodePages(
  source: string, dialect: string, options?: { residentSyntax?: boolean },
): BBCodePages | undefined {
  if (source.length < MIN_PAGED_SOURCE || source.length >= 0x3fffffff || source.includes('[')) return undefined
  const directory: number[] = []
  const words: number[] = []
  const checkpoints: number[] = []
  const lineStarts = [0]
  let line = 0
  let pageStart = 0
  let sourceStart = 0
  let width = 0
  let breaks = 0
  let nonCanonicalBreak = false
  const hasDollarAnywhere = source.includes('$')
  const pushPage = () => {
    const count = words.length - pageStart
    if (count === 0) return
    let flags = breaks > 0 ? GREEN_FLAG_HAS_NEWLINE : 0
    if (nonCanonicalBreak) flags |= GREEN_FLAG_NON_CANONICAL_EXPORT
    if (hasDollarAnywhere) {
      const dollarAt = source.indexOf('$', sourceStart)
      if (dollarAt !== -1 && dollarAt < sourceStart + width) flags |= GREEN_FLAG_HAS_DOLLAR
    }
    // Each paragraph (`count - breaks`) has 2 nodes (paragraph + text); each break has 1.
    const nodeCount = 2 * count - breaks
    directory.push(0, width, count, breaks, pageStart, count, sourceStart, 0, 0, count - breaks, flags, nodeCount, 0, 0)
    sourceStart += width
    pageStart = words.length
    width = 0
    breaks = 0
    nonCanonicalBreak = false
  }
  const push = (size: number, kind: number, canonical = true) => {
    words.push(size * 4 + kind)
    width += size
    if (kind !== 0) {
      breaks++
      if (!canonical) nonCanonicalBreak = true
    }
    if (words.length - pageStart === FANOUT) pushPage()
  }
  let at = 0
  let lastCheckpoint = 0
  let hardBreakEnd = 0
  const lfOnly = !source.includes('\r')
  let first = true
  while (at < source.length) {
    let newline: number
    if (lfOnly) {
      newline = source.indexOf('\n', at)
      if (newline < 0) newline = source.length
    } else {
      newline = at
      while (newline < source.length) {
        const unit = source.charCodeAt(newline)
        if (unit === 10 || unit === 13) break
        newline++
      }
    }
    if (newline > at) {
      if (hardBreakEnd - lastCheckpoint >= 2048) checkpoints.push(lastCheckpoint = hardBreakEnd)
      first = true
      push(newline - at, 0)
    }
    if (newline === source.length) break
    const carriageReturn = !lfOnly && source.charCodeAt(newline) === 13
    const size = carriageReturn && source.charCodeAt(newline + 1) === 10 ? 2 : 1
    at = newline + size
    if (++line % LINES_PER_MARK === 0) lineStarts.push(at)
    push(size, first ? 1 : 2, !carriageReturn)
    if (!first) hardBreakEnd = at
    first = false
  }
  if (!first && hardBreakEnd - lastCheckpoint >= 2048) checkpoints.push(hardBreakEnd)
  pushPage()
  const pages: BBCodePages = { format: BBCODE_PAGE_FORMAT, source, dialect, directory: buildDirectory(directory, false),
    words: Uint32Array.from(words), checkpoints: Uint32Array.from(checkpoints), lineStarts: Uint32Array.from(lineStarts) }
  const resident = options?.residentSyntax ? projectLiteralResidentSyntax(pages) : undefined
  return resident ? { ...pages, residentSyntax: resident } : pages
}

/** Eligible literal opens can read every compact word pack in one batch. */
export function canProjectLiteralResidentSyntax(pages: BBCodePages): boolean {
  const root = pages.directory.length - STRIDE
  if (pages.mixed || pages.words.length === 0 || root < 0 || root % STRIDE !== 0) return false
  const rows = pages.directory[root + 11]
  return rows > 0 && rows < MAX_RESIDENT_NODES
}

/** Requires fully populated literal words. Leaves borrow views of that same buffer. */
export function projectLiteralResidentSyntax(pages: BBCodePages): ResidentSyntax | undefined {
  if (!canProjectLiteralResidentSyntax(pages)) return
  const { words, directory } = pages
  const root = directory.length - STRIDE
  function* body() {
    for (let leaf = 0; leaf <= root && directory[leaf] === 0; leaf += STRIDE) {
      const from = directory[leaf + 4]
      yield {
        words: words.subarray(from, from + directory[leaf + 5]),
        start: directory[leaf + 6],
        rows: directory[leaf + 11],
      }
    }
  }
  const syntax = compileLiteralResidentSyntax(pages.source.length, directory[root + 11] + 1, directory[root + 10], body())
  return pages.literalIdentities ? restoreResidentIdentities(syntax, pages.literalIdentities) : syntax
}

function buildDirectory(directory: number[], mixed: boolean): Uint32Array {
  let start = 0
  let end = directory.length / STRIDE
  for (let height = 1; end - start > 1; height++) {
    for (let from = start; from < end; from += FANOUT) {
      const through = Math.min(end, from + FANOUT)
      let branchWidth = 0, count = 0, lines = 0
      let boundaries = 0
      let lastKind = 0
      let lineMask = 3
      let blockCount = 0
      let syntaxFlags = 0
      let nodeCount = 0
      let directColors = 0
      let landmarkCount = 0
      const firstKind = directory[from * STRIDE + 8] & 3
      for (let i = from * STRIDE; i < through * STRIDE; i += STRIDE) {
        branchWidth += directory[i + 1]
        if (lines >= 0) lines = directory[i + 3] < 0 ? -1 : lines + directory[i + 3]
        if (mixed) {
          const kinds = directory[i + 8]
          boundaries += directory[i + 7] + Number(lastKind !== 0 && closesBlockBoundary(lastKind, kinds & 3))
          lastKind = (kinds >> 2) & 3
          const mask = kinds >> 4
          lineMask &= (count & 1) ? (mask >> 1) | ((mask & 1) << 1) : mask
        }
        count += directory[i + 2]
        blockCount += directory[i + 9]
        syntaxFlags |= directory[i + 10]
        nodeCount += directory[i + 11]
        if (directColors < 3) directColors = Math.min(3, directColors + directory[i + 12])
        landmarkCount += directory[i + 13]
      }
      directory.push(height, branchWidth, count, lines, from, through - from, 0, boundaries,
        firstKind | lastKind << 2 | lineMask << 4, blockCount, syntaxFlags, nodeCount, directColors, landmarkCount)
    }
    start = end
    end = directory.length / STRIDE
  }
  return Uint32Array.from(directory)
}

/** Native disk layouts can store leaf summaries once and rebuild the routing levels. */
export const NATIVE_DIRECTORY_STRIDE = STRIDE

export function nativeDirectoryFromLeaves(leaves: number[], rootFlags: number): Uint32Array {
  const directory = buildDirectory(leaves, true)
  if (directory.length >= STRIDE) directory[directory.length - STRIDE + 10] = rootFlags
  return directory
}

type StoredFrame = [tag: string, points?: string]
type StoredGreen = [kind: string, text: string, leading: number, trailing: number, body: number | StoredGreen[], frame?: StoredFrame]

function sameStoredNode(arena: NativeBBCodeSyntax, a: number, b: number): boolean {
  if (a === b) return true
  const count = arena.childCounts[a]
  if (
    arena.kindIds[a] !== arena.kindIds[b] ||
    arena.widths[a] !== arena.widths[b] ||
    arena.leading[a] !== arena.leading[b] ||
    arena.trailing[a] !== arena.trailing[b] ||
    arena.texts[a] !== arena.texts[b] ||
    count !== arena.childCounts[b]
  ) {
    return false
  }
  const fa = arena.frames.get(a)
  const fb = arena.frames.get(b)
  if (fa !== fb) {
    if (!fa || !fb || fa.tag !== fb.tag || Boolean(fa.points) !== Boolean(fb.points)) return false
    if (fa.points && fb.points) return false
  }
  if (count >= SUM_TREE_THRESHOLD) return false
  for (let i = 0; i < count; i++) {
    if (!sameStoredNode(arena, arena.children[arena.firstChild[a] + i], arena.children[arena.firstChild[b] + i])) return false
  }
  return true
}

function sameStoredSlice(arena: NativeBBCodeSyntax, a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameStoredNode(arena, a[i], b[i])) return false
  }
  return true
}

function isPlainNativeDocument(arena: NativeBBCodeSyntax, root: number): boolean {
  const { firstChild, childCounts, children, texts } = arena
  for (let i = firstChild[root]; i < firstChild[root] + childCounts[root]; i++) {
    const block = children[i]
    const kind = arena.kind(block)
    if (kind === 'spacing' || kind === 'empty_line') continue
    if (kind !== 'paragraph') return false
    for (let j = firstChild[block]; j < firstChild[block] + childCounts[block]; j++) {
      const child = children[j]
      const inline = arena.kind(child)
      if (inline !== 'spacing' && (inline !== 'text' || texts[child].includes('['))) return false
    }
  }
  return true
}

function readsSourceText(kind: string): boolean {
  return kind === 'text' || kind === 'discarded_tag' || kind === 'discarded_box_close'
}

/** Compile a local sidecar with the same parser configuration used by the editor. */
export function compileBBCodePages(
  source: string, dialect: BBCodeDialect, options?: { residentSyntax?: boolean; preferNative?: boolean; liveSyntax?: ResidentSyntax },
): BBCodePages | undefined {
  if (source.length >= 0x3fffffff || (source.length < MIN_PAGED_SOURCE && !options?.preferNative)) return undefined
  const literal = compileLiteralBBCodePages(source, dialect, options?.preferNative ? { residentSyntax: true } : options)
  if (literal) {
    const syntax = literal.residentSyntax
    if (!syntax || !options?.preferNative) return literal
    const live = options.liveSyntax
    const identities = live && live.sourceWidth === syntax.sourceWidth && live.rowCount === syntax.rowCount &&
      hasCompleteResidentRanges(live) ? live : syntax
    return { ...literal, literalIdentities: residentIdentityRuns(identities) }
  }
  const checkpoints: RootParseCheckpoint[] = []
  const { arena, root } = parseNativeBBCode(source, {
    dialect,
    frameCheckpoints: true,
    parseStateOut: { stackDepthAtEnd: 0, endAutoClosed: null, rootCheckpoints: checkpoints },
  })
  return encodeBBCodePages(source, dialect, arena, root, checkpoints, options)
}

/** Serialize a certified live revision. The grammar already ran when it was edited. */
export function encodeLiveBBCodePages(
  source: string, dialect: BBCodeDialect, green: GreenNode, syntax: ResidentSyntax,
  checkpoints: readonly RootParseCheckpoint[],
): BBCodePages | undefined {
  const cached = nativePageHeaders.get(green)
  if (cached?.source === source && cached.dialect === dialect && cached.residentSyntax === syntax) return cached
  if (green.width !== source.length || syntax.sourceWidth !== source.length ||
    green.nodeCount !== syntax.rowCount || green.nodeCount > MAX_RESIDENT_NODES || !hasCompleteResidentRanges(syntax)) return
  const literal = compileLiteralBBCodePages(source, dialect, { residentSyntax: true })
  if (literal?.residentSyntax?.rowCount === syntax.rowCount) return {
    ...literal, literalIdentities: residentIdentityRuns(syntax),
  }
  if (green.childCount === 0) return
  let newRows = 0
  for (const range of syntax.pages) {
    if (!('literalWords' in range.page) && !nativeOrigins.has(range.page)) newRows += range.to - range.from
  }
  // An unusually wide replacement can still be compiled by the worker.
  if (newRows > 8192) return

  const metadata = new Map<string, NativeBBCodePageMetadata>()
  const changed = new Map<ResidentRange['page'], ReturnType<typeof buildPageMetadata>>()
  const read = residentRowReader(syntax)
  for (const { page, from, to, firstRow } of syntax.pages) {
    if ('literalWords' in page) continue
    const known = nativeOrigins.get(page)
    if (known) {
      metadata.set(page.id, known)
      continue
    }
    const builder = changed.get(page) ?? buildPageMetadata()
    changed.set(page, builder)
    const last = firstRow + to - from
    const complete = visitGreenRows(green, firstRow, last, (node, row) => {
      const entry = read(row)
      if (!entry || entry.kind !== node.kind || entry.width !== node.width || entry.size !== node.nodeCount) return false
      const slot = from + row - firstRow
      const value = readsSourceText(node.kind) ? source.slice(entry.start, entry.start + entry.width) : ''
      if (node.text !== value) builder.text(slot, node.text,
        node.text.length >= 2 && entry.leading ? source.slice(entry.start, entry.start + entry.leading) : undefined)
      if (entry.flags !== node.syntaxFlags) builder.flagOverrides.push(slot, node.syntaxFlags)
      if (row !== 0 && node.childCount >= SUM_TREE_THRESHOLD) builder.branches.push([slot, liveDirectory(node, 1)])
      const frame = frameIndex(node)
      if (frame) {
        builder.frames.push([slot, frame.tag, undefined, frame.points?.slices])
      }
      return true
    })
    if (!complete) return
  }
  for (const [page, builder] of changed) {
    const value = builder.finish()
    nativeOrigins.set(page, value)
    metadata.set(page.id, value)
  }
  const pages: BBCodePages = {
    format: BBCODE_PAGE_FORMAT, source, dialect, directory: liveDirectory(green, 1), words: new Uint32Array(),
    checkpoints: Uint32Array.from(checkpoints, mark => mark.offset), lineStarts: new Uint32Array(), residentSyntax: syntax,
    native: { format: 3, plain: isPlainDocument(green), autoClosed: checkpoints.map(mark => mark.autoClosed), metadata },
  }
  nativeSaveWork.set(pages, { metadataRows: newRows, ranges: syntax.pages.length, retainedMetadataPages: metadata.size - changed.size })
  nativePageHeaders.set(green, pages)
  return pages
}

/** Visit a changed preorder span once, skipping retained subtrees by their summaries. */
function visitGreenRows(root: GreenNode, from: number, to: number, write: (node: GreenNode, row: number) => boolean): boolean {
  function visitList(children: readonly GreenNode[], row: number): boolean {
    for (const node of children) {
      if (row >= to) break
      if (!visitNode(node, row)) return false
      row += node.nodeCount
    }
    return true
  }
  function visitSum(tree: GreenSumNode, row: number): boolean {
    if (row >= to || row + tree.nodeCount <= from) return true
    if ('children' in tree) {
      for (const child of tree.children) {
        if (row >= to) break
        if (!visitSum(child, row)) return false
        row += child.nodeCount
      }
      return true
    }
    if (!tree.indexed) return visitList(tree.items, row)
    const indexed = tree.indexed
    for (let i = 0; i < tree.count; i++) {
      const start = row + indexed.rowOffsetAt(i)
      if (start >= to) break
      if (row + indexed.rowOffsetAt(i + 1) > from && !visitNode(indexed.at(i), start)) return false
    }
    return true
  }
  function visitNode(node: GreenNode, row: number): boolean {
    if (row >= to || row + node.nodeCount <= from) return true
    if (row >= from && !write(node, row)) return false
    if (node.nodeCount === 1 || row + 1 >= to) return true
    return node.sumTree ? visitSum(node.sumTree, row + 1) : visitList(node.children, row + 1)
  }
  return visitNode(root, 0)
}

function shiftDirectoryRows(directory: Uint32Array, delta: number): Uint32Array {
  if (delta === 0) return directory
  const shifted = directory.slice()
  for (let at = 0; at < shifted.length && shifted[at] === 0; at += STRIDE) shifted[at + 4] += delta
  return shifted
}

function liveDirectory(node: GreenNode, firstRow: number): Uint32Array {
  const directory: number[] = []
  let sourceStart = 0
  const addLeaves = (tree: GreenSumNode): void => {
    if ('children' in tree) {
      for (const child of tree.children) addLeaves(child)
      return
    }
    // Literal word directories predate the boundary summaries used by tagged pages.
    const leaf = tree.firstBoundary === 0 ? buildGreenSumTree(tree.items) : tree
    const { width, count, lineBreaks, boundaries, firstBoundary, lastBoundary,
      blockCount, syntaxFlags, nodeCount, directColors, landmarkCount } = leaf
    directory.push(0, width, count, lineBreaks, firstRow, count, sourceStart, boundaries,
      firstBoundary | lastBoundary << 2 | literalLineTreeMask(leaf) << 4, blockCount, syntaxFlags,
      nodeCount, directColors, landmarkCount)
    sourceStart += width
    firstRow += nodeCount
  }
  addLeaves(node.sumTree ?? buildGreenSumTree(node.children))
  return buildDirectory(directory, true)
}

function encodeBBCodePages(
  source: string, dialect: BBCodeDialect, arena: NativeBBCodeSyntax, root: number,
  checkpoints: readonly RootParseCheckpoint[],
  options?: { residentSyntax?: boolean; preferNative?: boolean; liveSyntax?: ResidentSyntax },
): BBCodePages | undefined {
  if (arena.kind(root) !== 'document' || arena.widths[root] !== source.length || !arena.childCounts[root]) return undefined
  const records: string[] = []
  const recordIndices = new Map<string, number>()
  const pageSamplesByKey = new Map<number, Array<{ children: readonly number[]; page: number }>>()
  const branches: Uint32Array[] = []
  const store = (node: number): StoredGreen => {
    const first = arena.firstChild[node]
    const count = arena.childCounts[node]
    let body: number | StoredGreen[]
    if (count === 0) body = arena.innerWidth(node)
    else if (count < SUM_TREE_THRESHOLD) {
      body = new Array<StoredGreen>(count)
      for (let i = 0; i < count; i++) body[i] = store(arena.children[first + i])
    } else body = -branches.push(pack(node))
    const frame = arena.frames.get(node)
    const stored: StoredGreen = [arena.kind(node), arena.texts[node], arena.leading[node], arena.trailing[node], body]
    if (frame) stored.push(frame.points ? [frame.tag, JSON.stringify(frame.points)] : [frame.tag])
    return stored
  }

  const pack = (node: number, firstChildRow?: number): Uint32Array => {
    const directory: number[] = []
    let sourceStart = 0
    let prevChildren: readonly number[] | null = null
    let prevPage = -1

    const emitSlice = (children: readonly number[]): void => {
      let width = 0
      let breaks = 0
      let boundaries = 0
      let lastKind = 0
      let blockCount = 0
      let syntaxFlags = 0
      let nodeCount = 0
      let directColors = 0
      let landmarkCount = 0
      let lineMask = 3
      const firstKind = blockBoundaryKind(arena.kind(children[0]))
      for (let i = 0; i < children.length; i++) {
        const child = children[i]
        const childKind = arena.kind(child)
        const kind = blockBoundaryKind(childKind)
        if (lastKind !== 0 && closesBlockBoundary(lastKind, kind)) boundaries++
        lastKind = kind
        width += arena.widths[child]
        blockCount += arena.blocks[child]
        nodeCount += arena.sizes[child]
        landmarkCount += arena.landmarks[child]
        if (childKind === 'color' && directColors < 3) directColors++
        syntaxFlags |= arena.flags[child]
        if (lineMask) {
          const value = arena.texts[child]
          if (childKind === 'text' && value.length > 0 && !value.includes('[')) lineMask &= 1 << (i & 1)
          else if (childKind === 'spacing') lineMask &= 2 >> (i & 1)
          else lineMask = 0
        }
        if (breaks < 0) continue
        if (childKind === 'spacing' || childKind === 'empty_line') breaks++
        else if (childKind !== 'paragraph' && childKind !== 'text') breaks = -1
      }

      let page = -1
      if (firstChildRow !== undefined) {
        page = firstChildRow
        firstChildRow += nodeCount
      } else if (prevChildren !== null && sameStoredSlice(arena, prevChildren, children)) {
        page = prevPage
      } else {
        const key = (width * 65599 + children.length * 131 + blockCount) | 0
        const bucket = pageSamplesByKey.get(key)
        if (bucket !== undefined) {
          for (let i = 0; i < bucket.length; i++) {
            if (sameStoredSlice(arena, bucket[i].children, children)) {
              page = bucket[i].page
              break
            }
          }
        }
        if (page === -1) {
          const record = JSON.stringify(children.map(store))
          const existing = recordIndices.get(record)
          if (existing !== undefined) {
            page = existing
          } else {
            page = records.length
            records.push(record)
            recordIndices.set(record, page)
          }
          if (bucket !== undefined) {
            if (bucket.length < 4) bucket.push({ children, page })
          } else {
            pageSamplesByKey.set(key, [{ children, page }])
          }
        }
      }
      prevChildren = children
      prevPage = page

      directory.push(0, width, children.length, breaks, page, children.length, sourceStart,
        boundaries, firstKind | lastKind << 2 | lineMask << 4, blockCount, syntaxFlags, nodeCount, directColors, landmarkCount)
      sourceStart += width
    }

    const end = arena.firstChild[node] + arena.childCounts[node]
    for (let at = arena.firstChild[node]; at < end; at += FANOUT) {
      emitSlice(arena.children.slice(at, Math.min(at + FANOUT, end)))
    }
    const dir = buildDirectory(directory, true)
    if (firstChildRow === undefined && dir.length >= STRIDE) {
      dir[dir.length - STRIDE + 10] |= arena.flags[node]
    }
    return dir
  }
  if (options?.preferNative && arena.sizes[root] <= MAX_RESIDENT_NODES) {
    let live = options.liveSyntax
    if (live?.rowCount !== arena.sizes[root] || live.sourceWidth !== source.length || !hasCompleteResidentRanges(live)) live = undefined

    function encode(syntax: ResidentSyntax, verify: boolean): Map<string, NativeBBCodePageMetadata> | undefined {
      const rangeAt = residentRangeReader(syntax)
      const read = verify ? residentRowReader(syntax) : undefined
      const builders = new Map<ResidentRange['page'], ReturnType<typeof buildPageMetadata>>()
      function visit(node: number, row: number, start: number, parent?: number): boolean {
        const kind = arena.kind(node)
        const { widths, texts, leading, trailing, sizes, flags, firstChild, childCounts, children } = arena
        const range = rangeAt(row)
        if (!range) return false
        const entry = read?.(row)
        if (verify && (!entry || entry.kind !== kind || entry.start !== start || entry.width !== widths[node] ||
          entry.leading !== leading[node] || entry.trailing !== trailing[node] || entry.size !== sizes[node] ||
          entry.parent !== parent)) return false

        if (!('literalWords' in range.page)) {
          let builder = builders.get(range.page)
          if (!builder) {
            builder = buildPageMetadata()
            builders.set(range.page, builder)
          }
          const slot = range.from + row - range.firstRow
          const original = readsSourceText(kind) ? source.slice(start, start + widths[node]) : ''
          if (texts[node] !== original) builder.text(slot, texts[node],
            texts[node].length >= 2 && leading[node] ? source.slice(start, start + leading[node]) : undefined)
          if (entry?.flags !== undefined && entry.flags !== flags[node]) builder.flagOverrides.push(slot, flags[node])
          if (row !== 0 && childCounts[node] >= SUM_TREE_THRESHOLD) builder.branches.push([slot, pack(node, 1)])
          const frame = arena.frames.get(node)
          if (frame) builder.frames.push([slot, frame.tag, frame.points])
        }

        let childRow = row + 1
        let offset = start + leading[node]
        const end = firstChild[node] + childCounts[node]
        for (let i = firstChild[node]; i < end; i++) {
          const child = children[i]
          if (!visit(child, childRow, offset, row)) return false
          childRow += sizes[child]
          offset += widths[child]
        }
        return true
      }
      if (!visit(root, 0, 0)) return
      const metadata = new Map<string, NativeBBCodePageMetadata>()
      for (const [page, builder] of builders) {
        const value = builder.finish()
        nativeOrigins.set(page, value)
        metadata.set(page.id, value)
      }
      return metadata
    }

    let syntax = live ?? compileNativeResidentSyntax(arena, root)
    let metadata = encode(syntax, Boolean(live))
    if (!metadata && live) {
      syntax = compileNativeResidentSyntax(arena, root)
      metadata = encode(syntax, false)
    }
    if (!metadata) throw new Error('The parser emitted an incomplete native syntax index')
    return {
      format: BBCODE_PAGE_FORMAT, source, dialect, directory: pack(root, 1), words: new Uint32Array(),
      checkpoints: Uint32Array.from(checkpoints, mark => mark.offset), lineStarts: new Uint32Array(), residentSyntax: syntax,
      native: { format: 3, plain: isPlainNativeDocument(arena, root), metadata,
        autoClosed: checkpoints.map(mark => mark.autoClosed) },
    }
  }
  return {
    format: BBCODE_PAGE_FORMAT, source, dialect, directory: pack(root), words: new Uint32Array(),
    checkpoints: Uint32Array.from(checkpoints, mark => mark.offset),
    lineStarts: compileLineStarts(source),
    residentSyntax: options?.residentSyntax && arena.sizes[root] <= MAX_RESIDENT_NODES
      ? compileNativeResidentSyntax(arena, root)
      : undefined,
    mixed: { pages: records, branches, rootPoints: arena.frames.get(root)?.points ?? [], nodeCount: arena.childCounts[root],
      plain: isPlainNativeDocument(arena, root),
      autoClosed: checkpoints.map(mark => mark.autoClosed) },
  }
}

function compileLineStarts(source: string): Uint32Array {
  const starts = [0]
  let line = 0
  if (!source.includes('\r')) {
    let at = source.indexOf('\n', 0)
    while (at !== -1) {
      const next = at + 1
      if (++line % LINES_PER_MARK === 0) starts.push(next)
      at = source.indexOf('\n', next)
    }
    return Uint32Array.from(starts)
  }
  const newline = /\r\n|[\r\n]/g
  while (newline.test(source)) {
    if (++line % LINES_PER_MARK === 0) starts.push(newline.lastIndex)
  }
  return Uint32Array.from(starts)
}

function matchesRevision(pages: BBCodePages | undefined, source: string, dialect: string): pages is BBCodePages {
  return !!pages && pages.format === BBCODE_PAGE_FORMAT && pages.dialect === dialect && pages.source === source
}

/** A UTF-16 offset near the saved line, available from the manifest alone. */
export function bbCodeLineStartHint(pages: BBCodePages, line: number): number {
  if (!Number.isSafeInteger(line) || !pages.lineStarts.length) return 0
  const group = Math.min(Math.floor(Math.max(0, line) / LINES_PER_MARK), pages.lineStarts.length - 1)
  return pages.lineStarts[group]
}

/** Locate a saved cursor using sparse physical-line starts, including newlines within tags. */
const derivedLineStarts = new WeakMap<BBCodePages, Uint32Array>()

export function offsetInBBCodePages(
  pages: BBCodePages | undefined, source: string, dialect: string, line: number, column: number,
): number | undefined {
  if (!matchesRevision(pages, source, dialect) || !isUint32Array(pages.lineStarts) ||
    !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) return
  let starts = pages.lineStarts
  if (!starts.length) {
    if (pages.native?.format !== 2 && pages.native?.format !== 3) return
    starts = derivedLineStarts.get(pages) ?? compileLineStarts(source)
    derivedLineStarts.set(pages, starts)
  }
  line = Math.max(0, line)
  const group = Math.min(Math.floor(line / LINES_PER_MARK), starts.length - 1)
  let start = starts[group]
  const newline = /\r\n|[\r\n]/g
  newline.lastIndex = start
  for (let remaining = line - group * LINES_PER_MARK; remaining > 0 && newline.test(source); remaining--) {
    start = newline.lastIndex
  }
  const target = Math.min(source.length, start + Math.max(0, column))
  const lineBreak = source.slice(start, target).search(/[\r\n]/)
  return lineBreak === -1 ? target : start + lineBreak
}

function lowerBoundRow(length: number, at: (index: number) => number, row: number): number {
  let lo = 0
  let hi = length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (at(mid) < row) lo = mid + 1
    else hi = mid
  }
  return lo
}

function findIndexedRow(length: number, at: (index: number) => number, row: number): number {
  const index = lowerBoundRow(length, at, row)
  return index < length && at(index) === row ? index : -1
}

/** Only decode the directory spines and leaf pages the syntax consumer touches. */
export function openBBCodePages(pages: BBCodePages, source: string, dialect: string): GreenNode | undefined {
  if (!matchesRevision(pages, source, dialect) ||
    !isUint32Array(pages.directory) || !isUint32Array(pages.words) ||
    !isUint32Array(pages.checkpoints) || pages.directory.length % STRIDE !== 0 ||
    pages.directory.length < STRIDE) return undefined
  const { directory, words, mixed, native, residentSyntax } = pages
  if (mixed && (!Array.isArray(mixed.pages) || !Array.isArray(mixed.autoClosed) ||
    !Array.isArray(mixed.branches) || !Array.isArray(mixed.rootPoints) ||
    mixed.autoClosed.length !== pages.checkpoints.length)) return undefined
  const last = directory.length - STRIDE
  if (directory[last + 1] !== source.length || directory[last] > 6) return undefined
  let readNativeRow: ReturnType<typeof residentRowReader> | undefined
  if (native) {
    if (mixed || !residentSyntax || residentSyntax.sourceWidth !== source.length || !hasCompleteResidentRanges(residentSyntax) ||
      residentSyntax.rowCount !== directory[last + 11] + 1 || !Array.isArray(native.autoClosed) ||
      native.autoClosed.length !== pages.checkpoints.length) return undefined
    if (native.format === 1) {
      if (!Array.isArray(native.branches) || !Array.isArray(native.frames) || !Array.isArray(native.texts) ||
        !isUint32Array(native.textRows) || native.textRows.length % 2 ||
        !isUint32Array(native.flagOverrides) || native.flagOverrides.length % 2) return undefined
    } else if ((native.format !== 2 && native.format !== 3) || !(native.metadata instanceof Map) ||
      residentSyntax.pages.some(({ page }) => !('literalWords' in page) && !native.metadata.has(page.id))) return undefined
    readNativeRow = residentRowReader(residentSyntax)
    const root = readNativeRow(0)
    if (!root || root.kind !== 'document' || root.width !== source.length || root.size !== residentSyntax.rowCount) return undefined
  } else if (directory[last + 2] !== (mixed?.nodeCount ?? words.length)) return undefined
  if (!validDirectory(directory, words.length, mixed?.pages.length, native ? residentSyntax!.rowCount : undefined)) return undefined

  const read = (directory: Uint32Array, i: number, rowBase = 0): GreenSumNode => {
    const tree = readRow(directory, i, rowBase)
    if (!mixed && !native) return tree
    const row = i * STRIDE
    const kinds = directory[row + 8]
    rememberLiteralLineMask(tree, kinds >> 4)
    return rememberBlockBoundaries(tree, { first: kinds & 3, last: (kinds >> 2) & 3, boundaries: directory[row + 7] })
  }

  const load = ([kind, text, leading, trailing, body, frame]: StoredGreen): GreenNode => {
    let green: GreenNode
    if (Array.isArray(body)) green = new GreenNode(kind, text, body.map(load), leading, trailing)
    else if (body >= 0) green = new GreenNode(kind, text, [], leading, trailing, body)
    else {
      const branch = mixed!.branches[-body - 1]
      green = GreenNode.fromSumTree(kind, text, read(branch, branch.length / STRIDE - 1), leading, trailing, 0)
      pagedRoots.add(green)
    }
    if (frame?.[1] !== undefined) rememberDeferredFrame(green, frame[0], () => JSON.parse(frame[1]!))
    else if (frame) rememberFrame(green, frame[0])
    return green
  }

  const rangeAt = residentSyntax && residentRangeReader(residentSyntax)
  function metadataAt(row: number): { data: NativeBBCodePageMetadata; slot: number } | undefined {
    if (native?.format === 1) return { data: native, slot: row }
    const range = rangeAt?.(row)
    const data = range && native?.metadata.get(range.page.id)
    if (data && range) return { data, slot: range.from + row - range.firstRow }
  }

  function rememberNativeFrame(green: GreenNode, data: NativeBBCodePageMetadata, slot: number): void {
    const frame = data.frames[findIndexedRow(data.frames.length, i => data.frames[i][0], slot)]
    if (frame?.[3]) rememberFrameIndex(green, frame[1], ParseCheckpoints.fromSlices(frame[3], 0))
    else if (frame) rememberFrame(green, frame[1], frame[2])
  }

  function nativeFlags(data: NativeBBCodePageMetadata, slot: number, flags: number | undefined): number | undefined {
    const override = findIndexedRow(data.flagOverrides.length / 2, i => data.flagOverrides[i * 2], slot)
    return override === -1 ? flags : data.flagOverrides[override * 2 + 1]
  }

  function loadNative(row: number): GreenNode {
    const entry = readNativeRow!(row)
    if (!entry || !entry.kind || !entry.size || row + entry.size > residentSyntax!.rowCount) {
      throw new Error('Invalid native BBCode row')
    }
    const { kind, start, width, leading, trailing, size } = entry
    const metadata = metadataAt(row)
    let text = readsSourceText(kind) ? source.slice(start, start + width) : ''
    let flags = entry.flags
    let branch: Uint32Array | undefined
    if (metadata) {
      const { data, slot } = metadata
      const index = findIndexedRow(data.textRows.length / 2, i => data.textRows[i * 2], slot)
      if (index !== -1) text = data.texts[data.textRows[index * 2 + 1]]
      if (native?.format === 3) {
        const compact = data.sourceTexts
        const wide = data.wideSourceTexts
        const packed = compact ? findIndexedRow(compact.length, i => compact[i] >>> 16, slot) : -1
        const extended = packed < 0 && wide ? findIndexedRow(wide.length / 3, i => wide[i * 3], slot) * 3 : -1
        if (packed >= 0 || extended >= 0) {
          const offset = packed >= 0 ? (compact![packed] >>> 8) & 0xff : wide![extended + 1]
          const width = packed >= 0 ? compact![packed] & 0xff : wide![extended + 2]
          if (offset + width > leading) throw new Error('Invalid native BBCode text span')
          text = source.slice(start + offset, start + offset + width)
        }
      }
      flags = nativeFlags(data, slot, flags)
      branch = data.branches[findIndexedRow(data.branches.length, i => data.branches[i][0], slot)]?.[1]
    }
    let green: GreenNode
    if (branch) {
      const base = native?.format === 1 ? 0 : row
      green = GreenNode.fromSumTree(kind, text, read(branch, branch.length / STRIDE - 1, base), leading, trailing, flags)
      pagedRoots.add(green)
    } else {
      const children: GreenNode[] = []
      const end = row + size
      for (let i = row + 1; i < end;) {
        const child = loadNative(i)
        children.push(child)
        i += child.nodeCount
        if (i > end) throw new Error('Invalid native BBCode subtree')
      }
      green = greenNodeOwned(kind, text, children, leading, trailing, width - leading - trailing, flags)
    }
    if (metadata) rememberNativeFrame(green, metadata.data, metadata.slot)
    return green
  }

  const readRow = (directory: Uint32Array, i: number, rowBase: number): GreenSumNode => {
    const row = i * STRIDE
    const height = directory[row]
    const width = directory[row + 1]
    const count = directory[row + 2]
    const lineBreaks = directory[row + 3] | 0
    const from = directory[row + 4]
    const size = directory[row + 5]
    const boundaries = directory[row + 7]
    const kinds = directory[row + 8]
    const firstBoundary = kinds & 3
    const lastBoundary = (kinds >>> 2) & 3
    const blockCount = directory[row + 9]
    const syntaxFlags = directory[row + 10]
    const nodeCount = directory[row + 11]
    const directColors = directory[row + 12]
    const landmarkCount = directory[row + 13]
    if (height === 0) {
      const summary = {
        count, width, lineBreaks, blockCount, nodeCount, landmarkCount, directColors, syntaxFlags,
        firstBoundary, lastBoundary, boundaries,
      }
      if (native) {
        let offsets: Uint32Array | undefined
        let slots: GreenNode[] | undefined
        function offsetsForLeaf(): Uint32Array {
          if (offsets) return offsets
          const table = new Uint32Array((size + 1) * 2)
          let childRow = from + rowBase
          let childOffset = 0
          for (let j = 0; j < size; j++) {
            const child = readNativeRow!(childRow)
            if (!child?.size) throw new Error('Invalid native BBCode child')
            table[j * 2] = childRow - from - rowBase
            table[j * 2 + 1] = childOffset
            childRow += child.size
            childOffset += child.width
          }
          table[size * 2] = childRow - from - rowBase
          table[size * 2 + 1] = childOffset
          return offsets = table
        }
        const indexed = {
          at(index: number): GreenNode {
            slots ??= new Array<GreenNode>(size)
            return slots[index] ??= loadNative(from + rowBase + offsetsForLeaf()[index * 2])
          },
          offsetAt: (index: number) => offsetsForLeaf()[index * 2 + 1],
          rowOffsetAt: (index: number) => offsetsForLeaf()[index * 2],
        }
        let full: GreenNode[] | undefined
        return { height, ...summary, indexed, get items() {
          if (full) return full
          for (let j = 0; j < size; j++) indexed.at(j)
          return full = slots ?? []
        } }
      }
      let items: GreenNode[] | undefined
      return {
        height, ...summary,
        get items() {
          if (items) return items
          if (mixed) return items = (JSON.parse(mixed.pages[from] ?? mixed.readPage!(from)) as StoredGreen[]).map(load)
          pages.ensureWords?.(from, from + size)
          items = new Array<GreenNode>(size)
          let offset = directory[row + 6]
          for (let j = 0; j < size; j++) {
            const word = words[from + j]
            const size = word >>> 2
            const kind = word & 3
            items[j] = kind === 0
              ? new GreenNode('paragraph', '', [greenLeaf('text', source.slice(offset, offset + size), size)])
              : greenLeaf(kind === 1 ? 'spacing' : 'empty_line', '', size)
            offset += size
          }
          return items
        },
      }
    }
    let children: GreenSumNode[] | undefined
    return {
      height, width, count, lineBreaks, blockCount, nodeCount, landmarkCount, directColors, syntaxFlags,
      firstBoundary, lastBoundary, boundaries,
      get children() {
        return children ??= Array.from({ length: size }, (_, j) => read(directory, from + j, rowBase))
      },
    }
  }
  const rootMetadata = metadataAt(0)
  const rootFlags = readNativeRow?.(0)?.flags
  const flags = rootMetadata ? nativeFlags(rootMetadata.data, rootMetadata.slot, rootFlags) : rootFlags
  const root = GreenNode.fromSumTree('document', '', read(directory, last / STRIDE), 0, 0, flags)
  rememberPlainDocument(root, native?.plain ?? mixed?.plain ?? true)
  if (rootMetadata) rememberNativeFrame(root, rootMetadata.data, rootMetadata.slot)
  else if (mixed?.readRootPoints) rememberDeferredFrame(root, '', mixed.readRootPoints)
  else if (mixed) rememberFrame(root, '', mixed.rootPoints)
  pagedRoots.add(root)
  if (native) {
    nativePageHeaders.set(root, pages)
    const metadata = nativeMetadataPages(pages)
    for (const { page } of residentSyntax!.pages) {
      const origin = metadata.get(page.id)
      if (origin) nativeOrigins.set(page, origin)
    }
  }
  return root
}

/** Locate the records around the caret, following a nested directory when its parent page arrives. */
export function bbCodePayloadsNear(
  pages: BBCodePages, offset: number,
): { records: Set<number>; words: { from: number; to: number }[] } {
  const result = { records: new Set<number>(), words: [] as { from: number; to: number }[] }
  if (pages.native) return result
  const width = ([, , leading, trailing, body]: StoredGreen): number => {
    if (Array.isArray(body)) return leading + trailing + body.reduce((sum, child) => sum + width(child), 0)
    if (body >= 0) return leading + trailing + body
    const directory = pages.mixed!.branches[-body - 1]
    return leading + trailing + directory[directory.length - STRIDE + 1]
  }
  const lookInside = (nodes: StoredGreen[], local: number) => {
    for (const node of nodes) {
      const size = width(node)
      if (local >= size) { local -= size; continue }
      const [, , leading, trailing, body] = node
      if (local < leading || local >= size - trailing) return
      if (Array.isArray(body)) lookInside(body, local - leading)
      else if (body < 0) find(pages.mixed!.branches[-body - 1], local - leading)
      return
    }
  }
  const find = (directory: Uint32Array, local: number) => {
    let row = directory.length - STRIDE
    while (directory[row] > 0) {
      let child = directory[row + 4] * STRIDE
      const last = child + (directory[row + 5] - 1) * STRIDE
      if (child >= row || last >= row) return
      for (; child < last && local >= directory[child + 1]; child += STRIDE) local -= directory[child + 1]
      row = child
    }
    const include = (at: number) => {
      const from = directory[at + 4]
      if (pages.mixed) result.records.add(from)
      else result.words.push({ from, to: from + directory[at + 5] })
    }
    for (let at = Math.max(0, row - STRIDE * 3); at <= row + STRIDE * 3 && at < directory.length; at += STRIDE) {
      if (directory[at] !== 0) break
      include(at)
    }
    let tail = directory.length - STRIDE
    while (directory[tail] > 0) {
      const next = (directory[tail + 4] + directory[tail + 5] - 1) * STRIDE
      if (next < 0 || next >= tail) return
      tail = next
    }
    include(tail)
    const record = pages.mixed?.pages[directory[row + 4]]
    if (record) lookInside(JSON.parse(record) as StoredGreen[], local)
  }
  const directory = pages.directory
  const root = directory.length - STRIDE
  if (pages.format === BBCODE_PAGE_FORMAT && root >= 0) {
    find(directory, Math.max(0, Math.min(offset, directory[root + 1] - 1)))
  }
  return result
}

function isUint32Array(value: unknown): value is Uint32Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint32Array]'
}

function validDirectory(directory: Uint32Array, wordCount: number, pageCount: number | undefined, rowCount?: number): boolean {
  for (let row = 0; row < directory.length; row += STRIDE) {
    const height = directory[row]
    const count = directory[row + 2]
    const from = directory[row + 4]
    const size = directory[row + 5]
    if (size === 0 || size > FANOUT || count === 0) return false
    if (height === 0) {
      if (size !== count) return false
      if (rowCount !== undefined) {
        const rows = directory[row + 11]
        if (from === 0 || rows < size || from + rows > rowCount) return false
      } else if (pageCount === undefined ? from + size > wordCount : from >= pageCount) return false
    } else {
      const end = (from + size - 1) * STRIDE
      if (end >= row) return false
      const childHeight = height - 1
      let childrenWidth = 0
      let childrenCount = 0
      for (let child = from * STRIDE; child <= end; child += STRIDE) {
        if (directory[child] !== childHeight) return false
        childrenWidth += directory[child + 1]
        childrenCount += directory[child + 2]
      }
      if (childrenWidth !== directory[row + 1] || childrenCount !== count) return false
    }
  }
  return true
}

export function pageCheckpoints(pages: BBCodePages): RootParseCheckpoint[] {
  const autoClosed = pages.native?.autoClosed ?? pages.mixed?.autoClosed
  return Array.from(pages.checkpoints, (offset, i) => ({ offset, autoClosed: autoClosed?.[i] ?? null }))
}
