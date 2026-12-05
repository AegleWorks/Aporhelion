/**
 * Persistent B-Tree / SumTree for wide syntax node child lists (Zed-style).
 *
 * When a `GreenNode` / `RedNode` (typically the `document` root on multi-MB
 * files) holds hundreds of thousands of children, copying a flat `Array` on
 * every keystroke costs O(N) time and memory (~15 ms at 10M chars / 177k
 * blocks). A persistent B-Tree of branching factor `B = 64` (height 3 up to
 * 262,144 children) reduces:
 *
 *   - offset lookup (`findAtOffset`)       : O(N) → O(log N) (~15 ops)
 *   - index lookup (`at`, `offsetOfIndex`) : O(N) → O(log N) (~3–64 ops)
 *   - structural splice (`splice`)         : O(N) → O(log N) (~190 ptrs copied)
 *   - Red tree reconciliation              : O(N) → O(log N) (untouched subtrees
 *     shared by reference; exact offsets derived from Green widths on read)
 *
 * Small nodes (`count < SUM_TREE_THRESHOLD`) continue using plain JS arrays
 * with zero tree overhead.
 */

import type { GreenNode } from './GreenNode'
import type { RedNode } from './RedNode'
import { blockBoundaryKind, closesBlockBoundary } from '../BBCode/BlockBoundaries'

/** Minimum child count to promote a node's children to a persistent SumTree. */
export const SUM_TREE_THRESHOLD = 256

/** Target branching factor / leaf size (power of 2 for fast division). */
const LEAF_MAX = 64
const LEAF_MIN = 24
const BRANCH_MAX = 64
const BRANCH_MIN = 24

// ─── Green SumTree ──────────────────────────────────────────────────────────

export interface GreenSumLeaf {
  readonly height: 0
  readonly count: number
  readonly width: number
  /** Number of newline leaves, or -1 when visual blocks can also split chunks. */
  readonly lineBreaks: number
  /** Total counted content blocks in this leaf's subtrees (O(1) monoid summary). */
  readonly blockCount: number
  /** Total GreenNode instances across this leaf's subtrees (O(1) monoid summary). */
  readonly nodeCount: number
  /** Total outline landmarks across this leaf's subtrees (O(1) monoid summary). */
  readonly landmarkCount: number
  /** Number of direct `color` child nodes in this leaf, capped at 3. */
  readonly directColors: number
  /** Bitwise OR of `GreenNode.syntaxFlags` across this leaf's subtrees. */
  readonly syntaxFlags: number
  /** First child's `blockBoundaryKind` (0 = empty, 1 = text, 2 = break, 3 = block). */
  readonly firstBoundary: number
  /** Last child's `blockBoundaryKind` (0 = empty, 1 = text, 2 = break, 3 = block). */
  readonly lastBoundary: number
  /** Internal block-slice boundaries strictly within this leaf (O(1) monoid). */
  readonly boundaries: number
  readonly items: readonly GreenNode[]
  /** Native pages can resolve individual children without projecting the full leaf. */
  readonly indexed?: {
    at(index: number): GreenNode
    offsetAt(index: number): number
    rowOffsetAt(index: number): number
  }
}

export interface GreenSumBranch {
  readonly height: number // >= 1
  readonly count: number
  readonly width: number
  readonly lineBreaks: number
  /** Total counted content blocks in this branch's subtrees (O(1) monoid summary). */
  readonly blockCount: number
  /** Total GreenNode instances across this branch's subtrees (O(1) monoid summary). */
  readonly nodeCount: number
  /** Total outline landmarks across this branch's subtrees (O(1) monoid summary). */
  readonly landmarkCount: number
  /** Number of direct `color` child nodes in this branch, capped at 3. */
  readonly directColors: number
  /** Bitwise OR of `GreenNode.syntaxFlags` across this branch's subtrees. */
  readonly syntaxFlags: number
  /** First descendant's `blockBoundaryKind`. */
  readonly firstBoundary: number
  /** Last descendant's `blockBoundaryKind`. */
  readonly lastBoundary: number
  /** Internal block-slice boundaries strictly within this branch (O(1) monoid). */
  readonly boundaries: number
  readonly children: readonly GreenSumNode[]
}

export type GreenSumNode = GreenSumLeaf | GreenSumBranch

function lineBreaksFor(node: GreenNode): number {
  if (node.kind === 'spacing' || node.kind === 'empty_line') return 1
  return node.kind === 'paragraph' || node.kind === 'text' ? 0 : -1
}

function makeGreenLeaf(items: readonly GreenNode[]): GreenSumLeaf {
  let width = 0
  let lineBreaks = 0
  let blockCount = 0
  let nodeCount = 0
  let landmarkCount = 0
  let directColors = 0
  let syntaxFlags = 0
  let firstBoundary = 0
  let lastBoundary = 0
  let boundaries = 0
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    width += item.width
    blockCount += item.blockCount
    nodeCount += item.nodeCount
    landmarkCount += item.landmarkCount
    if (item.kind === 'color' && directColors < 3) directColors++
    syntaxFlags |= item.syntaxFlags
    const bk = blockBoundaryKind(item.kind)
    if (i === 0) firstBoundary = bk
    else if (closesBlockBoundary(lastBoundary, bk)) boundaries++
    lastBoundary = bk
    if (lineBreaks >= 0) {
      const lines = lineBreaksFor(item)
      lineBreaks = lines < 0 ? -1 : lineBreaks + lines
    }
  }
  return {
    height: 0, count: items.length, width, lineBreaks, blockCount, nodeCount, landmarkCount, directColors, syntaxFlags,
    firstBoundary, lastBoundary, boundaries, items,
  }
}

function makeGreenBranch(height: number, children: readonly GreenSumNode[]): GreenSumBranch {
  let count = 0
  let width = 0
  let lineBreaks = 0
  let blockCount = 0
  let nodeCount = 0
  let landmarkCount = 0
  let directColors = 0
  let syntaxFlags = 0
  let firstBoundary = 0
  let lastBoundary = 0
  let boundaries = 0
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    count += child.count
    width += child.width
    blockCount += child.blockCount
    nodeCount += child.nodeCount
    landmarkCount += child.landmarkCount
    if (directColors < 3) directColors = Math.min(3, directColors + child.directColors)
    syntaxFlags |= child.syntaxFlags
    if (child.count > 0) {
      if (firstBoundary === 0) firstBoundary = child.firstBoundary
      else if (closesBlockBoundary(lastBoundary, child.firstBoundary)) boundaries++
      boundaries += child.boundaries
      lastBoundary = child.lastBoundary
    }
    if (lineBreaks >= 0) lineBreaks = child.lineBreaks < 0 ? -1 : lineBreaks + child.lineBreaks
  }
  return {
    height, count, width, lineBreaks, blockCount, nodeCount, landmarkCount, directColors, syntaxFlags,
    firstBoundary, lastBoundary, boundaries, children,
  }
}

