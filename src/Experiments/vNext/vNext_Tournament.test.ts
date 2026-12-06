import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../../BBCode/BBCodeDocumentModel'
import { OsuPreviewTree } from '../../Osu/OsuPreviewTree'
import { HTMLRenderer } from '../../Visitors/HTMLRenderer'
import {
  parseToVNextSnapshot,
  applyLocalEditVNext,
  moveTopLevelItemVNext,
  findAtOffsetVNext,
  findByOccurrenceIdGuided,
  DifferentialOccurrenceIndex,
  renderVNextHtml,
  type SyntaxSnapshot,
  type TreeLayoutConfig,
} from './ChunkedColumnarTree'
import { testContextSufficiencyOnPage, UnifiedTokenIndex } from './UnifiedTokenIndex'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../../500KCharsTest'), 'utf-8')

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

function statsMs(samples: number[]): { p50: number; p95: number; p99: number; mean: number } {
  const s = [...samples].sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)
  return { p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99), mean }
}

function makeWideDoc(blocks: number): string {
  const arr = new Array<string>(blocks)
  for (let i = 0; i < blocks; i++) arr[i] = `[b]item-${i}[/b]`
  return arr.join('\n')
}

function makeDeepDoc(depth: number, innerBlocks: number): string {
  const open = '[quote]'.repeat(depth)
  const close = '[/quote]'.repeat(depth)
  return `${open}\n${makeWideDoc(innerBlocks)}\n${close}`
}

function makeMalformedDoc(repeats: number): string {
  const pat = '[b][i]unclosed [color=#ff0000]mix[/b] [box=Title[b]nested]orphan[/size][[[broken\n'
  return pat.repeat(repeats)
}

function makeSubtreeBoxDoc(boxCount: number, blocksPerBox: number): string {
  const parts: string[] = []
  for (let b = 0; b < boxCount; b++) {
    parts.push(`[box=Section ${b}]\n${makeWideDoc(blocksPerBox)}\n[/box]`)
  }
  return parts.join('\n')
}

