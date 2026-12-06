/**
 * Quasar vNext — Cursor-Native Restyle Analyzer (Phase 6D.1A)
 *
 * Walks `VNextSyntaxSnapshot` + `VNextSourceSnapshot` via `walkPreorder`
 * (zero `GreenNode`, zero `RedNode`, zero `CompatRedView`) and emits the exact
 * canonical `SemanticContribution` objects consumed by `PaletteRemapDecision`,
 * guaranteeing 100% observable `RemapAction` parity (`recolor`, `resymbol`,
 * `regradient`, `reseparator`).
 */

import { ContributionKind, type Contribution } from '../Analysis/Contracts/Contribution'
import type { ColorUsageModel } from '../Analysis/Passes/Analysis/ColorUsageAnalyzer'
import { canonicalStopHex, type GradientTagModel, type GradientTagStop } from '../Analysis/Passes/Analysis/GradientTagAnalyzer'
import { scanSymbolText } from '../Analysis/Passes/Analysis/SymbolAnalyzer'
import type { BoxAccentModel } from '../Analysis/Passes/Analysis/RestyleAnalyzer'
import { PaletteRemapDecision, type Palette, type PaletteRemapOptions, type RemapAction } from '../Analysis/Passes/Decision/PaletteRemapDecision'
import type { PipelineContext } from '../Analysis/Contracts/PipelineContext'
import type { VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'

const OPAQUE_KINDS = new Set(['code', 'image'])
const BOX_KINDS = new Set(['box', 'boxw', 'spoilerbox'])
const BOX_ACCENT_RE = /:(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})$/
const HEX_COLOR_RE = /^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})$/
const STOP_RE = /#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})\b/g

const RESTYLE_CTX: PipelineContext = {
  mode: 'interactive',
  target: 'miliastry',
  featureFlags: {},
  metadata: {},
}

function collectContributions(rev: VNextDocumentRevision, baseOffset: number, sink: Contribution[]): void {
  let opaqueUntil = -1

  walkPreorder(rev.syntax, (cursor) => {
    const start = baseOffset + cursor.utf16Start
    const end = baseOffset + cursor.utf16End
    if (start < opaqueUntil) return

    const kind = cursor.kindName
    if (OPAQUE_KINDS.has(kind)) {
      opaqueUntil = end
      return
    }

    const leading = cursor.leading

    if (kind === 'color' && leading > 0) {
      const rawAttr = cursor.attrText ?? extractSourceAttrText(rev.source, cursor.utf16Start, leading)
      const val = rawAttr ? (rawAttr.startsWith('=') ? rawAttr.slice(1).trim() : rawAttr.trim()) : ''
      if (HEX_COLOR_RE.test(val)) {
        const hex = canonicalStopHex(val)
        const model: ColorUsageModel = { hex, openStart: start, openEnd: start + leading }
        sink.push({
          kind: ContributionKind.Semantic,
          label: 'Color',
          confidence: 1,
          range: { start, end: start + leading },
          metadata: { model },
          description: `Color ${hex}`,
        })
      }
      return
    }

    if (kind === 'gradient' && leading > 0) {
      const opener = rev.source.slice(cursor.utf16Start, cursor.utf16Start + leading)
      const eq = opener.indexOf('=')
      if (eq !== -1 && eq < opener.length - 1) {
        const attrStart = start + eq + 1
        const attrEnd = start + leading - 1
        const attr = opener.slice(eq + 1, opener.length - 1)
        const rawStops: Array<{ hex: string; raw: string; start: number; end: number }> = []
        STOP_RE.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = STOP_RE.exec(attr)) !== null) {
          rawStops.push({
            hex: canonicalStopHex(m[0]),
            raw: m[0],
            start: attrStart + m.index,
            end: attrStart + m.index + m[0].length,
          })
        }
        if (rawStops.length >= 2) {
          const stops: GradientTagStop[] = rawStops.map((s, idx) => ({
            ...s,
            position: idx / (rawStops.length - 1),
          }))
          const model: GradientTagModel = {
            attribute: attr,
            attributeStart: attrStart,
            attributeEnd: attrEnd,
            stops,
          }
          sink.push({
            kind: ContributionKind.Semantic,
            label: 'GradientTag',
            confidence: 1,
            range: { start: attrStart, end: attrEnd },
            metadata: { model },
            description: `Gradient tag (${stops.length} stops)`,
          })
        }
      }
      return
    }

    if (kind === 'text') {
      const text = rev.source.slice(cursor.utf16Start, cursor.utf16End)
      if (text.length > 0) scanSymbolText(text, start, sink)
      return
    }

    if (BOX_KINDS.has(kind) && leading > 0) {
      const opener = rev.source.slice(cursor.utf16Start, cursor.utf16Start + leading)
      const eq = opener.indexOf('=')
      if (eq !== -1 && eq < opener.length - 1) {
        const titleStart = start + eq + 1
        const titleRaw = opener.slice(eq + 1, opener.length - 1)
        if (titleRaw.length > 0) {
          const accent = BOX_ACCENT_RE.exec(titleRaw)
          if (accent !== null) {
            const accentStart = titleStart + accent.index + 1
            const accentEnd = accentStart + accent[1].length
            const model: BoxAccentModel = { hex: canonicalStopHex(accent[1]), start: accentStart, end: accentEnd }
            sink.push({
              kind: ContributionKind.Semantic,
              label: 'BoxAccent',
              confidence: 1,
              range: { start: accentStart, end: accentEnd },
              metadata: { model },
              description: `Box accent ${model.hex}`,
            })
          }
          if (titleRaw.indexOf('[') === -1) {
            scanSymbolText(titleRaw, titleStart, sink)
          } else {
            const titleStore = VNextDocumentStore.open(titleRaw, rev.dialectConfig)
            try {
              collectContributions(titleStore.current, titleStart, sink)
            } finally {
              titleStore.dispose()
            }
          }
        }
      }
    }
  })
}

/**
 * Plan canonical `RemapAction[]` directly from a `VNextDocumentRevision`
 * (zero `GreenNode`/`RedNode`/`CompatRedView`), feeding Quasar's canonical
 * `PaletteRemapDecision` pass for 100% observable `RemapAction` parity.
 */
export function buildVNextRemapPlan(
  rev: VNextDocumentRevision,
  palette: Palette,
  options: PaletteRemapOptions = {},
): readonly RemapAction[] {
  if (rev.source.utf16Length === 0) return []
  const started = performance.now()
  const contributions: Contribution[] = []
  collectContributions(rev, 0, contributions)
  const report = {
    contributions: Object.freeze(contributions),
    passCount: 1,
    elapsedMs: performance.now() - started,
  }
  const decision = new PaletteRemapDecision(palette, options)
  return decision.run(report, RESTYLE_CTX).actions as readonly RemapAction[]
}
