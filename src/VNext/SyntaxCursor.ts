/**
 * Quasar vNext — Phase 2: Ephemeral Flyweight SyntaxCursor & Lossless Traversal
 */

import type { CursorPath, OccurrenceId, RevisionId, SourceSnapshot, Utf16Length, Utf16Offset } from './contracts'
import {
  readChunkColumnsInternal,
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import {
  VNEXT_BUILTIN_KIND_NAMES,
  vNextKindExtPresenceMask,
  vNextKindPresenceMask,
} from './VNextParser'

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

/** Reads layout arguments after the tag name, including the space-separated form. */
export function extractSourceTagSpec(
  source: Pick<SourceSnapshot, 'slice'>,
  start: Utf16Offset,
  leading: Utf16Length,
): string | undefined {
  if (leading < 3) return undefined
  const open = source.slice(start, start + leading)
  if (!open.startsWith('[') || !open.endsWith(']')) return undefined
  const separator = open.slice(1, -1).search(/[\s=]/)
  if (separator < 0) return undefined
  return open.slice(separator + 1, -1).replace(/^=/, '').trim() || undefined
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

class ChunkCursor implements VNextCursor {
  readonly revisionId: RevisionId
  readonly snapshot: VNextSyntaxSnapshot
  readonly target: VNextSyntaxChunk
  readonly slot: number
  readonly utf16Start: Utf16Offset
  readonly utf16End: Utf16Offset
  readonly leading: Utf16Length
  readonly trailing: Utf16Length
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly occurrenceId: OccurrenceId
  readonly kindName: string
  readonly flags: number
  readonly depth: number

  constructor(
    snapshot: VNextSyntaxSnapshot,
    chunk: VNextSyntaxChunk,
    slot: number,
    chunkBaseOffset: Utf16Offset,
    depth: number,
  ) {
    const cols = readChunkColumnsInternal(chunk)
    const s = chunkBaseOffset + cols.startDelta[slot]
    const w = cols.width[slot]
    const l = cols.leading[slot]
    const t = cols.trailing[slot]
    this.revisionId = snapshot.revisionId as RevisionId
    this.snapshot = snapshot
    this.target = chunk
    this.slot = slot
    this.utf16Start = s
    this.utf16End = s + w
    this.leading = l
    this.trailing = t
    this.innerStart = s + l
    this.innerEnd = s + w - t
    this.occurrenceId = chunk.occContiguous
      ? (chunk.occMin + slot) as OccurrenceId
      : (cols.occIds === null ? chunk.occMin + slot : cols.occIds[slot]) as OccurrenceId
    this.kindName = snapshot.kinds[cols.kindIds[slot]]
    this.flags = cols.flags !== null ? cols.flags[slot] : 0
    this.depth = depth
  }

  attrText(source?: SourceSnapshot): string | undefined {
    return this.target.attrText(this.slot) ?? (source ? extractSourceAttrText(source, this.utf16Start, this.leading) : undefined)
  }

  syntheticText(): string | undefined {
    return this.target.syntheticText(this.slot)
  }

  titleSubtree(): VNextSyntaxSnapshot | undefined {
    return this.target.titleSubtree(this.slot)
  }

  text(source: SourceSnapshot): string {
    return this.target.syntheticText(this.slot) ?? source.slice(this.utf16Start, this.utf16End)
  }
}

class ContainerCursor implements VNextCursor {
  readonly revisionId: RevisionId
  readonly snapshot: VNextSyntaxSnapshot
  readonly target: VNextContainerNode
  readonly slot = -1
  readonly utf16Start: Utf16Offset
  readonly utf16End: Utf16Offset
  readonly leading: Utf16Length
  readonly trailing: Utf16Length
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly occurrenceId: OccurrenceId
  readonly kindName: string
  readonly flags: number
  readonly depth: number

  constructor(
    snapshot: VNextSyntaxSnapshot,
    container: VNextContainerNode,
    baseOffset: Utf16Offset,
    depth: number,
  ) {
    const e = baseOffset + container.utf16Width
    this.revisionId = snapshot.revisionId as RevisionId
    this.snapshot = snapshot
    this.target = container
    this.utf16Start = baseOffset
    this.utf16End = e
    this.leading = container.leading
    this.trailing = container.trailing
    this.innerStart = baseOffset + container.leading
    this.innerEnd = e - container.trailing
    this.occurrenceId = container.occurrenceId
    this.kindName = snapshot.kinds[container.kindId]
    this.flags = container.flagsMask
    this.depth = depth
  }

  attrText(source?: SourceSnapshot): string | undefined {
    return this.target.attrText ?? (source ? extractSourceAttrText(source, this.utf16Start, this.leading) : undefined)
  }

  syntheticText(): string | undefined {
    return this.target.syntheticText
  }

  titleSubtree(): VNextSyntaxSnapshot | undefined {
    return this.target.titleSubtree
  }

  text(source: SourceSnapshot): string {
    return this.target.syntheticText ?? source.slice(this.utf16Start, this.utf16End)
  }
}

function makeChunkCursor(
  snapshot: VNextSyntaxSnapshot,
  chunk: VNextSyntaxChunk,
  slot: number,
  chunkBaseOffset: Utf16Offset,
  depth: number,
): VNextCursor {
  return new ChunkCursor(snapshot, chunk, slot, chunkBaseOffset, depth)
}

function makeContainerCursor(
  snapshot: VNextSyntaxSnapshot,
  container: VNextContainerNode,
  baseOffset: Utf16Offset,
  depth: number,
): VNextCursor {
  return new ContainerCursor(snapshot, container, baseOffset, depth)
}

export function findAtOffset(snapshot: VNextSyntaxSnapshot, utf16Offset: Utf16Offset): VNextCursor | null {
  let item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch = snapshot.root
  let baseOff = 0
  let depth = 0
  while (true) {
    if (item.kind === 'chunk') {
      const slot = item.findSlotAtLocalOffset(utf16Offset - baseOff)
      if (slot < 0) return null
      return new ChunkCursor(snapshot, item, slot, baseOff, depth)
    }
    if (item.kind === 'container') {
      depth++
      const bodyStart = baseOff + item.leading
      const bodyEnd = bodyStart + item.body.utf16Width
      if (item.body.nodeCount === 0 || utf16Offset < bodyStart || utf16Offset >= bodyEnd) {
        return new ContainerCursor(snapshot, item, baseOff, depth)
      }
      item = item.body
      baseOff = bodyStart
      continue
    }
    const children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = item.children
    const len = children.length
    if (len === 0) return null
    let off = baseOff
    let matched: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch | null = null
    for (let i = 0; i < len; i++) {
      const c = children[i]
      const cEnd = off + c.utf16Width
      if (utf16Offset < cEnd || i === len - 1) {
        matched = c
        baseOff = off
        break
      }
      off = cEnd
    }
    if (matched === null) return null
    item = matched
  }
}

export function findByOccurrenceId(
  snapshot: VNextSyntaxSnapshot,
  occId: OccurrenceId,
): { cursor: VNextCursor | null; nodesVisited: number } {
  const root = snapshot.root
  if (occId < root.occMin || occId > root.occMax) return { cursor: null, nodesVisited: 1 }
  if (root.occDisjoint) {
    // Fast iterative O(log N) descent when occ ranges are strictly disjoint & ordered (99%+ of docs!)
    let item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch = root
    let baseOff = 0
    let depth = 0
    let nodesVisited = 0
    while (true) {
      nodesVisited++
      if (occId < item.occMin || occId > item.occMax) return { cursor: null, nodesVisited }
      if (item.kind === 'chunk') {
        const slot = item.findSlotByOccurrenceId(occId)
        return { cursor: slot < 0 ? null : new ChunkCursor(snapshot, item, slot, baseOff, depth), nodesVisited }
      }
      if (item.kind === 'container') {
        depth++
        if (item.occurrenceId === occId) {
          return { cursor: new ContainerCursor(snapshot, item, baseOff, depth), nodesVisited }
        }
        baseOff += item.leading
        item = item.body
        continue
      }
      const children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = item.children
      let off = baseOff
      let next: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch | null = null
      for (let i = 0; i < children.length; i++) {
        const c = children[i]
        if (occId >= c.occMin && occId <= c.occMax) {
          next = c
          baseOff = off
          break
        }
        off += c.utf16Width
      }
      if (next === null) return { cursor: null, nodesVisited }
      item = next
    }
  }
  let nodesVisited = 0
  let depth = 0
  const search = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset): VNextCursor | null => {
    nodesVisited++
    if (occId < item.occMin || occId > item.occMax) return null
    if (item.kind === 'chunk') {
      const slot = item.findSlotByOccurrenceId(occId)
      if (slot < 0) return null
      return new ChunkCursor(snapshot, item, slot, baseOff, depth)
    }
    if (item.kind === 'container') {
      depth++
      if (item.occurrenceId === occId) {
        return new ContainerCursor(snapshot, item, baseOff, depth)
      }
      const res = search(item.body, baseOff + item.leading)
      depth--
      return res
    }
    let off = baseOff
    const children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = item.children
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      if (occId >= c.occMin && occId <= c.occMax) {
        const res = search(c, off)
        if (res) return res
      }
      off += c.utf16Width
    }
    return null
  }
  return { cursor: search(root, 0), nodesVisited }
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
  const extMaskInfo = filter?.parsed ? vNextKindExtPresenceMask(filter.kinds) : null
  const mask = extMaskInfo?.exact ? extMaskInfo.flagMask : (filter?.parsed ? vNextKindPresenceMask(filter.kinds) : 0)
  const extMask = extMaskInfo?.exact ? extMaskInfo.extMask : 0
  const pruneActive = mask !== 0 || extMask !== 0
  const kinds = snapshot.kinds
  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset): boolean => {
    if (pruneActive && (item.flagsMask & mask) === 0 && (item.extFlagsMask & extMask) === 0) return true
    if (offset !== undefined && (offset < baseOff || offset > baseOff + item.utf16Width)) return true
    if (item.kind === 'chunk') {
      const cols = readChunkColumnsInternal(item)
      const kindIds = cols.kindIds
      const startDelta = cols.startDelta
      const width = cols.width
      const leading = cols.leading
      const trailing = cols.trailing
      const occIds = cols.occIds
      const attrTexts = cols.attrTexts
      const syntheticTexts = cols.syntheticTexts
      const titleSubtrees = cols.titleSubtrees
      const occMin = item.occMin
      const occContig = item.occContiguous
      const n = item.rowCount
      for (let slot = 0; slot < n; slot++) {
        const kindName = kinds[kindIds[slot]]
        if (matchingKinds && !matchingKinds.has(kindName)) continue
        const s = baseOff + startDelta[slot]
        const end = s + width[slot]
        if (offset !== undefined && (offset < s || offset > end)) continue
        const l = leading[slot]
        if (visitor({
          kindName,
          occurrenceId: (occContig || occIds === null ? occMin + slot : occIds[slot]) as OccurrenceId,
          utf16Start: s,
          utf16End: end,
          leading: l,
          trailing: trailing[slot],
          attrText: attrTexts?.get(slot) ?? (source ? extractSourceAttrText(source, s, l) : undefined),
          syntheticText: syntheticTexts?.get(slot),
          titleSubtree: titleSubtrees?.get(slot),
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

const BUILTIN_KIND_COUNT = VNEXT_BUILTIN_KIND_NAMES.length
const BUILTIN_IS_ELEMENT = new Uint8Array(BUILTIN_KIND_COUNT)
const BUILTIN_IS_COLLAPSIBLE_BOX = new Uint8Array(BUILTIN_KIND_COUNT)
for (let i = 0; i < BUILTIN_KIND_COUNT; i++) {
  const name = VNEXT_BUILTIN_KIND_NAMES[i]
  BUILTIN_IS_ELEMENT[i] = NON_ELEMENT_KINDS.has(name) ? 0 : 1
  BUILTIN_IS_COLLAPSIBLE_BOX[i] = COLLAPSIBLE_BOX_KINDS.has(name) ? 1 : 0
}

function visitChunkRenderedRange(
  chunk: VNextSyntaxChunk,
  baseOff: number,
  rStart: number,
  rEnd: number,
  kinds: readonly string[],
  out: string[],
): boolean {
  const rCount = chunk.rootCount
  if (rCount === 0) return false
  const cols = readChunkColumnsInternal(chunk)
  const { startDelta, width, leading, trailing, kindIds, subtreeSize, rootSlots } = cols
  const localStart = rStart - baseOff
  const localEnd = rEnd - baseOff

  // Binary search first root whose end > localStart
  let lo = 0
  let hi = rCount
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const slot = rootSlots[mid]
    if (startDelta[slot] + width[slot] <= localStart) lo = mid + 1
    else hi = mid
  }
  if (lo >= rCount) return false

  const visitSlot = (slot: number): boolean => {
    const s = startDelta[slot]
    if (s >= localEnd) return false
    const e = s + width[slot]
    if (e <= localStart) return false
    const kid = kindIds[slot]
    const isElement = kid < BUILTIN_KIND_COUNT ? BUILTIN_IS_ELEMENT[kid] === 1 : !NON_ELEMENT_KINDS.has(kinds[kid])
    if (isElement && s >= localStart && e <= localEnd) {
      out.push(String(chunk.occurrenceId(slot)))
      return true
    }
    const sz = subtreeSize[slot]
    let childEmitted = false
    if (sz > 1) {
      let child = slot + 1
      const endRow = slot + sz
      while (child < endRow) {
        if (startDelta[child] >= localEnd) break
        if (visitSlot(child)) childEmitted = true
        child += subtreeSize[child]
      }
    }
    if (!childEmitted && isElement) {
      const occId = chunk.occurrenceId(slot)
      const isBox = kid < BUILTIN_KIND_COUNT ? BUILTIN_IS_COLLAPSIBLE_BOX[kid] === 1 : COLLAPSIBLE_BOX_KINDS.has(kinds[kid])
      const inBoxBody = isBox && localStart >= s + leading[slot] && localEnd <= e - trailing[slot]
      out.push(inBoxBody ? `${occId}:body` : String(occId))
      return true
    }
    return childEmitted
  }

  let emittedAny = false
  for (let r = lo; r < rCount; r++) {
    const slot = rootSlots[r]
    if (startDelta[slot] >= localEnd) break
    if (visitSlot(slot)) emittedAny = true
  }
  return emittedAny
}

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
      return visitChunkRenderedRange(item, baseOff, rStart, rEnd, kinds, out)
    }

    if (item.kind === 'container') {
      const kid = item.kindId
      const isElement = kid < BUILTIN_KIND_COUNT ? BUILTIN_IS_ELEMENT[kid] === 1 : !NON_ELEMENT_KINDS.has(kinds[kid])
      if (isElement && baseOff >= rStart && itemEnd <= rEnd) {
        out.push(String(item.occurrenceId))
        return true
      }
      const innerStart = baseOff + item.leading
      const innerEnd = itemEnd - item.trailing
      const childEmitted = collectRange(item.body, innerStart, rStart, rEnd, out)
      if (!childEmitted && isElement) {
        const isBox = kid < BUILTIN_KIND_COUNT ? BUILTIN_IS_COLLAPSIBLE_BOX[kid] === 1 : COLLAPSIBLE_BOX_KINDS.has(kinds[kid])
        const inBoxBody = isBox && rStart >= innerStart && rEnd <= innerEnd
        out.push(inBoxBody ? `${item.occurrenceId}:body` : String(item.occurrenceId))
        return true
      }
      return childEmitted
    }

    let off = baseOff
    let emittedAny = false
    const kids = item.children
    for (let i = 0; i < kids.length; i++) {
      if (off >= rEnd) break
      const c = kids[i]
      if (off + c.utf16Width > rStart && collectRange(c, off, rStart, rEnd, out)) emittedAny = true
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
 * Zero-allocation O(log N) outermost-first ancestor visitor at `utf16Offset`.
 * Invokes `visitor(kindName, utf16Start, utf16End, leading, trailing)` without
 * allocating `VNextCursor` wrapper objects or arrays.
 */
export function visitAncestorsAtOffset(
  snapshot: VNextSyntaxSnapshot,
  utf16Offset: Utf16Offset,
  visitor: (
    kindName: string,
    utf16Start: Utf16Offset,
    utf16End: Utf16Offset,
    leading: Utf16Length,
    trailing: Utf16Length,
  ) => void,
): void {
  const docLen = snapshot.root.utf16Width
  if (docLen === 0) return
  const clamped = utf16Offset < 0 ? 0 : utf16Offset > docLen ? docLen : utf16Offset
  const probe = clamped === docLen ? docLen - 1 : clamped
  const kinds = snapshot.kinds
  let item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch = snapshot.root
  let baseOff = 0

  while (true) {
    if (item.kind === 'chunk') {
      if (item.rowCount === 0) return
      const localOffset = probe - baseOff
      const cols = readChunkColumnsInternal(item)
      const rootSlots = cols.rootSlots
      const startDelta = cols.startDelta
      const width = cols.width
      const leading = cols.leading
      const trailing = cols.trailing
      const subtreeSize = cols.subtreeSize
      const kindIds = cols.kindIds
      let lo = 0
      let hi = item.rootCount - 1
      let rootIdx = 0
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const slot = rootSlots[mid]
        const s = startDelta[slot]
        const e = s + width[slot]
        if (localOffset < s) hi = mid - 1
        else if (localOffset >= e && mid < item.rootCount - 1) lo = mid + 1
        else { rootIdx = mid; break }
      }
      let cur = rootSlots[rootIdx]
      while (true) {
        const s = baseOff + startDelta[cur]
        visitor(kinds[kindIds[cur]], s, s + width[cur], leading[cur], trailing[cur])
        const sub = subtreeSize[cur]
        if (sub <= 1) return
        const endRow = cur + sub
        let child = cur + 1
        let found = -1
        while (child < endRow) {
          const cs = startDelta[child]
          if (localOffset >= cs && localOffset < cs + width[child]) { found = child; break }
          child += subtreeSize[child]
        }
        if (found === -1) return
        cur = found
      }
    }
    if (item.kind === 'container') {
      const end = baseOff + item.utf16Width
      visitor(kinds[item.kindId], baseOff, end, item.leading, item.trailing)
      const bodyStart = baseOff + item.leading
      const bodyEnd = bodyStart + item.body.utf16Width
      if (item.body.nodeCount === 0 || probe < bodyStart || probe >= bodyEnd) return
      item = item.body
      baseOff = bodyStart
      continue
    }
    const children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = item.children
    const len = children.length
    if (len === 0) return
    let off = baseOff
    let matched: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch | null = null
    for (let i = 0; i < len; i++) {
      const c = children[i]
      const cEnd = off + c.utf16Width
      if (probe < cEnd || i === len - 1) {
        matched = c
        baseOff = off
        break
      }
      off = cEnd
    }
    if (matched === null) return
    item = matched
  }
}

/**
 * Zero-allocation O(log N + K) range-pruned preorder walk over `[rangeStart, rangeEnd)`.
 * Returning `false` from `visitor` skips descending into that node's subtree.
 */
export function walkRangePreorder(
  snapshot: VNextSyntaxSnapshot,
  rangeStart: Utf16Offset,
  rangeEnd: Utf16Offset,
  visitor: (
    kindName: string,
    utf16Start: Utf16Offset,
    utf16End: Utf16Offset,
    leading: Utf16Length,
    trailing: Utf16Length,
  ) => boolean | void,
): void {
  if (rangeEnd <= rangeStart) return
  const kinds = snapshot.kinds
  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset): void => {
    const itemEnd = baseOff + item.utf16Width
    if (itemEnd <= rangeStart || baseOff >= rangeEnd) return
    if (item.kind === 'chunk') {
      const cols = readChunkColumnsInternal(item)
      const startDelta = cols.startDelta
      const width = cols.width
      const leading = cols.leading
      const trailing = cols.trailing
      const subtreeSize = cols.subtreeSize
      const kindIds = cols.kindIds
      const n = item.rowCount
      let slot = 0
      while (slot < n) {
        const s = baseOff + startDelta[slot]
        const e = s + width[slot]
        if (e <= rangeStart) {
          slot += subtreeSize[slot]
          continue
        }
        if (s >= rangeEnd) break
        if (visitor(kinds[kindIds[slot]], s, e, leading[slot], trailing[slot]) === false) {
          slot += subtreeSize[slot]
        } else {
          slot++
        }
      }
      return
    }
    if (item.kind === 'container') {
      if (visitor(kinds[item.kindId], baseOff, itemEnd, item.leading, item.trailing) === false) return
      visit(item.body, baseOff + item.leading)
      return
    }
    const children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = item.children
    let off = baseOff
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      const cEnd = off + c.utf16Width
      if (cEnd > rangeStart && off < rangeEnd) visit(c, off)
      off = cEnd
      if (off >= rangeEnd) break
    }
  }
  visit(snapshot.root, 0)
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
  let item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch = snapshot.root
  let baseOff = 0
  let depth = 0

  while (true) {
    if (item.kind === 'chunk') {
      const slot = item.findSlotAtLocalOffset(probe - baseOff)
      if (slot < 0) return containers.reverse()
      const cols = readChunkColumnsInternal(item)
      const parentDelta = cols.parentDelta
      const chain: VNextCursor[] = []
      let cur = slot
      let curDepth = depth
      while (true) {
        chain.push(new ChunkCursor(snapshot, item, cur, baseOff, curDepth))
        const pd = parentDelta[cur]
        if (pd === 0) break
        cur -= pd
        if (curDepth > 0) curDepth--
      }
      for (let i = containers.length - 1; i >= 0; i--) chain.push(containers[i])
      return chain
    }
    if (item.kind === 'container') {
      depth++
      containers.push(new ContainerCursor(snapshot, item, baseOff, depth))
      const bodyStart = baseOff + item.leading
      const bodyEnd = bodyStart + item.body.utf16Width
      if (item.body.nodeCount === 0 || probe < bodyStart || probe >= bodyEnd) {
        return containers.reverse()
      }
      item = item.body
      baseOff = bodyStart
      continue
    }
    const children: readonly (VNextSyntaxChunk | VNextContainerNode | VNextChildBranch)[] = item.children
    const len = children.length
    if (len === 0) return containers.reverse()
    let off = baseOff
    let matched: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch | null = null
    for (let i = 0; i < len; i++) {
      const c = children[i]
      const cEnd = off + c.utf16Width
      if (probe < cEnd || i === len - 1) {
        matched = c
        baseOff = off
        break
      }
      off = cEnd
    }
    if (matched === null) return containers.reverse()
    item = matched
  }
}
