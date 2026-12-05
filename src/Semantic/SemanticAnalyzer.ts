/**
 * DocumentEngine — SemanticAnalyzer
 *
 * Walks the Red Tree and produces diagnostics by applying
 * semantic rules to the syntax tree.
 *
 * This is where language-specific validation happens.
 * The analyzer is extensible via registered validators.
 *
 * Inspired by Roslyn's Semantic Model and LSP diagnostics.
 */

import {
  GREEN_FLAG_HAS_ALIGN,
  GREEN_FLAG_HAS_BOLD,
  GREEN_FLAG_HAS_COLOR_RUN,
  GREEN_FLAG_HAS_CROSSING,
  GREEN_FLAG_HAS_DOLLAR,
  GREEN_FLAG_HAS_INLINE_CODE,
  GREEN_FLAG_HAS_ITALIC,
  GREEN_FLAG_HAS_NOTICE,
  GREEN_FLAG_HAS_SAME_NAME_NEST,
  GREEN_FLAG_HAS_STRIKE,
  GREEN_FLAG_HAS_UNDERLINE,
  GREEN_FLAG_HAS_URL,
  GREEN_FLAG_LINT_UNCLEAN,
  GREEN_FLAG_NON_CANONICAL_EXPORT,
  sameNameTagFlag,
  type GreenNode,
} from '../Syntax/GreenNode'
import type { GreenSumNode } from '../Syntax/ChildSumTree'
import { RedNode, NO_DIAGNOSTICS, isRedTreeMutated } from '../Syntax/RedNode'
import {
  compileResidentSyntax, isResidentLiteral, residentAncestors, residentRedAtRow, residentRowForNode, residentRowReader, residentSyntaxFor,
  residentSyntaxIfReady, type ResidentSyntax,
} from '../Syntax/ResidentSyntax'
import { redOccurrenceNavigation, residentOccurrenceNavigation, type OccurrenceNavigation } from '../Syntax/OccurrenceNavigation'
import { isParsedRoot } from '../Syntax/PlainBlocks'
import { getBBCodeTagNames, isBlockKind, tagToNodeKind, type BBCodeDialect } from '../BBCode/BBCodeToGreenNode'
import { MAX_NESTING_DEPTH } from '../BBCode/Parser'
import type { NodeKind } from '../Types/core'
import type { Range } from '../Types/tokens'
import type {
  Diagnostic,
  DiagnosticSeverity,
  DiagnosticCollection,
} from '../Types/diagnostics'
import {
  createDiagnosticCollection,
  createDiagnostic,
  addDiagnostic,
} from '../Types/diagnostics'
import { collapsibleGradientsAt, type CollapsibleGradient } from '../Analysis/Passes/Analysis/GradientAnalyzer'
import type { SourceSpan } from '../Incremental/IncrementalParser'
import type { SourceReader } from '../Source/EditedText'
import {
  toTokenResolver,
  type TokenResolverFn,
  type TokenSource,
} from '../Tokens'
import { nodeAttrValue } from '../Syntax/nodeAttr'
import { maxFontSizeFor } from '../Utils/FontSizeLimits'
import { osuPitfallValidators } from './osuPitfalls'
import { CROSSABLE_DIV_KINDS } from './osu/newlineRules'
import { validateResidentSyntax, type ResidentValidator } from './ResidentValidation'

function findTokenReferences(node: RedNode): string[] {
  const tokens = new Set<string>()

  // Check metadata
  if (node.metadata) {
    for (const [k, val] of Object.entries(node.metadata)) {
      if (typeof val === 'string' && val.startsWith('$')) {
        tokens.add(val)
      } else if (k === 'style' && val && typeof val === 'object') {
        for (const sVal of Object.values(val as Record<string, unknown>)) {
          if (typeof sVal === 'string' && sVal.startsWith('$')) {
            tokens.add(sVal)
          }
        }
      } else if (k === 'style' && typeof val === 'string') {
        const matches = val.match(/\$[a-zA-Z0-9_.-]+/g)
        if (matches) {
          for (const m of matches) tokens.add(m)
        }
      }
    }
  }

  // Check node.text for tag nodes (like [color=$accent] or [box=Title:$accent])
  if (
    node.kind !== 'text' &&
    node.kind !== 'document' &&
    node.kind !== 'paragraph' &&
    node.kind !== 'spacing' &&
    node.kind !== 'empty_line'
  ) {
    const attr = nodeAttrValue(node)
    if (attr && attr.startsWith('$')) {
      tokens.add(attr)
    }
    const text = node.text || ''
    const match = /:(\$[a-zA-Z0-9_.-]+)/.exec(text)
    if (match) {
      tokens.add(match[1])
    }
  }

  return Array.from(tokens)
}

/**
 * Run one validator and file whatever it returns, both on the collection and on
 * the node itself.
 *
 * Attaching here is the point: a diagnostic is produced while its own node is
 * in hand, so pairing them later — by building an id→node Map of the whole
 * document and looking each one up — was solving a problem that only existed
 * because the two steps had been separated.
 *
 * The `try` is per validator, deliberately: one that throws must not take the
 * rest of the analysis down with it.
 */
/**
 * A diagnostic whose range is its OWN object, not the node's.
 *
 * `RedNode.range` hands back the node's internal `_range`, and a shift
 * mutates that object in place (see `RedNode.materialize`). A validator that
 * files a diagnostic "at this node" — most of them, plus `hrefRange`'s
 * fallback — therefore ends up holding a range that silently follows the node
 * around. Harmless while every analysis rebuilt every diagnostic; a bug the
 * moment one is KEPT across an edit, because the incremental pass then moves
 * it a second time by the displacement it had already absorbed, and the
 * squiggle lands two characters past the tag while its quick fix stays put.
 * Found by the analysis differential on the first fuzz document.
 *
 * One small object per diagnostic produced, on a document that has a few
 * hundred of them among 38.000 nodes.
 */
function detachRange(diagnostic: Diagnostic): Diagnostic {
  const range = diagnostic.range
  if (range === null || range === undefined) return diagnostic
  return { ...diagnostic, range: { start: range.start, end: range.end } }
}

/**
 * A verdict worth keeping — the rare path of {@link validateNodes}.
 *
 * Out of line on purpose: the loop that calls a validator is the one that runs
 * millions of times, and almost every verdict is `null`. Keeping this separate
 * leaves that loop with nothing in it but the call and the test for `null`, so
 * a validator that finds nothing costs a call and a compare.
 */
function recordVerdict(
  node: RedNode,
  result: Diagnostic | Diagnostic[],
  diagnostics: DiagnosticCollection,
): void {
  if (Array.isArray(result)) {
    for (let i = 0; i < result.length; i++) {
      const own = detachRange(result[i])
      addDiagnostic(diagnostics, own)
      node.ownDiagnostics().push(own)
    }
    return
  }
  const own = detachRange(result)
  addDiagnostic(diagnostics, own)
  node.ownDiagnostics().push(own)
}

// ─── Validator Interface ───────────────────────────────────────

export interface Validator {
  /** Unique code for this validator (e.g. 'invalid-color') */
  code: string
  /** Severity of issues found by this validator */
  severity: DiagnosticSeverity
  /**
   * Node kinds this validator can ever fire on. Omit to run on every node.
   *
   * Three of the five built-ins open with nothing but a kind test, so on a
   * document of 1736 nodes they were called 1736 times each to answer a
   * question the dispatcher can answer once. Declaring the kinds turns the
   * call into a lookup that never happens.
   */
  kinds?: readonly string[]
  /**
   * What a verdict on one node depends on. Default `'node'`.
   *
   * `'node'`: the node itself, its ancestors, its own source span, and the
   * document-scope maps on the context (`crossings`, `unknownTags`,
   * `orphanClosers`, `collapsibleGradients`) — everything the incremental
   * analysis knows how to keep current. Every built-in is `'node'`-scoped.
   *
   * `'document'`: anything else — counting headings, comparing a node with
   * an unrelated one, reading `allNodes`. A verdict like that can change for
   * a node the edit never touched, which the window pass cannot see, so
   * registering one turns every analysis into a full pass until it is
   * unregistered. Reading `allNodes` from a `'node'`-scoped validator is
   * treated the same way, at runtime.
   */
  scope?: 'node' | 'document'
  /**
   * For a `'node'`-scoped verdict that also reads a few SIBLINGS (a colour
   * between its neighbours in a run): the siblings of `node` whose verdict
   * may read it. The window pass calls it for the first and the last child
   * it re-validates under each parent, and re-validates what it returns, so
   * an edit next to a run still refreshes the verdicts it can reach. Return
   * siblings only, and only a handful — or declare `'document'` scope.
   */
  neighbours?(node: RedNode): Iterable<RedNode>
  /** Validate a node. Return diagnostics or null */
  validate(node: RedNode, context: AnalyzerContext): Diagnostic | Diagnostic[] | null
}

export interface AnalyzerContext {
  /**
   * Every node in the tree, by id, for cross-reference validation.
   *
   * A getter, and deliberately: building this Map cost a second full walk of
   * the tree plus 1736 `Map.set` calls — 23% of `analyze()` — and **no
   * validator has ever read it**. It was built so that the caller could look up
   * by id the node to attach each diagnostic to, which is the node the
   * validator was looking at when it produced it. Validators that genuinely
   * need cross-references still get it; everyone else stops paying for it.
   */
  readonly allNodes: Map<string, RedNode>
  /**
   * Openers whose `[/tag]` does exist but arrived too late, keyed by the
   * opener's node id. The id-keyed form plugins and cross-reference consumers
   * expect; the built-ins use {@link crossedTags}.
   */
  readonly crossings: ReadonlyMap<string, CrossedTags>
  /**
   * Auto-closed openers, keyed by the node itself.
   *
   * The walk that finds them already answers "is this tag unclosed?" once per
   * element, from green widths and the source. `unclosed-tag` and
   * `crossed-tags` used to ask the same question again for every node, with
   * their own source scans, and then look the node up by an id that analysis
   * had no other reason to mint.
   */
  readonly openers: ReadonlySet<RedNode>
  /**
   * The same crossing map, keyed by the opener node itself. Validators walk
   * nodes, not ids; looking one up by `node.id` minted a stable id for every
   * node of the document on the first analysis (38 522 on the fixture) when
   * only the few hundred with a diagnostic ever needed one.
   */
  readonly crossedTags: ReadonlyMap<RedNode, CrossedTags>
  /**
   * Unknown tags that were written as a PAIR, keyed by the opener's node id.
   *
   * Same lazy contract as `crossings`, and reached through an even tighter
   * gate: only a text leaf whose first and last characters are brackets can
   * be in it, which is three integer compares per text node.
   */
  readonly unknownTags: ReadonlyMap<string, UnknownTag>
  /**
   * Closing tags no opener claims, node id → tag name.
   *
   * Same walk as `unknownTags`, cached together, because the two answers are
   * two halves of one pairing: what is left over after every unknown opener
   * has taken its closer is a `[/tag]` that closes nothing.
   */
  readonly orphanClosers: ReadonlyMap<string, string>
  /** Sequences of [color] tags that form a gradient, keyed by the first node's id */
  readonly collapsibleGradients: ReadonlyMap<string, CollapsibleGradient>
  /** The same runs, keyed by the first node — see {@link crossedTags}. */
  readonly gradientsByNode: ReadonlyMap<RedNode, CollapsibleGradient>
  /** Previously collected diagnostics */
  diagnostics: DiagnosticCollection
  /** Source text for position lookups */
  source: string
  /** Lazy backing reader for `source` (avoids flattening multi-MB `EditedText`). */
  sourceReader?: SourceReader
}

// ─── Analyze Result ────────────────────────────────────────────

/**
 * How much of the tree a pass looked at.
 *
 * `'full'` — every node was validated afresh. `'window'` — only the nodes an
 * edit could have changed were: the ones inside the reparse window, the
 * ancestors on the path down to it, and any node elsewhere whose
 * document-scope facts (a pairing, a crossing, a colour run) the edit
 * altered. The diagnostics are complete and identical either way; the scope
 * says how they were obtained.
 */
export type AnalyzeScope = 'full' | 'window'

export interface AnalyzeResult {
  diagnostics: DiagnosticCollection
  /** Time taken in ms */
  duration: number
  /** Number of nodes analyzed */
  nodesAnalyzed: number
  /** See {@link AnalyzeScope}. */
  scope: AnalyzeScope
  /** The span re-validated by a `'window'` pass; `null` for a full one. */
  window: SourceSpan | null
}

/**
 * What `analyze()` actually returns: an {@link AnalyzeResult} plus the node
 * index it had to build anyway for cross-reference lookups.
 *
 * Kept as a separate type, and deliberately NOT part of `AnalyzeResult`,
 * because the index holds a strong reference to every node in the tree. A
 * caller that stores an `AnalyzeResult` long-term (as `DocumentModel` does)
 * must not pin an entire stale tree; one that needs the index gets it here and
 * owns that decision explicitly.
 */
export interface IndexedAnalyzeResult extends AnalyzeResult {
  allNodes: Map<string, RedNode>
}

// ─── Validator helpers ─────────────────────────────────────────

/**
 * Tags that still work but have a preferred modern spelling.
 *
 * `kind` is not redundant. Several nodes can share a starting offset — a
 * `document`, the `paragraph` inside it and the tag itself all begin at 0 for
 * `[strike]x[/strike]` — so reading the source at that offset alone reports the
 * same tag three times. Requiring the node's kind to be the one the tag
 * produces pins the diagnostic to the node that actually is that tag.
 */
const DEPRECATED_TAGS: Record<string, { kind: NodeKind, message: string, replacement: string }> = {
  strike: { kind: 'strikethrough', message: 'Use [s] instead of [strike]', replacement: 's' },
  center: { kind: 'center', message: 'Use [centre] instead of [center]', replacement: 'centre' },
}

/**
 * The kinds any deprecated spelling can produce.
 *
 * Cheap pre-filter: the validator runs on every node of every parse, and
 * reading the source back is only meaningful for the handful of kinds a
 * deprecated tag can even yield. Testing the kind first keeps that work off the
 * keystroke path — measured at +14% on `analyze` without it.
 */
const DEPRECATED_KINDS = new Set<NodeKind>(
  Object.values(DEPRECATED_TAGS).map(entry => entry.kind),
)

/**
 * Reads the tag name at the start of a node's range: `[quote="x"]` → `quote`.
 *
 * Sticky (`y`) so it can be anchored at an arbitrary offset via `lastIndex`.
 * The obvious `source.slice(start, start + 32)` allocates a string for every
 * tag node of every parse; this matches in place.
 */
