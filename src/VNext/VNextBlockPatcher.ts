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
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { findEnclosingRenderedOccurrenceId } from './SyntaxCursor'
import { VNextChildBranch, VNextContainerNode, VNextSyntaxChunk } from './SyntaxSnapshot'
import { renderVNextDocumentHtml, type VNextRenderOptions } from './VNextRenderer'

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
    if (attr.name === 'class' && preservedClasses.length > 0) {
      const merged = preservedClasses.join(' ')
      if (oldEl.getAttribute('class') !== merged) {
        oldEl.setAttribute('class', merged)
        mutations++
      }
      continue
    }
    if (!newEl.hasAttribute(attr.name)) {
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

function morphNodeList(targetParent: Node, sourceParent: Node): number {
  let mutations = 0
  const targetKids = Array.from(targetParent.childNodes)
  const sourceKids = Array.from(sourceParent.childNodes)
  const commonLen = Math.min(targetKids.length, sourceKids.length)

  for (let i = 0; i < commonLen; i++) {
    const oldNode = targetKids[i]
    const newNode = sourceKids[i]
    if (oldNode.nodeType === 3 /* TEXT_NODE */ && newNode.nodeType === 3) {
      if (oldNode.nodeValue !== newNode.nodeValue) {
        oldNode.nodeValue = newNode.nodeValue
        mutations++
      }
      continue
    }
    if (oldNode.nodeType === 1 /* ELEMENT_NODE */ && newNode.nodeType === 1) {
      const oldEl = oldNode as Element
      const newEl = newNode as Element
      if (oldEl.tagName === newEl.tagName) {
        const tag = oldEl.tagName
        // Preserve active <audio> / <img> elements completely when src matches (zero reload/playback reset!)
        if ((tag === 'AUDIO' || tag === 'IMG') && oldEl.getAttribute('src') === newEl.getAttribute('src')) {
          continue
        }
        // Sync changed attributes while preserving interactive runtime attributes (e.g. <details open>, .js-spoilerbox--open, cursor-highlight)
        mutations += syncElementAttributes(oldEl, newEl)
        mutations += morphNodeList(oldEl, newEl)
        continue
      }
    }
    targetParent.replaceChild(newNode.cloneNode(true), oldNode)
    mutations++
  }

  for (let i = commonLen; i < sourceKids.length; i++) {
    targetParent.appendChild(sourceKids[i].cloneNode(true))
    mutations++
  }
  for (let i = targetKids.length - 1; i >= commonLen; i--) {
    targetParent.removeChild(targetKids[i])
    mutations++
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

const containerStates = new WeakMap<HTMLElement, ContainerPatchState>()

/**
 * Collect top-level block descriptors directly from `VNextSyntaxSnapshot.root.body`
 * in O(top-level blocks) without materializing RedNode or GreenNode.
 */
function collectTopLevelBlocks(rev: VNextDocumentRevision): TopLevelBlockDescriptor[] {
  const out: TopLevelBlockDescriptor[] = []
  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
    if (item.kind === 'branch') {
      let off = baseOff
      for (let i = 0; i < item.children.length; i++) {
        visit(item.children[i], off)
        off += item.children[i].utf16Width
      }
      return
    }
    if (item.kind === 'container') {
      const occId = item.occurrenceId
      out.push({ occId, start: baseOff, end: baseOff + item.utf16Width, key: `occ-${occId}` })
      return
    }
    // Chunk: top-level rows are the ones with parentDelta === 0
    for (let slot = 0; slot < item.rowCount; slot++) {
      if (item.parentDelta(slot) !== 0) continue
      const s = baseOff + item.startDelta(slot)
      const w = item.width(slot)
      const occId = item.occurrenceId(slot)
      out.push({ occId, start: s, end: s + w, key: `occ-${occId}` })
    }
  }
  visit(rev.syntax.root.body, rev.syntax.root.leading)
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
  const blocks = collectTopLevelBlocks(rev)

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

  // First mount or forced rebuild: render each top-level block into keyed wrappers
  if (!prevState || prevState.blocks.length === 0) {
    const tRender0 = performance.now()
    const fullHtml = renderVNextDocumentHtml(rev.syntax, rev.source, {
      ...options?.renderOptions,
      emitOccurrenceIds: true,
    })
    const renderMs = performance.now() - tRender0

    // Parse full HTML into a template and partition or mount keyed block wrappers
    const nextEntries: MountedBlockEntry[] = []
    const nextByKey = new Map<string, MountedBlockEntry>()
    const frag = doc.createDocumentFragment()

    // If single-block or flat content, mount per-block wrappers cleanly
    if (blocks.length <= 1) {
      const b = blocks[0] ?? { occId: rev.syntax.root.occurrenceId, start: 0, end: rev.source.utf16Length, key: `occ-${rev.syntax.root.occurrenceId}` }
      const el = createBlockWrapper(doc, b.key, b.occId, fullHtml)
      frag.appendChild(el)
      const entry: MountedBlockEntry = { key: b.key, occId: b.occId, element: el, html: fullHtml }
      nextEntries.push(entry)
      nextByKey.set(b.key, entry)
    } else {
      for (const b of blocks) {
        const html = renderVNextBlockHtml(rev, b, options?.renderOptions)
        const el = createBlockWrapper(doc, b.key, b.occId, html)
        frag.appendChild(el)
        const entry: MountedBlockEntry = { key: b.key, occId: b.occId, element: el, html }
        nextEntries.push(entry)
        nextByKey.set(b.key, entry)
      }
    }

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
  const unusedByHtml = new Map<string, MountedBlockEntry[]>()
  for (const old of prevState.blocks) {
    if (reservedKeys.has(old.key)) continue
    const q = unusedByHtml.get(old.html) ?? []
    q.push(old)
    unusedByHtml.set(old.html, q)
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
    const nextHtml = renderVNextBlockHtml(rev, b, options?.renderOptions)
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
      const candidates = unusedByHtml.get(nextHtml)
      let adopted: MountedBlockEntry | undefined
      while (candidates && candidates.length > 0) {
        const cand = candidates.shift()!
        if (!retainedElements.has(cand.element)) {
          adopted = cand
          break
        }
      }
      if (adopted) {
        retainedElements.add(adopted.element)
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

/**
 * Render one top-level block slice using the canonical vNext renderer on a
 * lightweight single-block revision (preserves exact dialect/theme/box/audio markup).
 */
function renderVNextBlockHtml(
  rev: VNextDocumentRevision,
  block: TopLevelBlockDescriptor,
  options?: VNextRenderOptions,
): string {
  const slice = rev.source.slice(block.start, block.end)
  if (!slice) return ''
  // Render just the slice via createDocumentRevision-free fast path when single block
  if (block.start === 0 && block.end === rev.source.utf16Length) {
    return renderVNextDocumentHtml(rev.syntax, rev.source, {
      ...options,
      revision: rev,
      emitOccurrenceIds: true,
    })
  }
  // Sub-slice render using the same dialect config so [box], [audio], [color] etc. match 100%
  const subRev = createDocumentRevision(slice, rev.dialectConfig, rev.syntax.config)
  return renderVNextDocumentHtml(subRev.syntax, subRev.source, {
    ...options,
    revision: subRev,
    emitOccurrenceIds: true,
  })
}

export function clearVNextPatchState(container: HTMLElement): void {
  containerStates.delete(container)
}

/**
 * Delta-driven fast-prose DOM patcher (zero `<div data-vnext-block>` wrappers,
 * zero full-document HTML render, zero full-document DOM morph).
 *
 * When `delta.repairScope === 'fast-prose'`, vNext preserved every `OccurrenceId`
 * and only mutated a text leaf without changing any structural tag or newline-eating
 * boundary. We locate the single enclosing `[data-node-id="${occId}"]` in O(log N),
 * render ONLY that subtree via `onlyOccurrenceId`, and morph ONLY that element
 * in-place — preserving `<details open>`, `.js-spoilerbox--open`, `<audio>`, `<img>`,
 * scroll position, and active selection outside the edited node.
 *
 * Returns `true` when the fast patch succeeded, or `false` to fall back cleanly to
 * a full render (e.g. root-level bare text or structural edits).
 */
export function tryPatchVNextFastProse(
  container: HTMLElement,
  rev: VNextDocumentRevision,
  delta: BackendRevisionDelta | null | undefined,
  renderOptions: VNextRenderOptions = {},
): boolean {
  if (!delta || delta.repairScope !== 'fast-prose' || delta.utf16Edits.length !== 1) return false
  if (container.childNodes.length === 0) return false
  const edit = delta.utf16Edits[0]
  const occId = findEnclosingRenderedOccurrenceId(rev.syntax, edit.start)
  if (occId === null) return false

  const targetEl = container.querySelector(`[data-node-id="${occId}"]`)
  if (!targetEl) return false

  const subtreeHtml = renderVNextDocumentHtml(rev.syntax, rev.source, {
    ...renderOptions,
    revision: rev,
    emitOccurrenceIds: true,
    emitNodeIds: true,
    onlyOccurrenceId: occId,
  })
  if (!subtreeHtml) return false

  const tpl = container.ownerDocument.createElement('template')
  tpl.innerHTML = subtreeHtml
  if (tpl.content.childElementCount !== 1) return false
  const nextEl = tpl.content.firstElementChild
  if (!nextEl || nextEl.tagName !== targetEl.tagName) return false

  syncElementAttributes(targetEl, nextEl)
  morphNodeList(targetEl, nextEl)
  return true
}
