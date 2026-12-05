import { getExactGreenSplice, type BlockSplice } from '../Incremental/BlockSplice'
import type { GreenSumNode, SharedChildRange } from './ChildSumTree'
import type { GreenNode } from './GreenNode'
import { isCountedBlockKind } from './blockKinds'
import { isRedTreeMutated, type RedNode } from './RedNode'

interface ReadonlyColumn {
  readonly length: number
  readonly [slot: number]: number
}

interface ColumnPage {
  readonly id: string
  readonly occurrenceKey?: string
  readonly startDeltas: ReadonlyColumn
  readonly widths: ReadonlyColumn
  readonly leadingWidths: ReadonlyColumn
  readonly trailingWidths: ReadonlyColumn
  readonly subtreeSizes: ReadonlyColumn
  readonly parentDistances: ReadonlyColumn
  readonly kinds: ReadonlyColumn
  readonly flags: ReadonlyColumn
  readonly blockSlots: ReadonlyColumn
  readonly externalParentSlots?: readonly number[]
}

interface LiteralPage {
  readonly id: string
  readonly occurrenceKey?: string
  /** One word per top-level child. The low bits select paragraph, spacing or empty line. */
  readonly literalWords: Uint32Array
}

type SyntaxPage = ColumnPage | LiteralPage

/** A revision can keep part of a page without copying its column buffers. */
interface PageRange {
  readonly page: SyntaxPage
  readonly from: number
  readonly to: number
  readonly start: number
  readonly firstRow: number
  /** Preserved occurrence when a one-row header has to be re-encoded. */
  readonly identity?: string
  /** An identity run can outlive the physical packing of the literal words. */
  readonly occurrenceKey?: string
  readonly occurrenceFrom?: number
  /** Raw and rebased parent slots, relative to the page's slot zero. */
  readonly parentSlots?: readonly (readonly [raw: number, rebased: number])[]
}

export interface ResidentSyntax {
  readonly format: number
  readonly sourceWidth: number
  readonly rowCount: number
  readonly pageSize: number
  readonly kinds: readonly string[]
  readonly pages: readonly PageRange[]
}

export type ResidentIdentityRun = readonly [rows: number, key: string, first: number]
export interface ResidentMove {
  readonly syntax: ResidentSyntax
  readonly row: number
  readonly size: number
  readonly start: number
  readonly end: number
}

const NO_PARENT = 0xffffffff
const DOCUMENT_PARENT = 0
const FORMAT = 3
// Old readers can still open the legacy word stream or compiled Green pages.
// They ignore a resident table containing the newer page layout.
const LITERAL_FORMAT = 4
const REBASED_PARENT_FORMAT = 5
const PAGE_SIZE = 256
const BYTES_PER_ROW = 8 * Uint32Array.BYTES_PER_ELEMENT
const NO_EXTERNAL_PARENTS: readonly number[] = []
// Include a worker/session namespace so separately encoded pages can't
// overwrite one another when their revisions meet in the durable cache.
const pageNamespace = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
let pageSequence = 0
// Bound the additional resident data per selected document.
export const MAX_RESIDENT_NODES = 256 * 1024
const residentRoots = new WeakMap<RedNode, ResidentSyntax | (() => ResidentSyntax)>()
interface ResidentRangeCopy {
  readonly from: number
  readonly previousFrom: number
  readonly length: number
}
const rangeCopies = new WeakMap<ResidentSyntax, {
  readonly previous: WeakRef<ResidentSyntax>
  readonly copies: readonly ResidentRangeCopy[]
}>()

/** Whole ranges whose geometry moved by one uniform displacement during a splice. */
export function residentRangeCopies(syntax: ResidentSyntax) {
  return rangeCopies.get(syntax)
}
const fragmentRows = new WeakMap<GreenNode, { syntax: ClosedSyntax; row: number }>()

/** Keep the parser's rows until the certified replacement has been published. */
export function rememberNativeFragmentRow(node: GreenNode, syntax: ClosedSyntax, row: number): void {
  fragmentRows.set(node, { syntax, row })
}

function supportedFormat(format: number): boolean {
  return format === FORMAT || format === LITERAL_FORMAT || format === REBASED_PARENT_FORMAT
}

/** Validate the directory of a complete snapshot without reading every node. */
export function hasCompleteResidentRanges(syntax: ResidentSyntax): boolean {
  if (!supportedFormat(syntax.format) || !Array.isArray(syntax.pages) || !Array.isArray(syntax.kinds) ||
    !Number.isSafeInteger(syntax.pageSize) || syntax.pageSize < 1) return false
  let row = 0
  let start = 0
  for (const range of syntax.pages as readonly PageRange[]) {
    if (!range?.page || typeof range.page !== 'object') return false
    const { page, from, to } = range
    const slots = 'literalWords' in page ? page.literalWords?.length * 2 : page.widths?.length
    if (!Number.isInteger(slots) || range.firstRow !== row ||
      !Number.isInteger(range.start) || range.start < start || range.start > syntax.sourceWidth ||
      !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > slots) return false
    row += to - from
    start = range.start
  }
  return row > 0 && row === syntax.rowCount
}

export function residentSyntaxBytes(syntax: ResidentSyntax): number {
  const pages = new Set(syntax.pages.map(range => range.page))
  let bytes = 0
  for (const range of syntax.pages) {
    bytes += (4 + 2 * (range.parentSlots?.length ?? 0)) * Uint32Array.BYTES_PER_ELEMENT + (range.identity?.length ?? 0) * 2
  }
  for (const page of pages) {
    bytes += page.id.length * 2
    bytes += (page.occurrenceKey?.length ?? 0) * 2
    bytes += 'literalWords' in page
      ? page.literalWords.byteLength
      : page.widths.length * BYTES_PER_ROW +
        (page.blockSlots.length + (page.externalParentSlots?.length ?? 0)) * Uint32Array.BYTES_PER_ELEMENT
  }
  return bytes + syntax.kinds.reduce((size, kind) => size + kind.length * 2, 0)
}

export function rememberResidentSyntax(root: RedNode, syntax: ResidentSyntax): void {
  if (
    supportedFormat(syntax.format) &&
    syntax.sourceWidth === root.green.width && syntax.rowCount === root.green.nodeCount &&
    Number.isSafeInteger(syntax.pageSize) && syntax.pageSize > 0 &&
    Array.isArray(syntax.pages) && syntax.pages.length > 0 && syntax.pages[0].firstRow === 0 &&
    Array.isArray(syntax.kinds)
  ) residentRoots.set(root, syntax)
}

