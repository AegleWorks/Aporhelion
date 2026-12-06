import { afterEach, describe, expect, it } from 'vitest'
import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { parseFlatBBCode } from '../Syntax/FlatArena'
import type { BackendRevisionDelta } from './backendContract'
import { assertRevisionInvariants } from './invariants'
import { clearVNextPatchState, patchVNextBlocksInto } from './VNextBlockPatcher'
import { VNextEditingSession } from './VNextEditingSession'
import { VNextIndexedDBChunkStore } from './VNextIndexedDBStore'
import {
  getVNextLegacyAccessLog,
  resetVNextLegacyAccessLog,
  setVNextLegacyGuardMode,
  VNextLegacyAccessError,
  withLegacyGuardSuppressed,
} from './VNextLegacyGuard'
import { VNextDifferentialChunkStore } from './VNextPersistence'
import { VNextQueryViewsCache } from './VNextQueryViews'

afterEach(() => {
  setVNextLegacyGuardMode('off')
  resetVNextLegacyAccessLog()
})

describe('Phase 6C.4 — 7B.1 Risk Validation & VNextLegacyGuard', () => {
  it('1. Risk #1: Identical-HTML blocks with different OccurrenceIds & interactive states never cross-steal DOM state during moves', () => {
    const initial = [
      '[box=Identical]\n[audio]https://example.com/a.mp3[/audio]\nSame body\n[/box]',
      '[box=Middle]\nDivider block\n[/box]',
      '[box=Identical]\n[audio]https://example.com/a.mp3[/audio]\nSame body\n[/box]',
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

    const boxesBefore = Array.from(container.children).filter((c) => c.querySelector('details')) as HTMLElement[]
    expect(boxesBefore.length).toBe(3)
    const block0 = boxesBefore[0]
    const block2 = boxesBefore[2]
    const details0 = block0.querySelector('details')!
    const details2 = block2.querySelector('details')!
    const audio0 = block0.querySelector('audio')!
    const audio2 = block2.querySelector('audio')!

    // Distinct interactive states on two blocks with IDENTICAL HTML!
    details0.open = true
    audio0.volume = 0.25
    details2.open = false
    audio2.volume = 0.9

    // Move block 0 after block 1 (index 0 -> index 1), while block 2 stays at index 2
    expect(session.moveBlock(0, 1, 'canvas')).toBe(true)
    patchVNextBlocksInto(container, model.vnextBackend!.store.current, {
      delta: lastDelta,
      renderOptions: { theme: 'lyne' },
    })

    const boxesAfter = Array.from(container.children).filter((c) => c.querySelector('details')) as HTMLElement[]
    expect(boxesAfter.length).toBe(3)
    // Block at index 2 MUST keep its exact DOM element and interactive state (never stolen by moved block!)
    const afterBlock2 = boxesAfter[2]
    expect(afterBlock2).toBe(block2)
    expect(afterBlock2.querySelector('details')!.open).toBe(false)
    expect(afterBlock2.querySelector('audio')!.volume).toBe(0.9)

    // Moved block at index 1 MUST adopt block0's element & preserve its open=true, volume=0.25 state
    const afterBlock1 = boxesAfter[1]
    expect(afterBlock1).toBe(block0)
    expect(afterBlock1.querySelector('details')!.open).toBe(true)
    expect(afterBlock1.querySelector('audio')!.volume).toBe(0.25)

    clearVNextPatchState(container)
    container.remove()
    model.dispose()
  })

  it('2. Risk #2: Hash collisions in content-addressed titleSubtrees probe safely without silent overwrite (memory + IndexedDB)', async () => {
    const filler = Array.from({ length: 160 }, (_, i) => `[b]Row ${i}[/b]`).join('\n')
    const srcA = `[box=[color=#ff2255][b]Rich Title A[/b][/color]]\n${filler}\n[/box]`
    const srcB = `[box=[color=#00cc88][i]Rich Title B[/i][/color]]\n${filler}\n[/box]`
    const modelA = new BBCodeDocumentModel({ source: srcA, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    const modelB = new BBCodeDocumentModel({ source: srcB, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })

    // First save docA to discover the exact content-addressed titleKey
    const memStore = new VNextDifferentialChunkStore()
    memStore.saveDifferential('doc-a', modelA.vnextBackend!.store.current)
    const titleKeys = [...memStore.chunks.keys()].filter((k) => (k & 0x80000000) !== 0)
    expect(titleKeys.length).toBeGreaterThanOrEqual(1)
    const collidedKey = titleKeys[0]

    // Now force an adversarial collision: pre-occupy `collidedKey` with DIFFERENT payload bytes in a fresh store!
    const collisionStore = new VNextDifferentialChunkStore()
    const decoyPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4])
    collisionStore.chunks.set(collidedKey, decoyPayload)

    // Saving docA must detect byte mismatch at `collidedKey`, linear-probe to `collidedKey + 1`, and NOT overwrite decoy!
    collisionStore.saveDifferential('doc-a', modelA.vnextBackend!.store.current)
    expect(collisionStore.chunks.get(collidedKey)).toBe(decoyPayload)
    const reopenedA = collisionStore.loadDifferential('doc-a', srcA)
    expect(() => assertRevisionInvariants(reopenedA)).not.toThrow()
    expect(reopenedA.source.slice(0, reopenedA.source.utf16Length)).toBe(srcA)

    // Also verify collision-safe persistence in real IndexedDB store
    const idb = new FakeIDBFactory()
    const idbStore = new VNextIndexedDBChunkStore('quasar-6c4-collision', idb)
    await idbStore.saveDifferential('doc-a', modelA.vnextBackend!.store.current)
    await idbStore.saveDifferential('doc-b', modelB.vnextBackend!.store.current)
    const idbA = await idbStore.loadDifferential('doc-a', srcA)
    const idbB = await idbStore.loadDifferential('doc-b', srcB)
    expect(idbA.source.slice(0, idbA.source.utf16Length)).toBe(srcA)
    expect(idbB.source.slice(0, idbB.source.utf16Length)).toBe(srcB)

    await idbStore.close()
    modelA.dispose()
    modelB.dispose()
  })

  it('3. Risk #3: Multi-document Chunk GC with shared manifests and concurrent saves never corrupts or deletes live chunks', async () => {
    const idb = new FakeIDBFactory()
    const store = new VNextIndexedDBChunkStore('quasar-6c4-concurrent-gc', idb)

    const docs = [
      { id: 'doc-1', model: new BBCodeDocumentModel({ source: '[box=[b]Shared[/b]]\nDoc 1 v1\n[/box]', dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false }) },
      { id: 'doc-2', model: new BBCodeDocumentModel({ source: '[box=[b]Shared[/b]]\nDoc 2 v1\n[/box]', dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false }) },
      { id: 'doc-3', model: new BBCodeDocumentModel({ source: '[box=[b]Unique[/b]]\nDoc 3 v1\n[/box]', dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false }) },
    ]

    // Initial concurrent saves
    await Promise.all(docs.map((d) => store.saveDifferential(d.id, d.model.vnextBackend!.store.current)))

    // Interleave concurrent edits, saves, and orphan GC sweeps
    docs[0].model.applyChange({ start: docs[0].model.source.indexOf('v1'), end: docs[0].model.source.indexOf('v1') + 2, text: 'v2' })
    docs[1].model.applyChange({ start: docs[1].model.source.indexOf('v1'), end: docs[1].model.source.indexOf('v1') + 2, text: 'v2' })

    const [, gc1, , , gc2] = await Promise.all([
      store.saveDifferential(docs[0].id, docs[0].model.vnextBackend!.store.current),
      store.gcOrphanChunks({ allowWithoutCrossTabLock: true }),
      store.saveDifferential(docs[1].id, docs[1].model.vnextBackend!.store.current),
      store.saveDifferential(docs[2].id, docs[2].model.vnextBackend!.store.current),
      store.gcOrphanChunks({ allowWithoutCrossTabLock: true }),
    ])
    expect(gc1.collectedCount + gc2.collectedCount).toBeGreaterThanOrEqual(1)

    // Every document MUST reopen cleanly with exact source & passing invariants
    for (const d of docs) {
      const loaded = await store.loadDifferential(d.id, d.model.source)
      expect(loaded.source.slice(0, loaded.source.utf16Length)).toBe(d.model.source)
      expect(() => assertRevisionInvariants(loaded)).not.toThrow()
      d.model.dispose()
    }
    await store.close()
  })

  it('4. Risk #4: Controlled retention & dispose() releases history, listeners, caches, and DOM patch state cleanly', async () => {
    const cache = new VNextQueryViewsCache()
    const container = document.createElement('div')
    document.body.appendChild(container)

    for (let i = 0; i < 20; i++) {
      const src = `[box=Iter ${i}]\n[color=#ff2255]Hello ${i}[/color]\n[/box]\n\n[box=Second]\nBody ${i}\n[/box]`
      const model = new BBCodeDocumentModel({ source: src, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })
      const backend = model.vnextBackend!
      const unsub = backend.on('revision_changed', () => {})
      cache.extractAllViewsFused(backend.store.current)
      patchVNextBlocksInto(container, backend.store.current, { renderOptions: { theme: 'osu' } })

      // Apply a few edits then dispose
      model.applyChange({ start: 20, end: 20, text: 'x' })
      model.applyChange({ start: 21, end: 21, text: 'y' })
      unsub()
      model.dispose()
      expect(backend.isDisposed).toBe(true)
      expect(backend.store.telemetry().totalRevisionsInHistory).toBe(0)
    }

    clearVNextPatchState(container)
    container.remove()
    // If global.gc is exposed (node --expose-gc), yield a macrotask (KeepDuringJob) then GC and verify WeakRef collection
    if (typeof (globalThis as { gc?: () => void }).gc === 'function') {
      const ref = (() => {
        const temp = new BBCodeDocumentModel({
          source: '[box=Temp]body[/box]',
          dialect: 'osu',
          engineBackend: 'vnext',
          autoAnalyze: false,
        })
        const w = new WeakRef(temp)
        temp.dispose()
        return w
      })()
      await new Promise((r) => setTimeout(r, 10))
      ;(globalThis as unknown as { gc: () => void }).gc()
      await new Promise((r) => setTimeout(r, 10))
      ;(globalThis as unknown as { gc: () => void }).gc()
      expect(ref.deref()).toBeUndefined()
    }
  })

  it('5. Risk #5: Adversarial differential parity for bounded osu! repairs when attributes alter semantic/pairing dependencies without changing tag skeleton', () => {
    const cases: Array<{
      name: string
      initial: string
      find: string
      replace: string
    }> = [
      {
        name: 'valid hex color -> invalid color inside outer color',
        initial: '[color=#ffffff]Outer [color=#ff2255]Inner[/color] tail[/color]',
        find: '#ff2255',
        replace: 'not-a-color',
      },
      {
        name: 'valid url attr -> empty url attr',
        initial: '[box=Links]\n[url=https://osu.ppy.sh]osu![/url]\n[/box]',
        find: 'https://osu.ppy.sh',
        replace: '',
      },
      {
        name: 'valid size -> invalid size',
        initial: '[box=Sizes]\n[size=150]Big text[/size]\n[/box]',
        find: '150',
        replace: 'abc',
      },
      {
        name: 'plain box title -> nested BBCode in box title',
        initial: '[box=PlainTitle]\nBody content\n[/box]',
        find: 'PlainTitle',
        replace: '[b]BoldTitle[/b]',
      },
      {
        name: 'attributed quote -> bare quote',
        initial: '[quote="peppy"]Hello world[/quote]',
        find: '="peppy"',
        replace: '',
      },
      {
        name: 'valid hex color -> another valid hex color (bounded local repair)',
        initial: '[box=Safe]\n[color=#ff2255]Accent[/color]\n[/box]\n\n[box=Other]\nSecond\n[/box]',
        find: '#ff2255',
        replace: '#00cc88',
      },
    ]

    for (const c of cases) {
      const inc = new BBCodeDocumentModel({
        source: c.initial,
        dialect: 'osu',
        pairing: 'osu',
        engineBackend: 'vnext',
        autoAnalyze: false,
      })
      const idx = c.initial.indexOf(c.find)
      expect(idx, `case "${c.name}" anchor not found`).toBeGreaterThanOrEqual(0)
      inc.applyChange({ start: idx, end: idx + c.find.length, text: c.replace })

      const fresh = new BBCodeDocumentModel({
        source: inc.source,
        dialect: 'osu',
        pairing: 'osu',
        engineBackend: 'vnext',
        autoAnalyze: false,
      })
      expect(inc.toHTML(), `HTML parity mismatch on "${c.name}"`).toBe(fresh.toHTML())
      expect(() => assertRevisionInvariants(inc.vnextBackend!.store.current)).not.toThrow()
      inc.dispose()
      fresh.dispose()
    }
  })

  it('6. VNextLegacyGuard detects accidental CompatRedView, FlatSyntaxArena, and Aporhelion accesses while vNext runs clean', () => {
    setVNextLegacyGuardMode('throw')
    resetVNextLegacyAccessLog()

    // Full vNext lifecycle must trigger ZERO legacy accesses
    const model = new BBCodeDocumentModel({
      source: '[box=GuardTest]\n[color=#ff2255]Clean[/color]\n[/box]',
      dialect: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const session = new VNextEditingSession(model)
    session.insertText(model.source.indexOf('Clean'), 'Edited ', 'code')
    session.remapPalette({ '#ff2255': '#00cc88' })
    expect(model.toHTML()).toContain('#00cc88')
    expect(getVNextLegacyAccessLog().length).toBe(0)

    // Accidental legacy accesses MUST throw VNextLegacyAccessError
    expect(() => model.compatRedView()).toThrow(VNextLegacyAccessError)
    expect(() => parseFlatBBCode('[b]hi[/b]')).toThrow(VNextLegacyAccessError)
    expect(() => new BBCodeDocumentModel({ source: '[b]hi[/b]', engineBackend: 'aporhelion', autoAnalyze: false })).toThrow(VNextLegacyAccessError)

    // Explicit suppression for dual-backend differential tests works cleanly
    withLegacyGuardSuppressed(() => {
      const leg = new BBCodeDocumentModel({ source: '[b]hi[/b]', engineBackend: 'aporhelion', autoAnalyze: false })
      expect(leg.redRoot).not.toBeNull()
      leg.dispose()
    })

    model.dispose()
  })
})
