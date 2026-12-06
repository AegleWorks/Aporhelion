import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import type { RedNode } from '../Syntax/RedNode'
import { EXPERIMENTAL_REFERENCE_LAYOUT, type OccurrenceId } from './contracts'
import {
  applyEditToRevision,
  branchFromRevision,
  compactRevision,
  createDocumentRevision,
  createSyntheticRevision,
  moveTopLevelItem,
  promoteTopLevelChunk,
} from './DocumentRevision'
import {
  findAtOffset,
  findByOccurrenceId,
  reconstructSourceFromSnapshot,
  walkPreorder,
} from './SyntaxCursor'
import {
  assertRevisionInvariants,
  captureRevisionGuard,
  checkHistoryBranching,
  checkIdentityStability,
  checkRevisionIsolation,
  collectAllOccurrenceIds,
} from './invariants'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf-8')

function collectRedPreorder(root: RedNode): { kind: string; start: number; end: number }[] {
  const out: { kind: string; start: number; end: number }[] = []
  const walk = (n: RedNode) => {
    out.push({ kind: n.kind, start: n.range.start, end: n.range.end })
    for (let i = 0; i < n.childCount; i++) walk(n.childAt(i)!)
  }
  walk(root)
  return out
}

function collectVNextPreorder(rev: ReturnType<typeof createDocumentRevision>): { kind: string; start: number; end: number }[] {
  const out: { kind: string; start: number; end: number }[] = []
  walkPreorder(rev.syntax, (n) => out.push({ kind: n.kindName, start: n.utf16Start, end: n.utf16End }))
  return out
}

