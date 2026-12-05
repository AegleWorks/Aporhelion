/**
 * DocumentEngine — BlockPatcher
 *
 * Incremental rendering for the HTML preview.
 *
 * The naive path — `renderToHTML(root)` + `morphHTML(container, html)` on every
 * keystroke — re-serializes the ENTIRE document to a string and, worse, makes
 * the browser re-parse that whole string (`template.innerHTML`) even when only
 * one character changed. Profiled on an 18.5 KB document: `morphHTML` ≈ 29.8 ms
 * per keystroke, of which ~27 ms is the full-HTML parse (morph ≈ baseline
 * `innerHTML=`). The parser itself is ~0.5 ms.
 *
 * This module makes the DOM update O(changed block) instead of O(document):
 *
 *   - The document's top-level children are the independent "blocks".
 *   - With stable `data-node-id`s (see `preserveNodeIds`) a block that did not
 *     change renders to the SAME html string, or is even the SAME RedNode
 *     object (red-subtree reuse). Either way we can detect "unchanged" without
 *     touching the DOM.
 *   - Only changed blocks are re-rendered and re-morphed, in place, keyed by
 *     their element.
 *   - Structural edits — a block inserted, removed or reordered (Enter,
 *     backspace between blocks, moving a block in the visual builder) — are
 *     reconciled BY KEY too. The stable ids let us insert/remove/move ONLY the
 *     affected elements, so every untouched block keeps its DOM identity and
 *     runtime state (an open `<details>`, media playback). When the edit
 *     script adds more blocks than the previous document had (a whole new
 *     document patched into the same container, ids regenerated en masse) we
 *     fall back to a full rebuild: one `innerHTML` parse beats N per-block
 *     ones.
 *
 * DOM alignment — "runs": a top-level block may render to an element, to a
 * bare text node (`text`, osu `spacing`/`empty_line` quirks) or to nothing
 * (`''`, an empty text leaf). Two adjacent bare-text blocks are merged into a
 * single text node by the HTML parser, so a block↔node 1:1 pairing would
 * silently misalign after such a merge. The reconciliation therefore works on
 * RUNS: consecutive bare-text blocks form one "text run" that maps to exactly
 * one text node (mirroring the parser), and element blocks are their own runs.
 * The run list is the exact 1:1 mirror of `container.childNodes`.
 */

import { RedNode } from '../Syntax/RedNode'
import type { GreenNode } from '../Syntax/GreenNode'
import { diffRedSumTrees } from '../Syntax/ChildSumTree'
import { isPlainBlock, isPlainDocument } from '../Syntax/PlainBlocks'
import {
  getBlockWindow, getBlockWindowRoot, getMountedBlockReplay, getMountedBlockSplice, hasOnlyLiteralEditsSince,
  isBlockReplay, rebaseBlockWindow, type BlockSplice, type BlockWindow,
} from '../Incremental/BlockSplice'
import { HTMLRenderer } from './HTMLRenderer'
import { morphHTML, morphTemplateElement } from './DOMMorpher'
import { patchEditableRun } from './EditableRunPatch'
import { RunSumTree, type RunEntry } from './RunSumTree'
import { TEXT_LEAF_ATTR } from './domMarkers'
import { findPreviewTextLeafIn, rekeyPreviewTextLeaf } from './PreviewTextLeaves'
import { isNewlineNode } from './terminalLine'
import { breaksLine, LINE_ID_PREFIX } from '../Semantic/lines'
import { commonPrefixSuffix } from '../Utils/textDiff'
import type { TextChangeRange } from '../Incremental/ChangeTracker'
import { residentPreviewFor, type ResidentPreviewIds } from '../Syntax/ResidentPreview'
import { residentChildRow, residentRowReader, type ResidentSyntax } from '../Syntax/ResidentSyntax'
import type { SourceReader } from '../Source/EditedText'

export interface PatchBlocksOptions {
  /** Renderer used to serialize blocks. Defaults to a shared HTMLRenderer. */
  renderer?: HTMLRenderer
  /** Called when a block fails to morph; the caller can log it. */
  onError?: (err: unknown) => void
  /**
   * The source range of the edit that produced `rootNode`, if known.
   *
   * Lets the patcher reconcile ONLY the runs overlapping the edit (O(edit))
   * instead of walking the whole document — the difference between ~2ms and
   * ~100ms per keystroke on a 500k-character document. Coordinates are in
   * new-source space with the old end kept separately; see `TextChangeRange`.
   * When omitted, the patcher falls back to the full keyed reconcile — and it
   * also reads the range attached to the root by `DocumentModel`. `null`
   * says "no range" outright — the full keyed reconcile, whatever the root
   * carries (a view that skipped versions cannot trust the last edit's range).
   */
  change?: TextChangeRange | null
  /**
   * Minimum top-level blocks for the windowed path to run; below it the full
   * keyed walk is cheaper than the windowed bookkeeping. Defaults to
   * `MIN_WINDOWED_BLOCKS` (200). Tests force `0` to exercise the windowed
   * path on small documents.
   */
  minWindowedBlocks?: number
  /** If true, forces a full rebuild of the container instead of incremental patching. */
  forceRebuild?: boolean
}

export interface PatchBlocksStats {
  /** Which path was taken. */
  mode: 'full' | 'blocks'
  /** Number of top-level blocks. */
  total: number
  /** Blocks whose DOM was actually updated (0 = nothing changed). */
  patched: number
  /** True when the windowed (O(edit)) reconcile ran, not the full keyed walk. */
  windowed?: boolean
}

/** How a top-level block renders: an element, bare text, or nothing. */
type RunKind = 'element' | 'text' | 'none'

/** A DOM-level unit: one element block, or consecutive bare-text blocks. */
interface PatchRun {
  /** Stable key — the first block's id. */
  key: string
  kind: 'element' | 'text'
  /** Rendered output of the whole run (concatenated for text runs). */
  html: string
  /** Block keys composing the run (1 for element runs). */
  blockKeys: string[]
  /** The run's first block, for content morphing. */
  node: RedNode
  /** The run was verified to contain just this literal text node. */
  literalText?: Text
  /** HTML is deliberately dropped after a direct edit to marked text leaves. */
  textAnchor?: { rank: number; element: Element }
  /**
   * Block-list indices spanned by the run (`blockTo` exclusive), used by the
   * windowed reconcile to locate runs by CHURN (block identity) instead of
   * source spans — spans would force a lazy-shift materialization on every
   * displaced block (see `RedNode.setStart`).
   */
  blockFrom: number
  blockTo: number
}

interface PatchCache {
  /** Ordered block keys from the previous patch. */
  lastKeys: string[]
  /**
   * Accumulated set of every block key ever patched into this container.
   *
   * Used by the `added` heuristic in `patchBlocksInto` WITHOUT rebuilding a
   * Set from `lastKeys` on every keystroke. Growing it (new keys get added as
   * they appear) keeps the guard O(keys) but with a plain `has` per block
   * (~µs) instead of an 80k-entry Set construction (~80ms on the big doc).
   * It is deliberately cumulative: a key that disappears from the doc stays
   * in the set, which is exactly right — the heuristic only asks "was this
   * key ever here?" for the previous document, and stale-but-true entries
   * only ever make `added` smaller, never larger. It is rebuilt when it
   * grows past 2× the live document (see the prune in `reconcileKeyed`).
   */
  lastKeySet: Set<string>
  /** Last RedNode per block key — reference equality skips unchanged blocks. */
  lastNode: Map<string, RedNode>
  /** Last rendered html per block key. */
  lastHtml: Map<string, string>
  /** Last render classification per block key. */
  lastClass: Map<string, RunKind>
  /** Ordered runs from the previous patch — the 1:1 mirror of childNodes (lazy when `runTree` is active). */
  lastRuns: PatchRun[]
  /** Persistent B-Tree over DOM runs & empty slots for O(log B + Δ) rich-document patching. */
  runTree: RunSumTree | null
  /** False after a RunSumTree fast-path edit skipped O(B) legacy array/map maintenance. */
  legacySynced: boolean
  renderedRoot: GreenNode | null
  /** Last painted Red root, enabling O(log₆₄ B) `diffRedSumTrees` when no `change` range was attached. */
  renderedRedRoot: RedNode | null
  renderedWindow?: BlockWindow
  renderer: HTMLRenderer | null
  sourceStart: number
  plainRenderer: HTMLRenderer | null
  idMode: typeof HTMLRenderer.idMode
}

const caches = new WeakMap<HTMLElement, PatchCache>()
interface ResidentPaint {
  readonly green: GreenNode
  readonly total: number
  readonly renderer: HTMLRenderer
  readonly idMode: typeof HTMLRenderer.idMode
  readonly window?: BlockWindow
  readonly syntax: ResidentSyntax
  readonly source: SourceReader
}
const residentPaints = new WeakMap<HTMLElement, ResidentPaint>()

/**
 * ¿Está encendido el volcado verboso? (`globalThis.__BP_DEBUG__ = true`)
 *
 * Imprime por consola el detalle de la reconciliación por ventana. Es caro:
 * sirve para leer un caso a mano, NO para medir con él encendido.
 */
function BP_DEBUG(): boolean {
  return (globalThis as { __BP_DEBUG__?: boolean }).__BP_DEBUG__ === true
}

/**
 * Deja constancia de POR QUÉ `patchBlocksInto` tomó el camino que tomó, en
 * `globalThis.__BP_LAST__` (`globalThis.__BP_TRACE__ = true` para encenderlo).
 *
 * Va aparte del volcado verboso a propósito: esta traza es UNA asignación por
 * parcheo, así que se puede dejar encendida MIENTRAS SE MIDE sin falsear la
 * medida, que es justo cuando hace falta.
 *
 * Existe porque "¿por qué esto no usó el camino incremental?" es cara de
 * contestar desde fuera: el bundle está minificado, `patchBlocksInto` devuelve
 * `mode` pero no el motivo, y quien lo llama (el preview) tira las
 * estadísticas. Diagnosticar la caída a `fullRebuild` por tecla en el
 * documento de 547 KB costó desminificar a mano una función dentro de una
 * línea de 75.000 caracteres; con esto se lee `__BP_LAST__` y ya está.
 *
 * Coste apagada: una comparación de identidad por parcheo.
 */
function bpTrace(reason: Record<string, unknown>): void {
  if ((globalThis as { __BP_TRACE__?: boolean }).__BP_TRACE__ === true) {
    ;(globalThis as { __BP_LAST__?: unknown }).__BP_LAST__ = reason
  }
}

/**
 * Evict `container` from the patch cache so the next patch rebuilds afresh.
 */
export function clearPatchCache(container: HTMLElement): void {
  // Contador de invalidaciones bajo la misma traza barata: "cuántas veces se
  // tira la caché por pulsación" es la pregunta que destapó el fullRebuild por
  // tecla, y no se puede contestar desde fuera del módulo.
  if ((globalThis as { __BP_TRACE__?: boolean }).__BP_TRACE__ === true) {
    const g = globalThis as { __BP_CLEARS__?: number }
    g.__BP_CLEARS__ = (g.__BP_CLEARS__ ?? 0) + 1
  }
  caches.delete(container)
  residentPaints.delete(container)
}

const defaultRenderer = new HTMLRenderer()

function getCache(container: HTMLElement): PatchCache {
  let cache = caches.get(container)
  if (!cache) {
    cache = {
      lastKeys: [],
      lastKeySet: new Set(),
      lastNode: new Map(),
      lastHtml: new Map(),
      lastClass: new Map(),
      lastRuns: [],
      runTree: null,
      legacySynced: true,
      renderedRoot: null,
      renderedRedRoot: null,
      renderer: null,
      sourceStart: 0,
      plainRenderer: null,
      idMode: HTMLRenderer.idMode,
    }
    caches.set(container, cache)
  }
  return cache
}

/** Stable key for a top-level block: its node id, or a positional one when id-less. */
function blockKey(node: RedNode, index: number): string {
  return node.id ?? `__block_${index}`
}

/**
 * Blocks whose HTML is NOT a function of the node alone.
 *
 * A newline leaf renders `<br>` or nothing depending on which tags surround
 * it — `[/box]\n` loses the newline, `text\n` keeps it (see
 * `HTMLRenderer.isNewlineSwallowed`). The block cache is keyed by node
 * identity, so reordering blocks without touching them keeps every id and
 * every cached fragment while changing what the newlines between them mean.
 * Re-rendering them unconditionally costs a couple of sibling hops and keeps
 * the patched DOM equal to a full render, which is the whole contract.
 */
function isContextSensitive(node: RedNode): boolean {
  if (isNewlineNode(node)) return true
  if (node.kind !== 'paragraph') return false
  // `[b]a⏎[/b]`: whether its last newline ends the document (`terminalLines`)
  // depends on what comes after the paragraph.
  for (let d: RedNode | undefined = node; d; d = d.children[d.children.length - 1]) {
    if (isNewlineNode(d)) return true
  }
  return false
}

/**
 * A run's HTML parsed to more (or fewer) than one DOM node.
 *
 * Everything here rests on runs mirroring `childNodes` 1:1, and the HTML parser
 * can break that: it reshapes malformed markup. osu! pairing can leave a
 * `[*]` item at the top level, whose `<li>` holds another `<li>` — parsed, that
 * is several sibling nodes, not one. Taking the first and dropping the rest
 * lost content silently. Such a document can only be rendered whole, so the
 * reconciles bail to `fullRebuild` on this (without `onError`: nothing failed),
 * and the desync guard in `patchBlocksInto` keeps it there on later patches,
 * since the container then holds more nodes than there are runs.
 */
class ReshapedRunError extends Error {}

/** Build a DOM node from an HTML fragment, decoding entities. */
function nodeFromHtml(html: string): Node {
  // Let the HTML parser handle markup, entities, line endings and malformed
  // UTF-16. In Unicode mode the surrogate range matches only unpaired units.
  if (html !== '' && !/[<&\r\0\uD800-\uDFFF]/u.test(html)) return document.createTextNode(html)
  const t = document.createElement('template')
  t.innerHTML = html
  if (t.content.childNodes.length !== 1) throw new ReshapedRunError()
  return t.content.firstChild as Node
}

/**
 * Classify a block's rendered output. Bare text starts with a non-`<` char
 * (escaped entities never emit `<`), elements start with `<`, and `''` emits
 * nothing. The HTML parser merges adjacent bare-text nodes, which is exactly
 * why they are grouped into runs.
 */
function classifyHtml(html: string): RunKind {
  if (html === '') return 'none'
  return html.charCodeAt(0) === 60 /* < */ ? 'element' : 'text'
}

/**
 * Block kinds whose rendered element wraps its children in a renderer-added
 * structure (not present in the red tree), so morphing the element's inner
 * content via `renderChildren` would destroy it:
 *
 *   - `code` → `<pre><code>…</code></pre>` (the `<code>` is added by the
 *     renderer; `renderChildren` only yields the raw text)
 *   - `svg` → `<svg><foreignObject><div>…</div></foreignObject></svg>`
 *   - `imagemap` → a container with an `<img>` and clickable areas
 *
 * These must be replaced outright when their content changes — they carry no
 * runtime state worth preserving, so replacement is free.
 */
/** Can the element's inner content be safely updated via `renderChildren`? */
function canMorphInPlace(node: RedNode): boolean {
  return node.kind !== 'code' && node.kind !== 'svg' && node.kind !== 'imagemap'
}

/**
 * First tag of a rendered block html (`<h2 …>` → `H2`), or null when the
 * output is bare text or empty (never passed here — those go the replace
 * path). The tag check exists because `morphHTML` only patches CONTENT: it
 * cannot change the element's tag. When a block's kind changes in place (an
 * `empty_line` morphing into a `heading` at the same top-level slot keeps the
 * same node id via positional id-preservation), morphing the old `<br>` with
 * the heading's inner text silently drops the element — the heading vanishes.
 * Comparing tags (O(1)) sends those to the replace path instead.
 */
function renderedTag(html: string): string | null {
  if (html.charCodeAt(0) !== 60 /* < */) return null
  const m = /^<([a-zA-Z][\w-]*)/.exec(html)
  return m ? m[1].toUpperCase() : null
}

/**
 * Decide whether a run's element can be morphed in place (content-only) or
 * must be replaced outright. Shared by the full and windowed reconciles so a
 * tag change (kind change at a stable slot) behaves identically on both paths.
 */
function shouldMorphInPlace(
  element: Element,
  run: { kind: RunKind; node: RedNode; html: string },
): boolean {
  return (
    run.kind === 'element' &&
    !!run.node.id &&
    canMorphInPlace(run.node) &&
    renderedTag(run.html) === element.tagName
  )
}

const PLAIN_PARAGRAPH = /^<span(?: data-node-id="([an]\d+)")? class="bb-paragraph">([^<&\r\0\uD800-\uDFFF]+)<\/span>$/u

/**
 * The renderer's plain paragraph is one text node. Check the live DOM too:
 * interactive classes or changes made by the host still need a full morph.
 */
function patchPlainParagraph(element: Element, before: string, after: string): boolean {
  const next = PLAIN_PARAGRAPH.exec(after)
  if (next === null || next[0].length !== after.length) return false
  const previous = PLAIN_PARAGRAPH.exec(before)
  if (previous === null || (previous[1] === undefined) !== (next[1] === undefined)) return false
  const text = element.firstChild
  if (text === null || text !== element.lastChild || text.nodeType !== 3 || element.outerHTML !== before) return false

  if (next[1] !== undefined && next[1] !== previous[1]) element.setAttribute('data-node-id', next[1])
  if (text.nodeValue !== next[2]) text.nodeValue = next[2]
  return true
}

const SAFE_INLINE_WRAPPERS: ReadonlySet<string> = new Set([
  'paragraph', 'bold', 'italic', 'underline', 'strikethrough',
  'color', 'font_size', 'font', 'url', 'sup', 'sub', 'inline_code',
])
const NON_DIRECT_TEXT = /[\r\0\uD800-\uDFFF]/u

type InlinePatchOp =
  | { kind: 'id'; el: Element; oldId: string; newId: string }
  | { kind: 'leaf'; el: Element; text: Text; oldId: string; newId: string; oldText: string; newText: string }

/**
 * Transactional AST-to-DOM verification for structurally identical inline trees.
 * Collects minimal DOM updates without calling `template.innerHTML` or `morphTemplateElement`;
 * returns `false` (mutating nothing) whenever any tag, attribute, or DOM child disagrees.
 */
