/**
 * The grammar of `[composition]` and `[pane]` attributes.
 *
 *   [composition]                      text output, 900 px wide, 24 px gaps
 *   [composition=svg width=640 gap=16] image output (rasterized on export)
 *   [pane=40%] [pane=220px right] [pane centre]
 *   [svg] [svg width=640]              any BBCode, published as one image
 *
 * What osu! text cannot draw, so it only shows inside an image:
 *
 *   [composition valign=middle]        top, middle or bottom of the row
 *   [pane bg=#2A1F2D pad=16 radius=12 border=2px,#FF66AB]
 *   [composition height=240]           at least that tall
 *   [composition top=12]               space over one that is inside a pane
 *   [pane fill]                        what it stacks shares all of its height,
 *   [composition grow=60]              each in this proportion
 *
 * One parser for every reader (compiler, renderer, raster), so a value the
 * compiler accepts is never drawn differently by the preview.
 */

export type CompositionMode = 'text' | 'svg'

/**
 * A container around a `[composition]`, as far as its room goes: a kind that
 * insets it, or the width of the `[svg]` it is drawn in.
 */
export type CompositionAncestor = string | { readonly svgWidth: number }
export type PaneAlign = 'left' | 'centre' | 'right'
export type CompositionValign = 'top' | 'middle' | 'bottom'

export interface CompositionSpec {
  mode: CompositionMode
  /** Total width in CSS px. */
  width: number
  /** Space between panes in CSS px. */
  gap: number
  /** Where the content of a pane sits when the row is taller. Images only. */
  valign: CompositionValign
  /** Least height in CSS px; 0 is as tall as its content. Images only. */
  height: number
  /** Space over it in CSS px, inside a pane. Images only. */
  top: number
  /** Its share of the height of a `fill` pane, against the others stacked there. Images only. */
  grow: number
}

/** The box drawn around a pane, in CSS px. Colours are as written: a hex, a name or a `$token`. */
export interface PaneFrame {
  bg: string | null
  pad: number
  radius: number
  /** `color: null` is the colour of the text. */
  border: { width: number; color: string | null } | null
}

export interface PaneSpec {
  /** Requested width: a share of the panes' room, a fixed px width, or the rest. */
  width: { kind: 'percent'; value: number } | { kind: 'px'; value: number } | { kind: 'auto' }
  align: PaneAlign
  /** Images only. */
  frame: PaneFrame
  /** The compositions stacked in it share all of its height. Images only. */
  fill: boolean
}

/**
 * osu!'s userpage content width: `.osu-page` is at most 1000 px, and
 * `.page-extra` takes 10 px of margin and 40 px of padding off each side.
 */
export const OSU_USERPAGE_WIDTH = 900

export const DEFAULT_COMPOSITION: CompositionSpec = { mode: 'text', width: OSU_USERPAGE_WIDTH, gap: 24, valign: 'top', height: 0, top: 0, grow: 1 }

const MIN_WIDTH = 120
const MAX_WIDTH = 2000
const MAX_PAD = 200
const MAX_RADIUS = 400
const MAX_BORDER = 40
const MAX_HEIGHT = 4000
const MAX_TOP = 1000

/**
 * Horizontal room (CSS px) available to a `[composition]` inside a stack of
 * enclosing osu! BBCode containers, using osu-web's real CSS insets:
 *   - `[notice]` (`.well`): padding 19px * 2 + border 2px * 2 = 42px
 *   - `[box]` / `[spoilerbox]` (`.bbcode-spoilerbox__body`): padding-left 20px
 *   - `[quote]` (`blockquote`): padding-left 20px for the first 4 nested levels
 *   - `[list]` (`ul` / `ol`): `--list-padding-left` 20px
 *
 * An `[svg]` is a page of its own: what is inside it has that width, not the
 * userpage's.
 */
export function availableOsuCompositionWidth(
  ancestors: readonly CompositionAncestor[],
  baseWidth = OSU_USERPAGE_WIDTH,
): number {
  let width = baseWidth
  let quoteDepth = 0
  for (const kind of ancestors) {
    if (typeof kind !== 'string') {
      width = kind.svgWidth
      quoteDepth = 0
      continue
    }
    switch (kind) {
      case 'notice':
        width -= 42
        break
      case 'box':
      case 'spoilerbox':
      case 'list':
        width -= 20
        break
      case 'quote':
        quoteDepth++
        if (quoteDepth <= 4) width -= 20
        break
    }
  }
  return Math.max(MIN_WIDTH, width)
}

function tokens(spec: string | undefined): string[] {
  return (spec ?? '').trim().split(/\s+/).filter(Boolean)
}

function px(value: string, fallback: number, min: number, max: number): number {
  const n = Number.parseFloat(value.replace(/px$/i, ''))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}

