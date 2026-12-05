/**
 * DocumentEngine — OsuTokenStore
 *
 * Paged token and osu! pairing state shared by prose and structural edits.
 *
 * Key design invariants:
 * 1. Tokens are partitioned into contiguous pages of ~1,024 tokens (`PAGE_TARGET`),
 *    each with its own coordinate origin. The index sums page widths and
 *    token counts so an edit leaves the stored offsets of untouched pages alone.
 * 2. Every page maintains O(1) summary metadata:
 *    - `tagMask`: 31-bit presence bitmask of osu! tag families in the page.
 *    - `crossesOutMask`: 31-bit mask of lazy tag families whose sealed pair is
 *      still open when leaving the page (`runningBalance === 1`).
 *    - `danglingOpenerMask`: 31-bit mask of lazy tag families with an unmatched
 *      valid-case opener outside any sealed pair in the page.
 *    - `unmatchedOpenCount`, `bracketNet`, `bracketMinPrefix`: exact bracket
 *      depth summaries queried through the page index for incomplete tags.
 * 3. Local-Page Lazy Sealing Theorem: for any lazy tag `T`, if no pair crosses
 *    into `pStart` (`pages[pStart - 1].crossesOutMask`), no pair previously
 *    crossed out of `pEnd`, no earlier page has a dangling valid opener
 *    (`danglingOpenerMask`), and locally sealing `[pStart..pEnd]` leaves zero
 *    dangling valid openers, every page `> pEnd` is mathematically guaranteed
 *    invariant — skipping even 100,000 other pairs of the same tag!
 * 4. Prose and inline-Enter fast paths refresh only the edited page and its
 *    ancestors in the index.
 */

import { scanBBCode, type BBCodeToken, type BBCodeTokenCursor } from '../Lexer/BBCodeLexer'
import type { SourceReader } from '../Source/EditedText'
import type { TextChange } from '../Incremental/ChangeTracker'
import { OsuPageIndex } from './OsuPageIndex'
import {
  OSU_FAMILY,
  TAG_TO_OPEN_CODE,
  TAG_CODE_NEWLINE,
  INCREMENTAL_UNSAFE_TAGS,
  NON_DOTALL_LAZY_TAGS,
  TITLE_UNIT_TAG_SET,
  encodeTokenTagCode,
  isValidOsuColorAttr,
  isValidOsuDigitsAttr,
  type LazyFamily,
  type OsuPairingState,
} from './osuPairing'

const PAGE_TARGET = 1024
const PAGE_MAX = 2048

const CODE_WORD_RE = /code/i
const BOX_ATTRIBUTE_RE = /\[(?:box|boxw|spoilerbox)=/

const BODY_SENSITIVE_LINE_TAGS: ReadonlySet<string> = new Set([
  'url', 'email', 'profile', 'youtube', 'heading', 'audio', 'img', 'imagemap',
])

const IMG_OPEN_CODE = TAG_TO_OPEN_CODE['img']
const IMG_CLOSE_CODE = IMG_OPEN_CODE | 1
const IMG_TAG_BIT = 1 << ((IMG_OPEN_CODE >>> 1) - 1)
const BOX_TAG_MASK = (1 << ((TAG_TO_OPEN_CODE.box >>> 1) - 1)) | (1 << ((TAG_TO_OPEN_CODE.spoilerbox >>> 1) - 1))

/** Precomputed 31-bit mask of all lazy tag families (bits for `crossesOutMask`/`danglingOpenerMask`). */
const LAZY_TAG_BITS: Uint8Array = new Uint8Array(64)
{
  for (const [tag, fam] of Object.entries(OSU_FAMILY)) {
    if (fam.kind === 'lazy' && tag !== 'imagemap') {
      const oc = TAG_TO_OPEN_CODE[tag]
      if (oc !== undefined) {
        LAZY_TAG_BITS[oc] = 1
        LAZY_TAG_BITS[oc | 1] = 2
      }
    }
  }
}

export interface OsuTokenPage {
  raw: BBCodeToken[]
  paired: BBCodeToken[]
  forced: Uint8Array
  collapsed: Uint8Array
  caseOk: Uint8Array
  tagCodes: Uint8Array
  byteWidth: number
  /** Coordinate origin of the offsets stored in this page. */
  byteOrigin: number
  tagMask: number
  newlineCount: number
  unmatchedOpenCount: number
  bracketNet: number
  bracketMinPrefix: number
  crossesOutMask: number
  danglingOpenerMask: number
}

export interface OsuPagedSpliceResult {
  minChangedTok: number
  maxChangedTok: number
  hasCode: boolean
  listOrder?: { headStart: number; ordered: boolean }
}

export interface OsuLexWindow {
  from: number
  to: number
  tokens: readonly BBCodeToken[]
  delta: number
}

function isNameCharCode(c: number): boolean {
  return (
    (c >= 97 && c <= 122) ||
    (c >= 65 && c <= 90) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 45 ||
    c === 42
  )
}

/** True when `[` and `]` are strictly balanced inside `s`. */
function hasBalancedBrackets(s: string): boolean {
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 91) depth++
    else if (c === 93) {
      if (--depth < 0) return false
    }
  }
  return depth === 0
}

/**
 * True when `s` contains an unclosed `[url=` or `[email=` whose flat `indexOf(']')`
 * scan in `BBCodeLexer` (`osuFlatAttrStart`) would jump past the end of `s`.
 */
function hasUnclosedFlatAttr(s: string): boolean {
  let pos = s.indexOf('[url=')
  while (pos !== -1) {
    if (s.indexOf(']', pos + 5) === -1) return true
    pos = s.indexOf('[url=', pos + 5)
  }
  pos = s.indexOf('[email=')
  while (pos !== -1) {
    if (s.indexOf(']', pos + 7) === -1) return true
    pos = s.indexOf('[email=', pos + 7)
  }
  return false
}

/**
 * True when every unmatched `[` inside `s` is immediately followed by a non-name,
 * non-`/` char (or end-of-window), so `BBCodeLexer` emits it as a literal `'['`
 * without ever calling `findMatchingBracket` past the window.
 */
function hasOnlyInertUnmatchedOpens(s: string): boolean {
  const stack: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 91) {
      stack.push(i)
    } else if (c === 93) {
      if (stack.length > 0) stack.pop()
    }
  }
  for (let k = 0; k < stack.length; k++) {
    const pos = stack[k]
    const next = pos + 1 < s.length ? s.charCodeAt(pos + 1) : -1
    if (next === 47 /* / */ || isNameCharCode(next)) return false
  }
  return true
}

/** True when two tokens have identical kind, length, and payload (ignoring absolute offset). */
function sameTokenRelative(a: BBCodeToken, b: BBCodeToken): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || (a.end - a.start) !== (b.end - b.start)) return false
  switch (a.kind) {
    case 'open':
      return a.tag === (b as typeof a).tag && a.attrs === (b as typeof a).attrs
    case 'close':
      return a.tag === (b as typeof a).tag
    case 'text':
    case 'newline':
      return a.value === (b as typeof a).value
  }
}

/** Check whether `source[offset..offset+needle.length)` equals `needle` without flattening `EditedText`. */
function readerStartsWith(source: SourceReader, needle: string, offset: number): boolean {
  const n = needle.length
  if (offset < 0 || offset + n > source.length) return false
  for (let i = 0; i < n; i++) {
    if (source.charCodeAt(offset + i) !== needle.charCodeAt(i)) return false
  }
  return true
}

function scanTokenBracketSummary(t: BBCodeToken, state: { depth: number; minPrefix: number; unmatchedOpen: number }): void {
  if (t.kind === 'text') {
    const v = t.value
    const hasOpen = v.indexOf('[') !== -1
    const hasClose = v.indexOf(']') !== -1
    if (hasOpen) state.unmatchedOpen++
    if (!hasOpen && !hasClose) return
    let d = state.depth
    let min = state.minPrefix
    for (let i = 0; i < v.length; i++) {
      const c = v.charCodeAt(i)
      if (c === 91) d++
      else if (c === 93) {
        d--
        if (d < min) min = d
      }
    }
    state.depth = d
    state.minPrefix = min
  } else if (t.kind === 'open' && t.attrs.length > 0) {
    const a = t.attrs
    if (a.indexOf('[') === -1 && a.indexOf(']') === -1) return
    let d = state.depth + 1 // opening '['
    let min = state.minPrefix
    for (let i = 0; i < a.length; i++) {
      const c = a.charCodeAt(i)
      if (c === 91) d++
      else if (c === 93) {
        d--
        if (d < min) min = d
      }
    }
    d-- // closing ']'
    if (d < min) min = d
    state.depth = d
    state.minPrefix = min
  }
}

function recomputePageStructuralSummary(page: OsuTokenPage): void {
  const raw = page.raw
  const tagCodes = page.tagCodes
  const collapsed = page.collapsed
  const len = raw.length
  let byteWidth = 0
  let tagMask = 0
  let newlineCount = 0
  const brk = { depth: 0, minPrefix: 0, unmatchedOpen: 0 }

  for (let i = 0; i < len; i++) {
    const t = raw[i]
    byteWidth += t.end - t.start
    const c = tagCodes[i]
    if (c === TAG_CODE_NEWLINE) {
      if (!collapsed[i]) newlineCount++
    } else if (c >= 2) {
      tagMask |= 1 << ((c >>> 1) - 1)
    }
    scanTokenBracketSummary(t, brk)
  }

  page.byteWidth = byteWidth
  page.tagMask = tagMask
  page.newlineCount = newlineCount
  page.unmatchedOpenCount = brk.unmatchedOpen
  page.bracketNet = brk.depth
  page.bracketMinPrefix = brk.minPrefix
}

/** Express a touched page's tokens in the current document coordinates. */
function materializePageOffsets(page: OsuTokenPage, start: number): void {
  const d = start - page.byteOrigin
  if (d === 0) return
  const raw = page.raw
  const paired = page.paired
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i]
    r.start += d
    r.end += d
    const p = paired[i]
    if (p !== r) {
      p.start += d
      p.end += d
    }
  }
  page.byteOrigin = start
}