const OPENING_TAG_RE = /\[\/?([a-zA-Z0-9_*-]+)/y

/**
 * Kinds the grammar gives no content slot at all.
 *
 * Lyne's `[hr]` and `[separator=stars]` are emitted by the parser as a single
 * leaf spanning `[`..`]`. There is no inner range for content to occupy and no
 * closing form to write, now or ever. Two validators have to know that, and
 * both were getting it wrong in the same way — describing the tag's definition
 * as if it were something the author had done:
 *
 *   `empty-tag`     every `[hr]` is contentless; saying so is noise, not a hint
 *   `unclosed-tag`  worse than noise — `repairNesting` shares the
 *                   `isUnclosedTag` predicate, so the "repair" wrote a
 *                   `[/separator]` into the author's source, which osu!/Lyne
 *                   then render as literal text
 *
 * Deliberately narrower than "void". `list_item` also has no closing form, but
 * `[*]` does have a content slot, so an empty one is a real (if minor)
 * observation and stays reportable as `empty-tag`.
 */
const CONTENTLESS_BY_NATURE = new Set<NodeKind>(['separator', 'score', 'divider'])

/**
 * Kinds no closing tag is ever expected for, held in one set because the check
 * below runs per node and one lookup is cheaper than two.
 *
 * Two reasons land a kind here. Most are not written tags at all: the check
 * reads the source at a node's boundaries, and several nodes can share an
 * offset — a `paragraph` wrapping `[b]x` starts at the same `[` as the `bold`
 * inside it, and would otherwise be judged as an unclosed `[b]`.
 *
 * The rest are written but have no closing form: `list_item`, because `[*]`
 * has none in BBCode at all, and whatever {@link CONTENTLESS_BY_NATURE} holds.
 */
const NO_CLOSING_TAG_EXPECTED = new Set<NodeKind>([
  'document', 'paragraph', 'group', 'text', 'spacing', 'empty_line', 'list_item', 'error',
  ...CONTENTLESS_BY_NATURE,
])

/**
 * Whether the parser had to close this tag itself because the author never did.
 *
 * Exact, not heuristic. A tag the author closed ends exactly at its own
 * `[/tag]`, because that is where the parser sets the node's end. A tag closed
 * *for* the author ends wherever the parser gave up — at the end of the
 * document, or at the mismatched `[/other]` that forced the issue — and the
 * text up to that point does not end in its closing form.
 *
 * That single rule covers both shapes: `[b]x` (never closed) and `[b][i]x[/b]`
 * (where `[i]` is auto-closed by the legacy nesting rules).
 */
export function isUnclosedTag(node: RedNode, source: SourceReader): boolean {
  if (NO_CLOSING_TAG_EXPECTED.has(node.kind)) return false
  const range = node.range
  return isUnclosedSpan(range.start, range.end, source)
}

/**
 * Whether an unclosed raw block (`[code]`) inside `node` ends where
 * `node` does — down its last children, the only place one can. Text inserted
 * at that end lands inside the raw block, as literal code.
 */
function unclosedRawEndsWith(node: RedNode, source: SourceReader): boolean {
  const end = node.range.end
  let cur = node
  for (;;) {
    const kids = cur.children
    if (kids.length === 0) return false
    const last = kids[kids.length - 1]
    if (last.range.end !== end) return false
    if (last.kind === 'code' && isUnclosedTag(last, source)) return true
    cur = last
  }
}

/**
 * `isUnclosedTag` on a span already known to belong to a tag-bearing kind.
 *
 * Split out so a walk that accumulates offsets from green widths can ask
 * without reading `node.range` — a read that materializes the pending lazy
 * shift of every displaced subtree (see `RedNode.setStart`).
 */
function isUnclosedSpan(start: number, end: number, source: SourceReader): boolean {
  // Por códigos de carácter y sin materializar el nombre: esto corre una vez
  // por nodo de elemento del documento, y `openingTagName` construía un array
  // de captura y una cadena en minúsculas para cada uno, casi siempre solo
  // para compararla con el cierre y tirarla.
  //
  // El recorrido reproduce exactamente lo que acepta `OPENING_TAG_RE` — `[`,
  // una `/` OPCIONAL, y luego uno o más `[a-zA-Z0-9_*-]` — y el nombre
  // empieza DESPUÉS de esa barra, igual que el grupo de captura: un
  // `discarded_tag` es literalmente `[/notice]`, y tomar su nombre desde el
  // corchete daría `/notice`.
  if (start < 0 || start >= source.length || source.charCodeAt(start) !== 0x5b /* [ */) return false
  let i = start + 1
  if (source.charCodeAt(i) === 0x2f /* / */) i++
  const nameStart = i
  while (i < source.length && isTagNameChar(source.charCodeAt(i))) i++
  if (i === nameStart) return false
  // Un `[*]` de lista no lleva cierre.
  if (i - nameStart === 1 && source.charCodeAt(nameStart) === 0x2a /* * */) return false

  return !endsWithClosingTagSpan(source, end, nameStart, i)
}

/** `[a-zA-Z0-9_*-]`, el alfabeto de nombres de `OPENING_TAG_RE`. */
function isTagNameChar(c: number): boolean {
  return (
    (c >= 0x61 && c <= 0x7a) || // a-z
    (c >= 0x41 && c <= 0x5a) || // A-Z
    (c >= 0x30 && c <= 0x39) || // 0-9
    c === 0x5f /* _ */ || c === 0x2a /* * */ || c === 0x2d /* - */
  )
}

/**
 * `endsWithClosingTag`, pero comparando contra el nombre EN el propio texto
 * en vez de contra una cadena ya extraída. Las dos partes se comparan sin
 * distinguir mayúsculas, que es lo que hacía la versión anterior al pasar el
 * nombre de apertura por `toLowerCase()`.
 */
function endsWithClosingTagSpan(
  source: SourceReader,
  end: number,
  nameStart: number,
  nameEnd: number,
): boolean {
  const length = nameEnd - nameStart
  const start = end - length - 3
  if (start < 0) return false
  if (source.charCodeAt(start) !== 0x5b /* [ */) return false
  if (source.charCodeAt(start + 1) !== 0x2f /* / */) return false
  if (source.charCodeAt(end - 1) !== 0x5d /* ] */) return false

  for (let i = 0; i < length; i++) {
    let a = source.charCodeAt(start + 2 + i)
    let b = source.charCodeAt(nameStart + i)
    if (a >= 0x41 && a <= 0x5a) a |= 32
    if (b >= 0x41 && b <= 0x5a) b |= 32
    if (a !== b) return false
  }
  return true
}

/**
 * An opener the parser closed on the author's behalf, together with the
 * `[/tag]` the author *did* write — just too late for it to count.
 */
export interface CrossedTags {
  /** The tag name as written, lowercased. */
  tag: string
  /** Where its closing tag belongs: the offset the parser already closed it at. */
  at: number
  /** Where the ignored `[/tag]` sits in the source. */
  closer: { start: number; end: number }
}

/** The whole text of a `discarded_tag` leaf: `[/box]` → `box`. */
const DISCARDED_CLOSING_TAG = /^\[\/([a-zA-Z0-9_*-]+)\]$/

// ─── Candidates ────────────────────────────────────────────────
//
// The document-scope maps — `crossings`, `unknownTags`/`orphanClosers`,
// `collapsibleGradients` — are functions of a SMALL set of nodes: auto-closed
// openers and discarded closers, bracketed text leaves, children lists with a
// run of colours. On a healthy document the sets are empty; on the 547 KB
// fixture they hold a few hundred entries among 38.000 nodes.
//
// A full pass finds them in the same walk that validates. A window pass does
// not walk the document: it keeps the candidates it did not visit — they sit
// in adopted subtrees, whose text is byte-identical to what it was — and
// collects afresh only inside the window. Every record therefore carries the
// node it came from and the offsets it was collected at, so the next pass can
// tell an entry that merely moved (same, shifted by the edit) from one whose
// meaning changed.

interface LiteralCandidate {
  node: RedNode
  /** The name as written, lowercased. */
  tag: string
  /** `[/tag]` rather than `[tag]`. */
  close: boolean
  start: number
  end: number
}

interface OpenerCandidate {
  node: RedNode
  tag: string
  start: number
  /** Where the parser closed it — `range.end`. */
  end: number
}

interface CloserCandidate {
  node: RedNode
  tag: string
  start: number
  end: number
}

interface GradientRun {
  /** The node whose children list holds the run. */
  parent: RedNode
  /** The run's first colour node — the one the diagnostic is filed on. */
  node: RedNode
  /** `node`'s start offset when the run was computed. */
  start: number
  item: CollapsibleGradient
}

interface Candidates {
  literals: LiteralCandidate[]
  openers: OpenerCandidate[]
  closers: CloserCandidate[]
  gradients: GradientRun[]
}

function emptyCandidates(): Candidates {
  return { literals: [], openers: [], closers: [], gradients: [] }
}

/**
 * Collect what `node` contributes to the document-scope maps.
 *
 * `start` is the node's absolute offset, accumulated by the caller from green
 * widths; `inCode` says whether an enclosing raw block makes its brackets
 * content rather than syntax.
 */
const scratchGradients: CollapsibleGradient[] = []
const scratchGradientRanks: number[] = []

function hasEnoughDirectColors(green: GreenNode): boolean {
  if ((green.syntaxFlags & GREEN_FLAG_HAS_COLOR_RUN) === 0) return false
  if (green.sumTree !== null) return green.sumTree.directColors >= 3
  const kids = green.children
  let count = 0
  for (let i = 0; i < kids.length; i++) {
    if (kids[i].kind === 'color' && ++count >= 3) return true
  }
  return false
}

function collectCandidatesAt(
  node: RedNode,
  start: number,
  inCode: boolean,
  source: SourceReader,
  out: Candidates,
): void {
  const kind = node.kind
  const green = node.green
  const width = green.width

  if (kind === 'text') {
    if (inCode) return
    const text = green.text
    // Three integer compares before any regex: this runs on every text leaf
    // of the document, and almost none of them are a bracketed tag.
    if (
      text.length >= 3 &&
      text.charCodeAt(0) === 0x5b /* [ */ &&
      text.charCodeAt(text.length - 1) === 0x5d /* ] */ &&
      // A leaf whose text is not its own source span did not come from the
      // BBCode parser — an HTML import, say — and its offsets would not
      // point at the characters this reports.
      source.slice(start, start + width) === text
    ) {
      const open = LITERAL_OPEN.exec(text)
      if (open) {
        out.literals.push({ node, tag: open[1].toLowerCase(), close: false, start, end: start + width })
      } else {
        const close = LITERAL_CLOSE.exec(text)
        if (close) {
          out.literals.push({ node, tag: close[1].toLowerCase(), close: true, start, end: start + width })
        }
      }
    }
    return
  }

  if (kind === 'discarded_tag') {
    const match = DISCARDED_CLOSING_TAG.exec(green.text)
    if (match) out.closers.push({ node, tag: match[1].toLowerCase(), start, end: start + width })
    return
  }

  if (
    (green.trailingWidth === 0 || kind === 'center' || kind === 'box' || kind === 'spoilerbox' || kind === 'code') &&
    !NO_CLOSING_TAG_EXPECTED.has(kind) &&
    isUnclosedSpan(start, start + width, source)
  ) {
    let match: RegExpExecArray | null
    if (typeof source === 'string') {
      OPENING_TAG_RE.lastIndex = start
      match = OPENING_TAG_RE.exec(source)
    } else {
      OPENING_TAG_RE.lastIndex = 0
      match = OPENING_TAG_RE.exec(source.slice(start, Math.min(source.length, start + 64)))
    }
    if (match) out.openers.push({ node, tag: match[1].toLowerCase(), start, end: start + width })
  }

  if (green.childCount >= 3 && hasEnoughDirectColors(green)) {
    scratchGradients.length = 0
    scratchGradientRanks.length = 0
    if (collapsibleGradientsAt(green, start, scratchGradients, undefined, scratchGradientRanks) > 0) {
      for (let i = 0; i < scratchGradients.length; i++) {
        const item = scratchGradients[i]
        const projected = node.childAt(scratchGradientRanks[i])
        if (projected) out.gradients.push({ parent: node, node: projected, start: item.range.start, item })
      }
      scratchGradients.length = 0
    }
  }
}

/** Push onto a max-heap of numbers. */
function heapPush(heap: number[], value: number): void {
  let i = heap.length
  heap.push(value)
  while (i > 0) {
    const parent = (i - 1) >> 1
    if (heap[parent] >= value) break
    heap[i] = heap[parent]
    i = parent
  }
  heap[i] = value
}

/** Pop the largest number off a max-heap (not empty). */
function heapPop(heap: number[]): number {
  const top = heap[0]
  const last = heap.pop()!
  if (heap.length > 0) {
    let i = 0
    for (;;) {
      const l = 2 * i + 1
      if (l >= heap.length) break
      const r = l + 1
      const c = r < heap.length && heap[r] > heap[l] ? r : l
      if (heap[c] <= last) break
      heap[i] = heap[c]
      i = c
    }
    heap[i] = last
  }
  return top
}

/** Pre-order over the document: by start, outer node first at a tie. */
function byDocumentOrder(a: { start: number; end: number }, b: { start: number; end: number }): number {
  return a.start - b.start || b.end - a.end
}

/**
 * Pairs every auto-closed opener with the stranded `[/tag]` that was meant for
 * it, so crossed tags stop being reported as missing ones.
 *
 * The tree already holds both halves and nothing else has to be recomputed.
 * When `[/centre]` arrives over an open `[notice][box]`, the parser closes both
 * inner frames and records their names; the `[/box]` and `[/notice]` that
 * follow find their name already spent and land as `discarded_tag` leaves,
 * which keep their range precisely so this is answerable later.
 *
 * The pairing mirrors what the parser did rather than guessing at it. Its
 * `autoClosed` is a Set keyed by name and consumed on use, so a stranded
 * `[/tag]` belongs to the most recently opened frame of that name that was
 * already closed by the time it appeared. Both lists arrive in document
 * (pre-)order, so within one name the innermost frame is the last one
 * collected — which is why the search runs backwards and stops at the first
 * unclaimed match.
 */
function pairCrossings(openers: OpenerCandidate[], closers: CloserCandidate[]): Map<string, CrossedTags> {
  const crossings = new Map<string, CrossedTags>()
  if (openers.length === 0 || closers.length === 0) return crossings

  // Per tag: the openers in pre-order (`order`), the same openers by end
  // (`byEnd`), and a max-heap of the ones already closed by the closer being
  // read, keyed by pre-order. A closer claims the latest unclaimed opener
  // that had closed before it — the heap's top. Searching the pre-order list
  // backwards for it, as this used to, skipped every opener still open at the
  // closer, so k crossings of one tag cost k²: a second for 16 000 of them,
  // on every keystroke's window pass.
  interface TagPairing { byEnd: number[]; order: OpenerCandidate[]; next: number; heap: number[] }
  // Only tags some stranded closer names: an auto-closed opener of any other
  // tag can never be claimed, and there are usually far more of those.
  const byTag = new Map<string, TagPairing>()
  for (const closer of closers) {
    if (!byTag.has(closer.tag)) byTag.set(closer.tag, { byEnd: [], order: [], next: 0, heap: [] })
  }
  for (const opener of openers) byTag.get(opener.tag)?.order.push(opener)
  for (const p of byTag.values()) {
    p.byEnd = p.order.map((_, i) => i).sort((a, b) => p.order[a].end - p.order[b].end || a - b)
  }

  for (const closer of closers) {
    const p = byTag.get(closer.tag)
    if (p === undefined) continue
    // A closer cannot belong to a frame that was still open when it arrived.
    while (p.next < p.byEnd.length && p.order[p.byEnd[p.next]].end <= closer.start) {
      heapPush(p.heap, p.byEnd[p.next++])
    }
    if (p.heap.length === 0) continue
    const opener = p.order[heapPop(p.heap)]
    crossings.set(opener.node.id, {
      tag: closer.tag,
      at: opener.end,
      closer: { start: closer.start, end: closer.end },
    })
  }

  return crossings
}

/**
 * The tag name as the author actually spelled it, read back from the source.
 *
 * The tree cannot answer this. Several spellings collapse onto one `NodeKind`
 * — `[strike]` and `[s]` both become `strikethrough` — and a node's `text`
 * holds its attributes, not its name. A node's range does start at the opening
 * bracket, so the name is the identifier immediately after it.
 *
 * Returns null for nodes that do not correspond to a written tag.
 */
export function openingTagName(node: RedNode, source: SourceReader): string | null {
  const { start } = node.range
  if (start < 0 || start >= source.length || source.charCodeAt(start) !== 0x5b /* [ */) return null
  if (typeof source === 'string') {
    OPENING_TAG_RE.lastIndex = start
    const match = OPENING_TAG_RE.exec(source)
    return match ? match[1].toLowerCase() : null
  }
  const head = source.slice(start, Math.min(source.length, start + 64))
  OPENING_TAG_RE.lastIndex = 0
  const match = OPENING_TAG_RE.exec(head)
  return match ? match[1].toLowerCase() : null
}

/**
 * The span of the *name* inside this node's closing tag, or null if the author
 * never wrote one.
 *
 * A rename has to touch both ends: rewriting only the opening `[strike]` to
 * `[s]` leaves an orphan `[/strike]` that osu! renders as literal text — worse
 * than the deprecation it was fixing. The name sits between `[/` and `]`, so it
 * ends one character before the node and runs back its own length.
 */
export function closingTagNameRange(
  node: RedNode,
  source: SourceReader,
  name: string,
): { start: number; end: number } | null {
  const { end } = node.range
  if (!endsWithClosingTag(source, end, name)) return null
  return { start: end - name.length - 1, end: end - 1 }
}

/**
 * Does `source` end with `[/name]` at offset `end`?
 *
 * Compared in place rather than via `slice().toLowerCase()`: this runs for
 * every tag node on the keystroke path, and two throwaway strings per node adds
 * up. ASCII case folding is `| 32`, which is why the letter range is checked
 * first — folding a digit or `_` would corrupt it.
 */
function endsWithClosingTag(source: SourceReader, end: number, name: string): boolean {
  const start = end - name.length - 3
  if (start < 0) return false
  if (source.charCodeAt(start) !== 0x5b /* [ */) return false
  if (source.charCodeAt(start + 1) !== 0x2f /* / */) return false
  if (source.charCodeAt(end - 1) !== 0x5d /* ] */) return false

  for (let i = 0; i < name.length; i++) {
    let c = source.charCodeAt(start + 2 + i)
    if (c >= 0x41 && c <= 0x5a) c |= 32 // A-Z → a-z; `name` is already lowercase
    if (c !== name.charCodeAt(i)) return false
  }
  return true
}

/**
 * An unknown tag the author wrote as a pair: `[bold]x[/bold]`.
 *
 * The pairing is the whole signal. An unknown tag becomes literal text on
 * purpose — `[Gateron]` in prose has to stay visible, and a real corpus of 53
 * userpages carries `[gb]`, `[insane]`, `[rm120]` and a dozen more of those —
 * so a bare `[name]` is not evidence of anything. A `[name]` with a matching
 * `[/name]` is: nobody closes a bracketed aside. That same corpus contains
 * exactly ZERO of them, which is the false-positive budget this rule spends.
 */
export interface UnknownTag {
  /** The name as written, lowercased. */
  tag: string
  /** The `[tag]` the parser refused, kept as literal text. */
  opener: { start: number; end: number }
  /** Its `[/tag]` — what makes this a misspelling rather than prose. */
  closer: { start: number; end: number }
}

/** A text leaf that is exactly an opening tag: `[bold]` or `[bold=x]`. */
const LITERAL_OPEN = /^\[([a-zA-Z][a-zA-Z0-9_-]*)(?:=[^\]]*)?\]$/
/** A text leaf that is exactly a closing tag: `[/bold]`. */
const LITERAL_CLOSE = /^\[\/([a-zA-Z][a-zA-Z0-9_-]*)\]$/

