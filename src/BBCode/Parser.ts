/**
 * DocumentEngine — BBCode Parser
 *
 * Builds a GreenNode (immutable syntax tree) from BBCode tokens.
 *
 * This is the core parsing logic that replaces the old BBCode parser.
 * Unlike the old parser, this produces GreenNode directly — no BBBlock[]
 * intermediate step. The flow is:
 *
 *   BBCode text
 *     ↓ createBBCodeScanner() [BBCodeLexer] — or scanBBCode(), collected
 *   BBCodeToken, one at a time
 *     ↓ parseTokensToGreen() [this]
 *   GreenNode
 *     ↓ greenToRedNode()
 *   RedNode
 *
 * Key differences from the old parser:
 * - Newlines are explicit tokens (not mixed into text) → precise empty_line detection
 * - All syntactically valid tags are parsed (not just BLOCK_TAGS)
 * - Produces GreenNode directly (no BBBlock[] intermediate)
 * - No newline stripping between block-level tags
 * - Consecutive newlines (2+) = empty_line node (paragraph break)
 * - Single newlines between inline content = ignored (CSS handles spacing)
 */

import {
  GreenNode,
  GREEN_FLAG_HAS_DOLLAR,
  GREEN_FLAG_NON_CANONICAL_EXPORT,
  greenNodeOwned,
  greenLeaf,
} from '../Syntax/GreenNode'
import type { SourceReader } from '../Source/EditedText'
import type { NodeKind } from '../Types/core'
import { GreenNodePool } from '../Syntax/GreenNodePool'
import { tagToNodeKind, type BBCodeDialect } from './BBCodeToGreenNode'
import type { BBCodeToken, BBCodeTokenCursor, BBCodeOpenToken, BBCodeCloseToken } from '../Lexer/BBCodeLexer'
import { createBBCodeScanner, isRawBBCodeToken } from '../Lexer/BBCodeLexer'
import { FRAME_CHECKPOINT_DISTANCE, rememberFrame, rememberNeutralTag, type FrameCheckpoint, type FrameResume } from './FrameCheckpoints'
import { isBlockKind } from './BBCodeToGreenNode'
import { applyOsuPairing, type OsuListCarrier, type OsuTitleEvent } from '../Osu/osuPairing'

const EMPTY_OVERFLOW: readonly (readonly [tag: string, count: number])[] = Object.freeze([])

function exactTagAt(source: SourceReader, at: number, tag: string): boolean {
  const len = tag.length
  if (len === 1) return source.charCodeAt(at) === tag.charCodeAt(0)
  if (len === 3) {
    return (
      source.charCodeAt(at) === tag.charCodeAt(0) &&
      source.charCodeAt(at + 1) === tag.charCodeAt(1) &&
      source.charCodeAt(at + 2) === tag.charCodeAt(2)
    )
  }
  for (let i = 0; i < len; i++) {
    if (source.charCodeAt(at + i) !== tag.charCodeAt(i)) return false
  }
  return true
}

function isHexDigitCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

/**
 * Compute O(1) export-passthrough syntax flags for a closed BBCode tag frame.
 * Sets `GREEN_FLAG_NON_CANONICAL_EXPORT` whenever `BBCodeExporter` could emit
 * even a single byte different from `source.slice(openStart, closeEnd)`.
 */
function frameExportFlags(
  kind: string,
  tag: string,
  attrs: string,
  leadingWidth: number,
  trailingWidth: number,
  openStart: number,
  closeStart: number,
  source: SourceReader,
): number {
  const flags = attrs.length > 0 && attrs.indexOf('$') !== -1 ? GREEN_FLAG_HAS_DOLLAR : 0
  if (trailingWidth <= 0 || openStart < 0 || closeStart < 0) {
    return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
  }

  let canon: string | null = null
  let allowAttr = false
  switch (kind) {
    case 'bold': canon = 'b'; break
    case 'italic': canon = 'i'; break
    case 'underline': canon = 'u'; break
    case 'strikethrough': canon = 's'; break
    case 'center': canon = 'centre'; break
    case 'left': canon = 'left'; break
    case 'right': canon = 'right'; break
    case 'quote': canon = 'quote'; break
    case 'notice': canon = 'notice'; break
    case 'spoiler': canon = 'spoiler'; break
    case 'heading': canon = 'heading'; break
    case 'code': canon = 'code'; break
    case 'inline_code': canon = 'c'; break
    case 'list': canon = 'list'; break
    case 'box': canon = 'box'; allowAttr = true; break
    case 'color': canon = 'color'; allowAttr = true; break
    case 'url': canon = 'url'; allowAttr = true; break
    case 'font_size': canon = 'size'; allowAttr = true; break
    default:
      return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
  }

  if (
    tag !== canon ||
    trailingWidth !== canon.length + 3 ||
    source.charCodeAt(openStart) !== 91 ||
    !exactTagAt(source, openStart + 1, canon) ||
    source.charCodeAt(closeStart) !== 91 ||
    source.charCodeAt(closeStart + 1) !== 47 ||
    !exactTagAt(source, closeStart + 2, canon) ||
    source.charCodeAt(closeStart + 2 + canon.length) !== 93
  ) {
    return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
  }

  if (!allowAttr) {
    if (attrs.length !== 0 || leadingWidth !== canon.length + 2) {
      return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
    }
    return flags
  }

  if (kind === 'box') {
    if (attrs.length === 0) {
      return leadingWidth === 5 ? flags : flags | GREEN_FLAG_NON_CANONICAL_EXPORT
    }
    if (
      attrs.length <= 1 ||
      attrs.charCodeAt(0) !== 61 ||
      leadingWidth !== 5 + attrs.length ||
      attrs.charCodeAt(1) === 34 ||
      attrs.charCodeAt(1) === 39 ||
      attrs.indexOf(':') !== -1 ||
      attrs.indexOf('[') !== -1
    ) {
      return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
    }
    return flags
  }

  if (kind === 'color') {
    if (
      attrs.length !== 8 ||
      leadingWidth !== 15 ||
      attrs.charCodeAt(0) !== 61 ||
      attrs.charCodeAt(1) !== 35 ||
      !isHexDigitCode(attrs.charCodeAt(2)) ||
      !isHexDigitCode(attrs.charCodeAt(3)) ||
      !isHexDigitCode(attrs.charCodeAt(4)) ||
      !isHexDigitCode(attrs.charCodeAt(5)) ||
      !isHexDigitCode(attrs.charCodeAt(6)) ||
      !isHexDigitCode(attrs.charCodeAt(7))
    ) {
      return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
    }
    return flags
  }

  if (kind === 'url') {
    if (
      attrs.length <= 1 ||
      attrs.charCodeAt(0) !== 61 ||
      leadingWidth !== 5 + attrs.length ||
      attrs.charCodeAt(1) === 34 ||
      attrs.charCodeAt(1) === 39 ||
      attrs.charCodeAt(1) === 32 ||
      attrs.charCodeAt(attrs.length - 1) === 32
    ) {
      return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
    }
    return flags
  }

  // font_size: canonical only within osu! safe clamp range [50, 150]
  if (attrs.length < 3 || attrs.length > 4 || attrs.charCodeAt(0) !== 61 || leadingWidth !== 6 + attrs.length) {
    return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
  }
  let val = 0
  for (let i = 1; i < attrs.length; i++) {
    const c = attrs.charCodeAt(i)
    if (c < 48 || c > 57) return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
    val = val * 10 + (c - 48)
  }
  if (val < 50 || val > 150) return flags | GREEN_FLAG_NON_CANONICAL_EXPORT
  return flags
}

// ─── Main entry point ──────────────────────────────────────────

/**
 * Parse BBCode tokens into a GreenNode tree.
 *
 * @param input   A scanner from createBBCodeScanner(), or the array scanBBCode() collects
 * @param source  Original source text (used for fallback error text)
 * @returns       A GreenNode tree with 'document' as root
 */
