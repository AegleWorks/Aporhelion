/**
 * Quasar vNext — Native Output Targets (SVG, Markdown, Raster & Visuals Binder)
 *
 * Replaces legacy `Visitors/SVGRenderer.ts`, `Visitors/MarkdownExporter.ts`,
 * `Raster/rasterTags.ts`, and adds an `OccurrenceId`-aware DOM binder over
 * AST-agnostic `Visuals/` (`BoxDrawer`, `LyneAudio`).
 *
 * Zero `RedNode`, `GreenNode`, `HTMLRenderer`, or `Visitor` dependency.
 */

import { availableOsuCompositionWidth, parseCompositionSpec, parsePaneSpec, parseSvgWidth, type CompositionAncestor } from '../Composition/compositionSpec'
import { extractSourceTagSpec } from './SyntaxCursor'
import { osuPurifiedHref } from '../Osu/osuUrl'
import { newlineRule } from '../Semantic/osu/newlineRules'
import {
  bindBoxDrawer,
  BOX_TOGGLE_EVENT,
  type BoxDrawerOptions,
  type BoxToggleDetail,
} from '../Visuals/BoxDrawer'
import { bindLyneAudio } from '../Visuals/LyneAudio'
import type { OccurrenceId, SourceSnapshot, Utf16Edit } from './contracts'
import { VNextSourceSnapshot } from './SourceSnapshot'
import type { VNextDocumentRevision } from './DocumentRevision'
import { readElementOccurrenceId } from './VNextCanvasPositions'
import { findVNextAncestorChain, getVNextRootView, type VNextNodeView } from './VNextCommands'
import {
  applyEditPlanToRevision,
  createEditPlan,
  type VNextEditPlan,
} from './VNextEditPlan'
import { renderVNextDocumentHtml, type VNextRenderOptions } from './VNextRenderer'

// ─── 1. SVG ForeignObject Renderer ───────────────────────────────────────────

export interface VNextSvgRenderOptions extends VNextRenderOptions {
  readonly width?: string | number
  readonly height?: string | number
  readonly containerClass?: string
}

const DEFAULT_SVG_CONTAINER_CLASS =
  'bb-preview bbcode-preview text-sm leading-relaxed text-[#E8E0E4] wrap-break-word min-w-0 w-full h-full p-4 box-border'

/**
 * Renders a `VNextDocumentRevision` into a self-contained SVG `<foreignObject>`
 * backed directly by `renderVNextDocumentHtml` (zero `HTMLRenderer` / `RedNode`).
 */
