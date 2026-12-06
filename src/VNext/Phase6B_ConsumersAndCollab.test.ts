import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb'
import * as Y from 'yjs'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { applyEditsToSource } from '../Edits/applyEdits'
import { registerValidatorFixes } from '../Fixes/validatorFixes'
import { patchBlocksInto } from '../Visitors/BlockPatcher'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import type { BackendRevisionDelta } from './backendContract'
import { assertRevisionInvariants } from './invariants'
import { clearVNextPatchState, patchVNextBlocksInto } from './VNextBlockPatcher'
import { VNextIndexedDBChunkStore } from './VNextIndexedDBStore'
import {
  provideNeutralCodeActions,
  provideNeutralDocumentColors,
  provideNeutralDocumentSymbols,
  provideNeutralHover,
} from './VNextMonacoProviders'
import { PersistenceCorruptionError } from './VNextPersistence'

const FIXTURE_500K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf8')

describe('Phase 6B — IndexedDB Persistence, Delta BlockPatcher, Neutral Monaco Providers, Real Y.Doc & Escalation Telemetry', () => {
  it('1. Real IndexedDB Differential Persistence: atomic commit, 1-chunk delta write, abort rollback & fail-closed corruption detection', async () => {
    const idb = new FakeIDBFactory()
    const store = new VNextIndexedDBChunkStore('quasar-vnext-phase6b-test', idb)

    const initial = Array.from({ length: 40 }, (_, i) => `[box=Section ${i}]\nParagraph ${i} with [b]bold[/b].\n[/box]`).join('\n\n')
    const model = new BBCodeDocumentModel({ source: initial, dialect: 'osu', pairing: 'quasar', engineBackend: 'vnext', autoAnalyze: false })
    const vnext = model.vnextBackend!

    // Initial differential save into real IndexedDB
    const m1 = await store.saveDifferential('doc-1', vnext.store.current)
    expect(m1.chunksWritten).toBeGreaterThan(1)
    expect(m1.chunksReused).toBe(0)

    // Edit 1 character -> differential save writes ONLY the touched chunk(s)
    const editPos = initial.indexOf('Paragraph 20')
    model.applyChange({ start: editPos, end: editPos + 9, text: 'Updated20' })
    const m2 = await store.saveDifferential('doc-1', vnext.store.current)
    expect(m2.chunksWritten).toBeLessThan(m1.chunksWritten)
    expect(m2.chunksReused).toBeGreaterThan(0)

    // Simulated transaction abort must leave previous committed manifest intact
    const committedSource = model.source
    model.applyChange({ start: 0, end: 0, text: 'UNCOMMITTED ' })
    await expect(store.saveDifferential('doc-1', vnext.store.current, { simulateAbort: true })).rejects.toThrow(/abort/i)

    // Reopen from real IndexedDB -> recovers the last committed revision cleanly
    const reopened = await store.loadDifferential('doc-1', committedSource)
    expect(reopened.source.slice(0, reopened.source.utf16Length)).toBe(committedSource)
    expect(() => assertRevisionInvariants(reopened)).not.toThrow()

    // Corrupt a stored chunk in IndexedDB -> fail-closed PersistenceCorruptionError
    const corruptedKey = await store.corruptAnyChunkForTest()
    expect(corruptedKey).not.toBeNull()
    await expect(store.loadDifferential('doc-1', committedSource)).rejects.toThrow(PersistenceCorruptionError)

    await store.close()
    model.dispose()
  })

  it('2. Delta-driven VNextBlockPatcher preserves untouched DOM nodes, box state, audio state, scrollTop & Selection; compares DOM work vs Aporhelion', () => {
    const blocks = [
      '[box=Interactive Box]\nInside box content\n[/box]',
      '[box=Audio Box]\n[audio=https://example.com/track.mp3][/audio]\n[/box]',
      '[box=Untouched Alpha]\nUntouched paragraph alpha\n[/box]',
      '[box=Target Editable]\n[color=#ff0055]Target editable block[/color]\n[/box]',
      '[box=Untouched Omega]\nUntouched paragraph omega\n[/box]',
    ]
    const initial = blocks.join('\n\n')

    // ── vNext container ──
    const vnextModel = new BBCodeDocumentModel({ source: initial, dialect: 'lyne', pairing: 'quasar', engineBackend: 'vnext', autoAnalyze: false })
    const vnext = vnextModel.vnextBackend!
    let lastDelta: BackendRevisionDelta | null = null
    vnext.on('revision_changed', ({ delta }) => {
      lastDelta = delta
    })

    const vContainer = document.createElement('div')
    document.body.appendChild(vContainer)
    const mountStats = patchVNextBlocksInto(vContainer, vnext.store.current, {
      renderOptions: { theme: 'lyne' },
    })
    expect(mountStats.mode).toBe('full')
    expect(vContainer.children.length).toBeGreaterThanOrEqual(5)

    // Capture live DOM element identities & interactive state before editing
    const boxBlockEl = vContainer.children[0] as HTMLElement
    const audioBlockEl = vContainer.children[1] as HTMLElement
    const untouchedAlphaEl = vContainer.children[2] as HTMLElement
    const untouchedOmegaEl = vContainer.children[vContainer.children.length - 1] as HTMLElement
    boxBlockEl.setAttribute('data-user-expanded', 'true')
    const audioEl = audioBlockEl.querySelector('audio')
    if (audioEl) {
      audioEl.volume = 0.75
    }
    vContainer.scrollTop = 120

    // Place a live DOM Selection inside untouchedAlphaEl
    const sel = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(untouchedAlphaEl)
    sel?.removeAllRanges()
    sel?.addRange(range)

    // Edit ONLY block #4 ('Target editable block' -> 'Edited target block')
    const editStart = initial.indexOf('Target editable block')
    vnextModel.applyChange({ start: editStart, end: editStart + 'Target editable block'.length, text: 'Edited target block' })
    const vPatchStats = patchVNextBlocksInto(vContainer, vnext.store.current, {
      delta: lastDelta,
      renderOptions: { theme: 'lyne' },
    })

    expect(vPatchStats.mode).toBe('delta-blocks')
    expect(vPatchStats.patchedBlocks).toBe(1)
    expect(vPatchStats.reusedDomNodes).toBe(vPatchStats.totalBlocks - 1)
    // Exact DOM identity preservation for every untouched block!
    expect(vContainer.children[0]).toBe(boxBlockEl)
    expect(vContainer.children[1]).toBe(audioBlockEl)
    expect(vContainer.children[2]).toBe(untouchedAlphaEl)
    expect(vContainer.children[vContainer.children.length - 1]).toBe(untouchedOmegaEl)
    expect(boxBlockEl.getAttribute('data-user-expanded')).toBe('true')
    if (audioEl) {
      expect(audioEl.volume).toBe(0.75)
    }
    expect(vContainer.scrollTop).toBe(120)
    expect(window.getSelection()?.anchorNode).not.toBeNull()
    expect(vContainer.textContent).toContain('Edited target block')

    // ── Aporhelion container (comparison) ──
    const legModel = new BBCodeDocumentModel({ source: initial, dialect: 'lyne', pairing: 'quasar', engineBackend: 'aporhelion', autoAnalyze: false })
    const lContainer = document.createElement('div')
    document.body.appendChild(lContainer)
    const renderer = new HTMLRenderer({ dialect: 'lyne', theme: 'lyne' })
    patchBlocksInto(lContainer, legModel.redRoot!, { renderer })
    legModel.applyChange({ start: editStart, end: editStart + 'Target editable block'.length, text: 'Edited target block' })
    const lPatchStats = patchBlocksInto(lContainer, legModel.redRoot!, { renderer })

    console.log('\n[Phase 6B.2 DOM Patch Comparison]', {
      vnext: vPatchStats,
      aporhelion: lPatchStats,
    })

    clearVNextPatchState(vContainer)
    vContainer.remove()
    lContainer.remove()
    vnextModel.dispose()
  })

  it('3. Neutral Monaco Providers work identically on both aporhelion and vnext (colors, symbols, hover, quick fixes)', () => {
    registerValidatorFixes()
    const src = '[heading]Intro[/heading]\n[color=#ff2244]Red[/color]\n[b][i]cross[/b][/i]\n[u]unclosed'

    for (const engineBackend of ['aporhelion', 'vnext'] as const) {
      const model = new BBCodeDocumentModel({ source: src, dialect: 'osu', engineBackend, autoAnalyze: false })

      const colors = provideNeutralDocumentColors(model)
      expect(colors.length).toBeGreaterThanOrEqual(1)
      expect(colors[0].color.toLowerCase()).toBe('#ff2244')

      const symbols = provideNeutralDocumentSymbols(model)
      expect(symbols.some((s) => s.kind === 'heading')).toBe(true)

      const hover = provideNeutralHover(model, src.indexOf('Red'))
      expect(hover).not.toBeNull()

      const actions = provideNeutralCodeActions(model)
      const unclosedAction = actions.find((a) => a.code === 'unclosed-tag')
      const crossedAction = actions.find((a) => a.code === 'crossed-tags')
      expect(unclosedAction).toBeDefined()
      expect(unclosedAction!.isAutomatic).toBe(true)
      expect(crossedAction).toBeDefined()
      expect(crossedAction!.isAutomatic).toBe(false)

      // Applying the unclosed-tag quick fix closes [u] cleanly
      const fixed = applyEditsToSource(src, [...unclosedAction!.edits])
      expect(fixed.endsWith('[/u]')).toBe(true)

      model.dispose()
    }
  })

  it('4. Real Y.Doc Collaboration: two Y.Doc peers (vNext <-> vNext & Aporhelion) converge with Y.RelativePosition stability', () => {
    const docA = new Y.Doc()
    const docB = new Y.Doc()
    const textA = docA.getText('bbcode')
    const textB = docB.getText('bbcode')

    const initial = '[box=Shared]\n[b]Anchor target[/b]\nFooter text.\n[/box]'
    textA.insert(0, initial)
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

    const modelA = new BBCodeDocumentModel({ source: textA.toString(), dialect: 'osu', pairing: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    const modelB = new BBCodeDocumentModel({ source: textB.toString(), dialect: 'osu', pairing: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    const modelLegacyObserver = new BBCodeDocumentModel({ source: textB.toString(), dialect: 'osu', pairing: 'osu', engineBackend: 'aporhelion', autoAnalyze: false })

    // Create a real Y.RelativePosition pinned to 'Anchor target'
    const anchorIdx = initial.indexOf('Anchor target')
    const relStart = Y.createRelativePositionFromTypeIndex(textA, anchorIdx)
    const relEnd = Y.createRelativePositionFromTypeIndex(textA, anchorIdx + 'Anchor target'.length)

    // Wire Y.Text delta observer -> BBCodeDocumentModel.applyChange with origin='remote'
    const bindYTextToModel = (ytext: Y.Text, model: BBCodeDocumentModel) => {
      ytext.observe((event) => {
        let offset = 0
        for (const op of event.delta) {
          if (op.retain) {
            offset += op.retain
          } else if (op.delete) {
            model.applyChange({ start: offset, end: offset + op.delete, text: '' }, 'remote')
          } else if (typeof op.insert === 'string') {
            model.applyChange({ start: offset, end: offset, text: op.insert }, 'remote')
            offset += op.insert.length
          }
        }
      })
    }
    bindYTextToModel(textA, modelA)
    bindYTextToModel(textB, modelB)
    bindYTextToModel(textB, modelLegacyObserver)

    // Concurrent edits BEFORE syncing:
    // Peer A inserts before the anchor; Peer B edits the footer after the anchor
    docA.transact(() => {
      textA.insert(13, '[i]Peer A intro.[/i]\n')
    }, 'peer-a')
    docB.transact(() => {
      const fIdx = textB.toString().indexOf('Footer')
      textB.delete(fIdx, 6)
      textB.insert(fIdx, 'Peer B footer')
    }, 'peer-b')

    // Sync updates bidirectionally via real Yjs CRDT protocol
    const updateA = Y.encodeStateAsUpdate(docA)
    const updateB = Y.encodeStateAsUpdate(docB)
    Y.applyUpdate(docB, updateA)
    Y.applyUpdate(docA, updateB)

    // Verify 100% convergence across all three models (vNext A, vNext B, Aporhelion observer)
    const expected = textA.toString()
    expect(textB.toString()).toBe(expected)
    expect(modelA.source).toBe(expected)
    expect(modelB.source).toBe(expected)
    expect(modelLegacyObserver.source).toBe(expected)
    expect(() => assertRevisionInvariants(modelA.vnextBackend!.store.current)).not.toThrow()
    expect(() => assertRevisionInvariants(modelB.vnextBackend!.store.current)).not.toThrow()

    // Verify Y.RelativePosition stayed pinned to exact 'Anchor target' on BOTH Y.Docs
    const absStartA = Y.createAbsolutePositionFromRelativePosition(relStart, docA)!
    const absEndA = Y.createAbsolutePositionFromRelativePosition(relEnd, docA)!
    expect(modelA.source.slice(absStartA.index, absEndA.index)).toBe('Anchor target')

    const absStartB = Y.createAbsolutePositionFromRelativePosition(relStart, docB)!
    const absEndB = Y.createAbsolutePositionFromRelativePosition(relEnd, docB)!
    expect(modelB.source.slice(absStartB.index, absEndB.index)).toBe('Anchor target')

    modelA.dispose()
    modelB.dispose()
    docA.destroy()
    docB.destroy()
  })

  it('5. Escalated Edit Telemetry (Phase 7B priority): instruments frequency & root causes on 547 KB', () => {
    const model = new BBCodeDocumentModel({
      source: FIXTURE_500K,
      dialect: 'osu',
      pairing: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const mid = Math.floor(FIXTURE_500K.length / 2)
    // Mix of prose edits inside tag/boundary and explicit bracket edits
    for (let i = 0; i < 10; i++) {
      model.applyChange({ start: mid + i, end: mid + i, text: 'a' })
    }
    model.applyChange({ start: mid, end: mid, text: '[b]x[/b]' })

    const telemetry = model.vnextBackend!.store.telemetry()
    console.log('\n[Phase 6B Escalated Edit Telemetry (Phase 7B priority)]', {
      repairCounts: telemetry.repairCounts,
      escalatedEdits: telemetry.escalatedEdits,
    })
    expect(telemetry.escalatedEdits.totalEscalated).toBeGreaterThan(0)
    expect(
      telemetry.escalatedEdits.causes.osuPairingDialect +
        telemetry.escalatedEdits.causes.structuralBracketEdit +
        telemetry.escalatedEdits.causes.crossChunkBoundary +
        telemetry.escalatedEdits.causes.other,
    ).toBe(telemetry.escalatedEdits.totalEscalated)

    model.dispose()
  })
})
