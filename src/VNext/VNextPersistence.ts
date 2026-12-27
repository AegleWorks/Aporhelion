/**
 * Quasar vNext — Direct Binary Chunk Persistence (QVXB v2 + Legacy v1 Reader)
 *
 * QVXB v2 optimizations:
 *  - Compact columnar chunk encoding (reconstructs contiguous `startDelta` & `rootSlots`
 *    with 0 bytes on wire; omits zero `flags`; varint-encodes widths & deltas)
 *  - Content-addressed deduplicated chunk pool (identical structural chunks share 1 wire
 *    entry AND share immutable hydrated TypedArrays in RAM)
 *  - Synchronous LZ4 block compression over source, chunk payloads, topology, and token summaries
 *  - Demand-decoded (lazy) `VNextSyntaxChunk`s — reopening a 500 KB–10 MB document decodes
 *    ONLY chunks touched by queries/viewport (O(chunks) open, near-zero RAM on open)
 *  - Lazy `VNextTokenIndex` backed by compact serialized TokenPage monoid summaries (~400 B)
 *  - Optional `knownSource` fast path skips source decompression & duplicate allocation
 *  - Strict fail-closed rejection (`PersistenceCorruptionError`) on truncated, tampered,
 *    unknown-version, or invariant-violating archives
 */

import { isVNextCountedBlockKind, isVNextLandmarkKind, VNEXT_BUILTIN_KIND_NAMES } from './VNextParser'
import {
  BoundedIdAllocator,
  type DialectConfig,
  type HistoryBranchId,
  type OccurrenceId,
  type RevisionId,
  type VNextLayoutConfig,
} from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import { assertRevisionInvariants } from './invariants'
import { VNextSourceSnapshot } from './SourceSnapshot'
import {
  allocateCompactChunkColumns,
  allocateCompactUintArray,
  buildVNextBranchTree,
  computeCompactChunkLayout,
  LEGACY_U32_CHUNK_LAYOUT,
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
  type HydratedChunkColumns,
  type LazyChunkPool,
  type LazyTitleDecoder,
} from './SyntaxSnapshot'
import { VNextDedicatedQueries } from './SemanticOverlays'
import { VNextTokenIndex, VNextTokenPage, type TokenMonoid } from './TokenIndex'
import { compressUtf8String, decompressUtf8String, lz4CompressBlock, lz4DecompressBlock } from './fastLz4'
import { renderVNextDocumentHtml, vNextLookOf, type VNextRenderOptions } from './VNextRenderer'
import { toTokenResolver } from '../Tokens'

const MAGIC = 0x51565842 // 'QVXB'
const FORMAT_VERSION_V1 = 1
const FORMAT_VERSION_V2 = 2
const FORMAT_VERSION = FORMAT_VERSION_V2

const SHARED_ENCODER = new TextEncoder()
const SHARED_DECODER = new TextDecoder()

/** Default initial viewport span pre-rendered into QVXB v2 archives for instant first-paint. */
const DEFAULT_VIEWPORT_HTML_SPAN = 32_000
/** Only embed pre-rendered viewport HTML for large documents >= 32 KB (smaller docs render in <0.5 ms). */
const VIEWPORT_HTML_MIN_CHARS = 32_768

const BLOCK_FLAG_LZ4 = 1
const VP_FLAG_FOLIO = 1 << 1
const VP_FLAG_OCC_IDS = 1 << 2
const VP_FLAG_BLOB_IMAGES = 1 << 3
const VP_FLAG_NO_BOX_TITLE_BR = 1 << 4
const VP_MODE_VALID_MASK =
  BLOCK_FLAG_LZ4 | VP_FLAG_FOLIO | VP_FLAG_OCC_IDS | VP_FLAG_BLOB_IMAGES | VP_FLAG_NO_BOX_TITLE_BR

export interface SerializeVNextViewportOptions {
  /** UTF-16 end offset for the pre-rendered initial viewport prefix (defaults to 32,000). */
  readonly end?: number
  readonly folioMode?: boolean
  readonly emitOccurrenceIds?: boolean
  readonly allowBlobImages?: boolean
  readonly boxTitleLineBreaks?: boolean
}

export interface SerializeVNextOptions {
  /** Override pre-rendered initial viewport HTML profile so reopening hits cache on first paint. */
  readonly viewport?: SerializeVNextViewportOptions
}

interface CachedTokenPagesWire {
  readonly source: VNextSourceSnapshot
  readonly wire: Uint8Array
}

interface CachedViewportHtml {
  readonly source: VNextSourceSnapshot
  readonly theme: DialectConfig['dialect']
  readonly end: number
  readonly folioMode: boolean
  readonly emitOccurrenceIds: boolean
  readonly allowBlobImages: boolean
  readonly boxTitleLineBreaks: boolean
  readonly rawByteLen: number
  readonly compressed: boolean
  readonly wire: Uint8Array
  html: string | null
}

/** Retains compact serialized TokenIndex page bytes across rebase until mutated. */
const LAZY_TOKEN_PAGES_WIRE = new WeakMap<VNextContainerNode, CachedTokenPagesWire>()

/** Retains LZ4-compressed initial viewport HTML across rebase until mutated. */
const VIEWPORT_HTML_CACHE = new WeakMap<VNextContainerNode, CachedViewportHtml>()

/**
 * O(1) zero-hydration lookup for pre-rendered initial viewport HTML embedded in QVXB v2.
 * Returns `null` on any option mismatch, custom plugin/resolver, or mutated revision.
 */
export function tryGetCachedViewportHtml(
  rev: VNextDocumentRevision,
  options?: VNextRenderOptions,
): string | null {
  if (!options) return null
  const win = options.windowRange
  if (!win || win.start !== 0) return null
  const cached = VIEWPORT_HTML_CACHE.get(rev.syntax.root)
  if (!cached || cached.source !== rev.source || cached.end !== win.end) return null
  const theme = options.theme ?? 'osu'
  if (theme !== cached.theme) return null
  if (
    options.emitNodeIds !== true ||
    Boolean(options.emitOccurrenceIds) !== cached.emitOccurrenceIds ||
    Boolean(options.folioMode) !== cached.folioMode ||
    Boolean(options.allowBlobImages) !== cached.allowBlobImages ||
    (options.boxTitleLineBreaks !== false) !== cached.boxTitleLineBreaks ||
    options.onlyOccurrenceId !== undefined ||
    (options.tokens !== undefined && toTokenResolver(options.tokens) !== undefined) ||
    options.mediaProxy !== undefined ||
    options.entityLinkResolver !== undefined ||
    options.mentionResolver !== undefined ||
    options.timestampResolver !== undefined ||
    (options.pluginRegistry !== undefined && !options.pluginRegistry.isEmpty)
  ) {
    return null
  }
  if (cached.html === null) {
    cached.html = decompressUtf8String(cached.wire, cached.rawByteLen, cached.compressed)
  }
  return cached.html
}

/** Drop the decoded UTF-16 viewport HTML string while keeping its compact LZ4 wire bytes. */
export function evictViewportHtmlString(rev: VNextDocumentRevision): number {
  const cached = VIEWPORT_HTML_CACHE.get(rev.syntax.root)
  if (!cached || cached.html === null) return 0
  const freedBytes = cached.html.length * 2
  cached.html = null
  return freedBytes
}

/** Reusable scratch buffer for preorder startDelta reconstruction (zero per-chunk alloc). */
let RECONSTRUCT_SCRATCH = new Uint32Array(256)
function getReconstructScratch(n: number): Uint32Array {
  if (RECONSTRUCT_SCRATCH.length < n) {
    let cap = RECONSTRUCT_SCRATCH.length
    while (cap < n) cap *= 2
    RECONSTRUCT_SCRATCH = new Uint32Array(cap)
  }
  return RECONSTRUCT_SCRATCH
}

export class PersistenceCorruptionError extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(`[Quasar vNext Persistence] Corrupted archive: ${reason}`)
    this.name = 'PersistenceCorruptionError'
    this.reason = reason
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Legacy byte-by-byte FNV-1a (kept for v1 archive & differential store compatibility). */
function fnv1aBytes(data: Uint8Array, start = 0, end = data.length): number {
  let h = 0x811c9dc5
  for (let i = start; i < end; i++) {
    h ^= data[i]
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

/** Word-at-a-time 32-bit integrity checksum (~4-8x faster than byte-by-byte FNV-1a). */
function fastChecksum32(data: Uint8Array, start = 0, end = data.byteLength): number {
  let h = (0x811c9dc5 ^ (end - start)) | 0
  let i = start
  const len = end - start
  const byteOff = data.byteOffset + start
  if (IS_LITTLE_ENDIAN && (byteOff & 3) === 0 && len >= 4) {
    const wordCount = len >>> 2
    const u32 = new Uint32Array(data.buffer, byteOff, wordCount)
    for (let w = 0; w < wordCount; w++) {
      h = Math.imul(h ^ u32[w], -2048144777)
      h ^= h >>> 13
    }
    i = start + (wordCount << 2)
  } else {
    const limit4 = end - 3
    while (i < limit4) {
      const w = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24)
      h = Math.imul(h ^ w, -2048144777)
      h ^= h >>> 13
      i += 4
    }
  }
  while (i < end) {
    h = Math.imul(h ^ data[i++], 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, -1028477387)
  h ^= h >>> 16
  return h >>> 0
}

/** Fast unrolled 32-bit hash over UTF-16 code units (for known-source matching). */
export function fastUtf16Hash(text: string): number {
  const len = text.length
  let h = (0x811c9dc5 ^ len) | 0
  let i = 0
  const limit4 = len - 3
  while (i < limit4) {
    const w0 = text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16)
    const w1 = text.charCodeAt(i + 2) | (text.charCodeAt(i + 3) << 16)
    h = Math.imul(h ^ w0, -2048144777)
    h = Math.imul(h ^ w1, -1028477387)
    i += 4
  }
  while (i < len) {
    h = Math.imul(h ^ text.charCodeAt(i++), 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, -2048144777)
  h ^= h >>> 13
  return h >>> 0
}

class BinaryWriter {
  private buf: Uint8Array
  private view: DataView
  private pos = 0

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity)
    this.view = new DataView(this.buf.buffer)
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return
    let nextCap = this.buf.length * 2
    while (nextCap < this.pos + extra) nextCap *= 2
    const next = new Uint8Array(nextCap)
    next.set(this.buf.subarray(0, this.pos))
    this.buf = next
    this.view = new DataView(this.buf.buffer)
  }

  u8(v: number): void { this.ensure(1); this.buf[this.pos++] = v & 0xff }
  u16(v: number): void { this.ensure(2); this.view.setUint16(this.pos, v, true); this.pos += 2 }
  u32(v: number): void { this.ensure(4); this.view.setUint32(this.pos, v >>> 0, true); this.pos += 4 }

  varint(v: number): void {
    let n = v >>> 0
    this.ensure(5)
    while (n >= 0x80) {
      this.buf[this.pos++] = (n & 0x7f) | 0x80
      n >>>= 7
    }
    this.buf[this.pos++] = n
  }

  zigzag(v: number): void {
    const encoded = ((v << 1) ^ (v >> 31)) >>> 0
    this.varint(encoded)
  }

  raw(src: Uint8Array): void {
    this.ensure(src.byteLength)
    this.buf.set(src, this.pos)
    this.pos += src.byteLength
  }

  bytes(src: Uint8Array): void {
    this.u32(src.byteLength)
    this.raw(src)
  }

  vbytes(src: Uint8Array): void {
    this.varint(src.byteLength)
    this.raw(src)
  }

  str(s: string): void {
    const encoded = SHARED_ENCODER.encode(s)
    this.bytes(encoded)
  }

  vstr(s: string): void {
    const encoded = SHARED_ENCODER.encode(s)
    this.vbytes(encoded)
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos)
  }
}

