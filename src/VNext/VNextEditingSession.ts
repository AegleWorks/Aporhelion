import { EditedText } from '../Source/EditedText'
import { SourceText } from '../Source/SourceText'
import { hasParsedTokens } from './DocumentRevision'
import type { VNextSyntaxBackend } from './VNextSyntaxBackend'
import type { OccurrenceId, Utf16Edit, Utf16Offset } from './contracts'
import { extractSourceAttrText, findAtOffset, findByOccurrenceId, walkPreorder, walkTopLevel } from './SyntaxCursor'
import { VNextQueryViewsCache } from './VNextQueryViews'

export type EditingMode = 'code' | 'inline' | 'canvas' | 'folio'

export interface NeutralBlockInfo {
  readonly index: number
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
  readonly innerStart: Utf16Offset
  readonly innerEnd: Utf16Offset
  readonly attrText: string | undefined
}

export interface NeutralNodeMatch {
  readonly occurrenceId: OccurrenceId
  readonly kind: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
}

export interface CaretContext {
  readonly offset: Utf16Offset
  readonly line: number
  readonly character: number
  readonly nodeKind: string | null
  readonly occurrenceId: OccurrenceId | null
  readonly enclosingBlockIndex: number
  readonly enclosingBlockOccId: OccurrenceId | null
  readonly attrText: string | undefined
}

export interface PaletteEntry {
  readonly color: string
  readonly count: number
}

export interface EditingSessionEvent {
  readonly mode: EditingMode
  readonly revisionKey: number
  readonly version: number
  readonly sourceLength: number
  readonly origin: string
}

export class VNextEditingSession {
  private version = 0
  private readonly viewsCache = new VNextQueryViewsCache()
  private readonly listeners = new Set<(ev: EditingSessionEvent) => void>()

  constructor(readonly backend: VNextSyntaxBackend) {}

  get authoritativeRevisionId(): number {
    return this.backend.current.revisionId
  }

  get source(): string {
    const snapshot = this.backend.current
    return snapshot.sliceSource(0, snapshot.utf16Length)
  }

