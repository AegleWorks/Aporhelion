/**
 * Writes one pair of tags around stretches of text without breaking the tags
 * already there (`BBCode/contentModel.ts`): a style that cannot hold the new tag
 * is closed before it and opened again inside and after it.
 */

import { replacesInside } from '../BBCode/contentModel'
import type { Utf16Edit, Utf16Offset, Utf16Span } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import type { VNextNodeView } from './VNextCommands'

export interface WrapPair {
  readonly kind: string
  /** One for all stretches, or one for each. */
  readonly open: string | ((index: number) => string)
  readonly close: string | ((index: number) => string)
}

export interface WrapEdits {
  readonly edits: Utf16Edit[]
  /** Where an offset of a wrapped stretch ends up. At the edges of one, inside the new pair. */
  readonly map: (offset: Utf16Offset, edge?: 'start' | 'end') => Utf16Offset
}

/** Text a reader sees, tags aside. */
const isDrawn = (text: string): boolean => text.replace(/\[[^\]\n]*\]/g, '').trim() !== ''

/** What goes in at one offset, in the order it is written. */
interface Insertion {
  tail: string
  reopen: string
  cut: string
  head: string
}

/**
 * `spans` are in source order and do not overlap. A tag `cutBy` names never
 * holds the new pair; `carried` ones go on inside it, the others give way.
 */
export function planWrapEdits(
  rev: VNextDocumentRevision,
  root: VNextNodeView,
  spans: readonly Utf16Span[],
  pair: WrapPair,
  cutBy: (holder: string) => boolean,
  carried = true,
): WrapEdits {
  const holders: VNextNodeView[] = []
  const removed: Utf16Span[] = []
  const visit = (node: VNextNodeView): void => {
    const touching = spans.filter((s) => node.utf16Start < s.end && node.utf16End > s.start)
    if (touching.length === 0) return
    if (node.leading > 0 && node.trailing > 0) {
      const inside = touching.some((s) => node.utf16Start >= s.start && node.utf16End <= s.end)
      if (inside && replacesInside(pair.kind, node.kindName)) {
        removed.push({ start: node.utf16Start, end: node.innerStart }, { start: node.innerEnd, end: node.utf16End })
      } else if (!inside && cutBy(node.kindName)) {
        holders.push(node)
      }
    }
    for (const child of node.children()) visit(child)
  }
  visit(root)

  const insertions = new Map<Utf16Offset, Insertion>()
  const at = (offset: Utf16Offset): Insertion => {
    let found = insertions.get(offset)
    if (!found) insertions.set(offset, (found = { tail: '', reopen: '', cut: '', head: '' }))
    return found
  }
  const openOf = (node: VNextNodeView) => rev.source.slice(node.utf16Start, node.innerStart)
  const closeOf = (node: VNextNodeView) => rev.source.slice(node.innerEnd, node.utf16End)

  const textOf = (tag: WrapPair['open'], index: number) => (typeof tag === 'string' ? tag : tag(index))
  for (const [index, span] of spans.entries()) {
    // From the outermost in: openers are added at the end, closers at the start.
    let opens = ''
    let closes = ''
    if (carried) {
      for (const node of holders) {
        if (node.innerStart >= span.end || node.innerEnd <= span.start) continue
        if (node.utf16Start < span.start) opens += openOf(node)
        if (node.utf16End > span.end) closes = closeOf(node) + closes
      }
    }
    at(span.start).head = textOf(pair.open, index) + opens
    at(span.end).tail = closes + textOf(pair.close, index)
  }

  for (const node of holders) {
    const mine = spans.filter((s) => node.utf16Start < s.end && node.utf16End > s.start)
    let from: Utf16Offset = node.innerStart
    let first = true
    const gap = (to: Utf16Offset, last: boolean): void => {
      const text = rev.source.slice(from, to)
      const drawn = isDrawn(text)
      if (drawn) {
        // The line breaks beside the new tag stay out of the pieces.
        if (!first) {
          const start = from + /^\n*/.exec(text)![0].length
          at(start).reopen += openOf(node)
        }
        if (!last) {
          const end = to - /\n*$/.exec(text)![0].length
          at(end).cut = closeOf(node) + at(end).cut
        }
      } else {
        if (first) removed.push({ start: node.utf16Start, end: node.innerStart })
        if (last) removed.push({ start: node.innerEnd, end: node.utf16End })
      }
    }
    for (const span of mine) {
      if (node.utf16Start < span.start) gap(span.start, false)
      first = false
      from = span.end
    }
    const lastSpan = mine[mine.length - 1]!
    if (node.utf16End > lastSpan.end) gap(node.innerEnd, true)
  }

  const edits: Utf16Edit[] = []
  for (const [offset, { tail, reopen, cut, head }] of insertions) {
    const text = tail + reopen + cut + head
    if (text !== '') edits.push({ start: offset, end: offset, insertedText: text })
  }
  for (const { start, end } of removed) {
    // One edit per offset: two at the same one have no order of their own.
    const same = edits.findIndex((e) => e.start === start && e.end === start)
    if (same >= 0) edits[same] = { start, end, insertedText: edits[same]!.insertedText }
    else edits.push({ start, end, insertedText: '' })
  }
  edits.sort((a, b) => a.start - b.start || a.end - b.end)

  const map = (offset: Utf16Offset, edge: 'start' | 'end' = 'start'): Utf16Offset => {
    let shift = 0
    for (const edit of edits) {
      if (edit.start > offset || (edit.start === offset && edge === 'end')) break
      if (edit.end > offset) return edit.start + shift + edit.insertedText.length
      shift += edit.insertedText.length - (edit.end - edit.start)
    }
    return offset + shift
  }
  return { edits, map }
}
