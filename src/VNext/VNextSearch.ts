/**
 * Quasar vNext — Chunk-Cached Zero-Flatten Search & Tag-Aware Replace Engine
 *
 * Operates directly over `VNextDocumentRevision` (`VNextSyntaxSnapshot` + `SourceSnapshot`):
 *  - Per-chunk `WeakMap<VNextSyntaxChunk, ChunkSearchData>` slab-backed run-indexed cache
 *    (zero 12MB global flatten, zero per-chunk TypedArray churn; a 1-char edit re-indexes
 *    ONLY the single modified chunk out of thousands!).
 *  - Single-pass 256KB windowed ASCII fast builder: extracts merged linear text runs,
 *    lowercases via branchless LUT, computes 31-bit charMask, and bump-allocates compact
 *    Uint16Array slab run entries in one pass (with exact UTF-16 fallback for non-ASCII /
 *    synthetic / normalized chunks).
 *  - Cross-chunk sliding boundary window guarantees 100% parity for matches spanning
 *    arbitrary numbers of chunk boundaries and inline formatting tags.
 *  - Optional `normalizeText` hook (e.g. Unicode styled-font stripping) runs ONLY on
 *    leaves that actually contain non-ASCII code units.
 *  - Zero-flatten 256KB windowed `inMarkup` search over `EditedText`.
 *  - O(log N) tag-preserving single-match `planVNextReplace` and single-pass
 *    `planVNextReplaceAll` with zero `VNextVisualNode` / reparse overhead.
 */

import type { SourceSnapshot, Utf16Edit, Utf16Offset } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import {
  readChunkColumnsInternal,
  type VNextChildBranch,
  type VNextContainerNode,
  type VNextSyntaxChunk,
  type VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import {
  VNEXT_KIND_EMPTY_LINE,
  VNEXT_KIND_SPACING,
  VNEXT_KIND_TEXT,
} from './VNextParser'

export interface VNextSearchOptions {
  /** Case-sensitive search. Default: false. */
  readonly matchCase?: boolean
  /** Search raw BBCode markup instead of rendered text leaves. Default: false. */
  readonly inMarkup?: boolean
  /**
   * Optional text normalizer (e.g. Unicode mathematical font stripping).
   * Invoked lazily ONLY on leaves containing non-ASCII code units.
   */
  readonly normalizeText?: (text: string) => string
}

export interface VNextSearchMatch {
  /** First character of the match in document UTF-16 source offsets. */
  readonly start: Utf16Offset
  /** One past the last character of the match in document UTF-16 source offsets. */
  readonly end: Utf16Offset
}

export interface VNextReplaceAllPlan {
  readonly edits: readonly Utf16Edit[]
  readonly replaced: number
}

// Localize imported kind constants once (avoids ESM live-binding getter overhead inside tight loops)
const KID_TEXT = VNEXT_KIND_TEXT
const KID_SPACING = VNEXT_KIND_SPACING
const KID_EMPTY_LINE = VNEXT_KIND_EMPTY_LINE

// ─── LUTs & Slab Buffers ─────────────────────────────────────────────────────

const UPPER_ASCII_BIT = 0x80000000
const CHAR_MASK_LUT = new Uint32Array(128)
const LOWER_ASCII_LUT = new Uint8Array(128)
for (let c = 0; c < 128; c++) {
  let lc = c
  let upper = 0
  if (c >= 65 && c <= 90) {
    lc = c | 32
    upper = UPPER_ASCII_BIT
  }
  LOWER_ASCII_LUT[c] = lc
  if (lc >= 97 && lc <= 122) CHAR_MASK_LUT[c] = ((1 << (lc - 97)) | upper) >>> 0
  else if (lc >= 48 && lc <= 57) CHAR_MASK_LUT[c] = 1 << 26
  else if (lc === 32 || lc === 9 || lc === 10 || lc === 13) CHAR_MASK_LUT[c] = 1 << 27
  else if (lc === 95) CHAR_MASK_LUT[c] = 1 << 28
  else CHAR_MASK_LUT[c] = 1 << 29
}

const HAS_NODE_BUFFER = typeof Buffer !== 'undefined' && typeof Buffer.allocUnsafe === 'function'
const LATIN1_DECODER = typeof TextDecoder !== 'undefined' ? new TextDecoder('latin1') : null

// Reusable 256KB+64KB sliding window buffer for ASCII fast path
const SEARCH_WINDOW_BYTES = 262_144
let winBuf: Uint8Array | null = null
let winNodeBuf: Buffer | null = null
let outByteBuf = new Uint8Array(65536)
let outNodeBuf: Buffer | null = HAS_NODE_BUFFER ? Buffer.from(outByteBuf.buffer) : null

function ensureWinBuf(size: number): void {
  if (!HAS_NODE_BUFFER) return
  if (winNodeBuf !== null && winNodeBuf.length >= size) return
  let next = winNodeBuf !== null ? winNodeBuf.length : SEARCH_WINDOW_BYTES + 65536
  while (next < size) next <<= 1
  winNodeBuf = Buffer.allocUnsafe(next)
  winBuf = new Uint8Array(winNodeBuf.buffer, winNodeBuf.byteOffset, winNodeBuf.byteLength)
}

function ensureOutByteBuf(size: number): void {
  if (outByteBuf.length >= size) return
  let next = outByteBuf.length
  while (next < size) next <<= 1
  outByteBuf = new Uint8Array(next)
  outNodeBuf = HAS_NODE_BUFFER ? Buffer.from(outByteBuf.buffer) : null
}

// Bump-allocated Uint16Array slab for compact chunk run indices (1 allocation per ~750 chunks)
const SLAB_CAPACITY = 65536
let runSlabU16 = new Uint16Array(SLAB_CAPACITY)
let runSlabPos = 0

function allocSlabU16(entries: number): { slab: Uint16Array; offset: number } {
  if (runSlabPos + entries > runSlabU16.length) {
    runSlabU16 = new Uint16Array(entries > SLAB_CAPACITY ? entries : SLAB_CAPACITY)
    runSlabPos = 0
  }
  const offset = runSlabPos
  runSlabPos += entries
  return { slab: runSlabU16, offset }
}

// ─── Per-Chunk Run-Indexed Search Cache ──────────────────────────────────────

interface ChunkSearchData {
  /** Exact-case stripped text; may be null on ASCII case-insensitive cold build (materialized lazily if matchCase: true). */
  text: string | null
  /** Lowercased stripped text; may be null on case-sensitive build (materialized lazily if matchCase: false). */
  lower: string | null
  /** Length of `text` / `lower` in UTF-16 code units. */
  readonly length: number
  /** 31-bit lowercase character-class presence bitmask for O(1) negative chunk pruning. */
  readonly charMask: number
  /** Lowercased first/last UTF-16 code unit for O(1) boundary seam rejection (0 when empty). */
  readonly firstLowChar: number
  readonly lastLowChar: number
  readonly runCount: number
  /** Interleaved pairs `[textEnd0, relSrcStart0, textEnd1, relSrcStart1, ...]` starting at `runOffset`. */
  readonly runs: Uint16Array | Int32Array
  readonly runOffset: number
  /** Non-null ONLY when at least one run is non-linear (e.g. Unicode `normalizeText`). */
  readonly relSrcEnds: Int32Array | null
  /** Non-null ONLY when at least one run is non-linear (1 = linear, 0 = non-linear). */
  readonly isLinear: Uint8Array | null
}

const normalizedChunkSearchCaches = new WeakMap<
  (text: string) => string,
  WeakMap<VNextSyntaxChunk, ChunkSearchData>
>()

const EMPTY_U16 = new Uint16Array(0)
const EMPTY_CHUNK_DATA: ChunkSearchData = {
  text: '',
  lower: '',
  length: 0,
  charMask: 0,
  firstLowChar: 0,
  lastLowChar: 0,
  runCount: 0,
  runs: EMPTY_U16,
  runOffset: 0,
  relSrcEnds: null,
  isLinear: null,
}

// Reusable scratch buffers for UTF-16 / non-ASCII fallback builder
let scratchRunCap = 256
let scratchTEnds = new Int32Array(scratchRunCap)
let scratchSStarts = new Int32Array(scratchRunCap)
let scratchSEnds = new Int32Array(scratchRunCap)
let scratchLin = new Uint8Array(scratchRunCap)
const scratchPieces: string[] = []

function growScratchRuns(needed: number): void {
  let nextCap = scratchRunCap
  while (nextCap < needed) nextCap <<= 1
  const nextTE = new Int32Array(nextCap); nextTE.set(scratchTEnds); scratchTEnds = nextTE
  const nextSS = new Int32Array(nextCap); nextSS.set(scratchSStarts); scratchSStarts = nextSS
  const nextSE = new Int32Array(nextCap); nextSE.set(scratchSEnds); scratchSEnds = nextSE
  const nextLin = new Uint8Array(nextCap); nextLin.set(scratchLin); scratchLin = nextLin
  scratchRunCap = nextCap
}

/** Map ASCII lowercase / digit / punctuation / non-ASCII into a 31-bit presence mask (bit 31 = hasUpperOrNonAscii). */
function computeCharMaskWithUpper(s: string): number {
  let mask = 0
  const lut = CHAR_MASK_LUT
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    mask |= c < 128 ? lut[c] : (0x40000000 | UPPER_ASCII_BIT)
  }
  return mask
}

