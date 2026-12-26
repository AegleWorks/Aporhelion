import { describe, expect, it } from 'vitest'
import type { DialectConfig, RepairScope, Utf16Edit } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import { findAtOffset, walkPreorder } from './SyntaxCursor'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { exportVNextBBCode } from './VNextExporter'
import { assertRevisionInvariants } from './invariants'

const config = (pairing: 'quasar' | 'osu'): DialectConfig => ({
  dialect: pairing === 'osu' ? 'osu' : 'miliastry', strictMode: false, pairing, tagRegistryVersion: 1,
})
const layout = { chunkCapacity: 5, branchFactor: 3, tokensPerPage: 3 }
const edit = (start: number, length: number, insertedText: string): Utf16Edit =>
  ({ start, end: start + length, insertedText })

function syntax(r: VNextDocumentRevision) {
  const nodes: unknown[] = []
  walkPreorder(r.syntax, n => nodes.push([n.kindName, n.utf16Start, n.utf16End,
    n.leading, n.trailing, n.attrText, n.syntheticText]), r.source)
  return nodes
}
const diag = (b: VNextSyntaxBackend) => b.diagnostics().map(d => [d.code, d.start, d.end, d.message])

function check(source: string, edits: Utf16Edit[], scope: RepairScope, pairing: 'quasar' | 'osu', anchor?: string) {
  const b = VNextSyntaxBackend.open(source, config(pairing), layout)
  const before = b.store.current
  b.renderHtml()
  const beforeDiag = diag(b)
  let events = 0
  b.on('revision_changed', () => events++)
  const expected = [...edits].sort((a, c) => c.start - a.start)
    .reduce((s, e) => s.slice(0, e.start) + e.insertedText + s.slice(e.end), source)
  const tx = b.applyEdits(edits)
  if (!tx.ok) throw tx.error
  const after = b.store.current, ref = VNextSyntaxBackend.open(expected, config(pairing), layout)
  try {
    expect(events).toBe(1)
    expect(tx.delta?.repairScope).toBe(scope)
    expect(after.deltaFromParent?.utf16Edits).toEqual(edits)
    expect(after.parentRevisionId).toBe(before.id)
    expect(after.syntax.revisionId).toBe(after.id)
    expect(b.store.telemetry().totalRevisionsInHistory).toBe(2)
    expect(after.source.slice(0, after.source.utf16Length)).toBe(expected)
    expect(syntax(after)).toEqual(syntax(ref.store.current))
    expect(b.renderHtml()).toBe(ref.renderHtml())
    expect(diag(b)).toEqual(diag(ref))
    expect(after.tokenIndex.pages.map(p => p.summary)).toEqual(ref.store.current.tokenIndex.pages.map(p => p.summary))
    expect(exportVNextBBCode(after.syntax, after.source, { target: 'osu' })).toBe(
      exportVNextBBCode(ref.store.current.syntax, ref.store.current.source, { target: 'osu' }))
    assertRevisionInvariants(after)
    if (anchor) {
      const oldNode = findAtOffset(before.syntax, source.indexOf(anchor))!
      const newNode = findAtOffset(after.syntax, expected.indexOf(anchor))!
      expect(newNode.occurrenceId).toBe(oldNode.occurrenceId)
      expect(newNode.target).toBe(oldNode.target)
    }
    expect(b.undo()?.revisionId).toBe(before.id)
    expect(b.canUndo).toBe(false)
    expect(diag(b)).toEqual(beforeDiag)
    expect(b.redo()?.revisionId).toBe(after.id)
    expect(diag(b)).toEqual(diag(ref))
  } finally { b.dispose(); ref.dispose() }
}

describe.each(['osu', 'quasar'] as const)('bounded prose transaction (%s)', pairing => {
  it('uses one revision for disjoint replacements, with stable untouched chunks', () => {
    const source = '[b]◆[/b]\r\n' + '[b]Anchor[/b]\r\n'.repeat(30) + '[i]◆[/i]'
    check(source, [edit(source.lastIndexOf('◆'), 1, '★'), edit(3, 1, '★')], 'local-chunk', pairing, 'Anchor')
  })
  it('combines insert, delete, growth and shrinking in one leaf and other leaves', () => {
    const source = '[b]ab🌸cde[/b]\n[box=section]fghijk[/box]\n[b]unclosed'
    check(source, [edit(source.indexOf('jk'), 2, 'Ñ'), edit(4, 1, ''), edit(7, 0, 'á🌸'), edit(8, 2, 'z')],
      'local-chunk', pairing)
  })
  it.each([
    ['tag', '[b]Hello[/b]', 1, 1, 'i'],
    ['dollar/export summary', 'Price $9', 6, 1, 'q'],
    ['list whitespace', '[list]   [*]hi[/list]', 7, 1, 'x'],
    ['raw bracket', '[code]Hello[/code]', 7, 1, '['],
    ['full deletion', '[i]x[/i]', 3, 1, ''],
    ['bare link scheme', '[url]htxp://host[/url]', 7, 1, 't'],
    ['bracket seam', '[ abc]', 1, 1, ''],
    ['split surrogate', 'a🌸b', 1, 1, 'x'],
    ['line break', 'Words', 2, 1, '\n'],
  ] as const)('abandons the whole draft on %s', (_name, head, start, width, replacement) => {
    const src = head + '\n[b]Later[/b]'
    check(src, [edit(start, width, replacement), edit(src.indexOf('Later'), 1, 'M')], 'full-document', pairing)
  })
  it('uses a bounded fallback above 128 edits and refuses overlaps without a commit', () => {
    const s = 'abc '.repeat(129)
    check(s, Array.from({ length: 129 }, (_, i) => edit(i * 4, 1, 'Z')), 'full-document', pairing)
    const b = VNextSyntaxBackend.open(s, config(pairing))
    const before = b.store.current
    expect(b.applyEdits([edit(2, 3, 'Hi'), edit(4, 2, 'No')]).ok).toBe(false)
    expect(b.store.current).toBe(before)
    expect(b.canUndo).toBe(false)
    b.dispose()
  })
})