class BinaryReader {
  private readonly view: DataView
  private pos = 0

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  private need(n: number): void {
    if (this.pos + n > this.buf.byteLength) {
      throw new PersistenceCorruptionError(`unexpected EOF at offset ${this.pos} (needed ${n} bytes)`)
    }
  }

  u8(): number { this.need(1); return this.buf[this.pos++] }
  u16(): number { this.need(2); const v = this.view.getUint16(this.pos, true); this.pos += 2; return v }
  u32(): number { this.need(4); const v = this.view.getUint32(this.pos, true); this.pos += 4; return v }

  varint(): number {
    const buf = this.buf
    let p = this.pos
    const len = buf.byteLength
    if (p >= len) {
      throw new PersistenceCorruptionError(`unexpected EOF in varint at offset ${p}`)
    }
    const b0 = buf[p++]
    if (b0 < 0x80) {
      this.pos = p
      return b0
    }
    if (p < len) {
      const b1 = buf[p++]
      if (b1 < 0x80) {
        this.pos = p
        return (b0 & 0x7f) | (b1 << 7)
      }
      let result = (b0 & 0x7f) | ((b1 & 0x7f) << 7)
      let shift = 14
      while (shift < 35) {
        if (p >= len) {
          throw new PersistenceCorruptionError(`unexpected EOF in varint at offset ${p}`)
        }
        const b = buf[p++]
        result |= (b & 0x7f) << shift
        if (b < 0x80) {
          this.pos = p
          return result >>> 0
        }
        shift += 7
      }
      throw new PersistenceCorruptionError(`varint overflow at offset ${p}`)
    }
    throw new PersistenceCorruptionError(`unexpected EOF in varint at offset ${p}`)
  }

  zigzag(): number {
    const n = this.varint()
    return (n >>> 1) ^ -(n & 1)
  }

  bytes(): Uint8Array {
    const len = this.u32()
    this.need(len)
    const slice = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return slice
  }

  vbytes(): Uint8Array {
    const len = this.varint()
    this.need(len)
    const slice = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return slice
  }

  raw(len: number): Uint8Array {
    this.need(len)
    const slice = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return slice
  }

  str(): string {
    return SHARED_DECODER.decode(this.bytes())
  }

  vstr(): string {
    return SHARED_DECODER.decode(this.vbytes())
  }

  get remaining(): number { return this.buf.byteLength - this.pos }
}

// ─── Dialect & Pairing Short Codes ───────────────────────────────────────────

function encodeDialectCode(d: DialectConfig['dialect']): number {
  if (d === 'miliastry') return 0
  if (d === 'osu') return 1
  if (d === 'lyne') return 2
  return 255
}

function decodeDialectCode(r: BinaryReader): DialectConfig['dialect'] {
  const c = r.u8()
  if (c === 0) return 'miliastry'
  if (c === 1) return 'osu'
  if (c === 2) return 'lyne'
  if (c === 255) return r.vstr() as DialectConfig['dialect']
  throw new PersistenceCorruptionError(`invalid dialect code ${c}`)
}

function encodePairingCode(p: DialectConfig['pairing']): number {
  if (p === 'quasar') return 0
  if (p === 'osu') return 1
  return 255
}

function decodePairingCode(r: BinaryReader): DialectConfig['pairing'] {
  const c = r.u8()
  if (c === 0) return 'quasar'
  if (c === 1) return 'osu'
  if (c === 255) return r.vstr() as DialectConfig['pairing']
  throw new PersistenceCorruptionError(`invalid pairing code ${c}`)
}

// ─── Kinds Table Encoding (Omit Standard Builtin Prefix) ─────────────────────

function matchesBuiltinKindsPrefix(kinds: readonly string[]): boolean {
  const n = VNEXT_BUILTIN_KIND_NAMES.length
  if (kinds.length < n) return false
  for (let i = 0; i < n; i++) {
    if (kinds[i] !== VNEXT_BUILTIN_KIND_NAMES[i]) return false
  }
  return true
}

function writeKindsV2(w: BinaryWriter, kinds: readonly string[]): void {
  if (matchesBuiltinKindsPrefix(kinds)) {
    const n = VNEXT_BUILTIN_KIND_NAMES.length
    w.u8(1) // builtin prefix flag
    w.varint(kinds.length - n)
    for (let i = n; i < kinds.length; i++) w.vstr(kinds[i])
  } else {
    w.u8(0)
    w.varint(kinds.length)
    for (let i = 0; i < kinds.length; i++) w.vstr(kinds[i])
  }
}

function readKindsV2(r: BinaryReader): string[] {
  const mode = r.u8()
  if (mode === 1) {
    const extra = r.varint()
    if (extra > 10_000) throw new PersistenceCorruptionError(`unreasonable extra kindCount=${extra}`)
    if (extra === 0) return VNEXT_BUILTIN_KIND_NAMES as string[]
    const kinds = VNEXT_BUILTIN_KIND_NAMES.slice()
    for (let i = 0; i < extra; i++) kinds.push(r.vstr())
    return kinds
  }
  if (mode === 0) {
    const count = r.varint()
    if (count > 10_000) throw new PersistenceCorruptionError(`unreasonable kindCount=${count}`)
    const kinds: string[] = new Array(count)
    for (let i = 0; i < count; i++) kinds[i] = r.vstr()
    return kinds
  }
  throw new PersistenceCorruptionError(`invalid kinds encoding mode ${mode}`)
}

// ─── Compact Chunk Structural Payload Codec (v2) ─────────────────────────────

const CHUNK_FLAG_CONTIGUOUS_OFFSETS = 1 << 0
const CHUNK_FLAG_HAS_FLAGS = 1 << 1
const CHUNK_FLAG_HAS_LT = 1 << 2
const CHUNK_FLAG_WIDE_KINDS = 1 << 3
const CHUNK_FLAG_HAS_AUX = 1 << 4
const CHUNK_FLAG_IMPLICIT_ROOTS = 1 << 5

function encodeCompactChunkPayload(item: VNextSyntaxChunk): Uint8Array {
  const cachedLazy = item.peekLazyBytes()
  if (cachedLazy !== null) return cachedLazy

  const n = item.rowCount
  const rCount = item.rootCount

  // Check if startDelta is deterministically reconstructible from width + leading + parentDelta + subtreeSize
  let contiguousOffsets = true
  let hasLT = false
  let maxKind = 0
  let implicitRoots = true
  let rootCheckIdx = 0

  const nextChildOff = getReconstructScratch(n)
  let rootCursor = 0
  for (let i = 0; i < n; i++) {
    const w = item.width(i)
    const l = item.leading(i)
    const t = item.trailing(i)
    const sz = item.subtreeSize(i)
    const pd = item.parentDelta(i)
    const k = item.kindId(i)
    if (l !== 0 || t !== 0) hasLT = true
    if (k > maxKind) maxKind = k

    if (pd === 0) {
      if (rootCheckIdx >= rCount || item.rootSlot(rootCheckIdx) !== i) {
        implicitRoots = false
      }
      rootCheckIdx++
    }

    if (contiguousOffsets) {
      let s: number
      if (pd === 0) {
        s = rootCursor
        rootCursor += w
      } else {
        const p = i - pd
        s = nextChildOff[p]
        nextChildOff[p] = s + w
      }
      if (s !== item.startDelta(i)) {
        contiguousOffsets = false
      } else if (sz > 1) {
        nextChildOff[i] = s + l
      }
    }
  }
  if (rootCheckIdx !== rCount) implicitRoots = false

  const hasFlags = item.flagsMask !== 0
  const wideKinds = maxKind > 0xff

  const synSlots: number[] = []
  const attrSlots: number[] = []
  const titleSlots: number[] = []
  if (item.auxSyntheticCount > 0 || item.auxAttrCount > 0 || item.auxTitleCount > 0) {
    for (let i = 0; i < n; i++) {
      if (item.syntheticText(i) !== undefined) synSlots.push(i)
      if (item.attrText(i) !== undefined) attrSlots.push(i)
      if (item.titleSubtree(i) !== undefined) titleSlots.push(i)
    }
  }
  const hasAux = synSlots.length > 0 || attrSlots.length > 0 || titleSlots.length > 0

  let cflags = 0
  if (contiguousOffsets) cflags |= CHUNK_FLAG_CONTIGUOUS_OFFSETS
  if (hasFlags) cflags |= CHUNK_FLAG_HAS_FLAGS
  if (hasLT) cflags |= CHUNK_FLAG_HAS_LT
  if (wideKinds) cflags |= CHUNK_FLAG_WIDE_KINDS
  if (hasAux) cflags |= CHUNK_FLAG_HAS_AUX
  if (implicitRoots) cflags |= CHUNK_FLAG_IMPLICIT_ROOTS

  let maxLT = 0
  if (hasLT) {
    for (let i = 0; i < n; i++) {
      const l = item.leading(i); if (l > maxLT) maxLT = l
      const t = item.trailing(i); if (t > maxLT) maxLT = t
    }
  }
  const ltStrideCode = maxLT <= 0xff ? 0 : maxLT <= 0xffff ? 1 : 2

  const w = new BinaryWriter(Math.max(128, n * 8))
  w.u8(cflags)
  w.u8(ltStrideCode)

  // Columnar varint encoding (grouped by column for high LZ4 compressibility!)
  for (let i = 0; i < n; i++) w.varint(item.width(i))
  if (!contiguousOffsets) {
    let prev = 0
    for (let i = 0; i < n; i++) {
      const s = item.startDelta(i)
      w.zigzag(s - prev)
      prev = s
    }
  }
  if (hasLT) {
    for (let i = 0; i < n; i++) w.varint(item.leading(i))
    for (let i = 0; i < n; i++) w.varint(item.trailing(i))
  }
  for (let i = 0; i < n; i++) w.varint(item.subtreeSize(i) - 1)
  for (let i = 0; i < n; i++) w.varint(item.parentDelta(i))
  if (hasFlags) {
    for (let i = 0; i < n; i++) w.varint(item.flags(i))
  }
  if (wideKinds) {
    for (let i = 0; i < n; i++) w.u16(item.kindId(i))
  } else {
    for (let i = 0; i < n; i++) w.u8(item.kindId(i))
  }
  if (!implicitRoots) {
    let prev = 0
    for (let i = 0; i < rCount; i++) {
      const rs = item.rootSlot(i)
      w.varint(rs - prev)
      prev = rs
    }
  }
  if (hasAux) {
    w.varint(synSlots.length)
    for (let i = 0; i < synSlots.length; i++) {
      const s = synSlots[i]
      w.varint(s)
      w.vstr(item.syntheticText(s)!)
    }
    w.varint(attrSlots.length)
    for (let i = 0; i < attrSlots.length; i++) {
      const s = attrSlots[i]
      w.varint(s)
      w.vstr(item.attrText(s)!)
    }
    w.varint(titleSlots.length)
    for (let i = 0; i < titleSlots.length; i++) {
      const s = titleSlots[i]
      w.varint(s)
      writeSnapshotV2(w, item.titleSubtree(s)!)
    }
  }

  const raw = w.finish()
  // Compress individual chunk payload when beneficial
  const compressed = raw.byteLength >= 48 ? lz4CompressBlock(raw, raw.byteLength - 4) : null
  const env = new BinaryWriter((compressed ? compressed.byteLength : raw.byteLength) + 6)
  if (compressed) {
    env.u8(BLOCK_FLAG_LZ4)
    env.varint(raw.byteLength)
    env.raw(compressed)
  } else {
    env.u8(0)
    env.raw(raw)
  }
  // The archive writer copies this temporary view into its output.
  return env.finish()
}

