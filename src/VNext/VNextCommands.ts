/**
 * Quasar vNext — Cursor-Native Structured Commands & Tree Inspection
 *
 * Replaces legacy `Commands/` (`InlineFormat`, `Alignment`, `WrapInTag`,
 * `DeleteNode`, `InsertText`, `InsertContent`, `SplitMerge`, `StructuralEdits`,
 * `CommandRegistry`) with pure cursor-native planners:
 *
 *   `(rev: VNextDocumentRevision, args) => VNextEditPlan | null`
 *
 * Zero `RedNode` / `GreenNode` allocation: walks `VNextSyntaxSnapshot` directly
 * via ephemeral `VNextNodeView` frames.
 */

import type { TokenResolverFn } from '../Tokens'
import { canNestInItself, cutsHolder, isOneLineKind } from '../BBCode/contentModel'
import { isBlockKind, tagToNodeKind } from '../BBCode/tagKinds'
import type { NodeKind } from '../Types/core'
import { sanitizeFontSize } from '../Syntax/nodeAttr'
import type {
  OccurrenceId,
  SourceSnapshot,
  TransactionResult,
  Utf16Edit,
  Utf16Length,
  Utf16Offset,
  Utf16Span,
} from './contracts'
import {
  createDocumentRevision,
  moveTopLevelItem,
  type VNextDocumentRevision,
} from './DocumentRevision'
import {
  extractSourceAttrText,
  findAncestorsAtOffset,
  findByOccurrenceId,
  queryFormatsAtRange,
  type VNextAlignment,
  type VNextToggleFormat,
} from './SyntaxCursor'
import type {
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import type { VNextDocumentStore } from './VNextDocumentStore'
import { planWrapEdits, type WrapPair } from './VNextWrapPlan'
import {
  applyEditPlanToRevision,
  composeUtf16EditPasses,
  applyEditPlanToStore,
  applyUtf16EditsToString,
  changedUtf16Region,
  createEditPlan,
  type VNextEditPlan,
  type VNextSelection,
} from './VNextEditPlan'

// ─── Ephemeral Structural View over VNextSyntaxSnapshot ──────────────────────

export interface VNextNodeView {
  readonly kindName: string
  readonly occurrenceId: OccurrenceId
  readonly utf16Start: Utf16Offset
  readonly utf16End: Utf16Offset
  readonly leading: Utf16Length
  readonly trailing: Utf16Length
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly flags: number
  readonly isContainer: boolean
  readonly titleSubtree?: VNextSyntaxSnapshot
  attrText(source?: SourceSnapshot): string | undefined
  /** Direct structural children in document order (never allocates RedNodes). */
  children(): VNextNodeView[]
}

export function makeChunkNodeView(
  snapshot: VNextSyntaxSnapshot,
  chunk: VNextSyntaxChunk,
  slot: number,
  chunkBase: Utf16Offset,
): VNextNodeView {
  const s = chunkBase + chunk.startDelta(slot)
  const w = chunk.width(slot)
  const l = chunk.leading(slot)
  const t = chunk.trailing(slot)
  const kindName = snapshot.kinds[chunk.kindId(slot)]
  const occId = chunk.occurrenceId(slot)
  const flags = chunk.flags(slot)
  return {
    kindName,
    occurrenceId: occId,
    utf16Start: s,
    utf16End: s + w,
    leading: l,
    trailing: t,
    innerStart: s + l,
    innerEnd: s + w - t,
    flags,
    isContainer: false,
    titleSubtree: chunk.titleSubtree(slot),
    attrText: (source?: SourceSnapshot) =>
      chunk.attrText(slot) ?? (source ? extractSourceAttrText(source, s, l) : undefined),
    children: () => {
      const sz = chunk.subtreeSize(slot)
      if (sz <= 1) return []
      const out: VNextNodeView[] = []
      let child = slot + 1
      const end = slot + sz
      while (child < end) {
        out.push(makeChunkNodeView(snapshot, chunk, child, chunkBase))
        child += chunk.subtreeSize(child)
      }
      return out
    },
  }
}

function collectBranchDirectChildren(
  snapshot: VNextSyntaxSnapshot,
  branch: VNextChildBranch,
  baseOff: Utf16Offset,
  out: VNextNodeView[],
): void {
  let off = baseOff
  for (let i = 0; i < branch.children.length; i++) {
    const item = branch.children[i]
    if (item.kind === 'branch') {
      collectBranchDirectChildren(snapshot, item, off, out)
    } else if (item.kind === 'container') {
      out.push(makeContainerNodeView(snapshot, item, off))
    } else {
      for (let r = 0; r < item.rootCount; r++) {
        out.push(makeChunkNodeView(snapshot, item, item.rootSlot(r), off))
      }
    }
    off += item.utf16Width
  }
}

export function makeContainerNodeView(
  snapshot: VNextSyntaxSnapshot,
  container: VNextContainerNode,
  baseOff: Utf16Offset,
): VNextNodeView {
  const s = baseOff
  const e = s + container.utf16Width
  const l = container.leading
  const t = container.trailing
  return {
    kindName: snapshot.kinds[container.kindId],
    occurrenceId: container.occurrenceId,
    utf16Start: s,
    utf16End: e,
    leading: l,
    trailing: t,
    innerStart: s + l,
    innerEnd: e - t,
    flags: container.flagsMask,
    isContainer: true,
    titleSubtree: container.titleSubtree,
    attrText: (source?: SourceSnapshot) =>
      container.attrText ?? (source ? extractSourceAttrText(source, s, l) : undefined),
    children: () => {
      const out: VNextNodeView[] = []
      collectBranchDirectChildren(snapshot, container.body, s + l, out)
      return out
    },
  }
}

/** Returns a `VNextNodeView` for the document root. */
export function getVNextRootView(snapshot: VNextSyntaxSnapshot): VNextNodeView {
  return makeContainerNodeView(snapshot, snapshot.root, 0)
}

/** Finds the `VNextNodeView` matching `occId` in O(log N) via occMin/occMax pruning. */
export function findVNextNodeView(
  snapshot: VNextSyntaxSnapshot,
  occId: OccurrenceId,
): VNextNodeView | null {
  const { cursor } = findByOccurrenceId(snapshot, occId)
  if (!cursor) return null
  if (cursor.slot === -1 && cursor.target.kind === 'container') {
    return makeContainerNodeView(snapshot, cursor.target, cursor.utf16Start)
  }
  if (cursor.target.kind === 'chunk') {
    const chunkBase = cursor.utf16Start - cursor.target.startDelta(cursor.slot)
    return makeChunkNodeView(snapshot, cursor.target, cursor.slot, chunkBase)
  }
  return null
}

/** Returns the ancestor chain from root down to the deepest node containing `offset`. */
export function findVNextAncestorChain(
  snapshot: VNextSyntaxSnapshot,
  offset: Utf16Offset,
): VNextNodeView[] {
  const chain = [getVNextRootView(snapshot)]
  // Only the last sibling can match a zero-width caret at its end.
  const contains = (start: number, width: number, last: boolean) =>
    offset >= start && (offset < start + width || (last && width === 0 && offset === start))

  // Skip whole branches by width instead of materializing every sibling view.
  let branch = snapshot.root.body
  let base = snapshot.root.leading
  let last = true
  descend: while (offset >= base) {
    for (let i = 0; i < branch.children.length; i++) {
      const item = branch.children[i]
      const final: boolean = last && i === branch.children.length - 1
      if (offset >= base + item.utf16Width && !(final && offset === base + item.utf16Width)) {
        base += item.utf16Width
        continue
      }
      if (item.kind === 'branch') {
        branch = item
        last = final
        continue descend
      }
      if (item.kind === 'container') {
        if (!contains(base, item.utf16Width, final)) break descend
        chain.push(makeContainerNodeView(snapshot, item, base))
        base += item.leading
        branch = item.body
        last = true
        continue descend
      }

      // Locate the last root starting at or before the caret, then skip
      // unrelated subtrees using the packed preorder sizes.
      let lo = 0
      let hi = item.rootCount
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (base + item.startDelta(item.rootSlot(mid)) <= offset) lo = mid + 1
        else hi = mid
      }
      if (lo === 0) break descend
      let slot = item.rootSlot(lo - 1)
      if (!contains(base + item.startDelta(slot), item.width(slot), final && lo === item.rootCount)) break descend
      chain.push(makeChunkNodeView(snapshot, item, slot, base))
      let end = slot + item.subtreeSize(slot)
      slot++
      while (slot < end) {
        const next = slot + item.subtreeSize(slot)
        if (contains(base + item.startDelta(slot), item.width(slot), next === end)) {
          chain.push(makeChunkNodeView(snapshot, item, slot, base))
          end = next
          slot++
        } else {
          slot = next
        }
      }
      break descend
    }
    break
  }
  return chain
}

// ─── Tag Mapping Helpers ─────────────────────────────────────────────────────

const FORMAT_TO_TAG: Readonly<Record<VNextToggleFormat, { readonly kind: string; readonly tag: string }>> = {
  bold: { kind: 'bold', tag: 'b' },
  italic: { kind: 'italic', tag: 'i' },
  underline: { kind: 'underline', tag: 'u' },
  strikethrough: { kind: 'strikethrough', tag: 's' },
  inlineCode: { kind: 'inline_code', tag: 'c' },
}

export type VNextAttrFormatTag = 'color' | 'size' | 'url'

const ATTR_TAG_TO_KIND: Readonly<Record<VNextAttrFormatTag, string>> = {
  color: 'color',
  size: 'font_size',
  url: 'url',
}

