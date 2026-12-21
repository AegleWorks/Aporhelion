/**
 * Quasar vNext — Cursor-Native `[composition]` -> Plain osu! BBCode Compiler
 *
 * Replaces legacy `Composition/compileText.ts` directly over
 * `VNextDocumentRevision`, `VNextNodeView`, and `VNextEditPlan` with zero
 * `RedNode` / `GreenNode` dependency.
 *
 * Reuses AST-agnostic `OsuTextMeasurer` and `compositionSpec` directly.
 */

import {
  availableOsuCompositionWidth,
  OSU_USERPAGE_WIDTH,
  parseCompositionSpec,
  parsePaneSpec,
  placePanes,
  type PaneAlign,
} from '../Composition/compositionSpec'
import {
  collapseSpaces,
  measure,
  OSU_BASE_PX,
  spaceWidth,
} from '../Composition/OsuTextMeasurer'
import type { SourceSnapshot, Utf16Edit, Utf16Span } from './contracts'
import type { TokenResolverFn } from '../Tokens'
import type { VNextDocumentRevision } from './DocumentRevision'
import { extractSourceTagSpec } from './SyntaxCursor'
import { findVNextAncestorChain, getVNextRootView, type VNextNodeView } from './VNextCommands'
import {
  applyEditPlanToRevision,
  createEditPlan,
  type VNextEditPlan,
} from './VNextEditPlan'

export interface VNextCompositionIssue {
  readonly code:
    | 'unsupported-content'
    | 'unmeasured-character'
    | 'pane-overflow'
    | 'wider-than-osu'
    | 'stray-content'
  readonly range: Utf16Span
  readonly detail?: string
}

export interface VNextTextCompilation {
  readonly bbcode: string
  readonly issues: readonly VNextCompositionIssue[]
}

const ZWSP = '\u200B'
const EDGE_MARGIN = 1

interface Style {
  readonly bold: boolean
  readonly italic: boolean
  readonly underline: boolean
  readonly strike: boolean
  readonly color: string | null
  readonly px: number
  readonly size: number | null
  readonly href: string | null
  readonly profile: string | null
}

const BASE_STYLE: Style = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  color: null,
  px: OSU_BASE_PX,
  size: null,
  href: null,
  profile: null,
}

interface Piece {
  text: string
  readonly style: Style
}

interface PaneLine {
  readonly pieces: Piece[]
  readonly width: number
}

const INLINE_STYLE_KINDS = new Set([
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'color',
  'font_size',
  'url',
  'profile',
])
const TRANSPARENT_KINDS = new Set(['paragraph'])
const BREAK_KINDS = new Set(['spacing', 'empty_line'])

const TOKEN_REF_RE = /\$([\p{L}_][\p{L}\p{M}\p{N}_-]*)/gu

function expandTokens(text: string, resolve?: TokenResolverFn): string {
  if (!resolve || text.indexOf('$') === -1) return text
  return text.replace(TOKEN_REF_RE, (match, name: string) => {
    const resolved = resolve(name) ?? resolve(match)
    return resolved !== undefined ? resolved : match
  })
}

/**
 * Extracts raw tag spec text from an opening delimiter (`[composition width=300]`
 * -> `width=300`, `[pane=50% right]` -> `50% right`, `[pane centre]` -> `centre`).
 */
function extractTagSpec(source: SourceSnapshot, node: VNextNodeView): string | undefined {
  return extractSourceTagSpec(source, node.utf16Start, node.leading)
}

