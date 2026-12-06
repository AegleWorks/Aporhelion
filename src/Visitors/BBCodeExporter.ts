/**
 * DocumentEngine — BBCodeExporter
 *
 * Exports the Document Model / Red Tree back to BBCode text.
 * This is how the internal representation becomes editable text.
 *
 * Uses the TagRegistry to determine how each node serializes.
 * Plugins can register custom serializers for custom tags.
 */

import { RedNode, isRedTreeMutated } from '../Syntax/RedNode'
import {
  isResidentLiteral, residentRedAtRow, residentRowReader, residentRowsOfKinds, residentSyntaxFor, type ResidentSyntax,
} from '../Syntax/ResidentSyntax'
import {
  GREEN_FLAG_HAS_DOLLAR,
  GREEN_FLAG_HAS_SAME_NAME_NEST,
  GREEN_FLAG_NON_CANONICAL_EXPORT,
  type GreenNode,
} from '../Syntax/GreenNode'
import { Visitor } from './Visitor'
import type { VisitorContext } from './Visitor'
import { TagRegistry, extractTextContent, segmentsToBBCode, type TagDefinition } from '../Model/TagRegistry'
import { clampFontSizeValue } from '../Utils/FontSizeLimits'
import { OsuSemanticModel } from '../Semantic/osu/OsuSemanticModel'
import { residentOsuNewlines } from '../Semantic/osu/ResidentOsuNewlines'
import { parseNativeBBCode } from '../BBCode/NativeBBCodeSyntax'
import { readTagAttrs } from '../Lexer/BBCodeLexer'
import { boxTitleAttributes, extractGreenNodeMetadata } from '../BBCode/BBCodeToGreenNode'
import { residentTitleSyntax } from '../BBCode/ResidentTitle'
import {
  evaluateEffect, parseEffectParams, stringifyEffectParams, GRADIENT_DEFAULTS, type EffectKind, type EffectParams,
  type StyledSegment,
} from '../Utils/EffectMath'
import { resolveEditConflicts } from '../Edits/EditPlan'
import { applyEditsToSource } from '../Edits/applyEdits'
import { FlattenOsuNestingRule } from '../Edits/Rules/flattenOsuNesting'
import { mayHaveSameNameNesting } from './sameNameNestingGate'
import {
  toTokenResolver,
  resolveTokenValue,
  type TokenResolverFn,
  type TokenSource,
} from '../Tokens'

/**
 * Export target for BBCodeExporter.
 * - 'osu': Expands Miliastry/Lyne-native tags into osu!-compatible BBCode.
 * - 'miliastry': Preserves Miliastry-native tags as-is for round-trip editing.
 * - 'lyne': Preserves Lyne-native tags as-is for round-trip editing.
 */
export type ExportTarget = 'osu' | 'miliastry' | 'lyne'

export interface BBCodeExporterOptions {
  registry?: TagRegistry
  target?: ExportTarget
  tokens?: TokenSource
  resolveTokens?: boolean
}

export type BBCodeExportOptions = {
  target?: ExportTarget
  tokens?: TokenSource
  resolveTokens?: boolean
  /**
   * Optional exact source string backing `root`. When provided and the Green
   * tree proves zero export rewrites apply, `export()` returns `source` in O(1)
   * without materializing Red nodes or walking the tree.
   */
  source?: string
}

/**
 * Referencia a un token de diseño dentro de un texto: `$nombre`.
 *
 * A nivel de módulo porque el sitio caliente es la rama de nodo TEXTO, la
 * clase de nodo más frecuente de cualquier documento: un literal de expresión
 * regular ahí dentro construye un `RegExp` por nodo. Había además tres copias
 * idénticas del mismo patrón repartidas por el fichero.
 */
const TOKEN_REF_RE = /\$([\p{L}_][\p{L}\p{M}\p{N}_-]*)/gu

/** Sustituye cada `$token` por su valor; deja intacto el que no resuelva. */
function expandTokenRefs(text: string, resolve: TokenResolverFn): string {
  // `indexOf` antes que `replace`: la inmensa mayoría de los textos no lleva
  // ningún `$`, y así no se pone en marcha el motor de expresiones regulares.
  if (text.indexOf('$') === -1) return text
  return text.replace(TOKEN_REF_RE, (match, name: string) => {
    const resolved = resolve(name) ?? resolve(match)
    return resolved !== undefined ? resolved : match
  })
}

/**
 * Only exports with potential same-name nesting need an osu! reparse.
 * The parser's closed rows are enough to plan the edits. Dropped blocks
 * consult the same newline rules the renderer uses.
 */
function flattenOsuUnsupportedNesting(source: string): string {
  if (!source || !mayHaveSameNameNesting(source)) return source
  let proposed
  try {
    const { arena, root } = parseNativeBBCode(source, { dialect: 'osu' })
    proposed = new FlattenOsuNestingRule().runNative(arena, root, source)
  } catch {
    return source
  }
  if (proposed.length === 0) return source
  const plan = resolveEditConflicts(proposed, source.length)
  return applyEditsToSource(source, plan.accepted)
}

// Module-level on purpose: `exportChildren` runs once per node with children,
// and closures created there were a measurable share of a full export.
function isNewlineKind(n: RedNode): boolean {
  return n.kind === 'spacing' || n.kind === 'empty_line'
}

/** Miliastry-native effect tags that osu! doesn't support natively */
const MILIASTRY_INTERNAL_TAGS = new Set(['gradient', 'grow', 'sinewave', 'rainbow', 'paint', 'composition'])

/**
 * Kinds whose text is a URL, code or markup rather than prose: an effect
 * painting its segments onto its children leaves these alone, or
 * `[gradient][img]url[/img][/gradient]` would colour the URL letter by letter.
 * `[c]` is painted: osu! parses tags inside it, so a gradient over inline
 * code becomes one `[c]` of coloured letters, one pill instead of one per letter.
 */
const UNPAINTED_KINDS = new Set(['image', 'video', 'audio', 'imagemap', 'svg', 'code'])

/**
 * An effect being painted onto its children (see `paintChildren`): the
 * effect's whole text, the segment each of its characters falls in, and how
 * far the export has consumed it.
 */
interface PaintState {
  text: string
  segments: StyledSegment[]
  segmentOf: Uint32Array
  cursor: number
}

function createPaintState(text: string, segments: StyledSegment[]): PaintState | null {
  const segmentOf = new Uint32Array(text.length)
  let at = 0
  for (let i = 0; i < segments.length; i++) {
    const length = segments[i].text.length
    if (!text.startsWith(segments[i].text, at)) return null
    segmentOf.fill(i, at, at + length)
    at += length
  }
  return at === text.length ? { text, segments, segmentOf, cursor: 0 } : null
}

/** Skip line breaks carried by separate syntax nodes when locating the next text run. */
function alignPaintCursor(paint: PaintState, text: string): boolean {
  if (text.length === 0 || paint.text.startsWith(text, paint.cursor)) return true
  let cursor = paint.cursor
  while (cursor < paint.text.length && paint.text.charCodeAt(cursor) === 0x0a) {
    cursor++
    if (paint.text.startsWith(text, cursor)) {
      paint.cursor = cursor
      return true
    }
  }
  return false
}

function paintText(paint: PaintState, text: string): string {
  if (!alignPaintCursor(paint, text)) return text
  let out = ''
  let i = 0
  while (i < text.length) {
    const index = paint.segmentOf[paint.cursor + i]
    const segment = paint.segments[index]
    let end = i + 1
    while (end < text.length && paint.segmentOf[paint.cursor + end] === index) end++
    const run = text.slice(i, end)
    if (segment.color !== undefined) out += `[color=${segment.color}]${run}[/color]`
    else if (segment.size !== undefined) out += `[size=${segment.size}]${run}[/size]`
    else out += run
    i = end
  }
  paint.cursor += text.length
  return out
}

/** A box title that holds an effect, which osu! would publish as literal tags. */
function titleNeedsExport(titleNodes: readonly RedNode[]): boolean {
  const stack = [...titleNodes]
  while (stack.length > 0) {
    const n = stack.pop()!
    if (MILIASTRY_INTERNAL_TAGS.has(n.kind) || MILIASTRY_ONLY_TAGS.has(n.kind) || LYNE_ONLY_TAGS.has(n.kind)) return true
    for (const c of n.children) stack.push(c)
  }
  return false
}

/**
 * Tags que existen SOLO en Miliastry (registrados en el TagRegistry) y que
 * osu! NO renderiza. Si un usuario pega `[shadow]`/`[zalgo]`/etc. en osu!,
 * el texto sale roto (los corchetes se ven literalmente). Cuando el target
 * es 'osu', estos tags se DEGRADAN a su contenido plano: mejor perder el
 * efecto que romper la userpage. El target 'miliastry' los conserva.
 */