function verifyInlineStructure(
  oldNode: RedNode,
  newNode: RedNode,
  domNode: Node,
  ops: InlinePatchOp[],
): boolean {
  if (domNode.nodeType !== 1) return false
  const el = domNode as Element

  if (oldNode.kind === 'text' && newNode.kind === 'text') {
    if (oldNode.childCount !== 0 || newNode.childCount !== 0) return false
    const oldText = oldNode.text
    const newText = newNode.text
    if (!oldText || !newText || NON_DIRECT_TEXT.test(oldText) || NON_DIRECT_TEXT.test(newText)) return false
    if (el.localName !== 'span' || el.getAttribute(TEXT_LEAF_ATTR) !== oldNode.id) return false
    const text = el.firstChild
    if (!text || text !== el.lastChild || text.nodeType !== 3 || (text as Text).data !== oldText) return false
    if (oldNode.id !== newNode.id || oldText !== newText) {
      ops.push({ kind: 'leaf', el, text: text as Text, oldId: oldNode.id, newId: newNode.id, oldText, newText })
    }
    return true
  }

  if (oldNode.kind !== newNode.kind || !SAFE_INLINE_WRAPPERS.has(oldNode.kind)) return false
  if (oldNode.text !== newNode.text) return false
  // Bare `[url]text[/url]` derives `href` from child text — require explicit `=href`.
  if (oldNode.kind === 'url' && oldNode.text === '') return false
  if (oldNode.childCount !== newNode.childCount) return false

  const liveId = el.getAttribute('data-node-id')
  if (liveId !== null) {
    if (liveId !== oldNode.id) return false
    if (oldNode.id !== newNode.id) ops.push({ kind: 'id', el, oldId: oldNode.id, newId: newNode.id })
  }

  const kids = el.childNodes
  if (kids.length !== oldNode.childCount) return false
  for (let i = 0; i < oldNode.childCount; i++) {
    const oc = oldNode.childAt(i)!
    const nc = newNode.childAt(i)!
    if (oc === nc) continue
    if (!verifyInlineStructure(oc, nc, kids[i], ops)) return false
  }
  return true
}

function commitInlineOps(container: HTMLElement, ops: readonly InlinePatchOp[]): void {
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.kind === 'id') {
      op.el.setAttribute('data-node-id', op.newId)
    } else {
      if (op.oldText !== op.newText) {
        const diff = commonPrefixSuffix(op.oldText, op.newText)
        if (diff.prefix !== diff.suffixStartA || diff.prefix !== diff.suffixStartB) {
          op.text.replaceData(
            diff.prefix,
            diff.suffixStartA - diff.prefix,
            op.newText.slice(diff.prefix, diff.suffixStartB),
          )
        }
      }
      if (op.oldId !== op.newId) {
        op.el.setAttribute(TEXT_LEAF_ATTR, op.newId)
        rekeyPreviewTextLeaf(container, op.oldId, op.newId, op.el)
      }
    }
  }
}

/** O(1) in-place re-id for simple `<br>` / `<div class="bb-empty-line">` / swallowed newline elements. */
function patchSimpleBreak(element: Element, oldNode: RedNode, newNode: RedNode, newHtml: string): boolean {
  if (oldNode.kind !== newNode.kind) return false
  if (oldNode.kind === 'spacing' && element.localName === 'br') {
    if (newHtml === `<br data-node-id="${newNode.id}">` && element.getAttribute('data-node-id') === oldNode.id) {
      if (oldNode.id !== newNode.id) element.setAttribute('data-node-id', newNode.id)
      return true
    }
  } else if (oldNode.kind === 'empty_line' && element.localName === 'div' && element.className === 'bb-empty-line') {
    if (
      newHtml === `<div class="bb-empty-line" data-node-id="${newNode.id}"><br></div>` &&
      element.getAttribute('data-node-id') === oldNode.id &&
      element.childNodes.length === 1 &&
      element.firstElementChild?.localName === 'br'
    ) {
      if (oldNode.id !== newNode.id) element.setAttribute('data-node-id', newNode.id)
      return true
    }
  } else if ((oldNode.kind === 'spacing' || oldNode.kind === 'empty_line') && element.localName === 'span') {
    if (
      newHtml === `<span data-bb-nl hidden data-node-id="${newNode.id}"></span>` &&
      element.hasAttribute('data-bb-nl') &&
      element.getAttribute('data-node-id') === oldNode.id &&
      element.childNodes.length === 0
    ) {
      if (oldNode.id !== newNode.id) element.setAttribute('data-node-id', newNode.id)
      return true
    }
  }
  return false
}

/** Patch a structurally unchanged rich inline block (e.g. paragraph with `[b]`/`[color]`/`[url]`) without `template.innerHTML`. */
function patchSameStructureInline(
  container: HTMLElement,
  element: Element,
  oldNode: RedNode,
  newNode: RedNode,
  renderer: HTMLRenderer,
): boolean {
  if (!renderer.supportsPlainBlockSplices() || !renderer.supportsEditableRunPatches()) return false
  if (oldNode.kind !== 'paragraph' || newNode.kind !== 'paragraph') return false
  if (element.localName !== 'span' || !element.classList.contains('bb-paragraph')) return false
  const ops: InlinePatchOp[] = []
  if (!verifyInlineStructure(oldNode, newNode, element, ops)) return false
  commitInlineOps(container, ops)
  return true
}

function updateRunContent(
  container: HTMLElement,
  element: Node,
  run: { kind: RunKind; node: RedNode; html: string },
  renderer: HTMLRenderer,
  previous?: { node: RedNode; html: string },
): Node {
  if (element.nodeType === 1) {
    const current = element as Element
    if (shouldMorphInPlace(current, run)) {
      if (previous && patchSimpleBreak(current, previous.node, run.node, run.html)) return current
      if (previous?.node.kind === 'paragraph' && run.node.kind === 'paragraph') {
        if (patchPlainParagraph(current, previous.html, run.html)) return current
        if (patchSameStructureInline(container, current, previous.node, run.node, renderer)) return current
      }
      if (previous && renderer.supportsEditableRunPatches() &&
        patchEditableRun(container, current, previous.html, run.html)) return current
      const next = nodeFromHtml(run.html)
      if (next.nodeType === 1 && (next as Element).tagName === current.tagName) {
        morphTemplateElement(current, next as Element)
        return current
      } else {
        container.replaceChild(next, current)
        return next
      }
    }
  }
  const next = nodeFromHtml(run.html)
  container.replaceChild(next, element)
  return next
}

/**
 * Hand each brand-new run the orphaned old run that held its slot, so the
 * reconcile morphs the old element instead of inserting a fresh one.
 *
 * The incremental parser rebuilds the block under an edit — and every ancestor
 * on the path down to it — as new red nodes with new ids. So a keystroke inside
 * a block made that block's run look brand new: its element was replaced whole,
 * paying a full parse of its HTML plus a relayout of the whole subtree (5.2 ms
 * + 3.7 ms per keystroke in the largest block of the 547 KB fixture, measured in
 * Chromium), and every bit of runtime state went with it — an open `<details>`
 * closed on every keystroke typed inside it.
 *
 * Pairs are made in order, only inside the same gap between surviving runs,
 * and only when `shouldMorphInPlace` accepts the old element for the new run,
 * so a morph is always a content update of the same kind of element. The walk
 * still positions every element, so a pair that turns out to sit elsewhere
 * costs a move, never a wrong DOM.
 *
 * Returns old-run index → the new run that adopts it.
 */
function adoptOrphanRuns<T extends { kind: RunKind; node: RedNode; html: string }>(
  oldRuns: readonly T[],
  oldNodeAt: (index: number) => Node | null | undefined,
  newRuns: readonly T[],
  isOldSurvivor: (run: T) => boolean,
  isNewSurvivor: (run: T) => boolean,
): Map<number, T> {
  const pairs = new Map<number, T>()
  const orphansByGap = new Map<number, number[]>()
  let gap = 0
  for (let i = 0; i < oldRuns.length; i++) {
    if (isOldSurvivor(oldRuns[i])) {
      gap++
      continue
    }
    let orphans = orphansByGap.get(gap)
    if (!orphans) orphansByGap.set(gap, (orphans = []))
    orphans.push(i)
  }
  if (orphansByGap.size === 0) return pairs

  gap = 0
  let taken = 0
  for (let j = 0; j < newRuns.length; j++) {
    const run = newRuns[j]
    if (isNewSurvivor(run)) {
      gap++
      taken = 0
      continue
    }
    const orphans = orphansByGap.get(gap)
    if (!orphans || taken >= orphans.length) continue
    const oldIndex = orphans[taken]
    const element = oldNodeAt(oldIndex)
    if (element && element.nodeType === 1 && shouldMorphInPlace(element as Element, run)) {
      pairs.set(oldIndex, run)
      taken++
    }
  }
  return pairs
}

/** Group the block list into the DOM runs described by its rendered output. */
function buildRuns(
  blocks: readonly RedNode[],
  keys: string[],
  getHtml: (node: RedNode, key: string) => { html: string; kind: RunKind },
): PatchRun[] {
  const runs: PatchRun[] = []
  let textRun: PatchRun | null = null
  for (let i = 0; i < blocks.length; i++) {
    const node = blocks[i]
    const key = keys[i]
    const { html, kind } = getHtml(node, key)
    if (kind === 'none') continue
    if (kind === 'element') {
      textRun = null
      runs.push({ key, kind, html, blockKeys: [key], node, blockFrom: i, blockTo: i + 1 })
    } else if (textRun) {
      textRun.html += html
      textRun.blockKeys.push(key)
      textRun.blockTo = i + 1
    } else {
      textRun = { key, kind, html, blockKeys: [key], node, blockFrom: i, blockTo: i + 1 }
      runs.push(textRun)
    }
  }
  return runs
}

function firstRun(runs: readonly PatchRun[], matches: (run: PatchRun) => boolean): number {
  let lo = 0
  let hi = runs.length
  while (lo < hi) {
    const middle = lo + Math.floor((hi - lo) / 2)
    if (matches(runs[middle])) hi = middle
    else lo = middle + 1
  }
  return lo
}

function recordSnapshot(cache: PatchCache, root: RedNode, renderer: HTMLRenderer): void {
  cache.renderedRoot = root.green
  cache.renderedWindow = getBlockWindow(root)
  cache.renderer = renderer
  cache.sourceStart = root.range.start + root.green.leadingWidth
  cache.idMode = HTMLRenderer.idMode
  const window = cache.renderedWindow
  const count = window ? window.to - window.from : root.childCount
  cache.plainRenderer = root.kind === 'document' && (window || count >= MIN_WINDOWED_BLOCKS) &&
    cache.lastRuns.length === count && renderer.supportsPlainBlockSplices() &&
    isPlainDocument(root.green)
    ? renderer : null
}

/** Build `RunEntry[]` covering every block (including `'none'` gaps) with live DOM nodes attached. */
function buildRunEntriesFromDom(
  container: ParentNode,
  blocks: readonly RedNode[],
  keys: readonly string[],
  getHtml: (node: RedNode, key: string) => { html: string; kind: RunKind },
): RunEntry[] {
  const entries: RunEntry[] = []
  const nodes = container.childNodes
  let domIdx = 0
  let textRun: RunEntry | null = null
  for (let i = 0; i < blocks.length; i++) {
    const node = blocks[i]
    const key = keys[i]
    const { html, kind } = getHtml(node, key)
    if (kind === 'none') {
      textRun = null
      entries.push({
        key,
        kind: 'none',
        blockCount: 1,
        domCount: 0,
        html: '',
        blockKeys: [key],
        node,
        domNode: null,
      })
    } else if (kind === 'element') {
      textRun = null
      entries.push({
        key,
        kind: 'element',
        blockCount: 1,
        domCount: 1,
        html,
        blockKeys: [key],
        node,
        domNode: nodes[domIdx++] ?? null,
      })
    } else if (textRun) {
      textRun.html += html
      textRun.blockCount++
      textRun.blockKeys.push(key)
      ;(textRun.blockNodes ??= [textRun.node]).push(node)
    } else {
      textRun = {
        key,
        kind: 'text',
        blockCount: 1,
        domCount: 1,
        html,
        blockKeys: [key],
        node,
        domNode: nodes[domIdx++] ?? null,
      }
      entries.push(textRun)
    }
  }
  return entries
}

/** Lazily sync legacy flat arrays/maps from `cache.runTree` only when falling back to cold paths. */
function ensureLegacySynced(cache: PatchCache): boolean {
  if (cache.legacySynced) return true
  const tree = cache.runTree
  if (tree === null) return false
  const entries = tree.toArray()
  const keys: string[] = []
  const runs: PatchRun[] = []
  cache.lastNode.clear()
  cache.lastHtml.clear()
  cache.lastClass.clear()
  cache.lastKeySet = new Set()
  let blockIdx = 0
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.hierarchicalBody) return false
    const from = blockIdx
    const to = blockIdx + e.blockCount
    if (e.kind === 'none') {
      const k = e.key
      keys.push(k)
      cache.lastKeySet.add(k)
      cache.lastNode.set(k, e.node)
      cache.lastHtml.set(k, '')
      cache.lastClass.set(k, 'none')
    } else if (e.kind === 'element') {
      const k = e.key
      keys.push(k)
      cache.lastKeySet.add(k)
      cache.lastNode.set(k, e.node)
      cache.lastHtml.set(k, e.html)
      cache.lastClass.set(k, 'element')
      runs.push({
        key: k,
        kind: 'element',
        html: e.html,
        blockKeys: e.blockKeys,
        node: e.node,
        literalText: e.literalText,
        textAnchor: e.textAnchor,
        blockFrom: from,
        blockTo: to,
      })
    } else {
      const bNodes = e.blockNodes ?? [e.node]
      for (let j = 0; j < e.blockKeys.length; j++) {
        const k = e.blockKeys[j]
        keys.push(k)
        cache.lastKeySet.add(k)
        cache.lastNode.set(k, bNodes[j] ?? e.node)
        cache.lastHtml.set(k, j === 0 && e.blockKeys.length === 1 ? e.html : '')
        cache.lastClass.set(k, 'text')
      }
      runs.push({
        key: e.key,
        kind: 'text',
        html: e.html,
        blockKeys: e.blockKeys,
        node: e.node,
        blockFrom: from,
        blockTo: to,
      })
    }
    blockIdx = to
  }
  cache.lastKeys = keys
  cache.lastRuns = runs
  cache.legacySynced = true
  return true
}

function updateSparseRun(cache: PatchCache, before: PatchRun, after: PatchRun): void {
  if (before.key !== after.key) {
    cache.lastNode.delete(before.key)
    cache.lastHtml.delete(before.key)
    cache.lastClass.delete(before.key)
    cache.lastKeySet.delete(before.key)
  }
  cache.lastRuns[after.blockFrom] = after
  cache.lastKeys[after.blockFrom] = after.key
  cache.lastNode.set(after.key, after.node)
  cache.lastHtml.set(after.key, after.html)
  cache.lastClass.set(after.key, 'element')
  cache.lastKeySet.add(after.key)
}

const ESCAPED_LITERAL = /[&<>"'$\r\0\uD800-\uDFFF]/u
const SURROGATE = /[\uD800-\uDFFF]/

/** Write the exact source edit to a mounted paragraph, retaining its DOM nodes. */
function patchLiteralParagraph(
  container: HTMLElement, root: RedNode, renderer: HTMLRenderer, cache: PatchCache, splice: BlockSplice,
): PatchBlocksStats | null {
  const edit = splice.paragraphText
  const window = getBlockWindow(root)
  const count = window ? window.to - window.from : root.childCount
  if (!edit || cache.renderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    !renderer.supportsPlainBlockSplices() || ESCAPED_LITERAL.test(edit.text)) return null
  const index = splice.from
  const runTree = cache.runTree
  const treeHit = runTree !== null && runTree.totalBlocks === count ? runTree.findByBlock(index) : null
  const beforeEntry = treeHit?.entry
  const beforeLegacy = runTree === null && count === cache.lastRuns.length ? cache.lastRuns[index] : undefined
  const beforeNode = beforeEntry ? beforeEntry.node : beforeLegacy?.node
  const beforeHtml = beforeEntry ? beforeEntry.html : beforeLegacy?.html
  const beforeLiteralText = beforeEntry ? beforeEntry.literalText : beforeLegacy?.literalText
  if (beforeEntry) {
    if (beforeEntry.kind !== 'element' || beforeEntry.blockCount !== 1 || beforeEntry.node.kind !== 'paragraph') return null
  } else if (!beforeLegacy || beforeLegacy.kind !== 'element' || beforeLegacy.blockFrom !== index ||
    beforeLegacy.blockTo !== index + 1 || beforeLegacy.node.kind !== 'paragraph') {
    return null
  }
  const oldLeaf = beforeNode!.childAt(0)
  const node = root.childAt(index + (window?.from ?? 0))
  const leaf = node?.childAt(0)
  if (!node || oldLeaf?.kind !== 'text' || leaf?.kind !== 'text' ||
    SURROGATE.test(oldLeaf.text.slice(edit.start - 1, edit.start + 1)) ||
    SURROGATE.test(oldLeaf.text.slice(edit.end - 1, edit.end + 1))) return null

  const old = renderer.literalParagraphFrame(beforeNode!, oldLeaf)
  const textParent = beforeLiteralText?.parentElement
  // A native NodeList index can walk thousands of siblings. Use the RunSumTree's
  // direct DOM node reference (O(log B)), falling back to literalText or childNodes.
  const block = (old.leafId ? textParent?.parentElement : textParent) ?? beforeEntry?.domNode ?? container.childNodes[index]
  if (block?.nodeType !== 1 || block.parentNode !== container || (block as Element).localName !== 'span') return null
  const element = block as Element
  if (element.getAttribute('data-node-id') !== old.blockId) return null
  const marker = old.leafId ? element.firstElementChild : null
  if (old.leafId && (!marker || marker !== element.firstChild || marker !== element.lastChild ||
    marker.getAttribute(TEXT_LEAF_ATTR) !== old.leafId)) return null
  const parent = marker ?? element
  const text = parent.firstChild as Text | null
  if (text?.nodeType !== 3 || text !== parent.lastChild || text.data !== oldLeaf.text ||
    (beforeLiteralText !== text && (ESCAPED_LITERAL.test(oldLeaf.text) || beforeHtml !== old.head + oldLeaf.text + old.tail))) return null

  const next = renderer.literalParagraphFrame(node, leaf)
  if (oldLeaf.text.slice(edit.start, edit.end) !== edit.text) {
    text.replaceData(edit.start, edit.end - edit.start, edit.text)
  }
  if (next.blockId && next.blockId !== old.blockId) element.setAttribute('data-node-id', next.blockId)
  if (marker && old.leafId && next.leafId && old.leafId !== next.leafId) {
    marker.setAttribute(TEXT_LEAF_ATTR, next.leafId)
    rekeyPreviewTextLeaf(container, old.leafId, next.leafId, marker)
  }
  const key = blockKey(node, index)
  const nextHtml = next.head + leaf.text + next.tail
  if (runTree !== null && treeHit) {
    cache.runTree = runTree.replaceAt(treeHit.entryIndex, {
      ...treeHit.entry,
      node,
      key,
      html: nextHtml,
      blockKeys: [key],
      domNode: element,
      literalText: text,
    })
    cache.legacySynced = false
  } else if (beforeLegacy) {
    updateSparseRun(cache, beforeLegacy, { ...beforeLegacy, node, key, html: nextHtml, blockKeys: [key], literalText: text })
  }
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: count, patched: 1, windowed: true }
}

