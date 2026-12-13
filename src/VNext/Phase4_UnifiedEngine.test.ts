import { describe, it, expect } from 'vitest'
import { type DialectConfig } from './contracts'
import { createDocumentRevision } from './DocumentRevision'
import { captureRevisionGuard, checkRevisionIsolation } from './invariants'
import { findAtOffset, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'

const OSU_CONFIG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }

function collectVNextSig(rev: ReturnType<typeof createDocumentRevision>): string[] {
  const out: string[] = []
  walkPreorder(rev.syntax, (n) => out.push(`${n.kindName}@${n.utf16Start}:${n.utf16End}`))
  return out
}

describe('Phase 4 — Unified Incremental Engine (quasar + osu!) & Semantic Overlays', () => {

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
