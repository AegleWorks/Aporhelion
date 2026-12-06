import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../../BBCode/BBCodeDocumentModel'
import { EditedText } from '../../Source/EditedText'
import { scanBBCode } from '../../Lexer/BBCodeLexer'
import {
  parseToVNextSnapshot,
  applyLocalEditVNext,
  moveTopLevelItemVNext,
  findAtOffsetVNext,
  findByOccurrenceIdGuided,
  DifferentialOccurrenceIndex,
  renderVNextHtml,
  type TreeLayoutConfig,
} from './ChunkedColumnarTree'
import {
  UnifiedTokenIndex,
  summarizeTokens,
  combineTokenMonoids,
  monoidsEqual,
  EMPTY_TOKEN_MONOID,
  testContextSufficiencyOnPage,
} from './UnifiedTokenIndex'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../../500KCharsTest'), 'utf-8')

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
}

function statsMs(samples: number[]): { p50: number; p95: number; p99: number; mean: number } {
  const s = [...samples].sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)
  return {
    p50: +percentile(s, 50).toFixed(4),
    p95: +percentile(s, 95).toFixed(4),
    p99: +percentile(s, 99).toFixed(4),
    mean: +mean.toFixed(4),
  }
}

function makeWideDoc(blocks: number): string {
  const arr = new Array<string>(blocks)
  for (let i = 0; i < blocks; i++) arr[i] = `[b]paragraph-item-${i}-prose[/b]`
  return arr.join('\n')
}

function makeSubtreeBoxDoc(boxCount: number, blocksPerBox: number): string {
  const parts: string[] = []
  for (let b = 0; b < boxCount; b++) {
    parts.push(`[box=Section ${b}]\n${makeWideDoc(blocksPerBox)}\n[/box]`)
  }
  return parts.join('\n')
}

describe('Round 2 — 1. In-Chunk Text Fast-Path Correctness & Immutability', () => {
  it('Fast-path produces bit-identical logical tree to full parse, preserves 100% OccurrenceIds & checksums, and falls back on syntax chars', () => {
    const cfg: TreeLayoutConfig = { chunkCapacity: 128, branchFactor: 16 }
    let src = makeWideDoc(600)
    const { snapshot: rev0 } = parseToVNextSnapshot(src, { dialect: 'miliastry' }, cfg)
    const rev0Checksum = rev0.checksumAllChunks()

    // Pick an offset strictly inside a text leaf `[b]paragraph-item-50-prose[/b]`
    const needle = 'paragraph-item-50-prose'
    const editPos = src.indexOf(needle) + 10
    const beforeProbe = findAtOffsetVNext(rev0, editPos)!
    const occBefore = beforeProbe.occurrenceId

    // 1) Safe prose edit -> MUST hit fast-path
    const nextSrc1 = src.slice(0, editPos) + 'HELLO' + src.slice(editPos)
    const r1 = applyLocalEditVNext(rev0, nextSrc1, editPos, editPos, 5, { dialect: 'miliastry' })
    expect(r1.metrics.fastPathUsed).toBe(true)
    expect(r1.metrics.nodesReparsed).toBe(0)
    expect(r1.metrics.chunksCreated).toBe(1)

    // Immutability proof: rev0 buffers 100% untouched
    expect(rev0.checksumAllChunks()).toBe(rev0Checksum)

    // OccurrenceId preserved on edited leaf!
    const afterProbe = findAtOffsetVNext(r1.snapshot, editPos)!
    expect(afterProbe.occurrenceId).toBe(occBefore)

    // Logical equivalence vs fresh full parse
    const fresh1 = parseToVNextSnapshot(nextSrc1, { dialect: 'miliastry' }, cfg).snapshot
    expect(r1.snapshot.utf16Width).toBe(fresh1.utf16Width)
    expect(r1.snapshot.nodeCount).toBe(fresh1.nodeCount)
    expect(renderVNextHtml(r1.snapshot, nextSrc1)).toBe(renderVNextHtml(fresh1, nextSrc1))

    // 2) Syntax char edit (`[i]`) -> MUST fall back cleanly to normal chunk re-parse
    const nextSrc2 = nextSrc1.slice(0, editPos) + '[i]' + nextSrc1.slice(editPos)
    const r2 = applyLocalEditVNext(r1.snapshot, nextSrc2, editPos, editPos, 3, { dialect: 'miliastry' })
    expect(r2.metrics.fastPathUsed).toBe(false)
    expect(r2.metrics.nodesReparsed).toBeGreaterThan(0)
    const fresh2 = parseToVNextSnapshot(nextSrc2, { dialect: 'miliastry' }, cfg).snapshot
    expect(r2.snapshot.utf16Width).toBe(fresh2.utf16Width)
    expect(r2.snapshot.nodeCount).toBe(fresh2.nodeCount)
    expect(renderVNextHtml(r2.snapshot, nextSrc2)).toBe(renderVNextHtml(fresh2, nextSrc2))
  })
})