/** Reconcile a literal line edit without rendering its alignment block in full. */
function patchEditedLines(
  container: HTMLElement, root: RedNode, renderer: HTMLRenderer, cache: PatchCache, splice: BlockSplice,
): PatchBlocksStats | null {
  const window = getBlockWindow(root)
  const count = window ? window.to - window.from : root.childCount
  if (!splice.children || cache.renderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    splice.newTo !== splice.from + 1) return null
  const i = splice.from
  const index = i + (window?.from ?? 0)
  const oldNode = cache.renderedRoot?.childAt(index)
  const node = root.childAt(index)
  const runTree = cache.runTree
  const treeHit = runTree !== null && runTree.totalBlocks === count ? runTree.findByBlock(i) : null
  const beforeEntry = treeHit?.entry
  const beforeLegacy = runTree === null && count === cache.lastRuns.length ? cache.lastRuns[i] : undefined
  const beforeNode = beforeEntry ? beforeEntry.node : beforeLegacy?.node
  const beforeHtml = beforeEntry ? beforeEntry.html : beforeLegacy?.html
  const beforeKey = beforeEntry ? beforeEntry.key : beforeLegacy?.key
  const element = beforeEntry ? beforeEntry.domNode : container.childNodes[i]
  if (!oldNode || !node || oldNode.kind !== node.kind || element?.nodeType !== 1 || element.parentNode !== container) return null
  if (beforeEntry) {
    if (beforeEntry.kind !== 'element' || beforeEntry.blockCount !== 1 || beforeEntry.hierarchicalBody) return null
  } else if (!beforeLegacy || beforeLegacy.kind !== 'element' || beforeLegacy.blockFrom !== i || beforeLegacy.blockTo !== i + 1) {
    return null
  }
  const oldLines = getBlockWindow(beforeNode!)
  const newLines = getBlockWindow(node)
  if (oldLines?.from !== newLines?.from || oldLines?.to !== newLines?.to ||
    (newLines && splice.children.oldTo !== splice.children.newTo)) return null

  const fragment = renderer.renderEditedLines(node, oldNode, beforeHtml!, beforeKey!, splice.children)
  if (fragment === null || !patchEditableRun(container, element as Element, beforeHtml!, fragment.html, fragment)) return null
  const key = blockKey(node, i)
  if (runTree !== null && treeHit) {
    cache.runTree = runTree.replaceAt(treeHit.entryIndex, {
      ...treeHit.entry,
      node,
      key,
      html: fragment.html,
      blockKeys: [key],
      domNode: element,
    })
    cache.legacySynced = false
  } else if (beforeLegacy) {
    updateSparseRun(cache, beforeLegacy, { ...beforeLegacy, node, key, html: fragment.html, blockKeys: [key] })
  }
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: count, patched: 1, windowed: true }
}

function patchParagraphTextChildren(
  container: HTMLElement, root: RedNode, renderer: HTMLRenderer, cache: PatchCache, splice: BlockSplice,
): PatchBlocksStats | null {
  const edit = splice.children
  const runTree = cache.runTree
  const singleEntry = runTree !== null ? (runTree.entryCount === 1 ? runTree.entryAt(0)!.entry : null) : null
  const beforeLegacy = runTree === null && cache.lastRuns.length === 1 ? cache.lastRuns[0] : null
  const beforeNode = singleEntry ? singleEntry.node : beforeLegacy?.node
  const beforeAnchor = singleEntry ? singleEntry.textAnchor : beforeLegacy?.textAnchor
  if (!splice.textChildren || !edit || splice.from !== 0 || root.childCount !== 1 || (!singleEntry && !beforeLegacy) ||
    cache.renderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    !renderer.supportsPlainBlockSplices() || !renderer.supportsEditableRunPatches()) return null
  const node = root.childAt(0)
  const element = container.firstElementChild
  if (beforeNode!.kind !== 'paragraph' || node?.kind !== 'paragraph' ||
    element?.localName !== 'span' || !element.classList.contains('bb-paragraph') ||
    edit.oldTo - edit.from > 32 || edit.newTo - edit.from > 32) return null
  const leaves = node.sliceChildren(edit.from, edit.newTo)
  if (leaves.some(leaf => leaf.kind !== 'text' || !leaf.text || ESCAPED_LITERAL.test(leaf.text))) return null
  const old = beforeNode!.sliceChildren(edit.from, Math.min(edit.oldTo + 1, beforeNode!.childCount))
  if (old.length === 0) return null
  const anchor = beforeAnchor
  let cursor: Element | null = null
  if (anchor?.element.parentElement === element && Math.abs(anchor.rank - edit.from) <= 32) {
    cursor = anchor.element
    for (let i = anchor.rank; cursor && i !== edit.from;) {
      if (i < edit.from) { cursor = cursor.nextElementSibling; i++ }
      else { cursor = cursor.previousElementSibling; i-- }
    }
  }
  cursor ??= element.children.item(edit.from)
  const removed: Element[] = []
  for (let i = 0; i < old.length; i++) {
    if (cursor?.localName !== 'span' || cursor.getAttribute(TEXT_LEAF_ATTR) !== old[i].id ||
      cursor.textContent !== old[i].text || cursor.childNodes.length !== 1 ||
      cursor.firstChild?.nodeType !== 3) return null
    if (edit.from + i === edit.oldTo) break
    removed.push(cursor)
    cursor = cursor.nextElementSibling
  }

  const inserted = element.ownerDocument.createDocumentFragment()
  let first = cursor
  for (const leaf of leaves) {
    const marker = element.ownerDocument.createElement('span')
    marker.setAttribute(TEXT_LEAF_ATTR, leaf.id)
    marker.textContent = leaf.text
    if (!inserted.firstChild) first = marker
    inserted.append(marker)
  }
  if (first === null) return null
  const frame = renderer.literalParagraphFrame(node, leaves[0] ?? node.childAt(edit.from)!)
  if (frame.blockId === null) element.removeAttribute('data-node-id')
  else element.setAttribute('data-node-id', frame.blockId)
  for (const marker of removed) marker.remove()
  element.insertBefore(inserted, cursor)
  const key = blockKey(node, 0)
  if (runTree !== null && singleEntry) {
    cache.runTree = runTree.replaceAt(0, {
      ...singleEntry, html: '', node, key, blockKeys: [key], domNode: element, textAnchor: { rank: edit.from, element: first },
    })
    cache.legacySynced = false
  } else if (beforeLegacy) {
    updateSparseRun(cache, beforeLegacy, {
      ...beforeLegacy, html: '', node, key, blockKeys: [key], textAnchor: { rank: edit.from, element: first },
    })
  }
  cache.renderedRoot = root.green
  cache.renderedWindow = getBlockWindow(root)
  return { mode: 'blocks', total: 1, patched: 1, windowed: true }
}

/** Replace a verified interval of independent element runs, leaving its DOM anchors intact. */
function splicePlainRuns(
  container: HTMLElement, root: RedNode, renderer: HTMLRenderer, cache: PatchCache,
  splice: BlockSplice, firstChild: number, count: number,
): PatchBlocksStats | null {
  if (!isPlainDocument(root.green) || splice.newTo - splice.from > 8192) return null
  let { from, oldTo, newTo } = splice
  const children = root.sliceChildren(firstChild + from, firstChild + newTo)
  const start = from
  // The parser can include unchanged seams in its window. Keep their live nodes.
  while (from < oldTo && from < newTo && cache.lastRuns[from].node === children[from - start]) from++
  while (oldTo > from && newTo > from && cache.lastRuns[oldTo - 1].node === children[newTo - start - 1]) {
    oldTo--
    newTo--
  }

  const removed = cache.lastRuns.slice(from, oldTo)
  const removedKeys = new Set(removed.map(run => run.key))
  const replacement: PatchRun[] = []
  let html = ''
  for (let i = from; i < newTo; i++) {
    const node = children[i - start]
    const key = blockKey(node, i)
    if (cache.lastNode.has(key) && !removedKeys.has(key)) return null
    const markup = renderer.render(node)
    if (classifyHtml(markup) !== 'element') return null
    replacement.push({ key, node, html: markup, kind: 'element', blockFrom: i, blockTo: i + 1, blockKeys: [key] })
    html += markup
  }
  const template = container.ownerDocument.createElement('template')
  template.innerHTML = html
  if (!domMirrorsRuns(template.content, replacement)) return null

  const after = container.childNodes[oldTo] ?? null
  let cursor: ChildNode | null = container.childNodes[from] ?? null
  while (cursor !== after && cursor !== null) {
    const next: ChildNode | null = cursor.nextSibling
    container.removeChild(cursor)
    cursor = next
  }
  container.insertBefore(template.content, after)
  if (container.childNodes.length !== count) throw new ReshapedRunError()

  for (const { key } of removed) {
    cache.lastNode.delete(key)
    cache.lastHtml.delete(key)
    cache.lastClass.delete(key)
    cache.lastKeySet.delete(key)
  }
  cache.lastRuns.splice(from, oldTo - from, ...replacement)
  cache.lastKeys.splice(from, oldTo - from, ...replacement.map(run => run.key))
  for (const run of replacement) {
    cache.lastNode.set(run.key, run.node)
    cache.lastHtml.set(run.key, run.html)
    cache.lastClass.set(run.key, 'element')
    cache.lastKeySet.add(run.key)
  }
  for (let i = newTo; i < count; i++) {
    const run = cache.lastRuns[i]
    run.blockFrom = i
    run.blockTo = i + 1
  }
  cache.renderedRoot = root.green
  cache.renderedWindow = getBlockWindow(root)
  return { mode: 'blocks', total: count, patched: replacement.length + removed.length, windowed: true }
}

/** Apply an exact parser splice in an independently rendered document. */
function patchPlainBlocks(
  container: HTMLElement,
  root: RedNode,
  renderer: HTMLRenderer,
  cache: PatchCache,
  splice: BlockSplice,
): PatchBlocksStats | null {
  const window = getBlockWindow(root)
  const count = window ? window.to - window.from : root.childCount
  if (cache.plainRenderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    !renderer.supportsPlainBlockSplices() || count !== cache.lastRuns.length + splice.newTo - splice.oldTo ||
    (window !== undefined && !isPlainDocument(root.green))) return null
  if (splice.oldTo !== splice.newTo) return splicePlainRuns(container, root, renderer, cache, splice, window?.from ?? 0, count)
  if (splice.newTo - splice.from > 16) return null

  const updates: Array<{ before: PatchRun; after: PatchRun; element: Node }> = []
  for (let i = splice.from; i < splice.newTo; i++) {
    const node = root.childAt(i + (window?.from ?? 0))!
    const before = cache.lastRuns[i]
    const element = container.childNodes[i]
    if (!element || element.nodeType !== 1 || before.kind !== 'element' ||
      before.blockFrom !== i || before.blockTo !== i + 1 ||
      before.node.kind !== node.kind || !isPlainBlock(node.green)) return null
    if (before.node === node) continue
    const key = blockKey(node, i)
    const html = renderer.render(node)
    if (classifyHtml(html) !== 'element') return null
    updates.push({ before, after: { ...before, node, key, html, blockKeys: [key] }, element })
  }

  let patched = 0
  for (const { before, after, element } of updates) {
    if (before.html !== after.html) {
      updateRunContent(container, element, after, renderer, before)
      patched++
    }
    updateSparseRun(cache, before, after)
  }
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: count, patched, windowed: true }
}

const MAX_SPLICE_WIDEN = 64

function isSameEntryUnchanged(oldEntry: RunEntry, newEntry: RunEntry): boolean {
  if (oldEntry.kind !== newEntry.kind || oldEntry.blockCount !== newEntry.blockCount) return false
  if (oldEntry.kind === 'none') return oldEntry.node === newEntry.node && oldEntry.key === newEntry.key
  if (oldEntry.hierarchicalBody && oldEntry.node === newEntry.node && oldEntry.key === newEntry.key) return true
  if (oldEntry.key !== newEntry.key || oldEntry.node !== newEntry.node || oldEntry.html !== newEntry.html) return false
  if (oldEntry.blockCount === 1) return true
  if (oldEntry.blockKeys.length !== newEntry.blockKeys.length) return false
  for (let i = 0; i < oldEntry.blockKeys.length; i++) {
    if (oldEntry.blockKeys[i] !== newEntry.blockKeys[i]) return false
  }
  return true
}

function shouldWidenOverEntry(entry: RunEntry, isOsu: boolean): boolean {
  if (entry.kind !== 'element') return true
  if (isContextSensitive(entry.node) || isNewlineNode(entry.node)) return true
  if (isOsu && entry.node.kind === 'paragraph') return true
  return false
}

const HIERARCHICAL_CONTAINERS: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'quote', 'center', 'left', 'right', 'notice', 'wnotice',
])

const SAFE_LEAF_PATCH_ANCESTORS: ReadonlySet<string> = new Set([
  'paragraph', 'bold', 'italic', 'underline', 'strikethrough',
  'color', 'font_size', 'font', 'url', 'sup', 'sub', 'inline_code',
  'box', 'boxw', 'spoilerbox', 'quote', 'center', 'left', 'right', 'notice', 'wnotice',
])

const MIN_HIERARCHICAL_CHILDREN = 32
const bodyIdIndices = new WeakMap<Element, Map<string, Element>>()

/** Patterns that trigger osu! autolinking or inline newline conversion in a text leaf. */
const OSU_DIRECT_LEAF_UNSAFE = /:\/\/|www\.|@|\r|\n/i

/** Whether a child node can alter osu! newline-swallowing of an adjacent `spacing`/`empty_line`. */
function isOsuNewlineAffecting(child: GreenNode | undefined): boolean {
  if (!child) return true
  const k = child.kind
  if (k === 'text') {
    return child.text.length >= 6 && child.text.charCodeAt(0) === 91 && child.text.charCodeAt(1) === 47
  }
  return k === 'discarded_tag' || k === 'discarded_box_close' || breaksLine(k)
}

function hasOsuBoxTitleTag(node: RedNode): boolean {
  if (node.kind !== 'box' && node.kind !== 'boxw' && node.kind !== 'spoilerbox') return false
  return typeof node.metadata?.rawTitle === 'string' && node.metadata.rawTitle.includes('[')
}

/**
 * O(depth) direct DOM text-leaf patcher for `splice.nestedLeaf`.
 *
 * When a non-bracket, non-newline edit lands strictly inside a single `text`
 * leaf at any safe nesting depth (`[centre][size][color][i]text[/i][/color][/size][/centre]`,
 * `[box]...[b]text[/b]...[/box]`, etc.), locates the live `<span data-bb-leaf>`
 * in O(1) via `findPreviewTextLeafIn`, verifies the ancestor DOM chain
 * transactionally, and applies a single `Text.replaceData` + spine ID rekey —
 * skipping `HTMLRenderer`, `template.innerHTML`, `querySelector`, and `bodyIdIndices`.
 */
