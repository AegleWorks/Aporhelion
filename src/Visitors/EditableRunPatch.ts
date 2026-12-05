import { commonPrefixSuffix } from '../Utils/textDiff'
import { morphTemplateElement } from './DOMMorpher'
import { TEXT_LEAF_ATTR } from './domMarkers'
import { findPreviewTextLeaf, findPreviewTextLeafIn, rekeyPreviewTextLeaf } from './PreviewTextLeaves'

const OPENING = /^<(span|div|details|blockquote)(?: [a-z][a-z0-9-]*(?:="[^"]*")?)*>/
const NODE_ID = / data-node-id="([an]\d+)"/
const BOX_BODY = '<div class="bbcode-box-body">'
const UNIT_MARKERS = ['<span class="bb-line" ', '<span data-bb-leaf="', '<br ', '<div class="bb-empty-line" ']
const LEAF_HTML = String.raw`<span data-bb-leaf="([an]\d+)">([^<]+)</span>`
const UNIT = new RegExp(
  String.raw`(?:(?:<span class="bb-line" data-node-id="(line:[an]\d+)">${LEAF_HTML}</span>)|(?:${LEAF_HTML})|(?:<br data-node-id="([an]\d+)">)|(?:<div class="bb-empty-line" data-node-id="([an]\d+)"><br></div>))`,
  'yu',
)
const SAFE_TEXT = /[<&\r\0\uD800-\uDFFF]/u
const MAX_EDITABLE_HTML = 32 * 1024

interface Unit {
  html: string
  id?: string
  leaf?: string
  text?: string
}

function readUnits(html: string, from: number, through: number): { units: Unit[]; end: number } | null {
  if (through - from > MAX_EDITABLE_HTML) return null
  const units: Unit[] = []
  let end = from
  while (end < through) {
    UNIT.lastIndex = end
    const match = UNIT.exec(html)
    if (!match || UNIT.lastIndex - from > MAX_EDITABLE_HTML) return null
    const [markup, lineId, lineLeaf, lineText, leafId, leafText, brId, blankId] = match
    units.push({ html: markup, id: lineId ?? brId ?? blankId, leaf: lineLeaf ?? leafId, text: lineText ?? leafText })
    end = UNIT.lastIndex
  }
  return { units, end }
}

/** Match the live root's attributes without serializing its children. */
function matchesOpening(element: Element, opening: RegExpExecArray): boolean {
  if (element.localName !== opening[1] || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false
  const markup = opening[0]
  const attributes = / ([a-z][a-z0-9-]*)(?:="([^"]*)")?/g
  let i = 0
  for (const [, name, value] of markup.matchAll(attributes)) {
    const live = element.attributes[i++]
    if (live?.name !== name || live.value !== (value ?? '')) return false
  }
  if (i === element.attributes.length) return true
  // The normal morpher also carries an interactively opened details forward.
  return element.localName === 'details' && i + 1 === element.attributes.length &&
    element.attributes[i].name === 'open' && element.attributes[i].value === ''
}

function unitElement(container: HTMLElement, run: Element, unit: Unit): Element | null {
  if (unit.leaf) {
    const leaf = findPreviewTextLeafIn(container, run, unit.leaf)
    const element = unit.id ? leaf?.parentElement : leaf
    return element && run.contains(element) && (!unit.id || element.getAttribute('data-node-id') === unit.id)
      ? element : null
  }
  return unit.id ? run.querySelector(`[data-node-id="${unit.id}"]`) : null
}

function patchUnits(container: HTMLElement, run: Element, oldUnits: Unit[], newUnits: Unit[]): boolean {
  if (oldUnits.length === 0) return false
  const first = unitElement(container, run, oldUnits[0])
  const parent = first?.parentElement
  if (!first || !parent || !['span', 'div', 'blockquote'].includes(parent.localName)) return false
  const live: Element[] = []
  let cursor: ChildNode | null = first
  for (const unit of oldUnits) {
    if (cursor?.nodeType !== 1 || (cursor as Element).outerHTML !== unit.html) return false
    live.push(cursor as Element)
    cursor = cursor.nextSibling
  }

  const old = oldUnits[0]
  const next = newUnits[0]
  if (oldUnits.length === 1 && newUnits.length === 1 && old.leaf && next.leaf &&
    !!old.id === !!next.id && next.text !== undefined && !SAFE_TEXT.test(next.text)) {
    const leaf = old.id ? first.firstElementChild : first
    const text = leaf?.firstChild
    if (leaf && text?.nodeType === 3 && text === leaf.lastChild) {
      const previous = text.nodeValue ?? ''
      const diff = commonPrefixSuffix(previous, next.text)
      if (diff.prefix !== diff.suffixStartA || diff.prefix !== diff.suffixStartB) {
        ;(text as Text).replaceData(diff.prefix, diff.suffixStartA - diff.prefix, next.text.slice(diff.prefix, diff.suffixStartB))
      }
      if (next.id && old.id !== next.id) first.setAttribute('data-node-id', next.id)
      if (old.leaf !== next.leaf) leaf.setAttribute(TEXT_LEAF_ATTR, next.leaf)
      rekeyPreviewTextLeaf(container, old.leaf, next.leaf, leaf)
      return true
    }
  }

  const template = parent.ownerDocument.createElement('template')
  template.innerHTML = newUnits.map(unit => unit.html).join('')
  const children = Array.from(template.content.children)
  if (children.length !== newUnits.length || template.content.childNodes.length !== children.length) return false
  for (let i = 0; i < Math.max(live.length, children.length); i++) {
    const prev = live[i]
    const after = children[i]
    if (!prev) parent.insertBefore(after, cursor)
    else if (!after) prev.remove()
    else if (prev.tagName !== after.tagName) prev.replaceWith(after)
    else if (!prev.isEqualNode(after)) morphTemplateElement(prev, after)
  }
  return true
}

/**
 * The renderer already generated the new HTML. If it differs only in a run
 * of literal leaf/line markers, parse at most that run, or update one text
 * node directly. Blocks with different wrappers or embedded markup use the
 * general morpher.
 */
export function patchEditableRun(
  container: HTMLElement, element: Element, before: string, after: string, fragment?: { before: string; after: string },
): boolean {
  const left = OPENING.exec(before)
  const right = OPENING.exec(after)
  if (!left || !right || left[0].replace(NODE_ID, '') !== right[0].replace(NODE_ID, '') ||
    !matchesOpening(element, left)) return false
  const oldId = NODE_ID.exec(left[0])?.[1]
  const newId = NODE_ID.exec(right[0])?.[1]
  if (!!oldId !== !!newId) return false

  let oldBody = fragment?.before ?? before.slice(left[0].length)
  let newBody = fragment?.after ?? after.slice(right[0].length)
  let title: Element | null = null
  if (left[1] === 'details') {
    const a = oldBody.indexOf(BOX_BODY)
    const b = newBody.indexOf(BOX_BODY)
    if (a === -1 || b === -1) return false
    const oldHeader = oldBody.slice(0, a)
    const nextHeader = newBody.slice(0, b)
    if (oldHeader !== nextHeader) {
      const oldMarker = ` ${TEXT_LEAF_ATTR}="t${oldId}"`
      const newMarker = ` ${TEXT_LEAF_ATTR}="t${newId}"`
      if (!oldId || !newId || !oldHeader.includes(oldMarker) || oldHeader.replace(oldMarker, newMarker) !== nextHeader) return false
      title = findPreviewTextLeaf(container, `t${oldId}`)
      if (!title || !element.contains(title)) return false
    }
    oldBody = oldBody.slice(a + BOX_BODY.length)
    newBody = newBody.slice(b + BOX_BODY.length)
  }
  const { prefix, suffixStartA, suffixStartB } = commonPrefixSuffix(oldBody, newBody)
  if (prefix === suffixStartA && prefix === suffixStartB) return false
  const starts = UNIT_MARKERS.map(marker => oldBody.lastIndexOf(marker, prefix)).filter(at => at >= 0)
  starts.sort((a, b) => b - a)
  for (const from of starts) {
    const a = readUnits(oldBody, from, suffixStartA)
    const b = readUnits(newBody, from, suffixStartB)
    if (!a || !b || oldBody.length - a.end !== newBody.length - b.end) continue
    if (!patchUnits(container, element, a.units, b.units)) continue
    if (newId && oldId !== newId) element.setAttribute('data-node-id', newId)
    if (title) {
      title.setAttribute(TEXT_LEAF_ATTR, `t${newId}`)
      rekeyPreviewTextLeaf(container, `t${oldId}`, `t${newId}`, title)
    }
    return true
  }
  return false
}
