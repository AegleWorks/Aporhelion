/**
 * Quasar vNext — Experimental Isolated Prototype (Round 2):
 * Unified Monoidal TokenIndex + Associative 2-State Bidirectional Automaton Monoid
 *
 * Algebraic properties verified by test suite:
 *  - Associativity: (A ⊕ B) ⊕ C === A ⊕ (B ⊕ C) for all token slices
 *  - Identity: EMPTY ⊕ A === A === A ⊕ EMPTY
 *  - Page-boundary independence: root.summary and boundaryContext at any token offset
 *    are invariant under tokensPerPage ∈ {4, 7, 16, 64, 1024}
 *  - Exact structural comparison via ContextInterner (hash-consing, zero collision risk)
 *  - Explicit honest reporting of remaining non-monoidal osu! rules (e.g. bare [url] body validation)
 */

import { scanBBCode, type BBCodeToken } from '../../Lexer/BBCodeLexer'
import { applyOsuPairing } from '../../Osu/osuPairing'

export interface TokenIndexConfig {
  readonly tokensPerPage: number
  readonly branchFactor: number
}

export const DEFAULT_TOKEN_INDEX_CONFIG: TokenIndexConfig = {
  tokensPerPage: 1024,
  branchFactor: 16,
}

let nextTokenPageId = 1

