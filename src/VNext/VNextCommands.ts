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
import {
  applyEditPlanToRevision,
  applyEditPlanToStore,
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
  attrText(source?: SourceSnapshot): string | undefined
  /** Direct structural children in document order (never allocates RedNodes). */
  children(): VNextNodeView[]
}

function makeChunkNodeView(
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

function makeContainerNodeView(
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
  const chain: VNextNodeView[] = []
  const descend = (node: VNextNodeView): void => {
    chain.push(node)
    const kids = node.children()
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (offset >= c.utf16Start && (offset < c.utf16End || (offset === c.utf16End && i === kids.length - 1 && c.utf16Start === c.utf16End))) {
        descend(c)
        return
      }
    }
  }
  descend(getVNextRootView(snapshot))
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
 *  - Selection covering an enclosing format node -> unwraps it.
 *  - Partial sub-selection strictly inside an enclosing format node -> splits the wrapper around it.
 *  - Collapsed caret inside an empty format node -> removes the empty wrapper.
 *  - Otherwise -> wraps the selection (or inserts `[tag][/tag]` at caret).
 */
export function toggleInlineFormatPlan(
  rev: VNextDocumentRevision,
  span: Utf16Span,
  format: VNextToggleFormat,
): VNextEditPlan {
  const { start, end } = normalizeSpan(rev, span)
  const spec = FORMAT_TO_TAG[format]
  const probe = start > 0 && start === rev.source.utf16Length ? start - 1 : start
  const ancestors = findVNextAncestorChain(rev.syntax, probe)

  // Find innermost enclosing node of the target kind whose span covers [start, end]
  let enclosing: VNextNodeView | null = null
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i]
    if (a.kindName === spec.kind && a.leading > 0 && a.trailing > 0 && a.utf16Start <= start && end <= a.utf16End) {
      enclosing = a
      break
    }
  }

  if (enclosing) {
    // Collapsed caret inside empty wrapper -> delete wrapper
    if (start === end && enclosing.innerStart === enclosing.innerEnd) {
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

    // Selection covers entire content (or collapsed caret toggling off) -> unwrap
    const coversWhole =
      (start <= enclosing.innerStart && end >= enclosing.innerEnd) ||
      (start === end && start >= enclosing.innerStart && start <= enclosing.innerEnd)

    if (coversWhole) {
      const edits: Utf16Edit[] = [
        { start: enclosing.utf16Start, end: enclosing.innerStart, insertedText: '' },
        { start: enclosing.innerEnd, end: enclosing.utf16End, insertedText: '' },
      ]
      const shift = enclosing.leading
      const selStart = Math.max(enclosing.utf16Start, start - shift)
      const selEnd = Math.max(selStart, Math.min(enclosing.innerEnd - shift, end - shift))
      return createEditPlan(rev, edits, {
        selection: { start: selStart, end: selEnd },
        label: `Unwrap [${spec.tag}]`,
        origin: 'format',
      })
    }

    // Partial selection inside the wrapper -> split the wrapper cleanly around [start, end]
    const openTag = readOpenTagText(rev, enclosing)
    const closeTag = readCloseTagText(rev, enclosing)
    const hasLeft = start > enclosing.innerStart
    const hasRight = end < enclosing.innerEnd

    if (hasLeft && hasRight) {
      // [b]left MID right[/b] -> [b]left [/b]MID[b] right[/b]
      const edits: Utf16Edit[] = [
        { start, end: start, insertedText: closeTag },
        { start: end, end, insertedText: openTag },
      ]
      return createEditPlan(rev, edits, {
        selection: { start: start + closeTag.length, end: end + closeTag.length },
        label: `Split [${spec.tag}]`,
        origin: 'format',
      })
    }

    if (hasLeft && !hasRight) {
      // [b]left RIGHT[/b] -> [b]left [/b]RIGHT
      const edits: Utf16Edit[] = [
        { start, end: start, insertedText: closeTag },
        { start: enclosing.innerEnd, end: enclosing.utf16End, insertedText: '' },
      ]
      return createEditPlan(rev, edits, {
        selection: { start: start + closeTag.length, end: end + closeTag.length },
        label: `Trim end of [${spec.tag}]`,
        origin: 'format',
      })
    }

    if (!hasLeft && hasRight) {
      // [b]LEFT right[/b] -> LEFT[b] right[/b]
      const edits: Utf16Edit[] = [
        { start: enclosing.utf16Start, end: enclosing.innerStart, insertedText: '' },
        { start: end, end, insertedText: openTag },
      ]
      return createEditPlan(rev, edits, {
        selection: { start: start - enclosing.leading, end: end - enclosing.leading },
        label: `Trim start of [${spec.tag}]`,
        origin: 'format',
      })
    }
  }

  return wrapSelectionPlan(rev, { start, end }, spec.tag)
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

function inheritedAlignmentAtOffset(rev: VNextDocumentRevision, offset: Utf16Offset): VNextAlignment | null {
  const probe = offset > 0 && offset === rev.source.utf16Length ? offset - 1 : offset
  const chain = findVNextAncestorChain(rev.syntax, probe)
  for (let i = chain.length - 1; i >= 1; i--) {
    const align = alignmentOfNode(rev, chain[i])
    if (align) return align
  }
  return null
}

/**
 * Toggles block alignment (`left` | `centre` | `right`) on `span`:
 *  - Own tag with same alignment -> unwrap.
 *  - Own tag with different alignment -> rename in place.
 *  - Inherited section with same alignment -> no-op (returns `null`).
 *  - Otherwise -> wrap locally.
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
  for (let i = chain.length - 1; i >= 1; i--) {
    const align = alignmentOfNode(rev, chain[i])
    if (align && alignmentNodeOwnsSpan(chain[i], start, end)) {
      ownHost = chain[i]
      break
    }
  }

  if (ownHost) {
    const current = alignmentOfNode(rev, ownHost)
    if (current === target) {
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

  // Inherited same alignment -> no-op
  if (inheritedAlignmentAtOffset(rev, start) === target) {
    return null
  }

  return wrapSelectionPlan(rev, { start, end }, target)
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
