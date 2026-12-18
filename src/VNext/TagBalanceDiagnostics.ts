import type { OccurrenceId, RevisionDelta, SourceSnapshot, Utf16Span } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import { findByOccurrenceId } from './SyntaxCursor'
import { readChunkColumnsInternal, type VNextChildBranch, type VNextContainerNode, type VNextSyntaxChunk, type VNextSyntaxSnapshot } from './SyntaxSnapshot'
import type { VNextDiagnostic } from './VNextDiagnostics'
import { hasPhysicalCloser } from './SourceSnapshot'
import { VNEXT_EXT_HAS_UNBALANCED } from './VNextParser'

export const CLOSING_NAME_RE = /^\[\/([a-z0-9_-]+)\]$/i
const OPENING_NAME_RE = /^\[([a-z0-9_-]+)/i
const NO_CLOSE_KINDS = new Set(['list_item', 'separator', 'document', 'paragraph', 'text', 'spacing', 'empty_line', 'discarded_tag', 'hr'])

const enum Opener {
  Id,
  Label,
  Start,
  OpenEnd,
  End,
  CloserId,
  CloserStart,
  Stride,
}

interface Closer {
  readonly occurrenceId: OccurrenceId
  readonly start: number
  readonly end: number
  next: number
}

export interface TagBalanceShift {
  readonly offset: number
  readonly delta: number
}

/** Packed opener geometry, with spellings shared by all rows of the same kind and tag. */
export class TagBalanceIndex {
  private openers = new Uint32Array(0)
  private used = 0
  private closerCount = 0
  private readonly certified = new WeakSet<VNextDocumentRevision>()
  private readonly labels: { kind: string; name: string; closerWidth?: number }[] = []
  private readonly labelIds = new Map<string, Map<string, number>>()
  private readonly closers = new Map<string, { entries: Closer[]; head: number }>()
  private orderedEnds = true

  record(
    source: SourceSnapshot,
    kind: string,
    occurrenceId: OccurrenceId,
    start: number,
    width: number,
    leading: number,
    trailing: number,
  ): void {
    if (kind === 'discarded_tag' && width >= 4) {
      const match = CLOSING_NAME_RE.exec(source.slice(start, start + width).trim())
      if (!match) return
      const name = match[1].toLowerCase()
      let group = this.closers.get(name)
      if (!group) this.closers.set(name, group = { entries: [], head: 0 })
      group.entries.push({ occurrenceId, start, end: start + width, next: 0 })
      this.closerCount++
    } else if (leading > 0 && trailing === 0 && !NO_CLOSE_KINDS.has(kind)) {
      const openTag = source.slice(start, start + Math.min(leading, 64))
      const match = OPENING_NAME_RE.exec(openTag)
      if (!match) return
      const bracket = openTag.indexOf(']')
      const openEnd = start + (bracket > 0 ? bracket + 1 : leading)
      const name = match[1].toLowerCase()
      let kinds = this.labelIds.get(name)
      if (!kinds) this.labelIds.set(name, kinds = new Map())
      let label = kinds.get(kind)
      if (label === undefined) {
        label = this.labels.length
        kinds.set(kind, label)
        this.labels.push({ kind, name })
      }
      if (this.used === this.openers.length) {
        const next = new Uint32Array(Math.max(256 * Opener.Stride, this.used * 2))
        next.set(this.openers)
        this.openers = next
      }
      const at = this.used
      const rows = this.openers
      this.orderedEnds &&= at === 0 || rows[at - Opener.Stride + Opener.OpenEnd] <= openEnd
      rows[at + Opener.Id] = occurrenceId
      rows[at + Opener.Label] = label
      rows[at + Opener.Start] = start
      rows[at + Opener.OpenEnd] = openEnd
      rows[at + Opener.End] = start + width
      this.used += Opener.Stride
    }
  }

  finish(): this {
    const rows = this.openers
    for (let at = 0; at < this.used; at += Opener.Stride) {
      const label = this.labels[rows[at + Opener.Label]]
      const group = this.closers.get(label.name)
      if (!group) continue
      const end = rows[at + Opener.End]
      const { entries, head } = group
      let lo = head
      // The head is usually eligible. Nested openers can end out of order,
      // so keep earlier unmatched closers available for later openers too.
      if (entries[lo]?.start < end) {
        let hi = entries.length
        while (lo < hi) {
          const mid = (lo + hi) >>> 1
          if (entries[mid].start < end) lo = mid + 1
          else hi = mid
        }
      }
      let closer = entries[lo]
      while (closer?.next) {
        lo = closer.next = entries[closer.next]?.next || closer.next
        closer = entries[lo]
      }
      if (!closer) continue
      rows[at + Opener.CloserId] = closer.occurrenceId
      rows[at + Opener.CloserStart] = closer.start
      const closerWidth = closer.end - closer.start
      if (closerWidth !== label.name.length + 3) {
        rows[at + Opener.Label] = this.internFinishedLabel({ ...label, closerWidth })
      }
      closer.next = lo + 1
      if (lo === head) {
        do group.head++
        while (entries[group.head]?.next)
      }
    }
    this.closers.clear()
    this.labelIds.clear()
    if (this.used !== rows.length) this.openers = rows.slice(0, this.used)
    return this
  }

  private internFinishedLabel(label: (typeof this.labels)[number]): number {
    const id = this.labels.findIndex(item => item.kind === label.kind && item.name === label.name && item.closerWidth === label.closerWidth)
    return id >= 0 ? id : this.labels.push(label) - 1
  }

  /** Replace an equal-size run only when every changed pairing stays inside it. */
  replaceWindow(before: VNextDocumentRevision, after: VNextDocumentRevision, window: NonNullable<RevisionDelta['tagBalanceWindow']>): boolean {
    if (!this.orderedEnds) return false
    const rows = this.openers
    let lo = 0
    let hi = this.used / Opener.Stride
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (rows[mid * Opener.Stride + Opener.Start] < window.start) lo = mid + 1
      else hi = mid
    }
    const from = lo * Opener.Stride
    let to = from
    while (to < this.used && rows[to + Opener.Start] < window.end) to += Opener.Stride
    const replacement = TagBalanceIndex.fromRevision(after, window)
    if (replacement.used !== to - from || !replacement.orderedEnds) return false
    const edge = after.parentRevisionId === before.id ? after : before
    if (!this.certified.has(edge) && !this.canReplaceWindow(before, window, replacement, from, to)) return false

    const labels = replacement.labels.map(label => this.internFinishedLabel(label))
    for (let at = 0; at < replacement.used; at += Opener.Stride) {
      replacement.openers[at + Opener.Label] = labels[replacement.openers[at + Opener.Label]]
    }
    rows.set(replacement.openers, from)
    this.certified.add(edge)
    return true
  }

  private canReplaceWindow(
    before: VNextDocumentRevision,
    window: NonNullable<RevisionDelta['tagBalanceWindow']>,
    replacement: TagBalanceIndex,
    from: number,
    to: number,
  ): boolean {
    const rows = this.openers
    const oldClosers = new Map<number, string>()
    for (let at = from; at < to; at += Opener.Stride) {
      const close = rows[at + Opener.CloserStart]
      if (rows[at + Opener.CloserId] !== 0) {
        if (close < window.start || close >= window.end) return false
        oldClosers.set(close, this.labels[rows[at + Opener.Label]].name)
      }
    }
    const old = TagBalanceIndex.fromRevision(before, window)
    if (oldClosers.size !== old.closerCount || old.used !== to - from) return false
    const unpaired = new Set<string>()
    const introduced = new Map<string, number>()
    let paired = 0
    for (let at = 0; at < replacement.used; at += Opener.Stride) {
      const name = replacement.labels[replacement.openers[at + Opener.Label]].name
      const close = replacement.openers[at + Opener.CloserStart]
      if (replacement.openers[at + Opener.CloserId] === 0) {
        if (!window.noClosers.includes(name)) unpaired.add(name)
      }
      else {
        paired++
        if (oldClosers.get(close) !== name) {
          introduced.set(name, Math.max(introduced.get(name) ?? 0, close))
        }
      }
    }
    if (paired !== replacement.closerCount) return false
    if (unpaired.size > 0 && hasPhysicalCloser(before.source, [...unpaired], window.end)) return false
    if (introduced.size > 0) {
      // Every old closer inside the window is already accounted for. An earlier opener
      // paired past the window, or still unmatched, can claim any new closer after its end.
      const byLabel = this.labels.map(label => introduced.get(label.name))
      for (let at = 0; at < from; at += Opener.Stride) {
        const close = byLabel[rows[at + Opener.Label]]
        if (close !== undefined && rows[at + Opener.End] <= close &&
            (rows[at + Opener.CloserId] === 0 || rows[at + Opener.CloserStart] >= window.start)) return false
      }
    }
    return true
  }

  appendDiagnostics(out: VNextDiagnostic[], range?: Utf16Span, moved?: VNextSyntaxSnapshot, shift?: TagBalanceShift): void {
    const displacement = (start: number) => shift && start >= shift.offset ? shift.delta : 0
    const rows = this.openers
    let lo = 0
    if (range && range.start >= range.end) return
    if (range && this.orderedEnds) {
      let hi = this.used / Opener.Stride
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        const at = mid * Opener.Stride
        const start = rows[at + Opener.Start]
        const movement = moved && !shift
          ? findByOccurrenceId(moved, rows[at + Opener.Id] as OccurrenceId).cursor!.utf16Start - start : displacement(start)
        if (rows[at + Opener.OpenEnd] + movement <= range.start) lo = mid + 1
        else hi = mid
      }
    }
    for (let at = lo * Opener.Stride; at < this.used; at += Opener.Stride) {
      const occurrenceId = rows[at + Opener.Id] as OccurrenceId
      let start = rows[at + Opener.Start]
      let openEnd = rows[at + Opener.OpenEnd]
      let end = rows[at + Opener.End]
      if (moved && !shift) {
        const opener = findByOccurrenceId(moved, occurrenceId).cursor!
        openEnd += opener.utf16Start - start
        start = opener.utf16Start
        end = opener.utf16End
      } else if (shift) {
        const movement = displacement(start)
        start += movement
        openEnd += movement
      }
      if (range && start >= range.end) break
      if (range && openEnd <= range.start) continue
      const { kind, name, closerWidth = name.length + 3 } = this.labels[rows[at + Opener.Label]]
      const closerId = rows[at + Opener.CloserId] as OccurrenceId
      let closerStart = rows[at + Opener.CloserStart]
      let closerEnd = closerStart + closerWidth
      if (shift) {
        // If an insertion touches the body's end, the active tree decides which leaf grew.
        end = end === shift.offset ? findByOccurrenceId(moved!, occurrenceId).cursor!.utf16End : end + displacement(end)
        if (closerId !== 0) {
          const movement = displacement(closerStart)
          closerStart += movement
          closerEnd += movement
        }
      } else if (moved && closerId !== 0) {
        const closer = findByOccurrenceId(moved, closerId).cursor!
        closerStart = closer.utf16Start
        closerEnd = closer.utf16End
      }
      out.push(closerId === 0 ? {
        code: 'unclosed-tag',
        tier: 'global',
        severity: 'warning',
        message: `Unclosed [${name}] tag`,
        occurrenceId, start, end: openEnd, nodeKind: kind,
        data: { name, position: end },
      } : {
        code: 'crossed-tags',
        tier: 'global',
        severity: 'warning',
        message: `[${name}] is closed out of order by [/${name}]`,
        occurrenceId, start, end: openEnd, nodeKind: kind,
        related: [{ message: `Closing [/${name}] ignored here`, start: closerStart, end: closerEnd }],
        data: { tag: name, at: end, closerRange: { start: closerStart, end: closerEnd } },
      })
    }
  }

  static fromRevision({ source, syntax }: VNextDocumentRevision, window?: Utf16Span): TagBalanceIndex {
    const index = new TagBalanceIndex()
    const { kinds } = syntax
    const visit = (item: VNextChildBranch | VNextContainerNode | VNextSyntaxChunk, base: number): void => {
      // Exact O(1) monoidal prune: skip entire subtrees with zero unclosed frames or discarded closers!
      if ((item.extFlagsMask & VNEXT_EXT_HAS_UNBALANCED) === 0) return
      if (window && (base >= window.end || base + item.utf16Width <= window.start)) return
      if (item.kind === 'chunk') {
        const cols = readChunkColumnsInternal(item)
        const kindIds = cols.kindIds
        const leadingArr = cols.leading
        const trailingArr = cols.trailing
        const startDelta = cols.startDelta
        const widthArr = cols.width
        const subtreeSize = cols.subtreeSize
        const occIds = cols.occIds
        const occMin = item.occMin
        const occContig = item.occContiguous
        const n = item.rowCount
        for (let slot = 0; slot < n;) {
          const kind = kinds[kindIds[slot]]
          const leading = leadingArr[slot]
          const trailing = trailingArr[slot]
          const start = base + startDelta[slot]
          if ((!window || (start >= window.start && start < window.end)) &&
              (kind === 'discarded_tag' || (leading > 0 && trailing === 0))) {
            const occId = (occContig || occIds === null ? occMin + slot : occIds[slot]) as OccurrenceId
            index.record(source, kind, occId, start, widthArr[slot], leading, trailing)
          }
          slot += kind === 'code' || kind === 'inline_code' ? subtreeSize[slot] : 1
        }
      } else if (item.kind === 'container') {
        if (!window || base >= window.start) {
          index.record(source, kinds[item.kindId], item.occurrenceId, base, item.utf16Width, item.leading, item.trailing)
        }
        visit(item.body, base + item.leading)
      } else {
        for (const child of item.children) {
          visit(child, base)
          base += child.utf16Width
        }
      }
    }
    visit(syntax.root, 0)
    return index.finish()
  }
}
