/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest'
import type { BackendRevisionDelta } from './backendContract'
import type { Utf16Offset } from './contracts'
import { applyEditToRevision, createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { tryPatchVNextFastProse } from './VNextBlockPatcher'
import { renderVNextDocumentHtml } from './VNextRenderer'

/**
 * Writing between the pictures of a box must leave the pictures alone (a new
 * `<img>`, or another `src`, collapses the page while it loads) and must give
 * them the ids of the new revision (Folio finds the caret beside one by id).
 */

const RENDER = { theme: 'osu', folioMode: true, emitOccurrenceIds: true, emitNodeIds: true, allowBlobImages: true } as const

const img = (n: number) => `[img]https://i.ppy.sh/${n}.png[/img]`
const link = (n: number) => `[url=https://osu.ppy.sh/${n}]${img(n)}[/url]`

/** `|` is the caret. */
const FIXTURES: Record<string, string> = {
  'an empty line': `intro\n[box=Pics]${img(1)}\n|\n${img(2)}\n${img(3)}[/box]\nend`,
  'the start of a line': `intro\n[box=Pics]\n${img(1)}\n|${img(2)}\n${img(3)}\n[/box]\nend`,
  'pictures side by side': `intro\n[box=Pics]${img(1)}|${img(2)}${img(3)}[/box]\nend`,
  'after the last picture': `intro\n[box=Pics][centre]${img(1)}\n${img(2)}|[/centre][/box]\nend`,
  'a centred mosaic': `intro\n[box=Pics][centre]${img(1)}${img(2)}\n|\n${img(3)}${img(4)}[/centre][/box]\nend`,
  'linked pictures': `intro\n[box=Pics]${link(1)}|${link(2)}${link(3)}[/box]\nend`,
  'the same picture repeated': `intro\n[box=Pics]${img(1)}${img(1)}|${img(1)}[/box]\nend`,
}

function mount(rev: VNextDocumentRevision): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...RENDER, revision: rev })
  return el
}

function edit(el: HTMLElement, rev: VNextDocumentRevision, start: number, end: number, insertedText: string): VNextDocumentRevision {
  const next = applyEditToRevision(rev, { start: start as Utf16Offset, end: end as Utf16Offset, insertedText })
  const d = next.deltaFromParent!
  const delta = {
    baseRevisionId: d.baseRevisionId,
    targetRevisionId: d.targetRevisionId,
    repairScope: d.repairScope ?? 'full-document',
    utf16Edits: d.utf16Edits,
  } as BackendRevisionDelta
  expect(tryPatchVNextFastProse(el, next, delta, RENDER, rev)).toBe(true)
  return next
}

describe.each(['miliastry', 'osu'] as const)('writing between the pictures of a box (%s)', (dialect) => {
  const options = { dialect, pairing: dialect === 'osu' ? 'osu' : 'quasar', strictMode: false, tagRegistryVersion: 1 } as const

  it.each(Object.entries(FIXTURES))('%s', (_name, marked) => {
    const at = marked.indexOf('|')
    for (const typed of ['x', ' ', '\n']) {
      const first = createDocumentRevision(marked.replace('|', ''), options)
      const el = mount(first)
      const pictures = [...el.querySelectorAll('img')]

      const written = edit(el, first, at, at, typed)
      expect([...el.querySelectorAll('img')]).toEqual(pictures)
      expect([...el.querySelectorAll('img')].every((node, i) => node === pictures[i])).toBe(true)
      expect(el.innerHTML).toBe(mount(written).innerHTML)

      const erased = edit(el, written, at, at + 1, '')
      expect([...el.querySelectorAll('img')].every((node, i) => node === pictures[i])).toBe(true)
      expect(el.innerHTML).toBe(mount(erased).innerHTML)
    }
  })

  it('takes one picture out without touching the others', () => {
    const source = `[box=Pics]${img(1)}${img(2)}${img(3)}[/box]`
    const first = createDocumentRevision(source, options)
    const el = mount(first)
    const [one, , three] = el.querySelectorAll('img')
    const start = source.indexOf(img(2))
    const next = edit(el, first, start, start + img(2).length, '')
    const left = [...el.querySelectorAll('img')]
    expect(left).toHaveLength(2)
    expect(left[0]).toBe(one)
    expect(left[1]).toBe(three)
    expect(el.innerHTML).toBe(mount(next).innerHTML)
  })
})
