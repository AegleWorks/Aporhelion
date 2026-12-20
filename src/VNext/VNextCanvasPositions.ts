/**
 * Quasar vNext — Cursor-Native Canvas Position Mapping (DOM <-> UTF-16 Source)
 *
 * Replaces legacy `Reconciler/CanvasPositions.ts` directly over
 * `VNextDocumentRevision`, `VNextNodeView`, and `data-occ-id` markers
 * (with zero `RedNode` / `GreenNode` dependency).
 *
 * Maps:
 *  - DOM `(node, offset)` -> exact or nearest UTF-16 source offset
 *  - UTF-16 source offset -> DOM `(node, offset)` (supporting per-letter effect
 *    runs, empty/revealed lines, `<br>` boundaries, and box title attributes)
 *  - Swallowed newline reveal (`revealVNextLine`)
 *  - Markup-stripped text coordinate round-trip (`textOffsetOfVNextSource` /
 *    `sourceOffsetOfVNextText`)
 */

import { SWALLOWED_NEWLINE_ATTR, TERMINAL_LINE_ATTR } from '../Visitors/domMarkers'
import type { OccurrenceId, Utf16Offset } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import { findAtOffset } from './SyntaxCursor'
import {
  findVNextNodeView,
  getVNextRootView,
  type VNextNodeView,
} from './VNextCommands'

/** Marks a swallowed newline line revealed for editing, and which side typing lands on. */
export const VNEXT_REVEALED_LINE_ATTR = 'data-bb-at'

const ZWSP_RE = /\u200B/g
const LOOKAHEAD = 4

export interface VNextDomPoint {
  readonly node: Node
  readonly offset: number
}

// ─── OccurrenceId DOM Attribute Helper ───────────────────────────────────────

/** Reads a numeric `OccurrenceId` from `data-occ-id`, `data-bb-leaf`, or `data-node-id` (`"42"` or `"occ-42"`). */
export function readElementOccurrenceId(el: Element | null): OccurrenceId | null {
  if (!el) return null
  for (const attr of ['data-occ-id', 'data-bb-leaf', 'data-node-id'] as const) {
    const raw = el.getAttribute(attr)
    if (raw === null) continue
    const numStr = raw.startsWith('occ-') ? raw.slice(4) : raw
    if (/^\d+$/.test(numStr)) {
      const n = Number(numStr)
      if (Number.isInteger(n) && n > 0) return n as OccurrenceId
    }
  }
  return null
}

function queryElementByOccId(container: HTMLElement, occId: OccurrenceId): Element | null {
  return (
    container.querySelector(`[data-bb-leaf="${occId}"]`) ??
    container.querySelector(`[data-occ-id="${occId}"]:not([data-vnext-block])`) ??
    container.querySelector(`[data-occ-id="${occId}"]`) ??
    container.querySelector(`[data-node-id="${occId}"]`) ??
    container.querySelector(`[data-node-id="occ-${occId}"]`)
  )
}

/** Container kinds whose inner syntax text leaves do not render as prose DOM Text nodes. */
const OPAQUE_DOM_KINDS = new Set([
  'image',
  'imagemap',
  'audio',
  'video',
  'youtube',
  'svg',
  'separator',
  'hr',
  'discarded_tag',
  'discarded_box_close',
  'error_close',
  'profilecard',
  'beatmap',
  'score',
  'progress',
])

// ─── Text Leaf & DOM Text Pairing ────────────────────────────────────────────

interface VNextLeafSpan {
  readonly node: VNextNodeView
  readonly text: string
}

function collectTextLeaves(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
  out: VNextLeafSpan[] = [],
): VNextLeafSpan[] {
  if (OPAQUE_DOM_KINDS.has(node.kindName)) return out
  if (node.kindName === 'text') {
    out.push({ node, text: rev.source.slice(node.utf16Start, node.utf16End) })
    return out
  }
  for (const child of node.children()) {
    collectTextLeaves(rev, child, out)
  }
  return out
}

