/**
 * Quasar vNext — Semantic Visual Line Reducer for osu! Parity
 *
 * Reduces two HTML outputs (Quasar vNext preview vs osu-web golden) to a
 * canonical sequence of reader-visible lines carrying:
 *   - Container path (`ctx`): alignment divs, wells, spoilerboxes, quotes, lists,
 *     headings, imagemaps, and `<pre>` blocks (stripping pure editor `bb-*` scaffolding).
 *   - Inline style runs: bold, italic, underline, strikethrough, color, compounded
 *     relative `font-size`, `href`, `spoiler`, and inline `code`.
 *   - Void / media / interactive elements that carry no `TEXT_NODE`:
 *       `<img>`, `<a|span class="imagemap__link">`, `<audio>`, `<iframe>`.
 *   - Exact whitespace and line breaks inside `<pre>` blocks.
 *
 * Runs directly on Quasar vNext (`createDocumentRevision`, `renderVNextDocumentHtml`,
 * `exportVNextBBCode`) with zero legacy AST/HTMLRenderer dependency.
 */

import { normalizeCssColor } from './cssColor'
import { createDocumentRevision, type VNextDocumentRevision } from '../../VNext/DocumentRevision'
import { VNextDedicatedQueries } from '../../VNext/SemanticOverlays'
import { exportVNextBBCode } from '../../VNext/VNextExporter'
import { renderVNextDocumentHtml } from '../../VNext/VNextRenderer'
import type { DialectConfig } from '../../VNext/contracts'

export const OSU_PARITY_CONFIG: DialectConfig = {
  dialect: 'osu',
  pairing: 'osu',
  strictMode: false,
  tagRegistryVersion: 1,
}

export const MILIASTRY_PARITY_CONFIG: DialectConfig = {
  dialect: 'miliastry',
  pairing: 'quasar',
  strictMode: false,
  tagRegistryVersion: 1,
}

const BLOCK = new Set([
  'DIV', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'P', 'PRE', 'TABLE', 'TR', 'CENTER',
])

const MEDIA_PREFIX = '\uE000'
const MEDIA_SUFFIX = '\uE001'

/** Token marker for media / void / imagemap-link nodes emitted inside visible lines. */
export function isMediaToken(text: string): boolean {
  return text.includes(MEDIA_PREFIX)
}

interface Cell {
  readonly ch: string
  readonly key: string
}

interface InlineState {
  readonly props: Record<string, string>
  readonly fontScale: number
}

const BASE_INLINE: InlineState = { props: {}, fontScale: 100 }

function parseCssProp(style: string, name: string): string | null {
  const m = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, 'i').exec(style)
  return m ? m[1].trim() : null
}

function normalizeCssNumber(raw: string | null): string {
  if (!raw) return ''
  const trimmed = raw.trim().toLowerCase()
  const pct = /^([0-9]+(?:\.[0-9]+)?)%$/.exec(trimmed)
  if (pct) return `${Number(pct[1])}%`
  return trimmed
}

function normalizeUrlAttr(raw: string | null): string {
  return (raw ?? '').trim()
}

function inlineKey(el: Element, parent: InlineState, inPre: boolean): InlineState {
  const next: Record<string, string> = { ...parent.props }
  let fontScale = parent.fontScale
  const tag = el.tagName

  // osu! titles a quote with <h4>; the preview with <strong>. Both read as bold.
  if (tag === 'STRONG' || tag === 'B' || tag === 'H4') next.b = '1'
  else if (tag === 'EM' || tag === 'I') next.i = '1'
  else if (tag === 'U' || tag === 'INS') next.u = '1'
  else if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') next.s = '1'
  else if (tag === 'A' && !el.classList.contains('imagemap__link')) next.href = normalizeUrlAttr(el.getAttribute('href'))
  else if (tag === 'CODE' && !inPre) next.code = '1'

  if (el.classList.contains('spoiler')) next.spoiler = '1'

  const style = el.getAttribute('style') ?? ''
  const color = parseCssProp(style, 'color')
  if (color) next.color = normalizeCssColor(color)

  const fontSize = parseCssProp(style, 'font-size')
  if (fontSize) {
    const pct = /^([0-9]+(?:\.[0-9]+)?)%$/.exec(fontSize)
    if (pct) {
      fontScale = (fontScale * Number(pct[1])) / 100
      next['font-size'] = `${Math.round(fontScale)}%`
    } else {
      next['font-size'] = fontSize.toLowerCase()
    }
  }

  const className = el.getAttribute('class') ?? ''
  if (className.includes('bbcode-underline') || /text-decoration:\s*underline/i.test(style)) next.u = '1'
  if (/text-decoration:\s*line-through/i.test(style)) next.s = '1'

  return { props: next, fontScale }
}

