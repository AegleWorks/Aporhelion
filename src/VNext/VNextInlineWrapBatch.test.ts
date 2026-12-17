import { describe, expect, it } from 'vitest'
import { createDocumentRevision } from './DocumentRevision'
import { findAtOffset, walkPreorder } from './SyntaxCursor'
import { toggleInlineFormatPlan } from './VNextCommands'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { assertRevisionInvariants } from './invariants'

function tree(revision: ReturnType<typeof createDocumentRevision>) {
  const rows: unknown[] = []
  walkPreorder(revision.syntax, node => rows.push([
    node.kindName, node.utf16Start, node.utf16End, node.leading, node.trailing, node.attrText,
  ]), revision.source)
  return rows
}

describe('bounded formatting batch repair', () => {
  it('reuses distant chunks and retains the two original edits as one undo/redo step', () => {
    const source = 'Tournament schedule: start here\n' + '[box=Round][b]Mappool[/b][/box]\n'.repeat(600)
    const backend = VNextSyntaxBackend.open(source)
    const before = backend.store.current
    const plan = toggleInlineFormatPlan(before, { start: 11, end: 19 }, 'bold')
    expect(plan.edits).toEqual([
      { start: 11, end: 11, insertedText: '[b]' },
      { start: 19, end: 19, insertedText: '[/b]' },
    ])
    const events: unknown[] = []
    backend.on('revision_changed', event => events.push(event))
    const tx = backend.applyEdits(plan.edits)
    if (!tx.ok) throw tx.error
    const after = backend.store.current
    expect(tx.delta?.repairScope).toBe('local-chunk')
    expect(events).toHaveLength(1)
    expect(after.deltaFromParent?.utf16Edits).toEqual(plan.edits)
    expect(after.syntax.root.occurrenceId).toBe(before.syntax.root.occurrenceId)
    expect(after.deltaFromParent!.chunksCreated).toBeLessThan(4)
    expect(after.tokenTelemetry!.physicalTokensResummarized).toBeLessThan(1100)
    expect(after.tokenTelemetry!.pagesReused).toBeGreaterThan(0)

    const expected = source.slice(0, 11) + '[b]' + source.slice(11, 19) + '[/b]' + source.slice(19)
    const fresh = createDocumentRevision(expected, before.dialectConfig, before.syntax.config)
    expect(findAtOffset(after.syntax, expected.length - 100)?.occurrenceId).toBe(
      findAtOffset(before.syntax, source.length - 100)?.occurrenceId,
    )
    expect(after.source.slice(0, after.source.utf16Length)).toBe(expected)
    expect(tree(after)).toEqual(tree(fresh))
    expect(after.tokenIndex.root.summary).toEqual(fresh.tokenIndex.root.summary)
    assertRevisionInvariants(after)
    expect(backend.undo()?.revisionId).toBe(before.id)
    expect(backend.canUndo).toBe(false)
    expect(backend.redo()?.revisionId).toBe(after.id)
    backend.dispose()
  })

  it.each([
    ['newline run split across chunks', 'top\n\nordinary paragraph\nrest', 3],
    ['crossed closer still pending after the paragraph', '[i][b]start[/i]\nordinary paragraph\n[/b]', 128],
    ['raw code near page boundary', '[code][b]raw[/b][/code]\nordinary paragraph', 128],
    ['active frame near the nesting cap',
      '[i]'.repeat(255) + 'ordinary paragraph' + '[/i]'.repeat(255), 128],
  ] as const)('retains full parse for %s', (_why, prefix, chunkCapacity) => {
    const source = prefix + '\n[box=Archive]unchanged reference[/box]'.repeat(600)
    const layout = { chunkCapacity, branchFactor: 4, tokensPerPage: 3 }
    const config = { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 } as const
    const backend = VNextSyntaxBackend.open(source, config, layout)
    const start = source.indexOf('ordinary') + 1
    const end = start + 4
    const plan = toggleInlineFormatPlan(backend.store.current, { start, end }, 'bold')
    const tx = backend.applyEdits(plan.edits)
    if (!tx.ok) throw tx.error
    expect(tx.delta?.repairScope).toBe('full-document')
    const truth = createDocumentRevision(source.slice(0, start) + '[b]' + source.slice(start, end) +
      '[/b]' + source.slice(end), config, layout)
    const current = backend.store.current
    expect(tree(current)).toEqual(tree(truth))
    expect(current.tokenIndex.root.summary).toEqual(truth.tokenIndex.root.summary)
    assertRevisionInvariants(current)
    backend.dispose()
  })
})
