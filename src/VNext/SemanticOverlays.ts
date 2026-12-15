/**
 * Quasar vNext — Phase 4: Pure DedicatedSemanticQueries & Semantic Read-Amp Instrumentation
 *
 * Implements all non-monoidal osu! / dialect semantic queries purely over
 * VNextDocumentRevision without side-effect WeakMaps (eliminates BUG 5 `claimedTag`).
 */

import { scanVNextTokens, VNEXT_TOK_CLOSE, VNEXT_TOK_OPEN } from './VNextLexer'
import type { DedicatedSemanticQueries, DocumentRevision, OccurrenceId } from './contracts'
import { hasParsedTokens, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, findByOccurrenceId, walkPreorder } from './SyntaxCursor'
import { findPhysicalCloser } from './SourceSnapshot'
import type { VNextSyntaxChunk, VNextContainerNode, VNextChildBranch } from './SyntaxSnapshot'

export interface SemanticReadTelemetry {
  /** Tokens lexed or semantically inspected by overlays/incremental splices. */
  semanticTokensScanned: number
  /** Physical tokens re-summarized inside existing TokenPages (e.g. withAdjustedWidth). */
  physicalTokensResummarized: number
  chunksInspected: number
  queriesInvalidated: number
  queriesReused: number
  contextsRecomputed: number
  bytesReconstructed: number
}

