/**
 * Inline formatting as text edits — what the toolbar's Bold, Italic, …, Color
 * mean, computed from the tree and never from the DOM.
 *
 * The WYSIWYG canvas used to hand these to `document.execCommand`, which
 * rewrites the DOM as the browser sees fit (`<b>`, `<strong>`, `<font>`,
 * a `style` span, a split element), and the reconciler then had to INFER from
 * that HTML what the author meant. Inference rebuilt whole elements and lost
 * the author's spelling around them. Here the intent is explicit: a range and
 * a format in, the minimal `TextChange`s out — insert `[b]` here and `[/b]`
 * there — so everything outside those few characters is untouched by
 * construction.
 *
 * ─── Shape of the edit ─────────────────────────────────────────────────────
 *
 * The selection is cut into RUNS: maximal stretches of inline content under
 * one parent, broken at line breaks and at blocks. A tag opened in a run
 * closes in the same run, so the result is always well nested — bold never
 * straddles an `[i]` boundary or leaks across a `[box]` edge; a selection
 * that does gets one wrapper per run instead.
 *
 * Toggling OFF strips the enclosing tag and wraps back what stays formatted
 * (before and after the selection) with the author's own spelling of that
 * tag: `[B]abc[/B]` with "b" selected becomes `[B]a[/B]b[B]c[/B]`, and inside
 * `[b][i]abc[/i][/b]` it becomes `[i][b]a[/b]b[b]c[/b][/i]` — the runs keep
 * the nesting right with no special case.
 */

import type { VNextVisualNode } from '../VNext/VNextVisualNode'
import type { NodeKind } from '../Types/core'
import type { TextChange } from '../Edits/TextChange'
import { isBlockKind, tagToNodeKind } from '../BBCode/tagKinds'
import { transformRange } from '../Collab/positions'

export type ToggleFormat = 'bold' | 'italic' | 'underline' | 'strikethrough' | 'inlineCode'

export interface SourceSelection {
  start: number
  end: number
}

export interface FormatEdit {
  /** Non-overlapping, sorted by `start`, all in the coordinates of the source given. */
  changes: TextChange[]
  /** Where the formatted text ended up, in the coordinates of the edited source. */
  selection: SourceSelection
  action: 'wrap' | 'unwrap' | 'recolor' | 'break' | 'join' | 'delete' | 'insert'
}

const OPEN: Record<ToggleFormat, string> = { bold: '[b]', italic: '[i]', underline: '[u]', strikethrough: '[s]', inlineCode: '[c]' }
const CLOSE: Record<ToggleFormat, string> = { bold: '[/b]', italic: '[/i]', underline: '[/u]', strikethrough: '[/s]', inlineCode: '[/c]' }

/** El kind del nodo de cada formato: el tag y el kind no siempre se llaman igual. */
const KIND: Record<ToggleFormat, string> = {
  bold: 'bold',
  italic: 'italic',
  underline: 'underline',
  strikethrough: 'strikethrough',
  inlineCode: 'inline_code',
}

/** The inverse map, for reading a node's kind back into a toolbar format. */
const FORMAT_OF_KIND: Readonly<Record<string, ToggleFormat>> = Object.fromEntries(
  (Object.entries(KIND) as [ToggleFormat, string][]).map(([format, kind]) => [kind, format]),
)

/** The toolbar's order, so the active set never depends on the walk. */
const FORMATS: readonly ToggleFormat[] = ['bold', 'italic', 'underline', 'strikethrough', 'inlineCode']

const FORMAT_BIT_BOLD = 1 << 0
const FORMAT_BIT_ITALIC = 1 << 1
const FORMAT_BIT_UNDERLINE = 1 << 2
const FORMAT_BIT_STRIKETHROUGH = 1 << 3
const FORMAT_BIT_INLINE_CODE = 1 << 4
const ALL_FORMATS_MASK =
  FORMAT_BIT_BOLD |
  FORMAT_BIT_ITALIC |
  FORMAT_BIT_UNDERLINE |
  FORMAT_BIT_STRIKETHROUGH |
  FORMAT_BIT_INLINE_CODE

