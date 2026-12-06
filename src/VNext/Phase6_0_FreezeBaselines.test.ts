import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import { EXPERIMENTAL_REFERENCE_LAYOUT, type DialectConfig } from './contracts'
import { findAtOffset } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'
import { exportVNextBBCodeDetailed } from './VNextExporter'
import { importHtmlToVNext, importMarkdownToVNext } from './VNextImporters'
import { PersistenceCorruptionError, VNextDifferentialChunkStore } from './VNextPersistence'
import { renderVNextDocumentHtml } from './VNextRenderer'

const CORPUS_547K = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf-8')
const OSU_CONFIG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }

describe('Phase 6.0 — Frozen Reference Baselines, Security, Differential Persistence & Diagnostics Diff', () => {
  it('1. Exact Diagnostic Diff (by code, UTF-16 range overlap, severity, duplicates) on 547 KB: vNext vs SemanticAnalyzer', () => {
    const vStore = VNextDocumentStore.open(CORPUS_547K, { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 }, EXPERIMENTAL_REFERENCE_LAYOUT)
    const vDiags = vStore.diagnostics().diagnostics

    const aModel = new BBCodeDocumentModel({ source: CORPUS_547K, dialect: 'miliastry', nativeSyntax: true, autoAnalyze: false })
    const aDiags = aModel.analyze().diagnostics.items

    const byCode = new Map<string, { vnext: number; aporhelion: number }>()
    for (const d of vDiags) {
      const e = byCode.get(d.code) ?? { vnext: 0, aporhelion: 0 }
      e.vnext++
      byCode.set(d.code, e)
    }
    for (const d of aDiags) {
      const e = byCode.get(d.code) ?? { vnext: 0, aporhelion: 0 }
      e.aporhelion++
      byCode.set(d.code, e)
    }

    // Check duplicate (code, start, end) entries in vNext
    const vKeys = new Set<string>()
    let vDupes = 0
    for (const d of vDiags) {
      const k = `${d.code}@${d.start}:${d.end}`
      if (vKeys.has(k)) vDupes++
      else vKeys.add(k)
    }

    // Count exact (code, start, end) matches between vNext and Aporhelion
    let exactRangeMatches = 0
    for (const d of aDiags) {
      if (d.range && vKeys.has(`${d.code}@${d.range.start}:${d.range.end}`)) exactRangeMatches++
    }

    console.log('\n[Phase 6.0 Exact Diagnostic Diff on 547 KB]', {
      vNextTotal: vDiags.length,
      aporhelionTotal: aDiags.length,
      vNextDuplicates: vDupes,
      exactCodeAndUtf16RangeMatches: exactRangeMatches,
      byCode: Object.fromEntries([...byCode.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
    })

    expect(vDupes).toBe(0)
  })

  it('2. Security Suite: XSS / injection neutralization across Renderer, Importers, Plugins, and Resolvers', () => {
    const xssPayload = [
      '[url=javascript:alert(1)]click[/url]',
      '[url=data:text/html,<script>alert(1)</script>]data[/url]',
      '[img]javascript:alert(1)[/img]',
      '[audio]javascript:alert(1)[/audio]',
      '[color=red;background:url(javascript:alert(1))]c[/color]',
      '[size=100;expression(alert(1))]s[/size]',
      '[box=<script>alert(1)</script>]<img src=x onerror=alert(1)>[/box]',
      'Ping @evil at 01:23',
    ].join('\n')

    const store = VNextDocumentStore.open(xssPayload)
    const html = store.renderHtml({
      mentionResolver: () => ({ href: 'https://osu.ppy.sh/u/" onclick="alert(1)' }),
      timestampResolver: () => ({ href: 'osu://edit/" onfocus="alert(1)' }),
    })

    expect(html).not.toMatch(/href=["']javascript:/i)
    expect(html).not.toMatch(/src=["']javascript:/i)
    expect(html).not.toMatch(/href=["']data:/i)
    expect(html).not.toContain('<script>')
    expect(html).not.toMatch(/<img[^>]+onerror/i)
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('expression(alert')
    // Quotes inside resolver URLs MUST be HTML-escaped (`&quot;`)
    expect(html).toContain('&quot; onclick=&quot;')

    // Markdown importer XSS check
    const mdRev = importMarkdownToVNext('[click](javascript:alert(1)) and <script>x</script>')
    const mdHtml = renderVNextDocumentHtml(mdRev.syntax, mdRev.source)
    expect(mdHtml).not.toMatch(/href=["']javascript:/i)
    expect(mdHtml).not.toContain('<script>')

    // HTML importer XSS check
    const htmlRev = importHtmlToVNext('<p>ok</p><img src="javascript:alert(1)" onerror="alert(1)">')
    const hHtml = renderVNextDocumentHtml(htmlRev.syntax, htmlRev.source)
    expect(hHtml).not.toMatch(/src=["']javascript:/i)
    expect(hHtml).not.toContain('onerror=')
  })

  it('3. Differential Chunk Persistence (IndexedDB model): bytes written after 1 edit, atomicity, and corruption recovery on 547 KB', () => {
    const diffStore = new VNextDifferentialChunkStore()
    const docStore = VNextDocumentStore.open(CORPUS_547K, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)

    // Initial full differential save
    const tSave0 = performance.now()
    const save0 = diffStore.saveDifferential('userpage-547k', docStore.current)
    const save0Ms = performance.now() - tSave0

    // Small 1-char prose edit on 547 KB
    let editPos = Math.floor(CORPUS_547K.length * 0.3)
    for (let p = editPos; p < editPos + 5000; p++) {
      const hit = findAtOffset(docStore.current.syntax, p)
      if (hit && hit.kindName === 'text' && hit.utf16End - hit.utf16Start > 4) {
        editPos = hit.utf16Start + 2
        break
      }
    }
    docStore.edit({ start: editPos, end: editPos, insertedText: 'X' })

    // Differential save after 1-char edit -> MUST reuse 527/528 chunks!
    const tSave1 = performance.now()
    const save1 = diffStore.saveDifferential('userpage-547k', docStore.current)
    const save1Ms = performance.now() - tSave1

    expect(save1.chunksWritten).toBe(1)
    expect(save1.chunksReused).toBe(save0.chunksWritten - 1)
    expect(save1.totalBytesWritten).toBeLessThan(save0.totalBytesWritten * 0.1)

    // Atomic abort check: simulated write error leaves previous manifest intact!
    const prevManifest = diffStore.manifests.get('userpage-547k')!
    docStore.edit({ start: editPos + 1, end: editPos + 1, insertedText: 'Y' })
    expect(() => diffStore.saveDifferential('userpage-547k', docStore.current, { simulateWriteError: true })).toThrow()
    expect(diffStore.manifests.get('userpage-547k')).toBe(prevManifest)

    // Reopen rev1 from differential store using durable UTF-16 source text
    docStore.undo()
    const durableText = docStore.exportBBCode()
    const tLoad = performance.now()
    const reopened = diffStore.loadDifferential('userpage-547k', durableText)
    const loadMs = performance.now() - tLoad
    expect(reopened.syntax.nodeCount).toBe(docStore.current.syntax.nodeCount)

    // Tamper 1 bit in a stored chunk record -> fail-closed PersistenceCorruptionError!
    const anyChunkId = [...diffStore.chunks.keys()][0]!
    const corrupted = diffStore.chunks.get(anyChunkId)!.slice()
    corrupted[corrupted.length - 1] ^= 0x01
    diffStore.chunks.set(anyChunkId, corrupted)
    expect(() => diffStore.loadDifferential('userpage-547k', durableText)).toThrow(PersistenceCorruptionError)

    console.log('\n[Phase 6.0 Differential Chunk Persistence on 547 KB]', {
      initialSaveMs: +save0Ms.toFixed(2),
      initialChunksWritten: save0.chunksWritten,
      initialTotalKB: +(save0.totalBytesWritten / 1024).toFixed(1),
      after1EditSaveMs: +save1Ms.toFixed(2),
      after1EditChunksWritten: save1.chunksWritten,
      after1EditChunksReused: save1.chunksReused,
      after1EditChunkBytes: save1.chunkBytesWritten,
      after1EditManifestBytes: save1.manifestBytesWritten,
      after1EditTotalKB: +(save1.totalBytesWritten / 1024).toFixed(2),
      reopenDifferentialMs: +loadMs.toFixed(2),
    })
  })

  it('4. Exporter Benchmark (547 KB): separates O(1) decision cost vs EditedText materialization vs Aporhelion', () => {
    const vStore = VNextDocumentStore.open(CORPUS_547K, undefined, EXPERIMENTAL_REFERENCE_LAYOUT)
    const aModel = new BBCodeDocumentModel({ source: CORPUS_547K, dialect: 'miliastry', nativeSyntax: true, autoAnalyze: false })

    // Pass-through export on unedited 547 KB
    const vRes = exportVNextBBCodeDetailed(vStore.current.syntax, vStore.current.source, true)
    expect(vRes.passedThrough).toBe(true)
    expect(vRes.text).toBe(CORPUS_547K)

    // Pass-through export AFTER 1 edit (forces EditedText materialization)
    vStore.edit({ start: 10, end: 10, insertedText: 'Z' })
    const vAfterEdit = exportVNextBBCodeDetailed(vStore.current.syntax, vStore.current.source, true)
    expect(vAfterEdit.passedThrough).toBe(true)
    expect(vAfterEdit.text.length).toBe(CORPUS_547K.length + 1)

    const tA = performance.now()
    const aText = new BBCodeExporter(undefined, 'miliastry').export(aModel.root!, { target: 'miliastry', source: CORPUS_547K })
    const aMs = performance.now() - tA
    expect(aText.length).toBeGreaterThan(500_000)

    console.log('\n[Phase 6.0 Exporter Breakdown on 547 KB]', {
      vNext_initial_decisionMs: +vRes.decisionMs.toFixed(4),
      vNext_initial_materializeMs: +vRes.materializeMs.toFixed(4),
      vNext_afterEdit_decisionMs: +vAfterEdit.decisionMs.toFixed(4),
      vNext_afterEdit_materializeMs: +vAfterEdit.materializeMs.toFixed(4),
      aporhelion_withSourcePassThroughMs: +aMs.toFixed(4),
    })
  })

  it('5. Existing Quasar/osu! Behavioral Contracts Executed DIRECTLY Against vNext', () => {
    const cases: { name: string; src: string; config: DialectConfig; checkHtml: (h: string) => void }[] = [
      {
        name: 'osu! lazy bold stealing',
        src: '[b]a [b]b[/b] c[/b]',
        config: OSU_CONFIG,
        checkHtml: (h) => { expect(h).toContain('<strong>a [b]b</strong>'); expect(h).toContain('c[/b]') },
      },
      {
        name: 'osu! box title claim renders original tag spelling',
        src: '[box=[size=85]Title]body[/size][/box]',
        config: OSU_CONFIG,
        checkHtml: (h) => { expect(h).toContain('[/size]'); expect(h).not.toContain('[/font_size]') },
      },
      {
        name: 'osu! block-closing newline absorption',
        src: '[quote]inside[/quote]\nafter',
        config: OSU_CONFIG,
        checkHtml: (h) => { expect(h).not.toContain('</blockquote><br>') },
      },
      {
        name: 'osu! code protection hides inner tags',
        src: '[code][b]raw[/b][/code]',
        config: OSU_CONFIG,
        checkHtml: (h) => { expect(h).toContain('<code>[b]raw[/b]</code>') },
      },
      {
        name: 'osu! non-dotall heading broken by newline',
        src: '[heading]line1\nline2[/heading]',
        config: OSU_CONFIG,
        checkHtml: (h) => { expect(h).not.toContain('<h2') },
      },
    ]

    for (const c of cases) {
      const store = VNextDocumentStore.open(c.src, c.config)
      const html = store.renderHtml({ theme: 'osu' })
      c.checkHtml(html)
      expect(store.exportBBCode()).toBe(c.src)
    }
  })
})
