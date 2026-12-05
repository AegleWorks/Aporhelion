/**
 * BlockPatcher — windowed (O(edit)) reconciliation tests.
 *
 * The windowed path is the 500k-character fast path: when the model knows the
 * source range of the edit (`TextChangeRange`, attached to the root as
 * `__changeRange` by `DocumentModel.applyTextUpdate`), `patchBlocksInto`
 * reconciles ONLY the runs overlapping that range instead of walking every
 * run of the document.
 *
 * The invariant is the same as the full path: the patched DOM must equal
 * `morphHTML(container, renderer.render(root))`. The differential loops below
 * check that after EVERY edit — the windowed path must never leave the DOM
 * diverging, no matter where the edit lands (start, middle, end, run
 * boundaries, block insertions/deletions).
 */

import { describe, it, expect, vi } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { compileBBCodePages } from '../BBCode/BBCodePages'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { morphHTML } from '../Visitors/DOMMorpher'
import { patchBlocksInto } from '../Visitors/BlockPatcher'
import { patchEditableRun } from '../Visitors/EditableRunPatch'
import { sliceRootForViewport } from '../Visitors/ViewportVirtualizer'
import { getBlockSplice, registerBlockWindow } from '../Incremental/BlockSplice'
import { findPreviewTextLeaf } from '../Visitors/PreviewTextLeaves'
import type { NodeId } from '../Types/core'

const renderer = new HTMLRenderer()

/**
 * Force the windowed path on small documents. Production defaults to
 * `MIN_WINDOWED_BLOCKS` (200) — below it the full keyed walk beats the
 * windowed bookkeeping — but these tests must exercise the window machinery
 * itself, so they opt in with `0`.
 */
const WIN_OPTS = { renderer, minWindowedBlocks: 0 }

/** Strip data-node-id attributes so cross-model comparisons are structural. */
function stripIds(html: string): string {
  return html.replace(/ data-node-id="[^"]*"/g, '')
}

/** Same-model reference: morphHTML on the given model's root. */
function morphDOM(model: BBCodeDocumentModel): HTMLDivElement {
  const el = document.createElement('div')
  if (model.redRoot) morphHTML(el, renderer.render(model.redRoot))
  return el
}

/**
 * Un documento GRANDE (≥2500 chars) con `n` párrafos de relleno ANTES del
 * contenido real.
 *
 * El camino por ventana exige DOS cosas que solo pasan en documentos grandes:
 *  1. el parser incremental (umbral `MIN_SOURCE_LENGTH` = 2500 chars) — sin
 *     reparse incremental no hay green-sharing ni reference-identity;
 *  2. que la ventana de edición sea menor que la mitad del documento.
 * El relleno da ambas a la vez: los bloques fuera de la ventana son los MISMOS
 * objetos RedNode que cacheó el patch anterior.
 */
function padded(prefix: string, n = 240): string {
  const filler: string[] = []
  for (let i = 0; i < n; i++) filler.push(`relleno ${i}`)
  return filler.join('\n') + '\n\n' + prefix
}

