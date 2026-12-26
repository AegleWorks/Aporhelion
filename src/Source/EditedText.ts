import { commonPrefixSuffix } from '../Utils/textDiff'

const CR = 13
const LF = 10

const LEAF_MAX = 32
const BRANCH_MAX = 32
/** Adjacent standalone typed pieces coalesce up to this length to keep sequential typing at O(1) pieces. */
const COALESCE_MAX = 512
/** Pieces up to this length scan line breaks directly; larger pieces share `SourceBuffer.lineStarts`. */
const SMALL_LINE_SCAN = 1024

/**
 * Immutable backing text buffer shared across all pieces sliced from the same string.
 * Its line-start table is computed lazily once on first line/column query and reused
 * across all subsequent edits in O(log lines) per piece.
 */
class SourceBuffer {
  private _lineStarts: Uint32Array | null = null
  constructor(readonly text: string, readonly owned = false) {}

  get hasLineStarts(): boolean {
    return this._lineStarts !== null
  }

  /** Ascending offsets immediately after every `\n`, `\r\n`, or lone `\r`, starting with 0. */
  get lineStarts(): Uint32Array {
    let starts = this._lineStarts
    if (starts !== null) return starts
    const text = this.text
    const n = text.length
    let cap = Math.max(64, (n >>> 6) + 16)
    let buf = new Uint32Array(cap)
    buf[0] = 0
    let count = 1
    const firstCR = text.indexOf('\r')
    if (firstCR === -1) {
      // Fast path (LF-only): native SIMD `indexOf('\n')` + growable Uint32Array.
      let pos = text.indexOf('\n')
      while (pos !== -1) {
        if (count === cap) {
          cap <<= 1
          const next = new Uint32Array(cap)
          next.set(buf)
          buf = next
        }
        buf[count++] = pos + 1
        pos = text.indexOf('\n', pos + 1)
      }
    } else {
      // Mixed LF / CRLF / lone-CR path via dual SIMD `indexOf` cursors.
      let nextCR = firstCR
      let nextLF = text.indexOf('\n')
      while (nextCR !== -1 || nextLF !== -1) {
        if (count === cap) {
          cap <<= 1
          const next = new Uint32Array(cap)
          next.set(buf)
          buf = next
        }
        if (nextLF !== -1 && (nextCR === -1 || nextLF < nextCR)) {
          buf[count++] = nextLF + 1
          nextLF = text.indexOf('\n', nextLF + 1)
        } else if (nextLF === nextCR + 1) {
          buf[count++] = nextLF + 1
          nextCR = text.indexOf('\r', nextLF + 1)
          nextLF = text.indexOf('\n', nextLF + 1)
        } else {
          buf[count++] = nextCR + 1
          nextCR = text.indexOf('\r', nextCR + 1)
        }
      }
    }
    starts = buf.subarray(0, count)
    this._lineStarts = starts
    return starts
  }
}

interface Piece {
  readonly buf: SourceBuffer
  readonly from: number
  readonly to: number
  readonly length: number
  readonly startsWithLF: boolean
  readonly endsWithCR: boolean
  /** Cached line break count strictly within `[from, to)`, or -1 until first line query. */
  _breaks: number
}

interface RopeLeaf {
  readonly isLeaf: true
  readonly height: 0
  readonly length: number
  readonly startsWithLF: boolean
  readonly endsWithCR: boolean
  readonly pieces: readonly Piece[]
  /** Cached exact internal break count (after merging cross-piece CRLF junctions), or -1. */
  _breaks: number
}

interface RopeBranch {
  readonly isLeaf: false
  readonly height: number // >= 1
  readonly length: number
  readonly startsWithLF: boolean
  readonly endsWithCR: boolean
  readonly children: readonly RopeNode[]
  /** Cached exact internal break count (after merging cross-child CRLF junctions), or -1. */
  _breaks: number
}

type RopeNode = RopeLeaf | RopeBranch
type RopeSpan = RopeNode | Piece

export type SourceReader = string | EditedText

function expandSpan(stack: RopeSpan[], node: RopeNode, reverse: boolean): void {
  stack.pop()
  const spans = node.isLeaf ? node.pieces : node.children
  for (let i = spans.length - 1; i >= 0; i--) stack.push(spans[reverse ? spans.length - 1 - i : i])
}