/**
 * The metadata the node's own attribute text parses to — what it held when
 * it came out of the source. Comparing it with the live metadata tells an
 * attribute an editor changed (write it from the metadata) from one nobody
 * touched (keep the author's spelling).
 */
function attributeAsParsed(node: RedNode): Record<string, unknown> {
  return extractGreenNodeMetadata(node.green)
}

/**
 * Effect metadata as `stringifyEffectParams` should read it. The parser keeps
 * the colour list twice — `colors`, and `stops` with positions — and the
 * stops win when written; an editor that sets new `colors` leaves the old
 * stops behind, so stops that no longer match the colours are dropped.
 */
function effectParamsOf(metadata: Record<string, unknown>): EffectParams {
  const params = metadata as EffectParams
  const colors = params.colors
  const stops = params.stops
  if (!Array.isArray(colors) || !Array.isArray(stops)) return params
  const same = stops.length === colors.length && stops.every((stop, i) => stop.color === colors[i])
  if (same) return params
  const { stops: _stale, ...rest } = params
  return rest as EffectParams
}

/**
 * A set nobody can change at runtime: these tables decide what every export
 * in the process degrades, so a stray `.delete('font')` anywhere changed osu!
 * export for everyone. Reading is unchanged (`has`, iteration).
 */
class FrozenSet<T> extends Set<T> {
  private sealed = false
  constructor(values: Iterable<T>) {
    super(values)
    this.sealed = true
  }
  override add(value: T): this {
    if (this.sealed) throw new TypeError('This tag set is read-only')
    return super.add(value)
  }
  override delete(_value: T): boolean {
    throw new TypeError('This tag set is read-only')
  }
  override clear(): void {
    throw new TypeError('This tag set is read-only')
  }
}

export const MILIASTRY_ONLY_TAGS: ReadonlySet<string> = new FrozenSet([
  'font', 'zalgo', 'aesthetic', 'sparkle', 'bubble', 'flower', 'svg', 'group',
  'profilecard', 'beatmap', 'progress', 'divider', 'score', 'composition', 'pane',
])

export const LYNE_ONLY_TAGS: ReadonlySet<string> = new FrozenSet([
  'boxw', 'wnotice', 'tables', 'table_row', 'table_col', 'table_th', 'gallery', 'columns',
  'separator', 'scroll', 'sup', 'sub', 'abbr', 'mark', 'kbd', 'tooltip', 'flip',
  'raw', 'plain', 'guild', 'map', 'align', 'effect', 'anim', 'container', 'style_tag',
  'neon', 'shimmer', 'glitch', 'typewriter', 'wave', 'fire', 'ice', 'ghost', 'glow',
  'outline', 'emboss', 'engrave', 'pulse', 'bounce', 'shake', 'levitate', 'fade-in', 'fade-out',
  'card', 'glass', 'neon-box', 'square', 'row', 'col', 'th',
])

/**
 * kind → BBCode tag name, in the osu! spelling (`centre`, `youtube`).
 *
 * Module-level on purpose: this used to be an object literal inside
 * `kindToTagName`, which allocated a fresh 30-key object for every node of
 * every export. Note it is NOT interchangeable with `nodeKindToTag` from
 * `BBCodeToGreenNode` — that map inverts the parser's table, where the last
 * spelling registered wins (`center`), while exports must emit osu!'s.
 */
const KIND_TO_TAG_NAME: Record<string, string> = {
  bold: 'b',
  italic: 'i',
  underline: 'u',
  strikethrough: 's',
  color: 'color',
  font_size: 'size',
  font: 'font',
  inline_code: 'c',
  code: 'code',
  spoiler: 'spoiler',
  center: 'centre',
  left: 'left',
  right: 'right',
  heading: 'heading',
  notice: 'notice',
  wnotice: 'wnotice',
  url: 'url',
  email: 'email',
  profile: 'profile',
  guild: 'guild',
  map: 'map',
  image: 'img',
  video: 'youtube',
  audio: 'audio',
  imagemap: 'imagemap',
  quote: 'quote',
  spoilerbox: 'spoilerbox',
  box: 'box',
  boxw: 'boxw',
  list: 'list',
  list_item: '*',
  zalgo: 'zalgo',
  aesthetic: 'aesthetic',
  sparkle: 'sparkle',
  bubble: 'bubble',
  flower: 'flower',
  gradient: 'gradient',
  grow: 'grow',
  rainbow: 'rainbow',
  sinewave: 'sinewave',
  paint: 'paint',
  align: 'align',
  tables: 'tables',
  table_row: 'row',
  table_col: 'col',
  table_th: 'th',
  row: 'row',
  col: 'col',
  th: 'th',
  gallery: 'gallery',
  columns: 'columns',
  separator: 'separator',
  scroll: 'scroll',
  sup: 'sup',
  sub: 'sub',
  abbr: 'abbr',
  mark: 'mark',
  kbd: 'kbd',
  tooltip: 'tooltip',
  flip: 'flip',
  raw: 'raw',
  plain: 'plain',
  effect: 'effect',
  anim: 'anim',
  container: 'container',
  style_tag: 'style',
  neon: 'neon',
  shimmer: 'shimmer',
  glitch: 'glitch',
  typewriter: 'typewriter',
  wave: 'wave',
  fire: 'fire',
  ice: 'ice',
  ghost: 'ghost',
  glow: 'glow',
  outline: 'outline',
  emboss: 'emboss',
  engrave: 'engrave',
  pulse: 'pulse',
  bounce: 'bounce',
  shake: 'shake',
  levitate: 'levitate',
  'fade-in': 'fade-in',
  'fade-out': 'fade-out',
  card: 'card',
  glass: 'glass',
  'neon-box': 'neon-box',
  square: 'square',
  profilecard: 'profilecard',
  beatmap: 'beatmap',
  progress: 'progress',
  divider: 'divider',
  score: 'score',
  composition: 'composition',
  pane: 'pane',
}


/**
 * Whether a parsed attribute actually carries a value worth re-emitting.
 *
 * The parser stores an empty string for the attribute of a bare tag, so a
 * plain `[box]` arrives here with `rawTitle: ''` rather than `undefined`.
 * The guards below used to test `!== undefined`, which an empty string
 * passes — exporting `[box]` as `[box=]` and `[quote]` as `[quote=""]`.
 * Both are corruption, not normalization: bare boxes and quotes are
 * ordinary BBCode and must round-trip untouched.
 */
function hasAttrValue(value: unknown): boolean {
  return value !== undefined && value !== null && String(value) !== ''
}

/**
 * Expande un cuerpo hexadecimal a los 6 dígitos que exige osu, o `null` si no
 * es un hex de longitud reconocible (3, 4, 6 u 8).
 *
 * El canal alfa se descarta a propósito: osu no soporta transparencia en
 * ninguna forma, así que la alternativa a perderlo es publicar un `[color=…]`
 * que su parser rechaza y deja como texto literal en la página.
 */
function expandHexForOsu(body: string): string | null {
  // La longitud se mira antes que los dígitos, y los dígitos a mano: este
  // camino corre una vez por `[color]`, y en páginas con degradados eso son
  // decenas de miles de veces por exportación. El regex `^[0-9a-fA-F]+$` era
  // ~1 ms del export a osu! sobre el fixture de 547 KB.
  const length = body.length
  if (length !== 3 && length !== 4 && length !== 6 && length !== 8) return null
  for (let i = 0; i < length; i++) {
    const c = body.charCodeAt(i)
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))) return null
  }
  switch (length) {
    case 3:
      return body[0] + body[0] + body[1] + body[1] + body[2] + body[2]
    case 4:
      // RGBA corto: expandimos RGB y tiramos el alfa.
      return body[0] + body[0] + body[1] + body[1] + body[2] + body[2]
    case 6:
      // Ya es legal: se devuelve tal cual, sin tocar mayúsculas del autor.
      return body
    case 8:
      // RGBA largo: los dos últimos dígitos son el alfa.
      return body.slice(0, 6)
    default:
      return null
  }
}

/**
 * `target` decide si además de convertir `rgb()` hay que adaptar el hex a la
 * gramática de osu (`BBCodeForDB::parseColour`), que sólo acepta `#` + 6
 * dígitos hex o una secuencia puramente alfabética. Para 'miliastry' y 'lyne'
 * el comportamiento es el de siempre: no se reescribe nada.
 */