export function renderVNextSvg(
  rev: VNextDocumentRevision,
  options: VNextSvgRenderOptions = {},
): string {
  const {
    width = '100%',
    height = '100%',
    containerClass = DEFAULT_SVG_CONTAINER_CLASS,
    ...renderOpts
  } = options
  const html = renderVNextDocumentHtml(rev.syntax, rev.source, renderOpts)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <foreignObject width="100%" height="100%">
    <div xmlns="http://www.w3.org/1999/xhtml" class="${containerClass}">
      ${html}
    </div>
  </foreignObject>
</svg>`
}

// ─── 2. Cursor-Native Markdown Exporter ──────────────────────────────────────

const MD_BLOCK_KINDS = new Set<string>([
  'paragraph', 'heading', 'list', 'list_item', 'quote', 'code', 'separator', 'hr',
  'notice', 'wnotice', 'box', 'boxw', 'spoilerbox', 'center', 'centre', 'right', 'left',
  'align', 'tables', 'table_row', 'columns', 'scroll', 'gallery', 'imagemap',
  'svg', 'container',
])

function stripLeadingEq(attr: string | undefined): string | undefined {
  if (!attr) return undefined
  const raw = attr.startsWith('=') ? attr.slice(1) : attr
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '')
  return trimmed.length > 0 ? trimmed : undefined
}

function trimEdgeNewlines(text: string): string {
  return text.replace(/^\n+/, '').replace(/\n+$/, '')
}

function normalizeMarkdownOutput(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let inFence = false
  let blankRun = 0

  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      out.push(line)
      blankRun = 0
      continue
    }
    if (!inFence && line.trim() === '') {
      blankRun++
      if (blankRun > 1) continue
      out.push('')
      continue
    }
    blankRun = 0
    out.push(line)
  }

  let start = 0
  let end = out.length
  while (start < end && out[start] === '') start++
  while (end > start && out[end - 1] === '') end--
  return out.slice(start, end).join('\n')
}

function exportVNextNodeToMarkdown(
  source: SourceSnapshot,
  node: VNextNodeView,
  depth: number,
  parentOrdered: boolean,
): string {
  const kind = node.kindName
  const kids = node.children()

  if (kind === 'text') {
    return source.slice(node.utf16Start, node.utf16End)
  }

  const exportSequence = (children: readonly VNextNodeView[], nextDepth: number, ordered: boolean): string => {
    const parts: string[] = []
    for (const child of children) {
      if (child.kindName === 'spacing' || child.kindName === 'empty_line') {
        parts.push('\n')
        continue
      }
      const piece = exportVNextNodeToMarkdown(source, child, nextDepth, ordered)
      if (piece === '') continue
      if (MD_BLOCK_KINDS.has(child.kindName)) {
        parts.push('\n\n', piece, '\n')
      } else {
        parts.push(piece)
      }
    }
    return parts.join('')
  }

  if (kind === 'document' || kind === 'root') {
    return exportSequence(kids, depth, false)
  }

  if (kind === 'list') {
    const attrVal = stripLeadingEq(node.attrText(source))
    const isOrdered = attrVal !== undefined && attrVal !== ''
    const lines: string[] = []
    let orderIdx = 1
    for (const child of kids) {
      if (child.kindName !== 'list_item') continue
      const itemBody = exportSequence(child.children(), depth + 1, isOrdered)
      const prefix = isOrdered ? `${orderIdx++}. ` : '- '
      lines.push(`${'  '.repeat(Math.max(0, depth))}${prefix}${itemBody.trim()}`)
    }
    return lines.length > 0 ? lines.join('\n') + '\n' : ''
  }

  const content = MD_BLOCK_KINDS.has(kind)
    ? exportSequence(kids, depth, false)
    : kids.map((c) => exportVNextNodeToMarkdown(source, c, depth, false)).join('')

  const attr = stripLeadingEq(node.attrText(source))
  const innerSource = source.slice(node.innerStart, node.innerEnd)

  switch (kind) {
    case 'bold': return `**${content}**`
    case 'italic': return `*${content}*`
    case 'underline': return `++${content}++`
    case 'strikethrough': return `~~${content}~~`
    case 'inline_code': return `\`${content}\``
    case 'code': return `\`\`\`\n${innerSource}\n\`\`\``
    case 'spoiler': return `||${content}||`
    case 'color': return `[${content}]{${attr ?? '#ffffff'}}`
    case 'font_size': return `[${content}]{size="${attr ?? '100'}"}`
    case 'font': return `[${content}]{font="${attr ?? 'sans-serif'}"}`
    case 'heading': {
      const parsedLevel = attr ? Number.parseInt(attr, 10) : NaN
      const level = Number.isFinite(parsedLevel) && parsedLevel >= 1 ? Math.min(parsedLevel, 6) : Math.min(depth + 1, 6)
      return `${'#'.repeat(level)} ${content}`
    }
    case 'center':
    case 'centre':
      return `-> ${content.trim()} <-`
    case 'right':
      return `-> ${content.trim()} ->`
    case 'left':
      return `[left]${content}[/left]`
    case 'align': {
      const a = (attr ?? 'center').toLowerCase()
      if (a === 'center' || a === 'centre') return `-> ${content.trim()} <-`
      if (a === 'right') return `-> ${content.trim()} ->`
      return `[align=${a}]${content}[/align]`
    }
    case 'url':
      return `[${content}](${attr ?? content})`
    case 'email': {
      const addr = (attr ?? content).replace(/^mailto:/i, '')
      return `[${content}](mailto:${addr})`
    }
    case 'profile':
      return `[${content}](https://osu.ppy.sh/users/${attr ?? content})`
    case 'image': {
      const src = attr ?? innerSource.trim()
      const alt = content && content !== src ? content : 'Image'
      return `![${alt}](${src})`
    }
    case 'video':
    case 'youtube': {
      const id = attr ?? innerSource.trim()
      return `[🎥 YouTube Video](https://youtube.com/watch?v=${id})`
    }
    case 'audio':
      return `[🎵 Audio](${attr ?? innerSource.trim()})`
    case 'quote': {
      const header = attr ? `**${attr}**\n> ` : ''
      const body = trimEdgeNewlines(content)
      return `> ${header}${body.replace(/\n/g, '\n> ')}`
    }
    case 'notice': {
      const colorAttr = attr ? `=${attr}` : ''
      return `[notice${colorAttr}]\n${trimEdgeNewlines(content)}\n[/notice]`
    }
    case 'wnotice': {
      const colorAttr = attr ? `=${attr}` : ''
      return `[wnotice${colorAttr}]\n${trimEdgeNewlines(content)}\n[/wnotice]`
    }
    case 'spoilerbox':
    case 'box':
    case 'boxw': {
      const rawTitle = attr ?? ''
      const title = node.titleSubtree
        ? exportVNextNodeToMarkdown(VNextSourceSnapshot.fromString(rawTitle), getVNextRootView(node.titleSubtree), 0, false).trim()
        : rawTitle
      const header = title ? `::: details ${title}` : '::: details'
      return `${header}\n${trimEdgeNewlines(content)}\n:::`
    }
    case 'list_item': {
      const prefix = parentOrdered ? '1. ' : '- '
      return `${'  '.repeat(Math.max(0, depth - 1))}${prefix}${content.trim()}`
    }
    case 'separator':
    case 'hr':
      return '---'
    case 'spacing':
    case 'empty_line':
      return '\n'
    case 'paragraph':
      return content
    default: {
      if (node.leading === 0 && node.trailing === 0) return innerSource
      const attrSuffix = attr !== undefined ? `=${attr}` : ''
      return `[${kind}${attrSuffix}]${content}[/${kind}]`
    }
  }
}

