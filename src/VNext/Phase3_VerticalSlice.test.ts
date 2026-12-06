import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { EXPERIMENTAL_REFERENCE_LAYOUT } from './contracts'
import { createDocumentRevision } from './DocumentRevision'
import { assertRevisionInvariants, captureRevisionGuard, checkRevisionIsolation, collectAllOccurrenceIds } from './invariants'
import { findAtOffset, findByOccurrenceId, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'
import { deserializeVNextRevision, PersistenceCorruptionError } from './VNextPersistence'
import { VNEXT_RENDERER_COVERAGE } from './VNextRenderer'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf-8')

function preorderSignature(rev: ReturnType<typeof createDocumentRevision>): string[] {
  const out: string[] = []
  walkPreorder(rev.syntax, (n) => out.push(`${n.kindName}@${n.utf16Start}:${n.utf16End}`))
  return out
}

describe('Phase 3 — Vertical Slice: Conservative Repair, Persistence, CompatRedView & Combined Cost', () => {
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

  it('4. CompatRedView is strictly read-only and never corrupts snapshots across revisions', () => {
    const src = '[b]one[/b]\n[color=#ff0000]two[/color]\n[b]three[/b]'
    const store = VNextDocumentStore.open(src)
    const view0 = store.compatReadOnlyView()
    const guard0 = captureRevisionGuard(store.current)

    const child0 = view0.childAt(0)!
    expect(child0.range.start).toBe(0)
    // Frozen read-only contract: mutating range or view throws TypeError in strict mode
    expect(() => { (child0.range as { start: number }).start = 999 }).toThrow(TypeError)
    expect(() => { (child0 as { kind: string }).kind = 'hacked' }).toThrow(TypeError)

    // Edit document and read view0 again -> live revision AND rev0 remain 100% isolated!
    store.edit({ start: 3, end: 3, insertedText: 'PREFIX' })
    const view1 = store.compatReadOnlyView()
    expect(view0.childAt(view0.childCount - 1)!.range.start).not.toBe(view1.childAt(view1.childCount - 1)!.range.start)
    expect(checkRevisionIsolation([guard0])).toEqual([])
  })

  it('5. Combined Cost & Instrumentation Benchmark: vNext (on-demand attrText) vs Aporhelion on 547 KB (+ 10 MB parse)', () => {
    // ── A. vNext Combined Cost on 547 KB (Parse + Attr Query Sweep + Rich HTML Render + BBCode Export + Binary Save/Reopen) ──
    const tVParse = performance.now()
    const vStore = VNextDocumentStore.open(CORPUS_547K, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)
    const vParseMs = performance.now() - tVParse

    // Measure on-demand attrText extraction across EVERY node in 547 KB
    const tVAttrs = performance.now()
    let vAttrCount = 0
    walkPreorder(vStore.current.syntax, (n) => {
      if (n.attrText !== undefined) vAttrCount++
    }, vStore.current.source)
    const vAttrsMs = performance.now() - tVAttrs

    const tVRender = performance.now()
    const vHtml = vStore.renderHtml({ emitOccurrenceIds: false })
    const vRenderMs = performance.now() - tVRender

    const tVExport = performance.now()
    const vExported = vStore.exportBBCode()
    const vExportMs = performance.now() - tVExport
    expect(vExported).toBe(CORPUS_547K)

    const tVSave = performance.now()
    const vBin = vStore.saveBinary()
    const vSaveMs = performance.now() - tVSave

    const tVReopen = performance.now()
    const vReopened = VNextDocumentStore.reopen(vBin)
    const vReopenMs = performance.now() - tVReopen
    expect(vReopened.current.syntax.nodeCount).toBe(vStore.current.syntax.nodeCount)

    // ── B. Aporhelion Combined Cost on 547 KB (Parse + HTMLRenderer + BBCodeExporter) ──
    const tAParse = performance.now()
    const aModel = new BBCodeDocumentModel({ source: CORPUS_547K, dialect: 'miliastry', nativeSyntax: true, autoAnalyze: false })
    const aParseMs = performance.now() - tAParse

    const tARender = performance.now()
    const aHtml = new HTMLRenderer({ dialect: 'miliastry', idMode: 'none' }).render(aModel.root!, aModel.sourceReader)
    const aRenderMs = performance.now() - tARender

    const tAExport = performance.now()
    const aExported = new BBCodeExporter(undefined, 'miliastry').export(aModel.root!, { target: 'miliastry' })
    const aExportMs = performance.now() - tAExport

    // ── C. 10 MB Parse with on-demand attrText (compare against Phase 2's 1,196.6 ms with eager attrText!) ──
    const doc10m = CORPUS_547K.repeat(18)
    const t10m = performance.now()
    const rev10m = createDocumentRevision(doc10m, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)
    const v10mParseMs = performance.now() - t10m

    const breakdown547 = vStore.current.syntax.measureStorageBreakdown()
    const breakdown10m = rev10m.syntax.measureStorageBreakdown()
    expect(breakdown547.auxAttrEntries).toBe(0) // PROVEN: 0 eager attrText Map entries!
    expect(breakdown10m.auxAttrEntries).toBe(0)

    console.log('\n================ PHASE 3 COMBINED COST & INSTRUMENTATION REPORT ================')
    console.log('547 KB vNext (Tier 2 — on-demand attrText):', {
      parseMs: +vParseMs.toFixed(2),
      attrSweepAllNodesMs: +vAttrsMs.toFixed(2),
      attrsExtractedOnDemand: vAttrCount,
      renderRichHtmlMs: +vRenderMs.toFixed(2),
      renderHtmlLen: vHtml.length,
      exportBBCodeMs: +vExportMs.toFixed(2),
      combinedParseRenderExportMs: +(vParseMs + vRenderMs + vExportMs).toFixed(2),
      binarySaveMs: +vSaveMs.toFixed(2),
      binarySizeKB: +(vBin.byteLength / 1024).toFixed(1),
      binaryReopenMs: +vReopenMs.toFixed(2),
      storage: breakdown547,
    })
    console.log('547 KB Aporhelion (Tier 2/3 reference):', {
      parseMs: +aParseMs.toFixed(2),
      renderHtmlMs: +aRenderMs.toFixed(2),
      renderHtmlLen: aHtml.length,
      exportBBCodeMs: +aExportMs.toFixed(2),
      exportLen: aExported.length,
      combinedParseRenderExportMs: +(aParseMs + aRenderMs + aExportMs).toFixed(2),
    })
    console.log('10 MB vNext Parse (on-demand attrText vs Phase 2 eager 1196.64 ms):', {
      parse10MBMs: +v10mParseMs.toFixed(2),
      storage10MB: breakdown10m,
    })
    console.log('Renderer Coverage Manifest:', VNEXT_RENDERER_COVERAGE)
    console.log('================================================================================\n')
  }, 120_000)
})
