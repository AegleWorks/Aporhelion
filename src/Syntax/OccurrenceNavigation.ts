import type { SourceReader } from '../Source/EditedText'
import type { RedNode } from './RedNode'
import type { residentRowReader } from './ResidentSyntax'

export interface OccurrenceNavigation<N> {
  kind(node: N): string
  text(node: N): string
  hasChildren(node: N): boolean
  trailing(node: N): number
  parent(node: N): N | null
  previous(node: N): N | null
  next(node: N): N | null
  first(node: N): N | null
  last(node: N): N | null
}

export const redOccurrenceNavigation: OccurrenceNavigation<RedNode> = {
  kind: node => node.kind,
  text: node => node.text,
  hasChildren: node => node.childCount > 0,
  trailing: node => node.green.trailingWidth,
  parent: node => node.parent,
  previous: node => node.previousSibling,
  next: node => node.nextSibling,
  first: node => node.childAt(0) ?? null,
  last: node => node.childAt(node.childCount - 1) ?? null,
}

/** Traverse immutable preorder addresses. Only a requested edge is resolved. */
export function residentOccurrenceNavigation(
  read: ReturnType<typeof residentRowReader>, source: Pick<SourceReader, 'slice'>,
): OccurrenceNavigation<number> {
  function directChild(parent: number, row: number): number | null {
    while (row > parent) {
      const next = read(row)?.parent
      if (next === parent) return row
      if (next === undefined || next >= row) return null
      row = next
    }
    return null
  }
  return {
    kind: row => read(row)?.kind ?? '',
    text(row) {
      const entry = read(row)
      return entry ? source.slice(entry.start, entry.start + entry.width) : ''
    },
    hasChildren: row => (read(row)?.size ?? 1) > 1,
    trailing: row => read(row)?.trailing ?? 0,
    parent: row => read(row)?.parent ?? null,
    previous(row) {
      const parent = read(row)?.parent
      return parent === undefined ? null : directChild(parent, row - 1)
    },
    next(row) {
      const entry = read(row)
      if (entry?.parent === undefined) return null
      const parent = read(entry.parent)
      const edge = row + entry.size
      return parent && edge < entry.parent + parent.size ? edge : null
    },
    first: row => (read(row)?.size ?? 1) > 1 ? row + 1 : null,
    last(row) {
      const size = read(row)?.size ?? 1
      return size > 1 ? directChild(row, row + size - 1) : null
    },
  }
}