function computeCharMask(s: string): number {
  return computeCharMaskWithUpper(s) & 0x7fffffff
}

function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 128) return true
  }
  return false
}

function decodeLatin1(bytes: Uint8Array, len: number): string {
  if (LATIN1_DECODER !== null) {
    return LATIN1_DECODER.decode(bytes.subarray(0, len))
  }
  if (HAS_NODE_BUFFER) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, len).toString('latin1')
  }
  let s = ''
  for (let i = 0; i < len; i += 4096) {
    const end = i + 4096 < len ? i + 4096 : len
    s += String.fromCharCode(...bytes.subarray(i, end))
  }
  return s
}

/**
 * Single-pass ASCII fast chunk builder reading directly from the 256KB sliding byte window.
 * Produces merged linear runs in the bump-allocated Uint16Array slab + 31-bit charMask +
 * directly lowercased (or exact-case) string in one pass with zero per-leaf slices.
 */
function buildChunkSearchDataAsciiLower(
  chunk: VNextSyntaxChunk,
  cols: ReturnType<typeof readChunkColumnsInternal>,
  wb: Uint8Array,
  winBase: number,
): ChunkSearchData {
  const kindIds = cols.kindIds
  const startDelta = cols.startDelta
  const width = cols.width
  const n = chunk.rowCount
  const chunkW = chunk.utf16Width

  if (outByteBuf.length < chunkW) ensureOutByteBuf(chunkW)
  const outBuf = outByteBuf
  const lowLut = LOWER_ASCII_LUT
  const maskLut = CHAR_MASK_LUT

  const maxEntries = n << 1
  if (runSlabPos + maxEntries > runSlabU16.length) {
    runSlabU16 = new Uint16Array(maxEntries > SLAB_CAPACITY ? maxEntries : SLAB_CAPACITY)
    runSlabPos = 0
  }
  const slab = runSlabU16
  const runOffset = runSlabPos
  let sp = runOffset
  let out = 0
  let rawMask = 0
  let curStart = -1
  let curEnd = -1

  for (let i = 0; i < n; i++) {
    const k = kindIds[i]
    if (k !== KID_TEXT && k !== KID_SPACING && k !== KID_EMPTY_LINE) continue
    const wd = width[i]
    if (wd <= 0) continue
    const s = startDelta[i]
    if (s === curEnd) {
      curEnd = s + wd
      continue
    }
    if (curStart !== -1) {
      let p = winBase + curStart
      const p1 = winBase + curEnd
      const p4 = p1 - 3
      while (p < p4) {
        const c0 = wb[p]
        const c1 = wb[p + 1]
        const c2 = wb[p + 2]
        const c3 = wb[p + 3]
        outBuf[out] = lowLut[c0]
        outBuf[out + 1] = lowLut[c1]
        outBuf[out + 2] = lowLut[c2]
        outBuf[out + 3] = lowLut[c3]
        rawMask |= maskLut[c0] | maskLut[c1] | maskLut[c2] | maskLut[c3]
        out += 4
        p += 4
      }
      while (p < p1) {
        const c = wb[p++]
        outBuf[out++] = lowLut[c]
        rawMask |= maskLut[c]
      }
      slab[sp++] = out
      slab[sp++] = curStart
    }
    curStart = s
    curEnd = s + wd
  }
  if (curStart !== -1) {
    let p = winBase + curStart
    const p1 = winBase + curEnd
    const p4 = p1 - 3
    while (p < p4) {
      const c0 = wb[p]
      const c1 = wb[p + 1]
      const c2 = wb[p + 2]
      const c3 = wb[p + 3]
      outBuf[out] = lowLut[c0]
      outBuf[out + 1] = lowLut[c1]
      outBuf[out + 2] = lowLut[c2]
      outBuf[out + 3] = lowLut[c3]
      rawMask |= maskLut[c0] | maskLut[c1] | maskLut[c2] | maskLut[c3]
      out += 4
      p += 4
    }
    while (p < p1) {
      const c = wb[p++]
      outBuf[out++] = lowLut[c]
      rawMask |= maskLut[c]
    }
    slab[sp++] = out
    slab[sp++] = curStart
  }

  if (out === 0) return EMPTY_CHUNK_DATA

  runSlabPos = sp
  const runCount = (sp - runOffset) >> 1
  const str = outNodeBuf !== null ? outNodeBuf.toString('latin1', 0, out) : decodeLatin1(outBuf, out)
  const hasUpper = (rawMask & UPPER_ASCII_BIT) !== 0

  return {
    text: hasUpper ? null : str,
    lower: str,
    length: out,
    charMask: rawMask & 0x7fffffff,
    firstLowChar: outBuf[0],
    lastLowChar: outBuf[out - 1],
    runCount,
    runs: slab,
    runOffset,
    relSrcEnds: null,
    isLinear: null,
  }
}

