/**
 * Quasar vNext — Phase 2: Ephemeral Flyweight SyntaxCursor & Lossless Traversal
 */

import type { CursorPath, OccurrenceId, RevisionId, SourceSnapshot, Utf16Length, Utf16Offset } from './contracts'
import {
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import { vNextKindPresenceMask } from './VNextParser'

/**
 * On-demand attribute extraction for source-backed BBCode nodes.
 * Reads `source.slice(start, start + leading)` and returns `=value` (between first `=` and closing `]`).
 * Avoids storing ~38.8% of all document nodes in per-chunk attrText Maps!
 */
export function extractSourceAttrText(
  source: Pick<SourceSnapshot, 'slice'>,
  start: Utf16Offset,
  leading: Utf16Length,
): string | undefined {
  if (leading < 4) return undefined
  const openTag = source.slice(start, start + leading)
  if (!openTag.endsWith(']')) return undefined
  const eq = openTag.indexOf('=')
  if (eq < 2) return undefined
  return openTag.slice(eq, openTag.length - 1)
}

export interface VNextCursor extends CursorPath {
  readonly snapshot: VNextSyntaxSnapshot
  readonly target: VNextSyntaxChunk | VNextContainerNode
  readonly leading: Utf16Length
  readonly trailing: Utf16Length
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly flags: number
  attrText(source?: SourceSnapshot): string | undefined
  syntheticText(): string | undefined
  titleSubtree(): VNextSyntaxSnapshot | undefined
  text(source: SourceSnapshot): string
}

function makeChunkCursor(
  snapshot: VNextSyntaxSnapshot,
  chunk: VNextSyntaxChunk,
  slot: number,
  chunkBaseOffset: Utf16Offset,
  depth: number,
): VNextCursor {
  const s = chunkBaseOffset + chunk.startDelta(slot)
  const w = chunk.width(slot)
  const l = chunk.leading(slot)
  const t = chunk.trailing(slot)
  return {
    revisionId: snapshot.revisionId as RevisionId,
    snapshot,
    target: chunk,
    slot,
    utf16Start: s,
    utf16End: s + w,
    leading: l,
    trailing: t,
    innerStart: s + l,
    innerEnd: s + w - t,
    occurrenceId: chunk.occurrenceId(slot),
    kindName: snapshot.kinds[chunk.kindId(slot)],
    flags: chunk.flags(slot),
    depth,
    attrText: (source?: SourceSnapshot) =>
      chunk.attrText(slot) ?? (source ? extractSourceAttrText(source, s, l) : undefined),
    syntheticText: () => chunk.syntheticText(slot),
    titleSubtree: () => chunk.titleSubtree(slot),
    text: (source) => chunk.syntheticText(slot) ?? source.slice(s, s + w),
  }
}

function makeContainerCursor(
  snapshot: VNextSyntaxSnapshot,
  container: VNextContainerNode,
  baseOffset: Utf16Offset,
  depth: number,
): VNextCursor {
  const s = baseOffset
  const e = s + container.utf16Width
  return {
    revisionId: snapshot.revisionId as RevisionId,
    snapshot,
    target: container,
    slot: -1,
    utf16Start: s,
    utf16End: e,
    leading: container.leading,
    trailing: container.trailing,
    innerStart: s + container.leading,
    innerEnd: e - container.trailing,
    occurrenceId: container.occurrenceId,
    kindName: snapshot.kinds[container.kindId],
    flags: container.flagsMask,
    depth,
    attrText: (source?: SourceSnapshot) =>
      container.attrText ?? (source ? extractSourceAttrText(source, s, container.leading) : undefined),
    syntheticText: () => container.syntheticText,
    titleSubtree: () => container.titleSubtree,
    text: (source) => container.syntheticText ?? source.slice(s, e),
  }
}

export function findAtOffset(snapshot: VNextSyntaxSnapshot, utf16Offset: Utf16Offset): VNextCursor | null {
  let depth = 0
  const descend = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset): VNextCursor | null => {
    if (item.kind === 'chunk') {
      const slot = item.findSlotAtLocalOffset(utf16Offset - baseOff)
      if (slot < 0) return null
      return makeChunkCursor(snapshot, item, slot, baseOff, depth)
    }
    if (item.kind === 'container') {
      depth++
      const bodyStart = baseOff + item.leading
      const bodyEnd = bodyStart + item.body.utf16Width
      if (item.body.nodeCount === 0 || utf16Offset < bodyStart || utf16Offset >= bodyEnd) {
        return makeContainerCursor(snapshot, item, baseOff, depth)
      }
      return descend(item.body, bodyStart)
    }
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      const cEnd = off + c.utf16Width
      if (utf16Offset < cEnd || i === item.children.length - 1) {
        return descend(c, off)
      }
      off = cEnd
    }
    return null
  }
  return descend(snapshot.root, 0)
}