function formatBitOfKind(kind: string): number {
  switch (kind) {
    case 'bold': return FORMAT_BIT_BOLD
    case 'italic': return FORMAT_BIT_ITALIC
    case 'underline': return FORMAT_BIT_UNDERLINE
    case 'strikethrough': return FORMAT_BIT_STRIKETHROUGH
    case 'inline_code': return FORMAT_BIT_INLINE_CODE
    default: return 0
  }
}

/**
 * The formats that already cover `[start, end]`, for marking the toolbar's
 * buttons. Only a tag that fully contains the range counts: a selection that
 * crosses out of `[b]` is not bold — that is the same rule the toggle uses to
 * decide between ON and OFF, so the button never lies about what a click does.
 *
 * Single-pass bitmask walk with binary child jumps and early exit:
 * - Exits immediately the moment `remainingMask` drops to 0 (typically on the
 *   first plain text leaf — O(log N) even on a 5M-char select-all).
 * - Skips entire subtrees whose inherited format mask already satisfies every
 *   remaining candidate bit once at least one run has been observed.
 */
export function inlineFormatsAt(root: VNextVisualNode | null, start: number, end = start): ToggleFormat[] {
  if (!root) return []
  const from = Math.min(start, end)
  const to = Math.max(start, end)
  if (to <= from) return []

  let remainingMask = ALL_FORMATS_MASK
  let hasRun = false

  const visit = (node: VNextVisualNode, inheritedMask: number): void => {
    if (remainingMask === 0) return
    const r = node.range
    if (r.end <= from || r.start >= to) return

    const kind = node.kind
    const nextMask = inheritedMask | formatBitOfKind(kind)
    if (hasRun && (remainingMask & ~nextMask) === 0) return

    if (kind === 'text') {
      const s = from > r.start ? from : r.start
      const e = to < r.end ? to : r.end
      if (e > s) {
        hasRun = true
        remainingMask &= nextMask
      }
      return
    }
    if (isLineBreak(kind)) return

    const children = node.children
    if (children.length === 0) return

    if (!hasRun && kind !== 'document' && !isBlockKind(kind as NodeKind) && r.start >= from && r.end <= to) {
      hasRun = true
      if ((remainingMask & ~nextMask) === 0) return
    }

    for (let i = 0; i < children.length && remainingMask !== 0; i++) {
      const child = children[i]
      if (child.range.end <= from) continue
      if (child.range.start >= to) break
      visit(child, nextMask)
    }
  }

  visit(root, 0)

  if (!hasRun || remainingMask === 0) return []

  const result: ToggleFormat[] = []
  if (remainingMask & FORMAT_BIT_BOLD) result.push('bold')
  if (remainingMask & FORMAT_BIT_ITALIC) result.push('italic')
  if (remainingMask & FORMAT_BIT_UNDERLINE) result.push('underline')
  if (remainingMask & FORMAT_BIT_STRIKETHROUGH) result.push('strikethrough')
  if (remainingMask & FORMAT_BIT_INLINE_CODE) result.push('inlineCode')
  return result
}

/**
 * The `kind` tag that gives `[start, end)` its format, as the range of its
 * CONTENT — the whole inside of the tag, even beyond the range.
 *
 * The preview's node menu asks this before turning a format OFF: a line inside
 * a `[b]` that wraps several lines IS bold, and un-toggling it must remove
 * that tag, not split it and leave a relocated `[b]` around what it still
 * covers. Selecting the whole tag in the editor produces the same edit.
 *
 * Null when no enclosing tag of `kind` covers the range: the coverage then
 * comes from wrappers inside it, which `toggleInlineFormat` already strips.
 */
export function inlineFormatHostAt(
  root: VNextVisualNode | null,
  start: number,
  end = start,
  format: ToggleFormat,
): SourceSelection | null {
  if (!root) return null
  const from = Math.min(start, end)
  const to = Math.max(start, end)
  if (to <= from) return null
  const kind = KIND[format]
  for (let node: VNextVisualNode | null = root.findNodeAtOffset(from); node && node.parent; node = node.parent) {
    if (node.kind === kind && node.innerStart <= from && to <= node.innerEnd) {
      return { start: node.innerStart, end: node.innerEnd }
    }
  }
  return null
}

