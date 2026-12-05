import { isBlockKind } from '../BBCode/BBCodeToGreenNode'
import type { NodeKind } from '../Types/core'
import { OSU_LINK_NEWLINE_KINDS } from './OsuLinkProjection'

interface ListNodes<N> {
  kind(node: N): string
  text(node: N): string
  parent(node: N): N | undefined
  children(node: N): readonly N[]
  sealed(node: N): boolean
  ordered(node: N): boolean
  strays(node: N, checkTail: boolean): readonly N[]
  id(node: N): string
  paint(node: N): string
  body(node: N): string
}

const FLATTEN_LIST = new Set(['bold', 'italic', 'underline', 'inline_code'])

/** The same HTML for list titles, hoisted items and flattened lists in either renderer. */
export class OsuListMarkup<N> {
  private readonly pruned = new Set<N>()
  private flatDepth = 0

  constructor(private readonly nodes: ListNodes<N>) {}

  nearestList(node: N): N | undefined {
    for (let parent = this.nodes.parent(node); parent !== undefined; parent = this.nodes.parent(parent)) {
      if (this.nodes.kind(parent) === 'list') return parent
    }
  }

  list(node: N, tag: 'ol' | 'ul'): string {
    const { nodes } = this
    for (let parent = nodes.parent(node); parent !== undefined; parent = nodes.parent(parent)) {
      if (FLATTEN_LIST.has(nodes.kind(parent))) return this.flatList(node)
    }
    const children = nodes.children(node)
    const first = children.findIndex(child => nodes.kind(child) === 'list_item')
    const open = `<${tag}${nodes.id(node)}>`
    let firstContent = first
    while (firstContent > 0 && this.blank(children[firstContent - 1])) firstContent--
    if (firstContent === 0) return open + this.listBody(children) + `</${tag}>`

    if (first === -1) {
      const items: N[] = []
      for (const child of children) {
        if (!isBlockKind(nodes.kind(child) as NodeKind)) items.push(...nodes.strays(child, false))
      }
      if (items.length) {
        for (const item of items) this.pruned.add(item)
        let title = ''
        try {
          for (const child of children) title += nodes.paint(child)
        } finally {
          for (const item of items) this.pruned.delete(item)
        }
        let body = open
        for (const item of items) body += this.itemMarkup(item)
        return this.title(title) + body + `</${tag}>`
      }
    }

    const end = first < 0 ? children.length : first
    let nested = -1
    for (let i = 0; i < end; i++) {
      const child = children[i]
      if (nodes.kind(child) !== 'list') continue
      const first = nodes.children(child).find(item => !this.blank(item))
      if (first !== undefined && nodes.kind(first) === 'list_item') {
        nested = i
        break
      }
    }
    let title = ''
    for (let i = 0; i < (nested < 0 ? end : nested); i++) title += nodes.paint(children[i])
    const before = this.title(title) + open
    if (nested < 0) return before + this.listBody(children, end) + `</${tag}>`
    let out = before + this.listBody(nodes.children(children[nested])) + `</${tag}>`
    for (let i = nested + 1; i < children.length; i++) {
      const child = children[i]
      out += nodes.kind(child) === 'list_item' ? nodes.body(child) : nodes.paint(child)
    }
    return out
  }

  item(node: N): string {
    const { nodes } = this
    if (this.pruned.has(node)) return ''
    if (this.flatDepth > 0) return this.flatItem(node, true)
    const parent = nodes.parent(node)
    if (parent !== undefined && nodes.kind(parent) === 'list') return this.itemMarkup(node)
    const list = this.nearestList(node)
    if (list === undefined) return nodes.body(node)
    const open = nodes.ordered(list) ? '<ol>' : '<ol class="unordered">'
    return open + this.itemMarkup(node) + '</ol>'
  }

  private title(html: string): string {
    return `<ul class="bbcode__list-title"><li>${html}</li></ul>`
  }

  private itemMarkup(node: N): string {
    return `<li${this.nodes.id(node)}>${this.nodes.body(node)}</li>`
  }

  private listBody(children: readonly N[], start = 0): string {
    const { nodes } = this
    const added: N[] = []
    let out = ''
    try {
      for (let i = start; i < children.length; i++) {
        const child = children[i]
        const strays = nodes.kind(child) === 'list' ? [] : nodes.strays(child, true)
        for (const item of strays) { this.pruned.add(item); added.push(item) }
        out += nodes.paint(child)
        for (const item of strays) out += this.itemMarkup(item)
      }
    } finally {
      for (const item of added) this.pruned.delete(item)
    }
    return out
  }

  private blank(node: N): boolean {
    const kind = this.nodes.kind(node)
    return OSU_LINK_NEWLINE_KINDS.has(kind) || (kind === 'text' && this.nodes.text(node).trim() === '')
  }

  private flatItem(node: N, trim: boolean): string {
    const children = this.nodes.children(node)
    let end = children.length
    while (trim && end > 0 && OSU_LINK_NEWLINE_KINDS.has(this.nodes.kind(children[end - 1]))) end--
    let out = ''
    for (let i = 0; i < end; i++) out += this.nodes.paint(children[i])
    return trim ? out.replace(/[ \t\r\n\f\v]+$/, '') : out
  }

  private flatList(node: N): string {
    const { nodes } = this
    const children = nodes.children(node)
    const sealed = nodes.sealed(node)
    // A run of blank siblings shares one lookahead. The old list renderer
    // searched for the same following item once per blank in the run.
    let next = 0
    let out = ''
    this.flatDepth++
    try {
      for (let i = 0; i < children.length; i++) {
        const child = children[i]
        const kind = nodes.kind(child)
        if (kind === 'list') {
          out += this.flatList(child)
          continue
        }
        const blank = this.blank(child)
        if (kind === 'list_item' || blank) {
          if (next <= i) {
            next = i + 1
            while (next < children.length && this.blank(children[next])) next++
          }
          const nextKind = next < children.length ? nodes.kind(children[next]) : undefined
          const seam = nextKind === 'list_item' || nextKind === 'list'
          if (kind === 'list_item') {
            out += this.flatItem(child, seam || sealed)
            continue
          }
          if (seam || (sealed && nextKind === undefined)) continue
        }
        out += nodes.paint(child)
      }
    } finally {
      this.flatDepth--
    }
    return out
  }
}
