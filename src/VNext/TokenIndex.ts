/**
 * Quasar vNext — Phase 4: Unified Monoidal TokenIndex (Pure TypeScript)
 *
 * Shared Layer-1 incremental token & pairing-boundary index for BOTH
 * `pairing: 'quasar'` and `pairing: 'osu'`.
 *
 * Uses the exhaustively verified 2-state associative bidirectional monoid
 * (see `monoidProof.ts`: 6 reachable states, 216 M³ triples, 21,845 sequences).
 * Instruments exact semantic read/write amplification on every splice.
 */

import type { SourceReader } from '../Source/EditedText'
import {
  EXPERIMENTAL_REFERENCE_LAYOUT,
  type ContextId,
  type MonoidalBoundaryContext,
  type Utf16Offset,
  type VNextLayoutConfig,
} from './contracts'
import {
  scanVNextTokens,
  VNEXT_FIRST_DYNAMIC_TAG_ID,
  VNEXT_TAG_CODE,
  VNEXT_TAG_EMAIL,
  VNEXT_TAG_IMAGEMAP,
  VNEXT_TAG_LIST,
  VNEXT_TAG_OSU_BIT,
  VNEXT_TAG_PROFILE,
  VNEXT_TAG_QUOTE,
  VNEXT_TAG_URL,
  VNEXT_TAG_YOUTUBE,
  VNEXT_TOK_CLOSE,
  VNEXT_TOK_FLAG_HAS_UPPER,
  VNEXT_TOK_NEWLINE,
  VNEXT_TOK_OPEN,
  type VNextTokenBuffer,
} from './VNextLexer'

let nextTokenPageId = 1

export const OSU_TAG_BIT: Readonly<Record<string, number>> = {
  b: 1 << 0,
  i: 1 << 1,
  u: 1 << 2,
  s: 1 << 3,
  color: 1 << 4,
  size: 1 << 5,
  url: 1 << 6,
  email: 1 << 7,
  img: 1 << 8,
  heading: 1 << 9,
  notice: 1 << 10,
  centre: 1 << 11,
  box: 1 << 12,
  spoilerbox: 1 << 13,
  spoiler: 1 << 14,
  quote: 1 << 15,
  list: 1 << 16,
  code: 1 << 17,
  imagemap: 1 << 18,
  c: 1 << 19,
  audio: 1 << 20,
  youtube: 1 << 21,
  profile: 1 << 22,
}

const ALL_FAMILIES_MASK = (1 << 23) - 1
const NON_DOTALL_MASK =
  OSU_TAG_BIT.heading |
  OSU_TAG_BIT.audio |
  OSU_TAG_BIT.profile |
  OSU_TAG_BIT.email |
  OSU_TAG_BIT.url |
  OSU_TAG_BIT.youtube |
  OSU_TAG_BIT.c

export interface TokenMonoid {
  readonly utf16Width: number
  readonly tokenCount: number
  readonly bracketNet: number
  readonly bracketMinPrefix: number
  readonly quoteOpens: number
  readonly quoteCloses: number
  readonly listOpens: number
  readonly listCloses: number
  readonly codeOpens: number
  readonly codeCloses: number
  readonly imagemapOpens: number
  readonly imagemapCloses: number
  readonly outIf0: number
  readonly outIf1: number
  readonly closesIf1: number
  readonly survives1: number
  readonly hasNewline: boolean
  readonly hasUnclosedBracket?: boolean
}

export const EMPTY_TOKEN_MONOID: TokenMonoid = {
  utf16Width: 0,
  tokenCount: 0,
  bracketNet: 0,
  bracketMinPrefix: 0,
  quoteOpens: 0,
  quoteCloses: 0,
  listOpens: 0,
  listCloses: 0,
  codeOpens: 0,
  codeCloses: 0,
  imagemapOpens: 0,
  imagemapCloses: 0,
  outIf0: 0,
  outIf1: ALL_FAMILIES_MASK,
  closesIf1: 0,
  survives1: ALL_FAMILIES_MASK,
  hasNewline: false,
  hasUnclosedBracket: false,
}

export function combineTokenMonoids(a: TokenMonoid, b: TokenMonoid): TokenMonoid {
  return {
    utf16Width: a.utf16Width + b.utf16Width,
    tokenCount: a.tokenCount + b.tokenCount,
    bracketNet: a.bracketNet + b.bracketNet,
    bracketMinPrefix: Math.min(a.bracketMinPrefix, a.bracketNet + b.bracketMinPrefix),
    quoteOpens: a.quoteOpens + b.quoteOpens,
    quoteCloses: a.quoteCloses + b.quoteCloses,
    listOpens: a.listOpens + b.listOpens,
    listCloses: a.listCloses + b.listCloses,
    codeOpens: a.codeOpens + b.codeOpens,
    codeCloses: a.codeCloses + b.codeCloses,
    imagemapOpens: a.imagemapOpens + b.imagemapOpens,
    imagemapCloses: a.imagemapCloses + b.imagemapCloses,
    outIf0: ((a.outIf0 & b.outIf1) | (~a.outIf0 & b.outIf0)) & ALL_FAMILIES_MASK,
    outIf1: ((a.outIf1 & b.outIf1) | (~a.outIf1 & b.outIf0)) & ALL_FAMILIES_MASK,
    closesIf1: (a.closesIf1 | (a.survives1 & b.closesIf1)) & ALL_FAMILIES_MASK,
    survives1: (a.survives1 & b.survives1) & ALL_FAMILIES_MASK,
    hasNewline: a.hasNewline || b.hasNewline,
    hasUnclosedBracket: Boolean(a.hasUnclosedBracket || b.hasUnclosedBracket),
  }
}

