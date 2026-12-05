import { describe, expect, it, vi } from 'vitest'
import { BBCodeDocumentModel, captureBBCodePagesForSave } from '../BBCode/BBCodeDocumentModel'
import * as nativeParser from '../BBCode/NativeBBCodeSyntax'
import {
  compileBBCodePages, compileLiteralBBCodePages, isPagedBBCode, nativeMetadataPages, offsetInBBCodePages,
  openBBCodePages, pageCheckpoints,
} from '../BBCode/BBCodePages'
import { parseTokensToGreen, type RootParseCheckpoint } from '../BBCode/Parser'
import { createBBCodeScanner } from '../Lexer/BBCodeLexer'
import type { GreenNode } from '../Syntax/GreenNode'
import { SourceText } from '../Source/SourceText'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { frameIndex } from '../BBCode/FrameCheckpoints'
import { residentSyntaxFor } from '../Syntax/ResidentSyntax'

function syntax(node: GreenNode): unknown {
  return [node.kind, node.text, node.width, node.leadingWidth, node.trailingWidth, node.children.map(syntax)]
}

describe('compiled BBCode pages', () => {
  it.each([1, 2] as const)('opens native metadata written with format %d', format => {
    const source = '[color=#aabbee]Old[/color]'
    const compiled = compileBBCodePages(source, 'miliastry', { preferNative: true })!
    const common = { plain: false, autoClosed: compiled.native!.autoClosed }
    const tables = { texts: ['=#aabbee'], textRows: Uint32Array.of(2, 0), flagOverrides: new Uint32Array(), branches: [], frames: [] }
    const metadata = new Map(compiled.residentSyntax!.pages.map(({ page, from, to, firstRow }) => {
      const slot = 2 - firstRow + from
      const own = slot >= from && slot < to
      return [page.id, { ...tables, texts: own ? tables.texts : [], textRows: own ? Uint32Array.of(slot, 0) : new Uint32Array() }]
    }))
    const legacy = { ...compiled, native: format === 1 ? { format, ...common, ...tables }
      : { format, ...common, metadata } }
    const opened = openBBCodePages(legacy, source, 'miliastry')!
    expect(opened._hash).toBe(openBBCodePages(compiled, source, 'miliastry')!._hash)
    expect(opened.childAt(0)?.childAt(0)?.text).toBe('=#aabbee')
  })

  it('saves a live edited revision and reopens its pages without invoking the native parser', () => {
    const body = 'A [b]word[/b] [i]text[/i] 😀\r\n'.repeat(520)
    const source = '[box=Title]\n' + body + '[/box]\n\n[quote]Trailing[/quote]'
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const edit = source.indexOf('word', 4900)
    model.applyChange({ start: edit, end: edit + 4, text: '[u]Change[/u]' })
    const revision = model.captureResidentRevision()!
    const save = captureBBCodePagesForSave(model.redRoot!, model.source, 'miliastry')!
    const parse = vi.spyOn(nativeParser, 'parseNativeBBCode').mockImplementation(() => {
      throw new Error('The saved revision must already be parsed')
    })
    try {
      const pages = save()!
      expect(pages.residentSyntax).toBe(revision.syntax)
      const reopened = new BBCodeDocumentModel({ source: model.source, compiledPages: structuredClone(pages), autoAnalyze: false })
      expect(syntax(reopened.greenRoot!)).toEqual(syntax(model.greenRoot!))
      expect(new HTMLRenderer({ idMode: 'none' }).render(reopened.redRoot!))
        .toBe(new HTMLRenderer({ idMode: 'none' }).render(model.redRoot!))
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })

  it('rebases a retained wide branch and its sparse attributes and checkpoints on save', () => {
    const body = 'A [color=#ff0044]word[/color] 😀\n'.repeat(700)
    const source = '[quote]First[/quote]\n\n[box=Retained]' + body + '[/box]'
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const start = source.indexOf('First')
    model.applyChange({ start, end: start + 'First'.length, text: 'A [i]larger[/i] beginning' })
    const saved = captureBBCodePagesForSave(model.redRoot!, model.source, 'miliastry')!()!
    const reopened = new BBCodeDocumentModel({ source: model.source, compiledPages: structuredClone(saved), autoAnalyze: false })
    const fresh = new BBCodeDocumentModel({ source: model.source, autoAnalyze: false })
    expect(reopened.greenRoot!._hash).toBe(fresh.greenRoot!._hash)
    const offset = model.source.lastIndexOf('word')
    expect(reopened.redRoot!.findNodeAtOffset(offset)?.parent?.text).toBe('=#ff0044')
    const text = '[i]change[/i]'
    reopened.applyChange({ start: offset, end: offset + 4, text })
    fresh.applyChange({ start: offset, end: offset + 4, text })
    expect(reopened.greenRoot!._hash).toBe(fresh.greenRoot!._hash)
  })

  it('uses tagged resident rows for canonical export and read-only HTML', () => {
    const source = '[B][i]Safe & <a>[/i][/B] 😀\r\n\r\n'.repeat(620)
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const reference = new BBCodeDocumentModel({ source, autoAnalyze: false })
    for (const target of ['osu', 'miliastry', 'lyne'] as const) {
      const exporter = new BBCodeExporter({ target })
      expect(exporter.export(model.redRoot!, { source })).toBe(exporter.export(reference.redRoot!))
    }
    const renderer = new HTMLRenderer({ idMode: 'none' })
    expect(model.toHTML(renderer)).toBe(renderer.render(reference.redRoot!))
    expect(model.redRoot!.redTree).not.toHaveProperty('realized')
  })

  it('renders hexadecimal color with nested formatting directly from tagged rows', () => {
    const source = '[Color=#AbC123][i]A 😀[/i]\r\n[b]B[/b][/color]\n\n'.repeat(420)
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const reference = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const renderer = new HTMLRenderer({ idMode: 'none' })
    expect(model.toHTML(renderer)).toBe(renderer.render(reference.redRoot!))
    expect(model.redRoot!.redTree).not.toHaveProperty('realized')
  })

  it('projects native rows with exact text, flags and frame checkpoints', () => {
    const body = 'A 😀 [b]word[/b] [B]Mixed case[/B] [url=x]body[/url] $token\r\n'.repeat(620)
    const source = '[box= Spaced [b]title[/b] ' + 'wide '.repeat(60) + '\ud800]' + body + '[/box]\r\n\r\n' +
      '[quote=who]crossed [i]here[/quote]\r\n[/i][br][code]x\r[zz][/code]tail\ud800'
    const compiled = compileBBCodePages(source, 'miliastry', { preferNative: true })!
    const pages = structuredClone(compiled)
    expect(pages.native?.format).toBe(3)
    const metadata = [...nativeMetadataPages(pages).values()]
    expect(metadata.some(page => page.branches.length > 0)).toBe(true)
    expect(metadata.some(page => page.sourceTexts?.length)).toBe(true)
    expect(metadata.some(page => page.wideSourceTexts?.length)).toBe(true)
    expect(pages.mixed).toBeUndefined()
    expect(metadata.flatMap(page => page.texts)).not.toContain('A 😀 ')
    const resident = pages.residentSyntax!
    expect(openBBCodePages({ ...pages, residentSyntax: { ...resident, pages: resident.pages.slice(0, -1) } }, source, 'miliastry'))
      .toBeUndefined()
    const marks: RootParseCheckpoint[] = []
    const full = parseTokensToGreen(createBBCodeScanner(source), source, {
      dialect: 'miliastry', frameCheckpoints: true,
      parseStateOut: { stackDepthAtEnd: 0, endAutoClosed: null, rootCheckpoints: marks },
    })
    const reopened = new BBCodeDocumentModel({ source, compiledPages: pages, autoAnalyze: false })
    const root = reopened.greenRoot!
    expect(isPagedBBCode(root)).toBe(true)
    expect(residentSyntaxFor(reopened.redRoot!)).toBe(resident)
    expect(pageCheckpoints(pages)).toEqual(marks)
    function details(node: GreenNode): unknown {
      const frame = frameIndex(node)
      return [node.kind, node.text, node.width, node.leadingWidth, node.trailingWidth, node.syntaxFlags,
        frame?.tag, frame?.points && Array.from({ length: frame.points.count }, (_, i) => frame.points!.at(i)),
        node.children.map(details)]
    }
    expect(details(root)).toEqual(details(full))
    const edit = source.indexOf('word', 10000) + 2
    reopened.applyChange({ start: edit, end: edit, text: '[u]changed[/u]' })
    const fresh = new BBCodeDocumentModel({ source: reopened.source, autoAnalyze: false, incremental: false })
    expect(syntax(reopened.greenRoot!)).toEqual(syntax(fresh.greenRoot!))
    expect(new BBCodeExporter().export(reopened.redRoot!)).toBe(new BBCodeExporter().export(fresh.redRoot!))
  })

  it('starts a new wide tagged document with resident pages and keeps them through editing and undo', () => {
    const line = 'Row [b]Same[/b] tail\r\n'
    const source = '[box=Title]\n' + line.repeat(1100) + '[/box]'
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const before = model.captureResidentRevision()!
    expect(isPagedBBCode(model.greenRoot!)).toBe(true)
    const start = source.indexOf('Same') + 500 * line.length
    model.applyChange({ start, end: start + 4, text: '[i]Same[/i]' })
    const edited = model.captureResidentRevision()!
    expect(edited.syntax.pages.at(-1)!.page).toBe(before.syntax.pages.at(-1)!.page)
    const full = new BBCodeDocumentModel({ source: model.source, autoAnalyze: false, incremental: false })
    expect(model.greenRoot!._hash).toBe(full.greenRoot!._hash)
    expect(model.restoreResidentRevision(before)).toBeDefined()
    expect(model.source).toBe(source)
    expect(model.captureResidentRevision()?.syntax).toBe(before.syntax)
  })

  it('opens a native index above the old 128 Ki row ceiling', () => {
    const source = '[box=Wide]\n' + 'Row [b]Same[/b] tail\n'.repeat(28000) + '[/box]'
    const pages = compileBBCodePages(source, 'miliastry', { preferNative: true })!
    expect(pages.residentSyntax!.rowCount).toBeGreaterThan(128 * 1024)
    expect(pages.native).toBeDefined()
    const model = new BBCodeDocumentModel({ source, compiledPages: structuredClone(pages), autoAnalyze: false })
    const tail = source.lastIndexOf('Same') + 1
    expect(model.redRoot!.findNodeAtOffset(tail)?.text).toBe('Same')
    expect(isPagedBBCode(model.greenRoot!)).toBe(true)
  })

  it.each(['\r', '\r\n'])('exports literal %j from resident pages without realizing Red children', newline => {
    const source = ('Plain 😀 literal' + newline + newline + 'Another line' + newline).repeat(500)
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const root = model.redRoot!
    expect(new BBCodeExporter().export(root, { source })).toBe(source.replace(/\r\n?/g, '\n'))
    expect(root.redTree).not.toHaveProperty('realized')
  })

  it('renders and analyzes literal pages without realizing their Red children', () => {
    const source = '<Plain & `text`> 😀 $token\r\n\r\nLine\r\n'.repeat(500)
    const renderer = new HTMLRenderer({ idMode: 'none' })
    const document = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const reference = new BBCodeDocumentModel({ source, autoAnalyze: false })
    expect(document.toHTML(renderer)).toBe(renderer.render(reference.redRoot!))
    const analysis = document.analyze()
    expect(analysis.diagnostics.items).toEqual(reference.analyze().diagnostics.items)
    expect(analysis.nodesAnalyzed).toBe(document.captureResidentRevision()!.syntax.rowCount)
    expect(document.redRoot!.redTree).not.toHaveProperty('realized')
  })

  it('recovers distant crossed closures after editing a tag in a native revision', () => {
    const line = 'Content [i]still formatted[/i] 😀\n'
    const source = '[box=Title]\n[b]Hello\n[color=#ffffff]' + line.repeat(700) +
      'World[/b]\nExample[/color]\n[/box]\n\n[quote]Final[/quote]'
    const model = new BBCodeDocumentModel({
      source, autoAnalyze: false, compiledPages: structuredClone(compileBBCodePages(source, 'miliastry', { residentSyntax: true })!),
    })
    const exporter = new BBCodeExporter()
    const renderer = new HTMLRenderer({ idMode: 'none' })
    const compareWithFull = (exactSource: string) => {
      const full = new BBCodeDocumentModel({ source: exactSource, autoAnalyze: false, incremental: false })
      expect(model.source).toBe(exactSource)
      expect(syntax(model.greenRoot!)).toEqual(syntax(full.greenRoot!))
      expect(renderer.render(model.redRoot!)).toBe(renderer.render(full.redRoot!))
      expect(exporter.export(model.redRoot!)).toBe(exporter.export(full.redRoot!))
    }
    compareWithFull(source)
    const start = source.indexOf('[b]')
    model.applyChange({ start, end: start + 3, text: '[u]' })
    compareWithFull(source.slice(0, start) + '[u]' + source.slice(start + 3))
    model.applyChange({ start, end: start + 3, text: '[b]' })
    compareWithFull(source)
  })

  it.each([
    'Words with ] and á 🖤\r\n\r\n\r\nMore\rMixed\n\n',
    '\r\n\r\n[notice][box]crossed[/notice]\n\n[/box]\n[b]bold[/b] and [url=https://example.test]link[/url]\n',
  ])('round-trips syntax and checkpoints for %j', paragraph => {
    const source = '\r\n\n' + paragraph.repeat(450) + 'tail\ud800\n\n'
    const points: RootParseCheckpoint[] = []
    const reference = parseTokensToGreen(createBBCodeScanner(source), source, {
      dialect: 'miliastry',
      parseStateOut: { rootCheckpoints: points, stackDepthAtEnd: 0, endAutoClosed: null },
    })
    const compiled = compileBBCodePages(source, 'miliastry')!
    expect(compiled).toBeDefined()
    const pages = structuredClone(compiled)
    expect(pageCheckpoints(pages)).toEqual(points)
    expect(openBBCodePages(pages, source, 'miliastry')).toBeDefined()
    const lines = new SourceText(source)
    for (const line of [0, 63, 64, 65, 205, lines.lineCount - 2, lines.lineCount + 100]) {
      expect(offsetInBBCodePages(pages, source, 'miliastry', line, 2)).toBe(lines.offsetAt(line, 2))
    }
    const document = new BBCodeDocumentModel({ source, compiledPages: pages, autoAnalyze: false })
    expect(isPagedBBCode(document.greenRoot!)).toBe(true)
    expect(syntax(document.greenRoot!)).toEqual(syntax(reference))
    const renderer = new HTMLRenderer({ idMode: 'none' })
    const offset = source.lastIndexOf('tail')
    expect(document.redRoot!.findNodeAtOffset(offset + 1)?.range.start).toBe(offset)
    const change = { start: paragraph.length * 200 + 6, end: paragraph.length * 200 + 9, text: '[u]x[/u]' }
    const next = source.slice(0, change.start) + change.text + source.slice(change.end)
    document.applyChange(change, 'local', next)
    const fresh = new BBCodeDocumentModel({ source: next, autoAnalyze: false })
    expect(syntax(document.greenRoot!)).toEqual(syntax(fresh.greenRoot!))
    expect(renderer.render(document.redRoot!)).toBe(renderer.render(fresh.redRoot!))
  })

  it('reparses a sidecar for another revision, dialect, or format', () => {
    const source = '[b]Word[/b]\n\n'.repeat(800)
    const compiled = compileBBCodePages(source, 'miliastry')!
    expect(compileLiteralBBCodePages(source, 'miliastry')).toBeUndefined()
    for (const options of [
      { source: source.replace('Word', 'Edit'), compiledPages: compiled },
      { source, compiledPages: compiled, dialect: 'osu' as const },
      { source, compiledPages: { ...compiled, format: -1 } },
      { source, compiledPages: { ...compiled, directory: new Uint32Array(7) } },
    ]) {
      const document = new BBCodeDocumentModel({ ...options, autoAnalyze: false })
      expect(isPagedBBCode(document.greenRoot!)).toBe(false)
      expect(document.greenRoot!.width).toBe(options.source.length)
    }
  })

  it('restarts inside deep lists and preserves the untouched branch and its Red identity', () => {
    let source = '[list][*]'.repeat(2500) + 'tail'
    const document = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const anchor = source.length / 4 | 0
    const id = document.redRoot!.findNodeAtOffset(anchor)!.id
    document.analyze()
    for (let i = 0; i < 10; i++) {
      const at = Math.floor(source.length / 2) + i
      source = source.slice(0, at) + 'q' + source.slice(at)
      document.applyTextUpdate(source)
      expect(document.lastReparsePath).toBe('incremental')
      const reference = parseTokensToGreen(createBBCodeScanner(source), source)
      expect(document.greenRoot!._hash).toBe(reference._hash)
      expect(document.redRoot!.findNodeAtOffset(anchor)!.id).toBe(id)
      expect(document.redRoot!.findNodeAtOffset(at)!.range.start).toBeLessThanOrEqual(at)
    }
    const fresh = new BBCodeDocumentModel({ source, autoAnalyze: false, incremental: false })
    const diagnostics = (model: BBCodeDocumentModel) => model.analyze().diagnostics.items
      .map(item => [item.code, item.range, item.severity])
    expect(diagnostics(document)).toEqual(diagnostics(fresh))
    const renderer = new HTMLRenderer({ idMode: 'none' })
    expect(renderer.render(document.redRoot!)).toBe(renderer.render(fresh.redRoot!))

    // A previously unknown opener can become a real list tag again.
    const unknown = /\[[a-z]*q[a-z]*\]/.exec(source)!
    const start = unknown.index + 1
    const end = unknown.index + unknown[0].length - 1
    document.applyChange({ start, end, text: 'list' })
    const retagged = parseTokensToGreen(createBBCodeScanner(document.source), document.source)
    expect(document.greenRoot!._hash).toBe(retagged._hash)
  })

  it('hydrates only nearby records inside a persisted wide quote and preserves its checkpoints', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `paragraph ${i} [b]text[/b]\n`).join('')
    const source = `[quote]${lines}[/quote]`
    const pages = compileBBCodePages(source, 'miliastry')!
    const accessed = new Set<number>()
    const records = new Proxy(pages.mixed!.pages, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) accessed.add(Number(key))
        return Reflect.get(target, key, receiver)
      },
    })
    const document = new BBCodeDocumentModel({
      source, compiledPages: { ...pages, mixed: { ...pages.mixed!, pages: records } }, autoAnalyze: false,
    })
    const at = source.indexOf('paragraph 2000') + 3
    expect(document.redRoot!.findNodeAtOffset(at)!.text).toContain('paragraph 2000')
    expect(accessed.size).toBeGreaterThan(0)
    // Debug validation intentionally walks the complete tree on every open.
    if (process.env.QUASAR_VALIDATE_TREES !== '1') expect(accessed.size).toBeLessThan(8)
    document.applyChange({ start: at, end: at, text: 'q' })
    expect(document.lastReparsePath).toBe('incremental')
    const reference = parseTokensToGreen(createBBCodeScanner(document.source), document.source)
    expect(document.greenRoot!._hash).toBe(reference._hash)
  })

  it('splits a long run of blank CRLF lines and extends the new paragraph locally', () => {
    const source = '\r\n'.repeat(6500)
    const document = new BBCodeDocumentModel({ source, autoAnalyze: false })
    document.applyChange({ start: 6500, end: 6500, text: 'q' })
    expect(document.lastReparseWindow).toEqual({ start: 6500, end: 6503 })
    document.applyChange({ start: 6501, end: 6501, text: ' word' })
    expect(document.lastReparseWindow).toEqual({ start: 6500, end: 6506 })
    const reference = parseTokensToGreen(createBBCodeScanner(document.source), document.source)
    expect(document.greenRoot!._hash).toBe(reference._hash)
  })

  it('restores the diagnostic ranges from each analyzed revision and invalidates them when rules change', () => {
    const paragraph = 'A literal paragraph to make the document wide.\n\n'
    const cut = paragraph.repeat(450)
    const tail = paragraph.repeat(250) + '[unexpected]text[/unexpected]'
    const source = paragraph.repeat(100) + cut + tail
    const start = paragraph.length * 100
    const next = source.slice(0, start) + tail
    const undo = { start, end: start, text: cut }
    const redo = { start, end: start + cut.length, text: '' }
    const document = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const before = document.analyze()
    expect(before.diagnostics.items.length).toBeGreaterThan(0)
    document.applyChange(redo, 'local', next)
    const after = document.analyze()
    expect(after.diagnostics.items.length).toBeGreaterThan(0)
    expect(after.diagnostics.items[0].range!.start).toBe(before.diagnostics.items[0].range!.start - cut.length)
    document.applyChange(undo, 'local', source)
    expect(document.lastReparsePath).toBe('revision_replay')
    expect(document.hasRestoredDiagnostics).toBe(true)
    expect(document.analyze()).toBe(before)
    const nodeDiagnostics: unknown[] = []
    document.redRoot!.walk(node => { nodeDiagnostics.push(...node.diagnostics) })
    expect(nodeDiagnostics).toContain(before.diagnostics.items[0])
    document.applyChange(redo, 'local', next)
    expect(document.analyze()).toBe(after)
    document.semanticAnalyzer.dialect = 'osu'
    document.applyChange(undo, 'local', source)
    expect(document.hasRestoredDiagnostics).toBe(false)
    expect(document.analyze()).not.toBe(before)
  })
})
