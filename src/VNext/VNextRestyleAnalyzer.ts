/**
 * Quasar vNext — Cursor-Native Chunk & Snapshot Cached Restyle Analyzer
 *
 * Walks `VNextSyntaxSnapshot` + `VNextSourceSnapshot` directly via columnar
 * `readChunkColumnsInternal` (zero `GreenNode`, zero `RedNode`, zero `CompatRedView`)
 * and emits compact Data-Oriented `CompiledRemapIndex` TypedArrays:
 *  - Per-chunk `WeakMap<VNextSyntaxChunk, RelativeChunkCompiled>` caching (a 1-char edit
 *    re-scans ONLY the 1 modified chunk out of thousands, with zero JS finding-object clones!)
 *  - Single `source.slice` per chunk (eliminates hundreds of thousands of rope slice calls)
 *  - Per-snapshot `WeakMap<VNextSyntaxSnapshot, CompiledRemapIndex>` caching (theme
 *    switches do ZERO AST scanning and ZERO index rebuilding!)
 *  - Native `titleSubtree` reuse for rich box titles (zero `createDocumentRevision` reparse!)
 */

import type { SourceSnapshot, Utf16Offset } from './contracts'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText } from './SyntaxCursor'
import {
  readChunkColumnsInternal,
  type VNextChildBranch,
  type VNextContainerNode,
  type VNextSyntaxChunk,
  type VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import { VNextSourceSnapshot } from './SourceSnapshot'
import { GRADIENT_HEAD, locateGradientStops } from '../Utils/gradientAttribute'

type LocatedGradientStops = ReturnType<typeof locateGradientStops>
import {
  canonicalVNextStopHex,
  planVNextPaletteRemapFromIndex,
  scanVNextSymbolText,
  type CompiledRemapIndex,
  type VNextGradientTag,
  type VNextPalette,
  type VNextPaletteRemapOptions,
  type VNextRemapAction,
  type VNextSymbolRun,
} from './VNextRestyleCore'

const BOX_ACCENT_RE = /:(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})$/
const HEX_COLOR_RE = /^#(?:[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})$/

/**
 * Compact relative compiled entries cached per immutable `VNextSyntaxChunk`.
 * Stored in strict source order with relative offsets (0-based within the chunk)
 * and interned chunk-local value tables so merging thousands of chunks into a
 * snapshot `CompiledRemapIndex` does zero JS object cloning.
 */
interface RelativeChunkCompiled {
  readonly count: number
  readonly kinds: Uint8Array
  readonly relStarts: Int32Array
  readonly relEnds: Int32Array
  readonly valIds: Uint32Array
  readonly confs: Float64Array
  readonly distinctColorHex: readonly string[]
  readonly distinctGrads: readonly VNextGradientTag[]
  readonly distinctAccentHex: readonly string[]
  readonly distinctSymRuns: readonly VNextSymbolRun[]
  readonly distinctSepTexts: readonly string[]
}

const EMPTY_CHUNK_COMPILED: RelativeChunkCompiled = {
  count: 0,
  kinds: new Uint8Array(0),
  relStarts: new Int32Array(0),
  relEnds: new Int32Array(0),
  valIds: new Uint32Array(0),
  confs: new Float64Array(0),
  distinctColorHex: [],
  distinctGrads: [],
  distinctAccentHex: [],
  distinctSymRuns: [],
  distinctSepTexts: [],
}

const chunkCompiledCache = new WeakMap<VNextSyntaxChunk, RelativeChunkCompiled>()
const snapshotCompiledCache = new WeakMap<VNextSyntaxSnapshot, CompiledRemapIndex>()

// Small bounded cache for parsed gradient attribute stops (relative to attribute start)
const GRADIENT_STOPS_CACHE = new Map<string, LocatedGradientStops>()
const MAX_GRADIENT_STOPS_CACHE = 4096