export function tokenMonoidsEqual(a: TokenMonoid, b: TokenMonoid): boolean {
  return (
    a.bracketNet === b.bracketNet &&
    a.bracketMinPrefix === b.bracketMinPrefix &&
    a.quoteOpens === b.quoteOpens &&
    a.quoteCloses === b.quoteCloses &&
    a.listOpens === b.listOpens &&
    a.listCloses === b.listCloses &&
    a.codeOpens === b.codeOpens &&
    a.codeCloses === b.codeCloses &&
    a.imagemapOpens === b.imagemapOpens &&
    a.imagemapCloses === b.imagemapCloses &&
    a.outIf0 === b.outIf0 &&
    a.outIf1 === b.outIf1 &&
    a.closesIf1 === b.closesIf1 &&
    a.survives1 === b.survives1 &&
    a.hasNewline === b.hasNewline &&
    Boolean(a.hasUnclosedBracket) === Boolean(b.hasUnclosedBracket)
  )
}

/**
 * Zero-allocation monoid summarization directly over `VNextTokenBuffer` typed arrays.
 * Uses integer `tagIds` + `VNEXT_TAG_OSU_BIT` (no `.toLowerCase()`, no object reads).
 */
export function summarizeTokenBuffer(
  buf: VNextTokenBuffer,
  fromIdx: number,
  toIdx: number,
  explicitUtf16Width?: number,
  osuPairing = false,
): TokenMonoid {
  const kinds = buf.kinds
  const flags = buf.flags
  const tagIds = buf.tagIds
  const starts = buf.starts
  const ends = buf.ends
  const utf16Width = explicitUtf16Width ?? (toIdx > fromIdx ? ends[toIdx - 1] - starts[fromIdx] : 0)

  let bracketNet = 0
  let bracketMinPrefix = 0
  let quoteOpens = 0
  let quoteCloses = 0
  let listOpens = 0
  let listCloses = 0
  let codeOpens = 0
  let codeCloses = 0
  let imagemapOpens = 0
  let imagemapCloses = 0
  let outIf0 = 0
  let outIf1 = ALL_FAMILIES_MASK
  let closesIf1 = 0
  let survives1 = ALL_FAMILIES_MASK
  let hasNewline = false

  for (let i = fromIdx; i < toIdx; i++) {
    const k = kinds[i]
    if (k === 0 /* VNEXT_TOK_TEXT */) continue
    if (k === VNEXT_TOK_OPEN) {
      bracketNet++
      if (osuPairing && (flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) continue
      const tid = tagIds[i]
      if (tid < VNEXT_FIRST_DYNAMIC_TAG_ID) {
        const bit = VNEXT_TAG_OSU_BIT[tid]
        if (bit !== 0) { outIf0 |= bit; outIf1 |= bit }
        if (tid === VNEXT_TAG_QUOTE) quoteOpens++
        else if (tid === VNEXT_TAG_LIST) listOpens++
        else if (tid === VNEXT_TAG_CODE) codeOpens++
        else if (tid === VNEXT_TAG_IMAGEMAP) imagemapOpens++
      }
    } else if (k === VNEXT_TOK_CLOSE) {
      bracketNet--
      if (bracketNet < bracketMinPrefix) bracketMinPrefix = bracketNet
      if (osuPairing && (flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) continue
      const tid = tagIds[i]
      if (tid < VNEXT_FIRST_DYNAMIC_TAG_ID) {
        if (
          osuPairing &&
          i > 0 &&
          kinds[i - 1] === VNEXT_TOK_OPEN &&
          tagIds[i - 1] === tid &&
          starts[i] === ends[i - 1] &&
          (tid === VNEXT_TAG_URL || tid === VNEXT_TAG_EMAIL || tid === VNEXT_TAG_PROFILE || tid === VNEXT_TAG_YOUTUBE)
        ) {
          continue
        }
        const bit = VNEXT_TAG_OSU_BIT[tid]
        if (bit !== 0) {
          outIf0 &= ~bit
          outIf1 &= ~bit
          closesIf1 |= survives1 & bit
          survives1 &= ~bit
        }
        if (tid === VNEXT_TAG_QUOTE) quoteCloses++
        else if (tid === VNEXT_TAG_LIST) listCloses++
        else if (tid === VNEXT_TAG_CODE) codeCloses++
        else if (tid === VNEXT_TAG_IMAGEMAP) imagemapCloses++
      }
    } else if (k === VNEXT_TOK_NEWLINE) {
      hasNewline = true
      outIf0 &= ~NON_DOTALL_MASK
      outIf1 &= ~NON_DOTALL_MASK
      survives1 &= ~NON_DOTALL_MASK
    }
  }

  return {
    utf16Width,
    tokenCount: toIdx - fromIdx,
    bracketNet,
    bracketMinPrefix,
    quoteOpens,
    quoteCloses,
    listOpens,
    listCloses,
    codeOpens,
    codeCloses,
    imagemapOpens,
    imagemapCloses,
    outIf0: outIf0 & ALL_FAMILIES_MASK,
    outIf1: outIf1 & ALL_FAMILIES_MASK,
    closesIf1: closesIf1 & ALL_FAMILIES_MASK,
    survives1: survives1 & ALL_FAMILIES_MASK,
    hasNewline,
    hasUnclosedBracket: buf.hasUnclosedBracket && toIdx > buf.firstUnclosedTokIdx && fromIdx <= buf.lastUnclosedTokIdx,
  }
}

export class VNextTokenPage {
  readonly kind = 'tpage' as const
  readonly pageId: number
  readonly summary: TokenMonoid

  constructor(summary: TokenMonoid) {
    this.pageId = nextTokenPageId++
    this.summary = summary
  }

  static fromBuffer(
    buf: VNextTokenBuffer,
    fromIdx: number,
    toIdx: number,
    explicitUtf16Width?: number,
    osuPairing = false,
  ): VNextTokenPage {
    return new VNextTokenPage(summarizeTokenBuffer(buf, fromIdx, toIdx, explicitUtf16Width, osuPairing))
  }

  /** Phase 7A: O(1) differential width/count adjustment — 0 physical tokens re-summarized! */
  withAdjustedWidth(delta: number, tokenCountDelta = 0): VNextTokenPage {
    const s = this.summary
    return new VNextTokenPage({
      utf16Width: s.utf16Width + delta,
      tokenCount: s.tokenCount + tokenCountDelta,
      bracketNet: s.bracketNet,
      bracketMinPrefix: s.bracketMinPrefix,
      quoteOpens: s.quoteOpens,
      quoteCloses: s.quoteCloses,
      listOpens: s.listOpens,
      listCloses: s.listCloses,
      codeOpens: s.codeOpens,
      codeCloses: s.codeCloses,
      imagemapOpens: s.imagemapOpens,
      imagemapCloses: s.imagemapCloses,
      outIf0: s.outIf0,
      outIf1: s.outIf1,
      closesIf1: s.closesIf1,
      survives1: s.survives1,
      hasNewline: s.hasNewline,
      hasUnclosedBracket: s.hasUnclosedBracket,
    })
  }
}

interface CharBracketSummary {
  readonly net: number
  readonly minPref: number
}

const ZERO_CHAR_BRACKET: CharBracketSummary = { net: 0, minPref: 0 }
const charBracketCache = new WeakMap<VNextTokenPage | VNextTokenBranch, CharBracketSummary>()

function scanCharBrackets(source: SourceReader, from: number, to: number): CharBracketSummary {
  if (from >= to) return ZERO_CHAR_BRACKET
  let net = 0
  let minPref = 0
  const CHUNK = 16_384
  for (let off = from; off < to; off += CHUNK) {
    const end = off + CHUNK < to ? off + CHUNK : to
    const s = source.slice(off, end)
    const len = s.length
    for (let i = 0; i < len; i++) {
      const c = s.charCodeAt(i)
      if (c === 91 /* [ */) {
        net++
      } else if (c === 93 /* ] */) {
        net--
        if (net < minPref) minPref = net
      }
    }
  }
  return { net, minPref }
}

function getCharBracketSummary(
  node: VNextTokenPage | VNextTokenBranch,
  baseOff: number,
  source: SourceReader,
): CharBracketSummary {
  const cached = charBracketCache.get(node)
  if (cached !== undefined) return cached
  let res: CharBracketSummary
  if (node.kind === 'tpage') {
    const end = baseOff + node.summary.utf16Width
    res = scanCharBrackets(source, baseOff, end < source.length ? end : source.length)
  } else {
    let net = 0
    let minPref = 0
    let off = baseOff
    for (let i = 0; i < node.children.length; i++) {
      const c = node.children[i]
      const cs = getCharBracketSummary(c, off, source)
      const combinedMin = net + cs.minPref
      if (combinedMin < minPref) minPref = combinedMin
      net += cs.net
      off += c.summary.utf16Width
    }
    res = { net, minPref }
  }
  charBracketCache.set(node, res)
  return res
}

function queryCharBracketSuffix(
  node: VNextTokenPage | VNextTokenBranch,
  baseOff: number,
  fromOffset: number,
  source: SourceReader,
): CharBracketSummary {
  const nodeEnd = baseOff + node.summary.utf16Width
  if (nodeEnd <= fromOffset) return ZERO_CHAR_BRACKET
  if (baseOff >= fromOffset) return getCharBracketSummary(node, baseOff, source)
  if (node.kind === 'tpage') {
    const end = nodeEnd < source.length ? nodeEnd : source.length
    return scanCharBrackets(source, fromOffset, end)
  }
  let net = 0
  let minPref = 0
  let off = baseOff
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i]
    const cEnd = off + c.summary.utf16Width
    if (cEnd > fromOffset) {
      const cs = off >= fromOffset
        ? getCharBracketSummary(c, off, source)
        : queryCharBracketSuffix(c, off, fromOffset, source)
      const combinedMin = net + cs.minPref
      if (combinedMin < minPref) minPref = combinedMin
      net += cs.net
    }
    off = cEnd
  }
  return { net, minPref }
}