/** Children that separate runs without being containers to descend into. */
function isLineBreak(kind: string): boolean {
  return kind === 'spacing' || kind === 'empty_line' || kind === 'box_tail'
}

/** A stretch of inline content under one parent; `[start, end)` in the source. */
interface Run {
  parent: VNextVisualNode
  start: number
  end: number
  /** Inline elements lying wholly inside the run (not text leaves). */
  whole: VNextVisualNode[]
}

/**
 * The runs `[start, end)` covers.
 *
 * A child that lies wholly inside the range joins the run as a unit — text,
 * or an inline element with everything in it. One that is cut by an end of
 * the range, a line break or a block ends the run; the cut one is descended
 * into, so its part of the selection forms runs of its own, one level down.
 */
function runsIn(node: VNextVisualNode, start: number, end: number, out: Run[]): void {
  let run: Run | null = null
  const close = () => {
    if (run && run.end > run.start) out.push(run)
    run = null
  }
  for (const child of node.children) {
    const r = child.range
    if (r.end <= start || r.start >= end) {
      close()
      continue
    }
    const kind = child.kind
    if (kind === 'text') {
      const s = Math.max(start, r.start)
      const e = Math.min(end, r.end)
      if (run) run.end = e
      else run = { parent: node, start: s, end: e, whole: [] }
      if (e < r.end) close()
      continue
    }
    if (isLineBreak(kind)) {
      close()
      continue
    }
    const inline = !isBlockKind(kind as NodeKind)
    if (inline && r.start >= start && r.end <= end && child.children.length > 0) {
      if (run) run.end = r.end
      else run = { parent: node, start: r.start, end: r.end, whole: [] }
      run.whole.push(child)
      continue
    }
    close()
    runsIn(child, start, end, out)
  }
  close()
}

/** `node` and its ancestors, nearest first, stopping before the root. */
function nearest(node: VNextVisualNode, kind: string): VNextVisualNode | null {
  for (let n: VNextVisualNode | null = node; n && n.parent; n = n.parent) {
    if (n.kind === kind) return n
  }
  return null
}

/** Every node of `kind` in `node`'s subtree, `node` included. */
function allOfKind(node: VNextVisualNode, kind: string, out: VNextVisualNode[]): void {
  if (node.kind === kind) out.push(node)
  for (const child of node.children) allOfKind(child, kind, out)
}

/** Whether every character of the run's text sits inside a `kind` node. */
function textCovered(run: Run, kind: string): boolean {
  let covered = true
  const visit = (node: VNextVisualNode, inside: boolean): void => {
    if (!covered || node.range.end <= run.start || node.range.start >= run.end) return
    const next = inside || node.kind === kind
    if (node.kind === 'text') {
      const s = Math.max(node.range.start, run.start)
      const e = Math.min(node.range.end, run.end)
      if (e > s && !next) covered = false
      return
    }
    if (isLineBreak(node.kind)) return
    for (const child of node.children) visit(child, next)
  }
  visit(run.parent, false)
  return covered
}

/** Whether all the text a run holds is already formatted with `kind`. */
function covered(run: Run, kind: string): boolean {
  if (nearest(run.parent, kind)) return true
  // No enclosing tag: the text must still all be inside one, as happens when
  // the run is a whole `[b]x[/b]` hugged from outside, or a [color] that
  // contains nothing but [i].
  return textCovered(run, kind)
}

/**
 * The word a caret is INSIDE, or null.
 *
 * Only strictly inside: at the edge of a word ("hola|") the user is typing,
 * and Bold there means "what I type next", which is the caller's to handle —
 * turning the word behind the caret bold would surprise them.
 */
