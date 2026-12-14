import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { VNextDiagnosticsOverlay } from './VNextDiagnostics'
import { VNextDocumentStore } from './VNextDocumentStore'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { TagBalanceIndex } from './TagBalanceDiagnostics'
import {
  applyEditPlanToRevision,
  applyUtf16EditsToString,
  changedUtf16Region,
  classifyUtf16Overlap,
  composeUtf16EditPasses,
  rebaseUtf16Edits,
  rebaseUtf16Offset,
  resolveVNextEditPlan,
  VNextHistoryController,
  type VNextPlannedEdit,
} from './VNextEditPlan'
import {
  alignmentAtRange,
  createDefaultVNextCommandRegistry,
  deleteNodePlan,
  duplicateNodePlan,
  getVNextRootView,
  insertContentPlan,
  insertTextPlan,
  mergeAdjacentNodesPlan,
  setInlineAttrFormatPlan,
  setNodeAttributePlan,
  splitNodeAtOffsetPlan,
  toggleAlignmentPlan,
  toggleInlineFormatPlan,
  unwrapNodePlan,
  wrapSelectionPlan,
  insertLineBreakVNext,
  replaceWithLineBreakVNext,
  insertTypedTextVNext,
  joinBackwardVNext,
  joinForwardVNext,
  deleteRangeVNext,
  deleteSelectionVNext,
  insertContentVNext,
} from './VNextCommands'
import {
  allVNextOptimizationRules,
  flattenOsuNestingVNextRule,
  formatRevision,
  formatRevisionPlan,
  optimizeRevision,
  optimizeRevisionFully,
  reorderWrappersVNextRule,
  repairRevisionNesting,
} from './VNextTransforms'
import {
  applyAllVNextFixes,
  VNextLightbulbHost,
} from './VNextFixes'

function makeRev(source: string, dialect: 'osu' | 'miliastry' | 'lyne' = 'osu'): VNextDocumentRevision {
  return createDocumentRevision(source, {
    dialect,
    pairing: dialect === 'osu' ? 'osu' : 'quasar',
    strictMode: false,
    tagRegistryVersion: 1,
  })
}

function textOf(rev: VNextDocumentRevision): string {
  return rev.source.slice(0, rev.source.utf16Length)
}

// ─── 1. VNextEditPlan & History Coalescing ───────────────────────────────────