export class VNextTokenBranch {
  readonly kind = 'tbranch' as const
  readonly height: number
  readonly pageCount: number
  readonly children: readonly (VNextTokenPage | VNextTokenBranch)[]
  readonly summary: TokenMonoid

  constructor(height: number, children: readonly (VNextTokenPage | VNextTokenBranch)[]) {
    this.height = height
    this.children = children
    let acc = EMPTY_TOKEN_MONOID
    let pc = 0
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      acc = combineTokenMonoids(acc, c.summary)
      pc += c.kind === 'tpage' ? 1 : c.pageCount
    }
    this.summary = acc
    this.pageCount = pc
  }
}

function collectTokenPages(node: VNextTokenBranch | VNextTokenPage, out: VNextTokenPage[] = []): VNextTokenPage[] {
  if (node.kind === 'tpage') { out.push(node); return out }
  for (let i = 0; i < node.children.length; i++) collectTokenPages(node.children[i], out)
  return out
}

interface TokenSpanHit {
  firstPage: number
  lastPage: number
  spanStart: number
  spanEnd: number
  oldMonoid: TokenMonoid
  singlePage: VNextTokenPage | null
}

/** O(log P) iterative fast path for single-page lookup, falling back to multi-page span descent. */
function findTokenSpanByOffset(
  root: VNextTokenBranch,
  editStart: Utf16Offset,
  editEnd: Utf16Offset,
): TokenSpanHit {
  const totalPages = root.pageCount
  const isPoint = editStart === editEnd

  // Fast iterative O(log P) single-page descent (zero closure, zero combineTokenMonoids!)
  if (totalPages > 0) {
    let node: VNextTokenBranch | VNextTokenPage = root
    let baseOff = 0
    let basePage = 0
    let multiPage = false
    while (node.kind === 'tbranch') {
      const kids: readonly (VNextTokenPage | VNextTokenBranch)[] = node.children
      const len = kids.length
      let off = baseOff
      let page = basePage
      let next: VNextTokenBranch | VNextTokenPage | null = null
      for (let i = 0; i < len; i++) {
        const c = kids[i]
        const cEnd = off + c.summary.utf16Width
        const cPages = c.kind === 'tpage' ? 1 : c.pageCount
        const overlaps = isPoint
          ? (editStart >= off && (editStart < cEnd || (page + cPages === totalPages && editStart === cEnd)))
          : (cEnd > editStart && off < editEnd)
        if (overlaps) {
          if (!isPoint && editEnd > cEnd) {
            multiPage = true
            break
          }
          next = c
          baseOff = off
          basePage = page
          break
        }
        off = cEnd
        page += cPages
      }
      if (multiPage || next === null) {
        if (!multiPage) node = root
        break
      }
      node = next
    }
    if (!multiPage && node.kind === 'tpage') {
      return {
        firstPage: basePage,
        lastPage: basePage,
        spanStart: baseOff,
        spanEnd: baseOff + node.summary.utf16Width,
        oldMonoid: node.summary,
        singlePage: node,
      }
    }
  }

  const hit: TokenSpanHit = {
    firstPage: -1,
    lastPage: -1,
    spanStart: 0,
    spanEnd: 0,
    oldMonoid: EMPTY_TOKEN_MONOID,
    singlePage: null,
  }

  const visit = (node: VNextTokenBranch | VNextTokenPage, baseOff: number, basePage: number): void => {
    if (node.kind === 'tpage') {
      const pEnd = baseOff + node.summary.utf16Width
      if (hit.firstPage === -1) {
        hit.firstPage = basePage
        hit.spanStart = baseOff
        hit.singlePage = node
      } else {
        hit.singlePage = null
      }
      hit.lastPage = basePage
      hit.spanEnd = pEnd
      hit.oldMonoid = combineTokenMonoids(hit.oldMonoid, node.summary)
      return
    }
    let off = baseOff
    let page = basePage
    const kids = node.children
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      const cEnd = off + c.summary.utf16Width
      const cPages = c.kind === 'tpage' ? 1 : c.pageCount
      const overlaps = isPoint
        ? (editStart >= off && (editStart < cEnd || (page + cPages === totalPages && editStart === cEnd)))
        : (cEnd > editStart && off < editEnd)
      if (overlaps) {
        visit(c, off, page)
        if (editEnd <= cEnd) break
      }
      off = cEnd
      page += cPages
    }
  }

  if (totalPages > 0) visit(root, 0, 0)
  if (hit.firstPage === -1 && totalPages > 0) {
    // Clamp to final page (e.g. edit past trailing width)
    let cur: VNextTokenBranch | VNextTokenPage = root
    while (cur.kind === 'tbranch') cur = cur.children[cur.children.length - 1]
    const totalW = root.summary.utf16Width
    hit.firstPage = totalPages - 1
    hit.lastPage = totalPages - 1
    hit.spanStart = Math.max(0, totalW - cur.summary.utf16Width)
    hit.spanEnd = totalW
    hit.oldMonoid = cur.summary
    hit.singlePage = cur
  }
  return hit
}