describe('patchBlocksInto — windowed path (model-attached change range)', () => {
  it('paints simple links and images from a saved native revision and resolves their markers', () => {
    const line = '[url=https://example.test/?a=1&b=2]Site[/url]\n\n[img]https://example.test/p.png[/img]\n\n'
    const source = line.repeat(320)
    const compiledPages = compileBBCodePages(source, 'miliastry', { preferNative: true })
    const model = new BBCodeDocumentModel({ source, compiledPages, nativeSyntax: true, autoAnalyze: false })
    const root = model.redRoot!
    const options = { idMode: 'all', lineHandles: true, textLeafIds: true } as const
    const renderer = new HTMLRenderer(options)
    const window = sliceRootForViewport(root, 0, 6)
    const el = document.createElement('div')

    patchBlocksInto(el, window, { renderer })
    expect(root.redTree).not.toHaveProperty('realized')
    const link = el.querySelector('a')!
    const image = el.querySelector('img')!
    expect(link.getAttribute('href')).toBe('https://example.test/?a=1&b=2')
    expect(image.getAttribute('src')).toBe('https://example.test/p.png')
    expect(root.findById(image.dataset.nodeId as NodeId)?.kind).toBe('image')
    expect(root.findById(link.querySelector('span')!.getAttribute('data-bb-leaf') as NodeId)?.text).toBe('Site')
    const reference = new class extends HTMLRenderer {}(options)
    expect(el.innerHTML).toBe(reference.render(window))
  })

  it('uses the first rich viewport render for the patch cache and preserves open boxes on edit', () => {
    const source = '[box=[b]Title[/b]]\n[center][size=140][color=#ABC]Editable[/color][/size][/center]\n' +
      '[list][*]first[*]second[/list]\n[/box]\n\n' + 'unmounted paragraph\n\n'.repeat(220)
    const compiledPages = compileBBCodePages(source, 'miliastry', { preferNative: true })
    expect(compiledPages?.native).toBeDefined()
    const model = new BBCodeDocumentModel({ source, compiledPages, nativeSyntax: true, autoAnalyze: false })
    const viewport = () => sliceRootForViewport(model.redRoot!, 0, 8)
    const options = { lineHandles: true, textLeafIds: true }
    const renderer = new HTMLRenderer(options)
    const reference = new class extends HTMLRenderer {}(options)
    const renderBlocks = vi.spyOn(renderer, 'renderDocumentBlocks')
    const el = document.createElement('div')
    const expected = document.createElement('div')

    patchBlocksInto(el, viewport(), { renderer })
    expected.innerHTML = reference.render(viewport())
    expect(el.innerHTML).toBe(expected.innerHTML)
    expect(renderBlocks).toHaveBeenCalledTimes(1)
    expect(renderBlocks.mock.results[0].value).toHaveLength(8)
    const details = el.querySelector('details')!
    details.open = true
    const leaves = Array.from(details.querySelectorAll('[data-bb-leaf]'))
    const leaf = leaves.find(node => node.textContent === 'Editable')!
    const text = leaves.find(node => node.textContent === 'first')!.firstChild!
    const marker = leaf.getAttribute('data-bb-leaf') as NodeId
    const start = source.indexOf('Editable')
    expect(model.redRoot!.findById(marker)?.range).toEqual({ start, end: start + 'Editable'.length })
    const selection = document.createRange()
    selection.setStart(text, 2)
    selection.collapse(true)

    model.applyChange({ start: start + 'Editable'.length, end: start + 'Editable'.length, text: ' here' })
    expect(patchBlocksInto(el, viewport(), { renderer })).toMatchObject({ mode: 'blocks', windowed: true })
    expect(el.querySelector('details')).toBe(details)
    expect(details.open).toBe(true)
    expect(selection.startContainer).toBe(text)
    expect(selection.startOffset).toBe(2)
    expected.innerHTML = reference.render(viewport())
    expected.querySelector('details')!.open = true
    expect(el.innerHTML).toBe(expected.innerHTML)
  })

  it('paints native interactive formatting, resolves markers, and changes only the edited block', () => {
    const line = '[b][color=#ff0055]Bright[/color][/b] and [size=250][i]large[/i][/size] 😀\n\n'
    const source = line.repeat(450)
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    expect(patchBlocksInto(el, model.redRoot, { renderer }).mode).toBe('full')
    expect(model.redRoot!.redTree).not.toHaveProperty('realized')
    const first = el.firstElementChild!
    const last = el.lastElementChild
    expect(first.querySelector('span[style="font-size:200%;"] em')?.textContent).toBe('large')
    const bold = first.querySelector('strong')!
    const leaf = bold.querySelector<HTMLElement>('[data-bb-leaf]')!
    const text = leaf.firstChild
    const marker = leaf.getAttribute('data-bb-leaf') as NodeId
    const node = model.redRoot!.findById(marker)!
    expect(node.id).toBe(marker)
    expect(node.range).toEqual({ start: source.indexOf('Bright'), end: source.indexOf('Bright') + 6 })
    expect(model.redRoot!.findById(bold.getAttribute('data-node-id') as NodeId)?.kind).toBe('bold')

    const start = source.indexOf('Bright') + 2
    const serialize = vi.spyOn(renderer, 'renderResidentBlocks')
    model.applyChange({ start, end: start + 1, text: 'ee' })
    expect(patchBlocksInto(el, model.redRoot, { renderer })).toMatchObject({ mode: 'blocks', windowed: true, patched: 1 })
    expect(serialize).not.toHaveBeenCalled()
    expect(leaf.firstChild).toBe(text)
    serialize.mockRestore()
    expect(el.firstElementChild).toBe(first)
    expect(el.lastElementChild).toBe(last)
    expect(el.innerHTML).toBe(renderer.render(model.redRoot!))
    const legacy = new class extends HTMLRenderer {}({ lineHandles: true, textLeafIds: true })
    expect(el.innerHTML).toBe(legacy.render(model.redRoot!))
  })

  it.each(['miliastry', 'osu'] as const)('paints the mounted lines of a long box with exact interactive HTML (%s)', dialect => {
    const line = '[SIZE=25.5][b][color=#ff0055]Bright[/color][/b][/size] and [i]plain[/i] 😀\n\n'
    const source = '[box=Supported]\n' + line.repeat(650) + '[/box]'
    const model = new BBCodeDocumentModel({ source, dialect, nativeSyntax: true, autoAnalyze: false })
    const root = model.redRoot!
    const box = root.childAt(0)!
    const options = { dialect, lineHandles: true, textLeafIds: true }
    const renderer = new HTMLRenderer(options)
    const legacy = new class extends HTMLRenderer {}(options)
    const expected = legacy.renderWindowedBox(box, 30, 90, 20, 40)
    const slice = vi.spyOn(box, 'sliceChildren')
    const html = renderer.renderWindowedBox(box, 30, 90, 20, 40)
    expect(slice).not.toHaveBeenCalled()
    expect(html).toBe(expected)
    const host = document.createElement('div')
    host.innerHTML = html
    expect(host.querySelector('span[style^="font-size:"] strong')?.textContent).toBe('Bright')
    const leaf = host.querySelector('strong [data-bb-leaf]')!
    const id = leaf.getAttribute('data-bb-leaf') as NodeId
    expect(root.findById(id)?.text).toBe('Bright')
  })

  it('paints spanning osu! links in a resident box window with the same selection markers', () => {
    const dialect = 'osu'
    const source = '[box=[b]Drawer[/b]]\n' + 'https://a.example/x[b]Bold[/b]TAIL plain text\n\n'.repeat(500) + '[/box]'
    const model = new BBCodeDocumentModel({ source, dialect, nativeSyntax: true, autoAnalyze: false })
    const root = model.redRoot!
    const box = root.childAt(0)!
    const options = { dialect, idMode: 'blocks', lineHandles: true, textLeafIds: true } as const
    const compatibility = new HTMLRenderer({ ...options, residentOsuMarkup: false })
    const expected = compatibility.renderWindowedBox(box, 29, 92, 5, 10)
    const slice = vi.spyOn(box, 'sliceChildren')
    try {
      const renderer = new HTMLRenderer(options)
      renderer.setTokens({ variables: { owner: 'Drawer owner' } })
      const actual = renderer.renderWindowedBox(box, 29, 92, 5, 10)
      expect(actual).toBe(expected)
      expect(actual).toContain('<a href="https://a.example/x" rel="nofollow">')
      const host = document.createElement('div')
      host.innerHTML = actual
      expect(host.querySelector('.bbcode-spoilerbox__link-text strong')?.textContent).toBe('Drawer')
      expect(slice).not.toHaveBeenCalled()
    } finally { slice.mockRestore() }
  })

  it('applies an exact UTF-16 delta to the existing marked text node', () => {
    const paragraph = 'A literal paragraph with editing text.\n\n'
    const model = new BBCodeDocumentModel({ source: paragraph.repeat(100) + 'tail', autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot, { renderer })
    const block = el.children[150]
    const marker = block.firstElementChild!
    const text = marker.firstChild
    const start = paragraph.length * 50 + 5
    for (const insert of ['⚡', 'xy', '']) {
      const previous = model.greenRoot
      const oldId = marker.getAttribute('data-bb-leaf')!
      expect(findPreviewTextLeaf(el, oldId)).toBe(marker)
      model.applyChange({ start, end: start + 1, text: insert })
      expect(getBlockSplice(model.redRoot!, previous)?.paragraphText).toEqual({ start: 5, end: 6, text: insert })
      expect(patchBlocksInto(el, model.redRoot, { renderer })).toMatchObject({ windowed: true, patched: 1 })
      expect(el.children[150]).toBe(block)
      expect(marker.firstChild).toBe(text)
      expect(findPreviewTextLeaf(el, marker.getAttribute('data-bb-leaf')!)).toBe(marker)
      expect(el.innerHTML).toBe(renderer.render(model.redRoot!))
    }

    const selection = document.createRange()
    selection.setStart(marker.firstChild!, 6)
    selection.collapse(true)
    model.applyChange({ start, end: start + 2, text: model.source.slice(start, start + 2) })
    patchBlocksInto(el, model.redRoot, { renderer })
    expect(selection.startContainer).toBe(text)
    expect(selection.startOffset).toBe(6)

    // HTML entities and syntax still take the general renderer and parser.
    for (const insert of ['&<>', '[b]tag[/b]']) {
      model.applyChange({ start, end: start, text: insert })
      patchBlocksInto(el, model.redRoot, { renderer })
      expect(el.innerHTML).toBe(renderer.render(model.redRoot!))
      const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
      expect(stripIds(new HTMLRenderer().render(model.redRoot!))).toBe(stripIds(new HTMLRenderer().render(fresh.redRoot!)))
    }
  })

  it('keeps the same mounted DOM through skipped versions with edits on both sides of the window', () => {
    const paragraph = 'Literal text on a line with several words.\n\n'
    const model = new BBCodeDocumentModel({ source: paragraph.repeat(140) + 'tail', autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    const project = () => {
      const root = model.redRoot!
      const slice = Object.create(root, { children: { value: root.sliceChildren(120, 180) }, childAt: { value: root.childAt.bind(root) } })
      registerBlockWindow(slice, root, 120, 180)
      return slice
    }
    patchBlocksInto(el, project(), { renderer })
    const before = el.innerHTML
    const first = el.firstChild
    for (const offset of [paragraph.length * 110 + 5, paragraph.length * 20 + 5]) {
      model.applyChange({ start: offset, end: offset + 1, text: 'xx' })
    }
    expect(patchBlocksInto(el, project(), { renderer })).toMatchObject({ windowed: true, patched: 0 })
    expect(el.innerHTML).toBe(before)
    expect(el.firstChild).toBe(first)
    // The edit to the left grew the source by one code unit.
    const offset = paragraph.length * 50 + 1 + 5
    model.applyChange({ start: offset, end: offset + 1, text: 'Y' })
    expect(patchBlocksInto(el, project(), { renderer })).toMatchObject({ windowed: true, patched: 1 })
    expect(el.innerHTML).toBe(renderer.render(project()))
  })

  it('splices a large paste and deletion without duplicating the DOM suffix', () => {
    const paragraph = 'A plain paragraph with several words inside.\n\n'
    const source = paragraph.repeat(350) + 'tail'
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const element = document.createElement('div')
    patchBlocksInto(element, model.redRoot, { renderer })
    const first = element.firstChild
    const last = element.lastChild
    const start = paragraph.length * 130 + 8
    const text = 'Pasted plain content.\n\n'.repeat(64)
    for (let i = 0; i < 4; i++) {
      const insert = i % 2 === 0
      const end = start + (insert ? 0 : text.length)
      model.applyChange({ start, end, text: insert ? text : '' })
      expect(patchBlocksInto(element, model.redRoot, { renderer })).toMatchObject({ mode: 'blocks', windowed: true })
      expect(element.innerHTML).toBe(renderer.render(model.redRoot!))
      expect(element.firstChild).toBe(first)
      expect(element.lastChild).toBe(last)
    }
  })

  it('patches a literal leaf and a split or joined line with editor markers enabled', () => {
    const rich = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const sources = [
      '[center]first\nsecond line\nthird[/center]',
      '[center]first\nsecond long line\nthird[/center]',
      '[center]first\nsecond long\nline\nthird[/center]',
      '[center]first\nsecond long line\nthird[/center]',
    ]
    const doc = new BBCodeDocumentModel({ source: sources[0], autoAnalyze: false })
    const el = document.createElement('div')
    const render = () => rich.render(doc.redRoot!.children[0])
    let html = render()
    el.innerHTML = html
    const block = el.firstElementChild!
    const left = block.firstElementChild
    const right = block.lastElementChild
    const leaf = block.querySelectorAll('[data-bb-leaf]')[1].firstChild

    for (const [i, source] of sources.slice(1).entries()) {
      doc.applyTextUpdate(source)
      const next = render()
      expect(patchEditableRun(el, block, html, next)).toBe(true)
      expect(el.innerHTML).toBe(next)
      expect(block.firstElementChild).toBe(left)
      expect(block.lastElementChild).toBe(right)
      if (i === 0) expect(block.querySelectorAll('[data-bb-leaf]')[1].firstChild).toBe(leaf)
      html = next
    }
  })

  it.each(['center', 'quote'])('renders only the parser splice inside a wide %s', tag => {
    const lines = Array.from({ length: 480 }, (_, i) => `Line ${i} has plain editing text.`)
    const source = `[${tag}]${lines.join('\n')}[/${tag}]`
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot, { renderer })
    const block = el.firstElementChild!
    const first = block.firstElementChild
    const last = block.lastElementChild
    const offset = source.indexOf(lines[240]) + 'Line 240'.length
    const edits = [
      { start: offset, end: offset, text: ' edited' },
      { start: offset, end: offset, text: '\n' },
      { start: offset, end: offset + 1, text: '' },
    ]
    for (const edit of edits) {
      model.applyChange(edit)
      expect(patchBlocksInto(el, model.redRoot, { renderer })).toMatchObject({ windowed: true, patched: 1 })
      expect(el.innerHTML).toBe(renderer.render(model.redRoot!))
      expect(block.firstElementChild).toBe(first)
      expect(block.lastElementChild).toBe(last)
    }
    model.applyChange({ start: offset, end: offset, text: '[b]Markup[/b]' })
    expect(patchBlocksInto(el, model.redRoot, { renderer })).toMatchObject({ windowed: true, patched: 1 })
    expect(el.innerHTML).toBe(renderer.render(model.redRoot!))
    expect(block.firstElementChild).toBe(first)
    expect(block.lastElementChild).toBe(last)
  })

  it('keeps the untouched DOM leaves of a wide bracket paragraph', () => {
    const source = '[[]'.repeat(3000)
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot, { renderer })
    const block = el.firstElementChild!
    const first = block.firstChild
    const last = block.lastChild
    let width = source.length
    for (let i = 0; i < 7; i++) {
      const at = Math.floor(width++ / 2) + i
      model.applyChange({ start: at, end: at, text: 'q' })
      expect(patchBlocksInto(el, model.redRoot, { renderer })).toMatchObject({ windowed: true, patched: 1 })
      expect(el.innerHTML).toBe(renderer.render(model.redRoot!))
      expect(block.firstChild).toBe(first)
      expect(block.lastChild).toBe(last)
    }
    model.applyChange({ start: 0, end: 0, text: '[b]' })
    patchBlocksInto(el, model.redRoot, { renderer })
    expect(el.innerHTML).toBe(renderer.render(model.redRoot!))
  })

  it('applies a plain parser splice and accepts skipped preview frames via normal reconciliation', () => {
    const source = 'A plain paragraph.\n\n'.repeat(300) + 'Tail'
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const el = document.createElement('div')
    const trace = globalThis as typeof globalThis & { __BP_TRACE__?: boolean; __BP_LAST__?: { why: string } }
    const previousTrace = trace.__BP_TRACE__
    const previousResult = trace.__BP_LAST__
    trace.__BP_TRACE__ = true
    try {
      patchBlocksInto(el, model.redRoot!, WIN_OPTS)
      const unchanged = el.lastChild
      model.applyChange({ start: 8, end: 8, text: '&amp ' })
      patchBlocksInto(el, model.redRoot!, WIN_OPTS)
      expect(trace.__BP_LAST__?.why).toBe('block-splice')
      expect(el.lastChild).toBe(unchanged)
      expect(el.innerHTML).toBe(morphDOM(model).innerHTML)

      model.applyChange({ start: 8, end: 13, text: 'wide ' })
      model.applyChange({ start: 8, end: 13, text: 'new ' })
      patchBlocksInto(el, model.redRoot!, WIN_OPTS)
      expect(el.lastChild).toBe(unchanged)
      expect(el.innerHTML).toBe(morphDOM(model).innerHTML)
    } finally {
      trace.__BP_TRACE__ = previousTrace
      trace.__BP_LAST__ = previousResult
    }
  })

  it('editar texto en medio corre por ventana (stats.windowed=true) y equivale al morph', () => {
    const model = new BBCodeDocumentModel({
      source: padded('uno\n\n[box]caja[/box]\n\n[quote]cita[/quote]\n\nfinal'),
    })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    model.applyTextUpdate(padded('uno\n\n[box]caja EDITADA[/box]\n\n[quote]cita[/quote]\n\nfinal'))
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    expect(stats.mode).toBe('blocks')
    expect(stats.windowed).toBe(true)
    expect(stats.patched).toBeGreaterThanOrEqual(1)
    // El rango viaja con el root: el modelo lo adjuntó tras applyTextUpdate.
    expect((model.redRoot as unknown as { __changeRange?: unknown }).__changeRange).toBeTruthy()

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
  })

  it('insertar al inicio es O(1) en mutaciones DOM a 400 bloques (regresión 500k)', () => {
    const lines: string[] = []
    for (let i = 0; i < 400; i++) lines.push(`linea ${i}`)
    const src = lines.join('\n')

    const model = new BBCodeDocumentModel({ source: src })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    model.applyTextUpdate('AAA' + src)
    model.ensureAnalyzed()

    const mo = new MutationObserver(() => {})
    mo.observe(el, { childList: true })
    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    const mutations = mo.takeRecords().length
    mo.disconnect()

    expect(stats.windowed).toBe(true)
    // O(1): huérfano (1) + bloque nuevo (1) + margen del parser — nunca O(n).
    expect(mutations).toBeLessThanOrEqual(6)

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
  })

  it('bloques FUERA de la ventana conservan su identidad DOM y estado runtime', () => {
    // Box a al INICIO, relleno en el medio, box c al FINAL. Editar un párrafo
    // del relleno deja ambos boxes fuera de la ventana de edición.
    const filler: string[] = []
    for (let i = 0; i < 240; i++) filler.push(`relleno ${i}`)
    const body = filler.join('\n')

    const model = new BBCodeDocumentModel({ source: `[box]a[/box]\n\n${body}\n\n[box]c[/box]` })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    const details = el.querySelectorAll('details')
    const boxA = details[0]
    const boxC = details[1]
    ;(boxA as HTMLDetailsElement).open = true

    model.applyTextUpdate(`[box]a[/box]\n\n${body.replace('relleno 5', 'relleno 5 EDITADO')}\n\n[box]c[/box]`)
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    expect(stats.windowed).toBe(true)

    const after = el.querySelectorAll('details')
    // Fuera de la ventana: ni se movieron ni se reconstruyeron.
    expect(after[0]).toBe(boxA)
    expect((after[0] as HTMLDetailsElement).open).toBe(true)
    expect(after[1]).toBe(boxC)
    // Y el contenido editado del medio sí llegó.
    expect(el.textContent).toContain('relleno 5 EDITADO')
  })

  it('borrar una región ENTERA del medio (ventana antigua por endOld) no deja nodos fantasma', () => {
    // El escenario que rompía un windowing por índice: borrar muchos bloques
    // del medio. La ventana vieja se ubica con endOld (coordenadas viejas),
    // así que todos los runs eliminados quedan dentro y se quitan del DOM.
    const lines: string[] = []
    for (let i = 0; i < 200; i++) lines.push(`linea ${i}`)
    const src = ['[box]inicio[/box]', ...lines, '[box]fin[/box]'].join('\n')

    const model = new BBCodeDocumentModel({ source: src })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    // Borrar las 200 líneas del medio.
    const newSrc = '[box]inicio[/box]\n[box]fin[/box]'
    model.applyTextUpdate(newSrc)
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    // La ventana cubre casi todo el doc viejo → full reconcile es lo correcto,
    // pero el DOM debe quedar exacto (sin nodos fantasma).
    expect(stats.mode).toBe('blocks')

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
    // Exactamente 2 details, no 202.
    expect(el.querySelectorAll('details').length).toBe(2)
  })

  it('cambiar el text run antes de [code] (fusión de textNodes) mantiene la alineación por ventana', () => {
    const model = new BBCodeDocumentModel({ source: padded('[quote]cita[/quote]\n\n[code]x[/code]') })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    // Más líneas en blanco → el run de '\n\n' crece a '\n\n\n\n'.
    model.applyTextUpdate(padded('[quote]cita[/quote]\n\n\n\n[code]x[/code]'))
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    expect(stats.windowed).toBe(true)

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
  })

  it('append al final (cambio tras el último bloque) funciona por ventana', () => {
    const model = new BBCodeDocumentModel({ source: padded('uno\n\ndos\n\ntres') })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    model.applyTextUpdate(padded('uno\n\ndos\n\ntres\n\ncuatro agregado'))
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    expect(stats.windowed).toBe(true)

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
  })

  it('backspace al final (edición en EOF, ningún bloque nuevo extiende el rango) no crashea', () => {
    // Regresión: en EOF el árbol NUEVO no tiene ningún bloque con
    // `range.end > change.start` (el último bloque termina justo en el punto
    // de la edición) → `firstChanged` quedaba en `n` → `winEnd = n+1` →
    // `blocks[winEnd - 1]` era undefined (TypeError fuera del try/catch).
    const model = new BBCodeDocumentModel({ source: padded('uno\n\ndos\n\nfinal') })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    // Borrar la última letra: el nuevo último bloque termina EXACTO en el
    // punto de la edición (caso que antes crasheaba).
    model.applyTextUpdate(padded('uno\n\ndos\n\nfina'))
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    expect(stats.windowed).toBe(true)

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
    expect(el.textContent).toContain('fina')
    expect(el.textContent).not.toContain('final')
  })

  it('borrar el último bloque completo (región de cola) funciona por ventana', () => {
    const model = new BBCodeDocumentModel({ source: padded('uno\n\ndos\n\n[box]caja final[/box]') })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    // Quitar el último bloque: el rango de cambio llega hasta el final del doc.
    model.applyTextUpdate(padded('uno\n\ndos'))
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    expect(stats.windowed).toBe(true)

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
    expect(el.querySelectorAll('details').length).toBe(0)
  })

  it('un editor completo de mitad de doc (ventana enorme) cae al camino full y es correcto', () => {
    const model = new BBCodeDocumentModel({ source: 'a\n\nb\n\nc\n\nd\n\ne' })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    // Reemplazar casi todo: la ventana supera la mitad → full reconcile.
    model.applyTextUpdate('a\n\n[heading]NUEVO[/heading]\n\n[box]contenido[/box]\n\nz')
    model.ensureAnalyzed()

    const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
    expect(stats.windowed).toBeUndefined()

    const elExpected = morphDOM(model)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
  })

  it('un documento nuevo en el mismo contenedor (hint presente pero todo churn) cae al camino full', () => {
    const modelA = new BBCodeDocumentModel({ source: 'a\n\nb\n\nc' })
    const el = document.createElement('div')
    patchBlocksInto(el, modelA.redRoot!, WIN_OPTS)

    // Model B: otra instancia, ids completamente nuevos. Pasar un change chico
    // (hint desactualizado/incompatible) debe ser detectado por el churn guard
    // (bloques fuera de la ventana no son reference-identical) → full reconcile.
    const modelB = new BBCodeDocumentModel({ source: 'x\n\ny\n\nz\n\nw' })
    const stats = patchBlocksInto(el, modelB.redRoot!, {
      renderer,
      minWindowedBlocks: 0,
      change: { start: 1, end: 2, endOld: 2 },
    })
    expect(stats.windowed).toBeUndefined()
    expect(stats.mode).toBe('full')

    const elExpected = morphDOM(modelB)
    expect(stripIds(el.innerHTML)).toBe(stripIds(elExpected.innerHTML))
  })

  it('secuencia diferencial: el DOM patcheado equivale al morph completo tras cada edición', () => {
    // Doc GRANDE para que el reparse incremental (≥2500 chars) active el
    // camino por ventana en cada paso: el relleno nunca cambia, así que todos
    // los bloques fuera de la ventana son reference-identical.
    const big = padded('')
    // Cada fuente es el resultado realista de la edición anterior: inline en
    // el medio, prepend (re-key del primer bloque), cambio de elemento con
    // hijos, append, borrado de bloque, insert tipo Enter, run boundaries,
    // borrado de bloque del medio, edición de [code].
    const sources = [
      '[box]a[/box]\n\nprimer parrafo\n\n[quote]cita original[/quote]\n\n[code]code[/code]\n\nfinal',
      // inline en el medio
      '[box]a[/box]\n\nprimer parrafo EDITADO\n\n[quote]cita original[/quote]\n\n[code]code[/code]\n\nfinal',
      // prepend de un heading
      '[heading]Top[/heading]\n\n[box]a[/box]\n\nprimer parrafo EDITADO\n\n[quote]cita original[/quote]\n\n[code]code[/code]\n\nfinal',
      // cambio de quote (elemento con hijos)
      '[heading]Top[/heading]\n\n[box]a[/box]\n\nprimer parrafo EDITADO\n\n[quote]cita MODIFICADA[/quote]\n\n[code]code[/code]\n\nfinal',
      // append al final
      '[heading]Top[/heading]\n\n[box]a[/box]\n\nprimer parrafo EDITADO\n\n[quote]cita MODIFICADA[/quote]\n\n[code]code[/code]\n\nfinal\n\nultimo bloque nuevo',
      // borrar el box inicial
      '[heading]Top[/heading]\n\nprimer parrafo EDITADO\n\n[quote]cita MODIFICADA[/quote]\n\n[code]code[/code]\n\nfinal\n\nultimo bloque nuevo',
      // insert tipo Enter en el medio
      '[heading]Top[/heading]\n\nprimer parrafo EDITADO\n\n[center]centrado[/center]\n\n[quote]cita MODIFICADA[/quote]\n\n[code]code[/code]\n\nfinal\n\nultimo bloque nuevo',
      // crecer el text run antes de [code]
      '[heading]Top[/heading]\n\nprimer parrafo EDITADO\n\n[center]centrado[/center]\n\n[quote]cita MODIFICADA[/quote]\n\n\n\n\n[code]code[/code]\n\nfinal\n\nultimo bloque nuevo',
      // borrar el centro
      '[heading]Top[/heading]\n\nprimer parrafo EDITADO\n\n[quote]cita MODIFICADA[/quote]\n\n\n\n\n[code]code[/code]\n\nfinal\n\nultimo bloque nuevo',
      // editar el código
      '[heading]Top[/heading]\n\nprimer parrafo EDITADO\n\n[quote]cita MODIFICADA[/quote]\n\n\n\n\n[code]code EDITADO[/code]\n\nfinal\n\nultimo bloque nuevo',
      // editar el último bloque (append región)
      '[heading]Top[/heading]\n\nprimer parrafo EDITADO\n\n[quote]cita MODIFICADA[/quote]\n\n\n\n\n[code]code EDITADO[/code]\n\nfinal\n\nultimo bloque NUEVO',
    ]

    const bigSources = sources.map((s) => big + '\n\n' + s)
    const model = new BBCodeDocumentModel({ source: bigSources[0] })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot!, WIN_OPTS)

    for (let i = 1; i < bigSources.length; i++) {
      model.applyTextUpdate(bigSources[i])
      model.ensureAnalyzed()

      const stats = patchBlocksInto(el, model.redRoot!, WIN_OPTS)
      expect(stats.mode).toBe('blocks')

      const elExpected = morphDOM(model)
      expect(
        stripIds(el.innerHTML),
        `divergencia tras la edición ${i}: ${bigSources[i].slice(0, 60)}`,
      ).toBe(stripIds(elExpected.innerHTML))
    }
  })
})

