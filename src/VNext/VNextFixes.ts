/**
 * Quasar vNext — Cursor-Native Code Fixes, Batch Fixer, Refactorings & Lightbulb Host
 *
 * Replaces legacy `Fixes/` (`CodeFixRegistry`, `validatorFixes`, `BatchFixer`,
 * `RefactoringRegistry`, `refactorings/*`, `LightbulbHost`) directly over
 * `VNextDocumentRevision`, `VNextDiagnostic`, and `VNextEditPlan`.
 *
 * Zero `RedNode` / `SemanticAnalyzer` dependency:
 *  - Every code fix provider takes `(diagnostic, rev)` and emits `Utf16Edit[]`.
 *  - `VNextBatchFixer` (`applyAllVNextFixes`) arbitrates all automatic fixes
 *    deterministically via `resolveVNextEditPlan` and commits atomically.
 *  - `VNextLightbulbHost` returns LSP-ranked quick fixes, context refactorings,
 *    and `source.fixAll` candidates with lazy `preview` and automatic stale-revision
 *    edit rebasing.
 */

import type { CodeActionKind, Diagnostic, DiagnosticFix, FixOperation } from '../Types/diagnostics'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { maxFontSizeFor } from '../Utils/FontSizeLimits'
import type { OccurrenceId, Utf16Edit, Utf16Offset, Utf16Span } from './contracts'
import {
  findVNextAncestorChain,
  findVNextNodeView,
  mergeAdjacentNodesPlan,
  unwrapNodePlan,
  type VNextNodeView,
} from './VNextCommands'
import type { VNextDiagnostic } from './VNextDiagnostics'
import {
  applyEditPlanToRevision,
  applyUtf16EditsToString,
  changedUtf16Region,
  createEditPlan,
  rebaseUtf16Edits,
  rebaseUtf16Offset,
  resolveVNextEditPlan,
  utf16EditsConflict,
  type VNextEditPlan,
  type VNextPlannedEdit,
} from './VNextEditPlan'
import {
  VNEXT_FLAG_HAS_BOLD,
  VNEXT_FLAG_HAS_COLOR,
} from './VNextParser'

// ─── Code Fix Registry ───────────────────────────────────────────────────────

export interface VNextCodeFixProvider {
  readonly code: string
  readonly title: string | ((diagnostic: VNextDiagnostic, rev: VNextDocumentRevision) => string)
  readonly kind: CodeActionKind
  readonly isAutomatic: boolean | ((diagnostic: VNextDiagnostic, rev: VNextDocumentRevision) => boolean)
  readonly priority?: number
  readonly fixAllGroup?: string
  readonly fixAllTitle?: string
  readonly mergeInsertions?: 'innermost-first'
  computeEdits(diagnostic: VNextDiagnostic, rev: VNextDocumentRevision): readonly Utf16Edit[]
}

export class VNextCodeFixRegistry {
  private readonly providers = new Map<string, VNextCodeFixProvider>()

  register(provider: VNextCodeFixProvider): void {
    this.providers.set(provider.code, provider)
  }

  unregister(code: string): boolean {
    return this.providers.delete(code)
  }

  get(code: string): VNextCodeFixProvider | undefined {
    return this.providers.get(code)
  }

  list(): readonly VNextCodeFixProvider[] {
    return [...this.providers.values()]
  }
}

function resolveTitle(p: VNextCodeFixProvider, d: VNextDiagnostic, rev: VNextDocumentRevision): string {
  return typeof p.title === 'function' ? p.title(d, rev) : p.title
}

function resolveAutomatic(p: VNextCodeFixProvider, d: VNextDiagnostic, rev: VNextDocumentRevision): boolean {
  return typeof p.isAutomatic === 'function' ? p.isAutomatic(d, rev) : p.isAutomatic
}

const FIX_INLINE_WRAPPERS = new Set([
  'bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size', 'url', 'email', 'spoiler',
])
const FIX_OSU_BLOCKS = new Set([
  'box', 'boxw', 'spoilerbox', 'quote', 'list', 'notice', 'heading',
  'center', 'left', 'right', 'code', 'imagemap', 'profile',
])
const FIX_HEX6_RE = /^#([0-9a-f]{6})$/i

function shortenHexEditForColorNode(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
): { start: number; end: number; insertedText: string; label: string } | null {
  if (node.kindName !== 'color' || node.leading < 15) return null
  const open = rev.source.slice(node.utf16Start, node.innerStart)
  const eq = open.indexOf('=')
  if (eq <= 0 || !open.endsWith(']')) return null
  const trimmed = open.slice(eq + 1, -1).trim()
  const quote =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed[0]
      : ''
  const innerHex = quote ? trimmed.slice(1, -1) : trimmed
  const m = FIX_HEX6_RE.exec(innerHex)
  if (!m) return null
  const h = m[1]
  if (
    h[0].toLowerCase() !== h[1].toLowerCase() ||
    h[2].toLowerCase() !== h[3].toLowerCase() ||
    h[4].toLowerCase() !== h[5].toLowerCase()
  ) {
    return null
  }
  const short = `#${h[0]}${h[2]}${h[4]}`
  const hexIdx = open.indexOf(innerHex, eq + 1)
  if (hexIdx <= 0) return null
  return {
    start: node.utf16Start + hexIdx,
    end: node.utf16Start + hexIdx + innerHex.length,
    insertedText: short,
    label: `Shorten ${innerHex} to ${short}`,
  }
}