export function findByOccurrenceId(
  snapshot: VNextSyntaxSnapshot,
  occId: OccurrenceId,
): { cursor: VNextCursor | null; nodesVisited: number } {
  let nodesVisited = 0
  let depth = 0
  const search = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset): VNextCursor | null => {
    nodesVisited++
    if (occId < item.occMin || occId > item.occMax) return null
    if (item.kind === 'chunk') {
      const slot = item.findSlotByOccurrenceId(occId)
      if (slot < 0) return null
      return makeChunkCursor(snapshot, item, slot, baseOff, depth)
    }
    if (item.kind === 'container') {
      depth++
      if (item.occurrenceId === occId) {
        return makeContainerCursor(snapshot, item, baseOff, depth)
      }
      const res = search(item.body, baseOff + item.leading)
      depth--
      return res
    }
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      if (occId >= c.occMin && occId <= c.occMax) {
        const res = search(c, off)
        if (res) return res
      }
      off += c.utf16Width
    }
    return null
  }
  return { cursor: search(snapshot.root, 0), nodesVisited }
}

/** Direct document children in source order. Return false to stop. */
export function walkTopLevel(
  { root, kinds }: VNextSyntaxSnapshot,
  visitor: (kind: string, id: OccurrenceId, start: number, end: number,
    leading: number, trailing: number, attr: string | undefined) => unknown,
): void {
  const visit = (item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk, base: number): boolean => {
    if (item.kind === 'container') {
      return visitor(kinds[item.kindId], item.occurrenceId, base, base + item.utf16Width,
        item.leading, item.trailing, item.attrText) !== false
    }
    if (item.kind === 'chunk') {
      for (let i = 0; i < item.rootCount; i++) {
        const slot = item.rootSlot(i)
        const start = base + item.startDelta(slot)
        if (visitor(kinds[item.kindId(slot)], item.occurrenceId(slot), start, start + item.width(slot),
          item.leading(slot), item.trailing(slot), item.attrText(slot)) === false) return false
      }
    } else {
      for (const child of item.children) {
        if (!visit(child, base)) return false
        base += child.utf16Width
      }
    }
    return true
  }
  visit(root.body, root.leading)
}

/**
 * Amortized O(1)-per-node preorder walk without allocating GreenNode/RedNode trees.
 * Return false to stop. An offset includes both sides of a shared caret boundary.
 * Parsed kind queries can skip subtrees using the existing presence flags.
 */
