/**
 * Quasar vNext — Phase 6B.2: Delta-Driven Incremental BlockPatcher
 *
 * Patches an HTML preview container using `VNextDocumentRevision`, stable
 * `OccurrenceId`s, and `BackendRevisionDelta` so ONLY affected top-level blocks
 * are re-rendered and updated in the DOM.
 *
 * Preserves across edits:
 * - DOM element identity (`elBefore === elAfter`) for every untouched block
 * - Interactive `<details>` / `.bb-box` open/collapsed state
 * - `<audio>` playback state (`currentTime`, `paused`, `volume`)
 * - Container `scrollTop` and active DOM `Selection` in untouched blocks
 */

import type { BackendRevisionDelta } from './backendContract'
import type { OccurrenceId, Utf16Offset } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import { findByOccurrenceId, findEnclosingRenderedOccurrenceId, walkTopLevel } from './SyntaxCursor'
import {
  readChunkColumnsInternal,
  UNSAFE_PROSE_ANCESTORS,
  type VNextChildBranch,
  type VNextContainerNode,
  type VNextSyntaxChunk,
  type VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import { renderVNextCanvasBlock, renderVNextDocumentHtml, type VNextRenderOptions } from './VNextRenderer'
import { evaluateEffect, parseEffectParams, showsUnder, type EffectKind, type EffectParams } from '../Utils/EffectMath'

export interface VNextPatchStats {
  readonly mode: 'full' | 'delta-blocks'
  readonly totalBlocks: number
  readonly patchedBlocks: number
  readonly reusedDomNodes: number
  readonly movedDomNodes: number
  readonly domMutations: number
  readonly renderMs: number
  readonly patchMs: number
}

/**
 * Phase 7B.1 Front 2: Granular in-place DOM morphing inside an edited block.
 * Preserves internal interactive elements (<details open>, <audio> playback/volume,
 * <img> identity, CSS animations, focus, and text Selection) by mutating only
 * changed text/attributes instead of destroying children via `innerHTML = ...`.
 */
const PRESERVED_RUNTIME_CLASSES = ['js-spoilerbox--open', 'open', 'is-open', 'cursor-highlight', 'cursor-context'] as const

function syncElementAttributes(oldEl: Element, newEl: Element): number {
  let mutations = 0
  const tag = oldEl.tagName
  const preservedClasses: string[] = []
  for (let i = 0; i < PRESERVED_RUNTIME_CLASSES.length; i++) {
    const cls = PRESERVED_RUNTIME_CLASSES[i]
    if (oldEl.classList.contains(cls)) preservedClasses.push(cls)
  }
  for (const attr of Array.from(newEl.attributes)) {
    if (attr.name === 'open' && tag === 'DETAILS') continue
    if (attr.name === 'class' && preservedClasses.length > 0) {
      let merged = attr.value
      for (const cls of preservedClasses) {
        if (!newEl.classList.contains(cls)) merged = merged ? `${merged} ${cls}` : cls
      }
      if (oldEl.getAttribute('class') !== merged) {
        oldEl.setAttribute('class', merged)
        mutations++
      }
      continue
    }
    if (oldEl.getAttribute(attr.name) !== attr.value) {
      oldEl.setAttribute(attr.name, attr.value)
      mutations++
    }
  }
  for (const attr of Array.from(oldEl.attributes)) {
    if (attr.name === 'open' && tag === 'DETAILS') continue
    if (attr.name.startsWith('data-user-')) continue
    if (!newEl.hasAttribute(attr.name)) {
      if (attr.name === 'class' && preservedClasses.length > 0) {
        const merged = preservedClasses.join(' ')
        if (oldEl.getAttribute('class') !== merged) {
          oldEl.setAttribute('class', merged)
          mutations++
        }
        continue
      }
      oldEl.removeAttribute(attr.name)
      mutations++
    }
  }
  return mutations
}
function morphChildrenInPlace(target: Element, nextHtml: string): number {
  const doc = target.ownerDocument
  const tpl = doc.createElement('template')
  tpl.innerHTML = nextHtml
  return morphNodeList(target, tpl.content)
}

/** How deep a wrapper is searched for its picture: `<a><img></a>`, a centred link. */
const MEDIA_KEY_DEPTH = 4

/** The address of the picture or sound an element is, or starts with. */
function mediaSrc(node: Node): string | null {
  let el: Element | null = node as Element
  for (let depth = 0; el !== null && depth < MEDIA_KEY_DEPTH; depth++) {
    if (el.tagName === 'IMG' || el.tagName === 'AUDIO') return el.getAttribute('src')
    el = el.firstElementChild
  }
  return null
}

/** Whether `next` is the same piece of the page as `old`, so one can become the other. */
function samePiece(old: Node, next: Node): boolean {
  if (old.nodeType !== next.nodeType) return false
  if (old.nodeType !== 1 /* ELEMENT_NODE */) return true
  return (old as Element).tagName === (next as Element).tagName && mediaSrc(old) === mediaSrc(next)
}

function morphNode(targetParent: Node, oldNode: Node, newNode: Node): number {
  if (oldNode.nodeType === 3 /* TEXT_NODE */ && newNode.nodeType === 3) {
    if (oldNode.nodeValue === newNode.nodeValue) return 0
    oldNode.nodeValue = newNode.nodeValue
    return 1
  }
  if (oldNode.nodeType === 1 /* ELEMENT_NODE */ && newNode.nodeType === 1) {
    const oldEl = oldNode as Element
    const newEl = newNode as Element
    if (oldEl.tagName === newEl.tagName) {
      // An unchanged `src` is never written, so a picture or a playing sound is
      // not reloaded. Its ids still have to follow the new revision: Folio finds
      // the caret beside a picture by them, and a stale one sent it to the top.
      const mutations = syncElementAttributes(oldEl, newEl)
      return mutations + morphNodeList(oldEl, newEl)
    }
  }
  targetParent.replaceChild(newNode.cloneNode(true), oldNode)
  return 1
}

/**
 * Children are paired from both ends first. Paired by position alone, a line
 * added between the pictures of a box shifted every one after it: each was
 * replaced or given its neighbour's `src`, and the page collapsed and grew
 * back while they loaded again.
 */
function morphNodeList(targetParent: Node, sourceParent: Node): number {
  let mutations = 0
  const targetKids = Array.from(targetParent.childNodes)
  const sourceKids = Array.from(sourceParent.childNodes)
  const limit = Math.min(targetKids.length, sourceKids.length)

  let head = 0
  while (head < limit && samePiece(targetKids[head], sourceKids[head])) head++
  let tail = 0
  while (
    tail < limit - head &&
    samePiece(targetKids[targetKids.length - 1 - tail], sourceKids[sourceKids.length - 1 - tail])
  ) tail++

  const targetEnd = targetKids.length - tail
  const sourceEnd = sourceKids.length - tail
  const paired = Math.min(targetEnd, sourceEnd)
  const after = targetKids[targetEnd] ?? null

  for (let i = 0; i < paired; i++) mutations += morphNode(targetParent, targetKids[i], sourceKids[i])
  for (let i = paired; i < sourceEnd; i++) {
    targetParent.insertBefore(sourceKids[i].cloneNode(true), after)
    mutations++
  }
  for (let i = targetEnd - 1; i >= paired; i--) {
    targetParent.removeChild(targetKids[i])
    mutations++
  }
  for (let i = 0; i < tail; i++) {
    mutations += morphNode(targetParent, targetKids[targetEnd + i], sourceKids[sourceEnd + i])
  }
  return mutations
}

interface TopLevelBlockDescriptor {
  readonly occId: OccurrenceId
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly key: string
}

interface MountedBlockEntry {
  readonly key: string
  readonly occId: OccurrenceId
  readonly element: HTMLElement
  html: string
}

interface ContainerPatchState {
  revisionId: number
  blocks: MountedBlockEntry[]
  byKey: Map<string, MountedBlockEntry>
}

const lastProseTarget = new WeakMap<HTMLElement, Element>()
const containerStates = new WeakMap<HTMLElement, ContainerPatchState>()
const topLevelElementCache = new WeakMap<
  HTMLElement,
  { first: Element | null; last: Element | null; count: number; elements: Element[] }
>()

function getDirectElementsCached(container: HTMLElement): Element[] {
  const first = container.firstElementChild
  const last = container.lastElementChild
  const count = container.childNodes.length
  const cached = topLevelElementCache.get(container)
  if (cached && cached.first === first && cached.last === last && cached.count === count) {
    return cached.elements
  }
  const elements: Element[] = []
  for (let el = first; el !== null; el = el.nextElementSibling) {
    elements.push(el)
  }
  topLevelElementCache.set(container, { first, last, count, elements })
  return elements
}

/**
 * Collect top-level block descriptors directly from `VNextSyntaxSnapshot.root.body`
 * in O(top-level blocks) without materializing RedNode or GreenNode.
 */
function collectTopLevelBlocks(rev: VNextDocumentRevision): TopLevelBlockDescriptor[] {
  const out: TopLevelBlockDescriptor[] = []
  walkTopLevel(rev.syntax, (_kind, occId, start, end) => {
    out.push({ occId, start, end, key: `occ-${occId}` })
  })
  return out
}

function createBlockWrapper(doc: Document, key: string, occId: OccurrenceId, html: string): HTMLElement {
  const el = doc.createElement('div')
  el.setAttribute('data-vnext-block', key)
  el.setAttribute('data-occ-id', String(occId))
  el.innerHTML = html
  return el
}

/**
 * Collect ONLY top-level block descriptors whose UTF-16 span overlaps `[rangeStart, rangeEnd]`
 * in O(log B + K) by descending `snapshot.root.body` with `directChildCount` prefix sums.
 */
function collectOverlappingTopLevelBlocks(
  snapshot: VNextSyntaxSnapshot,
  rangeStart: number,
  rangeEnd: number,
): Array<{ readonly index: number; readonly occId: OccurrenceId; readonly key: string }> {
  const out: Array<{ readonly index: number; readonly occId: OccurrenceId; readonly key: string }> = []
  const walk = (
    item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk,
    baseOff: number,
    indexBase: number,
  ): void => {
    const itemEnd = baseOff + item.utf16Width
    if (itemEnd < rangeStart || baseOff > rangeEnd) return
    if (item.kind === 'branch') {
      let off = baseOff
      let idx = indexBase
      const kids = item.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        const cEnd = off + c.utf16Width
        if (cEnd >= rangeStart && off <= rangeEnd) {
          walk(c, off, idx)
        }
        off = cEnd
        idx += c.kind === 'chunk' ? c.rootCount : c.kind === 'container' ? 1 : c.directChildCount
        if (off > rangeEnd) break
      }
      return
    }
    if (item.kind === 'container') {
      out.push({ index: indexBase, occId: item.occurrenceId, key: `occ-${item.occurrenceId}` })
      return
    }
    const cols = readChunkColumnsInternal(item)
    const roots = cols.rootSlots
    for (let r = 0; r < item.rootCount; r++) {
      const slot = roots[r]
      const s = baseOff + cols.startDelta[slot]
      const e = s + cols.width[slot]
      if (e >= rangeStart && s <= rangeEnd) {
        const occId = item.occurrenceId(slot)
        out.push({ index: indexBase + r, occId, key: `occ-${occId}` })
      } else if (s > rangeEnd) {
        break
      }
    }
  }
  walk(snapshot.root.body, 0, 0)
  return out
}

