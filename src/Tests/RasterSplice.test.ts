import { describe, expect, it, vi } from 'vitest'
import { applyEditToRevision, createDocumentRevision } from '../VNext/DocumentRevision'
import { collectVNextRasterNodes, hashVNextRasterNode, vNextRasterImageBBCode, vNextRasterReplacementFor, spliceVNextRasterImagesPlan, spliceVNextRasterImages } from '../VNext/VNextOutputs'

import { EditedText } from '../Source/EditedText'
import { VNextSourceSnapshot } from '../VNext/SourceSnapshot'
import { getVNextRootView } from '../VNext/VNextCommands'

const URL = 'https://hxovc.s-ul.eu/8maTVUz6'
const IMG = vNextRasterImageBBCode(URL)

/** Splice every raster node of `source` with the same URL. */
function splice(source: string): string {
  return spliceVNextRasterImages(createDocumentRevision(source), () => URL).output
}

describe('spliceRasterImages', () => {
  it('gives back the newline [/centre] swallows, so the blank line under the card stays', () => {
    // osu! publishes `[/centre]\n\n` as `</div><br />`: one newline eaten
    // (osu-harness). The card ate none, so the image needs one more.
    expect(splice('a\n\n[profilecard user=hxovc]text[/profilecard]\n\n[size=150]b[/size]'))
      .toBe(`a\n\n${IMG}\n\n\n[size=150]b[/size]`)
  })

  it('gives back a single newline too', () => {
    expect(splice('[profilecard user=hxovc][/profilecard]\nb')).toBe(`${IMG}\n\nb`)
  })

  it('adds nothing when no newline follows the card', () => {
    expect(splice('[profilecard user=hxovc][/profilecard]b')).toBe(`${IMG}b`)
    expect(splice('a\n[progress=50][/progress]')).toBe(`a\n${IMG}`)
  })

  it('counts a CRLF as one newline', () => {
    expect(splice('[progress=50][/progress]\r\n\r\nb')).toBe(`${IMG}\n\r\n\r\nb`)
  })

  it('splices every card back to front and leaves the ones without a URL as written', () => {
    const source = '[progress=10][/progress]\n[progress=20][/progress]\nend'
    const revision = createDocumentRevision(source)
    const [first] = collectVNextRasterNodes(revision)
    const firstHash = hashVNextRasterNode(revision, first)
    const out = spliceVNextRasterImages(revision, (hash) => (hash === firstHash ? URL : undefined)).output
    expect(out).toBe(`${IMG}\n\n[progress=20][/progress]\nend`)
  })
  it.each([
    ['EOF', '', 0, 1],
    ['LF at EOF', '\n', 1, 1],
    ['CRLF split across pieces at EOF', '\r\n', 1, 2],
    ['lone CR at EOF', '\r', 0, 2],
    ['CR before supplementary Unicode', '\r🌙', 0, 2],
    ['space before LF', ' \n', 0, 1],
    ['Unicode line separator', '\u2028\n', 0, 1],
    ['long blank tail', '\n'.repeat(16_400) + 'tail', 1, 1],
  ] as const)('reads only the newline budget: %s', (_case, tail, added, reads) => {
    const tag = '[progress=50][/progress]'
    const prefix = '[b]𠮷🌙[/b]\n'.repeat(375)
    const source = prefix + tag + tail
    const rev = createDocumentRevision(source)
    // Force the same source into a rope, splitting CRLF across distinct pieces.
    const editAt = prefix.length + tag.length + (tail.startsWith('\r\n') ? 1 : 0)
    const start = Math.min(editAt, source.length - 1)
    const reader = EditedText.replace(rev.source.reader, start, start + 1, source.charAt(start))
    expect(reader).toBeInstanceOf(EditedText)
    const rope = reader as EditedText
    const edited = { ...rev, source: VNextSourceSnapshot.fromReader(rope) }
    const [node] = collectVNextRasterNodes(edited)
    const sliceSpy = vi.spyOn(edited.source, 'slice')
    const charSpy = vi.spyOn(rope, 'charCodeAt')

    expect(node.utf16End).toBe(prefix.length + tag.length)
    expect(vNextRasterReplacementFor(edited, node, URL)).toBe(IMG + '\n'.repeat(added))
    expect(sliceSpy).not.toHaveBeenCalled()
    expect(charSpy.mock.calls).toEqual(Array.from({ length: reads }, (_, i) => [node.utf16End + i]))
    expect(rope.isMaterialized).toBe(false)
  })

  it('does not read the boundary if the original close already ate at least as much', () => {
    const rev = createDocumentRevision('[quote]x[/quote]\r\n\r\n')
    const [quote] = getVNextRootView(rev.syntax).children()
    const read = vi.spyOn(rev.source, 'slice')
    expect(quote.kindName).toBe('quote')
    expect(vNextRasterReplacementFor(rev, quote, URL)).toBe(IMG)
    expect(read).not.toHaveBeenCalled()
  })

  it('preserves both raster ranges and unchanged bytes around an edit', () => {
    const first = '[progress=20][/progress]'
    const second = '[profilecard user=Gabi]愛[/profilecard]'
    const lead = '🌙 Marea'
    const joiner = '\r\n' + '[i]texto[/i]\n'.repeat(350)
    const source = lead + first + joiner + second + '\n'
    const base = createDocumentRevision(source)
    const rev = applyEditToRevision(base, { start: 0, end: 0, insertedText: 'Hola ' })
    const [a, b] = collectVNextRasterNodes(rev)
    const sliceSpy = vi.spyOn(rev.source, 'slice')
    const plan = spliceVNextRasterImagesPlan(rev, () => URL)
    expect(plan.edits).toEqual([
      { start: 5 + lead.length, end: 5 + lead.length + first.length, insertedText: IMG + '\n' },
      { start: 5 + lead.length + first.length + joiner.length, end: b.utf16End, insertedText: IMG + '\n' },
    ])
    expect(a.utf16Start).toBe(plan.edits[0].start)
    expect(b.utf16End).toBe(rev.source.utf16Length - 1)
    expect(sliceSpy).not.toHaveBeenCalledWith(0, rev.source.utf16Length)
    expect(spliceVNextRasterImages(rev, () => URL).output).toBe('Hola ' + lead + IMG + '\n' + joiner + IMG + '\n\n')
    expect((rev.source.reader as EditedText).isMaterialized).toBe(false)
  })
})