  subscribe(listener: (ev: EditingSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(mode: EditingMode, origin = 'local'): void {
    const ev: EditingSessionEvent = {
      mode,
      revisionKey: this.authoritativeRevisionId,
      version: ++this.version,
      sourceLength: this.backend.current.utf16Length,
      origin,
    }
    for (const l of this.listeners) l(ev)
  }

  // ── Cursor-Native Block & Node Queries (0 CompatRedView, 0 GreenNode/RedNode) ──

  listTopLevelBlocks(): readonly NeutralBlockInfo[] {
    const rev = this.backend.store.current
    const out: NeutralBlockInfo[] = []
    walkTopLevel(rev.syntax, (kind, occurrenceId, start, end, leading, trailing, attr) => {
      if (kind === 'spacing' || kind === 'empty_line') return
      out.push({
        index: out.length, occurrenceId, kind, start, end,
        innerStart: start + leading, innerEnd: end - trailing,
        attrText: attr ?? extractSourceAttrText(rev.source, start, leading),
      })
    })
    return out
  }

  queryNodesByKinds(targetKinds: ReadonlySet<string>): readonly NeutralNodeMatch[] {
    const rev = this.backend.store.current
    const out: NeutralNodeMatch[] = []
    walkPreorder(rev.syntax, (cursor) => {
      out.push({
        occurrenceId: cursor.occurrenceId,
        kind: cursor.kindName,
        start: cursor.utf16Start,
        end: cursor.utf16End,
      })
    }, undefined, undefined, { kinds: targetKinds, parsed: hasParsedTokens(rev) })
    return out
  }

  private applyEdit(start: Utf16Offset, end: Utf16Offset, insertedText: string): void {
    const outcome = this.backend.applyEdit({ start, end, insertedText })
    if (!outcome.ok) throw outcome.error
  }

  // ── Surgical Operations (Code / Inline / Canvas / Folio) ──

  insertText(offset: Utf16Offset, text: string, mode: EditingMode = 'code', origin = 'local'): void {
    this.applyEdit(offset, offset, text)
    this.notify(mode, origin)
  }

  deleteRange(start: Utf16Offset, end: Utf16Offset, mode: EditingMode = 'code', origin = 'local'): void {
    if (end <= start) return
    this.applyEdit(start, end, '')
    this.notify(mode, origin)
  }

  wrapSelection(
    start: Utf16Offset,
    end: Utf16Offset,
    tagName: string,
    attrValue?: string,
    mode: EditingMode = 'inline',
    origin = 'local',
  ): void {
    const open = attrValue !== undefined ? `[${tagName}=${attrValue}]` : `[${tagName}]`
    const close = `[/${tagName}]`
    const inner = this.backend.store.current.source.slice(start, end)
    this.applyEdit(start, end, `${open}${inner}${close}`)
    this.notify(mode, origin)
  }

  toggleInlineFormat(
    start: Utf16Offset,
    end: Utf16Offset,
    tagName: 'b' | 'i' | 'u' | 's',
    mode: EditingMode = 'folio',
    origin = 'local',
  ): void {
    const open = `[${tagName}]`
    const close = `[/${tagName}]`
    const src = this.backend.store.current.source
    const before = src.slice(Math.max(0, start - open.length), start)
    const after = src.slice(end, end + close.length)
    if (before.toLowerCase() === open && after.toLowerCase() === close) {
      // Unwrap existing format atomically
      const inner = src.slice(start, end)
      this.applyEdit(start - open.length, end + close.length, inner)
    } else {
      this.wrapSelection(start, end, tagName, undefined, mode, origin)
      return
    }
    this.notify(mode, origin)
  }

  /**
   * Cursor-native attribute edit (`[color=#old]` -> `[color=#new]`, `[box=Old]` -> `[box=New]`).
   * Looks up node directly by `OccurrenceId` without materializing any RedNode/CompatRedView.
   */
  setNodeAttribute(
    occurrenceId: OccurrenceId,
    newAttrValue: string,
    mode: EditingMode = 'canvas',
    origin = 'local',
  ): boolean {
    const rev = this.backend.store.current
    const found = findByOccurrenceId(rev.syntax, occurrenceId)
    if (!found.cursor) return false
    const c = found.cursor
    if (c.leading < 3) return false
    const openTag = rev.source.slice(c.utf16Start, c.utf16Start + c.leading)
    const eqIdx = openTag.indexOf('=')
    const closeBracket = openTag.lastIndexOf(']')
    if (closeBracket < 2) return false
    const replacement = eqIdx > 0
      ? `${openTag.slice(0, eqIdx + 1)}${newAttrValue}]`
      : `${openTag.slice(0, closeBracket)}=${newAttrValue}]`
    this.applyEdit(c.utf16Start, c.utf16Start + c.leading, replacement)
    this.notify(mode, origin)
    return true
  }

  /** Delete a node by OccurrenceId in UTF-16 source coordinates. */
  deleteNode(occurrenceId: OccurrenceId, mode: EditingMode = 'canvas', origin = 'local'): boolean {
    const found = findByOccurrenceId(this.backend.store.current.syntax, occurrenceId)
    if (!found.cursor) return false
    this.applyEdit(found.cursor.utf16Start, found.cursor.utf16End, '')
    this.notify(mode, origin)
    return true
  }

  // ── Drag & Drop Block Reordering (Canvas & Workspace) ──

  moveBlock(fromIndex: number, toIndex: number, mode: EditingMode = 'canvas', origin = 'local'): boolean {
    const blocks = this.listTopLevelBlocks()
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= blocks.length ||
      toIndex >= blocks.length
    ) {
      return false
    }
    const src = this.source
    const slices = blocks.map((b) => src.slice(b.start, b.end))
    const [moved] = slices.splice(fromIndex, 1)
    slices.splice(toIndex, 0, moved)
    const reordered = slices.join('\n\n')
    const spanStart = blocks[0].start
    const spanEnd = blocks[blocks.length - 1].end
    this.applyEdit(spanStart, spanEnd, reordered)
    this.notify(mode, origin)
    return true
  }

  // ── Text Studio & Restyle (Cursor-native palette extraction & atomic remap) ──

  extractPalette(): readonly PaletteEntry[] {
    const counts = new Map<string, number>()
    this.viewsCache.forEachColor(this.backend.store.current, color => {
      const hex = color.toLowerCase()
      counts.set(hex, (counts.get(hex) ?? 0) + 1)
    })
    return [...counts.entries()]
      .map(([color, count]) => ({ color, count }))
      .sort((a, b) => b.count - a.count || a.color.localeCompare(b.color))
  }

  /**
   * Restyle atomic palette remap: replaces all `[color=#old]` attributes matching `colorMap`
   * in ONE atomic multi-edit transaction (`applyChanges`).
   */
  remapPalette(colorMap: Readonly<Record<string, string>>, mode: EditingMode = 'code', origin = 'local'): number {
    const rev = this.backend.store.current
    const normalizedMap = new Map(Object.entries(colorMap).map(([k, v]) => [k.toLowerCase(), v]))
    const edits: Utf16Edit[] = []
    this.viewsCache.forEachColor(rev, (color, start, end) => {
      const target = normalizedMap.get(color.toLowerCase())
      if (!target) return
      const openSlice = rev.source.slice(start, Math.min(end, start + 32))
      const eqIdx = openSlice.indexOf('=')
      const closeIdx = openSlice.indexOf(']')
      if (eqIdx > 0 && closeIdx > eqIdx) {
        edits.push({ start: start + eqIdx + 1, end: start + closeIdx, insertedText: target })
      }
    })
    if (edits.length === 0) return 0
    const outcome = this.backend.applyEdits(edits)
    if (!outcome.ok) return 0
    this.notify(mode, origin)
    return edits.length
  }

  // ── Folio & Inline Caret / Selection Mapping ──

  resolveCaretContext(utf16Offset: Utf16Offset): CaretContext {
    const clamped = Math.max(0, Math.min(utf16Offset, this.backend.current.utf16Length))
    const rev = this.backend.store.current
    const reader = rev.source.reader
    const pos = reader instanceof EditedText
      ? reader.positionAt(clamped)
      : new SourceText(reader).positionAt(clamped)
    let index = 0
    let enclosingBlockOccId: OccurrenceId | null = null
    // O(log N) descent to the enclosing top-level block (counts preceding non-spacing roots via directChildCount or chunk roots)
    const kinds = rev.syntax.kinds
    type TopItem = import('./SyntaxSnapshot').VNextChildBranch | import('./SyntaxSnapshot').VNextContainerNode | import('./SyntaxSnapshot').VNextSyntaxChunk
    let item: TopItem = rev.syntax.root.body
    let baseOff = rev.syntax.root.leading
    const countBlock = (kind: string) => kind !== 'spacing' && kind !== 'empty_line'
    while (item.kind === 'branch') {
      const children: readonly TopItem[] = item.children
      let next: TopItem | null = null
      for (let i = 0; i < children.length; i++) {
        const c = children[i]
        const cEnd = baseOff + c.utf16Width
        if (clamped <= cEnd || i === children.length - 1) {
          next = c
          break
        }
        // Count preceding top-level blocks in skipped child
        if (c.kind === 'container') {
          if (countBlock(kinds[c.kindId])) index++
        } else if (c.kind === 'chunk') {
          for (let r = 0; r < c.rootCount; r++) {
            if (countBlock(kinds[c.kindId(c.rootSlot(r))])) index++
          }
        } else {
          // Only walk skipped top-level branch if needed (rarely executed unless doc has >16 top-level items)
          walkTopLevel({ ...rev.syntax, root: { ...rev.syntax.root, body: c, leading: 0 } } as typeof rev.syntax, (kind) => {
            if (countBlock(kind)) index++
          })
        }
        baseOff = cEnd
      }
      if (next === null) break
      item = next
    }
    if (item.kind === 'container') {
      const k = kinds[item.kindId]
      if (countBlock(k) && clamped >= baseOff && clamped <= baseOff + item.utf16Width) {
        enclosingBlockOccId = item.occurrenceId
      }
    } else if (item.kind === 'chunk') {
      for (let r = 0; r < item.rootCount; r++) {
        const slot = item.rootSlot(r)
        const s = baseOff + item.startDelta(slot)
        const e = s + item.width(slot)
        if (s > clamped) break
        const k = kinds[item.kindId(slot)]
        if (!countBlock(k)) continue
        if (clamped <= e) {
          enclosingBlockOccId = item.occurrenceId(slot)
          break
        }
        index++
      }
    }
    const cursor = findAtOffset(rev.syntax, clamped)
    return {
      offset: clamped,
      line: pos.line,
      character: pos.character,
      nodeKind: cursor?.kindName ?? null,
      occurrenceId: cursor?.occurrenceId ?? null,
      enclosingBlockIndex: enclosingBlockOccId === null ? -1 : index,
      enclosingBlockOccId,
      attrText: cursor?.attrText(rev.source),
    }
  }

  undo(mode: EditingMode = 'code'): boolean {
    const ok = this.backend.undo() !== null
    if (ok) this.notify(mode)
    return ok
  }

  redo(mode: EditingMode = 'code'): boolean {
    const ok = this.backend.redo() !== null
    if (ok) this.notify(mode)
    return ok
  }
}