/**
 * Patch `container` incrementally from `rev` using `delta` and stable `OccurrenceId`s.
 */
export function patchVNextBlocksInto(
  container: HTMLElement,
  rev: VNextDocumentRevision,
  options?: {
    readonly delta?: BackendRevisionDelta | null
    readonly renderOptions?: VNextRenderOptions
    readonly forceRebuild?: boolean
  },
): VNextPatchStats {
  const t0 = performance.now()
  const doc = container.ownerDocument
  const prevState = options?.forceRebuild ? undefined : containerStates.get(container)

  // Save scroll position so DOM edits never cause scroll jumps
  const savedScrollTop = container.scrollTop

  // Compute affected UTF-16 span from RevisionDelta when available
  const delta = options?.delta ?? null
  let affectedStart = -1
  let affectedEnd = -1
  if (prevState && delta && delta.utf16Edits.length > 0) {
    affectedStart = Number.MAX_SAFE_INTEGER
    affectedEnd = 0
    for (const e of delta.utf16Edits) {
      if (e.start < affectedStart) affectedStart = e.start
      const endAfter = e.start + Math.max(e.end - e.start, e.insertedText.length)
      if (endAfter > affectedEnd) affectedEnd = endAfter
    }
  }

  // O(log B) in-place fast path: when total top-level block count is unchanged and
  // every block overlapping the edit delta still sits at its exact same index & OccurrenceId,
  // avoid O(B) full top-level scans, map rebuilds, and DOM sibling walks!
  const totalTopBlocks = rev.syntax.root.body.directChildCount
  if (
    prevState &&
    prevState.blocks.length > 0 &&
    prevState.blocks.length === totalTopBlocks &&
    affectedStart !== -1 &&
    (rev.deltaFromParent?.movedOccurrences.length ?? 0) === 0
  ) {
    const hits = collectOverlappingTopLevelBlocks(rev.syntax, affectedStart, affectedEnd)
    let allAligned = hits.length > 0
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i]
      const existing = prevState.blocks[h.index]
      if (!existing || existing.key !== h.key) {
        allAligned = false
        break
      }
    }
    if (allAligned) {
      let patchedBlocks = 0
      let domMutations = 0
      const tRender0 = performance.now()
      // O(1) fast-prose text-leaf patch inside the single affected block wrapper:
      // mutates the Text node in place with zero template.innerHTML HTML parsing.
      if (
        delta?.repairScope === 'fast-prose' &&
        delta.utf16Edits.length === 1 &&
        hits.length === 1
      ) {
        const edit = delta.utf16Edits[0]
        const existing = prevState.blocks[hits[0].index]
        const effect = findOutermostEffectAt(rev.syntax, rev.source, edit.start)
        if (effect && patchSimpleEffectInPlace(existing.element, rev, effect, options?.renderOptions ?? {})) {
          existing.html = ''
          const renderMs = performance.now() - tRender0
          prevState.revisionId = rev.id as number
          container.scrollTop = savedScrollTop
          return {
            mode: 'delta-blocks',
            totalBlocks: totalTopBlocks,
            patchedBlocks: 1,
            reusedDomNodes: totalTopBlocks - 1,
            movedDomNodes: 0,
            domMutations: 1,
            renderMs: Number(renderMs.toFixed(3)),
            patchMs: Number((performance.now() - t0).toFixed(3)),
          }
        }
        const leaf = effect ? null : textLeafCovering(rev.syntax, edit.start, edit.start + edit.insertedText.length)
        if (leaf && patchTextLeaf(existing.element, rev, leaf, options?.renderOptions ?? {})) {
          existing.html = ''
          const renderMs = performance.now() - tRender0
          prevState.revisionId = rev.id as number
          container.scrollTop = savedScrollTop
          return {
            mode: 'delta-blocks',
            totalBlocks: totalTopBlocks,
            patchedBlocks: 1,
            reusedDomNodes: totalTopBlocks - 1,
            movedDomNodes: 0,
            domMutations: 1,
            renderMs: Number(renderMs.toFixed(3)),
            patchMs: Number((performance.now() - t0).toFixed(3)),
          }
        }
      }
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i]
        const existing = prevState.blocks[h.index]
        const nextHtml = renderVNextCanvasBlock(rev, h.occId, options?.renderOptions)
        if (existing.html !== nextHtml) {
          domMutations += morphChildrenInPlace(existing.element, nextHtml)
          existing.html = nextHtml
          patchedBlocks++
        }
      }
      const renderMs = performance.now() - tRender0
      prevState.revisionId = rev.id as number
      container.scrollTop = savedScrollTop
      return {
        mode: 'delta-blocks',
        totalBlocks: totalTopBlocks,
        patchedBlocks,
        reusedDomNodes: totalTopBlocks - patchedBlocks,
        movedDomNodes: 0,
        domMutations,
        renderMs: Number(renderMs.toFixed(3)),
        patchMs: Number((performance.now() - t0).toFixed(3)),
      }
    }
  }

  const blocks = collectTopLevelBlocks(rev)

  // First mount or forced rebuild: render each top-level block into keyed wrappers
  if (!prevState || prevState.blocks.length === 0) {
    const tRender0 = performance.now()
    const nextEntries: MountedBlockEntry[] = []
    const nextByKey = new Map<string, MountedBlockEntry>()
    const frag = doc.createDocumentFragment()

    // If single-block or flat content, mount per-block wrappers cleanly
    if (blocks.length <= 1) {
      const fullHtml = renderVNextDocumentHtml(rev.syntax, rev.source, {
        ...options?.renderOptions, revision: rev, emitOccurrenceIds: true,
      })
      const b = blocks[0] ?? { occId: rev.syntax.root.occurrenceId, start: 0, end: rev.source.utf16Length, key: `occ-${rev.syntax.root.occurrenceId}` }
      const el = createBlockWrapper(doc, b.key, b.occId, fullHtml)
      frag.appendChild(el)
      const entry: MountedBlockEntry = { key: b.key, occId: b.occId, element: el, html: fullHtml }
      nextEntries.push(entry)
      nextByKey.set(b.key, entry)
    } else {
      for (const b of blocks) {
        const html = renderVNextCanvasBlock(rev, b.occId, options?.renderOptions)
        const el = createBlockWrapper(doc, b.key, b.occId, html)
        frag.appendChild(el)
        const entry: MountedBlockEntry = { key: b.key, occId: b.occId, element: el, html }
        nextEntries.push(entry)
        nextByKey.set(b.key, entry)
      }
    }

    const renderMs = performance.now() - tRender0
    container.replaceChildren(frag)
    container.scrollTop = savedScrollTop
    containerStates.set(container, { revisionId: rev.id as number, blocks: nextEntries, byKey: nextByKey })

    return {
      mode: 'full',
      totalBlocks: blocks.length,
      patchedBlocks: blocks.length,
      reusedDomNodes: 0,
      movedDomNodes: 0,
      domMutations: nextEntries.length + 1,
      renderMs: Number(renderMs.toFixed(3)),
      patchMs: Number((performance.now() - t0).toFixed(3)),
    }
  }

  // Incremental delta-block path: reuse untouched DOM nodes by OccurrenceId key
  // AND reuse moved DOM nodes by exact content signature during Drag & Drop (Front 5)!
  const tRender0 = performance.now()
  let patchedBlocks = 0
  let reusedDomNodes = 0
  let movedDomNodes = 0
  let domMutations = 0
  let renderMs = 0

  const nextEntries: MountedBlockEntry[] = []
  const nextByKey = new Map<string, MountedBlockEntry>()
  const retainedElements = new Set<HTMLElement>()

  // Pre-reserve all DOM elements whose OccurrenceId still exists in `blocks` so
  // HTML-signature adoption for moved blocks NEVER steals an element (or its
  // interactive state) belonging to a still-live OccurrenceId with identical HTML.
  const reservedKeys = new Set<string>()
  for (const b of blocks) {
    if (prevState.byKey.has(b.key)) {
      reservedKeys.add(b.key)
    }
  }

  // Index ONLY unreferenced previous entries by exact HTML signature for zero-rebuild DnD move adoption
  // A local reparse can renumber intact blocks. Compare their markup
  // independently of occurrence IDs, then refresh the IDs on adoption.
  const signature = (html: string) => html.replace(/ data-(?:occ-id|node-id|bb-leaf)="\d+"/g, '')
  const unusedByHtml = new Map<string, MountedBlockEntry[]>()
  // Reverse indexing lets pop() adopt the earliest matching wrapper first.
  for (let i = prevState.blocks.length - 1; i >= 0; i--) {
    const old = prevState.blocks[i]
    if (reservedKeys.has(old.key)) continue
    const key = signature(old.html || old.element.innerHTML)
    const q = unusedByHtml.get(key) ?? []
    q.push(old)
    unusedByHtml.set(key, q)
  }

  for (const b of blocks) {
    const existing = prevState.byKey.get(b.key)
    const overlapsDelta =
      affectedStart === -1 ||
      (b.end >= affectedStart && b.start <= affectedEnd)

    if (existing && !overlapsDelta) {
      // Untouched block outside RevisionDelta: ZERO re-render, ZERO DOM mutation!
      reusedDomNodes++
      retainedElements.add(existing.element)
      nextEntries.push(existing)
      nextByKey.set(b.key, existing)
      continue
    }

    const r0 = performance.now()
    const nextHtml = renderVNextCanvasBlock(rev, b.occId, options?.renderOptions)
    renderMs += performance.now() - r0

    if (existing) {
      retainedElements.add(existing.element)
      if (existing.html !== nextHtml) {
        // Front 2: Granular in-place DOM morphing (preserves internal <audio>, <img>, <details>, focus!)
        domMutations += morphChildrenInPlace(existing.element, nextHtml)
        existing.html = nextHtml
        patchedBlocks++
      } else {
        reusedDomNodes++
      }
      nextEntries.push(existing)
      nextByKey.set(b.key, existing)
    } else {
      // Front 5: Check if an identical mounted block was moved (Drag & Drop) -> adopt its live DOM element!
      const adopted = unusedByHtml.get(signature(nextHtml))?.pop()
      if (adopted) {
        retainedElements.add(adopted.element)
        if (adopted.html !== nextHtml) domMutations += morphChildrenInPlace(adopted.element, nextHtml)
        adopted.element.setAttribute('data-vnext-block', b.key)
        adopted.element.setAttribute('data-occ-id', String(b.occId))
        const movedEntry: MountedBlockEntry = { key: b.key, occId: b.occId, element: adopted.element, html: nextHtml }
        movedDomNodes++
        reusedDomNodes++
        nextEntries.push(movedEntry)
        nextByKey.set(b.key, movedEntry)
      } else {
        const el = createBlockWrapper(doc, b.key, b.occId, nextHtml)
        const entry: MountedBlockEntry = { key: b.key, occId: b.occId, element: el, html: nextHtml }
        patchedBlocks++
        domMutations++
        nextEntries.push(entry)
        nextByKey.set(b.key, entry)
      }
    }
  }

  // Remove only DOM children whose OccurrenceId no longer exists
  for (const old of prevState.blocks) {
    if (!retainedElements.has(old.element) && old.element.parentNode === container) {
      container.removeChild(old.element)
      domMutations++
    }
  }

  // Reconcile DOM order minimally (only insert/move nodes that are out of place)
  let cursor: ChildNode | null = container.firstChild
  for (let i = 0; i < nextEntries.length; i++) {
    const target = nextEntries[i].element
    if (cursor === target) {
      cursor = cursor.nextSibling
    } else {
      container.insertBefore(target, cursor)
      domMutations++
    }
  }

  container.scrollTop = savedScrollTop
  containerStates.set(container, { revisionId: rev.id as number, blocks: nextEntries, byKey: nextByKey })

  return {
    mode: 'delta-blocks',
    totalBlocks: blocks.length,
    patchedBlocks,
    reusedDomNodes,
    movedDomNodes,
    domMutations,
    renderMs: Number((renderMs || (performance.now() - tRender0)).toFixed(3)),
    patchMs: Number((performance.now() - t0).toFixed(3)),
  }
}