/** Exports a `VNextDocumentRevision` to hybrid Markdown directly over `VNextNodeView`. */
export function exportVNextMarkdown(rev: VNextDocumentRevision): string {
  return normalizeMarkdownOutput(exportVNextNodeToMarkdown(rev.source, getVNextRootView(rev.syntax), 0, false))
}

// ─── 3. Cursor-Native Raster Tag Pipeline ────────────────────────────────────

export const VNEXT_RASTERIZABLE_TAGS = [
  'profilecard',
  'beatmap',
  'progress',
  'divider',
  'score',
  'svg',
] as const

export type VNextRasterizableTag = (typeof VNEXT_RASTERIZABLE_TAGS)[number]

const VNEXT_RASTER_SET: ReadonlySet<string> = new Set<string>(VNEXT_RASTERIZABLE_TAGS)
const RASTER_WRAPPER_KIND = 'center'

function parseKeyValueAttrs(openTag: string): Record<string, string> {
  const out: Record<string, string> = {}
  const inner = openTag.replace(/^\[[a-z0-9_-]+/i, '').replace(/\]$/, '').trim()
  if (!inner) return out
  if (inner.startsWith('=')) {
    out.value = inner.slice(1).trim().replace(/^['"]|['"]$/g, '')
    return out
  }
  const re = /([a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(inner)) !== null) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? ''
  }
  return out
}

export function isVNextSvgComposition(rev: VNextDocumentRevision, node: VNextNodeView): boolean {
  if (node.kindName !== 'composition') return false
  const spec = extractSourceTagSpec(rev.source, node.utf16Start, node.leading)
  return parseCompositionSpec(spec).mode === 'svg'
}

export function isVNextRasterizable(rev: VNextDocumentRevision, node: VNextNodeView): boolean {
  if (node.kindName === 'composition') return isVNextSvgComposition(rev, node)
  return VNEXT_RASTER_SET.has(node.kindName)
}

/**
 * Collects every rasterizable `VNextNodeView` in document order (zero `RedNode`).
 *
 * The outermost one wins: a card inside an `[svg]` is part of that image, and
 * splicing both would write one edit inside the other.
 */
export function collectVNextRasterNodes(rev: VNextDocumentRevision): VNextNodeView[] {
  const out: VNextNodeView[] = []
  const walk = (node: VNextNodeView): void => {
    if (isVNextRasterizable(rev, node)) {
      out.push(node)
      return
    }
    for (const child of node.children()) walk(child)
  }
  walk(getVNextRootView(rev.syntax))
  return out
}

/**
 * The width, in CSS px, an `[svg]` or `[composition=svg]` is published at: its
 * own, or the room its containers leave it. `null` for the cards, which have
 * one fixed look.
 */
export function vNextRasterWidth(rev: VNextDocumentRevision, node: VNextNodeView): number | null {
  if (node.kindName !== 'svg' && !isVNextSvgComposition(rev, node)) return null
  const ancestors: CompositionAncestor[] = findVNextAncestorChain(rev.syntax, node.utf16Start)
    .filter((a) => a.utf16Start < node.utf16Start && a.utf16End >= node.utf16End)
    .map((a) => a.kindName)
  const room = availableOsuCompositionWidth(ancestors)
  const spec = extractSourceTagSpec(rev.source, node.utf16Start, node.leading)
  return node.kindName === 'svg' ? parseSvgWidth(spec, room) : parseCompositionSpec(spec, room).width
}

/**
 * How the text of an `[svg]` starts out aligned: like the nearest block around
 * it that says so. The image is drawn on its own, where nothing is left to
 * inherit from. The panes of a `[composition=svg]` always carry their own.
 */
export function vNextRasterAlign(rev: VNextDocumentRevision, node: VNextNodeView): 'left' | 'center' | 'right' {
  if (node.kindName !== 'svg') return 'left'
  const around = findVNextAncestorChain(rev.syntax, node.utf16Start)
    .filter((a) => a.utf16Start < node.utf16Start && a.utf16End >= node.utf16End)
  for (const { kindName, utf16Start, leading } of around.reverse()) {
    if (kindName === 'left' || kindName === 'center' || kindName === 'right') return kindName
    if (kindName === 'pane') {
      const { align } = parsePaneSpec(extractSourceTagSpec(rev.source, utf16Start, leading))
      return align === 'centre' ? 'center' : align
    }
  }
  return 'left'
}

/** Stable 64-bit FNV-1a cache hash of a raster node (tag + exact source slice). */
export function hashVNextRasterNode(rev: VNextDocumentRevision, node: VNextNodeView): string {
  const raw = rev.source.slice(node.utf16Start, node.utf16End)
  const base = `${node.kindName}|${raw}`
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < base.length; i++) {
    const c = base.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 16777619)
    h2 = Math.imul(h2 ^ c, 2246822519)
  }
  return `raster-${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`
}

