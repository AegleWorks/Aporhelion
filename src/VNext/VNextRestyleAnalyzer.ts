/**
 * Quasar vNext — Cursor-Native Restyle Analyzer (Phase 6D.1A)
 *
 * Walks `VNextSyntaxSnapshot` + `VNextSourceSnapshot` via `walkPreorder`
 * (zero `GreenNode`, zero `RedNode`, zero `CompatRedView`, zero legacy `Analysis/`)
 * and emits canonical `RemapAction[]` (`recolor`, `resymbol`, `regradient`, `reseparator`).
 */

import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, walkPreorder } from './SyntaxCursor'
import { GRADIENT_HEAD, locateGradientStops } from '../Utils/gradientAttribute'
import {
  canonicalVNextStopHex,
  planVNextPaletteRemap,
  scanVNextSymbolText,
  type VNextPalette,
  type VNextPaletteRemapOptions,
  type VNextRemapAction,
  type VNextRestyleFindings,
} from './VNextRestyleCore'

const OPAQUE_KINDS = new Set(['code', 'image'])
const BOX_KINDS = new Set(['box', 'boxw', 'spoilerbox'])
const BOX_ACCENT_RE = /:(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})$/
const HEX_COLOR_RE = /^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})$/

function collectFindings(rev: VNextDocumentRevision, baseOffset: number, sink: VNextRestyleFindings): void {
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
        sink.colors.push({
          hex: canonicalVNextStopHex(val),
          openStart: start,
          openEnd: start + leading,
          confidence: 1,
        })
      }
      return
    }

    if (kind === 'gradient' && leading > 0) {
      const opener = rev.source.slice(cursor.utf16Start, cursor.utf16Start + leading)
      const head = GRADIENT_HEAD.exec(opener)
      if (!head || !opener.endsWith(']')) return
      const attribute = opener.slice(head[0].length, -1)
      const attributeStart = start + head[0].length
      const stops = locateGradientStops(attribute).map((stop) => ({
        ...stop,
        start: attributeStart + stop.start,
        end: attributeStart + stop.end,
      }))
      if (stops.length > 0) {
        sink.gradientTags.push({
          attribute,
          attributeStart,
          attributeEnd: attributeStart + attribute.length,
          stops,
          confidence: 1,
        })
      }
      return
    }

    if (kind === 'text') {
      const text = rev.source.slice(cursor.utf16Start, cursor.utf16End)
      if (text.length > 0) scanVNextSymbolText(text, start, sink.symbols, sink.separators)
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
            sink.boxAccents.push({
              hex: canonicalVNextStopHex(accent[1]),
              start: accentStart,
              end: accentEnd,
              confidence: 1,
            })
          }
          if (titleRaw.indexOf('[') === -1) {
            scanVNextSymbolText(titleRaw, titleStart, sink.symbols, sink.separators)
          } else {
            collectFindings(createDocumentRevision(titleRaw, rev.dialectConfig), titleStart, sink)
          }
        }
      }
    }
  })
}

/**
 * Plan canonical `RemapAction[]` directly from a `VNextDocumentRevision`
 * (zero `GreenNode`/`RedNode`/`CompatRedView`, zero legacy `Analysis/`).
 */
export function buildVNextRemapPlan(
  rev: VNextDocumentRevision,
  palette: VNextPalette,
  options: VNextPaletteRemapOptions = {},
): readonly VNextRemapAction[] {
  if (rev.source.utf16Length === 0) return []
  const findings: VNextRestyleFindings = {
    colors: [],
    gradientTags: [],
    boxAccents: [],
    symbols: [],
    separators: [],
  }
  collectFindings(rev, 0, findings)
  return planVNextPaletteRemap(findings, palette, options)
}
