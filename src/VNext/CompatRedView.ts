/**
 * Quasar vNext — Phase 3: Strictly Read-Only CompatRedView Projection
 *
 * Read-only facade over VNextSyntaxSnapshot + SourceSnapshot for legacy consumers
 * during staged migration. NEVER stores mutable state, NEVER reparents nodes,
 * NEVER mutates Range objects, and NEVER becomes a second source of truth.
 */

import type { OccurrenceId, SourceSnapshot, Utf16Offset } from './contracts'
import { extractSourceAttrText, findAtOffset } from './SyntaxCursor'
import {
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'

export interface ReadOnlyRange {
  readonly start: Utf16Offset
  readonly end: Utf16Offset
}

export interface CompatRedNodeView {
  readonly id: string
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly range: ReadOnlyRange
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly attrText: string | undefined
  readonly text: string
  readonly childCount: number
  childAt(index: number): CompatRedNodeView | null
  findNodeAtOffset(utf16Offset: Utf16Offset): CompatRedNodeView | null
}

function projectChunkSlot(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  chunk: VNextSyntaxChunk,
  slot: number,
  chunkBaseOff: Utf16Offset,
): CompatRedNodeView {
  const s = chunkBaseOff + chunk.startDelta(slot)
  const w = chunk.width(slot)
  const l = chunk.leading(slot)
  const t = chunk.trailing(slot)
  const occId = chunk.occurrenceId(slot)
  const range: ReadOnlyRange = Object.freeze({ start: s, end: s + w })

  const directChildSlots = (): number[] => {
    const out: number[] = []
    const end = slot + chunk.subtreeSize(slot)
    let c = slot + 1
    while (c < end) {
      out.push(c)
      c += chunk.subtreeSize(c)
    }
    return out
  }

  let cachedSlots: number[] | null = null
  const slots = () => (cachedSlots ??= directChildSlots())

  const view: CompatRedNodeView = {
    id: `occ:${occId}`,
    occurrenceId: occId,
    kind: snapshot.kinds[chunk.kindId(slot)],
    range,
    innerStart: s + l,
    innerEnd: s + w - t,
    attrText: chunk.attrText(slot) ?? extractSourceAttrText(source, s, l),
    get text() { return chunk.syntheticText(slot) ?? source.slice(s, s + w) },
    get childCount() { return slots().length },
    childAt(index: number): CompatRedNodeView | null {
      const list = slots()
      if (index < 0 || index >= list.length) return null
      return projectChunkSlot(snapshot, source, chunk, list[index], chunkBaseOff)
    },
    findNodeAtOffset(utf16Offset: Utf16Offset): CompatRedNodeView | null {
      if (utf16Offset < s || utf16Offset >= s + w) return null
      const hit = findAtOffset(snapshot, utf16Offset)
      if (!hit) return null
      return hit.target.kind === 'chunk'
        ? projectChunkSlot(snapshot, source, hit.target, hit.slot, hit.utf16Start - hit.target.startDelta(hit.slot))
        : projectContainer(snapshot, source, hit.target, hit.utf16Start)
    },
  }
  return Object.freeze(view)
}

function projectContainer(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  container: VNextContainerNode,
  baseOff: Utf16Offset,
): CompatRedNodeView {
  const s = baseOff
  const e = s + container.utf16Width
  const range: ReadOnlyRange = Object.freeze({ start: s, end: e })

  const flattenDirectChildren = (): { item: VNextSyntaxChunk | VNextContainerNode; rootIdx: number; baseOff: Utf16Offset }[] => {
    const out: { item: VNextSyntaxChunk | VNextContainerNode; rootIdx: number; baseOff: Utf16Offset }[] = []
    const visit = (b: VNextChildBranch, off: Utf16Offset) => {
      let cur = off
      for (let i = 0; i < b.children.length; i++) {
        const c = b.children[i]
        if (c.kind === 'branch') visit(c, cur)
        else if (c.kind === 'container') out.push({ item: c, rootIdx: -1, baseOff: cur })
        else {
          for (let r = 0; r < c.rootCount; r++) out.push({ item: c, rootIdx: r, baseOff: cur })
        }
        cur += c.utf16Width
      }
    }
    visit(container.body, s + container.leading)
    return out
  }

  let cachedChildren: ReturnType<typeof flattenDirectChildren> | null = null
  const children = () => (cachedChildren ??= flattenDirectChildren())

  const view: CompatRedNodeView = {
    id: `occ:${container.occurrenceId}`,
    occurrenceId: container.occurrenceId,
    kind: snapshot.kinds[container.kindId],
    range,
    innerStart: s + container.leading,
    innerEnd: e - container.trailing,
    attrText: container.attrText ?? extractSourceAttrText(source, s, container.leading),
    get text() { return container.syntheticText ?? source.slice(s, e) },
    get childCount() { return children().length },
    childAt(index: number): CompatRedNodeView | null {
      const list = children()
      if (index < 0 || index >= list.length) return null
      const entry = list[index]
      return entry.item.kind === 'container'
        ? projectContainer(snapshot, source, entry.item, entry.baseOff)
        : projectChunkSlot(snapshot, source, entry.item, entry.item.rootSlot(entry.rootIdx), entry.baseOff)
    },
    findNodeAtOffset(utf16Offset: Utf16Offset): CompatRedNodeView | null {
      if (utf16Offset < s || utf16Offset >= e) return null
      const hit = findAtOffset(snapshot, utf16Offset)
      if (!hit) return null
      return hit.target.kind === 'chunk'
        ? projectChunkSlot(snapshot, source, hit.target, hit.slot, hit.utf16Start - hit.target.startDelta(hit.slot))
        : projectContainer(snapshot, source, hit.target, hit.utf16Start)
    },
  }
  return Object.freeze(view)
}

/** Create a strictly read-only CompatRedNodeView over a VNextSyntaxSnapshot. */
export function createCompatRedView(snapshot: VNextSyntaxSnapshot, source: SourceSnapshot): CompatRedNodeView {
  return projectContainer(snapshot, source, snapshot.root, 0)
}