function locateGradientStopsCached(attribute: string): LocatedGradientStops {
  let stops = GRADIENT_STOPS_CACHE.get(attribute)
  if (stops !== undefined) return stops
  stops = locateGradientStops(attribute)
  if (GRADIENT_STOPS_CACHE.size >= MAX_GRADIENT_STOPS_CACHE) GRADIENT_STOPS_CACHE.clear()
  GRADIENT_STOPS_CACHE.set(attribute, stops)
  return stops
}

// Module-level reusable scratch buffers for scanning a single chunk into RelativeChunkCompiled
let scCap = 256
let scKinds = new Uint8Array(scCap)
let scStarts = new Int32Array(scCap)
let scEnds = new Int32Array(scCap)
let scValIds = new Uint32Array(scCap)
let scConfs = new Float64Array(scCap)

function ensureScratchCap(needed: number): void {
  if (needed <= scCap) return
  let next = scCap << 1
  while (next < needed) next <<= 1
  const nk = new Uint8Array(next); nk.set(scKinds); scKinds = nk
  const ns = new Int32Array(next); ns.set(scStarts); scStarts = ns
  const ne = new Int32Array(next); ne.set(scEnds); scEnds = ne
  const nv = new Uint32Array(next); nv.set(scValIds); scValIds = nv
  const nc = new Float64Array(next); nc.set(scConfs); scConfs = nc
  scCap = next
}

interface ChunkBuilderState {
  count: number
  prevStart: number
  sorted: boolean
  distinctColorHex: string[]
  distinctGrads: VNextGradientTag[]
  distinctAccentHex: string[]
  distinctSymRuns: VNextSymbolRun[]
  distinctSepTexts: string[]
}

function internStringLinear(arr: string[], val: string): number {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === val) return i
  }
  const id = arr.length
  arr.push(val)
  return id
}

function internGradLinear(arr: VNextGradientTag[], attribute: string, stops: LocatedGradientStops): number {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i].attribute === attribute) return i
  }
  const id = arr.length
  // `stops` from `locateGradientStops` are already 0-based relative to `attribute`,
  // matching `attributeStart: 0` in `planVNextPaletteRemapFromIndex`.
  arr.push({
    attribute,
    attributeStart: 0,
    attributeEnd: attribute.length,
    stops,
    confidence: 1,
  })
  return id
}

function internSymRunLinear(arr: VNextSymbolRun[], run: VNextSymbolRun): number {
  const text = run.text
  for (let i = 0; i < arr.length; i++) {
    if (arr[i].text === text) return i
  }
  const id = arr.length
  arr.push(run)
  return id
}

function pushEntry(
  st: ChunkBuilderState,
  kind: number,
  start: number,
  end: number,
  valId: number,
  conf: number,
): void {
  const i = st.count
  if (i >= scCap) ensureScratchCap(i + 1)
  if (start < st.prevStart) st.sorted = false
  st.prevStart = start
  scKinds[i] = kind
  scStarts[i] = start
  scEnds[i] = end
  scValIds[i] = valId
  scConfs[i] = conf
  st.count = i + 1
}

function finalizeBuilderState(st: ChunkBuilderState): RelativeChunkCompiled {
  const n = st.count
  if (n === 0) return EMPTY_CHUNK_COMPILED
  const kinds = new Uint8Array(n)
  const relStarts = new Int32Array(n)
  const relEnds = new Int32Array(n)
  const valIds = new Uint32Array(n)
  const confs = new Float64Array(n)

  if (st.sorted) {
    kinds.set(scKinds.subarray(0, n))
    relStarts.set(scStarts.subarray(0, n))
    relEnds.set(scEnds.subarray(0, n))
    valIds.set(scValIds.subarray(0, n))
    confs.set(scConfs.subarray(0, n))
  } else {
    const order = new Int32Array(n)
    for (let i = 0; i < n; i++) order[i] = i
    order.sort((a, b) => scStarts[a] - scStarts[b])
    for (let i = 0; i < n; i++) {
      const src = order[i]
      kinds[i] = scKinds[src]
      relStarts[i] = scStarts[src]
      relEnds[i] = scEnds[src]
      valIds[i] = scValIds[src]
      confs[i] = scConfs[src]
    }
  }

  return {
    count: n,
    kinds,
    relStarts,
    relEnds,
    valIds,
    confs,
    distinctColorHex: st.distinctColorHex,
    distinctGrads: st.distinctGrads,
    distinctAccentHex: st.distinctAccentHex,
    distinctSymRuns: st.distinctSymRuns,
    distinctSepTexts: st.distinctSepTexts,
  }
}

