import { describe, expect, it } from 'vitest'
import type { DialectConfig } from './contracts'
import { VNextDocumentStore } from './VNextDocumentStore'
import { createDocumentRevision } from './DocumentRevision'
import { VNextDedicatedQueries } from './SemanticOverlays'
import { findAtOffset } from './SyntaxCursor'
import { renderVNextDocumentHtml } from './VNextRenderer'
import type { VNextChildBranch } from './SyntaxSnapshot'

const OSU: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }
const PREFIX = '[box=[b]Title]'
const FALSE_FIRST = '[b]near[/b]\r\n'
const LINE = '[i]水 🌌 é café alpha[/i]\r\nplain\n'

function hydrated(branch: VNextChildBranch): number {
  let count = 0
  for (const node of branch.children) {
    if (node.kind === 'chunk') count += node.isHydrated ? 1 : 0
    else count += hydrated(node.kind === 'container' ? node.body : node)
  }
  return count
}

describe('sparse osu! box-title closer queries', () => {
  it.each([false, true])('uses the parsed leaf, not the first physical closer (%s has a late match)', (hasClaim) => {
    const source = PREFIX + FALSE_FIRST + LINE.repeat(999) + (hasClaim ? '[/b]' : '') + '[/box][/b]'
    const rev = createDocumentRevision(source, OSU)
    const box = findAtOffset(rev.syntax, 1)!
    const query = new VNextDedicatedQueries()
    const actual = query.computeBoxTitleClaims(rev, box.occurrenceId)
    const closer = hasClaim ? findAtOffset(rev.syntax, source.indexOf('[/box]') - 3)! : null
    expect(actual).toEqual(closer ? new Map([[closer.occurrenceId, 'b']]) : new Map())
    expect(query.telemetry.bytesReconstructed).toBeLessThan(128)
  })

  it('finds a closer across the rope scan boundary after an edit and undo', () => {
    const offsetInBox = (1 << 16) - 1 - FALSE_FIRST.length
    const repeated = LINE.repeat(Math.floor(offsetInBox / LINE.length))
    const padding = offsetInBox - repeated.length
    const tail = '[/b][/box]'
    const source = PREFIX + FALSE_FIRST + repeated + 'a'.repeat(padding) + tail
    const store = VNextDocumentStore.open(source, OSU)
    const claimAt = source.length - tail.length + 1
    const first = store.current
    const id = findAtOffset(first.syntax, claimAt)!.occurrenceId
    const at = source.indexOf('plain') + 1
    expect(store.edit({ start: at, end: at + 1, insertedText: '曽' }).ok).toBe(true)
    if (typeof store.current.source.reader === 'string') throw new Error('expected a piece rope')
    expect(store.current.source.reader.isMaterialized).toBe(false)
    const query = new VNextDedicatedQueries()
    for (let i = 0; i < 2; i++) {
      const rev = store.current
      const box = findAtOffset(rev.syntax, 1)!
      expect(query.computeBoxTitleClaims(rev, box.occurrenceId)).toEqual(new Map([[id, 'b']]))
      store.undo()
    }
    expect(store.current).toBe(first)
  })

  it('keeps looking after a dense run of irrelevant closers in raw text', () => {
    const raw = 'x [/b] y '.repeat(12)
    const source = PREFIX + `[code]${raw}[/code]` + LINE.repeat(999) + '[/b][/box]'
    const rev = createDocumentRevision(source, OSU)
    const query = new VNextDedicatedQueries()
    const box = findAtOffset(rev.syntax, 1)!
    const closer = findAtOffset(rev.syntax, source.indexOf('[/box]') - 3)!
    expect(query.computeBoxTitleClaims(rev, box.occurrenceId)).toEqual(new Map([[closer.occurrenceId, 'b']]))
  })

  it('renders the top window of an archived box without decoding its offscreen text', () => {
    const source = PREFIX + FALSE_FIRST + LINE.repeat(1024) + '[/b][/box]'
    const options = { theme: 'osu', folioMode: true, emitOccurrenceIds: true, windowRange: { start: 0, end: 1000 } } as const
    const original = VNextDocumentStore.open(source, OSU)
    const expected = original.renderHtml(options)
    const reopened = VNextDocumentStore.reopen(original.saveBinary())
    const rev = reopened.current
    expect(rev.syntax.chunkCount).toBeGreaterThan(30)
    expect(hydrated(rev.syntax.root.body)).toBe(0)
    expect(renderVNextDocumentHtml(rev.syntax, rev.source, {
      ...options, revision: rev, dedicatedQueries: new VNextDedicatedQueries(),
    })).toBe(expected)
    expect(hydrated(rev.syntax.root.body)).toBeLessThan(8)
  })
})