/** Build a balanced persistent `GreenSumNode` from a flat array in O(N). */
export function buildGreenSumTree(items: readonly GreenNode[]): GreenSumNode {
  if (items.length <= LEAF_MAX) {
    return makeGreenLeaf(items.slice())
  }
  let level: GreenSumNode[] = []
  for (let i = 0; i < items.length; i += LEAF_MAX) {
    const end = Math.min(i + LEAF_MAX, items.length)
    const slice = new Array<GreenNode>(end - i)
    for (let j = i; j < end; j++) slice[j - i] = items[j]
    level.push(makeGreenLeaf(slice))
  }
  return buildGreenSumFromLeaves(level)
}

export function buildGreenSumFromLeaves(leaves: GreenSumNode[]): GreenSumNode {
  let level = leaves
  let height = 1
  while (level.length > 1) {
    const next: GreenSumNode[] = []
    for (let i = 0; i < level.length; i += BRANCH_MAX) {
      const end = Math.min(i + BRANCH_MAX, level.length)
      const slice = new Array<GreenSumNode>(end - i)
      for (let j = i; j < end; j++) slice[j - i] = level[j]
      next.push(makeGreenBranch(height, slice))
    }
    level = next
    height++
  }
  return level[0]!
}

/** Flatten a `GreenSumNode` into a newly allocated array (cold path only). */
export function flattenGreenSumTree(root: GreenSumNode): GreenNode[] {
  const out = new Array<GreenNode>(root.count)
  let w = 0
  const visit = (node: GreenSumNode): void => {
    if (node.height === 0) {
      const items = (node as GreenSumLeaf).items
      for (let i = 0; i < items.length; i++) out[w++] = items[i]
      return
    }
    const kids = (node as GreenSumBranch).children
    for (let i = 0; i < kids.length; i++) visit(kids[i])
  }
  visit(root)
  return out
}

/** Return child at `index` in O(log N). */
export function greenSumAt(root: GreenSumNode, index: number): GreenNode | undefined {
  if (index < 0 || index >= root.count) return undefined
  let node: GreenSumNode = root
  let idx = index
  while (node.height > 0) {
    const kids = (node as GreenSumBranch).children
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (idx < c.count) {
        node = c
        break
      }
      idx -= c.count
    }
  }
  const leaf = node as GreenSumLeaf
  return leaf.indexed?.at(idx) ?? leaf.items[idx]
}

function greenLeafOffset(leaf: GreenSumLeaf, index: number): number {
  if (leaf.indexed) return leaf.indexed.offsetAt(index)
  let offset = 0
  const items = leaf.items
  for (let i = 0; i < index; i++) offset += items[i].width
  return offset
}

/** Return cumulative width of items `[0 .. index)` in O(log N). */
export function greenSumOffsetOfIndex(root: GreenSumNode, index: number): number {
  if (index <= 0) return 0
  if (index >= root.count) return root.width
  let node: GreenSumNode = root
  let idx = index
  let offset = 0
  while (node.height > 0) {
    const kids = (node as GreenSumBranch).children
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (idx < c.count) {
        node = c
        break
      }
      idx -= c.count
      offset += c.width
    }
  }
  return offset + greenLeafOffset(node as GreenSumLeaf, idx)
}

/**
 * Find the first child whose end (`relStart + width`) is `>= relOffset`,
 * returning `{ index, offset }` in O(log N).
 */
export function greenSumFindAtOffset(
  root: GreenSumNode,
  relOffset: number,
): { index: number; offset: number } {
  if (root.count === 0) return { index: 0, offset: 0 }
  if (relOffset <= 0) return { index: 0, offset: 0 }
  if (relOffset > root.width) return { index: root.count, offset: root.width }
  let node: GreenSumNode = root
  let index = 0
  let offset = 0
  while (node.height > 0) {
    const kids = (node as GreenSumBranch).children
    let descended = false
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (offset + c.width >= relOffset) {
        node = c
        descended = true
        break
      }
      offset += c.width
      index += c.count
    }
    if (!descended) return { index: root.count, offset: root.width }
  }
  const leaf = node as GreenSumLeaf
  const indexed = leaf.indexed
  if (indexed) {
    for (let i = 0; i < leaf.count; i++) {
      if (offset + indexed.offsetAt(i + 1) >= relOffset) {
        return { index: index + i, offset: offset + indexed.offsetAt(i) }
      }
    }
    return { index: index + leaf.count, offset: offset + leaf.width }
  }
  const items = leaf.items
  for (let i = 0; i < items.length; i++) {
    const w = items[i].width
    if (offset + w >= relOffset) return { index: index + i, offset }
    offset += w
  }
  return { index: index + items.length, offset }
}

/** Extract `[start, end)` items in O(log N + (end - start)). */
export function greenSumSlice(root: GreenSumNode, start: number, end: number): GreenNode[] {
  const s = Math.max(0, start)
  const e = Math.min(root.count, end)
  if (e <= s) return []
  const out: GreenNode[] = []
  const collect = (node: GreenSumNode, baseIdx: number): void => {
    if (baseIdx >= e || baseIdx + node.count <= s) return
    if (node.height === 0) {
      const leaf = node as GreenSumLeaf
      const lo = Math.max(0, s - baseIdx)
      const hi = Math.min(leaf.count, e - baseIdx)
      if (leaf.indexed) {
        for (let i = lo; i < hi; i++) out.push(leaf.indexed.at(i))
      } else {
        const items = leaf.items
        for (let i = lo; i < hi; i++) out.push(items[i])
      }
      return
    }
    const kids = (node as GreenSumBranch).children
    let cur = baseIdx
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (cur >= e) break
      if (cur + c.count > s) collect(c, cur)
      cur += c.count
    }
  }
  collect(root, 0)
  return out
}

/**
 * Persistent single-element replacement at `index` in O(log N).
 * Copies only the `height + 1` nodes on the root-to-leaf path.
 */