function wordAt(root: VNextVisualNode, source: string, offset: number): SourceSelection | null {
  const isWord = (ch: string) => /[\p{L}\p{N}_'’-]/u.test(ch)
  const leaf = root.findNodeAtOffset(offset)
  const prev = offset > 0 ? root.findNodeAtOffset(offset - 1) : null
  const host = leaf?.kind === 'text' ? leaf : prev?.kind === 'text' ? prev : null
  if (!host) return null
  const { start: lo, end: hi } = host.range
  let s = offset
  let e = offset
  while (s > lo && isWord(source[s - 1])) s--
  while (e < hi && isWord(source[e])) e++
  return s < offset && offset < e ? { start: s, end: e } : null
}

/** Sorts and fuses changes that touch, so the list is safe to apply in order. */
function normalise(changes: TextChange[]): TextChange[] {
  const sorted = [...changes].sort((a, b) => a.start - b.start || a.end - b.end)
  const out: TextChange[] = []
  for (const c of sorted) {
    const last = out[out.length - 1]
    if (last && c.start <= last.end) {
      // Insertions at one point keep the order they were produced in.
      last.text += c.text
      last.end = Math.max(last.end, c.end)
    } else {
      out.push({ ...c })
    }
  }
  return out
}

/** Removes the tags of `node`, keeping its content. */
function strip(node: VNextVisualNode, out: TextChange[]): void {
  out.push({ start: node.range.start, end: node.innerStart, text: '' })
  out.push({ start: node.innerEnd, end: node.range.end, text: '' })
}

/** Wraps every run of `[start, end)` inside `scope` in `open`…`close`. */
function wrapRuns(scope: VNextVisualNode, start: number, end: number, open: string, close: string, out: TextChange[]): void {
  if (end <= start) return
  const runs: Run[] = []
  runsIn(scope, start, end, runs)
  for (const run of runs) {
    out.push({ start: run.start, end: run.start, text: open })
    out.push({ start: run.end, end: run.end, text: close })
  }
}

/**
 * Where the formatted text lands. The changes are simultaneous (all in the
 * original coordinates); taken last to first they are a valid SEQUENCE, which
 * is what `transformRange` maps through — its start sticks right and its end
 * left, so the tags inserted at the edges stay outside the selection.
 */
function selectionOf(requested: SourceSelection, runs: Run[], changes: TextChange[]): SourceSelection {
  const start = runs.length ? runs[0].start : requested.start
  const end = runs.length ? runs[runs.length - 1].end : requested.end
  return transformRange({ start, end }, [...changes].reverse())
}

/**
 * Bold, italic, underline, strikethrough or inline code ON the selection, or
 * OFF it when every character in it already has that format.
 *
 * A collapsed selection applies to the word the caret is inside, as document
 * editors do; anywhere else it answers null and the caller decides.
 */
export function toggleInlineFormat(
  root: VNextVisualNode,
  source: string,
  selection: SourceSelection,
  format: ToggleFormat,
): FormatEdit | null {
  const range = selection.start === selection.end ? wordAt(root, source, selection.start) : selection
  if (!range) return null

  const runs: Run[] = []
  runsIn(root, Math.min(range.start, range.end), Math.max(range.start, range.end), runs)
  if (runs.length === 0) return null

  const changes: TextChange[] = []
  const allCovered = runs.every(run => covered(run, KIND[format]))

  if (!allCovered) {
    for (const run of runs) {
      if (covered(run, KIND[format])) continue
      // Same-format elements inside the run would nest in the new wrapper.
      for (const w of run.whole) {
        const inner: VNextVisualNode[] = []
        allOfKind(w, KIND[format], inner)
        for (const n of inner) strip(n, changes)
      }
      changes.push({ start: run.start, end: run.start, text: OPEN[format] })
      changes.push({ start: run.end, end: run.end, text: CLOSE[format] })
    }
    const normal = normalise(changes)
    return { changes: normal, selection: selectionOf(range, runs, normal), action: 'wrap' }
  }

  // OFF: strip each enclosing tag once, and wrap back what the selection leaves
  // formatted inside it, spelled as the author spelled that tag.
  const enclosing = new Map<VNextVisualNode, Run[]>()
  for (const run of runs) {
    const host = nearest(run.parent, KIND[format])
    if (host) {
      const list = enclosing.get(host)
      if (list) list.push(run)
      else enclosing.set(host, [run])
    }
    for (const w of run.whole) {        const inner: VNextVisualNode[] = []
        allOfKind(w, KIND[format], inner)
        for (const n of inner) strip(n, changes)
    }
  }
  for (const [host, inside] of enclosing) {
    const open = source.slice(host.range.start, host.innerStart)
    const close = source.slice(host.innerEnd, host.range.end)
    strip(host, changes)
    let pos = host.innerStart
    for (const run of inside) {
      wrapRuns(host, pos, run.start, open, close, changes)
      pos = run.end
    }
    wrapRuns(host, pos, host.innerEnd, open, close, changes)
  }
  const normal = normalise(changes)
  return { changes: normal, selection: selectionOf(range, runs, normal), action: 'unwrap' }
}

/**
 * Wraps the selection in a bare inline tag, run by run.
 *
 * Unlike `toggleInlineFormat`, this always wraps: the caller asked for the
 * tag, not for its absence. Use it for inline tags with no toggle of their
 * own (`[font=…]`, `[size=…]`, a custom one); block tags are refused because a
 * wrapper around three paragraphs is not the same edit as three wrapped
 * runs, and the caller should insert the block already written.
 *
 * A collapsed selection applies to the word the caret is inside, as
 * `toggleInlineFormat` does. `attrs` is the raw value of a parameterised tag
 * (`size`, `font`, `color`): `wrapInTag(…, 'size', '150')` opens `[size=150]`.
 */
export function wrapInTag(
  root: VNextVisualNode,
  source: string,
  selection: SourceSelection,
  tag: string,
  attrs?: string,
): FormatEdit | null {
  if (!/^[a-z][a-z0-9]*$/i.test(tag)) return null
  if (isBlockKind(tagToNodeKind(tag))) return null
  if (attrs !== undefined && /[\]\n\r]/.test(attrs)) return null
  const range = selection.start === selection.end ? wordAt(root, source, selection.start) : selection
  if (!range) return null
  const start = Math.min(range.start, range.end)
  const end = Math.max(range.start, range.end)
  if (end <= start) return null

  const runs: Run[] = []
  runsIn(root, start, end, runs)
  if (runs.length === 0) return null

  const open = attrs === undefined || attrs === '' ? `[${tag}]` : `[${tag}=${attrs}]`
  const changes: TextChange[] = []
  wrapRuns(root, start, end, open, `[/${tag}]`, changes)
  const normal = normalise(changes)
  return { changes: normal, selection: selectionOf({ start, end }, runs, normal), action: 'wrap' }
}