describe('Round 2 — 2. Algebraic Monoid Properties & Bidirectional Sufficiency', () => {
  it('Monoid associativity (A ⊕ B) ⊕ C === A ⊕ (B ⊕ C) & identity across 100 randomized 3-way splits', () => {
    const alphabet = [
      '[b]', '[/b]', '[i]', '[/i]', '[heading]', '[/heading]', '[url]', '[/url]',
      '[quote]', '[/quote]', '[list]', '[/list]', '[code]', '[/code]', '[imagemap]', '[/imagemap]',
      '[box=T]', '[/box]', '\n', 'text ', '[c]', '[/c]', '[audio]', '[/audio]',
    ]
    let seed = 0x12345678
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }

    for (let trial = 0; trial < 100; trial++) {
      const len = 15 + (rand() % 40)
      let doc = ''
      for (let i = 0; i < len; i++) doc += alphabet[rand() % alphabet.length]
      const toks = scanBBCode(doc, { pairing: 'osu' })
      if (toks.length < 3) continue
      const p1 = 1 + (rand() % (toks.length - 2))
      const p2 = p1 + 1 + (rand() % (toks.length - p1 - 1))

      const mA = summarizeTokens(toks.slice(0, p1))
      const mB = summarizeTokens(toks.slice(p1, p2))
      const mC = summarizeTokens(toks.slice(p2))
      const mFull = summarizeTokens(toks)

      // Identity
      expect(monoidsEqual(combineTokenMonoids(EMPTY_TOKEN_MONOID, mA), mA)).toBe(true)
      expect(monoidsEqual(combineTokenMonoids(mA, EMPTY_TOKEN_MONOID), mA)).toBe(true)

      // Associativity & equivalence to unsplit summary
      const left = combineTokenMonoids(combineTokenMonoids(mA, mB), mC)
      const right = combineTokenMonoids(mA, combineTokenMonoids(mB, mC))
      expect(monoidsEqual(left, right)).toBe(true)
      expect(monoidsEqual(left, mFull)).toBe(true)
    }
  })

  it('Page-boundary independence: root summary & boundaryContextForTokenSpan identical across tokensPerPage ∈ {4, 7, 16, 64, 1024}', () => {
    const doc =
      '[heading]h1[/heading]\n[b]open [quote]q1\n[code]raw[/code] [i]italic[/b] [/quote]\n' +
      '[list][*]a[*]b[/list]\n[heading]broken\nline[/heading]\n[imagemap]x[/imagemap]'
    const pageSizes = [4, 7, 16, 64, 1024]
    const indices = pageSizes.map(tokensPerPage => UnifiedTokenIndex.build(doc, 'osu', { tokensPerPage, branchFactor: 4 }))
    const refRoot = indices[0].root.summary
    const refSpan = indices[0].boundaryContextForTokenSpan(5, 19)

    for (let i = 1; i < indices.length; i++) {
      expect(monoidsEqual(indices[i].root.summary, refRoot)).toBe(true)
      const sp = indices[i].boundaryContextForTokenSpan(5, 19)
      expect(monoidsEqual(sp.prefix, refSpan.prefix)).toBe(true)
      expect(monoidsEqual(sp.suffix, refSpan.suffix)).toBe(true)
    }
  })

  it('Expanded BidirectionalContext Sufficiency Fuzzer (all 5 previous cases + 2 new nasty osu! edge cases)', () => {
    const cfg = { tokensPerPage: 16, branchFactor: 4 }
    const pad = '[b]ok[/b] '.repeat(20)

    const cases: { name: string; sourceA: string; sourceB: string; untouchedPage: number }[] = [
      {
        name: '1. Retrospective [/quote] added 10KB later (count-limited)',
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
        name: '3. Local edit inside closed [b] far away (early-cutoff)',
        sourceA: `[b]alpha[/b] ${pad} [b]omega[/b]`,
        sourceB: `[b]alpha-edited[/b] ${pad} [b]omega[/b]`,
        untouchedPage: 2,
      },
      {
        name: '4. PREVIOUSLY FAILED: Non-dotall [heading] broken by newline in later page',
        sourceA: `[heading]start ${pad} end[/heading]`,
        sourceB: `[heading]start ${pad}\n end[/heading]`,
        untouchedPage: 0,
      },
      {
        name: '5. PREVIOUSLY FAILED: Lazy [b] parity flip when earlier [b] is closed',
        sourceA: `[b]open ${pad} [b]inner[/b] tail[/b]`,
        sourceB: `[b]open[/b] ${pad} [b]inner[/b] tail[/b]`,
        untouchedPage: 2,
      },
      {
        name: '6. NEW ADVERSARIAL: [imagemap] protection opened before and closed after page 2',
        sourceA: `[imagemap] ${pad} [b]inside[/b] ${pad}`,
        sourceB: `[imagemap] ${pad} [b]inside[/b] ${pad} [/imagemap]`,
        untouchedPage: 2,
      },
      {
        name: '7. NEW ADVERSARIAL: Bare [url] body invalidated by adding a space in a later page',
        sourceA: `[url]https://example.com/${'a'.repeat(40)} ${pad}[/url]`,
        sourceB: `[url]https://example.com/${'a'.repeat(40)} ${pad} invalid[/url]`,
        untouchedPage: 0,
      },
    ]

    const results = cases.map(c => ({
      name: c.name,
      ...testContextSufficiencyOnPage(c.sourceA, c.sourceB, c.untouchedPage, cfg),
    }))
    console.log('\n[Round 2 BidirectionalContext Sufficiency Fuzzer]')
    for (const r of results) {
      console.log(`  - ${r.name}: ctxEqual=${r.contextEqual}, pairingEqual=${r.pairingEqual}, SUFFICIENT=${r.sufficient}${r.mismatchDetail ? ` (${r.mismatchDetail})` : ''}`)
    }
    // Verify the 2 previously failed cases (4 and 5) are NOW fixed!
    expect(results[3].sufficient).toBe(true)
    expect(results[4].sufficient).toBe(true)
    // Early cutoff still works on Case 3
    expect(results[2].contextEqual).toBe(true)
    expect(results[2].sufficient).toBe(true)
  })
})

