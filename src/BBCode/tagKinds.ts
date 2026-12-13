import type { NodeKind } from '../Types/core'

export { VNEXT_MAX_NESTING_DEPTH as MAX_NESTING_DEPTH } from '../VNext/VNextParser'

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
