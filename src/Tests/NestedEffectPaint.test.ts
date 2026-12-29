import { describe, it, expect } from 'vitest'
import { createDocumentRevision } from '../VNext/DocumentRevision'
import { renderVNextDocumentHtml } from '../VNext/VNextRenderer'
import { exportVNextBBCode } from '../VNext/VNextExporter'

const html = (src: string) => {
  const r = createDocumentRevision(src)
  return renderVNextDocumentHtml(r.syntax, r.source)
}
const osu = (src: string) => {
  const r = createDocumentRevision(src)
  return exportVNextBBCode(r.syntax, r.source, { target: 'osu' })
}

describe('an effect with tags inside it', () => {
  it('renders the inner tags instead of painting their source', () => {
    const out = html('[gradient=#FF0000,#0000FF]ab[b]cd[/b]ef[/gradient]')
    expect(out).not.toContain('[b]')
    expect(out).not.toContain('>[<')
    expect(out).toContain('<strong><span style="color:#990066">c</span><span style="color:#660099">d</span></strong>')
  })

  it('paints the same colours the osu! export writes', () => {
    const src = '[gradient=#FF0000,#0000FF][b]abcdef[/b][/gradient]'
    const preview = [...html(src).matchAll(/color:(#[0-9A-F]{6})/g)].map((m) => m[1])
    const exported = [...osu(src).matchAll(/\[color=(#[0-9A-F]{6})\]/g)].map((m) => m[1])
    expect(preview).toEqual(exported)
    expect(preview).toHaveLength(6)
  })

  it('lets an inner [color] win, in the preview and in the export', () => {
    const src = '[gradient=#FF0000,#0000FF]ab[color=#00FF00]cd[/color]ef[/gradient]'
    expect(html(src)).toContain('<span style="color:#00FF00;">cd</span>')
    // osu! deletes the text of a [color] nested in another.
    expect(osu(src)).toContain('[color=#00FF00]cd[/color]')
    expect(osu(src)).toContain('[color=#3300CC]e[/color]')
  })

  it('splits a [color] around an effect so osu! never sees one [color] inside another', () => {
    for (const effect of ['[gradient=#FF0000,#0000FF]x[/gradient]', '[rainbow]xy[/rainbow]', '[grow]xy[/grow]']) {
      const out = osu(`[color=#00FF00]a${effect}b[/color]`)
      expect(out, out).not.toMatch(/\[color=[^\]]*\](?:(?!\[\/color\]).)*\[color=/)
      expect(out).toMatch(/^\[color=#00FF00\]a\[\/color\]/)
      expect(out).toMatch(/\[color=#00FF00\]b\[\/color\]$/)
    }
    // grow sizes the letters without colouring them: they keep the outer colour.
    expect(osu('[color=#00FF00][grow]xy[/grow][/color]')).toMatch(/^\[color=#00FF00\]\[size=\d+\]xy?\[\/size\]\[\/color\]/)
  })

  it('splits a [color] around another [color], keeping the nearest', () => {
    expect(osu('[color=#00FF00]a[color=#FF0000]b[/color]c[/color]')).toBe(
      '[color=#00FF00]a[/color][color=#FF0000]b[/color][color=#00FF00]c[/color]',
    )
  })

  it('wraps verbatim content whole when it splits a [color]', () => {
    const out = osu('[color=#00FF00][url]https://a.b/[/url][rainbow]x[/rainbow][/color]')
    expect(out).toContain('[color=#00FF00][url]https://a.b/[/url][/color]')
  })

  it('leaves a [color] with nothing colourful inside it as one tag', () => {
    expect(osu('[color=#00FF00]a[b]b[/b][/color]')).toBe('[color=#00FF00]a[b]b[/b][/color]')
  })

  it('previews [paint] like it exports it', () => {
    const src = '[paint=cols=2;rows=1;pal=FF0000,0000FF;map=12]ab[b]cd[/b]ef[/paint]'
    const preview = [...html(src).matchAll(/color:(#[0-9A-F]{6})/g)].map((m) => m[1])
    const exported = [...osu(src).matchAll(/\[color=(#[0-9A-F]{6})\]/g)].map((m) => m[1])
    expect(preview.length).toBeGreaterThan(0)
    expect(preview).toEqual(exported)
  })

  it('keeps the colour and the size of effects nested either way round', () => {
    for (const src of [
      '[gradient=#FF0000,#0000FF][grow=min=50;max=150]ab[/grow][/gradient]',
      '[grow=min=50;max=150][gradient=#FF0000,#0000FF]ab[/gradient][/grow]',
    ]) {
      expect(html(src), src).toMatch(
        /<span style="color:#FF0000;font-size:\d+%">a<\/span><span style="color:#0000FF;font-size:\d+%">b<\/span>/,
      )
      expect(osu(src), src).toMatch(/\[size=\d+\]/)
      expect(osu(src), src).toContain('[color=#0000FF]')
    }
  })

  it('lets a [size] inside [grow] multiply it, as published pages already do', () => {
    expect(html('[grow=min=50;max=150][size=150]ab[/size][/grow]')).toMatch(/font-size:\s?150%[^>]*>(<[^>]*>)*<span style="font-size:\d+%">a/)
  })

  it('keeps tag-free effects on their single-pass path', () => {
    expect(html('[gradient=#FF0000,#0000FF]ab[/gradient]')).toContain(
      '<span style="color:#FF0000">a</span><span style="color:#0000FF">b</span>',
    )
  })
})