/**
 * Finds unknown tags the author closed, so the checker can stop being silent
 * about them.
 *
 * Nothing here decides what a valid tag is, and that is deliberate: the parser
 * already decided, by refusing the tag and emitting its text verbatim as a
 * leaf. Reading that decision back keeps the rule correct in every dialect for
 * free, where a name list of its own would drift the moment a tag is added.
 *
 * `[code]` is excluded by walking with the flag rather than testing the node,
 * because there the brackets are content the author typed on purpose — and
 * `nested-tags-in-code` already covers that case with the right message.
 */
interface LiteralTagScan {
  /** Unknown openers the author closed, keyed by the OPENER's node id. */
  paired: Map<string, UnknownTag>
  /** Closing tags no opener claims, keyed by node id → the tag name. */
  orphans: Map<string, string>
}

function pairLiteralTags(literals: LiteralCandidate[]): LiteralTagScan {
  const paired = new Map<string, UnknownTag>()
  const orphans = new Map<string, string>()
  if (literals.length === 0) return { paired, orphans }

  // `literals` is in document order, so the first unused match is the nearest.
  //
  // Indexed by tag name, with a cursor per name: the flat scan re-walked the
  // consumed prefix for every opener, which is free on a healthy document —
  // both lists are empty — and quadratic on the one full of unknown pairs.
  // That is exactly the document a checker exists for.
  const closesByTag = new Map<string, LiteralCandidate[]>()
  for (const candidate of literals) {
    if (!candidate.close) continue
    const list = closesByTag.get(candidate.tag)
    if (list) list.push(candidate)
    else closesByTag.set(candidate.tag, [candidate])
  }
  const cursorByTag = new Map<string, number>()
  const used = new Set<LiteralCandidate>()

  for (const open of literals) {
    if (open.close) continue
    const candidates = closesByTag.get(open.tag)
    if (candidates === undefined) continue
    let i = cursorByTag.get(open.tag) ?? 0
    // Openers arrive in document order too, so a closer skipped for sitting
    // before this opener sits before every later one as well. The cursor
    // therefore only ever moves forward.
    while (i < candidates.length && candidates[i].start < open.end) i++
    if (i >= candidates.length) {
      cursorByTag.set(open.tag, i)
      continue
    }
    const close = candidates[i]
    used.add(close)
    cursorByTag.set(open.tag, i + 1)
    paired.set(open.node.id, {
      tag: open.tag,
      opener: { start: open.start, end: open.end },
      closer: { start: close.start, end: close.end },
    })
  }

  // Whatever no opener claimed closes nothing at all. Pairing has to run first:
  // the `[/bold]` of `[bold]x[/bold]` is not an orphan, it is the evidence that
  // made its opener a typo, and `unknown-tag` already reports the pair.
  for (const candidate of literals) {
    if (candidate.close && !used.has(candidate)) orphans.set(candidate.node.id, candidate.tag)
  }

  return { paired, orphans }
}

/**
 * Names people reach for that BBCode does not have.
 *
 * Edit distance cannot find these — `bold` is three edits away from `b` — and
 * they are the most common way to end up with an unknown tag at all: writing
 * the word for what you mean, when the format spells it with one letter.
 */
const COMMON_MISNOMERS: Record<string, string> = {
  bold: 'b', strong: 'b',
  italic: 'i', italics: 'i', em: 'i',
  strikethrough: 's', strikeout: 's', del: 's',
  underline: 'u',
  link: 'url',
  image: 'img', picture: 'img', pic: 'img',
  video: 'youtube', yt: 'youtube',
  header: 'heading', title: 'heading', h1: 'heading', h2: 'heading', h3: 'heading',
  hide: 'spoiler',
}

/**
 * Levenshtein distance, abandoned as soon as it cannot beat `limit`.
 *
 * Two rows rather than a matrix, and the early exit matters: this runs against
 * every known tag name, and most of them are nowhere near the misspelling.
 */
function editDistance(a: string, b: string, limit: number): number {
  let prev = new Array<number>(b.length + 1)
  let curr = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    let rowBest = curr[0]
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      if (curr[j] < rowBest) rowBest = curr[j]
    }
    if (rowBest >= limit) return limit
    const swap = prev; prev = curr; curr = swap
  }
  return prev[b.length]
}

/**
 * The tag the author probably meant, or null when guessing would be worse than
 * saying nothing.
 *
 * Misnomers first, because they are exact. Then a typo within two edits, and
 * only for names of four characters or more — under that, two edits reaches
 * most of the one-letter tags from almost anything.
 */
function suggestTag(tag: string, known: readonly string[]): string | null {
  const misnomer = COMMON_MISNOMERS[tag]
  if (misnomer !== undefined && known.includes(misnomer)) return misnomer
  if (tag.length < 4) return null

  let best: string | null = null
  let bestDistance = 3
  for (const name of known) {
    if (name.length < 3) continue
    // Never propose a spelling that `deprecated-tag` would flag on the next
    // pass. `[centr]` sits one edit from `center` AND from `centre`, and the
    // sorted list offers the outdated one first.
    if (name in DEPRECATED_TAGS) continue
    if (Math.abs(name.length - tag.length) >= bestDistance) continue
    const distance = editDistance(tag, name, bestDistance)
    if (distance < bestDistance) { bestDistance = distance; best = name }
  }
  return best
}

/**
 * Schemes a BBCode link is allowed to carry.
 *
 * osu!'s renderer emits the href verbatim, so anything the browser will
 * *execute* rather than *navigate to* is a real hazard in a shared post, not a
 * style preference. `mailto:` is here because osu! profiles legitimately use
 * it; everything else is either inert (`data:`) or dangerous (`javascript:`).
 */
const ALLOWED_URL_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/** `https://x` → `https:`; `www.x.com` → null. Deliberately RFC-shaped. */
const URL_SCHEME_RE = /^([a-z][a-z0-9+.\-]*:)/i

/**
 * How deep quotes may nest before osu! renders them as an unreadable stack.
 *
 * Three is the legacy renderer's own comfortable limit: past it each level
 * loses another ~2em of width and the innermost quote wraps to one word a line.
 */
const MAX_QUOTE_DEPTH = 3

interface DiagnosticRows {
  readonly syntax: ResidentSyntax
  readonly read: ReturnType<typeof residentRowReader>
  readonly navigation: OccurrenceNavigation<number>
}
const diagnosticRows = new WeakMap<AnalyzerContext, DiagnosticRows | null>()

function diagnosticOccurrence(node: RedNode, context: AnalyzerContext) {
  let rows = diagnosticRows.get(context)
  if (rows === undefined) {
    const syntax = residentSyntaxIfReady(node.root)
    rows = null
    if (syntax && context.sourceReader?.length === syntax.sourceWidth) {
      const read = residentRowReader(syntax)
      rows = { syntax, read, navigation: residentOccurrenceNavigation(read, context.sourceReader) }
    }
    diagnosticRows.set(context, rows)
  }
  if (!rows) return
  const row = residentRowForNode(rows.syntax, node, rows.read)
  return row === undefined ? undefined : { row, rows }
}

function quoteAncestorCount(node: RedNode, context: AnalyzerContext): number {
  const occurrence = diagnosticOccurrence(node, context)
  let depth = 0
  if (occurrence) {
    for (const { entry } of residentAncestors(occurrence.rows.read, occurrence.row)) {
      if (entry.kind === 'quote') depth++
    }
  } else {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.kind === 'quote') depth++
    }
  }
  return depth
}

/** Find the syntactic ancestor before reading any compatibility attributes. */
function sameKindAncestor(node: RedNode, ctx: AnalyzerContext): { size?: string } | undefined {
  const occurrence = diagnosticOccurrence(node, ctx)
  if (occurrence) {
    for (const { row, entry } of residentAncestors(occurrence.rows.read, occurrence.row)) {
      if (entry.kind !== node.kind) continue
      if (entry.kind !== 'font_size') return {}
      const source = ctx.sourceReader ?? ctx.source
      const opening = source.slice(entry.start, entry.start + entry.leading)
      const value = /^\[size=(\d+(?:\.\d+)?)\]$/i.exec(opening)?.[1]
      if (value !== undefined) return { size: value }
      const ancestor = residentRedAtRow(node.root, row)
      return ancestor ? { size: nodeAttrValue(ancestor) } : undefined
    }
    return
  }
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.kind === node.kind) return node.kind === 'font_size' ? { size: nodeAttrValue(parent) } : {}
  }
}

/**
 * Inline kinds that mean nothing when nested inside themselves.
 *
 * `[b][b]x[/b][/b]` is not an error — it renders exactly like `[b]x[/b]` — but
 * it is always an accident, usually from pasting styled text twice. Deliberately
 * limited to the kinds whose effect is idempotent: `[color]` inside `[color]`
 * is meaningful (the inner one wins) and must never be reported.
 */
/** Formatting kinds whose value (`=90`, `=#fff`) paints nothing without content. */
const ATTR_ONLY_EMPTY_KINDS = new Set<NodeKind>(['font_size', 'color'])

/**
 * Kinds that render nothing a reader can see when they hold nothing, so
 * deleting them empty is render-neutral and safe for Fix-All. Deny by
 * default: a kind not listed keeps a manual fix. Left out on purpose:
 * `spoiler` (an empty one is a visible dark chip), the media kinds (an empty
 * `[img]` shows the broken-media placeholder), every block, container and
 * `list_item` (header, bullet or line break).
 */
const INVISIBLE_WHEN_EMPTY = new Set<NodeKind>([
  'bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size', 'font', 'url',
])

/**
 * Whether deleting this empty element leaves the page as it was — what an
 * automatic `empty-tag` fix promises. Three things must hold:
 *
 * - its kind paints nothing when empty (`INVISIBLE_WHEN_EMPTY`);
 * - it has its own closer: an empty `[size=85]` shut by a crossing
 *   `[/color]` has a `[/size]` waiting further on, which deleting the opener
 *   would turn into visible text;
 * - it is not alone on its line: `\n[size=60][/size]\n` holds a short line
 *   of its own, and without it the two newlines become a full blank line.
 *
 * Both of the last two were found on the real corpus (`docs/ai/examples/3`).
 */
function emptyTagDeletesInvisibly(node: RedNode, context: AnalyzerContext): boolean {
  if (!INVISIBLE_WHEN_EMPTY.has(node.kind as NodeKind) || node.green.trailingWidth === 0) return false
  const occurrence = diagnosticOccurrence(node, context)
  if (occurrence) {
    const { row, rows: { navigation } } = occurrence
    return !(edgeIsLineBreak(row, navigation, 'previous') && edgeIsLineBreak(row, navigation, 'next'))
  }
  return !(edgeIsLineBreak(node, redOccurrenceNavigation, 'previous') && edgeIsLineBreak(node, redOccurrenceNavigation, 'next'))
}

/**
 * What sits on one side of `node` on its line. A missing sibling is a line
 * edge only at a block (paragraph, document, box…): inside an inline span the
 * line goes on past the parent, so look at the parent's own neighbour. Without
 * this the empty `[i]` of `[b][i][/i][/b] text` counted as alone on its line
 * and never got the automatic fix.
 */
function edgeIsLineBreak<N>(node: N, navigation: OccurrenceNavigation<N>, side: 'previous' | 'next'): boolean {
  let current = node
  for (;;) {
    const sibling = navigation[side](current)
    if (sibling !== null) {
      const kind = navigation.kind(sibling)
      return kind === 'spacing' || kind === 'empty_line'
    }
    const parent = navigation.parent(current)
    if (parent === null || isBlockKind(navigation.kind(parent) as NodeKind)) return true
    current = parent
  }
}

const SELF_NESTING_REDUNDANT = new Set<NodeKind>([
  'bold', 'italic', 'underline', 'strikethrough',
])

/**
 * Kinds where osu! same-name nesting is unfixable — the export can neither
 * drop the inner tag (its content is not redundant, unlike `SELF_NESTING_REDUNDANT`)
 * nor split the outer one around it without changing what the reader sees.
 *
 * `notice`/`list`/`url`/`code`/`c` are osu!'s `lazy`/`rawBlock`/`countLimited`
 * families (see `Osu/osuPairing.ts`'s module doc): the first opener pairs
 * with the nearest closer (or, for `list`, an unrelated one by count), so a
 * same-name inner tag is swallowed as literal text and its own closer strands
 * outside — real content vanishes or reappears as bracket text. `box`,
 * `spoilerbox` and `quote` are deliberately absent: they seal unconditionally
 * / by count and nest by well-formed HTML alone (see the product rule this
 * validator implements), so nesting them is harmless.
 *
 * `font_size` is added dynamically by its own branch below — only when the
 * compounded percentage the export would need to express as a sibling
 * `[size=N]` cannot be (a non-integer, or past osu!'s ceiling): a same-value
 * `[size=100]` is a no-op and any other combination that reduces to a whole
 * number in range is silently split on export, so it is never reported here.
 */
