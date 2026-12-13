// From the workspace root: node --import tsx packages/quasar/scripts/bench/ancestor.ts
import { createDocumentRevision } from '../../src/VNext/DocumentRevision'
import { findVNextAncestorChain, getVNextRootView, type VNextNodeView } from '../../src/VNext/VNextCommands'
import type { VNextSyntaxSnapshot } from '../../src/VNext/SyntaxSnapshot'
import type { Utf16Offset } from '../../src/VNext/contracts'

// Original implementation retained as a reference for parity and timing.
function fullWalk(
  snapshot: VNextSyntaxSnapshot,
  offset: Utf16Offset,
): VNextNodeView[] {
  const chain: VNextNodeView[] = []
  const descend = (node: VNextNodeView): void => {
    chain.push(node)
    const kids = node.children()
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (offset >= c.utf16Start && (offset < c.utf16End || (offset === c.utf16End && i === kids.length - 1 && c.utf16Start === c.utf16End))) {
        descend(c)
        return
      }
    }
  }
  descend(getVNextRootView(snapshot))
  return chain
}

const unit = '[heading]abc[/heading]\n'
for (const count of [1000, 10000, 50000]) {
  const { syntax } = createDocumentRevision(unit.repeat(count))
  const position = (i: number) => (i * 7919 % count) * unit.length + 10
  let checksum = 0
  for (let i = 0; i < 15; i++) {
    const ids = (find: typeof fullWalk) => find(syntax, position(i)).map(c => c.occurrenceId).join()
    if (ids(fullWalk) !== ids(findVNextAncestorChain)) throw Error('Ancestor mismatch')
  }

  function medianMs(find: typeof fullWalk, repetitions: number) {
    const times: number[] = []
    for (let j = 0; j < 13; j++) {
      const start = performance.now()
      for (let i = 0; i < repetitions; i++) {
        const chain = find(syntax, position(i + j))
        checksum += chain[chain.length - 1].occurrenceId
      }
      times.push((performance.now() - start) / repetitions)
    }
    return times.sort((a, b) => a - b)[6]
  }

  // Batch the fast queries to keep timer resolution from dominating.
  const before = medianMs(fullWalk, 1)
  const after = medianMs(findVNextAncestorChain, 10000)
  console.log({ count, before, after, speedup: before / after, checksum })
}
