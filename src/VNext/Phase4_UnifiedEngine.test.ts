import { describe, it, expect } from 'vitest'
import { type DialectConfig } from './contracts'
import { createDocumentRevision } from './DocumentRevision'
import { captureRevisionGuard, checkRevisionIsolation } from './invariants'
import { findAtOffset, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'
import { scanVNextTokens } from './VNextLexer'
import { applyVNextOsuPairing } from './VNextParser'
import { VNextDedicatedQueries } from './SemanticOverlays'

const OSU_CONFIG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }

function collectVNextSig(rev: ReturnType<typeof createDocumentRevision>): string[] {
  const out: string[] = []
  walkPreorder(rev.syntax, (n) => out.push(`${n.kindName}@${n.utf16Start}:${n.utf16End}`))
  return out
}

describe('Phase 4 — Unified Incremental Engine (quasar + osu!) & Semantic Overlays', () => {
  it('finds a title closer after many chunks without claiming closers outside the box', () => {
    const body = '[i]hello[/i]\n'.repeat(500)
    const query = new VNextDedicatedQueries()
    for (const inBox of [false, true]) {
      const source = '[box=[b]Title]' + body + (inBox ? '[/b][/box]' : '[/box][/b]')
      const rev = createDocumentRevision(source, OSU_CONFIG)
      const box = findAtOffset(rev.syntax, 0)!
      const closer = findAtOffset(rev.syntax, source.indexOf('[/b]'))!
      expect(query.computeBoxTitleClaims(rev, box.occurrenceId)).toEqual(inBox
        ? new Map([[closer.occurrenceId, 'b']]) : new Map())
    }
  })
  it('adopts only the two lists nearest a cross-box list item', () => {
    const box = '[box=x][list][/box]'
    const count = 100
    const prefix = '[/list]'.repeat(count)
    const itemStart = prefix.length + box.length * count
    const finalListStart = itemStart - box.length + '[box=x]'.length
    const aux = applyVNextOsuPairing(scanVNextTokens(prefix + box.repeat(count) + '[*]x', { pairing: 'osu' }))
    expect(aux.listCarriers).toEqual(new Map([
      [finalListStart, { headStart: finalListStart - box.length, ordered: false }],
    ]))
    expect(aux.listHeadItems).toEqual(new Map([
      [itemStart, { headStart: finalListStart, ordered: false }],
    ]))
  })

  it('matches the first subsequent literal closer per tag and reports skipped closers in source order', () => {
    const source = '[/foo][foo][bar][/foo][/BAR][/foo]'
    const store = VNextDocumentStore.open(source)
    const { diagnostics } = store.diagnosticsOverlay.analyze(store.current)
    expect(diagnostics.map(d => [d.code, d.start, d.related?.[0]?.start])).toEqual([
      ['unknown-tag', 6, 16],
      ['unknown-tag', 11, 22],
      ['orphan-closing-tag', 0, undefined],
      ['orphan-closing-tag', 28, undefined],
    ])
  })

  it('3. Unified incremental driver under pairing: osu — local prose/tag stay local, retrospective edits escalate conservatively', () => {
    const src =
      '[quote]intro[/quote]\n' +
      '[b]paragraph-zero-content[/b]\n'.repeat(30) +
      '[heading]single line title[/heading]\n' +
      '[b]paragraph-tail-content[/b]\n'.repeat(30)

    const store = VNextDocumentStore.open(src, OSU_CONFIG)
    const guard0 = captureRevisionGuard(store.current)

    // (a) 10 safe prose edits under pairing: 'osu' -> MUST use fast-prose (0% full-document, 0 tokens scanned!)
    const prosePos = src.indexOf('paragraph-zero-content') + 5
    const occProse = findAtOffset(store.current.syntax, prosePos)!.occurrenceId
    for (let i = 0; i < 10; i++) {
      const r = store.edit({ start: prosePos + i, end: prosePos + i, insertedText: 'a' })
      expect(r.ok).toBe(true)
      expect(store.current.deltaFromParent?.repairScope).toBe('fast-prose')
      expect(store.current.tokenTelemetry?.semanticTokensScanned).toBe(0)
    }
    // Verify OccurrenceId survived all 10 osu! edits AND matches fresh full parse!
    expect(findAtOffset(store.current.syntax, prosePos)!.occurrenceId).toBe(occProse)
    expect(collectVNextSig(store.current)).toEqual(collectVNextSig(createDocumentRevision(store.exportBBCode(), OSU_CONFIG)))

    // (b) Retrospective osu! edit: insert newline inside [heading]...[/heading] -> MUST escalate cleanly!
    const cur1 = store.exportBBCode()
    const headPos = cur1.indexOf('single line') + 6
    const rHead = store.edit({ start: headPos, end: headPos, insertedText: '\n' })
    expect(rHead.ok).toBe(true)
    expect(store.current.deltaFromParent?.repairScope).toBe('full-document')
    expect(collectVNextSig(store.current)).toEqual(collectVNextSig(createDocumentRevision(store.exportBBCode(), OSU_CONFIG)))

    // (c) Retrospective osu! edit: add unmatched [/quote] -> MUST escalate cleanly!
    const cur2 = store.exportBBCode()
    const rQuote = store.edit({ start: cur2.length, end: cur2.length, insertedText: '\n[/quote]' })
    expect(rQuote.ok).toBe(true)
    expect(store.current.deltaFromParent?.repairScope).toBe('full-document')
    expect(collectVNextSig(store.current)).toEqual(collectVNextSig(createDocumentRevision(store.exportBBCode(), OSU_CONFIG)))

    expect(checkRevisionIsolation([guard0])).toEqual([])
  })
})