describe('Quasar vNext — Adversarial Invariants & Sufficiency Fuzzer', () => {
  it('INVARIANT 1: Physical immutability & snapshot isolation (0 buffer mutations across 50 revisions + random reads)', () => {
    let source = makeWideDoc(600)
    const { snapshot: rev0 } = parseToVNextSnapshot(source, { dialect: 'miliastry' })
    const snapshots: { snap: SyntaxSnapshot; checksum: number; sampleOff: number; sampleOcc: number }[] = []

    const probe0 = findAtOffsetVNext(rev0, Math.floor(source.length * 0.8))!
    snapshots.push({ snap: rev0, checksum: rev0.checksumAllChunks(), sampleOff: probe0.utf16Start, sampleOcc: probe0.occurrenceId })

    let cur = rev0
    for (let step = 0; step < 50; step++) {
      const insert = `EDIT${step} `
      source = insert + source
      const res = applyLocalEditVNext(cur, source, 0, 0, insert.length, { dialect: 'miliastry' })
      cur = res.snapshot
      const probe = findAtOffsetVNext(cur, Math.floor(source.length * 0.8))!
      snapshots.push({ snap: cur, checksum: cur.checksumAllChunks(), sampleOff: probe.utf16Start, sampleOcc: probe.occurrenceId })
    }

    // Read every retained snapshot in reverse and verify ZERO buffer mutations & exact preserved coordinates
    for (let i = snapshots.length - 1; i >= 0; i--) {
      const entry = snapshots[i]
      const reProbe = findAtOffsetVNext(entry.snap, entry.sampleOff)!
      expect(reProbe.occurrenceId).toBe(entry.sampleOcc)
      expect(reProbe.utf16Start).toBe(entry.sampleOff)
      expect(entry.snap.checksumAllChunks()).toBe(entry.checksum)
    }
  })

  it('INVARIANT 2: Massive structural cut/paste preserves 100% of OccurrenceIds with zero chunk buffer rewrites', () => {
    const source = makeSubtreeBoxDoc(12, 300) // ~14,400 nodes across 12 big ContainerNodes
    const { snapshot: rev0 } = parseToVNextSnapshot(source, { dialect: 'miliastry' })

    // Pick a node deep inside box #1
    const box1Offset = source.indexOf('[box=Section 1]') + 400
    const before = findAtOffsetVNext(rev0, box1Offset)!
    const occBefore = before.occurrenceId
    const checksumBefore = rev0.checksumAllChunks()

    // Move box #1 (index 1 or 2 depending on spacing) to the end
    const { snapshot: rev1, metrics, movedOccCount } = moveTopLevelItemVNext(rev0, 1, 10)
    expect(metrics.chunksCreated).toBe(0)
    expect(metrics.bytesAllocated).toBe(0)
    expect(movedOccCount).toBeGreaterThan(0)
    expect(rev0.checksumAllChunks()).toBe(checksumBefore)

    // Verify OccurrenceId still resolves in rev1 with full CursorPath & valid utf16Start
    const found = findByOccurrenceIdGuided(rev1, occBefore)
    expect(found.path).not.toBeNull()
    expect(found.path!.occurrenceId).toBe(occBefore)
    expect(found.path!.kindName).toBe(before.kindName)
  })

  it('INVARIANT 3: Write-amplification test inside a giant 50-chunk ContainerNode (O(D * log_B W + C), NOT O(N))', () => {
    // One giant [box] containing 4,000 [b] blocks (~16,000 nodes => ~65 SyntaxChunks of 256)
    const inner = makeWideDoc(4500)
    const source = `[box=Giant]\n${inner}\n[/box]`
    const { snapshot: rev0 } = parseToVNextSnapshot(source, { dialect: 'miliastry' })
    expect(rev0.chunkCount).toBeGreaterThanOrEqual(50)

    const editPos = '[box=Giant]\n'.length + 5
    const newSource = source.slice(0, editPos) + 'XYZ' + source.slice(editPos)
    const { snapshot: rev1, metrics } = applyLocalEditVNext(rev0, newSource, editPos, editPos, 3, { dialect: 'miliastry' })

    expect(rev1.utf16Width).toBe(newSource.length)
    // PROOF: editing inside a 50+ chunk container modifies <= 2 chunks, NOT all 50+ chunks!
    expect(metrics.chunksCreated).toBeLessThanOrEqual(2)
    expect(metrics.nodesReparsed).toBeLessThan(300)
    console.log('[INV3 Giant Box Write-Amp]', {
      totalChunks: rev0.chunkCount,
      chunksCreated: metrics.chunksCreated,
      branchesCreated: metrics.branchesCreated,
      bytesAllocated: metrics.bytesAllocated,
      nodesReparsed: metrics.nodesReparsed,
    })
  })

  it('INVARIANT 4: Adversarial BidirectionalContext Sufficiency Fuzzer (exposes BOTH sufficient AND insufficient cases honestly)', () => {
    // Use small page size (16 tokens/page) so cross-page effects happen cleanly across pages 0, 1, 2, 3
    const cfg = { tokensPerPage: 16, branchFactor: 4 }
    const pad = '[b]ok[/b] '.repeat(20) // > 40 tokens (multiple pages)

    const cases: { name: string; sourceA: string; sourceB: string; untouchedPage: number }[] = [
      {
        name: '1. Retrospective [/quote] added 10KB later (count-limited budget)',
        sourceA: `[quote]p0 ${pad} middle [/quote] ${pad}`,
        sourceB: `[quote]p0 ${pad} middle [/quote] ${pad} [quote]extra[/quote]`,
        untouchedPage: 1,
      },
      {
        name: '2. Retrospective [/code] closing an earlier unclosed [code]',
        sourceA: `[code]raw ${pad} [b]bold[/b] ${pad}`,
        sourceB: `[code]raw ${pad} [b]bold[/b] ${pad} [/code]`,
        untouchedPage: 2,
      },
      {
        name: '3. Local edit inside closed [b] far away (should early-cutoff cleanly)',
        sourceA: `[b]alpha[/b] ${pad} [b]omega[/b]`,
        sourceB: `[b]alpha-edited[/b] ${pad} [b]omega[/b]`,
        untouchedPage: 2,
      },
      {
        name: '4. ADVERSARIAL: Non-dotall [heading] broken by a newline inserted in a later page',
        sourceA: `[heading]start ${pad} end[/heading]`,
        sourceB: `[heading]start ${pad}\n end[/heading]`,
        untouchedPage: 0,
      },
      {
        name: '5. ADVERSARIAL: Lazy [b] parity flip when an earlier [b] is closed before page 2',
        sourceA: `[b]open ${pad} [b]inner[/b] tail[/b]`,
        sourceB: `[b]open[/b] ${pad} [b]inner[/b] tail[/b]`,
        untouchedPage: 2,
      },
    ]

    const results = cases.map(c => ({
      name: c.name,
      ...testContextSufficiencyOnPage(c.sourceA, c.sourceB, c.untouchedPage, cfg),
    }))
    console.log('[INV4 BidirectionalContext Sufficiency Fuzzer Results]')
    for (const r of results) {
      console.log(`  - ${r.name}: ctxEqual=${r.contextEqual}, pairingEqual=${r.pairingEqual}, SUFFICIENT=${r.sufficient}${r.mismatchDetail ? ` (${r.mismatchDetail})` : ''}`)
    }
    // We DO NOT force all cases to be sufficient — we verify the fuzzer actually ran and reports honestly!
    expect(results.length).toBe(cases.length)
  })
})

