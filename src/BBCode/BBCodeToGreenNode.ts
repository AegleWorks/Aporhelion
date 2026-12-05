/**
 * DocumentEngine — BBCodeToGreenNode
 *
 * Bridge between the existing BBCode Parser (BBBlock[]) and the
 * DocumentEngine's GreenNode/RedNode syntax tree.
 *
 * This is how we integrate the mature, battle-tested BBCode parser
 * with the new Language Platform architecture.
 *
 * The flow:
 *   BBCode text
 *   → parseBBCode() [existing] → BBBlock[]
 *   → convertToGreenNode() [this] → GreenNode
 *   → buildRedNode() [this] → RedNode
 *   → DocumentModel
 */

import { parseEffectParams } from '../Utils/EffectMath'
import { GreenNode, greenNode, greenLeaf } from '../Syntax/GreenNode'
import { buildRedSumTree, deferRedSum, reconcileRedSumTree } from '../Syntax/ChildSumTree'
import { isPagedBBCode } from './BBCodePages'
import { frameIndex, isDeferredFrameSpine } from './FrameCheckpoints'
import type { GreenSumLeaf } from '../Syntax/ChildSumTree'
import { getExactGreenSplice } from '../Incremental/BlockSplice'
import { RedNode, NO_METADATA } from '../Syntax/RedNode'
import { RedNodeStore } from '../Syntax/RedNodeStore'
import type { NodeKind } from '../Types/core'
import { scanBBCode } from '../Lexer/BBCodeLexer'
import { parseTokensToGreen } from './Parser'

// ─── Dialect & Tag → Kind mapping ─────────────────────────────

export type BBCodeDialect = 'osu' | 'miliastry' | 'lyne'

const OSU_TAG_TO_KIND_ENTRIES: Record<string, NodeKind> = {
  'b': 'bold',
  'i': 'italic',
  'u': 'underline',
  's': 'strikethrough',
  'strike': 'strikethrough',
  'color': 'color',
  'colour': 'color',
  'size': 'font_size',
  'c': 'inline_code',
  'code': 'code',
  'spoiler': 'spoiler',
  'centre': 'center',
  'center': 'center',
  'right': 'right',
  'left': 'left',
  'url': 'url',
  'email': 'email',
  'profile': 'profile',
  'img': 'image',
  'youtube': 'video',
  'audio': 'audio',
  'imagemap': 'imagemap',
  'quote': 'quote',
  'notice': 'notice',
  'spoilerbox': 'spoilerbox',
  'box': 'box',
  'list': 'list',
  '*': 'list_item',
  'heading': 'heading',
  'empty_line': 'empty_line',
}

const MILIASTRY_TAG_TO_KIND_ENTRIES: Record<string, NodeKind> = {
  ...OSU_TAG_TO_KIND_ENTRIES,
  // Extras de Miliastry: osu! real + cositas especiales propias. `font` vive
  // aquí (y en Lyne), NO en osu: osu! solo tiene [size], no familia tipográfica.
  'font': 'font',
  'zalgo': 'zalgo',
  'aesthetic': 'aesthetic',
  'sparkle': 'sparkle',
  'bubble': 'bubble',
  'flower': 'flower',
  'gradient': 'gradient',
  'grow': 'grow',
  'sinewave': 'sinewave',
  'rainbow': 'rainbow',
  'paint': 'paint',
  'svg': 'svg',
  'group': 'group',
  'profilecard': 'profilecard',
  'profile-card': 'profilecard',
  'beatmap': 'beatmap',
  'progress': 'progress',
  'divider': 'divider',
  'score': 'score',
  // Layouts osu! cannot draw, compiled on export (`Composition/`).
  'composition': 'composition',
  'pane': 'pane',
}

/**
 * Tags canónicos de Lyne — la superficie REAL del dialecto. Cada familia tiene
 * UNA sola forma: `effect`, `anim`, `container`, `style` (el tipo va como
 * atributo: `[effect=glow:#hex]`, `[anim=typewriter]`, `[container=glass]`).
 *
 * Los tipos de efecto que no tienen tag propio (emboss, engrave, …) se
 * alcanzan igualmente vía `[effect=emboss]`: no necesitan fila aquí.
 */
const LYNE_CANONICAL_TAG_TO_KIND: Record<string, NodeKind> = {
  // Core & standard
  'b': 'bold',
  'i': 'italic',
  'u': 'underline',
  's': 'strikethrough',
  'strike': 'strikethrough',
  'color': 'color',
  'colour': 'color',
  'size': 'font_size',
  'font': 'font',
  'c': 'inline_code',
  'code': 'code',
  'url': 'url',
  'email': 'email',
  'profile': 'profile',
  'guild': 'guild',
  'map': 'map',
  'img': 'image',
  'youtube': 'video',
  'audio': 'audio',
  'video': 'video',
  'imagemap': 'imagemap',
  'heading': 'heading',
  'notice': 'notice',
  'wnotice': 'wnotice',
  'quote': 'quote',
  'box': 'box',
  'boxw': 'boxw',
  'spoilerbox': 'spoilerbox',
  'spoiler': 'spoiler',
  'list': 'list',
  '*': 'list_item',
  'centre': 'center',
  'center': 'center',
  'right': 'right',
  'align': 'align',
  'hr': 'separator',
  'separator': 'separator',
  'profilecard': 'profilecard',
  'beatmap': 'beatmap',
  'progress': 'progress',
  'divider': 'divider',
  'score': 'score',
  'scroll': 'scroll',
  'empty_line': 'empty_line',

  // Tables
  'tables': 'tables',
  'row': 'table_row',
  'col': 'table_col',
  'th': 'table_th',

  // Layout
  'gallery': 'gallery',
  'columns': 'columns',

  // Inline / Typography
  'sup': 'sup',
  'sub': 'sub',
  'abbr': 'abbr',
  'mark': 'mark',
  'kbd': 'kbd',
  'tooltip': 'tooltip',
  'flip': 'flip',
  'gradient': 'gradient',
  'raw': 'raw',
  'noparse': 'raw',
  'plain': 'plain',

  // Consolidated
  'effect': 'effect',
  'anim': 'anim',
  'container': 'container',
  'style': 'style_tag',
}