const OSU_UNSUPPORTED_NESTING_KINDS = new Set<NodeKind>([
  'notice', 'list', 'url', 'code', 'inline_code',
])

/**
 * Where a link's destination actually sits in the source.
 *
 * Both BBCode link forms put the href somewhere inside the node — as an
 * attribute in `[url=https://x]`, as the content in `[url]https://x[/url]` —
 * and a diagnostic that underlines the whole tag when only the scheme is wrong
 * makes the reader hunt for it. Searching the node's own span finds either form
 * without the validator having to know which one it is looking at.
 *
 * Falls back to the node's range when the href was normalised by the parser and
 * no longer appears literally (a trailing slash added, say): a slightly wide
 * underline beats no location at all.
 */
/**
 * The span of a node's opening tag alone: `[quote="x"]` out of the whole quote.
 *
 * A structural finding — nesting too deep, a block in the wrong place — is
 * *about* the whole node but has to be *pointed at* its opening tag. Underlining
 * a four-deep quote's full range highlights most of the document to say "this is
 * too deep", which tells the reader nothing about where to cut.
 *
 * Falls back to the node's own range when there is no `]` inside it, which only
 * happens for nodes that are not written tags.
 */
function openingTagRange(node: RedNode, source: SourceReader): { start: number; end: number } {
  const close = source.indexOf(']', node.range.start)
  if (close < 0 || close >= node.range.end) return node.range
  return { start: node.range.start, end: close + 1 }
}

/**
 * Whether the opener carries a value: `[url=…]`, not `[url]` — and not
 * `[url=]` either, whose value is empty.
 *
 * La diferencia importa para quien REESCRIBE el tag: con el valor vacío el
 * parser toma la dirección del cuerpo (`firstChildText`), así que un `https://`
 * delante de la dirección cae dentro del texto visible.
 */
function openerHasValue(node: RedNode, source: SourceReader): boolean {
  const lead = node.green.leadingWidth
  if (lead <= 0) return false
  const opener = source.slice(node.range.start, node.range.start + lead)
  const eq = opener.indexOf('=')
  return eq >= 0 && opener.slice(eq + 1, -1).length > 0
}

/**
 * La edición con la que `missing-url-protocol` repara un enlace sin esquema.
 *
 * El esquema no se escribe NUNCA delante del cuerpo: cuando la dirección vive
 * ahí, el texto del enlace ES la dirección y prefijarla cambiaría lo que lee
 * el lector. La dirección se mueve al atributo y el cuerpo se queda quieto
 * (`[url]www.x[/url]` → `[url=https://www.x]www.x[/url]`).
 *
 * `[url=]T[/url]` es ese mismo caso con el `=` ya escrito: su dirección es el
 * cuerpo, así que falta el valor entero — escribirlo delante del cuerpo
 * (`[url=]https://T[/url]`) dejaría el `https://` a la vista, que es lo que
 * `AutomaticFixesRenderNeutral` caza.
 */
function missingProtocolEdit(
  node: RedNode,
  source: SourceReader,
  range: { start: number; end: number },
  href: string,
): { position: number; text: string } {
  if (openerHasValue(node, source)) {
    // `[url=osu.ppy.sh]x[/url]`: la dirección está escrita, el esquema va delante.
    return { position: range.start, text: 'https://' }
  }
  // Sin valor — `[url]www.x[/url]` o `[url=]www.x[/url]`— el valor se escribe
  // entero antes del `]` del tag de apertura.
  const opener = source.slice(node.range.start, node.range.start + node.green.leadingWidth)
  return {
    position: node.range.start + node.green.leadingWidth - 1,
    text: `${opener.includes('=') ? '' : '='}https://${href}`,
  }
}

function hrefRange(node: RedNode, source: SourceReader, href: string): { start: number; end: number } {
  if (typeof source === 'string') {
    const idx = source.indexOf(href, node.range.start)
    if (idx >= 0 && idx + href.length <= node.range.end) {
      return { start: idx, end: idx + href.length }
    }
    return node.range
  }
  const slice = source.slice(node.range.start, node.range.end)
  const rel = slice.indexOf(href)
  if (rel >= 0) {
    return { start: node.range.start + rel, end: node.range.start + rel + href.length }
  }
  return node.range
}

// ─── Incremental analysis ──────────────────────────────────────
//
// What a window pass keeps from the previous pass, and why each part is
// enough. The contract it rests on is the incremental parser's: after an edit
// with red-subtree reuse, every node outside `ReparseResult.window` (and off
// the path down to it) is the SAME object it was, over the same text, under
// ancestors of the same kinds. So for those nodes:
//
//   - every node-scoped verdict still holds, and only its OFFSETS may have
//     moved — by exactly the node's own displacement, which `diagStarts`
//     lets the next pass measure without a walk;
//   - every document-scope fact they contribute (a bracketed leaf, an
//     auto-closed opener, a colour run) is still contributed, at shifted
//     offsets — so `candidates` are kept rather than re-found;
//   - what CAN change for them is a document-scope verdict whose other half
//     sits in the window: a `[/bold]` typed for a `[bold]` far above, a
//     `[/b]` that now pairs with an opener elsewhere, a colour run that grew
//     or broke at the window's edge. The previous maps are kept so the next
//     pass can diff them and re-validate exactly the nodes whose entry
//     changed — nothing more, and (checked differentially against a full
//     pass on every edit of the fuzz and battery suites) nothing less.

interface DocumentMaps {
  literal: LiteralTagScan
  crossings: Map<string, CrossedTags>
  openers: Set<RedNode>
  crossedByNode: Map<RedNode, CrossedTags>
  gradients: Map<string, CollapsibleGradient>
  gradientsByNode: Map<RedNode, CollapsibleGradient>
}

interface AnalysisSnapshot {
  root: RedNode
  /** The text the tree's offsets are in. A tree over other text is not this pass. */
  source: SourceReader
  /** The dialect the verdicts were worded for; see `analyze`'s suggestion. */
  dialect: BBCodeDialect
  collection: DiagnosticCollection
  /** Nodes carrying at least one diagnostic, in document order… */
  diagNodes: RedNode[]
  /** …and the start offset each one had when it was validated. */
  diagStarts: number[]
  candidates: Candidates
  maps: DocumentMaps
  validatorsVersion: number
  tokensVersion: number
  /**
   * A validator declared `'document'` scope, or read `allNodes`: no window
   * pass can be trusted on top of this one.
   */
  documentScoped: boolean
}

/** Sparse node bindings from one analyzed revision, without the traversal index. */
export interface RevisionDiagnostics {
  readonly dialect: BBCodeDialect
  readonly validatorsVersion: number
  readonly tokensVersion: number
  readonly bindings: readonly { node: RedNode | null; items: readonly Diagnostic[] }[]
}

/** Every node of the tree by id — the index `allNodes` hands out. */
function indexNodes(root: RedNode): Map<string, RedNode> {
  const index = new Map<string, RedNode>()
  root.walk(node => { index.set(node.id, node) })
  return index
}

/** Whether `node` still hangs from `root` — false for a node an edit replaced. */
function isAttached(node: RedNode, root: RedNode): boolean {
  let n: RedNode = node
  while (n.parent !== null) n = n.parent
  return n === root
}

/**
 * Resolve retained diagnostics directly through the current Red pages before
 * considering a sync of every sibling. Snapshot offsets are relative to the
 * old revision, so outside its dirty interval there are only two translations.
 */
function syncSparseDependencies(
  snapshot: AnalysisSnapshot, root: RedNode, sourceLength: number, window: SourceSpan, visited: Set<RedNode>,
): boolean {
  const { literals, openers, closers, gradients } = snapshot.candidates
  if (gradients.length || snapshot.diagNodes.length + literals.length + openers.length + closers.length > 64) return false
  const delta = sourceLength - snapshot.source.length
  const oldEnd = window.end - delta
  const retained = (node: RedNode, oldStart: number): boolean => {
    if (visited.has(node)) return true
    if (oldStart >= window.start && oldStart < oldEnd) {
      // `node` started inside the reparsed window and was not visited on the
      // new tree — it was superseded by the reparse, not sitting in an
      // untouched lazy page outside the window.
      return !isAttached(node, root)
    }
    const offset = oldStart < window.start ? oldStart : oldStart + delta
    if (offset < 0 || offset >= sourceLength) return !isAttached(node, root)
    for (let found = root.findNodeAtOffset(offset); found; found = found.parent) {
      if (found === node) return true
    }
    return !isAttached(node, root)
  }
  for (let i = 0; i < snapshot.diagNodes.length; i++) {
    if (!retained(snapshot.diagNodes[i], snapshot.diagStarts[i])) return false
  }
  for (const group of [literals, openers, closers]) {
    for (const item of group) if (!retained(item.node, item.start)) return false
  }
  return true
}

function depthOf(node: RedNode): number {
  let d = 0
  for (let n = node.parent; n !== null; n = n.parent) d++
  return d
}

function sameCandidates<T>(before: readonly T[], after: readonly T[]): boolean {
  return before.length === after.length && before.every((entry, index) => entry === after[index])
}

function deriveMaps(candidates: Candidates, previous?: AnalysisSnapshot): DocumentMaps {
  const literal = previous && sameCandidates(previous.candidates.literals, candidates.literals)
    ? previous.maps.literal : pairLiteralTags(candidates.literals)

  let gradients: DocumentMaps['gradients']
  let gradientsByNode: DocumentMaps['gradientsByNode']
  if (previous && sameCandidates(previous.candidates.gradients, candidates.gradients)) {
    ;({ gradients, gradientsByNode } = previous.maps)
  } else {
    gradients = new Map()
    gradientsByNode = new Map()
    for (const run of candidates.gradients) {
      gradients.set(run.node.id, run.item)
      gradientsByNode.set(run.node, run.item)
    }
  }

  let crossings: DocumentMaps['crossings']
  let openers: DocumentMaps['openers']
  let crossedByNode: DocumentMaps['crossedByNode']
  if (previous && sameCandidates(previous.candidates.openers, candidates.openers) &&
    sameCandidates(previous.candidates.closers, candidates.closers)) {
    ;({ crossings, openers, crossedByNode } = previous.maps)
  } else {
    crossings = pairCrossings(candidates.openers, candidates.closers)
    openers = new Set()
    crossedByNode = new Map()
    for (const opener of candidates.openers) {
      openers.add(opener.node)
      const crossing = crossings.get(opener.node.id)
      if (crossing !== undefined) crossedByNode.set(opener.node, crossing)
    }
  }
  return { literal, crossings, openers, crossedByNode, gradients, gradientsByNode }
}

const GREEN_CLEAN_DISQUALIFY =
  GREEN_FLAG_HAS_CROSSING |
  GREEN_FLAG_NON_CANONICAL_EXPORT |
  GREEN_FLAG_HAS_DOLLAR |
  GREEN_FLAG_HAS_SAME_NAME_NEST |
  GREEN_FLAG_HAS_COLOR_RUN |
  GREEN_FLAG_LINT_UNCLEAN

function ancestorBitOf(kind: string): number {
  switch (kind) {
    case 'center':
    case 'left':
    case 'right':
      return GREEN_FLAG_HAS_ALIGN
    case 'bold': return GREEN_FLAG_HAS_BOLD
    case 'italic': return GREEN_FLAG_HAS_ITALIC
    case 'underline': return GREEN_FLAG_HAS_UNDERLINE
    case 'strikethrough': return GREEN_FLAG_HAS_STRIKE
    case 'url': return GREEN_FLAG_HAS_URL
    case 'notice': return GREEN_FLAG_HAS_NOTICE
    case 'inline_code': return GREEN_FLAG_HAS_INLINE_CODE
    default: return sameNameTagFlag(kind)
  }
}

/**
 * Walk `node`'s subtree in pre-order, listing every node and collecting its
 * candidates. Offsets are accumulated from green widths, never read from
 * `range` — see `isUnclosedSpan`.
 *
 * When `fastGreenSkip` is enabled (built-in validators only, no token resolver)
 * and a node has a `GreenSumTree`, subtrees whose monoid `syntaxFlags` prove
 * zero candidates and zero built-in diagnostics are skipped in O(1) at branch
 * level without materializing `RedNode`s or walking leaf children.
 */
function collectSubtree(
  node: RedNode,
  start: number,
  inCode: boolean,
  source: SourceReader,
  out: Candidates,
  nodes: RedNode[],
  fastGreenSkip: boolean = false,
  ancestorMask: number = 0,
  skipped?: { count: number },
  allowMaterializedSkip: boolean = false,
): void {
  nodes.push(node)
  collectCandidatesAt(node, start, inCode, source, out)
  const code = inCode || node.kind === 'code'
  const nextMask = ancestorMask | ancestorBitOf(node.kind)

  if (allowMaterializedSkip && node.kind === 'code' && node.childCount > 0) {
    let frames = 0
    for (let parent: RedNode | null = node; parent; parent = parent.parent) {
      if (parent.green.leadingWidth > 0) frames++
    }
    // The built-in report for syntax inside raw code belongs to the code
    // node. Below the depth limit its raw text leaves have no own verdict.
    if (frames < MAX_NESTING_DEPTH &&
      node.green.children.every(child => child.kind === 'text' && child.childCount === 0)) {
      if (skipped) skipped.count += node.green.nodeCount - 1
      return
    }
  }

  const sumTree = node.green.sumTree
  if (
    fastGreenSkip &&
    !code &&
    sumTree !== null &&
    (allowMaterializedSkip || node.isLazySumTree) &&
    sumTree.directColors < 3
  ) {
    const disqualify = GREEN_CLEAN_DISQUALIFY | nextMask
    if ((sumTree.syntaxFlags & disqualify) === 0) {
      if (skipped) skipped.count += sumTree.nodeCount
      return
    }
    let offset = start + node.green.leadingWidth
    let childIdx = 0
    const walkSum = (tree: GreenSumNode): void => {
      if ((tree.syntaxFlags & disqualify) === 0) {
        if (skipped) skipped.count += tree.nodeCount
        offset += tree.width
        childIdx += tree.count
        return
      }
      if ('items' in tree) {
        const items = tree.items
        for (let i = 0; i < items.length; i++) {
          const g = items[i]
          if ((g.syntaxFlags & disqualify) === 0) {
            if (skipped) skipped.count += g.nodeCount
          } else {
            collectSubtree(
              node.childAt(childIdx)!,
              offset,
              code,
              source,
              out,
              nodes,
              fastGreenSkip,
              nextMask,
              skipped,
              allowMaterializedSkip,
            )
          }
          offset += g.width
          childIdx++
        }
        return
      }
      const kids = tree.children
      for (let i = 0; i < kids.length; i++) walkSum(kids[i])
    }
    walkSum(sumTree)
    return
  }

  const children = node.children
  if (children.length === 0) return
  let offset = start + node.green.leadingWidth
  for (let i = 0; i < children.length; i++) {
    collectSubtree(
      children[i],
      offset,
      code,
      source,
      out,
      nodes,
      fastGreenSkip,
      nextMask,
      skipped,
      allowMaterializedSkip,
    )
    offset += children[i].green.width
  }
}

/**
 * The nodes a window pass has to look at: the path from the root down to the
 * window, and everything inside it.
 *
 * A child is entered when its span overlaps the window (it is one of the
 * re-parsed siblings, so its whole subtree is new) or contains it (it is on
 * the path down, so only the node itself is new and the descent continues).
 * Adopted siblings touch the window at a boundary and satisfy neither —
 * except when the window is empty (every re-parsed sibling was deleted),
 * where the two neighbours are entered and re-validated for nothing, which
 * is harmless.
 */