/** 4 KB SIMD-backed common prefix/suffix diff on strings (used only when no exact `TextChange` was supplied). */
function findStringChangedSpan(oldSource: string, newSource: string): [number, number] {
  const oldLen = oldSource.length
  const newLen = newSource.length
  const minLen = Math.min(oldLen, newLen)
  const CHUNK = 4096

  let start = 0
  while (start + CHUNK <= minLen && oldSource.slice(start, start + CHUNK) === newSource.slice(start, start + CHUNK)) {
    start += CHUNK
  }
  while (start < minLen && oldSource.charCodeAt(start) === newSource.charCodeAt(start)) start++

  let suffix = 0
  const maxSuffix = minLen - start
  while (
    suffix + CHUNK <= maxSuffix &&
    oldSource.slice(oldLen - suffix - CHUNK, oldLen - suffix) === newSource.slice(newLen - suffix - CHUNK, newLen - suffix)
  ) {
    suffix += CHUNK
  }
  while (
    suffix < maxSuffix &&
    oldSource.charCodeAt(oldLen - 1 - suffix) === newSource.charCodeAt(newLen - 1 - suffix)
  ) {
    suffix++
  }

  return [start, oldLen - suffix]
}

export class OsuTokenStore {
  private readonly pages: OsuPageIndex
  imagemapRanges: number[]
  imgRanges: number[]
  hasTitleTags: boolean
  hasCode: boolean

  private constructor(
    pages: OsuTokenPage[],
    imagemapRanges: number[],
    imgRanges: number[],
    hasTitleTags: boolean,
    hasCode: boolean,
  ) {
    this.pages = new OsuPageIndex(pages)
    this.imagemapRanges = imagemapRanges
    this.imgRanges = imgRanges
    this.hasTitleTags = hasTitleTags
    this.hasCode = hasCode
  }

  get totalTokens(): number {
    return this.pages.tokens
  }

  get totalBytes(): number {
    return this.pages.width
  }

  /**
   * Build a paged `OsuTokenStore` from a completed full `scanBBCode` + `applyOsuPairing`.
   * Single linear pass over the tokens — zero extra regexes or re-pairing.
   */
  static fromFullPairing(
    rawTokens: readonly BBCodeToken[],
    pairedTokens: readonly BBCodeToken[],
    state: OsuPairingState,
    hasCode: boolean,
  ): OsuTokenStore {
    const n = rawTokens.length
    const pages: OsuTokenPage[] = []

    const { forced, collapsed, caseOk, tagCodes, imagemapRanges } = state
    const imLen = imagemapRanges.length
    let imCur = 0
    // Bitmask of lazy tag families currently inside a sealed pair (`open` seen, `close` pending).
    let runningOpenMask = 0
    let s = 0

    while (s < n) {
      // Target ~PAGE_TARGET tokens, extending up to +256 tokens to land on a
      // clean boundary where `runningOpenMask === 0` (between closed tags/blocks)
      // so adjacent pages do not straddle open lazy pairs.
      const minEnd = s + PAGE_TARGET < n ? s + PAGE_TARGET : n
      const maxEnd = s + PAGE_TARGET + 256 < n ? s + PAGE_TARGET + 256 : n
      const pRaw: BBCodeToken[] = []
      const pPaired: BBCodeToken[] = []
      const pForcedBuf: number[] = []
      const pCollapsedBuf: number[] = []
      const pCaseOkBuf: number[] = []
      const pTagCodesBuf: number[] = []

      let byteWidth = 0
      let tagMask = 0
      let newlineCount = 0
      let danglingOpenerMask = 0
      const brk = { depth: 0, minPrefix: 0, unmatchedOpen: 0 }

      let gi = s
      while (gi < n) {
        const r = rawTokens[gi]
        const pr = pairedTokens[gi]
        const f = forced[gi]
        const col = collapsed[gi]
        const co = caseOk[gi]
        const tc = tagCodes[gi]

        pRaw.push(r)
        pPaired.push(pr)
        pForcedBuf.push(f)
        pCollapsedBuf.push(col)
        pCaseOkBuf.push(co)
        pTagCodesBuf.push(tc)

        byteWidth += r.end - r.start
        if (tc === TAG_CODE_NEWLINE) {
          if (!col) newlineCount++
        } else if (tc >= 2) {
          const bit = 1 << ((tc >>> 1) - 1)
          tagMask |= bit
          const lazyRole = LAZY_TAG_BITS[tc]
          if (lazyRole !== 0) {
            while (imCur < imLen && imagemapRanges[imCur + 1] <= gi) imCur += 2
            const insideIm = imCur < imLen && gi > imagemapRanges[imCur] && gi < imagemapRanges[imCur + 1]
            if (!insideIm) {
              if (lazyRole === 1) {
                if (f === 0) {
                  runningOpenMask |= bit
                } else if (co === 1 && (runningOpenMask & bit) === 0) {
                  danglingOpenerMask |= bit
                }
              } else if (f === 0) {
                runningOpenMask &= ~bit
              }
            }
          }
        }
        scanTokenBracketSummary(r, brk)
        gi++

        if (gi >= minEnd && (runningOpenMask === 0 || gi >= maxEnd)) {
          break
        }
      }

      pages.push({
        raw: pRaw,
        paired: pPaired,
        forced: Uint8Array.from(pForcedBuf),
        collapsed: Uint8Array.from(pCollapsedBuf),
        caseOk: Uint8Array.from(pCaseOkBuf),
        tagCodes: Uint8Array.from(pTagCodesBuf),
        byteWidth,
        byteOrigin: pRaw[0].start,
        tagMask,
        newlineCount,
        unmatchedOpenCount: brk.unmatchedOpen,
        bracketNet: brk.depth,
        bracketMinPrefix: brk.minPrefix,
        crossesOutMask: runningOpenMask,
        danglingOpenerMask,
      })
      s = gi
    }

    return new OsuTokenStore(
      pages,
      state.imagemapRanges.slice(),
      state.imgRanges.slice(),
      state.hasTitleTags,
      hasCode,
    )
  }

  // ─── O(log pages) Lookup & Read Primitives ──────────────────────────────────

  /** Find page index containing global token index `tokIdx` (`0 <= tokIdx < totalTokens`). */
  private findPageForTok(tokIdx: number): number {
    return this.pages.find(tokIdx, 'tokens')
  }

  private findPageForByte(byteOffset: number): number {
    return this.pages.find(byteOffset, 'width')
  }

  private pageDelta(index: number, page: OsuTokenPage): number {
    return this.pages.offset(index, 'width') - page.byteOrigin
  }

  /** Effective document byte start of global token `tokIdx` (or `totalBytes` if `tokIdx >= totalTokens`). */
  tokenStartAt(tokIdx: number): number {
    if (tokIdx >= this.totalTokens) return this.totalBytes
    const p = this.findPageForTok(tokIdx)
    const page = this.pages.at(p)
    return page.raw[tokIdx - this.pages.offset(p, 'tokens')].start + this.pageDelta(p, page)
  }

  /** Effective document byte end of global token `tokIdx`. */
  tokenEndAt(tokIdx: number): number {
    const p = this.findPageForTok(tokIdx)
    const page = this.pages.at(p)
    return page.raw[tokIdx - this.pages.offset(p, 'tokens')].end + this.pageDelta(p, page)
  }