/**
 * Grafías legacy que Lyne original aceptaba, mantenidas SOLO para que los
 * posts antiguos sigan parseando. La forma canónica es la familia:
 * `[effect=glow]`, `[anim=fade]`, `[container=glass]`, `[style=width:300px]`.
 * El exporter ya normaliza a la forma canónica al re-exportar, así que el
 * contenido legacy se auto-limpia con una edición. NO añadir más grafías
 * aquí: un efecto o contenedor nuevo se usa con su familia (`[effect=tipo]`).
 */
const LYNE_LEGACY_ALIASES: Record<string, NodeKind> = {
  // Effect legacy aliases
  'glow': 'effect',
  'neon': 'effect',
  'outline': 'effect',
  'shimmer': 'effect',
  'ghost': 'effect',
  'rainbow': 'effect',
  'fire': 'effect',
  'ice': 'effect',

  // Anim legacy aliases
  'typewriter': 'anim',
  'wave': 'anim',
  'pulse': 'anim',
  'sparkle': 'anim',
  'glitch': 'anim',
  'levitate': 'anim',

  // Container legacy aliases
  'stack': 'container',
  'flex': 'container',
  'grid': 'container',
  'middle': 'container',
  'square': 'container',
  'circle': 'container',
  'card': 'container',
  'glass': 'container',
  'neon-box': 'container',
  'neonbox': 'container',
}

/**
 * Mapa completo de Lyne = canónicos + grafías legacy de compatibilidad.
 *
 * NOTA — podas realizadas (el texto queda literal, que es lo honesto):
 *  - `relief`, `gap`, `colspan`, `rowspan`: no hacían nada real (relief sin
 *    caso en el renderer, gap sin identidad, colspan/rowspan son atributos de
 *    `[col]`, no tags).
 *  - Los 18 aliases de estilo (`width`, `height`, `padding`, `margin`, …):
 *    rotos — pasaban el valor como CSS crudo (`[width=300]` → `style="300"`,
 *    inválido, el renderer lo descartaba). Solo `[style=…]` funciona.
 *  - `shadow`: el tipo de effect ignoraba el color y chocaba con el `shadow`
 *    de osu (significado distinto por dialecto). Eliminado de Lyne.
 *  - `fade`: duplicado exacto de `[anim=fade-in]`. Eliminado.
 */
const LYNE_TAG_TO_KIND_ENTRIES: Record<string, NodeKind> = {
  ...LYNE_CANONICAL_TAG_TO_KIND,
  ...LYNE_LEGACY_ALIASES,
}

const DIALECT_MAPS: Record<BBCodeDialect, Map<string, NodeKind>> = {
  osu: new Map(Object.entries(OSU_TAG_TO_KIND_ENTRIES)),
  miliastry: new Map(Object.entries(MILIASTRY_TAG_TO_KIND_ENTRIES)),
  lyne: new Map(Object.entries(LYNE_TAG_TO_KIND_ENTRIES)),
}

const TAG_TO_KIND = DIALECT_MAPS.miliastry

const KIND_TO_TAG: Partial<Record<NodeKind, string>> = {}
for (const [tag, kind] of TAG_TO_KIND) {
  KIND_TO_TAG[kind] = tag
}

export const BBCODE_TAG_NAMES: readonly string[] = Object.freeze(
  [...TAG_TO_KIND.keys()].sort(),
)

export function getBBCodeTagNames(dialect: BBCodeDialect = 'miliastry'): readonly string[] {
  const map = DIALECT_MAPS[dialect] || DIALECT_MAPS.miliastry
  return Object.freeze([...map.keys()].sort())
}

export function tagToNodeKind(tag: string | null, dialect: BBCodeDialect = 'miliastry'): NodeKind {
  if (tag === null) return 'text'
  const map = DIALECT_MAPS[dialect] || DIALECT_MAPS.miliastry
  return map.get(tag) ?? 'custom'
}

export function nodeKindToTag(kind: NodeKind): string | null {
  return KIND_TO_TAG[kind] ?? null
}

// ─── Rendered kind — tags that produce inline or block HTML ──
export { isBlockKind } from '../Syntax/blockKinds'

// ─── BBBlock Interface (mirror of existing parser's type) ──

export interface BBBlock {
  id: string
  tag: string | null
  attrs: string
  content: string
  rawStart: number
  rawEnd: number
  children: BBBlock[]
  attrChildren?: BBBlock[]
  html?: string
}