const KIND_ALIGNMENT: Readonly<Record<string, VNextAlignment>> = {
  center: 'centre',
  centre: 'centre',
  left: 'left',
  right: 'right',
}

const LAYOUT_KINDS = new Set(['spacing', 'empty_line', 'box_tail'])

const BLOCK_SNIPPET_RE = /^\s*\[(box|boxw|spoilerbox|quote|list|code|heading|notice|wnotice|centre|center|left|right|align|imagemap|hr|separator|tables|gallery|columns)(?:=|\])/i

function normalizeSpan(rev: VNextDocumentRevision, span: Utf16Span): Utf16Span {
  const len = rev.source.utf16Length
  const a = Math.max(0, Math.min(len, Math.trunc(span.start)))
  const b = Math.max(0, Math.min(len, Math.trunc(span.end)))
  return a <= b ? { start: a, end: b } : { start: b, end: a }
}

function readOpenTagText(rev: VNextDocumentRevision, node: VNextNodeView): string {
  return rev.source.slice(node.utf16Start, node.innerStart)
}

function readCloseTagText(rev: VNextDocumentRevision, node: VNextNodeView): string {
  return rev.source.slice(node.innerEnd, node.utf16End)
}

function alignmentOfNode(rev: VNextDocumentRevision, node: VNextNodeView): VNextAlignment | null {
  if (node.kindName === 'align') {
    const raw = (node.attrText(rev.source) ?? '').replace(/^=/, '').trim().toLowerCase()
    if (raw === 'left' || raw === 'right') return raw
    return 'centre'
  }
  return KIND_ALIGNMENT[node.kindName] ?? null
}

/**
 * Checks whether an alignment container `host` is the OWN alignment of `[start, end]`
 * rather than an alignment inherited from a larger multi-block section.
 */
function alignmentNodeOwnsSpan(host: VNextNodeView, start: Utf16Offset, end: Utf16Offset): boolean {
  const kids = host.children()
  if (kids.length === 0) return start <= host.innerStart && host.innerEnd <= end

  let firstIdx = -1
  let lastIdx = -1
  for (let i = 0; i < kids.length; i++) {
    if (!LAYOUT_KINDS.has(kids[i].kindName)) {
      firstIdx = i
      break
    }
  }
  if (firstIdx === -1) return false
  for (let i = kids.length - 1; i >= firstIdx; i--) {
    if (!LAYOUT_KINDS.has(kids[i].kindName)) {
      lastIdx = i
      break
    }
  }

  const firstStart = kids[firstIdx].utf16Start
  const lastEnd = kids[lastIdx].utf16End
  if (start <= firstStart && lastEnd <= end) return true
  return firstIdx === lastIdx && firstStart <= start && end <= lastEnd
}

// ─── Basic Text & Wrapping Commands ──────────────────────────────────────────

export function insertTextPlan(
  rev: VNextDocumentRevision,
  offset: Utf16Offset,
  text: string,
  origin = 'typing',
): VNextEditPlan {
  const pos = Math.max(0, Math.min(rev.source.utf16Length, Math.trunc(offset)))
  return createEditPlan(
    rev,
    [{ start: pos, end: pos, insertedText: text }],
    {
      selection: { start: pos + text.length, end: pos + text.length },
      label: 'Insert text',
      origin,
    },
  )
}

export function replaceRangePlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  text: string,
  origin = 'typing',
): VNextEditPlan {
  const { start, end } = normalizeSpan(rev, span)
  return createEditPlan(
    rev,
    [{ start, end, insertedText: text }],
    {
      selection: { start: start + text.length, end: start + text.length },
      label: 'Replace range',
      origin,
    },
  )
}

export function wrapSelectionPlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  tag: string,
  attr?: string,
): VNextEditPlan {
  const { start, end } = normalizeSpan(rev, span)
  const open = attr !== undefined && attr !== '' ? `[${tag}=${attr}]` : `[${tag}]`
  const close = `[/${tag}]`
  const edits: Utf16Edit[] =
    start === end
      ? [{ start, end, insertedText: open + close }]
      : [
          { start, end: start, insertedText: open },
          { start: end, end, insertedText: close },
        ]
  return createEditPlan(rev, edits, {
    selection: { start: start + open.length, end: end + open.length },
    label: `Wrap in [${tag}]`,
    origin: 'command',
  })
}

/** Whether an inline tag has a block, or a line break when `oneLine`, somewhere in it. */
function holdsWhatInlineCannot(node: VNextNodeView, oneLine: boolean): boolean {
  for (const child of node.children()) {
    if (LAYOUT_KINDS.has(child.kindName)) {
      if (oneLine) return true
      continue
    }
    if (child.kindName === 'text') continue
    if (cutsHolder('color', child.kindName) || holdsWhatInlineCannot(child, oneLine)) return true
  }
  return false
}

function collectVNextInlineRuns(
  node: VNextNodeView,
  start: Utf16Offset,
  end: Utf16Offset,
  out: Array<{ start: Utf16Offset; end: Utf16Offset }>,
  oneLine = false,
): void {
  let runStart = -1
  let runEnd = -1
  const close = () => {
    if (runStart >= 0 && runEnd > runStart) out.push({ start: runStart, end: runEnd })
    runStart = -1
    runEnd = -1
  }
  const kids = node.children()
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i]!
    if (child.utf16End <= start || child.utf16Start >= end) {
      close()
      continue
    }
    const kind = child.kindName
    if (kind === 'text') {
      const s = Math.max(start, child.utf16Start)
      const e = Math.min(end, child.utf16End)
      if (runStart >= 0) runEnd = e
      else { runStart = s; runEnd = e }
      if (e < child.utf16End) close()
      continue
    }
    if (LAYOUT_KINDS.has(kind)) {
      close()
      continue
    }
    const inline = !isBlockKind(kind as NodeKind)
    if (inline && child.utf16Start >= start && child.utf16End <= end && child.children().length > 0 && !holdsWhatInlineCannot(child, oneLine)) {
      if (runStart >= 0) runEnd = child.utf16End
      else { runStart = child.utf16Start; runEnd = child.utf16End }
      continue
    }
    close()
    collectVNextInlineRuns(child, start, end, out, oneLine)
  }
  close()
}

/** The stretches of `span` one inline tag can go around without cutting another tag or a block. */
export function inlineRunsIn(rev: VNextDocumentRevision, span: Utf16Span): Utf16Span[] {
  const { start, end } = normalizeSpan(rev, span)
  const runs: Array<{ start: Utf16Offset; end: Utf16Offset }> = []
  if (start < end) collectVNextInlineRuns(getVNextRootView(rev.syntax), start, end, runs)
  return runs
}

/**
 * Wraps `[span.start, span.end]` in `[tag]` run-by-run so selections crossing
 * inline tag or block boundaries stay strictly well-nested.
 */
export function wrapSelectionRunsPlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  tag: string,
  attr?: string,
): VNextEditPlan {
  const { start, end } = normalizeSpan(rev, span)
  if (start === end) return wrapSelectionPlan(rev, span, tag, attr)
  const kind = tagToNodeKind(tag)
  const root = getVNextRootView(rev.syntax)
  const runs: Array<{ start: Utf16Offset; end: Utf16Offset }> = []
  collectVNextInlineRuns(root, start, end, runs, isOneLineKind(kind))
  if (runs.length === 0) return wrapSelectionPlan(rev, { start, end }, tag, attr)
  const pair: WrapPair = { kind, open: attr !== undefined && attr !== '' ? `[${tag}=${attr}]` : `[${tag}]`, close: `[/${tag}]` }
  // A tag that cannot be inside itself gives way: a new link takes its words out of the one they were in.
  const { edits, map } = planWrapEdits(rev, root, runs, pair, (holder) => holder === kind && !canNestInItself(kind), false)
  return createEditPlan(rev, edits, {
    selection: { start: map(runs[0]!.start), end: map(runs[runs.length - 1]!.end, 'end') },
    label: `Wrap in [${tag}]`,
    origin: 'command',
  })
}

/**
 * Puts a block's pair around `spans`. A colour, size, spoiler or link that
 * osu! would cut at the block is written in pieces instead: before it, inside
 * it and after it (`[code]` would show the tags, so it gets none). `open` and `close` may carry line breaks.
 */
export function wrapBlockPlan(
  rev: VNextDocumentRevision,
  spans: readonly Utf16Span[],
  pair: WrapPair,
): VNextEditPlan | null {
  if (spans.length === 0) return null
  const { edits, map } = planWrapEdits(rev, getVNextRootView(rev.syntax), spans, pair, (holder) => holder !== 'heading' && cutsHolder(holder, pair.kind), pair.kind !== 'code')
  return createEditPlan(rev, edits, {
    selection: { start: map(spans[0]!.start), end: map(spans[spans.length - 1]!.end, 'end') },
    label: `Wrap in [${pair.kind}]`,
    origin: 'command',
  })
}

// ─── Inline Formatting Commands ──────────────────────────────────────────────

export function queryInlineFormatsAtRange(
  rev: VNextDocumentRevision,
  start: Utf16Offset,
  end: Utf16Offset = start,
) {
  return queryFormatsAtRange(rev.syntax, start, end)
}

/**
 * Toggles an inline formatting tag (`bold`, `italic`, `underline`, `strikethrough`, `inlineCode`)
 * natively over `VNextSyntaxSnapshot`:
 *  - Every chosen letter has it -> takes it off them, and only them.
 *  - Some do not -> gives it to all of them, in one pair.
 *  - Collapsed caret inside a format node -> removes its wrapper.
 *  - Otherwise -> inserts `[tag][/tag]` at the caret.
 */
