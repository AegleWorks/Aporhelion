/**
 * Quasar vNext — 3-Layer Anchors System (Cursor-Native & Revision-Aware)
 *
 * Replaces legacy `Anchors/` (`AnchorSet.ts`, `bind.ts`, `selector.ts`) directly
 * over `VNextDocumentRevision`, `SourceSnapshot`, `VNextNodeView`, and `OccurrenceId`.
 *
 *  - Layer 1: `VNextAnchorSet` — UTF-16 ranges that follow edits via `RevisionDelta`
 *    in O(edits) without string diffing (falling back to leftmost-slid `diffUtf16Text`
 *    when jumping across unrelated revisions/undo/rebuilds).
 *  - Layer 2: Node binding — anchors a structural node by its opening delimiter
 *    (plus optional `OccurrenceId` hint) and resolves it in O(log N) / O(depth · log width)
 *    with zero `RedNode` allocation.
 *  - Layer 3: Persisted W3C Web Annotation selectors (`toVNextSelector`,
 *    `fromVNextSelector`, `restoreVNextAnchors`) with distance-penalized context scoring.
 */

import { EditedText, type SourceReader } from '../Source/EditedText'
import type {
  OccurrenceId,
  RevisionId,
  SourceSnapshot,
  Utf16Edit,
  Utf16Offset,
  Utf16Span,
} from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import {
  findVNextNodeView,
  findVNextAncestorChain,
  type VNextNodeView,
} from './VNextCommands'

// ─── Layer 1: Anchor Tracking & Mapping ──────────────────────────────────────

export type VNextStickiness =
  | 'always-grows'
  | 'never-grows'
  | 'grows-before'
  | 'grows-after'

export interface VNextAnchor {
  readonly id: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly stickiness: VNextStickiness
  readonly deleted: boolean
  /** Optional logical OccurrenceId hint for O(log N) fast-path resolution. */
  readonly occurrenceId?: OccurrenceId
}

export interface VNextAddAnchorOptions {
  readonly stickiness?: VNextStickiness
  readonly id?: string
  readonly occurrenceId?: OccurrenceId
}

/**
 * ProseMirror-style `StepMap.map` over UTF-16 coordinates.
 * `assoc` resolves ambiguous cases (pure insertion at `offset` or inside replaced span).
 */
export function mapVNextOffset(
  offset: Utf16Offset,
  edit: Utf16Edit,
  assoc: -1 | 1,
): Utf16Offset {
  const { start, end, insertedText } = edit
  const inserted = insertedText.length
  if (offset < start) return offset
  if (offset > end) return offset - (end - start) + inserted
  const side = start === end ? assoc : offset === start ? -1 : offset === end ? 1 : assoc
  return side < 0 ? start : start + inserted
}

/**
 * Computes the single edit turning `before` into `after`, sliding pure deletions
 * or insertions as far LEFT as possible so deleting `[box=Uno]a[/box]\n` before
 * `[box=Dos]` never corrupts the following box's anchor.
 */
export function diffUtf16Text(before: SourceReader, after: SourceReader): Utf16Edit | null {
  const { prefix: start, suffixStartA: end, suffixStartB: newEnd } = EditedText.commonPrefixSuffix(before, after, true)
  if (start === before.length && start === after.length) return null
  return { start, end, insertedText: after.slice(start, newEnd) }
}

const growsAtStart = (s: VNextStickiness): boolean => s === 'always-grows' || s === 'grows-before'
const growsAtEnd = (s: VNextStickiness): boolean => s === 'always-grows' || s === 'grows-after'

/** Maps an immutable `VNextAnchor` through `edit`, preserving reference identity if unmoved. */
export function mapVNextAnchor(anchor: VNextAnchor, edit: Utf16Edit): VNextAnchor {
  if (anchor.end < edit.start) return anchor
  const start = mapVNextOffset(anchor.start, edit, growsAtStart(anchor.stickiness) ? -1 : 1)
  let end = mapVNextOffset(anchor.end, edit, growsAtEnd(anchor.stickiness) ? 1 : -1)
  if (end < start) end = start
  const wiped = anchor.end > anchor.start && edit.start <= anchor.start && anchor.end <= edit.end
  if (start === anchor.start && end === anchor.end && !wiped) return anchor
  return {
    ...anchor,
    start: wiped ? edit.start : start,
    end: wiped ? edit.start : end,
    deleted: anchor.deleted || wiped,
  }
}

