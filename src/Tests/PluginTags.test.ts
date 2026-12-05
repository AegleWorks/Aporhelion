import { describe, it, expect } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { PluginAPI } from '../Plugins/PluginAPI'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import type { RedNode } from '../Syntax/RedNode'
import type { NodeKind } from '../Types/core'
import type { TagDefinition } from '../Model/TagRegistry'
import { createDiagnostic } from '../Types/diagnostics'
import { captureResidentMove, residentOccurrenceId, restoreResidentMove } from '../Syntax/ResidentSyntax'

/**
 * A plugin tag must live the FULL life of a tag: lex → parse → tree → render
 * → export → re-parse. Before `ParseOptions.extraTags`, a registered tag
 * could render and export but never parse — the parser turned it into
 * literal text, so the rest of the pipeline had nothing to work with. The
 * platform's plugin promise starts at the parser or it doesn't start.
 */

function findKind(root: RedNode, kind: string): RedNode | null {
  let found: RedNode | null = null
  root.walk(n => {
    if (!found && n.kind === kind) found = n
  })
  return found
}

const blurTag: TagDefinition = {
  name: 'blur',
  kind: 'blur' as NodeKind,
  label: 'Blur',
  category: 'text',
  isInline: true,
  isSelfClosing: false,
  canHaveChildren: true,
  toRenderNode: (ctx) => ({
    kind: 'blur',
    text: '',
    children: [{ kind: 'text', text: `⟦blur⟧${ctx.visitChildren(ctx.node)}⟦/blur⟧`, children: [], props: {} }],
    props: {},
  }),
}

const wiggleTag: TagDefinition = {
  name: 'wiggle',
  kind: 'wiggle' as NodeKind,
  label: 'Wiggle',
  isInline: true,
  isSelfClosing: false,
  canHaveChildren: true,
}

