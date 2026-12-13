/** Persistent height index for virtualized document blocks. */

const LEAF_MAX = 64
const BRANCH_MAX = 64

interface HeightLeaf {
  readonly isLeaf: true
  readonly height: 0
  readonly count: number
  readonly totalHeight: number
  readonly measuredCount: number
  readonly heights: readonly number[]
  /** Null when all entries in this leaf are estimated (enables structural sharing of uniform leaves). */
  readonly measured: readonly boolean[] | null
}

interface HeightBranch {
  readonly isLeaf: false
  readonly height: number // >= 1
  readonly count: number
  readonly totalHeight: number
  readonly measuredCount: number
  readonly children: readonly HeightNode[]
}

type HeightNode = HeightLeaf | HeightBranch

function makeLeaf(heights: readonly number[], measured: readonly boolean[] | null): HeightLeaf {
  let totalHeight = 0
  let measuredCount = 0
  for (let i = 0; i < heights.length; i++) {
    totalHeight += heights[i]
    if (measured !== null && measured[i]) measuredCount++
  }
  return {
    isLeaf: true,
    height: 0,
    count: heights.length,
    totalHeight,
    measuredCount,
    heights,
    measured: measuredCount > 0 ? measured : null,
  }
}

function makeBranch(height: number, children: readonly HeightNode[]): HeightBranch {
  let count = 0
  let totalHeight = 0
  let measuredCount = 0
  for (let i = 0; i < children.length; i++) {
    const c = children[i]
    count += c.count
    totalHeight += c.totalHeight
    measuredCount += c.measuredCount
  }
  return {
    isLeaf: false,
    height,
    count,
    totalHeight,
    measuredCount,
    children,
  }
}

function buildBranchNodes(height: number, children: readonly HeightNode[]): HeightNode[] {
  if (children.length <= BRANCH_MAX) return [makeBranch(height, children)]
  const nodes: HeightNode[] = []
  for (let i = 0; i < children.length; i += BRANCH_MAX) {
    nodes.push(makeBranch(height, children.slice(i, Math.min(i + BRANCH_MAX, children.length))))
  }
  return nodes
}

function wrapHeight(nodes: HeightNode[], height: number): HeightNode {
  let cur = nodes
  let h = height
  while (cur.length > 1) {
    h++
    cur = buildBranchNodes(h, cur)
  }
  return cur[0]
}

/**
 * Build a balanced HeightNode of `count` uniform estimated blocks in O(log_64 count)
 * time and space by sharing one immutable full subtree per level.
 */
function buildUniformNode(count: number, estimatedPx: number): HeightNode | null {
  if (count <= 0) return null
  const px = estimatedPx >= 0 ? estimatedPx : 0
  const fullLeafHeights = new Array<number>(LEAF_MAX).fill(px)
  const fullLeaf: HeightLeaf = {
    isLeaf: true,
    height: 0,
    count: LEAF_MAX,
    totalHeight: LEAF_MAX * px,
    measuredCount: 0,
    heights: fullLeafHeights,
    measured: null,
  }

  // Build level-by-level keeping at most one shared "full" node and one "partial" tail node.
  let fullNode: HeightNode = fullLeaf
  let fullCount = Math.floor(count / LEAF_MAX)
  const remLeaf = count % LEAF_MAX
  let partialNode: HeightNode | null =
    remLeaf > 0
      ? {
          isLeaf: true,
          height: 0,
          count: remLeaf,
          totalHeight: remLeaf * px,
          measuredCount: 0,
          heights: new Array<number>(remLeaf).fill(px),
          measured: null,
        }
      : null

  let level = 0
  while (fullCount > 1 || (fullCount === 1 && partialNode !== null)) {
    level++
    const nextFullCount = Math.floor(fullCount / BRANCH_MAX)
    const remBranches = fullCount % BRANCH_MAX

    let nextFull: HeightNode = fullNode
    if (nextFullCount > 0) {
      const fullKids = new Array<HeightNode>(BRANCH_MAX).fill(fullNode)
      nextFull = {
        isLeaf: false,
        height: level,
        count: BRANCH_MAX * fullNode.count,
        totalHeight: BRANCH_MAX * fullNode.totalHeight,
        measuredCount: 0,
        children: fullKids,
      }
    }

    let nextPartial: HeightNode | null = null
    if (remBranches > 0 || partialNode !== null) {
      const kids: HeightNode[] = []
      for (let i = 0; i < remBranches; i++) kids.push(fullNode)
      if (partialNode !== null) {
        if (partialNode.height === level - 1) {
          kids.push(partialNode)
        } else {
          // Promote partialNode via concatNodes after loop (only happens on remainder edge).
          // Keep uniform height by attaching directly when heights match; otherwise concat below.
          const wrapped = concatHeightNodes(
            kids.length > 0 ? (kids.length === 1 ? kids[0] : makeBranch(level, kids)) : null,
            partialNode,
          )!
          if (nextFullCount === 0) return wrapped
          const root = concatHeightNodes(
            nextFullCount === 1 ? nextFull : makeBranch(level + 1, new Array<HeightNode>(nextFullCount).fill(nextFull)),
            wrapped,
          )!
          return root
        }
      }
      nextPartial = kids.length === 1 && nextFullCount === 0 ? kids[0] : makeBranch(level, kids)
    }

    fullNode = nextFull
    fullCount = nextFullCount
    partialNode = nextPartial
  }

  return fullCount === 1 ? fullNode : partialNode
}