export function clearVNextPatchState(container: HTMLElement): void {
  containerStates.delete(container)
  lastProseTarget.delete(container)
  lastLeafTarget.delete(container)
  lastEffectTarget.delete(container)
  topLevelElementCache.delete(container)
}

// Include entire chunks and containers crossing the window edge. If a
// branch was rebuilt, descend until we can prove identity or bail out.
function samePrefix(before: VNextChildBranch, after: VNextChildBranch, end: number): boolean {
  for (let i = 0, offset = 0; offset < end; i++) {
    const a = before.children[i]
    const b = after.children[i]
    if (!a || !b) return false
    if (a !== b) {
      return a.kind === 'branch' && b.kind === 'branch' && samePrefix(a, b, end - offset)
    }
    offset += a.utf16Width
  }
  return true
}

function commonEdgeNodes(
  a: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk,
  b: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk,
  posA: number,
  posB: number,
  prevRev: VNextDocumentRevision,
  nextRev: VNextDocumentRevision,
  fromEnd: boolean,
): number {
  if (a === b) return a.utf16Width
  if (a.kind === 'branch' && b.kind === 'branch') {
    let iA = fromEnd ? a.children.length - 1 : 0
    let iB = fromEnd ? b.children.length - 1 : 0
    let matched = 0
    const step = fromEnd ? -1 : 1
    while (iA >= 0 && iB >= 0 && iA < a.children.length && iB < b.children.length) {
      const ca = a.children[iA]
      const cb = b.children[iB]
      if (ca === cb) {
        matched += ca.utf16Width
        iA += step
        iB += step
      } else {
        matched += commonEdgeNodes(ca, cb, posA + step * matched, posB + step * matched, prevRev, nextRev, fromEnd)
        break
      }
    }
    return matched
  }
  if (
    a.kind === 'container' &&
    b.kind === 'container' &&
    a.occurrenceId === b.occurrenceId &&
    a.kindId === b.kindId &&
    a.leading === b.leading &&
    a.trailing === b.trailing
  ) {
    const shell = fromEnd ? a.trailing : a.leading
    const sA = fromEnd ? posA - shell : posA
    const sB = fromEnd ? posB - shell : posB
    if (prevRev.source.slice(sA, sA + shell) === nextRev.source.slice(sB, sB + shell)) {
      const bodyMatched = commonEdgeNodes(a.body, b.body, fromEnd ? posA - shell : posA + shell, fromEnd ? posB - shell : posB + shell, prevRev, nextRev, fromEnd)
      if (bodyMatched === a.body.utf16Width && a.body.utf16Width === b.body.utf16Width) {
        const other = fromEnd ? a.leading : a.trailing
        const oA = fromEnd ? posA - a.utf16Width : posA + a.utf16Width - other
        const oB = fromEnd ? posB - b.utf16Width : posB + b.utf16Width - other
        if (prevRev.source.slice(oA, oA + other) === nextRev.source.slice(oB, oB + other)) {
          return a.utf16Width
        }
      }
      return shell + bodyMatched
    }
    return 0
  }
  if (a.kind === 'chunk' && b.kind === 'chunk') {
    const baseA = fromEnd ? posA - a.utf16Width : posA
    const baseB = fromEnd ? posB - b.utf16Width : posB
    let rA = fromEnd ? a.rootCount - 1 : 0
    let rB = fromEnd ? b.rootCount - 1 : 0
    const step = fromEnd ? -1 : 1
    let matched = 0
    while (rA >= 0 && rB >= 0 && rA < a.rootCount && rB < b.rootCount) {
      const sA = a.rootSlot(rA)
      const sB = b.rootSlot(rB)
      const startA = a.startDelta(sA)
      const endA = startA + a.width(sA)
      const startB = b.startDelta(sB)
      const endB = startB + b.width(sB)
      const edgeMatch = fromEnd
        ? a.utf16Width - endA === b.utf16Width - endB
        : startA === startB
      if (
        !edgeMatch ||
        endA - startA !== endB - startB ||
        a.occurrenceId(sA) !== b.occurrenceId(sB) ||
        a.kindId(sA) !== b.kindId(sB) ||
        prevRev.source.slice(baseA + startA, baseA + endA) !== nextRev.source.slice(baseB + startB, baseB + endB)
      ) {
        break
      }
      matched = fromEnd ? a.utf16Width - startA : endA
      rA += step
      rB += step
    }
    return matched
  }
  return 0
}