function collectContentLeaves(
  node: VNextNodeView,
  out: VNextNodeView[] = [],
): VNextNodeView[] {
  if (node.kindName === 'text' || isBreakNode(node)) {
    out.push(node)
    return out
  }
  for (const child of node.children()) collectContentLeaves(child, out)
  return out
}

function isBreakNode(node: VNextNodeView | null): boolean {
  return node !== null && (node.kindName === 'spacing' || node.kindName === 'empty_line')
}

function domTextNodes(scope: Node): Text[] {
  const out: Text[] = []
  const doc = scope.ownerDocument ?? (scope as Document)
  const walker = doc.createTreeWalker(scope, 4 /* NodeFilter.SHOW_TEXT */)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text)
  return out
}

function visibleTextOf(t: Text): string {
  return (t.nodeValue ?? '').replace(ZWSP_RE, '')
}

function visibleBefore(value: string, offset: number): number {
  return value.slice(0, offset).replace(ZWSP_RE, '').length
}

function splitRun(texts: readonly Text[], startIdx: number, want: string): Text[] | null {
  const run: Text[] = []
  let have = 0
  for (let m = startIdx; m < texts.length && have < want.length; m++) {
    const v = visibleTextOf(texts[m])
    if (!want.startsWith(v, have)) return null
    run.push(texts[m])
    have += v.length
  }
  return have === want.length && run.length > 1 ? run : null
}

interface PairedPiece {
  readonly leaf: VNextLeafSpan
  readonly from: number
}

function pairDomTextsToLeaves(
  rev: VNextDocumentRevision,
  scopeEl: Node,
  scopeNode: VNextNodeView,
): Map<Text, PairedPiece> {
  const leaves = collectTextLeaves(rev, scopeNode)
  const texts = domTextNodes(scopeEl)
  const pairs = new Map<Text, PairedPiece>()
  let j = 0

  for (let i = 0; i < texts.length; i++) {
    const txt = visibleTextOf(texts[i])
    if (txt === '') continue
    for (let k = j; k < leaves.length && k <= j + LOOKAHEAD; k++) {
      if (leaves[k].text === txt) {
        pairs.set(texts[i], { leaf: leaves[k], from: 0 })
        j = k + 1
        break
      }
      const run = splitRun(texts, i, leaves[k].text)
      if (run) {
        let from = 0
        for (const t of run) {
          pairs.set(t, { leaf: leaves[k], from })
          from += visibleTextOf(t).length
        }
        i += run.length - 1
        j = k + 1
        break
      }
    }
  }
  return pairs
}

function scopeOfDomNode(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  from: Node,
): { readonly el: Node; readonly node: VNextNodeView } {
  let el: Element | null = from.nodeType === 1 ? (from as Element) : from.parentElement
  while (el && el !== container && container.contains(el)) {
    const occId = readElementOccurrenceId(el)
    if (occId !== null) {
      const node = findVNextNodeView(rev.syntax, occId)
      if (node) return { el, node }
    }
    el = el.parentElement
  }
  return { el: container, node: getVNextRootView(rev.syntax) }
}

function isRawTailBr(node: Node | null): boolean {
  return node?.nodeName === 'BR' && (node as Element).hasAttribute(TERMINAL_LINE_ATTR)
}