function normalizeColorToHex(color: string, target: ExportTarget = 'miliastry'): string {
  if (!color) return color
  const trimmed = color.trim()
  // Un hex ya es canónico: bajarlo a minúsculas reescribía `[color=#FF0000]`
  // del autor en cada exportación, y `Analysis/RoundTrip` fija lo contrario.
  if (trimmed.startsWith('#')) {
    if (target !== 'osu') return trimmed
    const expanded = expandHexForOsu(trimmed.slice(1))
    return expanded === null ? trimmed : `#${expanded}`
  }

  const rgbMatch = trimmed.match(/^rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i)
  if (rgbMatch) {
    const r = parseInt(rgbMatch[1], 10).toString(16).padStart(2, '0')
    const g = parseInt(rgbMatch[2], 10).toString(16).padStart(2, '0')
    const b = parseInt(rgbMatch[3], 10).toString(16).padStart(2, '0')
    return `#${r}${g}${b}`.toLowerCase()
  }

  // Hex desnudo: osu exige el `#`, así que `ff0000` se publicaría roto. Sólo
  // lo tratamos como hex si trae algún dígito; una palabra puramente
  // alfabética (`red`, y también `beef`, que es hex válido) ya matchea la
  // alternativa alfabética de osu y no hay que tocarla.
  if (target === 'osu' && /\d/.test(trimmed)) {
    const expanded = expandHexForOsu(trimmed)
    if (expanded !== null) return `#${expanded}`
  }

  return trimmed
}

export class BBCodeExporter extends Visitor<string> {
  private registry: TagRegistry
  private depth: number = 0
  private target: ExportTarget
  private tokens?: TokenSource
  private tokenResolver?: TokenResolverFn
  private explicitResolveTokens?: boolean
  /**
   * El resolvedor a aplicar en ESTE recorrido, o `null` si no hay expansión.
   *
   * Se decide una vez en `visit`, no por nodo: `shouldResolveTokens()` da la
   * misma respuesta para todo el documento, y se estaba llamando en la rama
   * de nodo texto, la más frecuente que hay.
   */
  private expandTokens: TokenResolverFn | null = null
  /** Set while an effect paints its segments onto its children. */
  private paint: PaintState | null = null
  /** Structural-sharing cache of serialized `'group'` subtrees (Studio color/effect runs). */
  private groupExportCacheOsu = new WeakMap<GreenNode, string>()
  private groupExportCacheMiliastry = new WeakMap<GreenNode, string>()

  /**
   * What the tree being exported means under osu!'s rules — the ONE place the
   * stranded-closer newline budget lives (`Semantic/osu`). `BBCodeExporter`
   * never repeats that table: a `discarded_tag`/`discarded_box_close` leaf's
   * own bracket never survives export (see `exportNode`'s first line), so
   * nothing is left in the exported text to do the eating osu!'s render did
   * invisibly — `exportChildren` asks the model which of a dropped ghost's
   * neighbour newlines osu! swallowed, and drops those same newlines as
   * literal text instead. One model per `visit()`: a model answers for one
   * tree snapshot, and it is built only when a ghost actually shows up.
   */
  private semantic: OsuSemanticModel | null = null

  private semanticModel(): OsuSemanticModel {
    if (this.semantic === null) {
      // The model's dialect follows the renderer's constructor default:
      // 'osu' and 'lyne' are exact, every other target reads as 'miliastry'.
      const dialect = this.target === 'osu' || this.target === 'lyne' ? this.target : 'miliastry'
      this.semantic = new OsuSemanticModel(dialect)
    }
    return this.semantic
  }

  constructor(
    registryOrOptions?: TagRegistry | BBCodeExporterOptions,
    target: ExportTarget = 'osu',
    options?: BBCodeExporterOptions | { tokens?: TokenSource; resolveTokens?: boolean },
  ) {
    super()
    if (registryOrOptions && !(registryOrOptions instanceof TagRegistry) && !('get' in registryOrOptions)) {
      const opts = registryOrOptions as BBCodeExporterOptions
      this.registry = opts.registry ?? new TagRegistry()
      this.target = opts.target ?? 'osu'
      this.tokens = opts.tokens
      this.tokenResolver = toTokenResolver(opts.tokens)
      this.explicitResolveTokens = opts.resolveTokens
    } else {
      this.registry = (registryOrOptions as TagRegistry) ?? new TagRegistry()
      this.target = target
      if (options) {
        this.tokens = options.tokens
        this.tokenResolver = toTokenResolver(options.tokens)
        this.explicitResolveTokens = options.resolveTokens
      }
    }
  }

  /**
   * Set the export target. Controls how Miliastry-native tags are serialized.
   */
  setTarget(target: ExportTarget): void {
    this.target = target
  }

  setTokens(tokens?: TokenSource): void {
    this.tokens = tokens
    this.tokenResolver = toTokenResolver(tokens)
  }

  getTokens(): TokenSource | undefined {
    return this.tokens
  }

  getTokenResolver(): TokenResolverFn | undefined {
    return this.tokenResolver
  }

  private shouldResolveTokens(): boolean {
    if (this.explicitResolveTokens !== undefined) {
      return this.explicitResolveTokens
    }
    return this.target === 'osu'
  }

  /**
   * Export a RedNode tree to BBCode.
   */
  visit(node: RedNode, context?: VisitorContext): string {
    if (context) this.context = context
    this.beginExport()
    return this.exportNode(node)
  }

  private beginExport(): void {
    this.depth = 0
    this.semantic = null
    this.paint = null
    this.expandTokens =
      this.tokenResolver !== undefined && this.shouldResolveTokens() ? this.tokenResolver : null
  }

  /**
   * Export the entire document to BBCode.
   * Optionally override the export target or options for this specific call.
   *
   * For THIS call only: the overrides are applied to the instance for the
   * walk and put back afterwards. They used to stay, so the next plain
   * `export(root)` on the same exporter quietly ran under the previous call's
   * target. `setTarget`/`setTokens` are the persistent setters.
   */
  export(
    root: RedNode,
    targetOrOptions?: ExportTarget | BBCodeExportOptions,
    options?: BBCodeExportOptions,
  ): string {
    const saved = {
      target: this.target,
      tokens: this.tokens,
      tokenResolver: this.tokenResolver,
      explicitResolveTokens: this.explicitResolveTokens,
    }
    const overrideTokens = (tokens: TokenSource | undefined): void => {
      this.tokens = tokens
      this.tokenResolver = toTokenResolver(tokens)
    }
    let sourceOpt: string | undefined
    try {
      if (typeof targetOrOptions === 'string') {
        this.target = targetOrOptions
        if (options?.tokens !== undefined) overrideTokens(options.tokens)
        if (options?.resolveTokens !== undefined) this.explicitResolveTokens = options.resolveTokens
        sourceOpt = options?.source
      } else if (targetOrOptions && typeof targetOrOptions === 'object') {
        if (targetOrOptions.target !== undefined) this.target = targetOrOptions.target
        if (targetOrOptions.tokens !== undefined) overrideTokens(targetOrOptions.tokens)
        if (targetOrOptions.resolveTokens !== undefined) this.explicitResolveTokens = targetOrOptions.resolveTokens
        sourceOpt = targetOrOptions.source
      }

      const green = root.green
      const flags = green ? green.syntaxFlags : GREEN_FLAG_NON_CANONICAL_EXPORT
      const unmutated = Boolean(green) && !isRedTreeMutated(root) && this.registry.customTags() === null
      const expandingTokens = this.tokenResolver !== undefined && this.shouldResolveTokens()
      const canPassthrough =
        unmutated &&
        (flags & GREEN_FLAG_NON_CANONICAL_EXPORT) === 0 &&
        (!expandingTokens || (flags & GREEN_FLAG_HAS_DOLLAR) === 0)
      if (!canPassthrough && unmutated && green && sourceOpt?.length === green.width) {
        const syntax = residentSyntaxFor(root)
        if (syntax && isResidentLiteral(syntax) && (!expandingTokens || (flags & GREEN_FLAG_HAS_DOLLAR) === 0)) {
          return sourceOpt.replace(/\r\n?/g, '\n')
        }
        if (syntax) {
          this.beginExport()
          const raw = exportResidentFormatting(syntax, sourceOpt, this.target, this.expandTokens, row => {
            const projected = residentRedAtRow(root, row)
            return projected ? this.exportNode(projected) : undefined
          }, row => {
            const projected = residentRedAtRow(root, row)
            return projected ? this.getTagAttributes(projected) : undefined
          })
          if (raw !== undefined) return this.target === 'osu' ? flattenOsuUnsupportedNesting(raw) : raw
        }
      }
      const needsFlattenCheck =
        this.target === 'osu' &&
        (!unmutated || (flags & (GREEN_FLAG_NON_CANONICAL_EXPORT | GREEN_FLAG_HAS_SAME_NAME_NEST)) !== 0)

      // When serialization would reproduce the source, avoid the Red walk
      // even if osu! still has to flatten nesting in that exact text.
      const raw = canPassthrough && sourceOpt !== undefined && sourceOpt.length === green.width
        ? sourceOpt
        : this.visit(root)
      // osu! cannot nest a tag inside an identical one (see
      // `Edits/Rules/flattenOsuNesting.ts`'s doc comment and the
      // `quasar-nested-color-is-supported` memory) — every other target is
      // untouched, so this can never change what the default preview shows.
      return needsFlattenCheck ? flattenOsuUnsupportedNesting(raw) : raw
    } finally {
      this.target = saved.target
      this.tokens = saved.tokens
      this.tokenResolver = saved.tokenResolver
      this.explicitResolveTokens = saved.explicitResolveTokens
    }
  }