export function toggleInlineFormatPlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  format: VNextToggleFormat,
): VNextEditPlan {
  const { start, end } = normalizeSpan(rev, span)
  const spec = FORMAT_TO_TAG[format]
  if (start < end) {
    return setInlineFormatPlan(rev, { start, end }, format, !isInlineFormatOn(rev, { start, end }, format))
  }

  // A caret takes off the innermost pair around it, or opens an empty one.
  const probe = start > 0 && start === rev.source.utf16Length ? start - 1 : start
  const enclosing = findVNextAncestorChain(rev.syntax, probe)
    .filter((node) => isFormatPair(node, format) && node.utf16Start <= start && end <= node.utf16End)
    .pop()
  if (!enclosing) return wrapSelectionPlan(rev, { start, end }, spec.tag)

  if (enclosing.innerStart === enclosing.innerEnd) {
    return createEditPlan(
      rev,
      [{ start: enclosing.utf16Start, end: enclosing.utf16End, insertedText: '' }],
      {
        selection: { start: enclosing.utf16Start, end: enclosing.utf16Start },
        label: `Remove empty [${spec.tag}]`,
        origin: 'format',
      },
    )
  }
  if (start < enclosing.innerStart || start > enclosing.innerEnd) return wrapSelectionPlan(rev, { start, end }, spec.tag)
  const at = start - enclosing.leading
  return createEditPlan(rev, tagsOf(enclosing), {
    selection: { start: at, end: at },
    label: `Unwrap [${spec.tag}]`,
    origin: 'format',
  })
}

// ─── One format over chosen text ─────────────────────────────────────────────

function isFormatPair(node: VNextNodeView, format: VNextToggleFormat): boolean {
  return node.kindName === FORMAT_TO_TAG[format].kind && node.leading > 0 && node.trailing > 0
}

/** The edits that take both tags of `node` off. */
function tagsOf(node: VNextNodeView): Utf16Edit[] {
  return [
    { start: node.utf16Start, end: node.innerStart, insertedText: '' },
    { start: node.innerEnd, end: node.utf16End, insertedText: '' },
  ]
}

interface FormatReading {
  /** The pairs that reach `[start, end)` and are in no other, in source order. */
  readonly outer: VNextNodeView[]
  /** Every pair of the format in those, themselves included. */
  readonly all: VNextNodeView[]
  /** Letters of the range with the format, and without it. Spaces do not count. */
  readonly on: number
  readonly off: number
}

function readFormat(rev: VNextDocumentRevision, start: Utf16Offset, end: Utf16Offset, format: VNextToggleFormat): FormatReading {
  const outer: VNextNodeView[] = []
  const all: VNextNodeView[] = []
  let on = 0
  let off = 0
  const visit = (node: VNextNodeView, inside: boolean) => {
    const reaches = node.utf16Start < end && node.utf16End > start
    if (!reaches && !inside) return
    if (isFormatPair(node, format)) {
      if (!inside) outer.push(node)
      all.push(node)
      inside = true
    }
    if (node.kindName === 'text') {
      if (!reaches) return
      const letters = rev.source.slice(Math.max(start, node.utf16Start), Math.min(end, node.utf16End)).replace(/\s+/g, '').length
      if (inside) on += letters
      else off += letters
      return
    }
    for (const child of node.children()) visit(child, inside)
  }
  visit(getVNextRootView(rev.syntax), false)
  return { outer, all, on, off }
}

/** Whether every letter of `span` already has the format, whatever tags stand between them. */
export function isInlineFormatOn(rev: VNextDocumentRevision, span: Utf16Span, format: VNextToggleFormat): boolean {
  const { start, end } = normalizeSpan(rev, span)
  const { outer, on, off } = readFormat(rev, start, end, format)
  if (on + off > 0) return off === 0
  return outer.some((node) => node.utf16Start <= start && end <= node.utf16End)
}

/** Whether `[start, end)` holds nothing but spaces once the tags in `removed` (in source order) are gone. */
function isBareWithout(rev: VNextDocumentRevision, start: Utf16Offset, end: Utf16Offset, removed: readonly Utf16Edit[]): boolean {
  let at = start
  for (const tag of removed) {
    if (tag.end <= at) continue
    if (tag.start >= end) break
    if (rev.source.slice(at, Math.max(at, tag.start)).trim() !== '') return false
    at = tag.end
  }
  return at >= end || rev.source.slice(at, end).trim() === ''
}

/** Where a tag pair can go around `[start, end)`: whole, or in pieces when it would cross another tag. */
function nestedRuns(
  rev: VNextDocumentRevision,
  start: Utf16Offset,
  end: Utf16Offset,
  gone: ReadonlySet<number>,
  removed: readonly Utf16Edit[],
): Utf16Span[] {
  if (isBareWithout(rev, start, end, removed)) return []
  const crosses = (node: VNextNodeView) =>
    node.leading > 0 && !gone.has(node.occurrenceId) &&
    node.utf16Start < end && node.utf16End > start &&
    !(node.utf16Start >= start && node.utf16End <= end) &&
    !(node.innerStart <= start && end <= node.innerEnd)
  const reached = [...findVNextAncestorChain(rev.syntax, start), ...findVNextAncestorChain(rev.syntax, end - 1)]
  if (!reached.some(crosses)) return [{ start, end }]
  const runs: Array<{ start: Utf16Offset; end: Utf16Offset }> = []
  collectVNextInlineRuns(getVNextRootView(rev.syntax), start, end, runs)
  return runs.filter((run) => !isBareWithout(rev, run.start, run.end, removed))
}

/** Where the letters of `span` are after `edits` (in source order): what is written at its ends stays out. */
function carrySpan({ start, end }: Utf16Span, edits: readonly Utf16Edit[]): { start: Utf16Offset; end: Utf16Offset } {
  const carry = (offset: Utf16Offset, isStart: boolean) => {
    let shift = 0
    for (const edit of edits) {
      if (edit.start > offset || (edit.start === offset && !isStart)) break
      shift += edit.insertedText.length - (Math.min(edit.end, offset) - edit.start)
    }
    return offset + shift
  }
  const from = carry(start, true)
  return { start: from, end: Math.max(from, carry(end, false)) }
}

/**
 * Gives a format to all of `span`, or takes it off all of it, and leaves one
 * pair where there were several. Text around the span keeps what it had, and a
 * pair never crosses another tag: it is written in pieces inside it.
 */
export function setInlineFormatPlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  format: VNextToggleFormat,
  on: boolean,
): VNextEditPlan {
  const { start, end } = normalizeSpan(rev, span)
  const { tag } = FORMAT_TO_TAG[format]
  const { outer, all } = readFormat(rev, start, end, format)
  const gone = new Set<number>(all.map((node) => node.occurrenceId))
  const removed = all.flatMap(tagsOf).sort((a, b) => a.start - b.start)
  const kept: Utf16Span[] = []
  if (on) {
    kept.push(...nestedRuns(
      rev,
      outer.length > 0 ? Math.min(start, outer[0]!.utf16Start) : start,
      outer.length > 0 ? Math.max(end, outer[outer.length - 1]!.utf16End) : end,
      gone,
      removed,
    ))
    // Nothing but spaces was chosen: it is still what was asked for.
    if (kept.length === 0) kept.push({ start, end })
  } else {
    for (const node of outer) {
      if (node.innerStart < start) kept.push(...nestedRuns(rev, node.innerStart, start, gone, removed))
      if (end < node.innerEnd) kept.push(...nestedRuns(rev, end, node.innerEnd, gone, removed))
    }
  }
  const first = outer[0]
  const open = first ? readOpenTagText(rev, first) : `[${tag}]`
  const close = first ? readCloseTagText(rev, first) : `[/${tag}]`
  const edits: Utf16Edit[] = [...removed]
  for (const run of kept) {
    edits.push({ start: run.start, end: run.start, insertedText: open }, { start: run.end, end: run.end, insertedText: close })
  }
  // Stable: at one point, the end of a run is written before the start of the next.
  edits.sort((a, b) => a.start - b.start || a.end - b.end)
  return createEditPlan(rev, edits, {
    selection: carrySpan({ start, end }, edits),
    label: on ? `Wrap in [${tag}]` : `Unwrap [${tag}]`,
    origin: 'format',
  })
}

export interface VNextFormatRangesPlan {
  /** One batch over the revision that was read. */
  readonly edits: Utf16Edit[]
  /** Where each span ends, in the order they came. */
  readonly selections: Array<{ start: Utf16Offset; end: Utf16Offset }>
}

/** `toggleInlineFormatPlan` over several spans: one answer for all of them, on unless every letter has it. */
export function toggleInlineFormatRangesPlan(
  rev: VNextDocumentRevision,
  spans: readonly Utf16Span[],
  format: VNextToggleFormat,
): VNextFormatRangesPlan {
  const selections = spans.map((span) => ({ ...normalizeSpan(rev, span) }))
  const on = !selections.every((span) => isInlineFormatOn(rev, span, format))
  const passes: Array<readonly Utf16Edit[]> = []
  let current = rev
  for (let i = 0; i < selections.length; i++) {
    const plan = setInlineFormatPlan(current, selections[i]!, format, on)
    for (let k = 0; k < selections.length; k++) {
      selections[k] = k === i ? { ...plan.selection! } : carrySpan(selections[k]!, plan.edits)
    }
    if (plan.edits.length === 0) continue
    passes.push(plan.edits)
    if (i < selections.length - 1) current = applyEditPlanToRevision(current, plan)
  }
  const source = passes.length > 1 ? rev.source.slice(0, rev.source.utf16Length) : ''
  return { edits: passes.length > 1 ? composeUtf16EditPasses(source, passes) : [...(passes[0] ?? [])], selections }
}

