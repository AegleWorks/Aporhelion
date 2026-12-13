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
  VNEXT_TAG_IMAGEMAP,
  VNEXT_TAG_LIST,
  VNEXT_TAG_OSU_BIT,
  VNEXT_TAG_QUOTE,
  VNEXT_TOK_CLOSE,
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
    a.hasNewline === b.hasNewline
  )
}

/** Minimal token shape accepted by `summarizeTokenSlice` for backward-compatible callers/tests. */
export interface TokenSliceEntry {
  readonly kind: 'open' | 'close' | 'text' | 'newline'
  readonly tag?: string
  readonly start: number
  readonly end: number
}

export function summarizeTokenSlice(tokens: readonly TokenSliceEntry[], explicitUtf16Width?: number): TokenMonoid {
  let utf16Width = 0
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

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    utf16Width += t.end - t.start
    if (t.kind === 'open') {
      bracketNet++
      const tag = (t.tag ?? '').toLowerCase()
      const bit = OSU_TAG_BIT[tag] ?? 0
      if (bit) { outIf0 |= bit; outIf1 |= bit }
      if (tag === 'quote') quoteOpens++
      else if (tag === 'list') listOpens++
      else if (tag === 'code') codeOpens++
      else if (tag === 'imagemap') imagemapOpens++
    } else if (t.kind === 'close') {
      bracketNet--
      if (bracketNet < bracketMinPrefix) bracketMinPrefix = bracketNet
      const tag = (t.tag ?? '').toLowerCase()
      const bit = OSU_TAG_BIT[tag] ?? 0
      if (bit) {
        outIf0 &= ~bit
        outIf1 &= ~bit
        closesIf1 |= survives1 & bit
        survives1 &= ~bit
      }
      if (tag === 'quote') quoteCloses++
      else if (tag === 'list') listCloses++
      else if (tag === 'code') codeCloses++
      else if (tag === 'imagemap') imagemapCloses++
    } else if (t.kind === 'newline') {
      hasNewline = true
      outIf0 &= ~NON_DOTALL_MASK
      outIf1 &= ~NON_DOTALL_MASK
      survives1 &= ~NON_DOTALL_MASK
    }
  }

  return {
    utf16Width: explicitUtf16Width ?? utf16Width,
    tokenCount: tokens.length,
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
  }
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
): TokenMonoid {
  const kinds = buf.kinds
  const tagIds = buf.tagIds
  const starts = buf.starts
  const ends = buf.ends

  let utf16Width = 0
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
    utf16Width += ends[i] - starts[i]
    const k = kinds[i]
    if (k === VNEXT_TOK_OPEN) {
      bracketNet++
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
      const tid = tagIds[i]
      if (tid < VNEXT_FIRST_DYNAMIC_TAG_ID) {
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
    utf16Width: explicitUtf16Width ?? utf16Width,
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

  static fromTokens(tokens: readonly TokenSliceEntry[], explicitUtf16Width?: number): VNextTokenPage {
    return new VNextTokenPage(summarizeTokenSlice(tokens, explicitUtf16Width))
  }

  static fromBuffer(buf: VNextTokenBuffer, fromIdx: number, toIdx: number, explicitUtf16Width?: number): VNextTokenPage {
    return new VNextTokenPage(summarizeTokenBuffer(buf, fromIdx, toIdx, explicitUtf16Width))
  }

  /** Phase 7A: O(1) differential width adjustment — 0 physical tokens re-summarized! */
  withAdjustedWidth(delta: number): VNextTokenPage {
    const s = this.summary
    return new VNextTokenPage({
      ...s,
      utf16Width: s.utf16Width + delta,
    })
  }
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

// A prose edit changes one page width. Share all branches off its path.
function replaceTokenPage(branch: VNextTokenBranch, index: number, page: VNextTokenPage): VNextTokenBranch {
  const children = branch.children.slice()
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    const count = child.kind === 'tpage' ? 1 : child.pageCount
    if (index < count) {
      children[i] = child.kind === 'tpage' ? page : replaceTokenPage(child, index, page)
      return new VNextTokenBranch(branch.height, children)
    }
    index -= count
  }
  throw new RangeError('Token page outside branch')
}

function buildTokenBranch(pages: readonly VNextTokenPage[], branchFactor: number): VNextTokenBranch {
  if (pages.length === 0) return new VNextTokenBranch(0, [new VNextTokenPage(EMPTY_TOKEN_MONOID)])
  let level: (VNextTokenPage | VNextTokenBranch)[] = [...pages]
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
  readonly pages: readonly VNextTokenPage[]
  readonly pairing: 'quasar' | 'osu'
  readonly config: VNextLayoutConfig

  constructor(
    pages: readonly VNextTokenPage[],
    pairing: 'quasar' | 'osu',
    config: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
    root?: VNextTokenBranch,
  ) {
    this.pages = pages
    this.pairing = pairing
    this.config = config
    this.root = root ?? buildTokenBranch(pages, config.branchFactor)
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
    for (let i = 0; i < total; i += step) {
      const end = i + step < total ? i + step : total
      pages.push(VNextTokenPage.fromBuffer(buf, i, end))
    }
    if (pages.length === 0) {
      pages.push(new VNextTokenPage({ ...EMPTY_TOKEN_MONOID, utf16Width: fallbackEmptyWidth }))
    }
    return new VNextTokenIndex(pages, pairing, config)
  }

  /** Backward-compatible constructor from a token slice. */
  static fromTokens(
    tokens: readonly TokenSliceEntry[],
    pairing: 'quasar' | 'osu',
    config: VNextLayoutConfig = EXPERIMENTAL_REFERENCE_LAYOUT,
    fallbackEmptyWidth = 0,
  ): VNextTokenIndex {
    const pages: VNextTokenPage[] = []
    for (let i = 0; i < tokens.length; i += config.tokensPerPage) {
      pages.push(VNextTokenPage.fromTokens(tokens.slice(i, i + config.tokensPerPage)))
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
    if (this.pages.length > 1) walk(this.root, 0)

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
  ): { index: VNextTokenIndex; telemetry: TokenSpliceTelemetry } {
    // Locate overlapping page range [firstPage, lastPage]
    let off = 0
    let firstPage = -1
    let lastPage = -1
    let spanStart = 0
    let spanEnd = 0
    let oldMonoid = EMPTY_TOKEN_MONOID

    for (let i = 0; i < this.pages.length; i++) {
      const p = this.pages[i]
      const pEnd = off + p.summary.utf16Width
      const overlaps = editStart === editEnd
        ? (editStart >= off && (editStart < pEnd || (i === this.pages.length - 1 && editStart === pEnd)))
        : (pEnd > editStart && off < editEnd)
      if (overlaps) {
        if (firstPage === -1) { firstPage = i; spanStart = off }
        lastPage = i
        spanEnd = pEnd
        oldMonoid = combineTokenMonoids(oldMonoid, p.summary)
        if (editEnd <= pEnd) break
      }
      off = pEnd
    }

    if (firstPage === -1) {
      firstPage = this.pages.length - 1
      lastPage = firstPage
      spanStart = Math.max(0, off - this.pages[firstPage].summary.utf16Width)
      spanEnd = off
      oldMonoid = this.pages[firstPage].summary
    }

    // Phase 7A: O(1) differential summary update — 0 semantic tokens AND 0 physical tokens re-summarized!
    if (isSafeProse && firstPage === lastPage) {
      const targetPage = this.pages[firstPage]
      const nextPages = this.pages.slice()
      nextPages[firstPage] = targetPage.withAdjustedWidth(delta)
      const root = replaceTokenPage(this.root, firstPage, nextPages[firstPage])
      return {
        index: new VNextTokenIndex(nextPages, this.pairing, this.config, root),
        telemetry: {
          semanticTokensScanned: 0,
          physicalTokensResummarized: 0,
          pagesRebuilt: 1,
          pagesReused: this.pages.length - 1,
          contextsRecomputed: 0,
          boundaryMonoidUnchanged: true,
        },
      }
    }

    // Local re-lex of overlapping pages ONLY (using native SoA VNextLexer)
    const sliceText = newSource.slice(spanStart, spanEnd + delta)
    const buf = scanVNextTokens(sliceText, { pairing: this.pairing })
    const replacementPages: VNextTokenPage[] = []
    let newMonoid = EMPTY_TOKEN_MONOID
    const step = this.config.tokensPerPage
    const total = buf.count
    for (let i = 0; i < total; i += step) {
      const end = i + step < total ? i + step : total
      const page = VNextTokenPage.fromBuffer(buf, i, end)
      replacementPages.push(page)
      newMonoid = combineTokenMonoids(newMonoid, page.summary)
    }
    if (replacementPages.length === 0) {
      replacementPages.push(new VNextTokenPage({ ...EMPTY_TOKEN_MONOID, utf16Width: sliceText.length }))
    }

    const nextPages = [
      ...this.pages.slice(0, firstPage),
      ...replacementPages,
      ...this.pages.slice(lastPage + 1),
    ]
    const boundaryMonoidUnchanged = tokenMonoidsEqual(oldMonoid, newMonoid)
    return {
      index: new VNextTokenIndex(nextPages, this.pairing, this.config),
      telemetry: {
        semanticTokensScanned: total,
        physicalTokensResummarized: total,
        pagesRebuilt: replacementPages.length,
        pagesReused: this.pages.length - (lastPage - firstPage + 1),
        contextsRecomputed: boundaryMonoidUnchanged ? 1 : nextPages.length,
        boundaryMonoidUnchanged,
      },
    }
  }
}
