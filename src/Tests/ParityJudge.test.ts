import { describe, expect, it } from 'vitest'
import {
  diffLinesMyers,
  judgeDiagnosticsAgainstOsuGolden,
  judgeHtmlParity,
  parseVisibleLine,
} from './support/parityJudge'
import { exportMiliastryToOsu, renderVNextOsuHtml, visibleLines, vNextOsuRevision } from './support/visibleLines'
import { diffLayoutTelemetry, diffRawRgbaBuffers, type PageLayoutTelemetry } from './support/visualMetrics'
import { minimizeBBCode, tokenizeBBCodeForMinimize } from './support/ddmin'
import { domPointOfSourceOffsetVNext, sourceOffsetOfDomPointVNext } from '../VNext/VNextCanvasPositions'
import { renderVNextDocumentHtml } from '../VNext/VNextRenderer'
import { VNextSyntaxBackend } from '../VNext/VNextSyntaxBackend'

describe('vNext ParityJudge — closes every former blind spot', () => {
  it('catches missing or changed <img> src as a media divergence', () => {
    const pv = '<span class="bb-paragraph">hi <img src="https://a.com/wrong.png"></span>'
    const osu = 'hi <img src="https://a.com/right.png" loading="lazy" />'
    const res = judgeHtmlParity(pv, osu, 'hi [img]https://a.com/right.png[/img]')
    expect(res.match).toBe(false)
    expect(res.worstUnexplained).toBe('media')

    const missing = judgeHtmlParity('<span>hi</span>', osu, 'hi [img]https://a.com/right.png[/img]')
    expect(missing.match).toBe(false)
    expect(missing.worstUnexplained).toBe('media')
  })

  it('catches missing or shifted [imagemap] <a class="imagemap__link"> overlays', () => {
    const osu = '<div class="imagemap"><img class="imagemap__image" src="https://a.com/m.png" /><a class="imagemap__link" href="https://osu.ppy.sh" style="left:10%;top:20%;width:30%;height:40%;" title="A"></a></div>'
    const shifted = '<div class="imagemap"><img class="imagemap__image" src="https://a.com/m.png" /><a class="imagemap__link" href="https://osu.ppy.sh" style="left:15%;top:20%;width:30%;height:40%;" title="A"></a></div>'
    const missing = '<div class="imagemap"><img class="imagemap__image" src="https://a.com/m.png" /></div>'
    expect(judgeHtmlParity(shifted, osu, '').worstUnexplained).toBe('media')
    expect(judgeHtmlParity(missing, osu, '').worstUnexplained).toBe('media')
    // Pure CSS spacing difference (left: 10% vs left:10%) must still match!
    const spacingOnly = '<div class="imagemap"><img class="imagemap__image" src="https://a.com/m.png" /><a class="imagemap__link" href="https://osu.ppy.sh" style="left: 10%; top: 20%; width: 30%; height: 40%" title="A"></a></div>'
    expect(judgeHtmlParity(spacingOnly, osu, '').match).toBe(true)
  })

  it('catches missing or mismatched <audio> and <iframe> embeds', () => {
    expect(judgeHtmlParity('', '<audio src="https://a.com/a.mp3"></audio>', '').worstUnexplained).toBe('media')
    expect(judgeHtmlParity(
      '<iframe src="https://www.youtube.com/embed/AAA"></iframe>',
      '<iframe src="https://www.youtube.com/embed/BBB"></iframe>',
      '',
    ).worstUnexplained).toBe('media')
  })

  it('catches dropped [spoiler] and inline [c] formatting', () => {
    expect(judgeHtmlParity('<span>secret</span>', '<span class="spoiler">secret</span>', '').worstUnexplained).toBe('style')
    expect(judgeHtmlParity('<span>foo</span>', '<code>foo</code>', '').worstUnexplained).toBe('style')
  })

  it('preserves exact whitespace and line breaks inside <pre>', () => {
    const pv = '<pre class="bbcode-code"><code>  indented\n    more</code></pre>'
    const osu = '<pre>  indented\n    more</pre>'
    expect(judgeHtmlParity(pv, osu, '').match).toBe(true)

    const collapsed = '<pre>indented\nmore</pre>'
    const res = judgeHtmlParity(collapsed, osu, '')
    expect(res.match).toBe(false)
    expect(visibleLines(osu)).toEqual(['pre|{[]}  indented', 'pre|{[]}    more'])
  })

  it('compounds relative nested font-size percentages instead of overwriting them', () => {
    const nested = '<span style="font-size:150%;"><span style="font-size:50%;">hi</span></span>'
    const flat50 = '<span style="font-size:50%;">hi</span>'
    const flat75 = '<span style="font-size:75%;">hi</span>'
    expect(judgeHtmlParity(nested, flat50, '').worstUnexplained).toBe('style')
    expect(judgeHtmlParity(nested, flat75, '').match).toBe(true)
  })

  it('classifies reordered content as content (never spacing)', () => {
    const pv = '<div>second paragraph</div><div>first paragraph</div>'
    const osu = '<div>first paragraph</div><div>second paragraph</div>'
    const res = judgeHtmlParity(pv, osu, '')
    expect(res.match).toBe(false)
    expect(res.worstUnexplained).toBe('content')

    const inlineSwap = judgeHtmlParity('<span>beta alpha</span>', '<span>alpha beta</span>', '')
    expect(inlineSwap.worstUnexplained).toBe('content')
    expect(inlineSwap.windows[0].direction).toBe('reordered')
  })

  it('aligns arbitrary m-to-n line shifts with Myers diff without desyncing the rest of the page', () => {
    const pv = ['|a', '|x1', '|x2', '|tail1', '|tail2', '|tail3'].map(parseVisibleLine)
    const os = ['|a', '|y1', '|y2', '|y3', '|tail1', '|tail2', '|tail3'].map(parseVisibleLine)
    const windows = diffLinesMyers(pv, os)
    expect(windows).toHaveLength(1)
    expect(windows[0].pv.length).toBe(2)
    expect(windows[0].os.length).toBe(3)
    expect(windows[0].pvAt).toBe(1)
  })

  it('attributes known causes per-window so a [profile] never masks an unrelated bug on the same page', () => {
    const src = '[profile=2]peppy[/profile]\nunchanged line\nhello world'
    const pv = '<a class="user-name js-usercard" href="https://osu.ppy.sh/users/%40peppy">peppy</a><br>unchanged line<br>hello WRONG'
    const osu = '<a class="user-name js-usercard" href="https://osu.ppy.sh/users/2">peppy</a><br>unchanged line<br>hello world'
    const res = judgeHtmlParity(pv, osu, src)
    expect(res.windows).toHaveLength(2)
    expect(res.windows[0].knownCause).toBe('profile-name-resolution')
    expect(res.windows[1].knownCause).toBeNull()
    expect(res.unexplainedWindows).toHaveLength(1)
    expect(res.worstUnexplained).toBe('content')
  })

  it('cross-checks VNextDiagnosticsOverlay against real osu-web breakages in the golden', () => {
    const src = '[size=150][centre]\n[size=50]hi[/size]\n[/centre][/size]'
    const osuGolden = '<div class=\'bbcode\'><span style="font-size:150%;"></span><div class="bbcode__align-centre">[size=50]hi</div>[/size]</div>'
    const verdict = judgeDiagnosticsAgainstOsuGolden(src, osuGolden)
    expect(verdict.leakedKnownTags).toContain('size')
    expect(verdict.spanBlockWipes).toBe(1)
    expect(verdict.osuMissedLeak).toBe(false)
    expect(verdict.miliastryMissedLeak).toBe(false)
    expect(verdict.osuMissedSpanWipe).toBe(false)
    expect(verdict.miliastryMissedSpanWipe).toBe(false)
    expect(verdict.selfSuggestCount).toBe(0)
    expect(verdict.knownAsUnknownCount).toBe(0)
  })

  it('selects the worst-severity unexplained window rather than the first window', () => {
    const pv = '<br><div>same</div><div><img src="https://a.com/wrong.png"></div>'
    const osu = '<div>same</div><div><img src="https://a.com/right.png"></div>'
    const res = judgeHtmlParity(pv, osu, '')
    expect(res.windows.length).toBe(2)
    expect(res.windows[0].kind).toBe('spacing')
    expect(res.windows[1].kind).toBe('media')
    expect(res.worstUnexplained).toBe('media')
    expect(res.worstUnexplainedWindow?.kind).toBe('media')
    expect(res.worstUnexplainedWindow?.signature).toBe('media: img(1⇢1)')
  })

  it('expands Miliastry effects cleanly on export to osu! with zero leaked effect tags', () => {
    const src = '[heading][gradient=#6EE7C8,#C9F7EB]WELCOME[/gradient][/heading]\n[box=[gradient=#E6C47E,#99F6E4]Info[/gradient]]hi[/box]'
    const exported = exportMiliastryToOsu(src)
    expect(exported).not.toMatch(/\[\/?(?:gradient|rainbow|grow|sinewave|paint)(?:=|\])/i)
    expect(exported).toContain('[color=#')
    expect(exported).toContain('[heading]')
    expect(exported).toContain('[box=')
  })

  it('diffs RGBA pixel buffers accurately including height mismatches and heatmap generation', () => {
    const solid = (w: number, h: number, r: number, g: number, b: number) => {
      const buf = new Uint8Array(w * h * 4)
      for (let i = 0; i < w * h; i++) {
        buf[i * 4] = r
        buf[i * 4 + 1] = g
        buf[i * 4 + 2] = b
        buf[i * 4 + 3] = 255
      }
      return buf
    }
    const a = solid(4, 2, 20, 30, 40)
    const same = diffRawRgbaBuffers(a, 4, 2, solid(4, 2, 20, 30, 40), 4, 2)
    expect(same.diffPixels).toBe(0)
    expect(same.diffRatio).toBe(0)

    // Taller image B (4x3 vs 4x2): bottom 4 pixels must count as 100% diff.
    const taller = diffRawRgbaBuffers(a, 4, 2, solid(4, 3, 20, 30, 40), 4, 3, { buildHeatmap: true })
    expect(taller.diffPixels).toBe(4)
    expect(taller.totalPixels).toBe(12)
    expect(taller.heatmap?.length).toBe(12 * 4)
  })

  it('catches real browser layout regressions (height, overflow, media & imagemap link geometry)', () => {
    const base: PageLayoutTelemetry = {
      width: 900,
      height: 400,
      scrollWidth: 900,
      clientWidth: 900,
      hasHorizontalOverflow: false,
      media: [{ tag: 'img', cls: 'imagemap__image', src: 'https://a.com/m.png', href: '', x: 10, y: 20, w: 320, h: 140, display: 'inline' }],
      imagemapLinks: [{ tag: 'a', cls: 'imagemap__link', src: '', href: 'https://osu.ppy.sh', x: 42, y: 48, w: 96, h: 56, display: 'block' }],
      brokenImages: 0,
    }
    expect(diffLayoutTelemetry(base, base)).toEqual([])

    const shifted: PageLayoutTelemetry = {
      ...base,
      height: 430,
      hasHorizontalOverflow: true,
      imagemapLinks: [{ ...base.imagemapLinks[0], x: 60 }],
    }
    const kinds = diffLayoutTelemetry(shifted, base).map((i) => i.kind)
    expect(kinds).toContain('height-mismatch')
    expect(kinds).toContain('horizontal-overflow')
    expect(kinds).toContain('imagemap-link-geometry')
  })

  it('preserves first-chunk content inside large multi-chunk [box] containers starting with a newline', () => {
    const firstChunkLine = '[b]FIRST_CHUNK_MARKER[/b]\n'
    const filler = Array.from({ length: 120 }, (_, i) => `[b]item ${i}[/b] [url=https://osu.ppy.sh/users/${i}]u${i}[/url]`).join('\n')
    const src = `[box=Giant]\n${firstChunkLine}${filler}\n[/box]`
    const rev = vNextOsuRevision(src)
    const html = renderVNextOsuHtml(rev)
    expect(html).toContain('FIRST_CHUNK_MARKER')
    expect(html).toContain('item 0')
    expect(html).toContain('item 119')
  })

  it('roundtrips Folio DOM<->source offsets accurately past 6+ consecutive [img] tags', () => {
    const imgs = Array.from({ length: 8 }, (_, i) => `[img]https://a.test/${i}.png[/img]`).join('\n')
    const src = `${imgs}\n[b]After many images[/b]`
    const rev = vNextOsuRevision(src)
    const container = document.createElement('div')
    container.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, {
      theme: 'osu',
      revision: rev,
      folioMode: true,
      emitOccurrenceIds: true,
      emitNodeIds: true,
    })
    const targetOffset = src.indexOf('many') + 2
    const pt = domPointOfSourceOffsetVNext(rev, container, targetOffset)
    expect(pt).not.toBeNull()
    const back = sourceOffsetOfDomPointVNext(rev, container, pt!.node, pt!.offset)
    expect(back).toBe(targetOffset)
  })

  it('renders osu! audio inline, relative [img] URLs, and [list] preambles with bbcode__list-title', () => {
    const html = renderVNextOsuHtml(vNextOsuRevision(
      '[centre][audio]https://a.test/a.mp3[/audio][/centre]\n[img]/card?user=test[/img]\n[list]\npreamble\n[*]item\n[/list]',
    ))
    expect(html).toContain('<span class="bbcode-audio-player"')
    expect(html).not.toContain('<div class="bbcode-audio-player"')
    expect(html).toContain('src="/card?user=test"')
    expect(html).toContain('<ul class="bbcode__list-title"><li>')
    expect(html).toContain('preamble')
    expect(html).toContain('<li>item')
  })

  it('minimizes large failing BBCode documents to a 1-minimal repro via 3-stage ddmin', async () => {
    const tokens = tokenizeBBCodeForMinimize('[b]hi[/b]\n[size=150]x[/size]')
    expect(tokens).toEqual(['[b]', 'hi', '[/b]', '\n', '[size=150]', 'x', '[/size]'])

    const filler = Array.from({ length: 40 }, (_, i) => `[b]unrelated line ${i}[/b] with extra prose`).join('\n')
    const failingDoc = `${filler}\n[color=#ff0000]prefix [size=150][centre]boom[/centre][/size] suffix[/color]\n${filler}`

    const res = await minimizeBBCode(
      failingDoc,
      (candidate) => /\[size=150\].*\[centre\].*\[\/centre\].*\[\/size\]/s.test(candidate),
    )

    expect(res.minimized).toBe('[size=150][centre][/centre][/size]')
    expect(res.minimizedLength).toBeLessThan(40)
    expect(res.evaluations).toBeLessThanOrEqual(400)
  })

  it('re-pairs a demoted osu! single-line [url] when a mid-line newline is deleted incrementally', () => {
    const src = '[centre]\n\n[url=https://osu.ppy.sh/users/2]peppy[/url] | [url=https://osu.ppy.sh/users/3]bancho[/url]\n[/centre]'
    const cfg = { dialect: 'osu' as const, pairing: 'osu' as const, strictMode: false, tagRegistryVersion: 1 }
    const be = VNextSyntaxBackend.open(src, cfg)
    try {
      const mid = src.indexOf('peppy') + 2
      be.renderHtml({ theme: 'osu', folioMode: false })
      be.applyEdits([{ start: mid, end: mid, insertedText: 'XYZ' }])
      be.renderHtml({ theme: 'osu', folioMode: false })
      be.applyEdits([{ start: mid + 3, end: mid + 3, insertedText: '\n' }])
      be.renderHtml({ theme: 'osu', folioMode: false })
      be.applyEdits([{ start: mid, end: mid, insertedText: '[b]' }, { start: mid + 3, end: mid + 3, insertedText: '[/b]' }])
      be.renderHtml({ theme: 'osu', folioMode: false })
      be.applyEdits([{ start: mid, end: mid + 11, insertedText: '' }])

      const curSrc = be.store.current.source.slice(0, be.store.current.source.utf16Length)
      const incHtml = be.renderHtml({ theme: 'osu', folioMode: false })
      const fresh = VNextSyntaxBackend.open(curSrc, cfg)
      try {
        expect(incHtml).toBe(fresh.renderHtml({ theme: 'osu', folioMode: false }))
        expect(incHtml).toContain('<a href="https://osu.ppy.sh/users/2"')
      } finally {
        fresh.dispose()
      }
    } finally {
      be.dispose()
    }
  })

  it('escalates cleanly when deleting a balanced [b]...[/b] inside an enclosing osu! [b] container', () => {
    const src = '[b][centre]Peak : 100\n[box=Specs]Case : Black\n[/b][/box][/centre]'
    const cfg = { dialect: 'osu' as const, pairing: 'osu' as const, strictMode: false, tagRegistryVersion: 1 }
    const be = VNextSyntaxBackend.open(src, cfg)
    try {
      const mid = src.indexOf('Peak') + 2
      be.renderHtml({ theme: 'osu', folioMode: false })
      be.applyEdits([{ start: mid, end: mid, insertedText: 'XYZ' }])
      be.applyEdits([{ start: mid + 3, end: mid + 3, insertedText: '\n' }])
      be.applyEdits([{ start: mid, end: mid, insertedText: '[b]' }, { start: mid + 3, end: mid + 3, insertedText: '[/b]' }])
      be.applyEdits([{ start: mid, end: mid + 11, insertedText: '' }])

      const curSrc = be.store.current.source.slice(0, be.store.current.source.utf16Length)
      const incHtml = be.renderHtml({ theme: 'osu', folioMode: false })
      const fresh = VNextSyntaxBackend.open(curSrc, cfg)
      try {
        expect(incHtml).toBe(fresh.renderHtml({ theme: 'osu', folioMode: false }))
      } finally {
        fresh.dispose()
      }
    } finally {
      be.dispose()
    }
  })
})