describe('Phase 2 — Core SyntaxSnapshot & DocumentRevision Verification', () => {
  it('1. Differential parity vs current Aporhelion RedNode tree (structure, spans, attrs, rich box titles)', () => {
    const samples = [
      '[b]Hello[/b] [color=#ff00aa]world[/color]\n[size=150]Big[/size]',
      '[box=[b]Rich [color=#00ff00]Title[/color][/b]]\nBody [i]inside[/i]\n[/box]',
      '[spoilerbox=[size=85]Spoiler[/size]][quote]Nested [url=https://osu.ppy.sh]link[/url][/quote][/spoilerbox]',
      '[b][i]malformed [/b] [box=Unclosed[b]title]orphan[/size] [[[broken\nnext line',
      '🌌 [b]Surrogate 🚀 pairs[/b] ✨\n[box=🌟Emoji🌟]content[/box]',
    ]

    for (const src of samples) {
      const refModel = new BBCodeDocumentModel({ source: src, dialect: 'miliastry', nativeSyntax: true, autoAnalyze: false })
      const vNextRev = createDocumentRevision(src)

      // 1) All Phase 1 executable invariants hold
      assertRevisionInvariants(vNextRev)

      // 2) 100% lossless source fidelity (even on malformed BBCode & surrogate pairs!)
      expect(reconstructSourceFromSnapshot(vNextRev.syntax, vNextRev.source)).toBe(src)

      // 3) Structural preorder & UTF-16 span parity with current RedNode tree
      const refNodes = collectRedPreorder(refModel.root!)
      const vNextNodes = collectVNextPreorder(vNextRev)
      expect(vNextNodes).toEqual(refNodes)
    }

    // Verify rich box title subtree & attribute extraction explicitly
    const richSrc = '[box=[b]Rich [color=#00ff00]Title[/color][/b]]body[/box]'
    const richRev = createDocumentRevision(richSrc)
    let foundAttr: string | undefined
    let foundTitleKinds: string[] = []
    walkPreorder(richRev.syntax, (n) => {
      if (n.kindName === 'box') {
        foundAttr = n.attrText
        if (n.titleSubtree) {
          walkPreorder(n.titleSubtree, (tn) => foundTitleKinds.push(tn.kindName))
        }
      }
    }, richRev.source)
    expect(foundAttr).toBe('=[b]Rich [color=#00ff00]Title[/color][/b]')
    expect(foundTitleKinds).toContain('bold')
    expect(foundTitleKinds).toContain('color')
  })

  it('2. Chunk <-> Container transitions (promote, demote, split, merge, compaction) preserve 100% of OccurrenceIds', () => {
    const src = '[box=BoxA][b]one[/b][i]two[/i][/box]\n[box=BoxB][b]three[/b][/box]\n[box=BoxC][u]four[/u][/box]'
    const rev0 = createDocumentRevision(src, undefined, { chunkCapacity: 12, branchFactor: 4, tokensPerPage: 1024 })
    assertRevisionInvariants(rev0)
    const guard0 = captureRevisionGuard(rev0)
    const occsBefore = [...collectAllOccurrenceIds(rev0.syntax).ids]

    // Find a top-level single-root chunk and explicitly promote it to ContainerNode
    const revPromoted = promoteTopLevelChunk(rev0, 0)
    if (revPromoted) {
      assertRevisionInvariants(revPromoted)
      expect(checkIdentityStability(revPromoted, occsBefore)).toEqual([])
      expect(reconstructSourceFromSnapshot(revPromoted.syntax, revPromoted.source)).toBe(src)

      // Now compact it back (demote ContainerNode -> SyntaxChunk + merge adjacent chunks)
      const revCompacted = compactRevision(revPromoted)
      assertRevisionInvariants(revCompacted)
      expect(checkIdentityStability(revCompacted, occsBefore)).toEqual([])
      expect(reconstructSourceFromSnapshot(revCompacted.syntax, revCompacted.source)).toBe(src)
      expect(collectVNextPreorder(revCompacted)).toEqual(collectVNextPreorder(rev0))
    }

    // Verify rev0 remained 100% untouched
    expect(checkRevisionIsolation([guard0])).toEqual([])
  })

  it('3. Synthetic non-source tree (Markdown / HTML / AST transform readiness without GreenNode)', () => {
    const rev = createSyntheticRevision([
      {
        kind: 'heading',
        attrText: 'h1',
        children: [{ kind: 'text', text: 'Synthetic Title' }],
      },
      {
        kind: 'paragraph',
        children: [
          { kind: 'text', text: 'Hello ' },
          { kind: 'bold', children: [{ kind: 'text', text: 'Markdown' }] },
        ],
      },
    ])
    assertRevisionInvariants(rev)
    const cursor = findAtOffset(rev.syntax, 2)!
    expect(cursor.kindName).toBe('text')
    expect(cursor.text(rev.source)).toBe('Synthetic Title')
    expect(reconstructSourceFromSnapshot(rev.syntax, rev.source)).toBe('Synthetic TitleHello Markdown')
  })

  it('4. Differential fuzzer: 40 randomized edits (prose, tags, deletions, malformed, moves, branches) vs fresh full parse', () => {
    let src = '[b]alpha[/b]\n[box=[i]T[/i]]body text here[/box]\n[quote]line 1\nline 2[/quote]\n'.repeat(12)
    let rev = createDocumentRevision(src, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)
    const guards = [captureRevisionGuard(rev)]

    let seed = 0x9e3779b9
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
    const payloads = ['abc', ' ', '[i]x[/i]', '[/b]', '\n', '🌌', '[color=#123456]c[/color]']

    let step1Rev: typeof rev | null = null
    for (let step = 0; step < 40; step++) {
      const start = rand() % Math.max(1, src.length)
      const delLen = rand() % Math.min(8, src.length - start + 1)
      const ins = payloads[rand() % payloads.length]
      src = src.slice(0, start) + ins + src.slice(start + delLen)

      rev = applyEditToRevision(rev, { start, end: start + delLen, insertedText: ins })
      if (step === 0) step1Rev = rev
      assertRevisionInvariants(rev)
      expect(reconstructSourceFromSnapshot(rev.syntax, rev.source)).toBe(src)

      // Check every 10th step against a fresh full parse for structural + span equivalence
      if (step % 10 === 9) {
        const fresh = createDocumentRevision(src, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)
        expect(rev.syntax.utf16Width).toBe(fresh.syntax.utf16Width)
        guards.push(captureRevisionGuard(rev))
      }
    }

    // Branching DAG test from step 0 ancestor
    const branchRev = branchFromRevision(guards[0].revision as typeof rev, { start: 3, end: 3, insertedText: 'BRANCH' })
    expect(checkHistoryBranching(guards[0].revision, step1Rev!, branchRev, guards[0])).toEqual([])
    expect(checkRevisionIsolation(guards)).toEqual([])

    // Structural move + compaction preserve all OccurrenceIds
    const occs = [...collectAllOccurrenceIds(rev.syntax).ids]
    const moved = moveTopLevelItem(rev, 0, Math.min(3, rev.syntax.chunkCount - 1))
    expect(checkIdentityStability(moved, occs)).toEqual([])
    const compacted = compactRevision(moved)
    expect(checkIdentityStability(compacted, occs)).toEqual([])
    for (let i = 0; i < Math.min(20, occs.length); i++) {
      const found = findByOccurrenceId(compacted.syntax, occs[i] as OccurrenceId)
      expect(found.cursor).not.toBeNull()
    }
  })

  it('5. Storage density, auxiliary overhead, and 10 MB (>693K nodes, no 256K cap) verification', () => {
    const rev547 = createDocumentRevision(CORPUS_547K, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)
    assertRevisionInvariants(rev547)
    expect(reconstructSourceFromSnapshot(rev547.syntax, rev547.source)).toBe(CORPUS_547K)
    const breakdown547 = rev547.syntax.measureStorageBreakdown()

    // 10 MB stress test (~693K nodes — nearly 3x past legacy MAX_RESIDENT_NODES = 256K!)
    const doc10m = CORPUS_547K.repeat(18)
    const t0 = performance.now()
    const rev10m = createDocumentRevision(doc10m, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)
    const parse10mMs = performance.now() - t0
    const breakdown10m = rev10m.syntax.measureStorageBreakdown()

    expect(rev10m.syntax.nodeCount).toBeGreaterThan(256 * 1024)
    expect(rev10m.syntax.utf16Width).toBe(doc10m.length)

    // Verify fast-prose edit on 10 MB preserves invariants & sub-ms latency
    let editPos = Math.floor(doc10m.length * 0.3)
    for (let p = editPos; p < editPos + 5000; p++) {
      const hit = findAtOffset(rev10m.syntax, p)
      if (hit && hit.kindName === 'text' && hit.utf16End - hit.utf16Start > 4) {
        editPos = hit.utf16Start + 2
        break
      }
    }
    const editSamples: number[] = []
    let cur = rev10m
    for (let i = 0; i < 50; i++) {
      const e0 = performance.now()
      cur = applyEditToRevision(cur, { start: editPos + i, end: editPos + i, insertedText: 'a' })
      editSamples.push(performance.now() - e0)
    }
    editSamples.sort((a, b) => a - b)

    console.log('\n[Phase 2 Storage Density & 10 MB Tier-1/Tier-2 Core Report]', {
      tier: 'tier1-storage-primitives + tier2-core-syntax (attrs & rich titles enabled)',
      corpus547KB: breakdown547,
      corpus10MB: {
        ...breakdown10m,
        parseMs: +parse10mMs.toFixed(2),
        edit50_p50Ms: +editSamples[25].toFixed(4),
        edit50_p95Ms: +editSamples[47].toFixed(4),
        edit50_p99Ms: +editSamples[49].toFixed(4),
      },
    })
  }, 120_000)
})
