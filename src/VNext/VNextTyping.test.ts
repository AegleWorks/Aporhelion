import { describe, expect, it, vi } from 'vitest'
import { applyEditToRevision, createDocumentRevision } from './DocumentRevision'
import { EXPERIMENTAL_REFERENCE_LAYOUT } from './contracts'
import { renderVNextDocumentHtml } from './VNextRenderer'
import { insertTypedTextVNext, insertLineBreakVNext } from './VNextCommands'
import { VNextEditingSession } from './VNextEditingSession'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { VNextTokenIndex } from './TokenIndex'

describe('incremental prose typing', () => {
  it('plans caret edits without reading the entire source', () => {
    const rev = createDocumentRevision('[heading]abc[/heading]\n'.repeat(500))
    const read = vi.spyOn(rev.source, 'slice')
    const caret = { start: 10, end: 10 }
    expect(insertTypedTextVNext(rev, caret, 'ñ')?.edits[0].insertedText).toBe('ñ')
    expect(insertTypedTextVNext(rev, caret, ' ')?.edits[0].insertedText).toBe(' ')
    expect(insertLineBreakVNext(rev, caret)?.edits[0].insertedText).toBe('[/heading]\n[heading]')
    expect(read).not.toHaveBeenCalledWith(0, rev.source.utf16Length)
  })

  it('replaces across wrappers without reading the selected body', () => {
    const text = '[b]ab[/b]' + 'x\n'.repeat(500) + '[i]cd[/i]'
    const rev = createDocumentRevision(text)
    const read = vi.spyOn(rev.source, 'slice')
    const range = { start: 4, end: text.length - 5 }
    expect(insertTypedTextVNext(rev, range, 'ñ')?.edits).toEqual([{ ...range, insertedText: 'ñ[/b][i]' }])
    expect(read.mock.calls.every(([a, b]) => b - a <= 4)).toBe(true)
  })

  it('tracks colors across edits and undo', () => {
    const session = new VNextEditingSession(VNextSyntaxBackend.open('abc'))
    expect(session.extractPalette()).toEqual([])
    session.insertText(0, '[color=#AABBCC]a[/color]'.repeat(100))
    expect(session.remapPalette({ '#aabbcc': '#ff0000' })).toBe(100)
    expect(session.extractPalette()).toEqual([{ color: '#ff0000', count: 100 }])
    session.undo()
    expect(session.extractPalette()).toEqual([{ color: '#aabbcc', count: 100 }])
  })

  it.each(['a', '[code]a'])('preserves literal spaces in code after %s', prefix => {
    const start = prefix.length + 1
    const rev = createDocumentRevision(prefix + '\u00a0' + (prefix === 'a' ? '' : '[/code]'))
    const plan = insertTypedTextVNext(rev, { start, end: start }, 'x')
    expect(plan?.edits[0].insertedText).toBe(prefix === 'a' ? ' x' : 'x')
  })

  it.each(['quasar', 'osu'] as const)('matches a full parse before closing tags in %s', pairing => {
    let text = '[b]Hola[/b]'
    let rev = createDocumentRevision(text, { dialect: 'miliastry', pairing, strictMode: false, tagRegistryVersion: 1 })
    for (const insertedText of ' qué tal ') {
      const start = text.indexOf('[/b]')
      text = text.slice(0, start) + insertedText + text.slice(start)
      rev = applyEditToRevision(rev, { start, end: start, insertedText })
      const full = createDocumentRevision(text, rev.dialectConfig)
      expect(rev.deltaFromParent?.repairScope).toBe('fast-prose')
      expect(renderVNextDocumentHtml(rev.syntax, rev.source)).toBe(renderVNextDocumentHtml(full.syntax, full.source))
    }
  })

  it.each([
    ['wwwexample.com', 3, 0, '.'],
    ['WwXw.example.com', 2, 1, ''],
    ['http:/example.com', 6, 0, '/'],
    ['w.example.com', 0, 0, 'ww'],
  ] as const)('detects a marker crossing an edit in %s', (body, at, removed, insertedText) => {
    const base = createDocumentRevision('abc ' + body)
    const warm = applyEditToRevision(base, { start: 1, end: 1, insertedText: 'x' })
    expect(warm.deltaFromParent?.repairScope).toBe('fast-prose')
    const start = 5 + at
    const edited = applyEditToRevision(warm, { start, end: start + removed, insertedText })
    expect(edited.deltaFromParent?.repairScope).not.toBe('fast-prose')
  })

  it('shares untouched token branches and preserves the previous revision', () => {
    const source = '[b]hola[/b]\n'.repeat(100)
    const config = { ...EXPERIMENTAL_REFERENCE_LAYOUT, branchFactor: 4, tokensPerPage: 8 }
    const base = createDocumentRevision(source, undefined, config)
    const next = applyEditToRevision(base, { start: 4, end: 4, insertedText: 'x' })
    const index = next.tokenIndex
    expect(index.root.children[1]).toBe(base.tokenIndex.root.children[1])
    expect(index.root.children[0]).not.toBe(base.tokenIndex.root.children[0])
    expect(index.root).toEqual(new VNextTokenIndex(index.pages, index.pairing, config).root)
    expect(base.tokenIndex.root.summary.utf16Width).toBe(source.length)
  })
})
