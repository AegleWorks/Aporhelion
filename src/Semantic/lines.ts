/**
 * Lines — what "the line the caret is on" means, derived natively from
 * Quasar vNext's `VNextSyntaxSnapshot` / `VNextNodeView`.
 *
 * At the root of a document the parser groups inline content into `paragraph`
 * nodes, so a line there is a node. Inside a container it is not: the body of
 * `[box]una\notra [b]x[/b][/box]` is `text, spacing, text, bold`. A line is a
 * maximal run of inline children of a line-bearing container, between two
 * breaks (a newline, an empty line, or a block child).
 */

import type { NodeKind } from '../Types/core'
import { isBlockKind } from '../BBCode/tagKinds'
import type { OccurrenceId } from '../VNext/contracts'
import type { VNextDocumentRevision } from '../VNext/DocumentRevision'
import { findVNextAncestorChain, findVNextNodeView, type VNextNodeView } from '../VNext/VNextCommands'

/** Prefix of a line's id. Node ids never contain `:`. */
export const LINE_ID_PREFIX = 'line:'

const LINE_CONTAINERS: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'notice', 'wnotice', 'quote', 'list_item',
  'center', 'left', 'right', 'align', 'scroll', 'container',
])

/** Children that end a line rather than belong to one. */
export function breaksLine(kind: string): boolean {
  return isBlockKind(kind as NodeKind) || kind === 'box_tail'
}

/** A line inside `container`: its children `[from, to)` and their span. */
export interface VNextTextLine {
  readonly id: string
  readonly container: VNextNodeView
  readonly from: number
  readonly to: number
  readonly start: number
  readonly end: number
}

/** Whether `kind` is a container whose content is split into lines. */
export function hasLines(kind: string): boolean {
  return LINE_CONTAINERS.has(kind)
}

/** Whether `node`'s content is split into lines: a container kind, or an inline wrapper holding a block. */
export function vNextBearsLines(node: VNextNodeView): boolean {
  if (LINE_CONTAINERS.has(node.kindName)) return true
  if (isBlockKind(node.kindName as NodeKind) || node.kindName === 'document' || node.kindName === 'paragraph') return false
  const children = node.children()
  for (let i = 0; i < children.length; i++) {
    if (isBlockKind(children[i]!.kindName as NodeKind)) return true
  }
  return false
}

export function isLineId(id: string): boolean {
  return id.startsWith(LINE_ID_PREFIX)
}

function vNextLineAt(container: VNextNodeView, from: number, children: readonly VNextNodeView[]): VNextTextLine {
  let to = from
  while (to < children.length) {
    const kid = children[to]
    if (!kid || breaksLine(kid.kindName)) break
    to++
  }
  const first = children[from]!
  const last = children[to - 1]!
  return {
    id: LINE_ID_PREFIX + String(first.occurrenceId),
    container,
    from,
    to,
    start: first.utf16Start,
    end: last.utf16End,
  }
}

/** Every line of `container`, in order. Empty when it has no lines. */
export function vNextLinesOf(container: VNextNodeView): VNextTextLine[] {
  if (!vNextBearsLines(container)) return []
  const lines: VNextTextLine[] = []
  const children = container.children()
  let i = 0
  while (i < children.length) {
    if (breaksLine(children[i]!.kindName)) {
      i++
      continue
    }
    const line = vNextLineAt(container, i, children)
    lines.push(line)
    i = line.to
  }
  return lines
}

/**
 * The line at `offset` (or enclosing `target`) inside `rev`, or `null` when
 * the position is not inside a line-bearing container.
 */
export function vNextLineOf(rev: VNextDocumentRevision, offset: number): VNextTextLine | null {
  const probe = offset > 0 && offset === rev.source.utf16Length ? offset - 1 : offset
  const chain = findVNextAncestorChain(rev.syntax, probe)
  if (chain.length < 2) return null

  let childIdx = chain.length - 1
  let parentIdx = childIdx - 1
  while (parentIdx >= 0 && !vNextBearsLines(chain[parentIdx]!)) {
    if (breaksLine(chain[parentIdx]!.kindName)) return null
    childIdx = parentIdx
    parentIdx--
  }
  if (parentIdx < 0) return null
  const container = chain[parentIdx]!
  const child = chain[childIdx]!
  if (breaksLine(child.kindName)) return null

  const kids = container.children()
  let idx = kids.findIndex((k) => k.occurrenceId === child.occurrenceId)
  if (idx < 0) return null
  while (idx > 0 && !breaksLine(kids[idx - 1]!.kindName)) idx--
  return vNextLineAt(container, idx, kids)
}

/** Resolves a `line:<occurrenceId>` id against `rev`, or `null` if stale/invalid. */
export function resolveVNextLineId(rev: VNextDocumentRevision, id: string): VNextTextLine | null {
  if (!isLineId(id)) return null
  const occNum = Number(id.slice(LINE_ID_PREFIX.length))
  if (!Number.isInteger(occNum) || occNum < 0) return null
  const first = findVNextNodeView(rev.syntax, occNum as OccurrenceId)
  if (!first || breaksLine(first.kindName)) return null
  const chain = findVNextAncestorChain(rev.syntax, first.utf16Start)
  const firstIdx = chain.findIndex((n) => n.occurrenceId === first.occurrenceId)
  if (firstIdx <= 0) return null
  const container = chain[firstIdx - 1]!
  if (!vNextBearsLines(container)) return null
  const kids = container.children()
  const idx = kids.findIndex((k) => k.occurrenceId === first.occurrenceId)
  if (idx < 0) return null
  if (idx > 0 && !breaksLine(kids[idx - 1]!.kindName)) return null
  return vNextLineAt(container, idx, kids)
}