let fallbackAnchorCounter = 0

function generateAnchorId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (c?.randomUUID) return c.randomUUID()
  fallbackAnchorCounter++
  return `va-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${fallbackAnchorCounter}`
}

/**
 * Revision-aware set of UTF-16 anchors.
 * Uses the edit batch for direct descendants and diffs the text on history checkouts.
 */
export class VNextAnchorSet {
  private _reader: SourceReader
  private _revisionId: RevisionId | null
  private readonly anchors = new Map<string, VNextAnchor>()

  constructor(source: VNextDocumentRevision | SourceSnapshot | SourceReader) {
    if (typeof source === 'object' && source !== null && 'syntax' in source && 'source' in source) {
      this._reader = source.source.reader
      this._revisionId = source.id
    } else if (typeof source === 'object' && source !== null && 'reader' in source && 'utf16Length' in source) {
      this._reader = source.reader
      this._revisionId = null
    } else {
      this._reader = source
      this._revisionId = null
    }
  }

  get text(): string {
    return this._reader.toString()
  }

  get sourceReader(): SourceReader {
    return this._reader
  }

  get revisionId(): RevisionId | null {
    return this._revisionId
  }

  get size(): number {
    return this.anchors.size
  }

  add(start: Utf16Offset, end: Utf16Offset, options: VNextAddAnchorOptions = {}): VNextAnchor {
    if (!(Number.isInteger(start) && Number.isInteger(end) && 0 <= start && start <= end && end <= this._reader.length)) {
      throw new RangeError(`anchor [${start}, ${end}) is outside text (length ${this._reader.length})`)
    }
    const id = options.id ?? generateAnchorId()
    if (this.anchors.has(id)) throw new Error(`anchor id "${id}" is already in this set`)
    const anchor: VNextAnchor = {
      id,
      start,
      end,
      stickiness: options.stickiness ?? 'never-grows',
      deleted: false,
      ...(options.occurrenceId !== undefined ? { occurrenceId: options.occurrenceId } : {}),
    }
    this.anchors.set(id, anchor)
    return anchor
  }

  get(id: string): VNextAnchor | undefined {
    return this.anchors.get(id)
  }

  remove(id: string): boolean {
    return this.anchors.delete(id)
  }

  all(): VNextAnchor[] {
    return [...this.anchors.values()]
  }

  textOf(anchor: VNextAnchor): string {
    return this._reader.slice(anchor.start, anchor.end)
  }

  /** Applies one UTF-16 edit in current coordinates. Returns true if any anchor changed. */
  applyEdit(edit: Utf16Edit, resultingReader?: SourceReader, nextRevisionId?: RevisionId | null): boolean {
    if (!(0 <= edit.start && edit.start <= edit.end && edit.end <= this._reader.length)) {
      throw new RangeError(`edit [${edit.start}, ${edit.end}) is outside text (length ${this._reader.length})`)
    }
    const expectedLen = this._reader.length - (edit.end - edit.start) + edit.insertedText.length
    this._reader =
      resultingReader !== undefined && resultingReader.length === expectedLen
        ? resultingReader
        : typeof this._reader === 'string' && this._reader.length < 4096
          ? this._reader.slice(0, edit.start) + edit.insertedText + this._reader.slice(edit.end)
          : EditedText.replace(this._reader, edit.start, edit.end, edit.insertedText)
    if (nextRevisionId !== undefined) this._revisionId = nextRevisionId
    return this.anchors.size > 0 ? this.mapAll(edit) : false
  }

