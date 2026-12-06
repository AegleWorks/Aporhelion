import { describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { VNextIndexedDBChunkStore } from './VNextIndexedDBStore'
import type { DialectConfig } from './contracts'

const CFG: DialectConfig = {
  dialect: 'miliastry',
  pairing: 'quasar',
  strictMode: false,
  tagRegistryVersion: 0,
}

function makeFixture(targetBytes: number): string {
  const block =
    '[box=Tournament Block][b]Player[/b] [color=#ff66aa]Rank #42[/color] [url=https://osu.ppy.sh]Profile[/url]\n' +
    'Line with emoji 👨‍👩‍👧‍👦, CJK 日本語, and [i]nested italics[/i].[/box]\n'
  const reps = Math.max(1, Math.ceil(targetBytes / block.length))
  return block.repeat(reps)
}

/**
 * NIST R-7 linear-interpolated percentile (matching NumPy/R/Excel default).
 * Replaces the initial 6D.0 nearest-rank method (preserved in docs as historical reference).
 */
function percentileR7(sorted: number[], p: number): number {
  const n = sorted.length
  if (n === 0) return 0
  if (n === 1) return +sorted[0].toFixed(3)
  const h = ((n - 1) * p) / 100
  const lo = Math.floor(h)
  const hi = Math.ceil(h)
  const frac = h - lo
  const val = sorted[lo] + frac * (sorted[hi] - sorted[lo])
  return +val.toFixed(3)
}

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b)
  return { n: s.length, p50: percentileR7(s, 50), p95: percentileR7(s, 95), p99: percentileR7(s, 99) }
}

describe('Phase 6D.0 — Reproducible Performance, Memory & Persistence Baselines', () => {
  it('measures cold open, incremental edit, render, differential save, and post-GC memory on 50KB and 500KB', async () => {
    const results: Record<string, unknown> = {}

    for (const [label, size] of [
      ['50KB', 50_000],
      ['500KB', 500_000],
    ] as const) {
      const src = makeFixture(size)
      const openSamples: number[] = []
      const editSamples: number[] = []
      const renderSamples: number[] = []

      // Warmup 2 iterations (not recorded), then N=15 cold opens, N=30 incremental edits, N=15 renders
      for (let w = 0; w < 2; w++) {
        const b = VNextSyntaxBackend.open(src, CFG)
        b.dispose()
      }
      for (let i = 0; i < 15; i++) {
        const t0 = performance.now()
        const b = VNextSyntaxBackend.open(src, CFG)
        openSamples.push(performance.now() - t0)
        b.dispose()
      }

      const backend = VNextSyntaxBackend.open(src, CFG)
      const mid = Math.floor(src.length / 2)
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now()
        backend.applyEdit({ start: mid, end: mid, insertedText: 'x' })
        editSamples.push(performance.now() - t0)
      }

      for (let i = 0; i < 15; i++) {
        const t0 = performance.now()
        backend.renderHtml({ theme: 'osu', emitOccurrenceIds: true })
        renderSamples.push(performance.now() - t0)
      }

      // Differential persistence baseline
      const idbStore = new VNextIndexedDBChunkStore(`bench-6d0-${label}`, new IDBFactory())
      const tSave1 = performance.now()
      const m1 = await idbStore.saveDifferential(`doc-${label}`, backend.store.current)
      const coldSaveMs = +(performance.now() - tSave1).toFixed(3)

      backend.applyEdit({ start: mid, end: mid + 1, insertedText: 'y' })
      const tSave2 = performance.now()
      const m2 = await idbStore.saveDifferential(`doc-${label}`, backend.store.current)
      const diffSaveMs = +(performance.now() - tSave2).toFixed(3)
      await idbStore.close()

      // Post-GC disposal verification (ECMAScript ClearKeptObjects clears WeakRef after turn end)
      let weakRef: WeakRef<object> | null = new WeakRef(backend.store.current)
      backend.dispose()
      const gc = (globalThis as unknown as { gc?: () => void }).gc
      let heapAfterGc = process.memoryUsage().heapUsed
      if (gc) {
        await new Promise((r) => setTimeout(r, 10))
        gc()
        await new Promise((r) => setTimeout(r, 10))
        gc()
        heapAfterGc = process.memoryUsage().heapUsed
      }

      results[label] = {
        utf16Length: src.length,
        openMs: stats(openSamples),
        incrementalEditMs: stats(editSamples),
        renderHtmlMs: stats(renderSamples),
        persistence: {
          coldSaveMs,
          coldChunksWritten: m1.chunksWritten,
          diffSaveMs,
          diffChunksWritten: m2.chunksWritten,
          diffChunksReused: m2.chunksReused,
        },
        memory: {
          heapAfterGcMB: +(heapAfterGc / (1024 * 1024)).toFixed(2),
          revisionReleased: gc ? weakRef.deref() === undefined : 'gc_unavailable',
        },
      }
    }

    console.log('PHASE_6D0_BASELINES_JSON=' + JSON.stringify(results))
    expect(results['50KB']).toBeDefined()
    expect(results['500KB']).toBeDefined()
  })
})