function descendWindow(
  node: RedNode,
  start: number,
  inCode: boolean,
  window: SourceSpan,
  source: SourceReader,
  out: Candidates,
  nodes: RedNode[],
  syncKept: boolean,
): void {
  nodes.push(node)
  collectCandidatesAt(node, start, inCode, source, out)
  if (node.childCount === 0) return
  // A replaced ancestor may adopt a lazy SumTree branch without touching
  // its red children. Existing dependencies outside the window need those
  // children attached before their parent chains are checked below.
  if (syncKept && node.redTree !== null) void node.children
  const code = inCode || node.kind === 'code'
  const base = start + node.green.leadingWidth
  const hit = node.green.findChildAtRelOffset(window.start - base)
  let offset = base + hit.offset
  for (let i = hit.index; i < node.childCount; i++) {
    const childStart = offset
    if (childStart > window.end) break
    const childEnd = offset + node.green.childAt(i)!.width
    if (
      (childStart < window.end && childEnd > window.start) ||
      (childStart <= window.start && window.end <= childEnd)
    ) {
      descendWindow(node.childAt(i)!, childStart, code, window, source, out, nodes, syncKept)
    }
    offset = childEnd
  }
}

function shiftRange(range: Range | null, delta: number): Range | null {
  return range === null ? null : { start: range.start + delta, end: range.end + delta }
}

/**
 * Codes whose `data` this module produces, so whose offsets it knows how to
 * move: source offsets live only under the keys below. A code outside this
 * set (a plugin validator's) has a `data` shape nobody here knows; its node is
 * re-validated instead of guessed at (see `analyzeWindow`, step 4).
 */
const SHIFTABLE_DATA_CODES: ReadonlySet<string> = new Set([
  'box-missing-equals', 'collapsible-gradient', 'crossed-tags', 'deprecated-tag', 'empty-link',
  'empty-tag', 'gradient-outlier', 'hash-before-token', 'invalid-url-protocol', 'max-quote-depth', 'missing-url-protocol', 'nested-structure', 'nested-tags-in-code',
  'nesting-too-deep', 'orphan-closing-tag', 'osu-nested-alignment', 'osu-titled-spoilerbox',
  'osu-unsupported-nesting', 'redundant-nesting', 'unclosed-tag', 'unicode-url', 'unknown-tag',
  'unresolved-token', 'url-markdown-link',
])
/** `data` keys holding one source offset. */
const DATA_OFFSET_KEYS = ['position', 'at'] as const
/** `data` keys holding a source span `{ start, end }` (or null). */
const DATA_SPAN_KEYS = ['range', 'openRange', 'closeRange', 'openerName', 'closerName', 'closerRange', 'open', 'close'] as const

function shiftSpan<T extends { start: number; end: number }>(span: T, delta: number): T {
  return { ...span, start: span.start + delta, end: span.end + delta }
}

/**
 * A built-in diagnostic's `data` with every source offset moved by `delta`.
 *
 * The fixes are not on the diagnostic: the registry's providers rebuild them
 * from `data` (`Fixes/validatorFixes.ts`). Moving `range` and leaving `data`
 * where the last full pass put it made every quick fix and Fix-All after a
 * window pass edit the offsets of a document that no longer existed.
 */
function shiftData(data: unknown, delta: number): unknown {
  if (data === null || typeof data !== 'object') return data
  const src = data as Record<string, unknown>
  const out: Record<string, unknown> = { ...src }
  for (const key of DATA_OFFSET_KEYS) {
    if (typeof src[key] === 'number') out[key] = (src[key] as number) + delta
  }
  for (const key of DATA_SPAN_KEYS) {
    const span = src[key] as { start?: unknown; end?: unknown } | null | undefined
    if (span && typeof span.start === 'number' && typeof span.end === 'number') {
      out[key] = shiftSpan(span as { start: number; end: number }, delta)
    }
  }
  if (Array.isArray(src.edits)) {
    out.edits = src.edits.map(e => (e && typeof e.start === 'number' && typeof e.end === 'number' ? shiftSpan(e, delta) : e))
  }
  return out
}

/** Whether `shiftDiagnostic` can move this diagnostic without re-validating its node. */
function isShiftable(diagnostic: Diagnostic): boolean {
  return diagnostic.data === undefined || SHIFTABLE_DATA_CODES.has(diagnostic.code)
}

/**
 * The same diagnostic, `delta` characters further on. A copy, not a
 * mutation: the previous collection may still be in a subscriber's hands.
 */
function shiftDiagnostic(diagnostic: Diagnostic, delta: number): Diagnostic {
  const shifted: Diagnostic = { ...diagnostic, range: shiftRange(diagnostic.range, delta) }
  if (diagnostic.data !== undefined) shifted.data = shiftData(diagnostic.data, delta)
  if (diagnostic.related !== undefined) {
    shifted.related = diagnostic.related.map(r => ({ ...r, range: shiftRange(r.range, delta) }))
  }
  if (diagnostic.fixes !== undefined) {
    shifted.fixes = diagnostic.fixes.map(fix => ({
      ...fix,
      operations: fix.operations.map(op =>
        op.kind === 'insert_text'
          ? { ...op, position: op.position + delta }
          : { ...op, range: { start: op.range.start + delta, end: op.range.end + delta } },
      ),
    }))
  }
  return shifted
}

// Entry comparisons for the diff, invariant under a uniform shift of the
// node they are filed on: an entry that merely moved with its node is the
// same entry. Anything whose other half moved differently — because it sits
// on the other side of the edit — compares different, and the node is
// re-validated.
function sameUnknownTag(a: UnknownTag | undefined, b: UnknownTag | undefined, shift: number): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.tag === b.tag &&
    a.opener.start + shift === b.opener.start && a.opener.end + shift === b.opener.end &&
    a.closer.start + shift === b.closer.start && a.closer.end + shift === b.closer.end
  )
}

function sameCrossing(a: CrossedTags | undefined, b: CrossedTags | undefined, shift: number): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.tag === b.tag && a.at + shift === b.at &&
    a.closer.start + shift === b.closer.start && a.closer.end + shift === b.closer.end
  )
}

function sameGradient(
  a: CollapsibleGradient | undefined,
  b: CollapsibleGradient | undefined,
  shift: number,
): boolean {
  if (a === undefined || b === undefined) return a === b
  // Everything the diagnostic is built from: where, how many, and the exact
  // replacement (which encodes the stops, the easing and the run's text).
  return (
    a.range.start + shift === b.range.start && a.range.end + shift === b.range.end &&
    a.colorCount === b.colorCount && a.replacementText === b.replacementText
  )
}

// ─── SemanticAnalyzer ──────────────────────────────────────────

export interface SemanticAnalyzerOptions {
  dialect?: BBCodeDialect
  tokens?: TokenSource
}

export class SemanticAnalyzer {
  private validators: Map<string, Validator> = new Map()
  private readonly residentValidators = new Map<string, ResidentValidator>()

  /**
   * The same validators, arranged for the walk instead of for lookup.
   *
   * `_always` run on every node; `_byKind` are the ones that declared their
   * kinds. Iterating the Map itself allocated an iterator and a destructuring
   * pair per node — 9% of `analyze()` spent on bookkeeping, not on validating.
   *
   * Rebuilt on register/unregister, which happen once at construction and
   * essentially never afterwards.
   */
  private _always: Validator[] = []
  private _byKind: Map<string, Validator[]> = new Map()
  /** Built-in validator references (used to gate exact precondition fast-skips without ever bypassing custom validators). */
  private readonly _builtins = new WeakSet<Validator>()
  private _builtinCount = 0
  /** True once a non-fast run (custom validator or token resolver) has attached diagnostics. */
  private _hadNonFastRun = false
  /** Set by register/unregister; cleared by the next `rebuildDispatch`. */
  private _dispatchDirty: boolean = true

  /**
   * The dialect this analyzer validates against.
   *
   * Only the suggestion for an unknown tag reads it — detection never needs a
   * name list, because the parser already refused the tag. `DocumentModel`
   * builds the analyzer before a subclass knows its dialect, so this is set
   * afterwards rather than taken by the constructor.
   */
  dialect: BBCodeDialect = 'miliastry'

  private _tokens?: TokenSource
  private _tokenResolver?: TokenResolverFn

  // ─── Incremental state ──────────────────────────────────
  //
  // A window pass is only valid on top of a pass that ran the same validators
  // against the same tokens: either changing invalidates every kept verdict.
  private _validatorsVersion = 0
  private _tokensVersion = 0
  private _snapshot: AnalysisSnapshot | null = null
  private restoredNodes: RedNode[] = []

  get tokens(): TokenSource | undefined {
    return this._tokens
  }

  set tokens(val: TokenSource | undefined) {
    if (val !== this._tokens) this._tokensVersion++
    this._tokens = val
    this._tokenResolver = toTokenResolver(val)
  }

  get tokenResolver(): TokenResolverFn | undefined {
    return this._tokenResolver
  }

  setTokens(tokens?: TokenSource): void {
    this.tokens = tokens
  }

  constructor(options?: SemanticAnalyzerOptions | BBCodeDialect) {
    if (typeof options === 'string') {
      this.dialect = options
    } else if (options) {
      if (options.dialect) this.dialect = options.dialect
      if (options.tokens) {
        this.tokens = options.tokens
      }
    }
    this.registerBuiltinValidators()
    for (const v of this.validators.values()) this._builtins.add(v)
    this._builtinCount = this.validators.size
  }

  /**
   * Register a validator.
   */
  register(validator: Validator): void {
    this.validators.set(validator.code, validator)
    this._dispatchDirty = true
    this._validatorsVersion++
  }

  /**
   * Remove a validator.
   */
  unregister(code: string): void {
    this.validators.delete(code)
    this._dispatchDirty = true
    this._validatorsVersion++
  }

  registerResident(validator: ResidentValidator): () => void {
    this.residentValidators.set(validator.code, validator)
    this._validatorsVersion++
    return () => {
      if (this.residentValidators.get(validator.code) !== validator) return
      this.residentValidators.delete(validator.code)
      this._validatorsVersion++
    }
  }

  private validateResident(root: RedNode, source: SourceReader, diagnostics: DiagnosticCollection): void {
    if (this.residentValidators.size === 0 || !isParsedRoot(root) || isRedTreeMutated(root) ||
      root.green.width !== source.length) return
    const syntax = residentSyntaxFor(root) ?? compileResidentSyntax(root.green)
    validateResidentSyntax(syntax, source, this.dialect, this._tokenResolver, this.residentValidators.values(), diagnostics)
  }

  /** Whether any registered validator declared `'document'` scope. */
  private hasDocumentScopedValidator(): boolean {
    for (const validator of this.validators.values()) {
      if (validator.scope === 'document') return true
    }
    return false
  }

  /**
   * Rebuild the kind buckets, unless they are already current.
   *
   * `register` used to rebuild them itself, so constructing an analyzer —
   * which registers thirteen built-ins — rebuilt the whole table thirteen
   * times and threw away the first twelve. A plugin registering a batch paid
   * the same way. Registration now only marks the table stale and `analyze`
   * rebuilds it at most once, whatever the batch size.
   */
  private rebuildDispatch(): void {
    if (!this._dispatchDirty) return
    this._dispatchDirty = false
    this._always = []
    this._byKind = new Map()
    for (const validator of this.validators.values()) {
      if (validator.kinds === undefined) {
        this._always.push(validator)
        continue
      }
      for (const kind of validator.kinds) {
        const list = this._byKind.get(kind)
        if (list) list.push(validator)
        else this._byKind.set(kind, [validator])
      }
    }
  }

  /**
   * Whether the last pass this analyzer ran still answers for `root`.
   *
   * True only when everything a verdict depends on is what it was at that
   * pass: the same tree object over the same text, the same dialect, the same
   * registered validators and the same tokens. It deliberately says nothing
   * about the tree having been MUTATED since: a red node's identity does not
   * track its content, which is why `DocumentModel.analyze` pairs this with
   * its own edit bookkeeping instead of trusting it alone.
   */
  analysisIsCurrent(root: RedNode, source: SourceReader): boolean {
    const snapshot = this._snapshot
    return (
      snapshot !== null &&
      snapshot.root === root &&
      snapshot.source === source &&
      snapshot.dialect === this.dialect &&
      snapshot.validatorsVersion === this._validatorsVersion &&
      snapshot.tokensVersion === this._tokensVersion
    )
  }

  captureRevisionDiagnostics(root: RedNode): RevisionDiagnostics | undefined {
    const snapshot = this._snapshot
    if (!snapshot || snapshot.root !== root || !this.revisionDiagnosticsAreCurrent(snapshot)) return
    return {
      dialect: snapshot.dialect,
      validatorsVersion: snapshot.validatorsVersion,
      tokensVersion: snapshot.tokensVersion,
      bindings: snapshot.diagNodes.map(node => ({
        node: node === root ? null : node,
        items: node.diagnostics.slice(),
      })),
    }
  }

  revisionDiagnosticsAreCurrent(state: Pick<RevisionDiagnostics, 'dialect' | 'validatorsVersion' | 'tokensVersion'>): boolean {
    return state.dialect === this.dialect && state.validatorsVersion === this._validatorsVersion &&
      state.tokensVersion === this._tokensVersion
  }

  restoreRevisionDiagnostics(state: RevisionDiagnostics, root: RedNode): void {
    for (const node of this._snapshot?.diagNodes ?? this.restoredNodes) node.diagnostics = NO_DIAGNOSTICS
    this._snapshot = null
    this.restoredNodes = state.bindings.map(binding => {
      const node = binding.node ?? root
      node.diagnostics = binding.items.slice()
      return node
    })
  }