  /** Applies a batch of simultaneous non-overlapping edits (auto-sorted descending). */
  applyEdits(
    edits: readonly Utf16Edit[],
    resultingReader?: SourceReader,
    nextRevisionId?: RevisionId | null,
  ): boolean {
    if (edits.length === 0 || (this.anchors.size === 0 && resultingReader !== undefined)) {
      if (resultingReader !== undefined) this._reader = resultingReader
      if (nextRevisionId !== undefined) this._revisionId = nextRevisionId
      return false
    }
    const ordered = edits.length > 1 ? [...edits].sort((a, b) => b.start - a.start || b.end - a.end) : edits
    if (this.anchors.size === 0) {
      for (const e of ordered) this._reader = EditedText.replace(this._reader, e.start, e.end, e.insertedText)
      if (nextRevisionId !== undefined) this._revisionId = nextRevisionId
      return false
    }

    if (resultingReader !== undefined && ordered.length > 1) {
      let limit = this._reader.length
      let length = limit
      for (const { start, end, insertedText } of ordered) {
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > limit) {
          limit = -1
          break
        }
        limit = start
        length += insertedText.length - (end - start)
      }
      if (limit >= 0 && length === resultingReader.length) {
        this._reader = resultingReader
        if (nextRevisionId !== undefined) this._revisionId = nextRevisionId
        let changed = false
        for (const [id, anchor] of this.anchors) {
          // Edits strictly to the right cannot affect this anchor.
          let lo = 0
          let hi = ordered.length
          while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (ordered[mid].start > anchor.end) lo = mid + 1
            else hi = mid
          }
          let mapped = anchor
          for (let i = lo; i < ordered.length; i++) mapped = mapVNextAnchor(mapped, ordered[i])
          if (mapped !== anchor) {
            this.anchors.set(id, mapped)
            changed = true
          }
        }
        return changed
      }
    }

    let changed = false
    for (let i = 0; i < ordered.length; i++) {
      const isLast = i === ordered.length - 1
      if (this.applyEdit(ordered[i], isLast ? resultingReader : undefined, isLast ? nextRevisionId : undefined)) {
        changed = true
      }
    }
    return changed
  }

  /** Compatibility helper accepting `{ start, end, text }` edits (delegates to `applyEdit`). */
  applyChange(
    edit: { readonly start: Utf16Offset; readonly end: Utf16Offset; readonly text: string },
    resultingReader?: SourceReader,
  ): boolean {
    return this.applyEdit(
      { start: edit.start, end: edit.end, insertedText: edit.text },
      resultingReader,
      null,
    )
  }

  /**
   * Applies `{ start, deleteCount, insert }[]` edits from `DocumentInstance`
   * without diffing multi-megabyte `EditedText` readers.
   */
  applyDocumentEdits(
    edits: readonly { readonly start: number; readonly deleteCount: number; readonly insert: string }[],
    resultingReader: SourceReader,
    previous?: SourceReader,
  ): boolean {
    if (resultingReader === this._reader) return false
    if (this.anchors.size === 0) {
      this._reader = resultingReader
      this._revisionId = null
      return false
    }
    if (edits.length === 0 || (previous !== undefined && previous !== this._reader)) {
      return this.updateText(resultingReader)
    }
    const utf16Edits: Utf16Edit[] = edits.map((e) => ({
      start: e.start,
      end: e.start + e.deleteCount,
      insertedText: e.insert,
    }))
    try {
      const changed = this.applyEdits(utf16Edits, resultingReader, null)
      if (this._reader !== resultingReader) {
        return this.updateText(resultingReader) || changed
      }
      return changed
    } catch {
      return this.updateText(resultingReader)
    }
  }

  /**
   * Synchronizes all anchors to `nextRev`.
   * Uses `nextRev.deltaFromParent.utf16Edits` directly (zero string diff) when
   * `nextRev` is a direct child of the currently tracked revision.
   */
  syncToRevision(nextRev: VNextDocumentRevision): boolean {
    if (this._revisionId !== null && nextRev.id === this._revisionId) return false

    const delta = nextRev.deltaFromParent
    if (
      delta !== null &&
      this._revisionId !== null &&
      delta.baseRevisionId === this._revisionId &&
      delta.utf16Edits.length > 0
    ) {
      return this.applyEdits(delta.utf16Edits, nextRev.source.reader, nextRev.id)
    }

    const changed = this.updateText(nextRev.source.reader)
    this._revisionId = nextRev.id
    return changed
  }

  /** Updates anchors against arbitrary new text via leftmost-slid `diffUtf16Text`. */
  updateText(nextReader: SourceReader): boolean {
    if (nextReader === this._reader) return false
    if (this.anchors.size === 0) {
      this._reader = nextReader
      this._revisionId = null
      return false
    }
    const edit = diffUtf16Text(this._reader, nextReader)
    this._reader = nextReader
    this._revisionId = null
    return edit ? this.mapAll(edit) : false
  }

  private mapAll(edit: Utf16Edit): boolean {
    let changed = false
    for (const [id, anchor] of this.anchors) {
      const mapped = mapVNextAnchor(anchor, edit)
      if (mapped !== anchor) {
        this.anchors.set(id, mapped)
        changed = true
      }
    }
    return changed
  }
}