describe('plugin tags — full pipeline', () => {
  it('recomputes ancestry after a certified move and revision restore while preserving occurrence identity', () => {
    const copy = '[b]Same[/b]'
    const source = `[quote]Intro ${copy}[/quote]\n\n[box=Here]Before ${copy} after[/box]`
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const api = new PluginAPI(model)
    const before = model.captureResidentRevision()!
    const start = source.indexOf(copy)
    const move = captureResidentMove(model.redRoot!, start, start + copy.length)!
    const movingId = residentOccurrenceId(move.syntax, move.row)
    api.registerPlugin({ name: 'box-context', version: '1.0.0' }, {
      residentValidators: [{
        code: 'box-context',
        kinds: ['bold'],
        validate(node, context) {
          if (![...context.ancestors(node.row)].some(parent => parent.kind === 'box')) return null
          const [label] = context.children(node.row)
          return createDiagnostic('box-context', 'Box content', 'warning', {
            range: { start: label.start, end: label.end }, data: { id: node.id },
          })
        },
      }],
    })
    const findings = () => model.analyze().diagnostics.warnings.filter(diagnostic => diagnostic.code === 'box-context')
    const initial = findings()
    expect(initial).toHaveLength(1)
    expect(initial[0].data).toMatchObject({ id: expect.any(String) })
    expect(initial[0].data).not.toMatchObject({ id: movingId })
    model.applyChange({ start, end: start + copy.length, text: '' })
    const destination = model.source.indexOf(' after')
    model.applyChange({ start: destination, end: destination, text: copy })
    expect(restoreResidentMove(model.redRoot!, move, destination)).toBe(true)
    expect(findings()).toMatchObject([{ data: initial[0].data }, {
      range: { start: destination + 3, end: destination + 7 }, data: { id: movingId },
    }])
    expect(model.restoreResidentRevision(before)).toBeDefined()
    expect(findings()).toEqual(initial)
  })

  it('runs a native validator through PluginAPI without materializing Red children', () => {
    const source = 'Accept a paragraph with text 😀.\n\n'.repeat(450) + 'review this'
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const api = new PluginAPI(model)
    api.registerPlugin({ name: 'proofreader', version: '1.0.0' }, {
      residentValidators: [{
        code: 'review',
        kinds: ['paragraph'],
        validate(node, context) {
          if (context.source.slice(node.start, node.end) !== 'review this') return null
          const word = context.atOffset(node.start + 1)
          const parent = word && context.node(word.parentRow!)
          expect(parent?.id).toBe(node.id)
          return createDiagnostic('review', 'Review this paragraph', 'warning', {
            range: { start: node.start, end: node.end }, data: { note: 'review' }, equivalenceKey: 'review',
          })
        },
      }],
    })
    const diagnostics = model.analyze().diagnostics
    expect(diagnostics.warnings).toMatchObject([{
      code: 'review', range: { start: source.length - 11, end: source.length }, data: { note: 'review' },
    }])
    expect(model.redRoot!.redTree).not.toHaveProperty('realized')
    model.applyChange({ start: 4, end: 4, text: 'more ' })
    expect(model.analyze().diagnostics.warnings[0]?.range?.start).toBe(source.length - 6)
    api.unregisterPlugin('proofreader')
    expect(model.analyze().diagnostics.warnings).toEqual([])
  })

  it('finds a plugin container and its exact spans in native revisions after editing', () => {
    const model = new BBCodeDocumentModel({ nativeSyntax: true, autoAnalyze: false })
    const api = new PluginAPI(model)
    api.registerPlugin({ name: 'blur-plugin', version: '1.0.0' }, { tags: [blurTag] })
    const source = '[quote]A [blur][b]nested[/b][/blur] word[/quote]'
    model.rebuild(source)
    const start = source.indexOf('[blur]')
    const end = source.indexOf('[/blur]') + '[/blur]'.length
    expect(api.findSyntaxOccurrences('blur')).toEqual([{ start, end, innerStart: start + 6, innerEnd: end - 7 }])
    model.applyChange({ start: 8, end: 8, text: 'More ' })
    expect(api.findSyntaxOccurrences('blur')).toEqual([{ start: start + 5, end: end + 5,
      innerStart: start + 11, innerEnd: end - 2 }])
    expect(model.toHTML()).toContain('⟦blur⟧')
  })

  it('parses a registered tag as a real container, with attrs and nesting', () => {
    const model = new BBCodeDocumentModel({ source: '' })
    model.tagRegistry.register(blurTag)
    model.tagRegistry.register(wiggleTag)

    model.rebuild('hola [blur]mundo [b]fuerte[/b][/blur] y [wiggle=3]algo[/wiggle]')

    const blur = findKind(model.redRoot!, 'blur')!
    expect(blur).toBeTruthy()
    expect(findKind(blur, 'bold')).toBeTruthy() // nesting inside the plugin tag
    const wiggle = findKind(model.redRoot!, 'wiggle')!
    expect(wiggle.text).toBe('=3') // attrs preserved like any builtin

    // The tree still partitions the source: the plugin tag owns its delimiters.
    expect(blur.range.end - blur.range.start).toBe('[blur]mundo [b]fuerte[/b][/blur]'.length)
  })

  it('unregistered tags still fall to literal text — prose stays visible', () => {
    const model = new BBCodeDocumentModel({ source: 'combo de [90 misses] con [Gateron Yellow]' })
    expect(findKind(model.redRoot!, 'custom')).toBeNull()
    const html = new HTMLRenderer().render(model.redRoot!)
    expect(html).toContain('[90 misses]')
    expect(html).toContain('[Gateron Yellow]')
  })

  it('renders through the registry handler, and safely without it', () => {
    const model = new BBCodeDocumentModel({ source: '' })
    model.tagRegistry.register(blurTag)
    model.rebuild('[blur]contenido[/blur]')

    const withRegistry = new HTMLRenderer({ registry: model.tagRegistry }).render(model.redRoot!)
    expect(withRegistry).toContain('⟦blur⟧')
    expect(withRegistry).toContain('contenido')

    // Without the registry the wrapper is unknown, but content must survive.
    const bare = new HTMLRenderer().render(model.redRoot!)
    expect(bare).toContain('contenido')
  })

  it('exports under its registered name and round-trips', () => {
    const model = new BBCodeDocumentModel({ source: '' })
    model.tagRegistry.register(blurTag)
    model.tagRegistry.register(wiggleTag)
    const source = 'hola [blur]mundo[/blur] y [wiggle=3]algo[/wiggle]'
    model.rebuild(source)

    const exporter = new BBCodeExporter(model.tagRegistry)
    const exported = exporter.export(model.redRoot!)
    expect(exported).toBe(source)

    // Fixpoint: parsing the export reproduces the same export.
    model.rebuild(exported)
    expect(exporter.export(model.redRoot!)).toBe(exported)
  })

  it('works through PluginAPI, and unregistering returns the tag to prose', () => {
    const model = new BBCodeDocumentModel({ source: '' })
    const api = new PluginAPI(model)
    api.registerPlugin(
      { name: 'blur-plugin', version: '1.0.0' },
      { tags: [blurTag] },
    )

    model.rebuild('[blur]x[/blur]')
    expect(findKind(model.redRoot!, 'blur')).toBeTruthy()

    api.unregisterPlugin('blur-plugin')
    model.rebuild('[blur]x[/blur]')
    expect(findKind(model.redRoot!, 'blur')).toBeNull()
    // Back to what unknown tags always were: visible text.
    expect(new HTMLRenderer().render(model.redRoot!)).toContain('[blur]')
  })

  it('incremental editing with plugin tags matches a full rebuild', () => {
    let src = ''
    for (let i = 0; i < 60; i++) src += `parrafo ${i} con [blur]nucleo ${i}[/blur] normal\n\n`

    const reuse = new BBCodeDocumentModel({ source: '' })
    const control = new BBCodeDocumentModel({ source: '', incremental: false })
    reuse.tagRegistry.register(blurTag)
    control.tagRegistry.register(blurTag)
    reuse.rebuild(src)
    control.rebuild(src)

    const renderer = new HTMLRenderer()
    for (let edit = 0; edit < 30; edit++) {
      const at = (edit * 137) % (reuse.source.length - 10)
      const next = reuse.source.slice(0, at) + 'x' + reuse.source.slice(at)
      reuse.applyTextUpdate(next)
      control.applyTextUpdate(next)

      // Sin los ids: son identidades por modelo, y aquí hay dos modelos
      // independientes. Lo que debe coincidir es la estructura.
      const sinIds = (html: string) => html.replace(/ data-node-id="[^"]*"/g, '')
      expect(sinIds(renderer.render(reuse.redRoot!))).toBe(sinIds(renderer.render(control.redRoot!)))
      expect(reuse.redRoot!.green).toBe(reuse.greenRoot)
    }
  })

  it('renders linked images with bb-link-img class', () => {
    const bbcode = '[url=https://hxovc.s-ul.eu/kM7BjiJY][img]https://hxovc.s-ul.eu/4DgUcASq[/img][/url]'
    const model = new BBCodeDocumentModel({ source: bbcode })
    const renderer = new HTMLRenderer()
    const html = renderer.render(model.redRoot!)

    expect(html).toContain('class="bb-link-img"')
    expect(html).toContain('href="https://hxovc.s-ul.eu/kM7BjiJY"')
    expect(html).toContain('src="https://hxovc.s-ul.eu/4DgUcASq"')
  })
})