export function residentSyntaxFor(root: RedNode): ResidentSyntax | undefined {
  const entry = residentRoots.get(root)
  if (!entry || isRedTreeMutated(root)) return
  if (typeof entry !== 'function') return entry
  const syntax = entry()
  rememberResidentSyntax(root, syntax)
  return syntax
}

/** Use an existing table without constructing a deferred compatibility index. */
export function residentSyntaxIfReady(root: RedNode): ResidentSyntax | undefined {
  const entry = residentRoots.get(root)
  return typeof entry !== 'function' && !isRedTreeMutated(root) ? entry : undefined
}

/** Compatibility previews can defer the row index until the first actual query. */
export function deferResidentSyntax(root: RedNode): void {
  if (residentRoots.has(root)) return
  const green = root.green
  residentRoots.set(root, () => compileResidentSyntax(green))
}

type WriteRow = (
  offset: number, width: number, leading: number, trailing: number, size: number, parent: number | undefined,
  kind: number, flags: number,
) => number

function newPageIdentity(): { id: string; occurrenceKey: string } {
  const index = pageSequence++
  return { id: `${pageNamespace}-${index}`, occurrenceKey: `${pageNamespace}:occ:${index}` }
}

function writePages(
  rowCount: number, pageSize: number, kinds: readonly string[], firstRow: number,
  produce: (append: WriteRow) => void,
): PageRange[] {
  const ranges: PageRange[] = []
  let nextRow = firstRow
  let pageStart = 0
  let pageRow = firstRow
  let columns: Uint32Array[] = []
  let blocks: number[] = []
  let external: Set<number> | undefined

  function finishPage(): void {
    if (columns.length === 0) return
    const [startDeltas, widths, leadingWidths, trailingWidths, subtreeSizes, parentDistances, kinds, flags] = columns
    const page = { ...newPageIdentity(), startDeltas, widths, leadingWidths, trailingWidths, subtreeSizes, parentDistances,
      kinds, flags, blockSlots: Uint32Array.from(blocks), externalParentSlots: external ? [...external] : NO_EXTERNAL_PARENTS }
    ranges.push({ page, from: 0, to: widths.length, start: pageStart, firstRow: pageRow })
  }

  const append: WriteRow = (offset, width, leading, trailing, size, parent, kind, flags) => {
    const row = nextRow++
    if ((row - firstRow) % pageSize === 0) {
      finishPage()
      const size = Math.min(pageSize, firstRow + rowCount - row)
      const buffer = new ArrayBuffer(size * BYTES_PER_ROW)
      columns = Array.from({ length: 8 }, (_, index) =>
        new Uint32Array(buffer, index * size * Uint32Array.BYTES_PER_ELEMENT, size))
      blocks = []
      external = undefined
      pageStart = offset
      pageRow = row
    }

    const slot = row - pageRow
    columns[0][slot] = offset - pageStart
    columns[1][slot] = width
    columns[2][slot] = leading
    columns[3][slot] = trailing
    columns[4][slot] = size
    columns[5][slot] = parent === undefined ? DOCUMENT_PARENT : parent === NO_PARENT ? NO_PARENT : row - parent
    if (parent !== undefined && parent < pageRow) (external ??= new Set()).add(parent - pageRow)
    columns[6][slot] = kind
    columns[7][slot] = flags
    if (isCountedBlockKind(kinds[kind])) blocks.push(slot)
    return row
  }

  produce(append)
  finishPage()
  return ranges
}

function encodePages(
  children: readonly GreenNode[], rowCount: number, pageSize: number, kinds: string[],
  start: number, firstRow: number, header?: GreenNode, outerParent?: number,
): PageRange[] {
  const kindIds = new Map(kinds.map((kind, id) => [kind, id]))
  return writePages(rowCount, pageSize, kinds, firstRow, write => {
    function kindId(name: string): number {
      let kind = kindIds.get(name)
      if (kind === undefined) {
        kind = kinds.length
        kinds.push(name)
        kindIds.set(name, kind)
      }
      return kind
    }
    function append(node: GreenNode, offset: number, parent?: number, headerOnly = false): void {
      const fragment = !headerOnly && fragmentRows.get(node)
      if (fragment) {
        appendNativeSubtree(fragment.syntax, fragment.row, offset, parent, write,
          id => kindId(fragment.syntax.kinds[id]))
        fragmentRows.delete(node)
        return
      }
      const kind = kindId(node.kind)
      const current = write(offset, node.width, node.leadingWidth, node.trailingWidth, node.nodeCount, parent, kind, node.syntaxFlags)
      if (headerOnly) return
      let childStart = offset + node.leadingWidth
      for (const child of node.children) {
        append(child, childStart, current)
        childStart += child.width
      }
    }
    if (header) append(header, start, firstRow === 0 ? NO_PARENT : outerParent, true)
    for (const child of children) {
      append(child, start, outerParent)
      start += child.width
    }
  })
}

/** C1 bridge from the existing parser; the result is structured-cloneable. */
export function compileResidentSyntax(root: GreenNode, pageSize = PAGE_SIZE): ResidentSyntax {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || root.width > NO_PARENT || root.nodeCount > NO_PARENT) {
    throw new RangeError('Syntax snapshot dimensions exceed supported limits')
  }

  const kinds: string[] = []
  return {
    format: FORMAT, sourceWidth: root.width, rowCount: root.nodeCount, pageSize, kinds,
    pages: encodePages([], 1, pageSize, kinds, 0, 0, root)
      .concat(encodePages(root.children, root.nodeCount - 1, pageSize, kinds, root.leadingWidth, 1)),
  }
}

interface ClosedSyntax {
  readonly kinds: readonly string[]
  readonly kindIds: ReadonlyColumn
  readonly widths: ReadonlyColumn
  readonly leading: ReadonlyColumn
  readonly trailing: ReadonlyColumn
  readonly sizes: ReadonlyColumn
  readonly flags: ReadonlyColumn
  readonly firstChild: ReadonlyColumn
  readonly childCounts: ReadonlyColumn
  readonly children: ReadonlyColumn
}

