import { describe, expect, it } from 'vitest'
import { createDocumentRevision } from './DocumentRevision'
import { vNextLookOf, renderVNextDocumentHtml } from './VNextRenderer'

/**
 * A closer that crosses its opener draws nothing, but osu! still swallows the
 * newlines around it. Where the lines fall was read off osu-web's own output.
 */

const MODES = [
  { dialect: 'osu', pairing: 'quasar' },
  { dialect: 'miliastry', pairing: 'quasar' },
] as const

type Mode = (typeof MODES)[number] | { dialect: 'osu'; pairing: 'osu' }

function render(source: string, mode: Mode): string {
  const rev = createDocumentRevision(source, { ...mode, strictMode: false, tagRegistryVersion: 1 })
  return renderVNextDocumentHtml(rev.syntax, rev.source, { theme: vNextLookOf(mode.dialect), revision: rev })
}

/** What is drawn between two texts: `|` ends a line, `_` is a blank one, `/` a block edge. */
function between(html: string, from: string, to: string): string {
  const start = html.indexOf(from) + from.length
  return html
    .slice(start, html.indexOf(to, start))
    .replace(/<span data-bb-nl hidden[^>]*><\/span>/g, '')
    .replace(/<div class="bb-empty-line"[^>]*><br><\/div>/g, '_')
    .replace(/<br[^>]*>/g, '|')
    .replace(/<\/?(?:div|details|summary|ul|ol|li|blockquote|h2)\b[^>]*>/g, '/')
    .replace(/<[^>]*>/g, '')
    .replace(/\/+/g, '/')
}

for (const mode of MODES) {
  describe(`crossed closers, ${mode.dialect}/${mode.pairing}`, () => {
    it('add no line after the block they were written for', () => {
      const html = render('[centre][notice][box=T]one\n[/centre]\n[/box]\n[/notice]\n[centre]two[/centre]', mode)
      expect(between(html, 'one', 'two')).not.toMatch(/[|_]\//)
      expect(between(html, 'one', 'two')).not.toMatch(/\/[|_]/)
    })

    it('end the line of the text written before them', () => {
      const html = render('[centre][notice]a[/centre]\none[/notice]\ntwo', mode)
      expect(between(html, 'one', 'two')).toBe('|')
    })

    it('leave the blank lines past the newline they swallow', () => {
      const html = render('[centre][notice]a[/centre]\none[/notice]\n\n\ntwo', mode)
      expect(between(html, 'one', 'two')).toBe('|__')
    })
  })
}

describe('breaks before a closing tag', () => {
  /** Enough lines to end the block in a chunk of its own, which is rendered and cached whole. */
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `[b]L${i}[/b] text`).join('\n\n\n')

  it.each([...MODES, { dialect: 'osu', pairing: 'osu' } as const])('never take the text of the chunk with them, $dialect/$pairing', (mode) => {
    for (const count of [10, 43, 44, 45, 46, 60, 90, 130]) {
      const html = render(`[notice]${lines(count)}\n\n[/notice]\nend`, mode)
      expect(html.match(/>L\d+</g), `${count} lines`).toHaveLength(count)
      expect(between(html, `L${count - 1}</strong> text`, 'end')).toBe('/')
    }
  })
})
