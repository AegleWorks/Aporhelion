import { describe, it, expect } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'

describe('BBCodeExporter.export overrides apply to that call only', () => {
  it('a per-call target does not stick to the instance', () => {
    const model = new BBCodeDocumentModel({ source: '[gradient=#ff0000,#0000ff]ab[/gradient]' })
    const exporter = new BBCodeExporter(model.tagRegistry)
    const first = exporter.export(model.redRoot!)
    expect(exporter.export(model.redRoot!, 'miliastry')).not.toBe(first)
    expect(exporter.export(model.redRoot!)).toBe(first)
  })

  it('setTarget is still the persistent setter', () => {
    const model = new BBCodeDocumentModel({ source: '[gradient=#ff0000,#0000ff]ab[/gradient]' })
    const exporter = new BBCodeExporter(model.tagRegistry)
    const miliastry = exporter.export(model.redRoot!, 'miliastry')
    exporter.setTarget('miliastry')
    expect(exporter.export(model.redRoot!)).toBe(miliastry)
  })

  it('flattens canonical source even when serialization can reuse it', () => {
    const source = '[b]A[b]B[/b]C[/b]'
    const model = new BBCodeDocumentModel({ source, dialect: 'miliastry', autoAnalyze: false })
    const exporter = new BBCodeExporter(model.tagRegistry, 'osu')
    expect(exporter.export(model.redRoot!, { source })).toBe('[b]ABC[/b]')
    expect(exporter.export(model.redRoot!, { target: 'lyne', source })).toBe(source)
  })

  it('exports supported resident hex colors without materializing Red children', () => {
    const source = '[B][COLOR=#FC4]paint 😀[/COLOR][/B]\r\n\r\n[color=#FF005588]accent[/color]\n\n'.repeat(170)
    const resident = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const reference = new BBCodeDocumentModel({ source, incremental: false, autoAnalyze: false })
    const exporter = new BBCodeExporter(resident.tagRegistry)
    for (const target of ['osu', 'miliastry', 'lyne'] as const) {
      expect(exporter.export(resident.redRoot!, target, { source })).toBe(exporter.export(reference.redRoot!, target, { source }))
    }
    expect(resident.redRoot!.redTree).not.toHaveProperty('realized')
  })

  it('expands effects from rows with the same newlines, nested formatting, sizing and tokens as the registry', () => {
    const line = '[gradient=#fa00aa,#00aaff;axis=line]Ñ $part\r\n日本語[/gradient]\n' +
      '[grow=from=50;to=120]text 😀[/grow]\n' +
      '[gradient=#000000,#ffffff][b][size=150]ab[/size][/b]\n[u]c $part[/u][/gradient]\n' +
      '[gradient=#000000,#ffffff]a[img]https://x.test/i.png[/img][grow=from=50;to=120]bc[/grow]d[/gradient]\n' +
      '[gradient=#000000,#ffffff][color=#fa00aa]a[/color][code][b]raw[/b][/code][url=https://x.test/a]link[/url]z[/gradient]\n' +
      '[gradient=#000000,#ffffff]ab[imagemap]https://x.test/i.png\n0 0 10 10 https://x.test/a Label[/imagemap]cd[/gradient]\n\n'
    const source = line.repeat(330)
    const resident = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const reference = new BBCodeDocumentModel({ source, incremental: false, autoAnalyze: false })
    const exporter = new BBCodeExporter(resident.tagRegistry)
    const tokens = { variables: { part: 'Expanded' } }
    for (const target of ['osu', 'lyne'] as const) {
      expect(exporter.export(resident.redRoot!, target, { source, tokens, resolveTokens: true }))
        .toBe(exporter.export(reference.redRoot!, target, { source, tokens, resolveTokens: true }))
    }
    expect(resident.redRoot!.redTree).not.toHaveProperty('realized')
  })

  it('serializes effects in title slots, raw blocks and short-form links from resident syntax', () => {
    const part = '[box=[gradient=#000000,#ffffff]Title $part[/gradient]][url]https://x.test[/url]\n' +
      '[code]\n[b]not markup[/b]\n[/code]\n' +
      '[imagemap]https://x.test/i.png\n0 0 10 10 https://x.test/a Label[/imagemap][/box]\n\n'
    const source = part.repeat(300)
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const baseline = new BBCodeDocumentModel({ source, incremental: false, autoAnalyze: false })
    const opts = { source, tokens: { variables: { part: 'Expanded' } }, resolveTokens: true }
    const exporter = new BBCodeExporter(model.tagRegistry)
    for (const target of ['osu', 'miliastry', 'lyne'] as const) {
      expect(exporter.export(model.redRoot!, target, opts)).toBe(exporter.export(baseline.redRoot!, target, opts))
    }
    expect(model.redRoot!.redTree).not.toHaveProperty('realized')
  })
})