function patchNestedTextLeaf(
  container: HTMLElement,
  root: RedNode,
  renderer: HTMLRenderer,
  cache: PatchCache,
  splice: BlockSplice,
): PatchBlocksStats | null {
  const nested = splice.nestedLeaf
  if (!nested || splice.tailAdjusted) return null
  if (splice.oldTo !== splice.from + 1 || splice.newTo !== splice.from + 1) return null
  const runTree = cache.runTree
  if (runTree === null || cache.renderer !== renderer || cache.idMode !== HTMLRenderer.idMode) return null
  if (!renderer.supportsNestedLeafPatch()) return null
  const isOsu = renderer.isOsuDialect()

  const window = getBlockWindow(root)
  const count = window ? window.to - window.from : root.childCount
  if (count !== runTree.totalBlocks) return null

  const i = splice.from
  const treeHit = runTree.findByBlock(i)
  if (!treeHit || treeHit.entry.kind !== 'element' || treeHit.entry.blockCount !== 1) return null
  const beforeEntry = treeHit.entry
  const topDom = beforeEntry.domNode
  if (!topDom || topDom.nodeType !== 1 || topDom.parentNode !== container) return null
  const topEl = topDom as Element

  const path = nested.path
  if (path.length < 2) return null

  const oldTop = beforeEntry.node
  const newTop = root.childAt(i + (window?.from ?? 0))
  if (!newTop) return null

  // Walk the exact AST spine down to the edited text leaf.
  const ancestors: Array<{ oldNode: RedNode; newNode: RedNode }> = []
  let oldCur: RedNode = oldTop
  let newCur: RedNode = newTop
  for (let depth = 0; depth < path.length - 1; depth++) {
    if (oldCur.kind !== newCur.kind || !SAFE_LEAF_PATCH_ANCESTORS.has(oldCur.kind)) return null
    if (
      oldCur.text !== newCur.text ||
      oldCur.green.leadingWidth !== newCur.green.leadingWidth ||
      oldCur.green.trailingWidth !== newCur.green.trailingWidth ||
      oldCur.childCount !== newCur.childCount
    ) {
      return null
    }
    // Bare `[url]text[/url]` derives `href` from child text; formatted box titles mint fresh title node IDs.
    if (oldCur.kind === 'url' && oldCur.text === '') return null
    if ((oldCur.metadata?.titleNodes as unknown[] | undefined)?.length) return null
    if (isOsu && (oldCur.kind === 'box' || oldCur.kind === 'boxw' || oldCur.kind === 'spoilerbox')) {
      if (
        hasOsuBoxTitleTag(oldCur) ||
        oldCur.green.childAt(0)?.kind === 'title_div' ||
        oldCur.green.childAt(oldCur.childCount - 1)?.kind === 'box_tail'
      ) {
        return null
      }
    }

    ancestors.push({ oldNode: oldCur, newNode: newCur })
    const childIdx = path[depth + 1]
    const nextOld = oldCur.childAt(childIdx)
    const nextNew = newCur.childAt(childIdx)
    if (!nextOld || !nextNew) return null
    oldCur = nextOld
    newCur = nextNew
  }

  const oldLeaf = oldCur
  const newLeaf = newCur
  if (oldLeaf.kind !== 'text' || newLeaf.kind !== 'text' || oldLeaf.childCount !== 0 || newLeaf.childCount !== 0) {
    return null
  }
  const oldText = oldLeaf.text
  const newText = newLeaf.text
  if (!oldText || !newText || NON_DIRECT_TEXT.test(oldText) || NON_DIRECT_TEXT.test(newText)) return null
  if (isOsu) {
    if (OSU_DIRECT_LEAF_UNSAFE.test(oldText) || OSU_DIRECT_LEAF_UNSAFE.test(newText)) return null
    // Guard against adjacent sibling leaves whose osu! autolink target could span into this leaf.
    const leafParent = ancestors[ancestors.length - 1].oldNode.green
    const leafIdx = path[path.length - 1]
    if (leafIdx > 0) {
      const prevG = leafParent.childAt(leafIdx - 1)
      if (prevG && prevG.kind === 'text' && OSU_DIRECT_LEAF_UNSAFE.test(prevG.text)) return null
    }
    if (leafIdx + 1 < leafParent.childCount) {
      const nextG = leafParent.childAt(leafIdx + 1)
      if (nextG && nextG.kind === 'text' && OSU_DIRECT_LEAF_UNSAFE.test(nextG.text)) return null
    }
  }

  // Locate the live `<span data-bb-leaf="oldLeaf.id">` in O(1) via WeakMap cache.
  const leafEl = findPreviewTextLeafIn(container, topEl, oldLeaf.id)
  if (!leafEl || leafEl.localName !== 'span' || leafEl.getAttribute(TEXT_LEAF_ATTR) !== oldLeaf.id) return null
  const textNode = leafEl.firstChild
  if (!textNode || textNode !== leafEl.lastChild || textNode.nodeType !== 3 || (textNode as Text).data !== oldText) {
    return null
  }

  // Transactionally verify every DOM ancestor up to `topEl` before mutating anything.
  const idUpdates: Array<{ el: Element; oldId: string; newId: string }> = []
  const titleUpdates: Array<{ el: Element; oldId: string; newId: string }> = []
  let ancIdx = ancestors.length - 1
  let curEl: Element | null = leafEl.parentElement
  let lastMatched: Element | null = null
  let childOldId = oldLeaf.id
  let childNewId = newLeaf.id

  while (curEl !== null && ancIdx >= 0) {
    if (curEl.localName === 'span' && curEl.classList.contains('bb-line')) {
      const lineId = curEl.getAttribute('data-node-id')
      if (lineId === `${LINE_ID_PREFIX}${childOldId}` && childOldId !== childNewId) {
        idUpdates.push({ el: curEl, oldId: lineId, newId: `${LINE_ID_PREFIX}${childNewId}` })
      }
      curEl = curEl.parentElement
      continue
    }
    if (
      curEl.localName === 'div' &&
      (curEl.classList.contains('bb-box-body') ||
        curEl.classList.contains('bbcode-box-body') ||
        curEl.classList.contains('bbcode-spoilerbox__body')) &&
      ancestors[ancIdx].oldNode.kind !== 'center' &&
      ancestors[ancIdx].oldNode.kind !== 'left' &&
      ancestors[ancIdx].oldNode.kind !== 'right' &&
      ancestors[ancIdx].oldNode.kind !== 'notice' &&
      ancestors[ancIdx].oldNode.kind !== 'wnotice'
    ) {
      curEl = curEl.parentElement
      continue
    }

    const { oldNode, newNode } = ancestors[ancIdx]
    const liveId = curEl.getAttribute('data-node-id')
    if (liveId !== null) {
      if (liveId !== oldNode.id) return null
      if (oldNode.id !== newNode.id) {
        idUpdates.push({ el: curEl, oldId: oldNode.id, newId: newNode.id })
      }
    }
    if (
      (oldNode.kind === 'box' || oldNode.kind === 'boxw' || oldNode.kind === 'spoilerbox') &&
      oldNode.id !== newNode.id
    ) {
      const isOsuBoxEl = isOsu && curEl.localName === 'div' && curEl.classList.contains('js-spoilerbox')
      if (!isOsuBoxEl && curEl.localName !== 'details') return null
      const titleLeaf = findTitleLeafInSummary(curEl.firstElementChild, `t${oldNode.id}`)
      if (titleLeaf) {
        titleUpdates.push({ el: titleLeaf, oldId: `t${oldNode.id}`, newId: `t${newNode.id}` })
      }
    }

    lastMatched = curEl
    childOldId = oldNode.id
    childNewId = newNode.id
    ancIdx--
    if (curEl === topEl) break
    curEl = curEl.parentElement
  }

  if (ancIdx !== -1 || lastMatched !== topEl) return null

  // Commit all verified updates atomically.
  const { edit } = nested
  ;(textNode as Text).replaceData(edit.start, edit.end - edit.start, edit.text)
  if (oldLeaf.id !== newLeaf.id) {
    leafEl.setAttribute(TEXT_LEAF_ATTR, newLeaf.id)
    rekeyPreviewTextLeaf(container, oldLeaf.id, newLeaf.id, leafEl)
  }
  for (let k = 0; k < idUpdates.length; k++) {
    const u = idUpdates[k]
    u.el.setAttribute('data-node-id', u.newId)
    const parent = u.el.parentElement
    if (parent) {
      const map = bodyIdIndices.get(parent)
      if (map) {
        map.delete(u.oldId)
        map.set(u.newId, u.el)
      }
    }
  }
  for (let k = 0; k < titleUpdates.length; k++) {
    const t = titleUpdates[k]
    t.el.setAttribute(TEXT_LEAF_ATTR, t.newId)
    rekeyPreviewTextLeaf(container, t.oldId, t.newId, t.el)
  }

  const key = blockKey(newTop, i)
  cache.runTree = runTree.replaceAt(treeHit.entryIndex, {
    ...beforeEntry,
    node: newTop,
    key,
    html: '',
    blockKeys: [key],
    domNode: topEl,
    hierarchicalBody: true,
  })
  cache.legacySynced = false
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: count, patched: 1, windowed: true }
}

function findTitleLeafInSummary(summary: Element | null, id: string): Element | null {
  if (!summary) return null
  const stack: Element[] = [summary]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur.getAttribute(TEXT_LEAF_ATTR) === id) return cur
    for (let c = cur.firstElementChild; c; c = c.nextElementSibling) stack.push(c)
  }
  return null
}

function getBodyIdIndex(bodyEl: Element): Map<string, Element> {
  let map = bodyIdIndices.get(bodyEl)
  if (map) return map
  map = new Map<string, Element>()
  for (let child = bodyEl.firstElementChild; child; child = child.nextElementSibling) {
    const id = child.getAttribute('data-node-id')
    if (id) map.set(id, child)
  }
  bodyIdIndices.set(bodyEl, map)
  return map
}

/**
 * Hierarchical O(log C + Δ) container body patcher.
 *
 * Breaks the "giant container trap" (e.g. a 2,000–50,000-line rich BBCode `[box]`,
 * `[quote]`, `[center]`, or `[notice]`): instead of re-rendering and re-morphing
 * the entire container HTML on every keystroke inside it, locates the exact
 * unchanged line-break boundary elements in O(1) via a lazily-indexed `data-node-id`
 * map on the container's body element, renders ONLY the edited line slice via
 * `renderer.renderContainerLineSlice`, and patches only those 1–3 DOM nodes in place.
 */
function patchHierarchicalContainer(
  container: HTMLElement,
  root: RedNode,
  renderer: HTMLRenderer,
  cache: PatchCache,
  splice: BlockSplice,
): PatchBlocksStats | null {
  const edit = splice.children
  if (!edit || splice.oldTo !== splice.from + 1 || splice.newTo !== splice.from + 1) return null
  const runTree = cache.runTree
  if (runTree === null || cache.renderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    !renderer.supportsHierarchicalContainerPatch()) return null

  const window = getBlockWindow(root)
  const count = window ? window.to - window.from : root.childCount
  if (count !== runTree.totalBlocks) return null

  const i = splice.from
  const treeHit = runTree.findByBlock(i)
  if (!treeHit || treeHit.entry.kind !== 'element' || treeHit.entry.blockCount !== 1) return null
  const beforeEntry = treeHit.entry
  const el = beforeEntry.domNode
  if (!el || el.nodeType !== 1 || el.parentNode !== container) return null
  const element = el as Element

  const node = root.childAt(i + (window?.from ?? 0))
  const oldNode = beforeEntry.node
  if (!node || !HIERARCHICAL_CONTAINERS.has(node.kind) || oldNode.kind !== node.kind) return null
  if (node.childCount < MIN_HIERARCHICAL_CHILDREN) return null
  if (oldNode.text !== node.text ||
    oldNode.green.leadingWidth !== node.green.leadingWidth ||
    oldNode.green.trailingWidth !== node.green.trailingWidth) return null

  const delta = edit.newTo - edit.oldTo
  if (node.childCount !== oldNode.childCount + delta) return null
  if (node.green.childAt(node.childCount - 1)?.kind === 'box_tail' ||
    oldNode.green.childAt(oldNode.childCount - 1)?.kind === 'box_tail') return null

  // Resolve the body element and optional fixed header node (titled quote).
  const isOsu = renderer.isOsuDialect()
  let bodyEl: Element | null = null
  let headerNode: Node | null = null
  let titleLeaf: Element | null = null
  const oldId = oldNode.id
  const newId = node.id

  if (node.kind === 'box' || node.kind === 'boxw' || node.kind === 'spoilerbox') {
    if (isOsu) {
      if (
        hasOsuBoxTitleTag(node) ||
        hasOsuBoxTitleTag(oldNode) ||
        node.green.childAt(0)?.kind === 'title_div' ||
        oldNode.green.childAt(0)?.kind === 'title_div'
      ) {
        return null
      }
      if (element.localName !== 'div' || !element.classList.contains('js-spoilerbox') || element.childElementCount !== 2) {
        return null
      }
      const candidate = element.lastElementChild
      if (!candidate || candidate.localName !== 'div' || !candidate.classList.contains('bbcode-spoilerbox__body')) {
        return null
      }
      bodyEl = candidate
      if (oldId && newId && oldId !== newId) {
        titleLeaf = findTitleLeafInSummary(element.firstElementChild, `t${oldId}`)
      }
    } else {
      if (element.localName !== 'details' || element.childElementCount !== 2) return null
      const candidate = element.lastElementChild
      if (!candidate || candidate.localName !== 'div' ||
        (!candidate.classList.contains('bbcode-box-body') && !candidate.classList.contains('bb-box-body'))) return null
      bodyEl = candidate
      if (oldId && newId && oldId !== newId) {
        titleLeaf = findTitleLeafInSummary(element.firstElementChild, `t${oldId}`)
      }
    }
  } else if (node.kind === 'quote') {
    if (element.localName !== 'blockquote') return null
    bodyEl = element
    const hasSource = !!(node.metadata?.source || node.text)
    if (hasSource) {
      const first = element.firstElementChild
      if (!first || first.localName !== 'div') return null
      headerNode = first
    }
  } else {
    if (element.localName !== 'div') return null
    bodyEl = element
  }

  if (element.getAttribute('data-node-id') !== oldId) return null

  const idMap = getBodyIdIndex(bodyEl)
  const totalChildren = node.childCount

  // 1. Expand [edit.from, edit.newTo) to enclosing `breaksLine` boundaries.
  let cFrom = Math.max(0, Math.min(edit.from, totalChildren))
  let cNewTo = Math.max(cFrom, Math.min(edit.newTo, totalChildren))

  const widenLeftToBreak = (): boolean => {
    let steps = 0
    while (cFrom > 0 && !breaksLine(node.green.childAt(cFrom - 1)!.kind)) {
      cFrom--
      if (++steps > 64) return false
    }
    return true
  }
  const widenRightToBreak = (): boolean => {
    let steps = 0
    while (cNewTo < totalChildren && !breaksLine(node.green.childAt(cNewTo)!.kind)) {
      cNewTo++
      if (++steps > 64) return false
    }
    return true
  }

  if (!widenLeftToBreak() || !widenRightToBreak()) return null

  // 2. Locate exact unchanged left & right DOM anchors in O(1) via `idMap`.
  let leftDom: Node | null = headerNode
  let foundLeft = false
  for (let tries = 0; tries < 16; tries++) {
    if (cFrom === 0) {
      if (isOsu) return null
      leftDom = headerNode
      foundLeft = true
      break
    }
    const anchorIdx = cFrom - 1
    const leftChild = node.childAt(anchorIdx)
    const oldLeftChild = oldNode.childAt(anchorIdx)
    if (
      leftChild &&
      leftChild === oldLeftChild &&
      (!isOsu ||
        !isNewlineNode(leftChild) ||
        (!isOsuNewlineAffecting(node.green.childAt(cFrom)) && !isOsuNewlineAffecting(oldNode.green.childAt(cFrom))))
    ) {
      const cand = idMap.get(leftChild.id)
      if (cand && cand.parentElement === bodyEl) {
        leftDom = cand
        foundLeft = true
        break
      }
    }
    cFrom = anchorIdx
    if (!widenLeftToBreak()) return null
  }
  if (!foundLeft) return null

  let rightDom: Node | null = null
  let foundRight = false
  for (let tries = 0; tries < 16; tries++) {
    const cOldTo = cNewTo - delta
    if (cNewTo >= totalChildren) {
      if (isOsu) return null
      if (cOldTo !== oldNode.childCount) return null
      rightDom = null
      foundRight = true
      break
    }
    const rightChild = node.childAt(cNewTo)
    const oldRightChild = oldNode.childAt(cOldTo)
    if (
      rightChild &&
      rightChild === oldRightChild &&
      (!isOsu ||
        !isNewlineNode(rightChild) ||
        (!isOsuNewlineAffecting(node.green.childAt(cNewTo - 1)) &&
          !isOsuNewlineAffecting(oldNode.green.childAt(cOldTo - 1))))
    ) {
      const cand = idMap.get(rightChild.id)
      if (cand && cand.parentElement === bodyEl) {
        rightDom = cand
        foundRight = true
        break
      }
    }
    cNewTo++
    if (!widenRightToBreak()) return null
  }
  if (!foundRight) return null

  if (cNewTo - cFrom > 256) return null

  // 3. Collect the exact live DOM nodes strictly between `leftDom` and `rightDom` BEFORE mutating.
  const oldSpanNodes: Node[] = []
  let cursor: Node | null = leftDom ? leftDom.nextSibling : bodyEl.firstChild
  let reachedRight = false
  while (cursor !== null) {
    if (cursor === rightDom) {
      reachedRight = true
      break
    }
    oldSpanNodes.push(cursor)
    if (oldSpanNodes.length > 512) return null
    cursor = cursor.nextSibling
  }
  if (rightDom !== null && !reachedRight) return null

  // 3b. Zero-parse fast path: single `<span class="bb-line">` with structurally identical inline children
  //     (updates only the edited Text leaf + rekeyed IDs directly — skips HTML render AND `template.innerHTML`!).
  const cOldToFinal = cNewTo - delta
  let patchedDirectly = false
  if (
    delta === 0 &&
    cNewTo > cFrom &&
    oldSpanNodes.length === 1 &&
    oldSpanNodes[0].nodeType === 1 &&
    renderer.supportsPlainBlockSplices() &&
    renderer.supportsEditableRunPatches()
  ) {
    const liveLine = oldSpanNodes[0] as Element
    if (liveLine.localName === 'span' && liveLine.classList.contains('bb-line')) {
      const oldSlice = oldNode.sliceChildren(cFrom, cOldToFinal)
      const newSlice = node.sliceChildren(cFrom, cNewTo)
      if (
        oldSlice.length === newSlice.length &&
        liveLine.childNodes.length === newSlice.length &&
        !newSlice.some(c => breaksLine(c.kind)) &&
        liveLine.getAttribute('data-node-id') === `${LINE_ID_PREFIX}${oldSlice[0].id}`
      ) {
        const ops: InlinePatchOp[] = []
        let ok = true
        for (let k = 0; k < newSlice.length; k++) {
          if (oldSlice[k] === newSlice[k]) continue
          if (!verifyInlineStructure(oldSlice[k], newSlice[k], liveLine.childNodes[k], ops)) {
            ok = false
            break
          }
        }
        if (ok) {
          commitInlineOps(container, ops)
          const prevLineId = `${LINE_ID_PREFIX}${oldSlice[0].id}`
          const nextLineId = `${LINE_ID_PREFIX}${newSlice[0].id}`
          if (prevLineId !== nextLineId) {
            idMap.delete(prevLineId)
            liveLine.setAttribute('data-node-id', nextLineId)
            idMap.set(nextLineId, liveLine)
          }
          patchedDirectly = true
        }
      }
    } else if (
      cNewTo - cFrom === 1 &&
      cOldToFinal - cFrom === 1 &&
      !breaksLine(node.green.childAt(cFrom)!.kind)
    ) {
      const oldChild = oldNode.childAt(cFrom)!
      const newChild = node.childAt(cFrom)!
      if (liveLine.getAttribute('data-node-id') === oldChild.id) {
        const ops: InlinePatchOp[] = []
        if (verifyInlineStructure(oldChild, newChild, liveLine, ops)) {
          commitInlineOps(container, ops)
          if (oldChild.id !== newChild.id) {
            idMap.delete(oldChild.id)
            idMap.set(newChild.id, liveLine)
          }
          patchedDirectly = true
        }
      }
    }
  }

  // 3c. Single-changed-inline-element fast path inside `<span class="bb-line">`:
  //     When a long line (e.g. 18+ links inside `[centre]`) has structural edits
  //     strictly inside ONE inline element child (`oldSlice[k] !== newSlice[k]`),
  //     render & morph ONLY that 1 element instead of re-rendering and morphing
  //     every untouched sibling on the line.
  if (
    !patchedDirectly &&
    delta === 0 &&
    cNewTo > cFrom + 1 &&
    oldSpanNodes.length === 1 &&
    oldSpanNodes[0].nodeType === 1
  ) {
    const liveLine = oldSpanNodes[0] as Element
    if (liveLine.localName === 'span' && liveLine.classList.contains('bb-line')) {
      const oldSlice = oldNode.sliceChildren(cFrom, cOldToFinal)
      const newSlice = node.sliceChildren(cFrom, cNewTo)
      if (
        oldSlice.length === newSlice.length &&
        liveLine.childNodes.length === newSlice.length &&
        !newSlice.some(c => breaksLine(c.kind)) &&
        liveLine.getAttribute('data-node-id') === `${LINE_ID_PREFIX}${oldSlice[0].id}`
      ) {
        let diffIdx = -1
        let singleDiff = true
        for (let k = 0; k < newSlice.length; k++) {
          if (oldSlice[k] === newSlice[k]) continue
          if (diffIdx !== -1) { singleDiff = false; break }
          diffIdx = k
        }
        if (
          singleDiff &&
          diffIdx !== -1 &&
          oldSlice[diffIdx].kind !== 'text' &&
          newSlice[diffIdx].kind !== 'text' &&
          oldSlice[diffIdx].kind !== 'paragraph' &&
          newSlice[diffIdx].kind !== 'paragraph'
        ) {
          // Under osu!, ensure no sibling text leaf on this line could participate in a spanning autolink.
          let osuSafe = true
          if (isOsu) {
            for (let k = 0; k < newSlice.length; k++) {
              const oc = oldSlice[k]
              const nc = newSlice[k]
              if ((oc.kind === 'text' && OSU_DIRECT_LEAF_UNSAFE.test(oc.text)) ||
                (nc.kind === 'text' && OSU_DIRECT_LEAF_UNSAFE.test(nc.text))) {
                osuSafe = false
                break
              }
            }
          }
          let oldCur = oldSlice[diffIdx]
          let newCur = newSlice[diffIdx]
          let liveCur: Node = liveLine.childNodes[diffIdx]
          if (
            osuSafe &&
            liveCur &&
            liveCur.nodeType === 1 &&
            (liveCur as Element).getAttribute('data-node-id') === oldCur.id
          ) {
            // Descend through single-changed inline wrapper ancestors (e.g.
            // `[size=120]` → `[url=...]` → `[color=...]`), including wrappers
            // whose children are grouped into `<span class="bb-line">` spans,
            // so we render & morph ONLY the innermost changed subtree (~120 B).
            const ancestorRekeys: Array<{ el: Element; oldId: string; newId: string }> = []
            while (
              oldCur.kind === newCur.kind &&
              SAFE_LEAF_PATCH_ANCESTORS.has(oldCur.kind) &&
              (oldCur.kind !== 'url' || oldCur.text.startsWith('=')) &&
              oldCur.text === newCur.text &&
              oldCur.green.leadingWidth === newCur.green.leadingWidth &&
              oldCur.green.trailingWidth === newCur.green.trailingWidth &&
              oldCur.childCount >= 1 &&
              oldCur.childCount === newCur.childCount
            ) {
              let innerDiff = -1
              let innerSingle = true
              let innerOsuSafe = true
              for (let m = 0; m < newCur.childCount; m++) {
                const oc = oldCur.childAt(m)!
                const nc = newCur.childAt(m)!
                if (isOsu && ((oc.kind === 'text' && OSU_DIRECT_LEAF_UNSAFE.test(oc.text)) ||
                  (nc.kind === 'text' && OSU_DIRECT_LEAF_UNSAFE.test(nc.text)))) {
                  innerOsuSafe = false
                  break
                }
                if (oc === nc) continue
                if (innerDiff !== -1) { innerSingle = false; break }
                innerDiff = m
              }
              if (!innerOsuSafe || !innerSingle || innerDiff === -1) break
              const nextOld = oldCur.childAt(innerDiff)!
              const nextNew = newCur.childAt(innerDiff)!
              if (nextOld.kind === 'text' || nextNew.kind === 'text') break

              let nextLive: Node | null = null
              let wrappingLine: Element | null = null
              if (liveCur.childNodes.length === newCur.childCount) {
                const cand = liveCur.childNodes[innerDiff]
                if (cand && cand.nodeType === 1 && (cand as Element).getAttribute('data-node-id') === nextOld.id) {
                  nextLive = cand
                }
              } else if (liveCur.childNodes.length <= 32) {
                // Wrapper grouped its lines into `<span class="bb-line">` spans; scan its few lines.
                for (let li = 0; li < liveCur.childNodes.length; li++) {
                  const ln = liveCur.childNodes[li]
                  if (ln.nodeType !== 1) continue
                  const lnEl = ln as Element
                  if (lnEl.localName === 'span' && lnEl.classList.contains('bb-line')) {
                    for (let ci = 0; ci < lnEl.childNodes.length; ci++) {
                      const ch = lnEl.childNodes[ci]
                      if (ch.nodeType === 1 && (ch as Element).getAttribute('data-node-id') === nextOld.id) {
                        nextLive = ch
                        if (ci === 0 && lnEl.getAttribute('data-node-id') === `${LINE_ID_PREFIX}${nextOld.id}`) {
                          wrappingLine = lnEl
                        }
                        break
                      }
                    }
                    if (nextLive) break
                  } else if (lnEl.getAttribute('data-node-id') === nextOld.id) {
                    nextLive = lnEl
                    break
                  }
                }
              }
              if (!nextLive) break

              if (oldCur.id !== newCur.id) {
                ancestorRekeys.push({ el: liveCur as Element, oldId: oldCur.id, newId: newCur.id })
              }
              if (wrappingLine && nextOld.id !== nextNew.id) {
                ancestorRekeys.push({
                  el: wrappingLine,
                  oldId: `${LINE_ID_PREFIX}${nextOld.id}`,
                  newId: `${LINE_ID_PREFIX}${nextNew.id}`,
                })
              }
              oldCur = nextOld
              newCur = nextNew
              liveCur = nextLive
            }

            const childHtml = renderer.render(newCur)
            const template = bodyEl.ownerDocument.createElement('template')
            template.innerHTML = childHtml
            if (template.content.childNodes.length === 1 && template.content.firstChild!.nodeType === 1) {
              const freshChild = template.content.firstChild as Element
              if ((liveCur as Element).tagName === freshChild.tagName) {
                morphTemplateElement(liveCur as Element, freshChild)
              } else {
                liveCur.parentNode!.replaceChild(freshChild, liveCur)
              }
              for (let r = 0; r < ancestorRekeys.length; r++) {
                ancestorRekeys[r].el.setAttribute('data-node-id', ancestorRekeys[r].newId)
              }
              if (diffIdx === 0) {
                const prevLineId = `${LINE_ID_PREFIX}${oldSlice[0].id}`
                const nextLineId = `${LINE_ID_PREFIX}${newSlice[0].id}`
                if (prevLineId !== nextLineId) {
                  idMap.delete(prevLineId)
                  liveLine.setAttribute('data-node-id', nextLineId)
                  idMap.set(nextLineId, liveLine)
                }
              }
              patchedDirectly = true
            }
          }
        }
      }
    }
  }

  if (!patchedDirectly) {
    // 4. Render ONLY the edited line slice [cFrom, cNewTo) — O(log C + Δ).
    const fragHtml = renderer.renderContainerLineSlice(node, cFrom, cNewTo)
    if (fragHtml === null) return null

    const template = bodyEl.ownerDocument.createElement('template')
    template.innerHTML = fragHtml
    const newSpanNodes = Array.from(template.content.childNodes)

    // 5. Commit DOM splice & maintain `idMap` in O(Δ).
    if (
      oldSpanNodes.length === 1 &&
      newSpanNodes.length === 1 &&
      oldSpanNodes[0].nodeType === 1 &&
      newSpanNodes[0].nodeType === 1 &&
      (oldSpanNodes[0] as Element).tagName === (newSpanNodes[0] as Element).tagName
    ) {
      const liveEl = oldSpanNodes[0] as Element
      const freshEl = newSpanNodes[0] as Element
      const prevLineId = liveEl.getAttribute('data-node-id')
      if (prevLineId) idMap.delete(prevLineId)
      morphTemplateElement(liveEl, freshEl)
      const nextLineId = liveEl.getAttribute('data-node-id')
      if (nextLineId) idMap.set(nextLineId, liveEl)
    } else {
      for (let k = 0; k < oldSpanNodes.length; k++) {
        const oldN = oldSpanNodes[k]
        if (oldN.nodeType === 1) {
          const oid = (oldN as Element).getAttribute('data-node-id')
          if (oid) idMap.delete(oid)
        }
        bodyEl.removeChild(oldN)
      }
      for (let k = 0; k < newSpanNodes.length; k++) {
        const newN = newSpanNodes[k]
        if (newN.nodeType === 1) {
          const nid = (newN as Element).getAttribute('data-node-id')
          if (nid) idMap.set(nid, newN as Element)
        }
      }
      bodyEl.insertBefore(template.content, rightDom)
    }
  }

  // Update container wrapper id & box title leaf id (preserving <details open>).
  if (newId && newId !== oldId) {
    element.setAttribute('data-node-id', newId)
    if (titleLeaf) {
      titleLeaf.setAttribute(TEXT_LEAF_ATTR, `t${newId}`)
      rekeyPreviewTextLeaf(container, `t${oldId}`, `t${newId}`, titleLeaf)
    }
  }

  const key = blockKey(node, i)
  cache.runTree = runTree.replaceAt(treeHit.entryIndex, {
    ...beforeEntry,
    node,
    key,
    html: '',
    blockKeys: [key],
    domNode: element,
    hierarchicalBody: true,
  })
  cache.legacySynced = false
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: count, patched: 1, windowed: true }
}

