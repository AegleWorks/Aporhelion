/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest'
import { applyEditToRevision, createDocumentRevision } from './DocumentRevision'
import { tryPatchVNextFastProse } from './VNextBlockPatcher'
import { vNextLookOf, renderVNextDocumentHtml } from './VNextRenderer'
import { walkTopLevel } from './SyntaxCursor'

/**
 * A window of the page draws what the whole page draws there. The newlines a
 * tag swallows are decided by its neighbours, so this only holds when a render
 * that skips a node still accounts for it.
 */

const MODES = [
  { dialect: 'osu', pairing: 'osu' },
  { dialect: 'osu', pairing: 'quasar' },
  { dialect: 'miliastry', pairing: 'quasar' },
  { dialect: 'lyne', pairing: 'quasar' },
] as const

type Revision = ReturnType<typeof createDocumentRevision>
type Mode = (typeof MODES)[number]

const open = (source: string, mode: Mode): Revision =>
  createDocumentRevision(source, { ...mode, strictMode: false, tagRegistryVersion: 1 })

const optionsFor = (mode: Mode, folioMode = true) =>
  ({ theme: vNextLookOf(mode.dialect), folioMode, emitOccurrenceIds: true, emitNodeIds: true }) as const

function render(rev: Revision, mode: Mode, folioMode: boolean, windowRange?: { start: number; end: number }): string {
  return renderVNextDocumentHtml(rev.syntax, rev.source, { ...optionsFor(mode, folioMode), revision: rev, windowRange })
}

function topLevelEnds(rev: Revision): number[] {
  const ends: number[] = []
  walkTopLevel(rev.syntax, (_kind, _occurrenceId, _start, end) => {
    if (end < rev.source.utf16Length) ends.push(end)
  })
  return ends
}

/** Long enough that a block and the lines after it land in separate chunks. */
const LONG = Array.from({ length: 60 }, (_, i) => `[b]Line ${i}[/b] text`).join('\n')

const PAGES: Record<string, string> = {
  'one newline swallowed': '[centre]a[/centre]\n\n[notice]b[/notice]\n\n[heading]c[/heading]\n\n\n[code]d[/code]\n\ne',
  'two newlines swallowed': '[list][*]a[/list]\n\n[b]b[/b]\n[quote]c[/quote]\n\n\n\nd',
  'a drawn node ends the run': '[list][*]a[/list]\n[img]https://a.example/b.png[/img]\n\n[gradient=#fff,#000]c[/gradient]\nd',
  'closers osu! discards': 'a[/notice]\n\n\nb[/centre]\n[/list]\n\n\nc',
  'blocks with nothing inside': '[notice][/notice]\n\n[box=T][/box]\n\n[centre][/centre]\n\na',
  'an item outside its list': '[centre]a[/centre]\n\n[*]b\n\n[*]c\n\n[notice]d[/notice]\n\n',
  'long blocks': `[box=A]${LONG}[/box]\n\n[notice]${LONG}[/notice]\n\n\n[list][*]${LONG}[/list]\n\n\n${LONG}`,
}

describe('windowRange draws the same page as the full render', () => {
  for (const mode of MODES) {
    for (const [name, source] of Object.entries(PAGES)) {
      it(`${mode.dialect}/${mode.pairing}: ${name}`, () => {
        const rev = open(source, mode)
        const ends = topLevelEnds(rev)
        expect(ends.length).toBeGreaterThan(0)
        for (const folioMode of [true, false]) {
          const full = render(rev, mode, folioMode)
          for (const cut of ends) {
            const stitched =
              render(rev, mode, folioMode, { start: 0, end: cut }) +
              render(rev, mode, folioMode, { start: cut, end: source.length })
            expect(stitched, `cut at ${cut}, folio ${folioMode}`).toBe(full)
          }
        }
      })
    }
  }
})

describe('editing the blank line between two blocks', () => {
  const SOURCE =
    '[centre]Name[/centre]\n\n[notice]Note[/notice]\n\n[heading]Start[/heading]\n[list]\n[*]a\n[/list]\n\n[heading]About[/heading]\ntext'
  const blankLines = [...SOURCE.matchAll(/\n(?=\n)/g)].map((m) => m.index + 1)

  for (const mode of MODES) {
    it(`${mode.dialect}/${mode.pairing}: leaves the page as it was once the text is gone`, () => {
      const options = optionsFor(mode)
      const fresh = (rev: Revision) => {
        const el = document.createElement('div')
        el.innerHTML = render(rev, mode, true)
        return el.innerHTML
      }
      let patched = 0
      for (const at of blankLines) {
        for (const typed of ['a', '\n']) {
          let rev = open(SOURCE, mode)
          const container = document.createElement('div')
          container.innerHTML = render(rev, mode, true)
          for (const edit of [
            { start: at, end: at, insertedText: typed },
            { start: at, end: at + 1, insertedText: '' },
          ]) {
            const next = applyEditToRevision(rev, edit)
            if (tryPatchVNextFastProse(container, next, null, options, rev)) patched++
            else container.innerHTML = render(next, mode, true)
            expect(container.innerHTML, `${JSON.stringify(typed)} at ${at}`).toBe(fresh(next))
            rev = next
          }
        }
      }
      // osu! pairing re-reads the whole page, so only the others take the partial path.
      if (mode.pairing === 'quasar') expect(patched).toBeGreaterThan(0)
    })
  }
})