function decodeCompactChunkPayload(
  payload: Uint8Array,
  rowCount: number,
  rootCount: number,
  utf16Width: number,
  flagsMask: number,
  kindCount: number,
  layoutConfig: VNextLayoutConfig,
  occIds: Uint32Array | null,
): HydratedChunkColumns {
  if (payload.byteLength < 2) {
    throw new PersistenceCorruptionError('compact chunk payload too short')
  }
  const mode = payload[0]
  let raw: Uint8Array
  if (mode === 0) {
    raw = payload.subarray(1)
  } else if (mode === BLOCK_FLAG_LZ4) {
    const er = new BinaryReader(payload.subarray(1))
    const rawLen = er.varint()
    const compData = payload.subarray(1 + (payload.byteLength - 1 - er.remaining))
    try {
      raw = lz4DecompressBlock(compData, rawLen)
    } catch (err) {
      throw new PersistenceCorruptionError(`LZ4 chunk decode failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  } else {
    throw new PersistenceCorruptionError(`unknown chunk compression mode ${mode}`)
  }

  const r = new BinaryReader(raw)
  const cflags = r.u8()
  const ltStrideCode = r.u8()
  const contiguousOffsets = (cflags & CHUNK_FLAG_CONTIGUOUS_OFFSETS) !== 0
  const hasFlags = (cflags & CHUNK_FLAG_HAS_FLAGS) !== 0
  const hasLT = (cflags & CHUNK_FLAG_HAS_LT) !== 0
  const wideKinds = (cflags & CHUNK_FLAG_WIDE_KINDS) !== 0
  const hasAux = (cflags & CHUNK_FLAG_HAS_AUX) !== 0
  const implicitRoots = (cflags & CHUNK_FLAG_IMPLICIT_ROOTS) !== 0

  // Decode directly into the final compact ArrayBuffer (zero temporary Uint32Arrays!)
  const n = rowCount
  const maxLT = ltStrideCode === 0 ? 0xff : ltStrideCode === 1 ? 0xffff : 0x10000
  const layout = computeCompactChunkLayout(n, utf16Width, hasLT ? maxLT : 0, flagsMask)
  const { buffer, startDelta, width, leading, trailing, subtreeSize, parentDelta, flags } =
    allocateCompactChunkColumns(n, layout)

  for (let i = 0; i < n; i++) width[i] = r.varint()

  if (!contiguousOffsets) {
    let prev = 0
    for (let i = 0; i < n; i++) {
      prev += r.zigzag()
      startDelta[i] = prev
    }
  }

  if (hasLT) {
    for (let i = 0; i < n; i++) leading[i] = r.varint()
    for (let i = 0; i < n; i++) trailing[i] = r.varint()
  }

  for (let i = 0; i < n; i++) {
    const sz = r.varint() + 1
    if (sz < 1 || i + sz > n) {
      throw new PersistenceCorruptionError(`chunk slot ${i} subtreeSize=${sz} exceeds rowCount=${n}`)
    }
    subtreeSize[i] = sz
  }

  let implicitRootCount = 0
  for (let i = 0; i < n; i++) {
    const pd = r.varint()
    if (pd > i) {
      throw new PersistenceCorruptionError(`chunk slot ${i} parentDelta=${pd} escapes chunk start`)
    }
    parentDelta[i] = pd
    if (pd === 0) implicitRootCount++
  }

  if (hasFlags) {
    for (let i = 0; i < n; i++) {
      const f = r.varint()
      if (flags !== null) flags[i] = f
    }
  }

  let kindIds: Uint8Array | Uint16Array
  if (wideKinds) {
    const k16 = new Uint16Array(n)
    for (let i = 0; i < n; i++) {
      const k = r.u16()
      if (k >= kindCount) throw new PersistenceCorruptionError(`chunk slot ${i} kindId=${k} >= ${kindCount}`)
      k16[i] = k
    }
    kindIds = k16
  } else {
    const kBytes = r.raw(n)
    const k8 = new Uint8Array(n)
    k8.set(kBytes)
    for (let i = 0; i < n; i++) {
      if (k8[i] >= kindCount) throw new PersistenceCorruptionError(`chunk slot ${i} kindId=${k8[i]} >= ${kindCount}`)
    }
    kindIds = k8
  }

  const rootSlots = allocateCompactUintArray(rootCount, n)
  if (implicitRoots) {
    if (implicitRootCount !== rootCount) {
      throw new PersistenceCorruptionError(`implicit rootCount mismatch: got ${implicitRootCount}, expected ${rootCount}`)
    }
    let ri = 0
    for (let i = 0; i < n; i++) {
      if (parentDelta[i] === 0) rootSlots[ri++] = i
    }
  } else {
    let prev = 0
    for (let i = 0; i < rootCount; i++) {
      prev += r.varint()
      if (prev >= n) throw new PersistenceCorruptionError(`rootSlot ${prev} >= rowCount ${n}`)
      rootSlots[i] = prev
    }
  }

  // Reconstruct startDelta in place + validate UTF-16 slot bounds fail-closed
  if (contiguousOffsets) {
    const nextChildOff = getReconstructScratch(n)
    let rootCursor = 0
    for (let i = 0; i < n; i++) {
      const w = width[i]
      const l = hasLT ? leading[i] : 0
      const t = hasLT ? trailing[i] : 0
      if (l + t > w) {
        throw new PersistenceCorruptionError(`chunk slot ${i} leading(${l})+trailing(${t}) > width(${w})`)
      }
      const pd = parentDelta[i]
      let s: number
      if (pd === 0) {
        s = rootCursor
        rootCursor += w
      } else {
        const p = i - pd
        s = nextChildOff[p]
        nextChildOff[p] = s + w
      }
      if (s + w > utf16Width) {
        throw new PersistenceCorruptionError(`chunk slot ${i} span [${s}, ${s + w}) exceeds chunk width ${utf16Width}`)
      }
      startDelta[i] = s
      if (subtreeSize[i] > 1) nextChildOff[i] = s + l
    }
  } else {
    for (let i = 0; i < n; i++) {
      const s = startDelta[i]
      const w = width[i]
      const l = hasLT ? leading[i] : 0
      const t = hasLT ? trailing[i] : 0
      if (l + t > w || s + w > utf16Width) {
        throw new PersistenceCorruptionError(`chunk slot ${i} invalid span [${s}, ${s + w}) width=${utf16Width}`)
      }
    }
  }

  let syntheticTexts: Map<number, string> | null = null
  let attrTexts: Map<number, string> | null = null
  let titleSubtrees: Map<number, VNextSyntaxSnapshot> | null = null
  if (hasAux) {
    const synCount = r.varint()
    if (synCount > 0) {
      syntheticTexts = new Map()
      for (let i = 0; i < synCount; i++) syntheticTexts.set(r.varint(), r.vstr())
    }
    const attrCount = r.varint()
    if (attrCount > 0) {
      attrTexts = new Map()
      for (let i = 0; i < attrCount; i++) attrTexts.set(r.varint(), r.vstr())
    }
    const titleCount = r.varint()
    if (titleCount > 0) {
      titleSubtrees = new Map()
      for (let i = 0; i < titleCount; i++) {
        titleSubtrees.set(r.varint(), readSnapshotV2(r, 0 as RevisionId, layoutConfig))
      }
    }
  }

  if (r.remaining !== 0) {
    throw new PersistenceCorruptionError(`trailing bytes in compact chunk payload (${r.remaining})`)
  }

  return { buffer, layout, kindIds, occIds, rootSlots, attrTexts, syntheticTexts, titleSubtrees }
}

// ─── TokenIndex Compact Page Summary Codec (v2) ──────────────────────────────

function encodeTokenPagesV2(tokenIndex: VNextTokenIndex): Uint8Array {
  const pages = tokenIndex.pages
  const w = new BinaryWriter(Math.max(64, pages.length * 24))
  w.varint(pages.length)
  for (let i = 0; i < pages.length; i++) {
    const s = pages[i].summary
    w.varint(s.utf16Width)
    w.varint(s.tokenCount)
    w.zigzag(s.bracketNet)
    w.zigzag(s.bracketMinPrefix)
    w.varint(s.quoteOpens)
    w.varint(s.quoteCloses)
    w.varint(s.listOpens)
    w.varint(s.listCloses)
    w.varint(s.codeOpens)
    w.varint(s.codeCloses)
    w.varint(s.imagemapOpens)
    w.varint(s.imagemapCloses)
    w.varint(s.outIf0)
    w.varint(s.outIf1)
    w.varint(s.closesIf1)
    w.varint(s.survives1)
    w.u8((s.hasNewline ? 1 : 0) | (s.hasUnclosedBracket ? 2 : 0))
  }
  const raw = w.finish()
  const comp = raw.byteLength >= 48 ? lz4CompressBlock(raw, raw.byteLength - 4) : null
  const out = new BinaryWriter((comp ? comp.byteLength : raw.byteLength) + 6)
  if (comp) {
    out.u8(BLOCK_FLAG_LZ4)
    out.varint(raw.byteLength)
    out.raw(comp)
  } else {
    out.u8(0)
    out.raw(raw)
  }
  return out.finish()
}

function decodeTokenPagesV2(
  wire: Uint8Array,
  pairing: 'quasar' | 'osu',
  layoutConfig: VNextLayoutConfig,
): VNextTokenIndex {
  if (wire.byteLength < 1) throw new PersistenceCorruptionError('empty token pages wire')
  const mode = wire[0]
  let raw: Uint8Array
  if (mode === 0) {
    raw = wire.subarray(1)
  } else if (mode === BLOCK_FLAG_LZ4) {
    const er = new BinaryReader(wire.subarray(1))
    const rawLen = er.varint()
    const compData = wire.subarray(1 + (wire.byteLength - 1 - er.remaining))
    raw = lz4DecompressBlock(compData, rawLen)
  } else {
    throw new PersistenceCorruptionError(`invalid token pages mode ${mode}`)
  }
  const r = new BinaryReader(raw)
  const count = r.varint()
  const pages: VNextTokenPage[] = new Array(count)
  for (let i = 0; i < count; i++) {
    const utf16Width = r.varint()
    const tokenCount = r.varint()
    const bracketNet = r.zigzag()
    const bracketMinPrefix = r.zigzag()
    const quoteOpens = r.varint()
    const quoteCloses = r.varint()
    const listOpens = r.varint()
    const listCloses = r.varint()
    const codeOpens = r.varint()
    const codeCloses = r.varint()
    const imagemapOpens = r.varint()
    const imagemapCloses = r.varint()
    const outIf0 = r.varint()
    const outIf1 = r.varint()
    const closesIf1 = r.varint()
    const survives1 = r.varint()
    const flagsByte = r.u8()
    const summary: TokenMonoid = {
      utf16Width,
      tokenCount,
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
      outIf0,
      outIf1,
      closesIf1,
      survives1,
      hasNewline: (flagsByte & 1) !== 0,
      hasUnclosedBracket: (flagsByte & 2) !== 0,
    }
    pages[i] = new VNextTokenPage(summary)
  }
  return new VNextTokenIndex(pages, pairing, layoutConfig)
}

// ─── Snapshot v2 (Deduplicated Pool + Compressed Topology) ────────────────────

function writeSnapshotV2(w: BinaryWriter, snap: VNextSyntaxSnapshot): void {
  w.varint(snap.nextOccurrenceId)
  writeKindsV2(w, snap.kinds)

  // Deduplicated chunk payload pool
  const poolEntries: Uint8Array[] = []
  const poolByHash = new Map<number, number[]>()

  const internChunk = (payload: Uint8Array): number => {
    const h = fastChecksum32(payload)
    let bucket = poolByHash.get(h)
    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        const idx = bucket[i]
        if (bytesEqual(poolEntries[idx], payload)) return idx
      }
    } else {
      bucket = []
      poolByHash.set(h, bucket)
    }
    const idx = poolEntries.length
    poolEntries.push(payload)
    bucket.push(idx)
    return idx
  }

  const topo = new BinaryWriter(1024)

  const writeTopo = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch) => {
    if (item.kind === 'branch') {
      for (let i = 0; i < item.children.length; i++) writeTopo(item.children[i])
      return
    }
    if (item.kind === 'chunk') {
      const payload = encodeCompactChunkPayload(item)
      const poolIdx = internChunk(payload)
      const hasAuxCounts = item.auxAttrCount > 0 || item.auxSyntheticCount > 0 || item.auxTitleCount > 0
      const metaFlags = (item.occContiguous ? 1 : 0) | (hasAuxCounts ? 2 : 0)

      topo.u8(1)
      topo.u8(metaFlags)
      topo.varint(item.rowCount)
      topo.varint(item.rootCount)
      topo.varint(item.utf16Width)
      topo.varint(item.blockCount)
      topo.varint(item.landmarkCount)
      topo.varint(item.flagsMask)
      topo.varint(item.occMin)
      topo.varint(item.occMax)
      topo.varint(poolIdx)
      if (!item.occContiguous) {
        let prev = item.occMin
        for (let i = 0; i < item.rowCount; i++) {
          const occ = item.occurrenceId(i)
          topo.zigzag(occ - prev)
          prev = occ
        }
      }
      if (hasAuxCounts) {
        topo.varint(item.auxAttrCount)
        topo.varint(item.auxSyntheticCount)
        topo.varint(item.auxTitleCount)
      }
      return
    }

    // ContainerNode
    const hasTitle = item.hasTitleSubtree
    const cFlags =
      (item.attrText !== undefined ? 1 : 0) |
      (item.syntheticText !== undefined ? 2 : 0) |
      (hasTitle ? 4 : 0)
    topo.u8(2)
    topo.u8(cFlags)
    topo.varint(item.occurrenceId)
    topo.varint(item.kindId)
    topo.varint(item.leading)
    topo.varint(item.trailing)
    topo.varint(item.selfFlags)
    if (item.attrText !== undefined) topo.vstr(item.attrText)
    if (item.syntheticText !== undefined) topo.vstr(item.syntheticText)
    if (hasTitle) {
      const lazyTitle = item.peekLazyTitleBytes()
      if (lazyTitle !== null) {
        topo.vbytes(lazyTitle)
      } else {
        const tw = new BinaryWriter(256)
        writeSnapshotV2(tw, item.titleSubtree!)
        topo.vbytes(tw.finish())
      }
    }

    const items: (VNextSyntaxChunk | VNextContainerNode)[] = []
    const collect = (b: VNextChildBranch) => {
      for (let i = 0; i < b.children.length; i++) {
        const c = b.children[i]
        if (c.kind === 'branch') collect(c)
        else items.push(c)
      }
    }
    collect(item.body)
    topo.varint(items.length)
    for (let i = 0; i < items.length; i++) writeTopo(items[i])
  }

  writeTopo(snap.root)

  // Write pool first so reader can grab zero-copy slices in O(poolCount) before reading topology
  w.varint(poolEntries.length)
  for (let i = 0; i < poolEntries.length; i++) {
    w.vbytes(poolEntries[i])
  }

  // Write topology (LZ4 compressed if beneficial)
  const rawTopo = topo.finish()
  const compTopo = rawTopo.byteLength >= 96 ? lz4CompressBlock(rawTopo, rawTopo.byteLength - 4) : null
  if (compTopo) {
    w.u8(BLOCK_FLAG_LZ4)
    w.varint(rawTopo.byteLength)
    w.vbytes(compTopo)
  } else {
    w.u8(0)
    w.vbytes(rawTopo)
  }
}

function readSnapshotV2(
  r: BinaryReader,
  revId: RevisionId,
  layoutConfig: VNextLayoutConfig,
): VNextSyntaxSnapshot {
  const nextOccurrenceId = r.varint() as OccurrenceId
  const kinds = readKindsV2(r)
  const kindCount = kinds.length

  const poolCount = r.varint()
  const poolSlices: Uint8Array[] = new Array(poolCount)
  for (let i = 0; i < poolCount; i++) {
    poolSlices[i] = r.vbytes()
  }
  // Shared hydrated column cache per pool entry (deduplicates RAM for identical structural chunks
  // AND eliminates per-chunk closure allocations on reopen!)
  const poolHydrated: Array<{
    readonly cols: HydratedChunkColumns
    readonly rowCount: number
    readonly rootCount: number
    readonly utf16Width: number
    readonly flagsMask: number
  } | undefined> = new Array(poolCount)

  const lazyPool: LazyChunkPool = {
    decode(
      poolIdx: number,
      rowCount: number,
      rootCount: number,
      utf16Width: number,
      flagsMask: number,
    ): HydratedChunkColumns {
      const cached = poolHydrated[poolIdx]
      if (
        cached !== undefined &&
        cached.rowCount === rowCount &&
        cached.rootCount === rootCount &&
        cached.utf16Width === utf16Width &&
        cached.flagsMask === flagsMask
      ) {
        return cached.cols
      }
      const cols = decodeCompactChunkPayload(
        poolSlices[poolIdx],
        rowCount,
        rootCount,
        utf16Width,
        flagsMask,
        kindCount,
        layoutConfig,
        null,
      )
      if (cached === undefined) {
        poolHydrated[poolIdx] = { cols, rowCount, rootCount, utf16Width, flagsMask }
      }
      return cols
    },
    peekBytes(poolIdx: number): Uint8Array {
      return poolSlices[poolIdx]
    },
    evict(poolIdx: number): void {
      poolHydrated[poolIdx] = undefined
    },
  }

  const lazyTitleDecoder: LazyTitleDecoder = {
    decode(bytes: Uint8Array): VNextSyntaxSnapshot {
      const subReader = new BinaryReader(bytes)
      const snap = readSnapshotV2(subReader, 0 as RevisionId, layoutConfig)
      if (subReader.remaining !== 0) {
        throw new PersistenceCorruptionError(`trailing bytes in container titleSubtree (${subReader.remaining})`)
      }
      return snap
    },
  }

  const topoMode = r.u8()
  let topoBytes: Uint8Array
  if (topoMode === 0) {
    topoBytes = r.vbytes()
  } else if (topoMode === BLOCK_FLAG_LZ4) {
    const rawTopoLen = r.varint()
    const compTopo = r.vbytes()
    try {
      topoBytes = lz4DecompressBlock(compTopo, rawTopoLen)
    } catch (err) {
      throw new PersistenceCorruptionError(`LZ4 topology decode failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  } else {
    throw new PersistenceCorruptionError(`unknown topology mode ${topoMode}`)
  }

  const tr = new BinaryReader(topoBytes)

  const readTopo = (): VNextSyntaxChunk | VNextContainerNode => {
    const tag = tr.u8()
    if (tag === 1) {
      const metaFlags = tr.u8()
      const occContiguous = (metaFlags & 1) !== 0
      const hasAuxCounts = (metaFlags & 2) !== 0
      const rowCount = tr.varint()
      const rootCount = tr.varint()
      const utf16Width = tr.varint()
      const blockCount = tr.varint()
      const landmarkCount = tr.varint()
      const flagsMask = tr.varint()
      const occMin = tr.varint() as OccurrenceId
      const occMax = tr.varint() as OccurrenceId
      const poolIdx = tr.varint()
      if (poolIdx >= poolCount) {
        throw new PersistenceCorruptionError(`chunk poolIdx ${poolIdx} out of bounds (poolCount=${poolCount})`)
      }
      if (occContiguous && rowCount > 0 && occMax - occMin + 1 !== rowCount) {
        throw new PersistenceCorruptionError(`contiguous chunk occ range [${occMin}..${occMax}] != rowCount ${rowCount}`)
      }
      let occIds: Uint32Array | null = null
      if (!occContiguous) {
        occIds = new Uint32Array(rowCount)
        let prev: number = occMin
        for (let i = 0; i < rowCount; i++) {
          prev += tr.zigzag()
          occIds[i] = prev
        }
      }
      const lazyAuxCounts = hasAuxCounts
        ? { attr: tr.varint(), syn: tr.varint(), title: tr.varint() }
        : null

      return new VNextSyntaxChunk({
        rowCount,
        rootCount,
        utf16Width,
        blockCount,
        landmarkCount,
        flagsMask,
        occMin,
        occMax,
        occContiguous,
        occIds,
        lazyPool,
        lazyPoolIdx: poolIdx,
        lazyAuxCounts,
      })
    }

    if (tag === 2) {
      const cFlags = tr.u8()
      const occurrenceId = tr.varint() as OccurrenceId
      const kindId = tr.varint()
      if (kindId >= kindCount) {
        throw new PersistenceCorruptionError(`container kindId ${kindId} >= kindCount ${kindCount}`)
      }
      const leading = tr.varint()
      const trailing = tr.varint()
      const selfFlags = tr.varint()
      const attrText = (cFlags & 1) !== 0 ? tr.vstr() : undefined
      const syntheticText = (cFlags & 2) !== 0 ? tr.vstr() : undefined
      const lazyTitleBytes = (cFlags & 4) !== 0 ? tr.vbytes() : undefined
      const childCount = tr.varint()
      const children: (VNextSyntaxChunk | VNextContainerNode)[] = new Array(childCount)
      for (let i = 0; i < childCount; i++) children[i] = readTopo()
      const kindName = kinds[kindId] ?? ''
      return new VNextContainerNode({
        occurrenceId,
        kindId,
        leading,
        trailing,
        selfFlags,
        isBlock: isVNextCountedBlockKind(kindName) > 0,
        isLandmark: isVNextLandmarkKind(kindName) > 0,
        attrText,
        syntheticText,
        lazyTitleDecoder: lazyTitleBytes !== undefined ? lazyTitleDecoder : undefined,
        lazyTitleBytes,
        body: buildVNextBranchTree(children, layoutConfig.branchFactor),
      })
    }

    throw new PersistenceCorruptionError(`unknown v2 item tag ${tag}`)
  }

  const root = readTopo()
  if (root.kind !== 'container') throw new PersistenceCorruptionError('root item must be ContainerNode')
  if (tr.remaining !== 0) {
    throw new PersistenceCorruptionError(`trailing topology bytes (${tr.remaining})`)
  }
  return new VNextSyntaxSnapshot({
    revisionId: revId,
    root,
    kinds,
    config: layoutConfig,
    nextOccurrenceId,
  })
}

// ─── Legacy v1 Snapshot Reader (Backward Compatibility) ──────────────────────

function writeSnapshotV1(w: BinaryWriter, snap: VNextSyntaxSnapshot): void {
  w.u32(snap.nextOccurrenceId)
  w.u32(snap.kinds.length)
  for (let i = 0; i < snap.kinds.length; i++) w.str(snap.kinds[i])

  const writeItem = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch) => {
    if (item.kind === 'branch') {
      for (let i = 0; i < item.children.length; i++) writeItem(item.children[i])
      return
    }
    if (item.kind === 'chunk') {
      w.u8(1)
      w.u32(item.rowCount)
      w.u32(item.rootCount)
      w.u32(item.utf16Width)
      w.u32(item.blockCount)
      w.u32(item.landmarkCount)
      w.u32(item.flagsMask)
      w.u32(item.occMin)
      w.u32(item.occMax)
      w.u8(item.occContiguous ? 1 : 0)
      w.bytes(new Uint8Array(item.exportLegacyU32Buffer()))
      for (let i = 0; i < item.rowCount; i++) w.u16(item.kindId(i))
      for (let i = 0; i < item.rootCount; i++) w.u32(item.rootSlot(i))
      if (!item.occContiguous) {
        for (let i = 0; i < item.rowCount; i++) w.u32(item.occurrenceId(i))
      }
      const synSlots: number[] = []
      const attrSlots: number[] = []
      const titleSlots: number[] = []
      for (let i = 0; i < item.rowCount; i++) {
        if (item.syntheticText(i) !== undefined) synSlots.push(i)
        if (item.attrText(i) !== undefined) attrSlots.push(i)
        if (item.titleSubtree(i) !== undefined) titleSlots.push(i)
      }
      w.u32(synSlots.length)
      for (const s of synSlots) { w.u32(s); w.str(item.syntheticText(s)!) }
      w.u32(attrSlots.length)
      for (const s of attrSlots) { w.u32(s); w.str(item.attrText(s)!) }
      w.u32(titleSlots.length)
      for (const s of titleSlots) { w.u32(s); writeSnapshotV1(w, item.titleSubtree(s)!) }
      return
    }
    w.u8(2)
    w.u32(item.occurrenceId)
    w.u16(item.kindId)
    w.u32(item.leading)
    w.u32(item.trailing)
    w.u32(item.selfFlags)
    w.u8(item.attrText !== undefined ? 1 : 0)
    if (item.attrText !== undefined) w.str(item.attrText)
    w.u8(item.syntheticText !== undefined ? 1 : 0)
    if (item.syntheticText !== undefined) w.str(item.syntheticText)
    w.u8(item.titleSubtree !== undefined ? 1 : 0)
    if (item.titleSubtree !== undefined) writeSnapshotV1(w, item.titleSubtree)

    const items: (VNextSyntaxChunk | VNextContainerNode)[] = []
    const collect = (b: VNextChildBranch) => {
      for (let i = 0; i < b.children.length; i++) {
        const c = b.children[i]
        if (c.kind === 'branch') collect(c)
        else items.push(c)
      }
    }
    collect(item.body)
    w.u32(items.length)
    for (let i = 0; i < items.length; i++) writeItem(items[i])
  }

  writeItem(snap.root)
}

function readSnapshotV1(
  r: BinaryReader,
  revId: RevisionId,
  layoutConfig: VNextLayoutConfig,
): VNextSyntaxSnapshot {
  const nextOccurrenceId = r.u32() as OccurrenceId
  const kindCount = r.u32()
  if (kindCount > 10_000) throw new PersistenceCorruptionError(`unreasonable kindCount=${kindCount}`)
  const kinds: string[] = new Array(kindCount)
  for (let i = 0; i < kindCount; i++) kinds[i] = r.str()

  const readItem = (): VNextSyntaxChunk | VNextContainerNode => {
    const tag = r.u8()
    if (tag === 1) {
      const rowCount = r.u32()
      const rootCount = r.u32()
      const utf16Width = r.u32()
      const blockCount = r.u32()
      const landmarkCount = r.u32()
      const flagsMask = r.u32()
      const occMin = r.u32() as OccurrenceId
      const occMax = r.u32() as OccurrenceId
      const occContiguous = r.u8() === 1
      const rawBuf = r.bytes()
      if (rawBuf.byteLength !== rowCount * 7 * 4) {
        throw new PersistenceCorruptionError(`chunk buffer length mismatch: got ${rawBuf.byteLength}, expected ${rowCount * 28}`)
      }
      const buffer = new ArrayBuffer(rawBuf.byteLength)
      new Uint8Array(buffer).set(rawBuf)
      const kindIds = new Uint16Array(rowCount)
      for (let i = 0; i < rowCount; i++) kindIds[i] = r.u16()
      const rootSlots = new Uint32Array(rootCount)
      for (let i = 0; i < rootCount; i++) rootSlots[i] = r.u32()
      let occIds: Uint32Array | null = null
      if (!occContiguous) {
        occIds = new Uint32Array(rowCount)
        for (let i = 0; i < rowCount; i++) occIds[i] = r.u32()
      }
      const synCount = r.u32()
      const syntheticTexts = synCount > 0 ? new Map<number, string>() : null
      for (let i = 0; i < synCount; i++) syntheticTexts!.set(r.u32(), r.str())
      const attrCount = r.u32()
      const attrTexts = attrCount > 0 ? new Map<number, string>() : null
      for (let i = 0; i < attrCount; i++) attrTexts!.set(r.u32(), r.str())
      const titleCount = r.u32()
      const titleSubtrees = titleCount > 0 ? new Map<number, VNextSyntaxSnapshot>() : null
      for (let i = 0; i < titleCount; i++) titleSubtrees!.set(r.u32(), readSnapshotV1(r, 0 as RevisionId, layoutConfig))

      return new VNextSyntaxChunk({
        rowCount, rootCount, utf16Width, blockCount, landmarkCount, flagsMask,
        occMin, occMax, occContiguous, buffer, layout: LEGACY_U32_CHUNK_LAYOUT, kindIds, occIds, rootSlots,
        attrTexts, syntheticTexts, titleSubtrees,
      })
    }
    if (tag === 2) {
      const occurrenceId = r.u32() as OccurrenceId
      const kindId = r.u16()
      const leading = r.u32()
      const trailing = r.u32()
      const selfFlags = r.u32()
      const attrText = r.u8() === 1 ? r.str() : undefined
      const syntheticText = r.u8() === 1 ? r.str() : undefined
      const titleSubtree = r.u8() === 1 ? readSnapshotV1(r, 0 as RevisionId, layoutConfig) : undefined
      const childCount = r.u32()
      const children: (VNextSyntaxChunk | VNextContainerNode)[] = new Array(childCount)
      for (let i = 0; i < childCount; i++) children[i] = readItem()
      const kindName = kinds[kindId] ?? ''
      return new VNextContainerNode({
        occurrenceId,
        kindId,
        leading,
        trailing,
        selfFlags,
        isBlock: isVNextCountedBlockKind(kindName) > 0,
        isLandmark: isVNextLandmarkKind(kindName) > 0,
        attrText,
        syntheticText,
        titleSubtree,
        body: buildVNextBranchTree(children, layoutConfig.branchFactor),
      })
    }
    throw new PersistenceCorruptionError(`unknown item tag ${tag}`)
  }

  const root = readItem()
  if (root.kind !== 'container') throw new PersistenceCorruptionError('root item must be ContainerNode')
  return new VNextSyntaxSnapshot({
    revisionId: revId,
    root,
    kinds,
    config: layoutConfig,
    nextOccurrenceId,
  })
}

// ─── Public Serialize / Deserialize (QVXB v2 + Legacy v1) ────────────────────

export function serializeVNextRevision(
  rev: VNextDocumentRevision,
  options?: SerializeVNextOptions,
): Uint8Array {
  const sourceText = rev.source.slice(0, rev.source.utf16Length)
  const sourceRaw = SHARED_ENCODER.encode(sourceText)
  const sourceComp = sourceRaw.byteLength >= 48 ? lz4CompressBlock(sourceRaw, sourceRaw.byteLength - 8) : null
  const sourceBytes = sourceComp ?? sourceRaw

  // Preserve lazy token pages if revision was reopened and untouched, else encode current pages
  const cachedTokenEntry = LAZY_TOKEN_PAGES_WIRE.get(rev.syntax.root)
  const cachedTokenWire = cachedTokenEntry && cachedTokenEntry.source === rev.source
    ? cachedTokenEntry.wire
    : undefined
  const hasParsed = rev.hasParsedTokenIndex ?? (cachedTokenWire !== undefined ? true : rev.tokenIndex.root.pageCount > 0)
  const tokenPagesWire = hasParsed
    ? (cachedTokenWire ?? encodeTokenPagesV2(rev.tokenIndex))
    : null

  // Pre-render & LZ4-compress initial viewport HTML for >= 32 KB documents so reopen first-paint
  // hydrates 0 syntax chunks and finishes renderHtml() in ~0.15 ms!
  let viewportEntry: CachedViewportHtml | null = null
  if (sourceText.length >= VIEWPORT_HTML_MIN_CHARS) {
    const existingVp = VIEWPORT_HTML_CACHE.get(rev.syntax.root)
    const vpCfg = options?.viewport
    const requestedEnd = vpCfg?.end !== undefined ? Math.max(0, Math.min(vpCfg.end, sourceText.length)) : Math.min(DEFAULT_VIEWPORT_HTML_SPAN, sourceText.length)
    const vpFolio = Boolean(vpCfg?.folioMode)
    const vpOccIds = Boolean(vpCfg?.emitOccurrenceIds)
    const vpBlobImages = Boolean(vpCfg?.allowBlobImages)
    const vpBoxTitleBr = vpCfg?.boxTitleLineBreaks !== false
    if (
      existingVp &&
      existingVp.source === rev.source &&
      existingVp.theme === vNextLookOf(rev.dialectConfig.dialect) &&
      existingVp.end === requestedEnd &&
      existingVp.folioMode === vpFolio &&
      existingVp.emitOccurrenceIds === vpOccIds &&
      existingVp.allowBlobImages === vpBlobImages &&
      existingVp.boxTitleLineBreaks === vpBoxTitleBr
    ) {
      viewportEntry = existingVp
    } else if (requestedEnd > 0) {
      const vpHtml = renderVNextDocumentHtml(rev.syntax, rev.source, {
        theme: vNextLookOf(rev.dialectConfig.dialect),
        emitNodeIds: true,
        folioMode: vpFolio,
        emitOccurrenceIds: vpOccIds,
        allowBlobImages: vpBlobImages,
        boxTitleLineBreaks: vpBoxTitleBr,
        windowRange: { start: 0, end: requestedEnd },
        revision: rev,
        dedicatedQueries: rev.dialectConfig.pairing === 'osu' ? new VNextDedicatedQueries() : undefined,
      })
      const packed = compressUtf8String(vpHtml)
      viewportEntry = {
        source: rev.source,
        theme: vNextLookOf(rev.dialectConfig.dialect),
        end: requestedEnd,
        folioMode: vpFolio,
        emitOccurrenceIds: vpOccIds,
        allowBlobImages: vpBlobImages,
        boxTitleLineBreaks: vpBoxTitleBr,
        rawByteLen: packed.rawByteLen,
        compressed: packed.compressed,
        wire: packed.data,
        html: vpHtml,
      }
      VIEWPORT_HTML_CACHE.set(rev.syntax.root, viewportEntry)
    }
  }

  const payloadWriter = new BinaryWriter(Math.max(4096, sourceBytes.byteLength + 4096))
  // Header metadata
  payloadWriter.varint(rev.id)
  payloadWriter.varint(rev.historyBranchId)
  const dialectCode = encodeDialectCode(rev.dialectConfig.dialect)
  payloadWriter.u8(dialectCode)
  if (dialectCode === 255) payloadWriter.vstr(rev.dialectConfig.dialect)
  const pairingCode = encodePairingCode(rev.dialectConfig.pairing)
  payloadWriter.u8(pairingCode)
  if (pairingCode === 255) payloadWriter.vstr(rev.dialectConfig.pairing)

  const flagsByte =
    (rev.dialectConfig.strictMode ? 1 : 0) |
    (hasParsed ? 2 : 0) |
    (tokenPagesWire !== null ? 4 : 0) |
    (viewportEntry !== null ? 8 : 0)
  payloadWriter.u8(flagsByte)
  payloadWriter.varint(rev.dialectConfig.tagRegistryVersion)
  payloadWriter.varint(rev.syntax.config.chunkCapacity)
  payloadWriter.varint(rev.syntax.config.branchFactor)
  payloadWriter.varint(rev.syntax.config.tokensPerPage)

  // Source text (LZ4 compressed + UTF-16 length & hash for zero-decode knownSource reopen)
  payloadWriter.varint(sourceText.length)
  payloadWriter.u32(fastUtf16Hash(sourceText))
  payloadWriter.varint(sourceRaw.byteLength)
  payloadWriter.u8(sourceComp ? BLOCK_FLAG_LZ4 : 0)
  payloadWriter.vbytes(sourceBytes)

  // Compact TokenIndex page summaries
  if (tokenPagesWire !== null) {
    payloadWriter.vbytes(tokenPagesWire)
  }

  // Deduplicated compact SyntaxSnapshot v2
  writeSnapshotV2(payloadWriter, rev.syntax)

  // Pre-rendered first-viewport HTML (optional, bit 3)
  if (viewportEntry !== null) {
    const vpThemeCode = encodeDialectCode(viewportEntry.theme)
    payloadWriter.u8(vpThemeCode)
    if (vpThemeCode === 255) payloadWriter.vstr(viewportEntry.theme)
    payloadWriter.varint(viewportEntry.end)
    payloadWriter.varint(viewportEntry.rawByteLen)
    const vpMode =
      (viewportEntry.compressed ? BLOCK_FLAG_LZ4 : 0) |
      (viewportEntry.folioMode ? VP_FLAG_FOLIO : 0) |
      (viewportEntry.emitOccurrenceIds ? VP_FLAG_OCC_IDS : 0) |
      (viewportEntry.allowBlobImages ? VP_FLAG_BLOB_IMAGES : 0) |
      (!viewportEntry.boxTitleLineBreaks ? VP_FLAG_NO_BOX_TITLE_BR : 0)
    payloadWriter.u8(vpMode)
    payloadWriter.vbytes(viewportEntry.wire)
  }

  const payload = payloadWriter.finish()
  const checksum = fastChecksum32(payload)

  const out = new Uint8Array(12 + payload.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, MAGIC, true)
  view.setUint32(4, FORMAT_VERSION, true)
  view.setUint32(8, checksum, true)
  out.set(payload, 12)
  return out
}

function attachLazyTokenIndex(
  rev: VNextDocumentRevision,
  factory: () => VNextTokenIndex,
  tokenPagesWire?: Uint8Array,
): VNextDocumentRevision {
  let materialized: VNextTokenIndex | undefined
  Object.defineProperty(rev, 'tokenIndex', {
    get(): VNextTokenIndex {
      if (materialized === undefined) materialized = factory()
      return materialized
    },
    enumerable: true,
    configurable: true,
  })
  if (tokenPagesWire) {
    LAZY_TOKEN_PAGES_WIRE.set(rev.syntax.root, { source: rev.source, wire: tokenPagesWire })
  }
  return rev
}

function deserializeVNextRevisionV2(
  archive: Uint8Array,
  storedChecksum: number,
  knownSource?: string,
): VNextDocumentRevision {
  const payload = archive.subarray(12)
  const actualChecksum = fastChecksum32(payload)
  if (storedChecksum !== actualChecksum) {
    throw new PersistenceCorruptionError(
      `checksum mismatch (stored=0x${storedChecksum.toString(16)}, actual=0x${actualChecksum.toString(16)})`,
    )
  }

  const r = new BinaryReader(payload)
  const revId = r.varint() as RevisionId
  const branchId = r.varint() as HistoryBranchId
  const dialect = decodeDialectCode(r)
  const pairing = decodePairingCode(r)
  const flagsByte = r.u8()
  const strictMode = (flagsByte & 1) !== 0
  const hasParsedTokenIndex = (flagsByte & 2) !== 0
  const hasTokenPages = (flagsByte & 4) !== 0
  const hasViewportHtml = (flagsByte & 8) !== 0
  const tagRegistryVersion = r.varint()
  const layoutConfig: VNextLayoutConfig = {
    chunkCapacity: r.varint(),
    branchFactor: r.varint(),
    tokensPerPage: r.varint(),
  }

  const sourceUtf16Len = r.varint()
  const sourceHash = r.u32()
  const sourceRawUtf8Len = r.varint()
  const sourceMode = r.u8()
  const sourceWire = r.vbytes()

  // Known-source fast path: skip LZ4 decompression & UTF-8 TextDecoder when caller already holds exact source!
  let sourceText: string
  if (
    knownSource !== undefined &&
    knownSource.length === sourceUtf16Len &&
    fastUtf16Hash(knownSource) === sourceHash
  ) {
    sourceText = knownSource
  } else {
    let utf8Bytes: Uint8Array
    if (sourceMode === 0) {
      if (sourceWire.byteLength !== sourceRawUtf8Len) {
        throw new PersistenceCorruptionError(`source byte length mismatch: ${sourceWire.byteLength} != ${sourceRawUtf8Len}`)
      }
      utf8Bytes = sourceWire
    } else if (sourceMode === BLOCK_FLAG_LZ4) {
      try {
        utf8Bytes = lz4DecompressBlock(sourceWire, sourceRawUtf8Len)
      } catch (err) {
        throw new PersistenceCorruptionError(`LZ4 source decode failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    } else {
      throw new PersistenceCorruptionError(`unknown source mode ${sourceMode}`)
    }
    sourceText = SHARED_DECODER.decode(utf8Bytes)
    if (sourceText.length !== sourceUtf16Len) {
      throw new PersistenceCorruptionError(`source UTF-16 length mismatch: ${sourceText.length} != ${sourceUtf16Len}`)
    }
  }

  const tokenPagesWire = hasTokenPages ? r.vbytes() : undefined
  const syntax = readSnapshotV2(r, revId, layoutConfig)

  let cachedViewport: Omit<CachedViewportHtml, 'source'> | undefined
  if (hasViewportHtml) {
    const vpTheme = decodeDialectCode(r)
    const vpEnd = r.varint()
    const vpRawLen = r.varint()
    const vpMode = r.u8()
    if ((vpMode & ~VP_MODE_VALID_MASK) !== 0) {
      throw new PersistenceCorruptionError(`unknown viewport HTML mode ${vpMode}`)
    }
    const vpCompressed = (vpMode & BLOCK_FLAG_LZ4) !== 0
    const vpWire = r.vbytes()
    if (!vpCompressed && vpWire.byteLength !== vpRawLen) {
      throw new PersistenceCorruptionError(`viewport HTML length mismatch: ${vpWire.byteLength} != ${vpRawLen}`)
    }
    if (vpEnd > sourceUtf16Len) {
      throw new PersistenceCorruptionError(`viewport HTML end ${vpEnd} exceeds source length ${sourceUtf16Len}`)
    }
    cachedViewport = {
      theme: vpTheme,
      end: vpEnd,
      folioMode: (vpMode & VP_FLAG_FOLIO) !== 0,
      emitOccurrenceIds: (vpMode & VP_FLAG_OCC_IDS) !== 0,
      allowBlobImages: (vpMode & VP_FLAG_BLOB_IMAGES) !== 0,
      boxTitleLineBreaks: (vpMode & VP_FLAG_NO_BOX_TITLE_BR) === 0,
      rawByteLen: vpRawLen,
      compressed: vpCompressed,
      wire: vpWire,
      html: null,
    }
  }

  if (r.remaining !== 0) {
    throw new PersistenceCorruptionError(`trailing garbage (${r.remaining} unread bytes)`)
  }

  // O(1) structural root integrity verification (chunk-level bounds verified on demand!)
  if (syntax.utf16Width !== sourceUtf16Len) {
    throw new PersistenceCorruptionError(`syntax.utf16Width (${syntax.utf16Width}) !== source.utf16Length (${sourceUtf16Len})`)
  }

  const source = VNextSourceSnapshot.fromString(sourceText)
  if (cachedViewport) {
    VIEWPORT_HTML_CACHE.set(syntax.root, { ...cachedViewport, source })
  }
  const rev: VNextDocumentRevision = {
    id: revId,
    parentRevisionId: null,
    historyBranchId: branchId,
    source,
    syntax,
    tokenIndex: undefined as unknown as VNextTokenIndex,
    hasParsedTokenIndex,
    deltaFromParent: null,
    dialectConfig: { dialect, pairing, strictMode, tagRegistryVersion },
    occAllocator: new BoundedIdAllocator<OccurrenceId>('OccurrenceId', syntax.nextOccurrenceId),
  }

  const tokenFactory = tokenPagesWire
    ? () => decodeTokenPagesV2(tokenPagesWire, pairing, layoutConfig)
    : hasParsedTokenIndex
      ? () => VNextTokenIndex.build(sourceText, pairing, layoutConfig)
      : () => new VNextTokenIndex([], pairing, layoutConfig)

  return attachLazyTokenIndex(rev, tokenFactory, tokenPagesWire)
}

function deserializeVNextRevisionV1(
  archive: Uint8Array,
  storedChecksum: number,
): VNextDocumentRevision {
  const payload = archive.subarray(12)
  const actualChecksum = fnv1aBytes(payload)
  if (storedChecksum !== actualChecksum) {
    throw new PersistenceCorruptionError(
      `checksum mismatch (stored=0x${storedChecksum.toString(16)}, actual=0x${actualChecksum.toString(16)})`,
    )
  }

  const r = new BinaryReader(payload)
  const revId = r.u32() as RevisionId
  const branchId = r.u32() as HistoryBranchId
  const dialect = r.str() as DialectConfig['dialect']
  const pairing = r.str() as DialectConfig['pairing']
  const strictMode = r.u8() === 1
  const tagRegistryVersion = r.u32()
  const layoutConfig: VNextLayoutConfig = {
    chunkCapacity: r.u32(),
    branchFactor: r.u32(),
    tokensPerPage: r.u32(),
  }
  const sourceText = r.str()
  const source = VNextSourceSnapshot.fromString(sourceText)
  const syntax = readSnapshotV1(r, revId, layoutConfig)
  if (r.remaining !== 0) {
    throw new PersistenceCorruptionError(`trailing garbage (${r.remaining} unread bytes)`)
  }

  const rev: VNextDocumentRevision = {
    id: revId,
    parentRevisionId: null,
    historyBranchId: branchId,
    source,
    syntax,
    tokenIndex: undefined as unknown as VNextTokenIndex,
    hasParsedTokenIndex: true,
    deltaFromParent: null,
    dialectConfig: { dialect, pairing, strictMode, tagRegistryVersion },
    occAllocator: new BoundedIdAllocator<OccurrenceId>('OccurrenceId', syntax.nextOccurrenceId),
  }
  attachLazyTokenIndex(rev, () => VNextTokenIndex.build(sourceText, pairing, layoutConfig))

  try {
    assertRevisionInvariants(rev)
  } catch (err) {
    throw new PersistenceCorruptionError(`reopened revision failed invariants: ${err instanceof Error ? err.message : String(err)}`)
  }
  return rev
}

export function deserializeVNextRevision(
  archive: Uint8Array,
  knownSource?: string,
): VNextDocumentRevision {
  if (archive.byteLength < 12) {
    throw new PersistenceCorruptionError(`archive too short (${archive.byteLength} bytes)`)
  }
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
  const magic = view.getUint32(0, true)
  if (magic !== MAGIC) {
    throw new PersistenceCorruptionError(`invalid magic 0x${magic.toString(16)}`)
  }
  const version = view.getUint32(4, true)
  const storedChecksum = view.getUint32(8, true)
  if (version === FORMAT_VERSION_V2) {
    return deserializeVNextRevisionV2(archive, storedChecksum, knownSource)
  }
  if (version === FORMAT_VERSION_V1) {
    return deserializeVNextRevisionV1(archive, storedChecksum)
  }
  throw new PersistenceCorruptionError(`unsupported format version ${version}`)
}

// ─── Phase 6.0: Differential Manifest + Chunk Store (IndexedDB-ready model) ──

const MANIFEST_MAGIC = 0x5156584d // 'QVXM'
const DIFF_FORMAT_VERSION = 1

export interface DifferentialSaveMetrics {
  readonly chunksWritten: number
  readonly chunksReused: number
  readonly chunkBytesWritten: number
  readonly manifestBytesWritten: number
  readonly totalBytesWritten: number
}

function serializeSingleChunkRecord(item: VNextSyntaxChunk): Uint8Array {
  const w = new BinaryWriter()
  w.u32(item.rowCount)
  w.u32(item.rootCount)
  w.u32(item.utf16Width)
  w.u32(item.blockCount)
  w.u32(item.landmarkCount)
  w.u32(item.flagsMask)
  w.u32(item.occMin)
  w.u32(item.occMax)
  w.u8(item.occContiguous ? 1 : 0)
  w.bytes(new Uint8Array(item.exportLegacyU32Buffer()))
  for (let i = 0; i < item.rowCount; i++) w.u16(item.kindId(i))
  for (let i = 0; i < item.rootCount; i++) w.u32(item.rootSlot(i))
  if (!item.occContiguous) {
    for (let i = 0; i < item.rowCount; i++) w.u32(item.occurrenceId(i))
  }
  const synSlots: number[] = []
  const attrSlots: number[] = []
  const titleSlots: number[] = []
  for (let i = 0; i < item.rowCount; i++) {
    if (item.syntheticText(i) !== undefined) synSlots.push(i)
    if (item.attrText(i) !== undefined) attrSlots.push(i)
    if (item.titleSubtree(i) !== undefined) titleSlots.push(i)
  }
  w.u32(synSlots.length); for (const s of synSlots) { w.u32(s); w.str(item.syntheticText(s)!) }
  w.u32(attrSlots.length); for (const s of attrSlots) { w.u32(s); w.str(item.attrText(s)!) }
  w.u32(titleSlots.length); for (const s of titleSlots) { w.u32(s); writeSnapshotV1(w, item.titleSubtree(s)!) }

  const payload = w.finish()
  const checksum = fnv1aBytes(payload)
  const out = new Uint8Array(4 + payload.byteLength)
  new DataView(out.buffer).setUint32(0, checksum, true)
  out.set(payload, 4)
  return out
}

function deserializeSingleChunkRecord(
  record: Uint8Array,
  layoutConfig: VNextLayoutConfig,
): VNextSyntaxChunk {
  if (record.byteLength < 4) throw new PersistenceCorruptionError('chunk record too short')
  const stored = new DataView(record.buffer, record.byteOffset, record.byteLength).getUint32(0, true)
  const payload = record.subarray(4)
  const actual = fnv1aBytes(payload)
  if (stored !== actual) {
    throw new PersistenceCorruptionError(`chunk record checksum mismatch (0x${stored.toString(16)} !== 0x${actual.toString(16)})`)
  }
  const r = new BinaryReader(payload)
  const rowCount = r.u32()
  const rootCount = r.u32()
  const utf16Width = r.u32()
  const blockCount = r.u32()
  const landmarkCount = r.u32()
  const flagsMask = r.u32()
  const occMin = r.u32() as OccurrenceId
  const occMax = r.u32() as OccurrenceId
  const occContiguous = r.u8() === 1
  const rawBuf = r.bytes()
  if (rawBuf.byteLength !== rowCount * 7 * 4) {
    throw new PersistenceCorruptionError('chunk record buffer size mismatch')
  }
  const buffer = new ArrayBuffer(rawBuf.byteLength)
  new Uint8Array(buffer).set(rawBuf)
  const kindIds = new Uint16Array(rowCount)
  for (let i = 0; i < rowCount; i++) kindIds[i] = r.u16()
  const rootSlots = new Uint32Array(rootCount)
  for (let i = 0; i < rootCount; i++) rootSlots[i] = r.u32()
  let occIds: Uint32Array | null = null
  if (!occContiguous) {
    occIds = new Uint32Array(rowCount)
    for (let i = 0; i < rowCount; i++) occIds[i] = r.u32()
  }
  const synCount = r.u32()
  const syntheticTexts = synCount > 0 ? new Map<number, string>() : null
  for (let i = 0; i < synCount; i++) syntheticTexts!.set(r.u32(), r.str())
  const attrCount = r.u32()
  const attrTexts = attrCount > 0 ? new Map<number, string>() : null
  for (let i = 0; i < attrCount; i++) attrTexts!.set(r.u32(), r.str())
  const titleCount = r.u32()
  const titleSubtrees = titleCount > 0 ? new Map<number, VNextSyntaxSnapshot>() : null
  for (let i = 0; i < titleCount; i++) titleSubtrees!.set(r.u32(), readSnapshotV1(r, 0 as RevisionId, layoutConfig))
  return new VNextSyntaxChunk({
    rowCount, rootCount, utf16Width, blockCount, landmarkCount, flagsMask,
    occMin, occMax, occContiguous, buffer, layout: LEGACY_U32_CHUNK_LAYOUT, kindIds, occIds, rootSlots,
    attrTexts, syntheticTexts, titleSubtrees,
  })
}

/**
 * In-memory IndexedDB-equivalent differential chunk store:
 *  - Reuses untouched chunks across saves by ChunkId (writes ONLY newly created chunks + manifest)
 *  - Atomic manifest commit (failed write leaves previous manifest untouched)
 *  - Fail-closed integrity check on both manifest and every referenced chunk record
 */
export class VNextDifferentialChunkStore {
  readonly chunks = new Map<number, Uint8Array>()
  readonly manifests = new Map<string, Uint8Array>()

  saveDifferential(docId: string, rev: VNextDocumentRevision, options?: { simulateWriteError?: boolean }): DifferentialSaveMetrics {
    const stagedChunks = new Map<number, Uint8Array>()
    let chunksWritten = 0
    let chunksReused = 0
    let chunkBytesWritten = 0

    const mw = new BinaryWriter()
    mw.u32(rev.id)
    mw.u32(rev.historyBranchId)
    mw.str(rev.dialectConfig.dialect)
    mw.str(rev.dialectConfig.pairing)
    mw.u8(rev.dialectConfig.strictMode ? 1 : 0)
    mw.u32(rev.dialectConfig.tagRegistryVersion)
    mw.u32(rev.syntax.config.chunkCapacity)
    mw.u32(rev.syntax.config.branchFactor)
    mw.u32(rev.syntax.config.tokensPerPage)
    mw.u32(rev.syntax.nextOccurrenceId)
    mw.u32(rev.syntax.kinds.length)
    for (let i = 0; i < rev.syntax.kinds.length; i++) mw.str(rev.syntax.kinds[i])

    const writeTopo = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch) => {
      if (item.kind === 'branch') {
        for (let i = 0; i < item.children.length; i++) writeTopo(item.children[i])
        return
      }
      if (item.kind === 'chunk') {
        mw.u8(1)
        mw.u32(item.chunkId)
        if (this.chunks.has(item.chunkId)) {
          chunksReused++
        } else {
          const rec = serializeSingleChunkRecord(item)
          stagedChunks.set(item.chunkId, rec)
          chunksWritten++
          chunkBytesWritten += rec.byteLength
        }
        return
      }
      mw.u8(2)
      mw.u32(item.occurrenceId)
      mw.u16(item.kindId)
      mw.u32(item.leading)
      mw.u32(item.trailing)
      mw.u32(item.selfFlags)
      if (item.titleSubtree !== undefined) {
        const tw = new BinaryWriter()
        writeSnapshotV1(tw, item.titleSubtree)
        const titlePayload = tw.finish()
        const titleChecksum = fnv1aBytes(titlePayload)
        const rec = new Uint8Array(4 + titlePayload.byteLength)
        new DataView(rec.buffer).setUint32(0, titleChecksum, true)
        rec.set(titlePayload, 4)

        let titleKey = (0x80000000 | (titleChecksum & 0x7fffffff)) >>> 0
        for (let probe = 0; probe < 65_536; probe++) {
          const existing = stagedChunks.get(titleKey) ?? this.chunks.get(titleKey)
          if (existing === undefined) {
            stagedChunks.set(titleKey, rec)
            chunksWritten++
            chunkBytesWritten += rec.byteLength
            break
          }
          if (bytesEqual(existing, rec)) {
            chunksReused++
            break
          }
          titleKey = (0x80000000 | ((titleKey + 1) & 0x7fffffff)) >>> 0
          if (probe === 65_535) {
            throw new PersistenceCorruptionError('content-addressed titleSubtree probe table exhausted')
          }
        }
        mw.u8(2)
        mw.u32(titleKey)
      } else {
        mw.u8(0)
      }
      const items: (VNextSyntaxChunk | VNextContainerNode)[] = []
      const collect = (b: VNextChildBranch) => {
        for (let i = 0; i < b.children.length; i++) {
          const c = b.children[i]
          if (c.kind === 'branch') collect(c)
          else items.push(c)
        }
      }
      collect(item.body)
      mw.u32(items.length)
      for (let i = 0; i < items.length; i++) writeTopo(items[i])
    }

    writeTopo(rev.syntax.root)
    const payload = mw.finish()
    const checksum = fnv1aBytes(payload)
    const manifest = new Uint8Array(12 + payload.byteLength)
    const view = new DataView(manifest.buffer)
    view.setUint32(0, MANIFEST_MAGIC, true)
    view.setUint32(4, DIFF_FORMAT_VERSION, true)
    view.setUint32(8, checksum, true)
    manifest.set(payload, 12)

    if (options?.simulateWriteError) {
      throw new Error('Simulated IndexedDB transaction abort')
    }
    for (const [id, bytes] of stagedChunks) this.chunks.set(id, bytes)
    this.manifests.set(docId, manifest)

    return {
      chunksWritten,
      chunksReused,
      chunkBytesWritten,
      manifestBytesWritten: manifest.byteLength,
      totalBytesWritten: chunkBytesWritten + manifest.byteLength,
    }
  }

  /** Reopen from differential manifest + chunk store given durable UTF-16 source text. */
  loadDifferential(docId: string, durableSourceText: string): VNextDocumentRevision {
    const manifest = this.manifests.get(docId)
    if (!manifest || manifest.byteLength < 12) {
      throw new PersistenceCorruptionError(`missing or truncated manifest for "${docId}"`)
    }
    const view = new DataView(manifest.buffer, manifest.byteOffset, manifest.byteLength)
    if (view.getUint32(0, true) !== MANIFEST_MAGIC) {
      throw new PersistenceCorruptionError('invalid manifest magic')
    }
    if (view.getUint32(4, true) !== DIFF_FORMAT_VERSION) {
      throw new PersistenceCorruptionError('unsupported manifest version')
    }
    const storedChecksum = view.getUint32(8, true)
    const payload = manifest.subarray(12)
    if (fnv1aBytes(payload) !== storedChecksum) {
      throw new PersistenceCorruptionError('manifest checksum mismatch')
    }

    const r = new BinaryReader(payload)
    const revId = r.u32() as RevisionId
    const branchId = r.u32() as HistoryBranchId
    const dialect = r.str() as DialectConfig['dialect']
    const pairing = r.str() as DialectConfig['pairing']
    const strictMode = r.u8() === 1
    const tagRegistryVersion = r.u32()
    const layoutConfig: VNextLayoutConfig = {
      chunkCapacity: r.u32(),
      branchFactor: r.u32(),
      tokensPerPage: r.u32(),
    }
    const nextOccurrenceId = r.u32() as OccurrenceId
    const kindCount = r.u32()
    const kinds: string[] = new Array(kindCount)
    for (let i = 0; i < kindCount; i++) kinds[i] = r.str()

    const readTopo = (): VNextSyntaxChunk | VNextContainerNode => {
      const tag = r.u8()
      if (tag === 1) {
        const chunkId = r.u32()
        const rec = this.chunks.get(chunkId)
        if (!rec) throw new PersistenceCorruptionError(`missing referenced chunk ${chunkId}`)
        return deserializeSingleChunkRecord(rec, layoutConfig)
      }
      if (tag === 2) {
        const occurrenceId = r.u32() as OccurrenceId
        const kindId = r.u16()
        const leading = r.u32()
        const trailing = r.u32()
        const selfFlags = r.u32()
        const titleTag = r.u8()
        let titleSubtree: VNextSyntaxSnapshot | undefined
        if (titleTag === 1) {
          titleSubtree = readSnapshotV1(r, 0 as RevisionId, layoutConfig)
        } else if (titleTag === 2) {
          const titleKey = r.u32()
          const trec = this.chunks.get(titleKey)
          if (!trec || trec.byteLength < 4) {
            throw new PersistenceCorruptionError(`missing referenced titleSubtree ${titleKey}`)
          }
          const storedTitleCsum = new DataView(trec.buffer, trec.byteOffset, trec.byteLength).getUint32(0, true)
          const tPayload = trec.subarray(4)
          if (fnv1aBytes(tPayload) !== storedTitleCsum) {
            throw new PersistenceCorruptionError(`titleSubtree checksum mismatch for key ${titleKey}`)
          }
          titleSubtree = readSnapshotV1(new BinaryReader(tPayload), 0 as RevisionId, layoutConfig)
        }
        const childCount = r.u32()
        const children: (VNextSyntaxChunk | VNextContainerNode)[] = new Array(childCount)
        for (let i = 0; i < childCount; i++) children[i] = readTopo()
        const kindName = kinds[kindId] ?? ''
        return new VNextContainerNode({
          occurrenceId, kindId, leading, trailing, selfFlags,
          isBlock: isVNextCountedBlockKind(kindName) > 0,
          isLandmark: isVNextLandmarkKind(kindName) > 0,
          titleSubtree,
          body: buildVNextBranchTree(children, layoutConfig.branchFactor),
        })
      }
      throw new PersistenceCorruptionError(`unknown topology tag ${tag}`)
    }

    const root = readTopo()
    if (root.kind !== 'container') throw new PersistenceCorruptionError('manifest root must be ContainerNode')
    const syntax = new VNextSyntaxSnapshot({ revisionId: revId, root, kinds, config: layoutConfig, nextOccurrenceId })
    const source = VNextSourceSnapshot.fromString(durableSourceText)
    const rev: VNextDocumentRevision = {
      id: revId,
      parentRevisionId: null,
      historyBranchId: branchId,
      source,
      syntax,
      tokenIndex: undefined as unknown as VNextTokenIndex,
      hasParsedTokenIndex: true,
      deltaFromParent: null,
      dialectConfig: { dialect, pairing, strictMode, tagRegistryVersion },
      occAllocator: new BoundedIdAllocator<OccurrenceId>('OccurrenceId', nextOccurrenceId),
    }
    attachLazyTokenIndex(rev, () => VNextTokenIndex.build(durableSourceText, pairing, layoutConfig))
    assertRevisionInvariants(rev)
    return rev
  }

  /**
   * Mark-and-sweep garbage collection of obsolete chunks/titleSubtrees
   * not referenced by any committed manifest in `this.manifests`.
   */
  gcOrphanChunks(): { readonly liveChunkCount: number; readonly collectedCount: number; readonly bytesFreed: number } {
    const liveKeys = new Set<number>()
    for (const manifest of this.manifests.values()) {
      if (manifest.byteLength < 12) continue
      const r = new BinaryReader(manifest.subarray(12))
      r.u32(); r.u32(); r.str(); r.str(); r.u8(); r.u32()
      r.u32(); r.u32(); r.u32(); r.u32()
      const kindCount = r.u32()
      for (let i = 0; i < kindCount; i++) r.str()
      const scanTopo = () => {
        const tag = r.u8()
        if (tag === 1) {
          liveKeys.add(r.u32())
          return
        }
        if (tag === 2) {
          r.u32(); r.u16(); r.u32(); r.u32(); r.u32()
          const titleTag = r.u8()
          if (titleTag === 2) liveKeys.add(r.u32())
          else if (titleTag === 1) {
            return
          }
          const childCount = r.u32()
          for (let i = 0; i < childCount; i++) scanTopo()
        }
      }
      scanTopo()
    }
    let collectedCount = 0
    let bytesFreed = 0
    for (const [key, val] of this.chunks.entries()) {
      if (!liveKeys.has(key)) {
        bytesFreed += val.byteLength
        this.chunks.delete(key)
        collectedCount++
      }
    }
    return { liveChunkCount: liveKeys.size, collectedCount, bytesFreed }
  }
}