function applyRunTreeSplice(
  container: HTMLElement,
  root: RedNode,
  renderer: HTMLRenderer,
  runTree: RunSumTree,
  windowFrom: number,
  targetTotal: number,
  oldSpliceFrom: number,
  oldSpliceTo: number,
  newSpliceFrom: number,
  newSpliceTo: number,
  isOsu: boolean,
  minAllowedBFrom = 0,
): { nextTree: RunSumTree; patched: number } | null {
  const oldTotal = runTree.totalBlocks

  // 1. Expand block splice by ±1 for sibling context, then snap to whole RunEntry
  //    boundaries and absorb adjacent text/none/context-sensitive entries.
  let bFrom = Math.max(0, oldSpliceFrom - 1)
  let bOldTo = Math.min(oldTotal, oldSpliceTo + 1)

  let eFrom: number
  if (bFrom >= oldTotal) {
    eFrom = runTree.entryCount
    bFrom = oldTotal
  } else {
    const startHit = runTree.findByBlock(bFrom)
    if (!startHit) return null
    eFrom = startHit.entryIndex
    bFrom = startHit.blockStart
  }
  let widenedLeft = 0
  while (eFrom > 0) {
    const prev = runTree.entryAt(eFrom - 1)!.entry
    if (!shouldWidenOverEntry(prev, isOsu)) break
    if (++widenedLeft > MAX_SPLICE_WIDEN) return null
    eFrom--
    bFrom -= prev.blockCount
  }
  if (bFrom < minAllowedBFrom) return null

  let eOldTo: number
  if (bOldTo >= oldTotal) {
    eOldTo = runTree.entryCount
    bOldTo = oldTotal
  } else {
    const endHit = runTree.findByBlock(bOldTo)
    if (!endHit) return null
    if (bOldTo > endHit.blockStart) {
      eOldTo = endHit.entryIndex + 1
      bOldTo = endHit.blockStart + endHit.entry.blockCount
    } else {
      eOldTo = endHit.entryIndex
      bOldTo = endHit.blockStart
    }
  }
  let widenedRight = 0
  while (eOldTo < runTree.entryCount) {
    const next = runTree.entryAt(eOldTo)!.entry
    if (!shouldWidenOverEntry(next, isOsu)) break
    if (++widenedRight > MAX_SPLICE_WIDEN) return null
    eOldTo++
    bOldTo += next.blockCount
  }

  const bNewFrom = newSpliceFrom - (oldSpliceFrom - bFrom)
  const bNewTo = newSpliceTo + (bOldTo - oldSpliceTo)
  if (bNewFrom < 0 || bNewTo < bNewFrom || bNewTo > targetTotal) return null

  // 2. Fetch ONLY the affected slices from RedSumTree and RunSumTree: O(log B + Δ).
  const oldEntries = runTree.sliceEntries(eFrom, eOldTo)
  const newBlocks = root.sliceChildren(windowFrom + bNewFrom, windowFrom + bNewTo)

  // Map unchanged single-block RedNodes inside the window to avoid re-rendering them.
  const oldBySingleNode = new Map<RedNode, RunEntry>()
  for (let i = 0; i < oldEntries.length; i++) {
    const e = oldEntries[i]
    if (e.blockCount === 1 && !oldBySingleNode.has(e.node)) {
      oldBySingleNode.set(e.node, e)
    }
  }

  // 3. Build new RunEntries for ONLY the affected slice.
  const newEntries: RunEntry[] = []
  let textRun: RunEntry | null = null
  for (let i = 0; i < newBlocks.length; i++) {
    const node = newBlocks[i]
    const localBlockIdx = bNewFrom + i
    const key = blockKey(node, localBlockIdx)
    const cached = oldBySingleNode.get(node)
    if (cached && !isContextSensitive(node)) {
      if (cached.kind === 'none') {
        textRun = null
        newEntries.push({
          key,
          kind: 'none',
          blockCount: 1,
          domCount: 0,
          html: '',
          blockKeys: [key],
          node,
          domNode: null,
        })
        continue
      }
      if (cached.kind === 'element') {
        textRun = null
        newEntries.push({
          key,
          kind: 'element',
          blockCount: 1,
          domCount: 1,
          html: cached.html,
          blockKeys: [key],
          node,
          domNode: null,
          literalText: cached.literalText,
          hierarchicalBody: cached.hierarchicalBody,
        })
        continue
      }
    }
    const html = renderer.render(node)
    const kind = classifyHtml(html)
    if (kind === 'none') {
      textRun = null
      newEntries.push({
        key,
        kind: 'none',
        blockCount: 1,
        domCount: 0,
        html: '',
        blockKeys: [key],
        node,
        domNode: null,
      })
    } else if (kind === 'element') {
      textRun = null
      newEntries.push({
        key,
        kind: 'element',
        blockCount: 1,
        domCount: 1,
        html,
        blockKeys: [key],
        node,
        domNode: null,
      })
    } else if (textRun) {
      textRun.html += html
      textRun.blockCount++
      textRun.blockKeys.push(key)
      ;(textRun.blockNodes ??= [textRun.node]).push(node)
    } else {
      textRun = {
        key,
        kind: 'text',
        blockCount: 1,
        domCount: 1,
        html,
        blockKeys: [key],
        node,
        domNode: null,
      }
      newEntries.push(textRun)
    }
  }

  // 4. Trim identical prefix and suffix entries so untouched neighbors keep their DOM untouched.
  let lead = 0
  const maxLead = Math.min(oldEntries.length, newEntries.length)
  while (lead < maxLead && isSameEntryUnchanged(oldEntries[lead], newEntries[lead])) {
    newEntries[lead].domNode = oldEntries[lead].domNode
    newEntries[lead].literalText = oldEntries[lead].literalText
    newEntries[lead].hierarchicalBody = oldEntries[lead].hierarchicalBody
    lead++
  }

  let trail = 0
  const maxTrail = Math.min(oldEntries.length - lead, newEntries.length - lead)
  while (
    trail < maxTrail &&
    isSameEntryUnchanged(
      oldEntries[oldEntries.length - 1 - trail],
      newEntries[newEntries.length - 1 - trail],
    )
  ) {
    const o = oldEntries[oldEntries.length - 1 - trail]
    const n = newEntries[newEntries.length - 1 - trail]
    n.domNode = o.domNode
    n.literalText = o.literalText
    n.hierarchicalBody = o.hierarchicalBody
    trail++
  }

  if (lead + trail === oldEntries.length && lead + trail === newEntries.length) {
    return { nextTree: runTree, patched: 0 }
  }

  const oldMid = oldEntries.slice(lead, oldEntries.length - trail)
  const newMid = newEntries.slice(lead, newEntries.length - trail)

  // 5. Locate exact DOM anchor immediately after `oldMid` in O(log_64 B).
  let afterDom: Node | null = null
  for (let i = oldEntries.length - trail; i < oldEntries.length; i++) {
    if (oldEntries[i].domCount > 0) {
      afterDom = oldEntries[i].domNode
      break
    }
  }
  if (afterDom === null) afterDom = runTree.findNextDomNode(eOldTo)
  if (afterDom !== null && afterDom.parentNode !== container) return null

  const oldDomEntries: RunEntry[] = []
  for (let i = 0; i < oldMid.length; i++) {
    const e = oldMid[i]
    if (e.domCount > 0) {
      if (e.domNode === null || e.domNode.parentNode !== container) return null
      oldDomEntries.push(e)
    }
  }
  const newDomEntries: RunEntry[] = []
  for (let i = 0; i < newMid.length; i++) {
    if (newMid[i].domCount > 0) newDomEntries.push(newMid[i])
  }

  // 6. Fast batch path for pure bulk inserts / replaces with many new element runs (e.g. large paste).
  const oldRunByKey = new Map<string, RunEntry>()
  const oldRunByNode = new Map<RedNode, RunEntry>()
  const oldDomByKey = new Map<string, Node>()
  const oldDomByNode = new Map<RedNode, Node>()
  for (let i = 0; i < oldDomEntries.length; i++) {
    const e = oldDomEntries[i]
    oldRunByKey.set(e.key, e)
    oldDomByKey.set(e.key, e.domNode!)
    if (!oldRunByNode.has(e.node)) {
      oldRunByNode.set(e.node, e)
      oldDomByNode.set(e.node, e.domNode!)
    }
  }

  const newKeySet = new Set<string>()
  const newByNode = new Map<RedNode, RunEntry>()
  for (let i = 0; i < newDomEntries.length; i++) {
    const e = newDomEntries[i]
    newKeySet.add(e.key)
    if (!newByNode.has(e.node)) newByNode.set(e.node, e)
  }

  let hasAnySurvivor = false
  for (let i = 0; i < oldDomEntries.length; i++) {
    if (newKeySet.has(oldDomEntries[i].key) || newByNode.has(oldDomEntries[i].node)) {
      hasAnySurvivor = true
      break
    }
  }

  let patched = 0

  // Bulk batch-template path: when inserting >= 8 brand-new element runs with zero survivors
  // (e.g. pasting 64–4000 blocks), one <template> parse beats N separate parses.
  if (
    !hasAnySurvivor &&
    newDomEntries.length >= 8 &&
    newDomEntries.every(e => e.kind === 'element')
  ) {
    let html = ''
    for (let i = 0; i < newDomEntries.length; i++) html += newDomEntries[i].html
    const template = container.ownerDocument.createElement('template')
    template.innerHTML = html
    const fragKids = template.content.childNodes
    if (fragKids.length !== newDomEntries.length) throw new ReshapedRunError()
    for (let i = 0; i < newDomEntries.length; i++) {
      const node = fragKids[i]
      if (node.nodeType !== 1) throw new ReshapedRunError()
      const tag = renderedTag(newDomEntries[i].html)
      if (tag !== null && (node as Element).tagName.toUpperCase() !== tag) throw new ReshapedRunError()
      newDomEntries[i].domNode = node
    }
    for (let i = 0; i < oldDomEntries.length; i++) {
      container.removeChild(oldDomEntries[i].domNode!)
    }
    container.insertBefore(template.content, afterDom)
    patched = newDomEntries.length + oldDomEntries.length
  } else {
    // Scoped keyed reconcile with orphan adoption (preserves <details open> and in-place morphing).
    const adopted = adoptOrphanRuns(
      oldDomEntries,
      (idx) => oldDomEntries[idx].domNode,
      newDomEntries,
      (run) => newKeySet.has(run.key) || newByNode.has(run.node),
      (run) => oldRunByKey.has(run.key) || oldRunByNode.has(run.node),
    )
    for (const [oldIdx, run] of adopted) {
      const old = oldDomEntries[oldIdx]
      oldDomByKey.set(run.key, old.domNode!)
      oldRunByKey.set(run.key, old)
    }

    const removed = new Set<Node>()
    for (let i = 0; i < oldDomEntries.length; i++) {
      const e = oldDomEntries[i]
      if (newKeySet.has(e.key) || newByNode.has(e.node) || adopted.has(i)) continue
      const dom = e.domNode!
      if (!removed.has(dom)) {
        removed.add(dom)
        container.removeChild(dom)
        patched++
      }
    }

    let cursor: Node | null = null
    for (let i = 0; i < oldDomEntries.length; i++) {
      const dom = oldDomEntries[i].domNode!
      if (!removed.has(dom)) {
        cursor = dom
        break
      }
    }
    if (cursor === null) cursor = afterDom

    for (let i = 0; i < newDomEntries.length; i++) {
      const run = newDomEntries[i]
      const prev = oldRunByKey.get(run.key) ?? oldRunByNode.get(run.node)
      const element = oldDomByKey.get(run.key) ?? oldDomByNode.get(run.node)

      if (!element) {
        const fresh = nodeFromHtml(run.html)
        container.insertBefore(fresh, cursor)
        run.domNode = fresh
        patched++
        continue
      }

      if (element !== cursor) {
        container.insertBefore(element, cursor)
      } else {
        cursor = cursor?.nextSibling ?? null
      }

      if (prev && !prev.hierarchicalBody && prev.blockKeys.length === run.blockKeys.length && prev.html === run.html) {
        run.domNode = element
        continue
      }

      run.domNode = updateRunContent(container, element, run, renderer, prev?.hierarchicalBody ? undefined : prev)
      patched++
    }

    // Safety net for any leftover nodes before `afterDom`.
    let tail = cursor
    while (tail !== afterDom && tail !== null) {
      const next = tail.nextSibling
      container.removeChild(tail)
      tail = next
    }
  }

  const nextTree = runTree.splice(eFrom + lead, eOldTo - trail, newMid)
  if (!isRunTreeDomSynced(container, nextTree)) {
    throw new ReshapedRunError()
  }
  return { nextTree, patched }
}

