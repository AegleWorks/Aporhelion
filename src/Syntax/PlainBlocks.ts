import type { GreenNode } from './GreenNode'
import type { GreenSumBranch, GreenSumLeaf, GreenSumNode } from './ChildSumTree'
import type { RedNode } from './RedNode'

const parsedRoots = new WeakSet<RedNode>()

export function markParsedRoot(root: RedNode): RedNode {
  parsedRoots.add(root)
  return root
}

export function isParsedRoot(root: RedNode): boolean {
  return parsedRoots.has(root)
}

export function invalidateParsedRoot(root: RedNode): void {
  parsedRoots.delete(root)
}

/** Literal flow with no tags or stray closers that can consume a newline. */
export function isPlainBlock(node: GreenNode): boolean {
  if (node.kind === 'empty_line' || node.kind === 'spacing') return true
  return node.kind === 'paragraph' && node.children.every(child =>
    child.kind === 'spacing' || (child.kind === 'text' && !child.text.includes('[')))
}

const plainLists = new WeakMap<GreenSumNode, boolean>()
const plainRoots = new WeakMap<GreenNode, boolean>()

function isPlainList(tree: GreenSumNode): boolean {
  const known = plainLists.get(tree)
  if (known !== undefined) return known
  const plain = tree.height === 0
    ? (tree as GreenSumLeaf).items.every(isPlainBlock)
    : (tree as GreenSumBranch).children.every(isPlainList)
  plainLists.set(tree, plain)
  return plain
}

export function isPlainDocument(root: GreenNode): boolean {
  if (root.kind !== 'document') return false
  const known = plainRoots.get(root)
  if (known !== undefined) return known
  const plain = root.sumTree ? isPlainList(root.sumTree) : root.children.every(isPlainBlock)
  plainRoots.set(root, plain)
  return plain
}

/** Cache the proof after a splice whose old root and replacement are both literal. */
export function rememberPlainDocument(root: GreenNode, plain = true): void {
  plainRoots.set(root, plain)
}

// Bit 0 describes a run starting with text, bit 1 one starting with a break.
const literalLineMasks = new WeakMap<GreenSumNode, number>()

export function literalLineMask(nodes: readonly GreenNode[]): number {
  let mask = 3
  for (let i = 0; i < nodes.length && mask; i++) {
    const node = nodes[i]
    if (node.kind === 'text' && node.text.length > 0 && !node.text.includes('[')) mask &= 1 << (i & 1)
    else if (node.kind === 'spacing') mask &= 2 >> (i & 1)
    else return 0
  }
  return mask
}

export function rememberLiteralLineMask(tree: GreenSumNode, mask: number): void {
  literalLineMasks.set(tree, mask)
}

export function literalLineTreeMask(tree: GreenSumNode): number {
  const known = literalLineMasks.get(tree)
  if (known !== undefined) return known
  let mask = 3
  if (tree.height === 0) mask = literalLineMask((tree as GreenSumLeaf).items)
  else {
    let index = 0
    for (const child of (tree as GreenSumBranch).children) {
      const next = literalLineTreeMask(child)
      mask &= (index & 1) ? (next >> 1) | ((next & 1) << 1) : next
      if (!mask) break
      index += child.count
    }
  }
  literalLineMasks.set(tree, mask)
  return mask
}

/** Aligned literal lines can be cut at a newline without breaking inline markup. */
export function hasLiteralAlignmentLines(node: GreenNode): boolean {
  if (node.kind !== 'left' && node.kind !== 'center' && node.kind !== 'right') return false
  return containsLiteralLines(node)
}

/** An unattributed quote has the same independent literal-line seams. */
export function hasWindowedLiteralLines(node: GreenNode): boolean {
  return node.kind === 'quote' && !node.text ? containsLiteralLines(node) : hasLiteralAlignmentLines(node)
}

function containsLiteralLines(node: GreenNode): boolean {
  if ((node.childCount & 1) === 0) return false
  return ((node.sumTree ? literalLineTreeMask(node.sumTree) : literalLineMask(node.children)) & 1) !== 0
}

const literalFlow = new WeakMap<GreenSumNode, boolean>()

function literalFlowChild(node: GreenNode): boolean {
  return node.kind === 'spacing' || node.kind === 'empty_line' ||
    (node.kind === 'text' && !node.text.includes('[') && !node.text.includes(']'))
}

function literalFlowTree(tree: GreenSumNode): boolean {
  const cached = literalFlow.get(tree)
  if (cached !== undefined) return cached
  const result = 'items' in tree ? tree.items.every(literalFlowChild) : tree.children.every(literalFlowTree)
  literalFlow.set(tree, result)
  return result
}

/** A container whose body has no tokens that carry parser state across lines. */
export function hasLiteralFlow(node: GreenNode): boolean {
  return node.sumTree ? literalFlowTree(node.sumTree) : node.children.every(literalFlowChild)
}

const boxLinePages = new WeakMap<GreenSumNode, boolean>()
const independentInline = new Set(['bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size', 'font', 'spoiler'])

function isIndependentInline(node: GreenNode): boolean {
  if (node.kind === 'text') return !/[\r\n]/.test(node.text)
  return independentInline.has(node.kind) && node.leadingWidth > 0 && node.trailingWidth > 0 &&
    node.children.every(isIndependentInline)
}

function isBoxLineChild(node: GreenNode): boolean {
  return node.kind === 'spacing' || node.kind === 'empty_line' || isIndependentInline(node)
}

function boxLineTree(tree: GreenSumNode): boolean {
  const cached = boxLinePages.get(tree)
  if (cached !== undefined) return cached
  const supported = 'items' in tree ? tree.items.every(isBoxLineChild) : tree.children.every(boxLineTree)
  boxLinePages.set(tree, supported)
  return supported
}

/** Prove that a box body can be split at its own line breaks. */
export function hasWindowedBoxLines(node: GreenNode): boolean {
  return (node.kind === 'box' || node.kind === 'boxw' || node.kind === 'spoilerbox') &&
    (node.sumTree ? boxLineTree(node.sumTree) : node.children.every(isBoxLineChild))
}