describe('VNextEditPlan algebra & VNextHistoryController', () => {
  it('classifies overlaps and arbitrates conflicts independently of input order', () => {
    expect(classifyUtf16Overlap({ start: 0, end: 3, insertedText: '' }, { start: 3, end: 6, insertedText: '' })).toBe('disjoint')
    expect(classifyUtf16Overlap({ start: 2, end: 2, insertedText: 'a' }, { start: 2, end: 2, insertedText: 'b' })).toBe('subsumption')
    expect(classifyUtf16Overlap({ start: 0, end: 5, insertedText: '' }, { start: 2, end: 2, insertedText: 'x' })).toBe('subsumption')
    expect(classifyUtf16Overlap({ start: 0, end: 4, insertedText: '' }, { start: 2, end: 6, insertedText: '' })).toBe('straddle')

    const edits: VNextPlannedEdit[] = [
      { start: 0, end: 10, insertedText: 'A', ruleId: 'high', priority: 100 },
      { start: 2, end: 6, insertedText: 'B', ruleId: 'low', priority: 50 },
      { start: 8, end: 14, insertedText: 'C', ruleId: 'mid', priority: 70 },
      { start: 15, end: 18, insertedText: 'D', ruleId: 'disjoint', priority: 10 },
      { start: -1, end: 2, insertedText: 'BAD', ruleId: 'bad', priority: 999 },
    ]

    const forward = resolveVNextEditPlan(edits, 20)
    const reversed = resolveVNextEditPlan([...edits].reverse(), 20)

    expect(forward.accepted.map((e) => e.ruleId)).toEqual(['high', 'disjoint'])
    expect(reversed.accepted).toEqual(forward.accepted)
    expect(forward.rejected.map((r) => r.reason).sort()).toEqual(['invalid-range', 'straddle', 'subsumed'])
  })

  it('composes multi-pass edits into ONE atomic batch against the original source', () => {
    const original = '[b][b]hello[/b][/b][b] world[/b]'
    const pass1 = [
      { start: 3, end: 6, insertedText: '' },
      { start: 11, end: 15, insertedText: '' },
    ] // -> '[b]hello[/b][b] world[/b]'
    const after1 = applyUtf16EditsToString(original, pass1)
    expect(after1).toBe('[b]hello[/b][b] world[/b]')

    const pass2 = [{ start: 8, end: 15, insertedText: '' }] // -> '[b]hello world[/b]'
    const after2 = applyUtf16EditsToString(after1, pass2)
    expect(after2).toBe('[b]hello world[/b]')

    const composed = composeUtf16EditPasses(original, [pass1, pass2])
    expect(applyUtf16EditsToString(original, composed)).toBe(after2)
  })

  it('rebases offsets and edits forward across intervening edits and drops touched ones', () => {
    const region = changedUtf16Region('hello world', 'hello BEAUTIFUL world')
    expect(rebaseUtf16Offset(2, region)).toBe(2)
    expect(rebaseUtf16Offset(6, region)).toBe(16)
    expect(rebaseUtf16Edits([{ start: 6, end: 11, insertedText: 'osu' }], region)).toEqual([
      { start: 16, end: 21, insertedText: 'osu' },
    ])

    const touchedRegion = changedUtf16Region('[b]hello[/b]', '[b]hXllo[/b]')
    expect(rebaseUtf16Edits([{ start: 3, end: 8, insertedText: 'world' }], touchedRegion)).toBeNull()
  })

  it('coalesces typing within window and supports atomic transaction groups with rollback', () => {
    let clock = 1000
    const store = VNextDocumentStore.open('hi')
    const history = new VNextHistoryController(store, {
      coalesceWindowMs: 400,
      now: () => clock,
    })

    // Two typing edits within 400ms coalesce into ONE undo stop
    history.applyPlan(insertTextPlan(history.head, 2, '!', 'typing'))
    clock += 100
    history.applyPlan(insertTextPlan(history.head, 3, '?', 'typing'))
    expect(textOf(history.head)).toBe('hi!?')
    expect(history.undoDepth).toBe(1)

    // Edit outside coalesce window creates a second undo stop
    clock += 600
    history.applyPlan(insertTextPlan(history.head, 4, '!', 'typing'))
    expect(textOf(history.head)).toBe('hi!?!')
    expect(history.undoDepth).toBe(2)

    history.undo()
    expect(textOf(history.head)).toBe('hi!?')
    history.undo()
    expect(textOf(history.head)).toBe('hi')
    history.redo()
    expect(textOf(history.head)).toBe('hi!?')

    // Transaction group rolls back cleanly on error
    expect(() => {
      history.transaction('bad-tx', () => {
        history.applyPlan(insertTextPlan(history.head, 4, ' TEMP', 'command'))
        expect(textOf(history.head)).toBe('hi!? TEMP')
        throw new Error('boom')
      })
    }).toThrow('boom')
    expect(textOf(history.head)).toBe('hi!?')
  })
})

// ─── 2. VNextCommands (Cursor-Native Structured Editing) ──────────────────────

