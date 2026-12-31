import { describe, expect, it } from 'vitest'
import { imageOnlyLayoutAttrs, parseCompositionSpec, parsePaneSpec } from '../Composition/compositionSpec'
import type { OccurrenceId } from '../VNext/contracts'
import { createDocumentRevision } from '../VNext/DocumentRevision'
import { findVNextAncestorChain } from '../VNext/VNextCommands'
import { compileVNextCompositionsPlan } from '../VNext/VNextComposition'
import { VNextDiagnosticsOverlay } from '../VNext/VNextDiagnostics'
import { collectVNextRasterNodes } from '../VNext/VNextOutputs'
import { renderVNextCanvasBlock, renderVNextDocumentHtml } from '../VNext/VNextRenderer'

const revisionOf = (source: string) =>
  createDocumentRevision(source, { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 })
const render = (source: string, palette: Record<string, string> = {}) => {
  const rev = revisionOf(source)
  return renderVNextDocumentHtml(rev.syntax, rev.source, { tokens: { palette, variables: {} } })
}
const findings = (source: string) =>
  new VNextDiagnosticsOverlay().analyze(revisionOf(source)).diagnostics.filter((d) => d.code === 'osu-needs-image')

describe('layout attributes', () => {
  it('reads the box of a pane next to its width and alignment', () => {
    expect(parsePaneSpec('220px right bg=#2A1F2D pad=16px radius=12 border=2px,$Accent')).toEqual({
      width: { kind: 'px', value: 220 },
      align: 'right',
      frame: { bg: '#2A1F2D', pad: 16, radius: 12, border: { width: 2, color: '$Accent' } },
      fill: false,
    })
    const border = (value: string) => parsePaneSpec(`border=${value}`).frame.border
    expect(border('#fff')).toEqual({ width: 1, color: '#fff' })
    expect(border('3')).toEqual({ width: 3, color: null })
    expect(border('0')).toBeNull()
    expect(parsePaneSpec('pad=-4 radius=x bg=').frame).toEqual({ bg: null, pad: 0, radius: 0, border: null })
  })

  it('reads valign, and ignores what it does not know', () => {
    expect(parseCompositionSpec('svg valign=center').valign).toBe('middle')
    expect(parseCompositionSpec('valign=bottom').valign).toBe('bottom')
    expect(parseCompositionSpec('valign=diagonal').valign).toBe('top')
  })

  it('reads heights, the space over a row and shares, within limits', () => {
    expect(parseCompositionSpec('svg height=240px top=12 grow=62.5')).toMatchObject({ height: 240, top: 12, grow: 62.5 })
    expect(parseCompositionSpec('height=-5 top=x grow=0')).toMatchObject({ height: 0, top: 0, grow: 0.01 })
    expect(parsePaneSpec('40% fill')).toMatchObject({ width: { kind: 'percent', value: 40 }, fill: true })
    expect(imageOnlyLayoutAttrs('composition', 'height=240 top=12 grow=60')).toEqual(['height', 'top', 'grow'])
    expect(imageOnlyLayoutAttrs('pane', '40% fill')).toEqual(['fill'])
  })

  it('names the ones only an image can show', () => {
    expect(imageOnlyLayoutAttrs('pane', '40% centre')).toEqual([])
    expect(imageOnlyLayoutAttrs('pane', '40% radius=8 bg=red pad=0')).toEqual(['bg', 'radius'])
    expect(imageOnlyLayoutAttrs('composition', 'gap=8 valign=middle')).toEqual(['valign'])
  })
})