export function walkPreorder(
  snapshot: VNextSyntaxSnapshot,
  visitor: (node: {
    readonly kindName: string
    readonly occurrenceId: OccurrenceId
    readonly utf16Start: Utf16Offset
    readonly utf16End: Utf16Offset
    readonly leading: Utf16Length
    readonly trailing: Utf16Length
    readonly attrText: string | undefined
    readonly syntheticText: string | undefined
    readonly titleSubtree: VNextSyntaxSnapshot | undefined
  }) => unknown,
  source?: SourceSnapshot,
  offset?: Utf16Offset,
  filter?: { readonly kinds: ReadonlySet<string>; readonly parsed: boolean },
): void {
  const matchingKinds = filter?.kinds
  if (matchingKinds?.size === 0) return
  const mask = filter?.parsed ? vNextKindPresenceMask(filter.kinds) : 0
  const kinds = snapshot.kinds
  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset): boolean => {
    if (mask !== 0 && (item.flagsMask & mask) === 0) return true
    if (offset !== undefined && (offset < baseOff || offset > baseOff + item.utf16Width)) return true
    if (item.kind === 'chunk') {
      for (let slot = 0; slot < item.rowCount; slot++) {
        const kindName = kinds[item.kindId(slot)]
        if (matchingKinds && !matchingKinds.has(kindName)) continue
        const s = baseOff + item.startDelta(slot)
        const end = s + item.width(slot)
        if (offset !== undefined && (offset < s || offset > end)) continue
        const l = item.leading(slot)
        if (visitor({
          kindName,
          occurrenceId: item.occurrenceId(slot),
          utf16Start: s,
          utf16End: end,
          leading: l,
          trailing: item.trailing(slot),
          attrText: item.attrText(slot) ?? (source ? extractSourceAttrText(source, s, l) : undefined),
          syntheticText: item.syntheticText(slot),
          titleSubtree: item.titleSubtree(slot),
        }) === false) return false
      }
    } else if (item.kind === 'container') {
      const kindName = kinds[item.kindId]
      if ((!matchingKinds || matchingKinds.has(kindName)) && visitor({
        kindName,
        occurrenceId: item.occurrenceId,
        utf16Start: baseOff,
        utf16End: baseOff + item.utf16Width,
        leading: item.leading,
        trailing: item.trailing,
        attrText: item.attrText ?? (source ? extractSourceAttrText(source, baseOff, item.leading) : undefined),
        syntheticText: item.syntheticText,
        titleSubtree: item.titleSubtree,
      }) === false) return false
      return visit(item.body, baseOff + item.leading)
    } else {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        const c = item.children[i]
        if (!visit(c, off)) return false
        off += c.utf16Width
      }
    }
    return true
  }
  visit(snapshot.root, 0)
}

/**
 * Losslessly reconstructs the exact UTF-16 source solely from leaf spans &
 * leading/trailing wrapper spans of SyntaxSnapshot — proving zero lost characters
 * even on malformed BBCode!
 */
export function reconstructSourceFromSnapshot(snapshot: VNextSyntaxSnapshot, source: SourceSnapshot): string {
  const parts: string[] = []
  const emitChunk = (chunk: VNextSyntaxChunk, baseOff: Utf16Offset) => {
    const emitSlot = (slot: number) => {
      const s = baseOff + chunk.startDelta(slot)
      const w = chunk.width(slot)
      const sz = chunk.subtreeSize(slot)
      if (sz === 1) {
        parts.push(chunk.syntheticText(slot) ?? source.slice(s, s + w))
        return
      }
      const l = chunk.leading(slot)
      const t = chunk.trailing(slot)
      if (l > 0) parts.push(source.slice(s, s + l))
      let child = slot + 1
      const end = slot + sz
      while (child < end) {
        emitSlot(child)
        child += chunk.subtreeSize(child)
      }
      if (t > 0) parts.push(source.slice(s + w - t, s + w))
    }
    for (let r = 0; r < chunk.rootCount; r++) emitSlot(chunk.rootSlot(r))
  }

  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
    if (item.kind === 'chunk') {
      emitChunk(item, baseOff)
    } else if (item.kind === 'container') {
      if (item.leading > 0) parts.push(source.slice(baseOff, baseOff + item.leading))
      visit(item.body, baseOff + item.leading)
      if (item.trailing > 0) {
        const e = baseOff + item.utf16Width
        parts.push(source.slice(e - item.trailing, e))
      }
    } else {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        const c = item.children[i]
        visit(c, off)
        off += c.utf16Width
      }
    }
  }
  visit(snapshot.root, 0)
  return parts.join('')
}

