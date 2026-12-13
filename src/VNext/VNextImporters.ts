/**
 * Quasar vNext — Phase 5: Markdown, HTML, and MilHibri Importers
 *
 * Imports Markdown, HTML, and MilHibri directly into canonical VNextDocumentRevision
 * (via createSyntheticRevision — ZERO GreenNode / RedNode materialization!).
 */

import type { MarkdownNode } from '../Markdown/MarkdownAST'
import { scanMarkdown } from '../Markdown/MarkdownLexer'
import { parseInlineMarkdown, parseMarkdown } from '../Markdown/MarkdownParser'
import { rewriteMarkdownBlocks } from '../MilHibri/MarkdownBlocks'
import { usesBBCodeStructure } from '../MilHibri/sourceMode'
import { getVNextRootView, type VNextNodeView } from './VNextCommands'
import { exportVNextBBCode } from './VNextExporter'
import { findAncestorsAtOffset } from './SyntaxCursor'
import { EXPERIMENTAL_REFERENCE_LAYOUT, type DialectConfig, type VNextLayoutConfig } from './contracts'
import {
  createDocumentRevision,
  createSyntheticRevision,
  type SyntheticNodeInput,
  type VNextDocumentRevision,
} from './DocumentRevision'

// ─── 1. Markdown Importer ────────────────────────────────────────────────────

function markdownNode(node: MarkdownNode): SyntheticNodeInput {
  const children = 'children' in node ? node.children.map(markdownNode) : undefined
  const attr = (value: string | number | undefined) => value ? `=${value}` : undefined
  switch (node.type) {
    case 'text': return { kind: 'text', text: node.value }
    case 'spacing':
    case 'empty_line': return { kind: node.type, text: '\n' }
    case 'code_block':
    case 'code_inline': return {
      kind: node.type === 'code_block' ? 'code' : 'inline_code',
      children: [{ kind: 'text', text: node.value }],
    }
    case 'strong': return { kind: 'bold', children }
    case 'emphasis': return { kind: 'italic', children }
    case 'heading': return { kind: 'heading', attrText: attr(node.level), children }
    case 'blockquote': return { kind: 'quote', attrText: attr(node.source), children }
    case 'link': return { kind: 'url', attrText: attr(node.url), children }
    case 'image': return { kind: 'image', children: [{ kind: 'text', text: node.url }] }
    case 'list': return { kind: 'list', attrText: node.ordered ? '=1' : undefined, children }
    case 'color':
    case 'notice':
    case 'wnotice': return { kind: node.type, attrText: attr(node.color), children }
    case 'font': return { kind: 'font', attrText: attr(node.font), children }
    case 'font_size': return { kind: 'font_size', attrText: attr(node.size), children }
    case 'box':
    case 'spoilerbox': return { kind: node.type, attrText: attr(node.rawTitle ?? node.title), children }
    case 'bbcode_tag': {
      const name = node.tagName.toLowerCase()
      return {
        kind: name === 'img' ? 'image' : name === 'youtube' ? 'video' : name,
        attrText: attr(node.attrValue),
        children,
      }
    }
    default: return { kind: node.type, children }
  }
}

export function importMarkdownToVNext(
  markdown: string,
  dialectConfig?: DialectConfig,
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  const document = parseMarkdown(scanMarkdown(markdown), { lineBreaks: 'soft' })
  return createSyntheticRevision(document.children.map(markdownNode), dialectConfig, layoutConfig)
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

const HYBRID_LITERAL_NODES = new Set([
  'code', 'inline_code', 'raw', 'noparse', 'plain', 'image', 'video', 'audio',
  'imagemap', 'url', 'email', 'profile', 'style_tag',
])

function rewriteInlineCode(source: string, revision: VNextDocumentRevision): string {
  const delimitedSpans = /(?<!`)(`+)([^\r\n]*?)\1(?!`)/g
  return source.replace(delimitedSpans, (whole: string, fence: string, body: string, offset: number) => {
    const closing = offset + whole.length - fence.length
    const inTagOrLiteral = (position: number) =>
      findAncestorsAtOffset(revision.syntax, position).some((node) =>
        node.kindName !== 'document' && (
          HYBRID_LITERAL_NODES.has(node.kindName) ||
          position < node.innerStart || position >= node.innerEnd
        ))
    if (inTagOrLiteral(offset) || inTagOrLiteral(closing)) return whole
    // Inline BBCode still recognizes tags. Disarm bracket syntax inside Markdown code spans.
    return `[c]${body.replace(/\[/g, '[\u200b')}[/c]`
  })
}

export function importMilHibriToVNext(
  source: string,
  dialectConfig: DialectConfig = { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 },
  layoutConfig: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
): VNextDocumentRevision {
  if (!usesBBCodeStructure(source)) return importMarkdownToVNext(source, dialectConfig, layoutConfig)
  let rewritten = rewriteMarkdownBlocks(source).source
  const config = { ...dialectConfig, pairing: 'osu' as const }
  let revision = createDocumentRevision(rewritten, config, layoutConfig)
  if (rewritten.includes('`')) {
    const withInlineCode = rewriteInlineCode(rewritten, revision)
    if (withInlineCode !== rewritten) {
      rewritten = withInlineCode
      revision = createDocumentRevision(rewritten, config, layoutConfig)
    }
  }
  const edits: { start: number; end: number; text: string }[] = []

  const visit = (node: VNextNodeView) => {
    if (HYBRID_LITERAL_NODES.has(node.kindName)) return
    let start = -1
    let end = -1
    const flush = () => {
      if (start < 0) return
      const text = rewritten.slice(start, end)
      if (/[*~+`\[]/.test(text)) {
        const nodes = parseInlineMarkdown(text)
        if (nodes.some((item) => item.type !== 'text')) {
          const result = createSyntheticRevision(nodes.map(markdownNode), config, layoutConfig)
          edits.push({ start, end, text: exportVNextBBCode(result.syntax, result.source) })
        }
      }
      start = -1
    }
    for (const child of node.children()) {
      if (child.kindName === 'text') {
        if (start < 0) start = child.utf16Start
        end = child.utf16End
      } else {
        flush()
        visit(child)
      }
    }
    flush()
  }

  visit(getVNextRootView(revision.syntax))
  if (edits.length === 0) return revision
  const parts: string[] = []
  let cursor = 0
  for (const edit of edits) {
    parts.push(rewritten.slice(cursor, edit.start), edit.text)
    cursor = edit.end
  }
  parts.push(rewritten.slice(cursor))
  return createDocumentRevision(parts.join(''), config, layoutConfig)
}
