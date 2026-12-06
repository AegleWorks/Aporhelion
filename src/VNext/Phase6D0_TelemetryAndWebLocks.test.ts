import { afterEach, describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { VNextDocumentStore } from './VNextDocumentStore'
import { VNextIndexedDBChunkStore } from './VNextIndexedDBStore'
import {
  resolveConfiguredEngineBackend,
  registerPendingEditFlusher,
  flushPendingEditsBeforeTransition,
  isBackendTransitionInProgress,
  executeSafeBackendTransition,
} from './backendContract'
import { renderVNextDocumentHtml } from './VNextRenderer'
import {
  VNEXT_ENGINE_VERSION,
  VNextTelemetryAggregator,
  classifyDocSizeBucket,
  emitVNextTelemetry,
  getVNextTelemetryCounters,
  resetVNextTelemetryCounters,
  setVNextTelemetrySink,
  validateVNextTelemetryEvent,
  type VNextTelemetryBatchSummary,
  type VNextTelemetryEvent,
} from './VNextTelemetry'
import type { DialectConfig } from './contracts'

const CFG: DialectConfig = {
  dialect: 'miliastry',
  pairing: 'quasar',
  strictMode: false,
  tagRegistryVersion: 0,
}

describe('Phase 6D.0 — Web Locks Fallback, Cross-Tab GC Safety & Privacy Telemetry', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  afterEach(() => {
    setVNextTelemetrySink(null)
    resetVNextTelemetryCounters()
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator)
    } else {
      delete (globalThis as Record<string, unknown>).navigator
    }
  })

  it('defaults to vnext ONLY in development and keeps aporhelion in production/beta/test, honoring explicit overrides', () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevTestBackend = process.env.QUASAR_TEST_BACKEND
    try {
      delete process.env.QUASAR_TEST_BACKEND
      process.env.NODE_ENV = 'production'
      expect(resolveConfiguredEngineBackend()).toBe('aporhelion')

      process.env.NODE_ENV = 'test'
      expect(resolveConfiguredEngineBackend()).toBe('aporhelion')

      process.env.NODE_ENV = 'development'
      expect(resolveConfiguredEngineBackend()).toBe('vnext')

      // Explicit rollback override beats development default
      process.env.QUASAR_TEST_BACKEND = 'aporhelion'
      expect(resolveConfiguredEngineBackend()).toBe('aporhelion')
    } finally {
      process.env.NODE_ENV = prevNodeEnv
      if (prevTestBackend === undefined) delete process.env.QUASAR_TEST_BACKEND
      else process.env.QUASAR_TEST_BACKEND = prevTestBackend
    }
  })

  it('distinguishes Web Locks acquisition SecurityError from fn() errors and executes fn() EXACTLY ONCE', async () => {
    const events: VNextTelemetryEvent[] = []
    setVNextTelemetrySink((e) => events.push(e))

    // 1. Mock navigator.locks.request rejecting with SecurityError BEFORE invoking callback
    let lockAttempts = 0
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 Chrome/120.0.0.0',
        locks: {
          request: async () => {
            lockAttempts++
            const err = new Error('Locks are not allowed in opaque origin')
            err.name = 'SecurityError'
            throw err
          },
        },
      },
    })

    const idb = new IDBFactory()
    const store = new VNextIndexedDBChunkStore('db-6d0-security-fallback', idb)
    const doc = VNextDocumentStore.open('[b]Hello 6D.0[/b]', CFG)
    try {
      // Save must succeed via in_process_fallback and emit exactly ONE persistence_op (no double-counting)
      const metrics = await store.saveDifferential('doc-1', doc.current)
      expect(lockAttempts).toBe(1)
      expect(metrics.chunksWritten).toBeGreaterThan(0)
      expect(events.filter((e) => e.kind === 'persistence_op' && e.op === 'save' && e.lockMode === 'in_process_fallback')).toHaveLength(1)

      // Destructive GC without cross-tab lock MUST skip safely instead of deleting chunks
      const gcSkipped = await store.gcOrphanChunks()
      expect(gcSkipped.skippedReason).toBe('no_cross_tab_lock')
      expect(gcSkipped.collectedCount).toBe(0)
      expect(events.filter((e) => e.kind === 'persistence_op' && e.op === 'gc' && e.outcome === 'skipped_no_cross_tab_lock')).toHaveLength(1)

      // Reopen proves data intact
      const reopened = await store.loadDifferential('doc-1', doc.current.source.slice(0, doc.current.source.utf16Length))
      expect(reopened.source.slice(0, reopened.source.utf16Length)).toBe('[b]Hello 6D.0[/b]')
    } finally {
      await store.close()
      doc.dispose()
    }

    // 2. Mock navigator.locks.request invoking callback where fn() itself throws SecurityError:
    // MUST NOT retry fn()!
    let callbackRuns = 0
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 Chrome/120.0.0.0',
        locks: {
          request: async (_name: string, cb: () => Promise<unknown>) => {
            callbackRuns++
            return await cb()
          },
        },
      },
    })

    const store2 = new VNextIndexedDBChunkStore('db-6d0-fn-error', new IDBFactory())
    const doc2 = VNextDocumentStore.open('[i]abort test[/i]', CFG)
    try {
      await expect(store2.saveDifferential('doc-2', doc2.current, { simulateAbort: true })).rejects.toThrow(
        'Simulated IndexedDB transaction abort',
      )
      expect(callbackRuns).toBe(1)
    } finally {
      await store2.close()
      doc2.dispose()
    }
  })

  it('executes destructive GC atomically when Web Locks coordination IS available', async () => {
    const events: VNextTelemetryEvent[] = []
    setVNextTelemetrySink((e) => events.push(e))

    let webLockCalls = 0
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 Chrome/120.0.0.0',
        locks: {
          request: async (_name: string, cb: () => Promise<unknown>) => {
            webLockCalls++
            return await cb()
          },
        },
      },
    })

    const store = new VNextIndexedDBChunkStore('db-6d0-gc-with-lock', new IDBFactory())
    const doc = VNextDocumentStore.open('[b]v1[/b]\n[box=A]one[/box]', CFG)
    try {
      await store.saveDifferential('doc-gc', doc.current)
      doc.edit({ start: 0, end: doc.current.source.utf16Length, insertedText: '[i]v2 completely replaced[/i]' })
      await store.saveDifferential('doc-gc', doc.current)

      const gc = await store.gcOrphanChunks()
      expect(gc.skippedReason).toBeUndefined()
      expect(gc.collectedCount).toBeGreaterThan(0)
      expect(webLockCalls).toBe(3)
      expect(events.some((e) => e.kind === 'persistence_op' && e.op === 'gc' && e.outcome === 'ok' && e.lockMode === 'web_locks')).toBe(true)

      const reloaded = await store.loadDifferential('doc-gc', doc.current.source.slice(0, doc.current.source.utf16Length))
      expect(reloaded.source.slice(0, reloaded.source.utf16Length)).toBe('[i]v2 completely replaced[/i]')
    } finally {
      await store.close()
      doc.dispose()
    }
  })

  it('validates closed-enum telemetry at runtime and rejects any private content or unknown fields', () => {
    const received: VNextTelemetryEvent[] = []
    setVNextTelemetrySink((e) => received.push(e))

    const validOk = emitVNextTelemetry({
      kind: 'edit_latency',
      engineVersion: VNEXT_ENGINE_VERSION,
      backend: 'vnext',
      timestampMs: Date.now(),
      surface: 'folio',
      sizeBucket: classifyDocSizeBucket(50_000),
      repairType: 'osu_bounded',
      parseMs: 1.4,
      renderMs: 2.1,
      totalOps: 12,
    })
    expect(validOk).toBe(true)

    const sessionOk = emitVNextTelemetry({
      kind: 'session_summary',
      engineVersion: VNEXT_ENGINE_VERSION,
      backend: 'vnext',
      timestampMs: Date.now(),
      browserFamily: 'chromium',
      durationBucket: '10m_60m',
      sizeBucket: 'md_32k_128k',
      editCount: 250,
      modeSwitchCount: 4,
      errorCount: 0,
      fallbackCount: 0,
      totalOps: 254,
    })
    expect(sessionOk).toBe(true)
    expect(received).toHaveLength(2)

    // Attempt to smuggle private document text via extra field -> MUST be rejected!
    const leaked = validateVNextTelemetryEvent({
      kind: 'edit_latency',
      engineVersion: VNEXT_ENGINE_VERSION,
      backend: 'vnext',
      timestampMs: Date.now(),
      surface: 'ide',
      sizeBucket: 'sm_4k_32k',
      repairType: 'none',
      parseMs: 1,
      renderMs: 1,
      totalOps: 1,
      documentText: '[b]PRIVATE SECRET[/b]',
    })
    expect(leaked).toBeNull()

    // Attempt invalid backend enum -> rejected
    expect(
      emitVNextTelemetry({
        kind: 'engine_boot',
        engineVersion: VNEXT_ENGINE_VERSION,
        backend: 'secret-backend' as 'vnext',
        timestampMs: Date.now(),
        source: 'default',
        browserFamily: 'chromium',
        webLocksAvailable: true,
      }),
    ).toBe(false)

    // Attempt NaN / negative latency -> rejected
    expect(
      validateVNextTelemetryEvent({
        kind: 'edit_latency',
        engineVersion: VNEXT_ENGINE_VERSION,
        backend: 'vnext',
        timestampMs: Date.now(),
        surface: 'ide',
        sizeBucket: 'xs_lt_4k',
        repairType: 'none',
        parseMs: Number.NaN,
        renderMs: -1,
        totalOps: 1,
      }),
    ).toBeNull()

    expect(getVNextTelemetryCounters().rejectedEvents).toBe(1)
  })

  it('does NOT reactivate a cancelled operation when navigator.locks rejects with deliberate AbortError', async () => {
    let lockCalls = 0
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 Chrome/120.0.0.0',
        locks: {
          request: async () => {
            lockCalls++
            const err = new Error('Lock request aborted by caller signal')
            err.name = 'AbortError'
            throw err
          },
        },
      },
    })

    const idb = new IDBFactory()
    const store = new VNextIndexedDBChunkStore('db-6d1a-abort-no-fallback', idb)
    const doc = VNextDocumentStore.open('[b]cancelled[/b]', CFG)
    try {
      await expect(store.saveDifferential('doc-abort', doc.current)).rejects.toThrow('Lock request aborted')
      expect(lockCalls).toBe(1)
      // Prove nothing was written to IndexedDB via fallback!
      await expect(store.loadDifferential('doc-abort', '[b]cancelled[/b]')).rejects.toThrow()
    } finally {
      await store.close()
      doc.dispose()
    }
  })

  it('aggregates and transports telemetry batches with exact denominators (zero double-counting) and flushes pending edits before rollback', async () => {
    const aggregator = new VNextTelemetryAggregator()
    setVNextTelemetrySink((e) => {
      aggregator.record(e)
    })

    // Simulate 1 save + 1 skipped GC under unavailable Web Locks -> MUST count exactly 2 persistence ops
    delete (globalThis as Record<string, unknown>).navigator
    const store = new VNextIndexedDBChunkStore('db-6d1a-agg', new IDBFactory())
    const doc = VNextDocumentStore.open('[b]agg[/b]', CFG)
    try {
      await store.saveDifferential('doc-agg', doc.current)
      await store.gcOrphanChunks()
    } finally {
      await store.close()
      doc.dispose()
    }

    // Attempt to record invalid payload with leaked document text -> rejected, not counted in ops
    expect(aggregator.record({ kind: 'edit_latency', documentText: 'SECRET' })).toBe(false)

    const transported: VNextTelemetryBatchSummary[] = []
    aggregator.flush((batches) => transported.push(...batches))
    expect(transported).toHaveLength(1)
    expect(transported[0].backend).toBe('vnext')
    expect(transported[0].persistence.totalOps).toBe(2)
    expect(transported[0].persistence.okCount).toBe(1)
    expect(transported[0].persistence.skippedNoLockCount).toBe(1)
    expect(transported[0].persistence.fallbackCount).toBe(2)
    expect(transported[0].totalLogicalOps).toBe(2)
    expect(transported[0].rejectedCount).toBe(1)

    // Pre-rollback pending edit consolidation
    let pendingBuffer = 'unsaved edit'
    let durable = ''
    const unregister = registerPendingEditFlusher(() => {
      durable = pendingBuffer
      pendingBuffer = ''
    })
    try {
      expect(flushPendingEditsBeforeTransition()).toBe(1)
      expect(durable).toBe('unsaved edit')
      expect(pendingBuffer).toBe('')
    } finally {
      unregister()
    }
  })

  it('P0 safe explicit backend transition: locks mutations, flushes pending edits, confirms durable save, and cancels cleanly on save failure', async () => {
    let pending = 'unsaved-p0-edit'
    let durable = ''
    const unregister = registerPendingEditFlusher(() => {
      durable = pending
      pending = ''
    })

    try {
      // 1. Failure path: durable save rejects -> transition MUST cancel, reload NEVER called, lock released
      let reloaded = false
      let sawLockedDuringSave = false
      const failed = await executeSafeBackendTransition({
        targetBackend: 'aporhelion',
        saveDurable: async () => {
          sawLockedDuringSave = isBackendTransitionInProgress()
          // Re-entrant transition while in progress must be rejected
          const reentrant = await executeSafeBackendTransition({
            targetBackend: 'aporhelion',
            saveDurable: async () => true,
            applyAndReload: () => {},
          })
          expect(reentrant).toEqual({ ok: false, reason: 'already_in_progress' })
          throw new Error('IndexedDB quota exceeded')
        },
        applyAndReload: () => {
          reloaded = true
        },
      })
      expect(sawLockedDuringSave).toBe(true)
      expect(failed.ok).toBe(false)
      if (!failed.ok) expect(failed.reason).toBe('save_failed')
      expect(reloaded).toBe(false)
      expect(isBackendTransitionInProgress()).toBe(false)
      expect(durable).toBe('unsaved-p0-edit')

      // 2. Success path: durable save succeeds -> applyAndReload called with targetBackend
      let switchedTo: string | null = null
      const ok = await executeSafeBackendTransition({
        targetBackend: 'aporhelion',
        saveDurable: async () => true,
        applyAndReload: (target) => {
          switchedTo = target
        },
      })
      expect(ok).toEqual({ ok: true, targetBackend: 'aporhelion', flushedBuffers: 1 })
      expect(switchedTo).toBe('aporhelion')
      expect(isBackendTransitionInProgress()).toBe(false)
    } finally {
      unregister()
    }
  })

  it('P1 blob: image security: strips blob: by default and only allows strict local blob URLs when allowBlobImages is explicitly true', () => {
    const doc = VNextDocumentStore.open(
      '[img]blob:https://miliastry.app/abc-123[/img][img]blob:javascript:alert(1)[/img][img]javascript:alert(1)[/img]',
      CFG,
    )
    try {
      // Default (standard render / export): blob: MUST be stripped
      const defaultHtml = renderVNextDocumentHtml(doc.current.syntax, doc.current.source)
      expect(defaultHtml).not.toContain('blob:')
      expect(defaultHtml).not.toContain('javascript:')

      // Opt-in local preview: valid blob: allowed, malformed/javascript still stripped
      const previewHtml = renderVNextDocumentHtml(doc.current.syntax, doc.current.source, {
        allowBlobImages: true,
      })
      expect(previewHtml).toContain('src="blob:https://miliastry.app/abc-123"')
      expect(previewHtml).not.toContain('javascript:')
    } finally {
      doc.dispose()
    }
  })
})