export function greenSumReplaceAt(
  root: GreenSumNode,
  index: number,
  replacement: GreenNode,
): GreenSumNode {
  if (root.height === 0) {
    const old = (root as GreenSumLeaf).items
    const next = old.slice()
    const prevItem = old[index]
    const delta = replacement.width - prevItem.width
    const blockDelta = replacement.blockCount - prevItem.blockCount
    const nodeDelta = replacement.nodeCount - prevItem.nodeCount
    const landmarkDelta = replacement.landmarkCount - prevItem.landmarkCount
    const colorChanged = (prevItem.kind === 'color') !== (replacement.kind === 'color')
    const boundaryChanged = blockBoundaryKind(prevItem.kind) !== blockBoundaryKind(replacement.kind)
    next[index] = replacement
    const lines = lineBreaksFor(replacement)
    const previous = lineBreaksFor(prevItem)
    const clearingFlags = (prevItem.syntaxFlags & ~replacement.syntaxFlags) !== 0
    if ((previous < 0 && lines >= 0) || clearingFlags || colorChanged || boundaryChanged) return makeGreenLeaf(next)
    return {
      height: 0,
      count: root.count,
      width: root.width + delta,
      blockCount: root.blockCount + blockDelta,
      nodeCount: root.nodeCount + nodeDelta,
      landmarkCount: root.landmarkCount + landmarkDelta,
      directColors: root.directColors,
      syntaxFlags: root.syntaxFlags | replacement.syntaxFlags,
      firstBoundary: root.firstBoundary,
      lastBoundary: root.lastBoundary,
      boundaries: root.boundaries,
      items: next,
      lineBreaks: root.lineBreaks < 0 || lines < 0 ? -1 : root.lineBreaks + lines - previous,
    }
  }
  const oldKids = (root as GreenSumBranch).children
  let idx = index
  for (let i = 0; i < oldKids.length; i++) {
    const c = oldKids[i]
    if (idx < c.count) {
      const updated = greenSumReplaceAt(c, idx, replacement)
      const nextKids = oldKids.slice()
      nextKids[i] = updated
      const clearingFlags = (c.syntaxFlags & ~updated.syntaxFlags) !== 0
      const colorChanged = c.directColors !== updated.directColors
      const boundaryChanged =
        c.firstBoundary !== updated.firstBoundary ||
        c.lastBoundary !== updated.lastBoundary ||
        c.boundaries !== updated.boundaries
      if ((c.lineBreaks < 0 && updated.lineBreaks >= 0) || clearingFlags || colorChanged || boundaryChanged) {
        return makeGreenBranch(root.height, nextKids)
      }
      return {
        height: root.height,
        count: root.count,
        width: root.width + (updated.width - c.width),
        blockCount: root.blockCount + (updated.blockCount - c.blockCount),
        nodeCount: root.nodeCount + (updated.nodeCount - c.nodeCount),
        landmarkCount: root.landmarkCount + (updated.landmarkCount - c.landmarkCount),
        directColors: root.directColors,
        syntaxFlags: root.syntaxFlags | updated.syntaxFlags,
        firstBoundary: root.firstBoundary,
        lastBoundary: root.lastBoundary,
        boundaries: root.boundaries,
        lineBreaks: root.lineBreaks < 0 || updated.lineBreaks < 0 ? -1 : root.lineBreaks + updated.lineBreaks - c.lineBreaks,
        children: nextKids,
      }
    }
    idx -= c.count
  }
  return root
}

/** Split an oversized leaf into balanced leaves of at most `LEAF_MAX`. */
function splitGreenLeaves(items: readonly GreenNode[]): GreenSumLeaf[] {
  if (items.length === 0) return []
  if (items.length <= LEAF_MAX) return [makeGreenLeaf(items)]
  const parts = Math.ceil(items.length / LEAF_MAX)
  const step = Math.ceil(items.length / parts)
  const out: GreenSumLeaf[] = []
  for (let i = 0; i < items.length; i += step) {
    out.push(makeGreenLeaf(items.slice(i, Math.min(i + step, items.length))))
  }
  return out
}

/** Split an oversized branch list into balanced branches of at most `BRANCH_MAX`. */
function splitGreenBranches(height: number, kids: readonly GreenSumNode[]): GreenSumBranch[] {
  if (kids.length === 0) return []
  if (kids.length <= BRANCH_MAX) return [makeGreenBranch(height, kids)]
  const parts = Math.ceil(kids.length / BRANCH_MAX)
  const step = Math.ceil(kids.length / parts)
  const out: GreenSumBranch[] = []
  for (let i = 0; i < kids.length; i += step) {
    out.push(makeGreenBranch(height, kids.slice(i, Math.min(i + step, kids.length))))
  }
  return out
}

/**
 * Persistent range splice: replace `[from, to)` with `replacement` in O(log N + K).
 *
 * Fast-path: when `to - from === 1 && replacement.length === 1` (the 99%
 * single-keystroke edit inside an existing block), uses `greenSumReplaceAt`
 * directly with zero splitting or rebalancing.
 *
 * General path: recursively splices only the touched subtrees and splits
 * oversized nodes / collapses emptied nodes along the path.
 */
export function greenSumSplice(
  root: GreenSumNode,
  from: number,
  to: number,
  replacement: readonly GreenNode[],
): GreenSumNode {
  if (to - from === 1 && replacement.length === 1) {
    return greenSumReplaceAt(root, from, replacement[0])
  }

  // Recursive splice returning 0, 1, or more same-height nodes replacing `node`.
  const spliceRec = (
    node: GreenSumNode,
    s: number,
    e: number,
    rep: readonly GreenNode[],
  ): GreenSumNode[] => {
    if (node.height === 0) {
      const items = (node as GreenSumLeaf).items
      const next: GreenNode[] = []
      for (let i = 0; i < s; i++) next.push(items[i])
      for (let i = 0; i < rep.length; i++) next.push(rep[i])
      for (let i = e; i < items.length; i++) next.push(items[i])
      return splitGreenLeaves(next)
    }

    const kids = (node as GreenSumBranch).children
    // Find first and last child overlapping `[s, e]` (note: pure insert `s === e` lands in 1 child).
    let first = 0
    let acc = 0
    while (first < kids.length - 1 && acc + kids[first].count < s) {
      acc += kids[first].count
      first++
    }
    const firstStart = acc
    let last = first
    let lastStart = firstStart
    while (last < kids.length - 1 && lastStart + kids[last].count < e) {
      lastStart += kids[last].count
      last++
    }

    const nextKids: GreenSumNode[] = []
    for (let i = 0; i < first; i++) nextKids.push(kids[i])

    if (first === last) {
      // Entire splice falls within a single child branch — recurse with full `rep`.
      const replaced = spliceRec(kids[first], s - firstStart, e - firstStart, rep)
      for (let i = 0; i < replaced.length; i++) nextKids.push(replaced[i])
    } else {
      // Spans multiple children: trim right of `first` (inserting `rep`), drop
      // middle children completely, trim left of `last`.
      const leftRep = spliceRec(kids[first], s - firstStart, kids[first].count, rep)
      for (let i = 0; i < leftRep.length; i++) nextKids.push(leftRep[i])
      const rightRep = spliceRec(kids[last], 0, e - lastStart, [])
      for (let i = 0; i < rightRep.length; i++) nextKids.push(rightRep[i])
    }

    for (let i = last + 1; i < kids.length; i++) nextKids.push(kids[i])

    // Rebalance tiny adjacent leaves when splicing shrinks a leaf below LEAF_MIN.
    if (node.height === 1 && nextKids.length > 1) {
      const merged: GreenSumNode[] = []
      for (let i = 0; i < nextKids.length; i++) {
        const cur = nextKids[i] as GreenSumLeaf
        const prev = merged.length > 0 ? (merged[merged.length - 1] as GreenSumLeaf) : null
        if (prev && (prev.count < LEAF_MIN || cur.count < LEAF_MIN) && prev.count + cur.count <= LEAF_MAX) {
          merged[merged.length - 1] = makeGreenLeaf([...prev.items, ...cur.items])
        } else {
          merged.push(cur)
        }
      }
      return splitGreenBranches(node.height, merged)
    }

    if (node.height > 1 && nextKids.length > 1) {
      const merged: GreenSumNode[] = []
      for (let i = 0; i < nextKids.length; i++) {
        const cur = nextKids[i] as GreenSumBranch
        const prev = merged.length > 0 ? (merged[merged.length - 1] as GreenSumBranch) : null
        if (prev && (prev.count < BRANCH_MIN || cur.count < BRANCH_MIN) && prev.children.length + cur.children.length <= BRANCH_MAX) {
          merged[merged.length - 1] = makeGreenBranch(node.height - 1, [...prev.children, ...cur.children])
        } else {
          merged.push(cur)
        }
      }
      return splitGreenBranches(node.height, merged)
    }

    return splitGreenBranches(node.height, nextKids)
  }

  let nodes = spliceRec(root, from, to, replacement)
  if (nodes.length === 0) return makeGreenLeaf([])
  // Grow tree height if root split into multiple nodes.
  let h = nodes[0].height + 1
  while (nodes.length > 1) {
    nodes = splitGreenBranches(h, nodes)
    h++
  }
  // Collapse redundant single-child root branches.
  let top = nodes[0]
  while (top.height > 0 && (top as GreenSumBranch).children.length === 1) {
    top = (top as GreenSumBranch).children[0]
  }
  return top
}