const tmpSyms: VNextSymbolRun[] = []
const tmpSeps: VNextSymbolRun[] = []

function scanTextIntoBuilder(text: string, relStart: number, st: ChunkBuilderState): void {
  tmpSyms.length = 0
  tmpSeps.length = 0
  scanVNextSymbolText(text, relStart, tmpSyms, tmpSeps)
  const sLen = tmpSyms.length
  const pLen = tmpSeps.length
  if (sLen === 0 && pLen === 0) return
  // Merge in source order while pushing
  let is = 0
  let ip = 0
  while (is < sLen && ip < pLen) {
    if (tmpSyms[is].start <= tmpSeps[ip].start) {
      const r = tmpSyms[is++]
      pushEntry(st, 3, r.start, r.end, internSymRunLinear(st.distinctSymRuns, r), r.confidence)
    } else {
      const r = tmpSeps[ip++]
      pushEntry(st, 4, r.start, r.end, internStringLinear(st.distinctSepTexts, r.text), r.confidence)
    }
  }
  while (is < sLen) {
    const r = tmpSyms[is++]
    pushEntry(st, 3, r.start, r.end, internSymRunLinear(st.distinctSymRuns, r), r.confidence)
  }
  while (ip < pLen) {
    const r = tmpSeps[ip++]
    pushEntry(st, 4, r.start, r.end, internStringLinear(st.distinctSepTexts, r.text), r.confidence)
  }
}

function scanSnapshotIntoBuilder(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  dialectConfig: VNextDocumentRevision['dialectConfig'],
  baseOff: number,
  st: ChunkBuilderState,
): void {
  const kinds = snapshot.kinds
  const walk = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, relBase: Utf16Offset): void => {
    if (item.kind === 'chunk') {
      scanChunkRowsIntoBuilder(item, source, kinds, dialectConfig, relBase, baseOff + relBase, st)
      return
    }
    if (item.kind === 'container') {
      const kind = kinds[item.kindId]
      if (kind === 'code' || kind === 'image') return
      const leading = item.leading
      const emitOff = baseOff + relBase
      if (kind === 'color' && leading > 0) {
        const rawAttr = item.attrText ?? extractSourceAttrText(source, relBase, leading)
        const val = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1).trim() : rawAttr.trim()) : ''
        if (HEX_COLOR_RE.test(val)) {
          const hex = canonicalVNextStopHex(val)
          pushEntry(st, 0, emitOff, emitOff + leading, internStringLinear(st.distinctColorHex, hex), 1)
        }
      } else if (kind === 'gradient' && leading > 0) {
        const opener = source.slice(relBase, relBase + leading)
        scanGradientOpenerIntoBuilder(opener, emitOff, st)
      } else if ((kind === 'box' || kind === 'boxw' || kind === 'spoilerbox') && leading > 0) {
        const opener = source.slice(relBase, relBase + leading)
        scanBoxOpenerIntoBuilder(opener, emitOff, item.titleSubtree, dialectConfig, st)
      }
      walk(item.body, relBase + leading)
      return
    }
    let off = relBase
    for (let i = 0; i < item.children.length; i++) {
      const c = item.children[i]
      walk(c, off)
      off += c.utf16Width
    }
  }
  walk(snapshot.root, 0)
}