/**
 * O(log B) DOM target lookup for an element carrying `attr="${key}"` near `utf16Offset`
 * inside a top-level rendered container: binary searches `container.children` by mapping
 * direct children's `data-node-id` through `snapshot` in O(log N), then scopes
 * `querySelector` to ONLY the single matching top-level child.
 * Falls back cleanly to `container.querySelector` for custom/non-monotonic layouts.
 */
function findAttrInSubtree(root: Element, attr: string, key: string): Element | null {
  if (root.getAttribute(attr) === key) return root
  for (let child = root.firstElementChild; child !== null; child = child.nextElementSibling) {
    const hit = findAttrInSubtree(child, attr, key)
    if (hit !== null) return hit
  }
  return null
}

function findElementByAttrAtOffset(
  container: HTMLElement,
  snapshot: VNextSyntaxSnapshot,
  attr: 'data-node-id' | 'data-bb-leaf',
  key: string,
  utf16Offset: number,
): Element | null {
  if (container.childNodes.length <= 16) {
    return findAttrInSubtree(container, attr, key)
  }
  const kids = getDirectElementsCached(container)
  const len = kids.length
  if (len <= 16) {
    return findAttrInSubtree(container, attr, key)
  }

  const firstIdInChunk = (chunk: Element, fromEnd: boolean): number | null => {
    let cur = fromEnd ? chunk.lastElementChild : chunk.firstElementChild
    for (let steps = 0; cur && steps < 8; steps++) {
      const rawId = cur.getAttribute('data-node-id')
      if (rawId) {
        const occ = Number(rawId)
        if (Number.isInteger(occ) && occ >= 0) return occ
      }
      cur = fromEnd ? cur.previousElementSibling : cur.nextElementSibling
    }
    return null
  }

  const resolveSpan = (idx: number): { el: Element; start: number; end: number } | null => {
    for (let d = 0; d <= 3; d++) {
      const i = d === 0 ? idx : (idx + d < len ? idx + d : idx - d)
      if (i < 0 || i >= len) continue
      const el = kids[i]
      if (el.hasAttribute('data-bb-chunk')) {
        const startOcc = firstIdInChunk(el, false)
        const endOcc = firstIdInChunk(el, true)
        if (startOcc === null || endOcc === null) continue
        const startCur = findByOccurrenceId(snapshot, startOcc as OccurrenceId).cursor
        const endCur = startOcc === endOcc ? startCur : findByOccurrenceId(snapshot, endOcc as OccurrenceId).cursor
        if (startCur && endCur) return { el, start: startCur.utf16Start, end: endCur.utf16End }
        continue
      }
      const rawId = el.getAttribute('data-node-id')
      if (!rawId) continue
      const occ = Number(rawId)
      if (!Number.isInteger(occ) || occ < 0) continue
      const cursor = findByOccurrenceId(snapshot, occ as OccurrenceId).cursor
      if (cursor) return { el, start: cursor.utf16Start, end: cursor.utf16End }
    }
    return null
  }

  let lo = 0
  let hi = len - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const span = resolveSpan(mid)
    if (!span) break
    if (utf16Offset < span.start) {
      hi = mid - 1
    } else if (utf16Offset >= span.end) {
      lo = mid + 1
    } else {
      const inside = findAttrInSubtree(span.el, attr, key)
      if (inside) return inside
      for (const adj of [mid - 1, mid + 1]) {
        if (adj >= 0 && adj < len) {
          const hit = findAttrInSubtree(kids[adj], attr, key)
          if (hit) return hit
        }
      }
      break
    }
  }

  for (let i = Math.max(0, lo - 2); i <= Math.min(len - 1, lo + 2); i++) {
    const hit = findAttrInSubtree(kids[i], attr, key)
    if (hit) return hit
  }

  return container.querySelector(`[${attr}="${key}"]`)
}