function structuralOffset(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  el: Element,
  offset: number,
): Utf16Offset | null {
  const tail = el.closest(`[${TERMINAL_LINE_ATTR}]`)
  const tailOcc = readElementOccurrenceId(tail)
  const tailNode = tailOcc !== null ? findVNextNodeView(rev.syntax, tailOcc) : null
  if (tail && tailNode && (tail.textContent ?? '').replace(ZWSP_RE, '') === '') {
    return el === tail && offset === 0 ? tailNode.utf16Start : tailNode.utf16End
  }

  const boundary = el.childNodes[offset]
  if (boundary && boundary.nodeType === 1) {
    if (isRawTailBr(boundary)) return scopeOfDomNode(rev, container, el).node.innerEnd
    const occ = readElementOccurrenceId(boundary as Element)
    const n = occ !== null ? findVNextNodeView(rev.syntax, occ) : null
    if (isBreakNode(n)) return n!.utf16Start
  }

  const passed = boundary ? null : el.childNodes[offset - 1]
  if (passed && passed.nodeType === 1) {
    const occ = readElementOccurrenceId(passed as Element)
    const n = occ !== null ? findVNextNodeView(rev.syntax, occ) : null
    if (isBreakNode(n)) return n!.utf16End
  }

  if ((el.textContent ?? '').replace(ZWSP_RE, '').trim() !== '') return null
  const { node: scope } = scopeOfDomNode(rev, container, el)
  if (scope.kindName === 'document' || scope.kindName === 'root') return null
  if (collectTextLeaves(rev, scope).length > 0) return null
  if (!isBreakNode(scope)) return scope.innerStart

  const side = el.closest(`[${VNEXT_REVEALED_LINE_ATTR}]`)?.getAttribute(VNEXT_REVEALED_LINE_ATTR)
  return side === 'end' ? scope.utf16End : scope.utf16Start
}

function locateDomPoint(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  node: Node,
  offset: number,
): { readonly offset: Utf16Offset; readonly exact: boolean } | null {
  if (node !== container && !container.contains(node)) return null

  if (node.nodeType === 1) {
    const structural = structuralOffset(rev, container, node as Element, offset)
    if (structural !== null) return { offset: structural, exact: true }
  }

  let textNode: Text | null = null
  let at = 0

  if (node.nodeType === 3) {
    textNode = node as Text
    at = offset
  } else {
    const all = domTextNodes(container)
    const boundary = node.childNodes[offset] ?? null
    if (boundary) {
      textNode =
        all.find((t) => boundary === t || boundary.contains(t) || (boundary.compareDocumentPosition(t) & 4) !== 0) ??
        null
      at = 0
    }
    if (!textNode) {
      const before = all.filter(
        (t) => (node.compareDocumentPosition(t) & 16) !== 0 || (node.compareDocumentPosition(t) & 2) !== 0,
      )
      textNode = before[before.length - 1] ?? null
      at = textNode?.nodeValue?.length ?? 0
    }
    if (!textNode) return { offset: 0, exact: true }
  }

  // Fast O(1) direct leaf hit when rendered with Folio `data-bb-leaf="<occId>"` spans.
  const directLeafEl = textNode.parentElement?.closest('[data-bb-leaf]')
  if (directLeafEl && container.contains(directLeafEl)) {
    const rawLeafId = directLeafEl.getAttribute('data-bb-leaf')
    if (rawLeafId && /^\d+$/.test(rawLeafId)) {
      const leafView = findVNextNodeView(rev.syntax, Number(rawLeafId) as OccurrenceId)
      if (leafView && leafView.kindName === 'text') {
        const leafTexts = domTextNodes(directLeafEl)
        let beforeChars = 0
        for (const t of leafTexts) {
          if (t === textNode) {
            beforeChars += visibleBefore(t.nodeValue ?? '', at)
            const width = leafView.utf16End - leafView.utf16Start
            return {
              offset: leafView.utf16Start + Math.min(width, beforeChars),
              exact: true,
            }
          }
          beforeChars += visibleTextOf(t).length
        }
      }
    }
  }

  const { el, node: scope } = scopeOfDomNode(rev, container, textNode)
  const pairs = pairDomTextsToLeaves(rev, el, scope)
  const piece = pairs.get(textNode)

  if (piece) {
    const { leaf, from } = piece
    const width = leaf.node.utf16End - leaf.node.utf16Start
    return {
      offset: leaf.node.utf16Start + Math.min(width, from + visibleBefore(textNode.nodeValue ?? '', at)),
      exact: true,
    }
  }

  // Attribute-rendered heading (e.g. [box=My Title])
  const value = visibleTextOf(textNode)
  if (scope.leading > 0 && value.trim() !== '') {
    const attr = scope.attrText(rev.source) ?? ''
    const inAttr = attr.indexOf(value)
    if (inAttr > 0) {
      return {
        offset: scope.innerStart - 1 - attr.length + inAttr + visibleBefore(textNode.nodeValue ?? '', at),
        exact: false,
      }
    }
  }

  // Fallback to nearest paired text node
  const texts = domTextNodes(el)
  const idx = texts.indexOf(textNode)
  for (let k = idx - 1; k >= 0; k--) {
    const l = pairs.get(texts[k])?.leaf
    if (l) return { offset: l.node.utf16End, exact: false }
  }
  for (let k = idx + 1; k < texts.length; k++) {
    const l = pairs.get(texts[k])?.leaf
    if (l) return { offset: l.node.utf16Start, exact: false }
  }
  return {
    offset: scope.kindName === 'document' || scope.kindName === 'root' ? 0 : scope.innerStart,
    exact: false,
  }
}