/**
 * Sets, updates, or removes an attributed inline format (`color`, `size`, `url`).
 * Passing `value === null` unwraps any enclosing tag of that kind.
 */
export function setInlineAttrFormatPlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  tag: VNextAttrFormatTag,
  value: string | null,
): VNextEditPlan | null {
  const { start, end } = normalizeSpan(rev, span)
  const targetKind = ATTR_TAG_TO_KIND[tag]
  const probe = start > 0 && start === rev.source.utf16Length ? start - 1 : start
  const ancestors = findVNextAncestorChain(rev.syntax, probe)

  let enclosing: VNextNodeView | null = null
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i]
    if (a.kindName === targetKind && a.leading > 0 && a.trailing > 0 && a.utf16Start <= start && end <= a.utf16End) {
      enclosing = a
      break
    }
  }

  if (value === null) {
    if (!enclosing) return null
    const edits: Utf16Edit[] = [
      { start: enclosing.utf16Start, end: enclosing.innerStart, insertedText: '' },
      { start: enclosing.innerEnd, end: enclosing.utf16End, insertedText: '' },
    ]
    const shift = enclosing.leading
    return createEditPlan(rev, edits, {
      selection: {
        start: Math.max(enclosing.utf16Start, start - shift),
        end: Math.max(enclosing.utf16Start, end - shift),
      },
      label: `Remove [${tag}]`,
      origin: 'format',
    })
  }

  if (enclosing && start <= enclosing.innerStart && end >= enclosing.innerEnd) {
    const newOpen = `[${tag}=${value}]`
    const delta = newOpen.length - enclosing.leading
    return createEditPlan(
      rev,
      [{ start: enclosing.utf16Start, end: enclosing.innerStart, insertedText: newOpen }],
      {
        selection: { start: enclosing.utf16Start + newOpen.length, end: enclosing.innerEnd + delta },
        label: `Update [${tag}=${value}]`,
        origin: 'format',
      },
    )
  }

  return wrapSelectionPlan(rev, { start, end }, tag, value)
}

// ─── Alignment Commands (Own vs Inherited) ───────────────────────────────────

/**
 * Returns the OWN alignment of `[start, end]` (excluding alignment inherited from
 * a larger section that wraps multiple nodes).
 */
export function alignmentAtRange(
  rev: VNextDocumentRevision,
  start: Utf16Offset,
  end: Utf16Offset = start,
): VNextAlignment | null {
  const { start: from, end: to } = normalizeSpan(rev, { start, end })
  const probe = from > 0 && from === rev.source.utf16Length ? from - 1 : from
  const chain = findVNextAncestorChain(rev.syntax, probe)
  for (let i = chain.length - 1; i >= 1; i--) {
    const align = alignmentOfNode(rev, chain[i])
    if (align && alignmentNodeOwnsSpan(chain[i], from, to)) return align
  }
  return null
}

/**
 * Toggles block alignment (`left` | `centre` | `right`) on `span`:
 *  - Own tag with same alignment -> unwrap.
 *  - Own tag with different alignment -> rename in place.
 *  - Already in a section with that alignment -> no-op (returns `null`).
 *  - Otherwise -> wrap locally, in place of the alignments inside.
 */
export function toggleAlignmentPlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  target: VNextAlignment,
): VNextEditPlan | null {
  const { start, end } = normalizeSpan(rev, span)
  if (start === end) return null

  const probe = start > 0 && start === rev.source.utf16Length ? start - 1 : start
  const chain = findVNextAncestorChain(rev.syntax, probe)

  let ownHost: VNextNodeView | null = null
  let around: VNextAlignment | null = null
  for (let i = chain.length - 1; i >= 1; i--) {
    const align = alignmentOfNode(rev, chain[i])
    if (!align) continue
    if (ownHost) {
      around = align
      break
    }
    if (!alignmentNodeOwnsSpan(chain[i], start, end)) break
    ownHost = chain[i]
  }

  if (ownHost) {
    const current = alignmentOfNode(rev, ownHost)
    // Taking its own off is also how it gets the one of the section it is in.
    if (current === target || around === target) {
      // Unwrap own alignment
      const edits: Utf16Edit[] = [
        { start: ownHost.utf16Start, end: ownHost.innerStart, insertedText: '' },
        { start: ownHost.innerEnd, end: ownHost.utf16End, insertedText: '' },
      ]
      const shift = ownHost.leading
      return createEditPlan(rev, edits, {
        selection: {
          start: Math.max(ownHost.utf16Start, start - shift),
          end: Math.max(ownHost.utf16Start, end - shift),
        },
        label: `Unalign [${target}]`,
        origin: 'format',
      })
    }

    // Rename in place
    const edits: Utf16Edit[] =
      ownHost.kindName === 'align'
        ? [{ start: ownHost.utf16Start, end: ownHost.innerStart, insertedText: `[align=${target === 'centre' ? 'center' : target}]` }]
        : [
            { start: ownHost.utf16Start, end: ownHost.innerStart, insertedText: `[${target}]` },
            { start: ownHost.innerEnd, end: ownHost.utf16End, insertedText: `[/${target}]` },
          ]
    return createEditPlan(rev, edits, {
      label: `Change alignment to [${target}]`,
      origin: 'format',
    })
  }

  // Inside itself, however deep, osu! prints the inner pair as text.
  if (chain.some((node) => node.innerStart <= start && end <= node.innerEnd && alignmentOfNode(rev, node) === target)) {
    return null
  }

  return wrapBlockPlan(rev, [{ start, end }], { kind: tagToNodeKind(target), open: `[${target}]`, close: `[/${target}]` })
}

// ─── Structural & Block Commands ─────────────────────────────────────────────

export interface InsertContentOptions {
  /** Ensure surrounding blank lines when inserting block-level BBCode. Default: true. */
  readonly ensureBlockNewlines?: boolean
}

export function insertContentPlan(
  rev: VNextDocumentRevision,
  offset: Utf16Offset,
  content: string,
  options: InsertContentOptions = {},
): VNextEditPlan {
  const pos = Math.max(0, Math.min(rev.source.utf16Length, Math.trunc(offset)))
  const ensureNewlines = options.ensureBlockNewlines ?? true
  const isBlock = ensureNewlines && BLOCK_SNIPPET_RE.test(content)

  let prefix = ''
  let suffix = ''
  if (isBlock) {
    if (pos > 0 && rev.source.slice(pos - 1, pos) !== '\n') prefix = '\n'
    if (pos < rev.source.utf16Length && rev.source.slice(pos, pos + 1) !== '\n') suffix = '\n'
  }

  const insertedText = prefix + content + suffix
  return createEditPlan(
    rev,
    [{ start: pos, end: pos, insertedText }],
    {
      selection: { start: pos + prefix.length + content.length, end: pos + prefix.length + content.length },
      label: 'Insert content',
      origin: 'insert',
    },
  )
}

export function deleteNodePlan(
  rev: VNextDocumentRevision,
  occurrenceId: OccurrenceId,
): VNextEditPlan | null {
  const node = findVNextNodeView(rev.syntax, occurrenceId)
  if (!node || node.kindName === 'document' || node.kindName === 'root') return null
  return createEditPlan(
    rev,
    [{ start: node.utf16Start, end: node.utf16End, insertedText: '' }],
    {
      selection: { start: node.utf16Start, end: node.utf16Start },
      label: `Delete [${node.kindName}]`,
      origin: 'structural',
    },
  )
}

export function unwrapNodePlan(
  rev: VNextDocumentRevision,
  occurrenceId: OccurrenceId,
): VNextEditPlan | null {
  const node = findVNextNodeView(rev.syntax, occurrenceId)
  if (!node || (node.leading === 0 && node.trailing === 0)) return null
  const edits: Utf16Edit[] = []
  if (node.leading > 0) edits.push({ start: node.utf16Start, end: node.innerStart, insertedText: '' })
  if (node.trailing > 0) edits.push({ start: node.innerEnd, end: node.utf16End, insertedText: '' })
  return createEditPlan(rev, edits, {
    selection: { start: node.utf16Start, end: node.utf16Start + (node.innerEnd - node.innerStart) },
    label: `Unwrap [${node.kindName}]`,
    origin: 'structural',
  })
}

export function duplicateNodePlan(
  rev: VNextDocumentRevision,
  occurrenceId: OccurrenceId,
  separator = '\n',
): VNextEditPlan | null {
  const node = findVNextNodeView(rev.syntax, occurrenceId)
  if (!node || node.kindName === 'document' || node.kindName === 'root') return null
  const snippet = rev.source.slice(node.utf16Start, node.utf16End)
  const insertedText = separator + snippet
  return createEditPlan(
    rev,
    [{ start: node.utf16End, end: node.utf16End, insertedText }],
    {
      selection: {
        start: node.utf16End + separator.length,
        end: node.utf16End + insertedText.length,
      },
      label: `Duplicate [${node.kindName}]`,
      origin: 'structural',
    },
  )
}

/**
 * Updates, inserts, or removes the `=value` attribute on an existing tag by `OccurrenceId`.
 */
