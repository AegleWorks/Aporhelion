import { describe, expect, it } from 'vitest'
import { createDocumentRevision } from './DocumentRevision'
import { renderVNextDocumentHtml, vNextLookOf } from './VNextRenderer'

const MAP = '[imagemap]\nhttps://x.y/a.png\n0 0 10 10 https://x.y T\n[/imagemap]'

/** What is drawn after the map: `br` ends its line, `blank` is an empty line. */
const after = (source: string, dialect: 'osu' | 'miliastry', folioMode: boolean): string => {
  const rev = createDocumentRevision(source, { dialect, pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 })
  const html = renderVNextDocumentHtml(rev.syntax, rev.source, { theme: vNextLookOf(dialect), revision: rev, folioMode })
  return html
    .slice(html.lastIndexOf('</a>') + 4)
    .replace(/<span[^>]* hidden[^>]*><\/span>/g, '')
    .replace(/<div class="bb-empty-line"[^>]*><br><\/div>/g, '|blank|')
    .replace(/<br[^>]*>/g, '|br|')
    .replace(/<[^>]+>/g, '')
}

describe('the line an image map is on', () => {
  for (const dialect of ['osu', 'miliastry'] as const) {
    for (const folioMode of [false, true]) {
      it(`${dialect}${folioMode ? ' in Folio' : ''}: the second line break ends the line, and only a third one leaves it empty`, () => {
        expect(after(`${MAP}\nb`, dialect, folioMode)).toBe('b')
        expect(after(`${MAP}\n\nb`, dialect, folioMode)).toBe('|br|b')
        expect(after(`${MAP}\n\n\nb`, dialect, folioMode)).toBe('|br||blank|b')
      })
    }
  }
})