function scanGradientOpenerIntoBuilder(opener: string, relStart: number, st: ChunkBuilderState): void {
  const head = GRADIENT_HEAD.exec(opener)
  if (!head || !opener.endsWith(']')) return
  const headLen = head[0].length
  const attribute = opener.slice(headLen, -1)
  const stops = locateGradientStopsCached(attribute)
  if (stops.length === 0) return
  const attrStart = relStart + headLen
  const vid = internGradLinear(st.distinctGrads, attribute, stops)
  pushEntry(st, 1, attrStart, attrStart + attribute.length, vid, 1)
}

function scanBoxOpenerIntoBuilder(
  opener: string,
  relStart: number,
  titleSubtree: VNextSyntaxSnapshot | undefined,
  dialectConfig: VNextDocumentRevision['dialectConfig'],
  st: ChunkBuilderState,
): void {
  const eq = opener.indexOf('=')
  if (eq === -1 || eq >= opener.length - 1) return
  const titleStart = relStart + eq + 1
  const titleRaw = opener.slice(eq + 1, opener.length - 1)
  if (titleRaw.length === 0) return
  const accent = BOX_ACCENT_RE.exec(titleRaw)
  if (accent !== null) {
    const accentStart = titleStart + accent.index + 1
    const accentEnd = accentStart + accent[1].length
    const hex = canonicalVNextStopHex(accent[1])
    pushEntry(st, 2, accentStart, accentEnd, internStringLinear(st.distinctAccentHex, hex), 1)
  }
  if (titleRaw.indexOf('[') === -1) {
    scanTextIntoBuilder(titleRaw, titleStart, st)
  } else if (titleSubtree !== undefined && titleSubtree.utf16Width === titleRaw.length) {
    scanSnapshotIntoBuilder(titleSubtree, VNextSourceSnapshot.fromString(titleRaw), dialectConfig, titleStart, st)
  } else {
    const subRev = createDocumentRevision(titleRaw, dialectConfig)
    scanSnapshotIntoBuilder(subRev.syntax, subRev.source, dialectConfig, titleStart, st)
  }
}

function scanChunkRowsIntoBuilder(
  chunk: VNextSyntaxChunk,
  source: SourceSnapshot,
  kinds: readonly string[],
  dialectConfig: VNextDocumentRevision['dialectConfig'],
  chunkSrcBase: number,
  emitBase: number,
  st: ChunkBuilderState,
): void {
  const chunkText = source.slice(chunkSrcBase, chunkSrcBase + chunk.utf16Width)
  const cols = readChunkColumnsInternal(chunk)
  const cKinds = cols.kindIds
  const cStart = cols.startDelta
  const cWidth = cols.width
  const cLead = cols.leading
  const cSub = cols.subtreeSize
  const cAttr = cols.attrTexts
  const cTitle = cols.titleSubtrees
  const n = chunk.rowCount

  for (let s = 0; s < n; s++) {
    const kind = kinds[cKinds[s]]
    if (kind === 'code' || kind === 'image') {
      s += cSub[s] - 1
      continue
    }
    const relStart = cStart[s]
    const leading = cLead[s]

    if (kind === 'color' && leading > 0) {
      let val: string
      const cachedAttr = cAttr?.get(s)
      if (cachedAttr !== undefined) {
        val = cachedAttr.startsWith('=') ? cachedAttr.slice(1).trim() : cachedAttr.trim()
      } else {
        const end = relStart + leading - 1
        const eq = chunkText.indexOf('=', relStart)
        val = eq !== -1 && eq < end ? chunkText.slice(eq + 1, end).trim() : ''
      }
      if (HEX_COLOR_RE.test(val)) {
        const hex = canonicalVNextStopHex(val)
        pushEntry(st, 0, emitBase + relStart, emitBase + relStart + leading, internStringLinear(st.distinctColorHex, hex), 1)
      }
      continue
    }

    if (kind === 'gradient' && leading > 0) {
      const opener = chunkText.slice(relStart, relStart + leading)
      scanGradientOpenerIntoBuilder(opener, emitBase + relStart, st)
      continue
    }

    if (kind === 'text') {
      const w = cWidth[s]
      if (w > 0) {
        scanTextIntoBuilder(chunkText.slice(relStart, relStart + w), emitBase + relStart, st)
      }
      continue
    }

    if ((kind === 'box' || kind === 'boxw' || kind === 'spoilerbox') && leading > 0) {
      const opener = chunkText.slice(relStart, relStart + leading)
      scanBoxOpenerIntoBuilder(opener, emitBase + relStart, cTitle?.get(s), dialectConfig, st)
    }
  }
}

