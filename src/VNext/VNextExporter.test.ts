import { describe, expect, it, vi } from 'vitest'
import { EditedText } from '../Source/EditedText'
import { applyEditToRevision, createDocumentRevision } from './DocumentRevision'
import { VNextSourceSnapshot } from './SourceSnapshot'
import { exportVNextBBCode, type VNextExportTarget } from './VNextExporter'

const targets = ['miliastry', 'lyne', 'osu'] as const satisfies readonly VNextExportTarget[]
const tokens = { palette: { brand: '#2c8aff' }, variables: { owner: '愛 🌙' } }

describe('BBCode export from an edited source', () => {
  it('batches source reads across many small tags without flattening the document', () => {
    const line = '[b]¡Hola, osu! 🌸[/b] [i]é 𠮷[/i]\r\n'
    const text = line.repeat(2300)
    const revision = createDocumentRevision(text)
    const at = line.length * 650 + 3
    const edited = applyEditToRevision(revision, { start: at, end: at, insertedText: 'Luna ' })
    const reader = edited.source.reader
    expect(reader).toBeInstanceOf(EditedText)
    expect((reader as EditedText).isMaterialized).toBe(false)

    const read = vi.spyOn(edited.source, 'slice')
    expect(exportVNextBBCode(edited.syntax, edited.source, { target: 'osu' })).toBe(
      text.slice(0, at) + 'Luna ' + text.slice(at),
    )
    expect(read.mock.calls.length).toBeLessThan(20)
    expect(read.mock.calls.every(([start, end]) => end - start <= 16_384)).toBe(true)
    expect((reader as EditedText).isMaterialized).toBe(false)
  })

  it.each(targets)('matches flat-source bytes for %s with nested effects and a long literal', (target) => {
    const gradient = '[gradient=#7ea6e1 25.1%, #bed8f3 75.0%;easing=easeInOut]'
    const title = `[box=${gradient}𠮷[b]é[/b]🧑‍🚀[/gradient]]`
    const inner = `[box=${gradient}Inner⭐[/gradient]]`
    const block = [
      title,
      inner,
      '[color=$brand]$owner [color=#aabbcc]café[/color] [url]https://example.org/[/url][/color]',
      '[size=250]large text[/size]',
      '[imagemap]https://example.org/map.png\n13 14 67 63 https://example.org/ Mirar\n[/imagemap]',
      '[/box]',
      '[/box]',
    ].join('\r\n')
    const long = '[code]' + '🧑‍🚀[b] Ω '.repeat(2100) + '[/code]'
    const text = block.repeat(70) + long + block
    const at = text.indexOf('café')
    const revision = createDocumentRevision(text)
    const edited = applyEditToRevision(revision, { start: at, end: at + 4, insertedText: 'cafés' })
    const flat = VNextSourceSnapshot.fromString(text.slice(0, at) + 'cafés' + text.slice(at + 4))

    const options = { target, tokens, resolveTokens: true }
    const fromRope = exportVNextBBCode(edited.syntax, edited.source, options)
    const fromFlat = exportVNextBBCode(edited.syntax, flat, options)
    expect(fromRope).toBe(fromFlat)
    expect(fromRope).toContain(long)
    expect(fromRope).toContain('愛 🌙')
    if (target === 'osu') {
      expect(fromRope).not.toContain('[gradient=')
      expect(fromRope).toContain('[box=[color=#7EA6E1]𠮷[/color][b]')
      expect(fromRope).toContain('[box=[color=#7EA6E1]In[/color]')
      expect(fromRope).toContain('[size=200]large text[/size]')
    }
    expect((edited.source.reader as EditedText).isMaterialized).toBe(false)
  })
})