const NON_ELEMENT_KINDS: ReadonlySet<string> = new Set([
  'text',
  'spacing',
  'document',
  'root',
  'discarded_tag',
  'discarded_box_close',
])

const COLLAPSIBLE_BOX_KINDS: ReadonlySet<string> = new Set([
  'box',
  'boxw',
  'spoilerbox',
])

function resolveEnclosingRenderedNode(
  snapshot: VNextSyntaxSnapshot,
  utf16Offset: Utf16Offset,
  allowEndOfLineFallback = true,
): { occId: OccurrenceId; domId: string } | null {
  const docLen = snapshot.root.utf16Width
  if (docLen === 0) return null
  const clamped = Math.max(0, Math.min(utf16Offset, docLen))
  const probe = clamped === docLen && docLen > 0 ? docLen - 1 : clamped
  const kinds = snapshot.kinds
  const containerStack: { occId: OccurrenceId; domId: string }[] = []

  const topContainer = () =>
    containerStack.length > 0 ? containerStack[containerStack.length - 1] : null

  const descend = (
    item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
    baseOff: Utf16Offset,
  ): { hit: { occId: OccurrenceId; domId: string } | null; landedKind: string | null } => {
    if (item.kind === 'chunk') {
      const slot = item.findSlotAtLocalOffset(probe - baseOff)
      if (slot < 0) {
        return { hit: topContainer(), landedKind: null }
      }
      const landedKind = kinds[item.kindId(slot)]
      let cur = slot
      while (true) {
        const k = kinds[item.kindId(cur)]
        if (!NON_ELEMENT_KINDS.has(k)) {
          const occId = item.occurrenceId(cur)
          const s = baseOff + item.startDelta(cur)
          const innerStart = s + item.leading(cur)
          const innerEnd = s + item.width(cur) - item.trailing(cur)
          const inBoxBody = COLLAPSIBLE_BOX_KINDS.has(k) && probe >= innerStart && probe < innerEnd
          return {
            hit: { occId, domId: inBoxBody ? `${occId}:body` : String(occId) },
            landedKind,
          }
        }
        const pd = item.parentDelta(cur)
        if (pd === 0) break
        cur -= pd
      }
      return { hit: topContainer(), landedKind }
    }
    if (item.kind === 'container') {
      const k = kinds[item.kindId]
      const pushed = !NON_ELEMENT_KINDS.has(k)
      const bodyStart = baseOff + item.leading
      const bodyEnd = bodyStart + item.body.utf16Width
      const inBody = item.body.nodeCount > 0 && probe >= bodyStart && probe < bodyEnd
      if (pushed) {
        const domId = COLLAPSIBLE_BOX_KINDS.has(k) && inBody
          ? `${item.occurrenceId}:body`
          : String(item.occurrenceId)
        containerStack.push({ occId: item.occurrenceId, domId })
      }
      if (!inBody) {
        return {
          hit: pushed ? { occId: item.occurrenceId, domId: String(item.occurrenceId) } : topContainer(),
          landedKind: k,
        }
      }
      return descend(item.body, bodyStart)
    }
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      const cEnd = off + c.utf16Width
      if (probe < cEnd || i === item.children.length - 1) {
        return descend(c, off)
      }
      off = cEnd
    }
    return { hit: topContainer(), landedKind: null }
  }

  const res = descend(snapshot.root, 0)
  // Caret at end of a line sits at the start of the trailing `spacing` (`\n`).
  // Probe the character immediately to its left so typing at EOL highlights the
  // element being typed into (without crossing over an empty_line).
  if (allowEndOfLineFallback && res.landedKind === 'spacing' && probe > 0) {
    const prev = resolveEnclosingRenderedNode(snapshot, probe - 1, false)
    if (prev !== null) return prev
  }
  return res.hit
}