function liftOsuNestingAtDiagnostic(d: VNextDiagnostic, rev: VNextDocumentRevision): readonly Utf16Edit[] {
  const ancestors = findVNextAncestorChain(rev.syntax, d.start)
  for (let i = 1; i < ancestors.length; i++) {
    const node = ancestors[i]
    if (
      !FIX_INLINE_WRAPPERS.has(node.kindName) ||
      node.leading <= 0 ||
      node.trailing <= 0 ||
      node.utf16Start > d.start ||
      node.utf16End < d.end
    ) {
      continue
    }
    const kids = node.children()
    const blockKids = kids.filter((k) => FIX_OSU_BLOCKS.has(k.kindName))
    if (blockKids.length === 0) continue

    const openTag = rev.source.slice(node.utf16Start, node.innerStart)
    const closeTag = rev.source.slice(node.innerEnd, node.utf16End)
    const segments: string[] = []
    let cursor = node.innerStart
    for (const blk of blockKids) {
      if (blk.utf16Start > cursor) {
        const before = rev.source.slice(cursor, blk.utf16Start)
        segments.push(before.trim().length > 0 ? openTag + before + closeTag : before)
      }
      segments.push(rev.source.slice(blk.utf16Start, blk.utf16End))
      cursor = blk.utf16End
    }
    if (cursor < node.innerEnd) {
      const tail = rev.source.slice(cursor, node.innerEnd)
      segments.push(tail.trim().length > 0 ? openTag + tail + closeTag : tail)
    }
    return [{ start: node.utf16Start, end: node.utf16End, insertedText: segments.join('') }]
  }
  return liftOutOfHeading(d, rev, ancestors)
}

/** A block that is all a heading has goes around it, so its text is still the heading. */
function liftOutOfHeading(d: VNextDiagnostic, rev: VNextDocumentRevision, ancestors: readonly VNextNodeView[]): readonly Utf16Edit[] {
  const block = ancestors.find((node) => node.occurrenceId === d.occurrenceId)
  const heading = ancestors.find((node) => node.kindName === 'heading' && node.leading > 0 && node.trailing > 0)
  if (!block || !heading || block.trailing <= 0) return []
  if (block.utf16Start !== heading.innerStart || block.utf16End !== heading.innerEnd) return []
  const slice = (start: number, end: number) => rev.source.slice(start, end)
  if (slice(block.innerStart, block.innerEnd).includes('\n')) return []
  return [
    { start: heading.utf16Start, end: block.innerStart, insertedText: slice(block.utf16Start, block.innerStart) + slice(heading.utf16Start, heading.innerStart) },
    { start: block.innerEnd, end: heading.utf16End, insertedText: slice(heading.innerEnd, heading.utf16End) + slice(block.innerEnd, block.utf16End) },
  ]
}

