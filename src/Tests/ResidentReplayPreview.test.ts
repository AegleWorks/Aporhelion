import { describe, expect, it } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { compileBBCodePages } from '../BBCode/BBCodePages'
import { getMountedBlockReplay } from '../Incremental/BlockSplice'
import { patchBlocksInto } from '../Visitors/BlockPatcher'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { sliceRootForViewport } from '../Visitors/ViewportVirtualizer'
import type { NodeId } from '../Types/core'

const paragraph = '[quote]A repeated paragraph with a marked text node.[/quote]\n\n'
const source = paragraph.repeat(480)

function openModel(): BBCodeDocumentModel {
  const compiledPages = compileBBCodePages(source, 'miliastry', { residentSyntax: true })
  return new BBCodeDocumentModel({ source, compiledPages, autoAnalyze: false })
}

function normalizedHTML(html: string): string {
  const reference = document.createElement('div')
  reference.innerHTML = html
  return reference.innerHTML
}

describe('resident replay preview', () => {
  it('patches far-apart changes while preserving the DOM and distinct IDs of identical occurrences', () => {
    const model = openModel()
    const saved = model.captureResidentRevision()!
    const edits = [48, 414].map(line => {
      const start = line * paragraph.length + paragraph.indexOf('A')
      return { start, end: start + 1, text: 'Z' }
    })
    expect(model.applyChanges(edits, model.version)).toBe(true)
    const edited = model.captureResidentRevision()!
    expect(edited).toBeDefined()

    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const container = document.createElement('div')
    const before = model.redRoot!
    patchBlocksInto(container, before, { renderer })
    const quotes = [...container.querySelectorAll('blockquote')]
    const middle = quotes[220]
    const identical = quotes[221]
    const middleId = middle.getAttribute('data-node-id')! as NodeId
    const marker = middle.querySelector('[data-bb-leaf]')!
    const leafId = marker.getAttribute('data-bb-leaf')! as NodeId
    expect(middleId).not.toBe(identical.getAttribute('data-node-id'))

    for (const revision of [saved, edited, saved]) {
      const previous = model.redRoot!
      const root = model.restoreResidentRevision(revision)!
      expect(getMountedBlockReplay(root, previous)).toHaveLength(2)
      const stats = patchBlocksInto(container, root, { renderer })
      expect(stats).toMatchObject({ mode: 'blocks', windowed: true })
      expect(stats.patched).toBeLessThanOrEqual(12)
      expect(container.querySelectorAll('blockquote')[220]).toBe(middle)
      expect(container.querySelectorAll('blockquote')[221]).toBe(identical)
      expect(middle.querySelector('[data-bb-leaf]')).toBe(marker)
      expect(root.findById(leafId)?.root).toBe(root)
      expect(root.findById(middleId)?.range.start).toBe(220 * paragraph.length)
      expect(container.innerHTML).toBe(normalizedHTML(renderer.render(root)))
    }

    // A frame can skip a revision. Green equality with the painted revision
    // does not prove that it got its IDs from the same Red projection.
    const painted = model.redRoot!
    model.restoreResidentRevision(edited)
    const skipped = model.restoreResidentRevision(saved)!
    expect(skipped.green).toBe(painted.green)
    expect(getMountedBlockReplay(skipped, painted)).toBeUndefined()
    patchBlocksInto(container, skipped, { renderer })
    expect(container.innerHTML).toBe(normalizedHTML(renderer.render(skipped)))
  })

  it('keeps the mounted DOM when a matched window shifts ranks on undo', () => {
    const model = openModel()
    const saved = model.captureResidentRevision()!
    const at = paragraph.length * 30
    const rank = model.redRoot!.findNodeAtOffset(paragraph.length * 211)!.index
    model.applyChange({ start: at, end: at, text: paragraph })
    const before = model.redRoot!
    const delta = before.childCount - saved.green.childCount
    expect(delta).toBeGreaterThan(0)
    expect(model.captureResidentRevision()).toBeDefined()

    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const container = document.createElement('div')
    const from = rank
    const to = from + 24
    const painted = sliceRootForViewport(before, from + delta, to + delta)
    patchBlocksInto(container, painted, { renderer })
    const first = container.querySelector('blockquote')!
    const id = first.getAttribute('data-node-id')! as NodeId
    const oldStart = before.findById(id)!.range.start

    const root = model.restoreResidentRevision(saved)!
    const target = sliceRootForViewport(root, from, to)
    expect(getMountedBlockReplay(target, painted)).toEqual([])
    expect(patchBlocksInto(container, target, { renderer })).toMatchObject({ patched: 0, windowed: true })
    expect(container.querySelector('blockquote')).toBe(first)
    const hit = root.findById(id)!
    expect(hit.root).toBe(root)
    expect(hit.range.start).toBe(oldStart - paragraph.length)
    expect(container.innerHTML).toBe(normalizedHTML(renderer.render(target)))
  })
})
