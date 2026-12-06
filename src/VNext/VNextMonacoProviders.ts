/**
 * Quasar vNext — Phase 6B.2: Neutral Monaco Providers Bridge
 *
 * Provides Monaco-shaped color swatches, document symbols (outline), hover info,
 * and quick-fix code actions over `BBCodeDocumentModel` without scattering
 * `engineBackend` conditionals or coupling to `RedNode`/`GreenNode`/`FlatSyntaxArena`.
 */

import type { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { fixForDiagnostic } from '../Fixes/fixForDiagnostic'
import { fixToSurgicalEdits } from '../Edits/fixEdits'
import type { SurgicalEdit } from '../Reconciler/SurgicalReconciler'
import type { Diagnostic } from '../Types/diagnostics'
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
const HEX_COLOR_TAG_RE = /\[color=(#[0-9a-fA-F]{6})\]/g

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
  const actions: NeutralCodeAction[] = []
  for (const d of items) {
    const fix = fixForDiagnostic(d)
    if (!fix) continue
    const edits = fixToSurgicalEdits(fix)
    if (edits.length === 0) continue
    actions.push({
      title: fix.description,
      code: d.code,
      isAutomatic: fix.isAutomatic,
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
