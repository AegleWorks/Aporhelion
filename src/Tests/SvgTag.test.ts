import { describe, expect, it } from 'vitest'
import { parseSvgWidth } from '../Composition/compositionSpec'
import { createDocumentRevision } from '../VNext/DocumentRevision'
import { VNextDiagnosticsOverlay } from '../VNext/VNextDiagnostics'
import { exportVNextBBCode } from '../VNext/VNextExporter'
import { collectVNextRasterNodes, describeVNextRasterNode, spliceVNextRasterImages, vNextRasterAlign, vNextRasterImageBBCode, vNextRasterWidth, type VNextImageLink } from '../VNext/VNextOutputs'
import { isOsuImagemapBody } from '../VNext/VNextRenderer'
import { renderVNextDocumentHtml } from '../VNext/VNextRenderer'

const CONFIG = { dialect: 'miliastry' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 }
const revisionOf = (source: string) => createDocumentRevision(source, CONFIG)
const render = (source: string) => {
  const rev = revisionOf(source)
  return renderVNextDocumentHtml(rev.syntax, rev.source)
}
const splice = (source: string) => spliceVNextRasterImages(revisionOf(source), () => 'https://img.example/a.svg').output
const codes = (source: string) =>
  new VNextDiagnosticsOverlay().analyze(revisionOf(source)).diagnostics.map((d) => `${d.code}:${d.nodeKind}`)

const IMG = '[centre][img]https://img.example/a.svg[/img][/centre]'

describe('[svg]', () => {
  it('reads its width with or without the key', () => {
    expect(parseSvgWidth(undefined)).toBe(900)
    expect(parseSvgWidth('width=640')).toBe(640)
    expect(parseSvgWidth('640px')).toBe(640)
    expect(parseSvgWidth('width=9999')).toBe(2000)
    expect(parseSvgWidth('nonsense', 860)).toBe(860)
  })

  it('draws the BBCode it wraps at the width it is published at', () => {
    const html = render('[svg width=640][b]Hi[/b][/svg]')
    expect(html).toContain('class="bbcode-svg" data-width="640"')
    expect(html).toContain('<strong')
  })

  it('does not draw the line breaks that lay its tags out', () => {
    const breaks = (source: string) => render(source).match(/<br/g)?.length ?? 0
    expect(breaks('[svg]\nHi\n[/svg]\nend')).toBe(0)
    expect(breaks('[svg]\nHi\nyou\n[/svg]\nend')).toBe(1)
  })

  it('gives a composition inside it its own width', () => {
    expect(render('[svg width=640][composition][pane]a[/pane][/composition][/svg]'))
      .toContain('data-mode="text" data-width="640"')
    // The image is a page of its own: the box around it does not narrow what is inside.
    expect(render('[box=t][svg width=640][composition][pane]a[/pane][/composition][/svg][/box]'))
      .toContain('data-mode="text" data-width="640"')
  })

  it('leaves compositions after it at the page width', () => {
    expect(render('[svg width=640]a[/svg]\n[composition][pane]a[/pane][/composition]'))
      .toContain('data-mode="text" data-width="900"')
  })

  it('is published as one image, whatever it wraps', () => {
    expect(splice('[svg][box=T]a[/box][/svg]end')).toBe(`${IMG}end`)
    // A card inside is part of the image. Splicing both wrote one edit inside
    // the other and left `pane][/composition]` in the published text.
    expect(splice('[svg][progress=50][/progress] b[/svg]end')).toBe(`${IMG}end`)
    expect(splice('[composition=svg][pane]a[/pane][pane][progress=50][/progress] b[/pane][/composition]end')).toBe(`${IMG}end`)
    expect(splice('[svg]a[svg]b[/svg]c[/svg]end')).toBe(`${IMG}end`)
  })

  it('keeps its text when nobody made the image', () => {
    const rev = revisionOf('[svg][b]Hello[/b][/svg]')
    expect(exportVNextBBCode(rev.syntax, rev.source, { target: 'osu' })).toContain('[b]Hello[/b]')
    expect(exportVNextBBCode(rev.syntax, rev.source)).toBe('[svg][b]Hello[/b][/svg]')
  })

  it('is aligned like the nearest block around it', () => {
    expect(render('[centre][svg]a[/svg][/centre]')).not.toContain('text-align:left')
    const aligns = (source: string) => {
      const rev = revisionOf(source)
      return collectVNextRasterNodes(rev).map((node) => vNextRasterAlign(rev, node))
    }
    expect(aligns('[svg]a[/svg]')).toEqual(['left'])
    expect(aligns('[centre]\n[svg]a[/svg]\n[/centre]\n[svg]b[/svg]')).toEqual(['center', 'left'])
    expect(aligns('[centre][box=t][svg]a[/svg][/box][/centre]')).toEqual(['center'])
    expect(aligns('[centre][right][svg]a[/svg][/right][left][svg]b[/svg][/left][/centre]')).toEqual(['right', 'left'])
    expect(aligns('[centre][composition][pane][svg]a[/svg][/pane][pane align=centre][svg]b[/svg][/pane][/composition][/centre]'))
      .toEqual(['left', 'center'])
    // Its panes say how they are aligned.
    expect(aligns('[centre][composition=svg][pane]a[/pane][/composition][/centre]')).toEqual(['left'])
  })

  it('says the width it is published at, and none for a card', () => {
    const widths = (source: string) => {
      const rev = revisionOf(source)
      return collectVNextRasterNodes(rev).map((node) => vNextRasterWidth(rev, node))
    }
    expect(widths('[svg]a[/svg]')).toEqual([900])
    expect(widths('[box=t][svg]a[/svg][/box]')).toEqual([880])
    expect(widths('[svg=640]a[/svg]')).toEqual([640])
    expect(widths('[composition=svg width=500][pane]a[/pane][/composition]')).toEqual([500])
    expect(widths('[progress=50][/progress]')).toEqual([null])
  })

  it('has a name', () => {
    const rev = revisionOf('[svg]a[/svg]')
    expect(describeVNextRasterNode(rev, collectVNextRasterNodes(rev)[0])).toBe('Image section')
  })
})