/** Container classes that change how lines look; editor scaffolding (`bb-*`, `bbcode-code`) is normalized. */
function containerLabel(el: Element): string {
  const classes = [...el.classList].filter(
    (c) => !c.startsWith('bb-') && c !== 'bbcode' && c !== 'unordered' && c !== 'bbcode-code',
  )
  const tag = el.tagName
  // osu! writes a bullet list as <ol class="unordered">; the preview writes <ul>.
  if (tag === 'UL' || (tag === 'OL' && el.classList.contains('unordered'))) classes.unshift('list')
  else if (tag === 'OL') classes.unshift('list.ordered')
  else if (tag === 'LI') classes.unshift('item')
  else if (tag === 'BLOCKQUOTE') classes.unshift('quote')
  else if (tag === 'H2' || tag === 'H3') classes.unshift(tag.toLowerCase())
  else if (tag === 'PRE') classes.unshift('pre')
  return classes.sort().join('.')
}

function serializeStyleKey(props: Record<string, string>): string {
  return JSON.stringify(Object.entries(props).sort())
}

function formatMediaAtom(kind: string, fields: Record<string, string>): string {
  const body = Object.entries(fields)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')
  return `${MEDIA_PREFIX}[${kind}${body ? ' ' + body : ''}]${MEDIA_SUFFIX}`
}

export function visibleLines(html: string): string[] {
  const root = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html').body
  const lines: string[] = []
  let cur: Cell[] | null = null
  let ctx: string[] = []

  const close = (preserveSpaces = false) => {
    if (!cur) return
    if (!preserveSpaces) {
      while (cur.length && cur[0].ch === ' ') cur.shift()
      while (cur.length && cur[cur.length - 1].ch === ' ') cur.pop()
    }
    let out = ''
    let key: string | null = null
    for (const c of cur) {
      if (c.key !== key) {
        out += `{${c.key}}`
        key = c.key
      }
      out += c.ch
    }
    lines.push(`${ctx.join('>')}|${out}`)
    cur = null
  }

  const pushAtom = (atom: string, props: Record<string, string>) => {
    const key = serializeStyleKey(props)
    cur ??= []
    cur.push({ ch: atom, key })
  }

  const walkPre = (el: Element, state: InlineState) => {
    // Collect exact text inside <pre> preserving indentation & newlines.
    // HTML spec strips a single leading newline immediately after <pre>.
    const raw = (el.textContent ?? '').replace(/\r\n?/g, '\n')
    const trimmed = raw.startsWith('\n') ? raw.slice(1) : raw
    const cleaned = trimmed.endsWith('\n') ? trimmed.slice(0, -1) : trimmed
    const key = serializeStyleKey(state.props)
    const preLines = cleaned.split('\n')
    for (let i = 0; i < preLines.length; i++) {
      cur = []
      const lineText = preLines[i]
      for (const ch of lineText) cur.push({ ch, key })
      close(true)
    }
  }

  const walk = (node: Node, state: InlineState, inPre: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? '').replace(/[ \t\r\n]+/g, ' ')
      const key = serializeStyleKey(state.props)
      for (const ch of text) {
        // Collapsible whitespace never opens a line (it would be the gap between two <li>);
        // only a <br>, media element, or real text does.
        if (ch === ' ' && (!cur || !cur.length || cur[cur.length - 1].ch === ' ')) continue
        cur ??= []
        cur.push({ ch, key })
      }
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as Element
    if (el.hasAttribute('hidden') || /display:\s*none/i.test(el.getAttribute('style') ?? '')) return

    const tag = el.tagName
    if (tag === 'BR') {
      cur ??= []
      close()
      return
    }

    // Pure CSS arrow icon inside osu! spoilerbox link (zero content).
    if (el.classList.contains('bbcode-spoilerbox__link-icon')) return

    // Void & media elements with zero TEXT_NODEs — previously invisible!
    if (tag === 'IMG') {
      pushAtom(formatMediaAtom('img', { src: normalizeUrlAttr(el.getAttribute('src')) }), state.props)
      return
    }
    if (tag === 'AUDIO') {
      pushAtom(formatMediaAtom('audio', { src: normalizeUrlAttr(el.getAttribute('src')) }), state.props)
      return
    }
    if (tag === 'IFRAME') {
      pushAtom(formatMediaAtom('iframe', { src: normalizeUrlAttr(el.getAttribute('src')) }), state.props)
      return
    }
    if (el.classList.contains('imagemap__link')) {
      const style = el.getAttribute('style') ?? ''
      const rect = [
        normalizeCssNumber(parseCssProp(style, 'left')),
        normalizeCssNumber(parseCssProp(style, 'top')),
        normalizeCssNumber(parseCssProp(style, 'width')),
        normalizeCssNumber(parseCssProp(style, 'height')),
      ].join(',')
      const href = tag === 'A' ? normalizeUrlAttr(el.getAttribute('href')) : '#'
      const title = (el.getAttribute('title') ?? '').trim()
      pushAtom(formatMediaAtom('map-link', { href, rect, title }), state.props)
      return
    }

    const block = BLOCK.has(tag)
    const label = block ? containerLabel(el) : ''
    if (block) {
      close()
      if (label) ctx = [...ctx, label]
    }
    const next = inlineKey(el, state, inPre || tag === 'PRE')
    if (tag === 'PRE') {
      walkPre(el, next)
    } else {
      for (const child of el.childNodes) walk(child, next, inPre)
    }
    if (block) {
      close()
      if (label) ctx = ctx.slice(0, -1)
    }
  }

  for (const child of root.childNodes) walk(child, BASE_INLINE, false)
  close()
  return lines
}