/**
 * O(log_64 E) live DOM boundary verification for `RunSumTree`.
 *
 * Avoids touching `container.childNodes.length` on every keystroke, which
 * invalidates and rebuilds live `NodeList` arrays in O(M) across large
 * containers (both in jsdom after descendant text/attr mutations and in
 * browsers after direct-child splices).
 */
function isRunTreeDomSynced(container: HTMLElement, runTree: RunSumTree): boolean {
  const domCount = runTree.totalDom
  const first = container.firstChild
  if (domCount === 0) return first === null
  if (first === null) return false
  const expectedFirst = runTree.firstDom()
  if (expectedFirst === null || first !== expectedFirst) return false
  const last = container.lastChild
  if (domCount === 1) return last === first
  const expectedLast = runTree.lastDom()
  if (expectedLast === null || last !== expectedLast || first === last) return false
  if (domCount === 2) return first.nextSibling === last
  return true
}

/**
 * Universal O(log_64 B + Δ) splice reconciler backed by `RunSumTree`.
 *
 * Works for BOTH plain and rich BBCode documents (`[b]`, `[color]`, `[box]`,
 * `[quote]`, `[url]`, `'none'` swallowed newlines, merged bare-text runs)
 * without EVER flattening `rootNode.children`, rebuilding `keys[]` / `PatchRun[]`,
 * or walking `container.childNodes[i]`.
 */
function patchRichBlockSplice(
  container: HTMLElement,
  root: RedNode,
  renderer: HTMLRenderer,
  cache: PatchCache,
  splice: BlockSplice,
): PatchBlocksStats | null {
  const runTree = cache.runTree
  if (runTree === null || cache.renderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    !renderer.supportsRichBlockSplices()) return null
  const window = getBlockWindow(root)
  const windowFrom = window?.from ?? 0
  const newTotal = window ? window.to - window.from : root.childCount
  const oldTotal = runTree.totalBlocks
  const delta = splice.newTo - splice.oldTo
  const postEditTotal = oldTotal + delta
  if (newTotal !== postEditTotal && !splice.tailAdjusted) return null
  if (!isRunTreeDomSynced(container, runTree)) return null

  // No-op splice (e.g. offscreen edit outside mounted viewport window).
  if (newTotal === postEditTotal && splice.from === splice.oldTo && splice.from === splice.newTo) {
    cache.renderedRoot = root.green
    cache.renderedWindow = window
    return { mode: 'blocks', total: newTotal, patched: 0, windowed: true }
  }

  if (splice.oldTo - splice.from > 8192 || splice.newTo - splice.from > 8192) return null

  const isOsu = renderer.isOsuDialect()
  let curTree = runTree
  let totalPatched = 0

  if (newTotal === postEditTotal) {
    const res = applyRunTreeSplice(
      container, root, renderer, curTree, windowFrom, newTotal,
      splice.from, splice.oldTo, splice.from, splice.newTo, isOsu,
    )
    if (!res) return null
    curTree = res.nextTree
    totalPatched = res.patched
  } else if (newTotal < postEditTotal) {
    // Fixed-chunk viewport pushed a few blocks off its bottom edge after an
    // insertion: trim the bottom tail first (preserves pre-edit indices), then
    // apply the edit splice. If they overlap, coalesce into one splice.
    const oldTailCut = newTotal - delta
    if (oldTailCut < splice.oldTo) return null
    if (oldTailCut <= splice.oldTo + 2) {
      const merged = applyRunTreeSplice(
        container, root, renderer, curTree, windowFrom, newTotal,
        splice.from, oldTotal, splice.from, newTotal, isOsu,
      )
      if (!merged) return null
      curTree = merged.nextTree
      totalPatched = merged.patched
    } else {
      const trimmed = applyRunTreeSplice(
        container, root, renderer, curTree, windowFrom, newTotal,
        oldTailCut, oldTotal, newTotal, newTotal, isOsu, splice.oldTo,
      )
      if (!trimmed) return null
      curTree = trimmed.nextTree
      totalPatched += trimmed.patched
      const edited = applyRunTreeSplice(
        container, root, renderer, curTree, windowFrom, newTotal,
        splice.from, splice.oldTo, splice.from, splice.newTo, isOsu,
      )
      if (!edited) throw new ReshapedRunError()
      curTree = edited.nextTree
      totalPatched += edited.patched
    }
  } else {
    // Fixed-chunk viewport pulled a few blocks into its bottom edge after a
    // deletion: apply the edit splice first, then append the newly exposed tail.
    const edited = applyRunTreeSplice(
      container, root, renderer, curTree, windowFrom, newTotal,
      splice.from, splice.oldTo, splice.from, splice.newTo, isOsu,
    )
    if (!edited) return null
    curTree = edited.nextTree
    totalPatched += edited.patched
    const appended = applyRunTreeSplice(
      container, root, renderer, curTree, windowFrom, newTotal,
      postEditTotal, postEditTotal, postEditTotal, newTotal, isOsu,
    )
    if (!appended) throw new ReshapedRunError()
    curTree = appended.nextTree
    totalPatched += appended.patched
  }

  if (curTree.totalBlocks !== newTotal || container.childNodes.length !== curTree.totalDom) {
    throw new ReshapedRunError()
  }

  cache.runTree = curTree
  cache.legacySynced = false
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: newTotal, patched: totalPatched, windowed: true }
}

/** Full rebuild of the container from the whole tree. */
function fullRebuild(
  container: HTMLElement,
  rootNode: RedNode,
  renderer: HTMLRenderer,
  cache: PatchCache,
): PatchBlocksStats {
  const rendered = renderer.renderDocumentBlocks(rootNode)
  container.innerHTML = rendered ? rendered.join('') : renderer.render(rootNode)
  const blocks = rootNode.children
  const keys: string[] = []
  cache.lastHtml.clear()
  cache.lastNode.clear()
  cache.lastClass.clear()
  cache.lastKeySet = new Set()
  for (let i = 0; i < blocks.length; i++) {
    const node = blocks[i]
    const key = blockKey(node, i)
    keys.push(key)
    cache.lastKeySet.add(key)
    const html = rendered ? rendered[i] : renderer.render(node)
    cache.lastHtml.set(key, html)
    cache.lastNode.set(key, node)
    cache.lastClass.set(key, classifyHtml(html))
  }
  cache.lastKeys = keys
  cache.lastRuns = buildRuns(blocks, keys, (node, key) => ({
    html: cache.lastHtml.get(key)!,
    kind: cache.lastClass.get(key)!,
  }))
  // A run list the DOM does not mirror is no base to patch from: forget it, so
  // the desync guard sends the next patch here again.
  if (!domMirrorsRuns(container, cache.lastRuns)) {
    cache.lastRuns = []
    cache.runTree = null
  } else {
    const entries = buildRunEntriesFromDom(container, blocks, keys, (_node, key) => ({
      html: cache.lastHtml.get(key)!,
      kind: cache.lastClass.get(key)!,
    }))
    cache.runTree = RunSumTree.fromEntries(entries)
  }
  cache.legacySynced = true
  recordSnapshot(cache, rootNode, renderer)
  return { mode: 'full', total: blocks.length, patched: blocks.length }
}

/**
 * Whether the whole-document parse put every run in its own node.
 *
 * The HTML parser reshapes malformed markup across block boundaries, and a
 * node count can survive that by coincidence: a `[box]` whose unbalanced body
 * pushes trailing text out of its `<details>` still yields one element, and
 * that text merges into the bare-text run after it — same count, but the text
 * node now holds text the run does not. The cached run would then be skipped
 * as unchanged forever. So each slot is checked for its kind and tag, and each
 * text run for its exact text. O(runs), and text runs are a few characters.
 */
function domMirrorsRuns(container: ParentNode, runs: readonly PatchRun[]): boolean {
  const nodes = container.childNodes
  if (nodes.length !== runs.length) return false
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    const node = nodes[i]
    if (run.kind === 'element') {
      if (node.nodeType !== 1) return false
      const tag = renderedTag(run.html)
      if (tag !== null && (node as Element).tagName.toUpperCase() !== tag) return false
    } else if (node.nodeType !== 3 || (node as Text).data !== textOfRun(run.html)) {
      return false
    }
  }
  return true
}

/**
 * The text a bare-text run's HTML parses to: `escapeHtml`'s entities decoded
 * and line endings normalized as the HTML parser does. Null when the run holds
 * markup, which a single text node cannot mirror.
 */
function textOfRun(html: string): string | null {
  if (html.includes('<')) return null
  let text = html
  if (text.includes('&')) {
    text = text.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) =>
      e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : "'")
  }
  if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n')
  return text
}

/**
 * Reconcile `container`'s children against `rootNode`'s top-level blocks by
 * stable key, over the RUN lists (which mirror the DOM 1:1 — see module docs).
 *
 * Surviving runs keep the SAME DOM node (moved in place when their position
 * shifted, so identity and runtime state survive); new runs are inserted;
 * orphans are removed at the tail. Content changes morph element runs in place
 * and swap the text node of text runs.
 *
 * Returns what was done so callers/tests can assert the fast path fired.
 */
function reconcileKeyed(
  container: HTMLElement,
  rootNode: RedNode,
  keys: string[],
  renderer: HTMLRenderer,
  cache: PatchCache,
  options: PatchBlocksOptions,
): PatchBlocksStats {
  const oldRuns = cache.lastRuns
  const oldRunByKey = new Map(oldRuns.map((r) => [r.key, r]))

  // Old DOM ↔ run-key map (1:1 by construction — runs mirror childNodes).
  const oldByKey = new Map<string, Node>()
  for (let i = 0; i < oldRuns.length; i++) {
    const child = container.childNodes[i]
    if (child) oldByKey.set(oldRuns[i].key, child)
  }

  // ── Pass 1 (no DOM writes): compute the new runs. Reference-equal blocks
  // reuse their cached html/classification (no render); changed blocks render.
  // ── Pass 2: reconcile the DOM against the new run order.
  // Ambos passes comparten el fallback: si el render de un bloque o el morph
  // lanzan, se notifica vía onError y se reconstruye completo (el contrato
  // histórico de patchBlocksInto es nunca lanzar hacia el llamante).
  const blocks = rootNode.children
  let runs: PatchRun[]
  let patched = 0
  try {
    runs = buildRuns(blocks, keys, (node, key) => {
      if (cache.lastNode.get(key) === node && !isContextSensitive(node)) {
        return { html: cache.lastHtml.get(key) ?? '', kind: cache.lastClass.get(key) ?? 'none' }
      }
      const html = renderer.render(node)
      const kind = classifyHtml(html)
      cache.lastHtml.set(key, html)
      cache.lastNode.set(key, node)
      cache.lastClass.set(key, kind)
      return { html, kind }
    })

    // ── Pre-pass: drop DOM nodes whose run no longer exists. ──────────────
    // A run whose key vanished (its block was replaced by a new id — e.g.
    // typing at the START of the document re-keys the first block) must leave
    // the DOM BEFORE the reconcile loop. The old algorithm only removed it at
    // the tail: every surviving run then saw `element !== anchor` (the corpse
    // sat at the front) and got moved one slot — 79997 `insertBefore` calls on
    // an 80k-child container ≈ 14s. Removing orphans first means a pure shift
    // (insert/delete anywhere) moves ZERO nodes.
    const newKeySet = new Set<string>()
    for (let i = 0; i < runs.length; i++) newKeySet.add(runs[i].key)
    // An orphan that held a brand-new run's slot is morphed, not replaced:
    // registered under the new key, the walk below finds it like a survivor.
    const adopted = adoptOrphanRuns(
      oldRuns,
      (index) => container.childNodes[index],
      runs,
      (run) => newKeySet.has(run.key),
      (run) => oldRunByKey.has(run.key),
    )
    for (const [oldIndex, run] of adopted) {
      const node = container.childNodes[oldIndex]
      if (!node) continue
      oldByKey.set(run.key, node)
      oldRunByKey.set(run.key, oldRuns[oldIndex])
    }
    // Walk the OLD runs; any whose key is gone is an orphan. `childNodes` is a
    // live list, so collect the nodes first, then remove them (the survivors
    // keep their identity — this is what preserves open `<details>`).
    const orphanNodes: Node[] = []
    for (let i = 0; i < oldRuns.length; i++) {
      if (!newKeySet.has(oldRuns[i].key) && !adopted.has(i)) {
        const node = container.childNodes[i]
        if (node) orphanNodes.push(node)
      }
    }
    for (let i = 0; i < orphanNodes.length; i++) {
      container.removeChild(orphanNodes[i])
    }

    // ── Pass 2: reconcile the DOM against the new run order. ──────────────
    // `anchor` is the next DOM node the new order expects; walking it with
    // `nextSibling` (not `childNodes[domIndex]`) means a node already in place
    // is never touched, and a freshly inserted node does not shift the anchor
    // of every run after it.
    let anchor: Node | null = container.firstChild
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]
      const prev = oldRunByKey.get(run.key)
      const element = oldByKey.get(run.key)

      if (!element) {
        // Brand-new run (block insertion, id churn, text-run split).
        container.insertBefore(nodeFromHtml(run.html), anchor)
        patched++
        continue
      }

      if (element !== anchor) {
        // Surviving run that moved (a genuine reorder): move the SAME node —
        // its runtime state survives. A pure shift never lands here: the
        // orphan pre-pass already removed the node that used to sit in front.
        container.insertBefore(element, anchor)
      } else {
        anchor = anchor!.nextSibling
      }

      // Unchanged content (same composition, same rendered output).
      if (prev && prev.blockKeys.length === run.blockKeys.length && prev.html === run.html) {
        continue
      }

      updateRunContent(container, element, run, renderer, prev)
      patched++
    }
  } catch (err) {
    if (!(err instanceof ReshapedRunError)) options.onError?.(err)
    return fullRebuild(container, rootNode, renderer, cache)
  }

  // Safety net: with orphans removed up front and every surviving node walked
  // exactly once by the loop, nothing should remain — but if a run rendered to
  // a different node count than last time (parser merge edge), drop the tail.
  while (container.childNodes.length > runs.length) {
    container.removeChild(container.childNodes[runs.length])
  }

  // Prune the cache: removed blocks leave dead entries, and node ids are never
  // reused, so without pruning the maps would grow unbounded between rebuilds.
  if (cache.lastNode.size !== keys.length) {
    const live = new Set(keys)
    for (const k of Array.from(cache.lastNode.keys())) {
      if (!live.has(k)) {
        cache.lastNode.delete(k)
        cache.lastHtml.delete(k)
        cache.lastClass.delete(k)
      }
    }
  }
  // The cumulative key set stays hot while the document churns ids (typing at
  // the start minted a fresh id per keystroke); rebuild it once it dwarfs the
  // live document so the `added` guard stays cheap forever.
  if (cache.lastKeySet.size > keys.length * 2) {
    cache.lastKeySet = new Set(keys)
  }

  cache.lastKeys = keys
  cache.lastRuns = runs
  cache.runTree = RunSumTree.fromEntries(
    buildRunEntriesFromDom(container, blocks, keys, (_node, key) => ({
      html: cache.lastHtml.get(key) ?? '',
      kind: cache.lastClass.get(key) ?? 'none',
    })),
  )
  cache.legacySynced = true
  recordSnapshot(cache, rootNode, renderer)
  return { mode: 'blocks', total: keys.length, patched }
}

/**
 * Below this many top-level blocks, skip the windowed path entirely.
 *
 * The windowed bookkeeping (churn scan, key/reference unions, scoped maps,
 * anchor walk) costs a fixed ~2-3 ms; the full keyed walk costs O(blocks).
 * Measured crossover on this module's shape (100 to 4000 blocks, typing and
 * mid-document edits on the real 500 KB fixture): the windowed path wins at
 * EVERY size — 2× on the 457-block fixture and still ahead at 4000. The
 * earlier "crossover well above 2k" claim predates the lazy-offset work,
 * which removed the per-block range reads the windowed path used to pay
 * (the walk now locates the window by churn and reads nothing). The
 * threshold sits at 200 to skip the bookkeeping only for tiny documents
 * where a single innerHTML parse beats either reconcile.
 */
const MIN_WINDOWED_BLOCKS = 200

/**
 * Windowed reconciliation — the 500k-character path.
 *
 * The full `reconcileKeyed` walks every run of the document, which at 100k+
 * top-level blocks costs tens of milliseconds per keystroke even when only a
 * handful of blocks changed. With a `change` range (the model knows exactly
 * what it edited) plus the parser's red-subtree reuse (blocks the edit did not
 * touch are the SAME RedNode objects), this path locates the edited region by
 * source offset and reconciles ONLY the runs overlapping it:
 *
 *   - the NEW runs overlapping [start, end)  (new coordinates), and
 *   - the OLD runs overlapping [start, endOld) (OLD coordinates — `endOld` is
 *     what keeps this correct when the edit inserted or deleted blocks, where
 *     index-based mapping would land on the wrong old runs).
 *
 * Everything outside the window is guaranteed unchanged by the incremental
 * parser contract (green-sharing → red reuse → reference identity), so its DOM
 * nodes are left completely untouched — a pure shift now costs O(window)
 * instead of O(document). The window is still reconciled by stable key with
 * the same morph/insert/remove semantics as the full path, so runtime state
 * (an open `<details>`) inside the edited region survives.
 *
 * Returns the stats, or `null` when the caller should fall back to the full
 * reconcile: no reliable window (whole-document edit), the tree churned
 * outside the window (a rebuild where the parser contract does not hold), or
 * the document is small enough that the full walk is already cheaper than the
 * windowed bookkeeping (see `MIN_WINDOWED_BLOCKS`).
 */
