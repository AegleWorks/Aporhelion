/**
 * Quasar vNext — Cursor-Native Surgical DOM -> VNextEditPlan Reconciler
 *
 * Replaces legacy `Reconciler/SurgicalReconciler.ts` directly over
 * `VNextDocumentRevision`, `VNextNodeView`, `VNextRenderer`, and `VNextEditPlan`
 * with ZERO `RedNode` / `HTMLRenderer` / `BBCodeExporter` / `HTMLDocumentModel`.
 *
 * Four explicit reconciliation routes:
 *  - `'unchanged'`: DOM matches painted revision (ignoring `<details open>` & ZWSP).
 *  - `'surgical'`: only changed text leaves (including per-letter effect runs),
 *    filled blank/revealed lines, and deleted top-level blocks — every byte of
 *    surrounding author markup stays untouched.
 *  - `'element'`: at least one dirty block had structural HTML edits and was
 *    re-serialized in isolation while untouched blocks stayed byte-identical.
 *  - `'full'`: no baseline, duplicate occurrence IDs, or unpaired top-level DOM.
 */

import type { OccurrenceId, Utf16Edit } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import type { SourceReader } from '../Source/EditedText'
import { walkPreorder } from './SyntaxCursor'
import {
  findVNextNodeView,
  getVNextRootView,
  type VNextNodeView,
} from './VNextCommands'
import {
  applyUtf16EditsToString,
  changedUtf16Region,
  createEditPlan,
  type VNextEditPlan,
} from './VNextEditPlan'
import {
  readElementOccurrenceId,
  VNEXT_REVEALED_LINE_ATTR,
} from './VNextCanvasPositions'
import { renderVNextCanvasBlock, type VNextRenderOptions } from './VNextRenderer'

// ─── Public Types ────────────────────────────────────────────────────────────

export type VNextReconcileRoute = 'unchanged' | 'surgical' | 'element' | 'full'
export type VNextReconcileFullReason = 'no-baseline' | 'duplicate-ids' | 'unpaired-top-level'

export interface VNextReconcileCounts {
  readonly textLeaves: number
  readonly lineRuns: number
  readonly filledLines: number
  readonly reserialized: number
  readonly deletions: number
}

export interface VNextReconcileResult {
  readonly plan: VNextEditPlan
  readonly edits: readonly Utf16Edit[]
  readonly hasChanges: boolean
  readonly resultingSource: string
  readonly route: VNextReconcileRoute
  readonly fullReason?: VNextReconcileFullReason
  readonly counts: VNextReconcileCounts
}

export interface VNextReconcileOptions {
  /** Dirty top-level child nodes recorded by MutationObserver; omitted = inspect all. */
  readonly dirty?: readonly Node[]
  readonly renderOptions?: VNextRenderOptions
}

const ZWSP_RE = /\u200B/g
const OPEN_DETAILS_RE = /(<details\b[^>]*?) open=""/g
const OPEN_SPOILERBOX_RE = /\s*\bjs-spoilerbox--open\b/g

// ─── Minimal UTF-16 Text Delta ───────────────────────────────────────────────

export function computeUtf16Delta(original: SourceReader, updated: SourceReader): Utf16Edit[] {
  const region = changedUtf16Region(original, updated)
  if (!region) return []
  const { oldStart: start, oldEnd: end, newEnd } = region
  return [{ start, end, insertedText: updated.slice(start, newEnd) }]
}

// ─── Pure DOM -> BBCode Fragment Serializer (Zero Legacy HTMLDocumentModel) ─