/**
 * `trim()` as PHP does it — osu! runs the page through `PHP trim()`, which
 * strips only space, `\t`, `\n`, `\r`, NUL and `\v` (NOT U+3000 / U+00A0).
 */
export function phpTrim(text: string): string {
  return text.replace(/^[ \t\n\r\0\x0B]+/, '').replace(/[ \t\n\r\0\x0B]+$/, '')
}

/** osu-web's output wraps the page in `<div class='bbcode'>`. */
export const unwrapOsuHtml = (html: string): string =>
  html.trim().replace(/^<div class='bbcode'>/, '').replace(/<\/div>$/, '')

/** Parse a document with Quasar vNext under osu! dialect & osu! pairing. */
export function vNextOsuRevision(source: string): VNextDocumentRevision {
  return createDocumentRevision(source, OSU_PARITY_CONFIG)
}

/** Parse a document with Quasar vNext under Miliastry's default editor dialect. */
export function vNextMiliastryRevision(source: string): VNextDocumentRevision {
  return createDocumentRevision(source, MILIASTRY_PARITY_CONFIG)
}

const sharedDedicatedQueries = new VNextDedicatedQueries()

/** Render a vNext revision to osu-themed HTML (with OsuSemanticOverlay / OsuTitleClaims enabled). */
export function renderVNextOsuHtml(
  rev: VNextDocumentRevision,
  dedicatedQueries: VNextDedicatedQueries = sharedDedicatedQueries,
): string {
  return renderVNextDocumentHtml(rev.syntax, rev.source, {
    theme: 'osu',
    revision: rev,
    dedicatedQueries,
  })
}

/** What Quasar vNext's osu! preview renders for a raw BBCode source. */
export function previewHTML(source: string): string {
  return renderVNextOsuHtml(vNextOsuRevision(source))
}

/** Export Miliastry source to osu! BBCode via Quasar vNext exporter. */
export function exportMiliastryToOsu(source: string): string {
  const rev = vNextMiliastryRevision(source)
  return exportVNextBBCode(rev.syntax, rev.source, { target: 'osu' })
}

export function firstDifference(a: string[], b: string[]): string {
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) {
      return `line ${i + 1}\n  preview: ${a[i] ?? '(none)'}\n  osu!:    ${b[i] ?? '(none)'}`
    }
  }
  return 'identical'
}