const SAFE_SPLICE_ANCHOR_KINDS = new Set([
  'box', 'boxw', 'spoilerbox', 'quote', 'notice', 'wnotice', 'code',
  'center', 'right', 'left', 'align', 'heading', 'list', 'tables',
  'gallery', 'columns', 'separator', 'scroll', 'container',
])

/**
 * Splices only the top-level DOM nodes between two unchanged direct-child block
 * anchors when a paste, undo/redo, or structural edit inserts/deletes root-level
 * blocks — avoiding a full-document/window `renderHtml` + `morphHTML`.
 */
function trySpliceTopLevelRange(
  container: HTMLElement,
  prevRev: VNextDocumentRevision,
  nextRev: VNextDocumentRevision,
  prefix: number,
  suffix: number,
  renderOptions: VNextRenderOptions,
): boolean {
  if (prefix <= 0 || suffix <= 0) return false
  const prevLen = prevRev.source.utf16Length
  const nextLen = nextRev.source.utf16Length
  let beforeProbe = prefix - 1
  while (beforeProbe > 0 && /\s/.test(prevRev.source.slice(beforeProbe, beforeProbe + 1))) beforeProbe--
  let afterProbe = prevLen - suffix
  while (afterProbe < prevLen - 1 && /\s/.test(prevRev.source.slice(afterProbe, afterProbe + 1))) afterProbe++
  const beforeOcc = findEnclosingRenderedOccurrenceId(prevRev.syntax, beforeProbe, false)
  const afterOcc = findEnclosingRenderedOccurrenceId(prevRev.syntax, afterProbe, false)
  if (beforeOcc === null || afterOcc === null || beforeOcc === afterOcc) return false

  const prevBefore = findByOccurrenceId(prevRev.syntax, beforeOcc).cursor
  const prevAfter = findByOccurrenceId(prevRev.syntax, afterOcc).cursor
  if (
    !prevBefore || !prevAfter ||
    !SAFE_SPLICE_ANCHOR_KINDS.has(prevBefore.kindName) ||
    !SAFE_SPLICE_ANCHOR_KINDS.has(prevAfter.kindName) ||
    prevBefore.utf16End > prefix ||
    prevAfter.utf16Start < prevLen - suffix ||
    prevBefore.utf16End > prevAfter.utf16Start
  ) {
    return false
  }

  const beforeEl = findElementByAttrAtOffset(container, prevRev.syntax, 'data-node-id', String(beforeOcc), prevBefore.utf16Start)
  const afterEl = findElementByAttrAtOffset(container, prevRev.syntax, 'data-node-id', String(afterOcc), prevAfter.utf16Start)
  const beforeParent = beforeEl?.parentElement ?? null
  const afterParent = afterEl?.parentElement ?? null
  if (!beforeEl || !afterEl || !beforeParent || !afterParent) return false
  const sameParent = beforeParent === afterParent
  const crossChunk =
    !sameParent &&
    beforeParent.hasAttribute('data-bb-chunk') &&
    afterParent.hasAttribute('data-bb-chunk') &&
    beforeParent.parentElement === container &&
    afterParent.parentElement === container &&
    Boolean(beforeParent.compareDocumentPosition(afterParent) & Node.DOCUMENT_POSITION_FOLLOWING)
  if (sameParent) {
    if (beforeParent !== container && !beforeParent.hasAttribute('data-bb-chunk')) return false
  } else if (!crossChunk) {
    return false
  }

  const sliceStart = prevBefore.utf16End
  const sliceEnd = nextLen - (prevLen - prevAfter.utf16Start)
  if (sliceEnd < sliceStart) return false

  const sliceHtml = sliceEnd > sliceStart
    ? renderVNextDocumentHtml(nextRev.syntax, nextRev.source, {
        ...renderOptions,
        revision: nextRev,
        emitOccurrenceIds: true,
        emitNodeIds: true,
        windowRange: { start: sliceStart, end: sliceEnd },
      })
    : ''

  const tpl = container.ownerDocument.createElement('template')
  tpl.innerHTML = sliceHtml

  if (sameParent) {
    // Remove old nodes strictly between beforeEl and afterEl, then insert new ones
    let node = beforeEl.nextSibling
    while (node && node !== afterEl) {
      const next = node.nextSibling
      beforeParent.removeChild(node)
      node = next
    }
    beforeParent.insertBefore(tpl.content, afterEl)
  } else {
    // Remove trailing nodes after beforeEl in beforeParent, any intermediate chunks,
    // and leading nodes before afterEl in afterParent, then insert new nodes before afterEl.
    let tail = beforeEl.nextSibling
    while (tail) {
      const next = tail.nextSibling
      beforeParent.removeChild(tail)
      tail = next
    }
    let chunk = beforeParent.nextSibling
    while (chunk && chunk !== afterParent) {
      const next = chunk.nextSibling
      container.removeChild(chunk)
      chunk = next
    }
    let head = afterParent.firstChild
    while (head && head !== afterEl) {
      const next = head.nextSibling
      afterParent.removeChild(head)
      head = next
    }
    afterParent.insertBefore(tpl.content, afterEl)
  }
  topLevelElementCache.delete(container)
  return true
}

/**
 * Multi-revision persistent-tree diff in O(log N): finds the single existing
 * rendered `OccurrenceId` that strictly encloses all changes between `prevRev`
 * and `nextRev` while proving every byte before and after it is identical.
 * Returns `null` if changes span multiple top-level siblings or root bare text.
 */