function appendNativeSubtree(
  syntax: ClosedSyntax, node: number, offset: number, parent: number | undefined, write: WriteRow,
  kindId: (id: number) => number,
): void {
  const { kindIds, widths, leading, trailing, sizes, flags, firstChild, childCounts, children } = syntax
  const row = write(offset, widths[node], leading[node], trailing[node], sizes[node], parent, kindId(kindIds[node]), flags[node])
  const end = firstChild[node] + childCounts[node]
  offset += leading[node]
  for (let i = firstChild[node]; i < end; i++) {
    const child = children[i]
    appendNativeSubtree(syntax, child, offset, row, write, kindId)
    offset += widths[child]
  }
}

/** Finalize the parser's postorder rows as preorder pages without materializing nodes. */
export function compileNativeResidentSyntax(syntax: ClosedSyntax, root: number): ResidentSyntax {
  const { kinds, kindIds, widths, leading, trailing, sizes, flags, firstChild, childCounts, children } = syntax
  const rowCount = sizes[root]
  const rootPage = writePages(1, PAGE_SIZE, kinds, 0, write => {
    write(0, widths[root], leading[root], trailing[root], rowCount, NO_PARENT, kindIds[root], flags[root])
  })
  const body = writePages(rowCount - 1, PAGE_SIZE, kinds, 1, write => {
    const end = firstChild[root] + childCounts[root]
    let offset = leading[root]
    const kindId = (id: number) => id
    for (let i = firstChild[root]; i < end; i++) {
      const child = children[i]
      appendNativeSubtree(syntax, child, offset, undefined, write, kindId)
      offset += widths[child]
    }
  })
  return { format: FORMAT, sourceWidth: widths[root], rowCount, pageSize: PAGE_SIZE, kinds, pages: rootPage.concat(body) }
}

interface LiteralPageRange {
  readonly words: Uint32Array
  readonly start: number
  readonly rows: number
}

/** Project the parser's packed literal records directly, sharing their buffer. */
export function compileLiteralResidentSyntax(
  sourceWidth: number, rowCount: number, flags: number, body: Iterable<LiteralPageRange>,
): ResidentSyntax {
  const word = (value: number) => Uint32Array.of(value)
  const root: ColumnPage = {
    ...newPageIdentity(), startDeltas: word(0), widths: word(sourceWidth),
    leadingWidths: word(0), trailingWidths: word(0), subtreeSizes: word(rowCount),
    parentDistances: word(NO_PARENT), kinds: word(0), flags: word(flags), blockSlots: new Uint32Array(0),
  }
  const pages: PageRange[] = [{ page: root, from: 0, to: 1, start: 0, firstRow: 0 }]
  let firstRow = 1
  for (const { words, start, rows } of body) {
    const page: LiteralPage = { ...newPageIdentity(), literalWords: words }
    pages.push({ page, start, firstRow, from: 0, to: rows,
      occurrenceKey: root.occurrenceKey, occurrenceFrom: firstRow })
    firstRow += rows
  }
  return {
    format: LITERAL_FORMAT, sourceWidth, rowCount, pageSize: PAGE_SIZE,
    kinds: ['document', 'paragraph', 'text', 'spacing', 'empty_line'], pages,
  }
}

/** Preorder address of a root child, using the existing sum tree's node counts. */
export function residentChildRow(root: GreenNode, index: number): number {
  let row = 1
  let tree = root.sumTree
  while (tree && !('items' in tree)) {
    let next: NonNullable<GreenNode['sumTree']> | undefined
    for (const child of tree.children) {
      if (index < child.count) {
        next = child
        break
      }
      index -= child.count
      row += child.nodeCount
    }
    if (!next) return row
    tree = next
  }
  if (index === 0) return row
  if (tree && 'items' in tree && tree.indexed) return row + tree.indexed.rowOffsetAt(index)
  const children = tree && 'items' in tree ? tree.items : root.children
  for (let i = 0; i < index; i++) row += children[i].nodeCount
  return row
}

/** Build the Red compatibility path for a preorder occurrence, skipping other rows by counts. */
export function residentRedAtRow(root: RedNode, row: number): RedNode | null {
  let node = root
  while (row > 0) {
    row--
    let tree = node.green.sumTree
    let index = 0
    while (tree && 'children' in tree) {
      let selected: GreenSumNode | undefined
      for (const child of tree.children) {
        if (row < child.nodeCount) {
          selected = child
          break
        }
        row -= child.nodeCount
        index += child.count
      }
      if (!selected) return null
      tree = selected
    }
    const nativeLeaf = tree && 'items' in tree ? tree.indexed : undefined
    if (nativeLeaf && tree) {
      let child = 0
      while (child < tree.count && nativeLeaf.rowOffsetAt(child + 1) <= row) child++
      const selected = node.childAt(index + child)
      if (child === tree.count || !selected) return null
      row -= nativeLeaf.rowOffsetAt(child)
      node = selected
      continue
    }
    const children = tree && 'items' in tree ? tree.items : node.green.children
    let selected: RedNode | undefined
    for (const child of children) {
      if (row < child.nodeCount) {
        selected = node.childAt(index)
        break
      }
      row -= child.nodeCount
      index++
    }
    if (!selected) return null
    node = selected
  }
  return node
}