  /**
   * Analyze a Red Tree and produce diagnostics — every node, from scratch.
   *
   * Also the base a later {@link analyzeWindow} builds on: the pass remembers
   * which nodes carry diagnostics and which ones feed the document-scope
   * maps, so the next edit can re-validate its window alone.
   */
  analyze(
    root: RedNode,
    source: SourceReader,
    tokensOrOptions?: TokenSource | { tokens?: TokenSource },
  ): IndexedAnalyzeResult {
    this.restoredNodes = []
    if (tokensOrOptions !== undefined) {
      if (
        typeof tokensOrOptions === 'object' &&
        tokensOrOptions !== null &&
        'tokens' in tokensOrOptions &&
        !('palette' in tokensOrOptions) &&
        !('variables' in tokensOrOptions)
      ) {
        this.tokens = (tokensOrOptions as { tokens?: TokenSource }).tokens
      } else {
        this.tokens = tokensOrOptions as TokenSource
      }
    }
    const startTime = performance.now()
    if (this._dispatchDirty) this.rebuildDispatch()
    let fastGreenSkip = this._tokenResolver === undefined && this.validators.size <= this._builtinCount
    if (fastGreenSkip) {
      for (const v of this.validators.values()) {
        if (!this._builtins.has(v)) { fastGreenSkip = false; break }
      }
    }
    if (!fastGreenSkip) this._hadNonFastRun = true
    const allowMaterializedSkip = fastGreenSkip && !this._hadNonFastRun && !isRedTreeMutated(root)
    // Sync lazy RedSumTree parent links and exact offsets for top-level children
    // when custom validators or token resolution are active; otherwise keep
    // deferred RedSumTree subtrees lazy when proven clean directly on GreenNode.
    if (root.redTree !== null && !fastGreenSkip) void root.children

    // One walk lists the nodes and collects the candidates; the maps are
    // derived from those before any validator runs, so a validator asking
    // for `crossings` on the first node already sees the whole document.
    // The gradient runs used to be found by a second walk over the green
    // tree plus a `findNodeAtOffset` per run (1.9 ms for 600 runs on the
    // 547 KB fixture); they are picked up per children list here instead.
    const candidates = emptyCandidates()
    const nodes: RedNode[] = []
    const skipped = { count: 0 }
    const resident = allowMaterializedSkip ? residentSyntaxFor(root) : undefined
    if (resident && isResidentLiteral(resident)) {
      nodes.push(root)
      collectCandidatesAt(root, root.range.start, false, source, candidates)
      skipped.count = resident.rowCount - 1
    } else {
      collectSubtree(
        root,
        root.range.start,
        false,
        source,
        candidates,
        nodes,
        fastGreenSkip,
        0,
        skipped,
        allowMaterializedSkip,
      )
    }
    const maps = deriveMaps(candidates)

    const diagnostics = createDiagnosticCollection()
    const flags = { sawAllNodes: false }
    const context = this.makeContext(root, source, diagnostics, maps, flags)
    this.validateNodes(nodes, context, diagnostics)
    this.validateResident(root, source, diagnostics)

    // Diagnostic-bearing nodes come out in pass order, which is pre-order —
    // the same order the collection's items are in.
    const diagNodes: RedNode[] = []
    const diagStarts: number[] = []
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]
      if (node.diagnostics.length > 0) {
        diagNodes.push(node)
        diagStarts.push(node.range.start)
      }
    }
    this._snapshot = {
      root,
      source,
      dialect: this.dialect,
      collection: diagnostics,
      diagNodes,
      diagStarts,
      candidates,
      maps,
      validatorsVersion: this._validatorsVersion,
      tokensVersion: this._tokensVersion,
      documentScoped: flags.sawAllNodes || this.hasDocumentScopedValidator(),
    }

    const duration = performance.now() - startTime
    return {
      diagnostics,
      duration,
      nodesAnalyzed: nodes.length + skipped.count,
      scope: 'full',
      window: null,
      get allNodes(): Map<string, RedNode> { return indexNodes(root) },
    }
  }

  /**
   * Re-validate only what an edit could have changed, on top of the previous
   * pass over this analyzer.
   *
   * `root` must be the tree the previous pass's root turned into through
   * incremental reparses WITH red-subtree reuse — that is what makes every
   * node outside `window` (the union of those reparses' windows, carried
   * into `root`'s coordinates) the same object over the same text. The
   * `DocumentModel` tracks exactly that and calls this only when it holds;
   * anyone else should prefer `DocumentModel.analyzeIncremental`.
   *
   * Returns `null` when no window pass can be trusted: there is no previous
   * pass, the validators or the tokens changed since it, or a validator with
   * document scope is registered (see `Validator.scope`). The caller runs a
   * full `analyze` then. The result's diagnostics are complete — the whole
   * document's, identical to what a full pass would produce — and come out
   * in document order like a full pass's do.
   *
   * What happens, in order:
   *   1. descend the window (see `descendWindow`), collecting its candidates;
   *   2. keep every previous candidate outside it that is still in the tree,
   *      at its current offsets; derive the maps from kept plus fresh;
   *   3. diff the maps against the previous ones for nodes outside the
   *      window, and mark the nodes whose entry changed for re-validation;
   *   4. move the kept diagnostics of displaced nodes by their displacement;
   *   5. validate the window nodes and the marked ones;
   *   6. assemble the collection from every diagnostic-bearing node.
   */
  analyzeWindow(root: RedNode, source: SourceReader, window: SourceSpan): IndexedAnalyzeResult | null {
    const snapshot = this._snapshot
    if (snapshot === null || snapshot.documentScoped) return null
    if (
      snapshot.dialect !== this.dialect ||
      snapshot.validatorsVersion !== this._validatorsVersion ||
      snapshot.tokensVersion !== this._tokensVersion
    ) return null
    const startTime = performance.now()
    if (this._dispatchDirty) this.rebuildDispatch()
    const previous = snapshot.candidates
    const syncKept = snapshot.diagNodes.length > 0 || previous.literals.length > 0 ||
      previous.openers.length > 0 || previous.closers.length > 0 || previous.gradients.length > 0

    // ── 1. The window ──
    let fresh = emptyCandidates()
    const visited: RedNode[] = []
    descendWindow(root, root.range.start, false, window, source, fresh, visited, false)
    let visitedSet = new Set<RedNode>(visited)
    if (syncKept && !syncSparseDependencies(snapshot, root, source.length, window, visitedSet)) {
      fresh = emptyCandidates()
      visited.length = 0
      descendWindow(root, root.range.start, false, window, source, fresh, visited, true)
      visitedSet = new Set(visited)
    }

    // ── 2. Kept candidates, at their current offsets ──
    // `shiftById` remembers how far each kept candidate moved, for the diff.
    const kept = emptyCandidates()
    const keptById = new Map<string, RedNode>()
    const shiftById = new Map<string, number>()
    for (const c of previous.literals) {
      if (visitedSet.has(c.node) || !isAttached(c.node, root)) continue
      const range = c.node.range
      kept.literals.push(range.start === c.start && range.end === c.end
        ? c : { ...c, start: range.start, end: range.end })
      keptById.set(c.node.id, c.node)
      shiftById.set(c.node.id, range.start - c.start)
    }
    for (const c of previous.openers) {
      if (visitedSet.has(c.node) || !isAttached(c.node, root)) continue
      const range = c.node.range
      kept.openers.push(range.start === c.start && range.end === c.end
        ? c : { ...c, start: range.start, end: range.end })
      keptById.set(c.node.id, c.node)
      shiftById.set(c.node.id, range.start - c.start)
    }
    for (const c of previous.closers) {
      if (visitedSet.has(c.node) || !isAttached(c.node, root)) continue
      const range = c.node.range
      kept.closers.push(range.start === c.start && range.end === c.end
        ? c : { ...c, start: range.start, end: range.end })
    }
    // A run belongs to its parent's children list: kept when the parent is
    // untouched, recomputed (in `fresh`) when the parent was visited, gone
    // when the parent was replaced. Runs of the latter two kinds may still
    // be filed on a node outside the window — an adopted child of a rebuilt
    // ancestor — and those nodes are the ones the diff below has to look at.
    const affectedGradients = new Map<RedNode, number>()
    for (const run of previous.gradients) {
      if (!visitedSet.has(run.parent) && isAttached(run.parent, root)) {
        const start = run.node.range.start
        const shift = start - run.start
        kept.gradients.push(shift === 0 ? run : {
          ...run,
          start,
          item: { ...run.item, range: { start: run.item.range.start + shift, end: run.item.range.end + shift } },
        })
        continue
      }
      if (!visitedSet.has(run.node) && isAttached(run.node, root)) {
        affectedGradients.set(run.node, run.node.range.start - run.start)
      }
    }
    for (const run of fresh.gradients) {
      if (!visitedSet.has(run.node) && !affectedGradients.has(run.node)) {
        affectedGradients.set(run.node, 0)
      }
    }

    const candidates: Candidates = {
      literals: kept.literals.concat(fresh.literals).sort(byDocumentOrder),
      openers: kept.openers.concat(fresh.openers).sort(byDocumentOrder),
      closers: kept.closers.concat(fresh.closers).sort(byDocumentOrder),
      gradients: kept.gradients.concat(fresh.gradients),
    }
    const maps = deriveMaps(candidates, snapshot)

    // ── 3. The diff: nodes outside the window whose entry changed ──
    const extra: RedNode[] = []
    const extraSet = new Set<RedNode>()
    const revalidate = (node: RedNode): void => {
      if (visitedSet.has(node) || extraSet.has(node)) return
      extraSet.add(node)
      extra.push(node)
    }
    const old = snapshot.maps
    const diffIds = (a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>, same: (id: string, shift: number) => boolean): void => {
      if (a === b) return
      const check = (id: string): void => {
        const node = keptById.get(id)
        if (node === undefined) return
        if (!same(id, shiftById.get(id) ?? 0)) revalidate(node)
      }
      for (const id of a.keys()) check(id)
      for (const id of b.keys()) if (!a.has(id)) check(id)
    }
    diffIds(old.literal.paired, maps.literal.paired, (id, shift) =>
      sameUnknownTag(old.literal.paired.get(id), maps.literal.paired.get(id), shift))
    diffIds(old.literal.orphans, maps.literal.orphans, id =>
      old.literal.orphans.get(id) === maps.literal.orphans.get(id))
    diffIds(old.crossings, maps.crossings, (id, shift) =>
      sameCrossing(old.crossings.get(id), maps.crossings.get(id), shift))
    for (const [node, shift] of affectedGradients) {
      if (!sameGradient(old.gradients.get(node.id), maps.gradients.get(node.id), shift)) revalidate(node)
    }
    // Sibling-reading verdicts next to the window (see `Validator.neighbours`).
    const reachers: Validator[] = []
    for (const validator of this.validators.values()) if (validator.neighbours) reachers.push(validator)
    if (reachers.length > 0) {
      // The children of a parent that the window touches are contiguous, and
      // every one of them is re-validated already; what may change outside
      // them is within reach of the first or the last. Pre-order meets a
      // parent's children in index order, so the last one met is the last.
      const edges = new Map<RedNode, [RedNode, RedNode]>()
      for (let i = 0; i < visited.length; i++) {
        const parent = visited[i].parent
        if (parent === null) continue
        const edge = edges.get(parent)
        if (edge) edge[1] = visited[i]
        else edges.set(parent, [visited[i], visited[i]])
      }
      for (const [first, last] of edges.values()) {
        for (const validator of reachers) {
          for (const n of validator.neighbours!(first)) revalidate(n)
          if (last !== first) for (const n of validator.neighbours!(last)) revalidate(n)
        }
      }
    }

    // ── 4. Kept diagnostics follow their nodes ──
    const bearing: RedNode[] = []
    for (let i = 0; i < snapshot.diagNodes.length; i++) {
      const node = snapshot.diagNodes[i]
      if (visitedSet.has(node) || extraSet.has(node) || !isAttached(node, root)) continue
      const delta = node.range.start - snapshot.diagStarts[i]
      if (delta !== 0 && !node.diagnostics.every(isShiftable)) {
        // A `data` shape this module does not know: validate the node again
        // rather than move offsets it cannot find.
        revalidate(node)
        continue
      }
      if (delta !== 0) {
        const shifted = new Array<Diagnostic>(node.diagnostics.length)
        for (let k = 0; k < shifted.length; k++) shifted[k] = shiftDiagnostic(node.diagnostics[k], delta)
        node.diagnostics = shifted
      }
      bearing.push(node)
    }

    // ── 5. Validate ──
    const produced = createDiagnosticCollection()
    const flags = { sawAllNodes: false }
    const context = this.makeContext(root, source, produced, maps, flags)
    this.validateNodes(visited, context, produced)
    this.validateNodes(extra, context, produced)
    for (let i = 0; i < visited.length; i++) if (visited[i].diagnostics.length > 0) bearing.push(visited[i])
    for (let i = 0; i < extra.length; i++) if (extra[i].diagnostics.length > 0) bearing.push(extra[i])

    // ── 6. Assemble, in document order ──
    // Pre-order by position: an ancestor shares its start with its first
    // child and its end with its last, so depth breaks the tie. Zero-width
    // nodes never carry diagnostics, so no two siblings ever tie.
    const ordered = bearing.map(node => {
      const range = node.range
      return { node, start: range.start, end: range.end, depth: depthOf(node) }
    })
    ordered.sort((a, b) => a.start - b.start || b.end - a.end || a.depth - b.depth)
    const diagnostics = createDiagnosticCollection()
    const diagNodes: RedNode[] = new Array(ordered.length)
    const diagStarts: number[] = new Array(ordered.length)
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i]
      diagNodes[i] = entry.node
      diagStarts[i] = entry.start
      const own = entry.node.diagnostics
      for (let k = 0; k < own.length; k++) addDiagnostic(diagnostics, own[k])
    }
    this.validateResident(root, source, diagnostics)

    this._snapshot = {
      root,
      source,
      dialect: this.dialect,
      collection: diagnostics,
      diagNodes,
      diagStarts,
      candidates,
      maps,
      validatorsVersion: this._validatorsVersion,
      tokensVersion: this._tokensVersion,
      documentScoped: flags.sawAllNodes,
    }

    const duration = performance.now() - startTime
    return {
      diagnostics,
      duration,
      nodesAnalyzed: visited.length + extra.length,
      scope: 'window',
      window,
      get allNodes(): Map<string, RedNode> { return indexNodes(root) },
    }
  }

  /**
   * The context validators see. The maps are ready-made; `allNodes` is
   * built on demand and, being the one cross-document index a validator can
   * reach without declaring itself, its use is recorded (see
   * `Validator.scope`).
   */
  private makeContext(
    root: RedNode,
    source: SourceReader,
    diagnostics: DiagnosticCollection,
    maps: DocumentMaps,
    flags: { sawAllNodes: boolean },
  ): AnalyzerContext {
    let allNodesCache: Map<string, RedNode> | null = null
    return {
      get allNodes(): Map<string, RedNode> {
        flags.sawAllNodes = true
        if (allNodesCache === null) allNodesCache = indexNodes(root)
        return allNodesCache
      },
      get crossings(): ReadonlyMap<string, CrossedTags> { return maps.crossings },
      get openers(): ReadonlySet<RedNode> { return maps.openers },
      get crossedTags(): ReadonlyMap<RedNode, CrossedTags> { return maps.crossedByNode },
      get unknownTags(): ReadonlyMap<string, UnknownTag> { return maps.literal.paired },
      get orphanClosers(): ReadonlyMap<string, string> { return maps.literal.orphans },
      get collapsibleGradients(): ReadonlyMap<string, CollapsibleGradient> { return maps.gradients },
      get gradientsByNode(): ReadonlyMap<RedNode, CollapsibleGradient> { return maps.gradientsByNode },
      diagnostics,
      get source(): string {
        return typeof source === 'string' ? source : source.toString()
      },
      sourceReader: source,
    }
  }

  /** Run every applicable validator over `nodes`, in order. */
  private validateNodes(
    nodes: readonly RedNode[],
    context: AnalyzerContext,
    diagnostics: DiagnosticCollection,
  ): void {
    const builtins = this._builtins
    const rawAlways = this._always
    const byKind = this._byKind

    // Filter out built-in always-validators whose document-wide precondition
    // is empty for this pass (e.g. no unclosed tags, no crossed tags, no token
    // resolver). Any custom validator always stays in `activeAlways`.
    const activeAlways: Validator[] = []
    for (let i = 0; i < rawAlways.length; i++) {
      const v = rawAlways[i]
      if (builtins.has(v)) {
        if (v.code === 'unresolved-token' && !this._tokenResolver) continue
        if (v.code === 'unclosed-tag' && context.openers.size === 0) continue
        if (v.code === 'crossed-tags' && context.crossedTags.size === 0) continue
      }
      activeAlways.push(v)
    }
    const emptyTagOnly =
      activeAlways.length === 1 &&
      activeAlways[0].code === 'empty-tag' &&
      builtins.has(activeAlways[0])

    // When all `text` validators are built-ins (`unknown-tag`,
    // `orphan-closing-tag`, `nesting-too-deep`), every one of them requires
    // `[...]` delimiters — skip the map lookup and try/catch for plain prose.
    const textValidators = byKind.get('text')
    const fastSkipPlainText =
      textValidators !== undefined &&
      textValidators.every(
        v =>
          builtins.has(v) &&
          (v.code === 'unknown-tag' || v.code === 'orphan-closing-tag' || v.code === 'nesting-too-deep'),
      )

    // Pre-filter `collapsible-gradient` on `color` nodes when the document has
    // zero collapsible gradient runs.
    const rawColor = byKind.get('color')
    let activeColor = rawColor
    if (rawColor !== undefined && context.gradientsByNode.size === 0) {
      let filtered: Validator[] | null = null
      for (let i = 0; i < rawColor.length; i++) {
        const v = rawColor[i]
        if (v.code === 'collapsible-gradient' && builtins.has(v)) {
          if (filtered === null) filtered = rawColor.slice(0, i)
        } else if (filtered !== null) {
          filtered.push(v)
        }
      }
      if (filtered !== null) activeColor = filtered
    }

    for (let n = 0; n < nodes.length; n++) {
      const node = nodes[n]
      // Clear here rather than in a pass of its own, and only when there is
      // something to clear: a fresh `[]` per node meant an allocation for every
      // node in the document, and almost none of them carry diagnostics.
      if (node.diagnostics.length > 0) node.diagnostics = NO_DIAGNOSTICS

      const kind = node.kind

      if (emptyTagOnly) {
        if (
          node.green.childCount === 0 &&
          kind !== 'text' &&
          kind !== 'spacing' &&
          kind !== 'empty_line'
        ) {
          const validator = activeAlways[0]
          let verdict: Diagnostic | Diagnostic[] | null
          try {
            verdict = validator.validate(node, context)
          } catch (error) {
            console.warn(`[DocumentEngine] Validator ${validator.code} error:`, error)
            verdict = null
          }
          if (verdict) recordVerdict(node, verdict, diagnostics)
        }
      } else {
        for (let i = 0; i < activeAlways.length; i++) {
          const validator = activeAlways[i]
          let verdict: Diagnostic | Diagnostic[] | null
          try {
            verdict = validator.validate(node, context)
          } catch (error) {
            // Un validador que revienta no puede tumbar el análisis.
            console.warn(`[DocumentEngine] Validator ${validator.code} error:`, error)
            continue
          }
          // Falsy, not `!== null`: a validator may be plain JS and return nothing
          // at all, and an empty array is truthy either way.
          if (verdict) recordVerdict(node, verdict, diagnostics)
        }
      }

      if (kind === 'text' && fastSkipPlainText) {
        const t = node.green.text
        if (t.length < 3 || t.charCodeAt(0) !== 0x5b || t.charCodeAt(t.length - 1) !== 0x5d) {
          continue
        }
      }

      const specific = kind === 'color' ? activeColor : byKind.get(kind)
      if (specific !== undefined) {
        for (let i = 0; i < specific.length; i++) {
          const validator = specific[i]
          let verdict: Diagnostic | Diagnostic[] | null
          try {
            verdict = validator.validate(node, context)
          } catch (error) {
            console.warn(`[DocumentEngine] Validator ${validator.code} error:`, error)
            continue
          }
          if (verdict) recordVerdict(node, verdict, diagnostics)
        }
      }
    }
  }

  // ─── Built-in Validators ─────────────────────────────────

  private registerBuiltinValidators(): void {
    // Markup that looks right and is not (see `osuPitfalls.ts`). Reads
    // `this.dialect` when it validates, so a dialect set later still counts.
    for (const validator of osuPitfallValidators(this)) this.register(validator)

    // Unknown tag validator
    //
    // This rule could not fire. It waited on `custom`, the kind
    // `tagToNodeKind` returns for a tag it does not know — but `Parser` never
    // lets one through: it intercepts `custom` and emits the tag's text as a
    // literal leaf, on purpose, so `[Gateron]` in prose stays visible. No
    // `custom` node has ever reached the analyzer from a BBCode parse, so
    // `[bold]x[/bold]` rendered as visible garbage and the checker said
    // nothing. The translation and the panel's rule label had shipped for it
    // all along.
    //
    // It now reads the parser's decision back off the literal leaf, and fires
    // only on a tag that was CLOSED. See {@link UnknownTag} for why the
    // pairing is the entire rule.
    this.register({
      code: 'unknown-tag',
      severity: 'warning',
      kinds: ['text'],
      validate: (node, ctx) => {
        const text = node.text
        // Cheap enough to sit in front of the map: reaching `ctx.unknownTags`
        // walks the document, and a text leaf that is not bracketed end to end
        // can never be in it.
        if (
          text.length < 3 ||
          text.charCodeAt(0) !== 0x5b /* [ */ ||
          text.charCodeAt(text.length - 1) !== 0x5d /* ] */
        ) return null

        const unknown = ctx.unknownTags.get(node.id)
        if (unknown === undefined) return null
        // A tag this dialect knows is only literal for being nested too deep;
        // `nesting-too-deep` says so, and "unknown" would be wrong.
        if (tagToNodeKind(unknown.tag, this.dialect) !== 'custom') return null

        const suggestion = suggestTag(unknown.tag, getBBCodeTagNames(this.dialect))

        // The repair lives in the Fixes registry (`unknown-tag` provider), fed
        // by `data` below — not embedded here. Not automatic, and for the
        // opposite reason to every other fix: those are safe because they do
        // not change the render, and this one exists precisely to change it.
        // `[bold]x[/bold]` is literal text today and bold afterwards — which
        // is what the author wanted, but it is a guess at their intent, so it
        // is theirs to accept. No equivalenceKey: manual findings opt out of
        // Fix-All.
        return createDiagnostic(
          'unknown-tag',
          `Unknown BBCode tag: [${unknown.tag}] — it renders as literal text`,
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: node.range,
            data: {
              tag: unknown.tag,
              suggestion,
              openerName: { start: unknown.opener.start + 1, end: unknown.opener.start + 1 + unknown.tag.length },
              closerName: { start: unknown.closer.start + 2, end: unknown.closer.start + 2 + unknown.tag.length },
            },
            related: [{
              message: `Its closing [/${unknown.tag}]`,
              range: { start: unknown.closer.start, end: unknown.closer.end },
              nodeId: null,
            }],
          },
        )
      },
    })

    // Orphan closing tag validator
    //
    // A `[/tag]` with no opener anywhere. The parser keeps it as literal text
    // so no character of the source belongs to nothing — which means it is
    // PRINTED, and until now nothing said so: the checker reported a clean
    // document while the preview showed `[/notice][/centre]` as body text.
    // Found by opening the editor, not by any test or corpus sweep.
    //
    // osu! and Quasar genuinely disagree here — osu! discards the tag, Quasar
    // shows it — and `Tests/OsuNestingFidelity.test.ts` pins that: deleting
    // the orphans is what makes the visible text match the hand-verified
    // oracle. So the message has to name both behaviours, or the author cannot
    // tell whether the preview or their post is the one lying.
    //
    // In 53 real userpages these appear only in the deliberately broken ones:
    // 12 across the three NyuPenyu files, 0 everywhere else.
    this.register({
      code: 'orphan-closing-tag',
      severity: 'warning',
      kinds: ['text'],
      validate: (node, ctx) => {
        const text = node.text
        // Same cheap gate as `unknown-tag`, plus the slash: a closing tag is
        // the only thing this can be.
        if (
          text.length < 4 ||
          text.charCodeAt(0) !== 0x5b /* [ */ ||
          text.charCodeAt(1) !== 0x2f /* / */ ||
          text.charCodeAt(text.length - 1) !== 0x5d /* ] */
        ) return null

        const tag = ctx.orphanClosers.get(node.id)
        if (tag === undefined) return null

        return createDiagnostic(
          'orphan-closing-tag',
          `[/${tag}] closes nothing — osu! drops it, the preview shows it as text`,
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: node.range,
            // Manual, like the other repairs that alter what is displayed.
            // Deleting it is what osu! already does, so the published post
            // does not move — but this preview does. The `orphan-closing-tag`
            // provider deletes exactly this range; no equivalenceKey, so it
            // stays out of Fix-All.
            data: {
              tag,
              range: { start: node.range.start, end: node.range.end },
            },
          },
        )
      },
    })

    // Deprecated tag validator
    this.register({
      code: 'deprecated-tag',
      severity: 'info',
      // Same set the validator's own first line tests, hoisted into dispatch.
      kinds: [...DEPRECATED_KINDS],
      validate: (node, ctx) => {
        // Looked up `deprecated[node.text]` before, which could never match:
        // `node.text` holds the tag's *attributes*, not its name. And the name
        // is not on the node either — `[strike]` and `[s]` both parse to kind
        // `strikethrough`, so the spelling the author used only survives in the
        // source. The node's range points at the opening bracket, so read it
        // back from there.
        if (!DEPRECATED_KINDS.has(node.kind)) return null

        const src = ctx.sourceReader ?? ctx.source
        const spelling = openingTagName(node, src)
        if (!spelling) return null

        const found = DEPRECATED_TAGS[spelling]
        if (!found || found.kind !== node.kind) return null

        // Renaming is two edits, not one: opening and closing. Both ranges
        // travel in `data` so the registry provider applies them as one atomic
        // fix — half a rename leaves an orphan `[/strike]` in the document.
        const openRange = { start: node.range.start + 1, end: node.range.start + 1 + spelling.length }
        const closeRange = closingTagNameRange(node, src, spelling)
        // Renaming re-pairs closers when the new name's closer is already
        // in the body (`[strike]a[/s]b[/strike]`: `[s]` would close at
        // `[/s]`) or when there is no closer of its own to rename (`[strike]x`
        // becomes `[s]x`, and an unclosed-tag fix in the same batch writes
        // `[/strike]`, an orphan). Still offered, never batched.
        const body = src.slice(node.range.start, closeRange ? closeRange.start : node.range.end).toLowerCase()
        const repairs = closeRange !== null && !body.includes(`[/${found.replacement.toLowerCase()}]`)

        return createDiagnostic(
          'deprecated-tag',
          found.message,
          'info',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: openingTagRange(node, src),
            tags: ['deprecated'],
            data: {
              spelling,
              replacement: found.replacement,
              openRange,
              closeRange,
            },
            ...(repairs ? { equivalenceKey: 'deprecated-tag' } : {}),
          },
        )
      },
    })

    // Empty tag validator
    //
    // Excludes structural kinds that are intentionally contentless
    // (empty_line, spacing), and the kinds that cannot hold content at all —
    // see CONTENTLESS_BY_NATURE. Note that only the bare `[hr]` / `[separator]`
    // reached here anyway: with an attribute, `[separator=stars]` carries
    // `=stars` as its text and failed the `text === ''` test by accident.
    this.register({
      code: 'empty-tag',
      severity: 'hint',
      // The automatic verdict reads what sits next to the tag on its line
      // (`edgeIsLineBreak`): its siblings, or past an inline parent the
      // parent's. So an edit next to `node` can flip the verdict of its
      // siblings and of the empty tags at their edge facing it.
      neighbours: (node) => {
        const out: RedNode[] = []
        for (let n = node.previousSibling; n; n = isBlockKind(n.kind as NodeKind) ? null : (n.childAt(n.childCount - 1) ?? null)) out.push(n)
        for (let n = node.nextSibling; n; n = isBlockKind(n.kind as NodeKind) ? null : (n.childAt(0) ?? null)) out.push(n)
        return out
      },
      validate: (node, ctx) => {
        // Cheap gate first. This validator runs on every node, and the
        // valued-but-empty test reads two lazy range getters and a Set — it
        // used to do all of that for nodes with children, whose answer was
        // already no.
        if (node.childCount !== 0) return null
        const kind = node.kind
        if (
          kind === 'text' ||
          kind === 'empty_line' ||
          kind === 'spacing' ||
          CONTENTLESS_BY_NATURE.has(kind)
        ) return null

        // A value is not content: `[size=90][/size]` carries `=90` as its
        // text and slipped past the `text === ''` test, although it paints
        // nothing. For the formatting kinds, an empty inner span is empty.
        const valuedButEmpty =
          ATTR_ONLY_EMPTY_KINDS.has(kind) &&
          node.innerStart > node.range.start &&
          node.innerEnd === node.innerStart
        if (node.text === '' || valuedButEmpty) {
          return createDiagnostic(
            'empty-tag',
            `Empty tag: ${node.kind}`,
            'hint',
            {
              nodeId: node.id,
              nodeKind: node.kind,
              range: node.range,
              tags: ['unnecessary'],
              // The provider deletes this range. Automatic (Fix-All) only for
              // kinds that paint nothing when empty: an empty `[box]` still
              // shows its header, an empty `[*]` its bullet, an empty
              // `[centre]` a line break — deleting those changes the page.
              data: { range: { start: node.range.start, end: node.range.end } },
              ...(emptyTagDeletesInvisibly(node, ctx) ? { equivalenceKey: 'empty-tag' } : {}),
            },
          )
        }
        return null
      },
    })

    // Unclosed tag validator
    //
    // The one BBCode mistake people actually make. The legacy parser closes
    // these silently by design — the preview still looks plausible — so without
    // a diagnostic there is nothing anywhere telling the author a tag is
    // missing.
    this.register({
      code: 'unclosed-tag',
      severity: 'warning',
      validate: (node, ctx) => {
        // The full walk already found every unclosed opener; asking the source
        // again per node was the same scan a second and third time.
        if (!ctx.openers.has(node)) return null
        // Its closing tag is not missing, it is misplaced. Reported — with a
        // different repair — by `crossed-tags` below.
        if (ctx.crossedTags.has(node)) return null

        const src = ctx.sourceReader ?? ctx.source
        const name = openingTagName(node, src)

        // The parser ALREADY closed the tag at `range.end`; the repair only
        // writes into the source the decision the tree already took. That is
        // why it is safe: it changes no render, it removes the divergence
        // between what the author wrote and what is shown.
        //
        // Except while an unclosed raw block (`[code]`, `[c]`) ends at the
        // same place: anything inserted there lands INSIDE it, as literal
        // code text. No position then, so no fix; once the raw block's own
        // closer is in, the next analysis offers this one after it.
        const blocked = unclosedRawEndsWith(node, src)
        // An alignment or notice block shut by an enclosing closer, with a
        // newline right before that closer: osu! swallows that newline for
        // the closer that is there, and `[/centre]` written in front of it
        // swallows differently — the page changes (36 of 624 measured
        // shapes, and `docs/ai/NyuPenyu.sane.bbcode`). Offered, not batched.
        const end = node.range.end
        const neutral = !(CROSSABLE_DIV_KINDS.has(node.kind) && end < src.length && src.charCodeAt(end - 1) === 10)
        return createDiagnostic(
          'unclosed-tag',
          `Missing [/${name}] — the tag was closed automatically`,
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            // The opener, not the element: an unclosed tag's element runs to
            // wherever the parser shut it — 27 915 characters on the corpus —
            // and an underline that long says nothing about where to look.
            // Where it was shut is the related span.
            range: openingTagRange(node, src),
            related: [{
              message: `Closed automatically here`,
              range: { start: node.range.end, end: node.range.end },
              nodeId: null,
            }],
            data: blocked ? { name } : { name, position: node.range.end },
            ...(neutral ? { equivalenceKey: 'unclosed-tag' } : {}),
          },
        )
      },
    })

    // Nesting limit validator
    //
    // Past `MAX_NESTING_DEPTH` the parser keeps openers, and the closers that
    // answer them, as literal text (see `Parser.ts`). Nothing else would tell
    // the author why `[b]` suddenly shows on the page.
    this.register({
      code: 'nesting-too-deep',
      severity: 'warning',
      kinds: ['text'],
      validate: (node, ctx) => {
        const text = node.text
        if (text.length < 3 || text.charCodeAt(0) !== 0x5b /* [ */ || text.charCodeAt(1) === 0x2f /* / */) return null
        if (text.charCodeAt(text.length - 1) !== 0x5d /* ] */) return null
        OPENING_TAG_RE.lastIndex = 0
        const name = OPENING_TAG_RE.exec(text)?.[1]?.toLowerCase()
        if (!name || tagToNodeKind(name, this.dialect) === 'custom') return null
        let frames = 0
        const occurrence = diagnosticOccurrence(node, ctx)
        if (occurrence) {
          for (const { entry } of residentAncestors(occurrence.rows.read, occurrence.row)) if (entry.leading > 0) frames++
        } else {
          for (let a = node.parent; a !== null; a = a.parent) if (a.green.leadingWidth > 0) frames++
        }
        if (frames < MAX_NESTING_DEPTH) return null
        return createDiagnostic(
          'nesting-too-deep',
          `Tags nest more than ${MAX_NESTING_DEPTH} deep here: [${name}] and its closer show as text`,
          'warning',
          { nodeId: node.id, nodeKind: node.kind, range: node.range },
        )
      },
    })

    // Crossed tags validator
    //
    // `[centre][notice]x[/centre][/notice]` — the closers are all there, just
    // in the wrong order. The parser resolves it the way osu! does and moves
    // on, so without this the author is told two tags are *missing* while
    // their `[/tag]`s sit in plain sight further down the document.
    this.register({
      code: 'crossed-tags',
      severity: 'warning',
      validate: (node, ctx) => {
        // Only an auto-closed tag can be in the pairing, so the map itself is
        // the gate. This used to re-derive "is it unclosed?" from the source
        // before the lookup.
        const crossing = ctx.crossedTags.get(node)
        if (crossing === undefined) return null

        // Deliberately NOT automatic: moving the closer is correct BBCode but
        // not render-neutral. The whitespace around the stranded `[/tag]` stays
        // put, so a newline that sat outside the container lands inside it —
        // measured as one extra `bb-empty-line` on
        // `[centre][notice]hola\n[/centre]\n[/notice]`. Every automatic fix is
        // safe precisely because it only writes down a decision the parser had
        // already taken; this one changes what the reader sees, so it is the
        // author's call. The provider moves the closer from `closerRange` to
        // `at`; with no equivalenceKey it stays out of Fix-All.
        return createDiagnostic(
          'crossed-tags',
          `[/${crossing.tag}] is out of order — the tag was closed earlier and this closing tag is ignored`,
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: openingTagRange(node, ctx.sourceReader ?? ctx.source),
            data: {
              tag: crossing.tag,
              at: crossing.at,
              closerRange: { start: crossing.closer.start, end: crossing.closer.end },
            },
            related: [{
              message: `The ignored [/${crossing.tag}]`,
              range: { start: crossing.closer.start, end: crossing.closer.end },
              nodeId: null,
            }],
          },
        )
      },
    })

    // Potentially nested structure validator
    this.register({
      code: 'nested-structure',
      kinds: ['code'],
      severity: 'warning',
      validate: (node, ctx) => {
        if (node.kind !== 'code') return null

        // Instead of underlining the entire [code] block, we find the exact
        // positions of the tags inside the text and yield a diagnostic for each.
        const diagnostics: Diagnostic[] = []
        const regex = /\[\/?[a-zA-Z0-9_*-]+(?:=[^\]]*)?\]/g

        const inspect = (text: string, offset: number): void => {
          let match: RegExpExecArray | null
          while ((match = regex.exec(text)) !== null) {
            const start = offset + match.index
            const end = start + match[0].length

            diagnostics.push(createDiagnostic(
              'nested-tags-in-code',
              'BBCode tags inside [code] blocks are not rendered by osu!',
              'warning',
              { nodeId: node.id, nodeKind: node.kind, range: { start, end } },
            ))
          }
        }
        const occurrence = diagnosticOccurrence(node, ctx)
        if (occurrence) {
          const { row, rows: { navigation, read } } = occurrence
          for (let child = navigation.first(row); child !== null; child = navigation.next(child)) {
            const entry = read(child)!
            if (entry.kind === 'text') inspect(navigation.text(child), entry.start)
          }
        } else {
          for (const child of node.children) if (child.kind === 'text') inspect(child.text, child.range.start)
        }

        return diagnostics.length > 0 ? diagnostics : null
      },
    })

    // ── Link destination validators ──────────────────────────
    //
    // Split into two codes on purpose. A missing scheme (`www.osu.ppy.sh`) is a
    // typo with one obvious repair, so it is a warning that fixes itself. A
    // *disallowed* scheme (`javascript:`) is either a mistake of a completely
    // different kind or an attack on whoever reads the post, and there is no
    // safe automatic rewrite for it — the author has to decide what they meant.
    this.register({
      code: 'invalid-url-protocol',
      severity: 'error',
      kinds: ['url'],
      validate: (node, ctx) => {
        const href = String(node.metadata?.href ?? '').trim()
        if (!href) return null

        const src = ctx.sourceReader ?? ctx.source
        const scheme = href.match(URL_SCHEME_RE)?.[1]?.toLowerCase()
        const range = hrefRange(node, src, href)

        if (scheme === undefined) {
          // No scheme at all. osu! resolves these against its own domain, so
          // `www.google.com` silently becomes an osu!web 404 — the link looks
          // right in the editor and is broken everywhere else.
          return createDiagnostic(
            'missing-url-protocol',
            `Link "${href}" has no protocol — it will resolve against osu!'s own domain`,
            'warning',
            {
              nodeId: node.id,
              nodeKind: node.kind,
              range,
              // Safe to batch: the provider only ever adds a scheme in front
              // of a destination that has none, so it cannot collide with
              // another finding's range and cannot change how the link renders.
              // When the address is the label (`[url]www.x[/url]`), prefixing
              // it would change the visible text: the scheme goes into an
              // attribute instead, `[url=https://www.x]www.x[/url]`.
              data: missingProtocolEdit(node, src, range, href),
              equivalenceKey: 'missing-url-protocol',
            },
          )
        }

        if (ALLOWED_URL_SCHEMES.has(scheme)) return null

        return createDiagnostic(
          'invalid-url-protocol',
          `Link protocol "${scheme}" is not allowed — use http://, https:// or mailto:`,
          'error',
          { nodeId: node.id, nodeKind: node.kind, range },
        )
      },
    })

    // Empty link validator
    //
    // Not reachable by `empty-tag`: `[url=https://x][/url]` carries `=https://x`
    // as its text, so it fails that rule's `text === ''` test and slips through.
    // The result renders as an anchor with nothing between its tags — invisible
    // and unclickable — which is exactly the kind of breakage a checker exists
    // to catch.
    this.register({
      code: 'empty-link',
      severity: 'warning',
      kinds: ['url'],
      validate: (node, ctx) => {
        if (node.childCount > 0) return null
        const href = String(node.metadata?.href ?? '').trim()
        if (!href) return null

        // `[url]https://x[/url]` parses its destination into a text child, so
        // the `children.length` test above has already isolated the attribute
        // form. What is left to find is where the label would go: immediately
        // before the closing tag.
        const src = ctx.sourceReader ?? ctx.source
        const name = openingTagName(node, src)
        const closingName = name ? closingTagNameRange(node, src, name) : null
        if (!closingName) return null
        const closing = closingName.start - 2

        return createDiagnostic(
          'empty-link',
          'Link has no visible text — it renders as an empty anchor',
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: node.range,
            // Manual: the provider inserts text on screen that was not there
            // before. The author may well want a different label, and Fix-All
            // must not write copy on their behalf — hence no equivalenceKey.
            data: { href, position: closing },
          },
        )
      },
    })

    // Quote depth validator
    //
    // Ranged, unlike the Linter rule it replaces: a finding with `range: null`
    // cannot be jumped to, and a nesting problem you cannot navigate to is
    // barely a finding at all.
    this.register({
      code: 'max-quote-depth',
      severity: 'warning',
      kinds: ['quote'],
      validate: (node, ctx) => {
        const depth = quoteAncestorCount(node, ctx)
        if (depth < MAX_QUOTE_DEPTH) return null

        return createDiagnostic(
          'max-quote-depth',
          `Quotes are nested ${depth + 1} levels deep — osu! renders past ${MAX_QUOTE_DEPTH} as an unreadable stack`,
          'warning',
          { nodeId: node.id, nodeKind: node.kind, range: openingTagRange(node, ctx.sourceReader ?? ctx.source) },
        )
      },
    })

    // Redundant self-nesting validator
    //
    // Replaces the Linter's `no-nested-bold`, generalised to every inline kind
    // whose effect is idempotent. `[color]` inside `[color]` is deliberately
    // NOT reported: there the inner one wins, so the nesting means something.
    this.register({
      code: 'redundant-nesting',
      severity: 'hint',
      kinds: [...SELF_NESTING_REDUNDANT],
      validate: (node, ctx) => {
        if (node.parent?.kind !== node.kind) return null

        const src = ctx.sourceReader ?? ctx.source
        const name = openingTagName(node, src)
        // Both ends or nothing: the provider unwraps only when it has the two
        // ranges, so half an unwrap can never leave an orphan closing tag.
        let openRange: { start: number; end: number } | null = null
        let closeRange: { start: number; end: number } | null = null
        if (name) {
          const openEnd = src.indexOf(']', node.range.start)
          if (openEnd > 0 && openEnd < node.range.end) {
            openRange = { start: node.range.start, end: openEnd + 1 }
          }
          const closing = closingTagNameRange(node, src, name)
          if (closing) {
            closeRange = { start: closing.start - 2, end: node.range.end }
          }
        }

        return createDiagnostic(
          'redundant-nesting',
          `[${name ?? node.kind}] inside another [${name ?? node.kind}] has no additional effect`,
          'hint',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: node.range,
            tags: ['redundant'],
            // Manual even though the visual result is identical: unwrapping
            // changes the emitted HTML, and the one promise "Fix all" makes is
            // that it never changes the document's output. Offered per-finding
            // so the author can still take it — hence no equivalenceKey.
            data: { name, openRange, closeRange },
          },
        )
      },
    })

    // ── Collapsible gradient sequence ───────────────────────────
    this.register({
      code: 'collapsible-gradient',
      severity: 'info',
      kinds: ['color'],
      validate: (node, ctx) => {
        // Most documents have no collapsible run at all; skip the per-colour
        // lookup when the pass collected none.
        if (ctx.gradientsByNode.size === 0) return null
        const item = ctx.gradientsByNode.get(node)
        if (!item) return null

        return createDiagnostic(
          'collapsible-gradient',
          `Sequence of ${item.colorCount} colors can be collapsed into [gradient]`,
          'info',
          {
            nodeId: node.id,
            nodeKind: 'color',
            range: item.range,
            tags: ['unnecessary'],
            // Manual: collapsing rewrites the author's markup into a form
            // they may not want. The provider replaces this range with the
            // precomputed gradient spelling — no equivalenceKey.
            data: {
              range: { start: item.range.start, end: item.range.end },
              replacementText: item.replacementText,
            },
          },
        )
      },
    })

    // ── Unresolved design token validator ────────────────────────
    this.register({
      code: 'unresolved-token',
      severity: 'warning',
      validate: (node) => {
        if (!this._tokenResolver) return null

        const tokenRefs = findTokenReferences(node)
        if (tokenRefs.length === 0) return null

        const diagnostics: Diagnostic[] = []
        for (const tokenRef of tokenRefs) {
          const name = tokenRef.startsWith('$') ? tokenRef.slice(1) : tokenRef
          const resolved = this._tokenResolver(name) ?? this._tokenResolver(tokenRef)
          if (resolved === undefined) {
            diagnostics.push(
              createDiagnostic(
                'unresolved-token',
                `Design token "${tokenRef}" is not defined in project tokens`,
                'warning',
                {
                  nodeId: node.id,
                  nodeKind: node.kind,
                  range: node.range,
                },
              ),
            )
          }
        }

        return diagnostics.length > 0 ? diagnostics : null
      },
    })

    // ── '#' written before a design token ───────────────────────
    // `[color=#$accent]` reads like a hex colour that uses a token, but a
    // reference is only recognised when the value STARTS with `$`: with the
    // `#` in front it is an invalid colour, and the text renders uncoloured
    // with no other warning (`unresolved-token` never sees it). Manual fix:
    // dropping the `#` changes the render, which is the point.
    this.register({
      code: 'hash-before-token',
      severity: 'warning',
      kinds: ['color'],
      validate: (node, ctx) => {
        if (!node.text.includes('#$')) return null
        const src = ctx.sourceReader ?? ctx.source
        const openEnd = node.innerStart > node.range.start ? node.innerStart : node.range.end
        if (node.range.start < 0 || openEnd > src.length) return null
        const openTag = src.slice(node.range.start, openEnd)
        const match = /=\s*(#)\$([a-zA-Z0-9_.-]+)/.exec(openTag)
        if (!match) return null
        const hashAt = node.range.start + match.index + match[0].indexOf('#')
        const name = match[2]
        const range = { start: hashAt, end: hashAt + 1 }
        return createDiagnostic(
          'hash-before-token',
          `"#$${name}" is not a design token reference: remove the "#" to use $${name}`,
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: { start: hashAt, end: hashAt + 2 + name.length },
            data: { range, name },
          },
        )
      },
    })

    // ── Box missing '=' validator ────────────────────────────────
    // In osu!, [box] without '=' is not parsed as a collapsible box.
    // Miliastry can preview it as a default-titled box, but osu! forum compatibility
    // requires [box=] (or [box=Title]).
    this.register({
      code: 'box-missing-equals',
      severity: 'warning',
      kinds: ['box'],
      validate: (node, ctx) => {
        if (node.text.startsWith('=')) return null
        const src = ctx.sourceReader ?? ctx.source
        const openEnd = node.innerStart > node.range.start ? node.innerStart : node.range.start + 5
        if (node.range.start < 0 || openEnd > src.length) return null
        const openTag = src.slice(node.range.start, openEnd)
        if (openTag.includes('=')) return null

        // The provider replaces the opening tag with `[box=]`.
        const data = { range: { start: node.range.start, end: openEnd } }

        return createDiagnostic(
          'box-missing-equals',
          "[box] without '=' can be previewed in Miliastry, but osu! requires [box=] to parse it correctly",
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: { start: node.range.start, end: openEnd },
            data,
            equivalenceKey: 'box-missing-equals',
          },
        )
      },
    })

    // ── osu!-unsupported same-name nesting ──────────────────────
    //
    // The export (`BBCodeExporter`, target 'osu') silently fixes same-name
    // nesting it CAN fix: dropping a redundant inner tag, or splitting the
    // outer one around a differently-valued inner `[color]`/`[size]`. This
    // validator covers only what is left after that — nesting export cannot
    // touch without changing what the reader sees — so it must never fire for
    // a case the export already repairs (see `Edits/Rules/flattenOsuNesting.ts`
    // and its `FLATTEN_OSU_NESTING_KINDS`/size-compounding logic, which this
    // branch mirrors for `font_size`).
    this.register({
      code: 'osu-unsupported-nesting',
      severity: 'warning',
      kinds: [...OSU_UNSUPPORTED_NESTING_KINDS, 'font_size'],
      validate: (node, ctx) => {
        const ancestor = sameKindAncestor(node, ctx)
        if (!ancestor) return null

        if (node.kind === 'font_size') {
          const innerRaw = nodeAttrValue(node)
          const outerRaw = ancestor.size
          const inner = Number(innerRaw)
          const outer = Number(outerRaw)
          if (!Number.isFinite(inner) || !Number.isFinite(outer)) return null
          if (inner === 100) return null // no-op wrapper — export drops it
          const compound = (outer * inner) / 100
          const max = maxFontSizeFor('osu') ?? 200
          const expressible = Number.isInteger(compound) && compound >= 1 && compound <= max
          if (expressible) return null // export silently splits it
        }

        const src = ctx.sourceReader ?? ctx.source
        const name = openingTagName(node, src)
        return createDiagnostic(
          'osu-unsupported-nesting',
          `[${name ?? node.kind}] inside another [${name ?? node.kind}] cannot be published to osu! — the inner tag would be swallowed as text`,
          'warning',
          {
            nodeId: node.id,
            nodeKind: node.kind,
            range: openingTagRange(node, src),
          },
        )
      },
    })
  }

  /**
   * Create a validator for a specific tag/kind.
   * Convenience method for plugin authors.
   */
  createValidator(
    code: string,
    severity: DiagnosticSeverity,
    predicate: (node: RedNode, ctx: AnalyzerContext) => string | null,
  ): Validator {
    return {
      code,
      severity,
      validate: (node, ctx) => {
        const message = predicate(node, ctx)
        if (message) {
          return createDiagnostic(code, message, severity, {
            nodeId: node.id,
            nodeKind: node.kind,
          })
        }
        return null
      },
    }
  }
}

