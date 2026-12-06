/**
 * Quasar vNext — Phase 6C: Unified Cursor-Native Editing & Tooling Session
 *
 * Single authoritative revision coordinator shared across:
 *   - Code (Monaco)
 *   - Inline
 *   - Canvas (block editing, attributes, drag & drop)
 *   - Folio (caret/selection mapping, inline formatting)
 *   - Workspace & Tools (Outline, Sections, Text Studio, Restyle, Live Blocks)
 *
 * Guarantees:
 * - ZERO `CompatRedView` usage, ZERO `GreenNode`/`RedNode` materialization on vNext.
 * - ZERO scattered `engineBackend` conditionals in consumer code.
 * - Every mutation flows through UTF-16 `applyChange` / `applyChanges` on the single
 *   authoritative `BBCodeDocumentModel` (preserving undo/redo, RevisionDelta & Yjs sync).
 */

import type { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import type { OccurrenceId, Utf16Offset } from './contracts'
import { extractSourceAttrText, findAtOffset, findByOccurrenceId, walkPreorder } from './SyntaxCursor'
import type { VNextChildBranch, VNextContainerNode, VNextSyntaxChunk } from './SyntaxSnapshot'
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
}

export class VNextEditingSession {
  readonly model: BBCodeDocumentModel
  private readonly viewsCache = new VNextQueryViewsCache()
  private readonly listeners = new Set<(ev: EditingSessionEvent) => void>()

  constructor(model: BBCodeDocumentModel) {
    this.model = model
  }

  /**
   * Authoritative revision identity shared by Code, Inline, Canvas, and Folio.
   * On vNext, returns the immutable `RevisionId`; on Aporhelion, returns `model.version`.
   */
  get authoritativeRevisionId(): number {
    return this.model.vnextBackend
      ? (this.model.vnextBackend.current.revisionId as number)
      : this.model.version
  }

  get source(): string {
    return this.model.source
  }

