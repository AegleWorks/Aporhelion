/**
 * Quasar vNext — Collaboration Position Transforms & Remote Presence Mapping
 *
 * Replaces legacy `Collab/positions.ts` directly over vNext UTF-16 coordinates
 * (`Utf16Edit`, `Utf16Span`, `RevisionDelta`) with zero legacy AST dependency.
 *
 * Quasar syncs TEXT (CRDTs handle convergence); mapping carets, selections,
 * and remote peer cursors through `Utf16Edit[]` or `RevisionDelta` is the full
 * transform machinery the engine needs.
 */

import type { RevisionDelta, RevisionId, Utf16Edit, Utf16Offset, Utf16Span } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'

export type VNextTransformBias = 'left' | 'right'

/**
 * Maps a single UTF-16 offset through one edit or an ordered sequence of edits.
 *
 * Rules:
 *  - strictly before edit -> unchanged;
 *  - strictly after replaced span -> shifted by length delta;
 *  - inside replaced span -> collapsed to boundary (`'left'` -> `start`, `'right'` -> `start + inserted`);
 *  - exactly at a pure insertion -> `bias` selects left (`start`) or right (`start + inserted`).
 */
export function transformUtf16Offset(
  offset: Utf16Offset,
  edits: Utf16Edit | readonly Utf16Edit[],
  bias: VNextTransformBias = 'right',
): Utf16Offset {
  const list = Array.isArray(edits) ? (edits as readonly Utf16Edit[]) : [edits as Utf16Edit]
  let pos = offset
  for (let i = 0; i < list.length; i++) {
    pos = transformOne(pos, list[i], bias)
  }
  return pos
}

function transformOne(offset: Utf16Offset, edit: Utf16Edit, bias: VNextTransformBias): Utf16Offset {
  const { start, end, insertedText } = edit
  if (offset < start) return offset

  const inserted = insertedText.length
  if (start === end && offset === start) {
    return bias === 'right' ? offset + inserted : offset
  }

  if (offset > end) {
    return offset + inserted - (end - start)
  }

  return bias === 'right' ? start + inserted : start
}

/**
 * Maps a `{ start, end }` selection/span through one edit or an ordered sequence.
 * Start sticks RIGHT and end sticks LEFT so insertions at boundaries land outside
 * the covered content; a range inside deleted text collapses cleanly to a point.
 */
export function transformUtf16Span(
  span: Utf16Span,
  edits: Utf16Edit | readonly Utf16Edit[],
): Utf16Span {
  const start = transformUtf16Offset(span.start, edits, 'right')
  const end = transformUtf16Offset(span.end, edits, 'left')
  return end < start ? { start, end: start } : { start, end }
}

/**
 * Maps an offset through a `VNextDocumentRevision`'s `deltaFromParent`.
 * Edits in `delta.utf16Edits` are addressed to `baseRevisionId` (simultaneous batch);
 * sorting descending ensures earlier offsets are unaffected by later edits.
 */
export function transformOffsetThroughDelta(
  offset: Utf16Offset,
  delta: RevisionDelta | null,
  bias: VNextTransformBias = 'right',
): Utf16Offset {
  if (!delta || delta.utf16Edits.length === 0) return offset
  const ordered =
    delta.utf16Edits.length > 1
      ? [...delta.utf16Edits].sort((a, b) => b.start - a.start || b.end - a.end)
      : delta.utf16Edits
  return transformUtf16Offset(offset, ordered, bias)
}

export function transformSpanThroughDelta(
  span: Utf16Span,
  delta: RevisionDelta | null,
): Utf16Span {
  if (!delta || delta.utf16Edits.length === 0) return span
  const ordered =
    delta.utf16Edits.length > 1
      ? [...delta.utf16Edits].sort((a, b) => b.start - a.start || b.end - a.end)
      : delta.utf16Edits
  return transformUtf16Span(span, ordered)
}

// ─── Remote Peer Presence Tracker ────────────────────────────────────────────

export interface VNextPeerPresence {
  readonly peerId: string
  readonly anchor: Utf16Offset
  readonly head: Utf16Offset
  readonly revisionId?: RevisionId
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Tracks remote peer cursors/selections and maps them in step with local edits
 * or `VNextDocumentRevision` transitions.
 */
export class VNextPresenceTracker {
  private readonly peers = new Map<string, VNextPeerPresence>()

  setPeer(presence: VNextPeerPresence): void {
    this.peers.set(presence.peerId, presence)
  }

  removePeer(peerId: string): boolean {
    return this.peers.delete(peerId)
  }

  getPeer(peerId: string): VNextPeerPresence | undefined {
    return this.peers.get(peerId)
  }

  allPeers(): VNextPeerPresence[] {
    return [...this.peers.values()]
  }

  get size(): number {
    return this.peers.size
  }

  /** Maps all tracked peers through a single edit or descending batch of edits. */
  applyEdits(edits: Utf16Edit | readonly Utf16Edit[], nextRevisionId?: RevisionId): void {
    for (const [peerId, peer] of this.peers) {
      const nextAnchor = transformUtf16Offset(peer.anchor, edits, 'right')
      const nextHead = transformUtf16Offset(peer.head, edits, 'right')
      if (nextAnchor !== peer.anchor || nextHead !== peer.head || nextRevisionId !== undefined) {
        this.peers.set(peerId, {
          ...peer,
          anchor: nextAnchor,
          head: nextHead,
          revisionId: nextRevisionId ?? peer.revisionId,
        })
      }
    }
  }

  /** Advances all tracked peers across a `VNextDocumentRevision`'s `deltaFromParent`. */
  syncToRevision(rev: VNextDocumentRevision): void {
    const delta = rev.deltaFromParent
    if (!delta || delta.utf16Edits.length === 0) return
    const ordered =
      delta.utf16Edits.length > 1
        ? [...delta.utf16Edits].sort((a, b) => b.start - a.start || b.end - a.end)
        : delta.utf16Edits
    this.applyEdits(ordered, rev.id)
  }
}