function builtInCodeFixProviders(): VNextCodeFixProvider[] {
  return [
    {
      code: 'empty-tag',
      title: (d) => `Remove empty [${d.nodeKind ?? 'tag'}] tag`,
      kind: 'quickfix',
      isAutomatic: true,
      priority: 80,
      fixAllGroup: 'empty-tag',
      fixAllTitle: 'Remove all empty tags',
      computeEdits(d) {
        const data = d.data as { range?: { start: number; end: number } } | undefined
        const start = data?.range?.start ?? d.start
        const end = data?.range?.end ?? d.end
        if (end <= start) return []
        return [{ start, end, insertedText: '' }]
      },
    },
    {
      code: 'deprecated-tag',
      title: (d) => {
        const data = d.data as { spelling?: string; replacement?: string } | undefined
        return data?.spelling && data?.replacement
          ? `Replace [${data.spelling}] with [${data.replacement}]`
          : 'Replace deprecated tag'
      },
      kind: 'quickfix',
      isAutomatic: true,
      priority: 90,
      fixAllGroup: 'deprecated-tag',
      fixAllTitle: 'Replace all deprecated tags',
      computeEdits(d) {
        const data = d.data as {
          replacement?: string
          openRange?: { start: number; end: number }
          closeRange?: { start: number; end: number } | null
        } | undefined
        if (!data?.replacement || !data.openRange) return []
        const edits: Utf16Edit[] = [
          { start: data.openRange.start, end: data.openRange.end, insertedText: data.replacement },
        ]
        if (data.closeRange) {
          edits.push({ start: data.closeRange.start, end: data.closeRange.end, insertedText: data.replacement })
        }
        return edits
      },
    },
    {
      code: 'hash-before-token',
      title: "Remove '#' before design token",
      kind: 'quickfix',
      isAutomatic: true,
      priority: 95,
      fixAllGroup: 'hash-before-token',
      fixAllTitle: "Remove all '#' before design tokens",
      computeEdits(d, rev) {
        const open = rev.source.slice(d.start, d.end)
        const idx = open.indexOf('#$')
        if (idx < 0) return []
        return [{ start: d.start + idx, end: d.start + idx + 1, insertedText: '' }]
      },
    },
    {
      code: 'orphan-closing-tag',
      title: (d) => {
        const tag = (d.data as { tag?: string } | undefined)?.tag
        return tag ? `Remove orphan [/${tag}] tag` : 'Remove orphan closing tag'
      },
      kind: 'quickfix',
      isAutomatic: true,
      priority: 85,
      fixAllGroup: 'nesting',
      fixAllTitle: 'Fix all nesting issues',
      computeEdits(d) {
        const data = d.data as { range?: { start: number; end: number } } | undefined
        const start = data?.range?.start ?? d.start
        const end = data?.range?.end ?? d.end
        if (end <= start) return []
        return [{ start, end, insertedText: '' }]
      },
    },
    {
      code: 'unclosed-tag',
      title: (d) => {
        const name = (d.data as { name?: string } | undefined)?.name
        return name ? `Insert missing [/${name}]` : 'Insert missing closing tag'
      },
      kind: 'quickfix',
      isAutomatic: true,
      priority: 75,
      fixAllGroup: 'nesting',
      fixAllTitle: 'Fix all nesting issues',
      computeEdits(d) {
        const data = d.data as { name?: string; position?: number } | undefined
        if (!data?.name || typeof data.position !== 'number') return []
        return [{ start: data.position, end: data.position, insertedText: `[/${data.name}]` }]
      },
    },
    {
      code: 'crossed-tags',
      title: (d) => {
        const tag = (d.data as { tag?: string } | undefined)?.tag
        return tag ? `Fix crossed [${tag}] closing order` : 'Fix crossed tags'
      },
      kind: 'quickfix',
      isAutomatic: false,
      priority: 88,
      fixAllGroup: 'nesting',
      fixAllTitle: 'Fix all nesting issues',
      computeEdits(d) {
        const data = d.data as {
          tag?: string
          at?: number
          closerRange?: { start: number; end: number }
        } | undefined
        if (!data?.tag || typeof data.at !== 'number' || !data.closerRange) return []
        return [
          { start: data.at, end: data.at, insertedText: `[/${data.tag}]` },
          { start: data.closerRange.start, end: data.closerRange.end, insertedText: '' },
        ]
      },
    },
    {
      code: 'box-missing-equals',
      title: "Add '=Title' to [box]",
      kind: 'quickfix',
      isAutomatic: false,
      priority: 70,
      computeEdits(d, rev) {
        const open = rev.source.slice(d.start, d.end)
        if (!open.endsWith(']')) return []
        return [{ start: d.end - 1, end: d.end - 1, insertedText: '=Title' }]
      },
    },
    {
      code: 'redundant-nesting',
      title: (d) => `Unwrap redundant [${d.nodeKind ?? 'tag'}]`,
      kind: 'quickfix',
      isAutomatic: true,
      priority: 82,
      fixAllGroup: 'redundant-nesting',
      fixAllTitle: 'Unwrap all redundant nested tags',
      computeEdits(d, rev) {
        const plan = unwrapNodePlan(rev, d.occurrenceId)
        return plan ? plan.edits : []
      },
    },
    {
      code: 'unknown-tag',
      title: (d) => {
        const data = d.data as { tag?: string; suggestion?: string } | undefined
        return data?.suggestion ? `Replace [${data.tag}] with [${data.suggestion}]` : 'Replace unknown tag'
      },
      kind: 'quickfix',
      isAutomatic: false,
      priority: 70,
      computeEdits(d) {
        const data = d.data as {
          suggestion?: string
          openerName?: { start: number; end: number }
          closerName?: { start: number; end: number }
        } | undefined
        if (!data?.suggestion || !data.openerName) return []
        const edits: Utf16Edit[] = [
          { start: data.openerName.start, end: data.openerName.end, insertedText: data.suggestion },
        ]
        if (data.closerName) {
          edits.push({ start: data.closerName.start, end: data.closerName.end, insertedText: data.suggestion })
        }
        return edits
      },
    },
    {
      code: 'SIZE_EXCEEDS_DIALECT_CAP',
      title: (_d, rev) => {
        const cap = maxFontSizeFor(rev.dialectConfig.dialect) ?? 150
        return `Clamp [size] to ${cap}`
      },
      kind: 'quickfix',
      isAutomatic: true,
      priority: 84,
      fixAllGroup: 'size-cap',
      fixAllTitle: 'Clamp all oversized [size] tags',
      computeEdits(d, rev) {
        const cap = maxFontSizeFor(rev.dialectConfig.dialect)
        if (cap === null) return []
        const open = rev.source.slice(d.start, d.end)
        const eq = open.indexOf('=')
        if (eq < 0 || !open.endsWith(']')) return []
        return [{ start: d.start + eq + 1, end: d.end - 1, insertedText: String(cap) }]
      },
    },
    {
      code: 'INVALID_SIZE',
      title: 'Reset [size] to 100',
      kind: 'quickfix',
      isAutomatic: false,
      priority: 65,
      computeEdits(d, rev) {
        const open = rev.source.slice(d.start, d.end)
        const eq = open.indexOf('=')
        if (eq < 0 || !open.endsWith(']')) return []
        return [{ start: d.start + eq + 1, end: d.end - 1, insertedText: '100' }]
      },
    },
    {
      code: 'empty-link',
      title: 'Remove empty link',
      kind: 'quickfix',
      isAutomatic: false,
      priority: 65,
      computeEdits(d) {
        if (d.end <= d.start) return []
        return [{ start: d.start, end: d.end, insertedText: '' }]
      },
    },
    {
      code: 'invalid-url-protocol',
      title: "Prepend 'https://' to URL",
      kind: 'quickfix',
      isAutomatic: true,
      priority: 60,
      fixAllGroup: 'invalid-url-protocol',
      fixAllTitle: "Prepend 'https://' to all protocol-less URLs",
      computeEdits(d, rev) {
        const open = rev.source.slice(d.start, d.end)
        const eq = open.indexOf('=')
        if (eq < 0 || !open.endsWith(']')) return []
        const val = open.slice(eq + 1, -1).trim()
        if (!val || /^(?:javascript|data|vbscript|file):/i.test(val)) return []
        return [{ start: d.start + eq + 1, end: d.end - 1, insertedText: `https://${val}` }]
      },
    },
    {
      code: 'osu-composition-overflow',
      title: (d) => {
        const data = d.data as { availableWidth?: number } | undefined
        return data?.availableWidth
          ? `Fit [composition] to ${data.availableWidth}px for osu!`
          : 'Fit [composition] width to osu! container'
      },
      kind: 'quickfix',
      isAutomatic: true,
      priority: 86,
      fixAllGroup: 'osu-composition-overflow',
      fixAllTitle: 'Fit all overflowing [composition] widths to osu!',
      computeEdits(d, rev) {
        const data = d.data as { availableWidth?: number; openRange?: { start: number; end: number } } | undefined
        const targetWidth = data?.availableWidth
        if (!targetWidth || !Number.isFinite(targetWidth)) return []
        const start = data?.openRange?.start ?? d.start
        const end = data?.openRange?.end ?? d.end
        if (end <= start) return []
        const openTag = rev.source.slice(start, end)
        const widthRe = /\bwidth\s*=\s*\d+(?:\.\d+)?(?:px)?/i
        const replaced = widthRe.test(openTag)
          ? openTag.replace(widthRe, `width=${targetWidth}`)
          : openTag.replace(/\]$/, ` width=${targetWidth}]`)
        if (replaced === openTag) return []
        return [{ start, end, insertedText: replaced }]
      },
    },
    {
      code: 'osu-unsupported-nesting',
      title: 'Lift block out of inline wrapper (osu! compatible)',
      kind: 'quickfix',
      isAutomatic: false,
      priority: 85,
      computeEdits(d, rev) {
        return liftOsuNestingAtDiagnostic(d, rev)
      },
    },
    {
      code: 'osu-uppercase-tag',
      title: (d) => {
        const data = d.data as { spelling?: string; replacement?: string } | undefined
        return data?.spelling && data?.replacement
          ? `Lowercase [${data.spelling}] to [${data.replacement}]`
          : 'Lowercase BBCode tag for osu!'
      },
      kind: 'quickfix',
      isAutomatic: true,
      priority: 92,
      fixAllGroup: 'osu-uppercase-tag',
      fixAllTitle: 'Lowercase all uppercase BBCode tags',
      computeEdits(d) {
        const data = d.data as {
          replacement?: string
          openRange?: { start: number; end: number }
          closeRange?: { start: number; end: number } | null
        } | undefined
        if (!data?.replacement || !data.openRange) return []
        const edits: Utf16Edit[] = [
          { start: data.openRange.start, end: data.openRange.end, insertedText: data.replacement },
        ]
        if (data.closeRange) {
          edits.push({ start: data.closeRange.start, end: data.closeRange.end, insertedText: data.replacement })
        }
        return edits
      },
    },
    {
      code: 'osu-titled-spoilerbox',
      title: 'Write it as [box=…]',
      kind: 'quickfix',
      isAutomatic: true,
      priority: 88,
      fixAllGroup: 'osu-titled-spoilerbox',
      fixAllTitle: 'Convert all titled [spoilerbox=…] to [box=…]',
      computeEdits(d) {
        const data = d.data as {
          open?: { start: number; end: number }
          close?: { start: number; end: number }
        } | undefined
        if (!data?.open || !data?.close) return []
        return [
          { start: data.open.start, end: data.open.end, insertedText: '[box' },
          { start: data.close.start, end: data.close.end, insertedText: '[/box]' },
        ]
      },
    },
    {
      code: 'osu-nested-alignment',
      title: 'Unwrap the inner alignment tag',
      kind: 'quickfix',
      isAutomatic: false,
      priority: 82,
      computeEdits(d) {
        const data = d.data as {
          openRange?: { start: number; end: number }
          closeRange?: { start: number; end: number }
        } | undefined
        if (!data?.openRange || !data?.closeRange) return []
        return [
          { start: data.openRange.start, end: data.openRange.end, insertedText: '' },
          { start: data.closeRange.start, end: data.closeRange.end, insertedText: '' },
        ]
      },
    },
    {
      code: 'url-markdown-link',
      title: 'Use the address the Markdown wrapped',
      kind: 'quickfix',
      isAutomatic: true,
      priority: 94,
      fixAllGroup: 'url-markdown-link',
      fixAllTitle: 'Fix all Markdown links inside [url=…]',
      computeEdits(d) {
        const data = d.data as { range?: { start: number; end: number }; url?: string } | undefined
        if (!data?.range || typeof data.url !== 'string') return []
        return [{ start: data.range.start, end: data.range.end, insertedText: data.url }]
      },
    },
    {
      code: 'unicode-url',
      title: 'Write the address in plain letters',
      kind: 'quickfix',
      isAutomatic: true,
      priority: 94,
      fixAllGroup: 'unicode-url',
      fixAllTitle: 'Convert all styled Unicode URLs to plain ASCII',
      computeEdits(d) {
        const data = d.data as { edits?: { start: number; end: number; text: string }[] } | undefined
        if (!Array.isArray(data?.edits)) return []
        return data.edits.map((e) => ({ start: e.start, end: e.end, insertedText: e.text }))
      },
    },
    {
      code: 'collapsible-gradient',
      title: 'Collapse color run into [gradient]',
      kind: 'quickfix',
      isAutomatic: false,
      priority: 72,
      computeEdits(d, rev) {
        const slice = rev.source.slice(d.start, d.end)
        const segRe = /\[color=(#[0-9a-f]{6})\]([\s\S]*?)\[\/color\]/gi
        const colors: string[] = []
        const texts: string[] = []
        let m: RegExpExecArray | null
        while ((m = segRe.exec(slice)) !== null) {
          colors.push(m[1])
          texts.push(m[2])
        }
        if (colors.length < 3) return []
        const first = colors[0]
        const last = colors[colors.length - 1]
        const body = texts.join('')
        return [{
          start: d.start,
          end: d.end,
          insertedText: `[gradient=${first},${last}]${body}[/gradient]`,
        }]
      },
    },
  ]
}

export function createDefaultVNextCodeFixRegistry(): VNextCodeFixRegistry {
  const reg = new VNextCodeFixRegistry()
  for (const provider of builtInCodeFixProviders()) reg.register(provider)
  return reg
}

// ─── Context Refactoring Registry ────────────────────────────────────────────

export interface VNextRefactoringContext {
  readonly revision: VNextDocumentRevision
  readonly offset: Utf16Offset
  readonly span: Utf16Span
  readonly ancestors: readonly VNextNodeView[]
}

export interface VNextRefactoringProvider {
  readonly id: string
  readonly title: string
  readonly kinds: readonly CodeActionKind[]
  matches(ctx: VNextRefactoringContext): boolean
  plan(ctx: VNextRefactoringContext): VNextEditPlan | null
}

export class VNextRefactoringRegistry {
  private readonly providers = new Map<string, VNextRefactoringProvider>()

  register(provider: VNextRefactoringProvider): void {
    this.providers.set(provider.id, provider)
  }

  unregister(id: string): boolean {
    return this.providers.delete(id)
  }

  list(): readonly VNextRefactoringProvider[] {
    return [...this.providers.values()]
  }

  match(ctx: VNextRefactoringContext): VNextRefactoringProvider[] {
    const out: VNextRefactoringProvider[] = []
    for (const p of this.providers.values()) {
      if (p.matches(ctx)) out.push(p)
    }
    return out
  }
}

function findAdjacentBoldPair(ctx: VNextRefactoringContext): [VNextNodeView, VNextNodeView] | null {
  const rev = ctx.revision
  if ((rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_BOLD) === 0) return null
  const offset = ctx.offset

  const checkBoldAt = (probeOffset: number): [VNextNodeView, VNextNodeView] | null => {
    const chain = probeOffset === offset ? ctx.ancestors : findVNextAncestorChain(rev.syntax, probeOffset)
    for (let i = chain.length - 1; i >= 1; i--) {
      const node = chain[i]
      if (node.kindName !== 'bold') continue
      if (offset < node.utf16Start || offset > node.utf16End) continue
      const parent = chain[i - 1]
      // Check immediately adjacent left/right sibling via O(log N) boundary probe
      if (node.utf16End < parent.innerEnd) {
        const rightChain = findVNextAncestorChain(rev.syntax, node.utf16End)
        for (let r = rightChain.length - 1; r >= 1; r--) {
          if (rightChain[r - 1].occurrenceId === parent.occurrenceId) {
            const right = rightChain[r]
            if (right.kindName === 'bold' && right.utf16Start === node.utf16End) {
              return [node, right]
            }
            break
          }
        }
      }
      if (node.utf16Start > parent.innerStart) {
        const leftChain = findVNextAncestorChain(rev.syntax, node.utf16Start - 1)
        for (let l = leftChain.length - 1; l >= 1; l--) {
          if (leftChain[l - 1].occurrenceId === parent.occurrenceId) {
            const left = leftChain[l]
            if (left.kindName === 'bold' && left.utf16End === node.utf16Start) {
              return [left, node]
            }
            break
          }
        }
      }
    }
    return null
  }

  const direct = checkBoldAt(offset)
  if (direct) return direct
  if (offset > 0) return checkBoldAt(offset - 1)
  return null
}

function findShortenableHexAtSpan(ctx: VNextRefactoringContext): { start: number; end: number; insertedText: string; label: string } | null {
  const rev = ctx.revision
  if ((rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_COLOR) === 0) return null
  const { start, end } = ctx.span
  for (let i = ctx.ancestors.length - 1; i >= 1; i--) {
    const a = ctx.ancestors[i]
    if (a.kindName !== 'color') continue
    const edit = shortenHexEditForColorNode(rev, a)
    if (edit && edit.start <= end && edit.end >= start) return edit
  }
  if (end > start) {
    const endChain = findVNextAncestorChain(rev.syntax, end > 0 ? end - 1 : 0)
    for (let i = endChain.length - 1; i >= 1; i--) {
      const a = endChain[i]
      if (a.kindName !== 'color') continue
      const edit = shortenHexEditForColorNode(rev, a)
      if (edit && edit.start <= end && edit.end >= start) return edit
    }
  }
  return null
}

function builtInRefactorings(): VNextRefactoringProvider[] {
  return [
    {
      id: 'combine-bolds',
      title: 'Combine adjacent bold sections',
      kinds: ['refactor.rewrite'],
      matches: (ctx) => findAdjacentBoldPair(ctx) !== null,
      plan: (ctx) => {
        const pair = findAdjacentBoldPair(ctx)
        if (!pair) return null
        return mergeAdjacentNodesPlan(ctx.revision, pair[0].occurrenceId, pair[1].occurrenceId)
      },
    },
    {
      id: 'extract-template',
      title: 'Extract selection to [box] section',
      kinds: ['refactor.extract'],
      matches: (ctx) => ctx.span.end > ctx.span.start,
      plan: (ctx) => {
        const { start, end } = ctx.span
        if (end <= start) return null
        const body = ctx.revision.source.slice(start, end)
        return createEditPlan(
          ctx.revision,
          [{ start, end, insertedText: `[box=Section]\n${body}\n[/box]` }],
          {
            selection: { start: start + 5, end: start + 12 },
            label: 'Extract selection to [box] section',
            origin: 'refactor',
          },
        )
      },
    },
    {
      id: 'unwrap-enclosing-tag',
      title: 'Unwrap enclosing BBCode tag',
      kinds: ['refactor.rewrite'],
      matches: (ctx) => {
        for (let i = ctx.ancestors.length - 1; i >= 1; i--) {
          const a = ctx.ancestors[i]
          if (a.leading > 0 && a.trailing > 0) return true
        }
        return false
      },
      plan: (ctx) => {
        for (let i = ctx.ancestors.length - 1; i >= 1; i--) {
          const a = ctx.ancestors[i]
          if (a.leading > 0 && a.trailing > 0) {
            return unwrapNodePlan(ctx.revision, a.occurrenceId)
          }
        }
        return null
      },
    },
    {
      id: 'shorten-hex-at-cursor',
      title: 'Shorten 6-digit hex color',
      kinds: ['refactor.rewrite'],
      matches: (ctx) => findShortenableHexAtSpan(ctx) !== null,
      plan: (ctx) => {
        const hit = findShortenableHexAtSpan(ctx)
        if (!hit) return null
        return createEditPlan(
          ctx.revision,
          [{ start: hit.start, end: hit.end, insertedText: hit.insertedText }],
          { label: hit.label, origin: 'refactor' },
        )
      },
    },
  ]
}

export function createDefaultVNextRefactoringRegistry(): VNextRefactoringRegistry {
  const reg = new VNextRefactoringRegistry()
  for (const p of builtInRefactorings()) reg.register(p)
  return reg
}

// ─── Batch Fixer ─────────────────────────────────────────────────────────────

export interface VNextBatchFixOptions {
  readonly registry?: VNextCodeFixRegistry
  /** Restrict to specific diagnostic codes. */
  readonly onlyCodes?: ReadonlySet<string>
  /** Include manual fixes as well as automatic ones. Default: false. */
  readonly includeManual?: boolean
}

export interface VNextBatchFixResult {
  readonly baseRevision: VNextDocumentRevision
  readonly revision: VNextDocumentRevision
  readonly plan: VNextEditPlan
  readonly appliedCount: number
  readonly skippedCount: number
}

/**
 * Applies all eligible fixes across `diagnostics` in ONE deterministic,
 * conflict-arbitrated atomic revision update.
 */
export function applyAllVNextFixes(
  rev: VNextDocumentRevision,
  diagnostics: readonly VNextDiagnostic[],
  options: VNextBatchFixOptions = {},
): VNextBatchFixResult {
  const registry = options.registry ?? createDefaultVNextCodeFixRegistry()
  const includeManual = options.includeManual ?? false

  const proposed: VNextPlannedEdit[] = []
  let skippedCount = 0

  // Deduplicate insertions at the exact same offset (e.g., two unclosed tags ending at EOF)
  const samePointInsertions = new Map<number, { text: string; priority: number; ruleId: string }>()

  for (const diag of diagnostics) {
    if (options.onlyCodes && !options.onlyCodes.has(diag.code)) continue
    const provider = registry.get(diag.code)
    if (!provider) {
      skippedCount++
      continue
    }
    if (!includeManual && !resolveAutomatic(provider, diag, rev)) {
      skippedCount++
      continue
    }

    let edits: readonly Utf16Edit[]
    try {
      edits = provider.computeEdits(diag, rev)
    } catch {
      skippedCount++
      continue
    }
    if (edits.length === 0) {
      skippedCount++
      continue
    }

    const priority = provider.priority ?? 50
    for (const e of edits) {
      if (e.start === e.end && e.insertedText.length > 0 && diag.code === 'unclosed-tag') {
        // LIFO order so innermost unclosed tags close before outer ones at the same offset
        const prev = samePointInsertions.get(e.start)
        samePointInsertions.set(e.start, {
          text: prev ? e.insertedText + prev.text : e.insertedText,
          priority: Math.max(prev?.priority ?? priority, priority),
          ruleId: diag.code,
        })
      } else {
        proposed.push({
          ...e,
          ruleId: diag.code,
          priority,
          label: resolveTitle(provider, diag, rev),
        })
      }
    }
  }

  for (const [at, entry] of samePointInsertions.entries()) {
    proposed.push({
      start: at,
      end: at,
      insertedText: entry.text,
      ruleId: entry.ruleId,
      priority: entry.priority,
    })
  }

  const resolved = resolveVNextEditPlan(proposed, rev.source.utf16Length)
  const plan = createEditPlan(rev, resolved.accepted, {
    label: 'Fix all diagnostics',
    origin: 'fixAll',
  })

  const nextRev = applyEditPlanToRevision(rev, plan)

  return {
    baseRevision: rev,
    revision: nextRev,
    plan,
    appliedCount: resolved.accepted.length,
    skippedCount: skippedCount + resolved.rejected.length,
  }
}

// ─── Lightbulb Host ──────────────────────────────────────────────────────────

export interface VNextLightbulbQuery {
  readonly revision: VNextDocumentRevision
  readonly offset: Utf16Offset
  readonly range?: Utf16Span | null
  readonly diagnostics: readonly VNextDiagnostic[]
  /**
   * Optional older revision against which `diagnostics` were computed.
   * When provided and different from `revision`, diagnostic ranges and fix edits
   * are automatically rebased forward (and dropped if intervening edits touched them).
   */
  readonly diagnosticsRevision?: VNextDocumentRevision
  /** Full document diagnostics for building `source.fixAll` candidates. */
  readonly documentDiagnostics?: readonly VNextDiagnostic[]
}

export interface VNextLightbulbAction {
  readonly title: string
  readonly kind: CodeActionKind
  readonly isAutomatic: boolean
  readonly plan: VNextEditPlan
  readonly edits: readonly Utf16Edit[]
  readonly preview: string
  readonly diagnostic: VNextDiagnostic | null
  readonly diagnosticRange?: Utf16Span | null
  readonly count?: number
}

function kindRank(kind: CodeActionKind): number {
  switch (kind) {
    case 'quickfix': return 0
    case 'refactor':
    case 'refactor.extract':
    case 'refactor.rewrite': return 1
    case 'source.fixAll': return 2
    default: return 3
  }
}

function rangesOverlap(a: Utf16Span, b: Utf16Span): boolean {
  return a.start <= b.end && a.end >= b.start
}

function withLazyPreview(
  readSource: () => string,
  action: Omit<VNextLightbulbAction, 'preview'>,
): VNextLightbulbAction {
  let cached: string | undefined
  return Object.defineProperty({ ...action }, 'preview', {
    get: () => (cached ??= applyUtf16EditsToString(readSource(), action.edits)),
    enumerable: true,
    configurable: true,
  }) as VNextLightbulbAction
}

/**
 * Pure cursor-native lightbulb host over `VNextDocumentRevision` and `VNextDiagnostic`.
 */
export class VNextLightbulbHost {
  readonly fixes: VNextCodeFixRegistry
  readonly refactorings: VNextRefactoringRegistry

  constructor(
    fixes: VNextCodeFixRegistry = createDefaultVNextCodeFixRegistry(),
    refactorings: VNextRefactoringRegistry = createDefaultVNextRefactoringRegistry(),
  ) {
    this.fixes = fixes
    this.refactorings = refactorings
  }

  query(q: VNextLightbulbQuery): VNextLightbulbAction[] {
    const rev = q.revision
    const diagRev = q.diagnosticsRevision ?? rev
    let source: string | undefined
    const readSource = () => source ??= rev.source.slice(0, rev.source.utf16Length)
    const region = diagRev.id === rev.id ? null : changedUtf16Region(diagRev.source.reader, rev.source.reader)

    const span: Utf16Span = q.range
      ? { start: Math.min(q.range.start, q.range.end), end: Math.max(q.range.start, q.range.end) }
      : { start: q.offset, end: q.offset }

    const actions: VNextLightbulbAction[] = []

    const mapDiagRange = (d: VNextDiagnostic): Utf16Span | null => {
      const s = rebaseUtf16Offset(d.start, region)
      const e = rebaseUtf16Offset(d.end, region)
      if (s === null || e === null) return null
      return { start: s, end: e }
    }

    const computeFix = (d: VNextDiagnostic) => {
      const provider = this.fixes.get(d.code)
      if (!provider) return null
      let rawEdits: readonly Utf16Edit[]
      try {
        rawEdits = provider.computeEdits(d, diagRev)
      } catch {
        return null
      }
      if (rawEdits.length === 0) return null
      const rebased = rebaseUtf16Edits(rawEdits, region)
      if (!rebased || rebased.length === 0) return null
      return {
        provider,
        title: resolveTitle(provider, d, diagRev),
        kind: provider.kind,
        isAutomatic: resolveAutomatic(provider, d, diagRev),
        edits: rebased,
      }
    }

    // 1. Quick fixes for diagnostics overlapping the queried span
    const activeFixGroups = new Set<string>()
    for (const diag of q.diagnostics) {
      const mapped = mapDiagRange(diag)
      if (!mapped || !rangesOverlap(mapped, span)) continue
      const resolved = computeFix(diag)
      if (!resolved) continue
      const plan = createEditPlan(rev, resolved.edits, { label: resolved.title, origin: 'quickfix' })
      if (plan.edits.length === 0) continue
      if (resolved.isAutomatic && resolved.provider.fixAllGroup) {
        activeFixGroups.add(resolved.provider.fixAllGroup)
      }
      actions.push(
        withLazyPreview(readSource, {
          title: resolved.title,
          kind: resolved.kind,
          isAutomatic: resolved.isAutomatic,
          plan,
          edits: plan.edits,
          diagnostic: diag,
          diagnosticRange: mapped,
        }),
      )
    }

    // 2. Context refactorings at current cursor/selection
    const probe = span.start > 0 && span.start === rev.source.utf16Length ? span.start - 1 : span.start
    const ancestors = findVNextAncestorChain(rev.syntax, probe)
    const refCtx: VNextRefactoringContext = { revision: rev, offset: q.offset, span, ancestors }
    for (const provider of this.refactorings.match(refCtx)) {
      const plan = provider.plan(refCtx)
      if (!plan || plan.edits.length === 0) continue
      for (const kind of provider.kinds) {
        actions.push(
          withLazyPreview(readSource, {
            title: provider.title,
            kind,
            isAutomatic: false,
            plan,
            edits: plan.edits,
            diagnostic: null,
          }),
        )
      }
    }

    // 3. `source.fixAll` candidates per active automatic fix group
    const allDiags = q.documentDiagnostics ?? q.diagnostics
    for (const group of activeFixGroups) {
      const groupDiags = allDiags.filter((d) => {
        const p = this.fixes.get(d.code)
        return p?.fixAllGroup === group && resolveAutomatic(p, d, diagRev)
      })
      if (groupDiags.length < 2) continue

      const proposed: VNextPlannedEdit[] = []
      let groupTitle = `Fix all ${group} issues`
      let count = 0
      for (const d of groupDiags) {
        const resolved = computeFix(d)
        if (!resolved) continue
        if (resolved.provider.fixAllTitle) groupTitle = resolved.provider.fixAllTitle
        count++
        for (const e of resolved.edits) {
          proposed.push({ ...e, ruleId: d.code, priority: resolved.provider.priority ?? 50 })
        }
      }
      if (count < 2) continue
      const arbitrated = resolveVNextEditPlan(proposed, rev.source.utf16Length)
      const plan = createEditPlan(rev, arbitrated.accepted, { label: groupTitle, origin: 'fixAll' })
      if (plan.edits.length === 0) continue
      actions.push(
        withLazyPreview(readSource, {
          title: `${groupTitle} (${count})`,
          kind: 'source.fixAll',
          isAutomatic: true,
          plan,
          edits: plan.edits,
          diagnostic: null,
          count,
        }),
      )
    }

    actions.sort(
      (a, b) =>
        kindRank(a.kind) - kindRank(b.kind) ||
        Number(b.isAutomatic) - Number(a.isAutomatic) ||
        (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
    )
    return actions
  }
}

export { findVNextNodeView }

// ─── VNext Fix Utilities (replaces legacy Fixes/fixForDiagnostic, fixSet, Edits/fixEdits) ─

/** Converts an embedded `DiagnosticFix` into native `Utf16Edit[]`. */
export function fixToUtf16Edits(fix: DiagnosticFix): Utf16Edit[] {
  const edits: Utf16Edit[] = []
  for (const op of fix.operations as readonly FixOperation[]) {
    switch (op.kind) {
      case 'replace_text':
        edits.push({ start: op.range.start, end: op.range.end, insertedText: op.newText })
        break
      case 'insert_text':
        edits.push({ start: op.position, end: op.position, insertedText: op.text })
        break
      case 'delete_range':
        edits.push({ start: op.range.start, end: op.range.end, insertedText: '' })
        break
      case 'wrap_in_tag':
        edits.push({ start: op.range.start, end: op.range.start, insertedText: `[${op.tagName}]` })
        edits.push({ start: op.range.end, end: op.range.end, insertedText: `[/${op.tagName}]` })
        break
    }
  }
  return edits
}

let sharedDefaultFixRegistry: VNextCodeFixRegistry | null = null
let sharedEmptyFixRev: VNextDocumentRevision | null = null

function getSharedDefaultFixRegistry(): VNextCodeFixRegistry {
  return (sharedDefaultFixRegistry ??= createDefaultVNextCodeFixRegistry())
}

function getSharedEmptyFixRev(): VNextDocumentRevision {
  return (sharedEmptyFixRev ??= createDocumentRevision('', {
    dialect: 'miliastry',
    pairing: 'quasar',
    strictMode: false,
    tagRegistryVersion: 1,
  }))
}

/**
 * Resolves a single `DiagnosticFix` for a `Diagnostic` or `VNextDiagnostic`
 * through the default `VNextCodeFixRegistry`, falling back to any embedded fix.
 */
export function fixForVNextDiagnostic(
  diagnostic: Diagnostic | VNextDiagnostic,
  rev?: VNextDocumentRevision,
): DiagnosticFix | null {
  const registry = getSharedDefaultFixRegistry()
  const provider = registry.get(diagnostic.code)
  if (provider) {
    const targetRev = rev ?? getSharedEmptyFixRev()
    const vnextDiag: VNextDiagnostic = 'start' in diagnostic
      ? diagnostic
      : {
          code: diagnostic.code,
          tier: 'local',
          severity: diagnostic.severity === 'error' ? 'error' : diagnostic.severity === 'warning' ? 'warning' : 'info',
          message: diagnostic.message,
          start: diagnostic.range?.start ?? 0,
          end: diagnostic.range?.end ?? 0,
          occurrenceId: -1 as OccurrenceId,
          nodeKind: diagnostic.nodeKind ?? '',
          data: diagnostic.data,
        }
    try {
      const edits = provider.computeEdits(vnextDiag, targetRev)
      if (edits.length > 0) {
        const operations: FixOperation[] = edits.map((e) =>
          e.start === e.end
            ? { kind: 'insert_text', position: e.start, text: e.insertedText }
            : e.insertedText.length === 0
              ? { kind: 'delete_range', range: { start: e.start, end: e.end } }
              : { kind: 'replace_text', range: { start: e.start, end: e.end }, newText: e.insertedText },
        )
        return {
          description: resolveTitle(provider, vnextDiag, targetRev),
          isAutomatic: resolveAutomatic(provider, vnextDiag, targetRev),
          operations,
        }
      }
    } catch {
      // Fall through to embedded fix.
    }
  }
  return 'fixes' in diagnostic ? (diagnostic.fixes?.[0] ?? null) : null
}

/**
 * Pairwise conflict-free set of UTF-16 edits kept sorted by `start` for O(log N)
 * conflict checks during Fix-All aggregation.
 */
export class VNextAcceptedEdits {
  private readonly edits: Utf16Edit[] = []

  conflicts(edit: Utf16Edit): boolean {
    const list = this.edits
    let lo = 0
    let hi = list.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (list[mid].end < edit.start) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < list.length && list[i].start <= edit.end; i++) {
      if (utf16EditsConflict(list[i], edit)) return true
    }
    return false
  }

  conflictsAny(edits: readonly Utf16Edit[]): boolean {
    for (const edit of edits) if (this.conflicts(edit)) return true
    return false
  }

  add(edits: readonly Utf16Edit[]): void {
    const list = this.edits
    for (const edit of edits) {
      let lo = 0
      let hi = list.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (list[mid].start < edit.start || (list[mid].start === edit.start && list[mid].end <= edit.end)) lo = mid + 1
        else hi = mid
      }
      list.splice(lo, 0, edit)
    }
  }

  backToFront(): Utf16Edit[] {
    return [...this.edits].sort((a, b) => b.start - a.start || b.end - a.end)
  }
}