function childBoundary(root: GreenNode, row: number): number {
  let lo = 0
  let hi = root.childCount
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (residentChildRow(root, mid) < row) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Match occurrences across resident revisions using shared immutable slots.
 * Trim partial subtrees at range boundaries. Equal Green nodes alone cannot
 * tell which of two identical siblings survived an insertion or deletion.
 */
export function sharedResidentChildren(
  before: ResidentSyntax, oldRoot: GreenNode, after: ResidentSyntax, root: GreenNode,
): SharedChildRange[] {
  const previous = new Map<SyntaxPage, PageRange[]>()
  for (let i = 1; i < before.pages.length; i++) {
    const range = before.pages[i]
    const ranges = previous.get(range.page)
    if (ranges) ranges.push(range)
    else previous.set(range.page, [range])
  }

  const spans: SharedChildRange[] = []
  let oldFrom = 1
  let from = 1
  let to = 1
  function finish(): void {
    if (to === from) return
    const first = childBoundary(root, from)
    let end = childBoundary(root, to)
    if (residentChildRow(root, end) > to) end--
    if (end <= first) return
    const delta = oldFrom - from
    const firstRow = residentChildRow(root, first)
    const endRow = residentChildRow(root, end)
    const oldFirst = childBoundary(oldRoot, firstRow + delta)
    const oldEnd = oldFirst + end - first
    if (oldEnd > oldRoot.childCount || residentChildRow(oldRoot, oldFirst) !== firstRow + delta ||
      residentChildRow(oldRoot, oldEnd) !== endRow + delta) return
    spans.push({ from: first, to: end, oldFrom: oldFirst })
  }

  for (let i = 1; i < after.pages.length; i++) {
    const range = after.pages[i]
    for (const old of previous.get(range.page) ?? []) {
      const slot = Math.max(old.from, range.from)
      const end = Math.min(old.to, range.to)
      if (end <= slot) continue
      const oldRow = old.firstRow + slot - old.from
      const row = range.firstRow + slot - range.from
      if (row !== to || oldRow !== oldFrom + to - from) {
        if (oldRow < oldFrom + to - from || row < to) return []
        finish()
        oldFrom = oldRow
        from = row
      }
      to = row + end - slot
    }
  }
  finish()
  return spans
}

function rangeEnd(range: PageRange): number {
  return range.firstRow + range.to - range.from
}

function literalAtSlot(words: Uint32Array, slot: number): { index: number; offset: number; row: number } {
  let offset = 0
  let row = 0
  let index = 0
  while (index < words.length) {
    const word = words[index]
    const next = row + ((word & 3) === 0 ? 2 : 1)
    if (slot < next) break
    row = next
    offset += word >>> 2
    index++
  }
  return { index, offset, row }
}

function literalOffset(words: Uint32Array, from: number, slot: number): number {
  if (from === slot) return 0
  const end = literalAtSlot(words, slot).offset
  return from === 0 ? end : end - literalAtSlot(words, from).offset
}

function offsetAt(range: PageRange, slot: number): number {
  const { page, from, start } = range
  const relative = 'literalWords' in page ? literalOffset(page.literalWords, from, slot) : page.startDeltas[slot] - page.startDeltas[from]
  return start + relative
}

// An edge to an earlier row in the same retained run needs no correction.
// Older pages need a single scan to recover their list of external edges.
const legacyExternalParents = new WeakMap<ColumnPage, readonly number[]>()

function rawExternalParents(page: ColumnPage, from: number, to: number): readonly number[] {
  const wholePage = from === 0 && to === page.parentDistances.length
  if (wholePage) {
    const cached = page.externalParentSlots ?? legacyExternalParents.get(page)
    if (cached) return cached
  }
  const parents = new Set<number>()
  for (let slot = from; slot < to; slot++) {
    const distance = page.parentDistances[slot]
    const raw = slot - distance
    if (distance !== DOCUMENT_PARENT && distance !== NO_PARENT && raw < from) parents.add(raw)
  }
  const result = [...parents]
  if (wholePage) legacyExternalParents.set(page, result)
  return result
}

function parentSlot(range: PageRange, raw: number): number {
  if (range.parentSlots && raw < range.from) {
    for (const [slot, rebased] of range.parentSlots) {
      if (slot === raw) return rebased
    }
  }
  return raw
}

function slicedRange(
  range: PageRange, first: number, end: number, rowDelta: number, widthDelta: number, parentCut?: number,
): PageRange {
  if (first === range.firstRow && end === rangeEnd(range) && rowDelta === 0 && widthDelta === 0) return range
  const from = range.from + first - range.firstRow
  const to = from + end - first
  const { page } = range
  let parentSlots = range.parentSlots
  if (parentCut !== undefined && rowDelta !== 0 && !('literalWords' in page)) {
    const cut = parentCut - range.firstRow + range.from
    const rebased: [number, number][] = []
    for (const raw of rawExternalParents(page, from, to)) {
      const parent = parentSlot(range, raw)
      const next = parent < cut ? parent - rowDelta : parent
      if (next !== raw) rebased.push([raw, next])
    }
    parentSlots = rebased.length ? rebased : undefined
  }
  return { page, from, to, start: offsetAt(range, from) + widthDelta, firstRow: first + rowDelta,
    identity: range.identity, parentSlots, occurrenceKey: range.occurrenceKey,
    occurrenceFrom: range.occurrenceFrom === undefined ? undefined : range.occurrenceFrom + first - range.firstRow }
}

function keepResidentRows(
  pages: PageRange[], previous: ResidentSyntax, from: number, to: number, rowDelta: number, widthDelta: number,
  rebaseParents = false, copies?: ResidentRangeCopy[],
): void {
  if (from === to) return
  const start = findPage(previous, from, 'firstRow')
  const output = pages.length
  let i = start
  for (; i < previous.pages.length; i++) {
    const range = previous.pages[i]
    if (range.firstRow >= to) break
    pages.push(slicedRange(range, Math.max(from, range.firstRow), Math.min(to, rangeEnd(range)), rowDelta, widthDelta,
      rebaseParents ? from : undefined))
  }
  if (copies && (!rebaseParents || rowDelta === 0)) {
    const first = start + Number(previous.pages[start].firstRow < from)
    const end = i - Number(rangeEnd(previous.pages[i - 1]) > to)
    if (end > first) copies.push({ from: output + first - start, previousFrom: first, length: end - first })
  }
}

interface ChangedRows {
  readonly headers: { node: GreenNode; row: number; start: number; parent?: number }[]
  readonly children: readonly GreenNode[]
  readonly from: number
  readonly oldTo: number
  readonly newTo: number
  readonly start: number
  readonly parent: number
}

/** Use exact parser splices to find the rebuilt headers and changed child run. */
function nestedChangedRows(oldRoot: GreenNode, root: GreenNode, splice: BlockSplice, row: number): ChangedRows | undefined {
  if (!splice.children || splice.oldTo !== splice.from + 1 || splice.newTo !== splice.oldTo) return
  let before = oldRoot.childAt(splice.from)!
  let node = root.childAt(splice.from)!
  let edit = splice.children
  let start = root.leadingWidth + root.childStartOffset(splice.from)
  let parent: number | undefined
  const headers: ChangedRows['headers'] = []
  while (true) {
    const { from, oldTo, newTo } = edit
    if (node.leadingWidth !== before.leadingWidth || node.trailingWidth !== before.trailingWidth ||
      oldTo > before.childCount || newTo > node.childCount ||
      before.childCount - oldTo !== node.childCount - newTo ||
      node.childStartOffset(from) !== before.childStartOffset(from) ||
      node.childStartOffset(newTo) - before.childStartOffset(oldTo) !== node.width - before.width) return
    const first = residentChildRow(node, from)
    const end = residentChildRow(node, newTo)
    const oldEnd = residentChildRow(before, oldTo)
    if (first !== residentChildRow(before, from) || end - oldEnd !== node.nodeCount - before.nodeCount) return
    headers.push({ node, row, start, parent })
    const firstStart = start + node.leadingWidth + node.childStartOffset(from)
    if (oldTo === from + 1 && newTo === oldTo) {
      const oldChild = before.childAt(from)!
      const child = node.childAt(from)!
      const inner = getExactGreenSplice(child, oldChild)
      if (inner) {
        edit = inner
        before = oldChild
        node = child
        start = firstStart
        parent = row
        row += first
        continue
      }
    }
    return {
      headers, children: node.sliceChildren(from, newTo), from: row + first, oldTo: row + oldEnd,
      newTo: row + end, start: firstStart, parent: row,
    }
  }
}

/** Apply a parser-proven top-level splice and keep the unchanged column buffers. */
export function spliceResidentSyntax(
  previous: ResidentSyntax, oldRoot: GreenNode, root: GreenNode, splice: BlockSplice,
): ResidentSyntax | undefined {
  const { from, oldTo, newTo } = splice
  if (
    previous.rowCount !== oldRoot.nodeCount || previous.sourceWidth !== oldRoot.width ||
    root.width > NO_PARENT || root.nodeCount > MAX_RESIDENT_NODES ||
    from < 0 || oldTo < from || newTo < from || oldTo > oldRoot.childCount || newTo > root.childCount ||
    oldRoot.childCount - oldTo !== root.childCount - newTo
  ) return

  const firstRow = residentChildRow(oldRoot, from)
  const oldEnd = residentChildRow(oldRoot, oldTo)
  const newEnd = residentChildRow(root, newTo)
  const rowDelta = newEnd - oldEnd
  const widthDelta = root.width - oldRoot.width
  if (residentChildRow(root, from) !== firstRow || oldRoot.nodeCount + rowDelta !== root.nodeCount ||
    root.childStartOffset(from) !== oldRoot.childStartOffset(from) ||
    root.childStartOffset(newTo) !== oldRoot.childStartOffset(oldTo) + widthDelta) return

  const kinds = [...previous.kinds]
  const pages = encodePages([], 1, previous.pageSize, kinds, 0, 0, root)
  const copies: ResidentRangeCopy[] = []
  pages[0] = { ...pages[0], identity: residentOccurrenceId(previous, 0) }
  keepResidentRows(pages, previous, 1, firstRow, 0, 0, false, copies)
  const nested = nestedChangedRows(oldRoot, root, splice, firstRow)
  if (nested) {
    let cursor = firstRow
    for (const { node, row, start, parent } of nested.headers) {
      keepResidentRows(pages, previous, cursor, row, 0, 0, false, copies)
      const [header] = encodePages([], 1, previous.pageSize, kinds, start, row, node, parent)
      pages.push({ ...header, identity: residentOccurrenceId(previous, row) })
      cursor = row + 1
    }
    keepResidentRows(pages, previous, cursor, nested.from, 0, 0, false, copies)
    const replacement = encodePages(
      nested.children, nested.newTo - nested.from, previous.pageSize, kinds, nested.start, nested.from, undefined, nested.parent,
    )
    if (splice.nestedLeaf && nested.newTo === nested.from + 1 && nested.oldTo === nested.newTo) {
      replacement[0] = { ...replacement[0], identity: residentOccurrenceId(previous, nested.from) }
    }
    pages.push(...replacement)
    keepResidentRows(pages, previous, nested.oldTo, oldEnd, rowDelta, widthDelta, true, copies)
  } else {
    pages.push(...encodePages(root.sliceChildren(from, newTo), newEnd - firstRow, previous.pageSize,
      kinds, root.leadingWidth + root.childStartOffset(from), firstRow))
  }
  keepResidentRows(pages, previous, oldEnd, previous.rowCount, rowDelta, widthDelta, false, copies)

  const format = nested && rowDelta !== 0 ? REBASED_PARENT_FORMAT : previous.format
  const syntax = { ...previous, format, sourceWidth: root.width, rowCount: root.nodeCount, kinds, pages }
  rangeCopies.set(syntax, { previous: new WeakRef(previous), copies })
  return syntax
}

export function updateResidentSyntax(oldRoot: RedNode, root: RedNode, splice: BlockSplice): void {
  const previous = residentRoots.get(oldRoot)
  if (!previous || typeof previous === 'function' || isRedTreeMutated(oldRoot)) return
  const next = spliceResidentSyntax(previous, oldRoot.green, root.green, splice)
  if (next) rememberResidentSyntax(root, next)
}

function findPage(syntax: ResidentSyntax, value: number, key: 'start' | 'firstRow'): number {
  let lo = 0
  let hi = syntax.pages.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (syntax.pages[mid][key] <= value) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

function firstAfter(values: ReadonlyColumn, value: number, lo: number, hi: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] <= value) lo = mid + 1
    else hi = mid
  }
  return lo
}

