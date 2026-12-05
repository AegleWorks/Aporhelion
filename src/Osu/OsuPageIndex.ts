import type { OsuTokenPage } from './OsuTokenStore'

interface Summary {
  readonly pages: number
  readonly tokens: number
  readonly width: number
  readonly bracketNet: number
  readonly bracketMin: number
  readonly unmatchedOpen: boolean
  readonly dangling: number
  readonly tags: number
}

const EMPTY: Summary = { pages: 0, tokens: 0, width: 0, bracketNet: 0, bracketMin: 0, unmatchedOpen: false, dangling: 0, tags: 0 }

type Measure = 'tokens' | 'width'

class Branch implements Summary {
  pages = 0
  tokens = 0
  width = 0
  bracketNet = 0
  bracketMin = 0
  unmatchedOpen = false
  dangling = 0
  tags = 0
  height = 1

  constructor(public page: OsuTokenPage, public left: Branch | null = null, public right: Branch | null = null) {
    this.refresh()
  }

  refresh(): void {
    const left = this.left ?? EMPTY
    const right = this.right ?? EMPTY
    const page = this.page
    this.pages = left.pages + 1 + right.pages
    this.tokens = left.tokens + page.raw.length + right.tokens
    this.width = left.width + page.byteWidth + right.width
    this.bracketNet = left.bracketNet + page.bracketNet + right.bracketNet
    this.bracketMin = Math.min(left.bracketMin, left.bracketNet + page.bracketMinPrefix,
      left.bracketNet + page.bracketNet + right.bracketMin)
    this.unmatchedOpen = left.unmatchedOpen || page.unmatchedOpenCount > 0 || right.unmatchedOpen
    this.dangling = left.dangling | page.danglingOpenerMask | right.dangling
    this.tags = left.tags | page.tagMask | right.tags
    this.height = 1 + Math.max(height(this.left), height(this.right))
  }
}

function height(node: Branch | null): number { return node?.height ?? 0 }
function count(node: Branch | null): number { return node?.pages ?? 0 }

function rotateLeft(node: Branch): Branch {
  const next = node.right!
  node.right = next.left
  next.left = node
  node.refresh()
  next.refresh()
  return next
}

function rotateRight(node: Branch): Branch {
  const next = node.left!
  node.left = next.right
  next.right = node
  node.refresh()
  next.refresh()
  return next
}

function balance(node: Branch): Branch {
  node.refresh()
  if (height(node.left) - height(node.right) > 1) {
    const left = node.left!
    if (height(left.right) > height(left.left)) node.left = rotateLeft(left)
    return rotateRight(node)
  }
  if (height(node.right) - height(node.left) > 1) {
    const right = node.right!
    if (height(right.left) > height(right.right)) node.right = rotateRight(right)
    return rotateLeft(node)
  }
  return node
}

function build(pages: readonly OsuTokenPage[], start: number, end: number): Branch | null {
  if (start === end) return null
  const mid = (start + end) >>> 1
  return new Branch(pages[mid], build(pages, start, mid), build(pages, mid + 1, end))
}

function insert(node: Branch | null, index: number, page: OsuTokenPage): Branch {
  if (!node) return new Branch(page)
  const left = count(node.left)
  if (index <= left) node.left = insert(node.left, index, page)
  else node.right = insert(node.right, index - left - 1, page)
  return balance(node)
}

function remove(node: Branch, index: number): Branch | null {
  const left = count(node.left)
  if (index < left) node.left = remove(node.left!, index)
  else if (index > left) node.right = remove(node.right!, index - left - 1)
  else {
    if (!node.left) return node.right
    if (!node.right) return node.left
    let next = node.right
    while (next.left) next = next.left
    node.page = next.page
    node.right = remove(node.right, 0)
  }
  return balance(node)
}

function update(node: Branch, index: number, page?: OsuTokenPage): void {
  const left = count(node.left)
  if (index < left) update(node.left!, index, page)
  else if (index > left) update(node.right!, index - left - 1, page)
  else if (page) node.page = page
  node.refresh()
}