  /**
   * Exporta los hijos directos y los concatena.
   *
   * Reemplaza el `children.map(...).join('')`, que asignaba un cierre y un
   * array intermedio de N cadenas en cada nivel del árbol. `HTMLRenderer`
   * hizo este mismo cambio y dejó la nota; el exportador se quedó atrás, y es
   * el camino que corre bajo un límite de 60.000 caracteres.
   */
  /**
   * A `discarded_tag`/`discarded_box_close` ghost's own bracket never
   * reaches the exported text (`exportNode`'s first line drops it outright —
   * a stray closer that closed nothing must not come back as a live tag on
   * the next parse). osu's render still spent that ghost's own newline
   * budget invisibly, though, so a newline this pass left untouched would
   * surface as a `<br>` the default preview never showed.
   *
   * The naive fix — drop every newline the render swallowed near a ghost —
   * double-spends. Ghosts contribute zero bytes to the export, so a REAL
   * closer that used to sit behind one or more ghosts can end up genuinely,
   * byte-adjacent to newlines that ghost used to buffer it from; that real
   * closer's grammar has no memory of the ghost, so once osu re-parses the
   * exported text it spends its OWN `afterClose` budget against whatever is
   * next to it now, for free — whether this method drops anything or not.
   * Explicitly dropping a newline the render swallowed only because a ghost
   * ATE IT ITSELF (rather than one that just happened to sit past a
   * NATURALLY-still-swallowed seam) eats it a second time, and shifts every
   * following newline one slot closer to that real closer's reach too
   * (measured on `docs/ai/examples/perfil sarou.txt`: a `[heading]` ghost's
   * own budget explicitly dropped its one newline, and the real `[centre]`
   * it used to stand in front of then ate the NEXT one for free, erasing a
   * line break the default preview keeps).
   *
   * So this walks children in MERGED REGIONS — a maximal run of
   * `spacing`/`empty_line`/`discarded_tag`/`discarded_box_close` nodes
   * bounded by real content on both sides, since consecutive ghosts
   * contribute no bytes and their surrounding newline runs physically
   * concatenate in the export the instant those ghosts vanish — and asks two
   * separate questions per region: how many of its newlines, from the
   * START, will the nearest REAL closer before it eat for free after
   * export (`naturalCount`, from the SAME `NEWLINE_RULES` table via
   * {@link OsuSemanticModel.closingBudget}); and, per newline, did osu's render
   * swallow it at all ({@link OsuSemanticModel.isNewlineSwallowed}, the
   * exact verdict the default preview used). Only a swallowed newline PAST
   * `naturalCount` needs dropping here — one within it is already spoken
   * for, and dropping it too would just shove the next one into the reach
   * that free consumption leaves behind.
   */
  private exportChildren(node: RedNode): string {
    const children = node.children

    let out = ''
    // The node before the current region. Its closing budget is only needed
    // when a ghost follows, which is rare, so it is resolved lazily: asking
    // the model for every child made the whole export ~4× slower.
    let pendingRealChild: RedNode | null = null
    let i = 0
    while (i < children.length) {
      const child = children[i]
      const kind = child.kind
      if (kind === 'spacing' || kind === 'empty_line' || kind === 'discarded_tag' || kind === 'discarded_box_close') {
        // One read of `kind` per child and no array for the region: this loop
        // sees every newline between two texts, and slicing each region just
        // to look for a ghost was a steady allocation on every export.
        const regionStart = i
        let hasGhost = false
        while (i < children.length) {
          const regionKind = children[i].kind
          if (regionKind === 'discarded_tag' || regionKind === 'discarded_box_close') hasGhost = true
          else if (regionKind !== 'spacing' && regionKind !== 'empty_line') break
          i++
        }

        // No ghost anywhere in this region: nothing was dropped from the
        // exported text here, so there is nothing for a real tag to newly
        // re-claim either — leave every newline exactly as `exportNode`
        // always has. This is the ordinary, non-crossing case
        // `quasar-exporter-no-trivia` promises byte-for-byte: touching it
        // broke `RoundTrip.test.ts` (`[centre]\n[color=…]` lost its
        // newline, because `center`'s own `afterOpen` rule alone made
        // `isNewlineSwallowed` true with no ghost involved at all).
        if (!hasGhost) {
          for (let j = regionStart; j < i; j++) out += this.exportNode(children[j]) // 'spacing'/'empty_line' → '\n'
          pendingRealChild = null
          continue
        }

        out += this.exportGhostNewlines(children.slice(regionStart, i).filter(isNewlineKind), pendingRealChild)
        pendingRealChild = null
        continue
      }

      out += this.exportNode(child)
      pendingRealChild = child
      i++
    }
    return out
  }

  private exportGhostNewlines(newlines: readonly RedNode[], previous: RedNode | null): string {
    const semantic = this.semanticModel()
    const naturalCount = previous ? semantic.closingBudget(previous)?.afterClose ?? 0 : 0
    let out = ''
    for (let i = 0; i < newlines.length; i++) {
      if (i < naturalCount || !semantic.isNewlineSwallowed(newlines[i])) out += '\n'
    }
    return out
  }

  /**
   * Export an effect's children with its segments painted onto their text.
   * `null` when the segments do not spell the children's text, so the caller
   * can fall back to the plain segments.
   */
  private paintChildren(node: RedNode, segments: StyledSegment[], text = extractTextContent(node)): string | null {
    const paint = createPaintState(text, segments)
    if (!paint) return null
    const outer = this.paint
    this.paint = paint
    try {
      return this.exportChildren(node)
    } finally {
      this.paint = outer
    }
  }