function parentOf(range: PageRange, page: ColumnPage, slot: number): number | undefined {
  const distance = page.parentDistances[slot]
  if (distance === NO_PARENT) return
  if (distance === DOCUMENT_PARENT) return 0
  const parent = parentSlot(range, slot - distance)
  const row = range.firstRow - range.from + parent
  if (row >= 0 && parent < slot) return row
}

export function residentRangeReader(syntax: ResidentSyntax) {
  let range: PageRange | undefined
  return (row: number): PageRange | undefined => {
    if (row < 0 || row >= syntax.rowCount) return
    if (!range || row < range.firstRow || row >= rangeEnd(range)) {
      range = syntax.pages[findPage(syntax, row, 'firstRow')]
    }
    return range && row >= range.firstRow && row < rangeEnd(range) ? range : undefined
  }
}

/** Read the preorder stream shared by native queries and compatibility consumers. */
export function residentRowReader(syntax: ResidentSyntax) {
  const findRange = residentRangeReader(syntax)
  let literalRange: PageRange | undefined
  let literalRow = 0
  let literalIndex = 0
  let literalStart = 0
  return (row: number) => {
    const range = findRange(row)
    if (!range) return
    const slot = range.from + row - range.firstRow
    const { page } = range
    if ('literalWords' in page) {
      if (literalRange !== range || slot < literalRow) {
        const first = literalAtSlot(page.literalWords, range.from)
        literalRange = range
        literalRow = first.row
        literalIndex = first.index
        literalStart = range.start
      }
      let word = page.literalWords[literalIndex]
      while (slot >= literalRow + ((word & 3) === 0 ? 2 : 1) && word !== undefined) {
        literalRow += (word & 3) === 0 ? 2 : 1
        literalStart += word >>> 2
        word = page.literalWords[++literalIndex]
      }
      if (word === undefined) return
      const code = word & 3
      const paragraph = code === 0 && literalRow === slot
      const start = literalStart
      return { kind: code === 0 ? (paragraph ? 'paragraph' : 'text') : code === 1 ? 'spacing' : 'empty_line',
        start, width: word >>> 2, leading: 0, trailing: 0, size: paragraph ? 2 : 1, flags: undefined,
        parent: code === 0 && !paragraph ? row - 1 : 0 }
    }
    return { kind: syntax.kinds[page.kinds[slot]], start: offsetAt(range, slot), width: page.widths[slot],
      leading: page.leadingWidths[slot], trailing: page.trailingWidths[slot], size: page.subtreeSizes[slot],
      flags: page.flags[slot], parent: parentOf(range, page, slot) }
  }
}