export function setNodeAttributePlan(
  rev: VNextDocumentRevision,
  occurrenceId: OccurrenceId,
  attrValue: string | null,
): VNextEditPlan | null {
  const node = findVNextNodeView(rev.syntax, occurrenceId)
  if (!node || node.leading < 3) return null
  const openTag = rev.source.slice(node.utf16Start, node.innerStart)
  if (!openTag.startsWith('[') || !openTag.endsWith(']')) return null

  const eqIdx = openTag.indexOf('=')
  const tagName = eqIdx > 0 ? openTag.slice(1, eqIdx) : openTag.slice(1, -1)
  const nextOpen = attrValue !== null && attrValue !== '' ? `[${tagName}=${attrValue}]` : `[${tagName}]`
  if (nextOpen === openTag) return null

  return createEditPlan(
    rev,
    [{ start: node.utf16Start, end: node.innerStart, insertedText: nextOpen }],
    {
      selection: { start: node.utf16Start + nextOpen.length, end: node.utf16Start + nextOpen.length },
      label: `Set attribute on [${tagName}]`,
      origin: 'structural',
    },
  )
}

/**
 * Splits an enclosing tag cleanly at `offset` (e.g., `[b]ab|cd[/b]` -> `[b]ab[/b][b]cd[/b]`).
 */
export function splitNodeAtOffsetPlan(
  rev: VNextDocumentRevision,
  offset: Utf16Offset,
  allowedKinds?: ReadonlySet<string>,
): VNextEditPlan | null {
  const pos = Math.max(0, Math.min(rev.source.utf16Length, Math.trunc(offset)))
  const chain = findVNextAncestorChain(rev.syntax, pos > 0 && pos === rev.source.utf16Length ? pos - 1 : pos)

  for (let i = chain.length - 1; i >= 1; i--) {
    const node = chain[i]
    if (node.leading === 0 || node.trailing === 0) continue
    if (pos <= node.innerStart || pos >= node.innerEnd) continue
    if (allowedKinds && !allowedKinds.has(node.kindName)) continue

    const openTag = readOpenTagText(rev, node)
    const closeTag = readCloseTagText(rev, node)
    const insertedText = closeTag + openTag
    return createEditPlan(
      rev,
      [{ start: pos, end: pos, insertedText }],
      {
        selection: { start: pos + insertedText.length, end: pos + insertedText.length },
        label: `Split [${node.kindName}]`,
        origin: 'structural',
      },
    )
  }
  return null
}

/**
 * Merges two adjacent sibling nodes of the same kind and normalized attribute
 * by deleting the boundary `[/tag][tag]` between them.
 */
export function mergeAdjacentNodesPlan(
  rev: VNextDocumentRevision,
  leftOccId: OccurrenceId,
  rightOccId: OccurrenceId,
): VNextEditPlan | null {
  const left = findVNextNodeView(rev.syntax, leftOccId)
  const right = findVNextNodeView(rev.syntax, rightOccId)
  if (!left || !right) return null
  if (left.utf16End !== right.utf16Start) return null
  if (left.kindName !== right.kindName) return null
  if (left.trailing === 0 || right.leading === 0) return null

  const leftAttr = (left.attrText(rev.source) ?? '').trim().toLowerCase()
  const rightAttr = (right.attrText(rev.source) ?? '').trim().toLowerCase()
  if (leftAttr !== rightAttr) return null

  return createEditPlan(
    rev,
    [{ start: left.innerEnd, end: right.innerStart, insertedText: '' }],
    {
      selection: { start: left.innerEnd, end: left.innerEnd },
      label: `Merge adjacent [${left.kindName}]`,
      origin: 'structural',
    },
  )
}

/** Direct structural move on top-level items (delegates to persistent `moveTopLevelItem`). */
export function moveTopLevelBlockRevision(
  rev: VNextDocumentRevision,
  fromIdx: number,
  toIdx: number,
): VNextDocumentRevision {
  return moveTopLevelItem(rev, fromIdx, toIdx)
}

// ─── Declarative Command Registry ────────────────────────────────────────────

export interface VNextCommandDefinition<TArgs = unknown> {
  readonly id: string
  readonly label: string
  readonly canExecute?: (rev: VNextDocumentRevision, args: TArgs) => boolean
  readonly plan: (rev: VNextDocumentRevision, args: TArgs) => VNextEditPlan | null
}

export class VNextCommandRegistry {
  private readonly commands = new Map<string, VNextCommandDefinition<any>>()

  register<TArgs>(def: VNextCommandDefinition<TArgs>): void {
    this.commands.set(def.id, def)
  }

  unregister(id: string): boolean {
    return this.commands.delete(id)
  }

  get(id: string): VNextCommandDefinition<any> | undefined {
    return this.commands.get(id)
  }

  list(): readonly VNextCommandDefinition<any>[] {
    return [...this.commands.values()]
  }

  canExecute<TArgs>(id: string, rev: VNextDocumentRevision, args: TArgs): boolean {
    const cmd = this.commands.get(id)
    if (!cmd) return false
    if (cmd.canExecute) return cmd.canExecute(rev, args)
    return cmd.plan(rev, args) !== null
  }

  plan<TArgs>(id: string, rev: VNextDocumentRevision, args: TArgs): VNextEditPlan | null {
    const cmd = this.commands.get(id)
    if (!cmd) return null
    return cmd.plan(rev, args)
  }

  execute<TArgs>(
    id: string,
    rev: VNextDocumentRevision,
    args: TArgs,
  ): { readonly revision: VNextDocumentRevision; readonly plan: VNextEditPlan } | null {
    const plan = this.plan(id, rev, args)
    if (!plan) return null
    return { revision: applyEditPlanToRevision(rev, plan), plan }
  }

  executeOnStore<TArgs>(
    id: string,
    store: VNextDocumentStore,
    args: TArgs,
  ): (TransactionResult & { readonly plan?: VNextEditPlan }) | null {
    const plan = this.plan(id, store.current, args)
    if (!plan) return null
    const res = applyEditPlanToStore(store, plan)
    return { ...res, plan }
  }
}

/** Creates a `VNextCommandRegistry` pre-populated with all built-in cursor-native commands. */
export function createDefaultVNextCommandRegistry(): VNextCommandRegistry {
  const reg = new VNextCommandRegistry()

  reg.register<{ readonly offset: Utf16Offset; readonly text: string }>({
    id: 'insert-text',
    label: 'Insert text',
    plan: (rev, args) => insertTextPlan(rev, args.offset, args.text),
  })

  reg.register<{ readonly span: Utf16Span; readonly text: string }>({
    id: 'replace-range',
    label: 'Replace range',
    plan: (rev, args) => replaceRangePlan(rev, args.span, args.text),
  })

  reg.register<{ readonly span: Utf16Span; readonly tag: string; readonly attr?: string }>({
    id: 'wrap-in-tag',
    label: 'Wrap selection in tag',
    plan: (rev, args) => wrapSelectionPlan(rev, args.span, args.tag, args.attr),
  })

  reg.register<{ readonly span: Utf16Span; readonly format: VNextToggleFormat }>({
    id: 'toggle-inline-format',
    label: 'Toggle inline format',
    plan: (rev, args) => toggleInlineFormatPlan(rev, args.span, args.format),
  })

  reg.register<{ readonly span: Utf16Span; readonly tag: VNextAttrFormatTag; readonly value: string | null }>({
    id: 'set-inline-attr',
    label: 'Set inline attribute format',
    plan: (rev, args) => setInlineAttrFormatPlan(rev, args.span, args.tag, args.value),
  })

  reg.register<{ readonly span: Utf16Span; readonly alignment: VNextAlignment }>({
    id: 'toggle-alignment',
    label: 'Toggle alignment',
    plan: (rev, args) => toggleAlignmentPlan(rev, args.span, args.alignment),
  })

  reg.register<{ readonly offset: Utf16Offset; readonly content: string; readonly options?: InsertContentOptions }>({
    id: 'insert-content',
    label: 'Insert content',
    plan: (rev, args) => insertContentPlan(rev, args.offset, args.content, args.options),
  })

  reg.register<{ readonly occurrenceId: OccurrenceId }>({
    id: 'delete-node',
    label: 'Delete node',
    plan: (rev, args) => deleteNodePlan(rev, args.occurrenceId),
  })

  reg.register<{ readonly occurrenceId: OccurrenceId }>({
    id: 'unwrap-node',
    label: 'Unwrap node',
    plan: (rev, args) => unwrapNodePlan(rev, args.occurrenceId),
  })

  reg.register<{ readonly occurrenceId: OccurrenceId; readonly separator?: string }>({
    id: 'duplicate-node',
    label: 'Duplicate node',
    plan: (rev, args) => duplicateNodePlan(rev, args.occurrenceId, args.separator),
  })

  reg.register<{ readonly occurrenceId: OccurrenceId; readonly attrValue: string | null }>({
    id: 'set-node-attribute',
    label: 'Set node attribute',
    plan: (rev, args) => setNodeAttributePlan(rev, args.occurrenceId, args.attrValue),
  })

  reg.register<{ readonly offset: Utf16Offset; readonly allowedKinds?: ReadonlySet<string> }>({
    id: 'split-node',
    label: 'Split node at offset',
    plan: (rev, args) => splitNodeAtOffsetPlan(rev, args.offset, args.allowedKinds),
  })

  reg.register<{ readonly leftOccId: OccurrenceId; readonly rightOccId: OccurrenceId }>({
    id: 'merge-adjacent-nodes',
    label: 'Merge adjacent nodes',
    plan: (rev, args) => mergeAdjacentNodesPlan(rev, args.leftOccId, args.rightOccId),
  })

  return reg
}

export { findAncestorsAtOffset, queryFormatsAtRange }
export type { VNextAlignment, VNextToggleFormat, VNextSelection }