function findSingleEnclosingPatchedTarget(
  prevRev: VNextDocumentRevision,
  nextRev: VNextDocumentRevision,
  prefix: number,
  suffix: number,
  container: HTMLElement,
): { targetEl: Element; renderOccId: OccurrenceId } | null {
  const prevLen = prevRev.source.utf16Length
  const nextLen = nextRev.source.utf16Length
  const dirtyStart = prefix
  // If the edit lives inside an effect (`[gradient]`, `[rainbow]`, `[grow]`, …),
  // start from the outermost enclosing effect so the entire ramp is re-evaluated.
  const enclosingEffect = findOutermostEffectAt(nextRev.syntax, nextRev.source, dirtyStart)
  let candidate: OccurrenceId | null = enclosingEffect
    ? enclosingEffect.occId
    : findEnclosingRenderedOccurrenceId(nextRev.syntax, dirtyStart)
  while (candidate !== null) {
    const nextCursor = findByOccurrenceId(nextRev.syntax, candidate).cursor
    if (!nextCursor) return null
    const coversNext = nextCursor.utf16Start <= prefix && nextLen - nextCursor.utf16End <= suffix
    if (coversNext) {
      let prevOccId: OccurrenceId | null = candidate
      let prevCursor = findByOccurrenceId(prevRev.syntax, candidate).cursor
      // Structural local-chunk repairs can allocate a fresh OccurrenceId for the
      // rebuilt enclosing element while leaving its outer boundaries identical.
      // When an effect's chunk was rebuilt, lift to its rebuilt parent in O(1)
      // so parent `data-node-id`s (e.g. `bb-paragraph`) stay in sync.
      if (!prevCursor) {
        if (enclosingEffect && nextCursor.target.kind === 'chunk') {
          const pd = nextCursor.target.parentDelta(nextCursor.slot)
          if (pd > 0) {
            const parentSlot = nextCursor.slot - pd
            const parentKind = nextRev.syntax.kinds[nextCursor.target.kindId(parentSlot)]
            if (parentKind !== 'document' && parentKind !== 'root') {
              const parentOcc = nextCursor.target.occurrenceId(parentSlot)
              if (parentOcc !== candidate && !findByOccurrenceId(prevRev.syntax, parentOcc).cursor) {
                candidate = parentOcc
                continue
              }
            }
          }
        }
        prevOccId = findEnclosingRenderedOccurrenceId(prevRev.syntax, nextCursor.utf16Start)
        prevCursor = prevOccId !== null ? findByOccurrenceId(prevRev.syntax, prevOccId).cursor : null
        if (enclosingEffect && prevCursor && prevCursor.kindName !== nextCursor.kindName && prevCursor.target.kind === 'chunk') {
          let pSlot = prevCursor.slot
          while (prevCursor.target.parentDelta(pSlot) > 0) {
            pSlot -= prevCursor.target.parentDelta(pSlot)
            if (prevRev.syntax.kinds[prevCursor.target.kindId(pSlot)] === nextCursor.kindName) {
              prevOccId = prevCursor.target.occurrenceId(pSlot)
              prevCursor = findByOccurrenceId(prevRev.syntax, prevOccId).cursor
              break
            }
          }
        }
        if (enclosingEffect && prevCursor && prevCursor.kindName !== nextCursor.kindName) {
          prevCursor = null
        }
      }
      if (
        prevOccId !== null &&
        prevCursor &&
        prevCursor.utf16Start === nextCursor.utf16Start &&
        prevCursor.utf16Start <= prefix &&
        prevLen - prevCursor.utf16End <= suffix
      ) {
        const cached = lastProseTarget.get(container)
        const el = cached?.getAttribute('data-node-id') === String(prevOccId) && container.contains(cached)
          ? cached
          : findElementByAttrAtOffset(container, prevRev.syntax, 'data-node-id', String(prevOccId), prevCursor.utf16Start)
        if (el) return { targetEl: el, renderOccId: candidate }
      }
    }
    // Walk up to the enclosing rendered ancestor (e.g. multi-sibling edit inside a [box]/[quote])
    if (nextCursor.utf16Start === 0 && nextCursor.utf16End === nextLen) return null
    const parentOcc = nextCursor.utf16Start > 0
      ? findEnclosingRenderedOccurrenceId(nextRev.syntax, nextCursor.utf16Start - 1, false)
      : null
    if (parentOcc === null || parentOcc === candidate) return null
    candidate = parentOcc
  }
  return null
}

// ─── Text-leaf patch ────────────────────────────────────────────────────────
//
// A prose keystroke changes one text leaf and nothing else (see the
// `fast-prose` repair in DocumentRevision: no tag, bracket, newline or link
// marker can be involved). In folio mode every text leaf renders as its own
// `<span class="bb-line" data-bb-leaf="<occ>">`, so the only DOM that has to
// change is that span's text. Rendering the enclosing element to HTML,
// parsing it and morphing it against the live tree re-did the whole container
// on every key: a `[centre]` or `[box]` holding the page cost the page.

/** Characters that can change pairing, line structure or escaping semantics. */
const LEAF_SYNTAX_RE = /[\[\]\r\n@\\<>]/
/** Markers that can turn prose into a link (same as the fast-prose guard). */
const LEAF_RISKY_RE = /:\/\/|www\./i

interface TextLeafHit {
  readonly occId: OccurrenceId
  readonly start: number
  readonly end: number
}

/**
 * The plain text leaf covering `[from, to]`, or `null` when the range leaves
 * one leaf, the leaf is synthetic, or any ancestor renders its text as
 * something other than prose (`url`, `code`, media, titles…).
 */
function textLeafCovering(snapshot: VNextSyntaxSnapshot, from: number, to: number): TextLeafHit | null {
  const probes = from < to ? [from] : from > 0 ? [from, from - 1] : [from]
  for (const probe of probes) {
    const hit = textLeafAt(snapshot, probe)
    if (hit && hit.start <= from && to <= hit.end) return hit
  }
  return null
}

/** Effect tags whose painted output depends on their full descendant prose. */
const EFFECT_ANCESTOR_KINDS: ReadonlySet<string> = new Set([
  'gradient', 'grow', 'sinewave', 'rainbow', 'paint',
])

interface EffectAncestorHit {
  readonly occId: OccurrenceId
  readonly kind: EffectKind
  readonly start: number
  readonly end: number
  /** Present only for a flat single-leaf effect eligible for zero-parse in-place DOM patching. */
  readonly simple?: {
    readonly attrRaw: string
    readonly innerStart: number
    readonly innerEnd: number
    readonly leafOccId: OccurrenceId
  }
}

interface CachedEffectTarget {
  occId: OccurrenceId
  leafOccId: OccurrenceId
  targetEl: Element
  hostEl: Element
  attrRaw: string
  params: EffectParams
}

const lastEffectTarget = new WeakMap<HTMLElement, CachedEffectTarget>()

/**
 * @internal Hit counter & switch for the zero-parse in-place effect patcher.
 */
export const vnextEffectPatch = { enabled: true, hits: 0 }

function extractOpenAttrRaw(source: VNextDocumentRevision['source'], start: number, leading: number, attrText: string | undefined): string {
  if (attrText !== undefined) {
    return attrText.startsWith('=') ? attrText.slice(1) : attrText
  }
  if (leading <= 2) return ''
  const open = source.slice(start, start + leading)
  const eq = open.indexOf('=')
  return eq >= 0 && open.endsWith(']') ? open.slice(eq + 1, -1) : ''
}

/**
 * O(log N) lookup of the outermost enclosing effect (`gradient`, `rainbow`,
 * `grow`, `sinewave`, `paint`) covering `probe`, or `null` if none.
 */
function findOutermostEffectAt(
  snapshot: VNextSyntaxSnapshot,
  source: VNextDocumentRevision['source'],
  probe: number,
): EffectAncestorHit | null {
  const kinds = snapshot.kinds
  type Item = VNextSyntaxChunk | VNextContainerNode | VNextChildBranch
  let item = snapshot.root as Item
  let base = 0
  for (;;) {
    if (item.kind === 'container') {
      const k = kinds[item.kindId]
      if (EFFECT_ANCESTOR_KINDS.has(k)) {
        return {
          occId: item.occurrenceId,
          kind: k as EffectKind,
          start: base,
          end: base + item.utf16Width,
        }
      }
      const bodyStart: number = base + item.leading
      if (probe < bodyStart || probe >= bodyStart + item.body.utf16Width) return null
      item = item.body
      base = bodyStart
      continue
    }
    if (item.kind === 'branch') {
      let off = base
      let next: Item | null = null
      for (const child of item.children) {
        const end = off + child.utf16Width
        if (probe < end) { next = child; break }
        off = end
      }
      if (!next) return null
      item = next
      base = off
      continue
    }
    const chunk: VNextSyntaxChunk = item
    const slot = chunk.findSlotAtLocalOffset(probe - base)
    if (slot < 0) return null
    let outermost = -1
    for (let cur = slot; ;) {
      if (EFFECT_ANCESTOR_KINDS.has(kinds[chunk.kindId(cur)])) outermost = cur
      const pd = chunk.parentDelta(cur)
      if (pd === 0) break
      cur -= pd
    }
    if (outermost < 0) return null
    const k = kinds[chunk.kindId(outermost)] as EffectKind
    const start = base + chunk.startDelta(outermost)
    const width = chunk.width(outermost)
    const occId = chunk.occurrenceId(outermost)
    if (
      chunk.subtreeSize(outermost) === 2 &&
      kinds[chunk.kindId(outermost + 1)] === 'text' &&
      chunk.syntheticText(outermost + 1) === undefined
    ) {
      const leading = chunk.leading(outermost)
      const trailing = chunk.trailing(outermost)
      const attrRaw = extractOpenAttrRaw(source, start, leading, chunk.attrText(outermost))
      return {
        occId,
        kind: k,
        start,
        end: start + width,
        simple: {
          attrRaw,
          innerStart: start + leading,
          innerEnd: start + width - trailing,
          leafOccId: chunk.occurrenceId(outermost + 1),
        },
      }
    }
    return { occId, kind: k, start, end: start + width }
  }
}