/** Structural lookahead needs neither source offsets nor parent decoding. */
export function residentRowShape(syntax: ResidentSyntax, read: ReturnType<typeof residentRowReader>) {
  const find = residentRangeReader(syntax)
  return {
    kind(row: number): string {
      const range = find(row)!
      const page = range.page
      return 'literalWords' in page ? read(row)!.kind : syntax.kinds[page.kinds[range.from + row - range.firstRow]]
    },
    size(row: number): number {
      const range = find(row)!
      const page = range.page
      return 'literalWords' in page ? read(row)!.size : page.subtreeSizes[range.from + row - range.firstRow]
    },
  }
}

export function* residentAncestors(read: ReturnType<typeof residentRowReader>, row: number) {
  let parent = read(row)?.parent
  while (parent !== undefined && parent < row) {
    const entry = read(parent)
    if (!entry) return
    yield { row: parent, entry }
    row = parent
    parent = entry.parent
  }
}

/** Locate an existing compatibility node without confusing a wrapper at the same offset. */
export function residentRowForNode(syntax: ResidentSyntax, node: RedNode, read = residentRowReader(syntax)): number | undefined {
  const start = node.range.start
  let row = findResidentSyntaxRow(syntax, start)
  while (row !== undefined) {
    const entry = read(row)
    if (!entry || entry.start < start) return
    if (entry.start === start && entry.kind === node.kind && entry.width === node.green.width &&
      entry.size === node.green.nodeCount) return row
    row = entry.parent
  }
}

/** Deepest occurrence covering a UTF-16 source character. */
export function findResidentSyntaxRow(syntax: ResidentSyntax, offset: number): number | undefined {
  if (!Number.isInteger(offset) || offset < 0 || offset >= syntax.sourceWidth) return

  let range = syntax.pages[findPage(syntax, offset, 'start')]
  const { page, from, to, start } = range
  if ('literalWords' in page) {
    const words = page.literalWords
    const first = literalAtSlot(words, from)
    let remaining = offset - start
    let row = first.row
    for (let i = first.index; i < words.length && row < to; i++) {
      const word = words[i]
      const width = word >>> 2
      const paragraph = (word & 3) === 0
      const deepest = row + Number(paragraph)
      if (remaining < width && deepest < to) return range.firstRow + deepest - from
      remaining -= width
      row = deepest + 1
    }
    return
  }
  let slot = firstAfter(page.startDeltas, offset - start + page.startDeltas[from], from, to) - 1
  while (true) {
    const columns = range.page
    if ('literalWords' in columns) return
    const row = range.firstRow + slot - range.from
    if (offset < offsetAt(range, slot) + columns.widths[slot]) return row

    // The last row at the offset may already have ended inside a parent
    // whose closing delimiter covers the character instead.
    const parent = parentOf(range, columns, slot)
    if (parent === undefined) return
    if (parent >= range.firstRow) {
      slot = parent - range.firstRow + range.from
    } else {
      range = syntax.pages[findPage(syntax, parent, 'firstRow')]
      slot = parent - range.firstRow + range.from
    }
  }
}

/** Logical identity for a retained occurrence, independent of revision coordinates. */
export function residentOccurrenceId(syntax: ResidentSyntax, row: number): string | undefined {
  if (!Number.isSafeInteger(row) || row < 0 || row >= syntax.rowCount) return
  const range = syntax.pages[findPage(syntax, row, 'firstRow')]
  if (!range || row >= rangeEnd(range)) return
  const key = range.occurrenceKey ?? range.page.occurrenceKey ?? range.page.id
  const slot = (range.occurrenceFrom ?? range.from) + row - range.firstRow
  return range.identity ?? `${key}:${slot}`
}

export function residentIdentityRuns(syntax: ResidentSyntax): ResidentIdentityRun[] {
  const runs: ResidentIdentityRun[] = []
  for (const range of syntax.pages) {
    if (range.identity !== undefined) {
      runs.push([1, range.identity, -1])
      continue
    }
    const count = range.to - range.from
    const key = range.occurrenceKey ?? range.page.occurrenceKey ?? range.page.id
    const first = range.occurrenceFrom ?? range.from
    const previous = runs[runs.length - 1]
    if (previous && previous[1] === key && previous[2] >= 0 && previous[2] + previous[0] === first) {
      runs[runs.length - 1] = [previous[0] + count, key, previous[2]]
    } else {
      runs.push([count, key, first])
    }
  }
  return runs
}

/** Attach saved logical identities to the single packed literal payload. */
export function restoreResidentIdentities(syntax: ResidentSyntax, runs: readonly ResidentIdentityRun[]): ResidentSyntax {
  return assignResidentIdentities(syntax, runs, 0, syntax.rowCount) ?? syntax
}

