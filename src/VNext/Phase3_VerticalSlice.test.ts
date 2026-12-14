import { describe, it, expect } from 'vitest'
import { createDocumentRevision } from './DocumentRevision'
import { assertRevisionInvariants, captureRevisionGuard, checkRevisionIsolation, collectAllOccurrenceIds } from './invariants'
import { findAtOffset, findByOccurrenceId, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'
import { deserializeVNextRevision, PersistenceCorruptionError, VNextDifferentialChunkStore } from './VNextPersistence'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'

function preorderSignature(rev: ReturnType<typeof createDocumentRevision>): string[] {
  const out: string[] = []
  walkPreorder(rev.syntax, (n) => out.push(`${n.kindName}@${n.utf16Start}:${n.utf16End}`))
  return out
}

describe('Phase 3 — Vertical Slice: Conservative Repair, Persistence & Combined Cost', () => {
  it('converges across crossed tags and reuses the syntax and pairing through undo and redo', () => {
    const line = '[b][i]xyz[/b][/i]\n'
    const source = line.repeat(1000)
    const backend = VNextSyntaxBackend.open(source)
    const location = 500 * line.length
    const range = { start: location + 3, end: location + 4 }
    const initial = backend.tagBalanceDiagnostics(range)
    const result = backend.applyEdit({ start: location + 4, end: location + 5, insertedText: 'u' })
    if (!result.ok) throw result.error
    expect(result.delta?.repairScope).toBe('local-chunk')
    expect(preorderSignature(backend.store.current))
      .toEqual(preorderSignature(createDocumentRevision(source.slice(0, location + 4) + 'u' + source.slice(location + 5))))
    const changed = backend.tagBalanceDiagnostics(range)
    expect(changed[0].code).toBe('unclosed-tag')
    backend.undo()
    expect(backend.tagBalanceDiagnostics(range)).toEqual(initial)
    backend.redo()
    expect(backend.tagBalanceDiagnostics(range)).toEqual(changed)
    assertRevisionInvariants(backend.store.current)
  })

  it('preserves pending closes when a later tag can observe the changed state', () => {
    const line = '[b][i]xyz[/b][/i]\n'
    const source = line.repeat(50) + '[/u]\n' + line.repeat(50)
    const at = 25 * line.length + 4
    const backend = VNextSyntaxBackend.open(source)
    expect(backend.applyEdit({ start: at, end: at + 1, insertedText: 'u' }).ok).toBe(true)
    expect(preorderSignature(backend.store.current)).toEqual(preorderSignature(createDocumentRevision(
      source.slice(0, at) + 'u' + source.slice(at + 1),
    )))
  })

  it('repairs a balanced paragraph without reparsing the crossed lines around it', () => {
    const crossed = '[b][i]xyz[/b][/i]\n'.repeat(500)
    const paragraph = '[b]uno[/b]\n'
    const source = crossed + paragraph + crossed
    const backend = VNextSyntaxBackend.open(source)
    const diagnostics = backend.tagBalanceDiagnostics({ start: 0, end: source.length })
    const at = crossed.length + 1
    const outcome = backend.applyEdit({ start: at, end: at + 1, insertedText: 'B' })
    if (!outcome.ok) throw outcome.error
    expect(outcome.delta?.repairScope).toBe('local-chunk')
    expect(backend.store.current.deltaFromParent?.tagBalanceUnchanged).toBe(true)
    expect(preorderSignature(backend.store.current))
      .toEqual(preorderSignature(createDocumentRevision(crossed + '[B]uno[/b]\n' + crossed)))
    expect(backend.tagBalanceDiagnostics({ start: 0, end: source.length })).toEqual(diagnostics)
    assertRevisionInvariants(backend.store.current)
  })

  it('keeps the full fallback when changing a crossed tag or its global osu! pairing', () => {
    const source = '[b][i]xyz[/b][/i]\n'.repeat(100)
    for (const pairing of ['quasar', 'osu'] as const) {
      const dialectConfig = { dialect: 'osu' as const, pairing, strictMode: false, tagRegistryVersion: 1 }
      const backend = VNextSyntaxBackend.open(source, dialectConfig)
      const edit = { start: 4, end: 5, insertedText: 'u' }
      const outcome = backend.applyEdit(edit)
      if (!outcome.ok) throw outcome.error
      expect(outcome.delta?.repairScope).toBe('full-document')
      expect(preorderSignature(backend.store.current)).toEqual(preorderSignature(createDocumentRevision(
        source.slice(0, edit.start) + edit.insertedText + source.slice(edit.end), dialectConfig,
      )))
    }
  })

  it('keeps batch ordering at a shared UTF-16 offset and undoes the result atomically', () => {
    const source = 'a😀z' + 'q'.repeat(4096)
    const backend = VNextSyntaxBackend.open(source)
    const outcome = backend.applyEdits([
      { start: 1, end: 1, insertedText: '[b]' },
      { start: 1, end: 1, insertedText: '!' },
      { start: 1, end: 3, insertedText: '🥳' },
      { start: 3, end: 3, insertedText: '[/b]' },
    ])
    expect(outcome.ok).toBe(true)
    const expected = 'a[b]!🥳[/b]' + source.slice(3)
    expect(backend.current.sliceSource(0, expected.length)).toBe(expected)
    assertRevisionInvariants(backend.store.current)
    expect(backend.undo()?.sliceSource(0, source.length)).toBe(source)
  })

  it('reopens differential snapshots with stable occurrence IDs and a fresh undo history', () => {
    const backend = VNextSyntaxBackend.open('[box=Title]hello[/box]')
    expect(backend.applyEdits([
      { start: 11, end: 11, insertedText: '[b]' },
      { start: 16, end: 16, insertedText: '[/b]' },
    ]).ok).toBe(true)
    const saved = backend.store.current
    const archive = new VNextDifferentialChunkStore()
    archive.saveDifferential('doc', saved)
    const source = saved.source.slice(0, saved.source.utf16Length)
    const reopened = VNextSyntaxBackend.reopenDifferential(archive, 'doc', source)
    expect(collectAllOccurrenceIds(reopened.store.current.syntax)).toEqual(collectAllOccurrenceIds(saved.syntax))
    expect(reopened.current.revisionId).not.toBe(saved.id)
    expect(reopened.canUndo).toBe(false)
    expect(reopened.renderHtml()).toBe(backend.renderHtml())
    expect(reopened.applyEdit({ start: 14, end: 14, insertedText: '¡' }).ok).toBe(true)
    expect(reopened.undo()?.sliceSource(0, source.length)).toBe(source)
  })

  it.each(['quasar', 'osu'] as const)('matches a fresh parse after a %s batch and undoes it atomically', pairing => {
    const dialect = { dialect: 'miliastry' as const, pairing, strictMode: false, tagRegistryVersion: 1 }
    const store = VNextDocumentStore.open('abc', dialect)
    const base = store.current
    const edits = [
      { start: 0, end: 1, insertedText: '[box=[b]Título[/b]]' },
      { start: 2, end: 3, insertedText: '[/box] [B]🎨[/B] [url=bad]x[/url]' },
    ]
    expect(store.editBatch([...edits].reverse(), edits, { validateInvariants: true }).ok).toBe(true)
    const fresh = createDocumentRevision(edits[0].insertedText + 'b' + edits[1].insertedText, dialect)
    expect(preorderSignature(store.current)).toEqual(preorderSignature(fresh))
    expect(store.current.tokenIndex.root.summary).toEqual(fresh.tokenIndex.root.summary)
    expect(store.current.syntax.root.occurrenceId).toBe(base.syntax.root.occurrenceId)
    expect(store.current.deltaFromParent?.utf16Edits).toEqual(edits)
    store.undo()
    expect(store.current).toBe(base)
  })

  it.each(['[centre]title[/centre]', '\nnext', '\r\nnext'])('continues text before %j', (suffix) => {
    const store = VNextDocumentStore.open('word' + suffix)
    const original = findAtOffset(store.current.syntax, 3)!.occurrenceId
    expect(store.edit({ start: 4, end: 4, insertedText: 's' }).ok).toBe(true)
    expect(store.current.deltaFromParent?.repairScope).toBe('fast-prose')
    expect(findAtOffset(store.current.syntax, 4)?.occurrenceId).toBe(original)
    expect(preorderSignature(store.current)).toEqual(preorderSignature(createDocumentRevision('words' + suffix)))
  })

  it('repairs line edits inside an implicitly closed box without rebuilding the document', () => {
    let source = '[box=[b]Title[/b]]\n[b]one[/b]\n\n[i]two[/i]'
    const store = VNextDocumentStore.open(source)
    const at = source.indexOf('[i]')
    for (const insertedText of ['\n\n', 'x']) {
      expect(store.edit({ start: at, end: at, insertedText }).ok).toBe(true)
      source = source.slice(0, at) + insertedText + source.slice(at)
      expect(store.current.deltaFromParent?.repairScope).toBe('local-chunk')
      expect(preorderSignature(store.current)).toEqual(preorderSignature(createDocumentRevision(source)))
      assertRevisionInvariants(store.current)
    }
  })

  it('1. Conservative cross-boundary repair: escalates cleanly when isolation is not provable (ZERO silent corruption)', () => {
    const src =
      '[box=Alpha]\n' +
      '[b]line-0[/b]\n'.repeat(40) +
      '[/box]\n' +
      '[box=Beta]\n' +
      '[b]line-beta[/b]\n'.repeat(40) +
      '[/box]'

    const store = VNextDocumentStore.open(src)
    const rev0Guard = captureRevisionGuard(store.current)

    // (a) Safe prose edit -> fast-prose
    const prosePos = src.indexOf('line-0') + 2
    const r1 = store.edit({ start: prosePos, end: prosePos, insertedText: 'XYZ' })
    expect(r1.ok).toBe(true)
    expect(store.current.deltaFromParent?.repairScope).toBe('fast-prose')

    // (b) Isolated balanced tag insert inside chunk -> local-chunk or escalated, must match fresh parse 100%
    const r2 = store.edit({ start: prosePos, end: prosePos, insertedText: '[i]ok[/i]' })
    expect(r2.ok).toBe(true)
    const fresh2 = createDocumentRevision(store.exportBBCode())
    expect(preorderSignature(store.current)).toEqual(preorderSignature(fresh2))

    // (c) CROSS-BOUNDARY DESTRUCTIVE EDIT: delete `[/box]` closing Alpha!
    const curText2 = store.exportBBCode()
    const closeBoxPos = curText2.indexOf('[/box]')
    const r3 = store.edit({ start: closeBoxPos, end: closeBoxPos + 6, insertedText: '' })
    expect(r3.ok).toBe(true)
    // MUST NOT stay on fast-prose or unverified local-chunk — escalates conservatively!
    expect(['escalated-container', 'full-document']).toContain(store.current.deltaFromParent?.repairScope)
    const fresh3 = createDocumentRevision(store.exportBBCode())
    expect(preorderSignature(store.current)).toEqual(preorderSignature(fresh3))

    // (d) CROSS-BOUNDARY UNCLOSED `[code]` opening in middle of doc!
    const curText3 = store.exportBBCode()
    const midPos = Math.floor(curText3.length / 2)
    const r4 = store.edit({ start: midPos, end: midPos, insertedText: '[code]' })
    expect(r4.ok).toBe(true)
    expect(store.current.deltaFromParent?.repairScope).toBe('full-document')
    const fresh4 = createDocumentRevision(store.exportBBCode())
    expect(preorderSignature(store.current)).toEqual(preorderSignature(fresh4))

    // Original rev0 remained 100% isolated
    expect(checkRevisionIsolation([rev0Guard])).toEqual([])

    const tel = store.telemetry()
    expect(tel.repairCounts.fastProse).toBe(1)
    expect(tel.repairCounts.fullDocument).toBeGreaterThanOrEqual(2)
  })

  it('2. Complete End-to-End Vertical Slice: open -> edit -> render -> save -> undo -> branch -> redo -> reopen', () => {
    const initial = '[box=[b]Rich [color=#ff00aa]Header[/color][/b]]\nHello [url=https://osu.ppy.sh]osu![/url]\n[/box]'
    const store = VNextDocumentStore.open(initial)
    const rev0 = store.current
    const guard0 = captureRevisionGuard(rev0)

    const helloPos = initial.indexOf('Hello') + 5
    const occHello = findAtOffset(rev0.syntax, helloPos - 2)!.occurrenceId

    // Edit 1 (Branch A)
    const resA = store.edit({ start: helloPos, end: helloPos, insertedText: ' World' })
    expect(resA.ok).toBe(true)
    const revA = store.current
    const guardA = captureRevisionGuard(revA)
    expect(findByOccurrenceId(revA.syntax, occHello).cursor).not.toBeNull()

    // Render rich HTML (including rich box title & sanitized color/url)
    const htmlA = store.renderHtml({ emitOccurrenceIds: true })
    expect(htmlA).toContain('<strong>Rich <span style="color:#ff00aa;">Header</span></strong>')
    expect(htmlA).toContain('Hello World')
    expect(htmlA).toContain('<a href="https://osu.ppy.sh"')
    expect(htmlA).toContain('data-occ-id=')

    // Save binary archive
    const binaryA = store.saveBinary()
    expect(binaryA.byteLength).toBeGreaterThan(12)

    // Undo to rev0 (O(1) snapshot swap)
    expect(store.undo()?.id).toBe(rev0.id)
    expect(store.exportBBCode()).toBe(initial)

    // Diverge Branch B from rev0!
    const resB = store.edit({ start: helloPos, end: helloPos, insertedText: ' Quasar' })
    expect(resB.ok).toBe(true)
    const revB = store.current
    const guardB = captureRevisionGuard(revB)
    expect(revB.historyBranchId).not.toBe(revA.historyBranchId)
    expect(store.exportBBCode()).toContain('Hello Quasar')

    // Undo back to rev0 and verify BOTH branches exist and are selectable via redo(0) / redo(1)
    store.undo()
    expect(store.getChildRevisions(rev0.id)).toEqual([revA.id, revB.id])
    expect(store.redo(0)?.id).toBe(revA.id)
    expect(store.exportBBCode()).toContain('Hello World')
    store.undo()
    expect(store.redo(1)?.id).toBe(revB.id)
    expect(store.exportBBCode()).toContain('Hello Quasar')

    // Reopen binaryA in a completely fresh store -> 100% OccurrenceId & HTML parity!
    const reopened = VNextDocumentStore.reopen(binaryA)
    assertRevisionInvariants(reopened.current)
    expect(reopened.exportBBCode()).toBe(revA.source.slice(0, revA.source.utf16Length))
    expect(reopened.renderHtml({ emitOccurrenceIds: true })).toBe(htmlA)
    expect([...collectAllOccurrenceIds(reopened.current.syntax).ids]).toEqual(
      [...collectAllOccurrenceIds(revA.syntax).ids],
    )
    expect(findByOccurrenceId(reopened.current.syntax, occHello).cursor).not.toBeNull()

    // All 3 original revisions remained 100% isolated
    expect(checkRevisionIsolation([guard0, guardA, guardB])).toEqual([])
  })

  it('3. Corrupted binary archive rejection (fail-closed PersistenceCorruptionError)', () => {
    const store = VNextDocumentStore.open('[b]integrity[/b]\n[color=#00ff00]check[/color]')
    const valid = store.saveBinary()

    // 1) Truncated archive
    expect(() => deserializeVNextRevision(valid.slice(0, 8))).toThrow(PersistenceCorruptionError)
    expect(() => deserializeVNextRevision(valid.slice(0, valid.length - 5))).toThrow(PersistenceCorruptionError)

    // 2) Single flipped bit in payload (checksum mismatch)
    const tampered = valid.slice()
    tampered[tampered.length - 10] ^= 0x01
    expect(() => deserializeVNextRevision(tampered)).toThrow(PersistenceCorruptionError)

    // 3) Bad magic header
    const badMagic = valid.slice()
    badMagic[0] = 0x00
    expect(() => deserializeVNextRevision(badMagic)).toThrow(PersistenceCorruptionError)

    // 4) Unsupported version
    const badVersion = valid.slice()
    new DataView(badVersion.buffer).setUint32(4, 999, true)
    expect(() => deserializeVNextRevision(badVersion)).toThrow(PersistenceCorruptionError)
  })
})