  /** Binary-search first global token whose effective `end > byteOffset` (or `totalTokens`). */
  findFirstTokenAfterByte(byteOffset: number): number {
    const nPages = this.pages.length
    if (nPages === 0 || byteOffset >= this.totalBytes) return this.totalTokens
    const p = this.findPageForByte(byteOffset)
    const page = this.pages.at(p)
    const raw = page.raw
    const delta = this.pageDelta(p, page)
    let lo = 0
    let hi = raw.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (raw[mid].end + delta <= byteOffset) lo = mid + 1
      else hi = mid
    }
    return this.pages.offset(p, 'tokens') + lo
  }

  /** Binary-search first global token whose effective `start >= byteOffset` (or `totalTokens`). */
  findTokenAtByteStart(byteOffset: number): number {
    const nPages = this.pages.length
    if (nPages === 0 || byteOffset >= this.totalBytes) return this.totalTokens
    if (byteOffset <= 0) return 0
    const p = this.findPageForByte(byteOffset)
    const page = this.pages.at(p)
    const raw = page.raw
    const delta = this.pageDelta(p, page)
    let lo = 0
    let hi = raw.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (raw[mid].start + delta < byteOffset) lo = mid + 1
      else hi = mid
    }
    return this.pages.offset(p, 'tokens') + lo
  }

  /** Materialize ONLY `[fromTok, toTok)` of paired tokens with exact absolute byte offsets. */
  pairedTokenCursor(from: number, to: number): BBCodeTokenCursor {
    if (from >= to) return { next: () => null }
    let remaining = to - from
    let pageIndex = this.findPageForTok(from)
    let page = this.pages.at(pageIndex)
    let local = from - this.pages.offset(pageIndex, 'tokens')
    let delta = this.pageDelta(pageIndex, page)
    return {
      next: () => {
        if (remaining <= 0) return null
        if (local === page.paired.length) {
          page = this.pages.at(++pageIndex)
          delta = this.pageDelta(pageIndex, page)
          local = 0
        }
        remaining--
        const token = page.paired[local++]
        return delta === 0 ? token : { ...token, start: token.start + delta, end: token.end + delta }
      }
    }
  }

  /** Iterate paired tokens in `[fromTok, toTok)` with zero allocation; stops early if `fn` returns `false`. */
  everyPairedTokenInRange(fromTok: number, toTok: number, fn: (tok: BBCodeToken) => boolean): boolean {
    if (fromTok >= toTok) return true
    let p = this.findPageForTok(fromTok)
    let local = fromTok - this.pages.offset(p, 'tokens')
    let remaining = toTok - fromTok
    while (remaining > 0) {
      const paired = this.pages.at(p).paired
      const pLen = paired.length
      while (local < pLen && remaining > 0) {
        if (!fn(paired[local++])) return false
        remaining--
      }
      p++
      local = 0
    }
    return true
  }

  // ─── Local Prose & Inline-Enter Sync ─────────────────────────────────────────

  /**
   * Synchronize a prose or inline-Enter fast-path edit into the single affected
   * `OsuTokenPage` in ~5 µs so the next structural edit stays 100% incremental.
   * Returns `false` if the edit does not align to a single plain `text` token.
   */
  syncProseEdit(
    start: number,
    oldEnd: number,
    inserted: string,
    isSingleNewlineInsert: boolean,
  ): boolean {
    const nPages = this.pages.length
    if (nPages === 0) return false
    if (inserted.indexOf('[') !== -1 || inserted.indexOf(']') !== -1) return false

    const probe = start > 0 && start === oldEnd && start >= this.totalBytes ? this.totalBytes - 1 : start
    const p = this.findPageForByte(probe)
    const page = this.pages.at(p)
    const raw = page.raw
    const d = this.pageDelta(p, page)

    // Binary search token inside page `p` covering `probe`.
    let lo = 0
    let hi = raw.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (raw[mid].end + d <= probe) lo = mid + 1
      else hi = mid
    }
    if (lo >= raw.length) return false

    // Pure insertion right at a token boundary: prefer the plain text token on either side.
    let j = lo
    let t = raw[j]
    let tStart = t.start + d
    let tEnd = t.end + d
    if (start === oldEnd && start === tEnd && t.kind !== 'text' && j + 1 < raw.length) {
      const nextT = raw[j + 1]
      if (nextT.kind === 'text' && nextT.start + d === start) {
        j++
        t = nextT
        tStart = nextT.start + d
        tEnd = nextT.end + d
      }
    } else if (start === oldEnd && start === tStart && t.kind !== 'text' && j > 0) {
      const prevT = raw[j - 1]
      if (prevT.kind === 'text' && prevT.end + d === start) {
        j--
        t = prevT
        tStart = prevT.start + d
        tEnd = prevT.end + d
      }
    }

    if (t.kind !== 'text' || page.paired[j] !== t) return false
    if (start < tStart || oldEnd > tEnd) return false
    if (t.value.indexOf('[') !== -1 || t.value.indexOf(']') !== -1) return false

    const relStart = start - tStart
    const relEnd = oldEnd - tStart
    const deltaByte = inserted.length - (oldEnd - start)

    if (!isSingleNewlineInsert) {
      const newVal = t.value.slice(0, relStart) + inserted + t.value.slice(relEnd)
      if (newVal.length === 0) return false
      const updated: BBCodeToken = {
        kind: 'text',
        value: newVal,
        start: t.start,
        end: t.end + deltaByte,
      }
      raw[j] = updated
      page.paired[j] = updated
      if (deltaByte !== 0) {
        const paired = page.paired
        for (let k = j + 1; k < raw.length; k++) {
          const r = raw[k]
          r.start += deltaByte
          r.end += deltaByte
          const pr = paired[k]
          if (pr !== r) {
            pr.start += deltaByte
            pr.end += deltaByte
          }
        }
        page.byteWidth += deltaByte
        this.pages.refresh(p)
      }
      return true
    }

    // Single newline insert strictly inside `t`: split into [text, newline, text].
    if (relStart <= 0 || relEnd >= t.value.length) return false
    const beforeVal = t.value.slice(0, relStart)
    const afterVal = t.value.slice(relEnd)
    const localMid = t.start + relStart
    const beforeTok: BBCodeToken = { kind: 'text', value: beforeVal, start: t.start, end: localMid }
    const nlTok: BBCodeToken = { kind: 'newline', value: inserted, start: localMid, end: localMid + inserted.length }
    const afterTok: BBCodeToken = { kind: 'text', value: afterVal, start: localMid + inserted.length, end: t.end + deltaByte }

    const oldLen = raw.length
    const newLen = oldLen + 2
    const nextRaw = new Array<BBCodeToken>(newLen)
    const nextPaired = new Array<BBCodeToken>(newLen)
    const nextForced = new Uint8Array(newLen)
    const nextCollapsed = new Uint8Array(newLen)
    const nextCaseOk = new Uint8Array(newLen)
    const nextTagCodes = new Uint8Array(newLen)

    for (let k = 0; k < j; k++) {
      nextRaw[k] = raw[k]
      nextPaired[k] = page.paired[k]
    }
    if (j > 0) {
      nextForced.set(page.forced.subarray(0, j), 0)
      nextCollapsed.set(page.collapsed.subarray(0, j), 0)
      nextCaseOk.set(page.caseOk.subarray(0, j), 0)
      nextTagCodes.set(page.tagCodes.subarray(0, j), 0)
    }

    nextRaw[j] = beforeTok
    nextPaired[j] = beforeTok
    nextRaw[j + 1] = nlTok
    nextPaired[j + 1] = nlTok
    nextTagCodes[j + 1] = TAG_CODE_NEWLINE
    nextRaw[j + 2] = afterTok
    nextPaired[j + 2] = afterTok

    const suffixStart = j + 1
    for (let k = suffixStart; k < oldLen; k++) {
      const r = raw[k]
      const pr = page.paired[k]
      r.start += deltaByte
      r.end += deltaByte
      if (pr !== r) {
        pr.start += deltaByte
        pr.end += deltaByte
      }
      nextRaw[k + 2] = r
      nextPaired[k + 2] = pr
    }
    if (suffixStart < oldLen) {
      nextForced.set(page.forced.subarray(suffixStart), j + 3)
      nextCollapsed.set(page.collapsed.subarray(suffixStart), j + 3)
      nextCaseOk.set(page.caseOk.subarray(suffixStart), j + 3)
      nextTagCodes.set(page.tagCodes.subarray(suffixStart), j + 3)
    }

    page.raw = nextRaw
    page.paired = nextPaired
    page.forced = nextForced
    page.collapsed = nextCollapsed
    page.caseOk = nextCaseOk
    page.tagCodes = nextTagCodes
    page.byteWidth += deltaByte
    page.newlineCount++

    const globalSplitAfter = this.pages.offset(p, 'tokens') + j + 1
    this.pages.refresh(p)

    shiftIndexPairs(this.imagemapRanges, globalSplitAfter, 2)
    shiftIndexPairs(this.imgRanges, globalSplitAfter, 2)

    if (page.raw.length > PAGE_MAX) {
      this.splitOversizedPage(p)
    }
    return true
  }

  // ─── Bracket & Page Helpers ─────────────────────────────────────────────────

  /** True if any token strictly before global `tokLimit` is a text token containing `'['`. */
  private hasUnmatchedOpenBefore(tokLimit: number): boolean {
    if (tokLimit <= 0 || this.pages.length === 0) return false
    const pLim = tokLimit >= this.totalTokens ? this.pages.length : this.findPageForTok(tokLimit)
    if (this.pages.hasUnmatchedOpenBefore(pLim)) return true
    if (pLim < this.pages.length) {
      const localLim = tokLimit - this.pages.offset(pLim, 'tokens')
      const raw = this.pages.at(pLim).raw
      for (let i = 0; i < localLim; i++) {
        const t = raw[i]
        if (t.kind === 'text' && t.value.indexOf('[') !== -1) return true
      }
    }
    return false
  }

  /** Minimum prefix bracket depth over all tokens strictly at/after global `tokFrom`. */
  private suffixBracketMinPrefix(tokFrom: number): number {
    const total = this.totalTokens
    if (tokFrom >= total || this.pages.length === 0) return 0
    const pStart = this.findPageForTok(tokFrom)
    const localFrom = tokFrom - this.pages.offset(pStart, 'tokens')
    const brk = { depth: 0, minPrefix: 0, unmatchedOpen: 0 }
    const startRaw = this.pages.at(pStart).raw
    for (let i = localFrom; i < startRaw.length; i++) {
      scanTokenBracketSummary(startRaw[i], brk)
    }
    return Math.min(brk.minPrefix, this.pages.suffixBracketMin(pStart + 1, brk.depth))
  }

  /** Split a single oversized page (> PAGE_MAX) into 2 balanced pages while preserving all masks. */
  private splitOversizedPage(pIdx: number): void {
    const page = this.pages.at(pIdx)
    const len = page.raw.length
    if (len <= PAGE_MAX) return
    const half = len >>> 1
    const baseTok = this.pages.offset(pIdx, 'tokens')
    const entryCross = pIdx > 0 ? this.pages.at(pIdx - 1).crossesOutMask : 0

    const left: OsuTokenPage = {
      raw: page.raw.slice(0, half),
      paired: page.paired.slice(0, half),
      forced: page.forced.slice(0, half),
      collapsed: page.collapsed.slice(0, half),
      caseOk: page.caseOk.slice(0, half),
      tagCodes: page.tagCodes.slice(0, half),
      byteWidth: 0,
      byteOrigin: page.raw[0].start,
      tagMask: 0,
      newlineCount: 0,
      unmatchedOpenCount: 0,
      bracketNet: 0,
      bracketMinPrefix: 0,
      crossesOutMask: 0,
      danglingOpenerMask: 0,
    }
    const right: OsuTokenPage = {
      raw: page.raw.slice(half),
      paired: page.paired.slice(half),
      forced: page.forced.slice(half),
      collapsed: page.collapsed.slice(half),
      caseOk: page.caseOk.slice(half),
      tagCodes: page.tagCodes.slice(half),
      byteWidth: 0,
      byteOrigin: page.raw[half].start,
      tagMask: 0,
      newlineCount: 0,
      unmatchedOpenCount: 0,
      bracketNet: 0,
      bracketMinPrefix: 0,
      crossesOutMask: 0,
      danglingOpenerMask: 0,
    }
    recomputePageStructuralSummary(left)
    recomputePageStructuralSummary(right)
    this.recomputeLazyMasksForPage(left, baseTok, entryCross)
    this.recomputeLazyMasksForPage(right, baseTok + half, left.crossesOutMask)

    this.pages.splice(pIdx, 1, left, right)
  }

  /** Recompute `crossesOutMask` and `danglingOpenerMask` for one page given incoming `runningOpenMask`. */
  private recomputeLazyMasksForPage(page: OsuTokenPage, pageBaseTok: number, entryOpenMask: number): void {
    const tagCodes = page.tagCodes
    const forced = page.forced
    const caseOk = page.caseOk
    const im = this.imagemapRanges
    const imLen = im.length
    let imCur = 0
    while (imCur < imLen && im[imCur + 1] <= pageBaseTok) imCur += 2

    let openMask = entryOpenMask
    let dangling = 0
    for (let i = 0; i < tagCodes.length; i++) {
      const tc = tagCodes[i]
      if (tc < 2) continue
      const lazyRole = LAZY_TAG_BITS[tc]
      if (lazyRole === 0) continue
      const gi = pageBaseTok + i
      while (imCur < imLen && im[imCur + 1] <= gi) imCur += 2
      if (imCur < imLen && gi > im[imCur] && gi < im[imCur + 1]) continue
      const bit = 1 << ((tc >>> 1) - 1)
      if (lazyRole === 1) {
        if (forced[i] === 0) openMask |= bit
        else if (caseOk[i] === 1 && (openMask & bit) === 0) dangling |= bit
      } else if (forced[i] === 0) {
        openMask &= ~bit
      }
    }
    page.crossesOutMask = openMask
    page.danglingOpenerMask = dangling
  }

  // ─── Paged Incremental Lex + Local/Paged Osu Pairing ────────────────────────

  /**
   * Perform line-window incremental lexing + single-page splicing + local-page
   * (or page-masked) osu! pairing directly against `SourceReader`, with ZERO
   * 10 MB string materialization and ZERO full-document token array copying.
   *
   * Returns `null` (without mutating the store!) if the edit requires a full
   * rescan or full global pairing.
   */
  trySpliceAndPair(
    oldReader: SourceReader,
    nextReader: SourceReader,
    exactChange?: TextChange,
    rememberLexWindow?: (window: OsuLexWindow) => void,
  ): OsuPagedSpliceResult | null {
    if (this.hasCode || this.pages.length === 0 || this.totalTokens === 0) return null

    let editStart: number
    let editOldEnd: number
    if (exactChange !== undefined) {
      editStart = exactChange.start
      editOldEnd = exactChange.end
    } else {
      ;[editStart, editOldEnd] = findStringChangedSpan(oldReader.toString(), nextReader.toString())
    }
    const deltaByte = nextReader.length - oldReader.length
    const totalTok = this.totalTokens

    // 1. Expand [editStart, editOldEnd] to top-level newline boundaries.
    let tokStart = this.findFirstTokenAfterByte(editStart)
    if (tokStart > 0 && this.tokenEndAt(tokStart - 1) === editStart) {
      if (this.rawAt(tokStart - 1).kind !== 'newline') tokStart--
    }
    while (tokStart > 0 && this.rawAt(tokStart - 1).kind !== 'newline') tokStart--
    if (tokStart > 0) {
      const prevTok = this.rawAt(tokStart - 1)
      if (prevTok.kind === 'newline' && prevTok.value === '\r') {
        tokStart--
        while (tokStart > 0 && this.rawAt(tokStart - 1).kind !== 'newline') tokStart--
      }
    }

    let tokEnd = this.findTokenAtByteStart(editOldEnd)
    while (tokEnd < totalTok && this.rawAt(tokEnd).kind !== 'newline') tokEnd++

    const winStart = tokStart < totalTok ? this.tokenStartAt(tokStart) : oldReader.length
    const winOldEnd = tokEnd < totalTok ? this.tokenStartAt(tokEnd) : oldReader.length
    const winNewEnd = winOldEnd + deltaByte
    if (winNewEnd < winStart) return null

    if (winNewEnd - winStart > (nextReader.length >>> 1) && nextReader.length > 4096) return null

    const oldWin = oldReader.slice(winStart, winOldEnd)
    const newWin = nextReader.slice(winStart, winNewEnd)
    if (CODE_WORD_RE.test(newWin)) return null
    if (hasUnclosedFlatAttr(newWin)) return null
    // A literal opener can also toggle the full pairing pass's title scan.
    // Exact bracket-safety check: accepts balanced edits unconditionally AND
    // unbalanced mid-tag typing (`[`, `[b`, `[color=#ff`, `[/b`, `[b]`) whenever
    // no prior unmatched `[` exists and no suffix `]` can be captured.
    const balanced = hasBalancedBrackets(oldWin) && hasBalancedBrackets(newWin)
    if (!balanced) {
      if (this.hasUnmatchedOpenBefore(tokStart)) return null
      if (
        !(hasOnlyInertUnmatchedOpens(oldWin) && hasOnlyInertUnmatchedOpens(newWin)) &&
        this.suffixBracketMinPrefix(tokEnd) < 0
      ) {
        return null
      }
    }

    // 2. Lex ONLY the edited line window and narrow unchanged prefix/suffix tokens on the line.
    const midTokens = scanBBCode(newWin, { pairing: 'osu' })
    let midHasCode = false
    for (let i = 0; i < midTokens.length; i++) {
      const t = midTokens[i]
      t.start += winStart
      t.end += winStart
      if ((t.kind === 'open' || t.kind === 'close') && t.tag === 'code') midHasCode = true
    }
    if (rememberLexWindow && balanced && !midHasCode && !hasUnclosedFlatAttr(oldWin) &&
      !this.hasUnmatchedOpenBefore(tokStart) &&
      !(nextReader.charCodeAt(winNewEnd - 1) === 13 && nextReader.charCodeAt(winNewEnd) === 10)) {
      rememberLexWindow({ from: tokStart, to: tokEnd, tokens: midTokens, delta: deltaByte })
    }
    if (BOX_ATTRIBUTE_RE.test(oldWin) !== BOX_ATTRIBUTE_RE.test(newWin)) return null

    const oldSliceLen = tokEnd - tokStart
    const midLen = midTokens.length
    const minSlice = Math.min(oldSliceLen, midLen)
    const editNewEnd = editOldEnd + deltaByte
    // Lexing normalizes tag spelling. The parser also reads exact delimiters
    // from the source, so only trim tokens outside the actual text edit.
    let lineHead = 0
    while (lineHead < minSlice && midTokens[lineHead].end <= editStart &&
      this.tokenEndAt(tokStart + lineHead) <= editStart &&
      sameTokenRelative(this.rawAt(tokStart + lineHead), midTokens[lineHead])) {
      lineHead++
    }
    let lineTail = 0
    const maxLineTail = minSlice - lineHead
    while (
      lineTail < maxLineTail &&
      midTokens[midLen - 1 - lineTail].start >= editNewEnd &&
      this.tokenStartAt(tokEnd - 1 - lineTail) >= editOldEnd &&
      sameTokenRelative(this.rawAt(tokEnd - 1 - lineTail), midTokens[midLen - 1 - lineTail])
    ) {
      lineTail++
    }

    const dirtyTags = new Set<string>()
    let newlineChanged = false
    for (let i = tokStart + lineHead; i < tokEnd - lineTail; i++) {
      const t = this.rawAt(i)
      if (t.kind === 'open' || t.kind === 'close') dirtyTags.add(t.tag)
      else if (t.kind === 'newline') newlineChanged = true
    }
    for (let i = lineHead; i < midLen - lineTail; i++) {
      const t = midTokens[i]
      if (t.kind === 'open' || t.kind === 'close') dirtyTags.add(t.tag)
      else if (t.kind === 'newline') newlineChanged = true
    }
    for (let i = tokStart; i < tokStart + lineHead; i++) {
      const t = this.rawAt(i)
      if ((t.kind === 'open' || t.kind === 'close') && BODY_SENSITIVE_LINE_TAGS.has(t.tag)) dirtyTags.add(t.tag)
    }
    for (let i = tokEnd - lineTail; i < tokEnd; i++) {
      const t = this.rawAt(i)
      if ((t.kind === 'open' || t.kind === 'close') && BODY_SENSITIVE_LINE_TAGS.has(t.tag)) dirtyTags.add(t.tag)
    }

    const effTokStart = tokStart + lineHead
    const effTokEnd = tokEnd - lineTail
    const effMidStart = lineHead
    const effMidLen = midLen - lineHead - lineTail
    const changedOpener = effTokEnd === effTokStart + 1 && effMidLen === 1
      ? this.independentOpenerEdit(effTokStart, midTokens[effMidStart], oldReader, nextReader)
      : undefined

    // 3. Validate incremental osu! pairing admissibility BEFORE mutating any page.
    const independentList = !this.pages.hasTagMask(BOX_TAG_MASK) && !dirtyTags.has('box') && !dirtyTags.has('spoilerbox')
    for (const tag of dirtyTags) {
      if (tag === changedOpener) continue
      if (this.hasTitleTags && TITLE_UNIT_TAG_SET.has(tag)) return null
      if (INCREMENTAL_UNSAFE_TAGS.has(tag) && tag !== 'quote' && !((tag === 'list' || tag === '*') && independentList)) return null
    }
    const im = this.imagemapRanges
    for (let k = 0; k < im.length; k += 2) {
      if (im[k] <= effTokEnd && im[k + 1] >= effTokStart) return null
    }

    // Determine exact tag families to re-seal.
    const tagsToRun: string[] = []
    let needImg = dirtyTags.has('img')
    for (const tag of dirtyTags) {
      if (tag === 'img' || tag === changedOpener) continue
      const fam = OSU_FAMILY[tag]
      if (!fam || fam.kind === 'neverSeal') continue
      tagsToRun.push(tag)
    }
    if (newlineChanged) {
      for (let i = 0; i < NON_DOTALL_LAZY_TAGS.length; i++) {
        const t = NON_DOTALL_LAZY_TAGS[i]
        if (!dirtyTags.has(t)) tagsToRun.push(t)
      }
    }
    if (!needImg) {
      const imgs = this.imgRanges
      for (let k = 0; k < imgs.length; k += 2) {
        if (imgs[k] <= effTokEnd && imgs[k + 1] >= effTokStart) { needImg = true; break }
      }
    }

    // 4. Splice ONLY the 1-2 pages overlapping [effTokStart, effTokEnd).
    const deltaTok = effMidLen - (effTokEnd - effTokStart)
    const pStart = effTokStart >= totalTok ? this.pages.length - 1 : this.findPageForTok(effTokStart)
    const pEndOld =
      effTokEnd <= effTokStart
        ? pStart
        : effTokEnd >= totalTok
          ? this.pages.length - 1
          : this.findPageForTok(effTokEnd - 1)
    const oldEndCrossesOutMask = this.pages.at(pEndOld).crossesOutMask

    const pEndNew = this.splicePages(
      pStart,
      pEndOld,
      effTokStart,
      effTokEnd,
      midTokens,
      effMidStart,
      effMidLen,
      deltaByte,
      deltaTok,
      nextReader,
    )

    if (this.pages.length === 0) {
      this.hasCode = midHasCode
      return { minChangedTok: 0, maxChangedTok: 0, hasCode: midHasCode }
    }

    let minChangedTok = effTokStart
    let maxChangedTok = effTokStart + effMidLen

    // 5. Re-seal ONLY `tagsToRun` — Local-Page O(1) path first, Page-Masked fallback if needed.
    for (let k = 0; k < tagsToRun.length; k++) {
      const tag = tagsToRun[k]
      const family = OSU_FAMILY[tag]
      if (!family) continue
      if (family.kind === 'countLimited') {
        const result = this.sealCountLimitedPages(tag, family.openerValid, nextReader)
        minChangedTok = Math.min(minChangedTok, result.minChanged)
        maxChangedTok = Math.max(maxChangedTok, result.maxChanged)
        continue
      }
      if (family.kind !== 'lazy') continue

      const openCode = TAG_TO_OPEN_CODE[tag]
      const closeCode = openCode | 1
      const tagBit = 1 << ((openCode >>> 1) - 1)

      // Allow widening the local sealing span by up to 2 pages on either side if
      // a tag pair happened to straddle a page boundary.
      let locStart = pStart
      let locEnd = pEndNew
      let entryClean = locStart === 0 || (this.pages.at(locStart - 1).crossesOutMask & tagBit) === 0
      let widenLeft = 0
      while (!entryClean && locStart > 0 && widenLeft < 2) {
        locStart--
        widenLeft++
        entryClean = locStart === 0 || (this.pages.at(locStart - 1).crossesOutMask & tagBit) === 0
      }
      let exitClean = (oldEndCrossesOutMask & tagBit) === 0
      let widenRight = 0
      while (!exitClean && locEnd + 1 < this.pages.length && widenRight < 2) {
        locEnd++
        widenRight++
        exitClean = (this.pages.at(locEnd).crossesOutMask & tagBit) === 0
      }
      if (entryClean && exitClean && !this.pages.hasDanglingOpenerBefore(locStart, tagBit)) {
        let anyInSpan = false
        for (let p = locStart; p <= locEnd; p++) {
          if ((this.pages.at(p).tagMask & tagBit) !== 0) {
            anyInSpan = true
            break
          }
        }
        if (!anyInSpan) {
          for (let p = locStart; p <= locEnd; p++) {
            const page = this.pages.at(p)
            page.crossesOutMask &= ~tagBit
            if ((page.danglingOpenerMask & tagBit) !== 0) {
              page.danglingOpenerMask &= ~tagBit
              this.pages.refresh(p)
            }
          }
          continue
        }
        const localRes = this.trySealLazyLocalPages(
          tag,
          family,
          openCode,
          closeCode,
          tagBit,
          locStart,
          locEnd,
          nextReader,
        )
        if (localRes !== null) {
          if (localRes.minChanged < minChangedTok) minChangedTok = localRes.minChanged
          if (localRes.maxChanged > maxChangedTok) maxChangedTok = localRes.maxChanged
          continue
        }
      }

      // Global page-masked fallback for this tag family (skips pages with `(tagMask & tagBit) === 0`).
      const globalRes = this.sealLazyAllPages(tag, family, openCode, closeCode, tagBit, nextReader)
      if (globalRes.minChanged < minChangedTok) minChangedTok = globalRes.minChanged
      if (globalRes.maxChanged > maxChangedTok) maxChangedTok = globalRes.maxChanged
    }

    if (needImg) {
      const imgRes = this.sealImgAllPages(nextReader)
      if (imgRes.minChanged < minChangedTok) minChangedTok = imgRes.minChanged
      if (imgRes.maxChanged > maxChangedTok) maxChangedTok = imgRes.maxChanged
    }

    this.hasCode = midHasCode
    const list = changedOpener === 'list' ? midTokens[effMidStart] : undefined
    return { minChangedTok, maxChangedTok, hasCode: midHasCode, listOrder: list?.kind === 'open'
      ? { headStart: list.start, ordered: list.attrs !== '' } : undefined }
  }

  /** Quote and box-free list budgets depend only on the rank of their own tokens. */
  private sealCountLimitedPages(tag: string, openerValid: (attrs: string) => boolean, source: SourceReader) {
    const open = TAG_TO_OPEN_CODE[tag]
    const close = open | 1
    const mask = 1 << ((open >>> 1) - 1)
    const imageRanges = this.imagemapRanges
    const candidates: { page: OsuTokenPage; slot: number; index: number; delta: number; rank: number }[] = []
    let openers = 0
    let closers = 0
    let image = 0
    this.pages.forEachTagged(mask, (page, tokens, bytes) => {
      const delta = bytes - page.byteOrigin
      for (let slot = 0; slot < page.tagCodes.length; slot++) {
        const code = page.tagCodes[slot]
        if (code !== open && code !== close) continue
        const index = tokens + slot
        while (image < imageRanges.length && imageRanges[image + 1] <= index) image += 2
        if (image < imageRanges.length && imageRanges[image] < index) continue
        const token = page.raw[slot]
        let rank = Infinity
        if (page.caseOk[slot]) {
          if (token.kind === 'open' && openerValid(token.attrs)) rank = openers++
          else if (token.kind === 'close') rank = closers++
        }
        candidates.push({ page, slot, index, delta, rank })
      }
    })
    const limit = Math.min(openers, closers)
    let minChanged = Infinity
    let maxChanged = 0
    for (const { page, slot, index, delta, rank } of candidates) {
      const forced = rank >= limit ? 1 : 0
      if (page.forced[slot] === forced) continue
      page.forced[slot] = forced
      const raw = page.raw[slot]
      page.paired[slot] = forced ? {
        kind: 'text', value: source.slice(raw.start + delta, raw.end + delta), start: raw.start, end: raw.end,
      } : raw
      minChanged = Math.min(minChanged, index)
      maxChanged = Math.max(maxChanged, index + 1)
    }
    return { minChanged, maxChanged }
  }

  /** Materialize the globally paired pass's raw input without scanning unchanged text. */
  rawTokensWithEdit(edit: OsuLexWindow): BBCodeToken[] {
    const tokens = new Array<BBCodeToken>(this.totalTokens - (edit.to - edit.from) + edit.tokens.length)
    let write = 0
    const copy = (from: number, to: number, shift: number) => {
      if (to <= from) return
      let pageIndex = this.findPageForTok(from)
      let slot = from - this.pages.offset(pageIndex, 'tokens')
      while (from < to) {
        const page = this.pages.at(pageIndex)
        const delta = this.pageDelta(pageIndex, page) + shift
        const limit = Math.min(page.raw.length, slot + to - from)
        while (slot < limit) {
          const tok = page.raw[slot++]
          tokens[write++] = delta === 0 ? tok : { ...tok, start: tok.start + delta, end: tok.end + delta }
          from++
        }
        pageIndex++
        slot = 0
      }
    }
    copy(0, edit.from, 0)
    for (const token of edit.tokens) tokens[write++] = token
    copy(edit.to, this.totalTokens, edit.delta)
    return tokens
  }

  /** These changes preserve every opener/closer decision, including the
   * count-limited budget. The existing opener must already be sealed. */
  private independentOpenerEdit(index: number, next: BBCodeToken, oldSource: SourceReader, newSource: SourceReader): string | undefined {
    const old = this.rawAt(index)
    if (old.kind !== 'open' || next.kind !== 'open' || old.tag !== next.tag) return
    if (next.tag === 'box') {
      if (!/^=[^\[\]\r\n]*$/.test(old.attrs) || !/^=[^\[\]\r\n]*$/.test(next.attrs)) return
    } else if (next.tag === 'list') {
      if (!/^(?:=[1a])?$/.test(old.attrs) || !/^(?:=[1a])?$/.test(next.attrs)) return
    } else return
    const start = this.tokenStartAt(index)
    if (next.start !== start || oldSource.slice(start, this.tokenEndAt(index)) !== `[${old.tag}${old.attrs}]` ||
      newSource.slice(next.start, next.end) !== `[${next.tag}${next.attrs}]`) return
    const page = this.findPageForTok(index)
    if (this.pages.at(page).paired[index - this.pages.offset(page, 'tokens')].kind === 'open') return next.tag
  }

  private rawAt(globalIdx: number): BBCodeToken {
    const p = this.findPageForTok(globalIdx)
    return this.pages.at(p).raw[globalIdx - this.pages.offset(p, 'tokens')]
  }

  /**
   * Merge `pages[pStart..pEndOld]`, splice `[effTokStart, effTokEnd)` -> `midTokens`,
   * split back into `PAGE_TARGET`-sized pages if oversized, and update the index.
   */
  private splicePages(
    pStart: number,
    pEndOld: number,
    effTokStart: number,
    effTokEnd: number,
    midTokens: readonly BBCodeToken[],
    effMidStart: number,
    effMidLen: number,
    deltaByte: number,
    deltaTok: number,
    source: SourceReader,
  ): number {
    for (let p = pStart; p <= pEndOld; p++) {
      materializePageOffsets(this.pages.at(p), this.pages.offset(p, 'width'))
    }

    const baseTok = this.pages.offset(pStart, 'tokens')
    const headCount = effTokStart - baseTok
    const spanOldEndTok = this.pages.offset(pEndOld + 1, 'tokens')
    const tailCount = spanOldEndTok - effTokEnd
    const mergedLen = headCount + effMidLen + tailCount

    const raw = new Array<BBCodeToken>(mergedLen)
    const paired = new Array<BBCodeToken>(mergedLen)
    const forced = new Uint8Array(mergedLen)
    const collapsed = new Uint8Array(mergedLen)
    const caseOk = new Uint8Array(mergedLen)
    const tagCodes = new Uint8Array(mergedLen)

    // Copy head tokens strictly before effTokStart.
    let w = 0
    for (let p = pStart; p <= pEndOld && w < headCount; p++) {
      const pg = this.pages.at(p)
      const take = Math.min(pg.raw.length, headCount - w)
      for (let i = 0; i < take; i++) {
        raw[w + i] = pg.raw[i]
        paired[w + i] = pg.paired[i]
      }
      forced.set(pg.forced.subarray(0, take), w)
      collapsed.set(pg.collapsed.subarray(0, take), w)
      caseOk.set(pg.caseOk.subarray(0, take), w)
      tagCodes.set(pg.tagCodes.subarray(0, take), w)
      w += take
    }

    // Write mid tokens.
    for (let i = 0; i < effMidLen; i++) {
      const t = midTokens[effMidStart + i]
      const wi = headCount + i
      raw[wi] = t
      tagCodes[wi] = encodeTokenTagCode(t)
      if (t.kind === 'open') {
        caseOk[wi] = readerStartsWith(source, t.tag, t.start + 1) ? 1 : 0
        if (OSU_FAMILY[t.tag]?.kind === 'neverSeal') forced[wi] = 1
      } else if (t.kind === 'close') {
        caseOk[wi] = readerStartsWith(source, t.tag, t.start + 2) ? 1 : 0
        if (OSU_FAMILY[t.tag]?.kind === 'neverSeal') forced[wi] = 1
      }
      paired[wi] = forced[wi]
        ? { kind: 'text', value: source.slice(t.start, t.end), start: t.start, end: t.end }
        : t
    }

    // Copy tail tokens strictly after effTokEnd, shifting their materialized offsets by deltaByte.
    let tailW = headCount + effMidLen
    let globalCur = effTokEnd
    for (let p = pStart; p <= pEndOld && globalCur < spanOldEndTok; p++) {
      const pTokStart = this.pages.offset(p, 'tokens')
      const pg = this.pages.at(p)
      const pTokEnd = pTokStart + pg.raw.length
      if (pTokEnd <= globalCur) continue
      const localFrom = globalCur - pTokStart
      const take = pg.raw.length - localFrom
      if (deltaByte === 0) {
        for (let i = 0; i < take; i++) {
          raw[tailW + i] = pg.raw[localFrom + i]
          paired[tailW + i] = pg.paired[localFrom + i]
        }
      } else {
        for (let i = 0; i < take; i++) {
          const r = pg.raw[localFrom + i]
          const pr = pg.paired[localFrom + i]
          r.start += deltaByte
          r.end += deltaByte
          if (pr !== r) {
            pr.start += deltaByte
            pr.end += deltaByte
          }
          raw[tailW + i] = r
          paired[tailW + i] = pr
        }
      }
      forced.set(pg.forced.subarray(localFrom), tailW)
      collapsed.set(pg.collapsed.subarray(localFrom), tailW)
      caseOk.set(pg.caseOk.subarray(localFrom), tailW)
      tagCodes.set(pg.tagCodes.subarray(localFrom), tailW)
      tailW += take
      globalCur += take
    }

    // Partition merged buffer into 1..k pages of ~PAGE_TARGET tokens.
    const replacementPages: OsuTokenPage[] = []
    if (mergedLen === 0) {
      // Keep an empty page only if the whole store became empty? Otherwise drop it.
    } else if (mergedLen <= PAGE_MAX) {
      const pg: OsuTokenPage = {
        raw,
        paired,
        forced,
        collapsed,
        caseOk,
        tagCodes,
        byteWidth: 0,
        byteOrigin: raw[0].start,
        tagMask: 0,
        newlineCount: 0,
        unmatchedOpenCount: 0,
        bracketNet: 0,
        bracketMinPrefix: 0,
        crossesOutMask: 0,
        danglingOpenerMask: 0,
      }
      recomputePageStructuralSummary(pg)
      replacementPages.push(pg)
    } else {
      for (let s = 0; s < mergedLen; s += PAGE_TARGET) {
        const e = s + PAGE_TARGET < mergedLen ? s + PAGE_TARGET : mergedLen
        const pg: OsuTokenPage = {
          raw: raw.slice(s, e),
          paired: paired.slice(s, e),
          forced: forced.slice(s, e),
          collapsed: collapsed.slice(s, e),
          caseOk: caseOk.slice(s, e),
          tagCodes: tagCodes.slice(s, e),
          byteWidth: 0,
          byteOrigin: raw[s].start,
          tagMask: 0,
          newlineCount: 0,
          unmatchedOpenCount: 0,
          bracketNet: 0,
          bracketMinPrefix: 0,
          crossesOutMask: 0,
          danglingOpenerMask: 0,
        }
        recomputePageStructuralSummary(pg)
        replacementPages.push(pg)
      }
    }

    const entryCross = pStart > 0 ? this.pages.at(pStart - 1).crossesOutMask : 0
    let tokCur = baseTok
    let openMask = entryCross
    for (const page of replacementPages) {
      this.recomputeLazyMasksForPage(page, tokCur, openMask)
      openMask = page.crossesOutMask
      tokCur += page.raw.length
    }
    this.pages.splice(pStart, pEndOld - pStart + 1, ...replacementPages)

    if (deltaTok !== 0) {
      shiftIndexPairs(this.imagemapRanges, effTokEnd, deltaTok)
      shiftIndexPairs(this.imgRanges, effTokEnd, deltaTok)
    }

    return pStart + replacementPages.length - 1
  }

  /**
   * Local-page O(1) lazy tag sealing over ONLY `pages[pStart..pEnd]`.
   * Returns `null` if any valid opener is left unmatched (`no-closer`/`newline`/`bad-content`)
   * so the caller immediately falls back to `sealLazyAllPages`.
   */
  private trySealLazyLocalPages(
    tag: string,
    family: LazyFamily,
    openCode: number,
    closeCode: number,
    tagBit: number,
    pStart: number,
    pEnd: number,
    source: SourceReader,
  ): { minChanged: number; maxChanged: number } | null {
    if (pStart >= this.pages.length || pEnd >= this.pages.length) return null

    // Collect local occurrences inside [pStart..pEnd] (<= ~2,048 tokens).
    const opPages: number[] = []
    const opLocals: number[] = []
    const opRel: number[] = []
    const clPages: number[] = []
    const clLocals: number[] = []
    const clRel: number[] = []
    const needNewlines = !family.dotall

    let totalSpanTok = 0
    for (let p = pStart; p <= pEnd; p++) totalSpanTok += this.pages.at(p).raw.length
    const nlBefore = needNewlines ? new Int32Array(totalSpanTok + 1) : null
    const im = this.imagemapRanges
    const imLen = im.length
    let imCur = 0
    const spanBaseTok = this.pages.offset(pStart, 'tokens')
    while (imCur < imLen && im[imCur + 1] <= spanBaseTok) imCur += 2

    let nl = 0
    let relIdx = 0
    for (let p = pStart; p <= pEnd; p++) {
      const pg = this.pages.at(p)
      const tc = pg.tagCodes
      const col = pg.collapsed
      const pBase = this.pages.offset(p, 'tokens')
      for (let i = 0; i < tc.length; i++, relIdx++) {
        const c = tc[i]
        if (nlBefore !== null) {
          if (c === TAG_CODE_NEWLINE && !col[i]) nl++
          nlBefore[relIdx + 1] = nl
        }
        if (c !== openCode && c !== closeCode) continue
        const gi = pBase + i
        while (imCur < imLen && im[imCur + 1] <= gi) imCur += 2
        if (imCur < imLen && gi > im[imCur] && gi < im[imCur + 1]) continue
        if (c === openCode) {
          opPages.push(p)
          opLocals.push(i)
          opRel.push(relIdx)
        } else {
          clPages.push(p)
          clLocals.push(i)
          clRel.push(relIdx)
        }
      }
    }

    // Compute exact new `forced` decisions on a tiny scratch array before mutating pages.
    const opForced = new Uint8Array(opRel.length)
    const clForced = new Uint8Array(clRel.length)
    const clConsumed = new Uint8Array(clRel.length)
    const dotall = family.dotall
    const allowEmpty = family.allowEmpty
    const valuePattern = family.valuePattern
    const bareContentPattern = family.bareContentPattern
    const isColor = tag === 'color'
    const isDigits = tag === 'size' || tag === 'profile'
    const tagNameLen = tag.length

    let nextOp = 0
    let nextCl = 0
    const opLen = opRel.length
    const clLen = clRel.length

    while (nextOp < opLen) {
      const oi = nextOp++
      const pg = this.pages.at(opPages[oi])
      const loc = opLocals[oi]
      if (!pg.caseOk[loc]) {
        opForced[oi] = 1
        continue
      }
      const t = pg.raw[loc]
      const delta = this.pageDelta(opPages[oi], pg)
      const tStart = t.start + delta
      const tEnd = t.end + delta
      const attrStart = tStart + 1 + tagNameLen
      const attrEnd = tEnd - 1
      const attrLen = attrEnd - attrStart
      const valued = attrLen > 0 && source.charCodeAt(attrStart) === 61 /* = */

      if (valuePattern !== undefined) {
        if (valued) {
          let valid: boolean
          if (isColor) valid = isValidOsuColorAttr(source, attrStart + 1, attrEnd)
          else if (isDigits) valid = isValidOsuDigitsAttr(source, attrStart + 1, attrEnd)
          else valid = valuePattern.test(source.slice(attrStart + 1, attrEnd))
          if (!valid) { opForced[oi] = 1; continue }
        } else if (bareContentPattern === undefined) {
          if (attrLen === 0 || !valuePattern.test(source.slice(attrStart, attrEnd))) {
            opForced[oi] = 1
            continue
          }
        }
      }
      if (bareContentPattern !== undefined && !valued && attrLen !== 0) { opForced[oi] = 1; continue }
      if (valuePattern === undefined && bareContentPattern === undefined && attrLen !== 0) { opForced[oi] = 1; continue }

      const oRel = opRel[oi]
      while (nextCl < clLen && (clRel[nextCl] <= oRel || !this.pages.at(clPages[nextCl]).caseOk[clLocals[nextCl]])) {
        nextCl++
      }
      let ci = nextCl < clLen ? nextCl : -1
      if (ci !== -1 && !dotall && nlBefore![clRel[ci]] > nlBefore![oRel + 1]) {
        ci = -1
      }

      while (ci !== -1 && !allowEmpty) {
        const cPg = this.pages.at(clPages[ci])
        const cStart = cPg.raw[clLocals[ci]].start + this.pageDelta(clPages[ci], cPg)
        if (cStart !== tEnd) break
        clForced[ci] = 1
        nextCl++
        while (nextCl < clLen && !this.pages.at(clPages[nextCl]).caseOk[clLocals[nextCl]]) nextCl++
        ci = nextCl < clLen ? nextCl : -1
        if (ci !== -1 && !dotall && nlBefore![clRel[ci]] > nlBefore![oRel + 1]) ci = -1
      }

      if (ci === -1) {
        // Valid opener failed to find a closer in `[pStart..pEnd]` — bail to global page-masked scan!
        return null
      }

      if (bareContentPattern !== undefined && !valued) {
        const cPg = this.pages.at(clPages[ci])
        const cStart = cPg.raw[clLocals[ci]].start + this.pageDelta(clPages[ci], cPg)
        if (!bareContentPattern.test(source.slice(tEnd, cStart))) {
          return null
        }
      }

      const cRel = clRel[ci]
      while (nextOp < opLen && opRel[nextOp] < cRel) {
        opForced[nextOp++] = 1
      }
      clConsumed[ci] = 1
      nextCl++
    }

    for (let k = 0; k < clLen; k++) {
      if (!clConsumed[k]) clForced[k] = 1
    }

    // Commit decisions to `pages[pStart..pEnd]` and track `[minChanged, maxChanged)`.
    let minChanged = Number.POSITIVE_INFINITY
    let maxChanged = 0

    for (let k = 0; k < opLen; k++) {
      const p = opPages[k]
      const loc = opLocals[k]
      const pg = this.pages.at(p)
      const delta = this.pageDelta(p, pg)
      const f = opForced[k]
      pg.forced[loc] = f
      const r = pg.raw[loc]
      const gi = this.pages.offset(p, 'tokens') + loc
      if (f) {
        if (pg.paired[loc].kind !== 'text') {
          pg.paired[loc] = { kind: 'text', value: source.slice(r.start + delta, r.end + delta), start: r.start, end: r.end }
          if (gi < minChanged) minChanged = gi
          if (gi + 1 > maxChanged) maxChanged = gi + 1
        }
      } else if (pg.paired[loc] !== r) {
        pg.paired[loc] = r
        if (gi < minChanged) minChanged = gi
        if (gi + 1 > maxChanged) maxChanged = gi + 1
      }
    }

    for (let k = 0; k < clLen; k++) {
      const p = clPages[k]
      const loc = clLocals[k]
      const pg = this.pages.at(p)
      const delta = this.pageDelta(p, pg)
      const f = clForced[k]
      pg.forced[loc] = f
      const r = pg.raw[loc]
      const gi = this.pages.offset(p, 'tokens') + loc
      if (f) {
        if (pg.paired[loc].kind !== 'text') {
          pg.paired[loc] = { kind: 'text', value: source.slice(r.start + delta, r.end + delta), start: r.start, end: r.end }
          if (gi < minChanged) minChanged = gi
          if (gi + 1 > maxChanged) maxChanged = gi + 1
        }
      } else if (pg.paired[loc] !== r) {
        pg.paired[loc] = r
        if (gi < minChanged) minChanged = gi
        if (gi + 1 > maxChanged) maxChanged = gi + 1
      }
    }

    // Update `crossesOutMask` & `danglingOpenerMask` for `tagBit` on `[pStart..pEnd]`.
    let open = false
    for (let p = pStart; p <= pEnd; p++) {
      const pg = this.pages.at(p)
      pg.crossesOutMask &= ~tagBit
      if ((pg.danglingOpenerMask & tagBit) !== 0) {
        pg.danglingOpenerMask &= ~tagBit
        this.pages.refresh(p)
      }
      if ((pg.tagMask & tagBit) === 0) {
        if (open) pg.crossesOutMask |= tagBit
        continue
      }
      const tc = pg.tagCodes
      const forced = pg.forced
      const pBase = this.pages.offset(p, 'tokens')
      let pImCur = 0
      while (pImCur < imLen && im[pImCur + 1] <= pBase) pImCur += 2
      for (let i = 0; i < tc.length; i++) {
        const c = tc[i]
        if (c !== openCode && c !== closeCode) continue
        const gi = pBase + i
        while (pImCur < imLen && im[pImCur + 1] <= gi) pImCur += 2
        if (pImCur < imLen && gi > im[pImCur] && gi < im[pImCur + 1]) continue
        if (c === openCode && forced[i] === 0) open = true
        else if (c === closeCode && forced[i] === 0) open = false
      }
      if (open) pg.crossesOutMask |= tagBit
    }

    return { minChanged, maxChanged }
  }

  /**
   * Page-masked global lazy sealing for one tag family (skips every page with `(tagMask & tagBit) === 0`).
   * Computes newlines on-the-fly ONLY inside matching pages using `page.newlineCount` prefix sums
   * — NEVER allocates a 4.8 MB `Int32Array(totalTokens)`!
   */
  private sealLazyAllPages(
    tag: string,
    family: LazyFamily,
    openCode: number,
    closeCode: number,
    tagBit: number,
    source: SourceReader,
  ): { minChanged: number; maxChanged: number } {
    const opPages: number[] = []
    const opLocals: number[] = []
    const opGlobal: number[] = []
    const opNlAfter: number[] = []
    const clPages: number[] = []
    const clLocals: number[] = []
    const clGlobal: number[] = []
    const clNlBefore: number[] = []

    const dotall = family.dotall
    const im = this.imagemapRanges
    const imLen = im.length
    let imCur = 0
    let nlPrefix = 0

    for (let p = 0; p < this.pages.length; p++) {
      const pg = this.pages.at(p)
      if ((pg.tagMask & tagBit) === 0) {
        nlPrefix += pg.newlineCount
        continue
      }
      const tc = pg.tagCodes
      const col = pg.collapsed
      const forced = pg.forced
      const pBase = this.pages.offset(p, 'tokens')
      let nl = nlPrefix
      for (let i = 0; i < tc.length; i++) {
        const c = tc[i]
        if (!dotall && c === TAG_CODE_NEWLINE && !col[i]) {
          nl++
          continue
        }
        if (c !== openCode && c !== closeCode) continue
        const gi = pBase + i
        while (imCur < imLen && im[imCur + 1] <= gi) imCur += 2
        if (imCur < imLen && gi > im[imCur] && gi < im[imCur + 1]) {
          forced[i] = 1
          continue
        }
        forced[i] = 0
        if (c === openCode) {
          opPages.push(p)
          opLocals.push(i)
          opGlobal.push(gi)
          if (!dotall) opNlAfter.push(nl)
        } else {
          clPages.push(p)
          clLocals.push(i)
          clGlobal.push(gi)
          if (!dotall) clNlBefore.push(nl)
        }
      }
      nlPrefix += pg.newlineCount
    }

    const opLen = opGlobal.length
    const clLen = clGlobal.length
    const clConsumed = new Uint8Array(clLen)
    const allowEmpty = family.allowEmpty
    const valuePattern = family.valuePattern
    const bareContentPattern = family.bareContentPattern
    const isColor = tag === 'color'
    const isDigits = tag === 'size' || tag === 'profile'
    const tagNameLen = tag.length

    let nextOp = 0
    let nextCl = 0

    while (nextOp < opLen) {
      const oi = nextOp++
      const pg = this.pages.at(opPages[oi])
      const loc = opLocals[oi]
      if (!pg.caseOk[loc]) { pg.forced[loc] = 1; continue }

      const t = pg.raw[loc]
      const delta = this.pageDelta(opPages[oi], pg)
      const tStart = t.start + delta
      const tEnd = t.end + delta
      const attrStart = tStart + 1 + tagNameLen
      const attrEnd = tEnd - 1
      const attrLen = attrEnd - attrStart
      const valued = attrLen > 0 && source.charCodeAt(attrStart) === 61 /* = */

      if (valuePattern !== undefined) {
        if (valued) {
          let valid: boolean
          if (isColor) valid = isValidOsuColorAttr(source, attrStart + 1, attrEnd)
          else if (isDigits) valid = isValidOsuDigitsAttr(source, attrStart + 1, attrEnd)
          else valid = valuePattern.test(source.slice(attrStart + 1, attrEnd))
          if (!valid) { pg.forced[loc] = 1; continue }
        } else if (bareContentPattern === undefined) {
          if (attrLen === 0 || !valuePattern.test(source.slice(attrStart, attrEnd))) {
            pg.forced[loc] = 1
            continue
          }
        }
      }
      if (bareContentPattern !== undefined && !valued && attrLen !== 0) { pg.forced[loc] = 1; continue }
      if (valuePattern === undefined && bareContentPattern === undefined && attrLen !== 0) { pg.forced[loc] = 1; continue }

      const oGi = opGlobal[oi]
      while (
        nextCl < clLen &&
        (clGlobal[nextCl] <= oGi ||
          this.pages.at(clPages[nextCl]).forced[clLocals[nextCl]] !== 0 ||
          !this.pages.at(clPages[nextCl]).caseOk[clLocals[nextCl]])
      ) {
        nextCl++
      }
      let ci = nextCl < clLen ? nextCl : -1
      if (ci !== -1 && !dotall && clNlBefore[ci] > opNlAfter[oi]) ci = -1

      while (ci !== -1 && !allowEmpty) {
        const cPg = this.pages.at(clPages[ci])
        const cLoc = clLocals[ci]
        if (cPg.raw[cLoc].start + this.pageDelta(clPages[ci], cPg) !== tEnd) break
        cPg.forced[cLoc] = 1
        nextCl++
        while (
          nextCl < clLen &&
          (this.pages.at(clPages[nextCl]).forced[clLocals[nextCl]] !== 0 ||
            !this.pages.at(clPages[nextCl]).caseOk[clLocals[nextCl]])
        ) {
          nextCl++
        }
        ci = nextCl < clLen ? nextCl : -1
        if (ci !== -1 && !dotall && clNlBefore[ci] > opNlAfter[oi]) ci = -1
      }

      if (ci === -1) {
        pg.forced[loc] = 1
        continue
      }

      if (bareContentPattern !== undefined && !valued) {
        const cPg = this.pages.at(clPages[ci])
        const cStart = cPg.raw[clLocals[ci]].start + this.pageDelta(clPages[ci], cPg)
        if (!bareContentPattern.test(source.slice(tEnd, cStart))) {
          pg.forced[loc] = 1
          continue
        }
      }

      const cGi = clGlobal[ci]
      while (nextOp < opLen && opGlobal[nextOp] < cGi) {
        const sw = nextOp++
        this.pages.at(opPages[sw]).forced[opLocals[sw]] = 1
      }
      clConsumed[ci] = 1
      nextCl++
    }

    for (let k = 0; k < clLen; k++) {
      const pg = this.pages.at(clPages[k])
      const loc = clLocals[k]
      if (pg.forced[loc]) continue
      if (!pg.caseOk[loc] || !clConsumed[k]) pg.forced[loc] = 1
    }

    let minChanged = Number.POSITIVE_INFINITY
    let maxChanged = 0

    for (let k = 0; k < opLen; k++) {
      const pg = this.pages.at(opPages[k])
      const delta = this.pageDelta(opPages[k], pg)
      const loc = opLocals[k]
      const r = pg.raw[loc]
      const gi = opGlobal[k]
      if (pg.forced[loc]) {
        if (pg.paired[loc].kind !== 'text') {
          pg.paired[loc] = { kind: 'text', value: source.slice(r.start + delta, r.end + delta), start: r.start, end: r.end }
          if (gi < minChanged) minChanged = gi
          if (gi + 1 > maxChanged) maxChanged = gi + 1
        }
      } else if (pg.paired[loc] !== r) {
        pg.paired[loc] = r
        if (gi < minChanged) minChanged = gi
        if (gi + 1 > maxChanged) maxChanged = gi + 1
      }
    }

    for (let k = 0; k < clLen; k++) {
      const pg = this.pages.at(clPages[k])
      const delta = this.pageDelta(clPages[k], pg)
      const loc = clLocals[k]
      const r = pg.raw[loc]
      const gi = clGlobal[k]
      if (pg.forced[loc]) {
        if (pg.paired[loc].kind !== 'text') {
          pg.paired[loc] = { kind: 'text', value: source.slice(r.start + delta, r.end + delta), start: r.start, end: r.end }
          if (gi < minChanged) minChanged = gi
          if (gi + 1 > maxChanged) maxChanged = gi + 1
        }
      } else if (pg.paired[loc] !== r) {
        pg.paired[loc] = r
        if (gi < minChanged) minChanged = gi
        if (gi + 1 > maxChanged) maxChanged = gi + 1
      }
    }

    // Refresh `crossesOutMask` & `danglingOpenerMask` for `tagBit` across all pages in O(pages + occurrences).
    let open = false
    let oPtr = 0
    let cPtr = 0
    for (let p = 0; p < this.pages.length; p++) {
      const pg = this.pages.at(p)
      const previousDangling = pg.danglingOpenerMask
      pg.crossesOutMask &= ~tagBit
      pg.danglingOpenerMask &= ~tagBit
      if ((pg.tagMask & tagBit) === 0) {
        if (open) pg.crossesOutMask |= tagBit
        if (previousDangling !== pg.danglingOpenerMask) this.pages.refresh(p)
        continue
      }
      let dangling = false
      while (
        (oPtr < opLen && opPages[oPtr] === p) ||
        (cPtr < clLen && clPages[cPtr] === p)
      ) {
        const takeOp =
          oPtr < opLen && opPages[oPtr] === p &&
          (cPtr >= clLen || clPages[cPtr] !== p || opLocals[oPtr] < clLocals[cPtr])
        if (takeOp) {
          const loc = opLocals[oPtr++]
          if (pg.forced[loc] === 0) open = true
          else if (pg.caseOk[loc] === 1 && !open) dangling = true
        } else {
          const loc = clLocals[cPtr++]
          if (pg.forced[loc] === 0) open = false
        }
      }
      if (open) pg.crossesOutMask |= tagBit
      if (dangling) pg.danglingOpenerMask |= tagBit
      if (previousDangling !== pg.danglingOpenerMask) this.pages.refresh(p)
    }

    return { minChanged, maxChanged }
  }

  /** Page-masked `sealImg` pass over pages containing `[img]` / `[/img]`. */
  private sealImgAllPages(source: SourceReader): { minChanged: number; maxChanged: number } {
    const imgRanges: number[] = []
    const im = this.imagemapRanges
    const imLen = im.length
    let imCur = 0
    let minChanged = Number.POSITIVE_INFINITY
    let maxChanged = 0

    for (let p = 0; p < this.pages.length; p++) {
      const pg = this.pages.at(p)
      if ((pg.tagMask & IMG_TAG_BIT) === 0) continue
      const tc = pg.tagCodes
      const pBase = this.pages.offset(p, 'tokens')
      for (let i = 0; i < tc.length; i++) {
        const c = tc[i]
        if (c !== IMG_OPEN_CODE && c !== IMG_CLOSE_CODE) continue
        const gi = pBase + i
        while (imCur < imLen && im[imCur + 1] <= gi) imCur += 2
        if (imCur < imLen && gi > im[imCur] && gi < im[imCur + 1]) {
          pg.forced[i] = 1
          continue
        }
        if (c === IMG_CLOSE_CODE) {
          // Closers of `[img]` stay unforced in `osuPairing.ts` (`sealImg` only forces openers).
          pg.forced[i] = 0
          if (pg.paired[i] !== pg.raw[i]) {
            pg.paired[i] = pg.raw[i]
            if (gi < minChanged) minChanged = gi
            if (gi + 1 > maxChanged) maxChanged = gi + 1
          }
          continue
        }

        // Open `[img]` token.
        let forceOpen = false
        const r = pg.raw[i]
        const delta = this.pageDelta(p, pg)
        const tStart = r.start + delta
        const tEnd = r.end + delta
        if (!pg.caseOk[i] || tEnd - 1 !== tStart + 1 + 3 /* 'img'.length */) {
          forceOpen = true
        } else {
          // Find next open/close token strictly after `gi`.
          let jp = p
          let jl = i + 1
          let nextTok: BBCodeToken | null = null
          let nextPage: OsuTokenPage | null = null
          let nextLocal = 0
          let nextGi = gi + 1
          outer: while (jp < this.pages.length) {
            const npg = this.pages.at(jp)
            const nraw = npg.raw
            while (jl < nraw.length) {
              const cand = nraw[jl]
              if (cand.kind === 'open' || cand.kind === 'close') {
                nextTok = cand
                nextPage = npg
                nextLocal = jl
                nextGi = this.pages.offset(jp, 'tokens') + jl
                break outer
              }
              jl++
            }
            jp++
            jl = 0
          }

          if (
            nextTok === null ||
            nextPage === null ||
            nextTok.kind !== 'close' ||
            nextTok.tag !== 'img' ||
            !nextPage.caseOk[nextLocal]
          ) {
            forceOpen = true
          } else {
            const nextStart = nextTok.start + this.pageDelta(this.findPageForTok(nextGi), nextPage)
            if (nextStart <= tEnd || source.slice(tEnd, nextStart).indexOf('[') !== -1) {
              forceOpen = true
            } else {
              imgRanges.push(gi, nextGi)
            }
          }
        }

        pg.forced[i] = forceOpen ? 1 : 0
        if (forceOpen) {
          if (pg.paired[i].kind !== 'text') {
            pg.paired[i] = { kind: 'text', value: source.slice(tStart, tEnd), start: r.start, end: r.end }
            if (gi < minChanged) minChanged = gi
            if (gi + 1 > maxChanged) maxChanged = gi + 1
          }
        } else if (pg.paired[i] !== r) {
          pg.paired[i] = r
          if (gi < minChanged) minChanged = gi
          if (gi + 1 > maxChanged) maxChanged = gi + 1
        }
      }
    }

    this.imgRanges = imgRanges
    return { minChanged, maxChanged }
  }

  /**
   * Compute `[minChangedTok, maxChangedTok)` in `nextStore` by comparing paired
   * tokens from both ends against `prevStore`, outside the exact text edit.
   * Runs in O(changed + common prefix/suffix)
   * without materializing flat arrays — lets even full global osu re-pairs
   * (e.g. `[box]`/`[/box]`/`[quote]`/`[list]`) reuse 99.9% of untouched GreenNodes!
   */
  static findChangedTokenSpan(
    prevStore: OsuTokenStore, nextStore: OsuTokenStore, [start, oldEnd, newEnd]: readonly [number, number, number],
  ): [number, number] {
    const oldLen = prevStore.totalTokens
    const newLen = nextStore.totalTokens
    const maxHead = Math.min(prevStore.findFirstTokenAfterByte(start), nextStore.findFirstTokenAfterByte(start))

    // Walk forward page-by-page.
    let head = 0
    let op = 0
    let ol = 0
    let np = 0
    let nl = 0
    const oPages = prevStore.pages
    const nPages = nextStore.pages
    while (head < maxHead) {
      const oArr = oPages.at(op).paired
      const nArr = nPages.at(np).paired
      const oRem = oArr.length - ol
      const nRem = nArr.length - nl
      const step = Math.min(oRem, nRem, maxHead - head)
      let matched = 0
      while (matched < step && sameTokenRelative(oArr[ol + matched], nArr[nl + matched])) {
        matched++
      }
      head += matched
      if (matched < step) break
      ol += matched
      nl += matched
      if (ol === oArr.length) { op++; ol = 0 }
      if (nl === nArr.length) { np++; nl = 0 }
    }

    // Walk backward page-by-page.
    let tail = 0
    const maxTail = Math.min(
      oldLen - Math.max(head, prevStore.findTokenAtByteStart(oldEnd)),
      newLen - Math.max(head, nextStore.findTokenAtByteStart(newEnd)),
    )
    if (maxTail > 0 && oPages.length > 0 && nPages.length > 0) {
      let bop = oPages.length - 1
      let bol = oPages.at(bop).paired.length - 1
      let bnp = nPages.length - 1
      let bnl = nPages.at(bnp).paired.length - 1
      while (tail < maxTail) {
        const oArr = oPages.at(bop).paired
        const nArr = nPages.at(bnp).paired
        const step = Math.min(bol + 1, bnl + 1, maxTail - tail)
        let matched = 0
        while (matched < step && sameTokenRelative(oArr[bol - matched], nArr[bnl - matched])) {
          matched++
        }
        tail += matched
        if (matched < step) break
        bol -= matched
        bnl -= matched
        if (bol < 0 && bop > 0) { bop--; bol = oPages.at(bop).paired.length - 1 }
        if (bnl < 0 && bnp > 0) { bnp--; bnl = nPages.at(bnp).paired.length - 1 }
      }
    }

    return [head, newLen - tail]
  }
}

function shiftIndexPairs(ranges: number[], atOrAfter: number, delta: number): void {
  for (let k = 0; k < ranges.length; k += 2) {
    if (ranges[k] >= atOrAfter) {
      ranges[k] += delta
      ranges[k + 1] += delta
    }
  }
}
