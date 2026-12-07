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

import type { CodeActionKind } from '../Types/diagnostics'
import { maxFontSizeFor } from '../Utils/FontSizeLimits'
import type { Utf16Edit, Utf16Offset, Utf16Span } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import {
  findVNextAncestorChain,
  findVNextNodeView,
  getVNextRootView,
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
  type VNextEditPlan,
  type VNextPlannedEdit,
} from './VNextEditPlan'
import {
  flattenOsuNestingVNextRule,
  shortenHexVNextRule,
} from './VNextTransforms'

// ─── Code Fix Registry ───────────────────────────────────────────────────────

export interface VNextCodeFixProvider {
  readonly code: string
  readonly title: string | ((diagnostic: VNextDiagnostic, rev: VNextDocumentRevision) => string)
  readonly kind: CodeActionKind
  readonly isAutomatic: boolean | ((diagnostic: VNextDiagnostic, rev: VNextDocumentRevision) => boolean)
  readonly priority?: number
  readonly fixAllGroup?: string
  readonly fixAllTitle?: string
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

// ─── Built-in Code Fix Providers (for VNextDiagnostics) ──────────────────────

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
      code: 'osu-unsupported-nesting',
      title: 'Lift block out of inline wrapper (osu! compatible)',
      kind: 'quickfix',
      isAutomatic: false,
      priority: 85,
      computeEdits(d, rev) {
        const all = flattenOsuNestingVNextRule.run(rev)
        const hit = all.find((e) => e.start <= d.start && e.end >= d.end)
        if (!hit) return []
        return [{ start: hit.start, end: hit.end, insertedText: hit.insertedText }]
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

function findAdjacentBoldPair(rev: VNextDocumentRevision, offset: Utf16Offset): [VNextNodeView, VNextNodeView] | null {
  const visit = (node: VNextNodeView): [VNextNodeView, VNextNodeView] | null => {
    const kids = node.children()
    for (let i = 0; i < kids.length; i++) {
      const cur = kids[i]
      if (i + 1 < kids.length) {
        const next = kids[i + 1]
        if (
          cur.kindName === 'bold' &&
          next.kindName === 'bold' &&
          cur.utf16End === next.utf16Start &&
          offset >= cur.utf16Start &&
          offset <= next.utf16End
        ) {
          return [cur, next]
        }
      }
      if (offset >= cur.utf16Start && offset <= cur.utf16End) {
        const inner = visit(cur)
        if (inner) return inner
      }
    }
    return null
  }
  return visit(getVNextRootView(rev.syntax))
}

function builtInRefactorings(): VNextRefactoringProvider[] {
  return [
    {
      id: 'combine-bolds',
      title: 'Combine adjacent bold sections',
      kinds: ['refactor.rewrite'],
      matches: (ctx) => findAdjacentBoldPair(ctx.revision, ctx.offset) !== null,
      plan: (ctx) => {
        const pair = findAdjacentBoldPair(ctx.revision, ctx.offset)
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
      matches: (ctx) => {
        const edits = shortenHexVNextRule.run(ctx.revision)
        return edits.some((e) => e.start <= ctx.span.end && e.end >= ctx.span.start)
      },
      plan: (ctx) => {
        const edits = shortenHexVNextRule.run(ctx.revision)
        const hit = edits.find((e) => e.start <= ctx.span.end && e.end >= ctx.span.start)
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
  source: string,
  action: Omit<VNextLightbulbAction, 'preview'>,
): VNextLightbulbAction {
  let cached: string | undefined
  return Object.defineProperty({ ...action }, 'preview', {
    get: () => (cached ??= applyUtf16EditsToString(source, action.edits)),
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
    const curSource = rev.source.slice(0, rev.source.utf16Length)
    const diagSource = diagRev.id === rev.id ? curSource : diagRev.source.slice(0, diagRev.source.utf16Length)
    const region = diagRev.id === rev.id ? null : changedUtf16Region(diagSource, curSource)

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
        withLazyPreview(curSource, {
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
          withLazyPreview(curSource, {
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
      const arbitrated = resolveVNextEditPlan(proposed, curSource.length)
      const plan = createEditPlan(rev, arbitrated.accepted, { label: groupTitle, origin: 'fixAll' })
      if (plan.edits.length === 0) continue
      actions.push(
        withLazyPreview(curSource, {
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