describe('Round 2 — 3. Chunk-Partition Equivalence & Adversarial Overlapped OccurrenceIds', () => {
  it('Chunk-partition equivalence: identical logical output across C ∈ {32, 64, 128, 256, 512} × B ∈ {4, 8, 16, 32}', () => {
    const sample = CORPUS_547K.slice(0, 60_000)
    const ref = parseToVNextSnapshot(sample, { dialect: 'miliastry' }, { chunkCapacity: 128, branchFactor: 16 }).snapshot
    const refHtml = renderVNextHtml(ref, sample)

    for (const C of [32, 64, 128, 256, 512]) {
      for (const B of [4, 8, 16, 32]) {
        const snap = parseToVNextSnapshot(sample, { dialect: 'miliastry' }, { chunkCapacity: C, branchFactor: B }).snapshot
        expect(snap.utf16Width).toBe(ref.utf16Width)
        expect(snap.nodeCount).toBe(ref.nodeCount)
        expect(snap.root.blockCount).toBe(ref.root.blockCount)
        expect(snap.root.landmarkCount).toBe(ref.root.landmarkCount)
        expect(snap.root.flagsMask).toBe(ref.root.flagsMask)
        expect(renderVNextHtml(snap, sample)).toBe(refHtml)
      }
    }
  })

  it('Adversarial heavily overlapped OccurrenceId ranges (50 shuffle moves) — Strategy 1 vs Strategy 2', () => {
    // 60 boxes x 80 blocks = ~19,200 nodes across 60+ top-level items
    const source = makeSubtreeBoxDoc(60, 80)
    const cfg: TreeLayoutConfig = { chunkCapacity: 128, branchFactor: 16 }
    let snap = parseToVNextSnapshot(source, { dialect: 'miliastry' }, cfg).snapshot

    // Sample 20 OccurrenceIds spread across the document
    const probeOccs: number[] = []
    for (let k = 1; k <= 20; k++) {
      const p = findAtOffsetVNext(snap, Math.floor((source.length * k) / 21))!
      probeOccs.push(p.occurrenceId)
    }

    // Perform 50 adversarial shuffle/reverse moves to destroy monotonic [occMin, occMax] ranges!
    const totalTopItems = snap.root.body.children.length > 1 ? 60 : 10
    const tMoves = performance.now()
    for (let m = 0; m < 50; m++) {
      const from = (m * 7) % totalTopItems
      const to = (totalTopItems - 1 - ((m * 13) % totalTopItems))
      if (from !== to) {
        snap = moveTopLevelItemVNext(snap, from, to).snapshot
      }
    }
    const movesMs = performance.now() - tMoves

    // Confirm ranges are now heavily overlapped (`occDisjoint === false`)
    expect(snap.root.occDisjoint).toBe(false)

    // Measure Strategy 1 (B-Tree Guided under heavy overlap)
    const tS1 = performance.now()
    let s1Visited = 0
    for (let r = 0; r < 10; r++) {
      for (const occ of probeOccs) {
        const res = findByOccurrenceIdGuided(snap, occ)
        expect(res.path).not.toBeNull()
        s1Visited += res.nodesVisited
      }
    }
    const s1Ms = performance.now() - tS1

    // Measure Strategy 2 (Differential Index sync + 200 lookups)
    const diffIdx = new DifferentialOccurrenceIndex()
    const tS2 = performance.now()
    const { entriesTouched } = diffIdx.sync(snap)
    for (let r = 0; r < 10; r++) {
      for (const occ of probeOccs) {
        expect(diffIdx.lookup(occ)).toBeDefined()
      }
    }
    const s2Ms = performance.now() - tS2

    console.log('\n[Round 2 Adversarial Overlapped OccurrenceId Ranges (50 shuffles, occDisjoint=false)]', {
      nodeCount: snap.nodeCount,
      moves50Ms: +movesMs.toFixed(2),
      strategy1_BTreeGuided_200lookupsMs: +s1Ms.toFixed(3),
      strategy1_avgNodesVisited: +(s1Visited / 200).toFixed(1),
      strategy2_DiffIndex_syncPlus200lookupsMs: +s2Ms.toFixed(3),
      strategy2_entriesTouched: entriesTouched,
    })
  })
})

