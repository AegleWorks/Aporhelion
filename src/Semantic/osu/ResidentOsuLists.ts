import type { SourceReader } from '../../Source/EditedText'
import type { residentRowReader } from '../../Syntax/ResidentSyntax'

/**
 * Items in a child's subtree belong to the outer list until a nested
 * explicit list claims them. The last moved item's body moves with it.
 */
export function residentOsuListItems(
  read: ReturnType<typeof residentRowReader>, source: SourceReader, start: number, checkTail: boolean,
): readonly number[] | undefined {
  const owner = read(start)
  if (!owner) return
  const end = start + owner.size
  const items: number[] = []
  let lastEnd = end
  for (let row = start + 1; row < end;) {
    const child = read(row)
    if (!child || child.size < 1 || row + child.size > end) return
    if (child.kind === 'list') {
      row += child.size
      continue
    }
    if (child.kind === 'list_item') {
      items.push(row)
      lastEnd = row + child.size
    }
    row++
  }
  if (checkTail && items.length) {
    for (let row = lastEnd; row < end; row++) {
      const child = read(row)
      if (!child) return
      if (child.size > 1 || child.kind === 'spacing' || child.kind === 'empty_line' || child.kind === 'discarded_tag') continue
      if (child.kind === 'text' && source.slice(child.start, child.start + child.width).trim() === '') continue
      return []
    }
  }
  return items
}
