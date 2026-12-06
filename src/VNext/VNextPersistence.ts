/**
 * Quasar vNext — Phase 3: Direct Binary Chunk Persistence with Integrity Verification
 *
 * Serializes a VNextDocumentRevision directly from chunk ArrayBuffers (no JSON AST
 * re-encoding) with:
 *  - Magic header ('QVXB'), format version, FNV-1a integrity checksum over entire payload
 *  - 100% preservation of OccurrenceIds, chunk boundaries, ContainerNode topology,
 *    dialectConfig, layoutConfig, and rich titleSubtrees
 *  - Strict fail-closed rejection (`PersistenceCorruptionError`) on truncated,
 *    tampered, unknown-version, or invariant-violating archives
 */

import { isCountedBlockKind } from '../Syntax/blockKinds'
import { isLandmarkKind } from '../Syntax/GreenNode'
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
  buildVNextBranchTree,
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './SyntaxSnapshot'
import { VNextTokenIndex } from './TokenIndex'

const MAGIC = 0x51565842 // 'QVXB'
const FORMAT_VERSION = 1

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

function fnv1aBytes(data: Uint8Array, start = 0, end = data.length): number {
  let h = 0x811c9dc5
  for (let i = start; i < end; i++) {
    h ^= data[i]
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

class BinaryWriter {
  private buf = new Uint8Array(4096)
  private view = new DataView(this.buf.buffer)
  private pos = 0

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

  bytes(src: Uint8Array): void {
    this.u32(src.byteLength)
    this.ensure(src.byteLength)
    this.buf.set(src, this.pos)
    this.pos += src.byteLength
  }

  str(s: string): void {
    const encoded = new TextEncoder().encode(s)
    this.bytes(encoded)
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos)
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

  bytes(): Uint8Array {
    const len = this.u32()
    this.need(len)
    const slice = this.buf.slice(this.pos, this.pos + len)
    this.pos += len
    return slice
  }

  str(): string {
    return new TextDecoder().decode(this.bytes())
  }

  get remaining(): number { return this.buf.byteLength - this.pos }
}

function writeSnapshot(w: BinaryWriter, snap: VNextSyntaxSnapshot): void {
  w.u32(snap.nextOccurrenceId)
  w.u32(snap.kinds.length)
  for (let i = 0; i < snap.kinds.length; i++) w.str(snap.kinds[i])

  const writeItem = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch) => {
    if (item.kind === 'branch') {
      // Flatten branches on write and rebuild deterministically on read with branchFactor
      for (let i = 0; i < item.children.length; i++) writeItem(item.children[i])
      return
    }
    if (item.kind === 'chunk') {
      w.u8(1) // tag: SyntaxChunk
      w.u32(item.rowCount)
      w.u32(item.rootCount)
      w.u32(item.utf16Width)
      w.u32(item.blockCount)
      w.u32(item.landmarkCount)
      w.u32(item.flagsMask)
      w.u32(item.occMin)
      w.u32(item.occMax)
      w.u8(item.occContiguous ? 1 : 0)
      // Direct raw ArrayBuffer dump (no JSON!)
      w.bytes(new Uint8Array(item.cloneBuffer()))
      // kindIds
      for (let i = 0; i < item.rowCount; i++) w.u16(item.kindId(i))
      // rootSlots
      for (let i = 0; i < item.rootCount; i++) w.u32(item.rootSlot(i))
      // explicit occIds only if non-contiguous
      if (!item.occContiguous) {
        for (let i = 0; i < item.rowCount; i++) w.u32(item.occurrenceId(i))
      }
      // sparse syntheticTexts + attrTexts + titleSubtrees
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
      for (const s of titleSlots) { w.u32(s); writeSnapshot(w, item.titleSubtree(s)!) }
      return
    }
    // ContainerNode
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
    if (item.titleSubtree !== undefined) writeSnapshot(w, item.titleSubtree)

    // Count flattened direct items under item.body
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

function readSnapshot(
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
      for (let i = 0; i < titleCount; i++) titleSubtrees!.set(r.u32(), readSnapshot(r, 0 as RevisionId, layoutConfig))

      return new VNextSyntaxChunk({
        rowCount, rootCount, utf16Width, blockCount, landmarkCount, flagsMask,
        occMin, occMax, occContiguous, buffer, kindIds, occIds, rootSlots,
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
      const titleSubtree = r.u8() === 1 ? readSnapshot(r, 0 as RevisionId, layoutConfig) : undefined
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
        isBlock: isCountedBlockKind(kindName) > 0,
        isLandmark: isLandmarkKind(kindName) > 0,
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

export function serializeVNextRevision(rev: VNextDocumentRevision): Uint8Array {
  const payloadWriter = new BinaryWriter()
  // Header metadata
  payloadWriter.u32(rev.id)
  payloadWriter.u32(rev.historyBranchId)
  payloadWriter.str(rev.dialectConfig.dialect)
  payloadWriter.str(rev.dialectConfig.pairing)
  payloadWriter.u8(rev.dialectConfig.strictMode ? 1 : 0)
  payloadWriter.u32(rev.dialectConfig.tagRegistryVersion)
  payloadWriter.u32(rev.syntax.config.chunkCapacity)
  payloadWriter.u32(rev.syntax.config.branchFactor)
  payloadWriter.u32(rev.syntax.config.tokensPerPage)
  // Source text
  payloadWriter.str(rev.source.slice(0, rev.source.utf16Length))
  // SyntaxSnapshot (direct raw ArrayBuffer chunks)
  writeSnapshot(payloadWriter, rev.syntax)

  const payload = payloadWriter.finish()
  const checksum = fnv1aBytes(payload)

  const out = new Uint8Array(12 + payload.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, MAGIC, true)
  view.setUint32(4, FORMAT_VERSION, true)
  view.setUint32(8, checksum, true)
  out.set(payload, 12)
  return out
}

export function deserializeVNextRevision(archive: Uint8Array): VNextDocumentRevision {
  if (archive.byteLength < 12) {
    throw new PersistenceCorruptionError(`archive too short (${archive.byteLength} bytes)`)
  }
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
  const magic = view.getUint32(0, true)
  if (magic !== MAGIC) {
    throw new PersistenceCorruptionError(`invalid magic 0x${magic.toString(16)}`)
  }
  const version = view.getUint32(4, true)
  if (version !== FORMAT_VERSION) {
    throw new PersistenceCorruptionError(`unsupported format version ${version}`)
  }
  const storedChecksum = view.getUint32(8, true)
  const payload = archive.subarray(12)
  const actualChecksum = fnv1aBytes(payload)
  if (storedChecksum !== actualChecksum) {
    throw new PersistenceCorruptionError(`checksum mismatch (stored=0x${storedChecksum.toString(16)}, actual=0x${actualChecksum.toString(16)})`)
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
  const syntax = readSnapshot(r, revId, layoutConfig)
  if (r.remaining !== 0) {
    throw new PersistenceCorruptionError(`trailing garbage (${r.remaining} unread bytes)`)
  }

  const rev: VNextDocumentRevision = {
    id: revId,
    parentRevisionId: null,
    historyBranchId: branchId,
    source,
    syntax,
    tokenIndex: VNextTokenIndex.build(sourceText, pairing, layoutConfig),
    deltaFromParent: null,
    dialectConfig: { dialect, pairing, strictMode, tagRegistryVersion },
    occAllocator: new BoundedIdAllocator<OccurrenceId>('OccurrenceId', syntax.nextOccurrenceId),
  }

  // Fail-closed invariant verification before returning reopened revision!
  try {
    assertRevisionInvariants(rev)
  } catch (err) {
    throw new PersistenceCorruptionError(`reopened revision failed invariants: ${err instanceof Error ? err.message : String(err)}`)
  }
  return rev
}

// ─── Phase 6.0: Differential Manifest + Chunk Store (IndexedDB-ready model) ──

const MANIFEST_MAGIC = 0x5156584d // 'QVXM'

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
  w.bytes(new Uint8Array(item.cloneBuffer()))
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
  w.u32(titleSlots.length); for (const s of titleSlots) { w.u32(s); writeSnapshot(w, item.titleSubtree(s)!) }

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
  for (let i = 0; i < titleCount; i++) titleSubtrees!.set(r.u32(), readSnapshot(r, 0 as RevisionId, layoutConfig))
  return new VNextSyntaxChunk({
    rowCount, rootCount, utf16Width, blockCount, landmarkCount, flagsMask,
    occMin, occMax, occContiguous, buffer, kindIds, occIds, rootSlots,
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

    // Write topology referencing ChunkIds instead of embedding raw chunk buffers!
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
      // Phase 7B.1 Front 4: content-address container titleSubtrees in chunk store instead of embedding inline!
      // Phase 6C.4: collision-safe open addressing with byte-for-byte payload verification.
      if (item.titleSubtree !== undefined) {
        const tw = new BinaryWriter()
        writeSnapshot(tw, item.titleSubtree)
        const titlePayload = tw.finish()
        const titleChecksum = fnv1aBytes(titlePayload)
        const rec = new Uint8Array(4 + titlePayload.byteLength)
        new DataView(rec.buffer).setUint32(0, titleChecksum, true)
        rec.set(titlePayload, 4)

        let titleKey = (0x80000000 | (titleChecksum & 0x7fffffff)) >>> 0
        let reused = false
        for (let probe = 0; probe < 65_536; probe++) {
          const existing = stagedChunks.get(titleKey) ?? this.chunks.get(titleKey)
          if (existing === undefined) {
            stagedChunks.set(titleKey, rec)
            chunksWritten++
            chunkBytesWritten += rec.byteLength
            break
          }
          if (bytesEqual(existing, rec)) {
            reused = true
            chunksReused++
            break
          }
          // Hash collision detected: linear-probe in the high-bit content-address namespace
          titleKey = (0x80000000 | ((titleKey + 1) & 0x7fffffff)) >>> 0
          if (probe === 65_535) {
            throw new PersistenceCorruptionError('content-addressed titleSubtree probe table exhausted')
          }
        }
        mw.u8(2) // tag 2 = content-addressed titleSubtree reference
        mw.u32(titleKey)
        void reused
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
    view.setUint32(4, FORMAT_VERSION, true)
    view.setUint32(8, checksum, true)
    manifest.set(payload, 12)

    // Atomic commit boundary: if write fails here, neither chunks nor manifest are committed!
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
    if (view.getUint32(4, true) !== FORMAT_VERSION) {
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
          titleSubtree = readSnapshot(r, 0 as RevisionId, layoutConfig)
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
          titleSubtree = readSnapshot(new BinaryReader(tPayload), 0 as RevisionId, layoutConfig)
        }
        const childCount = r.u32()
        const children: (VNextSyntaxChunk | VNextContainerNode)[] = new Array(childCount)
        for (let i = 0; i < childCount; i++) children[i] = readTopo()
        const kindName = kinds[kindId] ?? ''
        return new VNextContainerNode({
          occurrenceId, kindId, leading, trailing, selfFlags,
          isBlock: isCountedBlockKind(kindName) > 0,
          isLandmark: isLandmarkKind(kindName) > 0,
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
      tokenIndex: VNextTokenIndex.build(durableSourceText, pairing, layoutConfig),
      deltaFromParent: null,
      dialectConfig: { dialect, pairing, strictMode, tagRegistryVersion },
      occAllocator: new BoundedIdAllocator<OccurrenceId>('OccurrenceId', nextOccurrenceId),
    }
    assertRevisionInvariants(rev)
    return rev
  }

  /**
   * Phase 7B.1 Front 4: Mark-and-sweep garbage collection of obsolete chunks/titleSubtrees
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
            // Legacy inline titleSubtree — skip not needed for v2 manifests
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