function cutGreenTree(tree: GreenSumNode, index: number): [GreenSumNode | null, GreenSumNode | null] {
  if (index <= 0) return [null, tree]
  if (index >= tree.count) return [tree, null]
  if ('items' in tree) return [makeGreenLeaf(tree.items.slice(0, index)), makeGreenLeaf(tree.items.slice(index))]
  const { children } = tree
  let i = 0
  while (index > children[i].count) index -= children[i++].count
  const [left, right] = cutGreenTree(children[i], index)
  const before = children.slice(0, i)
  const after = children.slice(i + 1)
  if (left) before.push(left)
  if (right) after.unshift(right)
  return [before.length ? makeGreenBranch(tree.height, before) : null, after.length ? makeGreenBranch(tree.height, after) : null]
}

/** Join at compatible heights, copying only the two meeting spines. */
function joinGreenTrees(left: GreenSumNode, right: GreenSumNode): GreenSumNode[] {
  if (left.height === right.height) {
    if ('items' in left && 'items' in right) {
      return left.count + right.count <= LEAF_MAX ? [makeGreenLeaf([...left.items, ...right.items])] : [left, right]
    }
    const a = left as GreenSumBranch
    const b = right as GreenSumBranch
    return splitGreenBranches(left.height, [...a.children, ...b.children])
  }
  if (left.height > right.height) {
    const kids = (left as GreenSumBranch).children
    return splitGreenBranches(left.height, [...kids.slice(0, -1), ...joinGreenTrees(kids[kids.length - 1], right)])
  }
  const kids = (right as GreenSumBranch).children
  return splitGreenBranches(right.height, [...joinGreenTrees(left, kids[0]), ...kids.slice(1)])
}

function concatGreenTrees(left: GreenSumNode | null, right: GreenSumNode | null): GreenSumNode | null {
  if (!left || !right) return left ?? right
  const nodes = joinGreenTrees(left, right)
  return nodes.length === 1 ? nodes[0] : makeGreenBranch(nodes[0].height + 1, nodes)
}

function compactGreenRoot(root: GreenSumNode): GreenSumNode {
  while ('children' in root && root.children.length === 1) root = root.children[0]
  return root
}

/** Keep only the pages in a complete fragment, dropping the surrounding root. */
export function greenSumFragment(root: GreenSumNode, from: number, to: number): GreenSumNode | undefined {
  const tail = cutGreenTree(root, from)[1]
  const fragment = tail && cutGreenTree(tail, to - from)[0]
  return fragment ? compactGreenRoot(fragment) : undefined
}

/** Splice an already built fragment without flattening it back to children. */
export function greenSumSpliceTree(
  root: GreenSumNode, from: number, to: number, replacement: GreenSumNode,
): GreenSumNode {
  const [prefix, rest] = cutGreenTree(root, from)
  const suffix = rest ? cutGreenTree(rest, to - from)[1] : null
  return compactGreenRoot(concatGreenTrees(concatGreenTrees(prefix, replacement), suffix)!)
}

// ─── Red SumTree ────────────────────────────────────────────────────────────

export interface RedSumLeaf {
  readonly height: 0
  readonly green: GreenSumLeaf
  readonly items: (RedNode | undefined)[]
  readonly build?: BuildRedChild
}

export interface RedSumBranch {
  readonly height: number // >= 1
  readonly green: GreenSumBranch
  readonly children: readonly RedSumNode[]
}

type BuildRedChild = (g: GreenNode, offset: number, parent: RedNode) => RedNode

interface DeferredRedSum {
  readonly height: number
  readonly green: GreenSumNode
  readonly build: BuildRedChild
  realized?: RedSumLeaf | RedSumBranch
}

export type RedSumNode = RedSumLeaf | RedSumBranch | DeferredRedSum

export function deferRedSum(green: GreenSumNode, build: BuildRedChild): RedSumNode {
  return { height: green.height, green, build }
}

/**
 * Search ONLY already-materialized `RedNode`s inside a `RedSumNode`, skipping
 * unrealized deferred subtrees and sparse `undefined` leaf slots in O(1).
 */
export function findMaterializedRed(
  root: RedSumNode,
  predicate: (node: RedNode, rank: number) => RedNode | null,
  rank = 0,
): RedNode | null {
  const ready = 'items' in root || 'children' in root ? root : root.realized
  if (!ready) return null
  if ('items' in ready) {
    const items = ready.items
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item !== undefined) {
        const hit = predicate(item, rank + i)
        if (hit !== null) return hit
      }
    }
    return null
  }
  const kids = ready.children
  for (let i = 0; i < kids.length; i++) {
    const hit = findMaterializedRed(kids[i], predicate, rank)
    if (hit !== null) return hit
    rank += kids[i].green.count
  }
  return null
}

function realizeRedSum(node: RedSumNode): RedSumLeaf | RedSumBranch {
  if ('items' in node || 'children' in node) return node
  if (!node.realized) {
    const { green, build } = node
    node.realized = 'items' in green
      ? { height: 0, green, items: new Array(green.count), build }
      : { height: green.height, green, children: green.children.map(child => deferRedSum(child, build)) }
  }
  return node.realized
}

function readRedLeaf(leaf: RedSumLeaf, index: number, offset: number, parent: RedNode): RedNode {
  return leaf.items[index] ??= leaf.build!(leaf.green.indexed?.at(index) ?? leaf.green.items[index], offset, parent)
}