function extractAttrValue(
  source: SourceSnapshot,
  node: VNextNodeView,
  tokenResolver?: TokenResolverFn,
): string {
  const raw = node.attrText(source) ?? ''
  const cleaned = raw.replace(/^=/, '').trim().replace(/^['"]|['"]$/g, '')
  return expandTokens(cleaned, tokenResolver)
}

function withNodeStyle(
  source: SourceSnapshot,
  style: Style,
  node: VNextNodeView,
  tokenResolver?: TokenResolverFn,
): Style {
  switch (node.kindName) {
    case 'bold': return { ...style, bold: true }
    case 'italic': return { ...style, italic: true }
    case 'underline': return { ...style, underline: true }
    case 'strikethrough': return { ...style, strike: true }
    case 'color': return { ...style, color: extractAttrValue(source, node, tokenResolver) || null }
    case 'font_size': {
      const n = Number.parseInt(extractAttrValue(source, node, tokenResolver), 10)
      if (!Number.isFinite(n)) return style
      const size = Math.max(30, Math.min(200, n))
      return { ...style, size, px: (style.px * size) / 100 }
    }
    case 'url': return { ...style, href: extractAttrValue(source, node, tokenResolver) || null }
    case 'profile': return { ...style, profile: extractAttrValue(source, node, tokenResolver) || '' }
    default: return style
  }
}

function plainTextOf(
  source: SourceSnapshot,
  node: VNextNodeView,
  tokenResolver?: TokenResolverFn,
): string {
  if (node.kindName === 'text') {
    return expandTokens(source.slice(node.utf16Start, node.utf16End), tokenResolver)
  }
  if (BREAK_KINDS.has(node.kindName)) return ' '
  return node.children().map((c) => plainTextOf(source, c, tokenResolver)).join('')
}

function paragraphsOf(
  source: SourceSnapshot,
  nodes: readonly VNextNodeView[],
  issues: VNextCompositionIssue[],
  tokenResolver?: TokenResolverFn,
): Piece[][] {
  const paragraphs: Piece[][] = [[]]
  const walkList = (list: readonly VNextNodeView[], style: Style): void => {
    for (const child of list) {
      if (child.kindName === 'text') {
        paragraphs[paragraphs.length - 1].push({
          text: expandTokens(source.slice(child.utf16Start, child.utf16End), tokenResolver),
          style,
        })
      } else if (BREAK_KINDS.has(child.kindName)) {
        paragraphs.push([])
      } else if (INLINE_STYLE_KINDS.has(child.kindName)) {
        walkList(child.children(), withNodeStyle(source, style, child, tokenResolver))
      } else if (TRANSPARENT_KINDS.has(child.kindName)) {
        walkList(child.children(), style)
      } else {
        issues.push({
          code: 'unsupported-content',
          range: { start: child.utf16Start, end: child.utf16End },
          detail: child.kindName,
        })
        const text = plainTextOf(source, child, tokenResolver)
        if (text) paragraphs[paragraphs.length - 1].push({ text, style })
      }
    }
  }
  walkList(nodes, BASE_STYLE)
  let first = 0
  while (first < paragraphs.length - 1 && paragraphs[first].every((p) => p.text.trim() === '')) first++
  while (first < paragraphs.length - 1 && paragraphs[paragraphs.length - 1].every((p) => p.text.trim() === '')) paragraphs.pop()
  return first === 0 ? paragraphs : paragraphs.slice(first)
}

function sameStyle(a: Style, b: Style): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.color === b.color &&
    a.size === b.size &&
    a.px === b.px &&
    a.href === b.href &&
    a.profile === b.profile
  )
}

function widthOf(pieces: readonly Piece[], unmeasured: Set<string>, width = 0): number {
  for (const p of pieces) {
    const m = measure(p.text, { px: p.style.px, bold: p.style.bold, italic: p.style.italic })
    for (const ch of m.unmapped) unmeasured.add(ch)
    width += m.width
  }
  return width
}

function wordsOf(paragraph: readonly Piece[]): { word: Piece[]; space: Piece | null }[] {
  const out: { word: Piece[]; space: Piece | null }[] = []
  let word: Piece[] = []
  for (const piece of paragraph) {
    const parts = collapseSpaces(piece.text).split(/( )/)
    for (const part of parts) {
      if (part === '') continue
      if (part === ' ') {
        if (word.length > 0) out.push({ word, space: { text: ' ', style: piece.style } })
        word = []
      } else {
        word.push({ text: part, style: piece.style })
      }
    }
  }
  if (word.length > 0) out.push({ word, space: null })
  return out
}

function breakWord(word: Piece[], max: number, unmeasured: Set<string>): Piece[][] {
  const lines: Piece[][] = []
  let line: Piece[] = []
  let width = 0
  for (const piece of word) {
    for (const ch of piece.text) {
      const w = widthOf([{ text: ch, style: piece.style }], unmeasured)
      if (width + w > max && line.length > 0) {
        lines.push(line)
        line = []
        width = 0
      }
      const last = line[line.length - 1]
      if (last && sameStyle(last.style, piece.style)) last.text += ch
      else line.push({ text: ch, style: piece.style })
      width += w
    }
  }
  if (line.length > 0) lines.push(line)
  return lines
}

