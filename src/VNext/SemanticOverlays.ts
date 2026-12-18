/**
 * Quasar vNext — Phase 4: Pure DedicatedSemanticQueries & Semantic Read-Amp Instrumentation
 *
 * Implements all non-monoidal osu! / dialect semantic queries purely over
 * VNextDocumentRevision without side-effect WeakMaps (eliminates BUG 5 `claimedTag`).
 */

import { scanVNextTokens, VNEXT_TOK_CLOSE, VNEXT_TOK_OPEN } from './VNextLexer'
import type { DedicatedSemanticQueries, DocumentRevision, OccurrenceId, SourceSnapshot } from './contracts'
import { hasParsedTokens, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, findAtOffset, findByOccurrenceId, walkPreorder } from './SyntaxCursor'
import { findPhysicalCloser } from './SourceSnapshot'
import type { VNextSyntaxChunk, VNextContainerNode, VNextChildBranch, VNextSyntaxSnapshot } from './SyntaxSnapshot'
import { VNEXT_EXT_HAS_RICH_TITLE, VNEXT_FLAG_HAS_LIST } from './VNextParser'

const EMPTY_OCC_STRING_MAP: ReadonlyMap<OccurrenceId, string> = new Map()
const EMPTY_OCC_OCC_MAP: ReadonlyMap<OccurrenceId, OccurrenceId> = new Map()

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
const TITLE_CLOSER_PROBES = 8
const CLOSING_TEXT = /^\[\/([a-z0-9_-]+)\]$/i

/**
 * Probe sparse physical closers without reconstructing the syntax in between.
 * If candidates are dense, return the first unprobed offset for the linear
 * tree walk. The probe budget never limits the number of claims.
 */
function probeTitleClosers(
  { reader }: SourceSnapshot,
  names: readonly string[],
  start: number,
  end: number,
  visit: (at: number) => boolean,
): number {
  const closer = new RegExp(`\\[/(?:${names.join('|')})\\]`, 'gi')
  const step = typeof reader === 'string' || reader.isMaterialized ? end - start : 1 << 16
  const overlap = Math.max(...names.map(name => name.length)) + 2
  let probes = 0
  for (let at = start; at < end; at += step) {
    const span = reader.slice(at, Math.min(end, at + step + overlap))
    closer.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = closer.exec(span)) && match.index < step) {
      const offset = at + match.index
      if (probes++ === TITLE_CLOSER_PROBES) return offset
      if (visit(offset)) return -1
    }
  }
  return -1
}


/**
 * Pure implementation of DedicatedSemanticQueries over VNextDocumentRevision.
 * Zero WeakMap side-effects; every query is deterministic and cache-independent.
 */
export class VNextDedicatedQueries implements DedicatedSemanticQueries {
  private readonly boxTitleClaimsCache = new WeakMap<VNextSyntaxSnapshot, Map<OccurrenceId, ReadonlyMap<OccurrenceId, string>>>()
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
    if (hasParsedTokens(rev) && (rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_RICH_TITLE) === 0) {
      this.telemetry.queriesReused++
      return EMPTY_OCC_STRING_MAP
    }
    let snapMap = this.boxTitleClaimsCache.get(rev.syntax)
    const cached = snapMap?.get(boxOccurrenceId)
    if (cached !== undefined) {
      this.telemetry.queriesReused++
      return cached
    }
    const result = new Map<OccurrenceId, string>()
    const { cursor, nodesVisited } = findByOccurrenceId(rev.syntax, boxOccurrenceId)
    this.telemetry.chunksInspected += nodesVisited
    if (!cursor) return result
    if (cursor.kindName !== 'box' && cursor.kindName !== 'boxw' && cursor.kindName !== 'spoilerbox') return result

    const rawAttr = cursor.attrText(rev.source)
    if (!rawAttr || !rawAttr.includes('[')) {
      if (!snapMap) { snapMap = new Map(); this.boxTitleClaimsCache.set(rev.syntax, snapMap) }
      snapMap.set(boxOccurrenceId, EMPTY_OCC_STRING_MAP)
      return EMPTY_OCC_STRING_MAP
    }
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

    const matchTextNode = (occId: OccurrenceId, text: string) => {
      if (remaining.length === 0) return
      const m = CLOSING_TEXT.exec(text.trim())
      if (!m) return
      const closeTag = m[1].toLowerCase()
      const idx = remaining.lastIndexOf(closeTag)
      if (idx >= 0) {
        remaining.splice(idx, 1)
        result.set(occId, closeTag)
      }
    }

    // The parser decides whether a physical closer is its own literal text
    // node or belongs to a wrapper, raw block, or its attribute. Seek one code
    // unit into the candidate so a shared caret boundary cannot hide that node.
    let probedTextEnd = 0
    const canProbe = hasParsedTokens(rev) && cursor.target.kind === 'container' &&
      cursor.target.body.chunkCount >= TITLE_CLOSER_PROBES
    const firstClose = canProbe
      ? probeTitleClosers(rev.source, remaining, cursor.innerStart, cursor.innerEnd, (at) => {
          // Several physical candidates can belong to one raw-text leaf.
          if (at < probedTextEnd) return false
          const found = findAtOffset(rev.syntax, at + 1)
          if (found?.target.kind === 'chunk') this.telemetry.chunksInspected++
          if (found?.kindName === 'text' && found.utf16Start >= cursor.innerStart && found.utf16End <= cursor.innerEnd) {
            probedTextEnd = found.utf16End
            const text = rev.source.slice(found.utf16Start, found.utf16End)
            this.telemetry.bytesReconstructed += text.length
            matchTextNode(found.occurrenceId, text)
          }
          return remaining.length === 0
        })
      : findPhysicalCloser(rev.source, remaining, cursor.innerStart, cursor.utf16End)
    if (firstClose === -1) return result
    const resumeAt = Math.max(firstClose, probedTextEnd)

    // Dense candidates still get one sequential tree walk after the probes.
    const walkBody = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: number) => {
      if (remaining.length === 0 || baseOff + item.utf16Width <= resumeAt) return
      this.telemetry.chunksInspected++
      if (item.kind === 'chunk') {
        for (let s = 0; s < item.rowCount && remaining.length > 0; s++) {
          const k = rev.syntax.kinds[item.kindId(s)]
          if (k === 'text') {
            const st = baseOff + item.startDelta(s)
            const end = st + item.width(s)
            if (end <= resumeAt) continue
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
          if (end <= resumeAt) continue
          const txt = rev.source.slice(st, end)
          this.telemetry.bytesReconstructed += txt.length
          matchTextNode(ch.occurrenceId(s), txt)
        }
      }
    }

    if (!snapMap) { snapMap = new Map(); this.boxTitleClaimsCache.set(rev.syntax, snapMap) }
    const out = result.size === 0 ? EMPTY_OCC_STRING_MAP : result
    snapMap.set(boxOccurrenceId, out)
    return out
  }

  /**
   * Pure cross-box osu! list carrier resolver over VNextSyntaxSnapshot.
   */
  resolveCrossBoxListCarriers(revision: DocumentRevision): ReadonlyMap<OccurrenceId, OccurrenceId> {
    const rev = revision as VNextDocumentRevision
    if (hasParsedTokens(rev) && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_LIST) === 0) {
      this.telemetry.queriesReused++
      return EMPTY_OCC_OCC_MAP
    }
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