  subscribe(listener: (ev: EditingSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(mode: EditingMode): void {
    const ev: EditingSessionEvent = {
      mode,
      revisionKey: this.authoritativeRevisionId,
      version: this.model.version,
      sourceLength: this.model.sourceLength,
    }
    for (const l of this.listeners) l(ev)
  }

  // ── Cursor-Native Block & Node Queries (0 CompatRedView, 0 GreenNode/RedNode) ──

  listTopLevelBlocks(): readonly NeutralBlockInfo[] {
    const vnext = this.model.vnextBackend
    if (vnext) {
      const rev = vnext.store.current
      const kinds = rev.syntax.kinds
      const out: NeutralBlockInfo[] = []
      const visit = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch, baseOff: Utf16Offset) => {
        if (item.kind === 'branch') {
          let off = baseOff
          for (let i = 0; i < item.children.length; i++) {
            visit(item.children[i], off)
            off += item.children[i].utf16Width
          }
          return
        }
        if (item.kind === 'container') {
          const kind = kinds[item.kindId]
          if (kind !== 'spacing' && kind !== 'empty_line') {
            out.push({
              index: out.length,
              occurrenceId: item.occurrenceId,
              kind,
              start: baseOff,
              end: baseOff + item.utf16Width,
              innerStart: baseOff + item.leading,
              innerEnd: baseOff + item.utf16Width - item.trailing,
              attrText: item.attrText ?? extractSourceAttrText(rev.source, baseOff, item.leading),
            })
          }
          return
        }
        for (let slot = 0; slot < item.rowCount; slot++) {
          if (item.parentDelta(slot) !== 0) continue
          const kind = kinds[item.kindId(slot)]
          if (kind === 'spacing' || kind === 'empty_line') continue
          const s = baseOff + item.startDelta(slot)
          const w = item.width(slot)
          const l = item.leading(slot)
          const t = item.trailing(slot)
          out.push({
            index: out.length,
            occurrenceId: item.occurrenceId(slot),
            kind,
            start: s,
            end: s + w,
            innerStart: s + l,
            innerEnd: s + w - t,
            attrText: item.attrText(slot) ?? extractSourceAttrText(rev.source, s, l),
          })
        }
      }
      visit(rev.syntax.root.body, rev.syntax.root.leading)
      return out
    }

    // Legacy Aporhelion fallback (kept inside session so consumers stay backend-agnostic)
    const root = this.model.redRoot
    if (!root) return []
    const out: NeutralBlockInfo[] = []
    for (let i = 0; i < root.childCount; i++) {
      const child = root.childAt(i)
      if (!child || child.kind === 'spacing' || child.kind === 'empty_line') continue
      out.push({
        index: out.length,
        occurrenceId: (i + 1) as OccurrenceId,
        kind: child.kind,
        start: child.range.start,
        end: child.range.end,
        innerStart: child.range.start + child.green.leadingWidth,
        innerEnd: child.range.end - child.green.trailingWidth,
        attrText: undefined,
      })
    }
    return out
  }

  queryNodesByKinds(targetKinds: ReadonlySet<string>): readonly NeutralNodeMatch[] {
    const vnext = this.model.vnextBackend
    if (vnext) {
      const rev = vnext.store.current
      const out: NeutralNodeMatch[] = []
      walkPreorder(rev.syntax, (cursor) => {
        if (targetKinds.has(cursor.kindName)) {
          out.push({
            occurrenceId: cursor.occurrenceId,
            kind: cursor.kindName,
            start: cursor.utf16Start,
            end: cursor.utf16End,
          })
        }
      })
      return out
    }
    const root = this.model.redRoot
    if (!root) return []
    const out: NeutralNodeMatch[] = []
    let seq = 1
    root.walk((node) => {
      if (targetKinds.has(node.kind)) {
        out.push({
          occurrenceId: seq++ as OccurrenceId,
          kind: node.kind,
          start: node.range.start,
          end: node.range.end,
        })
      }
    })
    return out
  }

  // ── Surgical Operations (Code / Inline / Canvas / Folio) ──

  insertText(offset: Utf16Offset, text: string, mode: EditingMode = 'code', origin = 'local'): void {
    this.model.applyChange({ start: offset, end: offset, text }, origin)
    this.notify(mode)
  }

  deleteRange(start: Utf16Offset, end: Utf16Offset, mode: EditingMode = 'code', origin = 'local'): void {
    if (end <= start) return
    this.model.applyChange({ start, end, text: '' }, origin)
    this.notify(mode)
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
    const inner = this.model.source.slice(start, end)
    this.model.applyChange({ start, end, text: `${open}${inner}${close}` }, origin)
    this.notify(mode)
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
    const src = this.model.source
    const before = src.slice(Math.max(0, start - open.length), start)
    const after = src.slice(end, end + close.length)
    if (before.toLowerCase() === open && after.toLowerCase() === close) {
      // Unwrap existing format atomically
      const inner = src.slice(start, end)
      this.model.applyChange({ start: start - open.length, end: end + close.length, text: inner }, origin)
    } else {
      this.wrapSelection(start, end, tagName, undefined, mode, origin)
      return
    }
    this.notify(mode)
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
    const vnext = this.model.vnextBackend
    if (!vnext) return false
    const rev = vnext.store.current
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
    this.model.applyChange(
      { start: c.utf16Start, end: c.utf16Start + c.leading, text: replacement },
      origin,
    )
    this.notify(mode)
    return true
  }

  /** Delete a node by OccurrenceId in UTF-16 source coordinates. */
  deleteNode(occurrenceId: OccurrenceId, mode: EditingMode = 'canvas', origin = 'local'): boolean {
    const vnext = this.model.vnextBackend
    if (!vnext) return false
    const found = findByOccurrenceId(vnext.store.current.syntax, occurrenceId)
    if (!found.cursor) return false
    this.model.applyChange({ start: found.cursor.utf16Start, end: found.cursor.utf16End, text: '' }, origin)
    this.notify(mode)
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
    const src = this.model.source
    const slices = blocks.map((b) => src.slice(b.start, b.end))
    const [moved] = slices.splice(fromIndex, 1)
    slices.splice(toIndex, 0, moved)
    const reordered = slices.join('\n\n')
    const spanStart = blocks[0].start
    const spanEnd = blocks[blocks.length - 1].end
    this.model.applyChange({ start: spanStart, end: spanEnd, text: reordered }, origin)
    this.notify(mode)
    return true
  }

  // ── Text Studio & Restyle (Cursor-native palette extraction & atomic remap) ──

  extractPalette(): readonly PaletteEntry[] {
    const counts = new Map<string, number>()
    const vnext = this.model.vnextBackend
    if (vnext) {
      const views = this.viewsCache.extractAllViewsFused(vnext.store.current)
      for (const c of views.colors) {
        const hex = c.color.toLowerCase()
        counts.set(hex, (counts.get(hex) ?? 0) + 1)
      }
    } else {
      const re = /\[color=(#[0-9a-fA-F]{6})\]/g
      let m: RegExpExecArray | null
      while ((m = re.exec(this.model.source)) !== null) {
        const hex = m[1].toLowerCase()
        counts.set(hex, (counts.get(hex) ?? 0) + 1)
      }
    }
    return [...counts.entries()]
      .map(([color, count]) => ({ color, count }))
      .sort((a, b) => b.count - a.count || a.color.localeCompare(b.color))
  }

  /**
   * Restyle atomic palette remap: replaces all `[color=#old]` attributes matching `colorMap`
   * in ONE atomic multi-edit transaction (`applyChanges`).
   */
  remapPalette(colorMap: Readonly<Record<string, string>>, mode: EditingMode = 'code', origin = 'local'): number {
    const normalizedMap = new Map<string, string>()
    for (const [k, v] of Object.entries(colorMap)) {
      normalizedMap.set(k.toLowerCase(), v)
    }
    const edits: { start: number; end: number; text: string }[] = []
    const src = this.model.source
    const vnext = this.model.vnextBackend

    if (vnext) {
      const views = this.viewsCache.extractAllViewsFused(vnext.store.current)
      for (const c of views.colors) {
        const target = normalizedMap.get(c.color.toLowerCase())
        if (!target) continue
        const openSlice = src.slice(c.start, Math.min(c.end, c.start + 32))
        const eqIdx = openSlice.indexOf('=')
        const closeIdx = openSlice.indexOf(']')
        if (eqIdx > 0 && closeIdx > eqIdx) {
          edits.push({ start: c.start + eqIdx + 1, end: c.start + closeIdx, text: target })
        }
      }
    } else {
      const re = /\[color=(#[0-9a-fA-F]{6})\]/g
      let m: RegExpExecArray | null
      while ((m = re.exec(src)) !== null) {
        const target = normalizedMap.get(m[1].toLowerCase())
        if (!target) continue
        edits.push({ start: m.index + 7, end: m.index + 7 + m[1].length, text: target })
      }
    }

    if (edits.length === 0) return 0
    const applied = this.model.applyChanges(edits, this.model.version, origin)
    if (!applied) return 0
    this.notify(mode)
    return edits.length
  }

  // ── Folio & Inline Caret / Selection Mapping ──

  resolveCaretContext(utf16Offset: Utf16Offset): CaretContext {
    const clamped = Math.max(0, Math.min(utf16Offset, this.model.sourceLength))
    const pos = this.model.positionAt(clamped)
    const blocks = this.listTopLevelBlocks()
    let enclosingBlockIndex = -1
    let enclosingBlockOccId: OccurrenceId | null = null
    for (const b of blocks) {
      if (clamped >= b.start && clamped <= b.end) {
        enclosingBlockIndex = b.index
        enclosingBlockOccId = b.occurrenceId
        break
      }
    }

    const vnext = this.model.vnextBackend
    if (vnext) {
      const rev = vnext.store.current
      const cursor = findAtOffset(rev.syntax, clamped)
      return {
        offset: clamped,
        line: pos.line,
        character: pos.character,
        nodeKind: cursor?.kindName ?? null,
        occurrenceId: cursor?.occurrenceId ?? null,
        enclosingBlockIndex,
        enclosingBlockOccId,
        attrText: cursor?.attrText(rev.source),
      }
    }
    const node = this.model.redRoot?.findNodeAtOffset(clamped) ?? null
    return {
      offset: clamped,
      line: pos.line,
      character: pos.character,
      nodeKind: node?.kind ?? null,
      occurrenceId: null,
      enclosingBlockIndex,
      enclosingBlockOccId,
      attrText: undefined,
    }
  }

  undo(mode: EditingMode = 'code'): boolean {
    const ok = this.model.undo()
    if (ok) this.notify(mode)
    return ok
  }

  redo(mode: EditingMode = 'code'): boolean {
    const ok = this.model.redo()
    if (ok) this.notify(mode)
    return ok
  }
}