/** Locate a Green page at its old rank without visiting unrelated Red pages. */
function findRedPage(root: RedSumNode, index: number, green: GreenSumNode): RedSumNode | undefined {
  if (index < 0) return undefined
  let node = root
  while (index < node.green.count) {
    if (index === 0 && node.green === green) return node
    if (node.height <= green.height) return undefined
    const { children } = realizeRedSum(node) as RedSumBranch
    for (const child of children) {
      if (index < child.green.count) {
        node = child
        break
      }
      index -= child.green.count
    }
  }
  return undefined
}

function findExistingRed(root: RedSumNode, index: number): RedNode | undefined {
  if (index < 0 || index >= root.green.count) return undefined
  let node = root
  while (true) {
    const ready = 'items' in node || 'children' in node ? node : node.realized
    if (!ready) return undefined
    if ('items' in ready) return ready.items[index]
    for (const child of ready.children) {
      if (index < child.green.count) {
        node = child
        break
      }
      index -= child.green.count
    }
  }
}

/**
 * Build a `RedSumNode` mirroring `green` from scratch, using `buildChild` for
 * each leaf `GreenNode` with its exact absolute start offset.
 */
export function buildRedSumTree(
  green: GreenSumNode,
  startOffset: number,
  parent: RedNode,
  buildChild: BuildRedChild,
): RedSumNode {
  const buildRec = (g: GreenSumNode, baseOffset: number, baseIndex: number): RedSumNode => {
    if (g.height === 0) {
      const gItems = (g as GreenSumLeaf).items
      const items = new Array<RedNode>(gItems.length)
      let off = baseOffset
      for (let i = 0; i < gItems.length; i++) {
        const r = buildChild(gItems[i], off, parent)
        r.parent = parent
        r.setIdxCache(baseIndex + i)
        items[i] = r
        off += gItems[i].width
      }
      return { height: 0, green: g as GreenSumLeaf, items }
    }
    const gKids = (g as GreenSumBranch).children
    const kids = new Array<RedSumNode>(gKids.length)
    let off = baseOffset
    let idx = baseIndex
    for (let i = 0; i < gKids.length; i++) {
      kids[i] = buildRec(gKids[i], off, idx)
      off += gKids[i].width
      idx += gKids[i].count
    }
    return { height: g.height, green: g as GreenSumBranch, children: kids }
  }
  return buildRec(green, startOffset, 0)
}

/** Wrap an already-built flat `RedNode[]` into a `RedSumNode` mirroring `green`. */
export function wrapRedSumTree(green: GreenSumNode, nodes: readonly RedNode[], parent: RedNode): RedSumNode {
  let cursor = 0
  const wrap = (g: GreenSumNode): RedSumNode => {
    if (g.height === 0) {
      const len = (g as GreenSumLeaf).items.length
      const items = new Array<RedNode>(len)
      for (let i = 0; i < len; i++) {
        const r = nodes[cursor]
        r.parent = parent
        r.setIdxCache(cursor)
        items[i] = r
        cursor++
      }
      return { height: 0, green: g as GreenSumLeaf, items }
    }
    const gKids = (g as GreenSumBranch).children
    const kids = new Array<RedSumNode>(gKids.length)
    for (let i = 0; i < gKids.length; i++) kids[i] = wrap(gKids[i])
    return { height: g.height, green: g as GreenSumBranch, children: kids }
  }
  return wrap(green)
}

/**
 * Reconcile a new `GreenSumNode` against the previous `RedSumNode` in **O(log N)**.
 *
 * Any subtree whose `GreenSumNode` reference is identical (`g === old.green`) is
 * adopted **by reference in O(1)** — zero child iteration, zero `shiftLazy`,
 * zero `parent` rewriting. Exact offsets and `parent`/`_idxCache` links are
 * synced lazily whenever a child is actually accessed via `redSumAt`,
 * `redSumSlice`, or `flattenRedSumTree`.
 */
interface SpliceRanks { from: number; oldTo: number; newTo: number; projectRed?: boolean }

/** Same occurrences at these ranks in a pair of revisions, ordered by `from`. */
export interface SharedChildRange { from: number; to: number; oldFrom: number }

const redProjectionDepth = new WeakMap<RedSumNode, number>()
const MAX_LAZY_RED_PROJECTIONS = 12

function projectRedSplice(
  green: GreenSumNode, old: RedSumNode,
  build: BuildRedChild, edit: SpliceRanks, stats?: { adopted: number },
): RedSumNode {
  const shift = edit.oldTo - edit.newTo
  const depth = edit.projectRed ? (redProjectionDepth.get(old) ?? 0) + 1 : 0
  return projectRedByRank(green, old, build,
    (from, to) => to <= edit.from ? from : from >= edit.newTo ? from + shift : undefined,
    (from, to) => from >= edit.from && to <= edit.newTo,
    depth, green.count - (edit.newTo - edit.from), stats)
}

/** Make a fresh projection, borrowing Red occurrences from the current view. */
export function projectSharedRedChildren(
  green: GreenSumNode, old: RedSumNode, build: BuildRedChild, shared: readonly SharedChildRange[],
): RedSumNode {
  const spanAtOrAfter = (rank: number): SharedChildRange | undefined => {
    let lo = 0
    let hi = shared.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (shared[mid].to <= rank) lo = mid + 1
      else hi = mid
    }
    return shared[lo]
  }
  return projectRedByRank(green, old, build, (from, to) => {
    const span = spanAtOrAfter(from)
    return span && span.from <= from && span.to >= to ? span.oldFrom + from - span.from : undefined
  }, (from, to) => (spanAtOrAfter(from)?.from ?? Infinity) >= to, (redProjectionDepth.get(old) ?? 0) + 1, 0)
}

function projectRedByRank(
  green: GreenSumNode, old: RedSumNode, build: BuildRedChild,
  originalRank: (from: number, to: number) => number | undefined,
  entirelyNew: (from: number, to: number) => boolean,
  depth: number, estimatedAdoptions: number, stats?: { adopted: number },
): RedSumNode {
  const lazy = depth > 0 && depth <= MAX_LAZY_RED_PROJECTIONS
  const project = (page: GreenSumNode, rank: number): RedSumNode => {
    const end = rank + page.count
    if (entirelyNew(rank, end)) return deferRedSum(page, build)
    const oldRank = originalRank(rank, end)
    if (oldRank !== undefined) {
      const original = findRedPage(old, oldRank, page)
      if (original) {
        if (stats && !lazy) stats.adopted += page.count
        return original
      }
    }
    if ('items' in page) {
      const items: (RedNode | undefined)[] = new Array(page.count)
      for (let i = 0; i < page.count; i++) {
        const previous = oldRank === undefined ? originalRank(rank + i, rank + i + 1) : oldRank + i
        if (previous === undefined) continue
        const candidate = findExistingRed(old, previous)
        if (candidate?.green === page.items[i]) {
          items[i] = candidate
          if (stats && !lazy) stats.adopted++
        }
      }
      return { height: 0, green: page, items, build }
    }
    const readChildren = () => {
      let nextRank = rank
      return page.children.map(child => {
        const next = project(child, nextRank)
        nextRank += child.count
        return next
      })
    }
    if (!lazy) return { height: page.height, green: page, children: readChildren() }
    let children: RedSumNode[] | undefined
    return { height: page.height, green: page, get children() { return children ??= readChildren() } }
  }
  const result = project(green, 0)
  if (lazy) {
    redProjectionDepth.set(result, depth)
    if (stats) stats.adopted += estimatedAdoptions
  }
  return result
}