/** O(log P) prefix monoid strictly before `pageIdx`. */
function prefixMonoidBeforePage(root: VNextTokenBranch, pageIdx: number): TokenMonoid {
  if (pageIdx <= 0 || root.pageCount === 0) return EMPTY_TOKEN_MONOID
  let prefix = EMPTY_TOKEN_MONOID
  let node: VNextTokenBranch | VNextTokenPage = root
  let startPage = 0
  while (node.kind === 'tbranch') {
    const kids: readonly (VNextTokenPage | VNextTokenBranch)[] = node.children
    let cur = startPage
    let next: VNextTokenBranch | VNextTokenPage | null = null
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      const cPages = c.kind === 'tpage' ? 1 : c.pageCount
      const cEnd = cur + cPages
      if (cEnd <= pageIdx) {
        prefix = combineTokenMonoids(prefix, c.summary)
      } else {
        next = c
        startPage = cur
        break
      }
      cur = cEnd
    }
    if (next === null) break
    node = next
  }
  return prefix
}

/** O(log P) persistent CoW splice of page index range `[firstPage, lastPage]` in `VNextTokenBranch`. */
function spliceTokenBranch(
  branch: VNextTokenBranch,
  firstPage: number,
  lastPage: number,
  replacement: readonly VNextTokenPage[],
  branchFactor: number,
): VNextTokenBranch {
  if (branch.height === 0) {
    const kids = branch.children as readonly VNextTokenPage[]
    if (firstPage === lastPage && replacement.length === 1) {
      const next = kids.slice()
      next[firstPage] = replacement[0]
      return new VNextTokenBranch(0, next)
    }
    const next: VNextTokenPage[] = []
    for (let i = 0; i < firstPage; i++) next.push(kids[i])
    for (let i = 0; i < replacement.length; i++) next.push(replacement[i])
    for (let i = lastPage + 1; i < kids.length; i++) next.push(kids[i])
    return buildTokenBranch(next, branchFactor)
  }

  const kids = branch.children as readonly VNextTokenBranch[]
  // Fast path: single-page 1-for-1 replacement (zero rebalancing, pure O(log P) path copy)
  if (firstPage === lastPage && replacement.length === 1) {
    let idx = firstPage
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (idx < c.pageCount) {
        const next = kids.slice()
        next[i] = spliceTokenBranch(c, idx, idx, replacement, branchFactor)
        return new VNextTokenBranch(branch.height, next)
      }
      idx -= c.pageCount
    }
  }

  // Multi-page or length-changing splice: splice affected children only, preserve untouched subtrees
  const nextNodes: (VNextTokenBranch | VNextTokenPage)[] = []
  let base = 0
  let inserted = false
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]
    const cEnd = base + c.pageCount - 1
    if (cEnd < firstPage || base > lastPage) {
      nextNodes.push(c)
    } else {
      const localFirst = Math.max(0, firstPage - base)
      const localLast = Math.min(c.pageCount - 1, lastPage - base)
      const rep = inserted ? [] : replacement
      inserted = true
      const updated = spliceTokenBranch(c, localFirst, localLast, rep, branchFactor)
      if (updated.pageCount > 0) {
        if (updated.height === c.height) nextNodes.push(updated)
        else {
          // Height changed locally (overflow split or underflow): flatten only this local subtree's children
          if (updated.height < c.height) nextNodes.push(updated)
          else for (let k = 0; k < updated.children.length; k++) nextNodes.push(updated.children[k])
        }
      }
    }
    base += c.pageCount
  }
  if (nextNodes.length === 0) return new VNextTokenBranch(0, [])
  const expectedHeight = branch.height - 1
  let allUniform = true
  for (let i = 0; i < nextNodes.length; i++) {
    const n = nextNodes[i]
    if (n.kind !== 'tbranch' || n.height !== expectedHeight) {
      allUniform = false
      break
    }
  }
  if (allUniform) {
    if (nextNodes.length <= branchFactor) {
      return new VNextTokenBranch(branch.height, nextNodes)
    }
    // O(branchFactor) B-Tree split propagation without flattening all descendant leaves!
    let level: VNextTokenBranch[] = nextNodes as VNextTokenBranch[]
    let curHeight = branch.height
    while (level.length > branchFactor) {
      const grouped: VNextTokenBranch[] = []
      for (let i = 0; i < level.length; i += branchFactor) {
        grouped.push(new VNextTokenBranch(curHeight, level.slice(i, i + branchFactor)))
      }
      level = grouped
      curHeight++
    }
    return level.length === 1 ? level[0] : new VNextTokenBranch(curHeight, level)
  }
  // Normalize only when heights diverged due to underflow
  const leaves: VNextTokenPage[] = []
  for (let i = 0; i < nextNodes.length; i++) collectTokenPages(nextNodes[i], leaves)
  return buildTokenBranch(leaves, branchFactor)
}