function rgbToHex(color: string): string {
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color.trim())
  if (!m) return color.trim()
  const hex = (v: string) => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, '0')
  return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`
}

function serializeChildNodes(parent: Node): string {
  let out = ''
  for (const child of Array.from(parent.childNodes)) {
    out += serializeDomNode(child)
  }
  return out
}

function serializeDomNode(node: Node): string {
  if (node.nodeType === 3) {
    return (node.nodeValue ?? '').replace(ZWSP_RE, '')
  }
  if (node.nodeType !== 1) return ''

  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()

  if (el.hasAttribute('data-vnext-block')) {
    return serializeChildNodes(el)
  }
  if (tag === 'br') return '\n'
  if (tag === 'hr') return '[hr]'
  if (tag === 'img') {
    const src = el.getAttribute('src') ?? ''
    return src ? `[img]${src}[/img]` : ''
  }

  const inner = serializeChildNodes(el)

  switch (tag) {
    case 'b':
    case 'strong':
      return `[b]${inner}[/b]`
    case 'i':
    case 'em':
      return `[i]${inner}[/i]`
    case 'u':
      return `[u]${inner}[/u]`
    case 's':
    case 'del':
    case 'strike':
      return `[s]${inner}[/s]`
    case 'code':
      return el.parentElement?.tagName.toLowerCase() === 'pre' ? inner : `[c]${inner}[/c]`
    case 'pre':
      return `[code]${inner}[/code]`
    case 'blockquote':
      return `[quote]${inner}[/quote]`
    case 'center':
      return `[centre]${inner}[/centre]`
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return `[heading]${inner}[/heading]`
    case 'a': {
      const href = el.getAttribute('href') ?? ''
      if (!href) return inner
      return href === inner ? `[url]${href}[/url]` : `[url=${href}]${inner}[/url]`
    }
    case 'ul':
    case 'ol':
      return `[list]\n${inner}[/list]`
    case 'li':
      return `[*]${inner}\n`
    case 'details': {
      const summary = el.querySelector(':scope > summary')
      const title = summary ? (summary.textContent ?? '').replace(ZWSP_RE, '').trim() : ''
      let body = ''
      for (const c of Array.from(el.childNodes)) {
        if (c === summary) continue
        body += serializeDomNode(c)
      }
      return title ? `[box=${title}]${body}[/box]` : `[box]${body}[/box]`
    }
    case 'span': {
      let wrapped = inner
      const color = el.style?.color
      if (color) wrapped = `[color=${rgbToHex(color)}]${wrapped}[/color]`
      const fontSize = el.style?.fontSize
      if (fontSize && fontSize.endsWith('%')) {
        const pct = fontSize.slice(0, -1).trim()
        if (pct) wrapped = `[size=${pct}]${wrapped}[/size]`
      }
      if (el.classList.contains('bb-spoiler') || el.classList.contains('bbcode-spoiler') || el.classList.contains('spoiler')) {
        wrapped = `[spoiler]${wrapped}[/spoiler]`
      }
      return wrapped
    }
    case 'p':
    case 'div': {
      if (el.classList.contains('bb-empty-line')) return '\n'
      if (el.classList.contains('js-spoilerbox')) {
        const titleEl =
          el.querySelector(':scope > .js-spoilerbox__link > .bbcode-spoilerbox__link-text') ??
          el.querySelector(':scope > .js-spoilerbox__link')
        const bodyEl = el.querySelector(':scope > .bbcode-spoilerbox__body')
        const title = titleEl ? (titleEl.textContent ?? '').replace(ZWSP_RE, '').trim() : ''
        const body = bodyEl ? serializeChildNodes(bodyEl) : ''
        return title ? `[box=${title}]${body}[/box]` : `[box]${body}[/box]`
      }
      if (el.classList.contains('bb-notice') || el.classList.contains('well') || el.classList.contains('notice')) {
        return `[notice]${inner}[/notice]`
      }
      if (el.classList.contains('bbcode__align-centre')) return `[centre]${inner}[/centre]`
      if (el.classList.contains('bbcode__align-right')) return `[right]${inner}[/right]`
      if (el.classList.contains('bbcode__align-left')) return `[left]${inner}[/left]`
      const align = el.style?.textAlign
      if (align === 'center') return `[centre]${inner}[/centre]`
      if (align === 'right') return `[right]${inner}[/right]`
      if (align === 'left') return `[left]${inner}[/left]`
      return inner
    }
    default:
      return inner
  }
}

/** Converts a live DOM element or container back into canonical BBCode without legacy models. */
export function serializeDomToBBCode(root: Node): string {
  if (root.nodeType === 1 && !(root as Element).hasAttribute('data-vnext-block')) {
    const el = root as HTMLElement
    // Container root: join top-level block children preserving newlines
    if (el.children.length > 0 && Array.from(el.children).some((c) => c.hasAttribute('data-vnext-block'))) {
      return Array.from(el.childNodes).map(serializeDomNode).join('')
    }
  }
  return serializeChildNodes(root)
}

// ─── DOM Helpers ─────────────────────────────────────────────────────────────

function normalizedOuterHtml(el: Element): string {
  return el.outerHTML.replace(ZWSP_RE, '').replace(OPEN_DETAILS_RE, '$1').replace(OPEN_SPOILERBOX_RE, '')
}

function normalizedInnerHtml(el: Element): string {
  return el.innerHTML.replace(ZWSP_RE, '').replace(OPEN_DETAILS_RE, '$1').replace(OPEN_SPOILERBOX_RE, '')
}

function collectDomTextStrings(root: Node): string[] {
  const out: string[] = []
  const walk = (n: Node) => {
    for (const child of Array.from(n.childNodes)) {
      if (child.nodeType === 3) out.push((child.nodeValue ?? '').replace(ZWSP_RE, ''))
      else if (child.nodeType === 1) walk(child)
    }
  }
  walk(root)
  return out
}

function collectNodeTextLeaves(rev: VNextDocumentRevision, node: VNextNodeView): { node: VNextNodeView; text: string }[] {
  const out: { node: VNextNodeView; text: string }[] = []
  const walk = (n: VNextNodeView) => {
    if (n.kindName === 'text') {
      out.push({ node: n, text: rev.source.slice(n.utf16Start, n.utf16End) })
      return
    }
    for (const c of n.children()) walk(c)
  }
  walk(node)
  return out
}

function unwrapBlockDom(el: HTMLElement): HTMLElement {
  if (el.hasAttribute('data-vnext-block') && el.children.length === 1) {
    return el.firstElementChild as HTMLElement
  }
  return el
}

function diffVNextTextLeaves(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
  baselineHtml: string,
  el: HTMLElement,
  counts: { textLeaves: number },
): Utf16Edit[] | null {
  const probe = el.ownerDocument.createElement('div')
  probe.innerHTML = baselineHtml

  const before = collectDomTextStrings(probe)
  const after = collectDomTextStrings(el)
  const leaves = collectNodeTextLeaves(rev, node)

  if (before.length !== after.length) {
    return splitVNextLeafEdit(leaves, before, probe, el, counts)
  }

  // Pair DOM text nodes to AST text leaves in document order, tolerating
  // unchanged renderer-synthesized labels (e.g. <summary>Box Title</summary>).
  const domIndexToLeaf = new Map<number, { node: VNextNodeView; text: string }>()
  let leafIdx = 0
  for (let i = 0; i < before.length && leafIdx < leaves.length; i++) {
    if (before[i] === leaves[leafIdx].text) {
      domIndexToLeaf.set(i, leaves[leafIdx])
      leafIdx++
    }
  }

  if (leafIdx !== leaves.length) {
    return splitVNextLeafEdit(leaves, before, probe, el, counts)
  }

  const edits: Utf16Edit[] = []
  for (let i = 0; i < before.length; i++) {
    if (before[i] === after[i]) continue
    const leaf = domIndexToLeaf.get(i)
    // A changed DOM text node that did not map to a real AST leaf (e.g. a box title
    // edited directly inside <summary>) must fall back to element re-serialization.
    if (!leaf) return null
    counts.textLeaves++
    const delta = computeUtf16Delta(before[i], after[i])
    for (const d of delta) {
      edits.push({
        start: leaf.node.utf16Start + d.start,
        end: leaf.node.utf16Start + d.end,
        insertedText: d.insertedText,
      })
    }
  }
  return edits
}

/**
 * Handles a single text leaf split across multiple DOM text nodes by per-letter
 * effects (e.g. `[gradient]` / `[rainbow]`), keeping the effect tag intact.
 */
function splitVNextLeafEdit(
  leaves: readonly { node: VNextNodeView; text: string }[],
  before: readonly string[],
  probe: HTMLElement,
  el: HTMLElement,
  counts: { textLeaves: number },
): Utf16Edit[] | null {
  if (leaves.length !== 1 || before.length < 2) return null
  const leaf = leaves[0]
  if (before.join('') !== leaf.text) return null

  const rendered = probe.firstElementChild
  if (!rendered) return null
  const allowedTags = new Set(Array.from(rendered.querySelectorAll('*'), (e) => e.tagName))
  allowedTags.add(rendered.tagName)
  const innerEl = unwrapBlockDom(el)
  for (const childEl of Array.from(innerEl.querySelectorAll('*'))) {
    if (!allowedTags.has(childEl.tagName)) return null
  }

  const afterText = collectDomTextStrings(innerEl).join('')
  if (afterText === leaf.text) return []
  counts.textLeaves++
  return computeUtf16Delta(leaf.text, afterText).map((d) => ({
    start: leaf.node.utf16Start + d.start,
    end: leaf.node.utf16Start + d.end,
    insertedText: d.insertedText,
  }))
}

/** O(1) structural DOM emptiness check — avoids serializing the entire container via `innerHTML`. */
function isContainerEmptyDom(container: HTMLElement): boolean {
  let soleElement: Element | null = null
  for (let child = container.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      const text = (child.nodeValue ?? '').replace(ZWSP_RE, '')
      if (text.trim() !== '') return false
      continue
    }
    if (child.nodeType === 1) {
      if (soleElement !== null) return false
      soleElement = child as Element
      continue
    }
    return false
  }
  if (soleElement === null) return true
  if (soleElement.tagName === 'BR' && soleElement.attributes.length === 0) return true
  if (soleElement.tagName === 'P' && soleElement.attributes.length === 0) {
    let innerSole: Element | null = null
    for (let c = soleElement.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        if ((c.nodeValue ?? '').replace(ZWSP_RE, '').trim() !== '') return false
        continue
      }
      if (c.nodeType === 1) {
        if (innerSole !== null) return false
        innerSole = c as Element
        continue
      }
      return false
    }
    return innerSole !== null && innerSole.tagName === 'BR' && innerSole.attributes.length === 0
  }
  return false
}

// ─── Main Cursor-Native Reconciler ───────────────────────────────────────────

/**
 * Reconciles live DOM edits inside `container` back into a conflict-free
 * `VNextEditPlan` against `rev`.
 */
export function reconcileVNextDomToEditPlan(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  options: VNextReconcileOptions = {},
): VNextReconcileResult {
  let cachedSource: string | null = typeof rev.source.reader === 'string' ? rev.source.reader : null
  const getFullSource = (): string => {
    if (cachedSource === null) cachedSource = rev.source.slice(0, rev.source.utf16Length)
    return cachedSource
  }
  const counts = { textLeaves: 0, lineRuns: 0, filledLines: 0, reserialized: 0, deletions: 0 }

  // Empty container -> delete all if source was non-empty (O(1) DOM check, zero innerHTML/innerText)
  if (isContainerEmptyDom(container)) {
    if (rev.source.utf16Length === 0) {
      const plan = createEditPlan(rev, [], { label: 'Reconcile canvas', origin: 'canvas' })
      return { plan, edits: [], hasChanges: false, resultingSource: '', route: 'unchanged', counts }
    }
    counts.deletions = 1
    const plan = createEditPlan(rev, [{ start: 0, end: rev.source.utf16Length, insertedText: '' }], {
      label: 'Clear canvas',
      origin: 'canvas',
    })
    return {
      plan,
      edits: plan.edits,
      hasChanges: true,
      resultingSource: '',
      route: 'surgical',
      counts,
    }
  }

  // Fast path: single-chain inline/effect wrapper document (e.g. `[b][gradient=...]hello[/gradient][/b]`)
  if (!options.dirty) {
    let innermostStart = 0
    let innermostEnd = rev.source.utf16Length
    let hasWrapper = false
    let nonTextSiblings = 0
    walkPreorder(rev.syntax, (n) => {
      if (n.kindName === 'document' || n.kindName === 'root' || n.kindName === 'paragraph') return
      if (n.kindName === 'text' || n.kindName === 'spacing' || n.kindName === 'empty_line') return
      if (n.utf16Start <= innermostStart && n.utf16End >= innermostEnd) {
        hasWrapper = true
        innermostStart = n.utf16Start + n.leading
        innermostEnd = n.utf16End - n.trailing
      } else {
        nonTextSiblings++
      }
    })

    if (hasWrapper && nonTextSiblings === 0 && innermostEnd >= innermostStart) {
      // Read `innerText` ONLY when this rare single-wrapper fast path actually matches.
      const visibleText = (container.innerText ?? container.textContent ?? '')
        .replace(ZWSP_RE, '')
        .replace(/\r\n/g, '\n')
        .replace(/\n$/, '')
      const prevInner = rev.source.slice(innermostStart, innermostEnd)
      if (prevInner === visibleText) {
        const plan = createEditPlan(rev, [], { label: 'Reconcile canvas', origin: 'canvas' })
        return { plan, edits: [], hasChanges: false, resultingSource: getFullSource(), route: 'unchanged', counts }
      }
      counts.textLeaves = 1
      const delta = computeUtf16Delta(prevInner, visibleText).map((d) => ({
        start: innermostStart + d.start,
        end: innermostStart + d.end,
        insertedText: d.insertedText,
      }))
      const plan = createEditPlan(rev, delta, { label: 'Reconcile canvas', origin: 'canvas' })
      return {
        plan,
        edits: plan.edits,
        hasChanges: plan.edits.length > 0,
        resultingSource: applyUtf16EditsToString(getFullSource(), plan.edits),
        route: plan.edits.length > 0 ? 'surgical' : 'unchanged',
        counts,
      }
    }
  }

  const fullFallback = (reason: VNextReconcileFullReason): VNextReconcileResult => {
    const source = getFullSource()
    const serialized = serializeDomToBBCode(container).replace(/\n$/, '')
    const delta = computeUtf16Delta(source, serialized)
    if (delta.length > 0) counts.reserialized++
    const plan = createEditPlan(rev, delta, { label: 'Reconcile canvas (full)', origin: 'canvas' })
    return {
      plan,
      edits: plan.edits,
      hasChanges: plan.edits.length > 0,
      resultingSource: applyUtf16EditsToString(source, plan.edits),
      route: plan.edits.length > 0 ? 'full' : 'unchanged',
      fullReason: plan.edits.length > 0 ? reason : undefined,
      counts,
    }
  }

  const domElements = container.children
  if (domElements.length === 0 || rev.syntax.root.body.nodeCount === 0) {
    return fullFallback('no-baseline')
  }

  const dirtySet = options.dirty ? new Set<Node>(options.dirty) : null
  const paired: { el: HTMLElement; node: VNextNodeView }[] = []
  const rawEdits: Utf16Edit[] = []

  if (dirtySet) {
    // O(D log N) dirty-scoped fast path: pair ONLY the mutated direct children without
    // materializing `rootView.children()` or walking clean blocks across the whole document.
    const seenDirtyOccIds = new Set<OccurrenceId>()
    for (const candidate of dirtySet) {
      if (candidate.nodeType !== 1) return fullFallback('unpaired-top-level')
      const el = candidate as HTMLElement
      if (el.parentElement !== container) continue
      const occId = readElementOccurrenceId(el)
      if (occId === null) return fullFallback('unpaired-top-level')
      if (seenDirtyOccIds.has(occId)) return fullFallback('duplicate-ids')
      seenDirtyOccIds.add(occId)
      const node = findVNextNodeView(rev.syntax, occId)
      if (!node) return fullFallback('unpaired-top-level')
      paired.push({ el, node })
    }
  } else {
    const rootView = getVNextRootView(rev.syntax)
    const expectedTopLevel = rootView.children()
    if (expectedTopLevel.length === 0) {
      return fullFallback('no-baseline')
    }
    const seenOccIds = new Set<OccurrenceId>()
    for (let i = 0; i < domElements.length; i++) {
      const el = domElements[i] as HTMLElement
      const occId = readElementOccurrenceId(el)
      if (occId === null) {
        return fullFallback('unpaired-top-level')
      }
      if (seenOccIds.has(occId)) {
        return fullFallback('duplicate-ids')
      }
      seenOccIds.add(occId)
      const node = findVNextNodeView(rev.syntax, occId)
      if (!node) {
        return fullFallback('unpaired-top-level')
      }
      paired.push({ el, node })
    }

    // 1. Deleted top-level blocks (present in expectedTopLevel, absent from DOM)
    for (const expected of expectedTopLevel) {
      if (expected.occurrenceId === rev.syntax.root.occurrenceId) continue
      if (!seenOccIds.has(expected.occurrenceId)) {
        counts.deletions++
        rawEdits.push({ start: expected.utf16Start, end: expected.utf16End, insertedText: '' })
      }
    }
  }

  let usedElementRoute = false

  // 2. Inspect dirty (or all) paired blocks
  for (const { el, node } of paired) {
    // Revealed swallowed newline edited by user
    const revealedSide = el.getAttribute(VNEXT_REVEALED_LINE_ATTR)
    if (revealedSide === 'start' || revealedSide === 'end') {
      const typed = serializeDomToBBCode(el).replace(/\n+$/, '')
      if (typed !== '') {
        counts.filledLines++
        const at = revealedSide === 'start' ? node.utf16Start : node.utf16End
        rawEdits.push({ start: at, end: at, insertedText: typed })
      }
      continue
    }

    // Empty line filled by user
    if (node.kindName === 'empty_line') {
      const typed = serializeDomToBBCode(el).replace(/\n+$/, '')
      if (typed !== '') {
        counts.filledLines++
        rawEdits.push({ start: node.utf16Start, end: node.utf16End, insertedText: `${typed}\n` })
      }
      continue
    }

    const baselineHtml = renderVNextCanvasBlock(rev, node.occurrenceId, options.renderOptions)
    const liveHtml = el.hasAttribute('data-vnext-block') ? normalizedInnerHtml(el) : normalizedOuterHtml(el)
    if (liveHtml === baselineHtml.replace(ZWSP_RE, '').replace(OPEN_DETAILS_RE, '$1')) {
      continue
    }

    // Try surgical text-leaf diff first
    const surgicalEdits = diffVNextTextLeaves(rev, node, baselineHtml, el, counts)
    if (surgicalEdits !== null) {
      rawEdits.push(...surgicalEdits)
      continue
    }

    // Fallback to element-level re-serialization for ONLY this dirty block
    const blockBbcode = serializeDomToBBCode(el).replace(/\n+$/, '')
    const origSlice = rev.source.slice(node.utf16Start, node.utf16End)
    if (blockBbcode !== origSlice) {
      usedElementRoute = true
      counts.reserialized++
      rawEdits.push({ start: node.utf16Start, end: node.utf16End, insertedText: blockBbcode })
    }
  }

  const plan = createEditPlan(rev, rawEdits, { label: 'Reconcile canvas', origin: 'canvas' })
  const route: VNextReconcileRoute =
    plan.edits.length === 0 ? 'unchanged' : usedElementRoute ? 'element' : 'surgical'

  return {
    plan,
    edits: plan.edits,
    hasChanges: plan.edits.length > 0,
    resultingSource: plan.edits.length === 0 ? getFullSource() : applyUtf16EditsToString(getFullSource(), plan.edits),
    route,
    counts,
  }
}
