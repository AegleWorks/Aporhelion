import { createBBCodeScanner } from '../Lexer/BBCodeLexer'
import { buildGreenSumFromLeaves, SUM_TREE_THRESHOLD, type GreenSumLeaf } from '../Syntax/ChildSumTree'
import {
  computeStructuralSelfFlags,
  defaultSelfExportFlags,
  GREEN_EXPORT_FLAGS_MASK,
  GREEN_FLAG_HAS_CROSSING,
  greenNodeOwned,
  isLandmarkKind,
  GreenNode,
} from '../Syntax/GreenNode'
import { isCountedBlockKind } from '../Syntax/blockKinds'
import { rememberNativeFragmentRow } from '../Syntax/ResidentSyntax'
import { rememberFrame, rememberNeutralTag, type FrameCheckpoint } from './FrameCheckpoints'
import { parseTokensWithOutput, type ParserOutput, type ParseOptions } from './Parser'
import { blockBoundaryKind, closesBlockBoundary } from './BlockBoundaries'

/** Closed parser nodes in postorder. Frames refer to rows by number. */
export class NativeBBCodeSyntax implements ParserOutput<number> {
  readonly kinds: string[] = []
  readonly texts: string[] = []
  readonly children: number[] = []
  readonly frames = new Map<number, { tag: string; points?: readonly FrameCheckpoint[] }>()
  private readonly neutralRows = new Set<number>()
  kindIds!: Uint32Array
  widths!: Uint32Array
  leading!: Uint32Array
  trailing!: Uint32Array
  firstChild!: Uint32Array
  childCounts!: Uint32Array
  sizes!: Uint32Array
  blocks!: Uint32Array
  landmarks!: Uint32Array
  flags!: Uint32Array
  private readonly kindIndex = new Map<string, number>()
  private count = 0

  constructor(sourceWidth: number) {
    this.resize(Math.max(32, Math.min(65_536, sourceWidth >>> 4)))
  }

  private resize(capacity: number): void {
    const old = [this.kindIds, this.widths, this.leading, this.trailing, this.firstChild, this.childCounts,
      this.sizes, this.blocks, this.landmarks, this.flags]
    const buffer = new ArrayBuffer(capacity * old.length * Uint32Array.BYTES_PER_ELEMENT)
    const columns = old.map((previous, index) => {
      const view = new Uint32Array(buffer, index * capacity * Uint32Array.BYTES_PER_ELEMENT, capacity)
      if (previous) view.set(previous)
      return view
    })
    const [kinds, widths, leading, trailing, first, counts, sizes, blocks, landmarks, flags] = columns
    this.kindIds = kinds
    this.widths = widths
    this.leading = leading
    this.trailing = trailing
    this.firstChild = first
    this.childCounts = counts
    this.sizes = sizes
    this.blocks = blocks
    this.landmarks = landmarks
    this.flags = flags
  }

  kind(node: number): string { return this.kinds[this.kindIds[node]] }
  text(node: number): string { return this.texts[node] }
  width(node: number): number { return this.widths[node] }
  innerWidth(node: number): number { return this.widths[node] - this.leading[node] - this.trailing[node] }

  node(kind: string, text: string, children: number[], leading: number, trailing: number, flags: number): number {
    const firstChild = this.children.length
    let width = leading + trailing
    let size = 1
    let blocks = isCountedBlockKind(kind)
    let landmarks = isLandmarkKind(kind)
    let childFlags = 0
    let colors = 0
    for (const child of children) {
      this.children.push(child)
      width += this.widths[child]
      size += this.sizes[child]
      blocks += this.blocks[child]
      landmarks += this.landmarks[child]
      childFlags |= this.flags[child]
      if (colors < 3 && this.kind(child) === 'color') colors++
    }

    const selfExport = flags < 0 ? defaultSelfExportFlags(kind, text, width - leading - trailing) : flags & GREEN_EXPORT_FLAGS_MASK
    const cleanUrlBody = kind === 'url' && children.length < SUM_TREE_THRESHOLD
      ? () => this.cleanLinkChildren(firstChild, children.length) : undefined
    let summary = childFlags | selfExport |
      computeStructuralSelfFlags(kind, text, children.length, childFlags, colors, null, cleanUrlBody)
    const last = children[children.length - 1]
    if (trailing > 0 && last !== undefined && this.leading[last] > 0 && this.trailing[last] === 0) {
      summary |= GREEN_FLAG_HAS_CROSSING
    }
    return this.append(kind, text, width, leading, trailing, firstChild, children.length, size, blocks, landmarks, summary)
  }

  leaf(kind: string, text: string, width: number): number {
    const flags = defaultSelfExportFlags(kind, text, width) | computeStructuralSelfFlags(kind, text, 0, 0, 0, null)
    return this.append(kind, text, width, 0, 0, 0, 0, 1, isCountedBlockKind(kind), isLandmarkKind(kind), flags)
  }

  neutral(text: string): number {
    const row = this.leaf('text', text, text.length)
    this.neutralRows.add(row)
    return row
  }

  frame(node: number, tag: string, points?: readonly FrameCheckpoint[]): number {
    this.frames.set(node, { tag, points: points && points.length >= 2 ? points : undefined })
    return node
  }

  paragraphFrame(node: number, points: readonly FrameCheckpoint[]): number {
    return this.frame(node, '', points)
  }