function buildTokenBranch(pages: readonly VNextTokenPage[], branchFactor: number): VNextTokenBranch {
  if (pages.length === 0) return new VNextTokenBranch(0, [])
  let level: (VNextTokenPage | VNextTokenBranch)[] = pages.slice()
  let height = 0
  while (level.length > branchFactor || height === 0) {
    const next: VNextTokenBranch[] = []
    for (let i = 0; i < level.length; i += branchFactor) {
      next.push(new VNextTokenBranch(height, level.slice(i, i + branchFactor)))
    }
    if (next.length === 1) return next[0]
    level = next
    height++
  }
  return new VNextTokenBranch(height, level)
}

export interface TokenSpliceTelemetry {
  /** Tokens re-lexed / semantically inspected on this splice. */
  readonly semanticTokensScanned: number
  /** Physical tokens re-summarized inside existing TokenPages (e.g. withAdjustedWidth). */
  readonly physicalTokensResummarized: number
  readonly pagesRebuilt: number
  readonly pagesReused: number
  readonly contextsRecomputed: number
  readonly boundaryMonoidUnchanged: boolean
  /** True when `boundaryMonoidUnchanged` OR prefix monoid proves zero incoming tags are affected in osu! mode. */
  readonly osuContextIsolated?: boolean
}

export class VNextContextInterner {
  private readonly buckets = new Map<number, { id: ContextId; ctx: Omit<MonoidalBoundaryContext, 'contextId'> }[]>()
  private nextId = 1

  intern(raw: Omit<MonoidalBoundaryContext, 'contextId'>): MonoidalBoundaryContext {
    let h = 2166136261
    const mix = (v: number) => { h ^= v; h = Math.imul(h, 16777619) }
    mix(raw.configVersion)
    mix(raw.incomingDanglingOpeners)
    mix(raw.outgoingClosableMask)
    mix(raw.pQuoteOpens); mix(raw.pQuoteCloses)
    mix(raw.pListOpens); mix(raw.pListCloses)
    mix(raw.pCodeOpens); mix(raw.pCodeCloses)
    mix(raw.pImagemapOpens); mix(raw.pImagemapCloses)
    mix(raw.sQuoteOpens); mix(raw.sQuoteCloses)
    mix(raw.sListOpens); mix(raw.sListCloses)
    mix(raw.sCodeCloses); mix(raw.sImagemapCloses)
    const hash = h >>> 0

    let bucket = this.buckets.get(hash)
    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        if (rawContextsEqual(bucket[i].ctx, raw)) {
          return { contextId: bucket[i].id, ...raw }
        }
      }
    } else {
      bucket = []
      this.buckets.set(hash, bucket)
    }
    const id = (this.nextId++) as ContextId
    bucket.push({ id, ctx: raw })
    return { contextId: id, ...raw }
  }
}