describe('diagnostics around an image', () => {
  it('says an [svg] becomes an image and nothing about what is inside', () => {
    expect(codes('[svg][font=Georgia]a[/font][progress=50][/progress][size=80]a[notice]b[/notice][/size][/svg]'))
      .toEqual(['osu-tag-becomes-image:svg'])
  })

  it('covers [composition=svg] and the cards too', () => {
    expect(codes('[composition=svg][pane][font=Georgia]a[/font][/pane][/composition]'))
      .toEqual(['osu-tag-becomes-image:composition'])
  })

  it('still speaks outside the image', () => {
    expect(codes('[font=Georgia]a[/font][svg]b[/svg][font=Georgia]c[/font]'))
      .toEqual(['osu-tag-lost:font', 'osu-tag-becomes-image:svg', 'osu-tag-lost:font'])
  })

  it('holds in a document large enough to be split in chunks', () => {
    const filler = '[b]word[/b] text\n'.repeat(400)
    const found = codes(`${filler}[svg]${filler}[font=Georgia]a[/font]${filler}[/svg]${filler}[font=Georgia]c[/font]`)
    expect(found).toEqual(['osu-tag-becomes-image:svg', 'osu-tag-lost:font'])
  })
})

describe('[svg] · links of the published image', () => {
  const url = 'https://img.example/a.svg'
  const link = (over: Partial<VNextImageLink> = {}): VNextImageLink =>
    ({ x: 1.23456, y: 0, width: 50, height: 10, href: 'https://osu.ppy.sh/a', title: 'a', ...over })

  it('is an [imagemap] osu! accepts, with two decimals', () => {
    const code = vNextRasterImageBBCode({ url, links: [link(), link({ y: 20, title: undefined })] })
    expect(code).toBe(`[centre][imagemap]\n${url}\n1.23 0 50 10 https://osu.ppy.sh/a a\n1.23 20 50 10 https://osu.ppy.sh/a\n[/imagemap][/centre]`)
    expect(isOsuImagemapBody(code.slice('[centre][imagemap]'.length, -'[/imagemap][/centre]'.length))).toBe(true)
  })

  it('leaves out what would void the whole tag, and is an [img] when nothing is left', () => {
    const bad = [link({ href: 'javascript:alert(1)' }), link({ href: 'tel:123' }), link({ width: 0.001 }), link({ x: NaN })]
    expect(vNextRasterImageBBCode({ url, links: bad })).toBe(`[centre][img]${url}[/img][/centre]`)
    const code = vNextRasterImageBBCode({ url, links: [...bad, link({ href: 'https://a.example/b c[d]', title: 'x\n[/imagemap] y' })] })
    expect(code).toContain('\n1.23 0 50 10 https://a.example/b%20c%5Bd%5D x /imagemap y\n[/imagemap][/centre]')
  })

  it('keeps an image that is itself inside a link as an [img]', () => {
    const publish = (source: string) => spliceVNextRasterImages(revisionOf(source), () => ({ url, links: [link()] })).output
    expect(publish('[url=https://osu.ppy.sh][svg]a[/svg][/url]')).toBe(`[url=https://osu.ppy.sh][centre][img]${url}[/img][/centre][/url]`)
    expect(publish('[url=https://osu.ppy.sh]x[/url][svg]a[/svg]')).toContain('[imagemap]')
  })
})