/**
 * Zero-parse, zero-`<template>` in-place DOM patcher for flat single-leaf
 * effects (`[gradient]`, `[rainbow]`, `[grow]`, `[sinewave]`, `[paint]`).
 *
 * Re-evaluates `EffectMath.evaluateEffect` directly on the live source slice
 * (caching parsed `EffectParams` per effect) and reuses existing `<span>` and
 * `Text` nodes in place without invoking the browser's HTML parser.
 */
function patchSimpleEffectInPlace(
  container: HTMLElement,
  rev: VNextDocumentRevision,
  hit: EffectAncestorHit,
  renderOptions: VNextRenderOptions,
): boolean {
  if (!vnextEffectPatch.enabled || !hit.simple) return false
  const { attrRaw, innerStart, innerEnd, leafOccId } = hit.simple
  const innerText = rev.source.slice(innerStart, innerEnd)
  // Multi-line effects emit `<br>` and trailing ZWSP tails — let the surgical
  // subtree morph handle those cleanly.
  if (innerText.includes('\n') || innerText.includes('\r')) return false

  let cached = lastEffectTarget.get(container)
  let targetEl: Element | null = null
  let hostEl: Element | null = null
  let params: EffectParams

  if (
    cached &&
    cached.occId === hit.occId &&
    cached.leafOccId === leafOccId &&
    container.contains(cached.hostEl)
  ) {
    targetEl = cached.targetEl
    hostEl = cached.hostEl
    params = cached.attrRaw === attrRaw ? cached.params : parseEffectParams(attrRaw)
  } else {
    targetEl = findElementByAttrAtOffset(container, rev.syntax, 'data-node-id', String(hit.occId), hit.start)
    if (!targetEl || !targetEl.classList.contains('bbcode-effect')) return false
    if (renderOptions.folioMode) {
      const first = targetEl.firstElementChild
      if (!first || first.getAttribute('data-bb-leaf') !== String(leafOccId)) return false
      hostEl = first
    } else {
      hostEl = targetEl
    }
    params = parseEffectParams(attrRaw)
  }

  // Only a render from the page down knows the colour below it.
  if (showsUnder(hit.kind, params)) return false
  const segments = evaluateEffect(innerText, hit.kind, params)
  const doc = container.ownerDocument
  let cursor: ChildNode | null = hostEl.firstChild

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const nextColor = seg.color ?? ''
    const nextSize = seg.size ? `${seg.size}%` : ''
    if (nextColor || nextSize) {
      let span: HTMLSpanElement & { __vnextColor?: string; __vnextSize?: string }
      if (cursor && cursor.nodeType === 1 && (cursor as Element).tagName === 'SPAN') {
        span = cursor as HTMLSpanElement & { __vnextColor?: string; __vnextSize?: string }
        cursor = cursor.nextSibling
      } else {
        span = doc.createElement('span') as HTMLSpanElement & { __vnextColor?: string; __vnextSize?: string }
        if (cursor) {
          const next = cursor.nextSibling
          hostEl.replaceChild(span, cursor)
          cursor = next
        } else {
          hostEl.appendChild(span)
        }
      }
      if (span.__vnextColor !== nextColor) {
        span.style.color = nextColor
        span.__vnextColor = nextColor
      }
      if (span.__vnextSize !== nextSize) {
        span.style.fontSize = nextSize
        span.__vnextSize = nextSize
      }
      const only = span.firstChild
      if (only && only === span.lastChild && only.nodeType === 3) {
        if ((only as Text).data !== seg.text) (only as Text).data = seg.text
      } else {
        span.textContent = seg.text
      }
    } else {
      if (cursor && cursor.nodeType === 3) {
        if ((cursor as Text).data !== seg.text) (cursor as Text).data = seg.text
        cursor = cursor.nextSibling
      } else {
        const textNode = doc.createTextNode(seg.text)
        if (cursor) {
          const next = cursor.nextSibling
          hostEl.replaceChild(textNode, cursor)
          cursor = next
        } else {
          hostEl.appendChild(textNode)
        }
      }
    }
  }

  while (cursor) {
    const next = cursor.nextSibling
    hostEl.removeChild(cursor)
    cursor = next
  }

  lastEffectTarget.set(container, {
    occId: hit.occId,
    leafOccId,
    targetEl,
    hostEl,
    attrRaw,
    params,
  })
  vnextEffectPatch.hits++
  return true
}

function textLeafAt(snapshot: VNextSyntaxSnapshot, probe: number): TextLeafHit | null {
  const kinds = snapshot.kinds
  type Item = VNextSyntaxChunk | VNextContainerNode | VNextChildBranch
  let item = snapshot.root as Item
  let base = 0
  for (;;) {
    if (item.kind === 'container') {
      const k = kinds[item.kindId]
      if (UNSAFE_PROSE_ANCESTORS.has(k) || EFFECT_ANCESTOR_KINDS.has(k)) return null
      const bodyStart: number = base + item.leading
      if (probe < bodyStart || probe >= bodyStart + item.body.utf16Width) return null
      item = item.body
      base = bodyStart
      continue
    }
    if (item.kind === 'branch') {
      let off = base
      let next: Item | null = null
      for (const child of item.children) {
        const end = off + child.utf16Width
        if (probe < end) { next = child; break }
        off = end
      }
      if (!next) return null
      item = next
      base = off
      continue
    }
    const chunk: VNextSyntaxChunk = item
    const slot = chunk.findSlotAtLocalOffset(probe - base)
    if (slot < 0 || chunk.subtreeSize(slot) !== 1) return null
    if (kinds[chunk.kindId(slot)] !== 'text' || chunk.syntheticText(slot) !== undefined) return null
    for (let cur = slot; chunk.parentDelta(cur) > 0;) {
      cur -= chunk.parentDelta(cur)
      const k = kinds[chunk.kindId(cur)]
      if (UNSAFE_PROSE_ANCESTORS.has(k) || EFFECT_ANCESTOR_KINDS.has(k)) return null
    }
    const start = base + chunk.startDelta(slot)
    return { occId: chunk.occurrenceId(slot), start, end: start + chunk.width(slot) }
  }
}

const lastLeafTarget = new WeakMap<HTMLElement, Element>()

/**
 * @internal The text-leaf path's switch and hit counter, for tests, benches
 * and as a kill switch: with `enabled` off every edit takes the enclosing
 * element path, exactly as before the leaf path existed.
 */
export const vnextLeafPatch = { enabled: true, hits: 0 }

/**
 * Rewrites one leaf span from the leaf's own render. Returns `false`, having
 * touched nothing, when the span is not mounted or the render is not the
 * single plain leaf span this path expects.
 */
function patchTextLeaf(
  container: HTMLElement,
  rev: VNextDocumentRevision,
  leaf: TextLeafHit,
  renderOptions: VNextRenderOptions,
): boolean {
  if (!vnextLeafPatch.enabled) return false
  const key = String(leaf.occId)
  const cached = lastLeafTarget.get(container)
  const el = cached && cached.getAttribute('data-bb-leaf') === key && container.contains(cached)
    ? cached
    : findElementByAttrAtOffset(container, rev.syntax, 'data-bb-leaf', key, leaf.start)
  if (!el) return false

  const html = renderVNextDocumentHtml(rev.syntax, rev.source, {
    ...renderOptions,
    revision: rev,
    emitOccurrenceIds: true,
    emitNodeIds: true,
    onlyOccurrenceId: leaf.occId,
  })
  const open = `<span class="bb-line" data-node-id="${key}" data-bb-leaf="${key}">`
  if (!html.startsWith(open) || !html.endsWith('</span>')) return false
  const inner = html.slice(open.length, -'</span>'.length)

  if (!inner.includes('<') && !inner.includes('&')) {
    // Plain text: the escaped form IS the text. Write the Text node in place.
    const only = el.firstChild
    if (only && only === el.lastChild && only.nodeType === 3) {
      if ((only as Text).data !== inner) (only as Text).data = inner
    } else {
      el.textContent = inner
    }
  } else {
    if (inner.includes('<')) {
      // Markup inside the leaf (autolinked text): make sure the render was
      // the one span and nothing after it.
      const tpl = container.ownerDocument.createElement('template')
      tpl.innerHTML = html
      if (tpl.content.childNodes.length !== 1) return false
    }
    if (el.innerHTML !== inner) el.innerHTML = inner
  }
  lastLeafTarget.set(container, el)
  vnextLeafPatch.hits++
  return true
}