function rawContextsEqual(
  a: Omit<MonoidalBoundaryContext, 'contextId'>,
  b: Omit<MonoidalBoundaryContext, 'contextId'>,
): boolean {
  return (
    a.configVersion === b.configVersion &&
    a.incomingDanglingOpeners === b.incomingDanglingOpeners &&
    a.outgoingClosableMask === b.outgoingClosableMask &&
    a.pQuoteOpens === b.pQuoteOpens &&
    a.pQuoteCloses === b.pQuoteCloses &&
    a.pListOpens === b.pListOpens &&
    a.pListCloses === b.pListCloses &&
    a.pCodeOpens === b.pCodeOpens &&
    a.pCodeCloses === b.pCodeCloses &&
    a.pImagemapOpens === b.pImagemapOpens &&
    a.pImagemapCloses === b.pImagemapCloses &&
    a.sQuoteOpens === b.sQuoteOpens &&
    a.sQuoteCloses === b.sQuoteCloses &&
    a.sListOpens === b.sListOpens &&
    a.sListCloses === b.sListCloses &&
    a.sCodeCloses === b.sCodeCloses &&
    a.sImagemapCloses === b.sImagemapCloses
  )
}

export class VNextTokenIndex {
  readonly root: VNextTokenBranch
  readonly pairing: 'quasar' | 'osu'
  readonly config: VNextLayoutConfig

  constructor(
    pages: readonly VNextTokenPage[],
    pairing: 'quasar' | 'osu',
    config: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
    root?: VNextTokenBranch,
  ) {
    this.pairing = pairing
    this.config = config
    this.root = root ?? buildTokenBranch(pages, config.branchFactor)
  }

  /** Lazy leaf projection derived from `root` (zero duplicated storage). */
  get pages(): readonly VNextTokenPage[] {
    return collectTokenPages(this.root)
  }

  static fromRoot(
    root: VNextTokenBranch,
    pairing: 'quasar' | 'osu',
    config: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
  ): VNextTokenIndex {
    return new VNextTokenIndex([], pairing, config, root)
  }

  static build(
    source: string,
    pairing: 'quasar' | 'osu',
    config: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
  ): VNextTokenIndex {
    const buf = scanVNextTokens(source, { pairing })
    return VNextTokenIndex.fromBuffer(buf, pairing, config, source.length)
  }

  /** Native SoA: Construct TokenIndex directly from VNextTokenBuffer (zero JS token objects retained!). */
  static fromBuffer(
    buf: VNextTokenBuffer,
    pairing: 'quasar' | 'osu',
    config: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
    fallbackEmptyWidth = 0,
  ): VNextTokenIndex {
    const pages: VNextTokenPage[] = []
    const step = config.tokensPerPage
    const total = buf.count
    const osuPairing = pairing === 'osu'
    for (let i = 0; i < total; i += step) {
      const end = i + step < total ? i + step : total
      pages.push(VNextTokenPage.fromBuffer(buf, i, end, undefined, osuPairing))
    }
    if (pages.length === 0) {
      pages.push(new VNextTokenPage({ ...EMPTY_TOKEN_MONOID, utf16Width: fallbackEmptyWidth }))
    }
    return new VNextTokenIndex(pages, pairing, config)
  }

  /** O(log P) prefix + suffix monoidal context around pageIdx. */
  boundaryContextForPage(
    pageIdx: number,
    configVersion: number,
    interner: VNextContextInterner,
  ): MonoidalBoundaryContext {
    let prefix = EMPTY_TOKEN_MONOID
    let suffix = EMPTY_TOKEN_MONOID

    const walk = (node: VNextTokenBranch | VNextTokenPage, startPage: number) => {
      if (node.kind === 'tpage') return
      let cur = startPage
      for (let i = 0; i < node.children.length; i++) {
        const c = node.children[i]
        const cPages = c.kind === 'tpage' ? 1 : c.pageCount
        const cEnd = cur + cPages
        if (cEnd <= pageIdx) prefix = combineTokenMonoids(prefix, c.summary)
        else if (cur > pageIdx) suffix = combineTokenMonoids(suffix, c.summary)
        else walk(c, cur)
        cur = cEnd
      }
    }
    if (this.root.pageCount > 1) walk(this.root, 0)

    return interner.intern({
      configVersion,
      incomingDanglingOpeners: prefix.outIf0,
      outgoingClosableMask: suffix.closesIf1,
      pQuoteOpens: prefix.quoteOpens,
      pQuoteCloses: prefix.quoteCloses,
      pListOpens: prefix.listOpens,
      pListCloses: prefix.listCloses,
      pCodeOpens: prefix.codeOpens,
      pCodeCloses: prefix.codeCloses,
      pImagemapOpens: prefix.imagemapOpens,
      pImagemapCloses: prefix.imagemapCloses,
      sQuoteOpens: suffix.quoteOpens,
      sQuoteCloses: suffix.quoteCloses,
      sListOpens: suffix.listOpens,
      sListCloses: suffix.listCloses,
      sCodeCloses: suffix.codeCloses,
      sImagemapCloses: suffix.imagemapCloses,
    })
  }

  /** O(log P) check: does any token page overlapping `[0, offset)` contain an unclosed `[` opener? */
  hasUnclosedBracketBeforeOffset(offset: number): boolean {
    if (offset <= 0 || !this.root.summary.hasUnclosedBracket) return false
    const walk = (node: VNextTokenBranch | VNextTokenPage, baseOff: number): boolean => {
      if (!node.summary.hasUnclosedBracket) return false
      if (node.kind === 'tpage') return baseOff < offset
      let off = baseOff
      for (let i = 0; i < node.children.length; i++) {
        const c = node.children[i]
        const cEnd = off + c.summary.utf16Width
        if (off >= offset) break
        if (c.summary.hasUnclosedBracket) {
          if (cEnd <= offset) return true
          if (walk(c, off)) return true
        }
        off = cEnd
      }
      return false
    }
    return walk(this.root, 0)
  }