// ─── Converters ─────────────────────────────────────────────

/**
 * Convert a single BBBlock to a GreenNode.
 * Recursively converts children.
 */
export function bbBlockToGreenNode(block: BBBlock): GreenNode {
  const kind = tagToNodeKind(block.tag)
  const children: GreenNode[] = []
  let text = ''

  // For leaf blocks with a tag (self-closing like [*], or content like [img]src[/img])
  if (block.tag === '*') {
    // List item: content is in the attrs or in children
    text = block.attrs || ''
  } else if (block.tag === 'img' || block.tag === 'youtube' || block.tag === 'audio') {
    // Media tags: content is in the text between tags
    text = block.content
  } else if (block.tag === null) {
    // Text node
    text = block.content
  } else {
    // Tag node with children
    text = block.attrs || ''
  }

  // Convert children recursively
  for (const child of block.children) {
    children.push(bbBlockToGreenNode(child))
  }

  // Handle attrChildren (nested BBCode inside attributes like [box=[color]Title[/color]])
  if (block.attrChildren && block.attrChildren.length > 0) {
    for (const attrChild of block.attrChildren) {
      children.push(bbBlockToGreenNode(attrChild))
    }
  }

  // `rawStart`/`rawEnd` are gone: a green node's width comes from its children,
  // or from its own text when it has none. This legacy bridge never fed the
  // incremental parser, so nothing depended on the old absolute spans.
  return children.length > 0
    ? greenNode(kind, text, children)
    : greenLeaf(kind, text, block.rawEnd - block.rawStart)
}

/**
 * Convert an array of BBBlock[] (the root of the existing parser's output)
 * to a GreenNode tree.
 *
 * Note: This function is kept for backward compatibility with the old parser.
 * The new DocumentEngine parser (Parser.ts + BBCodeLexer) produces GreenNode
 * directly and does NOT go through BBBlock[].
 */
export function bbBlocksToGreenTree(blocks: BBBlock[], source: string): GreenNode {
  const children: GreenNode[] = []
  for (const block of blocks) {
    children.push(bbBlockToGreenNode(block))
  }

  return greenNode('document', '', children)
}

/**
 * Extract metadata from BBCode attributes stored in a GreenNode's text.
 *
 * The GreenNode stores `block.attrs` in its `text` field for tag nodes.
 * BBCode attrs have the format `=VALUE` (e.g. `=#61afef`, `="Author"`,
 * `=https://osu.ppy.sh`). This function parses them into typed metadata.
 *
 * For media tags (image, video, audio), the content may be in children
 * rather than attrs (e.g. `[img]url[/img]` vs `[img=url]`).
 * When attrs are empty, we fall back to the first child text node.
 */
/**
 * Get the URL from the first child text node (fallback for `[img]url[/img]`).
 *
 * Module-level on purpose: as a closure inside `extractGreenNodeMetadata` this
 * was allocated for every node in the document, including the vast majority
 * whose `switch` branch never calls it.
 */
function firstChildText(green: GreenNode): string {
  if (green.children.length > 0) {
    const first = green.children[0] as GreenNode
    if (first.kind === 'text' && first.text) return first.text
  }
  return ''
}

const BBCODE_TAG_RE = /\[\/?[a-zA-Z0-9_*-]+=?[^\]]*\]/g

/**
 * Strip BBCode tags from text for clean display (e.g. `[b]title[/b]` → `title`).
 *
 * No trim: osu! renders `[box= title]` with the leading space intact
 * (measured against osu-web's real pipeline), so the title keeps it too.
 */
function stripBBCode(raw: string): string {
  return raw.replace(BBCODE_TAG_RE, '')
}

/** Parse `k=v` pairs separated by spaces, honouring quotes: `label="Mi meta"`. */
function parseKeyValueParams(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s]+))/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    out[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? ''
  }
  return out
}

