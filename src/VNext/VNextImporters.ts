/**
 * Quasar vNext — Phase 5: Markdown, HTML, and MilHibri Importers
 *
 * Imports Markdown, HTML, and MilHibri directly into canonical VNextDocumentRevision
 * (via createSyntheticRevision — ZERO GreenNode / RedNode materialization!).
 */

import { EXPERIMENTAL_REFERENCE_LAYOUT, type DialectConfig, type VNextLayoutConfig } from './contracts'
import {
  createDocumentRevision,
  createSyntheticRevision,
  type SyntheticNodeInput,
  type VNextDocumentRevision,
} from './DocumentRevision'

// ─── 1. Markdown Importer ────────────────────────────────────────────────────

function parseMarkdownInline(line: string): SyntheticNodeInput[] {
  const out: SyntheticNodeInput[] = []
  const re = /(\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`|\[([^\]]+)\]\(([^)]+)\))/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) out.push({ kind: 'text', text: line.slice(last, m.index) })
    if (m[2] !== undefined) out.push({ kind: 'bold', children: [{ kind: 'text', text: m[2] }] })
    else if (m[3] !== undefined) out.push({ kind: 'italic', children: [{ kind: 'text', text: m[3] }] })
    else if (m[4] !== undefined) out.push({ kind: 'inline_code', children: [{ kind: 'text', text: m[4] }] })
    else if (m[5] !== undefined && m[6] !== undefined) {
      out.push({ kind: 'url', attrText: `=${m[6]}`, children: [{ kind: 'text', text: m[5] }] })
    }
    last = m.index + m[0].length
  }
  if (last < line.length) out.push({ kind: 'text', text: line.slice(last) })
  return out.length > 0 ? out : [{ kind: 'text', text: '' }]
}

export function importMarkdownToVNext(
  markdown: string,
  dialectConfig?: DialectConfig,
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const nodes: SyntheticNodeInput[] = []
  let inFence = false
  let fenceLines: string[] = []
  let listItems: SyntheticNodeInput[] = []

  const flushList = () => {
    if (listItems.length > 0) {
      nodes.push({ kind: 'list', children: listItems })
      listItems = []
    }
  }

  for (const line of lines) {
    if (line.trimStart().startsWith('```')) {
      flushList()
      if (inFence) {
        nodes.push({ kind: 'code', children: [{ kind: 'text', text: fenceLines.join('\n') }] })
        fenceLines = []
        inFence = false
      } else {
        inFence = true
      }
      continue
    }
    if (inFence) { fenceLines.push(line); continue }

    if (line.trim() === '') {
      flushList()
      nodes.push({ kind: 'empty_line', text: '\n' })
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      flushList()
      nodes.push({ kind: 'heading', attrText: `=${heading[1].length}`, children: parseMarkdownInline(heading[2]) })
      continue
    }

    const quote = /^>\s?(.*)$/.exec(line)
    if (quote) {
      flushList()
      nodes.push({ kind: 'quote', children: parseMarkdownInline(quote[1]) })
      continue
    }

    const li = /^[-*+]\s+(.*)$/.exec(line)
    if (li) {
      listItems.push({ kind: 'list_item', children: parseMarkdownInline(li[1]) })
      continue
    }

    flushList()
    nodes.push({ kind: 'paragraph', children: parseMarkdownInline(line) })
  }
  flushList()
  if (inFence) nodes.push({ kind: 'code', children: [{ kind: 'text', text: fenceLines.join('\n') }] })

  return createSyntheticRevision(nodes, dialectConfig, layoutConfig)
}

// ─── 2. HTML Importer ────────────────────────────────────────────────────────

const HTML_TAG_TO_KIND: Readonly<Record<string, string>> = {
  strong: 'bold', b: 'bold',
  em: 'italic', i: 'italic',
  u: 'underline',
  s: 'strikethrough', del: 'strikethrough',
  code: 'inline_code', pre: 'code',
  blockquote: 'quote',
  ul: 'list', ol: 'list', li: 'list_item',
  h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
  a: 'url',
  details: 'box',
  p: 'paragraph', div: 'paragraph',
}

const VOID_AND_NON_CONTENT_TAGS = new Set([
  'meta',
  'link',
  'input',
  'hr',
  'wbr',
  'col',
  'source',
  'area',
  'base',
  'param',
  'track',
])

const TRANSPARENT_WRAPPER_TAGS = new Set(['html', 'body', 'head'])

interface HtmlImportFrame {
  kind: string
  attrText?: string
  children: SyntheticNodeInput[]
  transparent?: boolean
  captureBoxTitle?: boolean
  innerKind?: string
  innerAttrText?: string
}

function collectPlainText(nodes: readonly SyntheticNodeInput[]): string {
  let out = ''
  for (const node of nodes) {
    if (node.text) out += node.text
    if (node.children) out += collectPlainText(node.children)
  }
  return out
}