// ─── Layer 2: Cursor-Native Node Binding ─────────────────────────────────────

/** Returns the opening delimiter span `[utf16Start, innerStart)` of `node`. */
export function vNextOpenerSpan(node: VNextNodeView): Utf16Span {
  return { start: node.utf16Start, end: node.innerStart }
}

/**
 * Anchors a structural `VNextNodeView` in `set` by its opening delimiter
 * (defaulting to `'never-grows'`) and stores its `OccurrenceId` as a fast-path hint.
 */
export function anchorForVNextNode(
  set: VNextAnchorSet,
  node: VNextNodeView,
  options: VNextAddAnchorOptions = {},
): VNextAnchor {
  if (node.leading === 0) {
    throw new Error(`[Quasar vNext] A "${node.kindName}" node has no opening delimiter to anchor`)
  }
  const { start, end } = vNextOpenerSpan(node)
  return set.add(start, end, {
    stickiness: 'never-grows',
    occurrenceId: node.occurrenceId,
    ...options,
  })
}

/**
 * Resolves `anchor` to the matching `VNextNodeView` in `rev`:
 *  1. Fast path: if `anchor.occurrenceId` exists in `rev.syntax`, has a matching kind
 *     (when `kinds` is provided), and its opener overlaps `anchor`, returns in O(log N).
 *  2. General path: follow the indexed ancestor chain at the source position,
 *     working across reloads, different dialects, and fresh parses.
 */
export function resolveVNextNode(
  rev: VNextDocumentRevision,
  anchor: VNextAnchor,
  kinds?: ReadonlySet<string>,
): VNextNodeView | null {
  if (anchor.deleted || anchor.start === anchor.end) return null

  // 1. O(log N) OccurrenceId fast path
  if (anchor.occurrenceId !== undefined) {
    const hinted = findVNextNodeView(rev.syntax, anchor.occurrenceId)
    if (
      hinted &&
      hinted.leading > 0 &&
      (!kinds || kinds.has(hinted.kindName)) &&
      hinted.utf16Start < anchor.end &&
      anchor.start < hinted.innerStart
    ) {
      return hinted
    }
  }

  // Across revisions the occurrence hint can be stale. Search only the
  // ancestors at the anchor, preferring an exact opener over an overlap.
  const chain = findVNextAncestorChain(rev.syntax, anchor.start)
  let best: VNextNodeView | null = null
  for (let i = 1; i < chain.length; i++) {
    const child = chain[i]
    if (child.leading === 0 || (kinds && !kinds.has(child.kindName))) continue
    if (child.utf16Start >= anchor.end || anchor.start >= child.innerStart) continue
    if (child.utf16Start === anchor.start && child.innerStart === anchor.end) return child
    best ??= child
  }
  return best
}

// ─── Layer 3: Persisted W3C Web Annotation Selectors ─────────────────────────

export interface VNextAnchorSelector {
  readonly id: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly exact: string
  readonly prefix: string
  readonly suffix: string
  readonly stickiness: VNextStickiness
}

export type VNextReanchored =
  | { readonly kind: 'exact'; readonly start: Utf16Offset; readonly end: Utf16Offset }
  | {
      readonly kind: 'moved'
      readonly start: Utf16Offset
      readonly end: Utf16Offset
      readonly score: number
      readonly ambiguous: boolean
    }
  | { readonly kind: 'orphan' }

export const VNEXT_SELECTOR_CONTEXT = 32
export const VNEXT_MIN_CONTEXT_SCORE = 0.5
export const VNEXT_DISTANCE_SCALE = 4096
export const VNEXT_DISTANCE_WEIGHT = 0.5
const MAX_SELECTOR_CANDIDATES = 2000

export function toVNextSelector(
  anchor: VNextAnchor,
  source: VNextDocumentRevision | SourceSnapshot | SourceReader,
  context = VNEXT_SELECTOR_CONTEXT,
): VNextAnchorSelector {
  const reader: SourceReader =
    typeof source === 'object' && source !== null && 'syntax' in source && 'source' in source
      ? source.source.reader
      : typeof source === 'object' && source !== null && 'reader' in source && 'utf16Length' in source
        ? source.reader
        : source
  return {
    id: anchor.id,
    start: anchor.start,
    end: anchor.end,
    exact: reader.slice(anchor.start, anchor.end),
    prefix: reader.slice(Math.max(0, anchor.start - context), anchor.start),
    suffix: reader.slice(anchor.end, anchor.end + context),
    stickiness: anchor.stickiness,
  }
}