function reconcileWindowed(
  container: HTMLElement,
  rootNode: RedNode,
  change: TextChangeRange,
  renderer: HTMLRenderer,
  cache: PatchCache,
  options: PatchBlocksOptions,
): PatchBlocksStats | null {
  const blocks = rootNode.children
  const n = blocks.length
  if (n === 0) return null
  const minBlocks = options.minWindowedBlocks ?? MIN_WINDOWED_BLOCKS
  if (n < minBlocks) return null
  const __bail = (): null => null

  // ── Block window (new coordinates), derived from the CHURN. ────────────
  // The incremental parser re-keys every block inside its reparse window
  // (roughly [first-1, last+2], plus a leftward walk over newline runs) and
  // leaves everything else reference-identical. So the blocks the edit really
  // touched are exactly the ones that are NOT reference-identical to the
  // cache. Walk outward from the churn until the blocks are identical again:
  // the resulting window is exact by construction — no margin guessing, and
  // it stays small because a normal edit churns only the parser's window.
  //
  // The window is seeded by CHURN, not by source span: locating it through
  // ranges reads `blocks[i].range` for every block up to the edit, and each
  // read materializes the pending lazy shift of every displaced-but-unchanged
  // block (see `RedNode.setStart`) — the subtree walk the lazy shift was
  // meant to eliminate, moved from buildRed to here. By the partition
  // invariant the edit always lands inside some churned block, so the churn
  // scan finds the same window and reads nothing. Keyed with `blockKey` (the
  // same criterion the cache uses) — a bare `.id` would silently treat every
  // block as churned if an id were ever falsy, bailing to the full path on
  // every keystroke.
  const churned = (b: RedNode, i: number): boolean =>
    cache.lastNode.get(blockKey(b, i)) !== b
  let firstChanged = n
  for (let i = 0; i < n; i++) {
    if (churned(blocks[i], i)) {
      firstChanged = i
      break
    }
  }
  let lastChanged = -1
  for (let i = n - 1; i >= 0; i--) {
    if (churned(blocks[i], i)) {
      lastChanged = i
      break
    }
  }
  // Defensive pin when nothing churned (an edit with no observable effect, or
  // a first patch where the cache was still empty): `winEnd` would index
  // `blocks[n]` (OOB crash — this code sits outside the try/catch, so it would
  // escape to the caller). Pin the window to the tail blocks; the churn-walk
  // below widens it over the real edited region.
  if (firstChanged === n) {
    firstChanged = Math.max(0, n - 1)
    lastChanged = Math.max(lastChanged, firstChanged)
  }
  if (lastChanged < firstChanged) lastChanged = firstChanged
  let winStart = firstChanged
  let winEnd = lastChanged + 1
  while (winStart > 0 && churned(blocks[winStart - 1], winStart - 1)) winStart--
  while (winEnd < n && churned(blocks[winEnd], winEnd)) winEnd++

  // A window covering most of the document (paste / load / whole-doc edit — a
  // whole-tree rebuild churns everything) is better served by the single-pass
  // full reconcile.
  if (winEnd - winStart > n / 2) return __bail()

  const keys = blocks.map((b, i) => blockKey(b, i))

  // ── Build the new runs. Reference-identical blocks reuse cached html, so
  // this is O(n) cheap map lookups; only window blocks render.
  let runs: PatchRun[]
  try {
    runs = buildRuns(blocks, keys, (node, key) => {
      if (cache.lastNode.get(key) === node && !isContextSensitive(node)) {
        return { html: cache.lastHtml.get(key) ?? '', kind: cache.lastClass.get(key) ?? 'none' }
      }
      const html = renderer.render(node)
      const kind = classifyHtml(html)
      cache.lastHtml.set(key, html)
      cache.lastNode.set(key, node)
      cache.lastClass.set(key, kind)
      return { html, kind }
    })
  } catch (err) {
    options.onError?.(err)
    return null
  }

  const oldRuns = cache.lastRuns

  const DBG = BP_DEBUG()
  const dbg = (...a: unknown[]): void => {
    if (DBG) console.log('[BP]', ...a)
  }
  // OJO: `dbg(...)` evalúa sus argumentos ANTES de entrar, así que las
  // llamadas que construyen algo —`.map()`, plantillas, `slice`— van dentro
  // de un `if (DBG)`. Este es el camino de cada pulsación: los cuatro
  // volcados de abajo recorrían la ventana entera y construían una cadena por
  // ejecución, con la depuración apagada, para tirarlo todo.


  // ── Old window (OLD coordinates). ──────────────────────────────────────
  // Walk the old runs (lockstep with the DOM — a 1:1 mirror) until we pass
  // the edited region. Using `endOld` (old coordinates) keeps the boundary
  // correct under insertions/deletions: a deleted region spans old runs the
  // new tree no longer has, and only the old span can see them.
  const previous = cache.renderedRoot
  if (previous === null) return null
  const mountedFrom = cache.renderedWindow?.from ?? 0
  const oldToAtEdit = firstRun(oldRuns, run =>
    cache.sourceStart + previous.childStartOffset(mountedFrom + run.blockFrom) >= change.endOld)
  const oldFromAtEdit = firstRun(oldRuns, run =>
    cache.sourceStart + previous.childStartOffset(mountedFrom + run.blockTo) >= change.start)
  let oldFrom = oldFromAtEdit <= oldToAtEdit && oldFromAtEdit < oldRuns.length ? oldFromAtEdit : 0
  let oldTo = oldToAtEdit
  // Margins: the previous run (run-boundary merges) and the parser's widened
  // tail (last+2 blocks — re-parsed, so their old nodes are orphans).
  if (oldFrom > 0) oldFrom -= 1
  oldTo = Math.min(oldRuns.length, oldTo + 2)

  // ── New window in run space: the runs overlapping the churn block window. ──
  // Runs are the DOM unit and can straddle block boundaries (text runs), so
  // slice by BLOCK INDEX — `winStart`/`winEnd` are block positions and every
  // run's `blockFrom`/`blockTo` are block positions too, so the overlap test
  // needs no range reads (a span comparison would materialize the displaced
  // blocks' lazy shifts again). One run of margin on each side covers
  // boundary merges/splits.
  let newFrom = runs.length
  let newTo = runs.length
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    if (newFrom === runs.length && run.blockTo > winStart) newFrom = i
    if (run.blockFrom >= winEnd) {
      newTo = i
      break
    }
  }
  if (newFrom === runs.length) newFrom = Math.max(0, runs.length - 1)
  if (newFrom > 0) newFrom -= 1
  newTo = Math.min(runs.length, newTo + 2)

  // ── Align: both windows must cover the SAME run region. ────────────────
  // Runs outside the region are identical in both trees (same keys, same
  // order), so the two span computations must agree — the parser's reparse
  // window can re-key runs just past the edit on either side, and the old
  // side can span a deleted region the new tree no longer has. If one window
  // covered a run the other did not, the run would be matched on one side and
  // treated as brand-new on the other — duplicating its node. Union both
  // ranges; the extra coverage is harmless (unchanged runs match by key and
  // cost no DOM writes).
  const from = Math.min(newFrom, oldFrom)
  const to = Math.max(newTo, oldTo)

  // ── Scoped keyed reconcile over the window ─────────────────────────────
  const oldToClamped = Math.min(oldRuns.length, to)

  // Key-set union, not just index union: a prepend/append re-keys the churned
  // blocks (they get brand-new ids at the same window positions) while
  // reference-identical runs just outside the reparse window (the quote below)
  // KEEP their keys — and land at a different index in the two run lists. The
  // index union then slices one list without the other's surviving run, and
  // the orphan pre-pass would remove it from the DOM even though it still
  // exists in the new tree. Expand the NEW window to cover every old-window
  // key that survived (identical ⇒ the walk costs nothing), both ends, and
  // anchor the DOM at the earliest start of either window.
  const oldWinRuns = oldRuns.slice(from, oldToClamped)
  const oldWinKeySet = new Set<string>()
  for (let i = 0; i < oldWinRuns.length; i++) oldWinKeySet.add(oldWinRuns[i].key)
  let toNew = Math.min(runs.length, to)
  while (toNew < runs.length && oldWinKeySet.has(runs[toNew].key)) toNew++
  let fromNew = from
  while (fromNew > 0 && oldWinKeySet.has(runs[fromNew - 1].key)) fromNew--
  const newWinRuns = runs.slice(fromNew, toNew)
  // Old runs may begin before the index window too (backward expansion): the
  // DOM anchor and old node list must start at the same earliest index.
  const oldWinFrom = Math.min(from, fromNew)

  // Reference-identity union: a block DELETED before a surviving run re-keys
  // every block after it (the quote went n732 → n762 above), so the key-set
  // union cannot see that the old n732 run and the new n762 run are the SAME
  // RedNode object. The red-reuse contract guarantees it, so widen the OLD
  // window to include runs whose NODE lives on in the new window — the walk
  // then MOVES the old node in place instead of inserting a duplicate.
  //
  // The twin is NOT always near the window edge. The reparse window can be
  // large (a 20 KB mid-document delete re-keys a whole run of siblings), and
  // every surviving run after the edit is then displaced by the number of
  // deleted runs — measured: delete-20k left 24 twins in oldRuns[251..274]
  // while the fixed band stopped at oldToClamped + 8 = 251. A bounded band
  // misses them, the walk inserts duplicates, and the DOM ends up with
  // orphaned blocks (452 childNodes vs 428 on the real 500 KB fixture).
  //
  // Fix: extend the band over the old runs whose NODE is present in the new
  // window — those are exactly the re-keyed survivors the walk must move, not
  // orphan (a run whose node is NOT in the new window stops the scan: it is
  // a genuine structural change, where removing + inserting is right). Both
  // sides, so a large insert re-keys survivors backward too.
  const newByNode = new Map<RedNode, PatchRun>()
  for (let i = 0; i < newWinRuns.length; i++) {
    if (!newByNode.has(newWinRuns[i].node)) newByNode.set(newWinRuns[i].node, newWinRuns[i])
  }
  let oldWinTo = oldToClamped
  let oldWinFrom2 = oldWinFrom
  let bandTo = Math.min(oldRuns.length, oldToClamped + 8)
  // Extend the tail of the identity band while the old runs are twins of the
  // new window. `oldToClamped` is where the old window ended by KEY; survivors
  // re-keyed by a big edit live right after it, each one reference-identical
  // to a new-window run, so scanning until the first non-twin covers exactly
  // the displaced tail with no arbitrary margin to guess. Cost is bounded by
  // the displaced tail itself — normal keystrokes stop after ~0 runs because
  // runs beyond the window keep their keys and are matched by key, not node.
  while (bandTo < oldRuns.length && newByNode.has(oldRuns[bandTo].node)) bandTo++
  // Same for the head: a large insertion re-keys the runs BEFORE the edit
  // (their keys shift backward), so walk left while old runs are twins too.
  let bandFromFinal = Math.max(0, oldWinFrom - 3)
  while (bandFromFinal > 0 && newByNode.has(oldRuns[bandFromFinal - 1].node)) bandFromFinal--
  const oldNodeToIdx = new Map<RedNode, number>()
  for (let i = bandFromFinal; i < bandTo; i++) {
    if (!oldNodeToIdx.has(oldRuns[i].node)) oldNodeToIdx.set(oldRuns[i].node, i)
  }
  for (let i = 0; i < newWinRuns.length; i++) {
    const run = newWinRuns[i]
    if (oldWinKeySet.has(run.key)) continue
    const oldIdx = oldNodeToIdx.get(run.node)
    if (oldIdx === undefined) continue
    if (oldIdx < oldWinFrom2) oldWinFrom2 = oldIdx
    if (oldIdx + 1 > oldWinTo) oldWinTo = oldIdx + 1
  }
  const oldWinRunsFinal = oldRuns.slice(oldWinFrom2, oldWinTo)
  const newWinRunsFinal = newWinRuns

  if (DBG) {
    dbg('change', { start: change.start, end: change.end, endOld: change.endOld })
    dbg('oldWin', oldWinFrom2, oldWinTo, 'keys', oldWinRunsFinal.map((r) => `${r.key}:${r.node.kind}`).slice(0, 40))
    dbg('newWin', fromNew, toNew, 'keys', newWinRunsFinal.map((r) => `${r.key}:${r.node.kind}`).slice(0, 40))
    dbg('newWinKeySet', [...newWinRunsFinal.map((r) => r.key).slice(0, 40)])
  }

  // DOM anchor at the window start, and the window's old nodes.
  // Indexed, not walked. `childNodes` is a live NodeList with indexed access,
  // so asking for the window's first node is one lookup; stepping to it one
  // `nextSibling` at a time was O(blocks before the edit) and, on a document
  // of 30.000 top-level blocks, the single largest term left in this
  // function's bookkeeping — 11 ms per keystroke, more than the reconcile it
  // was preparing for. The two are exactly equivalent: the k-th child is the
  // k-th child.
  const anchorNode: Node | null = container.childNodes[oldWinFrom2] ?? null
  const oldWinNodes: Node[] = []
  let node: Node | null = anchorNode
  for (let i = oldWinFrom2; i < oldWinTo; i++) {
    if (node) oldWinNodes.push(node)
    node = node?.nextSibling ?? null
  }
  const afterWindow = node

  const oldRunByKey = new Map<string, PatchRun>()
  const oldRunByNode = new Map<RedNode, PatchRun>()
  for (let i = 0; i < oldWinRunsFinal.length; i++) {
    const old = oldWinRunsFinal[i]
    oldRunByKey.set(old.key, old)
    // Re-keyed survivors: the walk may find the new run by NODE identity
    // instead of key (a deleted/inserted block shifted every id after it).
    if (!oldRunByNode.has(old.node)) oldRunByNode.set(old.node, old)
  }

  const oldByKey = new Map<string, Node>()
  const oldByNode = new Map<RedNode, Node>()
  for (let i = 0; i < oldWinRunsFinal.length; i++) {
    const el = oldWinNodes[i]
    if (!el) continue
    oldByKey.set(oldWinRunsFinal[i].key, el)
    if (!oldByNode.has(oldWinRunsFinal[i].node)) oldByNode.set(oldWinRunsFinal[i].node, el)
  }

  let patched = 0
  try {
    // Orphan pre-pass (scoped): drop old-window nodes whose run key no longer
    // exists BEFORE the anchor walk, so a pure shift moves zero nodes. A node
    // whose RedNode lives on (re-keyed) is NOT an orphan — it is moved by the
    // walk. The removed set doubles as the survival test for the anchor below
    // — a node can be "in" the container yet report `isConnected === false`
    // when the container itself is detached (tests, hidden panels), so
    // connection state is tracked explicitly, never via `Node.isConnected`.
    const newKeySet = new Set<string>()
    for (let i = 0; i < newWinRunsFinal.length; i++) newKeySet.add(newWinRunsFinal[i].key)
    // The block under the edit comes back re-keyed; adopt its old element so
    // the walk morphs it (see `adoptOrphanRuns`).
    const adopted = adoptOrphanRuns(
      oldWinRunsFinal,
      (index) => oldWinNodes[index],
      newWinRunsFinal,
      (run) => newKeySet.has(run.key) || newByNode.has(run.node),
      (run) => oldRunByKey.has(run.key) || oldRunByNode.has(run.node),
    )
    for (const [oldIndex, run] of adopted) {
      const el = oldWinNodes[oldIndex]
      if (!el) continue
      oldByKey.set(run.key, el)
      oldRunByKey.set(run.key, oldWinRunsFinal[oldIndex])
    }
    const removed = new Set<Node>()
    for (let i = 0; i < oldWinRunsFinal.length; i++) {
      const k = oldWinRunsFinal[i].key
      if (newKeySet.has(k) || newByNode.has(oldWinRunsFinal[i].node) || adopted.has(i)) continue
      const el = oldWinNodes[i]
      if (DBG) dbg('orphan?', k, oldWinRunsFinal[i].node.kind, 'el=', el ? (el.nodeType === 1 ? (el as Element).tagName : `text:'${String((el as Text).data ?? '').slice(0, 20)}'`) : 'null')
      if (el && !removed.has(el)) {
        removed.add(el)
        container.removeChild(el)
        dbg('  REMOVED', k)
      }
    }

    // Anchor: the first surviving node of the old window (insertions go
    // before it), or the suffix when every old-window node was orphaned.
    let walkAnchor: Node | null = null
    for (let i = 0; i < oldWinRunsFinal.length; i++) {
      const el = oldWinNodes[i]
      if (el && !removed.has(el)) {
        walkAnchor = el
        break
      }
    }
    if (walkAnchor === null) walkAnchor = afterWindow

    // Anchor walk over the new window runs — same semantics as the full path.
    let cursor = walkAnchor
    for (let i = 0; i < newWinRunsFinal.length; i++) {
      const run = newWinRunsFinal[i]
      // By key first (same id), then by node identity (re-keyed survivor).
      const prev = oldRunByKey.get(run.key) ?? oldRunByNode.get(run.node)
      const element = oldByKey.get(run.key) ?? oldByNode.get(run.node)

      if (DBG) dbg('WALK', run.key, run.node.kind, 'element=', element ? (element.nodeType === 1 ? (element as Element).tagName : 'text') : 'NEW', 'cursor=', cursor ? (cursor.nodeType === 1 ? (cursor as Element).tagName : 'text') : 'null')

      if (!element) {
        container.insertBefore(nodeFromHtml(run.html), cursor)
        patched++
        continue
      }

      if (element !== cursor) {
        container.insertBefore(element, cursor)
      } else {
        cursor = cursor?.nextSibling ?? null
      }

      if (prev && prev.blockKeys.length === run.blockKeys.length && prev.html === run.html) {
        continue
      }

      updateRunContent(container, element, run, renderer, prev)
      patched++
    }

    // Safety net (parser-merge edges): the window region must end exactly at
    // the first suffix node. Leftovers of runs that rendered to a different
    // node count sit between the walk's end and the suffix — drop them.
    let tail = cursor
    if (DBG) dbg('tail-safety: cursor=', cursor ? (cursor.nodeType === 1 ? (cursor as Element).tagName : `text:'${String((cursor as Text).data ?? '').slice(0, 15)}'`) : 'null', 'afterWindow=', afterWindow ? (afterWindow.nodeType === 1 ? (afterWindow as Element).tagName : `text:'${String((afterWindow as Text).data ?? '').slice(0, 15)}'`) : 'null')
    let tailCount = 0
    while (tail !== afterWindow) {
      if (!tail) break
      const next = tail.nextSibling
      container.removeChild(tail)
      tailCount++
      tail = next
    }
    dbg('tail-safety: removed', tailCount)
    if (container.childNodes.length !== runs.length) return fullRebuild(container, rootNode, renderer, cache)
  } catch (err) {
    // The walk may have written part of the window already, so the DOM no
    // longer mirrors `lastRuns`: the keyed fallback cannot run on it.
    if (err instanceof ReshapedRunError) return fullRebuild(container, rootNode, renderer, cache)
    options.onError?.(err)
    return null
  }

  // ── Cache ──────────────────────────────────────────────────────────────
  // Only window keys can have died (everything outside is reference-identical
  // and already cached), so prune just those.
  const newWinKeySet = new Set(newWinRunsFinal.map((r) => r.key))
  for (let i = 0; i < oldWinRunsFinal.length; i++) {
    const k = oldWinRunsFinal[i].key
    if (!newWinKeySet.has(k)) {
      cache.lastNode.delete(k)
      cache.lastHtml.delete(k)
      cache.lastClass.delete(k)
    }
  }
  // Keep the cumulative key set hot for the full path's `added` guard, and
  // rebuild it once it dwarfs the live document (same policy as the full path).
  for (let i = 0; i < newWinRunsFinal.length; i++) cache.lastKeySet.add(newWinRunsFinal[i].key)
  if (cache.lastKeySet.size > keys.length * 2) {
    cache.lastKeySet = new Set(keys)
  }

  cache.lastKeys = keys
  cache.lastRuns = runs
  cache.runTree = RunSumTree.fromEntries(
    buildRunEntriesFromDom(container, blocks, keys, (_node, key) => ({
      html: cache.lastHtml.get(key) ?? '',
      kind: cache.lastClass.get(key) ?? 'none',
    })),
  )
  cache.legacySynced = true
  recordSnapshot(cache, rootNode, renderer)
  return { mode: 'blocks', total: keys.length, patched, windowed: true }
}