  /**
   * Lazily-cached O(log P) suffix character-bracket monoid query over `[offset, docEnd)`.
   * Returns `true` iff no unmatched `]` exists anywhere in `[offset, docEnd)` (`minPref >= 0`).
   * Zero cost on cold parse or normal edits; caches `(net, minPref)` per immutable page/branch.
   */
  suffixHasNoUnmatchedCloseBracket(source: SourceReader, offset: number): boolean {
    if (offset >= source.length) return true
    if (this.root.summary.codeOpens !== 0 || this.root.summary.codeCloses !== 0) return false
    const summary = queryCharBracketSuffix(this.root, 0, offset, source)
    return summary.minPref >= 0
  }

  /**
   * Exact O(log P) osu! `outIf0` bitmask at an arbitrary UTF-16 `offset`:
   * combines the prefix monoid of all pages strictly before `offset`'s page with
   * the intra-page prefix `[pageStart, offset)` (at most 1 token page).
   */
  osuOutIf0AtOffset(source: SourceReader, offset: Utf16Offset): number {
    if (offset <= 0 || this.root.pageCount === 0) return 0
    const { firstPage, spanStart, singlePage } = findTokenSpanByOffset(this.root, offset, offset)
    const prefix = prefixMonoidBeforePage(this.root, firstPage)
    if (offset <= spanStart) return prefix.outIf0
    if (
      singlePage !== null &&
      singlePage.summary.outIf0 === 0 &&
      singlePage.summary.closesIf1 === 0 &&
      singlePage.summary.outIf1 === ALL_FAMILIES_MASK &&
      singlePage.summary.survives1 === ALL_FAMILIES_MASK &&
      !singlePage.summary.hasNewline
    ) {
      return prefix.outIf0
    }
    const intra = source.slice(spanStart, offset)
    const buf = scanVNextTokens(intra, { pairing: 'osu' })
    const intraMonoid = summarizeTokenBuffer(buf, 0, buf.count, intra.length, true)
    return combineTokenMonoids(prefix, intraMonoid).outIf0
  }