/** Values for both the authored osu! label and the rich title slot. */
export function boxTitleAttributes(rawText: string) {
  const equals = rawText.indexOf('=')
  const rawAttr = equals >= 0 ? rawText.slice(equals + 1) : ''
  let value = equals >= 0 ? rawAttr : rawText
  if (equals >= 0 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    value = value.slice(1, -1)
  }
  const accent = /:(?:#[0-9a-fA-F]{3,8}|\$[a-zA-Z0-9_.-]+)$/.exec(value)
  return { rawTitle: accent ? value.slice(0, accent.index) : value, rawAttr,
    emptyTitle: equals >= 0 && rawAttr === '', color: accent?.[0].slice(1) }
}

export function extractGreenNodeMetadata(green: GreenNode): Record<string, unknown> {
  const kind = green.kind as NodeKind
  if (kind === 'text') return NO_METADATA

  const rawText = green.text || ''

  // Strip `=` prefix and surrounding quotes
  let value = rawText
  const eqIdx = value.indexOf('=')
  if (eqIdx >= 0) {
    value = value.slice(eqIdx + 1)
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
  }

  switch (kind) {
    case 'color':    return { color: value }
    case 'font_size':return { size: value }
    case 'font':     return { font: value }
    case 'url':      return { href: value || firstChildText(green) }
    case 'email':    return { href: `mailto:${value}` }
    case 'profile':  return { username: value }
    case 'quote':    return { source: value }
    case 'spoilerbox':
    case 'box':
    case 'boxw':
      // boxw es el box con líneas y fondo (estilo Lyne): se marca `styled`
      // para que el renderer emita la clase que dispara ese look. El box
      // normal ([box]) queda limpio por defecto.
      //
      // Sufijo de color `:#hex` (como `[container=neon-box:#FF0055]`):
      // `[box=Mi Caja:#FF0055]` separa el color del título; el color se guarda
      // aparte para que el renderer lo aplique como `--box-accent` y el
      // exporter lo vuelva a emitir en el round-trip.
      const { rawTitle: titleValue, rawAttr, emptyTitle, color } = boxTitleAttributes(rawText)
      return {
        title: stripBBCode(titleValue) || (kind === 'box' || kind === 'boxw' ? 'Box' : 'Spoiler'),
        rawTitle: titleValue,
        // Lo que osu! publica como rótulo es el atributo tal cual está escrito
        // tras el `=`, sin procesar: `[box="playstyle"]` sale con las comillas
        // puestas y `[box=Title:#ff0000]` con su sufijo. `value` (de donde
        // salen `title`/`rawTitle`) ya ha perdido las comillas y el color, así
        // que el camino osu! del renderer necesita el texto crudo aparte.
        rawAttr,
        // `[box=]` — the `=` with nothing after it. osu! opens a box here and
        // labels it with nothing at all (only `[box]`, no `=`, stays text), so
        // the renderer needs to tell this apart from a bare tag, whose title
        // is synthetic. `rawTitle` is '' for both.
        // Sobre el texto CRUDO, no el normalizado: `[box=]` no tiene rótulo,
        // pero `[box=""]` sí — las comillas SON el rótulo que osu! publica.
        ...(emptyTitle ? { emptyTitle: true } : {}),
        ...(color ? { color } : {}),
        ...(kind === 'boxw' ? { styled: true } : {}),
      }
    case 'list':     return { ordered: value === '1' || value === 'a' }
    case 'image': {
      // En el dialecto Lyne el atributo del tag es el TAMAÑO o modificador
      // (`[img=400x300]url[/img]`, `[img round]url[/img]`) y la URL va como
      // contenido — igual que en el renderer original (parseImgAttr(node.attr)
      // + textOf(node.children)). Guardar `value` como src rompía la imagen:
      // con `[img=400x300]url[/img]` el src quedaba "400x300" y la URL se perdía.
      // Si el atributo parece una URL, es la forma `[img=url]` (sin contenido)
      // y entonces sí es el src.
      const looksLikeUrl = /^https?:\/\//i.test(value)
      const src = looksLikeUrl ? value : (firstChildText(green) || undefined)
      // imgAttr conserva el tamaño/modificador original (`400x300`, `round`, …)
      // para que el exporter pueda reproducir `[img=400x300]` en el round-trip.
      const imgAttr = looksLikeUrl ? undefined : (value || undefined)
      return { src, imgAttr }
    }
    case 'video':    return { videoId: value || firstChildText(green) }
    case 'audio':    return { src: value || firstChildText(green) }
    case 'gradient':
    case 'rainbow':
    case 'grow':
    case 'sinewave':
    case 'paint':
      // One grammar for every effect tag. `[gradient=#a,#b]` still parses
      // as a bare colour list; `[gradient=#a,#b;easing=easeInOut;axis=line]`
      // adds the modulation Text Studio configures. Before this, everything
      // past the colours was dropped on the way in and re-invented from
      // defaults on the way out, so a saved effect never came back.
      return parseEffectParams(value) as Record<string, unknown>
    case 'table_th':
    case 'table_col': {
      if (!value) return NO_METADATA
      const parts = value.split(/[:,\s]+/).filter(Boolean)
      const res: Record<string, any> = {}
      for (const p of parts) {
        if (/^\d+$/.test(p)) {
          res.colspan = parseInt(p, 10)
        } else if (/^(center|centre|left|right|justify)$/i.test(p)) {
          res.align = p.toLowerCase() === 'centre' ? 'center' : p.toLowerCase()
        } else if (/^(?:#[0-9a-fA-F]{3,8}|\$[a-zA-Z0-9_.-]+)$/.test(p)) {
          res.color = p
        }
      }
      return res
    }
    case 'notice':
    case 'wnotice':  return value ? { color: value } : {}
    case 'tables':
    case 'columns': {
      // Sufijo de color `:#hex` o `:$token`: `[tables=striped:#FF0055]`, `[tables=striped:$accent]`
      // y `[columns=2:#FF0055]`. De ese color se deriva toda la paleta (bordes,
      // filas, encabezado) vía `--table-accent` / `--columns-accent`.
      if (!value) return NO_METADATA
      const colorMatch = /:(?:#[0-9a-fA-F]{3,8}|\$[a-zA-Z0-9_.-]+)$/.exec(value)
      const clean = colorMatch ? value.slice(0, colorMatch.index) : value
      const color = colorMatch ? colorMatch[0].slice(1) : undefined
      const base = kind === 'tables' ? { variant: clean } : { columns: clean }
      return color ? { ...base, color } : base
    }
    case 'separator':return value ? { variant: value } : {}
    case 'profilecard': {
      // `[profilecard=hxovc]` or `[profilecard user=hxovc rank=.. pp=..]`:
      // the attr may come with a leading `=` or as bare `k=v` pairs, so read
      // the raw text, not the `=`-stripped `value` (which drops the first key).
      const attr = rawText.trim().startsWith('=') ? value : rawText.trim()
      if (!attr) return NO_METADATA
      const res: Record<string, unknown> = {}
      const params = parseKeyValueParams(attr)
      if (params.user) res.user = params.user
      else if (attr && !attr.includes('=')) res.user = attr
      if (params.rank) res.rank = params.rank
      if (params.pp) res.pp = params.pp
      if (params.country) res.country = params.country
      if (params.avatar) res.avatar = params.avatar
      if (params.cover) res.cover = params.cover
      if (params.crank) res.crank = params.crank
      if (params.acc) res.acc = params.acc
      return res
    }
    case 'beatmap': {
      const attr = rawText.trim().startsWith('=') ? value : rawText.trim()
      if (!attr) return NO_METADATA
      const params = parseKeyValueParams(attr)
      const res: Record<string, unknown> = {}
      for (const k of ['artist', 'title', 'diff', 'mapper', 'sr', 'status', 'cover', 'id', 'bpm', 'length']) {
        if (params[k]) res[k] = params[k]
      }
      if (!params.artist && !params.title && attr && !attr.includes('=')) res.title = attr
      return res
    }
    case 'progress': {
      const attr = rawText.trim().startsWith('=') ? value : rawText.trim()
      const params = parseKeyValueParams(attr)
      const res: Record<string, unknown> = {}
      // `[progress=72]` or `[progress=72 label="Ranked" level=102]`
      const bare = attr.split(/\s+/)[0]
      const num = parseFloat(bare.replace('=', ''))
      if (Number.isFinite(num)) res.value = Math.max(0, Math.min(100, num))
      if (params.label) res.label = params.label
      if (params.level) res.level = params.level
      if (params.color) res.color = params.color
      return res
    }
    case 'divider': {
      // `[divider]` → hairline · `[divider=Top Plays]` → section header.
      if (!value) return NO_METADATA
      return { label: value.trim() }
    }
    case 'score': {
      // `[score grade=S artist=.. title=.. diff=.. mapper=.. mods=HDHR acc=98.5 combo=1234x/1500x pp=456]`
      const attr = rawText.trim().startsWith('=') ? value : rawText.trim()
      if (!attr) return NO_METADATA
      const params = parseKeyValueParams(attr)
      const res: Record<string, unknown> = {}
      for (const k of ['grade', 'artist', 'title', 'diff', 'mapper', 'mods', 'acc', 'combo', 'pp']) {
        if (params[k]) res[k] = params[k]
      }
      return res
    }
    case 'composition':
    case 'pane': {
      // `[composition=svg width=900]`, `[pane=40% right]`: the grammar lives in
      // `Composition/compositionSpec.ts`; the tree only carries the raw text.
      // `form` keeps how it was written (`=x` or ` x`) so the round-trip is exact.
      const trimmed = rawText.trim()
      const spec = trimmed.replace(/^=/, '').trim()
      return spec ? { spec, form: trimmed.startsWith('=') ? '=' : ' ' } : NO_METADATA
    }
    case 'scroll':   return value ? { height: value } : {}
    case 'abbr':     return value ? { title: value } : {}
    case 'tooltip':  return value ? { tip: value } : {}
    case 'guild':    return value ? { tag: value } : {}
    case 'map':      return value ? { id: value } : {}
    case 'align':    return value ? { align: value } : {}
    case 'effect': {
      if (!value) return NO_METADATA
      if (value.includes(':')) {
        const [effectType, ...rest] = value.split(':')
        return { effectType, color: rest.join(':') }
      }
      if (value.startsWith('#')) return { effectType: 'glow', color: value }
      return { effectType: value }
    }
    case 'anim': {
      if (!value) return NO_METADATA
      if (value.includes(':')) {
        const [animType, ...rest] = value.split(':')
        return { animType, param: rest.join(':') }
      }
      return { animType: value }
    }
    case 'container':return value ? { containerType: value } : {}
    case 'style_tag':return value ? { style: value } : {}
    case 'list_item':return NO_METADATA  // No metadata for list items
    default:         return NO_METADATA
  }
}

/**
 * Give a box its rich title nodes, positioned where the title really is.
 *
 * The title's offset used to be computed as `[` + tag name + `=` (+ a quote),
 * three copies of it, all assuming the `=` sits right after the tag name and
 * that the tag was spelled as its kind. The lexer is more lenient than that:
 * `[box =[b]Rico[/b]]` (a space before the `=`) is a box too, and its title
 * nodes landed one character early — found by `checkRedTree` under random
 * edits, a caret or hover inside such a title resolved to the wrong node.
 *
 * The opening delimiter is `[`, the tag name, the attribute text and `]`, so
 * the attribute starts `text.length + 1` before the delimiter ends, whatever
 * the tag was called. The title starts inside it exactly where
 * `extractGreenNodeMetadata` cut it: past the first `=`, and past a quote when
 * the value was quoted.
 */
function attachTitleNodes(red: RedNode, green: GreenNode, start: number, store?: RedNodeStore): void {
  if (green.kind !== 'box' && green.kind !== 'boxw' && green.kind !== 'spoilerbox') return
  if (!red.metadata.rawTitle) return
  const rawText = green.text || ''
  let titleStart = start + green.leadingWidth - 1 - rawText.length
  const eq = rawText.indexOf('=')
  if (eq >= 0) {
    const value = rawText.slice(eq + 1)
    const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    titleStart += eq + 1 + (quoted ? 1 : 0)
  }
  const titleNodes = buildTitleNodes(String(red.metadata.rawTitle), red, store, titleStart)
  if (titleNodes.length > 0) {
    red.metadata.titleNodes = titleNodes
  }
}

/**
 * Parse rich BBCode inside a container attribute (e.g. `[box=[b]Title[/b]]`).
 * Produces a list of RedNode children for the title slot.
 */
function buildTitleNodes(
  rawTitle: string,
  parent: RedNode,
  store?: RedNodeStore,
  start: number = 0,
): readonly RedNode[] {
  if (!rawTitle || !rawTitle.includes('[')) return []
  try {
    const tokens = scanBBCode(rawTitle)
    const greenTitle = parseTokensToGreen(tokens, rawTitle, { normalizeParagraphs: false })
    const redTitle = greenToRedNode(greenTitle, null, store, start)
    for (const child of redTitle.children) {
      child.parent = parent
    }
    return redTitle.children
  } catch {
    return []
  }
}

/**
 * Build a RedNode tree from a GreenNode.
 * Similar to TreeBuilder.buildRed but uses actual kind from the green node
 * and extracts BBCode metadata from attributes.
 *
 * When a RedNodeStore is provided, instance RedNodes are created with
 * correct parent references copied from the canonical's metadata.
 * The canonicalId (from green._hash) enables:
 * - React.memo in BBCodeCanvas by canonicalId
 * - HTMLRenderer cache by canonicalId
 * - Diff optimization (same canonicalId = unchanged subtree)
 * - Future PositionRef-based sharing
 */
export function greenToRedNode(
  green: GreenNode,
  parent?: RedNode | null,
  store?: RedNodeStore,
  start: number = 0,
  deferWide = false,
): RedNode {
  // Absolute offsets are woven in here, on the way down: a child begins where
  // its parent's opening delimiter ends, and each sibling after the previous
  // one. Green nodes carry only widths (see `GreenNode.ts`), so this walk is
  // the single place a position comes into existence — and it costs one
  // addition per node.
  if (store) {
    // Get/create canonical node (stores metadata extracted from green.text)
    const canonical = store.getOrCreate(green)

    // Create a NEW instance RedNode that:
    // - Has correct parent reference (position-specific)
    // - Has its OWN children array (position-specific)
    // - Has the SAME canonicalId (enables identity-based optimizations)
    // - Has the SAME metadata as canonical (copied)
    const instance = new RedNode(green, {
      parent: parent ?? null,
      kind: green.kind as NodeKind,
      metadata: { ...canonical.metadata },
      start,
    })

    attachTitleNodes(instance, green, start, store)

    const greenChildren = green.children as GreenNode[]
    if (greenChildren.length > 0) {
      const kids: RedNode[] = new Array(greenChildren.length)
      let offset = start + green.leadingWidth
      for (let i = 0; i < greenChildren.length; i++) {
        kids[i] = greenToRedNode(greenChildren[i], instance, store, offset)
        offset += greenChildren[i].width
      }
      instance.initChildren(kids)
    }

    return instance
  }

  // Legacy path without store (backward compat)
  //
  // Leaves are most of the tree (22.225 of 38.522 nodes on the 547 KB
  // fixture) and the three leaf kinds have no metadata and no title, so they
  // skip both calls. Cheap once optimised, but a cold open runs this code
  // before V8 has, and there every call is paid in full.
  const kind = green.kind
  const plain = kind === 'text' || kind === 'spacing' || kind === 'empty_line'
  const red = new RedNode(green, {
    parent: parent ?? null,
    kind: kind as NodeKind,
    metadata: plain ? NO_METADATA : extractGreenNodeMetadata(green),
    start,
  })

  if (!plain) attachTitleNodes(red, green, start, store)

  const greenSum = green.sumTree
  if (greenSum !== null) {
    const redSum = deferWide || isPagedBBCode(green) || frameIndex(green)?.points ? deferRedSum(greenSum, buildGreenChild) : buildRedSumTree(
      greenSum,
      start + green.leadingWidth,
      red,
      (g, off) => greenToRedNode(g, red, store, off),
    )
    red.initSumTree(redSum)
    return red
  }

  const greenChildren = green.children as GreenNode[]
  if (greenChildren.length > 0) {
    const kids: RedNode[] = new Array(greenChildren.length)
    let offset = start + green.leadingWidth
    for (let i = 0; i < greenChildren.length; i++) {
      kids[i] = greenToRedNode(greenChildren[i], red, store, offset, deferWide)
      offset += greenChildren[i].width
    }
    red.initChildren(kids)
  }

  return red
}

// ─── Red-tree reuse across incremental reparses ─────────────

/**
 * Build the red tree for `green`, adopting subtrees of the PREVIOUS red tree
 * wherever the new green shares a green node by reference with the old one.
 *
 * The incremental splice (`spliceGreen`) rebuilds only the spine of ancestors
 * around an edit; every untouched sibling keeps its exact green object. Yet
 * `greenToRedNode` reconstructed all ~1700 red nodes on every keystroke —
 * measured as the single largest phase of a keystroke (0.30 of 0.94 ms).
 * Reference equality of greens is proof the subtree did not change, so its old
 * red subtree — ids, metadata, diagnostics and all — can be adopted wholesale.
 * Adoption is one `parent` reassignment (done by `initChildren`) plus, only
 * when the subtree moved, a `setStart` walk that adds a delta to two ints per
 * node. Both are far cheaper than re-extracting metadata and reallocating.
 *
 * ⚠ Contract: the OLD red tree is consumed. Adopted subtrees are reparented
 * into the new tree, so the previous `redRoot` must not be used again after
 * this returns. Nothing in the engine or the app reads a superseded red tree
 * (verified), and `DocumentModelOptions.reuseRed` is the kill-switch if a
 * future consumer ever needs the old tree to stay intact.
 *
 * The child walk mirrors `NodeMatcher` Phase 0 / `preserveNodeIds`: trim the
 * common prefix and suffix by green reference, descend into the changed window
 * only when it is the single-child shape a keystroke produces, and build the
 * rest fresh. Positional lockstep also makes double-adoption impossible: each
 * old red child is adopted at most once, even when interning makes distinct
 * positions share one green object.
 *
 * `structural` widens "unchanged" from the same green object to an EQUAL green
 * subtree (`greenSubtreeEquals`). That is for two independent full parses of
 * nearly the same text — the osu! preview tree (`Osu/OsuPreviewTree.ts`), which
 * cannot parse incrementally, so no green is ever shared by reference. Green
 * equality is still proof: a red node is a function of its green (kind,
 * metadata and title nodes are all derived from it) plus its offset, which the
 * adoption sets. An adopted subtree keeps its OLD green object, which is equal
 * to the new one by construction. Off by default, so the incremental path
 * keeps its pure reference compare.
 */
const pendingFrameReuse = new WeakMap<RedNode, RedNode>()

export function greenToRedNodeReusing(
  green: GreenNode,
  oldRed: RedNode,
  start: number = 0,
  stats?: { adopted: number },
  structural: boolean = false,
  structuralOnMismatch: boolean = false,
): RedNode {
  if (green === oldRed.green) {
    // `setStart` records the shift lazily (no subtree walk) and no-ops when the
    // offset did not move, so the former `oldRed.range.start !== start` guard —
    // which READ the range, forcing a lazy materialization — is unnecessary.
    oldRed.setStart(start)
    oldRed.parent = null
    if (stats) stats.adopted++
    return oldRed
  }

  const red = new RedNode(green, {
    parent: null,
    kind: green.kind as NodeKind,
    metadata: extractGreenNodeMetadata(green),
    start,
  })

  attachTitleNodes(red, green, start)

  if (!structural && isDeferredFrameSpine(green) && oldRed.childCount === 1) {
    const base = pendingFrameReuse.get(oldRed) ?? oldRed
    const tree = green.sumTree as GreenSumLeaf
    pendingFrameReuse.set(red, base)
    red.initSumTree({
      height: 0, green: tree, items: new Array(1),
      build: (child, offset) => {
        pendingFrameReuse.delete(red)
        return greenToRedNodeReusing(child, base.childAt(0)!, offset)
      },
    })
    if (stats) stats.adopted++
    return red
  }

  // Persistent SumTree O(log N) reconciliation path for wide nodes:
  // shares untouched B-Tree subtrees by reference in O(1), touching only ~3
  // internal nodes + 1 leaf (<=64 children) regardless of document size.
  const newGreenSum = green.sumTree
  const oldRedSum = oldRed.redTree
  if (newGreenSum !== null && oldRedSum !== null && !structural) {
    const nextRedSum = reconcileRedSumTree(
      newGreenSum,
      oldRedSum,
      start + green.leadingWidth,
      red,
      buildGreenChild,
      (g, old, off) => greenToRedNodeReusing(g, old, off, stats, false),
      stats,
      getExactGreenSplice(green, oldRed.green),
    )
    red.initSumTree(nextRedSum)
    return red
  }

  const greenKids = green.children as GreenNode[]
  const oldKids = oldRed.children
  const gLen = greenKids.length
  if (gLen === 0) return red

  const kids: RedNode[] = new Array(gLen)
  const limit = Math.min(gLen, oldKids.length)

  if (!structural) {
    // Fast fused incremental path: prefix & suffix children share exact green
    // references and shift by constant deltas, so we wire `parent`, `_idxCache`,
    // and `_lazyShift` in a single pass with zero width accumulation and zero
    // second pass in `initChildren`.
    const prefixDelta = (start + green.leadingWidth) - (oldRed.baseStart + oldRed.green.leadingWidth)
    const suffixDelta =
      (start + green.width - green.trailingWidth) -
      (oldRed.baseStart + oldRed.green.width - oldRed.green.trailingWidth)

    let lo = 0
    if (prefixDelta === 0) {
      while (lo < limit && greenKids[lo] === oldKids[lo].green) {
        const c = oldKids[lo]
        c.parent = red
        c.setIdxCache(lo)
        kids[lo] = c
        lo++
      }
    } else {
      while (lo < limit && greenKids[lo] === oldKids[lo].green) {
        const c = oldKids[lo]
        c.shiftLazy(prefixDelta)
        c.parent = red
        c.setIdxCache(lo)
        kids[lo] = c
        lo++
      }
    }
    if (stats) stats.adopted += lo

    let gHi = gLen - 1
    let oHi = oldKids.length - 1
    const suffixStart = gHi
    if (suffixDelta === 0) {
      while (gHi >= lo && oHi >= lo && greenKids[gHi] === oldKids[oHi].green) {
        const c = oldKids[oHi]
        c.parent = red
        c.setIdxCache(gHi)
        kids[gHi] = c
        gHi--
        oHi--
      }
    } else {
      while (gHi >= lo && oHi >= lo && greenKids[gHi] === oldKids[oHi].green) {
        const c = oldKids[oHi]
        c.shiftLazy(suffixDelta)
        c.parent = red
        c.setIdxCache(gHi)
        kids[gHi] = c
        gHi--
        oHi--
      }
    }
    if (stats) stats.adopted += suffixStart - gHi

    if (gHi >= lo) {
      let midOffset = start + green.leadingWidth + green.childStartOffset(lo)
      if (gHi === lo && oHi === lo) {
        const c = greenToRedNodeReusing(greenKids[lo], oldKids[lo], midOffset, stats, structuralOnMismatch, false)
        c.parent = red
        c.setIdxCache(lo)
        kids[lo] = c
      } else {
        for (let i = lo; i <= gHi; i++) {
          const c = greenToRedNode(greenKids[i], null, undefined, midOffset)
          c.parent = red
          c.setIdxCache(i)
          kids[i] = c
          midOffset += greenKids[i].width
        }
      }
    }

    red.adoptChildrenFast(kids)
    return red
  }

  // Structural equality path (used by non-reference reuse callers):
  let lo = 0
  let prefixOffset = start + green.leadingWidth
  while (lo < limit && sameGreen(greenKids[lo], oldKids[lo].green, true)) {
    kids[lo] = adoptShifted(oldKids[lo], prefixOffset, stats)
    prefixOffset += greenKids[lo].width
    lo++
  }

  let gHi = gLen - 1
  let oHi = oldKids.length - 1
  let suffixEnd = start + green.width - green.trailingWidth
  while (gHi >= lo && oHi >= lo && sameGreen(greenKids[gHi], oldKids[oHi].green, true)) {
    suffixEnd -= greenKids[gHi].width
    kids[gHi] = adoptShifted(oldKids[oHi], suffixEnd, stats)
    gHi--
    oHi--
  }

  if (gHi === lo && oHi === lo) {
    kids[lo] = greenToRedNodeReusing(greenKids[lo], oldKids[lo], prefixOffset, stats, true)
  } else {
    let midOffset = prefixOffset
    for (let i = lo; i <= gHi; i++) {
      kids[i] = greenToRedNode(greenKids[i], null, undefined, midOffset)
      midOffset += greenKids[i].width
    }
  }

  red.initChildren(kids)
  return red
}

function buildGreenChild(green: GreenNode, offset: number, parent: RedNode): RedNode {
  return greenToRedNode(green, parent, undefined, offset)
}

/** Reference equality, or subtree equality when `structural`. */
function sameGreen(a: GreenNode, b: GreenNode, structural: boolean): boolean {
  return a === b || (structural && greenSubtreeEquals(a, b))
}

/**
 * Whether two green subtrees are the same tree: same kind, text and widths at
 * every node, children in the same order. Everything a green node holds, so
 * two equal subtrees are interchangeable — the pool (`GreenNodePool`) would
 * have made them one object. Short-circuits on a shared object and on the
 * first difference; the width check up front rejects almost every changed
 * block without descending.
 */
export function greenSubtreeEquals(a: GreenNode, b: GreenNode): boolean {
  if (a === b) return true
  if (
    a.width !== b.width ||
    a.kind !== b.kind ||
    a.children.length !== b.children.length ||
    a.leadingWidth !== b.leadingWidth ||
    a.trailingWidth !== b.trailingWidth ||
    a.text !== b.text
  ) {
    return false
  }
  const ak = a.children
  const bk = b.children
  for (let i = 0; i < ak.length; i++) {
    if (!greenSubtreeEquals(ak[i], bk[i])) return false
  }
  return true
}

/** Adopt an old red subtree at (possibly) a new absolute offset. */
function adoptShifted(oldRed: RedNode, start: number, stats?: { adopted: number }): RedNode {
  // Lazy shift: records the delta without walking the subtree (see
  // `RedNode.setStart`). The former range read here would force a
  // materialization, defeating the whole point.
  oldRed.setStart(start)
  if (stats) stats.adopted++
  return oldRed
}

/**
 * A `RedNodeStore` wired with BBCode metadata semantics.
 *
 * `RedNodeStore` used to carry its own verbatim copy of
 * `extractGreenNodeMetadata` — its comment even said *"Mirrors
 * extractGreenNodeMetadata"* — which meant two sources of truth for the
 * attrs→metadata mapping, and they had already drifted apart. The store now
 * takes the extractor as a dependency; this is the BBCode wiring.
 */
export function createBBCodeRedNodeStore(): RedNodeStore {
  return new RedNodeStore(extractGreenNodeMetadata)
}

/**
 * Convert a BBBlock array directly to a RedNode root.
 * This is the main entry point for the bridge.
 */
export function bbBlocksToRedTree(blocks: BBBlock[], source: string): RedNode {
  const greenTree = bbBlocksToGreenTree(blocks, source)
  return greenToRedNode(greenTree)
}