describe('VNextCommands cursor-native suite', () => {
  it('toggles inline formats: wrap, unwrap, partial mid-split, left-trim, right-trim', () => {
    // Wrap
    let rev = makeRev('hello world')
    rev = applyEditPlanToRevision(rev, toggleInlineFormatPlan(rev, { start: 0, end: 5 }, 'bold'))
    expect(textOf(rev)).toBe('[b]hello[/b] world')

    // Unwrap full
    rev = applyEditPlanToRevision(rev, toggleInlineFormatPlan(rev, { start: 3, end: 8 }, 'bold'))
    expect(textOf(rev)).toBe('hello world')

    // Mid-split: [b]one two three[/b] toggling "two"
    const midRev = makeRev('[b]one two three[/b]')
    const afterMid = applyEditPlanToRevision(midRev, toggleInlineFormatPlan(midRev, { start: 7, end: 10 }, 'bold'))
    expect(textOf(afterMid)).toBe('[b]one [/b]two[b] three[/b]')

    // Right-trim: [b]one two[/b] toggling "two"
    const rightRev = makeRev('[b]one two[/b]')
    const afterRight = applyEditPlanToRevision(rightRev, toggleInlineFormatPlan(rightRev, { start: 7, end: 10 }, 'bold'))
    expect(textOf(afterRight)).toBe('[b]one [/b]two')

    // Left-trim: [b]one two[/b] toggling "one"
    const leftRev = makeRev('[b]one two[/b]')
    const afterLeft = applyEditPlanToRevision(leftRev, toggleInlineFormatPlan(leftRev, { start: 3, end: 6 }, 'bold'))
    expect(textOf(afterLeft)).toBe('one[b] two[/b]')
  })

  it('sets, updates in place, and removes attributed inline formats', () => {
    let rev = makeRev('hello')
    const p1 = setInlineAttrFormatPlan(rev, { start: 0, end: 5 }, 'color', '#ff0000')!
    rev = applyEditPlanToRevision(rev, p1)
    expect(textOf(rev)).toBe('[color=#ff0000]hello[/color]')

    const p2 = setInlineAttrFormatPlan(rev, { start: 15, end: 20 }, 'color', '#00ff00')!
    rev = applyEditPlanToRevision(rev, p2)
    expect(textOf(rev)).toBe('[color=#00ff00]hello[/color]')

    const p3 = setInlineAttrFormatPlan(rev, { start: 15, end: 20 }, 'color', null)!
    rev = applyEditPlanToRevision(rev, p3)
    expect(textOf(rev)).toBe('hello')
  })

  it('distinguishes own vs inherited alignment', () => {
    // Own alignment: unwrap on same, rename in place on different
    const ownRev = makeRev('[centre]hello[/centre]')
    expect(alignmentAtRange(ownRev, 8, 13)).toBe('centre')
    const unaligned = applyEditPlanToRevision(ownRev, toggleAlignmentPlan(ownRev, { start: 8, end: 13 }, 'centre')!)
    expect(textOf(unaligned)).toBe('hello')
    const renamed = applyEditPlanToRevision(ownRev, toggleAlignmentPlan(ownRev, { start: 8, end: 13 }, 'right')!)
    expect(textOf(renamed)).toBe('[right]hello[/right]')

    // Inherited alignment (multi-block section): same is no-op, different wraps locally
    const sectionRev = makeRev('[centre][b]first[/b]\n[b]second[/b][/centre]')
    expect(alignmentAtRange(sectionRev, 11, 16)).toBeNull()
    expect(toggleAlignmentPlan(sectionRev, { start: 11, end: 16 }, 'centre')).toBeNull()
    const localRight = applyEditPlanToRevision(sectionRev, toggleAlignmentPlan(sectionRev, { start: 11, end: 16 }, 'right')!)
    expect(textOf(localRight)).toBe('[centre][b][right]first[/right][/b]\n[b]second[/b][/centre]')
  })

  it('supports structural commands (insertContent, split, merge, setAttr, duplicate, unwrap, delete) & registry', () => {
    // Block newline padding
    const doc = makeRev('intro')
    const withBox = applyEditPlanToRevision(doc, insertContentPlan(doc, 5, '[box=Info]hi[/box]'))
    expect(textOf(withBox)).toBe('intro\n[box=Info]hi[/box]')

    // Split + merge round-trip
    const boldRev = makeRev('[b]abcd[/b]')
    const splitRev = applyEditPlanToRevision(boldRev, splitNodeAtOffsetPlan(boldRev, 5)!)
    expect(textOf(splitRev)).toBe('[b]ab[/b][b]cd[/b]')

    const para = getVNextRootView(splitRev.syntax).children()[0]
    const kids = para.kindName === 'paragraph' ? para.children() : getVNextRootView(splitRev.syntax).children()
    expect(kids.length).toBe(2)
    const mergedRev = applyEditPlanToRevision(splitRev, mergeAdjacentNodesPlan(splitRev, kids[0].occurrenceId, kids[1].occurrenceId)!)
    expect(textOf(mergedRev)).toBe('[b]abcd[/b]')

    // Attribute update, duplicate, unwrap, delete
    const boxRev = makeRev('[box=Old]body[/box]')
    const boxNode = getVNextRootView(boxRev.syntax).children()[0]
    const renamedBox = applyEditPlanToRevision(boxRev, setNodeAttributePlan(boxRev, boxNode.occurrenceId, 'New')!)
    expect(textOf(renamedBox)).toBe('[box=New]body[/box]')

    const dupBox = applyEditPlanToRevision(boxRev, duplicateNodePlan(boxRev, boxNode.occurrenceId)!)
    expect(textOf(dupBox)).toBe('[box=Old]body[/box]\n[box=Old]body[/box]')

    const unwrapped = applyEditPlanToRevision(boxRev, unwrapNodePlan(boxRev, boxNode.occurrenceId)!)
    expect(textOf(unwrapped)).toBe('body')

    const deleted = applyEditPlanToRevision(boxRev, deleteNodePlan(boxRev, boxNode.occurrenceId)!)
    expect(textOf(deleted)).toBe('')

    // Command registry
    const reg = createDefaultVNextCommandRegistry()
    const res = reg.execute('wrap-in-tag', makeRev('osu!'), { span: { start: 0, end: 4 }, tag: 'i' })
    expect(res && textOf(res.revision)).toBe('[i]osu![/i]')
    expect(reg.list().length).toBeGreaterThanOrEqual(10)
  })
})