interface RedPool {
  readonly positions: Map<number, RedNode>
  readonly nodes: Map<GreenNode, RedNode[]>
}

/** Collect surviving Red nodes in reshaped branches, omitting the known deletion. */
function collectRedPool(
  nodes: readonly RedSumNode[], lo: number, hi: number, index: number, edit?: SpliceRanks,
): RedPool {
  const pool: RedPool = { positions: new Map(), nodes: new Map() }
  const visit = (node: RedSumNode, start: number): void => {
    if (edit && start >= edit.from && start + node.green.count <= edit.oldTo) return
    const ready = 'items' in node || 'children' in node ? node : node.realized
    if (!ready) return
    if ('items' in ready) {
      const items = ready.items
      for (let i = 0; i < items.length; i++) {
        if (edit && start + i >= edit.from && start + i < edit.oldTo) continue
        const r = items[i]
        if (!r) continue
        if (edit) {
          pool.positions.set(start + i, r)
          continue
        }
        const list = pool.nodes.get(r.green)
        if (list) list.push(r)
        else pool.nodes.set(r.green, [r])
      }
      return
    }
    const kids = ready.children
    for (const child of kids) {
      visit(child, start)
      start += child.green.count
    }
  }
  for (let i = lo; i <= hi; i++) {
    visit(nodes[i], index)
    index += nodes[i].green.count
  }
  return pool
}

/** Build a `RedSumNode` adopting any leaf `RedNode` whose `GreenNode` is in `pool`. */
function buildRedSumFromPool(
  green: GreenSumNode,
  startOffset: number,
  startIndex: number,
  parent: RedNode,
  pool: RedPool | null,
  buildChild: BuildRedChild,
  stats?: { adopted: number },
  edit?: SpliceRanks,
): RedSumNode {
  const oldRank = (index: number) => !edit || index < edit.from ? index
    : index < edit.newTo ? -1 : index + edit.oldTo - edit.newTo
  const buildRec = (g: GreenSumNode, baseOffset: number, baseIndex: number): RedSumNode => {
    if (g.height === 0) {
      const gItems = (g as GreenSumLeaf).items
      const items = new Array<RedNode>(gItems.length)
      let off = baseOffset
      for (let i = 0; i < gItems.length; i++) {
        const gChild = gItems[i]
        const list = edit ? undefined : pool?.nodes.get(gChild)
        const at = edit ? pool?.positions.get(oldRank(baseIndex + i)) : undefined
        let r: RedNode
        const reusable = at?.green === gChild ? at : list?.shift()
        if (reusable) {
          r = reusable
          r.setStart(off)
          if (stats) stats.adopted++
        } else {
          r = buildChild(gChild, off, parent)
        }
        r.parent = parent
        r.setIdxCache(baseIndex + i)
        items[i] = r
        off += gChild.width
      }
      return { height: 0, green: g as GreenSumLeaf, items }
    }
    const gKids = (g as GreenSumBranch).children
    const kids = new Array<RedSumNode>(gKids.length)
    let off = baseOffset
    let idx = baseIndex
    for (let i = 0; i < gKids.length; i++) {
      kids[i] = buildRec(gKids[i], off, idx)
      off += gKids[i].width
      idx += gKids[i].count
    }
    return { height: g.height, green: g as GreenSumBranch, children: kids }
  }
  return buildRec(green, startOffset, startIndex)
}

export function reconcileRedSumTree(
  newGreen: GreenSumNode,
  oldRed: RedSumNode,
  startOffset: number,
  parent: RedNode,
  buildChild: BuildRedChild,
  reuseChild: (g: GreenNode, old: RedNode, offset: number) => RedNode,
  stats?: { adopted: number },
  edit?: SpliceRanks,
): RedSumNode {
  if (
    edit &&
    (edit.projectRed ||
      newGreen.height !== oldRed.height ||
      edit.oldTo !== edit.newTo ||
      Math.max(edit.oldTo, edit.newTo) - edit.from >= SUM_TREE_THRESHOLD)
  ) {
    return projectRedSplice(newGreen, oldRed, buildChild, edit, stats)
  }
  const rec = (
    g: GreenSumNode,
    old: RedSumNode | null,
    baseOffset: number,
    baseIndex: number,
    oldBaseIndex: number,
  ): RedSumNode => {
    if (old !== null && g === old.green) {
      if (stats) stats.adopted += g.count
      return old
    }

    if (old) old = realizeRedSum(old)

    if (g.height === 0) {
      const gLeaf = g as GreenSumLeaf
      const gItems = gLeaf.items
      if (old !== null && old.height === 0) {
        const oldLeaf = old as RedSumLeaf
        const oItems = oldLeaf.items
        const oldGreen = oldLeaf.green.items
        const gLen = gItems.length
        const items = new Array<RedNode | undefined>(gLen)
        const limit = Math.min(gLen, oItems.length)

        let lo = 0
        let off = baseOffset
        while (lo < limit && gItems[lo] === oldGreen[lo]) {
          const c = oItems[lo]
          if (c) {
            c.setStart(off)
            c.parent = parent
            c.setIdxCache(baseIndex + lo)
          }
          items[lo] = c
          off += gItems[lo].width
          lo++
        }
        if (stats) stats.adopted += lo

        let gHi = gLen - 1
        let oHi = oItems.length - 1
        let endOff = baseOffset + g.width
        const suffixStart = gHi
        while (gHi >= lo && oHi >= lo && gItems[gHi] === oldGreen[oHi]) {
          endOff -= gItems[gHi].width
          const c = oItems[oHi]
          if (c) {
            c.setStart(endOff)
            c.parent = parent
            c.setIdxCache(baseIndex + gHi)
          }
          items[gHi] = c
          gHi--
          oHi--
        }
        if (stats) stats.adopted += suffixStart - gHi

        const oldMiddle = oItems[lo]
        if (gHi === lo && oHi === lo && oldMiddle) {
          const c = reuseChild(gItems[lo], oldMiddle, off)
          c.parent = parent
          c.setIdxCache(baseIndex + lo)
          items[lo] = c
        } else {
          let midOff = off
          for (let i = lo; i <= gHi; i++) {
            const c = buildChild(gItems[i], midOff, parent)
            c.parent = parent
            c.setIdxCache(baseIndex + i)
            items[i] = c
            midOff += gItems[i].width
          }
        }
        return { height: 0, green: gLeaf, items, build: buildChild }
      }
      if (old !== null) {
        const pool = collectRedPool([old], 0, 0, oldBaseIndex, edit)
        return buildRedSumFromPool(g, baseOffset, baseIndex, parent, pool, buildChild, stats, edit)
      }
      return buildRedSumTree(g, baseOffset, parent, buildChild)
    }

    // Internal branch: match prefix & suffix by GreenSumNode reference in O(64).
    const gBranch = g as GreenSumBranch
    const gKids = gBranch.children
    if (old !== null && old.height === g.height) {
      const oKids = (old as RedSumBranch).children
      const gLen = gKids.length
      const kids = new Array<RedSumNode>(gLen)
      const limit = Math.min(gLen, oKids.length)

      let lo = 0
      let off = baseOffset
      let idx = baseIndex
      while (lo < limit && gKids[lo] === oKids[lo].green) {
        kids[lo] = oKids[lo]
        if (stats) stats.adopted += gKids[lo].count
        off += gKids[lo].width
        idx += gKids[lo].count
        lo++
      }

      let gHi = gLen - 1
      let oHi = oKids.length - 1
      while (gHi >= lo && oHi >= lo && gKids[gHi] === oKids[oHi].green) {
        kids[gHi] = oKids[oHi]
        if (stats) stats.adopted += gKids[gHi].count
        gHi--
        oHi--
      }

      if (gHi === lo && oHi === lo) {
        kids[lo] = rec(gKids[lo], oKids[lo], off, idx, oldBaseIndex + idx - baseIndex)
      } else {
        // Leaf split / merge changed branch count in `[lo..gHi]`: preserve
        // every untouched RedNode's identity from `oKids[lo..oHi]`.
        const pool = oHi >= lo ? collectRedPool(oKids, lo, oHi, oldBaseIndex + idx - baseIndex, edit) : null
        let midOff = off
        let midIdx = idx
        for (let i = lo; i <= gHi; i++) {
          kids[i] = buildRedSumFromPool(gKids[i], midOff, midIdx, parent, pool, buildChild, stats, edit)
          midOff += gKids[i].width
          midIdx += gKids[i].count
        }
      }
      return { height: g.height, green: gBranch, children: kids }
    }

    if (old !== null) {
      const pool = collectRedPool([old], 0, 0, oldBaseIndex, edit)
      return buildRedSumFromPool(g, baseOffset, baseIndex, parent, pool, buildChild, stats, edit)
    }
    return buildRedSumTree(g, baseOffset, parent, buildChild)
  }

  return rec(newGreen, oldRed, startOffset, 0, 0)
}