/** Match UTF-16 units from either edge, skipping shared subtrees and backing spans. */
function commonRopeEdge(left: RopeNode, right: RopeNode, limit: number, reverse: boolean, equalityOnly = false): number {
  const aStack: RopeSpan[] = [left]
  const bStack: RopeSpan[] = [right]
  let aOffset = 0
  let bOffset = 0
  let matched = 0
  while (matched < limit) {
    const a = aStack[aStack.length - 1]
    const b = bStack[bStack.length - 1]
    if (a === b && aOffset === bOffset) {
      matched += a.length - aOffset
      aStack.pop()
      bStack.pop()
      aOffset = bOffset = 0
      continue
    }
    const aPiece = 'buf' in a
    const bPiece = 'buf' in b
    if (!aPiece) {
      if (!bPiece && b.length > a.length) expandSpan(bStack, b, reverse)
      else expandSpan(aStack, a, reverse)
      continue
    }
    if (!bPiece) {
      expandSpan(bStack, b, reverse)
      continue
    }
    const length = Math.min(a.length - aOffset, b.length - bOffset, limit - matched)
    const aFrom = reverse ? a.to - aOffset - length : a.from + aOffset
    const bFrom = reverse ? b.to - bOffset - length : b.from + bOffset
    if (!(aFrom === bFrom && a.buf === b.buf)) {
      // Zero-allocation charCodeAt scan avoids substring slicing on both matches and mismatches.
      const aText = a.buf.text
      const bText = b.buf.text
      if (reverse) {
        const aEnd = aFrom + length - 1
        const bEnd = bFrom + length - 1
        for (let k = 0; k < length; k++) {
          if (aText.charCodeAt(aEnd - k) !== bText.charCodeAt(bEnd - k)) {
            return equalityOnly ? matched : matched + k
          }
        }
      } else {
        for (let k = 0; k < length; k++) {
          if (aText.charCodeAt(aFrom + k) !== bText.charCodeAt(bFrom + k)) {
            return equalityOnly ? matched : matched + k
          }
        }
      }
    }
    matched += length
    aOffset += length
    bOffset += length
    if (aOffset === a.length) {
      aStack.pop()
      aOffset = 0
    }
    if (bOffset === b.length) {
      bStack.pop()
      bOffset = 0
    }
  }
  return limit
}

function upperBound(arr: Uint32Array, value: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] <= value) lo = mid + 1
    else hi = mid
  }
  return lo
}

function makePiece(buf: SourceBuffer, from: number, to: number): Piece {
  const text = buf.text
  const length = to - from
  return {
    buf,
    from,
    to,
    length,
    startsWithLF: length > 0 && text.charCodeAt(from) === LF,
    endsWithCR: length > 0 && text.charCodeAt(to - 1) === CR,
    _breaks: -1,
  }
}

function makeLeaf(pieces: readonly Piece[]): RopeLeaf {
  let length = 0
  for (let i = 0; i < pieces.length; i++) length += pieces[i].length
  return {
    isLeaf: true,
    height: 0,
    length,
    startsWithLF: pieces.length > 0 && pieces[0].startsWithLF,
    endsWithCR: pieces.length > 0 && pieces[pieces.length - 1].endsWithCR,
    pieces,
    _breaks: -1,
  }
}

function makeBranch(height: number, children: readonly RopeNode[]): RopeBranch {
  let length = 0
  for (let i = 0; i < children.length; i++) length += children[i].length
  return {
    isLeaf: false,
    height,
    length,
    startsWithLF: children.length > 0 && children[0].startsWithLF,
    endsWithCR: children.length > 0 && children[children.length - 1].endsWithCR,
    children,
    _breaks: -1,
  }
}

function mergePiecesIfAdjacent(a: Piece, b: Piece): Piece | null {
  if (a.buf === b.buf && a.to === b.from) {
    return makePiece(a.buf, a.from, b.to)
  }
  if (
    a.buf.owned &&
    b.buf.owned &&
    a.from === 0 &&
    a.to === a.buf.text.length &&
    b.from === 0 &&
    b.to === b.buf.text.length &&
    a.length + b.length <= COALESCE_MAX
  ) {
    const merged = a.buf.text + b.buf.text
    return makePiece(new SourceBuffer(merged, true), 0, merged.length)
  }
  return null
}

function appendPieceList(out: Piece[], piece: Piece): void {
  if (piece.length <= 0) return
  if (out.length > 0) {
    const merged = mergePiecesIfAdjacent(out[out.length - 1], piece)
    if (merged !== null) {
      out[out.length - 1] = merged
      return
    }
  }
  out.push(piece)
}

function buildLeafNodes(pieces: readonly Piece[]): RopeNode[] {
  if (pieces.length === 0) return []
  if (pieces.length <= LEAF_MAX) return [makeLeaf(pieces)]
  const nodes: RopeNode[] = []
  for (let i = 0; i < pieces.length; i += LEAF_MAX) {
    nodes.push(makeLeaf(pieces.slice(i, Math.min(i + LEAF_MAX, pieces.length))))
  }
  return nodes
}