function buildChunkSearchDataAsciiExact(
  chunk: VNextSyntaxChunk,
  cols: ReturnType<typeof readChunkColumnsInternal>,
  wb: Uint8Array,
  winBase: number,
): ChunkSearchData {
  const kindIds = cols.kindIds
  const startDelta = cols.startDelta
  const width = cols.width
  const n = chunk.rowCount
  const chunkW = chunk.utf16Width

  if (outByteBuf.length < chunkW) ensureOutByteBuf(chunkW)
  const outBuf = outByteBuf
  const maskLut = CHAR_MASK_LUT

  const maxEntries = n << 1
  if (runSlabPos + maxEntries > runSlabU16.length) {
    runSlabU16 = new Uint16Array(maxEntries > SLAB_CAPACITY ? maxEntries : SLAB_CAPACITY)
    runSlabPos = 0
  }
  const slab = runSlabU16
  const runOffset = runSlabPos
  let sp = runOffset
  let out = 0
  let rawMask = 0
  let curStart = -1
  let curEnd = -1

  for (let i = 0; i < n; i++) {
    const k = kindIds[i]
    if (k !== KID_TEXT && k !== KID_SPACING && k !== KID_EMPTY_LINE) continue
    const wd = width[i]
    if (wd <= 0) continue
    const s = startDelta[i]
    if (s === curEnd) {
      curEnd = s + wd
      continue
    }
    if (curStart !== -1) {
      for (let p = winBase + curStart, p1 = winBase + curEnd; p < p1; p++) {
        const c = wb[p]
        outBuf[out++] = c
        rawMask |= maskLut[c]
      }
      slab[sp++] = out
      slab[sp++] = curStart
    }
    curStart = s
    curEnd = s + wd
  }
  if (curStart !== -1) {
    for (let p = winBase + curStart, p1 = winBase + curEnd; p < p1; p++) {
      const c = wb[p]
      outBuf[out++] = c
      rawMask |= maskLut[c]
    }
    slab[sp++] = out
    slab[sp++] = curStart
  }

  if (out === 0) return EMPTY_CHUNK_DATA

  runSlabPos = sp
  const runCount = (sp - runOffset) >> 1
  const str = outNodeBuf !== null ? outNodeBuf.toString('latin1', 0, out) : decodeLatin1(outBuf, out)
  const hasUpper = (rawMask & UPPER_ASCII_BIT) !== 0

  const cFirst = outBuf[0]
  const cLast = outBuf[out - 1]
  return {
    text: str,
    lower: hasUpper ? null : str,
    length: out,
    charMask: rawMask & 0x7fffffff,
    firstLowChar: cFirst >= 65 && cFirst <= 90 ? (cFirst | 32) : cFirst,
    lastLowChar: cLast >= 65 && cLast <= 90 ? (cLast | 32) : cLast,
    runCount,
    runs: slab,
    runOffset,
    relSrcEnds: null,
    isLinear: null,
  }
}

