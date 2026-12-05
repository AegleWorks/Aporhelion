import type { SourceReader } from '../Source/EditedText'
import type { NodeId } from '../Types/core'
import type { OsuPairingEvents } from '../Osu/OsuPairingEvents'
import { bindRedOccurrenceIds, type RedNode } from './RedNode'
import {
  findResidentSyntaxRow, MAX_RESIDENT_NODES, residentOccurrenceId, residentRowReader, residentSyntaxFor,
  residentSyntaxIfReady, type ResidentSyntax,
  residentRedAtRow, residentRowForNode, residentRowsOfKinds,
} from './ResidentSyntax'

// Keep DOM attributes short while allowing a page occurrence to survive a splice.
const MARKER_STRIDE = MAX_RESIDENT_NODES + 1
let nextMarkerGroup = 1

export const RESIDENT_INLINE_MARKUP = new Map<string, readonly [string, string]>([
  ['bold', ['strong', '']],
  ['italic', ['em', '']],
  ['underline', ['u', '']],
  ['strikethrough', ['s', '']],
  ['paragraph', ['span', 'class="bb-paragraph"']],
  ['group', ['span', 'class="group"']],
  ['spoiler', ['span', 'class="spoiler"']],
  ['inline_code', ['code', 'class="inline"']],
])

const eligible = new WeakMap<ResidentSyntax, boolean>()
const boxes = new WeakMap<ResidentSyntax, boolean>()

function supportsInlineKind(kind: string): boolean {
  return RESIDENT_INLINE_MARKUP.has(kind) || kind === 'color' || kind === 'font_size' || kind === 'url' || kind === 'image' ||
    kind === 'document' || kind === 'text' || kind === 'spacing' || kind === 'empty_line'
}

export function supportsResidentPreview(syntax: ResidentSyntax): boolean {
  const cached = eligible.get(syntax)
  if (cached !== undefined) return cached
  const unsupported = syntax.kinds.filter(kind => !supportsInlineKind(kind))
  const supported = unsupported.length === 0 ||
    residentRowsOfKinds(syntax, new Set(unsupported))[Symbol.iterator]().next().done === true
  eligible.set(syntax, supported)
  return supported
}

function supportsResidentBox(syntax: ResidentSyntax): boolean {
  const cached = boxes.get(syntax)
  if (cached !== undefined) return cached
  const box = residentRowReader(syntax)(1)
  const supported = !!box && box.size === syntax.rowCount - 1 &&
    (box.kind === 'box' || box.kind === 'boxw' || box.kind === 'spoilerbox') &&
    syntax.kinds.every(kind => kind === box.kind || supportsInlineKind(kind))
  boxes.set(syntax, supported)
  return supported
}

function parseIdentity(identity: string): readonly [key: string, slot: number] | undefined {
  const split = identity.lastIndexOf(':')
  if (split < 0) return
  const slot = Number(identity.slice(split + 1))
  if (!Number.isInteger(slot) || slot < 0 || slot >= MARKER_STRIDE) return
  return [identity.slice(0, split), slot]
}

export class ResidentPreviewIds {
  private readonly byKey = new Map<string, number>()
  private readonly byGroup = new Map<number, string>()
  active = false

  idAt(syntax: ResidentSyntax, row: number): NodeId | undefined {
    const logical = residentOccurrenceId(syntax, row)
    const identity = logical === undefined ? undefined : parseIdentity(logical)
    if (!identity) return
    const [key, slot] = identity
    return this.marker(key, slot)
  }

