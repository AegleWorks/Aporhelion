import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EditedText } from '../Source/EditedText'
import {
  applyEditToRevision,
  createDocumentRevision,
  moveTopLevelItem,
  type VNextDocumentRevision,
} from './DocumentRevision'
import { getVNextRootView } from './VNextCommands'
import {
  transformOffsetThroughDelta,
  transformSpanThroughDelta,
  transformUtf16Offset,
  transformUtf16Span,
  VNextPresenceTracker,
} from './VNextCollab'
import {
  anchorForVNextNode,
  diffUtf16Text,
  fromVNextSelector,
  mapVNextAnchor,
  resolveVNextNode,
  restoreVNextAnchors,
  toVNextSelector,
  VNextAnchorSet,
} from './VNextAnchors'
import { diffVNextRevisions } from './VNextDiff'

it('pairs duplicate diff nodes at their own index first and otherwise in source order', () => {
  const before = makeRev('[divider=a][divider=b][divider=a][divider=c][divider=b]', 'miliastry')
  const after = makeRev('[divider=b][divider=b][divider=a][divider=a][divider=d]', 'miliastry')
  const { operations } = diffVNextRevisions(before, after)
  expect(operations.map(op => [op.kind, op.oldIndex, op.newIndex])).toEqual([
    ['move', 1, 0],
    ['move', 4, 1],
    ['preserve', 2, 2],
    ['move', 0, 3],
    ['insert', undefined, 4],
    ['delete', 3, undefined],
  ])
})

function makeRev(source: string, dialect: 'osu' | 'miliastry' | 'lyne' = 'lyne'): VNextDocumentRevision {
  return createDocumentRevision(source, {
    dialect,
    pairing: dialect === 'osu' ? 'osu' : 'quasar',
    strictMode: false,
    tagRegistryVersion: 1,
  })
}

// ─── 1. VNextCollab ──────────────────────────────────────────────────────────

describe('VNextCollab position transforms & presence tracker', () => {
  it('transforms offsets and spans with left/right bias and boundary clamping', () => {
    const insertAt5 = { start: 5, end: 5, insertedText: 'NEW' }
    expect(transformUtf16Offset(3, insertAt5, 'right')).toBe(3)
    expect(transformUtf16Offset(5, insertAt5, 'right')).toBe(8)
    expect(transformUtf16Offset(5, insertAt5, 'left')).toBe(5)
    expect(transformUtf16Offset(7, insertAt5, 'right')).toBe(10)

    // Span start sticks right, end sticks left so boundary insertions stay outside
    expect(transformUtf16Span({ start: 5, end: 10 }, insertAt5)).toEqual({ start: 8, end: 13 })
    expect(transformUtf16Span({ start: 0, end: 5 }, insertAt5)).toEqual({ start: 0, end: 5 })

    // Span completely inside deleted text collapses cleanly
    const delAll = { start: 2, end: 12, insertedText: '' }
    expect(transformUtf16Span({ start: 4, end: 8 }, delAll)).toEqual({ start: 2, end: 2 })
  })

  it('maps offsets, spans, and remote peer presence through RevisionDelta', () => {
    const rev1 = makeRev('[b]hello[/b] world')
    const rev2 = applyEditToRevision(rev1, { start: 0, end: 0, insertedText: 'PREFIX ' })

    expect(transformOffsetThroughDelta(3, rev2.deltaFromParent, 'right')).toBe(10)
    expect(transformSpanThroughDelta({ start: 3, end: 8 }, rev2.deltaFromParent)).toEqual({ start: 10, end: 15 })

    const tracker = new VNextPresenceTracker()
    tracker.setPeer({ peerId: 'alice', anchor: 3, head: 8, revisionId: rev1.id })
    tracker.setPeer({ peerId: 'bob', anchor: 13, head: 18, revisionId: rev1.id })

    tracker.syncToRevision(rev2)
    expect(tracker.getPeer('alice')).toMatchObject({ anchor: 10, head: 15, revisionId: rev2.id })
    expect(tracker.getPeer('bob')).toMatchObject({ anchor: 20, head: 25, revisionId: rev2.id })
  })
})