function hasSingleTextAnchor(cache: PatchCache): boolean {
  if (cache.runTree !== null) {
    return cache.runTree.entryCount === 1 && cache.runTree.entryAt(0)!.entry.textAnchor !== undefined
  }
  return cache.lastRuns.length === 1 && cache.lastRuns[0].textAnchor !== undefined
}

/**
 * Reconcile `container`'s children against `rootNode`'s top-level blocks.
 *
 * Inline edits morph only the changed block; structural edits (insert, remove,
 * reorder) are reconciled by key so untouched blocks keep their DOM identity.
 * Returns what was done so callers/tests can assert the fast path fired.
 */
export function patchBlocksInto(
  container: HTMLElement,
  rootNode: RedNode | null,
  options: PatchBlocksOptions = {},
): PatchBlocksStats {
  const renderer = options.renderer ?? defaultRenderer
  try {
    const resident = rootNode && !options.forceRebuild ? patchResidentBlocks(container, rootNode, renderer) : undefined
    if (resident) {
      caches.delete(container)
      bpTrace({ why: resident.windowed ? 'resident-block-splice' : 'resident-paint' })
      return resident
    }
  } catch (error) {
    options.onError?.(error)
  }
  if (residentPaints.delete(container)) caches.delete(container)
  const cache = getCache(container)
  const stats = patchBlocksIntoCore(container, rootNode, options, cache)
  cache.renderedRedRoot = rootNode
  return stats
}

/** Resident spans paint one element per root child. Check that invariant before touching the DOM. */
function patchResidentBlocks(container: HTMLElement, root: RedNode, renderer: HTMLRenderer): PatchBlocksStats | undefined {
  const owner = getBlockWindowRoot(root)
  const resident = residentPreviewFor(owner)
  if (!resident || !renderer.supportsResidentBlocks(owner)) return
  const window = getBlockWindow(root)
  const previous = residentPaints.get(container)
  const total = window ? window.to - window.from : owner.childCount
  const idMode = HTMLRenderer.idMode
  const aligned = previous && previous.renderer === renderer && previous.idMode === idMode &&
    container.childNodes.length === previous.total
  if (aligned && previous.green === owner.green && previous.syntax === resident.syntax &&
    previous.window?.from === window?.from && previous.window?.to === window?.to) {
    return { mode: 'blocks', total, patched: 0, windowed: true }
  }
  const edit = aligned ? getMountedBlockSplice(root, previous.green, previous.window) : undefined
  const splice = edit && !edit.tailAdjusted ? edit : undefined
  const nextPaint = { green: owner.green, renderer, total, idMode, window, syntax: resident.syntax, source: resident.source }
  if (splice && previous && patchResidentText(container, previous, nextPaint, splice, resident.ids)) {
    residentPaints.set(container, nextPaint)
    return { mode: 'blocks', total, patched: 1, windowed: true }
  }
  const from = splice?.from ?? 0
  const to = splice?.newTo ?? total
  const offset = window?.from ?? 0
  const html = renderer.renderResidentBlocks(owner, offset + from, offset + to)
  if (html === undefined) return
  const template = container.ownerDocument.createElement('template')
  template.innerHTML = html
  const next = Array.from(template.content.children)
  if (next.length !== to - from || template.content.childNodes.length !== next.length) return

  let patched = next.length
  if (splice) {
    const oldTo = splice.oldTo
    if (oldTo < from || oldTo > previous!.total || total - to !== previous!.total - oldTo) return
    const kids = container.children
    if (kids.length !== previous!.total) return
    const old = Array.from({ length: oldTo - from }, (_, index) => kids[from + index])
    const after = kids[oldTo] ?? null
    const shared = Math.min(old.length, next.length)
    for (let i = 0; i < shared; i++) {
      if (old[i].localName === next[i].localName) morphTemplateElement(old[i], next[i])
      else old[i].replaceWith(next[i])
    }
    for (let i = shared; i < old.length; i++) old[i].remove()
    for (let i = shared; i < next.length; i++) container.insertBefore(next[i], after)
    patched = Math.max(old.length, next.length)
  } else if (previous) {
    morphHTML(container, html)
  } else {
    container.replaceChildren(template.content)
  }
  residentPaints.set(container, nextPaint)
  return { mode: splice ? 'blocks' : 'full', total, patched, windowed: splice !== undefined }
}

const RESIDENT_TEXT_DELTA_UNSAFE = /[\[\]\\\r\n\0]/

function patchResidentText(
  container: HTMLElement, before: ResidentPaint, after: ResidentPaint, splice: BlockSplice, ids: ResidentPreviewIds,
): boolean {
  const edit = splice.nestedLeaf?.edit ?? splice.paragraphText
  if (!edit || splice.oldTo !== splice.from + 1 || splice.newTo !== splice.from + 1 || before.total !== after.total) return false
  const beforeBlock = splice.from + (before.window?.from ?? 0)
  const afterBlock = splice.from + (after.window?.from ?? 0)
  const childPath = splice.nestedLeaf?.path.slice(1) ?? [0]
  const beforeRow = residentPathRow(before.green, beforeBlock, childPath)
  const afterRow = residentPathRow(after.green, afterBlock, childPath)
  if (!beforeRow || !afterRow || beforeRow.length !== afterRow.length) return false
  // A text-only DOM write is valid only while every painted ancestor keeps its marker.
  for (let i = 0; i < beforeRow.length; i++) {
    if (ids.idAt(before.syntax, beforeRow[i]) !== ids.idAt(after.syntax, afterRow[i])) return false
  }
  const oldLeaf = residentRowReader(before.syntax)(beforeRow.at(-1)!)
  const nextLeaf = residentRowReader(after.syntax)(afterRow.at(-1)!)
  if (!oldLeaf || !nextLeaf || oldLeaf.kind !== 'text' || nextLeaf.kind !== 'text') return false
  const old = before.source.slice(oldLeaf.start, oldLeaf.start + oldLeaf.width)
  const next = after.source.slice(nextLeaf.start, nextLeaf.start + nextLeaf.width)
  if (!old || !next || RESIDENT_TEXT_DELTA_UNSAFE.test(old) || RESIDENT_TEXT_DELTA_UNSAFE.test(next) ||
    old.slice(0, edit.start) + edit.text + old.slice(edit.end) !== next) return false
  const id = ids.idAt(after.syntax, afterRow.at(-1)!)
  const block = container.children[splice.from]
  const marker = id && block && findPreviewTextLeafIn(container, block, id)
  if (!marker) return false
  const text = marker.firstChild as Text | null
  if (!text || text.nodeType !== 3 || text !== marker.lastChild || text.data !== old) return false
  text.replaceData(edit.start, edit.end - edit.start, edit.text)
  return true
}

function residentPathRow(root: GreenNode, block: number, children: readonly number[]): number[] | undefined {
  let green = root
  let row = 0
  const path: number[] = []
  for (const index of [block, ...children]) {
    if (index >= green.childCount) return
    row += residentChildRow(green, index)
    const next = green.childAt(index)
    if (!next) return
    green = next
    path.push(row)
  }
  return path
}

function patchBlocksIntoCore(
  container: HTMLElement,
  rootNode: RedNode | null,
  options: PatchBlocksOptions,
  cache: PatchCache,
): PatchBlocksStats {
  const renderer = options.renderer ?? defaultRenderer

  if (!rootNode) {
    container.innerHTML = ''
    cache.lastHtml.clear()
    cache.lastNode.clear()
    cache.lastClass.clear()
    cache.lastKeys = []
    cache.lastKeySet = new Set()
    cache.lastRuns = []
    cache.runTree = null
    cache.legacySynced = true
    cache.renderedRoot = null
    cache.renderedRedRoot = null
    cache.renderedWindow = undefined
    cache.renderer = null
    cache.plainRenderer = null
    return { mode: 'full', total: 0, patched: 0 }
  }

  if (options.forceRebuild) {
    bpTrace({ why: 'forceRebuild' })
    return fullRebuild(container, rootNode, renderer, cache)
  }

  // DOM out of sync with the cache (a host replaced the innerHTML behind our
  // back, or a run rendered to a different node count than last time).
  if (cache.runTree !== null) {
    if (!isRunTreeDomSynced(container, cache.runTree)) {
      bpTrace({ why: 'desync', kids: container.childNodes.length, runs: cache.runTree.totalDom })
      return fullRebuild(container, rootNode, renderer, cache)
    }
  } else {
    const expectedDom = cache.lastRuns.length
    const desynced = expectedDom === 0 ? container.firstChild !== null : container.childNodes.length !== expectedDom
    if (desynced) {
      bpTrace({ why: 'desync', kids: container.childNodes.length, runs: expectedDom })
      return fullRebuild(container, rootNode, renderer, cache)
    }
  }

  // The edited region, when the model told us (explicitly, or attached to the
  // root by `DocumentModel`). Windowed reconcile first — it falls back below
  // when the edit is too big or the tree churned outside the window.
  const change =
    options.change !== undefined
      ? options.change ?? undefined
      : (rootNode as RedNode & { __changeRange?: TextChangeRange | null }).__changeRange ?? undefined
  if (change) {
    const mounted = getBlockWindow(rootNode)
    const painted = cache.renderedWindow
    const sameWindow = mounted?.from === painted?.from && mounted?.to === painted?.to
    if (mounted && painted && cache.renderer === renderer && cache.idMode === HTMLRenderer.idMode && cache.renderedRoot) {
      const plain = isPlainDocument(rootNode.green)
      const literal = sameWindow && hasOnlyLiteralEditsSince(rootNode.green, cache.renderedRoot, mounted)
      const margin = plain ? 0 : renderer.isOsuDialect() ? 2 : 1
      const shifted = literal
        ? mounted
        : rebaseBlockWindow(rootNode.green, cache.renderedRoot, painted, margin)
      if (shifted?.from === mounted.from && shifted.to === mounted.to) {
        cache.renderedRoot = rootNode.green
        cache.renderedWindow = mounted
        bpTrace({ why: literal ? 'offscreen-literal-edits' : 'offscreen-block-splices' })
        const total = cache.runTree !== null ? cache.runTree.totalBlocks : cache.lastRuns.length
        return { mode: 'blocks', total, patched: 0, windowed: true }
      }
    }
    const splice = getMountedBlockSplice(rootNode, cache.renderedRoot, cache.renderedWindow)
    if (splice) {
      try {
        const text = patchParagraphTextChildren(container, rootNode, renderer, cache, splice)
        if (text !== null) return text
        if (hasSingleTextAnchor(cache)) {
          return fullRebuild(container, rootNode, renderer, cache)
        }
        if (
          splice.nestedLeaf &&
          (Boolean(mounted) ||
            rootNode.childCount >= (options.minWindowedBlocks ?? MIN_WINDOWED_BLOCKS) ||
            (rootNode.childAt(splice.from)?.childCount ?? 0) >= MIN_HIERARCHICAL_CHILDREN)
        ) {
          const leaf = patchNestedTextLeaf(container, rootNode, renderer, cache, splice)
          if (leaf !== null) {
            bpTrace({ why: 'nested-text-leaf' })
            return leaf
          }
        }
        const literal = patchLiteralParagraph(container, rootNode, renderer, cache, splice)
        if (literal !== null) {
          bpTrace({ why: 'literal-paragraph' })
          return literal
        }
        const lines = patchEditedLines(container, rootNode, renderer, cache, splice)
        if (lines !== null) {
          bpTrace({ why: 'line-splice' })
          return lines
        }
        const hierarchical = patchHierarchicalContainer(container, rootNode, renderer, cache, splice)
        if (hierarchical !== null) {
          bpTrace({ why: 'hierarchical-container' })
          return hierarchical
        }
        if (mounted || rootNode.childCount >= (options.minWindowedBlocks ?? MIN_WINDOWED_BLOCKS)) {
          const local = patchRichBlockSplice(container, rootNode, renderer, cache, splice)
          if (local !== null) {
            bpTrace({ why: 'block-splice' })
            return local
          }
          if (ensureLegacySynced(cache)) {
            const plain = patchPlainBlocks(container, rootNode, renderer, cache, splice)
            if (plain !== null) {
              cache.runTree = null
              bpTrace({ why: 'block-splice' })
              return plain
            }
          }
        }
      } catch (err) {
        if (!(err instanceof ReshapedRunError)) options.onError?.(err)
        return fullRebuild(container, rootNode, renderer, cache)
      }
    }
    if (hasSingleTextAnchor(cache)) {
      return fullRebuild(container, rootNode, renderer, cache)
    }
    if (!ensureLegacySynced(cache)) {
      return fullRebuild(container, rootNode, renderer, cache)
    }
    const windowed = sameWindow ? reconcileWindowed(container, rootNode, change, renderer, cache, options) : null
    if (windowed) {
      bpTrace({ why: windowed.windowed ? 'windowed' : 'reshaped' })
      return windowed
    }
    bpTrace({ why: 'windowed-declinado' })
  } else {
    const replay = isBlockReplay(rootNode)
    if (replay && cache.runTree && cache.renderer === renderer && cache.idMode === HTMLRenderer.idMode &&
      renderer.supportsRichBlockSplices() && !hasSingleTextAnchor(cache)) {
      const splices = getMountedBlockReplay(rootNode, cache.renderedRedRoot)
      if (splices) {
        try {
          let patched = 0
          for (const splice of splices) {
            const local = patchRichBlockSplice(container, rootNode, renderer, cache, splice)
            if (!local) throw new ReshapedRunError()
            patched += local.patched
          }
          cache.renderedRoot = rootNode.green
          cache.renderedWindow = getBlockWindow(rootNode)
          bpTrace({ why: 'resident-replay' })
          return { mode: 'blocks', total: cache.runTree.totalBlocks, patched, windowed: true }
        } catch (err) {
          if (!(err instanceof ReshapedRunError)) options.onError?.(err)
          return fullRebuild(container, rootNode, renderer, cache)
        }
      }
    }
    // Wide SumTree fast path without a `TextChangeRange` (undo/redo, collab
    // sync, programmatic edits): diff the persistent B-trees in O(log₆₄ B)
    // and splice only the changed blocks via `RunSumTree`, avoiding an O(B)
    // `rootNode.children` flatten and full keyed reconcile.
    if (
      !replay && !hasSingleTextAnchor(cache) &&
      cache.runTree !== null &&
      cache.renderedRedRoot !== null &&
      cache.renderedRedRoot.redTree !== null &&
      rootNode.redTree !== null &&
      cache.renderer === renderer &&
      cache.idMode === HTMLRenderer.idMode &&
      getBlockWindow(rootNode) === undefined &&
      cache.renderedWindow === undefined
    ) {
      const diff = diffRedSumTrees(cache.renderedRedRoot.redTree, rootNode.redTree)
      if (diff === null) {
        cache.renderedRoot = rootNode.green
        bpTrace({ why: 'sumtree-noop' })
        return { mode: 'blocks', total: rootNode.childCount, patched: 0, windowed: true }
      }
      const span = Math.max(diff.prevHi - diff.lo, diff.nextHi - diff.lo)
      if (span <= 64 && (diff.lo > 0 || diff.nextHi < rootNode.childCount)) {
        try {
          const local = patchRichBlockSplice(container, rootNode, renderer, cache, {
            from: diff.lo,
            oldTo: diff.prevHi,
            newTo: diff.nextHi,
          })
          if (local !== null) {
            bpTrace({ why: 'sumtree-diff-splice' })
            return local
          }
        } catch (err) {
          if (!(err instanceof ReshapedRunError)) options.onError?.(err)
          return fullRebuild(container, rootNode, renderer, cache)
        }
      }
    }
    if (hasSingleTextAnchor(cache)) {
      return fullRebuild(container, rootNode, renderer, cache)
    }
    if (!ensureLegacySynced(cache)) {
      return fullRebuild(container, rootNode, renderer, cache)
    }
    bpTrace({ why: 'sin-changeRange' })
  }

  const blocks = rootNode.children
  const keys = blocks.map((n, i) => blockKey(n, i))

  // Edit script bigger than the previous document (a whole new document in the
  // same container, ids regenerated en masse): one full innerHTML parse beats
  // inserting every block individually. Uses the cumulative key set instead of
  // building a fresh Set from `lastKeys` on every keystroke (see PatchCache).
  const oldSet = cache.lastKeySet
  let added = 0
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    if (!oldSet.has(k)) added++
    oldSet.add(k)
  }
  if (added >= cache.lastKeys.length) {
    bpTrace({ why: 'added>=lastKeys', added, lastKeys: cache.lastKeys.length })
    return fullRebuild(container, rootNode, renderer, cache)
  }

  bpTrace({ why: 'keyed' })
  return reconcileKeyed(container, rootNode, keys, renderer, cache, options)
}