describe('DocumentModel — lastChangeRange (fuente del hint)', () => {
  it('applyTextUpdate expone {start, end, endOld} en coordenadas nuevas/viejas', () => {
    const model = new BBCodeDocumentModel({ source: 'hola mundo' })
    expect(model.lastChangeRange).toBeNull() // el bootstrap es un rebuild

    // Editar "mundo" → "MUNDO": 5 caracteres en la posición 5..10.
    model.applyTextUpdate('hola MUNDO')
    const range = model.lastChangeRange!
    expect(range.start).toBe(5)
    expect(range.end).toBe(10) // 'MUNDO' (5 chars) desde 5
    expect(range.endOld).toBe(10) // 'mundo' (5 chars) viejo
  })

  it('un rebuild limpia el rango y el root no lleva hint', () => {
    const model = new BBCodeDocumentModel({ source: 'hola' })
    model.applyTextUpdate('hola mundo')
    expect(model.lastChangeRange).not.toBeNull()

    model.rebuild('otro documento')
    expect(model.lastChangeRange).toBeNull()
    expect(
      (model.redRoot as unknown as { __changeRange?: unknown }).__changeRange,
    ).toBeNull()
  })

  it('el rango viaja adjunto al root que lo produjo', () => {
    const model = new BBCodeDocumentModel({ source: 'a\n\nb\n\nc' })
    model.applyTextUpdate('a\n\nb EDITADO\n\nc')
    const carried = (model.redRoot as unknown as { __changeRange?: { start: number } }).__changeRange
    expect(carried?.start).toBeGreaterThanOrEqual(0)
  })
})