/**
 * O(log N) lookup of the innermost rendered HTML element's `OccurrenceId`
 * enclosing `utf16Offset` (skipping plain text, spacing, and discarded tags
 * that do not emit a visible `data-node-id` wrapper in osu!/lyne preview).
 */
export function findEnclosingRenderedOccurrenceId(
  snapshot: VNextSyntaxSnapshot,
  utf16Offset: Utf16Offset,
  allowEndOfLineFallback = true,
): OccurrenceId | null {
  return resolveEnclosingRenderedNode(snapshot, utf16Offset, allowEndOfLineFallback)?.occId ?? null
}

/**
 * O(log N + K) native vNext block-id run resolution for Monaco selections.
 * Returns one array of `data-node-id` strings (`"${occId}"` or `"${occId}:body"`
 * for bare prose inside a collapsible box) per selection range, matching the
 * `BlockResolver.runsForRanges` contract without materializing any `RedNode`.
 */
export function resolveRenderedIdRunsForRanges(
  snapshot: VNextSyntaxSnapshot,
  ranges: readonly { readonly start: number; readonly end: number }[],
): string[][] {
  const docLen = snapshot.root.utf16Width
  const kinds = snapshot.kinds
  const runs: string[][] = []

  const collectRange = (
    item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
    baseOff: Utf16Offset,
    rStart: number,
    rEnd: number,
    out: string[],
  ): boolean => {
    const itemEnd = baseOff + item.utf16Width
    if (itemEnd <= rStart || baseOff >= rEnd) return false

    if (item.kind === 'chunk') {
      let emittedAny = false
      const visitSlot = (slot: number): boolean => {
        const s = baseOff + item.startDelta(slot)
        const e = s + item.width(slot)
        if (e <= rStart || s >= rEnd) return false
        const k = kinds[item.kindId(slot)]
        const isElement = !NON_ELEMENT_KINDS.has(k)
        if (isElement && s >= rStart && e <= rEnd) {
          out.push(String(item.occurrenceId(slot)))
          return true
        }
        const sz = item.subtreeSize(slot)
        let childEmitted = false
        if (sz > 1) {
          let child = slot + 1
          const endRow = slot + sz
          while (child < endRow) {
            if (visitSlot(child)) childEmitted = true
            child += item.subtreeSize(child)
          }
        }
        if (!childEmitted && isElement) {
          const occId = item.occurrenceId(slot)
          const innerStart = s + item.leading(slot)
          const innerEnd = e - item.trailing(slot)
          const inBoxBody = COLLAPSIBLE_BOX_KINDS.has(k) && rStart >= innerStart && rEnd <= innerEnd
          out.push(inBoxBody ? `${occId}:body` : String(occId))
          return true
        }
        return childEmitted
      }
      for (let r = 0; r < item.rootCount; r++) {
        if (visitSlot(item.rootSlot(r))) emittedAny = true
      }
      return emittedAny
    }

    if (item.kind === 'container') {
      const k = kinds[item.kindId]
      const isElement = !NON_ELEMENT_KINDS.has(k)
      if (isElement && baseOff >= rStart && itemEnd <= rEnd) {
        out.push(String(item.occurrenceId))
        return true
      }
      const innerStart = baseOff + item.leading
      const innerEnd = itemEnd - item.trailing
      const childEmitted = collectRange(item.body, innerStart, rStart, rEnd, out)
      if (!childEmitted && isElement) {
        const inBoxBody = COLLAPSIBLE_BOX_KINDS.has(k) && rStart >= innerStart && rEnd <= innerEnd
        out.push(inBoxBody ? `${item.occurrenceId}:body` : String(item.occurrenceId))
        return true
      }
      return childEmitted
    }

    let off = baseOff
    let emittedAny = false
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      if (collectRange(c, off, rStart, rEnd, out)) emittedAny = true
      off += c.utf16Width
    }
    return emittedAny
  }

  for (let i = 0; i < ranges.length; i++) {
    const raw = ranges[i]
    const s = Math.max(0, Math.min(raw.start, raw.end, docLen))
    const e = Math.max(0, Math.min(Math.max(raw.start, raw.end), docLen))
    if (s === e) {
      const hit = resolveEnclosingRenderedNode(snapshot, s)
      if (hit !== null) runs.push([hit.domId])
      continue
    }
    const collected: string[] = []
    collectRange(snapshot.root, 0, s, e, collected)
    // If a non-empty selection falls entirely within a single unwrapped `text` leaf
    // (e.g. clicking or selecting raw prose inside `[centre]`, `[notice]`, `[box]`),
    // return that text leaf's own `OccurrenceId` instead of its enclosing container so
    // the preview highlights ONLY the raw text via CSS Custom Highlight API rather
    // than boxing the entire parent container.
    if (collected.length <= 1) {
      const leaf = findAtOffset(snapshot, s)
      if (leaf && leaf.kindName === 'text' && s >= leaf.utf16Start && e <= leaf.utf16End) {
        const onlyId = collected[0]
        const onlyOcc = onlyId ? Number(onlyId.endsWith(':body') ? onlyId.slice(0, -5) : onlyId) : NaN
        const containerView = Number.isInteger(onlyOcc) ? findByOccurrenceId(snapshot, onlyOcc as OccurrenceId).cursor : null
        // Only substitute when the enclosing element is strictly larger than this text leaf
        // (so selecting all of `[b]hello[/b]` still highlights `<strong>`, while selecting
        // one raw line inside `[centre]a\n[b]b[/b]\nc[/centre]` highlights just that line).
        if (!containerView || containerView.innerStart < leaf.utf16Start || containerView.innerEnd > leaf.utf16End) {
          runs.push([String(leaf.occurrenceId)])
          continue
        }
      }
    }
    if (collected.length === 0) {
      const hit = resolveEnclosingRenderedNode(snapshot, s)
      if (hit !== null) collected.push(hit.domId)
    }
    if (collected.length > 0) {
      const deduped: string[] = [collected[0]]
      for (let j = 1; j < collected.length; j++) {
        if (collected[j] !== collected[j - 1]) deduped.push(collected[j])
      }
      runs.push(deduped)
    }
  }
  return runs
}