// ─── Public DOM -> Source Mapping ────────────────────────────────────────────

/** Maps a DOM point in a vNext-rendered canvas to a UTF-16 source offset, or null if outside. */
export function sourceOffsetOfDomPointVNext(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  node: Node,
  offset: number,
): Utf16Offset | null {
  return locateDomPoint(rev, container, node, offset)?.offset ?? null
}

/** Same as `sourceOffsetOfDomPointVNext`, returning null on non-exact renderer-synthesized text. */
export function exactSourceOffsetVNext(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  node: Node,
  offset: number,
): Utf16Offset | null {
  const hit = locateDomPoint(rev, container, node, offset)
  return hit?.exact ? hit.offset : null
}

// ─── Public Source -> DOM Mapping ────────────────────────────────────────────

function leafHoldingOffset(rev: VNextDocumentRevision, offset: Utf16Offset): VNextLeafSpan | null {
  const cur = findAtOffset(rev.syntax, offset)
  if (cur && cur.kindName === 'text' && cur.utf16Start <= offset && offset < cur.utf16End) {
    const view = findVNextNodeView(rev.syntax, cur.occurrenceId)
    if (view) return { node: view, text: rev.source.slice(view.utf16Start, view.utf16End) }
  }
  if (offset > 0) {
    const prev = findAtOffset(rev.syntax, offset - 1)
    if (prev && prev.kindName === 'text' && prev.utf16End === offset) {
      const view = findVNextNodeView(rev.syntax, prev.occurrenceId)
      if (view) return { node: view, text: rev.source.slice(view.utf16Start, view.utf16End) }
    }
  }
  return null
}

function pointInElement(el: Element, past = false): VNextDomPoint {
  const idx = () => Array.prototype.indexOf.call(el.parentNode!.childNodes, el)
  if (past && el.parentNode && (el.tagName === 'BR' || el.classList.contains('bb-empty-line'))) {
    return { node: el.parentNode, offset: idx() + 1 }
  }
  if (el.tagName === 'BR' && el.parentNode) {
    return { node: el.parentNode, offset: idx() }
  }
  return { node: el, offset: 0 }
}

function structuralDomPoint(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  offset: Utf16Offset,
): VNextDomPoint | null {
  const hereCur = findAtOffset(rev.syntax, offset)
  const beforeCur = offset > 0 ? findAtOffset(rev.syntax, offset - 1) : null
  const candidates = [hereCur, beforeCur]

  for (const cur of candidates) {
    if (!cur) continue
    if (cur.kindName !== 'spacing' && cur.kindName !== 'empty_line') continue
    if (cur === hereCur && cur.utf16Start !== offset) continue
    if (cur === beforeCur && cur.utf16End !== offset) continue

    const el = queryElementByOccId(container, cur.occurrenceId)
    if (!el) continue
    if (el.hasAttribute(TERMINAL_LINE_ATTR)) {
      return { node: el, offset: cur.utf16End === offset ? 1 : 0 }
    }
    const host = el.parentElement
    if (
      el.hasAttribute(SWALLOWED_NEWLINE_ATTR) &&
      host &&
      host !== container &&
      (host.textContent ?? '').replace(ZWSP_RE, '').trim() === ''
    ) {
      return { node: host, offset: Array.prototype.indexOf.call(host.childNodes, el) }
    }
    return pointInElement(el, cur.utf16End === offset)
  }

  if (hereCur) {
    const el = queryElementByOccId(container, hereCur.occurrenceId)
    if (el) return pointInElement(el)
  }
  return null
}

