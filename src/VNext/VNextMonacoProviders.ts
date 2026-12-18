import type { VNextSyntaxBackend } from './VNextSyntaxBackend'
import type { BackendDiagnostic } from './backendContract'
import type { SurgicalEdit } from '../Utils/textDiff'
import type { DiagnosticFix, FixOperation } from '../Types/diagnostics'
import { createDefaultVNextCodeFixRegistry } from './VNextFixes'
import type { VNextSyntaxSnapshot } from './SyntaxSnapshot'
import { VNEXT_FLAG_HAS_COLOR } from './VNextParser'
import { hasParsedTokens } from './DocumentRevision'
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
let colorsBySnap = new WeakMap<VNextSyntaxSnapshot, readonly NeutralColorSwatch[]>()
let symbolsBySnap = new WeakMap<VNextSyntaxSnapshot, readonly NeutralDocumentSymbol[]>()
const EMPTY_SWATCHES: readonly NeutralColorSwatch[] = Object.freeze([])
const EMPTY_SYMBOLS: readonly NeutralDocumentSymbol[] = Object.freeze([])

/** Clear shared Monaco query-view caches (colors / outline) under memory pressure. */
export function clearSharedMonacoViews(): void {
  sharedMonacoViews.clear()
  colorsBySnap = new WeakMap()
  symbolsBySnap = new WeakMap()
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
  const rev = backend.store.current
  if (hasParsedTokens(rev) && (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_COLOR) === 0) return EMPTY_SWATCHES
  const cached = colorsBySnap.get(rev.syntax)
  if (cached !== undefined) return cached
  const colors: NeutralColorSwatch[] = []
  sharedMonacoViews.forEachColor(rev, (color, start, end) => colors.push({ start, end, color }))
  colorsBySnap.set(rev.syntax, colors)
  return colors
}

export function provideNeutralDocumentSymbols(backend: VNextSyntaxBackend): readonly NeutralDocumentSymbol[] {
  const rev = backend.store.current
  if (hasParsedTokens(rev) && rev.syntax.root.landmarkCount === 0) return EMPTY_SYMBOLS
  const cached = symbolsBySnap.get(rev.syntax)
  if (cached !== undefined) return cached
  const outline = sharedMonacoViews.extractOutlinePruned(rev).outline
  const symbols: NeutralDocumentSymbol[] = new Array(outline.length)
  for (let i = 0; i < outline.length; i++) {
    const entry = outline[i]
    symbols[i] = {
      name: entry.label || entry.kind,
      kind: entry.kind,
      start: entry.start,
      end: entry.end,
    }
  }
  symbolsBySnap.set(rev.syntax, symbols)
  return symbols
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