// ─── 3. VNextTransforms (Optimizer, Repair & Formatter) ──────────────────────

describe('VNextTransforms (Optimizer, Repair, Formatter)', () => {
  it('runs all default optimization rules to fixpoint and composes ONE atomic edit plan', () => {
    const source =
      '[b][b]hello[/b][/b][b] world[/b]' +
      '[color=#FF0000][color=#00FF00]green[/color][/color]' +
      '[i][/i]' +
      '[color=#aabbcc]hex[/color]' +
      '[code][b][b]keep[/b][/b][i][/i][color=#ffffff]x[/color][/code]'

    const rev = makeRev(source, 'lyne')
    const res = optimizeRevisionFully(rev)

    expect(res.passes).toBeGreaterThanOrEqual(1)
    expect(res.savedChars).toBeGreaterThan(0)
    // Exact fixpoint equivalence: applying composed edits to original equals final output
    expect(applyUtf16EditsToString(source, res.edits)).toBe(res.output)
    expect(res.output).toBe(
      '[b]hello world[/b]' +
      '[color=#0F0]green[/color]' +
      '[color=#abc]hex[/color]' +
      '[code][b][b]keep[/b][/b][i][/i][color=#ffffff]x[/color][/code]',
    )
    // Idempotent at fixpoint
    const again = optimizeRevision(res.revision)
    expect(again.edits.length).toBe(0)
  })

  it('supports opt-in reorder-wrappers and flatten-osu-nesting rules', () => {
    const reordered = optimizeRevision(makeRev('[color=#ff0000][b]hi[/b][/color]', 'osu'), {
      rules: [reorderWrappersVNextRule],
    })
    expect(reordered.output).toBe('[b][color=#ff0000]hi[/color][/b]')

    const flattened = optimizeRevision(makeRev('[b]before[box=Info]inside[/box]after[/b]', 'osu'), {
      rules: [flattenOsuNestingVNextRule],
    })
    expect(flattened.output).toBe('[b]before[/b][box=Info]inside[/box][b]after[/b]')
    expect(allVNextOptimizationRules().length).toBe(7)
  })

  it('repairs orphan closers, unclosed openers, and crossed tags while keeping [code] untouched', () => {
    const broken = makeRev('[b]hello[/i]world[code][/b][i]raw[/code]', 'lyne')
    const repaired = repairRevisionNesting(broken)
    expect(repaired.hasChanges).toBe(true)
    expect(repaired.orphans.length).toBe(1)
    expect(repaired.unclosed.length).toBe(1)
    expect(repaired.source).toBe('[b]helloworld[code][/b][i]raw[/code][/b]')

    const crossed = makeRev('[b][i]x[/b][/i]', 'lyne')
    const crossedRep = repairRevisionNesting(crossed)
    expect(crossedRep.hasChanges).toBe(true)
    expect(crossedRep.source).toBe('[b][i]x[/i][/b]')
  })

  it('formats deterministically and protects [code] blocks', () => {
    const rev = makeRev('hello    world\n\n\n\n[heading]Title[/heading]\n[code]keep   spaces\n\n\n\n[heading]raw[/code]')
    const formatted = formatRevision(rev, {
      collapseEmptyLines: true,
      normalizeInlineWhitespace: true,
      blockNewlines: true,
    })
    expect(formatted).toBe('hello world\n\n[heading]Title[/heading]\n[code]keep   spaces\n\n\n\n[heading]raw[/code]')

    const plan = formatRevisionPlan(rev, {
      collapseEmptyLines: true,
      normalizeInlineWhitespace: true,
      blockNewlines: true,
    })
    const next = applyEditPlanToRevision(rev, plan)
    expect(textOf(next)).toBe(formatted)
  })
})