function nearestTextLeaf(rev: VNextDocumentRevision, offset: Utf16Offset): VNextLeafSpan | null {
  const root = getVNextRootView(rev.syntax)
  let endingHere: VNextLeafSpan | null = null
  let last: VNextLeafSpan | null = null
  for (const leaf of collectTextLeaves(rev, root)) {
    if (leaf.node.utf16Start <= offset && offset < leaf.node.utf16End) return leaf
    if (leaf.node.utf16End === offset) endingHere = leaf
    else if (leaf.node.utf16Start > offset) return endingHere ?? leaf
    last = leaf
  }
  return endingHere ?? last
}

/** Maps a UTF-16 source offset back to a DOM point inside a vNext-rendered canvas. */
export function domPointOfSourceOffsetVNext(
  rev: VNextDocumentRevision,
  container: HTMLElement,
  offset: Utf16Offset,
): VNextDomPoint | null {
  const clamped = Math.max(0, Math.min(rev.source.utf16Length, offset))
  const holding = leafHoldingOffset(rev, clamped)
  if (!holding) {
    const structural = structuralDomPoint(rev, container, clamped)
    if (structural) return structural
  }

  const leaf = holding ?? nearestTextLeaf(rev, clamped)
  if (!leaf) return null

  const mapWithinTextNode = (textNode: Text, within: number): VNextDomPoint => {
    if (within === visibleTextOf(textNode).length && isRawTailBr(textNode.nextSibling)) {
      return {
        node: textNode.parentNode!,
        offset: Array.prototype.indexOf.call(textNode.parentNode!.childNodes, textNode.nextSibling),
      }
    }
    const raw = textNode.nodeValue ?? ''
    let seen = 0
    let i = 0
    while (i < raw.length && seen < within) {
      if (raw[i] !== '\u200B') seen++
      i++
    }
    return { node: textNode, offset: i }
  }

  // Fast O(1) lookup for Folio-rendered `<span data-bb-leaf="<occId>">` leaves.
  const directEl = container.querySelector(`[data-bb-leaf="${leaf.node.occurrenceId}"]`)
  if (directEl) {
    const leafTexts = domTextNodes(directEl)
    const targetWithin = Math.max(0, Math.min(clamped, leaf.node.utf16End) - leaf.node.utf16Start)
    let consumed = 0
    for (const textNode of leafTexts) {
      const vLen = visibleTextOf(textNode).length
      if (targetWithin <= consumed + vLen) {
        return mapWithinTextNode(textNode, targetWithin - consumed)
      }
      consumed += vLen
    }
    if (leafTexts.length > 0) {
      const last = leafTexts[leafTexts.length - 1]
      return mapWithinTextNode(last, visibleTextOf(last).length)
    }
    return { node: directEl, offset: 0 }
  }

  const root = getVNextRootView(rev.syntax)
  for (const [textNode, { leaf: paired, from }] of pairDomTextsToLeaves(rev, container, root)) {
    if (paired.node.occurrenceId !== leaf.node.occurrenceId) continue
    const within = Math.max(0, Math.min(clamped, leaf.node.utf16End) - leaf.node.utf16Start) - from
    if (within > visibleTextOf(textNode).length) continue
    return mapWithinTextNode(textNode, within)
  }
  return null
}