function assignResidentIdentities(
  syntax: ResidentSyntax, runs: readonly ResidentIdentityRun[], from: number, to: number,
): ResidentSyntax | undefined {
  const pages: PageRange[] = []
  keepResidentRows(pages, syntax, 0, from, 0, 0)
  let row = from
  for (const [count, key, first] of runs) {
    if (!Number.isSafeInteger(count) || count < 1 || row + count > to || typeof key !== 'string' ||
      !Number.isSafeInteger(first) || first < -1 || (first === -1 && count !== 1)) return
    const begin = pages.length
    keepResidentRows(pages, syntax, row, row + count, 0, 0)
    for (let index = begin; index < pages.length; index++) {
      const range = pages[index]
      pages[index] = first === -1 ? { ...range, identity: key } : {
        ...range, occurrenceKey: key, occurrenceFrom: first + range.firstRow - row,
      }
    }
    row += count
  }
  if (row !== to) return
  keepResidentRows(pages, syntax, to, syntax.rowCount, 0, 0)
  return { ...syntax, pages }
}

/** Capture the occurrence selected by an explicit cut of a complete sealed tag. */
export function captureResidentMove(root: RedNode, start: number, end: number): ResidentMove | undefined {
  const syntax = residentSyntaxFor(root)
  if (!syntax || end <= start || end > syntax.sourceWidth) return
  const read = residentRowReader(syntax)
  let row = findResidentSyntaxRow(syntax, start)
  while (row !== undefined && row !== 0) {
    const span = read(row)
    if (!span || span.start < start) return
    if (span.start === start && span.start + span.width === end && span.leading > 0 && span.trailing > 0) {
      return { syntax, row, size: span.size, start, end }
    }
    row = span.parent
  }
}

/** Adopt identity only after the destination parser recognizes the same subtree. */
export function restoreResidentMove(root: RedNode, move: ResidentMove, start: number): boolean {
  const target = captureResidentMove(root, start, start + move.end - move.start)
  if (!target || target.size !== move.size) return false
  const oldAt = residentRowReader(move.syntax)
  const newAt = residentRowReader(target.syntax)
  for (let i = 0; i < move.size; i++) {
    const old = oldAt(move.row + i)
    const next = newAt(target.row + i)
    if (!old || !next || old.kind !== next.kind || old.size !== next.size ||
      old.start - move.start !== next.start - start || old.width !== next.width ||
      old.leading !== next.leading || old.trailing !== next.trailing ||
      (i !== 0 && (old.parent === undefined || next.parent === undefined || old.parent - move.row !== next.parent - target.row))) {
      return false
    }
  }
  const ranges: PageRange[] = []
  keepResidentRows(ranges, move.syntax, move.row, move.row + move.size, 0, 0)
  const identities = residentIdentityRuns({ ...move.syntax, pages: ranges })
  const outside: PageRange[] = []
  keepResidentRows(outside, target.syntax, 0, target.row, 0, 0)
  keepResidentRows(outside, target.syntax, target.row + target.size, target.syntax.rowCount, 0, 0)
  if (sharedIdentityRuns(identities, residentIdentityRuns({ ...target.syntax, pages: outside }))) return false
  const changed = assignResidentIdentities(target.syntax, identities, target.row, target.row + target.size)
  if (!changed) return false
  rememberResidentSyntax(root, changed)
  return true
}

function sharedIdentityRuns(moved: readonly ResidentIdentityRun[], retained: readonly ResidentIdentityRun[]): boolean {
  const intervals = new Map<string, [number, number][]>()
  const interval = ([size, key, first]: ResidentIdentityRun): [string, number, number] => {
    if (first >= 0) return [key, first, first + size]
    // A rebuilt one-row header stores its original full occurrence id.
    const split = key.lastIndexOf(':')
    const slot = Number(key.slice(split + 1))
    return split >= 0 && Number.isInteger(slot) ? [key.slice(0, split), slot, slot + 1] : [key, 0, 1]
  }
  for (const run of moved) {
    const [key, from, to] = interval(run)
    const set = intervals.get(key)
    if (set) set.push([from, to])
    else intervals.set(key, [[from, to]])
  }
  return retained.some(run => {
    const [key, from, to] = interval(run)
    return intervals.get(key)?.some(([start, end]) => from < end && start < to)
  })
}

/** An immutable syntax query for preview, diagnostics and extension consumers. */
export function residentOccurrenceAt(syntax: ResidentSyntax, offset: number) {
  const row = findResidentSyntaxRow(syntax, offset)
  if (row === undefined) return
  const node = residentRowReader(syntax)(row)
  const id = residentOccurrenceId(syntax, row)
  if (!node || id === undefined) return
  return { ...node, row, id }
}

/** Scan only kind columns. Callers allocate views only for matching rows. */
export function* residentRowsOfKinds(syntax: ResidentSyntax, kinds: ReadonlySet<string>): Iterable<number> {
  const wanted = syntax.kinds.map(kind => kinds.has(kind))
  const paragraph = kinds.has('paragraph')
  const text = kinds.has('text')
  const spacing = kinds.has('spacing')
  const emptyLine = kinds.has('empty_line')
  for (const { page, from, to, firstRow } of syntax.pages) {
    if (!('literalWords' in page)) {
      for (let slot = from; slot < to; slot++) if (wanted[page.kinds[slot]]) yield firstRow + slot - from
      continue
    }
    if (!(paragraph || text || spacing || emptyLine)) continue
    const first = literalAtSlot(page.literalWords, from)
    let slot = first.row
    for (let i = first.index; slot < to; i++) {
      const kind = page.literalWords[i] & 3
      if (kind === 0) {
        if (paragraph && slot >= from) yield firstRow + slot - from
        if (text && slot + 1 < to) yield firstRow + slot + 1 - from
        slot += 2
      } else {
        if (kind === 1 ? spacing : emptyLine) yield firstRow + slot - from
        slot++
      }
    }
  }
}

/** Count selected kinds in order of their first occurrence. */
export function residentKindCounts(syntax: ResidentSyntax, kinds: ReadonlySet<string>): ReadonlyMap<string, number> {
  const ids = new Map(syntax.kinds.map((kind, id) => [kind, id]))
  const wanted = syntax.kinds.map(kind => kinds.has(kind))
  const counts = new Uint32Array(wanted.length)
  const order: number[] = []
  const count = (id: number): void => {
    if (wanted[id] && counts[id]++ === 0) order.push(id)
  }
  const paragraph = ids.get('paragraph') ?? -1
  const text = ids.get('text') ?? -1
  const spacing = ids.get('spacing') ?? -1
  const emptyLine = ids.get('empty_line') ?? -1
  const literalWanted = wanted[paragraph] || wanted[text] || wanted[spacing] || wanted[emptyLine]
  for (const { page, from, to } of syntax.pages) {
    if (!('literalWords' in page)) {
      for (let slot = from; slot < to; slot++) count(page.kinds[slot])
      continue
    }
    if (!literalWanted || from === to) continue
    const first = literalAtSlot(page.literalWords, from)
    let slot = first.row
    for (let index = first.index; slot < to; index++) {
      const kind = page.literalWords[index] & 3
      if (kind === 0) {
        if (slot >= from) count(paragraph)
        if (slot + 1 < to) count(text)
        slot += 2
      } else {
        count(kind === 1 ? spacing : emptyLine)
        slot++
      }
    }
  }
  return new Map(order.map(id => [syntax.kinds[id], counts[id]]))
}