describe('layout attributes · preview', () => {
  const PANES = '[pane=200px radius=16][img]https://a.example/a.png[/img][/pane][pane bg=#2A1F2D pad=16 radius=12 border=2px,#FF66AB]b[/pane]'

  it('draws the boxes inside an image, whichever tag makes it one', () => {
    for (const html of [
      render(`[svg width=640][composition valign=middle]${PANES}[/composition][/svg]`),
      render(`[composition=svg width=640 valign=middle]${PANES}[/composition]`),
    ]) {
      expect(html).toContain('align-items:stretch')
      expect(html).toContain('--pane-valign:center')
      expect(html).toContain('padding:16px;background-color:#2A1F2D;border:2px solid #FF66AB;border-radius:12px;overflow:hidden')
      expect(html).toContain('data-round-media')
      expect(html).toContain('--pane-radius:16px')
    }
  })

  it('leaves them out where osu! gets text', () => {
    const html = render(`[composition valign=middle]${PANES}[/composition]`)
    expect(html).toBe(render('[composition][pane=200px][img]https://a.example/a.png[/img][/pane][pane]b[/pane][/composition]'))
    const compiled = (source: string) => compileVNextCompositionsPlan(revisionOf(source)).plan.edits[0].insertedText
    expect(compiled('[composition][pane bg=#fff pad=40]a[/pane][pane]b[/pane][/composition]'))
      .toBe(compiled('[composition][pane]a[/pane][pane]b[/pane][/composition]'))
  })

  it('draws heights and shares inside an image, on its own as in the document', () => {
    const source = '[composition=svg height=300][pane]a[/pane][pane fill][composition grow=60][pane]b[/pane][/composition][composition top=12 grow=40][pane]c[/pane][/composition][/pane][/composition]'
    const rev = revisionOf(source)
    const html = renderVNextDocumentHtml(rev.syntax, rev.source, { revision: rev, emitOccurrenceIds: true })
    expect(html).toContain('min-height:300px')
    expect(html).toContain('data-fill')
    expect(html).toContain('margin-top:12px;flex-grow:40')
    const at = source.indexOf('[composition top=12')
    const node = findVNextAncestorChain(rev.syntax, at).find((n) => n.utf16Start === at)!
    expect(html).toContain(renderVNextCanvasBlock(rev, node.occurrenceId as OccurrenceId))
    const text = render(source.replace('=svg', ''))
    expect(text).not.toMatch(/min-height|data-fill|margin-top|flex-grow/)
  })

  it('resolves tokens, follows them, and lets nothing else into the style', () => {
    const source = '[svg][composition][pane bg=$Card]a[/pane][/composition][/svg]'
    const rev = revisionOf(source)
    const paint = (card: string) =>
      renderVNextDocumentHtml(rev.syntax, rev.source, { revision: rev, tokens: { palette: { Card: card }, variables: {} } })
    expect(paint('#112233')).toContain('background-color:#112233')
    expect(paint('#445566')).toContain('background-color:#445566')
    const hostile = render('[svg][pane bg=red;color:blue border=1,url(x)]a[/pane][/svg]')
    expect(hostile).not.toMatch(/color:blue|url\(/)
  })

  it('marks a pane that paints its own ground, where a notice cannot be a veil over the page', () => {
    expect(render('[svg][composition][pane bg=#fff]a[/pane][/composition][/svg]')).toContain('data-ground')
    expect(render('[svg][composition][pane pad=8]a[/pane][/composition][/svg]')).not.toContain('data-ground')
    expect(render('[composition][pane bg=#fff]a[/pane][/composition]')).not.toContain('data-ground')
  })

  it('gives columns inside a pane the room of that pane', () => {
    const html = render('[svg width=640][composition gap=40][pane=50% pad=10]a[/pane][pane][composition][pane]b[/pane][/composition][/pane][/composition][/svg]')
    expect([...html.matchAll(/data-width="(\d+)"/g)].map((m) => m[1])).toEqual(['640', '640', '300'])
  })

  it('draws a node on its own as it is in the document', () => {
    const source = '[notice][svg width=600][composition valign=bottom][pane bg=#111111 pad=20]a[composition][pane]b[/pane][/composition][/pane][pane]c[/pane][/composition][/svg][/notice]'
    const rev = revisionOf(source)
    const whole = renderVNextDocumentHtml(rev.syntax, rev.source, { revision: rev, emitOccurrenceIds: true })
    const alone = (tag: string, from = 0): string => {
      const at = source.indexOf(tag, from)
      const node = findVNextAncestorChain(rev.syntax, at).find((n) => n.utf16Start === at)!
      return renderVNextCanvasBlock(rev, node.occurrenceId as OccurrenceId)
    }
    for (const html of [alone('[pane bg'), alone('[pane]b'), alone('[composition]'), alone('[composition valign')]) {
      expect(html).not.toBe('')
      expect(whole).toContain(html)
    }
  })
})

describe('layout attributes · findings', () => {
  it('says once per tag what is left out, and nothing inside an image', () => {
    const text = findings('[composition valign=middle][pane bg=#fff pad=8]a[/pane][pane]b[/pane][/composition]')
    expect(text.map((d) => [d.nodeKind, d.data])).toEqual([
      ['composition', { attrs: 'valign' }],
      ['pane', { attrs: 'bg, pad' }],
    ])
    expect(findings('[svg][composition valign=middle][pane bg=#fff]a[/pane][/composition][/svg]')).toEqual([])
    expect(findings('[composition=svg valign=middle][pane bg=#fff]a[/pane][/composition]')).toEqual([])
    expect(findings('[composition gap=10][pane=40% centre]a[/pane][/composition]')).toEqual([])
  })

  it('stays one image when the attributes are there', () => {
    expect(collectVNextRasterNodes(revisionOf('[svg][composition valign=middle][pane bg=#fff]a[/pane][/composition][/svg]'))).toHaveLength(1)
  })
})