// ─── 4. VNextFixes (Code Fixes, Batch Fixer, Refactorings & Lightbulb Host) ─

describe('VNextFixes & VNextLightbulbHost over VNextDiagnostics', () => {
  it('shares tag pairings through fast-prose edits and projects positions from the current tree', () => {
    const probe = '[b][i]abc[/b][/i]\n'
    const backend = VNextSyntaxBackend.open(probe.repeat(200))
    const build = vi.spyOn(TagBalanceIndex, 'fromRevision')
    const all = () => ({ start: 0, end: backend.current.utf16Length })
    const initial = backend.tagBalanceDiagnostics(all())
    const first = 20 * probe.length + 7
    const distant = 120 * probe.length + 7
    try {
      for (const edit of [
        { start: first, end: first + 1, insertedText: 'ñ' },
        { start: first, end: first, insertedText: 'x' },
        { start: first + 1, end: first + 1, insertedText: 'y' },
        { start: first, end: first + 2, insertedText: '' },
        { start: first, end: first, insertedText: 'a' },
        { start: distant, end: distant, insertedText: 'z' },
        { start: distant + 1, end: distant + 2, insertedText: '' },
      ]) {
        const result = backend.applyEdit(edit)
        if (!result.ok) throw result.error
        expect(result.delta?.repairScope).toBe('fast-prose')
        const expected = new VNextDiagnosticsOverlay().analyze(backend.store.current).diagnostics
          .filter(d => d.code === 'crossed-tags' || d.code === 'unclosed-tag')
        expect(backend.tagBalanceDiagnostics(all())).toEqual(expected)
        expect(backend.tagBalanceDiagnostics({ start: distant, end: distant + 20 }))
          .toEqual(expected.filter(d => d.start < distant + 20 && d.end > distant))
        expect(expected.map(d => d.occurrenceId)).toEqual(initial.map(d => d.occurrenceId))
      }
      expect(build).toHaveBeenCalledTimes(1)
      expect(backend.applyEdit({ start: 0, end: 3, insertedText: '[u]' }).ok).toBe(true)
      backend.tagBalanceDiagnostics(all())
      expect(build).toHaveBeenCalledTimes(2)
    } finally {
      build.mockRestore()
    }
  })

  it('queries exact tag diagnostics by opener range across chunks and revisions', () => {
    const crossing = '[u][i][b][i]a[/b][/i]z[/u][/i]'
    const source = crossing + '\n[b]solo\n' + 'text\n'.repeat(1000)
    const backend = VNextSyntaxBackend.open(source)
    const overlay = new VNextDiagnosticsOverlay()
    const compareRanges = () => {
      const expected = overlay.analyze(backend.store.current).diagnostics
        .filter(d => d.code === 'crossed-tags' || d.code === 'unclosed-tag')
      for (let start = 0; start < crossing.length + 10; start++) {
        const end = start + 2
        expect(backend.tagBalanceDiagnostics({ start, end }))
          .toEqual(expected.filter(d => d.start < end && d.end > start))
      }
      expect(backend.store.diagnostics().diagnostics.filter(d => d.code === 'crossed-tags' || d.code === 'unclosed-tag'))
        .toEqual(expected)
    }
    compareRanges()
    const read = vi.spyOn(backend.store.current.source, 'slice')
    expect(backend.tagBalanceDiagnostics({ start: 3, end: 4 })[0].related?.[0].start).toBe(26)
    expect(backend.tagBalanceDiagnostics({ start: 6, end: 6 })).toEqual([])
    expect(read).not.toHaveBeenCalled()
    read.mockRestore()
    expect(backend.applyEdit({ start: 0, end: 0, insertedText: 'x' }).ok).toBe(true)
    compareRanges()
    backend.undo()
    compareRanges()
  })

  it('pairs nested crossed openers in preorder even when their ends go backwards', () => {
    const rev = makeRev('[u][i][b][i]a[/b][/i]z[/u][/i]', 'miliastry')
    const { diagnostics } = new VNextDiagnosticsOverlay().analyze(rev)
    expect(diagnostics.filter(d => d.code === 'crossed-tags').map(d => [d.start, d.related?.[0]?.start]))
      .toEqual([[3, 26], [9, 17]])
  })

  it('reads a shared full source only when an action preview is opened', () => {
    const rev = makeRev('[b]a[/b][b]b[/b]' + 'x'.repeat(4096), 'miliastry')
    const read = vi.spyOn(rev.source, 'slice')
    const actions = new VNextLightbulbHost().query({ revision: rev, offset: 3, diagnostics: [] })
    const fullReads = () => read.mock.calls.filter(([a, b]) => a === 0 && b === rev.source.utf16Length)
    expect(fullReads()).toHaveLength(0)
    const combine = actions.find(a => a.title === 'Combine adjacent bold sections')!
    const unwrap = actions.find(a => a.title === 'Unwrap enclosing BBCode tag')!
    expect(combine.preview.startsWith('[b]ab[/b]')).toBe(true)
    expect(unwrap.preview.startsWith('a[b]b[/b]')).toBe(true)
    expect(fullReads()).toHaveLength(1)
  })

  it('applies all automatic fixes across real VNextDiagnosticsOverlay findings in one batch', () => {
    const rev = makeRev('[strike]old[/strike] [b][/b] [color=#$accent]tok[/color] [size=999]big[/size] [b][b]dup[/b][/b]', 'miliastry')
    const overlay = new VNextDiagnosticsOverlay()
    const { diagnostics } = overlay.analyze(rev)

    const codes = new Set(diagnostics.map((d) => d.code))
    expect(codes.has('deprecated-tag')).toBe(true)
    expect(codes.has('empty-tag')).toBe(true)
    expect(codes.has('hash-before-token')).toBe(true)
    expect(codes.has('SIZE_EXCEEDS_DIALECT_CAP')).toBe(true)
    expect(codes.has('redundant-nesting')).toBe(true)

    const batch = applyAllVNextFixes(rev, diagnostics)
    expect(batch.appliedCount).toBeGreaterThanOrEqual(5)
    expect(textOf(batch.revision)).toBe('[s]old[/s]  [color=$accent]tok[/color] [size=200]big[/size] [b]dup[/b]')
  })

  it('surfaces ranked quickfixes, context refactorings, fixAll candidates, and rebases stale diagnostics', () => {
    const rev = makeRev('[strike]one[/strike] [strike]two[/strike] [b]a[/b][b]b[/b]', 'osu')
    const overlay = new VNextDiagnosticsOverlay()
    const { diagnostics } = overlay.analyze(rev)
    const host = new VNextLightbulbHost()

    // Query at first [strike] -> quickfix + source.fixAll + unwrap refactoring
    const actions = host.query({
      revision: rev,
      offset: 2,
      diagnostics,
      documentDiagnostics: diagnostics,
    })
    expect(actions.some((a) => a.kind === 'quickfix' && a.title.includes('[s]'))).toBe(true)
    expect(actions.some((a) => a.kind === 'source.fixAll' && a.count === 2)).toBe(true)
    const fixAll = actions.find((a) => a.kind === 'source.fixAll')!
    expect(fixAll.preview).toBe('[s]one[/s] [s]two[/s] [b]a[/b][b]b[/b]')

    // Query at adjacent [b]a[/b][b]b[/b] -> combine-bolds refactoring
    const boldOffset = textOf(rev).indexOf('[b]a[/b]') + 3
    const refActions = host.query({
      revision: rev,
      offset: boldOffset,
      diagnostics,
    })
    const combine = refActions.find((a) => a.title === 'Combine adjacent bold sections')
    expect(combine).toBeDefined()
    expect(combine!.preview).toBe('[strike]one[/strike] [strike]two[/strike] [b]ab[/b]')

    // Stale diagnostics rebasing: prepend text before diagnostics and query moved offset
    const newerRev = applyEditPlanToRevision(rev, insertTextPlan(rev, 0, 'PREFIX '))
    const rebasedActions = host.query({
      revision: newerRev,
      offset: 7 + 2,
      diagnostics,
      diagnosticsRevision: rev,
      documentDiagnostics: diagnostics,
    })
    const rebasedQuickfix = rebasedActions.find((a) => a.kind === 'quickfix')
    expect(rebasedQuickfix).toBeDefined()
    expect(rebasedQuickfix!.preview).toBe('PREFIX [s]one[/s] [strike]two[/strike] [b]a[/b][b]b[/b]')
  })

  it('handles manual fixes: box-missing-equals, unknown-tag suggestion, and collapsible-gradient', () => {
    const rev = makeRev(
      '[box]hi[/box] [bold]typo[/bold] [color=#ff0000]A[/color][color=#dd2200]B[/color][color=#bb4400]C[/color][color=#996600]D[/color]',
      'lyne',
    )
    const overlay = new VNextDiagnosticsOverlay()
    const { diagnostics } = overlay.analyze(rev)
    const host = new VNextLightbulbHost()

    const boxAction = host.query({ revision: rev, offset: 2, diagnostics }).find((a) => a.kind === 'quickfix')
    expect(boxAction?.preview.startsWith('[box=Title]hi[/box]')).toBe(true)

    const typoOff = textOf(rev).indexOf('[bold]') + 2
    const typoAction = host.query({ revision: rev, offset: typoOff, diagnostics }).find((a) => a.kind === 'quickfix')
    expect(typoAction?.preview).toContain('[b]typo[/b]')

    const gradOff = textOf(rev).indexOf('[color=#ff0000]') + 2
    const gradAction = host.query({ revision: rev, offset: gradOff, diagnostics }).find((a) => a.kind === 'quickfix')
    expect(gradAction?.preview).toContain('[gradient=#ff0000,#996600]ABCD[/gradient]')
  })
})

// ─── 5. Architectural Zero-Legacy Invariant ──────────────────────────────────

describe('VNext structured editing architectural purity', () => {
  it('imports zero legacy AST/SemanticAnalyzer/SurgicalReconciler modules', () => {
    const files = [
      'VNextEditPlan.ts',
      'VNextCommands.ts',
      'VNextTransforms.ts',
      'VNextFixes.ts',
    ]
    const forbidden = [
      'Syntax/RedNode',
      'Syntax/GreenNode',
      'Semantic/SemanticAnalyzer',
      'Reconciler/SurgicalReconciler',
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
