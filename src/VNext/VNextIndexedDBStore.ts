/**
 * Quasar vNext — Phase 6B.1: Real IndexedDB Differential Chunk Store
 *
 * Persists `QVXM` manifests and content-addressed `ChunkId` records in a real
 * Web IndexedDB database (`IDBFactory`) with:
 * - Differential writes: checks existing `chunkId` keys so untouched chunks are NEVER rewritten.
 * - Single atomic `readwrite` transaction across `['chunks', 'manifests']` (an abort
 *   or write error leaves the previous committed manifest untouched).
 * - Fail-closed integrity check (`PersistenceCorruptionError`) on reopen.
 */

import type { VNextDocumentRevision } from './DocumentRevision'
import {
  VNextDifferentialChunkStore,
  PersistenceCorruptionError,
  type DifferentialSaveMetrics,
} from './VNextPersistence'
import {
  VNEXT_ENGINE_VERSION,
  emitVNextTelemetry,
  getVNextTelemetryCounters,
  type VNextLockMode,
} from './VNextTelemetry'

const STORE_CHUNKS = 'chunks'
const STORE_MANIFESTS = 'manifests'

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'))
  })
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

/**
 * Process-wide per-database mutex map so multiple `VNextIndexedDBChunkStore`
 * instances targeting the same `dbName` (e.g. multiple windows/tabs or tests)
 * strictly serialize mutating saves and orphan GC sweeps.
 */
const sharedDbQueues = new Map<string, Promise<unknown>>()

interface NavigatorLocksLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

interface LockExecutionContext {
  readonly lockMode: VNextLockMode
  readonly hasCrossTabLock: boolean
  readonly lockFallbackReason?: 'security' | 'unavailable'
}

function isWebLockAcquisitionFallbackError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: unknown }).name
  // Deliberate AbortError (e.g. cancelled AbortSignal) MUST NOT reactivate a
  // cancelled operation via fallback — only SecurityError / NotSupportedError.
  return name === 'SecurityError' || name === 'NotSupportedError'
}

export interface GcOrphanChunksOptions {
  /**
   * Explicitly allow destructive orphan GC when cross-tab Web Locks are unavailable
   * (e.g. single-process Node/Vitest runtimes where no second tab can exist).
   * In browsers without cross-tab coordination, defaults to `false` (fail-safe skip).
   */
  readonly allowWithoutCrossTabLock?: boolean
}

export interface GcOrphanChunksResult {
  readonly liveChunkCount: number
  readonly collectedCount: number
  readonly bytesFreed: number
  readonly skippedReason?: 'no_cross_tab_lock'
}

export class VNextIndexedDBChunkStore {
  private readonly idb: IDBFactory
  private readonly dbName: string
  private dbPromise: Promise<IDBDatabase> | null = null

  /**
   * Two-layer serialization:
   * 1. Process-wide `sharedDbQueues` serializes multiple store instances in one runtime.
   * 2. Cross-tab `navigator.locks.request` serializes independent browser tabs when available.
   *
   * Acquisition errors (`SecurityError` / `NotSupportedError` / `AbortError` before `fn`
   * runs) fall back cleanly to `sharedDbQueues` with an explicit `invoked` guard so `fn`
   * executes EXACTLY ONCE and errors thrown BY `fn()` are NEVER retried or swallowed.
   */
  private enqueueOp<T>(fn: (ctx: LockExecutionContext) => Promise<T>): Promise<T> {
    const lockName = `quasar-vnext-idb:${this.dbName}`
    const runWithCrossTabLock = async (): Promise<T> => {
      const locks = (typeof navigator !== 'undefined'
        ? (navigator as unknown as { locks?: NavigatorLocksLike }).locks
        : undefined)
      if (locks && typeof locks.request === 'function') {
        let invoked = false
        try {
          return await locks.request(lockName, () => {
            invoked = true
            return fn({ lockMode: 'web_locks', hasCrossTabLock: true })
          })
        } catch (err) {
          if (!invoked && isWebLockAcquisitionFallbackError(err)) {
            return fn({ lockMode: 'in_process_fallback', hasCrossTabLock: false, lockFallbackReason: 'security' })
          }
          throw err
        }
      }
      return fn({ lockMode: 'in_process_fallback', hasCrossTabLock: false })
    }
    const prev = sharedDbQueues.get(this.dbName) ?? Promise.resolve()
    const run = prev.then(runWithCrossTabLock, runWithCrossTabLock)
    const settled = run.then(() => undefined, () => undefined)
    sharedDbQueues.set(this.dbName, settled)
    return run
  }