/**
 * Retrieve child at `index` in O(log N), syncing its exact offset, `parent`,
 * and `_idxCache` from the `GreenSumTree` widths along the descent path.
 */
export function redSumAt(
  root: RedSumNode,
  index: number,
  rootInnerStart: number,
  parent: RedNode,
): RedNode | undefined {
  if (index < 0 || index >= root.green.count) return undefined
  let node: RedSumNode = root
  let idx = index
  let offset = rootInnerStart
  while (node.height > 0) {
    const kids = (realizeRedSum(node) as RedSumBranch).children
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (idx < c.green.count) {
        node = c
        break
      }
      idx -= c.green.count
      offset += c.green.width
    }
  }
  const leaf = realizeRedSum(node) as RedSumLeaf
  offset += greenLeafOffset(leaf.green, idx)
  const child = readRedLeaf(leaf, idx, offset, parent)
  child.setStart(offset)
  child.parent = parent
  child.setIdxCache(index)
  return child
}

/**
 * Extract `[start, end)` children in O(log N + (end - start)), syncing exact
 * offsets, `parent`, and `_idxCache` ONLY for the returned slice.
 */
export function redSumSlice(
  root: RedSumNode,
  start: number,
  end: number,
  rootInnerStart: number,
  parent: RedNode,
): RedNode[] {
  const s = Math.max(0, start)
  const e = Math.min(root.green.count, end)
  if (e <= s) return []
  const out: RedNode[] = []
  const collect = (node: RedSumNode, baseIdx: number, baseOff: number): void => {
    if (baseIdx >= e || baseIdx + node.green.count <= s) return
    const ready = realizeRedSum(node)
    if ('items' in ready) {
      const lo = Math.max(0, s - baseIdx)
      const hi = Math.min(ready.items.length, e - baseIdx)
      let off = baseOff + greenLeafOffset(ready.green, lo)
      for (let i = lo; i < hi; i++) {
        const child = readRedLeaf(ready, i, off, parent)
        child.setStart(off)
        child.parent = parent
        child.setIdxCache(baseIdx + i)
        out.push(child)
        off += child.green.width
      }
      return
    }
    const kids = ready.children
    let curIdx = baseIdx
    let curOff = baseOff
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (curIdx >= e) break
      if (curIdx + c.green.count > s) collect(c, curIdx, curOff)
      curIdx += c.green.count
      curOff += c.green.width
    }
  }
  collect(root, 0, rootInnerStart)
  return out
}

/** Flatten a `RedSumNode` into a full `RedNode[]` with synced offsets (cold path only). */
export function flattenRedSumTree(
  root: RedSumNode,
  rootInnerStart: number,
  parent: RedNode,
): RedNode[] {
  const out = new Array<RedNode>(root.green.count)
  let w = 0
  let off = rootInnerStart
  const visit = (node: RedSumNode): void => {
    const ready = realizeRedSum(node)
    if ('items' in ready) {
      for (let i = 0; i < ready.items.length; i++) {
        const child = readRedLeaf(ready, i, off, parent)
        child.setStart(off)
        child.parent = parent
        child.setIdxCache(w)
        out[w++] = child
        off += child.green.width
      }
      return
    }
    const kids = ready.children
    for (let i = 0; i < kids.length; i++) visit(kids[i])
  }
  visit(root)
  return out
}

export interface RedSumDiff {
  /** Shared prefix length (first differing child index in both `prev` and `next`). */
  readonly lo: number
  /** Exclusive end of the differing span in `prev`. */
  readonly prevHi: number
  /** Exclusive end of the differing span in `next`. */
  readonly nextHi: number
}

interface RedCursorFrame {
  node: RedSumBranch
  index: number
}

function readyRed(node: RedSumNode): RedSumLeaf | RedSumBranch | null {
  return 'items' in node || 'children' in node ? node : (node.realized ?? null)
}

function leafItemsEqual(
  aNode: RedSumNode,
  aIdx: number,
  bNode: RedSumNode,
  bIdx: number,
): boolean {
  const ra = readyRed(aNode)
  const rb = readyRed(bNode)
  const itemA = ra && 'items' in ra ? ra.items[aIdx] : undefined
  const itemB = rb && 'items' in rb ? rb.items[bIdx] : undefined
  if (itemA !== undefined && itemB !== undefined) return itemA === itemB
  // When either side is a lazy unrealized DeferredRedSum slot, structural
  // sharing of the underlying GreenNode leaf proves the slot was adopted.
  return (aNode.green as GreenSumLeaf).items[aIdx] === (bNode.green as GreenSumLeaf).items[bIdx]
}