export interface ParseOptions {
  strictMode?: boolean;
  /** BBCode dialect to parse against ('osu' | 'miliastry' | 'lyne'). Default: 'miliastry'. */
  dialect?: BBCodeDialect;
  /** Optional interner for structural sharing. If provided, identical subtrees
   *  share the same GreenNode reference in memory. */
  interner?: GreenNodePool;
  /**
   * Group top-level inline nodes into `paragraph` nodes. Default `true`.
   *
   * Paragraph grouping happens at the ROOT ONLY — inside `[centre]` or `[box]`
   * the children stay flat. So when the incremental parser re-parses the inner
   * span of such a container in isolation, that span's content is not root
   * content and must not be grouped, or the re-parsed subtree would gain
   * paragraphs the full parse never produces.
   */
  normalizeParagraphs?: boolean;
  /**
   * Plugin-registered tags: tag name → the kind their nodes get.
   *
   * The built-in table deliberately turns unknown tags into literal text
   * (`[Gateron]` in prose must stay visible), which also meant a plugin's tag
   * could render and export but never PARSE. This is the missing link: a tag
   * present here parses as a normal paired container. `BBCodeDocumentModel`
   * fills it from the `TagRegistry`'s non-builtin entries; everything not
   * registered still falls to literal text exactly as before.
   */
  extraTags?: ReadonlyMap<string, NodeKind>;
  /**
   * Which tag-pairing rule decides `open`/`close` tokens before the tree is
   * built. `'quasar'` (default) is today's structural rule, unchanged.
   * `'osu'` runs `applyOsuPairing` first: any token osu!'s own
   * `BBCodeForDB::generate()` would not have sealed is demoted to plain text
   * at the SAME source offsets, and the rest of this function — auto-close,
   * `discarded_tag`, strict-mode errors, paragraph grouping — proceeds
   * exactly as it does today on whatever survives. See `Osu/osuPairing.ts`.
   * Full-parse only: the incremental parser does not pass this through.
   */
  pairing?: 'quasar' | 'osu';
  /**
   * How many tags are already open around the text being parsed — non-zero
   * only when the incremental parser re-parses the inside of a container.
   * The nesting limit counts from the document, not from the window.
   */
  depth?: number;
  /**
   * Pre-computed output of `applyOsuPairing` when the caller already ran it
   * (e.g. `OsuPreviewTree` diffing paired tokens to re-parse only the changed
   * top-level block slice while preserving full `'osu'` tree semantics).
   */
  osuPrePaired?: {
    titleEvents?: Map<number, OsuTitleEvent[]>;
    listCarriers?: Map<number, OsuListCarrier>;
    listHeadItems?: Map<number, OsuListCarrier>;
  };
  /** Optional initial `autoClosed` tag set when re-parsing a middle block slice. */
  initialAutoClosed?: readonly string[];
  /** Record parser state between complete children, including inside containers. */
  frameCheckpoints?: boolean;
  /** Resume a slice inside existing frames and verify its outgoing state. */
  frameResume?: FrameResume;
  /** Optional sink populated with end-of-parse stack/auto-close state. */
  parseStateOut?: {
    stackDepthAtEnd: number;
    endAutoClosed: readonly string[] | null;
    /** Byte end offset → non-empty `autoClosed` snapshot at `stack.length === 0`. */
    autoClosedAtRootEnd?: Map<number, readonly string[]>;
    /** Flat `[startByte, endByte, ...]` spans where `autoClosed.size > 0` (enables O(1) sub-block safety check). */
    autoClosedActiveSpans?: number[];
    /** Restartable hard line breaks outside every parser frame. UTF-16 offsets. */
    rootCheckpoints?: RootParseCheckpoint[];
  };
}

export interface RootParseCheckpoint {
  offset: number
  autoClosed: readonly string[] | null
}

/**
 * The deepest tags nest. An opener past it stays literal text, and so does
 * the closer that answers it.
 *
 * Everything that walks a tree — building red nodes, hashing, rendering,
 * exporting, analysing — recurses once per level, and the stack runs out
 * somewhere between 1 600 levels (a cold `HTMLRenderer`) and 3 400 (a cold
 * parse), less inside an app's own call stack: `'[b]'.repeat(2000)` threw
 * `Maximum call stack size exceeded` out of an engine that promises never to
 * throw on input. Real documents nest 8 deep (the 65-document corpus and the
 * 547 KB fixture); 256 is far past anything written by hand and well inside
 * every walker's stack. Browsers draw the same kind of line (Blink's HTML
 * parser stops nesting at 512 elements).
 */
export const MAX_NESTING_DEPTH = 256

/**
 * Anonymous `<div>`s each `pairing: 'osu'` tag pushes (wrapper + body for
 * boxes, one for the rest). Module-level: it used to be rebuilt for every
 * parsed document, and a feed parses thousands.
 */
const DIV_UNITS: Readonly<Record<string, number>> = {
  box: 2,
  spoilerbox: 2,
  notice: 1,
  centre: 1,
  left: 1,
  right: 1,
}

/** A cursor over a token array, for callers that already hold one. */
function arrayCursor(tokens: readonly BBCodeToken[]): () => BBCodeToken | null {
  let at = 0
  return () => (at < tokens.length ? tokens[at++] : null)
}

function drain(cursor: BBCodeTokenCursor): BBCodeToken[] {
  const out: BBCodeToken[] = []
  for (let t = cursor.next(); t !== null; t = cursor.next()) out.push(t)
  return out
}

export function parseTokensToGreen(
  input: BBCodeToken[] | BBCodeTokenCursor,
  source: SourceReader,
  options: ParseOptions = {}
): GreenNode {
  const interner = options.interner
  return parseTokensWithOutput(input, source, options, {
    kind: node => node.kind,
    text: node => node.text,
    width: node => node.width,
    innerWidth: node => node.innerWidth,
    node(kind, text, children, leading, trailing, flags, occurrence) {
      return interner && !occurrence
        ? interner.internNode(kind, text, children, leading, trailing, flags)
        : greenNodeOwned(kind, text, children, leading, trailing, 0, flags)
    },
    leaf: (kind, text, width) => interner ? interner.internLeaf(kind, text, width) : greenLeaf(kind, text, width),
    neutral(text) {
      const node = greenLeaf('text', text)
      rememberNeutralTag(node)
      return node
    },
    frame(node, tag, points) {
      rememberFrame(node, tag, points)
      return node
    },
    paragraphFrame(node, points) {
      if (interner) node = greenNodeOwned('paragraph', '', node.children.slice())
      rememberFrame(node, '', points)
      return node
    },
  })
}

/** Both outputs consume the same closure, recovery and paragraph decisions. */
export interface ParserOutput<T> {
  kind(node: T): string
  text(node: T): string
  width(node: T): number
  innerWidth(node: T): number
  node(kind: string, text: string, children: T[], leading: number, trailing: number, flags: number, occurrence: boolean): T
  leaf(kind: string, text: string, width: number): T
  neutral(text: string): T
  frame(node: T, tag: string, points?: readonly FrameCheckpoint[]): T
  paragraphFrame(node: T, points: readonly FrameCheckpoint[]): T
}