function buildChunkSearchDataGeneral(
  chunk: VNextSyntaxChunk,
  source: SourceSnapshot,
  baseOff: Utf16Offset,
  winStr: string | null,
  winStart: number,
  normalizeText?: (text: string) => string,
): ChunkSearchData {
  const cols = readChunkColumnsInternal(chunk)
  const { kindIds, startDelta, width, syntheticTexts } = cols
  const n = chunk.rowCount
  const chunkEnd = baseOff + chunk.utf16Width

  let chunkSlice: string | null = null
  const sliceBase = winStr !== null ? baseOff - winStart : 0
  let pLen = 0
  let runCount = 0
  let textLen = 0
  let allLinear = true

  const getSlice = (relStart: number, relEnd: number): string => {
    if (winStr !== null) return winStr.slice(sliceBase + relStart, sliceBase + relEnd)
    if (chunkSlice === null) chunkSlice = source.slice(baseOff, chunkEnd)
    return chunkSlice.slice(relStart, relEnd)
  }

  for (let i = 0; i < n; i++) {
    const kid = kindIds[i]
    if (kid !== KID_TEXT && kid !== KID_SPACING && kid !== KID_EMPTY_LINE) continue
    const w = width[i]
    if (w <= 0) continue
    const relStart = startDelta[i]

    if (kid === KID_SPACING || kid === KID_EMPTY_LINE) {
      const piece = w === 1 ? '\n' : getSlice(relStart, relStart + w)
      const lin = piece.length === w
      if (lin && runCount > 0 && scratchLin[runCount - 1] === 1 && scratchSEnds[runCount - 1] === relStart) {
        scratchPieces[pLen++] = piece
        textLen += piece.length
        scratchTEnds[runCount - 1] = textLen
        scratchSEnds[runCount - 1] = relStart + w
      } else {
        if (runCount === scratchRunCap) growScratchRuns(runCount + 1)
        scratchPieces[pLen++] = piece
        textLen += piece.length
        scratchTEnds[runCount] = textLen
        scratchSStarts[runCount] = relStart
        scratchSEnds[runCount] = relStart + w
        scratchLin[runCount] = lin ? 1 : 0
        if (!lin) allLinear = false
        runCount++
      }
      continue
    }

    const syn = syntheticTexts?.get(i)
    const seg = syn !== undefined ? syn : getSlice(relStart, relStart + w)
    if (seg.length === 0) continue

    if (!normalizeText || !hasNonAscii(seg)) {
      const lin = seg.length === w
      if (syn === undefined && lin && runCount > 0 && scratchLin[runCount - 1] === 1 && scratchSEnds[runCount - 1] === relStart) {
        scratchPieces[pLen++] = seg
        textLen += seg.length
        scratchTEnds[runCount - 1] = textLen
        scratchSEnds[runCount - 1] = relStart + w
      } else {
        if (runCount === scratchRunCap) growScratchRuns(runCount + 1)
        scratchPieces[pLen++] = seg
        textLen += seg.length
        scratchTEnds[runCount] = textLen
        scratchSStarts[runCount] = relStart
        scratchSEnds[runCount] = relStart + w
        scratchLin[runCount] = lin ? 1 : 0
        if (!lin) allLinear = false
        runCount++
      }
      continue
    }

    // Non-ASCII leaf with Unicode normalizer: merge consecutive 1:1 code units into linear runs
    let linearText = ''
    let linearSrcStart = relStart
    let off = 0

    const flushLinear = (curRelSrcEnd: number): void => {
      if (linearText.length === 0) return
      if (runCount === scratchRunCap) growScratchRuns(runCount + 1)
      scratchPieces[pLen++] = linearText
      textLen += linearText.length
      scratchTEnds[runCount] = textLen
      scratchSStarts[runCount] = linearSrcStart
      scratchSEnds[runCount] = curRelSrcEnd
      scratchLin[runCount] = 1
      runCount++
      linearText = ''
    }

    for (const cp of seg) {
      const cpLen = cp.length
      const plain = cpLen === 1 && cp.charCodeAt(0) < 128 ? cp : normalizeText(cp)
      if (plain.length === cpLen) {
        if (linearText.length === 0) linearSrcStart = relStart + off
        linearText += plain
      } else {
        flushLinear(relStart + off)
        if (plain.length > 0) {
          if (runCount === scratchRunCap) growScratchRuns(runCount + 1)
          scratchPieces[pLen++] = plain
          textLen += plain.length
          scratchTEnds[runCount] = textLen
          scratchSStarts[runCount] = relStart + off
          scratchSEnds[runCount] = relStart + off + cpLen
          scratchLin[runCount] = 0
          allLinear = false
          runCount++
        }
      }
      off += cpLen
    }
    flushLinear(relStart + off)
  }

  if (textLen === 0) {
    scratchPieces.length = 0
    return EMPTY_CHUNK_DATA
  }

  scratchPieces.length = pLen
  const joined = pLen === 1 ? scratchPieces[0] : scratchPieces.join('')
  scratchPieces.length = 0

  const rawMask = computeCharMaskWithUpper(joined)
  const hasUpperOrNonAscii = (rawMask & UPPER_ASCII_BIT) !== 0
  const charMask = rawMask & 0x7fffffff

  let runs: Uint16Array | Int32Array
  let runOffset = 0
  if (allLinear && textLen <= 0xffff && chunk.utf16Width <= 0xffff) {
    const alloc = allocSlabU16(runCount << 1)
    runs = alloc.slab
    runOffset = alloc.offset
    for (let i = 0; i < runCount; i++) {
      runs[runOffset + (i << 1)] = scratchTEnds[i]
      runs[runOffset + (i << 1) + 1] = scratchSStarts[i]
    }
  } else {
    const packed = new Int32Array(runCount << 1)
    for (let i = 0; i < runCount; i++) {
      packed[i << 1] = scratchTEnds[i]
      packed[(i << 1) + 1] = scratchSStarts[i]
    }
    runs = packed
  }

  const f0 = joined.charCodeAt(0)
  const l0 = joined.charCodeAt(joined.length - 1)
  return {
    text: joined,
    lower: hasUpperOrNonAscii ? null : joined,
    length: joined.length,
    charMask,
    firstLowChar: f0 < 128 ? LOWER_ASCII_LUT[f0] : joined[0].toLowerCase().charCodeAt(0),
    lastLowChar: l0 < 128 ? LOWER_ASCII_LUT[l0] : joined[joined.length - 1].toLowerCase().charCodeAt(0),
    runCount,
    runs,
    runOffset,
    relSrcEnds: allLinear ? null : scratchSEnds.slice(0, runCount),
    isLinear: allLinear ? null : scratchLin.slice(0, runCount),
  }
}

function ensureChunkText(data: ChunkSearchData, source: SourceSnapshot, baseOff: Utf16Offset): string {
  if (data.text !== null) return data.text
  const rc = data.runCount
  if (rc === 0) {
    data.text = ''
    return ''
  }
  const runs = data.runs
  const ro = data.runOffset
  const lastTEnd = runs[ro + ((rc - 1) << 1)]
  const prevTEnd = rc > 1 ? runs[ro + ((rc - 2) << 1)] : 0
  const lastSrcEnd = runs[ro + ((rc - 1) << 1) + 1] + (lastTEnd - prevTEnd)
  const chunkSlice = source.slice(baseOff, baseOff + lastSrcEnd)
  let tPrev = 0
  let acc = ''
  for (let i = 0; i < rc; i++) {
    const tEnd = runs[ro + (i << 1)]
    const sStart = runs[ro + (i << 1) + 1]
    acc += chunkSlice.slice(sStart, sStart + (tEnd - tPrev))
    tPrev = tEnd
  }
  data.text = acc
  return acc
}

