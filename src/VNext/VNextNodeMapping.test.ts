import { describe, expect, it } from 'vitest'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { tryPatchVNextFastProse } from './VNextBlockPatcher'
import type { OccurrenceId } from './contracts'

describe('Quasar vNext — native bidirectional BBCode ↔ HTML node mapping', () => {
  it('emits data-node-id without extra text wrappers when emitNodeIds is true, and none by default', () => {
    const source = '[centre][b]hello[/b] plain [img]https://example.com/a.png[/img][/centre]'
    const backend = VNextSyntaxBackend.open(source)

    const defaultHtml = backend.renderHtml({ theme: 'osu' })
    expect(defaultHtml).not.toContain('data-node-id=')

    const mappedHtml = backend.renderHtml({ theme: 'osu', emitOccurrenceIds: true, emitNodeIds: true })
    expect(mappedHtml).toMatch(/<div class="bbcode__align-centre" data-node-id="\d+" data-occ-id="\d+">/)
    expect(mappedHtml).toMatch(/<strong data-node-id="\d+">hello<\/strong>/)
    expect(mappedHtml).toMatch(/<img data-node-id="\d+" class="bb-img"/)
    // Plain text must not get an extra <span class="bb-line"> wrapper outside folioMode
    expect(mappedHtml).not.toContain('class="bb-line"')
    expect(mappedHtml).toContain('</strong> plain <img')

    backend.dispose()
  })

  it('marks an osu! box whose title holds a block, and no other', () => {
    const marked = (source: string) => {
      const backend = VNextSyntaxBackend.open(source)
      const html = backend.renderHtml({ theme: 'osu' })
      backend.dispose()
      return html.includes('data-block-title="1"')
    }
    expect(marked('[box=My Ca[notice]note[/notice]ja]x[/box]')).toBe(true)
    expect(marked('[box=Plain]x[/box]')).toBe(false)
    expect(marked('[box=[b]Bold[/b]]x[/box]')).toBe(false)
    // The rule this replaced asked for a direct child of the title.
    expect(marked('[box=[b]a[notice]note[/notice][/b]]x[/box]')).toBe(false)
  })

  it('keeps sibling ids when editing a box title and reparses changed structure', () => {
    const source = '[box=Title]Body[/box]\n[heading]Next[/heading]'
    const backend = VNextSyntaxBackend.open(source)
    const sibling = backend.findAtOffset(source.indexOf('[heading]'))!
    const at = source.indexOf('Title') + 1
    backend.applyEdit({ start: at, end: at, insertedText: 'X' })
    expect(backend.findAtOffset(source.indexOf('[heading]') + 1)?.occurrenceId).toBe(sibling.occurrenceId)
    expect(backend.renderHtml()).toContain('TXitle')
    backend.applyEdit({ start: 0, end: source.indexOf('\n') + 1, insertedText: '[b]Body[/b]' })
    expect(backend.findAtOffset(0)?.kind).toBe('bold')
    expect(backend.renderHtml()).toContain('<strong>Body</strong>')
    backend.dispose()
  })

  it('does not leak local titleSubtree occurrence IDs into box titles', () => {
    const source = '[box=[b]Styled[/b]]Body[/box]'
    const backend = VNextSyntaxBackend.open(source)
    const html = backend.renderHtml({ theme: 'osu', emitOccurrenceIds: true, emitNodeIds: true })

    // Outer box has data-node-id, inner title <strong> must NOT have a colliding local data-node-id
    expect(html).toMatch(/<div data-node-id="\d+" data-occ-id="\d+" class="js-spoilerbox bbcode-spoilerbox"/)
    expect(html).toContain('<span class="bbcode-spoilerbox__link-text"><strong>Styled</strong></span>')

    backend.dispose()
  })

  it('maps HTML data-node-id back to exact UTF-16 BBCode spans and vice versa in O(log N)', () => {
    const source = '[notice][b]alpha[/b]\n[i]beta[/i][/notice]'
    const backend = VNextSyntaxBackend.open(source)
    const html = backend.renderHtml({ theme: 'osu', emitOccurrenceIds: true, emitNodeIds: true })

    const boldMatch = /<strong data-node-id="(\d+)">alpha<\/strong>/.exec(html)
    const italicMatch = /<em data-node-id="(\d+)">beta<\/em>/.exec(html)
    const noticeMatch = /<div data-node-id="(\d+)" data-occ-id="\d+" class="well">/.exec(html)
    expect(boldMatch).not.toBeNull()
    expect(italicMatch).not.toBeNull()
    expect(noticeMatch).not.toBeNull()

    const boldId = Number(boldMatch![1]) as OccurrenceId
    const italicId = Number(italicMatch![1]) as OccurrenceId
    const noticeId = Number(noticeMatch![1]) as OccurrenceId

    // Preview click → Monaco UTF-16 range
    const boldView = backend.findByOccurrenceId(boldId)
    expect(boldView).not.toBeNull()
    expect(source.slice(boldView!.start, boldView!.end)).toBe('[b]alpha[/b]')
    expect(source.slice(boldView!.innerStart, boldView!.innerEnd)).toBe('alpha')

    const italicView = backend.findByOccurrenceId(italicId)
    expect(italicView).not.toBeNull()
    expect(source.slice(italicView!.start, italicView!.end)).toBe('[i]beta[/i]')

    // Monaco caret inside [b]alpha[/b] → resolves to <strong>'s OccurrenceId
    const insideAlpha = source.indexOf('alpha') + 2
    expect(backend.findEnclosingRenderedIdAtOffset(insideAlpha)).toBe(boldId)
    expect(backend.resolveBlockIdRuns([{ start: insideAlpha, end: insideAlpha }])).toEqual([[String(boldId)]])

    // Caret at EOL newline right after [b]alpha[/b] → stays on [b]
    const eolAfterBold = source.indexOf('\n')
    expect(backend.findEnclosingRenderedIdAtOffset(eolAfterBold)).toBe(boldId)

    // Monaco selection spanning [b]alpha[/b] and [i]beta[/i] → both OccurrenceIds in order
    const selRuns = backend.resolveBlockIdRuns([{ start: boldView!.start, end: italicView!.end }])
    expect(selRuns).toEqual([[String(boldId), String(italicId)]])

    // Full document selection → outer [notice] container
    expect(backend.resolveBlockIdRuns([{ start: 0, end: source.length }])).toEqual([[String(noticeId)]])

    backend.dispose()
  })

  it('resolves plain text inside a box body to `${occId}:body` and header to `${occId}`', () => {
    const source = '[box=Info]just plain prose[/box]'
    const backend = VNextSyntaxBackend.open(source)
    const html = backend.renderHtml({ theme: 'osu', emitNodeIds: true })
    const boxMatch = /<div data-node-id="(\d+)" class="js-spoilerbox/.exec(html)
    expect(boxMatch).not.toBeNull()
    const boxId = boxMatch![1]
    expect(html).toContain(`<div data-node-id="${boxId}:body" class="js-spoilerbox__body bbcode-spoilerbox__body">`)

    // Caret on opening header `[box=Info]` → box itself (does not force-open)
    expect(backend.resolveBlockIdRuns([{ start: 2, end: 2 }])).toEqual([[boxId]])

    // Caret or selection on plain prose inside body → `${boxId}:body` (opens ancestor box)
    const insideProse = source.indexOf('prose') + 1
    expect(backend.resolveBlockIdRuns([{ start: insideProse, end: insideProse }])).toEqual([[`${boxId}:body`]])
    expect(backend.resolveBlockIdRuns([{ start: source.indexOf('just'), end: source.indexOf('prose') + 5 }])).toEqual([[`${boxId}:body`]])

    backend.dispose()
  })

  it('leaves a rendered prefix untouched when prose changes after it', () => {
    const source = '[b]first[/b]\n[i]last[/i]'
    const backend = VNextSyntaxBackend.open(source)
    const container = document.createElement('div')
    const options = { folioMode: true, windowRange: { start: 0, end: 12 } }
    container.innerHTML = backend.renderHtml(options)
    const first = container.firstChild
    const at = source.indexOf('last') + 1
    const tx = backend.applyEdit({ start: at, end: at, insertedText: 'x' })
    expect(tx.ok && tryPatchVNextFastProse(container, backend.store.current, tx.delta, options)).toBe(true)
    expect(container.firstChild).toBe(first)
    expect(container.innerHTML).toBe(backend.renderHtml(options))
    backend.dispose()
  })

  it('skips a local repair only when the entire rendered prefix is shared', () => {
    const source = '[b]first[/b]\n'.repeat(500) + '\n'
    const backend = VNextSyntaxBackend.open(source)
    const prev = backend.store.current.syntax.root.body
    const container = document.createElement('div')
    const options = { folioMode: true, windowRange: { start: 0, end: 12 } }
    container.innerHTML = backend.renderHtml(options)
    const tx = backend.applyEdit({ start: source.length, end: source.length, insertedText: 'x' })
    expect(tx.ok && tx.delta?.repairScope).toBe('local-chunk')
    expect(tx.ok && tryPatchVNextFastProse(container, backend.store.current, tx.delta, options, prev)).toBe(true)
    expect(container.innerHTML).toBe(backend.renderHtml(options))
    expect(tryPatchVNextFastProse(container, backend.store.current, null, options, prev)).toBe(true)
    options.windowRange.end = source.length
    expect(tryPatchVNextFastProse(container, backend.store.current, null, options, prev)).toBe(false)
    expect(tx.ok && tryPatchVNextFastProse(container, backend.store.current, tx.delta, options, prev)).toBe(false)
    backend.dispose()
  })

  it('Piece 1: tryPatchVNextFastProse mutates ONLY the edited node in-place and preserves open box state', () => {
    const source = '[box=Info][b]hello[/b][/box]\n[i]untouched[/i]'
    const backend = VNextSyntaxBackend.open(source)
    const container = document.createElement('div')
    container.innerHTML = backend.renderHtml({ theme: 'osu', emitOccurrenceIds: true, emitNodeIds: true })

    const boxEl = container.querySelector('.js-spoilerbox') as HTMLElement
    const strongEl = container.querySelector('strong') as HTMLElement
    const emEl = container.querySelector('em') as HTMLElement
    boxEl.classList.add('js-spoilerbox--open')

    // Fast-prose edit inside [b]hello[/b] -> [b]hel!lo[/b]
    const insertAt = source.indexOf('hello') + 3
    const tx = backend.applyEdit({ start: insertAt, end: insertAt, insertedText: '!' })
    expect(tx.ok).toBe(true)
    const delta = tx.ok ? tx.delta : null
    expect(delta?.repairScope).toBe('fast-prose')

    const patched = tryPatchVNextFastProse(container, backend.store.current, delta, { theme: 'osu' })
    expect(patched).toBe(true)
    // Same DOM elements preserved (zero full-doc morph), text updated, box stays open
    expect(container.querySelector('strong')).toBe(strongEl)
    expect(container.querySelector('em')).toBe(emEl)
    expect(strongEl.textContent).toBe('hel!lo')
    expect(boxEl.classList.contains('js-spoilerbox--open')).toBe(true)

    backend.dispose()
  })

  it('Piece 3: queryFormatsAtRange resolves nested inline formats and direct alignment in O(log N)', () => {
    const source = '[centre][b][i]styled[/i][/b][/centre]'
    const backend = VNextSyntaxBackend.open(source)
    const s = source.indexOf('styled')
    const e = s + 'styled'.length

    // Single-child transparent wrapper chain: `[centre]` directly owns `[b][i]styled[/i][/b]`
    const inner = backend.queryFormatsAtRange(s, e)
    expect(inner.formats).toEqual(expect.arrayContaining(['bold', 'italic']))
    expect(inner.alignment).toBe('centre')

    // Outer `[centre]` inner span also peels `[b]` and `[i]`
    const centerView = backend.findByOccurrenceId(2 as OccurrenceId)!
    expect(backend.queryFormatsAtRange(centerView.innerStart, centerView.innerEnd).formats).toEqual(
      expect.arrayContaining(['bold', 'italic']),
    )

    // With sibling content inside `[centre]`, `[centre]` does NOT directly own `[i]`
    const multi = VNextSyntaxBackend.open('[centre]other [i]styled[/i][/centre]')
    const iStart = '[centre]other [i]styled[/i][/centre]'.indexOf('[i]')
    const iEnd = '[centre]other [i]styled[/i][/centre]'.indexOf('[/i]') + 4
    expect(multi.queryFormatsAtRange(iStart, iEnd).alignment).toBeNull()

    backend.dispose()
    multi.dispose()
  })

  it('Piece 5: windowRange renders only top-level nodes intersecting the UTF-16 window', () => {
    const blocks = Array.from({ length: 20 }, (_, i) => `[b]block-${i}[/b]`).join('\n')
    const backend = VNextSyntaxBackend.open(blocks)
    const start10 = blocks.indexOf('[b]block-10[/b]')
    const end12 = blocks.indexOf('[b]block-12[/b]') + '[b]block-12[/b]'.length

    const sliced = backend.renderHtml({
      theme: 'osu',
      emitNodeIds: true,
      windowRange: { start: start10, end: end12 },
    })
    expect(sliced).toContain('block-10')
    expect(sliced).toContain('block-11')
    expect(sliced).toContain('block-12')
    expect(sliced).not.toContain('block-0')
    expect(sliced).not.toContain('block-19')

    backend.dispose()
  })

  it('findAncestorsAtOffset & findNodesByKind resolve chains and kind queries without RedNode', () => {
    const source = '[notice][box=Info][b]hi[/b][/box][imagemap]https://a.png\n0 0 10 10 https://b.com[/imagemap][/notice]'
    const backend = VNextSyntaxBackend.open(source)

    const hiOff = source.indexOf('hi')
    const ancestors = backend.findAncestorsAtOffset(hiOff)
    expect(ancestors.map((a) => a.kind)).toEqual(['text', 'bold', 'box', 'notice', 'document'])

    const imagemaps = backend.findNodesByKind(new Set(['imagemap']))
    expect(imagemaps).toHaveLength(1)
    expect(source.slice(imagemaps[0].start, imagemaps[0].end)).toMatch(/^\[imagemap\][\s\S]*\[\/imagemap\]$/)
    expect(backend.findNodesByKind(new Set(['imagemap', 'box'])).map((node) => node.kind)).toEqual(['box', 'imagemap'])
    expect(backend.findNodesByKind(new Set(['imagemap', 'bold'])).map((node) => node.kind)).toEqual(['bold', 'imagemap'])
    expect(backend.findNodesByKind(new Set(['quote']))).toEqual([])

    backend.dispose()
  })
})