// ─── 2. VNextAnchors (Layers 1, 2, 3) ────────────────────────────────────────

describe('VNextAnchors 3-layer cursor-native anchor system', () => {
  it('matches sequential anchor mapping when the finished reader is already available', () => {
    const source = 'abcdefghij'
    const edits = [
      { start: 2, end: 2, insertedText: 'xy' },
      { start: 4, end: 7, insertedText: '' },
      { start: 4, end: 4, insertedText: 'Q' },
      { start: 9, end: 10, insertedText: 'W' },
    ]
    const sequential = new VNextAnchorSet(source)
    const batched = new VNextAnchorSet(source)
    for (const stickiness of ['always-grows', 'never-grows', 'grows-before', 'grows-after'] as const) {
      for (let start = 0; start <= source.length; start++) {
        for (let end = start; end <= source.length; end++) {
          const options = { id: `${stickiness}-${start}-${end}`, stickiness }
          sequential.add(start, end, options)
          batched.add(start, end, options)
        }
      }
    }
    expect(sequential.applyEdits(edits)).toBe(true)
    expect(batched.applyEdits(edits, sequential.text)).toBe(true)
    expect(batched.all()).toEqual(sequential.all())
    expect(batched.text).toBe('abxycdQhiW')
  })

  it('slides pure deletions left in diffUtf16Text so deleting [box=Uno] does not corrupt [box=Dos]', () => {
    const before = '[box=Uno]a[/box]\n[box=Dos]b[/box]'
    const after = '[box=Dos]b[/box]'
    const edit = diffUtf16Text(before, after)!
    expect(edit).toEqual({ start: 0, end: 17, insertedText: '' })

    const set = new VNextAnchorSet(before)
    const a1 = set.add(0, 9) // [box=Uno]
    const a2 = set.add(17, 26) // [box=Dos]

    set.updateText(after)
    expect(set.get(a1.id)?.deleted).toBe(true)
    expect(set.get(a2.id)).toMatchObject({ start: 0, end: 9, deleted: false })
    expect(set.textOf(set.get(a2.id)!)).toBe('[box=Dos]')
  })

  it('rebases anchors across shared rope snapshots without flattening them', () => {
    const repeat = 'ab'.repeat(5000)
    const before = EditedText.replace(EditedText.from('!' + repeat + '!'), 0, 1, '?')
    const after = EditedText.replace(before, 5001, 5003, '')
    expect(diffUtf16Text(before, after)).toEqual({ start: 1, end: 3, insertedText: '' })
    expect(diffUtf16Text(after, before)).toEqual({ start: 1, end: 1, insertedText: 'ab' })

    const anchors = new VNextAnchorSet(before)
    const anchor = anchors.add(3, 5)
    expect(anchors.updateText(after)).toBe(true)
    expect(anchors.get(anchor.id)).toMatchObject({ start: 1, end: 3, deleted: false })
    expect((before as EditedText).isMaterialized || (after as EditedText).isMaterialized).toBe(false)

    const selector = toVNextSelector(anchors.get(anchor.id)!, after)
    const restored = new VNextAnchorSet(after)
    expect(restoreVNextAnchors(restored, [selector])).toEqual([])
    expect(restored.get(anchor.id)).toEqual(anchors.get(anchor.id))
    expect((after as EditedText).isMaterialized).toBe(false)
  })

  it('tracks anchors via RevisionDelta with all stickiness modes and resolves VNextNodeView across edits & reloads', () => {
    const rev1 = makeRev('[box=One]body one[/box]\n[box=Two]body two[/box]')
    const set = new VNextAnchorSet(rev1)
    const rootKids = getVNextRootView(rev1.syntax).children()
    const box1 = rootKids.find((n) => n.kindName === 'box')!
    const box2 = rootKids.filter((n) => n.kindName === 'box')[1]!

    const anchor1 = anchorForVNextNode(set, box1)
    const anchor2 = anchorForVNextNode(set, box2)
    expect(set.textOf(anchor1)).toBe('[box=One]')
    expect(set.textOf(anchor2)).toBe('[box=Two]')

    // Edit inside box1's body -> box1 opener untouched, box2 opener shifts cleanly via RevisionDelta
    const rev2 = applyEditToRevision(rev1, { start: 9, end: 17, insertedText: 'LONGER BODY ONE' })
    expect(set.syncToRevision(rev2)).toBe(true)
    expect(set.revisionId).toBe(rev2.id)

    const resolved1 = resolveVNextNode(rev2, set.get(anchor1.id)!, new Set(['box']))
    const resolved2 = resolveVNextNode(rev2, set.get(anchor2.id)!, new Set(['box']))
    expect(resolved1?.occurrenceId).toBe(box1.occurrenceId)
    expect(resolved2?.occurrenceId).toBe(box2.occurrenceId)
    expect(set.textOf(set.get(anchor2.id)!)).toBe('[box=Two]')

    // Stickiness test: always-grows vs never-grows
    const growAnchor = mapVNextAnchor(
      { id: 'g', start: 2, end: 5, stickiness: 'always-grows', deleted: false },
      { start: 2, end: 2, insertedText: 'XX' },
    )
    expect(growAnchor).toMatchObject({ start: 2, end: 7 })

    // Fresh parse (reload, brand-new OccurrenceIds): position binary descent still resolves box2!
    const reloaded = makeRev(rev2.source.slice(0, rev2.source.utf16Length))
    const resolvedAfterReload = resolveVNextNode(reloaded, set.get(anchor2.id)!, new Set(['box']))
    expect(resolvedAfterReload?.kindName).toBe('box')
    expect(reloaded.source.slice(resolvedAfterReload!.utf16Start, resolvedAfterReload!.innerStart)).toBe('[box=Two]')
  })

  it('persists W3C selectors and re-anchors exact, moved, ambiguous twins, and orphans', () => {
    const original = 'Header\n[box=Stats]pp=500[/box]\nFooter'
    const rev1 = makeRev(original)
    const set1 = new VNextAnchorSet(rev1)
    const start = original.indexOf('[box=Stats]')
    const anchor = set1.add(start, start + '[box=Stats]'.length)
    const selector = toVNextSelector(anchor, rev1)

    // 1. Exact match
    expect(fromVNextSelector(selector, rev1)).toEqual({
      kind: 'exact',
      start,
      end: start + '[box=Stats]'.length,
    })

    // 2. Moved unambiguously
    const movedText = 'Added intro paragraph!\n\n' + original
    const moved = fromVNextSelector(selector, movedText)
    expect(moved.kind).toBe('moved')
    if (moved.kind === 'moved') {
      expect(moved.ambiguous).toBe(false)
      expect(movedText.slice(moved.start, moved.end)).toBe('[box=Stats]')
    }

    // 3. Ambiguous twins: nearest candidate wins and `ambiguous` is true
    const twinsText = 'Intro\nHeader\n[box=Stats]pp=500[/box]\nFooter\n' + 'x'.repeat(200) + '\nHeader\n[box=Stats]pp=500[/box]\nFooter'
    const twinResult = fromVNextSelector(selector, twinsText)
    expect(twinResult.kind).toBe('moved')
    if (twinResult.kind === 'moved') {
      expect(twinResult.ambiguous).toBe(true)
      expect(twinResult.start).toBe(twinsText.indexOf('[box=Stats]'))
    }

    // 4. Orphan when deleted
    const orphanText = 'Completely unrelated document'
    expect(fromVNextSelector(selector, orphanText)).toEqual({ kind: 'orphan' })

    // 5. restoreVNextAnchors places valid selectors and returns orphans
    const restoredSet = new VNextAnchorSet(movedText)
    const orphans = restoreVNextAnchors(restoredSet, [
      selector,
      { ...selector, id: 'missing', exact: '[box=Gone]' },
    ])
    expect(restoredSet.get(anchor.id)).toBeDefined()
    expect(orphans.map((o) => o.id)).toEqual(['missing'])
  })
})