function concatHeightPair(left: HeightNode, right: HeightNode): HeightNode[] {
  if (left.isLeaf && right.isLeaf) {
    const total = left.count + right.count
    if (total <= LEAF_MAX) {
      const heights = new Array<number>(total)
      let w = 0
      for (let i = 0; i < left.heights.length; i++) heights[w++] = left.heights[i]
      for (let i = 0; i < right.heights.length; i++) heights[w++] = right.heights[i]
      let measured: boolean[] | null = null
      if (left.measured !== null || right.measured !== null) {
        measured = new Array<boolean>(total).fill(false)
        if (left.measured !== null) {
          for (let i = 0; i < left.measured.length; i++) measured[i] = left.measured[i]
        }
        if (right.measured !== null) {
          for (let i = 0; i < right.measured.length; i++) measured[left.count + i] = right.measured[i]
        }
      }
      return [makeLeaf(heights, measured)]
    }
    return [left, right]
  }

  if (left.height === right.height) {
    const lc = (left as HeightBranch).children
    const rc = (right as HeightBranch).children
    const seam = concatHeightPair(lc[lc.length - 1], rc[0])
    const combined = new Array<HeightNode>(lc.length - 1 + seam.length + rc.length - 1)
    let w = 0
    for (let i = 0; i < lc.length - 1; i++) combined[w++] = lc[i]
    for (let i = 0; i < seam.length; i++) combined[w++] = seam[i]
    for (let i = 1; i < rc.length; i++) combined[w++] = rc[i]
    return buildBranchNodes(left.height, combined)
  }

  if (left.height > right.height) {
    const lc = (left as HeightBranch).children
    const mergedRight = concatHeightPair(lc[lc.length - 1], right)
    const combined = new Array<HeightNode>(lc.length - 1 + mergedRight.length)
    let w = 0
    for (let i = 0; i < lc.length - 1; i++) combined[w++] = lc[i]
    for (let i = 0; i < mergedRight.length; i++) combined[w++] = mergedRight[i]
    return buildBranchNodes(left.height, combined)
  }

  const rc = (right as HeightBranch).children
  const mergedLeft = concatHeightPair(left, rc[0])
  const combined = new Array<HeightNode>(mergedLeft.length + rc.length - 1)
  let w = 0
  for (let i = 0; i < mergedLeft.length; i++) combined[w++] = mergedLeft[i]
  for (let i = 1; i < rc.length; i++) combined[w++] = rc[i]
  return buildBranchNodes(right.height, combined)
}

function concatHeightNodes(left: HeightNode | null, right: HeightNode | null): HeightNode | null {
  if (left === null) return right
  if (right === null) return left
  return wrapHeight(concatHeightPair(left, right), Math.max(left.height, right.height))
}

