import type { GreenNode } from '../Syntax/GreenNode'
import { isRedTreeMutated, shareRedOccurrenceIds, type RedNode } from '../Syntax/RedNode'
import type { SharedChildRange } from '../Syntax/ChildSumTree'
import type { TextChange } from './ChangeTracker'

interface ChildSplice {
  from: number
  oldTo: number
  newTo: number
  /** The unchanged children of this splice can adopt their Red pages lazily. */
  projectRed?: boolean
}

/** Exact non-bracket, non-newline edit strictly inside a single nested `text` leaf. */
export interface NestedTextLeafEdit {
  /** Child indices from root down to the edited text leaf (`path.length >= 2`). */
  readonly path: readonly number[]
  /** UTF-16 edit within the text leaf itself. */
  readonly edit: TextChange
}

/** Top-level children replaced by a parser splice, in both tree versions. */
export interface BlockSplice extends ChildSplice {
  /** Exact child edit inside a single top-level block. */
  children?: ChildSplice
  /** Every child of the old and new paragraph paints as a plain text leaf. */
  textChildren?: boolean
  /** An exact UTF-16 edit within the sole text child of this paragraph. */
  paragraphText?: TextChange
  /** An exact UTF-16 edit within a single nested text leaf (no structural change). */
  nestedLeaf?: NestedTextLeafEdit
  /** Fixed-size viewport window adjusted its bottom edge (`window.to !== painted.to + delta`). */
  tailAdjusted?: boolean
}

const edits = new WeakMap<RedNode, BlockSplice & { previous: GreenNode }>()
const windows = new WeakMap<RedNode, BlockWindow>()
const windowRoots = new WeakMap<RedNode, RedNode>()
const replays = new WeakMap<RedNode, { previous: WeakRef<RedNode> | null; shared: readonly SharedChildRange[] }>()
const versions = new WeakMap<GreenNode, object>()
const exactSplices = new WeakMap<GreenNode, ChildSplice & { base: object }>()
interface RevisionSplice extends ChildSplice { base: object; literal: boolean }
const revisions = new WeakMap<GreenNode, readonly RevisionSplice[]>()
const MAX_HISTORY = 128

export interface BlockWindow {
  from: number
  to: number
}

/** A painted root can expose only these children of its real parser root. */
export function registerBlockWindow(slice: RedNode, root: RedNode, from: number, to: number): void {
  windows.set(slice, { from, to })
  windowRoots.set(slice, root)
  shareRedOccurrenceIds(slice, root)
  const edit = edits.get(root)
  if (edit !== undefined) edits.set(slice, edit)
}

export function getBlockWindow(root: RedNode): BlockWindow | undefined {
  return windows.get(root)
}

export function getBlockWindowRoot(root: RedNode): RedNode {
  return windowRoots.get(root) ?? root
}

export function recordBlockReplay(root: RedNode, previous: RedNode | null, shared: readonly SharedChildRange[]): void {
  replays.set(root, { previous: previous && new WeakRef(previous), shared })
}

export function isBlockReplay(root: RedNode): boolean {
  return replays.has(windowRoots.get(root) ?? root)
}

function replayRanges(target: RedNode, base: RedNode): readonly SharedChildRange[] | undefined {
  if (isRedTreeMutated(target) || isRedTreeMutated(base)) return
  const replay = replays.get(target)
  if (replay?.previous?.deref() === base && replay.shared.length > 0) return replay.shared
}

/** Move a mounted window with the same occurrences and their rendering context. */
export function rebaseResidentBlockWindow(
  target: RedNode, base: RedNode, window: BlockWindow, margin = 2,
): BlockWindow | undefined {
  const left = Math.max(0, window.from - margin)
  const right = Math.min(base.childCount, window.to + margin)
  const span = replayRanges(target, base)?.find(({ oldFrom, from, to }) =>
    oldFrom <= left && oldFrom + to - from >= right)
  if (!span) return
  const shift = span.from - span.oldFrom
  const from = window.from + shift
  const to = window.to + shift
  if (Math.min(window.from, margin) === Math.min(from, margin) &&
    Math.min(base.childCount - window.to, margin) === Math.min(target.childCount - to, margin)) return { from, to }
}