function coalesceSiblingNodes(children: readonly RopeNode[]): RopeNode[] {
  const out: RopeNode[] = []
  for (let i = 0; i < children.length; i++) {
    const cur = children[i]
    if (out.length > 0) {
      const prev = out[out.length - 1]
      if (prev.isLeaf && cur.isLeaf && prev.pieces.length + cur.pieces.length <= LEAF_MAX) {
        const mergedPieces: Piece[] = []
        for (let p = 0; p < prev.pieces.length; p++) mergedPieces.push(prev.pieces[p])
        for (let p = 0; p < cur.pieces.length; p++) appendPieceList(mergedPieces, cur.pieces[p])
        out[out.length - 1] = makeLeaf(mergedPieces)
        continue
      }
      if (!prev.isLeaf && !cur.isLeaf && prev.height === cur.height && prev.children.length + cur.children.length <= BRANCH_MAX) {
        out[out.length - 1] = makeBranch(prev.height, prev.children.concat(cur.children))
        continue
      }
    }
    out.push(cur)
  }
  return out
}

function buildBranchNodes(height: number, children: readonly RopeNode[]): RopeNode[] {
  const compacted = children.length > 1 ? coalesceSiblingNodes(children) : children
  if (compacted.length <= BRANCH_MAX) return [makeBranch(height, compacted)]
  const nodes: RopeNode[] = []
  for (let i = 0; i < compacted.length; i += BRANCH_MAX) {
    nodes.push(makeBranch(height, compacted.slice(i, Math.min(i + BRANCH_MAX, compacted.length))))
  }
  return nodes
}

function collapseSingleChildRoot(node: RopeNode): RopeNode {
  let cur = node
  while (!cur.isLeaf && cur.children.length === 1) {
    cur = cur.children[0]
  }
  return cur
}

function wrapHeight(nodes: RopeNode[], height: number): RopeNode {
  let cur = nodes
  let h = height
  while (cur.length > 1) {
    h++
    cur = buildBranchNodes(h, cur)
  }
  return collapseSingleChildRoot(cur[0])
}

/** Persistent concat of two balanced RopeNodes of arbitrary heights in O(|h1 - h2|). */
function concatNodes(left: RopeNode | null, right: RopeNode | null): RopeNode | null {
  if (left === null) return right
  if (right === null) return left
  const merged = concatPair(left, right)
  return wrapHeight(merged, Math.max(left.height, right.height))
}

function concatPair(left: RopeNode, right: RopeNode): RopeNode[] {
  if (left.isLeaf && right.isLeaf) {
    const out: Piece[] = []
    const lp = left.pieces
    const rp = right.pieces
    for (let i = 0; i < lp.length; i++) out.push(lp[i])
    for (let i = 0; i < rp.length; i++) appendPieceList(out, rp[i])
    return buildLeafNodes(out)
  }

  if (left.height === right.height) {
    const lc = (left as RopeBranch).children
    const rc = (right as RopeBranch).children
    // Merge seam children to coalesce adjacent/small pieces across the boundary.
    const seam = concatPair(lc[lc.length - 1], rc[0])
    const combined = new Array<RopeNode>(lc.length - 1 + seam.length + rc.length - 1)
    let w = 0
    for (let i = 0; i < lc.length - 1; i++) combined[w++] = lc[i]
    for (let i = 0; i < seam.length; i++) combined[w++] = seam[i]
    for (let i = 1; i < rc.length; i++) combined[w++] = rc[i]
    return buildBranchNodes(left.height, combined)
  }

  if (left.height > right.height) {
    const lc = (left as RopeBranch).children
    const mergedRight = concatPair(lc[lc.length - 1], right)
    const combined = new Array<RopeNode>(lc.length - 1 + mergedRight.length)
    let w = 0
    for (let i = 0; i < lc.length - 1; i++) combined[w++] = lc[i]
    for (let i = 0; i < mergedRight.length; i++) combined[w++] = mergedRight[i]
    return buildBranchNodes(left.height, combined)
  }

  const rc = (right as RopeBranch).children
  const mergedLeft = concatPair(left, rc[0])
  const combined = new Array<RopeNode>(mergedLeft.length + rc.length - 1)
  let w = 0
  for (let i = 0; i < mergedLeft.length; i++) combined[w++] = mergedLeft[i]
  for (let i = 1; i < rc.length; i++) combined[w++] = rc[i]
  return buildBranchNodes(right.height, combined)
}