function ensureChunkLower(data: ChunkSearchData): string {
  if (data.lower !== null) return data.lower
  const low = data.text!.toLowerCase()
  data.lower = low
  return low
}

/** Find run index for `textOffset` (`side === 'start'` -> first run with textEnd > off; `'end'` -> textEnd >= off). */
function findRunIndex(
  data: ChunkSearchData,
  offset: number,
  side: 'start' | 'end',
  hintLo = 0,
): number {
  const n = data.runCount
  if (n === 0) return -1
  const runs = data.runs
  const ro = data.runOffset

  // Fast monotonic scan from previous match hint (avoids log(R) binary search on dense hits)
  if (hintLo >= 0 && hintLo < n) {
    const curEnd = runs[ro + (hintLo << 1)]
    const prevEnd = hintLo === 0 ? -1 : runs[ro + ((hintLo - 1) << 1)]
    if (side === 'start') {
      if (curEnd > offset && (hintLo === 0 || prevEnd <= offset)) return hintLo
      if (hintLo + 1 < n && curEnd <= offset && runs[ro + ((hintLo + 1) << 1)] > offset) return hintLo + 1
    } else {
      if (curEnd >= offset && (hintLo === 0 || prevEnd < offset)) return hintLo
      if (hintLo + 1 < n && curEnd < offset && runs[ro + ((hintLo + 1) << 1)] >= offset) return hintLo + 1
    }
  }

  let lo = hintLo > 0 && (side === 'start' ? runs[ro + ((hintLo - 1) << 1)] <= offset : runs[ro + ((hintLo - 1) << 1)] < offset) ? hintLo : 0
  let hi = n
  if (side === 'start') {
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (runs[ro + (mid << 1)] <= offset) lo = mid + 1
      else hi = mid
    }
  } else {
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (runs[ro + (mid << 1)] < offset) lo = mid + 1
      else hi = mid
    }
  }
  return lo < n ? lo : n - 1
}

function mapRunOffset(
  data: ChunkSearchData,
  runIdx: number,
  offset: number,
  side: 'start' | 'end',
): number {
  const runs = data.runs
  const ro = data.runOffset
  const isLin = data.isLinear
  if (isLin === null || isLin[runIdx] === 1) {
    const tStart = runIdx === 0 ? 0 : runs[ro + ((runIdx - 1) << 1)]
    const tEnd = runs[ro + (runIdx << 1)]
    const clamped = offset <= tStart ? tStart : offset >= tEnd ? tEnd : offset
    return runs[ro + (runIdx << 1) + 1] + (clamped - tStart)
  }
  return side === 'start' ? runs[ro + (runIdx << 1) + 1] : data.relSrcEnds![runIdx]
}

// ─── Raw `inMarkup` Zero-Flatten Search ──────────────────────────────────────

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function literalIndexOfAll(
  haystack: string,
  query: string,
  matchCase: boolean,
  ciPattern: RegExp | null,
  baseOff: number,
  limitEnd: number,
  minStart: number,
  out: VNextSearchMatch[],
): number {
  const qLen = query.length
  if (qLen === 0 || haystack.length < qLen) return minStart

  if (matchCase) {
    let pos = haystack.indexOf(query, 0)
    while (pos !== -1) {
      const absStart = baseOff + pos
      const absEnd = absStart + qLen
      if (absStart >= minStart) {
        if (absStart >= limitEnd) break
        out.push({ start: absStart, end: absEnd })
        minStart = absEnd
      }
      pos = haystack.indexOf(query, pos + qLen)
    }
    return minStart
  }

  // Use V8's compiled SIMD/Boyer-Moore RegExp directly — zero 12MB .toLowerCase() allocation!
  if (ciPattern !== null) {
    ciPattern.lastIndex = 0
    for (let hit = ciPattern.exec(haystack); hit; hit = ciPattern.exec(haystack)) {
      if (!hit[0]) {
        ciPattern.lastIndex += 1
        continue
      }
      const absStart = baseOff + hit.index
      const absEnd = absStart + hit[0].length
      if (absStart >= minStart) {
        if (absStart >= limitEnd) break
        out.push({ start: absStart, end: absEnd })
        minStart = absEnd
      }
    }
    return minStart
  }
  return minStart
}

function findInMarkup(
  source: SourceSnapshot,
  query: string,
  matchCase: boolean,
): VNextSearchMatch[] {
  const totalLen = source.utf16Length
  if (!query || totalLen < query.length) return []
  const out: VNextSearchMatch[] = []
  const reader = source.reader

  let ciPattern: RegExp | null = null
  if (!matchCase) {
    try {
      ciPattern = new RegExp(escapeRegExp(query), 'gi')
    } catch {
      return out
    }
  }

  // Zero-copy fast path on flat strings (both case-sensitive and zero-alloc case-insensitive!)
  if (typeof reader === 'string') {
    literalIndexOfAll(reader, query, matchCase, ciPattern, 0, totalLen, 0, out)
    return out
  }

  // Zero-flatten 256KB windowed search (never materializes EditedText and zero .toLowerCase() copy)
  const WINDOW = 262_144
  const overlap = Math.max(0, query.length - 1)
  let minStart = 0
  for (let start = 0; start < totalLen; start += WINDOW) {
    const end = Math.min(totalLen, start + WINDOW + overlap)
    const slice = source.slice(start, end)
    const limitEnd = end < totalLen ? start + WINDOW : totalLen
    minStart = literalIndexOfAll(slice, query, matchCase, ciPattern, start, limitEnd, minStart, out)
    if (end >= totalLen) break
  }
  return out
}

// ─── O(log N) Text-Leaf Collector for Tag-Preserving Replacement ─────────────

