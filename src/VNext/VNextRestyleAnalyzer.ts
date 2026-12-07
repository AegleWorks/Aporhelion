/**
 * Quasar vNext — Cursor-Native Restyle Analyzer (Phase 6D.1A)
 *
 * Walks `VNextSyntaxSnapshot` + `VNextSourceSnapshot` via `walkPreorder`
 * (zero `GreenNode`, zero `RedNode`, zero `CompatRedView`, zero legacy `Analysis/`)
 * and emits canonical `RemapAction[]` (`recolor`, `resymbol`, `regradient`, `reseparator`).
 */

import type { VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText, walkPreorder } from './SyntaxCursor'
import { VNextDocumentStore } from './VNextDocumentStore'
import {
  canonicalVNextStopHex,
  planVNextPaletteRemap,
  scanVNextSymbolText,
  type VNextGradientTagStop,
  type VNextPalette,
  type VNextPaletteRemapOptions,
  type VNextRemapAction,
  type VNextRestyleFindings,
} from './VNextRestyleCore'

const OPAQUE_KINDS = new Set(['code', 'image'])
const BOX_KINDS = new Set(['box', 'boxw', 'spoilerbox'])
const BOX_ACCENT_RE = /:(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})$/
const HEX_COLOR_RE = /^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})$/
const STOP_RE = /#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})\b/g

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
      const eq = opener.indexOf('=')
      if (eq !== -1 && eq < opener.length - 1) {
        const attrStart = start + eq + 1
        const attrEnd = start + leading - 1
        const attr = opener.slice(eq + 1, opener.length - 1)
        const rawStops: Array<{ hex: string; start: number; end: number }> = []
        STOP_RE.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = STOP_RE.exec(attr)) !== null) {
          rawStops.push({
            hex: canonicalVNextStopHex(m[0]),
            start: attrStart + m.index,
            end: attrStart + m.index + m[0].length,
          })
        }
        if (rawStops.length >= 2) {
          const stops: VNextGradientTagStop[] = rawStops.map((s, idx) => ({
            ...s,
            position: idx / (rawStops.length - 1),
          }))
          sink.gradientTags.push({
            attribute: attr,
            attributeStart: attrStart,
            attributeEnd: attrEnd,
            stops,
            confidence: 1,
          })
        }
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
            const titleStore = VNextDocumentStore.open(titleRaw, rev.dialectConfig)
            try {
              collectFindings(titleStore.current, titleStart, sink)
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