/** Persistent split of `node` at UTF-16 `offset` in O(log P). */
function splitNode(node: RopeNode | null, offset: number): [RopeNode | null, RopeNode | null] {
  if (node === null) return [null, null]
  if (offset <= 0) return [null, node]
  if (offset >= node.length) return [node, null]

  if (node.isLeaf) {
    const pieces = node.pieces
    const leftPieces: Piece[] = []
    const rightPieces: Piece[] = []
    let pos = 0
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]
      const end = pos + p.length
      if (end <= offset) {
        leftPieces.push(p)
      } else if (pos >= offset) {
        rightPieces.push(p)
      } else {
        const cut = p.from + (offset - pos)
        if (cut > p.from) leftPieces.push(makePiece(p.buf, p.from, cut))
        if (cut < p.to) rightPieces.push(makePiece(p.buf, cut, p.to))
      }
      pos = end
    }
    return [
      leftPieces.length > 0 ? makeLeaf(leftPieces) : null,
      rightPieces.length > 0 ? makeLeaf(rightPieces) : null,
    ]
  }

  const kids = node.children
  let pos = 0
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]
    const end = pos + c.length
    if (offset < end) {
      const [midLeft, midRight] = splitNode(c, offset - pos)
      const leftPrefix = i > 0 ? (i === 1 ? kids[0] : makeBranch(node.height, kids.slice(0, i))) : null
      const rightCount = kids.length - (i + 1)
      const rightSuffix =
        rightCount > 0 ? (rightCount === 1 ? kids[i + 1] : makeBranch(node.height, kids.slice(i + 1))) : null
      return [concatNodes(leftPrefix, midLeft), concatNodes(midRight, rightSuffix)]
    }
    if (offset === end) {
      const left = i === 0 ? kids[0] : makeBranch(node.height, kids.slice(0, i + 1))
      const rem = kids.length - (i + 1)
      const right = rem === 0 ? null : rem === 1 ? kids[i + 1] : makeBranch(node.height, kids.slice(i + 1))
      return [left, right]
    }
    pos = end
  }
  return [node, null]
}

// ─── Lazy CRLF-exact Line-Break Monoid ────────────────────────────────────────

function countBreaksInPiece(p: Piece): number {
  if (p._breaks >= 0) return p._breaks
  const text = p.buf.text
  if (p.length <= SMALL_LINE_SCAN && !p.buf.hasLineStarts) {
    let breaks = 0
    for (let i = p.from; i < p.to; i++) {
      const c = text.charCodeAt(i)
      if (c === LF) breaks++
      else if (c === CR) {
        breaks++
        if (i + 1 < p.to && text.charCodeAt(i + 1) === LF) i++
      }
    }
    return (p._breaks = breaks)
  }
  const starts = p.buf.lineStarts
  const lo = upperBound(starts, p.from)
  const hi = upperBound(starts, p.to)
  let breaks = hi - lo
  if (p.endsWithCR && p.to < text.length && text.charCodeAt(p.to) === LF) {
    breaks++
  }
  return (p._breaks = breaks)
}

function getNodeBreaks(node: RopeNode): number {
  if (node._breaks >= 0) return node._breaks
  let total = 0
  if (node.isLeaf) {
    const pieces = node.pieces
    for (let i = 0; i < pieces.length; i++) {
      total += countBreaksInPiece(pieces[i])
      if (i > 0 && pieces[i - 1].endsWithCR && pieces[i].startsWithLF) total--
    }
  } else {
    const kids = node.children
    for (let i = 0; i < kids.length; i++) {
      total += getNodeBreaks(kids[i])
      if (i > 0 && kids[i - 1].endsWithCR && kids[i].startsWithLF) total--
    }
  }
  return (node._breaks = total)
}

/**
 * Relative offset inside `p` immediately after its `k`-th completed line break (1-based).
 * `k` must satisfy `1 <= k <= countBreaksInPiece(p)`.
 */
function pieceNthBreakEnd(p: Piece, k: number): number {
  const text = p.buf.text
  if (p.length <= SMALL_LINE_SCAN && !p.buf.hasLineStarts) {
    let seen = 0
    for (let i = p.from; i < p.to; i++) {
      const c = text.charCodeAt(i)
      if (c === LF) {
        if (++seen === k) return i + 1 - p.from
      } else if (c === CR) {
        if (i + 1 < p.to && text.charCodeAt(i + 1) === LF) i++
        if (++seen === k) return i + 1 - p.from
      }
    }
    return p.length
  }
  const starts = p.buf.lineStarts
  const lo = upperBound(starts, p.from)
  const hi = upperBound(starts, p.to)
  const normal = hi - lo
  if (k <= normal) return starts[lo + k - 1] - p.from
  return p.length
}

/**
 * Number of completed line breaks inside `p` whose end offset is `<= relOffset`.
 * When `rightStartsWithLF` is true and `p.endsWithCR`, the trailing `\r` pairs with
 * the next piece's leading `\n` and does not complete inside `p`.
 */
function pieceBreaksAtOrBefore(p: Piece, relOffset: number, rightStartsWithLF: boolean): number {
  if (relOffset <= 0) return 0
  const maxBreaks = countBreaksInPiece(p) - (p.endsWithCR && rightStartsWithLF ? 1 : 0)
  if (maxBreaks <= 0) return 0
  if (relOffset >= p.length) return maxBreaks

  const text = p.buf.text
  if (p.length <= SMALL_LINE_SCAN && !p.buf.hasLineStarts) {
    let breaks = 0
    const limit = p.from + relOffset
    for (let i = p.from; i < limit; i++) {
      const c = text.charCodeAt(i)
      if (c === LF) {
        breaks++
      } else if (c === CR) {
        if (i + 1 < p.to && text.charCodeAt(i + 1) === LF) {
          if (i + 2 <= limit) {
            breaks++
            i++
          } else {
            break
          }
        } else {
          breaks++
        }
      }
    }
    return breaks > maxBreaks ? maxBreaks : breaks
  }

  const starts = p.buf.lineStarts
  const lo = upperBound(starts, p.from)
  const hi = upperBound(starts, p.from + relOffset)
  let breaks = hi - lo
  // If `relOffset` lands at `p.from + relOffset` right after a `\r` whose `\n` is at `p.to` (outside `p`),
  // that `\r` only completes at `relOffset === p.length` (already handled above).
  if (breaks > maxBreaks) breaks = maxBreaks
  return breaks
}

