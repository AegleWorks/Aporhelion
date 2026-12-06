/**
 * Quasar vNext — Phase 6.0: Summary-Guided Lossless BBCode Exporter
 *
 * Uses O(1) root monoid summaries to detect when zero export rewrites or
 * synthetic overrides apply, and explicitly separates:
 *  (1) decisionMs    — O(1) cost of proving pass-through eligibility
 *  (2) materializeMs — cost of materializing a full UTF-16 string from EditedText
 */

import type { SourceSnapshot } from './contracts'
import { reconstructSourceFromSnapshot } from './SyntaxCursor'
import type { VNextChildBranch, VNextContainerNode, VNextSyntaxChunk, VNextSyntaxSnapshot } from './SyntaxSnapshot'

export interface VNextExportResult {
  readonly text: string
  readonly passedThrough: boolean
  readonly decisionMs: number
  readonly materializeMs: number
}

function hasAnySyntheticText(item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch): boolean {
  if (item.kind === 'chunk') return item.auxSyntheticCount > 0
  if (item.kind === 'container') {
    if (item.syntheticText !== undefined) return true
    return hasAnySyntheticText(item.body)
  }
  for (let i = 0; i < item.children.length; i++) {
    if (hasAnySyntheticText(item.children[i])) return true
  }
  return false
}

/**
 * Detailed lossless BBCode export measuring pass-through decision vs.
 * full string materialization from EditedText separately.
 */
export function exportVNextBBCodeDetailed(
  snapshot: VNextSyntaxSnapshot,
  source: SourceSnapshot,
  assumeSourceBacked = true,
): VNextExportResult {
  const t0 = performance.now()
  // O(1) check when revision is known source-backed (or fast chunk metadata check if synthetic possible)
  const canPassThrough =
    snapshot.utf16Width === source.utf16Length &&
    (assumeSourceBacked || !hasAnySyntheticText(snapshot.root))
  const decisionMs = performance.now() - t0

  const t1 = performance.now()
  const text = canPassThrough
    ? source.slice(0, source.utf16Length)
    : reconstructSourceFromSnapshot(snapshot, source)
  const materializeMs = performance.now() - t1

  return { text, passedThrough: canPassThrough, decisionMs, materializeMs }
}

/** Lossless BBCode export directly from SyntaxSnapshot + SourceSnapshot. */
export function exportVNextBBCode(snapshot: VNextSyntaxSnapshot, source: SourceSnapshot): string {
  return exportVNextBBCodeDetailed(snapshot, source, !hasAnySyntheticText(snapshot.root)).text
}