function splitHeightNode(node: HeightNode | null, index: number): [HeightNode | null, HeightNode | null] {
  if (node === null) return [null, null]
  if (index <= 0) return [null, node]
  if (index >= node.count) return [node, null]

  if (node.isLeaf) {
    const lh = node.heights.slice(0, index)
    const rh = node.heights.slice(index)
    const lm = node.measured ? node.measured.slice(0, index) : null
    const rm = node.measured ? node.measured.slice(index) : null
    return [makeLeaf(lh, lm), makeLeaf(rh, rm)]
  }

  const kids = node.children
  let idx = index
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]
    if (idx < c.count) {
      const [midLeft, midRight] = splitHeightNode(c, idx)
      const leftPrefix = i > 0 ? (i === 1 ? kids[0] : makeBranch(node.height, kids.slice(0, i))) : null
      const rightCount = kids.length - (i + 1)
      const rightSuffix =
        rightCount > 0 ? (rightCount === 1 ? kids[i + 1] : makeBranch(node.height, kids.slice(i + 1))) : null
      return [concatHeightNodes(leftPrefix, midLeft), concatHeightNodes(midRight, rightSuffix)]
    }
    if (idx === c.count) {
      const left = i === 0 ? kids[0] : makeBranch(node.height, kids.slice(0, i + 1))
      const rem = kids.length - (i + 1)
      const right = rem === 0 ? null : rem === 1 ? kids[i + 1] : makeBranch(node.height, kids.slice(i + 1))
      return [left, right]
    }
    idx -= c.count
  }
  return [node, null]
}

function setHeightAtNode(node: HeightNode, index: number, px: number, measuredFlag: boolean): HeightNode {
  if (node.isLeaf) {
    const oldPx = node.heights[index]
    const wasMeasured = node.measured !== null && node.measured[index]
    if (oldPx === px && wasMeasured === measuredFlag) return node
    const heights = node.heights.slice()
    heights[index] = px
    let measured: boolean[] | null = node.measured ? node.measured.slice() : null
    if (measuredFlag && measured === null) measured = new Array<boolean>(heights.length).fill(false)
    if (measured !== null) measured[index] = measuredFlag
    return makeLeaf(heights, measured)
  }
  const kids = node.children
  let idx = index
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]
    if (idx < c.count) {
      const updated = setHeightAtNode(c, idx, px, measuredFlag)
      if (updated === c) return node
      const nextKids = kids.slice()
      nextKids[i] = updated
      return makeBranch(node.height, nextKids)
    }
    idx -= c.count
  }
  return node
}

export interface HeightLookupHit {
  index: number
  top: number
  height: number
  measured: boolean
}

export interface ViewportSlice {
  /** Inclusive start block index. */
  from: number
  /** Exclusive end block index. */
  to: number
  /** Top spacer height in px (sum of heights of `[0, from)`). */
  topSpacerPx: number
  /** Bottom spacer height in px (sum of heights of `[to, blockCount)`). */
  bottomSpacerPx: number
  /** Total estimated+measured document height in px. */
  totalHeight: number
}

export class HeightSumTree {
  private constructor(private readonly root: HeightNode | null) {}

  static empty(): HeightSumTree {
    return new HeightSumTree(null)
  }

  /**
   * Build a `HeightSumTree` for `count` blocks with uniform `estimatedPx` in O(log_64 count).
   */
  static createUniform(count: number, estimatedPx = 24): HeightSumTree {
    return new HeightSumTree(buildUniformNode(count, estimatedPx))
  }

  static fromHeights(heights: readonly number[], measured = false): HeightSumTree {
    if (heights.length === 0) return new HeightSumTree(null)
    const leaves: HeightNode[] = []
    for (let i = 0; i < heights.length; i += LEAF_MAX) {
      const slice = heights.slice(i, Math.min(i + LEAF_MAX, heights.length))
      leaves.push(makeLeaf(slice, measured ? new Array<boolean>(slice.length).fill(true) : null))
    }
    return new HeightSumTree(wrapHeight(leaves, 0))
  }

  get blockCount(): number {
    return this.root?.count ?? 0
  }

  get totalHeight(): number {
    return this.root?.totalHeight ?? 0
  }

  get measuredCount(): number {
    return this.root?.measuredCount ?? 0
  }

