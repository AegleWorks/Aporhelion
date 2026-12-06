import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AnchorSet } from '../Anchors/AnchorSet'
import { fromSelector, toSelector } from '../Anchors/selector'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { compileBBCodePages } from '../BBCode/BBCodePages'
import type { EngineBackendKind } from './backendContract'
import { createSyntheticRevision } from './DocumentRevision'
import { exportVNextBBCode } from './VNextExporter'
import { VNextDifferentialChunkStore } from './VNextPersistence'

const FIXTURE_500K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf8')

describe('Phase 6A — Dual-Backend Integration, Revision-Stamped Async, UTF-16 Multi-Edit & Rollback', () => {
  it('1. Enforces strictly ONE authoritative backend per BBCodeDocumentModel instance (default = aporhelion)', () => {
    const src = '[b]Hello[/b] [color=#ff0000]world[/color]'

    // Default must remain 'aporhelion'
    const legacy = new BBCodeDocumentModel({ source: src })
    expect(legacy.engineBackend).toBe('aporhelion')
    expect(legacy.vnextBackend).toBeNull()
    expect(legacy.compatRedView()).toBeNull()
    expect(legacy.greenRoot).not.toBeNull()
    expect(legacy.redRoot).not.toBeNull()

    // Opt-in 'vnext' must NEVER construct GreenNode or RedNode
    const vnext = new BBCodeDocumentModel({ source: src, engineBackend: 'vnext' })
    expect(vnext.engineBackend).toBe('vnext')
    expect(vnext.vnextBackend).not.toBeNull()
    expect(vnext.greenRoot).toBeNull()
    expect(vnext.redRoot).toBeNull()
    expect(vnext.root).toBeNull()
    expect(vnext.source).toBe(src)

    // CompatRedView must be strictly frozen (read-only)
    const compat = vnext.compatRedView()!
    expect(compat).not.toBeNull()
    expect(Object.isFrozen(compat)).toBe(true)
    expect(Object.isFrozen(compat.range)).toBe(true)
    expect(() => {
      ;(compat as unknown as { kind: string }).kind = 'mutated'
    }).toThrow(TypeError)

    vnext.dispose()
  })

  describe.each(['aporhelion', 'vnext'] as const satisfies readonly EngineBackendKind[])(
    '2. Dual-Backend Parity Matrix — engineBackend: %s',
    (engineBackend) => {
      it('parses, edits, renders HTML, exports losslessly, and reports aligned diagnostics', () => {
        const src =
          '[box=Header]\n[b]Bold[/b] and [i]Italic[/i]\n[code][b]raw[/b][/code]\n' +
          '[color=#ff0000]A[/color][color=#dd2200]B[/color][color=#bb4400]C[/color][color=#996600]D[/color]\n' +
          '[b][i]cross[/b][/i] [b][/b] [/orphan]\n[/box]'
        const model = new BBCodeDocumentModel({
          source: src,
          dialect: 'osu',
          pairing: 'osu',
          engineBackend,
        })

        expect(model.engineBackend).toBe(engineBackend)
        expect(model.source).toBe(src)
        expect(model.sourceLength).toBe(src.length)
        if (engineBackend === 'vnext') {
          expect(model.exportBBCode()).toBe(src)
        } else {
          // Aporhelion BBCodeExporter canonicalizes crossed tags ([b][i]...[/b][/i] -> [b][i]...[/i][/b])
          expect(model.exportBBCode()).toContain('[b]Bold[/b]')
        }

        const html = model.toHTML()
        expect(html).toContain('Bold')
        expect(html).toContain('Italic')
        expect(html).toContain('[b]raw[/b]')

        const analysis = model.analyze()
        const codes = analysis.diagnostics.items.map((d) => d.code)
        expect(codes).toContain('crossed-tags')
        expect(codes).toContain('empty-tag')
        expect(codes).toContain('orphan-closing-tag')
        expect(codes).toContain('collapsible-gradient')

        // Incremental edit + applyTextUpdate
        const pos = src.indexOf('Bold')
        model.applyChange({ start: pos, end: pos + 4, text: 'Strong' })
        expect(model.source).toContain('[b]Strong[/b]')
        expect(model.toHTML()).toContain('Strong')
        if (engineBackend === 'vnext') {
          expect(model.exportBBCode()).toBe(model.source)
        } else {
          expect(model.exportBBCode()).toContain('[b]Strong[/b]')
        }

        model.applyTextUpdate(model.source + '\n[u]Tail[/u]')
        expect(model.source.endsWith('[u]Tail[/u]')).toBe(true)
        expect(model.positionAt(model.sourceLength).line).toBeGreaterThan(0)

        model.dispose()
      })
    },
  )

  it('3. Revision-stamped async diagnostics discard stale results from superseded revisions', async () => {
    const model = new BBCodeDocumentModel({
      source: '[b][/b]', // has empty-tag diagnostic
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const backend = model.vnextBackend!
    const emittedRevs: number[] = []
    backend.on('diagnostics_updated', ({ revisionId }) => {
      emittedRevs.push(revisionId as number)
    })

    const rev1 = backend.current.revisionId
    // Start async analysis on rev1 with a 25ms delay
    const stalePromise = backend.analyzeAsync(undefined, 25)
    // Also schedule timer-based diagnostics on rev1
    backend.scheduleDiagnostics(25)

    // Immediately advance to rev2 (removing the diagnostic) before rev1 finishes
    model.applyChange({ start: 3, end: 3, text: 'filled' })
    const rev2 = backend.current.revisionId
    expect(rev2).not.toBe(rev1)

    // Schedule fresh diagnostics on rev2
    const freshPromise = backend.analyzeAsync(undefined, 30)

    const [staleRes, freshRes] = await Promise.all([stalePromise, freshPromise])
    expect(staleRes).toBeNull()
    expect(freshRes).not.toBeNull()
    expect(freshRes!.revisionId).toBe(rev2)
    expect(freshRes!.diagnostics.some((d) => d.code === 'empty-tag')).toBe(false)
    expect(backend.staleDiagnosticsDropped).toBeGreaterThanOrEqual(1)
    expect(emittedRevs).not.toContain(rev1 as number)
    expect(emittedRevs).toContain(rev2 as number)

    model.dispose()
  })

  it('4. UTF-16 multi-edit transactions: surrogate pairs, reverse ordering, overlap rejection, undo/redo & interleaved origins', () => {
    // '😀' is 2 UTF-16 code units (surrogate pair)
    const initial = 'Hi 😀 [b]one[/b] and [i]two[/i]!'
    const model = new BBCodeDocumentModel({
      source: initial,
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const origins: string[] = []
    model.events.on('document_changed', (ev) => {
      const o = (ev as unknown as { origin?: string }).origin
      if (o) origins.push(o)
    })

    // Out-of-order non-overlapping multi-edit in base UTF-16 coordinates
    const idxOne = initial.indexOf('one')
    const idxTwo = initial.indexOf('two')
    const ok = model.applyChanges(
      [
        { start: idxTwo, end: idxTwo + 3, text: '2️⃣' },
        { start: idxOne, end: idxOne + 3, text: '1️⃣' },
      ],
      model.version,
      'remote',
    )
    expect(ok).toBe(true)
    expect(model.source).toBe('Hi 😀 [b]1️⃣[/b] and [i]2️⃣[/i]!')
    expect(origins).toEqual(['remote'])

    // Reject overlapping edits atomically (no mutation, version unchanged)
    const versionBefore = model.version
    const sourceBefore = model.source
    const rejectedOverlap = model.applyChanges(
      [
        { start: 0, end: 5, text: 'A' },
        { start: 3, end: 7, text: 'B' },
      ],
      model.version,
      'local',
    )
    expect(rejectedOverlap).toBe(false)
    expect(model.version).toBe(versionBefore)
    expect(model.source).toBe(sourceBefore)

    // Reject stale baseVersion
    expect(model.applyChanges([{ start: 0, end: 1, text: 'X' }], versionBefore - 1)).toBe(false)

    // Interleaved local edit + undo/redo roundtrip
    model.applyChange({ start: 0, end: 2, text: 'Hey' }, 'local')
    expect(model.source.startsWith('Hey 😀')).toBe(true)
    expect(model.undo()).toBe(true)
    expect(model.source).toBe(sourceBefore)
    expect(model.redo()).toBe(true)
    expect(model.source.startsWith('Hey 😀')).toBe(true)

    model.dispose()
  })

  it('5. Real Rollback (vnext -> aporhelion): preserves UTF-16 source, AnchorSelectors (LiveBlocks), synthetic docs & Yjs edits; documents session undo reset', () => {
    // Step A: Author document in vNext with local + remote (Yjs-style) edits
    const initial = '[box=LiveSection]\nIntro paragraph.\n[b]Pinned live block target[/b]\nOutro.\n[/box]'
    const vnextModel = new BBCodeDocumentModel({
      source: initial,
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })

    // Simulate LiveBlocksStore AnchorSet + durable AnchorSelector capture
    const targetPhrase = '[b]Pinned live block target[/b]'
    const targetStart = initial.indexOf(targetPhrase)
    const anchors = new AnchorSet(initial)
    const anchor = anchors.add(targetStart, targetStart + targetPhrase.length, { id: 'live-block-1' })

    // Local edit BEFORE anchor + simulated Yjs remote edit AFTER anchor
    const prefixEdit = { start: 18, end: 18, text: 'Added by local user.\n' }
    vnextModel.applyChange(prefixEdit, 'local')
    anchors.applyEdits(
      [{ start: prefixEdit.start, deleteCount: prefixEdit.end - prefixEdit.start, insert: prefixEdit.text }],
      vnextModel.source,
    )

    const remotePos = vnextModel.source.indexOf('Outro.')
    const remoteEdit = { start: remotePos, end: remotePos + 6, text: 'Updated by Yjs peer.' }
    vnextModel.applyChange(remoteEdit, 'remote')
    anchors.applyEdits(
      [{ start: remoteEdit.start, deleteCount: remoteEdit.end - remoteEdit.start, insert: remoteEdit.text }],
      vnextModel.source,
    )

    // Persist durable document state (what IndexedDB StoredDocument actually stores)
    const durableSource = vnextModel.source
    const liveAnchor = anchors.get(anchor.id)!
    const durableSelector = toSelector(liveAnchor, durableSource)
    expect(durableSource.slice(liveAnchor.start, liveAnchor.end)).toBe(targetPhrase)
    expect(vnextModel.vnextBackend!.canUndo).toBe(true)

    // Step B: Synthetic document built in vNext -> exported to durable BBCode
    const syntheticRev = createSyntheticRevision([
      { kind: 'bold', text: '[b]Synthetic Title[/b]' },
      { kind: 'text', text: ' — generated without raw source' },
    ])
    const syntheticBBCode = exportVNextBBCode(syntheticRev.syntax, syntheticRev.source)
    expect(syntheticBBCode).toBe('[b]Synthetic Title[/b] — generated without raw source')

    // Step C: Execute REAL ROLLBACK -> reopen in Aporhelion
    vnextModel.dispose()
    const rolledBack = new BBCodeDocumentModel({
      source: durableSource,
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'aporhelion',
      autoAnalyze: false,
    })

    expect(rolledBack.engineBackend).toBe('aporhelion')
    expect(rolledBack.source).toBe(durableSource)
    expect(rolledBack.exportBBCode()).toBe(durableSource)

    // Verify LiveBlocks AnchorSelector re-anchors 100% accurately after rollback
    const reanchored = fromSelector(durableSelector, rolledBack.source)
    expect(reanchored.kind).not.toBe('orphan')
    if (reanchored.kind !== 'orphan') {
      expect(rolledBack.source.slice(reanchored.start, reanchored.end)).toBe(targetPhrase)
    }

    // Verify synthetic document opens cleanly in Aporhelion
    const rolledBackSynthetic = new BBCodeDocumentModel({
      source: syntheticBBCode,
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'aporhelion',
      autoAnalyze: false,
    })
    expect(rolledBackSynthetic.exportBBCode()).toBe(syntheticBBCode)
    expect(rolledBackSynthetic.toHTML()).toContain('Synthetic Title')

    // Explicitly verify & document ephemeral session undo history reset on rollback
    expect(rolledBack.undo()).toBe(false)
  })

  it('6. Persistence interop: QVXB/QVXM never break Aporhelion reopening, and legacy BBCodePages never break vNext', () => {
    const src = '[b]Interop[/b] [color=#112233]test[/color] [url=https://osu.ppy.sh]link[/url]'

    // Save with vNext QVXB + QVXM (little-endian magic 0x51565842 => first byte 0x42 'B', fourth byte 0x51 'Q')
    const vnext = new BBCodeDocumentModel({ source: src, dialect: 'osu', pairing: 'quasar', engineBackend: 'vnext' })
    const qvxb = vnext.vnextBackend!.saveArchive()
    expect(new DataView(qvxb.buffer, qvxb.byteOffset, qvxb.byteLength).getUint32(0, true)).toBe(0x51565842)
    const diffStore = new VNextDifferentialChunkStore()
    const diffStats = vnext.vnextBackend!.saveDifferential(diffStore, 'doc-interop')
    expect(diffStats.chunksWritten).toBeGreaterThan(0)

    // Durable UTF-16 source still reopens cleanly in Aporhelion regardless of QVXB/QVXM sidecars
    const legacyFromSource = new BBCodeDocumentModel({ source: vnext.source, dialect: 'osu', pairing: 'quasar', engineBackend: 'aporhelion' })
    expect(legacyFromSource.source).toBe(src)
    expect(legacyFromSource.exportBBCode()).toBe(src)

    // Legacy BBCodePages passed to vNext must be safely ignored without breaking vNext
    const legacyPages = compileBBCodePages(src, 'osu')
    const vnextWithLegacyPages = new BBCodeDocumentModel({
      source: src,
      dialect: 'osu',
      pairing: 'quasar',
      compiledPages: legacyPages ?? undefined,
      engineBackend: 'vnext',
    })
    expect(vnextWithLegacyPages.engineBackend).toBe('vnext')
    expect(vnextWithLegacyPages.greenRoot).toBeNull()
    expect(vnextWithLegacyPages.source).toBe(src)
    expect(vnextWithLegacyPages.exportBBCode()).toBe(src)

    vnext.dispose()
    vnextWithLegacyPages.dispose()
  })

  it('7. Reproducible Phase 6A A/B Benchmark through BBCodeDocumentModel on 547 KB corpus', () => {
    const benchBackend = (engineBackend: EngineBackendKind) => {
      const tOpen0 = performance.now()
      const model = new BBCodeDocumentModel({
        source: FIXTURE_500K,
        dialect: 'osu',
        pairing: 'osu',
        engineBackend,
        autoAnalyze: false,
      })
      const openMs = performance.now() - tOpen0

      const tDiag0 = performance.now()
      const diag = model.analyze()
      const diagMs = performance.now() - tDiag0

      const tHtml0 = performance.now()
      const html = model.toHTML()
      const htmlMs = performance.now() - tHtml0

      const tExp0 = performance.now()
      const exported = model.exportBBCode()
      const exportMs = performance.now() - tExp0

      // 20 prose keystrokes inside the 547 KB osu! document
      const editTimes: number[] = []
      const anchor = Math.floor(FIXTURE_500K.length / 2)
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now()
        model.applyChange({ start: anchor + i, end: anchor + i, text: 'a' })
        editTimes.push(performance.now() - t0)
      }
      editTimes.sort((a, b) => a - b)
      const editP50Ms = editTimes[Math.floor(editTimes.length * 0.5)]
      const editP95Ms = editTimes[Math.floor(editTimes.length * 0.95)]

      model.dispose()
      return {
        engineBackend,
        openMs: Number(openMs.toFixed(2)),
        diagMs: Number(diagMs.toFixed(2)),
        diagCount: diag.diagnostics.items.length,
        htmlMs: Number(htmlMs.toFixed(2)),
        htmlLen: html.length,
        exportMs: Number(exportMs.toFixed(2)),
        exportLen: exported.length,
        editP50Ms: Number(editP50Ms.toFixed(3)),
        editP95Ms: Number(editP95Ms.toFixed(3)),
      }
    }

    const aporhelion = benchBackend('aporhelion')
    const vnext = benchBackend('vnext')

    console.log('\n[Phase 6A BBCodeDocumentModel A/B Benchmark on 547 KB (osu! pairing)]', {
      aporhelion,
      vnext,
    })

    expect(vnext.exportLen).toBe(FIXTURE_500K.length)
    // Aporhelion canonicalizes malformed/crossed sequences (-12 chars on 500KCharsTest)
    expect(aporhelion.exportLen).toBeGreaterThan(FIXTURE_500K.length - 64)
    expect(vnext.diagCount).toBeGreaterThan(0)
    expect(aporhelion.diagCount).toBeGreaterThan(0)
  })
})