function collectTextRunsInRange(
  snapshot: VNextSyntaxSnapshot,
  rangeStart: Utf16Offset,
  rangeEnd: Utf16Offset,
): VNextSearchMatch[] {
  if (rangeEnd <= rangeStart) return []
  const runs: VNextSearchMatch[] = []

  const walk = (
    item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk,
    baseOff: Utf16Offset,
  ): void => {
    const itemEnd = baseOff + item.utf16Width
    if (itemEnd <= rangeStart || baseOff >= rangeEnd) return

    if (item.kind === 'branch') {
      let off = baseOff
      const kids = item.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        const cEnd = off + c.utf16Width
        if (cEnd > rangeStart && off < rangeEnd) walk(c, off)
        off = cEnd
        if (off >= rangeEnd) break
      }
      return
    }

    if (item.kind === 'container') {
      const bodyStart = baseOff + item.leading
      const bodyEnd = itemEnd - item.trailing
      if (bodyEnd > rangeStart && bodyStart < rangeEnd) {
        walk(item.body, bodyStart)
      }
      return
    }

    const cols = readChunkColumnsInternal(item)
    const { kindIds, startDelta, width } = cols
    const n = item.rowCount
    for (let i = 0; i < n; i++) {
      const kid = kindIds[i]
      if (kid !== KID_TEXT && kid !== KID_SPACING && kid !== KID_EMPTY_LINE) continue
      const s = baseOff + startDelta[i]
      if (s >= rangeEnd) break
      const e = s + width[i]
      if (e <= rangeStart) continue
      const from = rangeStart > s ? rangeStart : s
      const to = rangeEnd < e ? rangeEnd : e
      if (from < to) runs.push({ start: from, end: to })
    }
  }

  walk(snapshot.root.body, 0)
  return runs
}

// ─── Chunk-Streaming Tag-Aware Search Core ───────────────────────────────────

interface TailSegment {
  readonly data: ChunkSearchData
  readonly baseOff: Utf16Offset
  /** Start offset inside `data.text` (or `data.lower`). */
  readonly hayStart: number
  /** Number of characters contributed to `tailText`. */
  readonly len: number
}

interface SearchWalkState {
  readonly source: SourceSnapshot
  readonly totalLen: number
  readonly cache: WeakMap<VNextSyntaxChunk, ChunkSearchData> | null
  readonly normalizeText: ((text: string) => string) | undefined
  readonly matchCase: boolean
  readonly needle: string
  readonly needleLow: string
  readonly qLen: number
  readonly needleMask: number
  readonly needTail: boolean
  readonly maxTail: number
  readonly onMatch: ((start: Utf16Offset, end: Utf16Offset, singleLeaf: boolean) => void) | null
  readonly matchesOut: VNextSearchMatch[] | null
  // Sliding 256KB source window (loaded ONLY on chunk cache misses)
  winStart: number
  winEnd: number
  winStr: string
  winIsAscii: boolean
  // Lazy rolling boundary window
  tailMask: number
  tailLen: number
  singleTailData: ChunkSearchData | null
  singleTailBase: Utf16Offset
  singleTailStart: number
  multiTailSegs: TailSegment[] | null
}

function resolveTailStartOffset(segments: readonly TailSegment[], tailPos: number): Utf16Offset {
  let acc = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (tailPos < acc + seg.len) {
      const p = seg.hayStart + (tailPos - acc)
      const r = findRunIndex(seg.data, p, 'start', 0)
      return seg.baseOff + mapRunOffset(seg.data, r, p, 'start')
    }
    acc += seg.len
  }
  const last = segments[segments.length - 1]
  const p = last.hayStart + last.len - 1
  const r = findRunIndex(last.data, p, 'start', 0)
  return last.baseOff + mapRunOffset(last.data, r, p, 'start')
}

function getHaystack(data: ChunkSearchData, matchCase: boolean, source: SourceSnapshot, baseOff: Utf16Offset): string {
  return matchCase ? ensureChunkText(data, source, baseOff) : ensureChunkLower(data)
}

function materializeTailText(st: SearchWalkState): string {
  const mc = st.matchCase
  const src = st.source
  if (st.singleTailData !== null) {
    const h = getHaystack(st.singleTailData, mc, src, st.singleTailBase)
    return h.slice(st.singleTailStart, st.singleTailStart + st.tailLen)
  }
  if (st.multiTailSegs !== null) {
    let s = ''
    for (let i = 0; i < st.multiTailSegs.length; i++) {
      const seg = st.multiTailSegs[i]
      const h = getHaystack(seg.data, mc, src, seg.baseOff)
      s += h.slice(seg.hayStart, seg.hayStart + seg.len)
    }
    return s
  }
  return ''
}

function loadSourceWindowForMiss(st: SearchWalkState, baseOff: Utf16Offset, chunkEnd: Utf16Offset): void {
  const nextStart = baseOff
  const nextEnd = Math.min(st.totalLen, Math.max(chunkEnd, baseOff + SEARCH_WINDOW_BYTES))
  const str = st.source.slice(nextStart, nextEnd)
  st.winStart = nextStart
  st.winEnd = nextEnd
  st.winStr = str
  if (HAS_NODE_BUFFER && st.normalizeText === undefined && Buffer.byteLength(str, 'utf8') === str.length) {
    ensureWinBuf(str.length)
    winNodeBuf!.write(str, 0, 'latin1')
    st.winIsAscii = true
  } else {
    st.winIsAscii = false
  }
}

function getOrBuildChunkData(st: SearchWalkState, chunk: VNextSyntaxChunk, baseOff: Utf16Offset): ChunkSearchData {
  const wm = st.cache
  let data = wm === null ? (chunk._searchCache as ChunkSearchData | null) : (wm.get(chunk) ?? null)
  if (data !== null) return data

  const chunkW = chunk.utf16Width
  const chunkEnd = baseOff + chunkW
  if (chunkEnd > st.winEnd || baseOff < st.winStart) {
    loadSourceWindowForMiss(st, baseOff, chunkEnd)
  }

  if (st.winIsAscii && chunkW <= 0xffff) {
    const cols = readChunkColumnsInternal(chunk)
    if (cols.syntheticTexts == null || cols.syntheticTexts.size === 0) {
      data = !st.matchCase
        ? buildChunkSearchDataAsciiLower(chunk, cols, winBuf!, baseOff - st.winStart)
        : buildChunkSearchDataAsciiExact(chunk, cols, winBuf!, baseOff - st.winStart)
      if (wm === null) chunk._searchCache = data
      else wm.set(chunk, data)
      return data
    }
  }

  data = buildChunkSearchDataGeneral(chunk, st.source, baseOff, st.winStr, st.winStart, st.normalizeText)
  if (wm === null) chunk._searchCache = data
  else wm.set(chunk, data)
  return data
}