function wrapParagraphs(paragraphs: Piece[][], max: number, unmeasured: Set<string>): PaneLine[] {
  const lines: PaneLine[] = []
  for (const paragraph of paragraphs) {
    let line: Piece[] = []
    let width = 0
    let pendingSpace: Piece | null = null
    const flush = () => {
      lines.push({ pieces: line, width })
      line = []
      width = 0
      pendingSpace = null
    }
    for (const { word, space } of wordsOf(paragraph)) {
      const separator = line.length > 0 ? pendingSpace : null
      let nextWidth = widthOf(word, unmeasured, separator ? widthOf([separator], unmeasured, width) : width)
      if (line.length > 0 && nextWidth > max) {
        flush()
        nextWidth = widthOf(word, unmeasured)
      }
      if (nextWidth > max) {
        const broken = breakWord(word, max, unmeasured)
        for (let i = 0; i < broken.length - 1; i++) {
          lines.push({ pieces: broken[i], width: widthOf(broken[i], unmeasured) })
        }
        line = broken[broken.length - 1]
        width = widthOf(line, unmeasured)
      } else {
        if (line.length > 0 && separator) line.push(separator)
        for (const piece of word) line.push(piece)
        width = nextWidth
      }
      pendingSpace = space
    }
    flush()
  }
  return lines
}

function mergePieces(pieces: readonly Piece[]): Piece[] {
  const out: Piece[] = []
  for (const p of pieces) {
    const last = out[out.length - 1]
    if (last && sameStyle(last.style, p.style)) last.text += p.text
    else out.push({ text: p.text, style: p.style })
  }
  return out
}

function runBBCode(piece: Piece): string {
  const s = piece.style
  let out = piece.text
  if (s.strike) out = `[s]${out}[/s]`
  if (s.underline) out = `[u]${out}[/u]`
  if (s.italic) out = `[i]${out}[/i]`
  if (s.bold) out = `[b]${out}[/b]`
  if (s.color) out = `[color=${s.color}]${out}[/color]`
  if (s.size !== null) out = `[size=${s.size}]${out}[/size]`
  if (s.profile !== null) out = s.profile ? `[profile=${s.profile}]${out}[/profile]` : `[profile]${out}[/profile]`
  if (s.href) out = `[url=${s.href}]${out}[/url]`
  return out
}

function pad(n: number, atLineStart: boolean): string {
  if (n <= 0) return ''
  return (atLineStart ? ZWSP : '') + ` ${ZWSP}`.repeat(n)
}

function xFor(align: PaneAlign, x: number, width: number, lineWidth: number): number {
  if (align === 'right') return x + Math.max(0, width - lineWidth)
  if (align === 'centre') return x + Math.max(0, (width - lineWidth) / 2)
  return x
}

/** Compiles one `[composition]` `VNextNodeView` directly from a `SourceSnapshot` into padded osu! BBCode. */
export function compileVNextCompositionFromSource(
  source: SourceSnapshot,
  node: VNextNodeView,
  tokenResolver?: TokenResolverFn,
  maxWidth = OSU_USERPAGE_WIDTH,
): VNextTextCompilation {
  const issues: VNextCompositionIssue[] = []
  const spec = parseCompositionSpec(extractTagSpec(source, node), maxWidth)
  const allKids = node.children()

  const paneNodes: VNextNodeView[] = []
  const stray: VNextNodeView[] = []
  for (const child of allKids) {
    if (child.kindName === 'pane') paneNodes.push(child)
    else stray.push(child)
  }

  const bodies: (readonly VNextNodeView[])[] =
    paneNodes.length > 0 ? paneNodes.map((p) => p.children()) : [allKids]
  const loose = paneNodes.length > 0 ? stray : []

  for (const child of loose) {
    if (!BREAK_KINDS.has(child.kindName) && plainTextOf(source, child, tokenResolver).trim() !== '') {
      issues.push({
        code: 'stray-content',
        range: { start: child.utf16Start, end: child.utf16End },
      })
    }
  }

  const nodeRange: Utf16Span = { start: node.utf16Start, end: node.utf16End }
  if (spec.width > maxWidth) {
    issues.push({ code: 'wider-than-osu', range: nodeRange, detail: String(spec.width) })
  }

  const paneSpecs =
    paneNodes.length > 0
      ? paneNodes.map((p) => parsePaneSpec(extractTagSpec(source, p)))
      : [parsePaneSpec(undefined)]
  const paneRanges: Utf16Span[] =
    paneNodes.length > 0
      ? paneNodes.map((p) => ({ start: p.utf16Start, end: p.utf16End }))
      : [nodeRange]

  const slots = placePanes(spec, paneSpecs)
  const unmeasured = new Set<string>()
  const columns = bodies.map((body, i) =>
    wrapParagraphs(paragraphsOf(source, body, issues, tokenResolver), slots[i].width, unmeasured),
  )
  const step = spaceWidth()

  const height = Math.max(0, ...columns.map((c) => c.length))
  const lines: string[] = []
  for (let row = 0; row < height; row++) {
    let x = 0
    let out = ''
    for (let p = 0; p < columns.length; p++) {
      const line = columns[p][row]
      if (!line || line.pieces.length === 0) continue
      const target = xFor(paneSpecs[p].align, slots[p].x, slots[p].width, line.width)
      let n = Math.round((target - x) / step)
      const limit = spec.width - EDGE_MARGIN
      if (x + n * step + line.width > limit) n = Math.floor((limit - line.width - x) / step)
      if (x > 0 && n < 1) {
        issues.push({ code: 'pane-overflow', range: paneRanges[p] })
        out += ` ${ZWSP}`
        x += step
      } else {
        out += pad(n, out === '')
        x += Math.max(0, n) * step
      }
      out += mergePieces(line.pieces).map(runBBCode).join('')
      x += line.width
    }
    lines.push(out)
  }

  const tail = paragraphsOf(source, loose, issues, tokenResolver).filter((para) =>
    para.some((piece) => piece.text.trim() !== ''),
  )
  for (const line of tail.length > 0 ? wrapParagraphs(tail, spec.width, unmeasured) : []) {
    lines.push(mergePieces(line.pieces).map(runBBCode).join(''))
  }

  if (unmeasured.size > 0) {
    issues.push({
      code: 'unmeasured-character',
      range: nodeRange,
      detail: [...unmeasured].join(''),
    })
  }

  return { bbcode: lines.join('\n'), issues }
}