// ─── 3. VNextDiff ────────────────────────────────────────────────────────────

describe('VNextDiff chunk-skipping structural differ', () => {
  it('short-circuits identical revisions in O(1) and skips untouched chunks on localized edits', () => {
    // 180 boxes (> 500 nodes) spans multiple SyntaxChunks so localized edits preserve sibling chunks
    const blocks = Array.from({ length: 180 }, (_, i) => `[box=Section ${i}]Paragraph ${i} content.[/box]`).join('\n')
    const rev1 = makeRev(blocks)
    expect(rev1.syntax.chunkCount).toBeGreaterThan(2)

    // Identical revision short-circuit
    const sameDiff = diffVNextRevisions(rev1, rev1)
    expect(sameDiff.operations.length).toBe(0)
    expect(sameDiff.stats.preserves).toBe(rev1.syntax.nodeCount - 1)
    expect(sameDiff.stats.chunksSkipped).toBe(rev1.syntax.chunkCount)

    // Edit only inside the middle section
    const target = 'Paragraph 90 content.'
    const idx = blocks.indexOf(target)
    const rev2 = applyEditToRevision(rev1, { start: idx, end: idx + target.length, insertedText: 'UPDATED 90!' })

    const editDiff = diffVNextRevisions(rev1, rev2)
    expect(editDiff.stats.chunksSkipped).toBeGreaterThan(0)
    expect(editDiff.stats.preserves).toBeGreaterThan(0)
    expect(editDiff.stats.updates + editDiff.stats.inserts + editDiff.stats.deletes).toBeGreaterThan(0)
  })

  it('detects structural moves via permanent OccurrenceId and content-equivalent inserts/deletes', () => {
    // 1. Structural move across multi-chunk top-level items (preserves OccurrenceIds!)
    const bigBlocks = Array.from({ length: 180 }, (_, i) => `[box=S${i}]Body ${i}[/box]`).join('\n')
    const bigRev = makeRev(bigBlocks)
    const movedBig = moveTopLevelItem(bigRev, 0, bigRev.syntax.root.body.children.length - 1)
    const moveByOccDiff = diffVNextRevisions(bigRev, movedBig)
    expect(moveByOccDiff.stats.moves).toBeGreaterThan(0)
    expect(moveByOccDiff.stats.inserts).toBe(0)
    expect(moveByOccDiff.stats.deletes).toBe(0)

    // 2. Content-equivalent move across fresh parses
    const rev1 = makeRev('[box=A]alpha[/box][box=B]beta[/box][box=C]gamma[/box]')
    const rev2 = makeRev('[box=B]beta[/box][box=C]gamma[/box][box=A]alpha[/box]')
    const moveByContentDiff = diffVNextRevisions(rev1, rev2)
    expect(moveByContentDiff.stats.moves).toBe(3)
    expect(moveByContentDiff.stats.inserts).toBe(0)
    expect(moveByContentDiff.stats.deletes).toBe(0)

    // 3. Insert & delete detection on distinct content
    const revA = makeRev('[box=First]one[/box]')
    const revB = makeRev('[box=First]one[/box][box=Second]two[/box]')
    const insDiff = diffVNextRevisions(revA, revB)
    expect(insDiff.stats.inserts).toBeGreaterThanOrEqual(1)

    const delDiff = diffVNextRevisions(revB, revA)
    expect(delDiff.stats.deletes).toBeGreaterThanOrEqual(1)
  })
})

// ─── 4. Architectural Zero-Legacy Invariant ──────────────────────────────────

describe('VNext Collab/Anchors/Diff architectural purity', () => {
  it('imports zero legacy RedNode/GreenNode/ChangeTracker/DocumentModel modules', () => {
    const files = ['VNextCollab.ts', 'VNextAnchors.ts', 'VNextDiff.ts']
    const forbidden = [
      'Syntax/RedNode',
      'Syntax/GreenNode',
      'Syntax/ChildSumTree',
      'Incremental/ChangeTracker',
      'Model/DocumentModel',
      'BBCode/BBCodeDocumentModel',
    ]
    for (const file of files) {
      const src = readFileSync(resolve(__dirname, file), 'utf8')
      for (const bad of forbidden) {
        expect(src, `${file} must not import ${bad}`).not.toContain(bad)
      }
    }
  })
})