  /** Read markers in preorder without repeating the page-directory lookup. */
  reader(syntax: ResidentSyntax, from: number): (row: number) => NodeId | undefined {
    const ranges = syntax.pages
    let low = 0
    let high = ranges.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (ranges[mid].firstRow <= from) low = mid + 1
      else high = mid
    }
    let page = Math.max(0, low - 1)
    return (row) => {
      while (page + 1 < ranges.length && ranges[page + 1].firstRow <= row) page++
      const range = ranges[page]
      if (range.identity !== undefined) {
        const identity = parseIdentity(range.identity)
        return identity && this.marker(identity[0], identity[1])
      }
      const key = range.occurrenceKey ?? range.page.occurrenceKey ?? range.page.id
      const slot = (range.occurrenceFrom ?? range.from) + row - range.firstRow
      return this.marker(key, slot)
    }
  }

  private marker(key: string, slot: number): NodeId {
    let group = this.byKey.get(key)
    if (group === undefined) {
      group = nextMarkerGroup++
      this.byKey.set(key, group)
      this.byGroup.set(group, key)
    }
    return `a${group * MARKER_STRIDE + slot}` as NodeId
  }

  rowOf(syntax: ResidentSyntax, id: NodeId): number | undefined {
    const value = Number(id.slice(1))
    if (!Number.isSafeInteger(value) || value < MARKER_STRIDE) return
    const key = this.byGroup.get(Math.floor(value / MARKER_STRIDE))
    if (key === undefined) return
    const slot = value % MARKER_STRIDE
    const alias = `${key}:${slot}`
    for (const range of syntax.pages) {
      if (range.identity !== undefined) {
        if (range.identity === alias) return range.firstRow
        continue
      }
      const ownKey = range.occurrenceKey ?? range.page.occurrenceKey ?? range.page.id
      if (ownKey !== key) continue
      const first = range.occurrenceFrom ?? range.from
      if (slot >= first && slot - first < range.to - range.from) return range.firstRow + slot - first
    }
  }
}

interface ResidentPreviewSnapshot {
  readonly source: SourceReader
  readonly syntax: ResidentSyntax
  readonly ids: ResidentPreviewIds
}
const sources = new WeakMap<RedNode, { source: SourceReader; ids: ResidentPreviewIds }>()
const pairedSources = new WeakMap<RedNode, { source: SourceReader; events?: OsuPairingEvents }>()

/** Make the source available to row consumers of a paired tree without changing its IDs. */
export function rememberPairedPreviewSource(
  root: RedNode, source: SourceReader, events?: OsuPairingEvents,
): void {
  pairedSources.set(root, { source, events })
}

export function residentPreviewDataIfReady(root: RedNode) {
  const paired = pairedSources.get(root)
  const source = sources.get(root)?.source ?? paired?.source
  if (source === undefined) return
  const syntax = residentSyntaxIfReady(root)
  if (syntax && source.length === syntax.sourceWidth) return { source, syntax, events: paired?.events }
}

export function residentPreviewFor(root: RedNode, boxBody = false): ResidentPreviewSnapshot | undefined {
  const binding = sources.get(root)
  if (!binding) return
  const syntax = residentSyntaxFor(root)
  if (!syntax || binding.source.length !== syntax.sourceWidth ||
    !(boxBody ? supportsResidentBox(syntax) : supportsResidentPreview(syntax))) return
  binding.ids.active = true
  return { ...binding, syntax }
}

export function bindResidentPreview(root: RedNode, source: SourceReader, ids: ResidentPreviewIds): void {
  sources.set(root, { source, ids })
  let known: ResidentSyntax | undefined
  let cached = new WeakMap<RedNode, { id: NodeId | undefined }>()
  const current = (): ResidentSyntax | undefined => {
    const resident = residentSyntaxFor(root)
    if (!ids.active && resident && (supportsResidentPreview(resident) || supportsResidentBox(resident))) ids.active = true
    const syntax = ids.active && resident && source.length === resident.sourceWidth ? resident : undefined
    if (syntax !== known) {
      known = syntax
      cached = new WeakMap()
    }
    return syntax
  }
  bindRedOccurrenceIds(root, {
    idOf(node) {
      const syntax = current()
      if (!syntax) return
      const hit = cached.get(node)
      if (hit) return hit.id
      const row = node === root ? 0 : residentRowForNode(syntax, node)
      const id = row === undefined ? undefined : ids.idAt(syntax, row)
      cached.set(node, { id })
      return id
    },
    find(id) {
      const syntax = current()
      const row = syntax && ids.rowOf(syntax, id)
      return row === undefined ? null : residentRedAtRow(root, row)
    },
  })
}

/** Exact source leaf and marker, for a caret in text painted from these rows. */
export function residentTextMarkerAt(root: RedNode, offset: number): {
  id: NodeId; start: number; end: number; text: string
} | undefined {
  const binding = sources.get(root)
  if (!binding?.ids.active) return
  const syntax = residentSyntaxFor(root)
  if (!syntax || syntax.sourceWidth !== binding.source.length) return
  const row = findResidentSyntaxRow(syntax, offset)
  if (row === undefined) return
  const node = residentRowReader(syntax)(row)
  if (!node || node.kind !== 'text' || node.size !== 1 || !node.width) return
  const id = binding.ids.idAt(syntax, row)
  if (id === undefined) return
  const end = node.start + node.width
  return { id, start: node.start, end, text: binding.source.slice(node.start, end) }
}