function processSearchChunk(st: SearchWalkState, chunk: VNextSyntaxChunk, baseOff: Utf16Offset): void {
  const data = getOrBuildChunkData(st, chunk, baseOff)
  const textLen = data.length
  if (textLen === 0) return

  const chunkMask = data.charMask
  const needleMask = st.needleMask
  const canMatchInChunk = (chunkMask & needleMask) === needleMask
  const canMatchBridge = st.needTail && st.tailLen > 0 && ((st.tailMask | chunkMask) & needleMask) === needleMask

  let inChunkPos = 0
  let hay: string | null = null
  const mc = st.matchCase
  const needle = st.needle
  const qLen = st.qLen
  const matchesOut = st.matchesOut
  const onMatch = st.onMatch

  if (canMatchBridge) {
    // O(1) zero-dereference 2-char seam guard using cached lowercased boundary chars!
    const headFirstLow = data.firstLowChar
    const tailLastLow =
      st.singleTailData !== null
        ? st.singleTailData.lastLowChar
        : st.multiTailSegs !== null && st.multiTailSegs.length > 0
          ? st.multiTailSegs[st.multiTailSegs.length - 1].data.lastLowChar
          : -1
    const nLow = st.needleLow
    let seamPossible = false
    for (let k = 1; k < qLen; k++) {
      if (nLow.charCodeAt(k) === headFirstLow && nLow.charCodeAt(k - 1) === tailLastLow) {
        seamPossible = true
        break
      }
    }
    if (seamPossible) {
      hay = getHaystack(data, mc, st.source, baseOff)
      const tailText = materializeTailText(st)
      const headLen = textLen < st.maxTail ? textLen : st.maxTail
      const bridge = tailText + hay.slice(0, headLen)
      const tailLen = st.tailLen
      let bPos = bridge.indexOf(needle, 0)
      while (bPos !== -1) {
        if (bPos >= tailLen) break
        const endInBridge = bPos + qLen
        if (endInBridge > tailLen) {
          const endInHay = endInBridge - tailLen
          const endRun = findRunIndex(data, endInHay, 'end', 0)
          let matchStart: Utf16Offset
          if (st.singleTailData !== null) {
            const p = st.singleTailStart + bPos
            const r = findRunIndex(st.singleTailData, p, 'start', 0)
            matchStart = st.singleTailBase + mapRunOffset(st.singleTailData, r, p, 'start')
          } else {
            matchStart = resolveTailStartOffset(st.multiTailSegs!, bPos)
          }
          const matchEnd = baseOff + mapRunOffset(data, endRun, endInHay, 'end')
          if (matchesOut !== null) matchesOut.push({ start: matchStart, end: matchEnd })
          else onMatch!(matchStart, matchEnd, false)
          inChunkPos = endInHay
        }
        bPos = bridge.indexOf(needle, bPos + qLen)
      }
    }
  }

  if (canMatchInChunk) {
    if (hay === null) {
      hay = getHaystack(data, mc, st.source, baseOff)
    }
    const nRuns = data.runCount
    const runs = data.runs
    const ro = data.runOffset
    const isLin = data.isLinear
    let runHint = 0
    let pos = hay.indexOf(needle, inChunkPos)
    while (pos !== -1) {
      const endPos = pos + qLen
      if (runHint + 8 < nRuns && runs[ro + ((runHint + 8) << 1)] <= pos) {
        runHint = findRunIndex(data, pos, 'start', runHint + 8)
      } else {
        while (runHint < nRuns && runs[ro + (runHint << 1)] <= pos) runHint++
      }
      const startRun = runHint < nRuns ? runHint : nRuns - 1
      const startRunEnd = runs[ro + (startRun << 1)]
      if (endPos <= startRunEnd && (isLin === null || isLin[startRun] === 1)) {
        const tStart = startRun === 0 ? 0 : runs[ro + ((startRun - 1) << 1)]
        const delta = baseOff + runs[ro + (startRun << 1) + 1] - tStart
        if (matchesOut !== null) matchesOut.push({ start: delta + pos, end: delta + endPos })
        else onMatch!(delta + pos, delta + endPos, true)
      } else {
        const endRun = findRunIndex(data, endPos, 'end', startRun)
        runHint = endRun
        const matchStart = baseOff + mapRunOffset(data, startRun, pos, 'start')
        const matchEnd = baseOff + mapRunOffset(data, endRun, endPos, 'end')
        if (matchesOut !== null) matchesOut.push({ start: matchStart, end: matchEnd })
        else onMatch!(matchStart, matchEnd, startRun === endRun)
      }
      inChunkPos = endPos
      pos = hay.indexOf(needle, endPos)
    }
  }

  // Update lazy tail pointers (ZERO allocations and ZERO string slicing in the common path!)
  if (st.needTail) {
    const remInHay = textLen - inChunkPos
    const maxTail = st.maxTail
    if (inChunkPos > 0 || remInHay >= maxTail) {
      const take = remInHay < maxTail ? remInHay : maxTail
      if (take <= 0) {
        st.tailLen = 0
        st.tailMask = 0
        st.singleTailData = null
        st.multiTailSegs = null
      } else {
        st.singleTailData = data
        st.singleTailBase = baseOff
        st.singleTailStart = textLen - take
        st.tailLen = take
        st.tailMask = chunkMask
        st.multiTailSegs = null
      }
    } else {
      const segs: TailSegment[] =
        st.multiTailSegs !== null
          ? st.multiTailSegs
          : st.singleTailData !== null
            ? [{ data: st.singleTailData, baseOff: st.singleTailBase, hayStart: st.singleTailStart, len: st.tailLen }]
            : []
      st.singleTailData = null
      segs.push({ data, baseOff, hayStart: 0, len: textLen })
      const combinedLen = st.tailLen + textLen
      if (combinedLen > maxTail) {
        let remDrop = combinedLen - maxTail
        const kept: TailSegment[] = []
        let nextMask = 0
        for (let i = 0; i < segs.length; i++) {
          const s = segs[i]
          if (remDrop >= s.len) {
            remDrop -= s.len
          } else if (remDrop > 0) {
            kept.push({ data: s.data, baseOff: s.baseOff, hayStart: s.hayStart + remDrop, len: s.len - remDrop })
            nextMask |= s.data.charMask
            remDrop = 0
          } else {
            kept.push(s)
            nextMask |= s.data.charMask
          }
        }
        st.multiTailSegs = kept
        st.tailLen = maxTail
        st.tailMask = nextMask
      } else {
        st.multiTailSegs = segs
        st.tailLen = combinedLen
        st.tailMask |= chunkMask
      }
    }
  }
}

