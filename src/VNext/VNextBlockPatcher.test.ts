/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest'
import { createDocumentRevision, applyEditToRevision } from './DocumentRevision'
import { renderVNextDocumentHtml } from './VNextRenderer'
import { tryPatchVNextFastProse } from './VNextBlockPatcher'

const BASE_OPTS = {
  dialect: 'miliastry' as const,
  pairing: 'quasar' as const,
  strictMode: false,
  tagRegistryVersion: 1,
}

const RENDER_OPTS = {
  theme: 'miliastry' as const,
  folioMode: true,
  emitOccurrenceIds: true,
  emitNodeIds: true,
}

function mountRevision(source: string) {
  const rev = createDocumentRevision(source, BASE_OPTS)
  const container = document.createElement('div')
  container.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...RENDER_OPTS, revision: rev })
  return { rev, container }
}

function fullHtml(rev: ReturnType<typeof createDocumentRevision>) {
  const tmp = document.createElement('div')
  tmp.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...RENDER_OPTS, revision: rev })
  return tmp.innerHTML
}

describe('tryPatchVNextFastProse multi-revision surgical parity', () => {
  it('patches a 10-keystroke burst with null directDelta and preserves untouched DOM nodes', () => {
    const initial = '[box=First]Alpha text[/box]\n[box=Second]Hello world[/box]\n[box=Third]Omega text[/box]'
    const { rev: rev0, container } = mountRevision(initial)
    const firstBoxBefore = container.children[0]
    const thirdBoxBefore = container.children[2]

    // Simulate 10 rapid keystrokes between two rAF frames inside "Second" box
    let rev = rev0
    const insertBase = initial.indexOf('Hello') + 5
    for (let i = 0; i < 10; i++) {
      rev = applyEditToRevision(rev, {
        start: insertBase + i,
        end: insertBase + i,
        insertedText: String.fromCharCode(65 + i),
      })
    }

    // directDelta is null (coalesced across 10 revisions)
    const patched = tryPatchVNextFastProse(container, rev, null, RENDER_OPTS, rev0)
    expect(patched).toBe(true)
    expect(container.children[0]).toBe(firstBoxBefore)
    expect(container.children[2]).toBe(thirdBoxBefore)
    expect(container.innerHTML).toBe(fullHtml(rev))
  })

  it('patches multi-line paste and inline structural tags inside a promoted box while preserving open state', () => {
    const inner = Array.from({ length: 45 }, (_, i) => `[b]Item ${i}[/b] body line\n`).join('')
    const initial = `[box=One]Before[/box]\n[box=Two]${inner}Inside box[/box]\n[box=Three]After[/box]`
    const { rev: rev0, container } = mountRevision(initial)
    const boxes = container.querySelectorAll('details, .js-spoilerbox')
    const secondBox = boxes[1] as HTMLElement
    expect(secondBox).toBeTruthy()
    secondBox.setAttribute('open', '')
    const firstElBefore = container.firstElementChild
    const lastElBefore = container.lastElementChild

    const pos = initial.indexOf('Inside') + 6
    const rev1 = applyEditToRevision(rev0, {
      start: pos,
      end: pos,
      insertedText: ' [b]pasted bold[/b]\n[i]second line[/i]',
    })

    const patched = tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)
    expect(patched).toBe(true)
    expect(container.firstElementChild).toBe(firstElBefore)
    expect(container.lastElementChild).toBe(lastElBefore)
    expect(secondBox.hasAttribute('open')).toBe(true)

    secondBox.removeAttribute('open')
    expect(container.innerHTML).toBe(fullHtml(rev1))
  })

  it('patches multi-step undo/redo inside a promoted container with exact HTML parity', () => {
    const inner = Array.from({ length: 45 }, (_, i) => `[b]Row ${i}[/b] text\n`).join('')
    const initial = `[box=Head]Top[/box]\n[quote]${inner}Start text here[/quote]\n[box=Foot]End[/box]`
    const { rev: rev0, container } = mountRevision(initial)
    const lastElBefore = container.lastElementChild

    const pos = initial.indexOf('here') + 4
    const rev1 = applyEditToRevision(rev0, { start: pos, end: pos, insertedText: ' [u]added[/u]' })
    expect(tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)).toBe(true)
    expect(container.innerHTML).toBe(fullHtml(rev1))

    // Undo back to original text
    const rev2 = applyEditToRevision(rev1, { start: pos, end: pos + 13, insertedText: '' })
    expect(tryPatchVNextFastProse(container, rev2, null, RENDER_OPTS, rev1)).toBe(true)
    expect(container.lastElementChild).toBe(lastElBefore)
    expect(container.innerHTML).toBe(fullHtml(rev2))
  })

  it('splices top-level inserted/pasted/undone blocks between unchanged block anchors with exact HTML parity', () => {
    const filler = Array.from({ length: 45 }, (_, i) => `[b]Line ${i}[/b] text\n`).join('')
    const initial = `[box=Before]${filler}Top[/box]\nMiddle line\n[box=After]${filler}Bottom[/box]`
    const { rev: rev0, container } = mountRevision(initial)
    const beforeBox = container.firstElementChild
    const afterBox = container.lastElementChild

    const insertPos = initial.indexOf('Middle line')
    const pasted = '[box=Inserted][b]Pasted[/b] block[/box]\n[quote]Second pasted[/quote]\n'
    const rev1 = applyEditToRevision(rev0, { start: insertPos, end: insertPos, insertedText: pasted })

    expect(tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)).toBe(true)
    expect(container.firstElementChild).toBe(beforeBox)
    expect(container.lastElementChild).toBe(afterBox)
    expect(container.innerHTML).toBe(fullHtml(rev1))

    // Undo the top-level structural insertion
    const rev2 = applyEditToRevision(rev1, { start: insertPos, end: insertPos + pasted.length, insertedText: '' })
    expect(tryPatchVNextFastProse(container, rev2, null, RENDER_OPTS, rev1)).toBe(true)
    expect(container.firstElementChild).toBe(beforeBox)
    expect(container.lastElementChild).toBe(afterBox)
    expect(container.innerHTML).toBe(fullHtml(rev2))
  })

  it('falls back cleanly (returns false) when a top-level sibling is deleted or added', () => {
    const initial = '[box=One]A[/box]\n[box=Two]B[/box]'
    const { rev: rev0, container } = mountRevision(initial)

    // Delete the entire first top-level box
    const rev1 = applyEditToRevision(rev0, { start: 0, end: initial.indexOf('\n') + 1, insertedText: '' })
    expect(tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)).toBe(false)
  })
})