  /** Cumulative top Y offset (px) of 0-based `blockIndex` in O(log_64 B). */
  offsetOf(blockIndex: number): number {
    const root = this.root
    if (root === null || blockIndex <= 0) return 0
    if (blockIndex >= root.count) return root.totalHeight
    let node: HeightNode = root
    let idx = blockIndex
    let y = 0
    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (idx < c.count) {
          node = c
          break
        }
        idx -= c.count
        y += c.totalHeight
      }
    }
    for (let i = 0; i < idx; i++) y += node.heights[i]
    return y
  }

  /** Height (px) of block `index` in O(log_64 B). */
  heightAt(blockIndex: number): number {
    const root = this.root
    if (root === null || blockIndex < 0 || blockIndex >= root.count) return 0
    let node: HeightNode = root
    let idx = blockIndex
    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (idx < c.count) {
          node = c
          break
        }
        idx -= c.count
      }
    }
    return node.heights[idx]
  }

  /** Locate the block covering vertical scroll offset `y` (px) in O(log_64 B). */
  blockAtOffset(y: number): HeightLookupHit {
    const root = this.root
    if (root === null || root.count === 0) {
      return { index: 0, top: 0, height: 0, measured: false }
    }
    const clampedY = y < 0 ? 0 : y
    if (clampedY >= root.totalHeight) {
      const lastIdx = root.count - 1
      const lastH = this.heightAt(lastIdx)
      return { index: lastIdx, top: root.totalHeight - lastH, height: lastH, measured: false }
    }
    let node: HeightNode = root
    let rem = clampedY
    let index = 0
    let top = 0
    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (rem < c.totalHeight || i === kids.length - 1) {
          node = c
          break
        }
        rem -= c.totalHeight
        index += c.count
        top += c.totalHeight
      }
    }
    const heights = node.heights
    for (let i = 0; i < heights.length; i++) {
      const h = heights[i]
      if (rem < h || i === heights.length - 1) {
        return {
          index: index + i,
          top,
          height: h,
          measured: node.measured !== null && node.measured[i],
        }
      }
      rem -= h
      top += h
    }
    return { index: root.count - 1, top, height: 0, measured: false }
  }

  /** Compute the visible block range `[from, to)` + spacer heights in O(log_64 B). */
  visibleRange(scrollTop: number, viewportHeight: number, overscanBlocks = 12): ViewportSlice {
    const count = this.blockCount
    if (count === 0) {
      return { from: 0, to: 0, topSpacerPx: 0, bottomSpacerPx: 0, totalHeight: 0 }
    }
    const total = this.totalHeight
    const startHit = this.blockAtOffset(scrollTop)
    const endHit = this.blockAtOffset(scrollTop + Math.max(0, viewportHeight))
    const from = Math.max(0, startHit.index - overscanBlocks)
    const to = Math.min(count, endHit.index + 1 + overscanBlocks)
    const topSpacerPx = this.offsetOf(from)
    const endOffsetPx = this.offsetOf(to)
    return {
      from,
      to,
      topSpacerPx,
      bottomSpacerPx: Math.max(0, total - endOffsetPx),
      totalHeight: total,
    }
  }

  /** Record a measured height (px) for `blockIndex` in O(log_64 B). */
  setMeasuredHeight(blockIndex: number, px: number): HeightSumTree {
    const root = this.root
    if (root === null || blockIndex < 0 || blockIndex >= root.count) return this
    const clamped = px >= 0 ? px : 0
    const next = setHeightAtNode(root, blockIndex, clamped, true)
    return next === root ? this : new HeightSumTree(next)
  }

  /** Splice `[from, oldTo)` → `newCount` estimated blocks in O(log_64 B). */
  splice(from: number, oldTo: number, newCount: number, estimatedPx = 24): HeightSumTree {
    const f = Math.max(0, Math.min(from, this.blockCount))
    const t = Math.max(f, Math.min(oldTo, this.blockCount))
    const [prefix, rest] = splitHeightNode(this.root, f)
    const [, suffix] = splitHeightNode(rest, t - f)
    const mid = newCount > 0 ? buildUniformNode(newCount, estimatedPx) : null
    return new HeightSumTree(concatHeightNodes(concatHeightNodes(prefix, mid), suffix))
  }
}