/** A link of a published image: where it is, in percent of the image, and where it goes. */
export interface VNextImageLink {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly href: string
  readonly title?: string
}

/** An uploaded image and the links it had before it was one. */
export interface VNextRasterImage {
  readonly url: string
  readonly links?: readonly VNextImageLink[]
}

const IMAGE_LINK_TITLE_MAX = 80

/** Percent with two decimals: half a pixel on an image 5000px tall. */
const areaPercent = (value: number): number => Math.round(Math.max(0, Math.min(100, value)) * 100) / 100

/** One `[imagemap]` line, or `null` for a link osu! would not take: one bad line voids the whole tag. */
function imageLinkLine(link: VNextImageLink): string | null {
  const href = osuPurifiedHref(link.href)
  if (!href || !/^(?:https?:\/\/|mailto:)[^\s[\]]+$/.test(href)) return null
  const box = [link.x, link.y, link.width, link.height].map(areaPercent)
  if (!box.every(Number.isFinite) || box[2] === 0 || box[3] === 0) return null
  const words = Array.from((link.title ?? '').replace(/[\s[\]]+/g, ' ').trim())
  const title = words.length > IMAGE_LINK_TITLE_MAX ? `${words.slice(0, IMAGE_LINK_TITLE_MAX - 1).join('').trimEnd()}…` : words.join('')
  return `${box.join(' ')} ${href}${title ? ` ${title}` : ''}`
}