  private exportNode(node: RedNode): string {
    // Un cierre que no cerró nada no vuelve al source. Escribirlo hacía que el
    // siguiente parseo lo leyera otra vez como etiqueta viva, y el documento no
    // convergía al reexportarlo.
    if (node.kind === 'discarded_tag' || node.kind === 'discarded_box_close') return ''

    // Inside a painted effect, a nested effect paints itself and media/code
    // keep their text verbatim. Either way their characters are part of the
    // outer effect's text, so its cursor moves past them.
    if (this.paint !== null && (UNPAINTED_KINDS.has(node.kind) || MILIASTRY_INTERNAL_TAGS.has(node.kind))) {
      const outer = this.paint
      this.paint = null
      try {
        return this.exportNode(node)
      } finally {
        this.paint = outer
        const skipped = extractTextContent(node)
        if (alignPaintCursor(outer, skipped)) {
          outer.cursor += skipped.length
        }
      }
    }

    // Text nodes
    if (node.kind === 'text') {
      let out: string
      if (this.paint !== null) {
        out = paintText(this.paint, node.text)
      } else {
        out = node.text
        if (this.expandTokens !== null) out = expandTokenRefs(out, this.expandTokens)
      }
      const style = node.metadata?.style as Record<string, string> | undefined
      if (style) {
        // Envolvemos desde adentro hacia afuera (o al revés, no importa mucho para osu)
        if (style.fontWeight === 'bold') out = `[b]${out}[/b]`
        if (style.fontStyle === 'italic') out = `[i]${out}[/i]`
        if (style.textDecoration === 'underline') out = `[u]${out}[/u]`
        if (style.textDecoration === 'line-through') out = `[s]${out}[/s]`
        if (style.color) {
          let col = style.color
          if (this.shouldResolveTokens() && col.startsWith('$')) {
            col = resolveTokenValue(col, this.tokenResolver)
          }
          out = `[color=${normalizeColorToHex(col, this.target)}]${out}[/color]`
        }
        if (style.fontSize) {
          let size = style.fontSize
          if (this.shouldResolveTokens() && size.startsWith('$')) {
            size = resolveTokenValue(size, this.tokenResolver)
          }
          out = `[size=${clampFontSizeValue(size, this.target)}]${out}[/size]`
        }
        // Se pueden seguir sumando estilos dinámicos
      }
      return out
    }

    // Document root
    if (node.kind === 'document') {
      return this.exportChildren(node)
    }

    // Studio inline groups (`group` nodes wrapping compiled colour/size runs):
    // reuse serialized BBCode across slider drags whenever the immutable GreenNode
    // subtree is structurally shared and no contextual export state is active.
    if (node.kind === 'group') {
      if (
        this.paint === null &&
        this.expandTokens === null &&
        this.registry.customTags() === null &&
        (this.target === 'osu' || this.target === 'miliastry') &&
        !isRedTreeMutated(node)
      ) {
        const cache = this.target === 'osu' ? this.groupExportCacheOsu : this.groupExportCacheMiliastry
        const hit = cache.get(node.green)
        if (hit !== undefined) return hit
        const out = this.exportChildren(node)
        cache.set(node.green, out)
        return out
      }
      return this.exportChildren(node)
    }

    const tagDef = this.registry.getByKind(node.kind)
    // Custom tag handlers from registry
    // When target is 'miliastry', skip custom handlers for Miliastry-native tags
    // so they serialize as-is instead of expanding to osu!-compatible formats.
    if (tagDef?.toBBCode && !(this.target === 'miliastry' && MILIASTRY_INTERNAL_TAGS.has(node.kind))) {
      return tagDef.toBBCode({
        node,
        source: this.context.source,
        visitChildren: (n) => this.exportChildren(n),
        renderChild: () => ({ kind: 'text', text: '', children: [], props: {} }),
        paintChildren: (n, segments, text) => this.paintChildren(n, segments, text),
      })
    }

    // Tags Miliastry-only / Lyne-only: en target 'osu' se degradan a contenido plano para
    // que el BBCode generado SIEMPRE sea pegable en osu! sin tags rotos.
    if (this.target === 'osu' && (MILIASTRY_ONLY_TAGS.has(node.kind) || LYNE_ONLY_TAGS.has(node.kind))) {
      return node.children.map((c) => this.exportNode(c)).join('')
    }

    // Default BBCode serialization
    let tagName = this.kindToTagName(node.kind)
    // osu!'s heading regex is the bare tag (`\[heading](.*?)\[/heading]`);
    // `[heading=1]` does not match and the page publishes it as text. The
    // level is a Markdown/HTML notion osu! does not have.
    const attrs = this.target === 'osu' && node.kind === 'heading' ? '' : this.getTagAttributes(node)
    const content = this.exportChildren(node)

    if (!tagName) {
      if (node.kind === 'spacing') return '\n'
      if (node.kind === 'empty_line') return '\n'
      // Plugin tags: not in the builtin kind→tag table, but registered, so
      // they serialize under their registered name and round-trip. Strictly
      // limited to NON-builtin registrations — builtins missing from the
      // table (sinewave, rainbow, svg…) keep their existing content-only
      // serialization, which Studio flows depend on.
      if (tagDef && !this.registry.isBuiltin(tagDef.name)) {
        tagName = tagDef.name
      } else {
        return content
      }
    }

    if (this.target === 'osu') {
      // osu! solo sella `[spoilerbox]` desnudo (`BBCodeForDB::parseBox` lo
      // reemplaza con un `strtr` literal), así que uno con título se publicaba
      // como texto. `[box=Título]` produce exactamente el mismo spoilerbox con
      // ese título, que es lo que la vista previa ya enseña.
      if (node.kind === 'spoilerbox' && attrs !== '') {
        return `[box${attrs}]${content}[/box]`
      }
      // La gramática de imagemap de osu! (`BBCodeFromDB::parseImagemap`) exige
      // un salto justo después de `[imagemap]` y otro antes de `[/imagemap]`;
      // sin ellos el bloque entero sale como texto literal. Se añaden solo si
      // faltan, así que reexportar no los duplica.
      if (node.kind === 'imagemap' && content !== '') {
        const head = content.startsWith('\n') ? '' : '\n'
        const tail = content.endsWith('\n') ? '' : '\n'
        return `[${tagName}${attrs}]${head}${content}${tail}[/${tagName}]`
      }
    }

    if (node.kind === 'image' || node.kind === 'video' || node.kind === 'audio') {
      // image lleva su tamaño/modificador en el attr (`[img=400x300]url[/img]`)
      // y la URL en el contenido; video/audio usan el attr como src, así que
      // solo image debe re-emitir atributos.
      const mediaAttrs = node.kind === 'image' ? attrs : ''
      return `[${tagName}${mediaAttrs}]${content}[/${tagName}]`
    }

    const kindName: string = node.kind
    if (kindName === 'separator' || kindName === 'divider' || kindName === 'score' || kindName === 'br') {
      // Self-closing in both dialects. `[separator][/separator]` used to leave
      // the closer as literal text when re-imported. Trailing children (the
      // parser keeps collecting after a closer-less tag) are emitted as
      // siblings so no text is ever silently dropped.
      return `[${tagName}${attrs}]${content}`
    }
    if (kindName === 'list_item') {
      return `[*]${content}`
    }

    if (content === '' && !node.children.length) {
      if (kindName === 'list_item') return '[*]'
      return `[${tagName}${attrs}]${content}[/${tagName}]`
    }

    return `[${tagName}${attrs}]${content}[/${tagName}]`
  }

  private kindToTagName(kind: string): string | null {
    return KIND_TO_TAG_NAME[kind] ?? null
  }

