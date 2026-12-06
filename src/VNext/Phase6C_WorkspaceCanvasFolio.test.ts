import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { AnchorSet } from '../Anchors/AnchorSet'
import { fromSelector, toSelector } from '../Anchors/selector'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { assertRevisionInvariants } from './invariants'
import { VNextEditingSession, type EditingSessionEvent } from './VNextEditingSession'

describe('Phase 6C — Unified Cursor-Native Workspace, Tools, Canvas & Folio (0 GreenNode/RedNode/CompatRedView)', () => {
  it('1. Code, Inline, Canvas & Folio share the EXACT SAME authoritative RevisionId with ZERO GreenNode/RedNode', () => {
    const initial = [
      '[box=Alpha]\n[b]First block[/b] with [color=#ff2255]accent[/color].\n[/box]',
      '[box=Beta]\nSecond block text.\n[/box]',
      '[box=Gamma]\nThird block with [color=#ff2255]same accent[/color].\n[/box]',
    ].join('\n\n')

    const model = new BBCodeDocumentModel({
      source: initial,
      dialect: 'osu',
      pairing: 'quasar',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })

    // Prove ZERO GreenNode / RedNode materialization
    expect(model.greenRoot).toBeNull()
    expect(model.redRoot).toBeNull()
    expect(model.root).toBeNull()

    const session = new VNextEditingSession(model)
    const events: EditingSessionEvent[] = []
    session.subscribe((ev) => events.push(ev))

    const rev0 = session.authoritativeRevisionId

    // Mode 1 — Code edit
    session.insertText(initial.indexOf('Second'), 'Edited ', 'code')
    const rev1 = session.authoritativeRevisionId
    expect(rev1).not.toBe(rev0)
    expect(model.source).toContain('Edited Second block')

    // Mode 2 — Inline wrap selection
    const thirdIdx = model.source.indexOf('Third block')
    session.wrapSelection(thirdIdx, thirdIdx + 'Third block'.length, 'u', undefined, 'inline')
    const rev2 = session.authoritativeRevisionId
    expect(rev2).not.toBe(rev1)
    expect(model.source).toContain('[u]Third block[/u]')

    // Mode 3 — Canvas attribute edit (cursor-native by OccurrenceId) & Drag & Drop reorder
    const blocks = session.listTopLevelBlocks()
    expect(blocks.length).toBe(3)
    const alphaBlock = blocks[0]
    expect(session.setNodeAttribute(alphaBlock.occurrenceId, 'Alpha Renamed', 'canvas')).toBe(true)
    expect(model.source).toContain('[box=Alpha Renamed]')

    // Drag & drop: move block 2 (Gamma) to index 0
    expect(session.moveBlock(2, 0, 'canvas')).toBe(true)
    const reorderedBlocks = session.listTopLevelBlocks()
    expect(model.source.slice(reorderedBlocks[0].start, reorderedBlocks[0].end)).toContain('[box=Gamma]')
    expect(model.source.slice(reorderedBlocks[1].start, reorderedBlocks[1].end)).toContain('[box=Alpha Renamed]')

    // Mode 4 — Folio caret context & inline format toggle
    const caretOffset = model.source.indexOf('First block') + 3
    const caret = session.resolveCaretContext(caretOffset)
    expect(caret.enclosingBlockIndex).toBe(1)
    expect(caret.enclosingBlockOccId).not.toBeNull()
    expect(caret.nodeKind).toBe('text')

    const wordStart = model.source.indexOf('Second')
    session.toggleInlineFormat(wordStart, wordStart + 6, 'i', 'folio')
    expect(model.source).toContain('[i]Second[/i]')
    // Toggle again unwraps cleanly
    const wrappedStart = model.source.indexOf('Second')
    session.toggleInlineFormat(wrappedStart, wrappedStart + 6, 'i', 'folio')
    expect(model.source).not.toContain('[i]Second[/i]')

    // All 4 modes emitted sequential authoritative revisions on the single model
    expect(events.map((e) => e.mode)).toEqual(['code', 'inline', 'canvas', 'canvas', 'folio', 'folio'])
    expect(model.greenRoot).toBeNull()
    expect(model.redRoot).toBeNull()
    expect(() => assertRevisionInvariants(model.vnextBackend!.store.current)).not.toThrow()

    // Undo / Redo across all 4 modes
    const beforeUndo = model.source
    expect(session.undo('folio')).toBe(true)
    expect(model.source).toContain('[i]Second[/i]')
    expect(session.redo('folio')).toBe(true)
    expect(model.source).toBe(beforeUndo)

    model.dispose()
  })

  it('2. Text Studio & Restyle: cursor-native palette extraction + atomic single-transaction remapPalette + undo', () => {
    const src = '[color=#ff2255]A[/color] [color=#22aaff]B[/color] [color=#FF2255]C[/color]'
    const model = new BBCodeDocumentModel({ source: src, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    const session = new VNextEditingSession(model)

    const palette = session.extractPalette()
    expect(palette).toEqual([
      { color: '#ff2255', count: 2 },
      { color: '#22aaff', count: 1 },
    ])

    const remapped = session.remapPalette({ '#ff2255': '#00cc88' })
    expect(remapped).toBe(2)
    expect(model.source).toBe('[color=#00cc88]A[/color] [color=#22aaff]B[/color] [color=#00cc88]C[/color]')
    expect(model.greenRoot).toBeNull()
    expect(model.redRoot).toBeNull()

    // Restyle undo reverts ALL remapped spans in ONE atomic step (Phase 7B.1 Front 3)
    expect(session.undo()).toBe(true)
    expect(model.source).toBe(src)

    model.dispose()
  })

  it('3. Live Blocks + Real Y.Doc collaboration with Canvas DnD & Folio edits (zero GreenNode/RedNode)', () => {
    const initial = '[box=LiveCard]\nLive content.\n[/box]\n\nStable context separator between blocks.\n\n[box=Notes]\nCollab notes.\n[/box]'
    const docA = new Y.Doc()
    const docB = new Y.Doc()
    const textA = docA.getText('bbcode')
    const textB = docB.getText('bbcode')
    textA.insert(0, initial)
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

    const modelA = new BBCodeDocumentModel({ source: initial, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    const modelB = new BBCodeDocumentModel({ source: initial, dialect: 'osu', engineBackend: 'vnext', autoAnalyze: false })
    const sessionA = new VNextEditingSession(modelA)
    const sessionB = new VNextEditingSession(modelB)

    // Pin a Live Block anchor on [box=LiveCard]...[/box]
    const liveEnd = initial.indexOf('[/box]') + 6
    const anchors = new AnchorSet(initial)
    const liveAnchor = anchors.add(0, liveEnd, { id: 'live-card' })
    const selector = toSelector(liveAnchor, initial)

    // Wire Y.Text remote sync to modelB
    textB.observe((ev) => {
      let off = 0
      for (const op of ev.delta) {
        if (op.retain) off += op.retain
        else if (op.delete) modelB.applyChange({ start: off, end: off + op.delete, text: '' }, 'remote')
        else if (typeof op.insert === 'string') {
          modelB.applyChange({ start: off, end: off, text: op.insert }, 'remote')
          off += op.insert.length
        }
      }
    })

    // Peer A performs a Folio insert inside Notes and syncs via Yjs
    const notesIdx = initial.indexOf('Collab notes.')
    sessionA.insertText(notesIdx, 'Synced ', 'folio')
    textA.insert(notesIdx, 'Synced ')
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

    expect(modelB.source).toBe(modelA.source)
    expect(modelB.source).toContain('Synced Collab notes.')

    // Verify Live Blocks cursor-native query & AnchorSelector re-anchoring on Peer B
    const boxes = sessionB.queryNodesByKinds(new Set(['box']))
    expect(boxes.length).toBe(2)
    const reanchored = fromSelector(selector, modelB.source)
    expect(reanchored.kind).toBe('exact')

    expect(modelA.greenRoot).toBeNull()
    expect(modelB.greenRoot).toBeNull()
    modelA.dispose()
    modelB.dispose()
    docA.destroy()
    docB.destroy()
  })
})