// ─── Cursor-Native Structural Editing (Enter / Backspace / Delete / Paste) ───

/** Non-breaking space written where HTML would otherwise collapse an edge/adjacent space. */
export const VNEXT_NBSP = '\u00A0'

const VNEXT_BLOCK_KINDS: ReadonlySet<string> = new Set([
  'notice', 'wnotice', 'spoilerbox', 'box', 'boxw', 'list', 'quote', 'code', 'svg',
  'heading', 'center', 'centre', 'right', 'left', 'align', 'imagemap', 'document',
  'list_item', 'spacing', 'empty_line', 'paragraph',
  'tables', 'table_row', 'gallery', 'columns', 'separator', 'scroll', 'container',
  'profilecard', 'beatmap', 'progress', 'divider', 'score',
  'composition', 'pane',
])

const VNEXT_RAW_KINDS: ReadonlySet<string> = new Set(['code'])
const VNEXT_ONE_LINE_KINDS: ReadonlySet<string> = new Set(['heading'])
const VNEXT_LAYOUT_ONLY_KINDS: ReadonlySet<string> = new Set(['document', 'paragraph', 'spacing', 'empty_line'])

function isVNextBlockKind(kind: string): boolean {
  return VNEXT_BLOCK_KINDS.has(kind)
}

/** Root-to-deepest chain covering `offset` (`start <= offset < end`, or `[root]` at EOF). */
function chainAtOffset(snapshot: VNextSyntaxSnapshot, offset: Utf16Offset): VNextNodeView[] {
  if (offset < 0 || offset > snapshot.root.utf16Width) return []
  const chain = findVNextAncestorChain(snapshot, offset)
  // Structural commands stop at wrapper boundaries and ignore empty caret nodes.
  for (let i = 1; i < chain.length; i++) {
    const parent = chain[i - 1]
    if (offset < parent.innerStart || offset >= parent.innerEnd || offset >= chain[i].utf16End) {
      chain.length = i
      break
    }
  }
  return chain
}

function deepestAtOffset(snapshot: VNextSyntaxSnapshot, offset: Utf16Offset): VNextNodeView | null {
  const chain = chainAtOffset(snapshot, offset)
  return chain.length > 0 ? chain[chain.length - 1] : null
}

function hasSwallowedEdgesVNext(node: VNextNodeView, isRoot: boolean): boolean {
  if (isRoot || node.utf16Start === node.innerStart) return false
  return node.kindName !== 'list_item' && node.kindName !== 'list' && isVNextBlockKind(node.kindName)
}

function itemWithParentAt(
  snapshot: VNextSyntaxSnapshot,
  offset: Utf16Offset,
): { item: VNextNodeView; parent: VNextNodeView | null } | null {
  const scan = (chain: VNextNodeView[]) => {
    for (let i = chain.length - 1; i >= 0; i--) {
      if (chain[i].kindName === 'list_item') {
        return { item: chain[i], parent: i > 0 ? chain[i - 1] : null }
      }
    }
    return null
  }
  const direct = scan(chainAtOffset(snapshot, offset))
  if (direct) return direct
  if (offset > 0) return scan(chainAtOffset(snapshot, offset - 1))
  return null
}

function itemTextEndVNext(item: VNextNodeView): Utf16Offset {
  const kids = item.children()
  const last = kids.length > 0 ? kids[kids.length - 1] : null
  return last && last.kindName === 'spacing' ? last.utf16Start : item.innerEnd
}

function isEdgeNewlineVNext(snapshot: VNextSyntaxSnapshot, at: Utf16Offset): boolean {
  const chain = chainAtOffset(snapshot, at)
  if (chain.length < 2) return false
  const node = chain[chain.length - 1]
  if (node.kindName !== 'spacing' && node.kindName !== 'empty_line') return false
  const parent = chain[chain.length - 2]
  const parentIsRoot = chain.length - 2 === 0
  if (!hasSwallowedEdgesVNext(parent, parentIsRoot)) return false
  return node.utf16Start === parent.innerStart || node.utf16End === parent.innerEnd
}

function blockEdgeAtVNext(snapshot: VNextSyntaxSnapshot, at: Utf16Offset): VNextNodeView | null {
  const chain = chainAtOffset(snapshot, at)
  for (let i = chain.length - 1; i >= 0; i--) {
    const n = chain[i]
    if (!hasSwallowedEdgesVNext(n, i === 0)) continue
    return at === n.innerStart || at === n.innerEnd ? n : null
  }
  return null
}

/** True when `at` sits inside a raw block (`[code]...[/code]`) where whitespace and markup are literal. */
export function inRawVNext(rev: VNextDocumentRevision, at: Utf16Offset): boolean {
  const check = (chain: VNextNodeView[]): boolean => {
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i]
      if (VNEXT_RAW_KINDS.has(n.kindName) && at >= n.innerStart && at <= n.innerEnd) return true
    }
    return false
  }
  if (check(chainAtOffset(rev.syntax, at))) return true
  if (at > 0 && check(chainAtOffset(rev.syntax, at - 1))) return true
  return false
}

function makeStructuralPlan(
  rev: VNextDocumentRevision,
  edits: readonly Utf16Edit[],
  selection: VNextSelection | undefined,
  label: string,
): VNextEditPlan {
  return createEditPlan(rev, edits, { selection, label })
}

type VNextNeighbour = 'edge' | 'space' | 'char'

function neighbourVNext(rev: VNextDocumentRevision, at: Utf16Offset, step: 1 | -1): VNextNeighbour {
  const source = rev.source.reader
  let i = step === 1 ? at : at - 1
  while (i >= 0 && i < source.length) {
    const n = deepestAtOffset(rev.syntax, i)
    if (!n) return 'edge'
    if (n.kindName === 'spacing' || n.kindName === 'empty_line') return 'edge'
    if (n.kindName === 'text' || (i >= n.innerStart && i < n.innerEnd)) {
      const ch = source.charAt(i)
      return ch === ' ' || ch === VNEXT_NBSP || ch === '\t' ? 'space' : 'char'
    }
    if (isVNextBlockKind(n.kindName)) return 'edge'
    const opener = i < n.innerStart
    if (step === 1) i = opener ? n.innerStart : n.utf16End
    else i = (opener ? n.utf16Start : n.innerEnd) - 1
  }
  return 'edge'
}

/** True when a plain space right before `at` would collapse in HTML layout. */
export function collapsesVNext(rev: VNextDocumentRevision, at: Utf16Offset): boolean {
  return neighbourVNext(rev, at, 1) !== 'char'
}

/** True when a plain space right after `at` would collapse in HTML layout. */
export function collapsesBeforeVNext(rev: VNextDocumentRevision, at: Utf16Offset): boolean {
  return neighbourVNext(rev, at, -1) !== 'char'
}

/** Whether `content`, parsed in `rev`'s dialect, contains any non-layout block element. */
export function isBlockContentVNext(content: string, rev: VNextDocumentRevision): boolean {
  if (!content.includes('[')) return false
  const parsed = createDocumentRevision(content, rev.dialectConfig)
  const walk = (n: VNextNodeView): boolean =>
    (!VNEXT_LAYOUT_ONLY_KINDS.has(n.kindName) && isVNextBlockKind(n.kindName)) ||
    n.children().some(walk)
  return walk(getVNextRootView(parsed.syntax))
}

function caretSel(at: Utf16Offset): VNextSelection {
  return { start: at, end: at }
}

function normalizeSel(sel: VNextSelection): { start: Utf16Offset; end: Utf16Offset } {
  return sel.start <= sel.end
    ? { start: sel.start, end: sel.end }
    : { start: sel.end, end: sel.start }
}

function singleDiffEdit(a: string, b: string): Utf16Edit {
  const region = changedUtf16Region(a, b)
  if (!region) return { start: 0, end: 0, insertedText: '' }
  const { oldStart: start, oldEnd: end, newEnd } = region
  return { start, end, insertedText: b.slice(start, newEnd) }
}

/**
 * Enter at a caret (vNext cursor-native mirror of legacy `insertLineBreak`).
 */