function scanChunkToCompiled(
  chunk: VNextSyntaxChunk,
  source: SourceSnapshot,
  kinds: readonly string[],
  dialectConfig: VNextDocumentRevision['dialectConfig'],
  chunkSrcBase: number,
): RelativeChunkCompiled {
  const st: ChunkBuilderState = {
    count: 0,
    prevStart: -1,
    sorted: true,
    distinctColorHex: [],
    distinctGrads: [],
    distinctAccentHex: [],
    distinctSymRuns: [],
    distinctSepTexts: [],
  }
  scanChunkRowsIntoBuilder(chunk, source, kinds, dialectConfig, chunkSrcBase, 0, st)
  return finalizeBuilderState(st)
}

function scanContainerOpenerToCompiled(
  item: VNextContainerNode,
  kind: string,
  source: SourceSnapshot,
  dialectConfig: VNextDocumentRevision['dialectConfig'],
  relBase: number,
): RelativeChunkCompiled {
  const leading = item.leading
  if (leading <= 0) return EMPTY_CHUNK_COMPILED
  if (kind !== 'color' && kind !== 'gradient' && kind !== 'box' && kind !== 'boxw' && kind !== 'spoilerbox') {
    return EMPTY_CHUNK_COMPILED
  }
  const st: ChunkBuilderState = {
    count: 0,
    prevStart: -1,
    sorted: true,
    distinctColorHex: [],
    distinctGrads: [],
    distinctAccentHex: [],
    distinctSymRuns: [],
    distinctSepTexts: [],
  }
  if (kind === 'color') {
    const rawAttr = item.attrText ?? extractSourceAttrText(source, relBase, leading)
    const val = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1).trim() : rawAttr.trim()) : ''
    if (HEX_COLOR_RE.test(val)) {
      const hex = canonicalVNextStopHex(val)
      pushEntry(st, 0, 0, leading, internStringLinear(st.distinctColorHex, hex), 1)
    }
  } else if (kind === 'gradient') {
    const opener = source.slice(relBase, relBase + leading)
    scanGradientOpenerIntoBuilder(opener, 0, st)
  } else {
    const opener = source.slice(relBase, relBase + leading)
    scanBoxOpenerIntoBuilder(opener, 0, item.titleSubtree, dialectConfig, st)
  }
  return finalizeBuilderState(st)
}

interface CompiledSegment {
  readonly data: RelativeChunkCompiled
  readonly baseOff: number
}

// Reusable tiny per-chunk value ID remap scratch arrays
let tmpCMap = new Uint32Array(32)
let tmpGMap = new Uint32Array(32)
let tmpAMap = new Uint32Array(32)
let tmpSMap = new Uint32Array(32)
let tmpPMap = new Uint32Array(32)

function ensureU32(arr: Uint32Array<ArrayBuffer>, len: number): Uint32Array<ArrayBuffer> {
  if (arr.length >= len) return arr
  let next = arr.length << 1
  while (next < len) next <<= 1
  return new Uint32Array(next)
}