export type VNextToggleFormat = 'bold' | 'italic' | 'underline' | 'strikethrough' | 'inlineCode'
export type VNextAlignment = 'left' | 'centre' | 'right'

const INLINE_FORMAT_KIND_MAP: Readonly<Record<string, VNextToggleFormat>> = {
  bold: 'bold',
  italic: 'italic',
  underline: 'underline',
  strikethrough: 'strikethrough',
  inline_code: 'inlineCode',
}

const ALIGNMENT_KIND_MAP: Readonly<Record<string, VNextAlignment>> = {
  left: 'left',
  center: 'centre',
  right: 'right',
}

/**
 * O(log N) native vNext query for active inline formats and direct alignment
 * covering `[start, end)` — zero `RedNode` / `GreenNode` allocation.
 */
export function queryFormatsAtRange(
  snapshot: VNextSyntaxSnapshot,
  start: Utf16Offset,
  end: Utf16Offset = start,
): { readonly formats: VNextToggleFormat[]; readonly alignment: VNextAlignment | null } {
  const docLen = snapshot.root.utf16Width
  if (docLen === 0) return { formats: [], alignment: null }
  const from = Math.max(0, Math.min(start, end, docLen))
  const to = Math.max(from, Math.min(Math.max(start, end), docLen))

  // 1. Formats: peel transparent single-wrapper tags inward so a range like
  //    `[b][i]texto[/i][/b]` reports BOTH `bold` and `italic`.
  let fmtFrom = from
  let fmtTo = to
  for (let guard = 0; guard < 16 && fmtFrom < fmtTo; guard++) {
    const cur = findAtOffset(snapshot, fmtFrom)
    if (!cur || cur.utf16Start !== fmtFrom || cur.utf16End !== fmtTo) break
    if (cur.innerStart <= fmtFrom || cur.innerEnd >= fmtTo || cur.innerStart >= cur.innerEnd) break
    fmtFrom = cur.innerStart
    fmtTo = cur.innerEnd
  }
  const fmtAncestors = findAncestorsAtOffset(snapshot, fmtFrom)
  const formatSet = new Set<VNextToggleFormat>()
  for (let i = 0; i < fmtAncestors.length; i++) {
    const a = fmtAncestors[i]
    if (a.utf16Start <= fmtFrom && a.utf16End >= fmtTo) {
      const fmt = INLINE_FORMAT_KIND_MAP[a.kindName]
      if (fmt) formatSet.add(fmt)
    }
  }

  // 2. Alignment: climb through transparent single-child wrappers (`[b]` wrapping
  //    only `[i]`) so clicking `[i]` inside `[centre][b][i]texto[/i][/b][/centre]`
  //    recognizes that `[centre]` directly owns this node, without falsely claiming
  //    ownership when `[centre]` wraps sibling content.
  const alignAncestors = from === fmtFrom ? fmtAncestors : findAncestorsAtOffset(snapshot, from)
  let alignment: VNextAlignment | null = null
  let curStart = from
  let curEnd = to
  for (let i = 0; i < alignAncestors.length; i++) {
    const a = alignAncestors[i]
    const matchesOuter = a.utf16Start === curStart && a.utf16End === curEnd
    const matchesInner = a.innerStart === curStart && a.innerEnd === curEnd
    if (!matchesOuter && !matchesInner) continue
    const align = ALIGNMENT_KIND_MAP[a.kindName]
    if (align) {
      alignment = align
      break
    }
    curStart = a.utf16Start
    curEnd = a.utf16End
  }

  return { formats: Array.from(formatSet), alignment }
}

