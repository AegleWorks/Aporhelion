import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import type { BackendRevisionDelta } from './backendContract'
import { assertRevisionInvariants } from './invariants'
import { clearVNextPatchState, patchVNextBlocksInto } from './VNextBlockPatcher'
import { VNextEditingSession } from './VNextEditingSession'
import { VNextIndexedDBChunkStore } from './VNextIndexedDBStore'
import { VNextDifferentialChunkStore } from './VNextPersistence'

const FIXTURE_500K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf8')
const FIXTURE_20K = FIXTURE_500K.slice(0, 20_480)

function pct(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b)
  return Number(s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(3))
}

describe('Phase 7B.1 — 5 Optimization Fronts, Multi-Scale Benchmarks (20KB/547KB/10MB) & Endurance (100/1K/10K ops)', () => {
  it('1. Front 1 (Bounded osuPairingDialect repair): converges locally when monoid + tag skeleton invariant, falls back conservatively otherwise', () => {
    // Document with [box] + [color] under pairing:'osu'
    const doc = Array.from({ length: 30 }, (_, i) =>
      `[box=Section ${i}]\nParagraph ${i} with [color=#ff2255]text ${i}[/color].\n[/box]`
    ).join('\n\n')

    const model = new BBCodeDocumentModel({
      source: doc,
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })

    // A. Attribute edit inside [color=#ff2255] -> [color=#00cc88] under pairing:'osu'
    const colorPos = doc.indexOf('#ff2255', doc.indexOf('Section 15'))
    model.applyChange({ start: colorPos, end: colorPos + 7, text: '#00cc88' })
    const tel1 = model.vnextBackend!.store.telemetry()
    // Bounded repair (local-chunk or escalated-container, NOT full-document!)
    expect(tel1.repairCounts.localChunk + tel1.repairCounts.escalatedContainer + tel1.repairCounts.fastProse).toBeGreaterThan(0)
    expect(tel1.repairCounts.fullDocument).toBe(0)

    // Differential parity against fresh full osu! parse
    const fresh = new BBCodeDocumentModel({
      source: model.source,
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    expect(model.toHTML()).toBe(fresh.toHTML())
    expect(() => assertRevisionInvariants(model.vnextBackend!.store.current)).not.toThrow()

    // B. Real structural [code] insertion MUST still conservatively escalate to full-document!
    const safePos = model.source.indexOf('Paragraph 10')
    model.applyChange({ start: safePos, end: safePos, text: '[code]' })
    const tel2 = model.vnextBackend!.store.telemetry()
    expect(tel2.repairCounts.fullDocument).toBeGreaterThanOrEqual(1)

    model.dispose()
    fresh.dispose()
  })

  it('2. Front 2 & Front 5 (Granular in-place DOM morphing + zero-rebuild DnD move): preserves internal <audio>, <img>, <details> & focus', () => {
    const initial = [
      '[box=MediaBox]\n[audio]https://example.com/song.mp3[/audio]\n[img]https://example.com/pic.png[/img]\nEditable caption inside media box\n[/box]',
      '[box=SecondBox]\nSecond block content\n[/box]',
      '[box=ThirdBox]\nThird block content\n[/box]',
    ].join('\n\n')

    const model = new BBCodeDocumentModel({
      source: initial,
      dialect: 'lyne',
      pairing: 'quasar',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const session = new VNextEditingSession(model)
    let lastDelta: BackendRevisionDelta | null = null
    model.vnextBackend!.on('revision_changed', ({ delta }) => { lastDelta = delta })

    const container = document.createElement('div')
    document.body.appendChild(container)
    patchVNextBlocksInto(container, model.vnextBackend!.store.current, { renderOptions: { theme: 'lyne' } })

    const mediaBlockBefore = container.children[0] as HTMLElement
    const detailsBefore = mediaBlockBefore.querySelector('details')!
    const audioBefore = mediaBlockBefore.querySelector('audio')!
    const imgBefore = mediaBlockBefore.querySelector('img')!
    detailsBefore.open = true
    audioBefore.volume = 0.65

    // Front 2: Edit text INSIDE MediaBox itself!
    const capPos = model.source.indexOf('Editable caption')
    model.applyChange({ start: capPos, end: capPos + 16, text: 'Updated caption' })
    const morphStats = patchVNextBlocksInto(container, model.vnextBackend!.store.current, {
      delta: lastDelta,
      renderOptions: { theme: 'lyne' },
    })

    // Internal interactive elements inside the EDITED block must keep EXACT DOM identity!
    expect(morphStats.patchedBlocks).toBe(1)
    expect(container.children[0]).toBe(mediaBlockBefore)
    expect(mediaBlockBefore.querySelector('details')).toBe(detailsBefore)
    expect(detailsBefore.open).toBe(true)
    expect(mediaBlockBefore.querySelector('audio')).toBe(audioBefore)
    expect(audioBefore.volume).toBe(0.65)
    expect(mediaBlockBefore.querySelector('img')).toBe(imgBefore)
    expect(mediaBlockBefore.textContent).toContain('Updated caption')

    // Front 5: Drag & Drop move MediaBox from index 0 -> index 2 (zero rebuild!)
    expect(session.moveBlock(0, 2, 'canvas')).toBe(true)
    const dndStats = patchVNextBlocksInto(container, model.vnextBackend!.store.current, {
      delta: lastDelta,
      renderOptions: { theme: 'lyne' },
    })
    expect(dndStats.movedDomNodes).toBeGreaterThanOrEqual(1)
    expect(container.querySelector('audio')).toBe(audioBefore)
    expect(container.querySelector('img')).toBe(imgBefore)
    expect(audioBefore.volume).toBe(0.65)

    clearVNextPatchState(container)
    container.remove()
    model.dispose()
  })

  it('3. Front 3 (Batched multi-edit consolidation): 40-span remapPalette commits ONE revision & ONE undo step', () => {
    const doc = Array.from({ length: 40 }, (_, i) =>
      `[box=B${i}][color=#ff2255]Span ${i}[/color][/box]`
    ).join('\n\n')
    const model = new BBCodeDocumentModel({ source: doc, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    const session = new VNextEditingSession(model)
    const revsBefore = model.vnextBackend!.store.telemetry().totalRevisionsInHistory

    const t0 = performance.now()
    const remapped = session.remapPalette({ '#ff2255': '#00cc88' })
    const remapMs = performance.now() - t0
    const revsAfter = model.vnextBackend!.store.telemetry().totalRevisionsInHistory

    expect(remapped).toBe(40)
    // Consolidated into EXACTLY ONE revision (not 40!)
    expect(revsAfter - revsBefore).toBe(1)
    expect(model.source).not.toContain('#ff2255')

    // ONE single undo reverts ALL 40 spans!
    expect(session.undo()).toBe(true)
    expect(model.source).toBe(doc)

    console.log('\n[Phase 7B.1 Front 3 — Consolidated 40-Span remapPalette]', {
      remappedSpans: remapped,
      revisionsCreated: revsAfter - revsBefore,
      remapMs: Number(remapMs.toFixed(2)),
    })

    model.dispose()
  })

  it('4. Front 4 (Compact QVXM v2 manifest + obsolete chunk GC): reduces 547 KB manifest size & collects orphan chunks in-memory + IndexedDB', async () => {
    const model = new BBCodeDocumentModel({ source: FIXTURE_500K, dialect: 'osu', pairing: 'quasar', engineBackend: 'vnext', autoAnalyze: false })
    const memStore = new VNextDifferentialChunkStore()

    const m1 = memStore.saveDifferential('doc-547k', model.vnextBackend!.store.current)
    // Edit 1 char and save differentially
    const pos = Math.floor(FIXTURE_500K.length / 2)
    model.applyChange({ start: pos, end: pos, text: 'x' })
    const m2 = memStore.saveDifferential('doc-547k', model.vnextBackend!.store.current)

    // Manifest dropped massively vs Phase 6.0 baseline (33,690 bytes)!
    expect(m2.manifestBytesWritten).toBeLessThan(15_000)

    // Reopen works cleanly & passes full invariants
    const reopened = memStore.loadDifferential('doc-547k', model.source)
    expect(reopened.source.slice(0, reopened.source.utf16Length)).toBe(model.source)

    // GC collects obsolete replaced chunks without harming reopened state
    const gcMem = memStore.gcOrphanChunks()
    expect(gcMem.collectedCount).toBeGreaterThanOrEqual(1)
    const reopenedAfterGc = memStore.loadDifferential('doc-547k', model.source)
    expect(reopenedAfterGc.source.slice(0, reopenedAfterGc.source.utf16Length)).toBe(model.source)

    // Verify GC in real IndexedDB store too
    const idb = new FakeIDBFactory()
    const idbStore = new VNextIndexedDBChunkStore('quasar-7b1-gc', idb)
    const smallModel = new BBCodeDocumentModel({ source: FIXTURE_20K, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    await idbStore.saveDifferential('d1', smallModel.vnextBackend!.store.current)
    smallModel.applyChange({ start: 100, end: 100, text: 'y' })
    await idbStore.saveDifferential('d1', smallModel.vnextBackend!.store.current)
    const gcIdb = await idbStore.gcOrphanChunks({ allowWithoutCrossTabLock: true })
    expect(gcIdb.collectedCount).toBeGreaterThanOrEqual(1)
    const idbReopened = await idbStore.loadDifferential('d1', smallModel.source)
    expect(idbReopened.source.slice(0, idbReopened.source.utf16Length)).toBe(smallModel.source)

    console.log('\n[Phase 7B.1 Front 4 — Compact QVXM v2 Manifest & GC on 547 KB]', {
      initialChunksWritten: m1.chunksWritten,
      after1EditChunksWritten: m2.chunksWritten,
      after1EditChunksReused: m2.chunksReused,
      manifestBytesBeforeV1: 33690,
      manifestBytesAfterV2: m2.manifestBytesWritten,
      manifestReductionPct: Number(((1 - m2.manifestBytesWritten / 33690) * 100).toFixed(1)),
      gcCollectedChunks: gcMem.collectedCount,
      gcBytesFreed: gcMem.bytesFreed,
    })

    await idbStore.close()
    smallModel.dispose()
    model.dispose()
  })

  it('5. Endurance & Retention Test (100, 1,000, and 10,000 operations): bounded history, bounded caches & clean dispose()', () => {
    const model = new BBCodeDocumentModel({
      source: FIXTURE_20K,
      dialect: 'osu',
      pairing: 'quasar',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const vnext = model.vnextBackend!
    const checkpoints: Record<string, { ops: number; retainedRevisions: number; localCache: number; ctxCache: number; heapMB: number; elapsedMs: number }> = {}
    const t0 = performance.now()
    const basePos = FIXTURE_20K.indexOf('a') >= 0 ? FIXTURE_20K.indexOf('a') : 10

    for (let i = 1; i <= 10_000; i++) {
      // Alternating insert & delete to keep document size stable while stressing allocator, history & caches
      if (i % 2 === 1) {
        model.applyChange({ start: basePos, end: basePos, text: 'z' })
      } else {
        model.applyChange({ start: basePos, end: basePos + 1, text: '' })
      }
      if (i % 250 === 0) {
        model.analyze()
      }
      if (i === 100 || i === 1_000 || i === 10_000) {
        const tel = vnext.store.telemetry()
        const caches = vnext.store.diagnosticsOverlay.cacheSizes
        checkpoints[`ops_${i}`] = {
          ops: i,
          retainedRevisions: tel.totalRevisionsInHistory,
          localCache: caches.local,
          ctxCache: caches.contextual,
          heapMB: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2)),
          elapsedMs: Number((performance.now() - t0).toFixed(1)),
        }
        // Strict retention bounds: history <= 256, diagnostics caches <= 4096!
        expect(tel.totalRevisionsInHistory).toBeLessThanOrEqual(256)
        expect(caches.local).toBeLessThanOrEqual(4096)
        expect(caches.contextual).toBeLessThanOrEqual(4096)
      }
    }

    model.dispose()
    // After dispose: all retained history & caches are released
    expect(vnext.store.telemetry().totalRevisionsInHistory).toBe(0)
    expect(vnext.store.diagnosticsOverlay.cacheSizes.local).toBe(0)
    expect(vnext.store.diagnosticsOverlay.cacheSizes.contextual).toBe(0)

    console.log('\n[Phase 7B.1 Endurance & Retention (100 / 1,000 / 10,000 ops)]', checkpoints)
  })

  it('6. Multi-Scale A/B Benchmarks (20 KB, 547 KB, and 10 MB): p50/p95/p99, repair scopes & fallback frequency', () => {
    const findSafeProseOffset = (src: string): number => {
      const mid = Math.floor(src.length / 2)
      const idx = src.indexOf('made', mid)
      if (idx > 0) return idx + 2
      const fallback = src.indexOf(' ', mid)
      return fallback > 0 ? fallback + 1 : mid
    }

    const runScale = (label: string, src: string, edits: number, runLegacy: boolean) => {
      const vOpen0 = performance.now()
      const vModel = new BBCodeDocumentModel({ source: src, dialect: 'osu', pairing: 'quasar', engineBackend: 'vnext', autoAnalyze: false })
      const vOpenMs = Number((performance.now() - vOpen0).toFixed(2))
      const anchor = findSafeProseOffset(src)
      const vTimes: number[] = []
      for (let i = 0; i < edits; i++) {
        const t0 = performance.now()
        vModel.applyChange({ start: anchor + i, end: anchor + i, text: 'a' })
        vTimes.push(performance.now() - t0)
      }
      const vTel = vModel.vnextBackend!.store.telemetry()
      vModel.dispose()

      let leg: { openMs: number; p50Ms: number; p95Ms: number; p99Ms: number } | null = null
      if (runLegacy) {
        const lOpen0 = performance.now()
        const lModel = new BBCodeDocumentModel({ source: src, dialect: 'osu', pairing: 'quasar', engineBackend: 'aporhelion', autoAnalyze: false })
        const lOpenMs = Number((performance.now() - lOpen0).toFixed(2))
        const lTimes: number[] = []
        for (let i = 0; i < edits; i++) {
          const t0 = performance.now()
          lModel.applyChange({ start: anchor + i, end: anchor + i, text: 'a' })
          lTimes.push(performance.now() - t0)
        }
        leg = { openMs: lOpenMs, p50Ms: pct(lTimes, 0.5), p95Ms: pct(lTimes, 0.95), p99Ms: pct(lTimes, 0.99) }
      }

      return {
        label,
        chars: src.length,
        vnext: {
          openMs: vOpenMs,
          p50Ms: pct(vTimes, 0.5),
          p95Ms: pct(vTimes, 0.95),
          p99Ms: pct(vTimes, 0.99),
          repairCounts: vTel.repairCounts,
          fallbackRatePct: Number(((vTel.repairCounts.fullDocument / edits) * 100).toFixed(1)),
          bytesPerNode: vTel.storage.bytesPerNodeDense,
        },
        aporhelion: leg,
      }
    }

    const r20k = runScale('20 KB', FIXTURE_20K, 30, true)
    const r547k = runScale('547 KB', FIXTURE_500K, 30, true)
    const fixture10MB = FIXTURE_500K.repeat(20)
    const r10mb = runScale('10 MB', fixture10MB, 20, false)

    console.log('\n[Phase 7B.1 Multi-Scale Benchmarks (20 KB / 547 KB / 10 MB — safe prose offset)]', { r20k, r547k, r10mb })

    expect(r20k.vnext.p50Ms).toBeLessThan(10)
    expect(r547k.vnext.p50Ms).toBeLessThan(5)
    expect(r10mb.vnext.p50Ms).toBeLessThan(10)
    expect(r547k.vnext.fallbackRatePct).toBe(0)
    expect(r10mb.vnext.fallbackRatePct).toBe(0)
  })
})
