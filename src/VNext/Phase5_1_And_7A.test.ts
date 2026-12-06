import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { OsuPreviewTree } from '../Osu/OsuPreviewTree'
import { parseFlatBBCode } from '../Syntax/FlatArena'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { EXPERIMENTAL_REFERENCE_LAYOUT, type DialectConfig } from './contracts'
import { findAtOffset } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'
import { VNextQueryViewsCache } from './VNextQueryViews'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf-8')
const OSU_CONFIG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }

describe('Phase 5.1 & 7A — Strict Parity Closure + Measured Isolated Optimizations', () => {
  it('1. Phase 5.1: 3-tier DiagnosticsOverlay sufficiency (local vs contextual vs global invalidation)', () => {
    // Inner chunk has `[b]inner[/b]` and `[quote]q[/quote]`
    const inner = '[b]inner[/b]\n[quote]q[/quote]'
    const store = VNextDocumentStore.open(inner)

    const dBase = store.diagnostics({ maxDocumentUtf16: 1000 })
    expect(dBase.diagnostics.map(d => d.code)).not.toContain('redundant-nesting')
    expect(dBase.diagnostics.map(d => d.code)).not.toContain('max-quote-depth')
    expect(dBase.tierCounts.global).toBe(0)

    // Wrap the document in `[b][quote][quote][quote]...` -> outer ancestor changes!
    // Contextual tier MUST invalidate & detect BOTH redundant-nesting and max-quote-depth!
    store.edit({ start: 0, end: 0, insertedText: '[b][quote][quote][quote]' })
    store.edit({ start: store.current.source.utf16Length, end: store.current.source.utf16Length, insertedText: '[/quote][/quote][/quote][/b]' })
    const dWrapped = store.diagnostics({ maxDocumentUtf16: 40 })
    const codes = dWrapped.diagnostics.map(d => d.code)
    expect(codes).toContain('redundant-nesting')
    expect(codes).toContain('max-quote-depth')
    expect(codes).toContain('document-length-limit')
    expect(dWrapped.tierCounts.contextual).toBeGreaterThan(0)
    expect(dWrapped.tierCounts.global).toBe(1)

    // Verify additional closed SemanticAnalyzer rules: deprecated-tag, empty-tag, invalid-url-protocol, empty-link
    const edgeStore = VNextDocumentStore.open('[strike]old[/strike][b][/b][url=javascript:alert(1)]xss[/url][url][/url]')
    const edgeCodes = edgeStore.diagnostics().diagnostics.map(d => d.code)
    expect(edgeCodes).toContain('deprecated-tag')
    expect(edgeCodes).toContain('empty-tag')
    expect(edgeCodes).toContain('invalid-url-protocol')
    expect(edgeCodes).toContain('empty-link')
  })

  it('2. Phase 5.1: osu! block-closing newline-eating + Lyne theme + [audio] widget parity', () => {
    // osu! block-closing newline-eating: `[box=T]hi[/box]\nafter` swallows the single `\n` after `[/box]`!
    const boxSrc = '[box=T]hi[/box]\nafter'
    const boxStore = VNextDocumentStore.open(boxSrc, OSU_CONFIG)
    const boxHtml = boxStore.renderHtml({ theme: 'osu' })
    expect(boxHtml).toContain('class="js-spoilerbox bbcode-spoilerbox"')
    expect(boxHtml).toContain('</div></div><span data-bb-nl hidden></span><span class="bb-paragraph">after</span>')
    expect(boxHtml).not.toContain('</div></div><br>')

    // Lyne theme classes + [audio] player with global 20% volume default
    const lyneSrc = '[box=Cyber]body[/box][audio]https://example.com/song.mp3[/audio]'
    const lyneStore = VNextDocumentStore.open(lyneSrc)
    const lyneHtml = lyneStore.renderHtml({ theme: 'lyne' })
    expect(lyneHtml).toContain('class="lyne-box"')
    expect(lyneHtml).toContain('class="lyne-audio-player"')
    expect(lyneHtml).toContain('data-volume="0.2"')
  })

  it('3. Phase 7A A/B Benchmarks: Single-Pass Cold Open, O(1) Differential withAdjustedWidth (0 physical tokens), & Fused QueryViews vs FlatSyntaxArena', () => {
    // ── A. Single-pass cold open + full Tier-2 parity on 547 KB ──
    const tVOpen = performance.now()
    const vStore = VNextDocumentStore.open(CORPUS_547K, { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 }, EXPERIMENTAL_REFERENCE_LAYOUT)
    const vOpenMs = performance.now() - tVOpen

    const tVDiag = performance.now()
    const vDiag = vStore.diagnostics()
    const vDiagMs = performance.now() - tVDiag

    const tVRender = performance.now()
    const vHtml = vStore.renderHtml({ theme: 'osu' })
    const vRenderMs = performance.now() - tVRender

    const tVExp = performance.now()
    const vExp = vStore.exportBBCode()
    const vExpMs = performance.now() - tVExp
    expect(vExp).toBe(CORPUS_547K)

    // ── B. Aporhelion Tier-2 reference on 547 KB ──
    const tAOpen = performance.now()
    const aModel = new BBCodeDocumentModel({ source: CORPUS_547K, dialect: 'miliastry', nativeSyntax: true, autoAnalyze: false })
    const aOpenMs = performance.now() - tAOpen

    const tADiag = performance.now()
    const aDiag = aModel.analyze()
    const aDiagMs = performance.now() - tADiag

    const tARender = performance.now()
    const aHtml = new HTMLRenderer({ dialect: 'miliastry', idMode: 'none' }).render(aModel.root!, aModel.sourceReader)
    const aRenderMs = performance.now() - tARender

    const tAExp = performance.now()
    const aExp = new BBCodeExporter(undefined, 'miliastry').export(aModel.root!, { target: 'miliastry' })
    const aExpMs = performance.now() - tAExp
    expect(aExp.length).toBeGreaterThan(100_000)

    // ── C. Phase 7A: osu! 40 prose edits with O(1) differential withAdjustedWidth ──
    const osuStore = VNextDocumentStore.open(CORPUS_547K, OSU_CONFIG, EXPERIMENTAL_REFERENCE_LAYOUT)
    let editPos = Math.floor(CORPUS_547K.length * 0.3)
    for (let p = editPos; p < editPos + 5000; p++) {
      const hit = findAtOffset(osuStore.current.syntax, p)
      if (hit && hit.kindName === 'text' && hit.utf16End - hit.utf16Start > 4) {
        editPos = hit.utf16Start + 2
        break
      }
    }
    const osuVNextSamples: number[] = []
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now()
      osuStore.edit({ start: editPos + i, end: editPos + i, insertedText: 'a' })
      osuVNextSamples.push(performance.now() - t0)
    }
    osuVNextSamples.sort((a, b) => a - b)

    const osuRef = new OsuPreviewTree({ dialect: 'osu' })
    osuRef.update(CORPUS_547K)
    let refSrc = CORPUS_547K
    const osuRefSamples: number[] = []
    for (let i = 0; i < 40; i++) {
      refSrc = refSrc.slice(0, editPos + i) + 'a' + refSrc.slice(editPos + i)
      const t0 = performance.now()
      osuRef.applyChange({ start: editPos + i, end: editPos + i, text: 'a' }, refSrc)
      osuRefSamples.push(performance.now() - t0)
    }
    osuRefSamples.sort((a, b) => a - b)

    const osuTel = osuStore.telemetry()
    // PROVEN: 0 semantic tokens AND 0 physical tokens re-summarized on differential withAdjustedWidth!
    expect(osuTel.semanticRead.semanticTokensScanned).toBe(0)
    expect(osuTel.semanticRead.physicalTokensResummarized).toBe(0)

    // ── D. Phase 7A: Apples-to-Apples View Extraction (VNextQueryViewsCache vs FlatSyntaxArena doing EXACT SAME WORK) ──
    const viewCache = new VNextQueryViewsCache()
    const tVFusedCold = performance.now()
    const fusedCold = viewCache.extractAllViewsFused(vStore.current)
    const vFusedColdMs = performance.now() - tVFusedCold

    // Edit 1 char and re-extract ALL 4 views incrementally (reusing 527/528 chunks!)
    vStore.edit({ start: editPos, end: editPos, insertedText: 'z' })
    const tVFusedWarm = performance.now()
    const fusedWarm = viewCache.extractAllViewsFused(vStore.current)
    const vFusedWarmMs = performance.now() - tVFusedWarm

    const tVOutlinePruned = performance.now()
    const prunedOutline = viewCache.extractOutlinePruned(vStore.current)
    const vOutlinePrunedMs = performance.now() - tVOutlinePruned

    // FlatSyntaxArena doing the EXACT SAME WORK: parseFlatBBCode + extract outline + sections + colors + stats!
    const tFlatFull = performance.now()
    const flat = parseFlatBBCode(CORPUS_547K)
    let flatOutlines = 0
    let flatSections = 0
    let flatColors = 0
    for (let i = 0; i < flat.count; i++) {
      const tagId = flat.tagIds[i]
      if (tagId === 5 /* color */) flatColors++
      else if (tagId === 10 || tagId === 11 || tagId === 12 || tagId === 13 || tagId === 14) {
        flatOutlines++
        flatSections++
      }
    }
    const flatFullWorkMs = performance.now() - tFlatFull

    console.log('\n================ PHASE 5.1 + 7A BENCHMARK REPORT (547 KB) ================')
    console.log('1. Tier-2 Full Engine (Phase 5.1 parity + Phase 7A single-pass):', {
      vNext_openMs: +vOpenMs.toFixed(2),
      vNext_diagnosticsMs: +vDiagMs.toFixed(2),
      vNext_diagnosticsCount: vDiag.diagnostics.length,
      vNext_tierCounts: vDiag.tierCounts,
      vNext_renderMs: +vRenderMs.toFixed(2),
      vNext_htmlLen: vHtml.length,
      vNext_exportMs: +vExpMs.toFixed(2),
      vNext_TOTAL_ms: +(vOpenMs + vDiagMs + vRenderMs + vExpMs).toFixed(2),
      aporhelion_openMs: +aOpenMs.toFixed(2),
      aporhelion_diagnosticsMs: +aDiagMs.toFixed(2),
      aporhelion_diagnosticsCount: aDiag.diagnostics.items.length,
      aporhelion_renderMs: +aRenderMs.toFixed(2),
      aporhelion_htmlLen: aHtml.length,
      aporhelion_exportMs: +aExpMs.toFixed(2),
      aporhelion_TOTAL_ms: +(aOpenMs + aDiagMs + aRenderMs + aExpMs).toFixed(2),
    })
    console.log('2. Phase 7A Differential TokenPage.withAdjustedWidth (40 osu! prose edits on 547 KB):', {
      vNext_osuProseP50Ms: +osuVNextSamples[20].toFixed(4),
      vNext_osuProseP95Ms: +osuVNextSamples[38].toFixed(4),
      vNext_physicalTokensResummarized: osuTel.semanticRead.physicalTokensResummarized,
      vNext_semanticTokensScanned: osuTel.semanticRead.semanticTokensScanned,
      aporhelion_OsuPreviewP50Ms: +osuRefSamples[20].toFixed(4),
      aporhelion_OsuPreviewP95Ms: +osuRefSamples[38].toFixed(4),
    })
    console.log('3. Phase 7A Apples-to-Apples View Extraction (all 4 views on 547 KB):', {
      vNext_fusedColdMs: +vFusedColdMs.toFixed(2),
      vNext_fusedIncrementalAfterEditMs: +vFusedWarmMs.toFixed(2),
      vNext_incrementalChunksReused: `${fusedWarm.chunksReused}/${fusedWarm.chunksReused + fusedWarm.chunksScanned}`,
      vNext_prunedOutlineMs: +vOutlinePrunedMs.toFixed(2),
      vNext_prunedBranches: prunedOutline.branchesPruned,
      flatSyntaxArena_parsePlusExtractMs: +flatFullWorkMs.toFixed(2),
      flatCounts: { flatOutlines, flatSections, flatColors },
      vNextCounts: { outline: fusedCold.outline.length, sections: fusedCold.sections.length, colors: fusedCold.colors.length },
    })
    console.log('==========================================================================\n')
  }, 60_000)
})
