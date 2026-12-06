import { describe, it, expect } from 'vitest'
import { BBCodeDocumentModel } from '../../BBCode/BBCodeDocumentModel'
import { isRedTreeMutated } from '../../Syntax/RedNode'
import { OsuSemanticModel } from '../../Semantic/osu/OsuSemanticModel'
import { HTMLRenderer } from '../../Visitors/HTMLRenderer'

/**
 * Phase 0 — Isolation & Mutation Contract Tests
 *
 * These tests deterministically reproduce the 5 real isolation/mutation bugs
 * identified in the surgical audit on the current engine (Aporhelion / Quasar).
 *
 * Each test documents BOTH:
 *  - the exact observed defect on the current engine (proven with assertions), and
 *  - the mandatory invariant that Quasar vNext must satisfy.
 */

function makeWideBBCode(blockCount: number): string {
  const parts: string[] = []
  for (let i = 0; i < blockCount; i++) {
    parts.push(`[b]block-${i}[/b]`)
  }
  return parts.join('\n')
}

describe('Phase 0 — Current Engine Isolation Defect Reproductions', () => {
  it('BUG 1: reading a shared child on a previous snapshot corrupts the live root via ChildSumTree read-path mutation', () => {
    // >= 256 top-level children triggers GreenSumTree / RedSumTree (SUM_TREE_THRESHOLD = 256)
    const source = makeWideBBCode(320)
    const model = new BBCodeDocumentModel({
      source,
      dialect: 'miliastry',
      incremental: true,
      incrementalMinSourceLength: 0,
      reuseRed: true,
      autoAnalyze: false,
    })

    const rev0Root = model.root!
    expect(rev0Root.childCount).toBeGreaterThanOrEqual(320)

    // Materialize a child near the end on rev0 so the RedSumLeaf slot is populated
    const targetIdx = rev0Root.childCount - 2
    const rev0ChildBefore = rev0Root.childAt(targetIdx)!
    const rev0OriginalStart = rev0ChildBefore.range.start

    // Apply an edit at offset 0 (insert 10 UTF-16 units)
    const delta = 10
    model.applyChange({ start: 0, end: 0, text: '0123456789' })
    const rev1Root = model.root!
    expect(rev1Root).not.toBe(rev0Root)

    // Read the same logical child on the LIVE rev1Root
    const liveChild = rev1Root.childAt(targetIdx)!
    expect(liveChild.parent).toBe(rev1Root)
    expect(liveChild.range.start).toBe(rev0OriginalStart + delta)

    // Now perform a PURE READ on the retained previous snapshot rev0Root:
    const readOld = rev0Root.childAt(targetIdx)!

    // PROOF OF DEFECT: both roots share the exact same RedNode instance,
    // and reading rev0Root mutated liveChild's parent and start offset BACK to rev0!
    expect(readOld).toBe(liveChild)
    expect(liveChild.parent).toBe(rev0Root) // CORRUPTED: live root's child now points to rev0Root!
    expect(liveChild.range.start).toBe(rev0OriginalStart) // CORRUPTED: live offset shifted back by -10!
  })

  it('BUG 2: retained Range object is mutated in-place on subsequent incremental edits', () => {
    const source = '[b]alpha[/b]\n[b]beta[/b]\n[b]gamma[/b]'
    const model = new BBCodeDocumentModel({
      source,
      dialect: 'miliastry',
      incremental: true,
      incrementalMinSourceLength: 0,
      reuseRed: true,
      autoAnalyze: false,
    })

    const root0 = model.root!
    const lastIdx = root0.childCount - 1
    const lastNode = root0.childAt(lastIdx)!
    const retainedRange = lastNode.range
    const originalStart = retainedRange.start
    const originalEnd = retainedRange.end

    // Insert 7 UTF-16 units at start
    model.applyChange({ start: 0, end: 0, text: 'PREFIX ' })
    const root1 = model.root!
    const movedNode = root1.childAt(root1.childCount - 1)!
    // Trigger materialization of movedNode.range
    const newStart = movedNode.range.start
    expect(newStart).toBe(originalStart + 7)

    // PROOF OF DEFECT: the previously retained Range object was mutated in-place!
    expect(retainedRange.start).toBe(originalStart + 7)
    expect(retainedRange.end).toBe(originalEnd + 7)
  })

  it('BUG 3: isRedTreeMutated(oldRoot) returns false even after oldRoot was destructively consumed', () => {
    const source = makeWideBBCode(40)
    const model = new BBCodeDocumentModel({
      source,
      dialect: 'miliastry',
      incremental: true,
      incrementalMinSourceLength: 0,
      reuseRed: true,
      autoAnalyze: false,
    })

    const oldRoot = model.root!
    const adoptedChild = oldRoot.childAt(oldRoot.childCount - 1)!
    expect(adoptedChild.parent).toBe(oldRoot)

    model.applyChange({ start: 0, end: 0, text: 'X' })
    const newRoot = model.root!

    // PROOF OF DEFECT: adoptedChild was reparented to newRoot, breaking oldRoot's tree invariant,
    // yet isRedTreeMutated(oldRoot) still reports false!
    expect(adoptedChild.parent).toBe(newRoot)
    expect(isRedTreeMutated(oldRoot)).toBe(false)
  })

  it('BUG 4: deferred diagnostics_updated fires after oldRoot has already been consumed', async () => {
    const source = makeWideBBCode(30)
    const model = new BBCodeDocumentModel({
      source,
      dialect: 'miliastry',
      incremental: true,
      incrementalMinSourceLength: 0,
      reuseRed: true,
      autoAnalyze: true,
    })

    const oldRoot = model.root!
    const lastChild = oldRoot.childAt(oldRoot.childCount - 1)!
    let firedWithCorruptedOldRoot = false

    model.events.on('diagnostics_updated', () => {
      // At the moment diagnostics_updated fires (10ms later), oldRoot's children
      // already point to the newer root rather than oldRoot.
      if (lastChild.parent !== oldRoot) {
        firedWithCorruptedOldRoot = true
      }
    })

    model.applyChange({ start: 0, end: 0, text: 'Y' })
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(firedWithCorruptedOldRoot).toBe(true)
  })

  it('BUG 5: OsuSemanticModel.claimedTagOf depends on prior side-effect call to titleClaims', () => {
    const source = '[box=[size=85]Title]body[/size][/box]'
    const model = new BBCodeDocumentModel({
      source,
      dialect: 'osu',
      pairing: 'osu',
      autoAnalyze: false,
    })

    const root = model.root!
    const box = root.children.find(c => c.kind === 'box')!
    expect(box).toBeDefined()

    // Find the text/closer node inside box body that represents `[/size]`
    const bodyNodes: typeof box[] = []
    const walk = (n: typeof box) => {
      bodyNodes.push(n)
      for (const c of n.children) walk(c)
    }
    walk(box)

    // Fresh semantic model: compute titleClaims via public isClaimedByBoxTitle to find the claimed node
    const reference = new OsuSemanticModel('osu')
    const claimedNode = bodyNodes.find(n => reference.isClaimedByBoxTitle(n))!
    expect(claimedNode).toBeDefined()

    // PROOF OF DEFECT: on a fresh OsuSemanticModel, calling claimedTagOf BEFORE isClaimedByBoxTitle
    // returns undefined instead of computing or returning the original tag spelling.
    const fresh = new OsuSemanticModel('osu')
    expect(fresh.claimedTagOf(claimedNode)).toBeUndefined()

    // Only AFTER calling isClaimedByBoxTitle as a side-effect does claimedTagOf return 'size'
    expect(fresh.isClaimedByBoxTitle(claimedNode)).toBe(true)
    expect(fresh.claimedTagOf(claimedNode)).toBe('size')

    // Confirm renderer produces valid output when semantic model is used normally
    const html = new HTMLRenderer({ dialect: 'osu' }).render(root)
    expect(html).toContain('bbcode-spoilerbox')
  })
})