  /** Compatibility view of just the fragment the incremental parser asked for. */
  projectFragment(row: number, retainEditedRows = false, deferWide = false): GreenNode {
    const first = this.firstChild[row]
    const count = this.childCounts[row]
    const children = new Array<GreenNode>(count)
    for (let i = 0; i < count; i++) {
      const childRow = this.children[first + i]
      const child = deferWide ? this.projectPreview(childRow) : this.projectFragment(childRow)
      children[i] = child
      if (retainEditedRows) rememberNativeFragmentRow(child, this, childRow)
    }
    const node = greenNodeOwned(
      this.kind(row), this.texts[row], children, this.leading[row], this.trailing[row], this.innerWidth(row), this.flags[row],
    )
    const frame = this.frames.get(row)
    if (frame) rememberFrame(node, frame.tag, frame.points)
    if (this.neutralRows.has(row)) rememberNeutralTag(node)
    return node
  }

  /** Project a wide parent without building the subtrees outside the mounted span. */
  projectPreview(row: number): GreenNode {
    const count = this.childCounts[row]
    if (count < SUM_TREE_THRESHOLD) return this.projectFragment(row, false, true)
    const leaves: GreenSumLeaf[] = []
    const first = this.firstChild[row]
    for (let from = first; from < first + count; from += 64) {
      leaves.push(this.previewLeaf(from, Math.min(64, first + count - from)))
    }
    const node = GreenNode.fromSumTree(this.kind(row), this.texts[row], buildGreenSumFromLeaves(leaves),
      this.leading[row], this.trailing[row], this.flags[row])
    const frame = this.frames.get(row)
    if (frame) rememberFrame(node, frame.tag, frame.points)
    return node
  }

  hasDirectChild(row: number, kind: string): boolean {
    const id = this.kindIndex.get(kind)
    if (id === undefined) return false
    const from = this.firstChild[row]
    const to = from + this.childCounts[row]
    for (let i = from; i < to; i++) {
      if (this.kindIds[this.children[i]] === id) return true
    }
    return false
  }

  private previewLeaf(from: number, count: number): GreenSumLeaf {
    const offsets = new Uint32Array(count + 1)
    const rowOffsets = new Uint32Array(count + 1)
    let width = 0
    let blockCount = 0
    let nodeCount = 0
    let landmarkCount = 0
    let directColors = 0
    let syntaxFlags = 0
    let lineBreaks = 0
    let firstBoundary = 0
    let lastBoundary = 0
    let boundaries = 0
    for (let i = 0; i < count; i++) {
      const child = this.children[from + i]
      const kind = this.kind(child)
      width += this.widths[child]
      blockCount += this.blocks[child]
      nodeCount += this.sizes[child]
      landmarkCount += this.landmarks[child]
      if (kind === 'color' && directColors < 3) directColors++
      syntaxFlags |= this.flags[child]
      if (lineBreaks >= 0) {
        if (kind === 'spacing' || kind === 'empty_line') lineBreaks++
        else if (kind !== 'paragraph' && kind !== 'text') lineBreaks = -1
      }
      const boundary = blockBoundaryKind(kind)
      if (i === 0) firstBoundary = boundary
      else if (closesBlockBoundary(lastBoundary, boundary)) boundaries++
      lastBoundary = boundary
      offsets[i + 1] = width
      rowOffsets[i + 1] = nodeCount
    }
    const slots = new Array<GreenNode>(count)
    const at = (i: number) => slots[i] ??= this.projectPreview(this.children[from + i])
    return {
      height: 0, count, width, lineBreaks, blockCount, nodeCount, landmarkCount, directColors, syntaxFlags,
      firstBoundary, lastBoundary, boundaries,
      indexed: { at, offsetAt: i => offsets[i], rowOffsetAt: i => rowOffsets[i] },
      get items() {
        for (let i = 0; i < count; i++) at(i)
        return slots
      },
    }
  }

  private append(
    kind: string, text: string, width: number, leading: number, trailing: number, first: number, count: number,
    size: number, blocks: number, landmarks: number, flags: number,
  ): number {
    let id = this.kindIndex.get(kind)
    if (id === undefined) {
      id = this.kinds.length
      this.kindIndex.set(kind, id)
      this.kinds.push(kind)
    }
    const node = this.count++
    if (node === this.widths.length) this.resize(node * 2)
    this.kindIds[node] = id
    this.texts.push(text)
    this.widths[node] = width
    this.leading[node] = leading
    this.trailing[node] = trailing
    this.firstChild[node] = first
    this.childCounts[node] = count
    this.sizes[node] = size
    this.blocks[node] = blocks
    this.landmarks[node] = landmarks
    this.flags[node] = flags
    return node
  }

  private cleanLinkChildren(first: number, size: number): boolean {
    let visible = false
    const walk = (from: number, count: number): boolean => {
      for (let i = from; i < from + count; i++) {
        const child = this.children[i]
        const children = this.childCounts[child]
        if (children >= SUM_TREE_THRESHOLD) return false
        const text = this.texts[child]
        const isText = this.kind(child) === 'text'
        for (let j = 0; j < text.length; j++) {
          const unit = text.charCodeAt(j)
          if (unit > 0x7f) return false
          if (isText && unit > 32) visible = true
        }
        if (children && !walk(this.firstChild[child], children)) return false
      }
      return true
    }
    return walk(first, size) && visible
  }
}

export function parseNativeBBCode(source: string, options: Omit<ParseOptions, 'interner' | 'frameResume'> = {}): {
  arena: NativeBBCodeSyntax; root: number
} {
  const arena = new NativeBBCodeSyntax(source.length)
  const scanner = createBBCodeScanner(source, { pairing: options.pairing, reuseToken: options.pairing !== 'osu' })
  return { arena, root: parseTokensWithOutput(scanner, source, options, arena) }
}