/** Resolve the changed runs against the exact Red revision that painted the DOM. */
export function getMountedBlockReplay(root: RedNode, painted: RedNode | null): BlockSplice[] | undefined {
  if (!painted) return
  const target = windowRoots.get(root) ?? root
  const base = windowRoots.get(painted) ?? painted
  const window = windows.get(root)
  const oldWindow = windows.get(painted)
  if (target === base && !isRedTreeMutated(target) &&
    window?.from === oldWindow?.from && window?.to === oldWindow?.to) return []
  const shared = replayRanges(target, base)
  if (!shared) return
  if (!!window !== !!oldWindow) return
  const { from, to } = window ?? { from: 0, to: target.childCount }
  const { from: oldFrom, to: oldTo } = oldWindow ?? { from: 0, to: base.childCount }

  if (window && oldWindow) {
    // Rendering a window still reads neighbouring blocks outside the window.
    // Keep the fast path only when those neighbours are the same occurrences.
    const margin = 2
    const hasContext = (edge: number, oldEdge: number, length: number) =>
      shared.some(span => span.from <= edge && span.to >= edge + length &&
        span.oldFrom + edge - span.from === oldEdge)
    const left = Math.min(from, margin)
    const right = Math.min(target.childCount - to, margin)
    if (left !== Math.min(oldFrom, margin) || right !== Math.min(base.childCount - oldTo, margin) ||
      (left > 0 && !hasContext(from - left, oldFrom - left, left)) ||
      (right > 0 && !hasContext(to, oldTo, right))) return
  }

  const splices: BlockSplice[] = []
  let oldCursor = oldFrom
  let cursor = from
  let retained = false
  for (const span of shared) {
    const shift = span.oldFrom - span.from
    const start = Math.max(span.from, from, oldFrom - shift)
    const end = Math.min(span.to, to, oldTo - shift)
    if (start >= end) continue
    retained = true
    if (start !== cursor || start + shift !== oldCursor) {
      splices.push({ from: cursor - from, oldTo: start + shift - oldFrom, newTo: start - from })
    }
    cursor = end
    oldCursor = end + shift
  }
  if (!retained) return
  if (cursor !== to || oldCursor !== oldTo) {
    splices.push({ from: cursor - from, oldTo: oldTo - oldFrom, newTo: to - from })
  }
  // Each splice has a common start rank. For disjoint changes we can apply
  // them independently only if no splice shifts subsequent mounted ranks.
  if (splices.length > 1 && splices.some(splice => splice.oldTo !== splice.newTo)) return
  return splices
}

export function recordBlockSplice(root: RedNode, previous: GreenNode, splice: BlockSplice): void {
  edits.set(root, { ...splice, previous })
  rememberRevision(root.green, previous, splice, !!splice.paragraphText)
  if (splice.children && splice.oldTo === splice.from + 1 && splice.newTo === splice.oldTo) {
    const before = previous.childAt(splice.from)
    const after = root.green.childAt(splice.from)
    if (before && after) rememberRevision(after, before, splice.children, false)
  }
}

function rememberRevision(root: GreenNode, previous: GreenNode, splice: ChildSplice, literal: boolean): void {
  const base = revisionId(previous)
  const recorded = revisions.get(root)?.[0]
  if (recorded?.base === base && recorded.from === splice.from && recorded.oldTo === splice.oldTo &&
    recorded.newTo === splice.newTo && recorded.literal === literal) return
  const history = revisions.get(previous)
  revisions.set(root, [
    { base, from: splice.from, oldTo: splice.oldTo, newTo: splice.newTo, literal },
    ...(history?.slice(0, MAX_HISTORY - 1) ?? []),
  ])
}

function revisionId(root: GreenNode): object {
  let id = versions.get(root)
  if (!id) versions.set(root, id = {})
  return id
}