  /**
   * Can a caller prove a local re-lex for an already-validated text edit?
   * Reject inherited raw-code context or unmatched brackets, and check that
   * independently lexing the old span gives exactly its retained summary.
   */
  canRelexPageSpan(source: SourceReader, start: number, end: number, limit: number): boolean {
    if (this.root.summary.codeOpens !== 0 || this.root.summary.codeCloses !== 0) return false
    const { spanStart, spanEnd, oldMonoid } = findTokenSpanByOffset(this.root, start, end)
    if (spanEnd - spanStart > limit) return false
    const text = source.slice(spanStart, spanEnd)
    let depth = 0
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (c === 91) depth++
      else if (c === 93 && --depth < 0) return false
    }
    if (depth !== 0) return false
    const buf = scanVNextTokens(text, { pairing: this.pairing })
    return buf.count === oldMonoid.tokenCount &&
      tokenMonoidsEqual(summarizeTokenBuffer(buf, 0, buf.count, undefined, this.pairing === 'osu'), oldMonoid)
  }

  /**
   * Incremental CoW splice of the TokenIndex on a local edit.
   * - If `isSafeProse` is true: adjusts ONLY the single affected page's width in O(log P)
   *   with 0 tokens scanned and `boundaryMonoidUnchanged = true`!
   * - Otherwise: re-lexes ONLY the overlapping page span `[sliceStart, sliceEnd + delta)`
   *   and checks whether the page span's TokenMonoid is bit-identical before & after!
   */
  spliceEdit(
    newSource: SourceReader,
    editStart: Utf16Offset,
    editEnd: Utf16Offset,
    delta: number,
    isSafeProse: boolean,
    tokenCountDelta = 0,
  ): { index: VNextTokenIndex; telemetry: TokenSpliceTelemetry } {
    const totalPages = this.root.pageCount
    if (totalPages === 0) {
      const page = new VNextTokenPage({ ...EMPTY_TOKEN_MONOID, utf16Width: newSource.length })
      return {
        index: new VNextTokenIndex([page], this.pairing, this.config),
        telemetry: {
          semanticTokensScanned: 0,
          physicalTokensResummarized: 0,
          pagesRebuilt: 1,
          pagesReused: 0,
          contextsRecomputed: 0,
          boundaryMonoidUnchanged: true,
          osuContextIsolated: true,
        },
      }
    }

    // O(log P) descent over persistent `this.root` (zero linear page scan, zero array copy!)
    const { firstPage, lastPage, spanStart, spanEnd, oldMonoid, singlePage } =
      findTokenSpanByOffset(this.root, editStart, editEnd)

    // Phase 7A: O(log P) differential summary update — 0 semantic tokens AND 0 physical tokens re-summarized!
    if (isSafeProse && singlePage !== null &&
        singlePage.summary.tokenCount + tokenCountDelta >= 0 &&
        singlePage.summary.tokenCount + tokenCountDelta <= this.config.tokensPerPage * 2) {
      const root = spliceTokenBranch(
        this.root,
        firstPage,
        firstPage,
        [singlePage.withAdjustedWidth(delta, tokenCountDelta)],
        this.config.branchFactor,
      )
      return {
        index: VNextTokenIndex.fromRoot(root, this.pairing, this.config),
        telemetry: {
          semanticTokensScanned: 0,
          physicalTokensResummarized: 0,
          pagesRebuilt: 1,
          pagesReused: totalPages - 1,
          contextsRecomputed: 0,
          boundaryMonoidUnchanged: true,
          osuContextIsolated: true,
        },
      }
    }

    // Clean-boundary append fast path at page end (e.g. consecutive EOF pastes):
    // Lex ONLY the newly inserted tail instead of re-lexing up to 1,024 untouched tokens!
    let buf: VNextTokenBuffer
    let replacementPages: VNextTokenPage[]
    let newMonoid: TokenMonoid
    const canAppendAtPageEnd =
      singlePage !== null &&
      editStart === spanEnd &&
      editEnd === spanEnd &&
      delta > 0 &&
      !singlePage.summary.hasUnclosedBracket &&
      singlePage.summary.codeOpens === singlePage.summary.codeCloses &&
      singlePage.summary.imagemapOpens === singlePage.summary.imagemapCloses &&
      spanEnd > 0 &&
      (() => {
        const prevLast = newSource.charCodeAt(spanEnd - 1)
        const insFirst = newSource.charCodeAt(spanEnd)
        const prevBreak = prevLast === 10 || prevLast === 13
        const insBreak = insFirst === 10 || insFirst === 13
        if (prevBreak && insBreak) return false
        return (prevBreak || prevLast === 93) && (insBreak || insFirst === 91)
      })()

    const step = this.config.tokensPerPage
    const osuPairing = this.pairing === 'osu'
    if (canAppendAtPageEnd) {
      const insertedText = newSource.slice(spanEnd, spanEnd + delta)
      buf = scanVNextTokens(insertedText, { pairing: this.pairing })
      const total = buf.count
      replacementPages = []
      let pastedMonoid = EMPTY_TOKEN_MONOID
      if (singlePage.summary.tokenCount + total <= step) {
        pastedMonoid = summarizeTokenBuffer(buf, 0, total, insertedText.length, osuPairing)
        newMonoid = combineTokenMonoids(oldMonoid, pastedMonoid)
        replacementPages.push(new VNextTokenPage(newMonoid))
      } else {
        replacementPages.push(singlePage)
        for (let i = 0; i < total; i += step) {
          const end = i + step < total ? i + step : total
          const page = VNextTokenPage.fromBuffer(buf, i, end, undefined, osuPairing)
          replacementPages.push(page)
          pastedMonoid = combineTokenMonoids(pastedMonoid, page.summary)
        }
        newMonoid = combineTokenMonoids(oldMonoid, pastedMonoid)
      }
    } else {
      // Local re-lex of overlapping pages ONLY (using native SoA VNextLexer)
      const sliceText = newSource.slice(spanStart, spanEnd + delta)
      buf = scanVNextTokens(sliceText, { pairing: this.pairing })
      replacementPages = []
      newMonoid = EMPTY_TOKEN_MONOID
      const total = buf.count
      for (let i = 0; i < total; i += step) {
        const end = i + step < total ? i + step : total
        const page = VNextTokenPage.fromBuffer(buf, i, end, undefined, osuPairing)
        replacementPages.push(page)
        newMonoid = combineTokenMonoids(newMonoid, page.summary)
      }
      if (replacementPages.length === 0) {
        replacementPages.push(new VNextTokenPage({ ...EMPTY_TOKEN_MONOID, utf16Width: sliceText.length }))
      }
    }
    const total = buf.count

    const boundaryMonoidUnchanged = tokenMonoidsEqual(oldMonoid, newMonoid)
    let osuContextIsolated = boundaryMonoidUnchanged
    if (!osuContextIsolated && this.pairing === 'osu' &&
        oldMonoid.bracketNet === newMonoid.bracketNet &&
        oldMonoid.bracketMinPrefix === newMonoid.bracketMinPrefix &&
        oldMonoid.quoteOpens === newMonoid.quoteOpens &&
        oldMonoid.quoteCloses === newMonoid.quoteCloses &&
        oldMonoid.listOpens === newMonoid.listOpens &&
        oldMonoid.listCloses === newMonoid.listCloses &&
        oldMonoid.codeOpens === newMonoid.codeOpens &&
        oldMonoid.codeCloses === newMonoid.codeCloses &&
        oldMonoid.imagemapOpens === newMonoid.imagemapOpens &&
        oldMonoid.imagemapCloses === newMonoid.imagemapCloses &&
        oldMonoid.outIf0 === newMonoid.outIf0) {
      const prefix = prefixMonoidBeforePage(this.root, firstPage)
      const diffOn1 = (oldMonoid.outIf1 ^ newMonoid.outIf1) |
        (oldMonoid.closesIf1 ^ newMonoid.closesIf1) |
        (oldMonoid.survives1 ^ newMonoid.survives1)
      if ((prefix.outIf0 & diffOn1) === 0 &&
          (oldMonoid.hasNewline === newMonoid.hasNewline || (prefix.outIf0 & NON_DOTALL_MASK) === 0)) {
        osuContextIsolated = true
      }
    }

    const root = spliceTokenBranch(this.root, firstPage, lastPage, replacementPages, this.config.branchFactor)
    return {
      index: VNextTokenIndex.fromRoot(root, this.pairing, this.config),
      telemetry: {
        semanticTokensScanned: total,
        physicalTokensResummarized: total,
        pagesRebuilt: replacementPages.length,
        pagesReused: totalPages - (lastPage - firstPage + 1),
        contextsRecomputed: boundaryMonoidUnchanged ? 1 : root.pageCount,
        boundaryMonoidUnchanged,
        osuContextIsolated,
      },
    }
  }
}
