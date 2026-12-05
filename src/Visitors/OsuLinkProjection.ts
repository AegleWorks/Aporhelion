import { osuPurifiedHref } from '../Osu/osuUrl'

export interface OsuLinkNodes<N> {
  kind(node: N): string
  text(node: N): string
  hasChildren(node: N): boolean
  children(node: N): Iterable<N>
}

export interface OsuSpanLink {
  /** Desplazamiento dentro de la hoja donde empieza la URL. */
  offset: number
  /** El `href` publicado (el texto hasta el primer tag), o `null` si el purificador lo quita. */
  href: string | null
  /** Índice del último hijo de la línea que queda DENTRO del ancla. */
  endsAt: number
  /**
   * Si el target acaba en MEDIO de esa hoja: desplazamiento donde se cierra el
   * ancla. Sin esto, el cierre cae al final de la hoja entera.
   */
  endOffset?: number
}


export const OSU_LINK_CONTEXT_MAX = 512
export const OSU_LINK_TRANSPARENT_KINDS: ReadonlySet<string> = new Set(['document', 'paragraph'])
export const OSU_LINK_NEWLINE_KINDS: ReadonlySet<string> = new Set(['spacing', 'empty_line'])
export const OSU_LINK_RE =
    /(^|\[[^\n]+\]|[ \t\n\r\f\v](?:&lt;|[.:(\[])*)((?:https?|ftp):\/\/[^ \t\n\r\f\v]+?|www\.[^ \t\n\r\f\v]+?|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z-]+)(?=(?:\[[^\n]+\]|&gt;|[.:)\]])*(?:$|[ \t\n\r\f\v]))/g

export function mayLinkifyOsuText(text: string): boolean {
  return text.includes('://') || text.includes('www.') || text.includes('@')
}

export function osuSpanningLinks<N>(parent: N, children: readonly N[], nodes: OsuLinkNodes<N>): Map<number, OsuSpanLink> | null {
  // Puerta barata: sin una URL escrita en una hoja directa y sin ningún tag
  // hermano, no hay nada que planificar.
  let urlText = false
  let tags = false
  for (const child of children) {
    if (!nodes.hasChildren(child) && nodes.kind(child) === 'text') {
      if (mayLinkifyOsuText(nodes.text(child))) urlText = true
    } else if (osuWritesTag(child, nodes)) {
      tags = true
    }
    if (urlText && tags) break
  }
  if (!urlText || !tags) return null

  const cap = OSU_LINK_CONTEXT_MAX * 8
  const parentTag = osuWritesTag(parent, nodes)
  let line = parentTag ? `[${nodes.kind(parent)}]` : ''
  const leaves: { at: number; start: number; end: number }[] = []
  const tagStarts: number[] = []
  const childEnds: number[] = []
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    const at = line.length
    if (!nodes.hasChildren(child) && nodes.kind(child) === 'text') {
      leaves.push({ at: i, start: at, end: at + nodes.text(child).length })
      line += nodes.text(child)
    } else if (OSU_LINK_NEWLINE_KINDS.has(nodes.kind(child))) {
      line += '\n'
    } else {
      if (osuWritesTag(child, nodes)) tagStarts.push(at)
      line += osuProjection(child, cap - line.length, nodes)
    }
    childEnds.push(line.length)
    if (line.length > cap) return null
  }
  const lineEnd = line.length
  // El cierre del contenedor también es texto para `parseLinks`. Si el target
  // acabara justo en `lineEnd` lo tendría que incluir, y entonces el ancla
  // saldría del ámbito que este método sabe pintar.
  if (parentTag) line += `[/${nodes.kind(parent)}]`

  const spans = new Map<number, OsuSpanLink>()
  const re = OSU_LINK_RE
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    const start = m.index + m[1].length
    const end = start + m[2].length
    // El target puede acabar al final de la línea, en el salto que la cierra
    // o en medio de una hoja (una segunda URL detrás, `TAIL https://…`).
    // Fuera de esos tres sitios el cierre caería dentro de un tag y el
    // purificador repara la estructura a su manera; no se planifica.
    if (end > lineEnd) continue
    let leaf: { at: number; start: number; end: number } | undefined
    for (const candidate of leaves) {
      if (start >= candidate.start && start < candidate.end) { leaf = candidate; break }
    }
    if (leaf === undefined) continue
    // El `href` corta en el primer tag que `BBCodeFromDB` convierte en HTML.
    let firstTag = -1
    for (const at of tagStarts) {
      if (at > start && at < end) { firstTag = at; break }
    }
    if (firstTag < 0) continue
    let endsAt = -1
    let endOffset: number | undefined
    for (const candidate of leaves) {
      if (end > candidate.start && end < candidate.end) {
        endsAt = candidate.at
        endOffset = end - candidate.start
        break
      }
    }
    if (endsAt < 0) {
      if (end !== lineEnd && line[end] !== '\n') continue
      for (let i = 0; i < childEnds.length; i++) if (childEnds[i] <= end) endsAt = i
    }
    if (endsAt <= leaf.at) continue
    spans.set(leaf.at, { offset: start - leaf.start, href: osuPurifiedHref(line.slice(start, firstTag)), endsAt, endOffset })
  }
  return spans.size === 0 ? null : spans
}

/**
 * El texto que un subárbol aporta a la cadena que ve `parseLinks`: el texto
 * de sus hojas, un `\n` por salto y sus tags escritos como corchetes. Los
 * tags fabricados no son los mismos que osu! (`[b]` aquí, `[b:1]` allí),
 * pero la forma —cada `[` y su `]`, sin espacios— es la que decide el
 * regex, y el sufijo `:uid` no añade corchetes ni espacios.
 */
function osuProjection<N>(node: N, budget: number, nodes: OsuLinkNodes<N>): string {
  if (budget <= 0) return ''
  if (!nodes.hasChildren(node)) {
    if (nodes.kind(node) === 'text') return nodes.text(node).slice(0, budget)
    if (OSU_LINK_NEWLINE_KINDS.has(nodes.kind(node))) return '\n'
    return ''
  }
  if (!osuWritesTag(node, nodes)) {
    let out = ''
    for (const child of nodes.children(node)) {
      if (out.length >= budget) break
      out += osuProjection(child, budget - out.length, nodes)
    }
    return out
  }
  let out = `[${nodes.kind(node)}]`
  for (const child of nodes.children(node)) {
    if (out.length >= budget) break
    out += osuProjection(child, budget - out.length, nodes)
  }
  return out + `[/${nodes.kind(node)}]`
}

/** ¿Este nodo deja un tag en el texto de osu! (y un `<` al publicarse)? */
function osuWritesTag<N>(node: N, nodes: OsuLinkNodes<N>): boolean {
  return nodes.hasChildren(node)
    && !OSU_LINK_TRANSPARENT_KINDS.has(nodes.kind(node))
    && nodes.kind(node) !== 'box_tail'
}


export function osuForwardContexts<N>(children: readonly N[], nodes: OsuLinkNodes<N>): string[] {
  const cap = OSU_LINK_CONTEXT_MAX
  const out = new Array<string>(children.length)
  let after = ''
  for (let i = children.length - 1; i >= 0; i--) {
    out[i] = after
    const child = children[i]
    if (nodes.hasChildren(child)) {
      after = ''
    } else if (nodes.kind(child) === 'text' && nodes.text(child)) {
      after = after.length >= cap ? after : (nodes.text(child) + after).slice(0, cap)
    } else if (OSU_LINK_NEWLINE_KINDS.has(nodes.kind(child))) {
      after = '\n'
    } else {
      after = ''
    }
  }
  return out
}