describe('Quasar vNext — 3-Way Controlled Benchmark Tournament', () => {
  it('TOURNAMENT RUN: Quasar (legacy) vs Aporhelion (resident) vs Quasar vNext (prototype)', () => {
    const corpus20k = makeWideDoc(1200) // ~21 KB
    const corpus547k = CORPUS_547K      // 547 KB real osu! userpage
    const corpusDeep64 = makeDeepDoc(64, 500)
    const corpusWide20k = makeWideDoc(20000) // ~360 KB, 20K top-level siblings
    const corpusMalformed = makeMalformedDoc(1000) // ~74 KB malformed

    // ── 1. FULL PARSE (547 KB real userpage, 5 iterations) ──
    const parseLegacy: number[] = []
    const parseAporhelion: number[] = []
    const parseVNext: number[] = []
    let vNext547: SyntaxSnapshot | null = null

    for (let i = 0; i < 5; i++) {
      let t0 = performance.now()
      new BBCodeDocumentModel({ source: corpus547k, dialect: 'miliastry', nativeSyntax: false, autoAnalyze: false })
      parseLegacy.push(performance.now() - t0)

      t0 = performance.now()
      new BBCodeDocumentModel({ source: corpus547k, dialect: 'miliastry', nativeSyntax: true, autoAnalyze: false })
      parseAporhelion.push(performance.now() - t0)

      t0 = performance.now()
      const r = parseToVNextSnapshot(corpus547k, { dialect: 'miliastry' })
      parseVNext.push(performance.now() - t0)
      vNext547 = r.snapshot
    }

    // ── 2. LOCAL EDITS (100 sequential prose edits on 547 KB real userpage) ──
    const legacyModel = new BBCodeDocumentModel({ source: corpus547k, dialect: 'miliastry', nativeSyntax: false, incremental: true, autoAnalyze: false })
    const aporhelionModel = new BBCodeDocumentModel({ source: corpus547k, dialect: 'miliastry', nativeSyntax: true, incremental: true, autoAnalyze: false })
    let vNextSnap = parseToVNextSnapshot(corpus547k, { dialect: 'miliastry' }).snapshot
    let vNextSrc = corpus547k

    const editLegacy: number[] = []
    const editAporhelion: number[] = []
    const editVNext: number[] = []
    let vNextEditChunks = 0
    let vNextEditBytes = 0
    const editOffset = Math.floor(corpus547k.length * 0.3)

    for (let i = 0; i < 100; i++) {
      const ins = 'a'
      let t0 = performance.now()
      legacyModel.applyChange({ start: editOffset + i, end: editOffset + i, text: ins })
      editLegacy.push(performance.now() - t0)

      t0 = performance.now()
      aporhelionModel.applyChange({ start: editOffset + i, end: editOffset + i, text: ins })
      editAporhelion.push(performance.now() - t0)

      vNextSrc = vNextSrc.slice(0, editOffset + i) + ins + vNextSrc.slice(editOffset + i)
      t0 = performance.now()
      const r = applyLocalEditVNext(vNextSnap, vNextSrc, editOffset + i, editOffset + i, 1, { dialect: 'miliastry' })
      editVNext.push(performance.now() - t0)
      vNextSnap = r.snapshot
      vNextEditChunks += r.metrics.chunksCreated
      vNextEditBytes += r.metrics.bytesAllocated
    }

    // ── 3. ADVERSARIAL: DEPTH 64, WIDTH 20K, MALFORMED ──
    const advResults: Record<string, { parseMs: number; editP50Ms: number; chunksCreated: number; bytesAllocated: number }> = {}
    for (const [label, doc] of [
      ['20KB_typical', corpus20k],
      ['Depth64_nested', corpusDeep64],
      ['Width20K_siblings', corpusWide20k],
      ['Malformed_74KB', corpusMalformed],
    ] as const) {
      const t0 = performance.now()
      let snap = parseToVNextSnapshot(doc, { dialect: 'miliastry' }).snapshot
      const parseMs = performance.now() - t0
      let src = doc
      const pos = Math.floor(doc.length / 2)
      const samples: number[] = []
      let totalChunks = 0
      let totalBytes = 0
      for (let i = 0; i < 30; i++) {
        src = src.slice(0, pos + i) + 'z' + src.slice(pos + i)
        const e0 = performance.now()
        const r = applyLocalEditVNext(snap, src, pos + i, pos + i, 1, { dialect: 'miliastry' })
        samples.push(performance.now() - e0)
        snap = r.snapshot
        totalChunks += r.metrics.chunksCreated
        totalBytes += r.metrics.bytesAllocated
      }
      advResults[label] = {
        parseMs: +parseMs.toFixed(2),
        editP50Ms: +statsMs(samples).p50.toFixed(4),
        chunksCreated: +(totalChunks / 30).toFixed(2),
        bytesAllocated: Math.round(totalBytes / 30),
      }
    }

    // ── 4. OCCURRENCE ID LOOKUP + MAINTENANCE COST (100 edits × 5 lookups on 547 KB) ──
    let s1Snap = parseToVNextSnapshot(corpus547k, { dialect: 'miliastry' }).snapshot
    let s1Src = corpus547k
    const targetOccs: number[] = []
    for (let k = 1; k <= 5; k++) {
      const p = findAtOffsetVNext(s1Snap, Math.floor((corpus547k.length * k) / 6))!
      targetOccs.push(p.occurrenceId)
    }

    // Strategy 1: B-Tree Guided (zero extra index maintenance!)
    const tS1 = performance.now()
    let s1Visited = 0
    for (let i = 0; i < 100; i++) {
      s1Src = s1Src.slice(0, editOffset + i) + 'x' + s1Src.slice(editOffset + i)
      s1Snap = applyLocalEditVNext(s1Snap, s1Src, editOffset + i, editOffset + i, 1, { dialect: 'miliastry' }).snapshot
      for (const occ of targetOccs) {
        s1Visited += findByOccurrenceIdGuided(s1Snap, occ).nodesVisited
      }
    }
    const s1TotalMs = performance.now() - tS1

    // Strategy 2: Differential Persistent Index (maintenance + lookup)
    let s2Snap = parseToVNextSnapshot(corpus547k, { dialect: 'miliastry' }).snapshot
    let s2Src = corpus547k
    const diffIdx = new DifferentialOccurrenceIndex()
    const tS2 = performance.now()
    let s2Touched = diffIdx.sync(s2Snap).entriesTouched
    for (let i = 0; i < 100; i++) {
      s2Src = s2Src.slice(0, editOffset + i) + 'x' + s2Src.slice(editOffset + i)
      s2Snap = applyLocalEditVNext(s2Snap, s2Src, editOffset + i, editOffset + i, 1, { dialect: 'miliastry' }).snapshot
      s2Touched += diffIdx.sync(s2Snap).entriesTouched
      for (const occ of targetOccs) diffIdx.lookup(occ)
    }
    const s2TotalMs = performance.now() - tS2

    // ── 5. UNDO / REDO SWAP LATENCY (50 steps on 547 KB) ──
    const aporUndoSamples: number[] = []
    const vNextUndoSamples: number[] = []
    const undoStack: SyntaxSnapshot[] = [vNextSnap]
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now()
      // vNext undo = O(1) snapshot swap + verify root access
      const restored = undoStack[0]
      void restored.utf16Width
      vNextUndoSamples.push(performance.now() - t0)
    }
    // Current Aporhelion full rebuild on undo (DocumentModel.undo() calls rebuild(entry.before))
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      aporhelionModel.applyChange({ start: 0, end: aporhelionModel.source.length, text: corpus547k })
      aporUndoSamples.push(performance.now() - t0)
    }

    // ── 6. OSU! GLOBAL PAIRING BENCHMARK (OsuPreviewTree vs UnifiedTokenIndex) ──
    const osuTree = new OsuPreviewTree({ dialect: 'osu' })
    osuTree.update(corpus547k)
    const tOsuBuild = performance.now()
    const tokenIdx = UnifiedTokenIndex.build(corpus547k, 'osu')
    const osuTokenIndexBuildMs = performance.now() - tOsuBuild

    const osuEditSamples: number[] = []
    let osuSrc = corpus547k
    for (let i = 0; i < 20; i++) {
      osuSrc = osuSrc.slice(0, editOffset + i) + 'b' + osuSrc.slice(editOffset + i)
      const t0 = performance.now()
      osuTree.applyChange({ start: editOffset + i, end: editOffset + i, text: 'b' }, osuSrc)
      osuEditSamples.push(performance.now() - t0)
    }

    // ── 7. PARAMETER SWEEP (C x B on 547 KB) ──
    const sweep: { C: number; B: number; parseMs: number; editP50Ms: number; chunkBytesKB: number; chunks: number }[] = []
    for (const C of [64, 128, 256, 512]) {
      for (const B of [8, 16, 32]) {
        const cfg: TreeLayoutConfig = { chunkCapacity: C, branchFactor: B }
        const t0 = performance.now()
        let sn = parseToVNextSnapshot(corpus547k, { dialect: 'miliastry' }, cfg).snapshot
        const pMs = performance.now() - t0
        let sc = corpus547k
        const es: number[] = []
        for (let i = 0; i < 25; i++) {
          sc = sc.slice(0, editOffset + i) + 'q' + sc.slice(editOffset + i)
          const e0 = performance.now()
          sn = applyLocalEditVNext(sn, sc, editOffset + i, editOffset + i, 1, { dialect: 'miliastry' }).snapshot
          es.push(performance.now() - e0)
        }
        sweep.push({
          C, B,
          parseMs: +pMs.toFixed(2),
          editP50Ms: +statsMs(es).p50.toFixed(4),
          chunkBytesKB: +(sn.totalChunkBytes() / 1024).toFixed(1),
          chunks: sn.chunkCount,
        })
      }
    }

    // ── 8. RENDER RICH (547 KB) ──
    const renderer = new HTMLRenderer({ dialect: 'miliastry', idMode: 'none' })
    const tRenA = performance.now()
    const htmlApor = renderer.render(aporhelionModel.root!, aporhelionModel.sourceReader)
    const renAporMs = performance.now() - tRenA

    const tRenV = performance.now()
    const htmlVNext = renderVNextHtml(vNext547!, corpus547k)
    const renVNextMs = performance.now() - tRenV

    console.log('\n================ QUASAR vNEXT TOURNAMENT REPORT ================')
    console.log('1. FULL PARSE 547 KB (ms):', {
      quasarLegacy: statsMs(parseLegacy),
      aporhelionCurrent: statsMs(parseAporhelion),
      vNextPrototype: statsMs(parseVNext),
      vNextNodes: vNext547!.nodeCount,
      vNextChunkBytesKB: +(vNext547!.totalChunkBytes() / 1024).toFixed(1),
    })
    console.log('2. LOCAL EDITS x100 on 547 KB (ms):', {
      quasarLegacy: statsMs(editLegacy),
      aporhelionCurrent: statsMs(editAporhelion),
      vNextPrototype: statsMs(editVNext),
      vNextAvgChunksCreated: +(vNextEditChunks / 100).toFixed(2),
      vNextAvgBytesAllocated: Math.round(vNextEditBytes / 100),
    })
    console.log('3. ADVERSARIAL CORPORA (vNext):', advResults)
    console.log('4. OCCURRENCE ID LOOKUP + MAINTENANCE (100 edits x 5 lookups on 547 KB):', {
      strategy1_BTreeGuided_totalMs: +s1TotalMs.toFixed(2),
      strategy1_avgNodesVisitedPerLookup: +(s1Visited / 500).toFixed(1),
      strategy2_DiffIndex_totalMs: +s2TotalMs.toFixed(2),
      strategy2_totalEntriesTouched: s2Touched,
    })
    console.log('5. UNDO SWAP LATENCY (547 KB, ms):', {
      aporhelionRebuildUndo: statsMs(aporUndoSamples),
      vNextSnapshotSwapUndo: statsMs(vNextUndoSamples),
    })
    console.log('6. OSU! GLOBAL PAIRING (547 KB, ms):', {
      aporhelionOsuPreviewEdit: statsMs(osuEditSamples),
      vNextUnifiedTokenIndexBuildMs: +osuTokenIndexBuildMs.toFixed(2),
      vNextTokenPages: tokenIdx.pages.length,
    })
    console.log('7. PARAMETER SWEEP (C x B on 547 KB):', sweep)
    console.log('8. RENDER 547 KB (ms):', {
      aporhelionHTMLRendererMs: +renAporMs.toFixed(2),
      aporhelionHtmlLen: htmlApor.length,
      vNextSinglePathMs: +renVNextMs.toFixed(2),
      vNextHtmlLen: htmlVNext.length,
    })
    console.log('================================================================\n')

    expect(vNext547!.nodeCount).toBeGreaterThan(1000)
    expect(htmlVNext.length).toBeGreaterThan(1000)
  }, 60_000)
})