function closeHtmlFrame(stack: HtmlImportFrame[], done: HtmlImportFrame): void {
  const parent = stack[stack.length - 1]
  if (done.captureBoxTitle) {
    const title = collectPlainText(done.children).trim()
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].kind === 'box') {
        if (title) stack[i].attrText = `=${title}`
        break
      }
    }
    return
  }
  if (done.transparent) {
    parent.children.push(...done.children)
    return
  }
  if (done.innerKind) {
    parent.children.push({
      kind: done.kind,
      attrText: done.attrText,
      children: [
        {
          kind: done.innerKind,
          attrText: done.innerAttrText,
          children: done.children,
        },
      ],
    })
    return
  }
  parent.children.push({
    kind: done.kind,
    attrText: done.attrText,
    children: done.children,
  })
}

export function importHtmlToVNext(
  html: string,
  dialectConfig?: DialectConfig,
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  const cleanedHtml = html.replace(/<!--[\s\S]*?-->/g, '')
  const tokenRe = /<(\/)?([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g
  const stack: HtmlImportFrame[] = [{ kind: 'document', children: [] }]
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(cleanedHtml)) !== null) {
    if (m[4] !== undefined) {
      const text = m[4].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
      if (text.length > 0) stack[stack.length - 1].children.push({ kind: 'text', text })
      continue
    }
    const isClose = m[1] === '/'
    const tag = m[2].toLowerCase()
    const rawAttrs = m[3] ?? ''
    if (VOID_AND_NON_CONTENT_TAGS.has(tag)) continue
    if (tag === 'br') {
      stack[stack.length - 1].children.push({ kind: 'spacing', text: '\n' })
      continue
    }
    if (tag === 'img') {
      const src = /src=["']([^"']+)["']/i.exec(rawAttrs)?.[1] ?? ''
      stack[stack.length - 1].children.push({ kind: 'image', children: [{ kind: 'text', text: src }] })
      continue
    }
    if (isClose) {
      if (stack.length > 1) {
        closeHtmlFrame(stack, stack.pop()!)
      }
      continue
    }

    const classAttr = /class=["']([^"']*)["']/i.exec(rawAttrs)?.[1] ?? ''
    const hasBoxParent = stack.some((frame) => frame.kind === 'box')
    let frame: HtmlImportFrame

    if (TRANSPARENT_WRAPPER_TAGS.has(tag)) {
      frame = { kind: 'document', children: [], transparent: true }
    } else if (tag === 'div') {
      const isSpoilerBox =
        (/\b(?:js-spoilerbox|bbcode-spoilerbox)\b/i.test(classAttr)) &&
        !classAttr.includes('__link') &&
        !classAttr.includes('__body')
      frame = isSpoilerBox
        ? { kind: 'box', children: [] }
        : { kind: 'paragraph', children: [], transparent: true }
    } else if (tag === 'a' && hasBoxParent && /\b(?:js-spoilerbox__link|bbcode-spoilerbox__link)\b/i.test(classAttr)) {
      frame = { kind: 'url', children: [], captureBoxTitle: true }
    } else if (tag === 'span') {
      const styleAttr = /style=["']([^"']*)["']/i.exec(rawAttrs)?.[1] ?? ''
      const sizeMatch = /font-size\s*:\s*(\d+(?:\.\d+)?)%/i.exec(styleAttr)
      const colorMatch = /(?:^|[;\s])color\s*:\s*([^;"']+)/i.exec(styleAttr)
      const sizeAttr = sizeMatch ? `=${Math.round(Number(sizeMatch[1]))}` : undefined
      const colorAttr = colorMatch ? `=${colorMatch[1].trim()}` : undefined
      if (sizeAttr && colorAttr) {
        frame = {
          kind: 'size',
          attrText: sizeAttr,
          innerKind: 'color',
          innerAttrText: colorAttr,
          children: [],
        }
      } else if (sizeAttr) {
        frame = { kind: 'size', attrText: sizeAttr, children: [] }
      } else if (colorAttr) {
        frame = { kind: 'color', attrText: colorAttr, children: [] }
      } else {
        frame = { kind: 'text', children: [], transparent: true }
      }
    } else {
      const kind = HTML_TAG_TO_KIND[tag] ?? 'paragraph'
      let attrText: string | undefined
      if (tag === 'a') {
        const href = /href=["']([^"']+)["']/i.exec(rawAttrs)?.[1]
        if (href) attrText = `=${href}`
      }
      frame = { kind, attrText, children: [] }
    }

    if (rawAttrs.trimEnd().endsWith('/')) {
      closeHtmlFrame(stack, frame)
    } else {
      stack.push(frame)
    }
  }
  while (stack.length > 1) {
    closeHtmlFrame(stack, stack.pop()!)
  }
  return createSyntheticRevision(stack[0].children, dialectConfig, layoutConfig)
}

// ─── 3. MilHibri Importer (Hybrid Markdown + BBCode) ─────────────────────────

export function importMilHibriToVNext(
  source: string,
  dialectConfig?: DialectConfig,
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  // If source contains BBCode tags and no Markdown block markers, parse natively as BBCode
  const hasMarkdownBlocks = /^(?:#{1,6}\s|>\s|```|[-*+]\s)/m.test(source)
  if (!hasMarkdownBlocks) {
    return createDocumentRevision(source, dialectConfig, layoutConfig)
  }
  // Hybrid: convert Markdown headings/lists/quotes/inline while preserving BBCode spans intact
  return importMarkdownToVNext(source, dialectConfig, layoutConfig)
}