function copySegmentIntoSnapshotIndex(
  seg: RelativeChunkCompiled,
  baseOff: number,
  outOff: number,
  outKinds: Uint8Array,
  outStarts: Int32Array,
  outEnds: Int32Array,
  outValIds: Uint32Array,
  outConfs: Float64Array,
  cMap: Uint32Array,
  gMap: Uint32Array,
  aMap: Uint32Array,
  sMap: Uint32Array,
  pMap: Uint32Array,
): void {
  const n = seg.count
  const sk = seg.kinds
  const ss = seg.relStarts
  const se = seg.relEnds
  const sv = seg.valIds
  const sc = seg.confs
  outKinds.set(sk, outOff)
  outConfs.set(sc, outOff)
  for (let i = 0; i < n; i++) {
    const d = outOff + i
    outStarts[d] = baseOff + ss[i]
    outEnds[d] = baseOff + se[i]
    const k = sk[i]
    const vid = sv[i]
    outValIds[d] = k === 0 ? cMap[vid] : k === 1 ? gMap[vid] : k === 2 ? aMap[vid] : k === 3 ? sMap[vid] : pMap[vid]
  }
}

function buildCompiledIndexForSnapshot(rev: VNextDocumentRevision): CompiledRemapIndex {
  const snapshot = rev.syntax
  const source = rev.source
  const dialectConfig = rev.dialectConfig
  const kinds = snapshot.kinds

  const segments: CompiledSegment[] = []
  let totalCount = 0

  const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, relBase: Utf16Offset): void => {
    if (item.kind === 'chunk') {
      let rel = chunkCompiledCache.get(item)
      if (rel === undefined) {
        rel = scanChunkToCompiled(item, source, kinds, dialectConfig, relBase)
        chunkCompiledCache.set(item, rel)
      }
      if (rel.count > 0) {
        segments.push({ data: rel, baseOff: relBase })
        totalCount += rel.count
      }
      return
    }
    if (item.kind === 'container') {
      const kind = kinds[item.kindId]
      if (kind === 'code' || kind === 'image') return
      const openerCompiled = scanContainerOpenerToCompiled(item, kind, source, dialectConfig, relBase)
      if (openerCompiled.count > 0) {
        segments.push({ data: openerCompiled, baseOff: relBase })
        totalCount += openerCompiled.count
      }
      visit(item.body, relBase + item.leading)
      return
    }
    let off = relBase
    const children = item.children
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      visit(c, off)
      off += c.utf16Width
    }
  }

  visit(snapshot.root, 0)

  if (totalCount === 0) {
    return {
      count: 0,
      kinds: new Uint8Array(0),
      starts: new Int32Array(0),
      ends: new Int32Array(0),
      valIds: new Uint32Array(0),
      confs: new Float64Array(0),
      distinctColorHex: [],
      distinctGrads: [],
      distinctAccentHex: [],
      distinctSymRuns: [],
      distinctSymTexts: [],
      distinctSepTexts: [],
      hasColors: false,
      hasGrads: false,
      hasAccents: false,
      hasSyms: false,
      hasSeps: false,
    }
  }

  const outKinds = new Uint8Array(totalCount)
  const outStarts = new Int32Array(totalCount)
  const outEnds = new Int32Array(totalCount)
  const outValIds = new Uint32Array(totalCount)
  const outConfs = new Float64Array(totalCount)

  const distinctColorHex: string[] = []
  const colorIdMap = new Map<string, number>()
  const distinctGrads: VNextGradientTag[] = []
  const gradIdMap = new Map<string, number>()
  const distinctAccentHex: string[] = []
  const accentIdMap = new Map<string, number>()
  const distinctSymRuns: VNextSymbolRun[] = []
  const distinctSymTexts: string[] = []
  const symIdMap = new Map<string, number>()
  const distinctSepTexts: string[] = []
  const sepIdMap = new Map<string, number>()

  let outOff = 0
  for (let si = 0; si < segments.length; si++) {
    const seg = segments[si].data
    const dc = seg.distinctColorHex
    if (dc.length > 0) {
      tmpCMap = ensureU32(tmpCMap, dc.length)
      for (let i = 0; i < dc.length; i++) {
        const hex = dc[i]
        let id = colorIdMap.get(hex)
        if (id === undefined) { id = distinctColorHex.length; distinctColorHex.push(hex); colorIdMap.set(hex, id) }
        tmpCMap[i] = id
      }
    }
    const dg = seg.distinctGrads
    if (dg.length > 0) {
      tmpGMap = ensureU32(tmpGMap, dg.length)
      for (let i = 0; i < dg.length; i++) {
        const g = dg[i]
        let id = gradIdMap.get(g.attribute)
        if (id === undefined) { id = distinctGrads.length; distinctGrads.push(g); gradIdMap.set(g.attribute, id) }
        tmpGMap[i] = id
      }
    }
    const da = seg.distinctAccentHex
    if (da.length > 0) {
      tmpAMap = ensureU32(tmpAMap, da.length)
      for (let i = 0; i < da.length; i++) {
        const hex = da[i]
        let id = accentIdMap.get(hex)
        if (id === undefined) { id = distinctAccentHex.length; distinctAccentHex.push(hex); accentIdMap.set(hex, id) }
        tmpAMap[i] = id
      }
    }
    const ds = seg.distinctSymRuns
    if (ds.length > 0) {
      tmpSMap = ensureU32(tmpSMap, ds.length)
      for (let i = 0; i < ds.length; i++) {
        const r = ds[i]
        let id = symIdMap.get(r.text)
        if (id === undefined) { id = distinctSymRuns.length; distinctSymRuns.push(r); distinctSymTexts.push(r.text); symIdMap.set(r.text, id) }
        tmpSMap[i] = id
      }
    }
    const dp = seg.distinctSepTexts
    if (dp.length > 0) {
      tmpPMap = ensureU32(tmpPMap, dp.length)
      for (let i = 0; i < dp.length; i++) {
        const text = dp[i]
        let id = sepIdMap.get(text)
        if (id === undefined) { id = distinctSepTexts.length; distinctSepTexts.push(text); sepIdMap.set(text, id) }
        tmpPMap[i] = id
      }
    }
    copySegmentIntoSnapshotIndex(
      seg, segments[si].baseOff, outOff,
      outKinds, outStarts, outEnds, outValIds, outConfs,
      tmpCMap, tmpGMap, tmpAMap, tmpSMap, tmpPMap,
    )
    outOff += seg.count
  }

  return {
    count: totalCount,
    kinds: outKinds,
    starts: outStarts,
    ends: outEnds,
    valIds: outValIds,
    confs: outConfs,
    distinctColorHex,
    distinctGrads,
    distinctAccentHex,
    distinctSymRuns,
    distinctSymTexts,
    distinctSepTexts,
    hasColors: distinctColorHex.length > 0,
    hasGrads: distinctGrads.length > 0,
    hasAccents: distinctAccentHex.length > 0,
    hasSyms: distinctSymRuns.length > 0,
    hasSeps: distinctSepTexts.length > 0,
  }
}

/**
 * Plan canonical `RemapAction[]` directly from a `VNextDocumentRevision`
 * with per-chunk & per-snapshot Data-Oriented compiled index memoization.
 */
export function buildVNextRemapPlan(
  rev: VNextDocumentRevision,
  palette: VNextPalette,
  options: VNextPaletteRemapOptions = {},
): readonly VNextRemapAction[] {
  if (rev.source.utf16Length === 0) return []
  let idx = snapshotCompiledCache.get(rev.syntax)
  if (idx === undefined) {
    idx = buildCompiledIndexForSnapshot(rev)
    snapshotCompiledCache.set(rev.syntax, idx)
  }
  return planVNextPaletteRemapFromIndex(idx, palette, options)
}