  constructor(dbName = 'quasar-vnext-chunks', idbFactory?: IDBFactory) {
    const resolved = idbFactory ?? (typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined)
    if (!resolved) {
      throw new Error('IndexedDB (IDBFactory) is not available in this runtime')
    }
    this.dbName = dbName
    this.idb = resolved
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = this.idb.open(this.dbName, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          db.createObjectStore(STORE_CHUNKS)
        }
        if (!db.objectStoreNames.contains(STORE_MANIFESTS)) {
          db.createObjectStore(STORE_MANIFESTS)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error(`Failed to open IndexedDB "${this.dbName}"`))
    })
    return this.dbPromise
  }

  /**
   * Differentially persist `rev` into real IndexedDB.
   * Only chunks whose `ChunkId` is not yet stored in the `chunks` object store are written,
   * committed atomically together with the updated `QVXM` manifest in a single `readwrite` tx.
   */
  async saveDifferential(
    docId: string,
    rev: VNextDocumentRevision,
    options?: { simulateAbort?: boolean },
  ): Promise<DifferentialSaveMetrics> {
    return this.enqueueOp(async (ctx) => {
      const t0 = Date.now()
      try {
        const db = await this.openDb()

        // 1. Read existing keys (and content-addressed title records with high bit set for collision-safe byte verification)
        const readTx = db.transaction([STORE_CHUNKS], 'readonly')
        const chunksReadStore = readTx.objectStore(STORE_CHUNKS)
        const existingKeys = (await idbRequest(chunksReadStore.getAllKeys())) as number[]
        const existingSet = new Set<number>(existingKeys)
        const titleRecords = new Map<number, Uint8Array>()
        for (const key of existingKeys) {
          if ((key & 0x80000000) !== 0) {
            const val = (await idbRequest(chunksReadStore.get(key))) as Uint8Array | undefined
            if (val) titleRecords.set(key, val instanceof Uint8Array ? val : new Uint8Array(val))
          }
        }

        // 2. Stage only missing chunks + new manifest using the canonical QVXM binary encoder
        const staging = new VNextDifferentialChunkStore()
        for (const key of existingSet) {
          // Real bytes for content-addressed titleSubtrees (enables collision probing); 0-byte sentinel for monotonic ChunkIds
          staging.chunks.set(key, titleRecords.get(key) ?? new Uint8Array(0))
        }
        const metrics = staging.saveDifferential(docId, rev)
        const manifestBytes = staging.manifests.get(docId)!

        // 3. Commit new chunks + manifest atomically in ONE IndexedDB readwrite transaction.
        // IndexedDB serializes overlapping readwrite transactions across tabs/processes,
        // so differential saves remain atomic and non-destructive even under in-process fallback.
        const writeTx = db.transaction([STORE_CHUNKS, STORE_MANIFESTS], 'readwrite')
        const chunksStore = writeTx.objectStore(STORE_CHUNKS)
        const manifestsStore = writeTx.objectStore(STORE_MANIFESTS)

        for (const [chunkId, record] of staging.chunks.entries()) {
          if (!existingSet.has(chunkId)) {
            chunksStore.put(record, chunkId)
          }
        }
        manifestsStore.put(manifestBytes, docId)

        if (options?.simulateAbort) {
          writeTx.abort()
          await idbTransactionDone(writeTx).catch(() => {})
          const c = getVNextTelemetryCounters()
          emitVNextTelemetry({
            kind: 'persistence_op',
            engineVersion: VNEXT_ENGINE_VERSION,
            backend: 'vnext',
            timestampMs: Date.now(),
            op: 'save',
            outcome: 'aborted',
            lockMode: ctx.lockMode,
            durationMs: Math.max(0, Date.now() - t0),
            totalOps: c.persistenceOps + 1,
            errorCount: c.persistenceErrors,
            abortedCount: c.persistenceAborts + 1,
            fallbackCount: c.lockFallbacks + (ctx.lockMode === 'in_process_fallback' ? 1 : 0),
            chunksWritten: 0,
            chunksSkipped: metrics.chunksReused,
          })
          throw new Error('Simulated IndexedDB transaction abort')
        }

        await idbTransactionDone(writeTx)
        const c = getVNextTelemetryCounters()
        emitVNextTelemetry({
          kind: 'persistence_op',
          engineVersion: VNEXT_ENGINE_VERSION,
          backend: 'vnext',
          timestampMs: Date.now(),
          op: 'save',
          outcome: 'ok',
          lockMode: ctx.lockMode,
          durationMs: Math.max(0, Date.now() - t0),
          totalOps: c.persistenceOps + 1,
          errorCount: c.persistenceErrors,
          abortedCount: c.persistenceAborts,
          fallbackCount: c.lockFallbacks + (ctx.lockMode === 'in_process_fallback' ? 1 : 0),
          chunksWritten: metrics.chunksWritten,
          chunksSkipped: metrics.chunksReused,
        })
        return metrics
      } catch (err) {
        if (!(err instanceof Error && err.message === 'Simulated IndexedDB transaction abort')) {
          const c = getVNextTelemetryCounters()
          emitVNextTelemetry({
            kind: 'persistence_op',
            engineVersion: VNEXT_ENGINE_VERSION,
            backend: 'vnext',
            timestampMs: Date.now(),
            op: 'save',
            outcome: 'error',
            lockMode: ctx.lockMode,
            durationMs: Math.max(0, Date.now() - t0),
            totalOps: c.persistenceOps + 1,
            errorCount: c.persistenceErrors + 1,
            abortedCount: c.persistenceAborts,
            fallbackCount: c.lockFallbacks + (ctx.lockMode === 'in_process_fallback' ? 1 : 0),
            chunksWritten: 0,
            chunksSkipped: 0,
          })
        }
        throw err
      }
    })
  }

  /**
   * Reopen a `VNextDocumentRevision` from real IndexedDB given durable UTF-16 `sourceText`.
   * Verifies manifest + chunk checksums fail-closed (`PersistenceCorruptionError`).
   */
  async loadDifferential(docId: string, durableSourceText: string): Promise<VNextDocumentRevision> {
    const db = await this.openDb()
    const tx = db.transaction([STORE_CHUNKS, STORE_MANIFESTS], 'readonly')
    const manifest = (await idbRequest(tx.objectStore(STORE_MANIFESTS).get(docId))) as Uint8Array | undefined
    if (!manifest) {
      throw new PersistenceCorruptionError(`No IndexedDB manifest found for "${docId}"`)
    }

    const chunkKeys = (await idbRequest(tx.objectStore(STORE_CHUNKS).getAllKeys())) as number[]
    const chunkVals = (await idbRequest(tx.objectStore(STORE_CHUNKS).getAll())) as Uint8Array[]

    const loader = new VNextDifferentialChunkStore()
    loader.manifests.set(docId, manifest instanceof Uint8Array ? manifest : new Uint8Array(manifest))
    for (let i = 0; i < chunkKeys.length; i++) {
      const val = chunkVals[i]
      loader.chunks.set(chunkKeys[i], val instanceof Uint8Array ? val : new Uint8Array(val))
    }
    return loader.loadDifferential(docId, durableSourceText)
  }

  /** Test/maintenance helper: corrupt the first stored chunk record directly in IndexedDB to verify fail-closed recovery. */
  async corruptAnyChunkForTest(): Promise<number | null> {
    const db = await this.openDb()
    const tx = db.transaction([STORE_CHUNKS], 'readwrite')
    const store = tx.objectStore(STORE_CHUNKS)
    const keys = (await idbRequest(store.getAllKeys())) as number[]
    if (keys.length === 0) return null
    const targetKey = keys[0]
    const existing = (await idbRequest(store.get(targetKey))) as Uint8Array | undefined
    if (existing && existing.byteLength > 0) {
      const corrupted = new Uint8Array(existing)
      corrupted[corrupted.byteLength - 1] ^= 0xff
      store.put(corrupted, targetKey)
    }
    await idbTransactionDone(tx)
    return targetKey
  }

  /**
   * Phase 7B.1 Front 4 + Phase 6D.0 Cross-Tab Safety:
   * Mark-and-sweep GC of obsolete chunk records in real IndexedDB.
   *
   * Destructive chunk deletion requires cross-tab coordination (`navigator.locks`) so
   * another independent tab cannot be mid-stage on a differential save. When cross-tab
   * Web Locks are unavailable and `options?.allowWithoutCrossTabLock` is not set, GC
   * fails safe by skipping deletion and reporting `skippedReason: 'no_cross_tab_lock'`.
   */
  async gcOrphanChunks(options?: GcOrphanChunksOptions): Promise<GcOrphanChunksResult> {
    return this.enqueueOp(async (ctx) => {
      const t0 = Date.now()
      if (!ctx.hasCrossTabLock && !options?.allowWithoutCrossTabLock) {
        const c = getVNextTelemetryCounters()
        // Emit ONE logical persistence_op event (no duplicate fallback_or_error)
        // so persistence denominators are never double-counted.
        emitVNextTelemetry({
          kind: 'persistence_op',
          engineVersion: VNEXT_ENGINE_VERSION,
          backend: 'vnext',
          timestampMs: Date.now(),
          op: 'gc',
          outcome: 'skipped_no_cross_tab_lock',
          lockMode: ctx.lockMode,
          durationMs: Math.max(0, Date.now() - t0),
          totalOps: c.persistenceOps + 1,
          errorCount: c.persistenceErrors,
          abortedCount: c.persistenceAborts,
          fallbackCount: c.lockFallbacks + 1,
          chunksWritten: 0,
          chunksSkipped: 0,
        })
        return {
          liveChunkCount: 0,
          collectedCount: 0,
          bytesFreed: 0,
          skippedReason: 'no_cross_tab_lock' as const,
        }
      }

      const db = await this.openDb()
      // Execute read + sweep in a single atomic readwrite transaction across ['chunks', 'manifests']
      // so no concurrent tab's readwrite save can interleave between manifest scan and chunk deletion.
      const tx = db.transaction([STORE_CHUNKS, STORE_MANIFESTS], 'readwrite')
      const chunksStore = tx.objectStore(STORE_CHUNKS)
      const manifestsStore = tx.objectStore(STORE_MANIFESTS)
      const manifestKeys = (await idbRequest(manifestsStore.getAllKeys())) as string[]
      const manifestVals = (await idbRequest(manifestsStore.getAll())) as Uint8Array[]
      const chunkKeys = (await idbRequest(chunksStore.getAllKeys())) as number[]
      const chunkVals = (await idbRequest(chunksStore.getAll())) as Uint8Array[]

      const helper = new VNextDifferentialChunkStore()
      for (let i = 0; i < manifestKeys.length; i++) {
        const m = manifestVals[i]
        helper.manifests.set(manifestKeys[i], m instanceof Uint8Array ? m : new Uint8Array(m))
      }
      for (let i = 0; i < chunkKeys.length; i++) {
        const c = chunkVals[i]
        helper.chunks.set(chunkKeys[i], c instanceof Uint8Array ? c : new Uint8Array(c))
      }
      const stats = helper.gcOrphanChunks()
      if (stats.collectedCount > 0) {
        for (const key of chunkKeys) {
          if (!helper.chunks.has(key)) {
            chunksStore.delete(key)
          }
        }
      }
      await idbTransactionDone(tx)
      const c = getVNextTelemetryCounters()
      emitVNextTelemetry({
        kind: 'persistence_op',
        engineVersion: VNEXT_ENGINE_VERSION,
        backend: 'vnext',
        timestampMs: Date.now(),
        op: 'gc',
        outcome: 'ok',
        lockMode: ctx.lockMode,
        durationMs: Math.max(0, Date.now() - t0),
        totalOps: c.persistenceOps + 1,
        errorCount: c.persistenceErrors,
        abortedCount: c.persistenceAborts,
        fallbackCount: c.lockFallbacks + (ctx.lockMode === 'in_process_fallback' ? 1 : 0),
        chunksWritten: 0,
        chunksSkipped: stats.liveChunkCount,
      })
      return stats
    })
  }

  async close(): Promise<void> {
    if (!this.dbPromise) return
    const db = await this.dbPromise
    db.close()
    this.dbPromise = null
  }
}
