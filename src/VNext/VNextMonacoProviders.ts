import type { VNextSyntaxBackend } from './VNextSyntaxBackend'
import type { BackendDiagnostic } from './backendContract'
import type { SurgicalEdit } from '../Utils/textDiff'
import type { DiagnosticFix, FixOperation } from '../Types/diagnostics'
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

/** Clear shared Monaco query-view caches (colors / outline) under memory pressure. */
export function clearSharedMonacoViews(): void {
  sharedMonacoViews.clear()
}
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

export function provideNeutralDocumentColors(backend: VNextSyntaxBackend): readonly NeutralColorSwatch[] {
  const colors: NeutralColorSwatch[] = []
  sharedMonacoViews.forEachColor(backend.store.current, (color, start, end) => colors.push({ start, end, color }))
  return colors
}

export function provideNeutralDocumentSymbols(backend: VNextSyntaxBackend): readonly NeutralDocumentSymbol[] {
  return sharedMonacoViews.extractOutlinePruned(backend.store.current).outline.map((entry) => ({
    name: entry.label || entry.kind,
    kind: entry.kind,
    start: entry.start,
    end: entry.end,
  }))
}

export function provideNeutralCodeActions(
  backend: VNextSyntaxBackend,
  diagnostics: readonly BackendDiagnostic[] = backend.diagnostics(),
): readonly NeutralCodeAction[] {
  const rev = backend.store.current
  const actions: NeutralCodeAction[] = []
  for (const d of diagnostics) {
    const provider = sharedVNextFixRegistry.get(d.code)
    if (provider) {
      try {
        const utf16Edits = provider.computeEdits(d, rev)
        if (utf16Edits.length > 0) {
          actions.push({
            title: typeof provider.title === 'function' ? provider.title(d, rev) : provider.title,
            code: d.code,
            isAutomatic: typeof provider.isAutomatic === 'function'
              ? provider.isAutomatic(d, rev)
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
  backend: VNextSyntaxBackend,
  utf16Offset: number,
): NeutralHoverInfo | null {
  const view = backend.findAtOffset(utf16Offset)
  if (!view) return null
  const { kind, start, end, attrText } = view
  return { kind, start, end, attrText }
}