function appendSuffix(node: Branch | null, skip: number, state: { depth: number; min: number }): void {
  if (!node) return
  if (skip === 0) {
    state.min = Math.min(state.min, state.depth + node.bracketMin)
    state.depth += node.bracketNet
    return
  }
  const left = count(node.left)
  if (skip > left) {
    appendSuffix(node.right, skip - left - 1, state)
    return
  }
  appendSuffix(node.left, skip, state)
  state.min = Math.min(state.min, state.depth + node.page.bracketMinPrefix)
  state.depth += node.page.bracketNet
  appendSuffix(node.right, 0, state)
}

/** Rank, UTF-16 width and token sums. Replacing a page updates one AVL path. */
export class OsuPageIndex {
  private root: Branch | null

  constructor(pages: readonly OsuTokenPage[]) {
    this.root = build(pages, 0, pages.length)
  }

  get length(): number { return count(this.root) }
  get tokens(): number { return this.root?.tokens ?? 0 }
  get width(): number { return this.root?.width ?? 0 }

  hasTagMask(mask: number): boolean {
    return ((this.root?.tags ?? 0) & mask) !== 0
  }

  forEachTagged(mask: number, visit: (page: OsuTokenPage, tokenBase: number, byteBase: number) => void): void {
    const walk = (node: Branch | null, tokens: number, width: number): void => {
      if (!node || (node.tags & mask) === 0) return
      walk(node.left, tokens, width)
      tokens += node.left?.tokens ?? 0
      width += node.left?.width ?? 0
      if ((node.page.tagMask & mask) !== 0) visit(node.page, tokens, width)
      walk(node.right, tokens + node.page.raw.length, width + node.page.byteWidth)
    }
    walk(this.root, 0, 0)
  }

  at(index: number): OsuTokenPage {
    let node = this.root
    while (node) {
      const left = count(node.left)
      if (index === left) return node.page
      if (index < left) node = node.left
      else {
        index -= left + 1
        node = node.right
      }
    }
    throw new RangeError('Invalid osu! token page index')
  }

  offset(index: number, measure: Measure): number {
    let node = this.root
    let offset = 0
    while (node && index > 0) {
      const left = count(node.left)
      if (index < left) node = node.left
      else {
        offset += node.left?.[measure] ?? 0
        if (index === left) break
        offset += measure === 'width' ? node.page.byteWidth : node.page.raw.length
        index -= left + 1
        node = node.right
      }
    }
    return offset
  }

  find(offset: number, measure: Measure): number {
    let node = this.root
    let index = 0
    while (node) {
      const left = node.left?.[measure] ?? 0
      if (offset < left && node.left) {
        node = node.left
        continue
      }
      index += count(node.left)
      const through = left + (measure === 'width' ? node.page.byteWidth : node.page.raw.length)
      if (offset < through || !node.right) return index
      index++
      offset -= through
      node = node.right
    }
    return 0
  }

  hasUnmatchedOpenBefore(index: number): boolean {
    let node = this.root
    while (node && index > 0) {
      const left = count(node.left)
      if (index <= left) node = node.left
      else {
        if (node.left?.unmatchedOpen || node.page.unmatchedOpenCount > 0) return true
        index -= left + 1
        node = node.right
      }
    }
    return false
  }

  hasDanglingOpenerBefore(index: number, tag: number): boolean {
    let node = this.root
    while (node && index > 0) {
      const left = count(node.left)
      if (index <= left) node = node.left
      else {
        if ((((node.left?.dangling ?? 0) | node.page.danglingOpenerMask) & tag) !== 0) return true
        index -= left + 1
        node = node.right
      }
    }
    return false
  }

  suffixBracketMin(index: number, depth: number): number {
    const state = { depth, min: depth }
    appendSuffix(this.root, index, state)
    return state.min
  }

  refresh(index: number): void { update(this.root!, index) }

  splice(start: number, deleteCount: number, ...pages: OsuTokenPage[]): void {
    const common = Math.min(deleteCount, pages.length)
    for (let i = 0; i < common; i++) update(this.root!, start + i, pages[i])
    for (let i = common; i < deleteCount; i++) this.root = remove(this.root!, start + common)
    for (let i = common; i < pages.length; i++) this.root = insert(this.root, start + i, pages[i])
  }
}