/** Compiles one `[composition]` `VNextNodeView` directly into padded osu! BBCode. */
export function compileVNextCompositionText(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
  tokenResolver?: TokenResolverFn,
): VNextTextCompilation {
  const ancestors = findVNextAncestorChain(rev.syntax, node.utf16Start)
  const enclosingKinds: string[] = []
  for (const a of ancestors) {
    if (a.utf16Start < node.utf16Start && a.utf16End >= node.utf16End) {
      enclosingKinds.push(a.kindName)
    }
  }
  const maxWidth = availableOsuCompositionWidth(enclosingKinds)
  return compileVNextCompositionFromSource(rev.source, node, tokenResolver, maxWidth)
}

/**
 * Builds an atomic `VNextEditPlan` compiling every non-SVG `[composition]` block
 * in `rev` into plain osu! BBCode.
 */
export function compileVNextCompositionsPlan(rev: VNextDocumentRevision): {
  readonly plan: VNextEditPlan
  readonly issues: readonly VNextCompositionIssue[]
} {
  const edits: Utf16Edit[] = []
  const allIssues: VNextCompositionIssue[] = []
  const ancestorKinds: string[] = []

  const walk = (node: VNextNodeView): void => {
    if (node.kindName === 'composition') {
      const maxWidth = availableOsuCompositionWidth(ancestorKinds)
      const spec = parseCompositionSpec(extractTagSpec(rev.source, node), maxWidth)
      if (spec.mode !== 'svg') {
        const compiled = compileVNextCompositionFromSource(rev.source, node, undefined, maxWidth)
        allIssues.push(...compiled.issues)
        edits.push({
          start: node.utf16Start,
          end: node.utf16End,
          insertedText: compiled.bbcode,
        })
      }
      return
    }
    ancestorKinds.push(node.kindName)
    for (const child of node.children()) walk(child)
    ancestorKinds.pop()
  }

  walk(getVNextRootView(rev.syntax))
  const plan = createEditPlan(rev, edits, {
    label: 'Compile [composition] blocks to osu! BBCode',
    origin: 'composition',
  })
  return { plan, issues: allIssues }
}

/** Compiles all text `[composition]` blocks in `rev` atomically. */
export function compileVNextCompositions(rev: VNextDocumentRevision): {
  readonly plan: VNextEditPlan
  readonly revision: VNextDocumentRevision
  readonly output: string
  readonly issues: readonly VNextCompositionIssue[]
} {
  const { plan, issues } = compileVNextCompositionsPlan(rev)
  const nextRev = applyEditPlanToRevision(rev, plan)
  return {
    plan,
    revision: nextRev,
    output: nextRev.source.slice(0, nextRev.source.utf16Length),
    issues,
  }
}
