/**
 * Lines — what "the line the caret is on" means, derived from the tree.
 *
 * At the root of a document the parser groups inline content into `paragraph`
 * nodes, so a line there is a node. Inside a container it is not: the body of
 * `[box]una\notra [b]x[/b][/box]` is `text, spacing, text, bold` — the tree is
 * faithful to the source, and BBCode has no syntax for a paragraph. A line is
 * a presentation concept, and this is where it is defined: a maximal run of
 * inline children of a line-bearing container, between two breaks (a newline,
 * an empty line, or a block child).
 *
 * Derived, not stored, on purpose — the Roslyn split: the syntax tree stays
 * the source's shape, and meaning built on top of it lives beside it. Growing
 * paragraphs inside every container would have changed the tree that the
 * incremental parser, the exporters and the osu! newline rules all read.
 *
 * Consumers: the HTML renderer wraps each line in an element carrying its id,
 * and the editor resolves a caret or a click to a line through the same
 * functions, so both sides agree on where one ends.
 *
 * ─── Identity ───────────────────────────────────────────────────────────
 *
 * A line is named after its first node: `line:<id of the first child>`. Node
 * ids are kept across edits (`preserveNodeIds`, red-tree reuse), so typing in
 * a line leaves its id — and the attribute the preview carries — unchanged,
 * which is what lets the DOM morpher skip it. A line whose first node goes
 * away is a different line, and resolving its old id answers null.
 */

import type { RedNode } from '../Syntax/RedNode'
import type { NodeId, NodeKind } from '../Types/core'
import { isBlockKind } from '../BBCode/BBCodeToGreenNode'

/** Prefix of a line's id. Node ids never contain `:`. */
export const LINE_ID_PREFIX = 'line:'

/**
 * Containers whose children flow as text, and so have lines.
 *
 * Not the root (it has `paragraph` nodes), not `paragraph` or `heading` (each
 * is one line already), not containers of structure (`list` holds items,
 * `tables` rows, `columns` and `gallery` cells, `imagemap` hotspots), and not
 * raw ones (`code`).
 */
const LINE_CONTAINERS: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'notice', 'wnotice', 'quote', 'list_item',
  'center', 'left', 'right', 'align', 'scroll', 'container',
])

/** Children that end a line rather than belong to one. */
export function breaksLine(kind: string): boolean {
  return isBlockKind(kind as NodeKind) || kind === 'box_tail'
}

/** A line inside `container`: its children `[from, to)` and their span. */
export interface TextLine {
  readonly id: string
  readonly container: RedNode
  readonly from: number
  readonly to: number
  readonly start: number
  readonly end: number
}

/** Whether `kind` is a container whose content is split into lines. */
export function hasLines(kind: string): boolean {
  return LINE_CONTAINERS.has(kind)
}

/**
 * Whether `node`'s content is split into lines: a container kind, or an inline
 * wrapper that holds a block.
 *
 * `[color=#fff]nota\n[box=A]…[/box]\nasasa[/color]` is a colour around a
 * whole section — the renderer's `<span>` holds the boxes, and the browser
 * lays it out as a run of pieces. Treated as inline, a caret on `asasa`
 * resolved to the colour itself, and its highlight outlined every piece: the
 * note, the box, the text, the next boxes. Holding a block, it is laid out as
 * a container, and a caret in it belongs to a line like in any box.
 */
const bearsLinesCache = new WeakMap<object, boolean>()

export function bearsLines(node: RedNode): boolean {
  if (LINE_CONTAINERS.has(node.kind)) return true
  if (isBlockKind(node.kind as NodeKind) || node.kind === 'document' || node.kind === 'paragraph') return false
  if (node.green) {
    const cached = bearsLinesCache.get(node.green)
    if (cached !== undefined) return cached
    const count = node.childCount
    let found = false
    for (let i = 0; i < count; i++) {
      if (isBlockKind(node.green.childAt(i)!.kind as NodeKind)) {
        found = true
        break
      }
    }
    bearsLinesCache.set(node.green, found)
    return found
  }
  const children = node.children
  for (let i = 0; i < children.length; i++) {
    if (isBlockKind(children[i].kind as NodeKind)) return true
  }
  return false
}

export function isLineId(id: string): boolean {
  return id.startsWith(LINE_ID_PREFIX)
}

/** The line of `container` that begins at child `from` (which must not break a line). */
function lineAt(container: RedNode, from: number, children?: readonly RedNode[]): TextLine {
  const count = children?.length ?? container.childCount
  let to = from
  while (to < count) {
    const kid = children?.[to] ?? (container.green ? container.green.childAt(to) : container.childAt(to))
    if (!kid || breaksLine(kid.kind)) break
    to++
  }
  const first = children?.[from] ?? container.childAt(from)!
  const last = children?.[to - 1] ?? container.childAt(to - 1)!
  return {
    id: LINE_ID_PREFIX + first.id,
    container,
    from,
    to,
    start: first.range.start,
    end: last.range.end,
  }
}

/** Every line of `container`, in order. Empty when it has no lines. */
export function linesOf(container: RedNode): TextLine[] {
  if (!bearsLines(container)) return []
  const lines: TextLine[] = []
  const children = container.children
  let i = 0
  while (i < children.length) {
    if (breaksLine(children[i].kind)) {
      i++
      continue
    }
    const line = lineAt(container, i, children)
    lines.push(line)
    i = line.to
  }
  return lines
}

/**
 * The line `node` belongs to, or null when it is in none: at the root (where
 * the line is the `paragraph` node itself), inside a container without lines,
 * or a node that is itself a break or a block.
 *
 * Climbs through inline ancestors, so a text leaf inside `[b]` inside a box
 * belongs to the box's line that holds the `[b]`.
 */
export function lineOf(node: RedNode): TextLine | null {
  let child: RedNode = node
  let parent = node.parent
  while (parent !== null && !bearsLines(parent)) {
    if (breaksLine(parent.kind)) return null
    child = parent
    parent = parent.parent
  }
  if (parent === null || breaksLine(child.kind)) return null
  let from = child.index ?? (child as unknown as { indexInParent?: number }).indexInParent ?? 0
  while (from > 0) {
    const prevChild = parent.green ? parent.green.childAt(from - 1) : parent.childAt(from - 1)
    if (!prevChild || breaksLine(prevChild.kind)) break
    from--
  }
  return lineAt(parent, from)
}

/**
 * The line a `line:` id names in `root`, or null when that id is not a line
 * id, its first node is gone, or that node no longer begins a line.
 */
export function resolveLineId(root: RedNode, id: string): TextLine | null {
  if (!isLineId(id)) return null
  const first = root.findById(id.slice(LINE_ID_PREFIX.length) as NodeId)
  const container = first?.parent
  if (!first || !container || !bearsLines(container) || breaksLine(first.kind)) return null
  const index = first.index
  const children = container.children
  if (index > 0 && !breaksLine(children[index - 1].kind)) return null
  return lineAt(container, index, children)
}