export function insertLineBreakVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
): VNextEditPlan | null {
  const { start, end } = normalizeSel(selection)
  if (start !== end) return null
  const at = start
  const source = rev.source.reader

  const foundItem = itemWithParentAt(rev.syntax, at)
  if (foundItem && at >= foundItem.item.innerStart && at <= itemTextEndVNext(foundItem.item)) {
    const { item, parent: list } = foundItem
    const empty = source.slice(item.innerStart, itemTextEndVNext(item)).trim() === ''
    const listItems = list ? list.children().filter(c => c.kindName === 'list_item') : []
    const last = list !== null && listItems.length > 0 && listItems[listItems.length - 1].occurrenceId === item.occurrenceId
    if (empty && list && last) {
      const edits: Utf16Edit[] = [
        { start: item.utf16Start, end: item.utf16End, insertedText: '' },
        { start: list.utf16End, end: list.utf16End, insertedText: '\n' },
      ]
      const removed = item.utf16End - item.utf16Start
      return makeStructuralPlan(rev, edits, caretSel(list.utf16End - removed + 1), 'break')
    }
    const opener = source.slice(item.utf16Start, item.innerStart)
    return makeStructuralPlan(
      rev,
      [{ start: at, end: at, insertedText: `\n${opener}` }],
      caretSel(at + 1 + opener.length),
      'break',
    )
  }

  const chain = chainAtOffset(rev.syntax, at)
  for (let i = chain.length - 1; i >= 0; i--) {
    const n = chain[i]
    if (!VNEXT_ONE_LINE_KINDS.has(n.kindName)) continue
    if (at < n.innerStart || at > n.innerEnd) break
    if (at === n.innerEnd) {
      return makeStructuralPlan(
        rev,
        [{ start: n.utf16End, end: n.utf16End, insertedText: '\n' }],
        caretSel(n.utf16End + 1),
        'break',
      )
    }
    if (at === n.innerStart) {
      return makeStructuralPlan(
        rev,
        [{ start: n.utf16Start, end: n.utf16Start, insertedText: '\n' }],
        caretSel(n.utf16Start + 1 + (at - n.utf16Start)),
        'break',
      )
    }
    const open = source.slice(n.utf16Start, n.innerStart)
    const close = source.slice(n.innerEnd, n.utf16End)
    const text = `${close}\n${open}`
    return makeStructuralPlan(
      rev,
      [{ start: at, end: at, insertedText: text }],
      caretSel(at + text.length),
      'break',
    )
  }

  const raw = inRawVNext(rev, at)
  const edge = raw ? null : blockEdgeAtVNext(rev.syntax, at)
  if (edge && !isEdgeNewlineVNext(rev.syntax, at === edge.innerStart ? at : at - 1)) {
    const lands = at === edge.innerStart && at !== edge.innerEnd ? at + 2 : at + 1
    return makeStructuralPlan(rev, [{ start: at, end: at, insertedText: '\n\n' }], caretSel(lands), 'break')
  }

  const next = deepestAtOffset(rev.syntax, at)
  if (
    !raw &&
    next &&
    at > 0 &&
    source.charAt(at - 1) !== '\n' &&
    next.utf16Start === at &&
    next.utf16Start < next.innerStart &&
    isVNextBlockKind(next.kindName)
  ) {
    return makeStructuralPlan(rev, [{ start: at, end: at, insertedText: '\n\n' }], caretSel(at + 1), 'break')
  }

  return makeStructuralPlan(rev, [{ start: at, end: at, insertedText: '\n' }], caretSel(at + 1), 'break')
}

/**
 * Deletes a range, preserving any tags cut partially by the selection
 * (vNext cursor-native mirror of legacy `deleteSelection`).
 */
export function deleteSelectionVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
): VNextEditPlan | null {
  let { start: s, end: e } = normalizeSel(selection)
  if (s === e) return null
  // Fully selected subtrees disappear. Only wrappers crossing either edge survive.
  const nodes = findVNextAncestorChain(rev.syntax, s)
  for (const node of findVNextAncestorChain(rev.syntax, e - 1)) {
    if (node.utf16Start > s) nodes.push(node)
  }

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (s > n.utf16Start && s < n.innerStart) s = n.innerStart
    if (e > n.utf16Start && e < n.innerStart) e = n.utf16Start
    if (s > n.innerEnd && s < n.utf16End) s = n.utf16End
    if (e > n.innerEnd && e < n.utf16End) e = n.innerEnd
  }
  if (e <= s) return null

  const kept: { at: number; text: string }[] = []
  for (const n of nodes) {
    if (n.utf16Start >= s && n.innerStart <= e && n.utf16End > e && n.leading) {
      if (n.kindName === 'list_item') {
        const parent = itemWithParentAt(rev.syntax, s)?.parent
        if (parent && itemWithParentAt(rev.syntax, n.utf16Start)?.parent?.occurrenceId === parent.occurrenceId) continue
      }
      kept.push({ at: n.utf16Start, text: rev.source.slice(n.utf16Start, n.innerStart) })
    }
    if (n.innerEnd >= s && n.utf16End <= e && n.utf16Start < s && n.trailing) {
      kept.push({ at: n.innerEnd, text: rev.source.slice(n.innerEnd, n.utf16End) })
    }
  }
  kept.sort((a, b) => Number(b.text.startsWith('[/')) - Number(a.text.startsWith('[/')) || a.at - b.at)
  const text = kept.map(k => k.text).join('')

  return makeStructuralPlan(rev, [{ start: s, end: e, insertedText: text }], caretSel(s), 'delete')
}

function emptiedInlineVNext(
  snapshot: VNextSyntaxSnapshot,
  s: Utf16Offset,
  e: Utf16Offset,
): VNextNodeView | null {
  const chain = chainAtOffset(snapshot, s)
  let found: VNextNodeView | null = null
  let curS = s
  let curE = e
  for (let i = chain.length - 1; i >= 1; i--) {
    const n = chain[i]
    if (n.utf16Start === n.innerStart) continue
    if (n.innerStart !== curS || n.innerEnd !== curE || isVNextBlockKind(n.kindName)) break
    found = n
    curS = n.utf16Start
    curE = n.utf16End
  }
  return found
}

/**
 * Deletes a range, removing emptied inline wrappers and preserving edge spaces via NBSP
 * (vNext cursor-native mirror of legacy `deleteRange`).
 */
export function deleteRangeVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
): VNextEditPlan | null {
  const { start: selS, end: selE } = normalizeSel(selection)
  const emptied = emptiedInlineVNext(rev.syntax, selS, selE)
  const plan = deleteSelectionVNext(
    rev,
    emptied ? { start: emptied.utf16Start, end: emptied.utf16End } : selection,
  )
  if (!plan || plan.edits.length !== 1) return plan
  const [change] = plan.edits
  const source = rev.source.reader
  if (change.insertedText === '' && source.charAt(change.start - 1) === ' ' && collapsesVNext(rev, change.end)) {
    return makeStructuralPlan(
      rev,
      [{ start: change.start - 1, end: change.end, insertedText: VNEXT_NBSP }],
      plan.selection,
      'delete',
    )
  }
  if (change.insertedText === '' && source.charAt(change.end) === ' ' && collapsesBeforeVNext(rev, change.start)) {
    return makeStructuralPlan(
      rev,
      [{ start: change.start, end: change.end + 1, insertedText: VNEXT_NBSP }],
      plan.selection,
      'delete',
    )
  }
  return plan
}

/**
 * Backspace at a caret: joins a line with the one before it
 * (vNext cursor-native mirror of legacy `joinBackward`).
 */
export function joinBackwardVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
): VNextEditPlan | null {
  const { start, end } = normalizeSel(selection)
  if (start !== end) return deleteRangeVNext(rev, selection)
  const at = start
  if (at === 0) return makeStructuralPlan(rev, [], caretSel(0), 'join')

  const source = rev.source.reader
  const foundItem = itemWithParentAt(rev.syntax, at)
  if (foundItem && at === foundItem.item.innerStart) {
    const { item, parent } = foundItem
    const siblings = parent ? parent.children().filter(c => c.kindName === 'list_item') : []
    const index = siblings.findIndex(c => c.occurrenceId === item.occurrenceId)
    if (index <= 0) return null
    const from = source.charAt(item.utf16Start - 1) === '\n' ? item.utf16Start - 1 : item.utf16Start
    return makeStructuralPlan(
      rev,
      [{ start: from, end: item.innerStart, insertedText: '' }],
      caretSel(from),
      'join',
    )
  }

  let line = at
  while (line > 0 && (source.charAt(line - 1) === ' ' || source.charAt(line - 1) === '\t')) line--
  if (source.charAt(line - 1) !== '\n') return null
  if (isEdgeNewlineVNext(rev.syntax, line - 1)) return makeStructuralPlan(rev, [], caretSel(at), 'join')
  return makeStructuralPlan(rev, [{ start: line - 1, end: line, insertedText: '' }], caretSel(at - 1), 'join')
}

/**
 * Delete at a caret: joins a line with the one after it
 * (vNext cursor-native mirror of legacy `joinForward`).
 */
export function joinForwardVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
): VNextEditPlan | null {
  const { start, end } = normalizeSel(selection)
  if (start !== end) return deleteRangeVNext(rev, selection)
  const at = start
  const source = rev.source.reader
  if (at >= source.length) return makeStructuralPlan(rev, [], caretSel(at), 'join')

  const foundItem = itemWithParentAt(rev.syntax, at)
  if (foundItem && at === itemTextEndVNext(foundItem.item)) {
    const { item, parent } = foundItem
    const siblings = parent ? parent.children().filter(c => c.kindName === 'list_item') : []
    const index = siblings.findIndex(c => c.occurrenceId === item.occurrenceId)
    const next = index >= 0 ? siblings[index + 1] : undefined
    if (!next) return makeStructuralPlan(rev, [], caretSel(at), 'join')
    return makeStructuralPlan(rev, [{ start: at, end: next.innerStart, insertedText: '' }], caretSel(at), 'join')
  }

  if (source.charAt(at) !== '\n') return null
  if (isEdgeNewlineVNext(rev.syntax, at)) return makeStructuralPlan(rev, [], caretSel(at), 'join')
  return makeStructuralPlan(rev, [{ start: at, end: at + 1, insertedText: '' }], caretSel(at), 'join')
}