const BARE_URL_RE = /^(?:https?:\/\/|www\.)[^\s<>"'\[\]]+$/i
const BARE_EMAIL_RE = /^[^\s@<>"'\[\]]+@[^\s@<>"'\[\]]+\.[^\s@<>"'\[\]]+$/
const TITLE_CLAIM_BLOCK_TAGS = new Set(['box', 'boxw', 'spoilerbox', 'notice', 'centre', 'center', 'left', 'right', 'quote', 'list'])
const LIST_CARRIER_KINDS = new Set(['box', 'spoilerbox', 'list'])

/**
 * Pure implementation of DedicatedSemanticQueries over VNextDocumentRevision.
 * Zero WeakMap side-effects; every query is deterministic and cache-independent.
 */
export class VNextDedicatedQueries implements DedicatedSemanticQueries {
  readonly telemetry: SemanticReadTelemetry = {
    semanticTokensScanned: 0,
    physicalTokensResummarized: 0,
    chunksInspected: 0,
    queriesInvalidated: 0,
    queriesReused: 0,
    contextsRecomputed: 0,
    bytesReconstructed: 0,
  }

  /**
   * Pure validation of bare `[url]...[/url]` / `[email]...[/email]` body text.
   */
  validateBareLinkBody(revision: DocumentRevision, occurrenceId: OccurrenceId): boolean {
    const rev = revision as VNextDocumentRevision
    const { cursor, nodesVisited } = findByOccurrenceId(rev.syntax, occurrenceId)
    this.telemetry.chunksInspected += nodesVisited
    if (!cursor) return false
    const attr = cursor.attrText(rev.source)
    if (attr && attr.length > 1) return true // attributed [url=...] / [email=...]
    const body = rev.source.slice(cursor.innerStart, cursor.innerEnd).trim()
    this.telemetry.bytesReconstructed += body.length
    if (cursor.kindName === 'url') return BARE_URL_RE.test(body)
    if (cursor.kindName === 'email') return BARE_EMAIL_RE.test(body)
    return false
  }

  /**
   * Pure computation of osu! box title tag claims (`[box=[size=85]Title]body[/size][/box]`).
   * Returns `Map<OccurrenceId, originalTagSpelling>` directly — ZERO side-effect WeakMap!
   */
  computeBoxTitleClaims(revision: DocumentRevision, boxOccurrenceId: OccurrenceId): ReadonlyMap<OccurrenceId, string> {
    const rev = revision as VNextDocumentRevision
    const result = new Map<OccurrenceId, string>()
    const { cursor, nodesVisited } = findByOccurrenceId(rev.syntax, boxOccurrenceId)
    this.telemetry.chunksInspected += nodesVisited
    if (!cursor) return result
    if (cursor.kindName !== 'box' && cursor.kindName !== 'boxw' && cursor.kindName !== 'spoilerbox') return result

    const rawAttr = cursor.attrText(rev.source)
    if (!rawAttr || !rawAttr.includes('[')) return result
    const titleText = rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr
    this.telemetry.bytesReconstructed += titleText.length

    // 1) Collect unclosed non-block inline tags left open in the box title
    const remaining: string[] = []
    const buf = scanVNextTokens(titleText, { pairing: 'osu' })
    for (let i = 0; i < buf.count; i++) {
      this.telemetry.semanticTokensScanned++
      const k = buf.kinds[i]
      if (k === VNEXT_TOK_OPEN) {
        const tag = buf.tagNameOf(buf.tagIds[i])
        if (!TITLE_CLAIM_BLOCK_TAGS.has(tag) && /^[a-z0-9_-]+$/i.test(tag)) remaining.push(tag)
      } else if (k === VNEXT_TOK_CLOSE) {
        const tag = buf.tagNameOf(buf.tagIds[i])
        const idx = remaining.lastIndexOf(tag)
        if (idx >= 0) remaining.splice(idx, 1)
      }
    }
    if (remaining.length === 0) return result

    const firstClose = findPhysicalCloser(rev.source, remaining, cursor.innerStart, cursor.utf16End)
    if (firstClose === -1) return result

    // 2) Walk the box body from its first possible claimed closer.
    const matchTextNode = (occId: OccurrenceId, text: string) => {
      if (remaining.length === 0) return
      const m = /^\[\/([a-z0-9_-]+)\]$/i.exec(text.trim())
      if (!m) return
      const closeTag = m[1].toLowerCase()
      const idx = remaining.lastIndexOf(closeTag)
      if (idx >= 0) {
        remaining.splice(idx, 1)
        result.set(occId, closeTag)
      }
    }

    const walkBody = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: number) => {
      if (remaining.length === 0 || baseOff + item.utf16Width <= firstClose) return
      this.telemetry.chunksInspected++
      if (item.kind === 'chunk') {
        for (let s = 0; s < item.rowCount && remaining.length > 0; s++) {
          const k = rev.syntax.kinds[item.kindId(s)]
          if (k === 'text') {
            const st = baseOff + item.startDelta(s)
            const end = st + item.width(s)
            if (end <= firstClose) continue
            const txt = rev.source.slice(st, end)
            this.telemetry.bytesReconstructed += txt.length
            matchTextNode(item.occurrenceId(s), txt)
          }
        }
      } else if (item.kind === 'container') {
        walkBody(item.body, baseOff + item.leading)
      } else {
        let off = baseOff
        for (let i = 0; i < item.children.length && remaining.length > 0; i++) {
          walkBody(item.children[i], off)
          off += item.children[i].utf16Width
        }
      }
    }

    if (cursor.target.kind === 'container') {
      walkBody(cursor.target.body, cursor.innerStart)
    } else {
      const ch = cursor.target
      const endSlot = cursor.slot + ch.subtreeSize(cursor.slot)
      const chunkBase = cursor.utf16Start - ch.startDelta(cursor.slot)
      for (let s = cursor.slot + 1; s < endSlot && remaining.length > 0; s++) {
        if (rev.syntax.kinds[ch.kindId(s)] === 'text') {
          const st = chunkBase + ch.startDelta(s)
          const end = st + ch.width(s)
          if (end <= firstClose) continue
          const txt = rev.source.slice(st, end)
          this.telemetry.bytesReconstructed += txt.length
          matchTextNode(ch.occurrenceId(s), txt)
        }
      }
    }

    return result
  }

  /**
   * Pure cross-box osu! list carrier resolver over VNextSyntaxSnapshot.
   */
  resolveCrossBoxListCarriers(revision: DocumentRevision): ReadonlyMap<OccurrenceId, OccurrenceId> {
    const rev = revision as VNextDocumentRevision
    const carriers = new Map<OccurrenceId, OccurrenceId>()
    let pendingListInBox: OccurrenceId | null = null
    walkPreorder(rev.syntax, (n) => {
      this.telemetry.chunksInspected++
      if (n.kindName === 'list') {
        if (pendingListInBox !== null) {
          carriers.set(pendingListInBox, n.occurrenceId)
          pendingListInBox = null
        }
      } else {
        const attr = extractSourceAttrText(rev.source, n.utf16Start, n.leading)
        if (attr && /\[list\b/i.test(attr)) pendingListInBox = n.occurrenceId
      }
    }, undefined, undefined, { kinds: LIST_CARRIER_KINDS, parsed: hasParsedTokens(rev) })
    return carriers
  }
}