export function parseTokensWithOutput<T>(
  input: BBCodeToken[] | BBCodeTokenCursor,
  source: SourceReader,
  options: ParseOptions,
  output: ParserOutput<T>,
): T {
  const strictMode = options.strictMode ?? false;
  const dialect = options.dialect ?? 'miliastry';
  const interner = options.interner ?? null;
  const normalizeParagraphs = options.normalizeParagraphs ?? true;
  const extraTags = options.extraTags;
  const resume = options.frameResume
  const captureFrames = options.frameCheckpoints === true
  const rootPoints = resume?.points ?? (captureFrames ? [] : undefined)
  // Tokens are consumed strictly in order, so a cursor straight off the lexer
  // does: each token dies young instead of sitting in a 54.000-slot array
  // until the tree is built — which is what the collector used to spend a
  // cold parse copying. osu! pairing needs the whole list (it looks ahead for
  // closers), so it still gets one.
  let next: () => BBCodeToken | null
  /**
   * Tags de bloque que un TÍTULO de caja selló de verdad, por `start` del token
   * `open` que los contiene y en orden de documento (ver `Osu/osuPairing.ts`).
   * El árbol los necesita porque osu! los publica como `</div>`/`<div>` DENTRO
   * del título — antes de que el cuerpo de la caja exista.
   */
  let titleEvents: Map<number, OsuTitleEvent[]> | undefined
  /**
   * Listas selladas que `parseList` de osu! deja cruzando un cierre de caja,
   * por `start` del `[list]` PORTADOR (la lista siguiente). Ver
   * `Osu/osuPairing.ts` y el uso en la rama de `[*]` de `onOpen`.
   */
  let listCarriers: Map<number, OsuListCarrier> | undefined
  /** Cabezas sin portadora: el `[*]` que abre su cuerpo sintético. */
  let listHeadItems: Map<number, OsuListCarrier> | undefined
  if (options.pairing === 'osu') {
    if (options.osuPrePaired) {
      next = Array.isArray(input)
        ? arrayCursor(input)
        : Object.getPrototypeOf(input) === Object.prototype
          ? input.next
          : () => input.next()
      titleEvents = options.osuPrePaired.titleEvents?.size ? options.osuPrePaired.titleEvents : undefined
      listCarriers = options.osuPrePaired.listCarriers?.size ? options.osuPrePaired.listCarriers : undefined
      listHeadItems = options.osuPrePaired.listHeadItems?.size ? options.osuPrePaired.listHeadItems : undefined
    } else {
      const sink = new Map<number, OsuTitleEvent[]>()
      const carriers = new Map<number, OsuListCarrier>()
      const headItems = new Map<number, OsuListCarrier>()
      next = arrayCursor(applyOsuPairing(Array.isArray(input) ? input : drain(input), source.toString(), {
        titleEvents: sink,
        listCarriers: carriers,
        listHeadItems: headItems,
      }))
      titleEvents = sink.size > 0 ? sink : undefined
      listCarriers = carriers.size > 0 ? carriers : undefined
      listHeadItems = headItems.size > 0 ? headItems : undefined
    }
  } else {
    next = Array.isArray(input)
      ? arrayCursor(input)
      : Object.getPrototypeOf(input) === Object.prototype
        ? input.next
        : () => input.next()
  }
  const root: T[] = []
  /**
   * Etiquetas que un cierre mal emparejado cerró por su cuenta y cuyo `[/tag]`
   * todavía está por llegar.
   *
   * Cuando `[/notice]` cierra un `[box]` que quedaba dentro, el `[/box]` que
   * viene después ya no tiene a quién cerrar. osu! lo tira; subir por la pila a
   * buscar otro `[box]` cierra uno que el autor no quería cerrar y saca del
   * contenedor a todo lo que sigue. En `docs/ai/NyuPenyu` eso aplanaba 43 cajas
   * anidadas a 9 y hacía la página un 78% más alta de lo que osu! muestra.
   *
   * La marca se consume al usarla y se borra si la etiqueta se vuelve a abrir,
   * porque entonces el cierre sí es suyo.
   */
  const autoClosed = new Set<string>(resume?.start.autoClosed ?? options.initialAutoClosed)
  const recordAutoClosed = options.parseStateOut?.autoClosedAtRootEnd
  const recordAutoClosedSpans = options.parseStateOut?.autoClosedActiveSpans
  const rootCheckpoints = options.parseStateOut?.rootCheckpoints
  let previousCheckpoint = 0
  let autoClosedSpanStart = autoClosed.size > 0 ? 0 : -1
  const markAutoClosedAdd = (byteStart: number) => {
    autoClosedDirty = true
    if (recordAutoClosedSpans && autoClosedSpanStart === -1) autoClosedSpanStart = byteStart
  }
  const markAutoClosedDelete = (tag: string, byteEnd: number) => {
    if (autoClosed.delete(tag)) {
      autoClosedDirty = true
      if (recordAutoClosedSpans && autoClosed.size === 0 && autoClosedSpanStart !== -1) {
        recordAutoClosedSpans.push(autoClosedSpanStart, byteEnd)
        autoClosedSpanStart = -1
      }
    }
  }
  let autoClosedSnapshot: readonly string[] | null = autoClosed.size > 0 ? Array.from(autoClosed) : null
  let autoClosedDirty = false
  const getAutoClosedSnapshot = (): readonly string[] | null => {
    if (autoClosed.size === 0) return (autoClosedSnapshot = null)
    if (autoClosedDirty || autoClosedSnapshot === null) {
      autoClosedSnapshot = Array.from(autoClosed)
      autoClosedDirty = false
    }
    return autoClosedSnapshot
  }

  /** Openers left open from here on would nest past `MAX_NESTING_DEPTH`. */
  const outerDepth = resume ? Math.max(0, resume.tags.length - 1) : 0
  const resumedTag = resume?.tags[outerDepth]
  const seedDepth = resumedTag === undefined ? 0 : 1
  const depthLimit = MAX_NESTING_DEPTH - (options.depth ?? 0) - outerDepth
  /**
   * Openers kept as literal text for being too deep, by tag, still waiting
   * for their closer — which is literal text too, or it would close some
   * outer tag of the same name and reshape the document around it. Emptied
   * whenever a frame closes: those openers were inside it.
   */
  const overflow = new Map<string, number>(resume?.start.overflow)
  let closedResumeFrame = false

  const stack: {
    /** The literal tag name. Closing matches on THIS, not on `kind`: `[centre]`
     *  and `[center]` share a kind but do not close each other, and that is
     *  existing behaviour, not something to change while optimising. */
    tag: string
    /** Resolved once, when the tag opens. `tagToNodeKind` used to be called
     *  twice per element — once to test for `custom`, once to close it. */
    kind: string
    attrs: string
    children: T[]
    /** Width of the opening delimiter, e.g. 3 for `[b]`, 11 for `[color=red]`. */
    leadingWidth: number
    contentStart?: number
    points?: FrameCheckpoint[]
    /** Absolute source offset of the most recent checkpoint recorded on this frame (fast-path guard). */
    lastCp?: number
    resumed?: boolean
    /**
     * `pairing: 'osu'` only. True once a crossing closer has consumed this
     * frame's BODY div (`box`/`spoilerbox` only — see `DIV_UNITS`) while its
     * WRAPPER div is still open. The frame stays on the stack — it is not
     * done — but new content now goes to `tailChildren` (see `currentBucket`)
     * instead of `children`, and gets folded back in as a trailing
     * `box_tail` child once the wrapper itself finally closes (`closeFrame`).
     */
    bodyClosed?: boolean
    /** Content collected after `bodyClosed` flips true. See `bodyClosed`. */
    tailChildren?: T[]
    /**
     * `pairing: 'osu'` only. Unidades `<div>` que un cierre escrito DENTRO de
     * este mismo tag de apertura ya gastó — sólo el título de un
     * `box`/`spoilerbox` (`[box=…[/centre]]`), donde el `</div>` de osu! cae
     * ANTES de que exista el div del cuerpo: lo que cierra ahí es el WRAPPER,
     * no el body (medido: `[centre][box=T[/centre]]body[/box]` publica
     * `<div centre><div box><a>T</a></div><div body>body</div></div>`). La caja
     * sigue coleccionando contenido normalmente — es su cuerpo — y su `[/box]`
     * final gasta una unidad menos de las dos suyas.
     */
    preClosed?: number
    /**
     * `pairing: 'osu'` only. La lista es PORTADORA de una cabeza que osu! dejó
     * cruzando un cierre de caja: su primer `[*]` abre, dentro del ítem, el
     * cuerpo sintético de la cabeza (ver `findListCarriers`).
     */
    carrier?: OsuListCarrier
    /** El cuerpo de la cabeza ya se sintetizó en el primer ítem. */
    carried?: boolean
  }[] = resumedTag === undefined ? [] : [{
    tag: resumedTag, kind: '', attrs: '', children: [], leadingWidth: 0, contentStart: 0, resumed: true,
    points: resume!.points,
  }]

  let nextRootCp = rootPoints && rootPoints.length > 0
    ? rootPoints[rootPoints.length - 1].offset + (resume ? 24 : FRAME_CHECKPOINT_DISTANCE)
    : 0

  function checkpoint(offset: number, itemBoundary = false): void {
    const top = stack[stack.length - 1]
    if (top?.tag === 'code') return
    const relative = offset - (top?.contentStart ?? 0)
    // Dense checkpoints pay off within the freshly edited slice or under a
    // deep stack, where falling off the incremental path is most expensive.
    const distance = resume ? 24 : stack.length >= 64 ? 128 : FRAME_CHECKPOINT_DISTANCE
    // Short inline tags and list items rarely hold a restart window. Avoid
    // allocating a snapshot for each of them during a cold parse.
    if (top && !resume && top.points === undefined && relative < distance) return
    const points = top ? top.points ??= [] : rootPoints!
    const previous = points[points.length - 1]
    if (previous && relative - previous.offset < distance) return
    points.push({
      offset: relative,
      autoClosed: getAutoClosedSnapshot(),
      overflow: overflow.size === 0 ? EMPTY_OVERFLOW : [...overflow],
      itemBoundary,
    })
    if (top) top.lastCp = offset
    else nextRootCp = offset + (resume ? 24 : FRAME_CHECKPOINT_DISTANCE)
  }

  /**
   * Create an internal GreenNode, optionally interning for structural sharing.
   *
   * Note what is NOT here: a start or an end. A green node has a width, and its
   * width is derived from its children plus its own delimiters, so the parser
   * cannot state a span that disagrees with what it actually built.
   */
  function createNode(
    kind: string,
    text: string,
    children: T[],
    leadingWidth: number = 0,
    trailingWidth: number = 0,
    selfSyntaxFlags: number = -1,
    hasOccurrenceState: boolean = false,
  ): T {
    return output.node(kind, text, children, leadingWidth, trailingWidth, selfSyntaxFlags, hasOccurrenceState)
  }

  /** Create a token. `width` defaults to the text's own length. */
  function createLeaf(kind: string, text: string, width: number = text.length): T {
    return output.leaf(kind, text, width)
  }

  /**
   * Close a stack frame into an element node.
   *
   * `trailingWidth` is how much of the element's tail is its own closing
   * delimiter — 0 when it was auto-closed (by an enclosing tag, by a sibling
   * `[*]`, or by end of input), because then the closing text belongs to
   * somebody else or does not exist.
   *
   * The element's end used to be passed in as well. It no longer can be, and
   * that is the point: the end is `start + leadingWidth + Σ children + trailing`
   * by construction, so the partition invariant of point 14 stopped being
   * something to check and became something to compute.
   *
   * `pairing: 'osu'` only: if this frame's BODY div was closed early by a
   * crossing closer (`bodyClosed`, see the stack's own doc comment) and it
   * collected any content afterwards, that content is folded in as one
   * trailing `box_tail` child — `children` stays exactly what a non-crossing
   * close would have produced, plus this one extra node at the end. Empty
   * tails (the wrapper closed with nothing after the body) add nothing, so a
   * frame that was marked `bodyClosed` but never actually diverged from the
   * ordinary close still produces the ordinary shape.
   */
  function closeFrame(
    frame: {
      tag: string
      kind: string
      attrs: string
      children: T[]
      leadingWidth: number
      contentStart?: number
      bodyClosed?: boolean
      tailChildren?: T[]
      points?: FrameCheckpoint[]
      resumed?: boolean
    },
    trailingWidth: number,
    closeStart: number = -1,
  ): T {
    if (overflow.size > 0) overflow.clear()
    const hasTail = Boolean(frame.bodyClosed && frame.tailChildren && frame.tailChildren.length > 0)
    const children = hasTail
      ? [...frame.children, createNode('box_tail', '', frame.tailChildren!, 0, 0)]
      : frame.children
    if (frame.resumed) closedResumeFrame = true
    const openStart = frame.contentStart !== undefined ? frame.contentStart - frame.leadingWidth : -1
    const selfFlags = hasTail || frame.bodyClosed
      ? GREEN_FLAG_NON_CANONICAL_EXPORT
      : frameExportFlags(
          frame.kind,
          frame.tag,
          frame.attrs,
          frame.leadingWidth,
          trailingWidth,
          openStart,
          closeStart,
          source,
        )
    // Frame metadata belongs to this occurrence. Until it has a separate
    // storage key, any frame that can receive metadata must keep its own Green.
    let hasOccurrenceState = captureFrames && (frame.points?.length ?? 0) >= 2
    if (captureFrames && interner && !hasOccurrenceState) {
      let width = 0
      for (const child of children) {
        width += output.width(child)
        if (width >= 128) {
          hasOccurrenceState = true
          break
        }
      }
    }
    const green = createNode(
      frame.kind,
      frame.attrs,
      children,
      frame.leadingWidth,
      trailingWidth,
      selfFlags,
      hasOccurrenceState,
    )
    if (captureFrames && (output.innerWidth(green) >= 128 || (frame.points?.length ?? 0) >= 2)) {
      return output.frame(green, frame.tag, frame.points)
    }
    return green
  }

  /**
   * Where the next node lands: the top stack frame's `tailChildren` if it is
   * mid-`box_tail` (see the stack's own doc comment on `bodyClosed`),
   * otherwise its ordinary `children`, otherwise the document root. EVERY
   * insertion point in this function — text, newlines, opens, auto-closed
   * inner tags, discarded/stray closers — goes through this (or `addToParent`,
   * which just calls it), so `bodyClosed` routing never has to be repeated at
   * each call site. Never diverges from `top.children` under the default
   * `'quasar'` pairing, since only `closeDivUnits` ever sets `bodyClosed`.
   */
  function currentBucket(): T[] {
    if (stack.length === 0) return root
    const top = stack[stack.length - 1]
    return top.bodyClosed ? top.tailChildren! : top.children
  }

  /**
   * Add a node to the current stack frame (or its tail bucket), or to root
   * if no frame is open.
   */
  function addToParent(node: T): void {
    currentBucket().push(node)
  }

  /**
   * `pairing: 'osu'` only. How many of `frame`'s own div units are still
   * open — `0` for anything not in `DIV_UNITS` (inline tags, `quote`,
   * `list`, `heading`, `imagemap`, `code`, `*`, …), the full count for a
   * fresh div-emitting frame, or one less once `bodyClosed` is set (see the
   * stack's own doc comment — only `box`/`spoilerbox` can ever be partially
   * closed, since everything else in `DIV_UNITS` is already a single unit).
   */
  function availableDivUnits(frame: (typeof stack)[number]): number {
    const total = DIV_UNITS[frame.tag]
    if (total === undefined) return 0
    return total - (frame.preClosed ?? 0) - (frame.bodyClosed ? 1 : 0)
  }

  /**
   * `pairing: 'osu'` closing for `box`/`spoilerbox`/`notice`/`centre`/
   * `left`/`right` — see `Osu/osuPairing.ts`'s module doc and `DIV_UNITS`.
   *
   * osu! never builds a tree: `BBCodeFromDB::toHTML()` turns every one of
   * these into literal `<div>`s (two for `box`/`spoilerbox` — wrapper, then
   * body — one for everything else), and HTMLPurifier closes each `</div>`
   * against the INNERMOST currently open `<div>` by POSITION alone, never by
   * which BBCode tag produced it, auto-closing anything non-div sitting on
   * top along the way. Measured: `[centre]x[quote]y[/centre]z[/quote]`
   * closes the `<blockquote>` early to reach `[centre]`'s own div (the
   * stray `[/quote]` that follows then finds nothing left open);
   * `[centre][box=a]x[/centre]y[/box]` — `[centre]`'s `</div>` closes only
   * `box`'s BODY div (its first unit), leaving the wrapper open around `x`
   * AND `y`; osu!'s HTML: `<div align-centre><div box><a/><div body>x</div>
   * y</div></div>`.
   *
   * What this does NOT reproduce (measured, and out of scope — see
   * `Osu/osuPairing.ts`'s and this function's own callers for what IS):
   * HTMLPurifier also auto-closes an INLINE element (`<strong>`, `<span>`
   * from `color`/`size`, …) the moment a div tries to open INSIDE it — e.g.
   * `[box=a]x[color=red][box=b]y[/color]z[/box][/box]` renders `x`, an EMPTY
   * `<span>`, then `box b` containing `yz` (color's own stray `[/color]`
   * finds nothing open and vanishes) — and can even split ONE inline tag
   * into several separate elements around interposed block content
   * (measured with `[notice]x[b]bold[centre]y[/notice]z[/centre]w[/b]` →
   * THREE separate `<strong>`s). Neither is a div-count problem — it is
   * HTMLPurifier's inline content-model enforcement, a materially different
   * mechanism this pass does not attempt.
   */
  function closeDivUnits(tag: string, closeWidth: number, tokStart: number, tokEnd: number, titlePhase = false): void {
    const needed = DIV_UNITS[tag]

    // Nothing div-related open ANYWHERE — leave every unrelated open tag
    // (inline or not) exactly as it was, not swept away on a search that
    // was always going to find nothing (standard HTML fix-nesting behaviour
    // for an end tag with no matching start anywhere: dropped, untouched —
    // measured with an inline tag: `[b]bold[/centre]` never touches `[b]`).
    // Only the FULLY-empty case bails like this: `box`/`spoilerbox` need
    // TWO units and may find only one somewhere — see the loop below, which
    // consumes whatever exists and drops only the leftover need, not
    // everything (measured: `docs/ai/NyuPenyu.from-intent.bbcode` has an
    // extra `[/box]` after its own matching one, with only `centre`'s ONE
    // unit left open; osu! closes `centre` with it and drops the rest of
    // this closer, it does not leave `centre` untouched).
    let anyAvailable = false
    for (let j = stack.length - 1; j >= 0 && !anyAvailable; j--) {
      if (availableDivUnits(stack[j]) > 0) anyAvailable = true
    }

    if (!anyAvailable) {
      // Every one of these five tags is, by construction, a genuinely SEALED
      // closer by the time it is a live `close` token here:
      // `Osu/osuPairing.ts`'s `alwaysSeal` family (`box`/`spoilerbox`) seals
      // every occurrence unconditionally, and its `lazy` family's `sealLazy`
      // now forces any closer it never actually matched with an opener to a
      // plain `text` token BEFORE this function ever runs (see its own sweep
      // step) — so a closer that was NEVER real at all (no opener anywhere,
      // measured: `x[/centre]y` → literal `x[/centre]y`) never reaches here
      // in the first place; it is already literal text upstream. What DOES
      // reach here with nothing left open is a closer that WAS genuinely
      // sealed but arrives once everything is already closed (measured:
      // `docs/ai/NyuPenyu.from-intent.bbcode`'s trailing, once-real
      // `[/centre]` after an earlier crossing already closed it) — osu!'s
      // own substitution already turned THAT one into a real `</div>`, which
      // HTMLPurifier then silently drops for lack of anything to close, same
      // as the leftover half of an insufficient `box`/`spoilerbox` below.
      // Same invisible, non-paragraph-flushing treatment for all five.
      addToParent(createLeaf('discarded_box_close', source.slice(tokStart, tokEnd)))
      return
    }

    // `clean`: the top of the stack IS this exact tag with every one of its
    // own units still open — this closer satisfies itself in one step, the
    // same as before div-unit tracking existed for this tag. Byte-identical
    // to the pre-crossing close: this frame keeps its real `closeWidth`, and
    // no separate leaf is needed for the closer's own text. Any other shape
    // (sweeping through something first, a tag mismatch, a partial
    // body-only close, running out with the need only partly met) means
    // this closer's bytes crossed into someone else's div(s) — or ran past
    // the last one; every frame touched then gets `trailingWidth: 0`
    // (auto-closed) and the closer's own bytes become an explicit
    // `discarded_tag` leaf instead — invisible with the same per-tag
    // newline budget as a real close (`HTMLRenderer.discardedTagRule` reads
    // the tag back out of the leaf's own text), so the rendered HTML is
    // identical either way; only which node "owns" the bytes differs.
    const top0 = stack[stack.length - 1]
    // `titlePhase`: el cierre vive DENTRO del tag de apertura, así que sus
    // bytes ya están en el `leadingWidth` del nodo y no hay nada que emitir
    // ni ancho de cierre que asignar — ver `preClosed`.
    const clean = !titlePhase && top0.tag === tag && availableDivUnits(top0) === needed

    let remaining = needed
    while (remaining > 0 && stack.length > 0) {
      const top = stack[stack.length - 1]
      const avail = availableDivUnits(top)

      if (avail === 0) {
        // Not a div at all — swept away by the cascade exactly like an
        // enclosing tag already auto-closes anything nested inside it under
        // the `'quasar'` pairing. Its own later closer (if any) is now
        // stranded: `autoClosed` turns that into a no-op `discarded_tag`
        // instead of reaching for some unrelated same-name tag further out.
        const inner = stack.pop()!
        currentBucket().push(closeFrame(inner, 0))
        autoClosed.add(inner.tag)
        markAutoClosedAdd(tok ? tok.start : 0)
        continue
      }

      const take = Math.min(avail, remaining)
      remaining -= take

      if (take === avail) {
        // This frame's own units are fully spent — it closes now, whether
        // that is its OWN matching closer (`clean`) or a crossing one.
        stack.pop()
        currentBucket().push(closeFrame(top, clean && top === top0 ? closeWidth : 0, clean && top === top0 ? tokStart : -1))
      } else if (titlePhase) {
        // Sólo alcanzable en el título de un `box`/`spoilerbox`: sus dos
        // unidades aún no tienen cuerpo, y la primera que cierra un `</div>`
        // ahí dentro es el wrapper. El frame sigue coleccionando contenido en
        // `children` (el cuerpo), con una unidad menos disponible.
        top.preClosed = (top.preClosed ?? 0) + take
      } else {
        // Only reachable for `box`/`spoilerbox` (avail 2, take 1): the body
        // div closes, the wrapper stays open — and stays ON the stack, still
        // collecting content, just now into `tailChildren` instead of
        // `children` (see `currentBucket`). `closeFrame` folds it back in as
        // a trailing `box_tail` child once the wrapper itself finally closes.
        top.bodyClosed = true
        top.tailChildren = []
      }
    }
    // `remaining` can still be > 0 here (`box`/`spoilerbox` found only ONE
    // unit anywhere, not two) — whatever WAS found is already closed above;
    // the unmet rest of this closer's own need just has nothing left to
    // close and is dropped, same as any other excess closer.

    if (!clean && !titlePhase) {
      addToParent(createLeaf('discarded_tag', source.slice(tokStart, tokEnd)))
    }
  }

  // The two tag branches live in their own functions, not inline in the
  // loop. As one 650-line function, the loop was a single unit for V8 to
  // optimise: a cold open measured 24 ms of Turbofan compile before the
  // parser ran optimised at all, against a parse of about 30. Split, the
  // loop is small and each branch is compiled on its own, early.
  /** An opener past `MAX_NESTING_DEPTH`: its text, and a closer owed as text. */
  function keepTooDeep(tok: BBCodeOpenToken): void {
    addToParent(createLeaf('text', source.slice(tok.start, tok.end)))
    overflow.set(tok.tag, (overflow.get(tok.tag) ?? 0) + 1)
  }

  // ── Opening tag: [tag] or [tag=attrs] ──────────────────
  function onOpen(tok: BBCodeOpenToken): void {
    // Unknown tags (not in the BBCode spec) must be preserved
    // as literal text. Treating them as real tags would cause
    // their content to disappear from the preview.
    // E.g. [Gateron], [90 misses], [b][Gateron][/b] → visible text
    //
    // Plugin-registered tags (`extraTags`) are the one exception: they are
    // known — just not to the built-in table — and parse as containers.
    let openKind = tagToNodeKind(tok.tag, dialect)
    if (openKind === 'custom') {
      const pluginKind = extraTags?.get(tok.tag)
      if (pluginKind === undefined) {
        const tagText = source.slice(tok.start, tok.end)
        const leaf = resume ? output.neutral(tagText) : createLeaf('text', tagText)
        addToParent(leaf)
        return
      }
      openKind = pluginKind
    }

    if (tok.tag === '*') {
      // Auto-close previous [*] if it's currently open. It ends where this
      // one begins and owns no closing delimiter.
      if (stack.length > 0 && stack[stack.length - 1].tag === '*') {
        addToParent(closeFrame(stack.pop()!, 0))
        if (captureFrames) checkpoint(tok.start, true)
      }
      if (stack.length >= depthLimit) {
        keepTooDeep(tok)
        return
      }
      markAutoClosedDelete(tok.tag, tok.end)
      const parent = stack[stack.length - 1]
      // Cabeza SIN portadora: el cuerpo sintético no cabe en una lista previa,
      // así que este mismo `[*]` lo abre (la lista lo envuelve) y el primer
      // `[/list]` lo cierra. `autoClosed` se limpia porque el `[/list]` sellado
      // que viene es SU cierre, no el fantasma de la cabeza auto-cerrada.
      const headBody = listHeadItems?.get(tok.start)
      // Dos frames sintéticos (lista + ítem) además del ítem real: si no caben
      // bajo el tope de anidamiento, se deja el ítem solo (mismo aspecto que
      // antes del cruce, sin desbordar la pila).
      if (headBody !== undefined && stack.length + 1 < depthLimit) {
        markAutoClosedDelete('list', tok.end)
        // El `\s*` de `[\*]` en `parseList` come el espacio/salto que queda
        // DELANTE del ítem. Cuando el cuerpo sintético nace aquí, esos nodos
        // ya están en el bucket del padre —fuera de la lista—, así que la
        // regla `beforeOpen` del ítem no los ve y el salto se pinta como línea
        // vacía (osu/9072586). Se adoptan en la lista; el renderer los come
        // con el mismo presupuesto que los de una lista normal.
        const bucket = currentBucket()
        const absorbed: T[] = []
        while (bucket.length > 0) {
          const last = bucket[bucket.length - 1]
          const kind = output.kind(last)
          if (kind !== 'spacing' && kind !== 'empty_line' &&
              !(kind === 'text' && /^[ \t\r\n]*$/.test(output.text(last)))) break
          absorbed.push(bucket.pop()!)
        }
        absorbed.reverse()
        stack.push({
          tag: 'list',
          kind: 'list',
          attrs: headBody.ordered ? '=1' : '',
          children: absorbed,
          leadingWidth: 0,
        })
      }
      stack.push({
        tag: tok.tag,
        kind: openKind,
        attrs: tok.attrs,
        children: [],
        leadingWidth: tok.end - tok.start,
        contentStart: tok.end,
      })
      // `pairing: 'osu'`: el primer ítem de una lista PORTADORA abre dentro de
      // sí el cuerpo de la cabeza que `parseList` capturó a través del cierre
      // del bloque. El `<ol>` de la cabeza no nace en su `[list]` (que ya quedó
      // dentro del box, sin cuerpo): nace aquí, y el primer `[/list]` lo cierra
      // a él, no a la portadora. Los `[*]`/`[list]` siguientes siguen colgando
      // del ítem de la portadora, que es lo que publica HTMLPurifier.
      if (headBody === undefined && stack.length + 2 <= depthLimit && parent !== undefined && parent.tag === 'list' && parent.carrier !== undefined && !parent.carried) {
        parent.carried = true
        stack.push({
          tag: 'list',
          kind: 'list',
          attrs: parent.carrier.ordered ? '=1' : '',
          children: [],
          leadingWidth: 0,
        })
        stack.push({
          tag: '*',
          kind: 'list_item',
          attrs: '',
          children: [],
          leadingWidth: 0,
        })
      }
      return
    }

    // Tags with nothing to wrap are leaves. As containers, `[score …]` and
    // `[divider]` (never closed, by design) took the rest of the page as
    // children, and their renderers draw no children: the page vanished.
    if (openKind === 'separator' || openKind === 'score' || openKind === 'divider') {
      addToParent(createLeaf(openKind, tok.attrs, tok.end - tok.start))
      return
    }

    let attrs = tok.attrs
    if (openKind === 'effect' || openKind === 'anim' || openKind === 'container') {
      if (tok.tag !== openKind) {
        const param = tok.attrs.startsWith('=') ? tok.attrs.slice(1) : tok.attrs
        attrs = param ? `=${tok.tag}:${param}` : `=${tok.tag}`
      }
    } else if (openKind === 'style_tag' && tok.tag !== 'style') {
      if (tok.tag === 'nowrap') attrs = '=white-space:nowrap'
      else if (tok.tag === 'smallcaps') attrs = '=font-variant:small-caps'
    }

    if (stack.length >= depthLimit) {
      keepTooDeep(tok)
      return
    }

    // Push onto the stack — children will be added later.
    markAutoClosedDelete(tok.tag, tok.end)
    stack.push({
      tag: tok.tag,
      kind: openKind,
      attrs,
      children: [],
      leadingWidth: tok.end - tok.start,
      contentStart: tok.end,
      carrier: listCarriers?.get(tok.start),
    })

    // Los tags de bloque escritos en el TÍTULO de esta caja (ver
    // `titleEvents`), en orden de documento:
    //
    // - un CIERRE es un `</div>` dentro del propio título, con el wrapper ya
    //   abierto y el cuerpo aún sin abrir: se aplica aquí, ya con el frame en
    //   la pila, y sin emitir hoja — sus bytes son parte del delimitador de
    //   apertura (`leadingWidth`).
    // - una APERTURA sellada es un `<div>` ahí mismo, y el cuerpo de la caja
    //   cae DENTRO de él (medido: `box-title-opener-sealed.bbcode` publica
    //   `<div centre><div box><a/></div><div centre><div body>body</div>
    //   </div></div>`). Se abre un frame propio, así que el contenido de la
    //   caja se cuelga de él y el `<div>` del cuerpo lo pinta el renderer
    //   dentro (`HTMLRenderer.renderOsuSpoilerbox`).
    const events = titleEvents?.get(tok.start)
    if (events !== undefined) {
      for (const ev of events) {
        if (!ev.open) {
          closeDivUnits(ev.tag, 0, tok.start, tok.end, true)
          continue
        }
        // `title_div`: el `<div>` no tiene bytes propios en la fuente (son
        // parte del delimitador de la caja), así que el nodo los lleva en su
        // texto (el tag) y el renderer los saca de ahí. El `tag` del frame sí
        // es el real, que es lo que miran `DIV_UNITS` y `closeDivUnits`.
        stack.push({ tag: ev.tag, kind: 'title_div', attrs: ev.tag, children: [], leadingWidth: 0 })
      }
    }
  }

  // ── Closing tag: [/tag] ──────────────────────────────────
  function onClose(tok: BBCodeCloseToken): void {
    const closeWidth = tok.end - tok.start

    // The closer of an opener kept as text for being too deep is text too.
    const owed = overflow.size > 0 ? overflow.get(tok.tag) : undefined
    if (owed !== undefined) {
      if (owed > 1) overflow.set(tok.tag, owed - 1)
      else overflow.delete(tok.tag)
      addToParent(createLeaf('text', source.slice(tok.start, tok.end)))
      return
    }

    if (strictMode) {
      if (stack.length > 0 && stack[stack.length - 1].tag === '*' && tok.tag === 'list') {
        // Auto-close [*] before closing [list] even in strict mode. The
        // `[/list]` belongs to the list, not to the item.
        addToParent(closeFrame(stack.pop()!, 0))
      }
      // STRICT MODE: Only match the very top of the stack.
      if (stack.length > 0 && stack[stack.length - 1].tag === tok.tag) {
        addToParent(closeFrame(stack.pop()!, closeWidth, tok.start))
      } else {
        // Strict Mode Mismatch: Emit an 'error' node with the raw tag as child
        const expected = stack.length > 0 ? stack[stack.length - 1].tag : 'nothing'
        const text = source.slice(tok.start, tok.end)
        const errMsg = `Syntax Error: Expected /${expected}, got /${tok.tag}`
        addToParent(createNode('error', errMsg, [createLeaf('text', text)]))
      }
    } else if (options.pairing === 'osu' && DIV_UNITS[tok.tag] !== undefined) {
      closeDivUnits(tok.tag, closeWidth, tok.start, tok.end)
    } else if (autoClosed.has(tok.tag)) {
      // Este cierre llega tarde: su etiqueta ya se cerró sola cuando un
      // cierre anterior pasó por encima de ella. No puede reclamar un
      // ancestro del mismo nombre — hacerlo cerraba el contenedor de fuera
      // y expulsaba de él a todo el resto del documento.
      //
      // Se conserva como nodo `discarded_tag`, que guarda su rango pero no
      // se ve ni se exporta. Como texto volvía a salir del exportador
      // convertido en etiqueta viva, y el documento dejaba de ser estable al
      // reexportarlo (lo cazó `Fuzzer`).
      markAutoClosedDelete(tok.tag, tok.end)
      addToParent(createLeaf('discarded_tag', source.slice(tok.start, tok.end)))
    } else {
      // LEGACY MODE: Walk backwards, auto-close inner tags, ignore orphaned closing tags.
      let found = -1
      for (let j = stack.length - 1; j >= 0; j--) {
        if (stack[j].tag === tok.tag) {
          found = j
          break
        }
      }

      // `pairing: 'osu'`: does a div-emitting tag sit ABOVE the tag this
      // closer matches? (see `closeDivUnits`)
      //
      // osu!'s own `</div>`s are anonymous: HTMLPurifier closes a stray
      // `</span>`/`</strong>` against nothing and drops it, and it does NOT
      // reach past a `<div>` to do it. Measured: `[size=85]x[box=T]y[/size]
      // z[/box]` keeps `z` inside the box body — and inside the same
      // `<strong>`, for `[b]x[box=T]y[/b]z[/box]` — where walking back to
      // `size` and closing everything above it ejected `z` from the box
      // entirely. So the closer is dropped, as osu! drops it, and every open
      // tag stays open: the div keeps collecting, exactly as the enclosing
      // `[centre]`/`[box]`/`[notice]` does in osu!'s HTML.
      let divAbove = false
      if (found !== -1 && options.pairing === 'osu') {
        for (let j = found + 1; j < stack.length; j++) {
          if (DIV_UNITS[stack[j].tag] !== undefined) { divAbove = true; break }
        }
      }

      if (divAbove) {
        addToParent(createLeaf('discarded_tag', source.slice(tok.start, tok.end)))
      } else if (found !== -1) {
        // Auto-close any tags that were opened inside this one. They end
        // where the closing delimiter BEGINS — the delimiter itself is owned
        // by the tag it actually closes, so an auto-closed inner tag gets a
        // trailing width of 0. This used to hand them `tok.end`, which made
        // `[b][i]x[/b]` produce an `italic` and a `bold` both ending at 10,
        // overlapping on the four characters of `[/b]`.
        const autoClosedHere: string[] = []
        while (stack.length - 1 > found) {
          const inner = stack.pop()!
          autoClosedHere.push(inner.tag)
          currentBucket().push(closeFrame(inner, 0))
        }

        // Close the matched tag itself — this one does own the delimiter.
        addToParent(closeFrame(stack.pop()!, closeWidth, tok.start))
        // Las etiquetas que se cerraron solas quedan pendientes en el nivel
        // que ha quedado abierto tras cerrar esta.
        for (const tag of autoClosedHere) autoClosed.add(tag)
        if (autoClosedHere.length > 0) markAutoClosedAdd(tok.start)
      } else if (options.pairing === 'osu' && (tok.tag === 'list' || tok.tag === 'quote')) {
        // A sealed `[/list]`/`[/quote]` with no opener left to close.
        //
        // `osuPairing` only lets a SEALED closer reach this branch (its
        // `countLimited` sweep demotes every other one to literal text), and
        // osu! turns a sealed closer into real HTML unconditionally:
        // `[/list:o:1]` → `</ol>`, `[/quote:1]` → `</blockquote>`. When
        // nothing is open for it, HTMLPurifier drops the stray end tag —
        // measured: `[list]a[/list]\n[/list]\n[list]b[/list]` publishes
        // `…<li>a</li></ul>[list:1]b[/list]`, with the middle closer gone —
        // while a closer ForDB never sealed stays visible as `[/list]`
        // (measured: `[list]a[/list]\n[/list]` → `…</ul>[/list]`). Same
        // ghost as an orphan `[/box]`: invisible, but it still owns its own
        // newline budget (`\s*` before, two newlines after — the `list` and
        // `quote` rows in `NEWLINE_RULES`), which `discardedTagRule`
        // recovers from the leaf's text.
        addToParent(createLeaf('discarded_box_close', source.slice(tok.start, tok.end)))
      } else {
        // Orphaned closing tag: no matching opener anywhere on the stack.
        //
        // This used to be dropped silently, which punched a hole in the
        // source coverage — those characters belonged to no node, so the
        // tree could not answer "what is at this offset?" for them. They are
        // now kept as literal text, exactly as unknown tags already were
        // (see the `custom` branch above), which is also what the user
        // typed and therefore what they expect to see.
        if (outerDepth && resume!.tags.includes(tok.tag)) closedResumeFrame = true
        addToParent(createLeaf('text', source.slice(tok.start, tok.end)))
      }
    }
  }

  const canCheckpointAt = (offset: number): boolean => {
    const depth = stack.length
    if (depth === 0) return offset >= nextRootCp
    if (resume) return true
    const top = stack[depth - 1]
    const base = top.lastCp ?? top.contentStart ?? 0
    return offset - base >= (depth >= 64 ? 128 : FRAME_CHECKPOINT_DISTANCE)
  }

  let tok = next()
  while (tok !== null) {
    if (
      captureFrames &&
      canCheckpointAt(tok.start) &&
      (tok.kind === 'open' || tok.kind === 'close' || (tok.kind === 'text' && tok.value.charCodeAt(0) === 91)) &&
      (tok.kind === 'open' || !isRawBBCodeToken(tok)) &&
      !(tok.kind === 'open' && tok.tag === '*' && stack[stack.length - 1]?.tag === '*')
    ) {
      checkpoint(tok.start)
    }

    // ── Newline token(s) ─────────────────────────────────────
    if (tok.kind === 'newline') {
      // The first newline in a run has a different kind from the rest.
      if (captureFrames && canCheckpointAt(tok.start)) checkpoint(tok.start)
      // Count consecutive newlines and emit semantic nodes.
      // NO SUPPRESSION for inline context — the tree must preserve
      // ALL source information. The HTMLRenderer handles inline-safe
      // rendering of spacing/empty_line (as `<br>` / `<br><br>`).
      // Each newline in the run gets ITS OWN range. They used to all share the
      // whole run's span, so `"hola\n\nmundo"` produced `spacing [4..6]` and
      // `empty_line [4..6]` — two nodes owning offset 5, which is exactly the
      // ambiguity that made `shiftRanges` impossible to write correctly.
      let first = true
      let hardBreakEnd = 0

      let nl: BBCodeToken | null = tok
      while (nl !== null && nl.kind === 'newline') {
        if (rootCheckpoints && !first) hardBreakEnd = nl.end
        // The first newline is soft spacing (ignored in block context); any
        // subsequent one is a hard empty line (rendered as `<br>` everywhere).
        addToParent(createLeaf(first ? 'spacing' : 'empty_line', '', nl.end - nl.start))
        if (recordAutoClosed && stack.length === 0 && autoClosed.size > 0) {
          const snap = getAutoClosedSnapshot()
          if (snap) recordAutoClosed.set(nl.end, snap)
        }
        first = false
        nl = next()
      }
      if (rootCheckpoints && stack.length === 0 && overflow.size === 0 &&
        hardBreakEnd - previousCheckpoint >= 2048) {
        rootCheckpoints.push({ offset: hardBreakEnd, autoClosed: getAutoClosedSnapshot() })
        previousCheckpoint = hardBreakEnd
      }
      tok = nl

      continue
    }

    // ── Plain text ───────────────────────────────────────────
    if (tok.kind === 'text') {
      addToParent(createLeaf('text', tok.value))
      if (recordAutoClosed && stack.length === 0 && autoClosed.size > 0) {
        const snap = getAutoClosedSnapshot()
        if (snap) recordAutoClosed.set(tok.end, snap)
      }
      tok = next()
      continue
    }

    if (tok.kind === 'open') {
      onOpen(tok)
      if (recordAutoClosed && stack.length === 0 && autoClosed.size > 0) {
        const snap = getAutoClosedSnapshot()
        if (snap) recordAutoClosed.set(tok.end, snap)
      }
      tok = next()
      continue
    }

    if (tok.kind === 'close') {
      onClose(tok)
      if (recordAutoClosed && stack.length === 0 && autoClosed.size > 0) {
        const snap = getAutoClosedSnapshot()
        if (snap) recordAutoClosed.set(tok.end, snap)
      }
      tok = next()
      continue
    }
  }

  if (resume) {
    if (resume.end.itemBoundary && stack.length === seedDepth + 1 && stack[stack.length - 1]?.tag === '*') {
      addToParent(closeFrame(stack.pop()!, 0))
    }
    const framesMatch = !closedResumeFrame && stack.length === seedDepth &&
      autoClosed.size === (resume.end.autoClosed?.length ?? 0) &&
      (resume.end.autoClosed?.every(tag => autoClosed.has(tag)) ?? true)
    resume.matched = framesMatch &&
      overflow.size === resume.end.overflow.length &&
      resume.end.overflow.every(([tag, count]) => overflow.get(tag) === count)
    if (framesMatch && !resume.matched && resume.captureOverflow) resume.outgoingOverflow = [...overflow]
    if (resume.tags.length) return createNode('document', '', currentBucket())
    // A root checkpoint also promises that an unchanged suffix cannot join a
    // newly pending paragraph on this side of the cut.
    if (normalizeParagraphs && root.length && !breaksParagraph(output.kind(root[root.length - 1]))) resume.matched = false
  }

  if (options.parseStateOut) {
    if (recordAutoClosedSpans && autoClosedSpanStart !== -1) {
      recordAutoClosedSpans.push(autoClosedSpanStart, source.length)
    }
    options.parseStateOut.stackDepthAtEnd = stack.length
    options.parseStateOut.endAutoClosed = getAutoClosedSnapshot()
  }

  // ── Close any remaining unclosed tags ────────────────────────
  // These are tags that were opened but never closed in the source.
  // They get all remaining source as their content.
  while (stack.length > 0) {
    // No closing delimiter exists, so trailing width is 0.
    addToParent(closeFrame(stack.pop()!, 0))
  }

  if (!normalizeParagraphs) {
    return createNode('document', '', root)
  }

  // Normalize root inline nodes into paragraphs
  const normalizedRoot: T[] = []
  let currentParagraph: T[] = []
  const documentPoints: FrameCheckpoint[] | undefined = captureFrames ? [] : undefined
  let rawPoint = 0
  let normalizedOffset = 0

  const appendNormalized = (node: T) => {
    if (documentPoints && rootPoints) {
      const end = normalizedOffset + output.width(node)
      const paragraphPoints: FrameCheckpoint[] | undefined = output.kind(node) === 'paragraph' ? [] : undefined
      for (; rawPoint < rootPoints.length && rootPoints[rawPoint].offset < end; rawPoint++) {
        const point = rootPoints[rawPoint]
        if (point.offset === normalizedOffset) documentPoints.push(point)
        paragraphPoints?.push({ ...point, offset: point.offset - normalizedOffset })
      }
      if (paragraphPoints && paragraphPoints.length >= 2) {
        node = output.paragraphFrame(node, paragraphPoints)
      }
      normalizedOffset = end
    }
    normalizedRoot.push(node)
  }

  const flushParagraph = () => {
    if (currentParagraph.length > 0) {
      appendNormalized(createNode('paragraph', '', currentParagraph))
      currentParagraph = []
    }
  }

  for (const child of root) {
    // GreenNode.kind is a widened `string`; the kind vocabulary is shared with
    // NodeKind and every value reaching here came from tagToNodeKind().
    // `discarded_tag` viaja suelto igual que `empty_line`: es un tramo de
    // fuente que no se ve, y envolverlo en un párrafo dejaba un `<span>` vacío
    // en el render por cada cierre descartado.
    //
    // `discarded_box_close` (osu! pairing únicamente, ver la rama de arriba)
    // NO entra aquí a propósito, a diferencia de `discarded_tag`: a
    // diferencia de un cierre trasnochado que ya viene pegado a un límite de
    // bloque real, un `[/box]`/`[/spoilerbox]` huérfano puede caer en medio
    // de texto corrido (`"hola[/box] mundo"`), y forzar un flush ahí partía
    // ese texto en dos `paragraph` cuando osu! real lo muestra como una sola
    // corrida ("hola mundo"). Queda inline — invisible igual, HTMLRenderer
    // se encarga de comerse los saltos a su alrededor vía `NEWLINE_RULES`.
    if (breaksParagraph(output.kind(child))) {
      flushParagraph()
      appendNormalized(child)
    } else {
      currentParagraph.push(child)
    }
  }
  flushParagraph()

  // The root spans the whole source, always. It used to be derived from its
  // children (`root[0].start` … `last.end`), which meant that anything the
  // parser dropped — an orphaned closing tag, most commonly — silently
  // shrank the document. Every token now lands somewhere in the tree, so the
  // children genuinely cover `[0..source.length]` and the root can say so.
  const green = createNode('document', '', normalizedRoot, 0, 0, -1, documentPoints !== undefined && !resume)
  if (documentPoints) {
    if (resume) {
      resume.points.length = 0
      for (const point of documentPoints) resume.points.push(point)
    } else return output.frame(green, '', documentPoints)
  }
  return green
}

export function breaksParagraph(kind: string): boolean {
  return isBlockKind(kind as NodeKind) || kind === 'empty_line' || kind === 'discarded_tag'
}

/**
 * Full parse: BBCode text → GreenNode.
 *
 * Convenience function that combines the lexer and parser.
 * BBCodeDocumentModel internally uses createBBCodeScanner() + parseTokensToGreen() directly.
 *
 * Usage:
 *   import { parseBBCode } from '../BBCode/Parser'
 *   const tree = parseBBCode('[b]Hello[/b]')
 */
export function parseBBCode(source: string, options: ParseOptions = {}): GreenNode {
  return parseTokensToGreen(
    createBBCodeScanner(source, { pairing: options.pairing, reuseToken: options.pairing !== 'osu' }),
    source,
    options,
  )
}