function walkSearchTree(
  st: SearchWalkState,
  item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk,
  baseOff: Utf16Offset,
): void {
  if (item.kind === 'chunk') {
    processSearchChunk(st, item, baseOff)
    return
  }
  if (item.kind === 'container') {
    walkSearchTree(st, item.body, baseOff + item.leading)
    return
  }
  let off = baseOff
  const kids = item.children
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]
    walkSearchTree(st, c, off)
    off += c.utf16Width
  }
}

function streamTagAwareMatches(
  rev: VNextDocumentRevision,
  query: string,
  options: VNextSearchOptions,
  onMatch: ((
    start: Utf16Offset,
    end: Utf16Offset,
    singleLeaf: boolean,
  ) => void) | null,
  matchesOut: VNextSearchMatch[] | null = null,
): void {
  const normalizeText = options.normalizeText
  const normQuery = normalizeText && hasNonAscii(query) ? normalizeText(query) : query
  if (!normQuery) return

  const matchCase = Boolean(options.matchCase)
  const needle = matchCase ? normQuery : normQuery.toLowerCase()
  const qLen = needle.length
  if (qLen === 0) return

  let cache: WeakMap<VNextSyntaxChunk, ChunkSearchData> | null
  if (!normalizeText) {
    cache = null
  } else {
    let found = normalizedChunkSearchCaches.get(normalizeText)
    if (!found) {
      found = new WeakMap<VNextSyntaxChunk, ChunkSearchData>()
      normalizedChunkSearchCaches.set(normalizeText, found)
    }
    cache = found
  }

  const st: SearchWalkState = {
    source: rev.source,
    totalLen: rev.source.utf16Length,
    cache,
    normalizeText,
    matchCase,
    needle,
    needleLow: matchCase ? needle.toLowerCase() : needle,
    qLen,
    needleMask: computeCharMask(needle),
    needTail: qLen > 1,
    maxTail: qLen - 1,
    onMatch,
    matchesOut,
    winStart: 0,
    winEnd: 0,
    winStr: '',
    winIsAscii: false,
    tailMask: 0,
    tailLen: 0,
    singleTailData: null,
    singleTailBase: 0,
    singleTailStart: 0,
    multiTailSegs: null,
  }

  walkSearchTree(st, rev.syntax.root.body, 0)
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Find every match of `query` in `rev`, in document order, with zero global string flatten.
 */
export function findVNextMatches(
  rev: VNextDocumentRevision,
  query: string,
  options: VNextSearchOptions = {},
): VNextSearchMatch[] {
  if (!query) return []
  if (options.inMarkup) {
    return findInMarkup(rev.source, query, Boolean(options.matchCase))
  }
  const matches: VNextSearchMatch[] = []
  streamTagAwareMatches(rev, query, options, null, matches)
  return matches
}

/**
 * Plan minimal, tag-preserving UTF-16 edits to replace a single `match` in `rev` in O(log N).
 */
export function planVNextReplace(
  rev: VNextDocumentRevision,
  match: VNextSearchMatch,
  replacement: string,
  options: VNextSearchOptions = {},
): Utf16Edit[] {
  if (options.inMarkup) {
    return [{ start: match.start, end: match.end, insertedText: replacement }]
  }
  const runs = collectTextRunsInRange(rev.syntax, match.start, match.end)
  if (runs.length === 0) return []
  const edits: Utf16Edit[] = [
    { start: runs[0].start, end: runs[0].end, insertedText: replacement },
  ]
  for (let i = 1; i < runs.length; i++) {
    edits.push({ start: runs[i].start, end: runs[i].end, insertedText: '' })
  }
  return edits
}

/**
 * Plan tag-preserving UTF-16 edits to replace EVERY match of `query` in `rev` in one pass.
 */
export function planVNextReplaceAll(
  rev: VNextDocumentRevision,
  query: string,
  replacement: string,
  options: VNextSearchOptions = {},
): VNextReplaceAllPlan {
  if (!query) return { edits: [], replaced: 0 }

  if (options.inMarkup) {
    const matches = findInMarkup(rev.source, query, Boolean(options.matchCase))
    const edits = new Array<Utf16Edit>(matches.length)
    for (let i = 0; i < matches.length; i++) {
      edits[i] = { start: matches[i].start, end: matches[i].end, insertedText: replacement }
    }
    return { edits, replaced: matches.length }
  }

  const edits: Utf16Edit[] = []
  let replaced = 0
  streamTagAwareMatches(rev, query, options, (start, end, singleLeaf) => {
    replaced++
    if (singleLeaf) {
      edits.push({ start, end, insertedText: replacement })
    } else {
      const runs = collectTextRunsInRange(rev.syntax, start, end)
      if (runs.length > 0) {
        edits.push({ start: runs[0].start, end: runs[0].end, insertedText: replacement })
        for (let i = 1; i < runs.length; i++) {
          edits.push({ start: runs[i].start, end: runs[i].end, insertedText: '' })
        }
      }
    }
  })
  return { edits, replaced }
}