/**
 * Diff two persistent `RedSumNode` B-trees by reference identity in O(log₆₄ B).
 *
 * Skips entire untouched B-tree branches/leaves in O(1) whenever `a === b`,
 * descending only along the single path where the edit occurred. Never flattens
 * either tree and never realizes untouched `DeferredRedSum` pages.
 *
 * Returns `null` when both trees are identical by reference, otherwise the
 * minimal unexpanded differing window `[lo, prevHi)` / `[lo, nextHi)`.
 */
export function diffRedSumTrees(prev: RedSumNode, next: RedSumNode): RedSumDiff | null {
  if (prev === next) return null

  const prevCount = prev.green.count
  const nextCount = next.green.count
  const minCount = Math.min(prevCount, nextCount)

  // ── 1. Prefix match (left → right) ────────────────────────────
  let lo = 0
  {
    const aStack: RedCursorFrame[] = []
    const bStack: RedCursorFrame[] = []
    let aCur: RedSumNode | null = prev
    let bCur: RedSumNode | null = next
    let aLeafIdx = 0
    let bLeafIdx = 0

    const advanceA = (): void => {
      aLeafIdx = 0
      while (aStack.length > 0) {
        const top = aStack[aStack.length - 1]
        if (top.index + 1 < top.node.children.length) {
          top.index++
          aCur = top.node.children[top.index]
          return
        }
        aStack.pop()
      }
      aCur = null
    }

    const advanceB = (): void => {
      bLeafIdx = 0
      while (bStack.length > 0) {
        const top = bStack[bStack.length - 1]
        if (top.index + 1 < top.node.children.length) {
          top.index++
          bCur = top.node.children[top.index]
          return
        }
        bStack.pop()
      }
      bCur = null
    }

    while (aCur !== null && bCur !== null && lo < minCount) {
      // Whole-subtree identity fast path (O(1) skip of up to 64^h blocks)
      if (aLeafIdx === 0 && bLeafIdx === 0 && aCur === bCur) {
        lo += aCur.green.count
        advanceA()
        advanceB()
        continue
      }

      // Descend branches until both cursors sit on height-0 leaves
      if (aCur.height > bCur.height) {
        const ready = readyRed(aCur)
        if (!ready || 'items' in ready) break
        aStack.push({ node: ready, index: 0 })
        aCur = ready.children[0]
        continue
      }
      if (bCur.height > aCur.height) {
        const ready = readyRed(bCur)
        if (!ready || 'items' in ready) break
        bStack.push({ node: ready, index: 0 })
        bCur = ready.children[0]
        continue
      }
      if (aCur.height > 0) {
        const ra = readyRed(aCur)
        const rb = readyRed(bCur)
        if (!ra || !rb || 'items' in ra || 'items' in rb) break
        aStack.push({ node: ra, index: 0 })
        bStack.push({ node: rb, index: 0 })
        aCur = ra.children[0]
        bCur = rb.children[0]
        continue
      }

      // Both are height-0 leaves: compare realized RedNodes (or GreenNodes if unrealized)
      const aLen = aCur.green.count
      const bLen = bCur.green.count
      let mismatched = false
      while (aLeafIdx < aLen && bLeafIdx < bLen) {
        if (!leafItemsEqual(aCur, aLeafIdx, bCur, bLeafIdx)) {
          mismatched = true
          break
        }
        lo++
        aLeafIdx++
        bLeafIdx++
      }
      if (mismatched) break
      if (aLeafIdx >= aLen) advanceA()
      if (bLeafIdx >= bLen) advanceB()
    }
  }

  if (lo === prevCount && lo === nextCount) return null

  // ── 2. Suffix match (right → left), bounded by `minCount - lo` ─
  const maxSuffix = minCount - lo
  let suffix = 0
  if (maxSuffix > 0) {
    const aStack: RedCursorFrame[] = []
    const bStack: RedCursorFrame[] = []
    let aCur: RedSumNode | null = prev
    let bCur: RedSumNode | null = next
    let aLeafPos = -1 // -1 means "at right edge of current leaf (not yet entered)"
    let bLeafPos = -1

    const retreatA = (): void => {
      aLeafPos = -1
      while (aStack.length > 0) {
        const top = aStack[aStack.length - 1]
        if (top.index > 0) {
          top.index--
          aCur = top.node.children[top.index]
          return
        }
        aStack.pop()
      }
      aCur = null
    }

    const retreatB = (): void => {
      bLeafPos = -1
      while (bStack.length > 0) {
        const top = bStack[bStack.length - 1]
        if (top.index > 0) {
          top.index--
          bCur = top.node.children[top.index]
          return
        }
        bStack.pop()
      }
      bCur = null
    }

    while (aCur !== null && bCur !== null && suffix < maxSuffix) {
      const rem = maxSuffix - suffix
      if (aLeafPos === -1 && bLeafPos === -1 && aCur === bCur && aCur.green.count <= rem) {
        suffix += aCur.green.count
        retreatA()
        retreatB()
        continue
      }

      if (aCur.height > bCur.height) {
        const ready = readyRed(aCur)
        if (!ready || 'items' in ready) break
        const last = ready.children.length - 1
        aStack.push({ node: ready, index: last })
        aCur = ready.children[last]
        continue
      }
      if (bCur.height > aCur.height) {
        const ready = readyRed(bCur)
        if (!ready || 'items' in ready) break
        const last = ready.children.length - 1
        bStack.push({ node: ready, index: last })
        bCur = ready.children[last]
        continue
      }
      if (aCur.height > 0) {
        const ra = readyRed(aCur)
        const rb = readyRed(bCur)
        if (!ra || !rb || 'items' in ra || 'items' in rb) break
        const lastA = ra.children.length - 1
        const lastB = rb.children.length - 1
        aStack.push({ node: ra, index: lastA })
        bStack.push({ node: rb, index: lastB })
        aCur = ra.children[lastA]
        bCur = rb.children[lastB]
        continue
      }

      const aLen = aCur.green.count
      const bLen = bCur.green.count
      if (aLeafPos === -1) aLeafPos = aLen - 1
      if (bLeafPos === -1) bLeafPos = bLen - 1
      let mismatched = false
      while (aLeafPos >= 0 && bLeafPos >= 0 && suffix < maxSuffix) {
        if (!leafItemsEqual(aCur, aLeafPos, bCur, bLeafPos)) {
          mismatched = true
          break
        }
        suffix++
        aLeafPos--
        bLeafPos--
      }
      if (mismatched || suffix >= maxSuffix) break
      if (aLeafPos < 0) retreatA()
      if (bLeafPos < 0) retreatB()
    }
  }

  return {
    lo,
    prevHi: prevCount - suffix,
    nextHi: nextCount - suffix,
  }
}