describe('Round 2 — 4. Scalability Suite: 20 KB vs 547 KB vs 10 MB (Primitive vs Production-Equivalent)', () => {
  it('SCALABILITY RUN (C=128, B=16): 20 KB, 547 KB, and 10 MB', () => {
    const cfg: TreeLayoutConfig = { chunkCapacity: 128, branchFactor: 16 }
    const doc20k = makeWideDoc(700) // ~20 KB
    const doc547k = CORPUS_547K     // 547 KB real userpage
    // 10 MB corpus (~18x 547 KB = ~10.0 MB)
    const doc10m = CORPUS_547K.repeat(18)

    const report: Record<string, unknown> = {}

    for (const [label, doc, runProd] of [
      ['20KB', doc20k, true],
      ['547KB', doc547k, true],
      ['10MB', doc10m, false], // run Aporhelion on 20KB & 547KB, plus 1-shot on 10MB below
    ] as const) {
      // A. Primitive vNext Parse
      const tP = performance.now()
      const parsed = parseToVNextSnapshot(doc, { dialect: 'miliastry' }, cfg)
      const vNextParseMs = performance.now() - tP

      // Find a guaranteed safe interior text leaf near 30% of the document
      let snap = parsed.snapshot
      let src: import('../../Source/EditedText').SourceReader = EditedText.from(doc)
      let editPos = Math.floor(doc.length * 0.3)
      // Step forward to find an actual 'text' leaf interior position
      for (let probe = editPos; probe < Math.min(doc.length - 10, editPos + 5000); probe++) {
        const hit = findAtOffsetVNext(snap, probe)
        if (hit && hit.kindName === 'text' && hit.utf16End - hit.utf16Start > 4) {
          editPos = hit.utf16Start + 2
          break
        }
      }

      // B. Primitive vNext Fast-Path Edits (100 edits) over EditedText (zero ConsString flatten!)
      const fastSamples: number[] = []
      let fastHits = 0
      let totalBytes = 0
      for (let i = 0; i < 100; i++) {
        const t0 = performance.now()
        src = EditedText.replace(src, editPos + i, editPos + i, 'a')
        const r = applyLocalEditVNext(snap, src, editPos + i, editPos + i, 1, { dialect: 'miliastry' })
        fastSamples.push(performance.now() - t0)
        snap = r.snapshot
        if (r.metrics.fastPathUsed) fastHits++
        totalBytes += r.metrics.bytesAllocated
      }

      // C. Production-Equivalent Baseline (Aporhelion nativeSyntax: true)
      let aporParseMs: number | null = null
      let aporEditStats: ReturnType<typeof statsMs> | null = null
      if (runProd) {
        const tA = performance.now()
        const model = new BBCodeDocumentModel({ source: doc, dialect: 'miliastry', nativeSyntax: true, incremental: true, autoAnalyze: false })
        aporParseMs = +(performance.now() - tA).toFixed(2)
        const aSamples: number[] = []
        for (let i = 0; i < 100; i++) {
          const t0 = performance.now()
          model.applyChange({ start: editPos + i, end: editPos + i, text: 'a' })
          aSamples.push(performance.now() - t0)
        }
        aporEditStats = statsMs(aSamples)
      }

      report[label] = {
        sizeKB: +(doc.length / 1024).toFixed(1),
        vNextNodes: parsed.snapshot.nodeCount,
        vNextChunks: parsed.snapshot.chunkCount,
        vNextChunkRAM_KB: +(parsed.snapshot.totalChunkBytes() / 1024).toFixed(1),
        primitive_vNextParseMs: +vNextParseMs.toFixed(2),
        primitive_vNextFastEditMs: statsMs(fastSamples),
        primitive_vNextFastHitRate: `${fastHits}/100`,
        primitive_vNextAvgBytesPerEdit: Math.round(totalBytes / 100),
        prodEquiv_aporhelionParseMs: aporParseMs,
        prodEquiv_aporhelionEditMs: aporEditStats,
      }
    }

    console.log('\n================ ROUND 2 SCALABILITY REPORT (C=128, B=16) ================')
    console.log(JSON.stringify(report, null, 2))
    console.log('==========================================================================\n')
    expect(Object.keys(report)).toEqual(['20KB', '547KB', '10MB'])
  }, 120_000)
})
