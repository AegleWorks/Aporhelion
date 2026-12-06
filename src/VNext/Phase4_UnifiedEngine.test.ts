import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { OsuPreviewTree } from '../Osu/OsuPreviewTree'
import { OsuSemanticModel } from '../Semantic/osu/OsuSemanticModel'
import type { RedNode } from '../Syntax/RedNode'
import { EXPERIMENTAL_REFERENCE_LAYOUT, type DialectConfig, type OccurrenceId } from './contracts'
import { createDocumentRevision, profileParseBreakdown } from './DocumentRevision'
import { assertRevisionInvariants, captureRevisionGuard, checkRevisionIsolation } from './invariants'
import { findAtOffset, reconstructSourceFromSnapshot, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf-8')
const OSU_CONFIG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }

function collectRedSig(root: RedNode): string[] {
  const out: string[] = []
  const walk = (n: RedNode) => {
    out.push(`${n.kind}@${n.range.start}:${n.range.end}`)
    for (let i = 0; i < n.childCount; i++) walk(n.childAt(i)!)
  }
  walk(root)
  return out
}

function collectVNextSig(rev: ReturnType<typeof createDocumentRevision>): string[] {
  const out: string[] = []
  walkPreorder(rev.syntax, (n) => out.push(`${n.kindName}@${n.utf16Start}:${n.utf16End}`))
  return out
}