export interface VNextFixCandidate {
  diagnostic: Diagnostic
  edits: Utf16Edit[]
  count: number
}

const MERGEABLE_INSERTION_CODES = new Set(['unclosed-tag'])

/**
 * Merges coincident single insertions (e.g. multiple missing closers at the same offset)
 * innermost-first (`[/i][/b]`) so Fix-All resolves nested unclosed tags in one pass.
 */
export function mergeVNextInsertionRuns(
  candidates: readonly VNextFixCandidate[],
  registry: VNextCodeFixRegistry = getSharedDefaultFixRegistry(),
): VNextFixCandidate[] {
  const out: VNextFixCandidate[] = []
  const groups = new Map<string, VNextFixCandidate[]>()
  for (const c of candidates) {
    const edit = c.edits.length === 1 ? c.edits[0] : null
    const provider = registry.get(c.diagnostic.code)
    const mergeable =
      edit !== null &&
      edit.start === edit.end &&
      (provider?.mergeInsertions === 'innermost-first' || MERGEABLE_INSERTION_CODES.has(c.diagnostic.code))
    if (!mergeable) {
      out.push(c)
      continue
    }
    const key = `${c.diagnostic.code}@${edit.start}`
    const group = groups.get(key)
    if (group) group.push(c)
    else {
      groups.set(key, [c])
      out.push({ diagnostic: c.diagnostic, edits: [], count: -1 })
    }
  }
  if (groups.size === 0) return out
  const merged = new Map<Diagnostic, VNextFixCandidate>()
  for (const group of groups.values()) {
    if (group.length === 1) {
      merged.set(group[0].diagnostic, group[0])
      continue
    }
    const ordered = [...group].sort((a, b) => (b.diagnostic.range?.start ?? 0) - (a.diagnostic.range?.start ?? 0))
    const at = ordered[0].edits[0].start
    merged.set(group[0].diagnostic, {
      diagnostic: group[0].diagnostic,
      edits: [{ start: at, end: at, insertedText: ordered.map((c) => c.edits[0].insertedText).join('') }],
      count: ordered.reduce((n, c) => n + c.count, 0),
    })
  }
  return out.map((c) => (c.count === -1 ? merged.get(c.diagnostic)! : c))
}