/**
 * Several revisions coalesced into one frame (a held key): the change between
 * them is a leaf patch when both sides agree it lives inside the same plain
 * text leaf, and neither side's leaf text holds anything that could have
 * changed pairing, lines or links on the way.
 */
function leafAcrossRevisions(
  prevRev: VNextDocumentRevision,
  rev: VNextDocumentRevision,
  prefix: number,
  suffix: number,
): TextLeafHit | null {
  const prevLen = prevRev.source.utf16Length
  const nextLen = rev.source.utf16Length
  const next = textLeafCovering(rev.syntax, prefix, nextLen - suffix)
  if (!next) return null
  const prev = textLeafCovering(prevRev.syntax, prefix, prevLen - suffix)
  if (!prev || prev.occId !== next.occId || prev.start !== next.start) return null
  if (prev.end - prev.start + (nextLen - prevLen) !== next.end - next.start) return null
  for (const [r, hit] of [[prevRev, prev], [rev, next]] as const) {
    const text = r.source.slice(hit.start, hit.end)
    if (LEAF_SYNTAX_RE.test(text) || LEAF_RISKY_RE.test(text)) return null
  }
  return next
}

/**
 * Delta-driven fast-prose & multi-revision surgical DOM patcher (zero
 * `<div data-vnext-block>` wrappers, zero full-document HTML render, zero
 * full-document DOM morph).
 *
 * Handles both single-edit `fast-prose` deltas and multi-revision coalesced
 * bursts / paste / undo-redo / inline structural edits by diffing the
 * immutable persistent syntax trees (`prevRev` vs `rev`) in O(log N).
 *
 * Returns `true` when the surgical patch succeeded, or `false` to fall back
 * cleanly to a full render (e.g. root-level bare text or multi-sibling edits).
 */
export function tryPatchVNextFastProse(
  container: HTMLElement,
  rev: VNextDocumentRevision,
  delta: BackendRevisionDelta | null | undefined,
  renderOptions: VNextRenderOptions = {},
  previous?: VNextDocumentRevision | VNextChildBranch,
): boolean {
  if (container.childNodes.length === 0) return false
  const win = renderOptions.windowRange
  const prevRev = previous && 'syntax' in previous ? previous : undefined
  const previousPrefix = prevRev ? prevRev.syntax.root.body : (previous as VNextChildBranch | undefined)
  // Coalesced frames can span several revisions. Shared immutable branches
  // prove the entire mounted prefix is unchanged even without a direct delta.
  if (win?.start === 0 && win.end > 0 && previousPrefix &&
      samePrefix(previousPrefix, rev.syntax.root.body, win.end)) return true

  let targetEl: Element | null = null
  let renderOccId: OccurrenceId | null = null
  if (delta?.repairScope === 'fast-prose' && delta.utf16Edits.length === 1) {
    const edit = delta.utf16Edits[0]
    // Check if the edit lives inside an effect (`[gradient]`, `[rainbow]`, …):
    // flat effects patch in-place with zero HTML parsing; nested/multi-line
    // effects re-render ONLY the outermost enclosing effect subtree.
    const effect = findOutermostEffectAt(rev.syntax, rev.source, edit.start)
    if (effect) {
      if (patchSimpleEffectInPlace(container, rev, effect, renderOptions)) return true
      const cached = lastProseTarget.get(container)
      targetEl = cached?.getAttribute('data-node-id') === String(effect.occId) && container.contains(cached)
        ? cached
        : findElementByAttrAtOffset(container, rev.syntax, 'data-node-id', String(effect.occId), effect.start)
      if (!targetEl) {
        return !!win && edit.start >= win.end && win.start === 0
      }
      renderOccId = effect.occId
    } else {
      // The repair already proved the edit stays inside one plain prose leaf.
      const leaf = textLeafCovering(rev.syntax, edit.start, edit.start + edit.insertedText.length)
      if (leaf && patchTextLeaf(container, rev, leaf, renderOptions)) return true
      const occId = findEnclosingRenderedOccurrenceId(rev.syntax, edit.start)
      if (occId === null) return false
      const cached = lastProseTarget.get(container)
      targetEl = cached?.getAttribute('data-node-id') === String(occId) && container.contains(cached)
        ? cached
        : findElementByAttrAtOffset(container, rev.syntax, 'data-node-id', String(occId), edit.start)
      if (!targetEl) {
        return !!win && edit.start >= win.end && win.start === 0
      }
      renderOccId = occId
    }
  } else if (prevRev) {
    const prevLen = prevRev.source.utf16Length
    const nextLen = rev.source.utf16Length
    const prefix = commonEdgeNodes(prevRev.syntax.root.body, rev.syntax.root.body, 0, 0, prevRev, rev, false)
    if (win?.start === 0 && win.end > 0 && prefix >= win.end) return true
    let suffix = commonEdgeNodes(prevRev.syntax.root.body, rev.syntax.root.body, prevLen, nextLen, prevRev, rev, true)
    const maxCommon = Math.min(prevLen, nextLen)
    if (prefix + suffix > maxCommon) suffix = maxCommon - prefix
    if (prefix === prevLen && prefix === nextLen) return true
    const effect = findOutermostEffectAt(rev.syntax, rev.source, prefix)
    if (
      effect?.simple &&
      effect.start <= prefix &&
      nextLen - effect.end <= suffix &&
      patchSimpleEffectInPlace(container, rev, effect, renderOptions)
    ) {
      return true
    }
    const leaf = effect ? null : leafAcrossRevisions(prevRev, rev, prefix, suffix)
    if (leaf && patchTextLeaf(container, rev, leaf, renderOptions)) return true
    const matched = findSingleEnclosingPatchedTarget(prevRev, rev, prefix, suffix, container)
    if (matched === null) {
      return trySpliceTopLevelRange(container, prevRev, rev, prefix, suffix, renderOptions)
    }
    targetEl = matched.targetEl
    renderOccId = matched.renderOccId
  } else {
    return false
  }
  if (!targetEl || renderOccId === null) return false
  // osu! draws the text before the first `[*]` as a list of its own, so that
  // `[list]` is two elements: the one with its id is not all there is to replace.
  if (targetEl.previousElementSibling?.classList.contains('bbcode__list-title')) return false

  const subtreeHtml = renderVNextDocumentHtml(rev.syntax, rev.source, {
    ...renderOptions,
    revision: rev,
    emitOccurrenceIds: true,
    emitNodeIds: true,
    onlyOccurrenceId: renderOccId,
  })
  if (!subtreeHtml) return false

  const tpl = container.ownerDocument.createElement('template')
  tpl.innerHTML = subtreeHtml
  if (tpl.content.childElementCount !== 1) return false
  const nextEl = tpl.content.firstElementChild
  if (!nextEl || nextEl.tagName !== targetEl.tagName) return false

  lastProseTarget.set(container, targetEl)
  syncElementAttributes(targetEl, nextEl)
  morphNodeList(targetEl, nextEl)
  return true
}