/** Query a tag kind directly from the resident columns in source order. */
export function residentNodesOfKind(syntax: ResidentSyntax, kind: string): ResidentSpan[] {
  const kindId = syntax.kinds.indexOf(kind)
  if (kindId < 0) return []
  const spans: ResidentSpan[] = []
  for (const range of syntax.pages) {
    const { page } = range
    if ('literalWords' in page) {
      if (kind !== 'paragraph' && kind !== 'text' && kind !== 'spacing' && kind !== 'empty_line') continue
      const words = page.literalWords
      const first = literalAtSlot(words, range.from)
      let slot = first.row
      let start = range.start
      for (let i = first.index; i < words.length && slot < range.to; i++) {
        const word = words[i]
        const code = word & 3
        const end = start + (word >>> 2)
        let target = slot
        if (code === 0 && kind === 'text') target++
        if (target >= range.from && target < range.to &&
          (code === 0 ? kind === 'paragraph' || kind === 'text' : kind === (code === 1 ? 'spacing' : 'empty_line'))) {
          spans.push({ start, end, innerStart: start, innerEnd: end })
        }
        slot += code === 0 ? 2 : 1
        start = end
      }
      continue
    }
    for (let slot = range.from; slot < range.to; slot++) {
      if (page.kinds[slot] !== kindId) continue
      const start = offsetAt(range, slot)
      const end = start + page.widths[slot]
      spans.push({ start, end, innerStart: start + page.leadingWidths[slot], innerEnd: end - page.trailingWidths[slot] })
    }
  }
  return spans
}

export function isResidentLiteral(syntax: ResidentSyntax): boolean {
  return syntax.format === LITERAL_FORMAT && syntax.pages.length > 1 &&
    syntax.pages.every(({ page }, index) => index === 0 || 'literalWords' in page)
}

/** Visit the top-level literal blocks in order, including ranges split by identity. */
export function visitResidentLiteral(
  syntax: ResidentSyntax,
  visit: (kind: number, start: number, end: number) => void,
): boolean {
  if (!isResidentLiteral(syntax)) return false
  for (let i = 1; i < syntax.pages.length; i++) {
    const { page, from, to, start } = syntax.pages[i]
    if (!('literalWords' in page)) return false
    const words = page.literalWords
    const first = literalAtSlot(words, from)
    let slot = first.row
    let offset = start
    for (let index = first.index; slot < to; index++) {
      const word = words[index]
      const kind = word & 3
      const end = offset + (word >>> 2)
      if (slot >= from) visit(kind, offset, end)
      slot += kind === 0 ? 2 : 1
      offset = end
    }
  }
  return true
}

export interface ResidentSpan {
  start: number
  end: number
  innerStart: number
  innerEnd: number
}

function spanAt(range: PageRange, page: ColumnPage, slot: number): ResidentSpan {
  const start = range.start + page.startDeltas[slot] - page.startDeltas[range.from]
  const end = start + page.widths[slot]
  return { start, end, innerStart: start + page.leadingWidths[slot], innerEnd: end - page.trailingWidths[slot] }
}

/** undefined delegates queries inside box titles to their projected Red tree. */
export function residentNodeChain(syntax: ResidentSyntax, offset: number): ResidentSpan[] | undefined {
  let row = offset === syntax.sourceWidth ? 0 : findResidentSyntaxRow(syntax, offset)
  const chain: ResidentSpan[] = []
  let range: PageRange | undefined
  while (row !== undefined) {
    if (!range || row < range.firstRow) range = syntax.pages[findPage(syntax, row, 'firstRow')]
    const slot = row - range.firstRow + range.from
    const page: SyntaxPage = range.page
    if ('literalWords' in page) {
      const position = literalAtSlot(page.literalWords, slot)
      const start = range.start + position.offset - (range.from === 0 ? 0 : literalAtSlot(page.literalWords, range.from).offset)
      const end = start + (page.literalWords[position.index] >>> 2)
      const span = { start, end, innerStart: start, innerEnd: end }
      chain.push(span)
      if (position.row !== slot) chain.push({ ...span })
      row = 0
      continue
    }
    const span = spanAt(range, page, slot)
    if (chain.length === 0 && offset < span.innerStart) {
      const kind = syntax.kinds[page.kinds[slot]]
      if (kind === 'box' || kind === 'boxw' || kind === 'spoilerbox') return
    }
    chain.push(span)
    row = parentOf(range, page, slot)
  }
  return chain
}

export function residentBlocks(syntax: ResidentSyntax, maxBlocks: number): (ResidentSpan & { kind: string })[] {
  const blocks: (ResidentSpan & { kind: string })[] = []
  for (const range of syntax.pages) {
    const page = range.page
    if ('literalWords' in page) {
      const words = page.literalWords
      const first = literalAtSlot(words, range.from)
      let row = first.row
      let start = range.start
      for (let i = first.index; i < words.length && row < range.to && blocks.length < maxBlocks; i++) {
        const word = words[i]
        const end = start + (word >>> 2)
        if ((word & 3) === 0) {
          if (row >= range.from) blocks.push({ kind: 'paragraph', start, end, innerStart: start, innerEnd: end })
          row += 2
        } else row++
        start = end
      }
      if (blocks.length >= maxBlocks) break
      continue
    }
    const { blockSlots } = page
    let i = firstAfter(blockSlots, range.from - 1, 0, blockSlots.length)
    for (; i < blockSlots.length && blocks.length < maxBlocks; i++) {
      const slot = blockSlots[i]
      if (slot >= range.to) break
      blocks.push({ kind: syntax.kinds[page.kinds[slot]], ...spanAt(range, page, slot) })
    }
    if (blocks.length >= maxBlocks) break
  }
  return blocks
}