// ─── EditedText (Persistent B-Tree PieceTree) ─────────────────────────────────

/**
 * Persistent B-Tree PieceTree / Rope over UTF-16 string slices.
 *
 * Replaces the old 24-piece flat list that flattened the entire document every
 * 24 keystrokes. Every edit, slice, char lookup, and line/column query runs in
 * O(log_32 P) without ever flattening the full document on the hot path.
 */
export class EditedText {
  private flat: string | undefined

  private constructor(
    private readonly root: RopeNode | null,
    readonly length: number,
    flat?: string,
  ) {
    this.flat = flat
  }

  /** Wrap an immutable string in a 1-piece PieceTree with zero copy (`toString()` is O(1)). */
  static from(text: string): EditedText {
    if (text.length === 0) return new EditedText(null, 0, '')
    const piece = makePiece(new SourceBuffer(text, false), 0, text.length)
    return new EditedText(makeLeaf([piece]), text.length, text)
  }

  /** Exact equality without flattening either reader to compare it. */
  static equals(a: SourceReader, b: SourceReader): boolean {
    if (a === b) return true
    if (a.length !== b.length) return false
    if (a.length === 0) return true
    const aFlat = typeof a === 'string' ? a : a.flat
    const bFlat = typeof b === 'string' ? b : b.flat
    if (aFlat !== undefined && bFlat !== undefined) return aFlat === bFlat
    const left = typeof a === 'string' ? EditedText.from(a) : a
    const right = typeof b === 'string' ? EditedText.from(b) : b
    return commonRopeEdge(left.root!, right.root!, a.length, false, true) === a.length
  }

  /** Exact matching edges without materializing either reader. */
  static commonPrefixSuffix(a: SourceReader, b: SourceReader, slidePureEditsLeft = false): ReturnType<typeof commonPrefixSuffix> {
    const shared = Math.min(a.length, b.length)
    if (a === b || shared === 0) return { prefix: shared, suffixStartA: a.length, suffixStartB: b.length }
    if (typeof a === 'string' && typeof b === 'string') return commonPrefixSuffix(a, b, slidePureEditsLeft)
    const left = typeof a === 'string' ? EditedText.from(a) : a
    const right = typeof b === 'string' ? EditedText.from(b) : b
    const prefix = commonRopeEdge(left.root!, right.root!, shared, false)
    const suffix = prefix === a.length && prefix === b.length ? 0 :
      commonRopeEdge(left.root!, right.root!, slidePureEditsLeft ? shared : shared - prefix, true)
    return { prefix: Math.min(prefix, shared - suffix), suffixStartA: a.length - suffix, suffixStartB: b.length - suffix }
  }

  /** Number of leaves/pieces currently stored in the tree (diagnostic / tests). */
  get pieceCount(): number {
    if (this.root === null) return 0
    let count = 0
    const visit = (node: RopeNode): void => {
      if (node.isLeaf) {
        count += node.pieces.length
        return
      }
      const kids = node.children
      for (let i = 0; i < kids.length; i++) visit(kids[i])
    }
    visit(this.root)
    return count
  }

  /** Tree height (0 for empty or single leaf). */
  get height(): number {
    return this.root?.height ?? 0
  }

  /** Whether a flat string copy has been materialized (for tests asserting zero-flatten hot paths). */
  get isMaterialized(): boolean {
    return this.flat !== undefined
  }