  private getTagAttributes(node: RedNode): string {
    // For BBCode, attributes are in the node text or metadata
    if (node.metadata) {
      if (node.metadata.tagName) {
        const tag = this.registry.get(node.metadata.tagName as string)
        if (tag?.properties) {
          const parts: string[] = []
          for (const prop of tag.properties) {
            let val = node.metadata[prop.name]
            if (val !== undefined && val !== null) {
              if (this.shouldResolveTokens() && typeof val === 'string' && val.startsWith('$')) {
                val = resolveTokenValue(val, this.tokenResolver)
              }
              parts.push(`${prop.name}=${val}`)
            }
          }
          if (parts.length > 0) return `=${parts[0]}`
        }
      } else if (node.kind === 'font_size' && hasAttrValue(node.metadata.size)) {
        let size = String(node.metadata.size)
        if (this.shouldResolveTokens() && size.startsWith('$')) {
          size = resolveTokenValue(size, this.tokenResolver)
        }
        // The published page caps it anyway; export what it will actually show.
        return `=${clampFontSizeValue(size, this.target)}`
      } else if (node.kind === 'color' && hasAttrValue(node.metadata.color)) {
        let color = String(node.metadata.color)
        if (this.shouldResolveTokens() && color.startsWith('$')) {
          color = resolveTokenValue(color, this.tokenResolver)
        }
        return `=${normalizeColorToHex(color, this.target)}`
      } else if (node.kind === 'font' && hasAttrValue(node.metadata.font)) {
        let font = String(node.metadata.font)
        if (this.shouldResolveTokens() && font.startsWith('$')) {
          font = resolveTokenValue(font, this.tokenResolver)
        }
        return `=${font}`
      } else if (node.kind === 'url' && node.metadata.href !== undefined) {
        return `=${node.metadata.href}`
      } else if (node.kind === 'email' && hasAttrValue(node.metadata.href)) {
        // The parser prefixes the address with `mailto:`, so a bare `[email]`
        // arrives as exactly that prefix and nothing else — test the address.
        const address = (node.metadata.href as string).replace('mailto:', '')
        return address === '' ? '' : `=${address}`
      } else if (node.kind === 'quote') {
        // `metadata.source` is what an editor changes; the opener's own text
        // is what the author wrote. Unchanged, the author's spelling stays
        // (the fallback below); changed, the new source is written — and an
        // emptied one drops the attribute instead of resurrecting the old.
        const source = node.metadata.source
        const changed = source !== undefined && source !== attributeAsParsed(node).source
        if (hasAttrValue(source) || changed) {
          if (!hasAttrValue(source)) return ''
          let src = String(source)
          if (this.expandTokens !== null) src = expandTokenRefs(src, this.expandTokens)
          return `="${src}"`
        }
      } else if (node.kind === 'list') {
        // Same rule: `[list=a]`, `[list=i]` and stranger spellings keep their
        // text unless an editor flipped `ordered`.
        const ordered = node.metadata.ordered
        if (typeof ordered === 'boolean' && ordered !== attributeAsParsed(node).ordered) {
          return ordered ? '=1' : ''
        }
      } else if (node.kind === 'gradient') {
        // Every parameter, not only the colours: `axis`, `easing`, the
        // `at`/`of` that keep one ramp across per-letter tags… Unchanged
        // since the parse, the author's own spelling is kept byte for byte.
        // An effect's output (no attribute text at all) and an edited
        // gradient are written from their metadata, defaults left out.
        const written = stringifyEffectParams(effectParamsOf(node.metadata), GRADIENT_DEFAULTS)
        if (written !== stringifyEffectParams(effectParamsOf(attributeAsParsed(node)), GRADIENT_DEFAULTS)) {
          return written === '' ? '' : `=${written}`
        }
      } else if (node.kind === 'box' || node.kind === 'boxw' || node.kind === 'spoilerbox') {
        // `rawTitle` is the source spelling; `title` is the parsed one, which
        // falls back to a synthetic "Box"/"Spoiler" when the tag is bare. Only
        // the raw form can be trusted to reproduce the input, so it wins.
        const raw = node.metadata.rawTitle
        let titleVal = String((raw !== undefined ? raw : node.metadata.title) ?? '')
        if (this.expandTokens !== null) titleVal = expandTokenRefs(titleVal, this.expandTokens)
        // The title is an attribute, so the default serialization writes it
        // back as spelled. An effect in it (`[box=[gradient=…]T[/gradient]]`)
        // would then reach osu! as literal tags; export it like body text.
        const titleNodes = node.metadata.titleNodes as RedNode[] | undefined
        if (this.target === 'osu' && titleNodes && titleNodes.length > 0 && titleNeedsExport(titleNodes)) {
          const outer = this.paint
          this.paint = null
          try {
            titleVal = titleNodes.map((n) => this.exportNode(n)).join('')
          } finally {
            this.paint = outer
          }
        }
        // When an outer effect (`[gradient]`/`[rainbow]`) is painting across
        // the document, paint the box title with the gradient colour at this
        // position so box headers blend seamlessly into the page.
        if (this.target === 'osu' && this.paint !== null && titleVal !== '' && !/\[color=/i.test(titleVal)) {
          const p = this.paint
          if (p.segmentOf.length > 0) {
            let idx = p.cursor
            while (idx < p.text.length && (p.text.charCodeAt(idx) === 0x0A || p.text.charCodeAt(idx) === 0x20)) idx++
            if (idx >= p.segmentOf.length) idx = p.segmentOf.length - 1
            const paintColor = p.segments[p.segmentOf[idx]]?.color
            if (paintColor) titleVal = `[color=${paintColor}]${titleVal}[/color]`
          }
        }
        // `[box=Title:#hex]`: el color se guardó aparte en metadata; se vuelve
        // a añadir aquí para que el round-trip no pierda el sufijo.
        let color = node.metadata.color as string | undefined
        if (this.shouldResolveTokens() && color && color.startsWith('$')) {
          color = resolveTokenValue(color, this.tokenResolver)
        }
        // A bare `[box]` has neither, and must stay bare. `[box=]` is the one
        // empty title the author did write, so it keeps its `=`.
        if (titleVal === '' && !color) return node.metadata.emptyTitle === true ? '=' : ''
        return `=${titleVal}${color ? `:${color}` : ''}`
      } else if ((node.kind === 'notice' || node.kind === 'wnotice') && node.metadata.color !== undefined) {
        let color = String(node.metadata.color)
        if (this.shouldResolveTokens() && color.startsWith('$')) {
          color = resolveTokenValue(color, this.tokenResolver)
        }
        return `=${color}`
      } else if (node.kind === 'tables' && node.metadata.variant !== undefined) {
        let color = node.metadata.color as string | undefined
        if (this.shouldResolveTokens() && color && color.startsWith('$')) {
          color = resolveTokenValue(color, this.tokenResolver)
        }
        return `=${node.metadata.variant}${color ? `:${color}` : ''}`
      } else if (node.kind === 'columns' && node.metadata.columns !== undefined) {
        let color = node.metadata.color as string | undefined
        if (this.shouldResolveTokens() && color && color.startsWith('$')) {
          color = resolveTokenValue(color, this.tokenResolver)
        }
        return `=${node.metadata.columns}${color ? `:${color}` : ''}`
      } else if (node.kind === 'separator' && node.metadata.variant !== undefined) {
        return `=${node.metadata.variant}`
      } else if ((node.kind === 'composition' || node.kind === 'pane') && typeof node.metadata.spec === 'string') {
        return `${node.metadata.form === ' ' ? ' ' : '='}${node.metadata.spec}`
      } else if (node.kind === 'scroll' && node.metadata.height !== undefined) {
        return `=${node.metadata.height}`
      } else if (node.kind === 'abbr' && node.metadata.title !== undefined) {
        return `=${node.metadata.title}`
      } else if (node.kind === 'tooltip' && node.metadata.tip !== undefined) {
        return `=${node.metadata.tip}`
      } else if (node.kind === 'guild' && node.metadata.tag !== undefined) {
        return `=${node.metadata.tag}`
      } else if (node.kind === 'map' && node.metadata.id !== undefined) {
        return `=${node.metadata.id}`
      } else if (node.kind === 'align' && node.metadata.align !== undefined) {
        return `=${node.metadata.align}`
      } else if (node.kind === 'effect' && node.metadata.effectType !== undefined) {
        let color = node.metadata.color as string | undefined
        if (this.shouldResolveTokens() && color && color.startsWith('$')) {
          color = resolveTokenValue(color, this.tokenResolver)
        }
        return `=${node.metadata.effectType}${color ? `:${color}` : ''}`
      } else if (node.kind === 'image' && node.metadata.imgAttr !== undefined) {
        return `=${node.metadata.imgAttr}`
      } else if (node.kind === 'anim' && node.metadata.animType !== undefined) {
        return `=${node.metadata.animType}`
      } else if (node.kind === 'container' && node.metadata.containerType !== undefined) {
        let color = node.metadata.color as string | undefined
        if (this.shouldResolveTokens() && color && color.startsWith('$')) {
          color = resolveTokenValue(color, this.tokenResolver)
        }
        return `=${node.metadata.containerType}${color ? `:${color}` : ''}`
      } else if (node.kind === 'profilecard') {
        const m = node.metadata as Record<string, unknown>
        const parts: string[] = []
        for (const k of ['user', 'rank', 'pp', 'country', 'avatar', 'cover', 'crank', 'acc']) {
          if (m[k] !== undefined && String(m[k]) !== '') parts.push(`${k}=${String(m[k])}`)
        }
        if (parts.length === 0) return ''
        if (parts.length === 1 && parts[0].startsWith('user=')) {
          const bare = attributeAsParsed(node)
          const wasBare = bare && (bare as Record<string, unknown>).user === undefined
          if (wasBare) return `=${String(m.user)}`
        }
        // Canonical: space form `[profilecard user=.. rank=..]`, bare only for `=name`.
        return ` ${parts.join(' ')}`
      } else if (node.kind === 'beatmap') {
        const m = node.metadata as Record<string, unknown>
        const parts: string[] = []
        for (const k of ['artist', 'title', 'diff', 'mapper', 'sr', 'status', 'cover', 'id', 'bpm', 'length']) {
          if (m[k] !== undefined && String(m[k]) !== '') {
            const v = String(m[k])
            parts.push(v.includes(' ') ? `${k}="${v}"` : `${k}=${v}`)
          }
        }
        if (parts.length === 0) return ''
        if (parts.length === 1 && parts[0].startsWith('title=')) {
          const bare = attributeAsParsed(node)
          if (bare && (bare as Record<string, unknown>).title === undefined) return `=${String(m.title)}`
        }
        return ` ${parts.join(' ')}`
      } else if (node.kind === 'progress') {
        const m = node.metadata as Record<string, unknown>
        const v = m.value ?? ''
        const label = m.label ? ` label="${String(m.label)}"` : ''
        const level = m.level ? ` level=${String(m.level)}` : ''
        const color = m.color ? ` color=${String(m.color)}` : ''
        return `=${String(v)}${label}${level}${color}`
      } else if (node.kind === 'divider') {
        const label = node.metadata.label as string | undefined
        return label ? `=${label}` : ''
      } else if (node.kind === 'score') {
        const m = node.metadata as Record<string, unknown>
        const parts: string[] = []
        for (const k of ['grade', 'artist', 'title', 'diff', 'mapper', 'mods', 'acc', 'combo', 'pp']) {
          if (m[k] !== undefined && String(m[k]) !== '') {
            const v = String(m[k])
            parts.push(v.includes(' ') ? `${k}="${v}"` : `${k}=${v}`)
          }
        }
        if (parts.length === 0) return ''
        return ` ${parts.join(' ')}`
      } else if (node.kind === 'style_tag' && node.metadata.style !== undefined) {
        let style = String(node.metadata.style)
        if (this.shouldResolveTokens()) {
          style = style.replace(/\$([a-zA-Z0-9_.-]+)/g, (match) => {
            return resolveTokenValue(match, this.tokenResolver)
          })
        }
        return `=${style}`
      } else if (hasAttrValue(node.metadata.value)) {
        let val = String(node.metadata.value)
        if (this.shouldResolveTokens() && val.startsWith('$')) {
          val = resolveTokenValue(val, this.tokenResolver)
        }
        return `=${val}`
      } else if (hasAttrValue(node.metadata.raw)) {
        let raw = String(node.metadata.raw)
        if (this.shouldResolveTokens() && raw.startsWith('$')) {
          raw = resolveTokenValue(raw, this.tokenResolver)
        }
        return `=${raw}`
      }
    }

    // Fallback: check node text for attribute info
    const text = node.text || ''
    if (text.startsWith('=') || text.startsWith(' ')) {
      if (node.kind === 'color' && text.startsWith('=')) {
        let col = text.slice(1)
        if (this.shouldResolveTokens() && col.startsWith('$')) {
          col = resolveTokenValue(col, this.tokenResolver)
        }
        return `=${normalizeColorToHex(col, this.target)}`
      }
      if (this.shouldResolveTokens() && text.startsWith('=')) {
        let val = text.slice(1)
        if (val.startsWith('$')) {
          return `=${resolveTokenValue(val, this.tokenResolver)}`
        }
      }
      return text
    }

    return ''
  }
}

const RESIDENT_FORMAT_KINDS = new Set([
  'bold', 'italic', 'underline', 'strikethrough', 'center', 'left', 'right', 'spoiler', 'quote', 'color', 'font_size',
  'inline_code', 'url', 'image', 'video', 'audio', 'list', 'list_item', 'heading', 'box', 'boxw', 'spoilerbox',
  'notice', 'wnotice', 'profile', 'email', 'font', 'gradient',
])
const RESIDENT_RAW_BODY_KINDS = new Set(['code', 'imagemap'])
const RESIDENT_TRANSPARENT_KINDS = new Set(['document', 'paragraph', 'group'])
const RESIDENT_GHOST_KINDS = new Set(['discarded_tag', 'discarded_box_close'])
const RESIDENT_EFFECTS = new Set<EffectKind>(['gradient', 'grow', 'sinewave', 'rainbow', 'paint'])
const RESIDENT_EFFECT_FORMAT = new Set(['bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'font_size', 'color', 'url'])
const RESIDENT_EFFECT_MEDIA = new Set(['image', 'video', 'audio', 'code', 'imagemap'])
const RESIDENT_FORMAT_TEXT_RE = /[\[\]\\]/
const RESIDENT_OPEN = /^\[([a-z_*]+)(?=[=\s\]])/i
const RESIDENT_CANONICAL_HEX = /^\[color=#[0-9a-fA-F]{6}\]$/
const RESIDENT_TITLE_TAG = /\[\/?(?!b\b|i\b|u\b|s\b|color\b|size\b|c\b)[a-z]/i

function residentExportTitle(raw: string, target: ExportTarget, resolve: TokenResolverFn | null,
  fragments: Map<string, ResidentSyntax>): string | undefined {
  const { rawTitle, emptyTitle, color } = boxTitleAttributes(raw)
  let title = resolve ? expandTokenRefs(rawTitle, resolve) : rawTitle
  if (target === 'osu' && RESIDENT_TITLE_TAG.test(rawTitle)) {
    const fragment = residentTitleSyntax(rawTitle, fragments)
    const expands = fragment.kinds.some(kind => MILIASTRY_INTERNAL_TAGS.has(kind) || MILIASTRY_ONLY_TAGS.has(kind) || LYNE_ONLY_TAGS.has(kind))
    if (expands) {
      const serialized = exportResidentFormatting(fragment, rawTitle, target, resolve, () => undefined, () => undefined, fragments, true)
      if (serialized === undefined) return
      title = serialized
    }
  }
  const accent = resolve && color?.startsWith('$') ? resolveTokenValue(color, resolve) : color
  return title || accent ? `=${title}${accent ? `:${accent}` : ''}` : emptyTitle ? '=' : ''
}

function residentAttrs(
  kind: string, raw: string | undefined, target: ExportTarget, resolve: TokenResolverFn | null,
): string | undefined {
  if (raw === undefined) return kind === 'url' ? undefined : ''
  const quoted = raw.slice(1)
  const value = quoted.startsWith('"') && quoted.endsWith('"') || quoted.startsWith("'") && quoted.endsWith("'")
    ? quoted.slice(1, -1) : quoted
  const token = (text: string) => resolve && text.startsWith('$') ? resolveTokenValue(text, resolve) : text
  switch (kind) {
    case 'color': return `=${normalizeColorToHex(token(value || quoted), target)}`
    case 'font_size': return value ? `=${clampFontSizeValue(token(value), target)}` : raw
    case 'url': return value ? `=${value}` : undefined
    case 'email': {
      const address = value.replace('mailto:', '')
      return address ? `=${address}` : ''
    }
    case 'font': return value ? `=${token(value)}` : raw
    case 'image': return value && !/^https?:\/\//i.test(value) ? `=${value}` : `=${token(quoted)}`
    case 'video':
    case 'audio': return ''
    case 'heading': return target === 'osu' ? '' : `=${token(quoted)}`
    case 'gradient': return token(quoted) === quoted ? raw : undefined
    case 'quote':
      return value ? `="${resolve ? expandTokenRefs(value, resolve) : value}"` : raw
    case 'notice':
    case 'wnotice':
      return value ? `=${token(value)}` : raw
    default:
      return `=${token(quoted)}`
  }
}

function residentUnpaintedBody(
  source: string, read: ReturnType<typeof residentRowReader>, from: number, to: number,
  kind: string, target: ExportTarget, resolve: TokenResolverFn | null,
): { text: string; published: string } | undefined {
  let text = ''
  let published = ''
  for (let row = from; row < to; row++) {
    const body = read(row)
    if (!body || body.size !== 1) return
    if (kind === 'imagemap' && (body.kind === 'spacing' || body.kind === 'empty_line')) {
      text += '\n'
      published += '\n'
    } else if (body.kind === 'text') {
      const raw = source.slice(body.start, body.start + body.width)
      if (!RESIDENT_RAW_BODY_KINDS.has(kind) && RESIDENT_FORMAT_TEXT_RE.test(raw)) return
      text += raw
      published += resolve ? expandTokenRefs(raw, resolve) : raw
    } else return
  }
  if (kind === 'imagemap' && target === 'osu' && published) {
    if (!published.startsWith('\n')) published = '\n' + published
    if (!published.endsWith('\n')) published += '\n'
  }
  return { text, published }
}

function exportResidentEffect(
  kind: EffectKind, source: string, read: ReturnType<typeof residentRowReader>, row: number,
  end: number, start: number, leading: number, target: ExportTarget, resolve: TokenResolverFn | null,
): { text: string; rendered: string } | undefined {
  const opening = RESIDENT_OPEN.exec(source.slice(start, start + leading))
  if (!opening || opening[1].toLowerCase() !== kind) return
  const attr = readTagAttrs(source, start + opening[0].length, start + leading - 1, kind)
  if (attr && !attr.startsWith('=')) return
  let text = ''
  let formatted = false
  const parts: { value: string; paint: boolean; consume?: string }[] = []
  const closes: { row: number; value: string }[] = []
  for (let child = row + 1; child <= end; child++) {
    while (closes.at(-1)?.row === child) parts.push({ value: closes.pop()!.value, paint: false })
    if (child === end) break
    const node = read(child)
    if (!node || child + node.size > end) return
    if (node.kind === 'spacing' || node.kind === 'empty_line') {
      text += '\n'
      parts.push({ value: '\n', paint: false })
    } else if (node.kind === 'text') {
      const value = source.slice(node.start, node.start + node.width)
      if (RESIDENT_FORMAT_TEXT_RE.test(value)) return
      text += value
      parts.push({ value, paint: true })
    } else if (RESIDENT_EFFECTS.has(node.kind as EffectKind)) {
      const nested = exportResidentEffect(node.kind as EffectKind, source, read, child, child + node.size,
        node.start, node.leading, target, resolve)
      if (!nested) return
      text += nested.text
      formatted = true
      parts.push({ value: nested.rendered, paint: false, consume: nested.text })
      child += node.size - 1
    } else if (RESIDENT_EFFECT_MEDIA.has(node.kind)) {
      const tag = KIND_TO_TAG_NAME[node.kind]
      const open = RESIDENT_OPEN.exec(source.slice(node.start, node.start + node.leading))
      const close = source.slice(node.start + node.width - node.trailing, node.start + node.width)
      const imagemap = node.kind === 'imagemap'
      if (open?.[1].toLowerCase() !== tag || close.toLowerCase() !== `[/${tag}]` || (!imagemap && node.size !== 2)) return
      const raw = readTagAttrs(source, node.start + open[0].length, node.start + node.leading - 1, tag)
      if (raw && !raw.startsWith('=')) return
      if (raw && (node.kind === 'code' || imagemap)) return
      const attrs = residentAttrs(node.kind, raw || undefined, target, resolve)
      if (attrs === undefined) return
      const body = residentUnpaintedBody(source, read, child + 1, child + node.size, node.kind, target, resolve)
      if (!body) return
      text += body.text
      formatted = true
      parts.push({ value: `[${tag}${attrs}]${body.published}[/${tag}]`, paint: false, consume: body.text })
      child += node.size - 1
    } else if (RESIDENT_EFFECT_FORMAT.has(node.kind)) {
      const tag = KIND_TO_TAG_NAME[node.kind]
      const opener = source.slice(node.start, node.start + node.leading)
      const close = source.slice(node.start + node.width - node.trailing, node.start + node.width)
      if (close.toLowerCase() !== `[/${tag}]`) return
      let attrs = ''
      if (node.kind === 'font_size') {
        const raw = /^\[size(=\d+)\]$/i.exec(opener)?.[1]
        if (!raw) return
        attrs = residentAttrs(node.kind, raw, target, resolve) ?? ''
      } else if (node.kind === 'color' || node.kind === 'url') {
        const raw = (node.kind === 'color' ? /^\[color(=#[0-9a-f]{6})\]$/i : /^\[url(=https?:\/\/[^\s\[\]'"]+)\]$/i).exec(opener)?.[1]
        if (!raw) return
        attrs = residentAttrs(node.kind, raw, target, resolve) ?? ''
      } else if (opener.toLowerCase() !== `[${tag}]`) return
      formatted = true
      parts.push({ value: `[${tag}${attrs}]`, paint: false })
      closes.push({ row: child + node.size, value: `[/${tag}]` })
    } else return
  }
  if (!text) return
  let value = attr.slice(1)
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1)
  }
  const params = parseEffectParams(value)
  const styled = evaluateEffect(text, kind, params)
  if (styled.length === 0) return
  const paint = formatted && createPaintState(text, styled)
  if (!paint) return { text, rendered: segmentsToBBCode(styled) }
  let rendered = ''
  for (const part of parts) {
    if (part.consume !== undefined && alignPaintCursor(paint, part.consume)) paint.cursor += part.consume.length
    rendered += part.paint ? paintText(paint, part.value) : part.value
  }
  return { text, rendered }
}

interface GhostRegion {
  readonly end: number
  readonly newlines: readonly number[]
  readonly previous?: number
}

/** Keep the sibling region together wherever a removed closer affects newline budgets. */
function residentGhostRegions(
  syntax: ResidentSyntax, read: ReturnType<typeof residentRowReader>, target: ExportTarget,
): Map<number, GhostRegion> | undefined {
  const parents = new Set<number>()
  for (const row of residentRowsOfKinds(syntax, RESIDENT_GHOST_KINDS)) {
    const parent = read(row)?.parent
    if (parent === undefined) return
    parents.add(parent)
  }
  const regions = new Map<number, GhostRegion>()
  for (const parent of parents) {
    const owner = read(parent)
    if (!owner) return
    // The degraded wrappers export each child directly and retain all newlines.
    if (target === 'osu' && (LYNE_ONLY_TAGS.has(owner.kind) || MILIASTRY_ONLY_TAGS.has(owner.kind)) &&
      owner.kind !== 'group') continue
    const end = parent + owner.size
    let previous: number | undefined
    for (let row = parent + 1; row < end;) {
      const entry = read(row)
      if (!entry || entry.size < 1) return
      const start = row
      let part: typeof entry | undefined = entry
      let hasGhost = false
      const newlines: number[] = []
      while (row < end && part && part.size > 0) {
        if (RESIDENT_GHOST_KINDS.has(part.kind)) hasGhost = true
        else if (part.kind === 'spacing' || part.kind === 'empty_line') newlines.push(row)
        else break
        row += part.size
        part = read(row)
      }
      if (row === start) {
        previous = row
        row += entry.size
      } else {
        if (hasGhost) regions.set(start, { end: row, newlines, previous })
        previous = undefined
      }
    }
  }
  return regions
}

function exportResidentFormatting(
  syntax: ResidentSyntax, source: string, target: ExportTarget, resolve: TokenResolverFn | null,
  fallback: (row: number) => string | undefined, attributes: (row: number) => string | undefined,
  fragments = new Map<string, ResidentSyntax>(), titleSlot = false,
): string | undefined {
  const at = residentRowReader(syntax)
  const ghostRegions = residentGhostRegions(syntax, at, target)
  if (!ghostRegions || (titleSlot && ghostRegions.size)) return
  const semantic = ghostRegions.size ? residentOsuNewlines(syntax, source, target, at) : undefined
  const closes: { end: number; text: string }[] = []
  let out = ''
  for (let row = 0; row <= syntax.rowCount; row++) {
    while (closes.at(-1)?.end === row) out += closes.pop()!.text
    if (row === syntax.rowCount) return out
    const region = ghostRegions.get(row)
    if (region && semantic) {
      const { previous, newlines } = region
      const naturalCount = previous === undefined ? 0 : semantic.closingBudget(previous)?.afterClose ?? 0
      for (let i = 0; i < newlines.length; i++) {
        if (i < naturalCount || !semantic.isNewlineSwallowed(newlines[i])) out += '\n'
      }
      row = region.end - 1
      continue
    }
    const node = at(row)
    if (!node) return
    const { kind, start, width, leading, size } = node
    if (RESIDENT_TRANSPARENT_KINDS.has(kind)) continue
    if (RESIDENT_GHOST_KINDS.has(kind)) {
      row += size - 1
      continue
    }
    if (kind === 'spacing' || kind === 'empty_line') {
      out += '\n'
      continue
    }
    if (kind === 'text') {
      const text = source.slice(start, start + width)
      if (!RESIDENT_FORMAT_TEXT_RE.test(text)) {
        out += resolve ? expandTokenRefs(text, resolve) : text
        continue
      }
    }
    if (target === 'osu' && kind !== 'composition' && (MILIASTRY_ONLY_TAGS.has(kind) || LYNE_ONLY_TAGS.has(kind))) continue
    if (target !== 'miliastry' && RESIDENT_EFFECTS.has(kind as EffectKind)) {
      const value = exportResidentEffect(kind as EffectKind, source, at, row, row + size, start, leading, target, resolve)
      if (value !== undefined) {
        out += value.rendered
        row += size - 1
        continue
      }
    }
    if (RESIDENT_RAW_BODY_KINDS.has(kind)) {
      const opening = source.slice(start, start + leading)
      if (opening.toLowerCase() === `[${kind}]`) {
        const body = residentUnpaintedBody(source, at, row + 1, row + size, kind, target, resolve)
        if (body) {
          out += `[${kind}]${body.published}[/${kind}]`
          row += size - 1
          continue
        }
      }
    }
    if (RESIDENT_FORMAT_KINDS.has(kind)) {
      const rawOpening = source.slice(start, start + leading)
      if (kind === 'color' && leading === 15 && RESIDENT_CANONICAL_HEX.test(rawOpening)) {
        out += rawOpening
        closes.push({ end: row + size, text: '[/color]' })
        continue
      }
      const opening = RESIDENT_OPEN.exec(rawOpening)
      const name = opening?.[1].toLowerCase()
      const tag = KIND_TO_TAG_NAME[kind]
      if (opening && name && (name === tag || kind === 'center' && name === 'center')) {
        const raw = readTagAttrs(source, start + opening[0].length, start + leading - 1, name)
        const box = kind === 'box' || kind === 'boxw' || kind === 'spoilerbox'
        let attrs = raw && !raw.startsWith('=') ? undefined : box ? residentExportTitle(raw, target, resolve, fragments)
          : residentAttrs(kind, raw || undefined, target, resolve)
        if (kind === 'url' && (raw === '' || raw === '=' || raw === '=""' || raw === "=''")) {
          const first = size > 1 ? at(row + 1) : undefined
          const href = first?.kind === 'text' ? source.slice(first.start, first.start + first.width) : ''
          if (!RESIDENT_FORMAT_TEXT_RE.test(href)) attrs = `=${href}`
        }
        if (attrs === undefined && box) attrs = attributes(row)
        if (attrs !== undefined) {
          const emittedTag = target === 'osu' && kind === 'spoilerbox' && attrs ? 'box' : tag
          out += kind === 'list_item' ? '[*]' : `[${emittedTag}${attrs}]`
          if (kind !== 'list_item') closes.push({ end: row + size, text: `[/${emittedTag}]` })
          continue
        }
      }
    }
    const rendered = fallback(row)
    if (rendered === undefined) return
    out += rendered
    row += size - 1
  }
}