/** The exact range known before building Red; it can skip pooling deleted children. */
export function recordExactGreenSplice(root: GreenNode, previous: GreenNode, edit: BlockSplice): void {
  exactSplices.set(root, { from: edit.from, oldTo: edit.oldTo, newTo: edit.newTo, base: revisionId(previous) })
  if (edit.children && edit.oldTo === edit.from + 1 && edit.newTo === edit.oldTo) {
    const from = previous.childAt(edit.from)
    const to = root.childAt(edit.from)
    if (from && to) exactSplices.set(to, { ...edit.children, base: revisionId(from) })
  }
}

export function getExactGreenSplice(root: GreenNode, previous: GreenNode): ChildSplice | undefined {
  const edit = exactSplices.get(root)
  return edit && edit.base === versions.get(previous) ? edit : undefined
}

export function getBlockSplice(root: RedNode, previous: GreenNode | null): BlockSplice | undefined {
  const edit = edits.get(root)
  return edit?.previous === previous ? edit : undefined
}

/** Prove that only literal edits occurred, optionally excluding mounted blocks. */
export function hasOnlyLiteralEditsSince(root: GreenNode, previous: GreenNode, window?: BlockWindow): boolean {
  const base = versions.get(previous)
  const history = revisions.get(root)
  if (!base || !history) return false
  for (const edit of history) {
    if (!edit.literal || (window && edit.from >= window.from && edit.from < window.to)) return false
    if (edit.base === base) return true
  }
  return false
}

/** Locate an unchanged window after edits on either side, including skipped revisions. */
export function rebaseBlockWindow(
  root: GreenNode,
  previous: GreenNode,
  window: BlockWindow,
  margin = 0,
): BlockWindow | undefined {
  if (root === previous) return window
  const base = versions.get(previous)
  const history = revisions.get(root)
  if (!base || !history) return undefined
  const index = history.findIndex(edit => edit.base === base)
  if (index === -1) return undefined
  let { from, to } = window
  for (let i = index; i >= 0; i--) {
    const edit = history[i]
    if (edit.oldTo <= from - margin) {
      const delta = edit.newTo - edit.oldTo
      from += delta
      to += delta
    } else if (edit.from < to + margin) return undefined
  }
  return { from, to }
}

export function getMountedBlockSplice(
  root: RedNode,
  previous: GreenNode | null,
  painted: BlockWindow | undefined,
): BlockSplice | undefined {
  const edit = getBlockSplice(root, previous)
  const window = getBlockWindow(root)
  if (!window) return painted ? undefined : edit
  if (!edit || !painted) return undefined
  const delta = edit.newTo - edit.oldTo
  if (edit.oldTo <= painted.from && window.from === painted.from + delta && window.to === painted.to + delta) {
    return { from: 0, oldTo: 0, newTo: 0 }
  }
  if (painted.from !== window.from) return undefined

  // The viewport can follow the old suffix across a structural edit, or keep a
  // fixed chunk count so a few blocks drop off / enter its bottom edge.
  if (delta !== 0 && edit.from >= painted.from && edit.oldTo <= painted.to) {
    if (window.to === painted.to + delta) {
      return { ...edit, from: edit.from - window.from, oldTo: edit.oldTo - window.from, newTo: edit.newTo - window.from }
    }
    const tailDiff = window.to - (painted.to + delta)
    if (window.to >= edit.newTo && Math.abs(tailDiff) <= 32) {
      return {
        ...edit,
        from: edit.from - window.from,
        oldTo: edit.oldTo - window.from,
        newTo: edit.newTo - window.from,
        tailAdjusted: true,
      }
    }
  }
  if (painted.to !== window.to) return undefined

  // Edits to the right cannot shift the mounted indices. Elsewhere only a
  // same-count splice leaves the membership of this window known.
  if (edit.from >= window.to) return { from: 0, oldTo: 0, newTo: 0 }
  if (delta !== 0) return undefined
  const local = (index: number) => Math.min(window.to, Math.max(window.from, index)) - window.from
  const from = local(edit.from)
  const to = local(edit.newTo)
  return { ...edit, from, oldTo: to, newTo: to, children: from < to ? edit.children : undefined,
    paragraphText: from < to ? edit.paragraphText : undefined,
    nestedLeaf: from < to ? edit.nestedLeaf : undefined }
}