/**
 * Color on the selection.
 *
 * A selection that is exactly the content of a `[color]` recolors that tag
 * in place — its value and nothing else, so `[COLOR="#abc"]` keeps its
 * casing and quotes. Anything else is wrapped, run by run, and any `[color]`
 * lying wholly inside the selection is dropped: the author asked for all of
 * it in the new color, and a nested tag would win over the new one.
 */
export function applyColor(
  root: VNextVisualNode,
  source: string,
  selection: SourceSelection,
  color: string,
): FormatEdit | null {
  const range = selection.start === selection.end ? wordAt(root, source, selection.start) : selection
  if (!range) return null

  const runs: Run[] = []
  runsIn(root, Math.min(range.start, range.end), Math.max(range.start, range.end), runs)
  if (runs.length === 0) return null

  const changes: TextChange[] = []
  let recolored = 0
  for (const run of runs) {
    const host = nearest(run.parent, 'color')
    const exact =
      host && host.innerStart === run.start && host.innerEnd === run.end
        ? host
        : run.whole.length === 1 && run.whole[0].kind === 'color' && run.whole[0].range.start === run.start && run.whole[0].range.end === run.end
          ? run.whole[0]
          : null
    if (exact) {
      const open = source.slice(exact.range.start, exact.innerStart)
      const m = /^(\[color=)("?)[^\]"]*("?)\]$/i.exec(open)
      changes.push({
        start: exact.range.start,
        end: exact.innerStart,
        text: m ? `${m[1]}${m[2]}${color}${m[3]}]` : `[color=${color}]`,
      })
      recolored++
      continue
    }
    for (const w of run.whole) {
      const inner: VNextVisualNode[] = []
      allOfKind(w, 'color', inner)
      for (const n of inner) strip(n, changes)
    }
    changes.push({ start: run.start, end: run.start, text: `[color=${color}]` })
    changes.push({ start: run.end, end: run.end, text: '[/color]' })
  }
  const normal = normalise(changes)
  return {
    changes: normal,
    selection: selectionOf(range, runs, normal),
    action: recolored === runs.length ? 'recolor' : 'wrap',
  }
}