function blockTargetVNext(
  rev: VNextDocumentRevision,
  at: Utf16Offset,
): { at: Utf16Offset; before: string; after: string } | null {
  const source = rev.source.reader
  const chain = chainAtOffset(rev.syntax, at)

  // Inside a box/container opening tag (e.g. `[box=My Ti|tle]`): move into first line of body
  for (let i = chain.length - 1; i >= 1; i--) {
    const n = chain[i]
    if (n.utf16Start >= n.innerStart || at <= n.utf16Start || at >= n.innerStart) continue
    const edge = source.charAt(n.innerStart) === '\n' ? 1 : 0
    const into = n.innerStart + edge
    return { at: into, before: edge ? '' : '\n', after: source.charAt(into) === '\n' ? '' : '\n' }
  }

  // Outside every inline tag and one-line heading, to the end of the line
  let escapeIdx = -1
  for (let i = chain.length - 1; i >= 1; i--) {
    const n = chain[i]
    if (n.utf16Start >= n.innerStart || at < n.innerStart || at > n.innerEnd) continue
    if (n.kindName === 'heading') {
      escapeIdx = i
      break
    }
    if (isVNextBlockKind(n.kindName)) break
    escapeIdx = i
  }
  if (escapeIdx < 1) return null
  const escape = chain[escapeIdx]
  if (escape.kindName === 'heading') return { at: escape.utf16End, before: '', after: '' }

  const parent = chain[escapeIdx - 1]
  const siblings = parent.children()
  const idx = siblings.findIndex(s => s.occurrenceId === escape.occurrenceId)
  let end = escape.utf16End
  if (idx >= 0) {
    for (let i = idx + 1; i < siblings.length; i++) {
      const k = siblings[i].kindName
      if (k === 'spacing' || k === 'empty_line' || isVNextBlockKind(k)) break
      end = siblings[i].utf16End
    }
  }
  return { at: end, before: '', after: '' }
}

/**
 * Inserts BBCode or plain text at `selection`, escaping inline tags / headings / box titles
 * when inserting block content (vNext cursor-native mirror of legacy `insertContent`).
 */
export function insertContentVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
  content: string,
): VNextEditPlan | null {
  const { start, end } = normalizeSel(selection)
  if (content === '') return start === end ? null : deleteSelectionVNext(rev, selection)
  if (start !== end) {
    const del = deleteSelectionVNext(rev, selection)
    if (!del) return null
    const [cut] = del.edits
    // Inline content stays at the cut, before any preserved edge tags.
    if (cut && (!isBlockContentVNext(content, rev) || (cut.start === 0 && cut.end === rev.source.utf16Length))) {
      const insertedText = content + cut.insertedText
      return makeStructuralPlan(rev, [{ ...cut, insertedText }], caretSel(cut.start + content.length), 'insert')
    }
    const source = rev.source.slice(0, rev.source.utf16Length)
    const cleared = applyUtf16EditsToString(source, del.edits)
    const then = insertContentVNext(createDocumentRevision(cleared, rev.dialectConfig), del.selection ?? caretSel(start), content)
    if (!then) return null
    const final = applyUtf16EditsToString(cleared, then.edits)
    return makeStructuralPlan(
      rev,
      [singleDiffEdit(source, final)],
      then.selection,
      'insert',
    )
  }

  const at = start
  let place = { at, before: '', after: '' }
  if (isBlockContentVNext(content, rev) && !inRawVNext(rev, at)) {
    place = blockTargetVNext(rev, at) ?? place
  }
  const text = place.before + content + place.after
  const caret = place.at + place.before.length + content.length
  return makeStructuralPlan(
    rev,
    [{ start: place.at, end: place.at, insertedText: text }],
    caretSel(caret),
    'insert',
  )
}

function keepingEdgeSpacesVNext(
  rev: VNextDocumentRevision,
  plan: VNextEditPlan | null,
): VNextEditPlan | null {
  const change = plan?.edits.length === 1 ? plan.edits[0] : null
  if (!plan || !change || change.insertedText !== '\n' || change.start !== change.end || inRawVNext(rev, change.start)) {
    return plan
  }
  const source = rev.source.reader
  const before = source.charAt(change.start - 1) === ' '
  const after = source.charAt(change.start) === ' '
  if (!before && !after) return plan
  const text = `${before ? VNEXT_NBSP : ''}\n${after ? VNEXT_NBSP : ''}`
  return makeStructuralPlan(
    rev,
    [{ start: change.start - (before ? 1 : 0), end: change.end + (after ? 1 : 0), insertedText: text }],
    plan.selection,
    plan.label ?? 'break',
  )
}

/**
 * Enter on the canvas: replaces any selection and breaks the line, preserving edge spaces via NBSP
 * (vNext cursor-native mirror of legacy `replaceWithLineBreak`).
 */
export function replaceWithLineBreakVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
): VNextEditPlan | null {
  const { start, end } = normalizeSel(selection)
  if (start === end) return keepingEdgeSpacesVNext(rev, insertLineBreakVNext(rev, selection))
  const del = deleteSelectionVNext(rev, selection)
  if (!del) return null
  const source = rev.source.slice(0, rev.source.utf16Length)
  const cleared = applyUtf16EditsToString(source, del.edits)
  const afterRev = createDocumentRevision(cleared, rev.dialectConfig)
  const broken = keepingEdgeSpacesVNext(
    afterRev,
    insertLineBreakVNext(afterRev, del.selection ?? caretSel(start)),
  )
  if (!broken) return null
  const final = applyUtf16EditsToString(cleared, broken.edits)
  return makeStructuralPlan(
    rev,
    [singleDiffEdit(source, final)],
    broken.selection,
    'break',
  )
}

export function inlineFormatHostAtRange(
  rev: VNextDocumentRevision,
  start: Utf16Offset,
  end: Utf16Offset = start,
  format: VNextToggleFormat,
): Utf16Span | null {
  const { start: from, end: to } = normalizeSpan(rev, { start, end })
  if (to <= from) return null
  const spec = FORMAT_TO_TAG[format]
  const probe = from > 0 && from === rev.source.utf16Length ? from - 1 : from
  const ancestors = findVNextAncestorChain(rev.syntax, probe)
  for (let i = ancestors.length - 1; i >= 1; i--) {
    const node = ancestors[i]
    if (node.kindName === spec.kind && node.innerStart <= from && to <= node.innerEnd) {
      return { start: node.innerStart, end: node.innerEnd }
    }
  }
  return null
}

/**
 * Recursively extracts plain text from a `VNextNodeView` subtree.
 * `spacing` and `empty_line` leaves become `'\n'` so multi-line blocks preserve line breaks.
 */
export function extractVNextTextContent(rev: VNextDocumentRevision, node: VNextNodeView): string {
  if (node.kindName === 'text') return rev.source.slice(node.utf16Start, node.utf16End)
  if (node.kindName === 'spacing' || node.kindName === 'empty_line') return '\n'
  const children = node.children()
  if (children.length === 0) {
    return node.innerEnd > node.innerStart ? rev.source.slice(node.innerStart, node.innerEnd) : ''
  }
  let out = ''
  for (let i = 0; i < children.length; i++) {
    out += extractVNextTextContent(rev, children[i])
  }
  return out
}

/**
 * Reads the normalized attribute value of a `VNextNodeView` (`=VALUE`, unquoted).
 * For tags without `=` (e.g. `[img]url[/img]`), returns inner text when `leading > 0`.
 */
export function vNextNodeAttrValue(rev: VNextDocumentRevision, node: VNextNodeView): string {
  const raw = node.attrText(rev.source)
  if (raw !== undefined) {
    let value = raw.startsWith('=') ? raw.slice(1) : raw
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    return value
  }
  if (node.leading > 0) {
    const open = rev.source.slice(node.utf16Start, node.innerStart)
    const eqIdx = open.indexOf('=')
    if (eqIdx >= 0 && open.endsWith(']')) {
      let value = open.slice(eqIdx + 1, -1)
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      return value
    }
  }
  return ''
}

/**
 * Maximum nested `[size=...]` font-size scale inside a `VNextNodeView` subtree,
 * capped at 4x (matching Lyne's 400% ceiling).
 */
export function vNextMaxFontSizeScale(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
  resolver?: TokenResolverFn,
): number {
  let max = 1
  const visit = (current: VNextNodeView, inherited: number) => {
    let scale = inherited
    if (current.kindName === 'font_size') {
      const size = sanitizeFontSize(vNextNodeAttrValue(rev, current), resolver)
      const percent = size ? Number(size) : NaN
      if (Number.isFinite(percent) && percent > 0) scale *= percent / 100
    }
    if (scale > max) max = scale
    const kids = current.children()
    for (let i = 0; i < kids.length; i++) visit(kids[i], scale)
  }
  const topKids = node.children()
  for (let i = 0; i < topKids.length; i++) visit(topKids[i], 1)
  return Math.min(4, max)
}

/**
 * Single-keystroke text input on the canvas with HTML-safe NBSP edge/adjacent space handling
 * (vNext cursor-native mirror of legacy `insertTypedText`).
 */
export function insertTypedTextVNext(
  rev: VNextDocumentRevision,
  selection: VNextSelection,
  text: string,
): VNextEditPlan | null {
  const { start, end } = normalizeSel(selection)
  if (start !== end) return insertContentVNext(rev, selection, text)
  const at = start
  const caret = at + text.length
  // Only space conversion depends on whether the caret is inside [code].
  if (text === ' ' && !inRawVNext(rev, at)) {
    const nbsp = collapsesBeforeVNext(rev, at) || collapsesVNext(rev, at)
    return makeStructuralPlan(
      rev,
      [{ start: at, end: at, insertedText: nbsp ? VNEXT_NBSP : ' ' }],
      caretSel(caret),
      'insert',
    )
  }
  if (rev.source.reader.charAt(at - 1) === VNEXT_NBSP && !/^\s/.test(text) &&
      !inRawVNext(rev, at) && !collapsesBeforeVNext(rev, at - 1)) {
    return makeStructuralPlan(
      rev,
      [{ start: at - 1, end: at, insertedText: ` ${text}` }],
      caretSel(caret),
      'insert',
    )
  }
  return makeStructuralPlan(rev, [{ start: at, end: at, insertedText: text }], caretSel(caret), 'insert')
}