export function parseCompositionSpec(
  spec: string | undefined,
  defaultWidth = OSU_USERPAGE_WIDTH,
): CompositionSpec {
  const out: CompositionSpec = {
    ...DEFAULT_COMPOSITION,
    width: Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, defaultWidth)),
  }
  for (const token of tokens(spec)) {
    const [key, raw] = token.includes('=') ? token.split('=', 2) : [null, token]
    const k = key === null ? null : key.toLowerCase()
    const v = raw.toLowerCase()
    if ((k === null || k === 'mode') && (v === 'text' || v === 'svg')) out.mode = v
    else if (k === 'width') out.width = px(v, out.width, MIN_WIDTH, MAX_WIDTH)
    else if (k === 'gap') out.gap = px(v, out.gap, 0, 400)
    else if (k === 'height') out.height = px(v, out.height, 0, MAX_HEIGHT)
    else if (k === 'top') out.top = px(v, out.top, 0, MAX_TOP)
    else if (k === 'grow') out.grow = px(v, out.grow, 0.01, 10_000)
    else if (k === 'valign') {
      if (v === 'top' || v === 'middle' || v === 'bottom') out.valign = v
      else if (v === 'centre' || v === 'center') out.valign = 'middle'
    }
  }
  return out
}

/** Width of an `[svg]`: `width=640`, or a bare `640`; the room it has when it names none. */
export function parseSvgWidth(spec: string | undefined, defaultWidth = OSU_USERPAGE_WIDTH): number {
  let width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, defaultWidth))
  for (const token of tokens(spec)) {
    const value = /^(?:width=)?(\d+(?:\.\d+)?)(?:px)?$/i.exec(token)
    if (value) width = px(value[1], width, MIN_WIDTH, MAX_WIDTH)
  }
  return width
}

/** `2px,#ff66ab`, or either half: a 1px line of that colour, or a line in the colour of the text. */
function parseBorder(value: string): PaneFrame['border'] {
  const size = /^(\d+(?:\.\d+)?)(?:px)?(?:,|$)/i.exec(value)
  const width = size ? Math.min(MAX_BORDER, Number(size[1])) : 1
  const color = value.slice(size?.[0].length ?? 0)
  return width > 0 && value !== '' ? { width, color: color || null } : null
}

export function parsePaneSpec(spec: string | undefined): PaneSpec {
  const frame: PaneFrame = { bg: null, pad: 0, radius: 0, border: null }
  const out: PaneSpec = { width: { kind: 'auto' }, align: 'left', frame, fill: false }
  for (const token of tokens(spec)) {
    const attr = /^(bg|pad|radius|border)=["']?([^"']*)["']?$/i.exec(token)
    if (attr) {
      const value = attr[2]
      switch (attr[1].toLowerCase()) {
        case 'bg': frame.bg = value || null; break
        case 'pad': frame.pad = px(value, 0, 0, MAX_PAD); break
        case 'radius': frame.radius = px(value, 0, 0, MAX_RADIUS); break
        case 'border': frame.border = parseBorder(value); break
      }
      continue
    }
    const v = token.toLowerCase().replace(/^(width|align)=/, '')
    const percent = /^(\d+(?:\.\d+)?)%$/.exec(v)
    const fixed = /^(\d+(?:\.\d+)?)(px)?$/.exec(v)
    if (percent) out.width = { kind: 'percent', value: Math.max(1, Math.min(100, Number(percent[1]))) }
    else if (fixed) out.width = { kind: 'px', value: Math.max(8, Number(fixed[1])) }
    else if (v === 'left' || v === 'right') out.align = v
    else if (v === 'centre' || v === 'center') out.align = 'centre'
    else if (v === 'fill') out.fill = true
  }
  return out
}

/**
 * The attributes of an opening tag that only an image can show, by name: osu!
 * text has no boxes, and its columns are lines of spaces.
 */
export function imageOnlyLayoutAttrs(kind: 'composition' | 'pane', spec: string | undefined): string[] {
  if (kind === 'composition') {
    const { valign, height, top, grow } = parseCompositionSpec(spec)
    return Object.entries({ valign: valign !== 'top', height, top, grow: grow !== 1 }).filter(([, value]) => value).map(([name]) => name)
  }
  const { frame: { bg, pad, radius, border }, fill } = parsePaneSpec(spec)
  return Object.entries({ bg, pad, radius, border, fill }).filter(([, value]) => value).map(([name]) => name)
}

/** Where each pane starts and how wide it is, in CSS px from the composition's left edge. */
export function placePanes(
  composition: Pick<CompositionSpec, 'width' | 'gap'>,
  panes: readonly Pick<PaneSpec, 'width'>[],
): { x: number; width: number }[] {
  if (panes.length === 0) return []
  const room = Math.max(0, composition.width - composition.gap * (panes.length - 1))
  const fixed = panes.map((p) =>
    p.width.kind === 'percent' ? (room * p.width.value) / 100 : p.width.kind === 'px' ? p.width.value : null,
  )
  const taken = fixed.reduce<number>((sum, w) => sum + (w ?? 0), 0)
  const autos = fixed.filter((w) => w === null).length
  const share = autos > 0 ? Math.max(0, room - taken) / autos : 0
  let x = 0
  return fixed.map((w) => {
    const width = w ?? share
    const placed = { x, width }
    x += width + composition.gap
    return placed
  })
}