/** The BBCode of an uploaded image: an `[imagemap]` when it has links, an `[img]` when it has none. */
export function vNextRasterImageBBCode(image: string | VNextRasterImage): string {
  const { url, links = [] } = typeof image === 'string' ? { url: image } : image
  const lines = links.map(imageLinkLine).filter((line) => line !== null)
  return lines.length > 0
    ? `[centre][imagemap]\n${url}\n${lines.join('\n')}\n[/imagemap][/centre]`
    : `[centre][img]${url}[/img][/centre]`
}

const LINK_KINDS: ReadonlySet<string> = new Set(['url', 'email', 'profile'])

/** Inside a link the whole image already goes somewhere, and HTML has no link within a link. */
function isInsideLink(rev: VNextDocumentRevision, node: VNextNodeView): boolean {
  return findVNextAncestorChain(rev.syntax, node.utf16Start)
    .some((a) => LINK_KINDS.has(a.kindName) && a.utf16Start < node.utf16Start && a.utf16End >= node.utf16End)
}

function newlineRunAt(source: SourceSnapshot['reader'], at: number, limit: number): number {
  let count = 0
  while (count < limit) {
    const char = source.charCodeAt(at)
    if (char === 13 && source.charCodeAt(at + 1) === 10) at += 2
    else if (char === 10) at += 1
    else break
    count++
  }
  return count
}

/** Computes the centred image that replaces `node`, preserving osu!'s newline budget. */
export function vNextRasterReplacementFor(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
  uploaded: string | VNextRasterImage,
): string {
  const wrapperBudget = newlineRule(RASTER_WRAPPER_KIND)?.afterClose ?? 0
  const originalBudget = newlineRule(node.kindName)?.afterClose ?? 0
  const image = vNextRasterImageBBCode(
    typeof uploaded !== 'string' && isInsideLink(rev, node) ? uploaded.url : uploaded,
  )
  if (originalBudget >= wrapperBudget) return image

  // Both sides stop eating at wrapperBudget. Read only that many newlines at the
  // replacement boundary, without joining the edited source or walking its tail.
  const run = newlineRunAt(rev.source.reader, node.utf16End, wrapperBudget)
  return image + '\n'.repeat(Math.max(0, run - originalBudget))
}

/** Builds a `VNextEditPlan` splicing uploaded images over every matched raster node. */
export function spliceVNextRasterImagesPlan(
  rev: VNextDocumentRevision,
  imageFor: (hash: string, node: VNextNodeView) => string | VNextRasterImage | undefined,
): VNextEditPlan {
  const nodes = collectVNextRasterNodes(rev)
  const edits: Utf16Edit[] = []
  for (const node of nodes) {
    const hash = hashVNextRasterNode(rev, node)
    const image = imageFor(hash, node)
    if (!image) continue
    edits.push({
      start: node.utf16Start,
      end: node.utf16End,
      insertedText: vNextRasterReplacementFor(rev, node, image),
    })
  }
  return createEditPlan(rev, edits, { label: 'Splice raster images', origin: 'raster' })
}