  /**
   * Persistent UTF-16 range replacement in O(log P). Never flattens the document.
   * `_maxPieces` is retained for signature compatibility only.
   */
  static replace(
    source: SourceReader,
    from: number,
    to: number,
    text: string,
    _maxPieces?: number,
  ): SourceReader {
    const oldLen = source.length
    const f = from < 0 ? 0 : from > oldLen ? oldLen : from
    const t = to < f ? f : to > oldLen ? oldLen : to
    const newLen = oldLen - (t - f) + text.length
    if (newLen === 0) return ''

    const baseRoot: RopeNode | null =
      typeof source === 'string'
        ? source.length === 0
          ? null
          : makeLeaf([makePiece(new SourceBuffer(source, false), 0, source.length)])
        : source.root

    const inserted = text.length > 0 ? makePiece(new SourceBuffer(text, true), 0, text.length) : null
    if (baseRoot?.isLeaf && Number.isInteger(f) && Number.isInteger(t)) {
      // Most typing edits touch a single leaf. Build its pieces once rather
      // than constructing an intermediate prefix, remainder and suffix.
      const pieces = baseRoot.pieces
      let pos = 0
      let i = 0
      const out: Piece[] = []
      for (; i < pieces.length; i++) {
        const p = pieces[i]
        if (pos + p.length > f) {
          if (pos < f) out.push(makePiece(p.buf, p.from, p.from + f - pos))
          break
        }
        out.push(p)
        pos += p.length
      }
      if (inserted) appendPieceList(out, inserted)
      for (; i < pieces.length; i++) {
        const p = pieces[i]
        if (pos + p.length > t) {
          appendPieceList(out, pos < t ? makePiece(p.buf, p.from + t - pos, p.to) : p)
        }
        pos += p.length
      }
      const next = out.length <= LEAF_MAX ? makeLeaf(out) : wrapHeight(buildLeafNodes(out), 0)
      return new EditedText(next, newLen)
    }

    const [prefix, rest] = splitNode(baseRoot, f)
    const [, suffix] = splitNode(rest, t - f)
    const mid = inserted ? makeLeaf([inserted]) : null
    const nextRoot = concatNodes(concatNodes(prefix, mid), suffix)
    if (nextRoot === null) return ''
    return new EditedText(nextRoot, newLen)
  }

  /** Number of lines (1 + number of line breaks). O(log P) after base buffer line index is warm. */
  get lineCount(): number {
    return this.root === null ? 1 : getNodeBreaks(this.root) + 1
  }