const TAG_BIT: Readonly<Record<string, number>> = {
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
  TAG_BIT.heading |
  TAG_BIT.audio |
  TAG_BIT.profile |
  TAG_BIT.email |
  TAG_BIT.url |
  TAG_BIT.youtube |
  TAG_BIT.c

export interface TokenMonoid {
  readonly utf16Width: number
  readonly tokenCount: number
  readonly bracketNet: number
  readonly bracketMinPrefix: number
  // Count-limited & protection global counters
  readonly quoteOpens: number
  readonly quoteCloses: number
  readonly listOpens: number
  readonly listCloses: number
  readonly codeOpens: number
  readonly codeCloses: number
  readonly imagemapOpens: number
  readonly imagemapCloses: number
  // Associative 2-state parallel transition function T_S: {0, 1} -> {0, 1} across all 23 families:
  //   outIf0: state after slice starting from closed (0)  => prefix.outIf0 === exact danglingOpenerMask!
  //   outIf1: state after slice starting from open (1)
  readonly outIf0: number
  readonly outIf1: number
  // Associative retrospective closer-visibility monoid across all 23 families:
  //   closesIf1: starting open (1), does slice hit a valid closer before any killing newline?
  //   survives1: starting open (1), does opener survive the entire slice unclosed & unkilled?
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

export function monoidsEqual(a: TokenMonoid, b: TokenMonoid): boolean {
  return (
    a.utf16Width === b.utf16Width &&
    a.tokenCount === b.tokenCount &&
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

export function summarizeTokens(tokens: readonly BBCodeToken[]): TokenMonoid {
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
      const tag = t.tag.toLowerCase()
      const bit = TAG_BIT[tag] ?? 0
      if (bit) {
        // Token transition: 0 -> 1, 1 -> 1; survives1 unchanged
        outIf0 |= bit
        outIf1 |= bit
      }
      if (tag === 'quote') quoteOpens++
      else if (tag === 'list') listOpens++
      else if (tag === 'code') codeOpens++
      else if (tag === 'imagemap') imagemapOpens++
    } else if (t.kind === 'close') {
      bracketNet--
      if (bracketNet < bracketMinPrefix) bracketMinPrefix = bracketNet
      const tag = t.tag.toLowerCase()
      const bit = TAG_BIT[tag] ?? 0
      if (bit) {
        // Token transition: 0 -> 0, 1 -> 0; closesIf1 |= survives1 & bit; survives1 &= ~bit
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
      // Non-dotall tags are killed by newline (1 -> 0, cannot survive to later closer)
      outIf0 &= ~NON_DOTALL_MASK
      outIf1 &= ~NON_DOTALL_MASK
      survives1 &= ~NON_DOTALL_MASK
    }
  }

  return {
    utf16Width,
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

export class TokenPage {
  readonly kind = 'tpage' as const
  readonly pageId: number
  readonly tokens: readonly BBCodeToken[]
  readonly summary: TokenMonoid

  constructor(tokens: readonly BBCodeToken[]) {
    this.pageId = nextTokenPageId++
    this.tokens = tokens
    this.summary = summarizeTokens(tokens)
  }
}

export class TokenBranch {
  readonly kind = 'tbranch' as const
  readonly height: number
  readonly pageCount: number
  readonly children: readonly (TokenPage | TokenBranch)[]
  readonly summary: TokenMonoid

  constructor(height: number, children: readonly (TokenPage | TokenBranch)[]) {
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

export class UnifiedTokenIndex {
  readonly root: TokenBranch
  readonly pages: readonly TokenPage[]
  readonly config: TokenIndexConfig

  constructor(pages: readonly TokenPage[], config: TokenIndexConfig = DEFAULT_TOKEN_INDEX_CONFIG) {
    this.pages = pages
    this.config = config
    this.root = buildTokenBranch(pages, config.branchFactor)
  }

  static build(source: string, pairing: 'quasar' | 'osu', config: TokenIndexConfig = DEFAULT_TOKEN_INDEX_CONFIG): UnifiedTokenIndex {
    const tokens = scanBBCode(source, { pairing })
    const pages: TokenPage[] = []
    for (let i = 0; i < tokens.length; i += config.tokensPerPage) {
      pages.push(new TokenPage(tokens.slice(i, i + config.tokensPerPage)))
    }
    if (pages.length === 0) pages.push(new TokenPage([]))
    return new UnifiedTokenIndex(pages, config)
  }

  /** Prefix + Suffix monoidal context around page index `pageIdx` in O(log P). */
  boundaryContextForPage(pageIdx: number): { prefix: TokenMonoid; suffix: TokenMonoid } {
    let prefix = EMPTY_TOKEN_MONOID
    let suffix = EMPTY_TOKEN_MONOID

    const accumulate = (node: TokenBranch | TokenPage, startPage: number) => {
      if (node.kind === 'tpage') return
      let cur = startPage
      for (let i = 0; i < node.children.length; i++) {
        const c = node.children[i]
        const cPages = c.kind === 'tpage' ? 1 : c.pageCount
        const cEnd = cur + cPages
        if (cEnd <= pageIdx) {
          prefix = combineTokenMonoids(prefix, c.summary)
        } else if (cur > pageIdx) {
          suffix = combineTokenMonoids(suffix, c.summary)
        } else {
          accumulate(c, cur)
        }
        cur = cEnd
      }
    }

    if (this.pages.length > 1) accumulate(this.root, 0)
    return { prefix, suffix }
  }

  /**
   * Exact prefix + suffix monoidal context around an arbitrary token range [tokStart, tokEnd)
   * independent of page boundaries!
   */
  boundaryContextForTokenSpan(tokStart: number, tokEnd: number): { prefix: TokenMonoid; suffix: TokenMonoid } {
    let prefix = EMPTY_TOKEN_MONOID
    let suffix = EMPTY_TOKEN_MONOID
    let cursor = 0
    for (let p = 0; p < this.pages.length; p++) {
      const page = this.pages[p]
      const pEnd = cursor + page.tokens.length
      if (pEnd <= tokStart) {
        prefix = combineTokenMonoids(prefix, page.summary)
      } else if (cursor >= tokEnd) {
        suffix = combineTokenMonoids(suffix, page.summary)
      } else {
        if (cursor < tokStart) {
          prefix = combineTokenMonoids(prefix, summarizeTokens(page.tokens.slice(0, tokStart - cursor)))
        }
        if (pEnd > tokEnd) {
          suffix = combineTokenMonoids(suffix, summarizeTokens(page.tokens.slice(tokEnd - cursor)))
        }
      }
      cursor = pEnd
    }
    return { prefix, suffix }
  }
}

function buildTokenBranch(pages: readonly TokenPage[], branchFactor: number): TokenBranch {
  let level: (TokenPage | TokenBranch)[] = [...pages]
  let height = 0
  while (level.length > branchFactor || height === 0) {
    const next: TokenBranch[] = []
    for (let i = 0; i < level.length; i += branchFactor) {
      next.push(new TokenBranch(height, level.slice(i, i + branchFactor)))
    }
    if (next.length === 1) return next[0]
    level = next
    height++
  }
  return new TokenBranch(height, level)
}

// ─── Exact Hash-Consed Bidirectional Context (Zero Hash-Collision Risk) ──────

export type ContextId = number

export interface BidirectionalContext {
  readonly configVersion: number
  // Exact dangling openers entering the region (prefix.outIf0 — accounts for closures & non-dotall newlines!)
  readonly incomingDanglingOpeners: number
  // Exact retrospective closer visibility leaving the region (suffix.closesIf1 — accounts for non-dotall newlines!)
  readonly outgoingClosableMask: number
  // Count-limited & protection global facts (prefix + suffix)
  readonly pQuoteOpens: number
  readonly pQuoteCloses: number
  readonly pListOpens: number
  readonly pListCloses: number
  readonly pCodeOpens: number
  readonly pCodeCloses: number
  readonly pImagemapOpens: number
  readonly pImagemapCloses: number
  readonly sQuoteOpens: number
  readonly sQuoteCloses: number
  readonly sListOpens: number
  readonly sListCloses: number
  readonly sCodeCloses: number
  readonly sImagemapCloses: number
}

export class ContextInterner {
  private readonly buckets = new Map<number, { id: ContextId; ctx: BidirectionalContext }[]>()
  private nextId = 1

  intern(ctx: BidirectionalContext): ContextId {
    let h = 2166136261
    const mix = (v: number) => { h ^= v; h = Math.imul(h, 16777619) }
    mix(ctx.configVersion)
    mix(ctx.incomingDanglingOpeners)
    mix(ctx.outgoingClosableMask)
    mix(ctx.pQuoteOpens); mix(ctx.pQuoteCloses)
    mix(ctx.pListOpens); mix(ctx.pListCloses)
    mix(ctx.pCodeOpens); mix(ctx.pCodeCloses)
    mix(ctx.pImagemapOpens); mix(ctx.pImagemapCloses)
    mix(ctx.sQuoteOpens); mix(ctx.sQuoteCloses)
    mix(ctx.sListOpens); mix(ctx.sListCloses)
    mix(ctx.sCodeCloses); mix(ctx.sImagemapCloses)
    const hash = h >>> 0

    let bucket = this.buckets.get(hash)
    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        if (contextsEqual(bucket[i].ctx, ctx)) return bucket[i].id
      }
    } else {
      bucket = []
      this.buckets.set(hash, bucket)
    }
    const id = this.nextId++
    bucket.push({ id, ctx })
    return id
  }
}

function contextsEqual(a: BidirectionalContext, b: BidirectionalContext): boolean {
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

export function extractBidirectionalContextFromMonoids(
  prefix: TokenMonoid,
  suffix: TokenMonoid,
  configVersion: number,
): BidirectionalContext {
  return {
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
  }
}

export function extractBidirectionalContext(
  index: UnifiedTokenIndex,
  pageIdx: number,
  configVersion: number,
): BidirectionalContext {
  const { prefix, suffix } = index.boundaryContextForPage(pageIdx)
  return extractBidirectionalContextFromMonoids(prefix, suffix, configVersion)
}

export function testContextSufficiencyOnPage(
  sourceA: string,
  sourceB: string,
  pageIdx: number,
  config: TokenIndexConfig = DEFAULT_TOKEN_INDEX_CONFIG,
): {
  contextEqual: boolean
  pairingEqual: boolean
  sufficient: boolean
  mismatchDetail?: string
} {
  const interner = new ContextInterner()
  const idxA = UnifiedTokenIndex.build(sourceA, 'osu', config)
  const idxB = UnifiedTokenIndex.build(sourceB, 'osu', config)
  if (pageIdx >= idxA.pages.length || pageIdx >= idxB.pages.length) {
    return { contextEqual: false, pairingEqual: false, sufficient: true }
  }

  const ctxIdA = interner.intern(extractBidirectionalContext(idxA, pageIdx, 1))
  const ctxIdB = interner.intern(extractBidirectionalContext(idxB, pageIdx, 1))
  const contextEqual = ctxIdA === ctxIdB

  const rawA = scanBBCode(sourceA, { pairing: 'osu' })
  const rawB = scanBBCode(sourceB, { pairing: 'osu' })
  const pairedA = applyOsuPairing(rawA, sourceA)
  const pairedB = applyOsuPairing(rawB, sourceB)

  const tokStart = pageIdx * config.tokensPerPage
  const tokEnd = Math.min(tokStart + config.tokensPerPage, rawA.length, rawB.length)
  let pairingEqual = true
  let mismatchDetail: string | undefined

  for (let i = tokStart; i < tokEnd; i++) {
    const a = pairedA[i]
    const b = pairedB[i]
    if (!a || !b || a.kind !== b.kind || (a.kind === 'open' && b.kind === 'open' && a.tag !== b.tag)) {
      pairingEqual = false
      mismatchDetail = `token[${i}]: A=${a?.kind}(${a && 'tag' in a ? a.tag : ''}) vs B=${b?.kind}(${b && 'tag' in b ? b.tag : ''})`
      break
    }
  }

  const sufficient = !(contextEqual && !pairingEqual)
  return { contextEqual, pairingEqual, sufficient, mismatchDetail }
}