function commonSuffixLen(a: string, b: string): number {
  let n = 0
  while (n < a.length && n < b.length && a.charCodeAt(a.length - 1 - n) === b.charCodeAt(b.length - 1 - n)) n++
  return n
}

function commonPrefixLen(a: string, b: string): number {
  let n = 0
  while (n < a.length && n < b.length && a.charCodeAt(n) === b.charCodeAt(n)) n++
  return n
}

function scoreSelectorContext(selector: VNextAnchorSelector, text: SourceReader, at: number): number {
  const { prefix, suffix } = selector
  if (prefix.length === 0 && suffix.length === 0) return 1
  const before = text.slice(Math.max(0, at - prefix.length), at)
  const end = at + selector.exact.length
  const after = text.slice(end, end + suffix.length)
  let sum = 0
  let sides = 0
  if (prefix.length > 0) {
    sum += commonSuffixLen(before, prefix) / prefix.length
    sides++
  }
  if (suffix.length > 0) {
    sum += commonPrefixLen(after, suffix) / suffix.length
    sides++
  }
  return sum / sides
}

/**
 * Re-anchors a persisted `VNextAnchorSelector` into `target` (revision or text):
 *  1. Saved position still holds `exact` with >= `VNEXT_MIN_CONTEXT_SCORE` -> `exact`.
 *  2. Otherwise searches occurrences ranked by context score minus distance penalty -> `moved`.
 *  3. Otherwise -> `orphan` (never guessed).
 */
export function fromVNextSelector(
  selector: VNextAnchorSelector,
  target: VNextDocumentRevision | SourceReader,
): VNextReanchored {
  const { exact, start } = selector
  if (exact.length === 0) return { kind: 'orphan' }

  const source = typeof target === 'object' && 'source' in target ? target.source.reader : target
  const reader = start >= 0 && Number.isInteger(start) ? source : source.toString()
  const end = start + exact.length
  const matches = typeof reader === 'string' ? reader.startsWith(exact, start) : reader.slice(start, end) === exact
  if (matches && scoreSelectorContext(selector, reader, start) >= VNEXT_MIN_CONTEXT_SCORE) {
    return { kind: 'exact', start, end }
  }

  const text = reader.toString()
  let best = -1
  let bestScore = 0
  let bestRank = -Infinity
  let plausible = 0
  let seen = 0

  for (let at = text.indexOf(exact); at !== -1 && seen < MAX_SELECTOR_CANDIDATES; at = text.indexOf(exact, at + 1)) {
    seen++
    const score = scoreSelectorContext(selector, text, at)
    if (score < VNEXT_MIN_CONTEXT_SCORE) continue
    plausible++
    const distance = Math.abs(at - selector.start)
    const penalty = VNEXT_DISTANCE_WEIGHT * (distance / (distance + VNEXT_DISTANCE_SCALE))
    const rank = score - penalty
    if (rank > bestRank) {
      best = at
      bestScore = score
      bestRank = rank
    }
    // Further-right candidates can only lose rank once even a perfect context is too far away.
    if (plausible > 1 && start >= 0 && at >= start && 1 - penalty <= bestRank) break
  }

  if (best === -1) return { kind: 'orphan' }
  return { kind: 'moved', start: best, end: best + exact.length, score: bestScore, ambiguous: plausible > 1 }
}

/** Restores persisted selectors into `set`, returning any selectors that became orphans. */
export function restoreVNextAnchors(
  set: VNextAnchorSet,
  selectors: readonly VNextAnchorSelector[],
): VNextAnchorSelector[] {
  const orphans: VNextAnchorSelector[] = []
  for (const selector of selectors) {
    const found = fromVNextSelector(selector, set.sourceReader)
    if (found.kind === 'orphan' || set.get(selector.id)) {
      orphans.push(selector)
      continue
    }
    set.add(found.start, found.end, { id: selector.id, stickiness: selector.stickiness })
  }
  return orphans
}