  /** Start offset of 0-based `line` in O(log P). */
  getLineStart(line: number): number {
    if (line <= 0 || this.root === null) return 0
    const totalBreaks = getNodeBreaks(this.root)
    if (line > totalBreaks) return this.length

    let node: RopeNode = this.root
    let targetBreak = line // 1-based break index
    let baseOffset = 0
    let rightStartsWithLF = false

    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        const childRightLF: boolean = i + 1 < kids.length ? kids[i + 1].startsWithLF : rightStartsWithLF
        const completed = getNodeBreaks(c) - (c.endsWithCR && childRightLF ? 1 : 0)
        if (targetBreak <= completed) {
          node = c
          rightStartsWithLF = childRightLF
          break
        }
        targetBreak -= completed
        baseOffset += c.length
      }
    }

    const pieces = node.pieces
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]
      const pieceRightLF = i + 1 < pieces.length ? pieces[i + 1].startsWithLF : rightStartsWithLF
      const completed = countBreaksInPiece(p) - (p.endsWithCR && pieceRightLF ? 1 : 0)
      if (targetBreak <= completed) {
        return baseOffset + pieceNthBreakEnd(p, targetBreak)
      }
      targetBreak -= completed
      baseOffset += p.length
    }
    return this.length
  }

  /** 0-based `{ line, character }` for UTF-16 `offset` in O(log P). */
  positionAt(offset: number): { line: number; character: number } {
    if (offset <= 0 || this.root === null) return { line: 0, character: 0 }
    const at = offset > this.length ? this.length : offset

    let node: RopeNode = this.root
    let rem = at
    let line = 0
    let rightStartsWithLF = false

    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        const childRightLF: boolean = i + 1 < kids.length ? kids[i + 1].startsWithLF : rightStartsWithLF
        if (rem < c.length || i === kids.length - 1) {
          node = c
          rightStartsWithLF = childRightLF
          break
        }
        rem -= c.length
        line += getNodeBreaks(c) - (c.endsWithCR && childRightLF ? 1 : 0)
      }
    }

    const pieces = node.pieces
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]
      const pieceRightLF = i + 1 < pieces.length ? pieces[i + 1].startsWithLF : rightStartsWithLF
      if (rem < p.length || i === pieces.length - 1) {
        line += pieceBreaksAtOrBefore(p, rem, pieceRightLF)
        break
      }
      rem -= p.length
      line += countBreaksInPiece(p) - (p.endsWithCR && pieceRightLF ? 1 : 0)
    }

    const lineStart = line === 0 ? 0 : this.getLineStart(line)
    return { line, character: at - lineStart }
  }

  slice(from: number, to = this.length): string {
    let f = from < 0 ? Math.max(0, this.length + from) : from
    let t = to < 0 ? Math.max(0, this.length + to) : to
    if (f < 0) f = 0
    if (t > this.length) t = this.length
    if (f >= t || this.root === null) return ''
    if (this.flat !== undefined) return this.flat.slice(f, t)

    // Fast path: collect slices strictly intersecting [f, t) in O(log P + outLen).
    const parts: string[] = []
    const collect = (node: RopeNode, nodeStart: number): void => {
      if (node.isLeaf) {
        let pos = nodeStart
        const pieces = node.pieces
        for (let i = 0; i < pieces.length; i++) {
          const p = pieces[i]
          const end = pos + p.length
          if (end > f && pos < t) {
            const left = p.from + (f > pos ? f - pos : 0)
            const right = p.from + (t < end ? t - pos : p.length)
            parts.push(p.buf.text.slice(left, right))
          }
          pos = end
          if (pos >= t) break
        }
        return
      }
      let pos = nodeStart
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        const end = pos + c.length
        if (end > f) {
          if (pos >= t) break
          collect(c, pos)
        }
        pos = end
      }
    }
    collect(this.root, 0)
    return parts.length === 1 ? parts[0] : parts.join('')
  }

  charCodeAt(offset: number): number {
    if (offset < 0 || offset >= this.length || this.root === null) return NaN
    if (this.flat !== undefined) return this.flat.charCodeAt(offset)
    let node: RopeNode = this.root
    let rem = offset
    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (rem < c.length) {
          node = c
          break
        }
        rem -= c.length
      }
    }
    const pieces = node.pieces
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]
      if (rem < p.length) return p.buf.text.charCodeAt(p.from + rem)
      rem -= p.length
    }
    return NaN
  }

  charAt(offset: number): string {
    const code = this.charCodeAt(offset)
    return Number.isNaN(code) ? '' : String.fromCharCode(code)
  }

  indexOf(character: string, from = 0): number {
    const needleLen = character.length
    const start = from < 0 ? 0 : from
    if (needleLen === 0) return start > this.length ? this.length : start
    if (this.root === null || this.length === 0 || needleLen > this.length || start > this.length - needleLen) return -1
    if (this.flat !== undefined) return this.flat.indexOf(character, start)

    if (needleLen === 1) {
      const search = (node: RopeNode, nodeStart: number): number => {
        if (node.isLeaf) {
          let pos = nodeStart
          const pieces = node.pieces
          for (let i = 0; i < pieces.length; i++) {
            const p = pieces[i]
            const end = pos + p.length
            if (end > start) {
              const localFrom = p.from + (start > pos ? start - pos : 0)
              const hit = p.buf.text.indexOf(character, localFrom)
              if (hit !== -1 && hit < p.to) return pos + (hit - p.from)
            }
            pos = end
          }
          return -1
        }
        let pos = nodeStart
        const kids = node.children
        for (let i = 0; i < kids.length; i++) {
          const c = kids[i]
          const end = pos + c.length
          if (end > start) {
            const hit = search(c, pos)
            if (hit !== -1) return hit
          }
          pos = end
        }
        return -1
      }
      return search(this.root, 0)
    }

    // Streaming multi-char search across pieces with an O(needleLen) seam buffer (zero rope flattening!).
    const overlap = needleLen - 1
    let carry = ''
    let carryStart = 0
    const searchMulti = (node: RopeNode, nodeStart: number): number => {
      if (node.isLeaf) {
        let pos = nodeStart
        const pieces = node.pieces
        for (let i = 0; i < pieces.length; i++) {
          const p = pieces[i]
          const end = pos + p.length
          if (end > start) {
            const skip = start > pos ? start - pos : 0
            const localFrom = p.from + skip
            const segStart = pos + skip
            const segLen = p.to - localFrom
            if (carry.length > 0) {
              const headLen = segLen < overlap ? segLen : overlap
              const seam = carry + p.buf.text.slice(localFrom, localFrom + headLen)
              const seamHit = seam.indexOf(character)
              if (seamHit !== -1) return carryStart + seamHit
            }
            if (segLen >= needleLen) {
              const hit = p.buf.text.indexOf(character, localFrom)
              if (hit !== -1 && hit + needleLen <= p.to) return pos + (hit - p.from)
            }
            if (segLen >= overlap) {
              carry = p.buf.text.slice(p.to - overlap, p.to)
              carryStart = end - overlap
            } else {
              const combined = carry + p.buf.text.slice(localFrom, p.to)
              if (combined.length > overlap) {
                const drop = combined.length - overlap
                carry = combined.slice(drop)
                carryStart = (carry.length > 0 ? carryStart : segStart) + drop
              } else {
                if (carry.length === 0) carryStart = segStart
                carry = combined
              }
            }
          }
          pos = end
        }
        return -1
      }
      let pos = nodeStart
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        const end = pos + c.length
        if (end > start) {
          const hit = searchMulti(c, pos)
          if (hit !== -1) return hit
        }
        pos = end
      }
      return -1
    }
    return searchMulti(this.root, 0)
  }

  lastIndexOf(character: string, from = this.length - 1): number {
    const needleLen = character.length
    if (needleLen === 0) return from < 0 ? 0 : from > this.length ? this.length : from
    if (this.root === null || this.length === 0 || needleLen > this.length) return -1
    if (needleLen === 1) {
      const clamped = from < 0 ? -1 : from >= this.length ? this.length - 1 : from
      if (clamped < 0) return -1
      if (this.flat !== undefined) return this.flat.lastIndexOf(character, clamped)

      const search = (node: RopeNode, nodeStart: number): number => {
        if (node.isLeaf) {
          const pieces = node.pieces
          let end = nodeStart + node.length
          for (let i = pieces.length - 1; i >= 0; i--) {
            const p = pieces[i]
            const start = end - p.length
            if (clamped >= start) {
              const localMax = Math.min(p.to - 1, p.from + (clamped - start))
              const hit = p.buf.text.lastIndexOf(character, localMax)
              if (hit >= p.from) return start + (hit - p.from)
            }
            end = start
          }
          return -1
        }
        const kids = node.children
        let end = nodeStart + node.length
        for (let i = kids.length - 1; i >= 0; i--) {
          const c = kids[i]
          const start = end - c.length
          if (clamped >= start) {
            const hit = search(c, start)
            if (hit !== -1) return hit
          }
          end = start
        }
        return -1
      }
      return search(this.root, 0)
    }

    const maxStart = this.length - needleLen
    const clamped = from < 0 ? 0 : from > maxStart ? maxStart : from
    if (this.flat !== undefined) return this.flat.lastIndexOf(character, clamped)

    // Streaming reverse multi-char search across pieces with an O(needleLen) seam buffer (zero flattening!).
    const overlap = needleLen - 1
    const maxEndExclusive = clamped + needleLen
    let rightCarry = ''
    const searchMultiReverse = (node: RopeNode, nodeStart: number): number => {
      if (node.isLeaf) {
        const pieces = node.pieces
        let end = nodeStart + node.length
        for (let i = pieces.length - 1; i >= 0; i--) {
          const p = pieces[i]
          const start = end - p.length
          if (start < maxEndExclusive) {
            const effEnd = end < maxEndExclusive ? end : maxEndExclusive
            const effLen = effEnd - start
            const localEnd = p.from + effLen
            if (rightCarry.length > 0 && effEnd === end) {
              const tailLen = effLen < overlap ? effLen : overlap
              const seamStart = effEnd - tailLen
              const seam = p.buf.text.slice(localEnd - tailLen, localEnd) + rightCarry
              const seamMax = Math.min(seam.length - needleLen, clamped - seamStart)
              if (seamMax >= 0) {
                const seamHit = seam.lastIndexOf(character, seamMax)
                if (seamHit !== -1) return seamStart + seamHit
              }
            }
            if (effLen >= needleLen) {
              const maxLocalStart = p.from + Math.min(effLen - needleLen, clamped - start)
              if (maxLocalStart >= p.from) {
                const hit = p.buf.text.lastIndexOf(character, maxLocalStart)
                if (hit >= p.from) return start + (hit - p.from)
              }
            }
            if (effLen >= overlap) {
              rightCarry = p.buf.text.slice(p.from, p.from + overlap)
            } else {
              rightCarry = (p.buf.text.slice(p.from, localEnd) + rightCarry).slice(0, overlap)
            }
          }
          end = start
        }
        return -1
      }
      const kids = node.children
      let end = nodeStart + node.length
      for (let i = kids.length - 1; i >= 0; i--) {
        const c = kids[i]
        const start = end - c.length
        if (start < maxEndExclusive) {
          const hit = searchMultiReverse(c, start)
          if (hit !== -1) return hit
        }
        end = start
      }
      return -1
    }
    return searchMultiReverse(this.root, 0)
  }

  /**
   * Visit every backing buffer span `[from, to)` in document order without
   * slicing or materializing a flattened string.
   */
  forEachChunk(cb: (text: string, from: number, to: number) => void): void {
    if (this.length === 0) return
    if (this.flat !== undefined) {
      cb(this.flat, 0, this.flat.length)
      return
    }
    const root = this.root
    if (root === null) return
    const visit = (node: RopeNode): void => {
      if (node.isLeaf) {
        const pieces = node.pieces
        for (let i = 0; i < pieces.length; i++) {
          const p = pieces[i]
          if (p.length > 0) cb(p.buf.text, p.from, p.to)
        }
        return
      }
      const kids = node.children
      for (let i = 0; i < kids.length; i++) visit(kids[i])
    }
    visit(root)
  }

  /**
   * Pre-compute `SourceBuffer.lineStarts` for any large backing buffer so the
   * first `positionAt()`/`offsetAt()` query pays 0 ms cold-index cost.
   */
  prewarmLineIndex(): void {
    const root = this.root
    if (root === null) return
    const visit = (node: RopeNode): void => {
      if (node.isLeaf) {
        const pieces = node.pieces
        for (let i = 0; i < pieces.length; i++) {
          const p = pieces[i]
          if (p.length > SMALL_LINE_SCAN && !p.buf.hasLineStarts) {
            void p.buf.lineStarts
          }
        }
        return
      }
      const kids = node.children
      for (let i = 0; i < kids.length; i++) visit(kids[i])
    }
    visit(root)
  }

  toString(): string {
    return (this.flat ??= this.slice(0, this.length))
  }
}