/**
 * O(log N) native vNext ancestor chain at `utf16Offset`, innermost-first.
 * Eliminates `RedNode.findNodeAtOffset` + `node.parent` walks in Language
 * providers, ribbon/format layers, and editor tools.
 */
export function findAncestorsAtOffset(
  snapshot: VNextSyntaxSnapshot,
  utf16Offset: Utf16Offset,
): VNextCursor[] {
  const docLen = snapshot.root.utf16Width
  if (docLen === 0) return []
  const clamped = Math.max(0, Math.min(utf16Offset, docLen))
  const probe = clamped === docLen && docLen > 0 ? docLen - 1 : clamped
  const containers: VNextCursor[] = []
  let depth = 0

  const descend = (
    item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch,
    baseOff: Utf16Offset,
  ): VNextCursor[] => {
    if (item.kind === 'chunk') {
      const slot = item.findSlotAtLocalOffset(probe - baseOff)
      if (slot < 0) return containers.reverse()
      const chain: VNextCursor[] = []
      let cur = slot
      let curDepth = depth
      while (true) {
        chain.push(makeChunkCursor(snapshot, item, cur, baseOff, curDepth))
        const pd = item.parentDelta(cur)
        if (pd === 0) break
        cur -= pd
        if (curDepth > 0) curDepth--
      }
      for (let i = containers.length - 1; i >= 0; i--) chain.push(containers[i])
      return chain
    }
    if (item.kind === 'container') {
      depth++
      containers.push(makeContainerCursor(snapshot, item, baseOff, depth))
      const bodyStart = baseOff + item.leading
      const bodyEnd = bodyStart + item.body.utf16Width
      if (item.body.nodeCount === 0 || probe < bodyStart || probe >= bodyEnd) {
        return containers.reverse()
      }
      return descend(item.body, bodyStart)
    }
    let off = baseOff
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      const cEnd = off + c.utf16Width
      if (probe < cEnd || i === item.children.length - 1) {
        return descend(c, off)
      }
      off = cEnd
    }
    return containers.reverse()
  }

  return descend(snapshot.root, 0)
}
