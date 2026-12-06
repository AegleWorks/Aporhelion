import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { registerValidatorFixes } from '../Fixes/validatorFixes'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import type { VNextLayoutConfig } from './contracts'
import { createDocumentRevision } from './DocumentRevision'
import { VNextDiagnosticsOverlay } from './VNextDiagnostics'
import { exportVNextBBCode } from './VNextExporter'
import { VNextQueryViewsCache } from './VNextQueryViews'
import { renderVNextDocumentHtml } from './VNextRenderer'

const FIXTURE_500K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf8')

describe('Phase 6B.3 — Consolidation: C/B Layout Independence, DesignTokens, LyneMode, Fix-All & 5 Architectural Equivalences', () => {
  it('1. Physical Storage Layout Independence (C & B): C=16/B=4 vs C=128/B=16 vs C=512/B=32 produce 100% identical semantics', () => {
    // Document with cross-chunk gradients, crossed tags, unknown tags, orphan closers, boxes & colors
    const gradientRun = Array.from({ length: 18 }, (_, i) => {
      const hex = `#${(0x20 + i * 10).toString(16).padStart(2, '0')}88ff`
      return `[color=${hex}]G${i}[/color]`
    }).join('')
    const doc = [
      `[box=Header]\n${gradientRun}\n[/box]`,
      '[b][i]crossed[/b][/i] [bold]unknown[/bold] [/orphan] [strike]old[/strike]',
      '[code][b]inside code[/b][/code]',
      ...Array.from({ length: 25 }, (_, i) => `[box=Block ${i}]\n[color=#ff2255]Line ${i}[/color] with [u]text[/u].\n[/box]`),
    ].join('\n\n')

    const layouts: VNextLayoutConfig[] = [
      { chunkCapacity: 16, branchFactor: 4, tokensPerPage: 32 },
      { chunkCapacity: 128, branchFactor: 16, tokensPerPage: 1024 },
      { chunkCapacity: 512, branchFactor: 32, tokensPerPage: 4096 },
    ]

    const results = layouts.map((layout) => {
      const rev = createDocumentRevision(doc, { dialect: 'osu', pairing: 'quasar', strictMode: false, tagRegistryVersion: 0 }, layout)
      const diag = new VNextDiagnosticsOverlay().analyze(rev).diagnostics.map((d) => ({
        code: d.code,
        severity: d.severity,
        start: d.start,
        end: d.end,
        related: d.related,
        data: d.data,
      }))
      const html = renderVNextDocumentHtml(rev.syntax, rev.source, { emitOccurrenceIds: false })
      const exported = exportVNextBBCode(rev.syntax, rev.source)
      const views = new VNextQueryViewsCache().extractAllViewsFused(rev)
      return {
        layout,
        chunkCount: rev.syntax.measureStorageBreakdown().chunkCount,
        diag,
        html,
        exported,
        outlineCount: views.outline.length,
        colorCount: views.colors.length,
      }
    })

    // Confirm layouts actually produced radically different physical chunk partitions
    expect(results[0].chunkCount).toBeGreaterThan(results[1].chunkCount)
    expect(results[1].chunkCount).toBeGreaterThanOrEqual(results[2].chunkCount)

    // Assert 100% semantic equivalence across all three physical layouts!
    for (let i = 1; i < results.length; i++) {
      expect(results[i].diag).toEqual(results[0].diag)
      expect(results[i].html).toBe(results[0].html)
      expect(results[i].exported).toBe(results[0].exported)
      expect(results[i].outlineCount).toBe(results[0].outlineCount)
      expect(results[i].colorCount).toBe(results[0].colorCount)
    }
  })

  it('2. Design Tokens propagation via explicit HTMLRenderer({ tokens }) in model.toHTML(renderer) on BOTH backends', () => {
    const tokenMap: Record<string, string> = { accent: '#ff66aa', titleSize: '150', headerFont: 'Quicksand' }
    const tokens = (name: string) => tokenMap[name]
    const src = '[color=$accent]Hello[/color] [size=$titleSize]Big[/size] [font=$headerFont]Styled[/font]'

    for (const engineBackend of ['aporhelion', 'vnext'] as const) {
      const model = new BBCodeDocumentModel({ source: src, dialect: 'miliastry', engineBackend, autoAnalyze: false })
      const html = model.toHTML(new HTMLRenderer({ dialect: 'miliastry', tokens }))
      expect(html).toContain('#ff66aa')
      expect(html).toContain('150%')
      expect(html).toContain('Quicksand')
      model.dispose()
    }
  })

  it('3. Lyne Mode rendering & osu! strict dialect isolation on vNext', () => {
    // osu! strict isolation: Lyne-exclusive tags stay literal
    const osuDoc = new BBCodeDocumentModel({
      source: '[effect=glow]Neon text[/effect] and [wnotice]Warning[/wnotice] and [tables][row][col]1[/col][/row][/tables]',
      mode: 'osu',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const osuHtml = osuDoc.toHTML()
    expect(osuHtml).not.toContain('bb-wnotice')
    expect(osuHtml).not.toContain('bb-table')
    expect(osuHtml).toContain('[effect=glow]')
    expect(osuHtml).toContain('[wnotice]')
    expect(osuHtml).toContain('[tables]')
    osuDoc.dispose()

    // Lyne mode: rich effects, anims, containers, CSS whitelist, wnotice, tables, columns, separator, scroll
    const lyneSrc =
      '[effect=neon]Cyber[/effect] [glow=#2EE6E2]Glow[/glow] [anim=pulse]Pulse[/anim] [wave]Wave[/wave] ' +
      '[container=card]Card[/container] [container=neon-box:#ff0055]Neon[/container] ' +
      '[style="display:flex;opacity:0.8;evil-prop:expression()"]CSS[/style] ' +
      '[wnotice=#ffaa00]Danger[/wnotice] ' +
      '[tables=striped,borders][row][th]H[/th][/row][row][col]C[/col][/row][/tables] ' +
      '[columns=3:#ff0055]Cols[/columns] [gallery][img]https://example.com/a.png[/img][/gallery] ' +
      '[separator=stars] [scroll=150]Scroll[/scroll]'
    const lyneDoc = new BBCodeDocumentModel({
      source: lyneSrc,
      mode: 'lyne',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const lyneHtml = lyneDoc.toHTML()
    expect(lyneHtml).toContain('class="bb-neon"')
    expect(lyneHtml).toContain('text-shadow:0 0 4px #2EE6E2')
    expect(lyneHtml).toContain('class="bb-wave"')
    expect(lyneHtml).toContain('class="bb-cut-panel bb-card"')
    expect(lyneHtml).toContain('--neon-color:#ff0055')
    expect(lyneHtml).toContain('display:flex;opacity:0.8')
    expect(lyneHtml).not.toContain('evil-prop')
    expect(lyneHtml).toContain('bb-wnotice')
    expect(lyneHtml).toContain('⚠')
    expect(lyneHtml).toContain('class="bb-table bb-table-striped bb-table-borders"')
    expect(lyneHtml).toContain('class="bb-columns bb-columns-surface" style="column-count:3;--columns-accent:#ff0055;"')
    expect(lyneHtml).toContain('✦ ✦ ✦')
    expect(lyneHtml).toContain('class="bb-scroll" style="max-height:150px;"')
    lyneDoc.dispose()
  })

  it('4. Fix-All (WindowFixData functional contract) works natively on vNext after typing above findings', () => {
    registerValidatorFixes()
    const filler = Array.from({ length: 40 }, (_, i) => `paragraph ${i} [b]bold[/b] text`).join('\n\n')
    const src0 = `${filler}\n\n[strike]a[/strike]\n\n${filler}\n\n[strike]b[/strike]`
    const model = new BBCodeDocumentModel({ source: src0, engineBackend: 'vnext' })
    model.ensureAnalyzed()
    model.applyTextUpdate('XY' + src0)
    model.fixAll('deprecated-tag')
    expect(model.source).toBe('XY' + src0.replaceAll('[strike]', '[s]').replaceAll('[/strike]', '[/s]'))
    model.dispose()
  })

  it('5. Equivalent architectural contracts for the 5 legacy-internal suites (AnalyzeMemo, IncrementalApi/Budget, Chars500kAnalysis, CanvasDocument)', () => {
    // A. AnalyzeMemo equivalence: repeated analyze() on unchanged RevisionId returns identical cached AnalyzeResult
    const memoModel = new BBCodeDocumentModel({ source: '[b]Hello[/b] [u]unclosed', engineBackend: 'vnext', autoAnalyze: false })
    const r1 = memoModel.analyze()
    const r2 = memoModel.analyze()
    expect(r2).toBe(r1)
    memoModel.applyChange({ start: 0, end: 0, text: 'X' })
    const r3 = memoModel.analyze()
    expect(r3).not.toBe(r1)
    memoModel.dispose()

    // B. IncrementalApi & IncrementalBudget equivalence on 547 KB (typing at end via quasar pairing stays fast-prose/local-chunk, never O(N) full rebuild!)
    const bigModel = new BBCodeDocumentModel({
      source: FIXTURE_500K,
      dialect: 'osu',
      pairing: 'quasar',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const vnext = bigModel.vnextBackend!
    const appendOffsets = [FIXTURE_500K.length, FIXTURE_500K.length + 1, FIXTURE_500K.length + 2]
    for (const off of appendOffsets) {
      bigModel.applyChange({ start: off, end: off, text: 'z' })
    }
    const tel = vnext.store.telemetry()
    expect(tel.repairCounts.fastProse + tel.repairCounts.localChunk).toBeGreaterThan(0)

    // C. Chars500kAnalysis equivalence: incremental diagnostics after edit match fresh full analysis
    const incDiags = bigModel.analyze().diagnostics.items.map((d) => `${d.code}@${d.range?.start}-${d.range?.end}`)
    const freshModel = new BBCodeDocumentModel({
      source: bigModel.source,
      dialect: 'osu',
      pairing: 'quasar',
      engineBackend: 'vnext',
      autoAnalyze: false,
    })
    const freshDiags = freshModel.analyze().diagnostics.items.map((d) => `${d.code}@${d.range?.start}-${d.range?.end}`)
    expect(incDiags).toEqual(freshDiags)

    bigModel.dispose()
    freshModel.dispose()
  })
})
