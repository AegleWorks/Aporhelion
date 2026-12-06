import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { parseFlatBBCode } from '../Syntax/FlatArena'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { EXPERIMENTAL_REFERENCE_LAYOUT, type DialectConfig } from './contracts'
import { createDocumentRevision } from './DocumentRevision'
import { assertRevisionInvariants, captureRevisionGuard, checkRevisionIsolation } from './invariants'
import { reconstructSourceFromSnapshot, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'
import { importHtmlToVNext, importMarkdownToVNext, importMilHibriToVNext } from './VNextImporters'
import { deserializeVNextRevision, serializeVNextRevision } from './VNextPersistence'
import {
  detectSectionsView,
  extractColorSpansView,
  extractDocumentStatsView,
  extractOutlineView,
} from './VNextQueryViews'
import { renderVNextDocumentHtml } from './VNextRenderer'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf-8')
const OSU_CONFIG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }

describe('Phase 5 — Full Parity Overlays, Importers, Plugins & Tier-2 Equivalent Benchmark', () => {
  it('1. Full renderer feature parity: OsuTitleClaims, EffectMath, Cards, Composition/Pane, Design Tokens, Plugins & Resolvers', () => {
    const src = [
      '[box=[size=85]Title]body[/size][/box]',
      '[color=$accent]themed[/color]',
      '[gradient=#ff0000:#0000ff]grad[/gradient]',
      '[profilecard]username=peppy|country=AU|rank=1|pp=9999[/profilecard]',
      '[beatmap]title=Freedom Dive|artist=xi|sr=7.2[/beatmap]',
      '[progress=75]Loading[/progress]',
      '[score]beatmap=Big Black|rank=SS|pp=500|acc=100%[/score]',
      '[composition=split][pane=left]L[/pane][pane=right]R[/pane][/composition]',
      '[img]https://example.com/a.png[/img]',
      '[profile=2]peppy[/profile]',
      'Ping @peppy at 01:23',
    ].join('\n')

    const store = VNextDocumentStore.open(src, { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 })
    store.pluginRegistry.register({
      tagName: 'notice',
      nodeKind: 'notice',
      render: (ctx) => `<aside class="plugin-notice">${ctx.childrenHtml}</aside>`,
    })

    const html = store.renderHtml({
      tokens: (name: string) => (name === 'accent' ? '#ff66aa' : undefined),
      mediaProxy: (u) => `https://proxy.miliastry.dev/?u=${encodeURIComponent(u)}`,
      entityLinkResolver: (kind, val) => ({ href: `https://osu.ppy.sh/${kind}s/${val}` }),
      mentionResolver: (name) => ({ href: `/u/${name}` }),
      timestampResolver: (ms) => ({ href: `osu://edit/${ms}` }),
    })

    expect(html).toContain('color:#ff66aa')
    expect(html).toContain('bbcode-effect--gradient')
    expect(html).toContain('peppy')
    expect(html).toContain('Freedom Dive')
    expect(html).toContain('bbcode-composition')
    expect(html).toContain('bbcode-pane')
    expect(html).toContain('https://proxy.miliastry.dev/')
    expect(html).toContain('https://osu.ppy.sh/profiles/2')
    expect(html).toContain('class="bbcode-mention"')
    expect(html).toContain('class="bbcode-timestamp"')

    // Verify OsuSemanticOverlay renders claimed closer with original tag spelling `[/size]` (ZERO BUG 5!)
    const osuStore = VNextDocumentStore.open('[box=[size=85]Title]body[/size][/box]', OSU_CONFIG)
    const osuHtml = osuStore.renderHtml()
    expect(osuHtml).toContain('[/size]')
    expect(osuHtml).not.toContain('[/font_size]')
  })

  it('2. DiagnosticsOverlay invalidates cleanly on dialect, plugin, and token changes WITHOUT text edits', () => {
    const src = '[font=Inter]hello[/font]\n[color=#$primary]bad[/color]\n[color=$primary]good[/color]\n[size=250]huge[/size]\n[box]no title[/box]'
    const store = VNextDocumentStore.open(src, { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 })
    const rev0Guard = captureRevisionGuard(store.current)

    const primaryTokens = (name: string) => (name === 'primary' ? '#ff66aa' : undefined)
    const emptyTokens = () => undefined

    // First run in miliastry (with valid $primary token)
    const d1 = store.diagnostics({ tokens: primaryTokens, tokenVersion: 1 })
    const codes1 = d1.diagnostics.map(d => d.code)
    expect(codes1).toContain('hash-before-token')
    expect(codes1).toContain('SIZE_EXCEEDS_DIALECT_CAP')
    expect(codes1).toContain('box-missing-equals')
    expect(codes1).not.toContain('UNSUPPORTED_TAG_IN_DIALECT')
    expect(codes1).not.toContain('unresolved-token')

    // Second run with same config -> cache hit (localChunksReused > 0, localChunksAnalyzed === 0)
    const d1Cached = store.diagnostics({ tokens: primaryTokens, tokenVersion: 1 })
    expect(d1Cached.localChunksReused).toBeGreaterThan(0)
    expect(d1Cached.localChunksAnalyzed).toBe(0)

    // Token config changes (primary removed, tokenVersion bumped) WITHOUT text edit -> invalidates & flags unresolved-token!
    const d2 = store.diagnostics({ tokens: emptyTokens, tokenVersion: 2 })
    expect(d2.localChunksAnalyzed).toBeGreaterThan(0)
    expect(d2.diagnostics.map(d => d.code)).toContain('unresolved-token')

    // Dialect switches to osu! WITHOUT text edit -> invalidates & flags UNSUPPORTED_TAG_IN_DIALECT for [font]!
    store.updateDialectConfig({ dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 })
    const d3 = store.diagnostics({ tokens: primaryTokens, tokenVersion: 1 })
    expect(d3.diagnostics.map(d => d.code)).toContain('UNSUPPORTED_TAG_IN_DIALECT')

    // Register plugin WITHOUT text edit -> pluginRegistry.version bumps and invalidates cache
    store.pluginRegistry.register({ tagName: 'custombadge', render: (c) => `<span>${c.childrenHtml}</span>` })
    const d4 = store.diagnostics({ tokens: primaryTokens, tokenVersion: 1 })
    expect(d4.localChunksAnalyzed).toBeGreaterThan(0)

    expect(checkRevisionIsolation([rev0Guard])).toEqual([])
  })

  it('3. Markdown, HTML, and MilHibri importers produce invariant-valid VNextDocumentRevisions + binary round-trip', () => {
    const md = '# Heading\n\nHello **bold** and *italic* with `code` and [link](https://osu.ppy.sh)\n\n- item 1\n- item 2\n\n> quoted\n\n```\nconst x = 1\n```'
    const mdRev = importMarkdownToVNext(md)
    assertRevisionInvariants(mdRev)
    const mdHtml = renderVNextDocumentHtml(mdRev.syntax, mdRev.source)
    expect(mdHtml).toContain('<h2>Heading</h2>')
    expect(mdHtml).toContain('<strong>bold</strong>')
    expect(mdHtml).toContain('<em>italic</em>')
    expect(mdHtml).toContain('<ul><li>item 1</li><li>item 2</li></ul>')
    expect(mdHtml).toContain('<blockquote>quoted</blockquote>')
    // Binary save/reopen works on synthetic imported revisions too!
    const mdReopened = deserializeVNextRevision(serializeVNextRevision(mdRev))
    expect(renderVNextDocumentHtml(mdReopened.syntax, mdReopened.source)).toBe(mdHtml)

    const htmlInput = '<h1>Title</h1><p>Hi <strong>world</strong> <span style="color:#ff00aa">pink</span> <a href="https://osu.ppy.sh">osu</a></p>'
    const htmlRev = importHtmlToVNext(htmlInput)
    assertRevisionInvariants(htmlRev)
    const renderedHtml = renderVNextDocumentHtml(htmlRev.syntax, htmlRev.source)
    expect(renderedHtml).toContain('<strong>world</strong>')
    expect(renderedHtml).toContain('color:#ff00aa')
    expect(renderedHtml).toContain('https://osu.ppy.sh')

    const hibriMd = '# Hybrid Title\n\nParagraph with **md**'
    const hibriBB = '[b]Pure BBCode[/b]\n[color=#00ff00]green[/color]'
    assertRevisionInvariants(importMilHibriToVNext(hibriMd))
    assertRevisionInvariants(importMilHibriToVNext(hibriBB))
  })

  it('4. Migrated FlatSyntaxArena query views on 547 KB (0 raw-string re-parsing vs FlatSyntaxArena)', () => {
    const store = VNextDocumentStore.open(CORPUS_547K, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)

    const tVQueries = performance.now()
    const outline = extractOutlineView(store.current)
    const sections = detectSectionsView(store.current)
    const colors = extractColorSpansView(store.current)
    const stats = extractDocumentStatsView(store.current)
    const vQueriesMs = performance.now() - tVQueries

    // Compare against FlatSyntaxArena re-parsing raw string from scratch
    const tFlat = performance.now()
    const flat = parseFlatBBCode(CORPUS_547K)
    const flatMs = performance.now() - tFlat

    expect(outline.length).toBeGreaterThan(0)
    expect(sections.length).toBeGreaterThan(0)
    expect(colors.length).toBeGreaterThan(1000)
    expect(stats.nodeCount).toBe(store.current.syntax.nodeCount)
    expect(flat.count).toBeGreaterThan(1000)

    console.log('\n[Phase 5 Migrated FlatSyntaxArena Consumers on 547 KB]', {
      vNext_all4QueriesOnCanonicalRevisionMs: +vQueriesMs.toFixed(2),
      outlineCount: outline.length,
      sectionCount: sections.length,
      colorSpanCount: colors.length,
      flatSyntaxArena_reparseOnlyMs: +flatMs.toFixed(2),
    })
  })

  it('5. Extended fuzzer (60 edits with retrospective osu! deps & malformed BBCode) + honest physical vs semantic token telemetry', () => {
    let src = '[b]seed[/b]\n[box=[size=85]T]body[/size][/box]\n[quote]q[/quote]\n[heading]h[/heading]\n'.repeat(5)
    const store = VNextDocumentStore.open(src, OSU_CONFIG)
    const guards = [captureRevisionGuard(store.current)]

    let seed = 0xabcdef01
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
    const payloads = ['a', 'bc', ' ', '\n', '[i]i[/i]', '[/b]', '[quote]', '[/quote]', '[code]', '[/code]']

    for (let step = 0; step < 60; step++) {
      const start = rand() % Math.max(1, src.length)
      const delLen = rand() % Math.min(5, src.length - start + 1)
      const ins = payloads[rand() % payloads.length]
      src = src.slice(0, start) + ins + src.slice(start + delLen)

      const res = store.edit({ start, end: start + delLen, insertedText: ins })
      expect(res.ok).toBe(true)
      assertRevisionInvariants(store.current)
      expect(reconstructSourceFromSnapshot(store.current.syntax, store.current.source)).toBe(src)

      if (step % 15 === 14) {
        const fresh = createDocumentRevision(src, OSU_CONFIG)
        const sigA: string[] = []
        const sigB: string[] = []
        walkPreorder(store.current.syntax, n => sigA.push(`${n.kindName}@${n.utf16Start}:${n.utf16End}`))
        walkPreorder(fresh.syntax, n => sigB.push(`${n.kindName}@${n.utf16Start}:${n.utf16End}`))
        expect(sigA).toEqual(sigB)
        guards.push(captureRevisionGuard(store.current))
      }
    }

    expect(checkRevisionIsolation(guards)).toEqual([])
    const tel = store.telemetry()
    // Verify honest separation: physicalTokensResummarized >= semanticTokensScanned
    expect(tel.semanticRead.physicalTokensResummarized).toBeGreaterThanOrEqual(tel.semanticRead.semanticTokensScanned)
    console.log('\n[Phase 5 Extended 60-Edit osu! Fuzzer Telemetry]', {
      repairCounts: tel.repairCounts,
      semanticRead: tel.semanticRead,
    })
  })

  it('6. True Tier-2 Equivalent Benchmark on 547 KB (Parse + Diagnostics + Full Rich Render + Export): vNext vs Aporhelion', () => {
    // vNext Tier-2 full engine
    const tV0 = performance.now()
    const vStore = VNextDocumentStore.open(CORPUS_547K, { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 }, EXPERIMENTAL_REFERENCE_LAYOUT)
    const vOpenMs = performance.now() - tV0

    const primaryTokens = (name: string) => (name === 'primary' ? '#ff66aa' : undefined)
    const tVDiag = performance.now()
    const vDiag = vStore.diagnostics({ tokens: primaryTokens, tokenVersion: 1 })
    const vDiagMs = performance.now() - tVDiag

    const tVRender = performance.now()
    const vHtml = vStore.renderHtml({ tokens: primaryTokens })
    const vRenderMs = performance.now() - tVRender

    const tVExp = performance.now()
    const vExp = vStore.exportBBCode()
    const vExpMs = performance.now() - tVExp

    // Aporhelion Tier-2 reference (parse + SemanticAnalyzer + HTMLRenderer + BBCodeExporter)
    const tA0 = performance.now()
    const aModel = new BBCodeDocumentModel({ source: CORPUS_547K, dialect: 'miliastry', nativeSyntax: true, autoAnalyze: false })
    const aOpenMs = performance.now() - tA0

    const tADiag = performance.now()
    const aDiag = aModel.analyze()
    const aDiagMs = performance.now() - tADiag

    const tARender = performance.now()
    const aHtml = new HTMLRenderer({ dialect: 'miliastry', idMode: 'none', tokens: primaryTokens }).render(aModel.root!, aModel.sourceReader)
    const aRenderMs = performance.now() - tARender

    const tAExp = performance.now()
    const aExp = new BBCodeExporter(undefined, 'miliastry').export(aModel.root!, { target: 'miliastry' })
    const aExpMs = performance.now() - tAExp

    expect(vExp).toBe(CORPUS_547K)
    expect(aExp.length).toBeGreaterThan(100_000)

    console.log('\n================ PHASE 5 TIER-2 EQUIVALENT BENCHMARK (547 KB) ================')
    console.log('Quasar vNext (Tier 2 — Parse + DiagnosticsOverlay + Full VNextRenderer + Export):', {
      openMs: +vOpenMs.toFixed(2),
      diagnosticsMs: +vDiagMs.toFixed(2),
      diagnosticsCount: vDiag.diagnostics.length,
      renderMs: +vRenderMs.toFixed(2),
      htmlLen: vHtml.length,
      exportMs: +vExpMs.toFixed(2),
      totalTier2Ms: +(vOpenMs + vDiagMs + vRenderMs + vExpMs).toFixed(2),
    })
    console.log('Aporhelion Current (Tier 2 — Parse + SemanticAnalyzer + HTMLRenderer + Export):', {
      openMs: +aOpenMs.toFixed(2),
      diagnosticsMs: +aDiagMs.toFixed(2),
      diagnosticsCount: aDiag.diagnostics.items.length,
      renderMs: +aRenderMs.toFixed(2),
      htmlLen: aHtml.length,
      exportMs: +aExpMs.toFixed(2),
      totalTier2Ms: +(aOpenMs + aDiagMs + aRenderMs + aExpMs).toFixed(2),
    })
    console.log('==============================================================================\n')
  }, 60_000)
})