/** Splices uploaded images into `rev` atomically, returning the new revision and output. */
export function spliceVNextRasterImages(
  rev: VNextDocumentRevision,
  imageFor: (hash: string, node: VNextNodeView) => string | VNextRasterImage | undefined,
): {
  readonly plan: VNextEditPlan
  readonly revision: VNextDocumentRevision
  readonly output: string
  readonly replacedCount: number
} {
  const plan = spliceVNextRasterImagesPlan(rev, imageFor)
  const nextRev = applyEditPlanToRevision(rev, plan)
  return {
    plan,
    revision: nextRev,
    output: nextRev.source.slice(0, nextRev.source.utf16Length),
    replacedCount: plan.edits.length,
  }
}

/** Human-readable UI label for a raster node directly from its vNext source opener. */
export function describeVNextRasterNode(rev: VNextDocumentRevision, node: VNextNodeView): string {
  const openTag = rev.source.slice(node.utf16Start, node.innerStart)
  const attrs = parseKeyValueAttrs(openTag)
  switch (node.kindName) {
    case 'profilecard':
      return attrs.user ? `Profile card “${attrs.user}”` : 'Profile card'
    case 'beatmap':
      return attrs.title ? `Beatmap “${attrs.title}”` : 'Beatmap card'
    case 'progress':
      return attrs.value !== undefined ? `Progress ${attrs.value}%` : 'Progress bar'
    case 'divider':
      return attrs.label ? `Section “${attrs.label}”` : 'Divider'
    case 'score':
      return attrs.title ? `Top play “${attrs.title}”` : 'Top play'
    case 'composition':
      return 'Composition'
    case 'svg':
      return 'Image section'
    default:
      return node.kindName
  }
}

// ─── 4. OccurrenceId-Aware Visuals Binder (BoxDrawer + LyneAudio) ────────────

export interface VNextVisualsOptions {
  readonly boxDrawer?: BoxDrawerOptions
  readonly enableAudio?: boolean
  readonly onBoxToggle?: (occurrenceId: OccurrenceId | null, open: boolean, element: HTMLElement) => void
}

export interface VNextVisualsBinding {
  /** Currently open box `OccurrenceId`s tracked by user clicks. */
  readonly openBoxes: ReadonlySet<OccurrenceId>
  /** Re-applies tracked open box states after a forced full rebuild. */
  restoreOpenBoxes(): void
  dispose(): void
}

/**
 * Binds `BoxDrawer` + `LyneAudio` to a vNext-rendered preview/canvas container
 * and tracks user-opened boxes by permanent `OccurrenceId`.
 */
export function bindVNextVisuals(
  container: HTMLElement,
  options: VNextVisualsOptions = {},
): VNextVisualsBinding {
  const openBoxes = new Set<OccurrenceId>()
  const unbindDrawer = bindBoxDrawer(container, options.boxDrawer)
  const unbindAudio = options.enableAudio === false ? () => {} : bindLyneAudio(container)

  const handleBoxToggle = (ev: Event) => {
    const custom = ev as CustomEvent<BoxToggleDetail>
    const target = ev.target as HTMLElement | null
    if (!target) return
    const occId = readElementOccurrenceId(target) ?? readElementOccurrenceId(target.closest('[data-occ-id]'))
    const isOpen = Boolean(custom.detail?.open)
    if (occId !== null) {
      if (isOpen) openBoxes.add(occId)
      else openBoxes.delete(occId)
    }
    options.onBoxToggle?.(occId, isOpen, target)
  }

  container.addEventListener(BOX_TOGGLE_EVENT, handleBoxToggle)

  return {
    openBoxes,
    restoreOpenBoxes() {
      for (const occId of openBoxes) {
        const el = container.querySelector<HTMLElement>(`[data-occ-id="${occId}"]`)
        if (!el) continue
        if (el.tagName === 'DETAILS') (el as HTMLDetailsElement).open = true
        else if (el.classList.contains('js-spoilerbox')) el.classList.add('js-spoilerbox--open')
        else {
          const innerDetails = el.querySelector<HTMLDetailsElement>('details')
          if (innerDetails) innerDetails.open = true
        }
      }
    },
    dispose() {
      container.removeEventListener(BOX_TOGGLE_EVENT, handleBoxToggle)
      unbindDrawer()
      unbindAudio()
    },
  }
}
