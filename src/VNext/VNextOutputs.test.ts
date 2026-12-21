import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import {
  bindVNextVisuals,
  collectVNextRasterNodes,
  describeVNextRasterNode,
  exportVNextMarkdown,
  hashVNextRasterNode,
  renderVNextSvg,
  spliceVNextRasterImages,
} from './VNextOutputs'
import {
  compileVNextCompositions,
  compileVNextCompositionText,
} from './VNextComposition'
import { exportVNextBBCode } from './VNextExporter'
import { VNextDiagnosticsOverlay } from './VNextDiagnostics'
import { createDefaultVNextCodeFixRegistry } from './VNextFixes'
import { getVNextRootView } from './VNextCommands'
import { renderVNextDocumentHtml, renderVNextSourceHtml } from './VNextRenderer'
import { spaceWidth } from '../Composition/OsuTextMeasurer'

function makeRev(source: string, dialect: 'osu' | 'miliastry' | 'lyne' = 'lyne'): VNextDocumentRevision {
  return createDocumentRevision(source, {
    dialect,
    pairing: dialect === 'osu' ? 'osu' : 'quasar',
    strictMode: false,
    tagRegistryVersion: 1,
  })
}

describe('VNextOutputs (SVG, Markdown, Raster & Visuals)', () => {
  it.each(['osu', 'miliastry', 'lyne'] as const)('lays out three centered text panes in the %s preview theme', (theme) => {
    const source = [
      '[composition width=680]',
      '[pane=centre]', '[b]Setup[/b]', '[url=https://example.com]Laptop[/url]', '[/pane]',
      '[pane centre]', 'Peripherals', '[/pane]',
      '[pane align=center]', 'Gameplay', '[/pane]',
      '[/composition]',
    ].join('\n')
    const host = document.createElement('div')
    host.innerHTML = renderVNextSourceHtml(source, { theme, emitNodeIds: true, emitOccurrenceIds: true })
    const composition = host.querySelector<HTMLElement>('.bbcode-composition')!
    const grid = composition.querySelector<HTMLElement>('.bbcode-composition-grid')!
    const panes = [...grid.children] as HTMLElement[]
    expect(composition.dataset).toMatchObject({ width: '680', mode: 'text' })
    expect(grid.style.gridTemplateColumns).toBe('minmax(0,30.980392%) '.repeat(3).trim())
    expect(grid.style.columnGap).toBe('3.529412%')
    expect(panes.map((pane) => pane.style.textAlign)).toEqual(['center', 'center', 'center'])
    expect(panes.every((pane) => pane.dataset.nodeId === pane.dataset.occId && pane.dataset.nodeId)).toBe(true)
    expect(panes[0].querySelector('strong')?.textContent).toBe('Setup')
    expect(panes[0].querySelector('a')?.textContent).toBe('Laptop')
    expect(grid.querySelectorAll('br')).toHaveLength(1)
  })

  it.each(['=svg', ' mode=svg'])('lays out mixed widths, including an empty pane, in [composition%s]', (mode) => {
    const source = `[composition${mode} width=640px gap=16px][pane width=25% align=left]A[/pane]`
      + '[pane=220px right][/pane][pane=auto centre]C[/pane]Loose text[/composition]'
    const rev = makeRev(source, 'miliastry')
    const host = document.createElement('div')
    host.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source)
    const composition = host.querySelector<HTMLElement>('.bbcode-composition')!
    const grid = composition.querySelector<HTMLElement>('.bbcode-composition-grid')!
    const panes = [...grid.children] as HTMLElement[]
    expect(composition.dataset).toMatchObject({ width: '640', mode: 'svg' })
    expect(grid.style.gridTemplateColumns).toBe('minmax(0,23.750000%) minmax(0,34.375000%) minmax(0,36.875000%)')
    expect(grid.style.columnGap).toBe('2.5%')
    expect(panes.map((pane) => pane.style.textAlign)).toEqual(['left', 'right', 'center'])
    expect(panes.map((pane) => pane.textContent)).toEqual(['A', '', 'C'])
    expect(grid.nextSibling?.textContent).toBe('Loose text')
    expect(collectVNextRasterNodes(rev).map((node) => node.kindName)).toEqual(['composition'])
  })

  it('uses the same column layout for large compositions stored as containers', () => {
    const source = '[composition=svg width=720 gap=0][pane=50%]' + '[b]large[/b] '.repeat(1200)
      + '[/pane][pane=right]Right[/pane][/composition]'
    const rev = makeRev(source, 'miliastry')
    const host = document.createElement('div')
    host.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { emitNodeIds: true })
    const grid = host.querySelector<HTMLElement>('.bbcode-composition-grid')!
    expect(grid.style.gridTemplateColumns).toBe('minmax(0,50.000000%) minmax(0,50.000000%)')
    expect(grid.style.columnGap).toBe('0%')
    expect(grid.children).toHaveLength(2)
    expect(grid.children[0].querySelectorAll('strong')).toHaveLength(1200)
    expect(grid.children[1].textContent).toBe('Right')
  })

  it('renders SVG foreignObject directly from VNextRenderer', () => {
    const rev = makeRev('[b]Hello[/b] [color=#ff66ab]osu![/color]')
    const svg = renderVNextSvg(rev, { width: 800, height: 400 })
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400">')).toBe(true)
    expect(svg).toContain('<foreignObject width="100%" height="100%">')
    expect(svg).toContain('Hello')
    expect(svg).toContain('osu!')
  })

  it('exports hybrid Markdown preserving lists, headings, quotes, details boxes, and fenced [code]', () => {
    const src = [
      '[heading]Welcome[/heading]',
      '[b]bold[/b] [i]italic[/i] [u]under[/u] [s]strike[/s] [c]code[/c] [spoiler]shh[/spoiler]',
      '[color=#ff66ab]pink[/color] [url=https://osu.ppy.sh]osu![/url]',
      '[quote=peppy]Click the circles[/quote]',
      '[list][*]one[*]two[/list]',
      '[box=Details]inside box[/box]',
      '[code]line1\n\n\nline2[/code]',
    ].join('\n')

    const md = exportVNextMarkdown(makeRev(src))
    expect(md).toContain('# Welcome')
    expect(md).toContain('**bold** *italic* ++under++ ~~strike~~ `code` ||shh||')
    expect(md).toContain('[pink]{#ff66ab} [osu!](https://osu.ppy.sh)')
    expect(md).toContain('> **peppy**\n> Click the circles')
    expect(md).toContain('- one\n- two')
    expect(md).toContain('::: details Details\ninside box\n:::')
    // Fenced code preserves internal blank lines verbatim!
    expect(md).toContain('```\nline1\n\n\nline2\n```')
  })

  it('collects, hashes, describes, and splices raster tags with osu! newline budget compensation', () => {
    const src = '[profilecard user=peppy][/profilecard]\nNext line\n[progress value=75][/progress]'
    const rev = makeRev(src, 'miliastry')
    const nodes = collectVNextRasterNodes(rev)

    expect(nodes.length).toBe(2)
    expect(nodes.map((n) => n.kindName)).toEqual(['profilecard', 'progress'])
    expect(describeVNextRasterNode(rev, nodes[0])).toBe('Profile card “peppy”')
    expect(describeVNextRasterNode(rev, nodes[1])).toBe('Progress 75%')

    const h0 = hashVNextRasterNode(rev, nodes[0])
    const h1 = hashVNextRasterNode(rev, nodes[1])
    expect(h0).toMatch(/^raster-/)
    expect(h0).not.toBe(h1)

    const spliced = spliceVNextRasterImages(rev, (hash) =>
      hash === h0 ? 'https://cdn.example/card.svg' : undefined,
    )
    expect(spliced.replacedCount).toBe(1)
    // Compensates the 1 newline that [/centre] eats in osu! so "Next line" keeps its spacing
    expect(spliced.output).toBe(
      '[centre][img]https://cdn.example/card.svg[/img][/centre]\n\nNext line\n[progress value=75][/progress]',
    )
  })

  it('tracks open box OccurrenceIds via bindVNextVisuals and restores them after rebuild', () => {
    const container = document.createElement('div')
    container.innerHTML = '<details data-occ-id="42"><summary>Toggle</summary><div>Body</div></details>'
    document.body.appendChild(container)

    try {
      const seen: Array<{ occId: number | null; open: boolean }> = []
      const binding = bindVNextVisuals(container, {
        enableAudio: false,
        onBoxToggle: (occId, open) => seen.push({ occId, open }),
      })

      const summary = container.querySelector('summary')!
      summary.click()
      expect(seen).toEqual([{ occId: 42, open: true }])
      expect(binding.openBoxes.has(42 as any)).toBe(true)

      // Simulate a forced DOM rebuild that resets `<details>` to closed
      container.innerHTML = '<details data-occ-id="42"><summary>Toggle</summary><div>Body</div></details>'
      expect((container.querySelector('details') as HTMLDetailsElement).open).toBe(false)
      binding.restoreOpenBoxes()
      expect((container.querySelector('details') as HTMLDetailsElement).open).toBe(true)

      binding.dispose()
    } finally {
      container.remove()
    }
  })

  it('compiles [composition] blocks natively to padded osu! BBCode with full issue reporting', () => {
    const three = `[composition]
[pane]pings
ping when you reply
dont excessively ping me.[/pane]
[pane centre]frqs
Unless you dont have a pfp[/pane]
[pane right]dms
i love recieving dms[/pane]
[/composition]`

    const rev = makeRev(`before\n${three}\nafter`, 'miliastry')
    const compNode = getVNextRootView(rev.syntax).children().find((c) => c.kindName === 'composition')!
    expect(compNode).toBeDefined()

    const compiled = compileVNextCompositionText(rev, compNode)
    expect(compiled.issues).toEqual([])
    expect(compiled.bbcode.split('\n')).toHaveLength(3)
    expect(compiled.bbcode).toContain(' \u200B')
    expect(spaceWidth()).toBeGreaterThan(0)

    // Preserves inline formatting one run per style
    const styledRev = makeRev(
      '[composition]\n[pane][b]pings[/b] and [url=https://osu.ppy.sh]my [color=#ff66ab]site[/color][/url][/pane]\n[/composition]',
      'miliastry',
    )
    const styledNode = getVNextRootView(styledRev.syntax).children().find((c) => c.kindName === 'composition')!
    expect(compileVNextCompositionText(styledRev, styledNode).bbcode).toBe(
      '[b]pings[/b] and [url=https://osu.ppy.sh]my [/url][url=https://osu.ppy.sh][color=#ff66ab]site[/color][/url]',
    )

    // Reports wider-than-osu, unsupported-content, unmeasured-character
    const issueRev = makeRev(
      '[composition width=1200]\n[pane][box=x]inside[/box] \u2800[/pane]\n[/composition]',
      'miliastry',
    )
    const issueNode = getVNextRootView(issueRev.syntax).children().find((c) => c.kindName === 'composition')!
    expect(compileVNextCompositionText(issueRev, issueNode).issues.map((i) => i.code).sort()).toEqual([
      'unmeasured-character',
      'unsupported-content',
      'wider-than-osu',
    ])

    // Atomic document-wide compile leaves SVG compositions untouched and replaces text compositions
    const batch = compileVNextCompositions(rev)
    expect(batch.output.startsWith('before\n')).toBe(true)
    expect(batch.output.endsWith('\nafter')).toBe(true)
    expect(batch.output).not.toMatch(/\[\/?(composition|pane)\b/)
  })

  it('imports zero legacy RedNode/GreenNode/HTMLRenderer/Visitor modules', () => {
    for (const file of ['VNextOutputs.ts', 'VNextComposition.ts']) {
      const src = readFileSync(resolve(__dirname, file), 'utf8')
      const importLines = src
        .split('\n')
        .filter((line) => /^\s*(import|export)\b.*from\s+['"]/.test(line))
        .join('\n')
      for (const bad of ['Syntax/RedNode', 'Syntax/GreenNode', 'Visitors/HTMLRenderer', 'Visitors/Visitor', 'Visitors/MarkdownExporter', 'Raster/', 'Composition/compileText']) {
        expect(importLines, `${file} must not import ${bad}`).not.toContain(bad)
      }
    }
  })
})

describe('exportVNextBBCode → osu!', () => {
  it("keeps osu!'s own media tags", () => {
    for (const source of ['[youtube]AAAAAAAAAAA[/youtube]', '[audio]https://a.test/b.mp3[/audio]']) {
      const rev = makeRev(source, 'miliastry')
      expect(exportVNextBBCode(rev.syntax, rev.source, { target: 'osu' })).toBe(source)
    }
  })

  it('paints effect tags inside box titles', () => {
    const gradient = '[gradient=#7ea6e1 25.1%, #bed8f3 75.0%;easing=easeInOut]'
    const source = `[box=${gradient}Outer[/gradient]]\n[box=${gradient}Inner[/gradient]]\nbody\n[/box]\n[/box]`
    // The osu dialect has no [gradient] at all, so only Miliastry documents get painted.
    const rev = makeRev(source, 'miliastry')
    const out = exportVNextBBCode(rev.syntax, rev.source, { target: 'osu' })
    expect(out).not.toContain('gradient')
    expect(out).toMatch(/^\[box=\[color=#[0-9a-f]{6}\]O/i)
    expect(out).toMatch(/\[box=\[color=#[0-9a-f]{6}\]I/i)
    expect(out.replace(/\[\/?color[^\]]*\]/g, '')).toBe('[box=Outer]\n[box=Inner]\nbody\n[/box]\n[/box]')
  })

  it('keeps plain box titles as written', () => {
    const source = '[box=[color=#5797FF]KSC[/color]]\nbody\n[/box]'
    const rev = makeRev(source, 'miliastry')
    expect(exportVNextBBCode(rev.syntax, rev.source, { target: 'osu' })).toBe(source)
  })

  it('compiles [composition] blocks with calculated spacing on osu! export (chunk & container)', () => {
    const small = `[composition]
[pane]left col[/pane]
[pane centre]mid col[/pane]
[pane right]right col[/pane]
[/composition]`
    const smallRev = makeRev(small, 'miliastry')
    const smallNode = getVNextRootView(smallRev.syntax).children().find((c) => c.kindName === 'composition')!
    const smallOut = exportVNextBBCode(smallRev.syntax, smallRev.source, { target: 'osu' })
    expect(smallOut).toBe(compileVNextCompositionText(smallRev, smallNode).bbcode)
    expect(smallOut).toContain(' \u200B')
    expect(smallOut).not.toMatch(/\[\/?(composition|pane)\b/)
    expect(exportVNextBBCode(smallRev.syntax, smallRev.source, { target: 'miliastry' })).toBe(small)

    // Large composition promoted to a VNextContainerNode
    const large = '[composition width=720][pane=50%]' + '[b]large[/b] '.repeat(1200)
      + '[/pane][pane=right]Right[/pane][/composition]'
    const largeRev = makeRev(large, 'miliastry')
    const largeNode = getVNextRootView(largeRev.syntax).children().find((c) => c.kindName === 'composition')!
    expect(largeNode.isContainer).toBe(true)
    const largeOut = exportVNextBBCode(largeRev.syntax, largeRev.source, { target: 'osu' })
    expect(largeOut).toBe(compileVNextCompositionText(largeRev, largeNode).bbcode)
    expect(largeOut).toContain(' \u200B')
    expect(largeOut).not.toMatch(/\[\/?(composition|pane)\b/)
  })

  it('resolves tokens inside [composition] before measuring spacing on osu! export', () => {
    const source = '[composition][pane][color=$accent]$user[/color][/pane][pane right]ok[/pane][/composition]'
    const rev = makeRev(source, 'miliastry')
    const out = exportVNextBBCode(rev.syntax, rev.source, {
      target: 'osu',
      tokens: { palette: { accent: '#ff66ab' }, variables: { user: 'Airi' } },
    })
    expect(out).toContain('[color=#ff66ab]Airi[/color]')
    expect(out).toContain(' \u200B')
    expect(out).not.toContain('$accent')
    expect(out).not.toContain('$user')
  })

  it('deducts enclosing [notice]/[box] insets from default [composition] width in render and osu! export', () => {
    const body = '[pane=centre]Setup[/pane][pane=centre]Peripherals[/pane][pane=centre]Gameplay[/pane]'
    const nested = `[notice][box=PC][composition gap=0]${body}[/composition][/box][/notice]`
    const explicit = `[notice][box=PC][composition width=838 gap=0]${body}[/composition][/box][/notice]`
    const nestedRev = makeRev(nested, 'miliastry')
    const explicitRev = makeRev(explicit, 'miliastry')

    // Preview reflects the exact 900 - 42 (notice) - 20 (box) = 838px room
    const html = renderVNextDocumentHtml(nestedRev.syntax, nestedRev.source)
    expect(html).toContain('data-width="838"')

    // Exported spacing matches explicit width=838 (never overflows to 900px)
    const nestedOut = exportVNextBBCode(nestedRev.syntax, nestedRev.source, { target: 'osu' })
    const explicitOut = exportVNextBBCode(explicitRev.syntax, explicitRev.source, { target: 'osu' })
    expect(nestedOut).toBe(explicitOut)

    // Explicit width exceeding the enclosing container room reports wider-than-osu
    const tooWideRev = makeRev(`[notice][box=PC][composition width=880]${body}[/composition][/box][/notice]`, 'miliastry')
    const noticeNode = getVNextRootView(tooWideRev.syntax).children().find((c) => c.kindName === 'notice')!
    const boxNode = noticeNode.children().find((c) => c.kindName === 'box')!
    const compNode = boxNode.children().find((c) => c.kindName === 'composition')!
    expect(compileVNextCompositionText(tooWideRev, compNode).issues.map((i) => i.code)).toContain('wider-than-osu')

    // Diagnostics overlay flags osu-composition-overflow with exact px and offers a quick fix to 838px
    const overlay = new VNextDiagnosticsOverlay()
    const diags = overlay.analyze(tooWideRev).diagnostics
    const overflow = diags.find((d) => d.code === 'osu-composition-overflow')
    expect(overflow).toBeDefined()
    expect(overflow!.message).toContain('880px')
    expect(overflow!.message).toContain('838px')
    const fixProvider = createDefaultVNextCodeFixRegistry().get('osu-composition-overflow')!
    const edits = fixProvider.computeEdits(overflow!, tooWideRev)
    expect(edits).toHaveLength(1)
    expect(edits[0].insertedText).toBe('[composition width=838]')
  })

  it('composes nested [size] percentages on osu! export and reports effective osu! size in diagnostics', () => {
    const source = '[size=150][centre]—\n[size=50]Discord[/size]\n—[/centre][/size]'
    const rev = makeRev(source, 'miliastry')
    const exported = exportVNextBBCode(rev.syntax, rev.source, { target: 'osu' })
    expect(exported).toContain('[size=75]Discord[/size]')
    expect(exported).not.toContain('[size=50]')

    const overlay = new VNextDiagnosticsOverlay()
    const diags = overlay.analyze(rev).diagnostics
    const nestedSize = diags.find((d) => d.code === 'osu-unsupported-nesting' && d.nodeKind === 'font_size')
    expect(nestedSize).toBeDefined()
    expect(nestedSize!.message).toContain('[size=75]')
    expect(nestedSize!.message).toContain('10.5px')
  })
})
