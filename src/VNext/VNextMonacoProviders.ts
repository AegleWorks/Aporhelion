/**
 * Quasar vNext — Phase 6B.2: Neutral Monaco Providers Bridge
 *
 * Provides Monaco-shaped color swatches, document symbols (outline), hover info,
 * and quick-fix code actions over `BBCodeDocumentModel` without scattering
 * `engineBackend` conditionals or coupling to `RedNode`/`GreenNode`/`FlatSyntaxArena`.
 */

import type { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import type { SurgicalEdit } from '../Reconciler/SurgicalReconciler'
import type { Diagnostic, DiagnosticFix, FixOperation } from '../Types/diagnostics'
import type { OccurrenceId } from './contracts'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import type { VNextDiagnostic } from './VNextDiagnostics'
import { createDefaultVNextCodeFixRegistry } from './VNextFixes'
import { VNextQueryViewsCache } from './VNextQueryViews'

export interface NeutralColorSwatch {
  readonly start: number
  readonly end: number
  readonly color: string
}

export interface NeutralDocumentSymbol {
  readonly name: string
  readonly kind: string
  readonly start: number
  readonly end: number
}

export interface NeutralCodeAction {
  readonly title: string
  readonly code: string
  readonly isAutomatic: boolean
  readonly edits: readonly SurgicalEdit[]
}

export interface NeutralHoverInfo {
  readonly kind: string
  readonly start: number
  readonly end: number
  readonly attrText?: string
}

const sharedMonacoViews = new VNextQueryViewsCache()
const sharedVNextFixRegistry = createDefaultVNextCodeFixRegistry()
const HEX_COLOR_TAG_RE = /\[color=(#[0-9a-fA-F]{6})\]/g

function embeddedFixToSurgicalEdits(fix: DiagnosticFix): SurgicalEdit[] {
  const edits: SurgicalEdit[] = []
  for (const op of fix.operations as readonly FixOperation[]) {
    switch (op.kind) {
      case 'replace_text':
        edits.push({ start: op.range.start, end: op.range.end, text: op.newText })
        break
      case 'insert_text':
        edits.push({ start: op.position, end: op.position, text: op.text })
        break
      case 'delete_range':
        edits.push({ start: op.range.start, end: op.range.end, text: '' })
        break
      case 'wrap_in_tag':
        edits.push({ start: op.range.start, end: op.range.start, text: `[${op.tagName}]` })
        edits.push({ start: op.range.end, end: op.range.end, text: `[/${op.tagName}]` })
        break
    }
  }
  return edits
}

export function provideNeutralDocumentColors(model: BBCodeDocumentModel): readonly NeutralColorSwatch[] {
  if (model.vnextBackend) {
    const views = sharedMonacoViews.extractAllViewsFused(model.vnextBackend.store.current)
    return views.colors.map((c) => ({
      start: c.start,
      end: c.end,
      color: c.color,
    }))
  }
  const out: NeutralColorSwatch[] = []
  const src = model.source
  HEX_COLOR_TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HEX_COLOR_TAG_RE.exec(src)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length, color: m[1] })
  }
  return out
}

export function provideNeutralDocumentSymbols(model: BBCodeDocumentModel): readonly NeutralDocumentSymbol[] {
  if (model.vnextBackend) {
    const views = sharedMonacoViews.extractAllViewsFused(model.vnextBackend.store.current)
    return views.outline.map((entry) => ({
      name: entry.label || entry.kind,
      kind: entry.kind,
      start: entry.start,
      end: entry.end,
    }))
  }
  const out: NeutralDocumentSymbol[] = []
  const root = model.redRoot
  if (!root) return out
  root.walk((node) => {
    if (node.kind === 'heading' || node.kind === 'box' || node.kind === 'spoilerbox') {
      out.push({
        name: node.kind,
        kind: node.kind,
        start: node.range.start,
        end: node.range.end,
      })
    }
  })
  return out
}

export function provideNeutralCodeActions(
  model: BBCodeDocumentModel,
  diagnostics?: readonly Diagnostic[],
): readonly NeutralCodeAction[] {
  const items = diagnostics ?? model.analyze().diagnostics.items
  if (items.length === 0) return []
  let rev: VNextDocumentRevision | undefined = model.vnextBackend?.store.current
  const actions: NeutralCodeAction[] = []
  for (const d of items) {
    if (!d.range) continue
    const provider = sharedVNextFixRegistry.get(d.code)
    if (provider) {
      rev ??= createDocumentRevision(model.source)
      const vnextDiag: VNextDiagnostic = {
        code: d.code,
        tier: 'local',
        severity: d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info',
        message: d.message,
        occurrenceId: 0 as OccurrenceId,
        start: d.range.start,
        end: d.range.end,
        data: d.data,
      }
      try {
        const utf16Edits = provider.computeEdits(vnextDiag, rev)
        if (utf16Edits.length > 0) {
          actions.push({
            title: typeof provider.title === 'function' ? provider.title(vnextDiag, rev) : provider.title,
            code: d.code,
            isAutomatic: typeof provider.isAutomatic === 'function'
              ? provider.isAutomatic(vnextDiag, rev)
              : provider.isAutomatic,
            edits: utf16Edits.map((e) => ({ start: e.start, end: e.end, text: e.insertedText })),
          })
          continue
        }
      } catch {
        // Fall through to embedded fix if provider cannot interpret diagnostic data.
      }
    }
    const embedded = d.fixes?.[0]
    if (!embedded) continue
    const edits = embeddedFixToSurgicalEdits(embedded)
    if (edits.length === 0) continue
    actions.push({
      title: embedded.description,
      code: d.code,
      isAutomatic: embedded.isAutomatic,
      edits,
    })
  }
  return actions
}

export function provideNeutralHover(
  model: BBCodeDocumentModel,
  utf16Offset: number,
): NeutralHoverInfo | null {
  if (model.vnextBackend) {
    const view = model.vnextBackend.findAtOffset(utf16Offset)
    if (!view) return null
    return {
      kind: view.kind,
      start: view.start,
      end: view.end,
      attrText: view.attrText,
    }
  }
  const node = model.redRoot?.findNodeAtOffset(utf16Offset) ?? null
  if (!node) return null
  return {
    kind: node.kind,
    start: node.range.start,
    end: node.range.end,
  }
}
