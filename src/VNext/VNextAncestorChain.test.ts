import { describe, expect, it } from 'vitest'
import { EXPERIMENTAL_REFERENCE_LAYOUT } from './contracts'
import { createDocumentRevision, createSyntheticRevision } from './DocumentRevision'
import { findVNextAncestorChain, getVNextRootView } from './VNextCommands'
import { walkPreorder } from './SyntaxCursor'
import { VNextEditingSession } from './VNextEditingSession'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import type { VNextSyntaxSnapshot } from './SyntaxSnapshot'

function checkOffsets(snapshot: VNextSyntaxSnapshot) {
  for (let offset = -1; offset <= snapshot.root.utf16Width + 1; offset++) {
    let node = getVNextRootView(snapshot)
    const expected = [node.occurrenceId]
    while (true) {
      const child = node.children().find((c, i, siblings) =>
        offset >= c.utf16Start && (offset < c.utf16End ||
          (offset === c.utf16End && i === siblings.length - 1 && c.utf16Start === c.utf16End)))
      if (!child) break
      expected.push(child.occurrenceId)
      node = child
    }
    expect(findVNextAncestorChain(snapshot, offset).map(c => c.occurrenceId), String(offset)).toEqual(expected)
  }
}

describe('caret ancestor lookup', () => {
  it('includes both sides of a caret boundary and stops across branches', () => {
    const tag = '[size=150]a[/size]'
    const rev = createDocumentRevision((tag + '[size=90]b[/size]\n').repeat(20), undefined, {
      ...EXPERIMENTAL_REFERENCE_LAYOUT, chunkCapacity: 4, branchFactor: 2,
    })
    const sizes: string[] = []
    walkPreorder(rev.syntax, n => {
      if (n.kindName === 'font_size') sizes.push(n.attrText!)
    }, rev.source, tag.length)
    expect(sizes).toEqual(['=150', '=90'])
    let visits = 0
    walkPreorder(rev.syntax, () => ++visits < 5)
    expect(visits).toBe(5)
  })

  it('matches block indices after editing nested text and across blank lines', () => {
    const session = new VNextEditingSession(VNextSyntaxBackend.open('[box=x][b]a[/b][/box]\n\n[heading]b[/heading]'))
    session.insertText(10, '😀')
    const blocks = session.listTopLevelBlocks()
    expect(blocks.map(b => b.kind)).toEqual(['box', 'heading'])
    const length = session.source.length
    for (let i = 0; i <= length; i++) {
      const block = blocks.find(b => b.start <= i && i <= b.end)
      const caret = session.resolveCaretContext(i)
      expect(caret.enclosingBlockIndex).toBe(block?.index ?? -1)
      expect(caret.enclosingBlockOccId).toBe(block?.occurrenceId ?? null)
    }
  })

  it.each([4, 128])('matches the full walk across chunks of capacity %i', chunkCapacity => {
    const text = '[heading]abc[/heading]\n[box=x]' + '[b]😀[/b] [i]y[/i]\n'.repeat(12) + '[/box]\n'
    checkOffsets(createDocumentRevision(text.repeat(2), undefined, {
      ...EXPERIMENTAL_REFERENCE_LAYOUT, branchFactor: 2, chunkCapacity,
    }).syntax)
  })

  it('matches empty documents and trailing zero-width siblings', () => {
    checkOffsets(createDocumentRevision('').syntax)
    checkOffsets(createSyntheticRevision([
      { kind: 'paragraph', children: [{ kind: 'text', text: 'abc' }, { kind: 'text', text: '' }] },
      { kind: 'text', text: 'x' },
      { kind: 'text', text: '' },
    ]).syntax)
  })
})