describe('Phase 4 — Unified Incremental Engine (quasar + osu!) & Semantic Overlays', () => {
  it('1. Exact structural & span parity vs Aporhelion (pairing: osu) across all osu! pairing rules', () => {
    const osuCases = [
      // Lazy non-nesting pairing
      '[b]outer [b]inner[/b] tail[/b]',
      // Global count-limited quote & list
      '[quote]a [quote]b[/quote] c',
      '[list][*]item 1\n[*]item 2[/list]',
      // Code & imagemap protection
      '[code][b]not bold[/b][/code]\n[imagemap]https://a.b/c.png\n[b]raw[/b][/imagemap]',
      // Non-dotall heading broken by newline vs intact
      '[heading]single line[/heading]\n[heading]broken\nline[/heading]',
      // Rich box title + body
      '[box=[size=85]Title]body[/size][/box]',
      // Malformed BBCode
      '[b][i]unclosed [/b] [notice]hi [centre]mid[/notice][/centre] orphan[/size]',
    ]

    for (const src of osuCases) {
      const refModel = new BBCodeDocumentModel({ source: src, dialect: 'osu', pairing: 'osu', autoAnalyze: false })
      const vNextRev = createDocumentRevision(src, OSU_CONFIG)

      assertRevisionInvariants(vNextRev)
      expect(reconstructSourceFromSnapshot(vNextRev.syntax, vNextRev.source)).toBe(src)
      expect(collectVNextSig(vNextRev)).toEqual(collectRedSig(refModel.root!))
    }
  })

  it('2. Pure DedicatedSemanticQueries: OsuTitleClaims (zero BUG 5 side-effect) & bare link body validation', () => {
    const src = '[box=[size=85]Title]body[/size][/box]\n[url]https://osu.ppy.sh[/url]\n[url]not a url[/url]'
    const store = VNextDocumentStore.open(src, OSU_CONFIG)

    // Find box OccurrenceId and url OccurrenceIds
    let boxOcc: OccurrenceId | null = null
    const urlOccs: OccurrenceId[] = []
    walkPreorder(store.current.syntax, (n) => {
      if (n.kindName === 'box') boxOcc = n.occurrenceId
      if (n.kindName === 'url') urlOccs.push(n.occurrenceId)
    })
    expect(boxOcc).not.toBeNull()

    // Pure query returns claimed node -> original tag spelling 'size' directly on first call!
    const claims = store.dedicatedQueries.computeBoxTitleClaims(store.current, boxOcc!)
    expect(claims.size).toBe(1)
    expect([...claims.values()]).toEqual(['size'])

    // Cross-check against reference OsuSemanticModel
    const refModel = new BBCodeDocumentModel({ source: src, dialect: 'osu', pairing: 'osu', autoAnalyze: false })
    const refSem = new OsuSemanticModel('osu')
    const refBox = refModel.root!.children.find(c => c.kind === 'box')!
    const refBodyNodes: RedNode[] = []
    const walkRef = (n: RedNode) => { refBodyNodes.push(n); for (const c of n.children) walkRef(c) }
    walkRef(refBox)
    const refClaimed = refBodyNodes.filter(n => refSem.isClaimedByBoxTitle(n))
    expect(refClaimed.length).toBe(claims.size)
    expect(refSem.claimedTagOf(refClaimed[0]!)).toBe([...claims.values()][0])

    // Pure bare URL validation
    expect(urlOccs.length).toBeGreaterThanOrEqual(1)
    expect(store.dedicatedQueries.validateBareLinkBody(store.current, urlOccs[0]!)).toBe(true)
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

  it('4. Differential fuzzer under pairing: osu (25 randomized edits vs fresh full parse & OsuPreviewTree)', () => {
    let src = '[b]alpha[/b]\n[box=[size=85]T]body[/size][/box]\n[quote]q1[/quote]\n[heading]h1[/heading]\n'.repeat(6)
    const store = VNextDocumentStore.open(src, OSU_CONFIG)
    const osuRef = new OsuPreviewTree({ dialect: 'osu' })
    osuRef.update(src)
    const guards = [captureRevisionGuard(store.current)]

    let seed = 0x517cc1b7
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
    const payloads = ['x', ' ', '[i]ok[/i]', '[/b]', '\n', '[quote]', '[/quote]', '[code]']

    for (let step = 0; step < 25; step++) {
      const start = rand() % Math.max(1, src.length)
      const delLen = rand() % Math.min(6, src.length - start + 1)
      const ins = payloads[rand() % payloads.length]
      src = src.slice(0, start) + ins + src.slice(start + delLen)

      const res = store.edit({ start, end: start + delLen, insertedText: ins })
      expect(res.ok).toBe(true)
      assertRevisionInvariants(store.current)
      expect(reconstructSourceFromSnapshot(store.current.syntax, store.current.source)).toBe(src)

      // Differential parity against fresh full parse on EVERY step!
      const fresh = createDocumentRevision(src, OSU_CONFIG)
      expect(collectVNextSig(store.current)).toEqual(collectVNextSig(fresh))

      if (step % 5 === 4) {
        // Cross-check against current OsuPreviewTree
        osuRef.update(src)
        expect(collectVNextSig(store.current)).toEqual(collectRedSig(osuRef.root!))
        guards.push(captureRevisionGuard(store.current))
      }
    }

    expect(checkRevisionIsolation(guards)).toEqual([])
  })

  it('5. Benchmarks & Instrumentation: full-document rate before vs after TokenIndex, read-amp telemetry, and parse phase profile', () => {
    // A. osu! 547 KB workload: 40 prose edits + 5 structural edits
    const tOpen = performance.now()
    const osuStore = VNextDocumentStore.open(CORPUS_547K, OSU_CONFIG, EXPERIMENTAL_REFERENCE_LAYOUT)
    const osuOpenMs = performance.now() - tOpen

    // Find safe text leaf inside 547 KB
    let editPos = Math.floor(CORPUS_547K.length * 0.3)
    for (let p = editPos; p < editPos + 5000; p++) {
      const hit = findAtOffset(osuStore.current.syntax, p)
      if (hit && hit.kindName === 'text' && hit.utf16End - hit.utf16Start > 4) {
        editPos = hit.utf16Start + 2
        break
      }
    }

    const osuProseMs: number[] = []
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now()
      osuStore.edit({ start: editPos + i, end: editPos + i, insertedText: 'a' })
      osuProseMs.push(performance.now() - t0)
    }
    osuProseMs.sort((a, b) => a - b)

    // Compare against OsuPreviewTree on the same 40 prose edits
    const osuRef = new OsuPreviewTree({ dialect: 'osu' })
    const tRefOpen = performance.now()
    osuRef.update(CORPUS_547K)
    const refOpenMs = performance.now() - tRefOpen
    let refSrc = CORPUS_547K
    const refProseMs: number[] = []
    for (let i = 0; i < 40; i++) {
      refSrc = refSrc.slice(0, editPos + i) + 'a' + refSrc.slice(editPos + i)
      const t0 = performance.now()
      osuRef.applyChange({ start: editPos + i, end: editPos + i, text: 'a' }, refSrc)
      refProseMs.push(performance.now() - t0)
    }
    refProseMs.sort((a, b) => a - b)

    // B. Profile breakdown of eager rich titles & collector on 547 KB
    const profile547 = profileParseBreakdown(CORPUS_547K)

    const tel = osuStore.telemetry()
    const totalEdits = tel.repairCounts.fastProse + tel.repairCounts.localChunk + tel.repairCounts.escalatedContainer + tel.repairCounts.fullDocument
    const fullDocRateAfter = totalEdits > 0 ? +((tel.repairCounts.fullDocument / totalEdits) * 100).toFixed(1) : 0

    console.log('\n================ PHASE 4 UNIFIED ENGINE REPORT (547 KB) ================')
    console.log('1. osu! pairing on 547 KB (40 prose edits):', {
      vNextOpenMs: +osuOpenMs.toFixed(2),
      vNextProseP50Ms: +osuProseMs[20].toFixed(4),
      vNextProseP95Ms: +osuProseMs[38].toFixed(4),
      aporhelionOsuPreviewOpenMs: +refOpenMs.toFixed(2),
      aporhelionOsuPreviewProseP50Ms: +refProseMs[20].toFixed(4),
      aporhelionOsuPreviewProseP95Ms: +refProseMs[38].toFixed(4),
      fullDocumentRate_BeforePhase4_osu: '100.0%',
      fullDocumentRate_AfterPhase4_osu: `${fullDocRateAfter}%`,
    })
    console.log('2. Semantic Read-Amplification & Repair Telemetry:', {
      repairCounts: tel.repairCounts,
      semanticRead: tel.semanticRead,
    })
    console.log('3. Parse Phase Profile Breakdown (547 KB, miliastry):', profile547)
    console.log('========================================================================\n')

    expect(tel.repairCounts.fastProse).toBe(40)
    expect(tel.repairCounts.fullDocument).toBe(0)
  }, 60_000)
})