// ─── Swallowed Newline Reveal ────────────────────────────────────────────────

function endsLineEl(node: Node | null): boolean {
  return (
    node !== null &&
    node.nodeType === 1 &&
    ((node as Element).tagName === 'BR' || (node as Element).classList.contains('bb-empty-line'))
  )
}

function makeRevealedEmptyLine(marker: Element, side: 'start' | 'end'): Element {
  const doc = marker.ownerDocument!
  const line = doc.createElement('div')
  line.className = 'bb-empty-line'
  const occAttr = marker.getAttribute('data-occ-id')
  if (occAttr) line.setAttribute('data-occ-id', occAttr)
  const nodeAttr = marker.getAttribute('data-node-id')
  if (nodeAttr) line.setAttribute('data-node-id', nodeAttr)
  line.setAttribute(VNEXT_REVEALED_LINE_ATTR, side)
  line.appendChild(doc.createElement('br'))
  return line
}

/** Turns a hidden swallowed-newline marker into an editable empty line holding the caret. */
export function revealVNextLine(
  rev: VNextDocumentRevision,
  point: VNextDomPoint,
  offset: Utf16Offset,
): VNextDomPoint | null {
  const marker = point.node
  if (marker.nodeType !== 1 || !(marker as Element).hasAttribute(SWALLOWED_NEWLINE_ATTR)) return null
  const occId = readElementOccurrenceId(marker as Element)
  if (occId === null) return null
  const node = findVNextNodeView(rev.syntax, occId)
  if (!node) return null

  const isMarker = (n: Node | null): n is Element =>
    n !== null && n.nodeType === 1 && (n as Element).hasAttribute(SWALLOWED_NEWLINE_ATTR)

  const run: Element[] = []
  for (let n = marker.previousSibling; isMarker(n); n = n.previousSibling) run.unshift(n)
  const beforeRun = run[0]?.previousSibling ?? null
  if (beforeRun && !endsLineEl(beforeRun)) run.shift()

  for (const hidden of run) {
    const hOcc = readElementOccurrenceId(hidden)
    if (hOcc !== null && findVNextNodeView(rev.syntax, hOcc)) {
      hidden.parentNode!.replaceChild(makeRevealedEmptyLine(hidden, 'start'), hidden)
    }
  }

  const side: 'start' | 'end' = offset === node.utf16Start ? 'start' : 'end'
  const line = makeRevealedEmptyLine(marker as Element, side)
  const prev = marker.previousSibling
  const emptyBefore = side === 'end' && (endsLineEl(prev) || isMarker(prev))
  if (emptyBefore) line.appendChild(marker.ownerDocument!.createElement('br'))
  marker.parentNode!.replaceChild(line, marker)
  return { node: line, offset: emptyBefore ? 1 : 0 }
}

// ─── Markup-Stripped Text Coordinates ────────────────────────────────────────

/** Maps a UTF-16 source offset to its plain-text (markup-stripped) offset. */
export function textOffsetOfVNextSource(rev: VNextDocumentRevision, offset: Utf16Offset): number {
  let seen = 0
  for (const leaf of collectContentLeaves(getVNextRootView(rev.syntax))) {
    if (offset <= leaf.utf16Start) break
    seen += Math.min(offset, leaf.utf16End) - leaf.utf16Start
  }
  return seen
}

/** Inverse of `textOffsetOfVNextSource`: plain-text offset back to UTF-16 source offset. */
export function sourceOffsetOfVNextText(rev: VNextDocumentRevision, textOffset: number): Utf16Offset {
  let seen = 0
  let last = 0
  for (const leaf of collectContentLeaves(getVNextRootView(rev.syntax))) {
    const width = leaf.utf16End - leaf.utf16Start
    if (textOffset < seen + width) return leaf.utf16Start + (textOffset - seen)
    if (textOffset === seen + width && leaf.kindName === 'text') return leaf.utf16End
    seen += width
    last = leaf.utf16End
  }
  return last
}
