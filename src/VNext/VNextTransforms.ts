/**
 * Quasar vNext — Cursor-Native Optimizer, Nesting Repair & Formatter
 *
 * Replaces legacy `Edits/Optimizer.ts` + `Edits/Rules/*`, `Repair/NestingRepair.ts`,
 * and `Formatter/Formatter.ts` with pure, zero-RedNode transforms directly over
 * `VNextDocumentRevision` and `VNextNodeView`.
 *
 * Every transform emits a conflict-free `VNextEditPlan` against `rev.id`.
 */

import type { Utf16Edit, Utf16Offset } from './contracts'
import type { VNextDocumentRevision } from './DocumentRevision'
import {
  readChunkColumnsInternal,
  type VNextChildBranch,
  type VNextContainerNode,
  type VNextSyntaxChunk,
} from './SyntaxSnapshot'
import { getVNextRootView, type VNextNodeView } from './VNextCommands'
import {
  applyEditPlanToRevision,
  applyUtf16EditsToString,
  changedUtf16Region,
  composeUtf16EditPasses,
  createEditPlan,
  resolveVNextEditPlan,
  type VNextEditPlan,
  type VNextPlannedEdit,
  type VNextResolvedEditPlan,
} from './VNextEditPlan'
import { exportVNextBBCode } from './VNextExporter'
import {
  VNEXT_EXT_HAS_BOX,
  VNEXT_EXT_HAS_EMAIL,
  VNEXT_EXT_HAS_EMPTY_TAG,
  VNEXT_EXT_HAS_FONT,
  VNEXT_EXT_HAS_LITERAL_BRACKET,
  VNEXT_EXT_HAS_OSU_UNWRAP,
  VNEXT_EXT_HAS_QUOTE,
  VNEXT_EXT_HAS_UNBALANCED,
  VNEXT_FLAG_HAS_BOLD,
  VNEXT_FLAG_HAS_COLOR,
  VNEXT_FLAG_HAS_FONT_SIZE,
  VNEXT_FLAG_HAS_HEADING,
  VNEXT_FLAG_HAS_ITALIC,
  VNEXT_FLAG_HAS_LIST,
  VNEXT_FLAG_HAS_NOTICE,
  VNEXT_FLAG_HAS_SAME_NAME_NEST,
  VNEXT_FLAG_HAS_STRIKE,
  VNEXT_FLAG_HAS_UNDERLINE,
  VNEXT_FLAG_HAS_URL,
  VNEXT_KIND_CODE,
  VNEXT_KIND_COLOR,
  VNEXT_KIND_DISCARDED_BOX_CLOSE,
  VNEXT_KIND_DISCARDED_TAG,
  VNEXT_KIND_IMAGEMAP,
  VNEXT_KIND_INLINE_CODE,
  VNEXT_KIND_TEXT,
} from './VNextParser'

// ─── Monoidal Fast-Exit Bitmasks ─────────────────────────────────────────────

const INLINE_FORMAT_FLAG_MASK =
  VNEXT_FLAG_HAS_BOLD |
  VNEXT_FLAG_HAS_ITALIC |
  VNEXT_FLAG_HAS_UNDERLINE |
  VNEXT_FLAG_HAS_STRIKE |
  VNEXT_FLAG_HAS_COLOR |
  VNEXT_FLAG_HAS_FONT_SIZE

const INLINE_FORMAT_EXT_MASK = VNEXT_EXT_HAS_FONT | VNEXT_EXT_HAS_OSU_UNWRAP

const INLINE_WRAPPER_FLAG_MASK = INLINE_FORMAT_FLAG_MASK | VNEXT_FLAG_HAS_URL
const OSU_BLOCK_FLAG_MASK = VNEXT_FLAG_HAS_LIST | VNEXT_FLAG_HAS_NOTICE | VNEXT_FLAG_HAS_HEADING
const OSU_BLOCK_EXT_MASK = VNEXT_EXT_HAS_BOX | VNEXT_EXT_HAS_QUOTE

const REPAIR_EXT_MASK = VNEXT_EXT_HAS_UNBALANCED | VNEXT_EXT_HAS_LITERAL_BRACKET
const EMPTY_ORPHANS: readonly VNextOrphanCloser[] = Object.freeze([])
const EMPTY_UNCLOSED: readonly VNextUnclosedOpener[] = Object.freeze([])

// ─── Shared Attribute & Tag Normalization Helpers ────────────────────────────

const OPAQUE_KINDS = new Set(['code', 'inline_code', 'imagemap'])

// Block wrappers carry layout even with identical attributes or empty bodies.
const INLINE_FORMAT_KINDS = new Set([
  'bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size', 'font', 'sup', 'sub', 'mark',
])

// Nested percentages compound. Superscript and subscript also stack.
const REDUNDANT_NESTING_KINDS = new Set([
  'bold', 'italic', 'underline', 'strikethrough', 'color', 'font', 'mark',
])

const REORDER_RANK: Readonly<Record<string, number>> = {
  bold: 0,
  italic: 1,
  underline: 2,
  strikethrough: 3,
  font_size: 4,
  color: 5,
}

const INLINE_WRAPPER_KINDS = new Set([
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'color',
  'font_size',
  'url',
  'email',
])

const OSU_BLOCK_KINDS = new Set([
  'box',
  'boxw',
  'spoilerbox',
  'quote',
  'list',
  'notice',
  'heading',
])

const HEX6_RE = /^#([0-9a-f]{6})$/i
const HEX3_RE = /^#([0-9a-f]{3})$/i

function normalizeHexColor(raw: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  const m3 = HEX3_RE.exec(trimmed)
  if (m3) {
    const [r, g, b] = m3[1]
    return `#${r}${r}${g}${g}${b}${b}`
  }
  return trimmed
}

function normalizedAttrKey(rev: VNextDocumentRevision, node: VNextNodeView): string {
  const raw = (node.attrText(rev.source) ?? '').replace(/^=/, '').trim()
  if (node.kindName === 'color') return normalizeHexColor(raw)
  if (node.kindName === 'font_size') return raw.replace(/^['"]|['"]$/g, '').trim()
  return raw.toLowerCase()
}

function isShortenableHex(hex: string): string | null {
  const m = HEX6_RE.exec(hex)
  if (!m) return null
  const h = m[1]
  if (h[0].toLowerCase() === h[1].toLowerCase() &&
      h[2].toLowerCase() === h[3].toLowerCase() &&
      h[4].toLowerCase() === h[5].toLowerCase()) {
    return `#${h[0]}${h[2]}${h[4]}`
  }
  return null
}

function hasPairedDelimiters(node: VNextNodeView): boolean {
  return node.leading > 0 && node.trailing > 0 && node.innerStart <= node.innerEnd
}

// ─── VNext Optimization Rule Interface ───────────────────────────────────────

export interface VNextOptimizationRule {
  readonly id: string
  readonly label: string
  readonly priority: number
  run(rev: VNextDocumentRevision): readonly VNextPlannedEdit[]
}

export interface VNextRuleStat {
  readonly ruleId: string
  readonly label: string
  readonly edits: number
  readonly savedChars: number
}

export interface VNextOptimizationResult {
  readonly baseRevision: VNextDocumentRevision
  readonly revision: VNextDocumentRevision
  readonly plan: VNextEditPlan
  readonly resolution: VNextResolvedEditPlan
  readonly edits: readonly VNextPlannedEdit[]
  readonly output: string
  readonly savedChars: number
  readonly stats: readonly VNextRuleStat[]
}

export interface VNextFixpointOptimizationResult {
  readonly baseRevision: VNextDocumentRevision
  readonly revision: VNextDocumentRevision
  readonly plan: VNextEditPlan
  readonly edits: readonly Utf16Edit[]
  readonly output: string
  readonly savedChars: number
  readonly stats: readonly VNextRuleStat[]
  readonly passes: number
}

export interface VNextOptimizeOptions {
  readonly rules?: readonly VNextOptimizationRule[]
}

// ─── Built-in Cursor-Native Optimization Rules ───────────────────────────────

/** Rule 1: Merge consecutive adjacent siblings of identical kind & normalized attribute. */
export const mergeAdjacentVNextRule: VNextOptimizationRule = {
  id: 'merge-adjacent',
  label: 'Merge adjacent identical tags',
  priority: 100,
  run(rev) {
    if (
      (rev.syntax.root.flagsMask & INLINE_FORMAT_FLAG_MASK) === 0 &&
      (rev.syntax.root.extFlagsMask & INLINE_FORMAT_EXT_MASK) === 0
    ) {
      return []
    }
    const out: VNextPlannedEdit[] = []
    const visit = (node: VNextNodeView): void => {
      if (OPAQUE_KINDS.has(node.kindName)) return
      const kids = node.children()
      for (let i = 0; i < kids.length; i++) {
        const cur = kids[i]
        if (i + 1 < kids.length) {
          const next = kids[i + 1]
          if (
            cur.utf16End === next.utf16Start &&
            cur.kindName === next.kindName &&
            INLINE_FORMAT_KINDS.has(cur.kindName) &&
            hasPairedDelimiters(cur) &&
            hasPairedDelimiters(next) &&
            normalizedAttrKey(rev, cur) === normalizedAttrKey(rev, next)
          ) {
            out.push({
              start: cur.innerEnd,
              end: next.innerStart,
              insertedText: '',
              ruleId: this.id,
              priority: this.priority,
              label: `Merge adjacent [${cur.kindName}]`,
            })
          }
        }
        visit(cur)
      }
    }
    visit(getVNextRootView(rev.syntax))
    return out
  },
}

/** Rule 2: Drop redundant nested tags (same kind + same normalized attribute as an ancestor). */
export const dropRedundantNestingVNextRule: VNextOptimizationRule = {
  id: 'drop-redundant-nesting',
  label: 'Remove tags nested inside an identical tag',
  priority: 90,
  run(rev) {
    if (
      (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_SAME_NAME_NEST) === 0 &&
      (rev.syntax.root.extFlagsMask & INLINE_FORMAT_EXT_MASK) === 0
    ) {
      return []
    }
    const out: VNextPlannedEdit[] = []
    const activeByKind = new Map<string, string[]>()

    const visit = (node: VNextNodeView): void => {
      if (OPAQUE_KINDS.has(node.kindName)) return

      let pushed = false
      if (REDUNDANT_NESTING_KINDS.has(node.kindName) && hasPairedDelimiters(node)) {
        const attrKey = normalizedAttrKey(rev, node)
        const stack = activeByKind.get(node.kindName)
        const activeAttr = stack && stack.length > 0 ? stack[stack.length - 1] : undefined

        if (activeAttr !== undefined && activeAttr === attrKey) {
          out.push(
            {
              start: node.utf16Start,
              end: node.innerStart,
              insertedText: '',
              ruleId: this.id,
              priority: this.priority,
              label: `Unwrap redundant [${node.kindName}]`,
            },
            {
              start: node.innerEnd,
              end: node.utf16End,
              insertedText: '',
              ruleId: this.id,
              priority: this.priority,
              label: `Unwrap redundant [/${node.kindName}]`,
            },
          )
        } else {
          if (stack) stack.push(attrKey)
          else activeByKind.set(node.kindName, [attrKey])
          pushed = true
        }
      }

      for (const child of node.children()) visit(child)

      if (pushed) {
        const stack = activeByKind.get(node.kindName)
        if (stack) stack.pop()
      }
    }

    visit(getVNextRootView(rev.syntax))
    return out
  },
}

/** Rule 3: Unwrap outer [color=...] whose entire visible content is overridden by inner [color=...]. */
export const unwrapInvisibleColorVNextRule: VNextOptimizationRule = {
  id: 'unwrap-invisible-color',
  label: 'Unwrap colour tags around whitespace',
  priority: 80,
  run(rev) {
    if (
      (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_COLOR) === 0 ||
      (rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_SAME_NAME_NEST) === 0
    ) {
      return []
    }
    const out: VNextPlannedEdit[] = []

    const allVisibleCoveredByColor = (node: VNextNodeView): boolean => {
      const kids = node.children()
      if (kids.length === 0) return false
      let sawVisibleColor = false

      const checkSubtree = (n: VNextNodeView): boolean => {
        if (n.kindName === 'color' && hasPairedDelimiters(n)) {
          const inner = rev.source.slice(n.innerStart, n.innerEnd)
          if (inner.trim().length > 0) sawVisibleColor = true
          return true
        }
        if (n.kindName === 'text' || n.kindName === 'spacing' || n.kindName === 'empty_line') {
          return rev.source.slice(n.utf16Start, n.utf16End).trim().length === 0
        }
        const subKids = n.children()
        if (subKids.length === 0) return false
        for (const c of subKids) {
          if (!checkSubtree(c)) return false
        }
        return true
      }

      for (const c of kids) {
        if (!checkSubtree(c)) return false
      }
      return sawVisibleColor
    }

    const visit = (node: VNextNodeView): void => {
      if (OPAQUE_KINDS.has(node.kindName)) return
      if (node.kindName === 'color' && hasPairedDelimiters(node) && allVisibleCoveredByColor(node)) {
        out.push(
          {
            start: node.utf16Start,
            end: node.innerStart,
            insertedText: '',
            ruleId: this.id,
            priority: this.priority,
            label: 'Unwrap invisible outer [color]',
          },
          {
            start: node.innerEnd,
            end: node.utf16End,
            insertedText: '',
            ruleId: this.id,
            priority: this.priority,
            label: 'Unwrap invisible outer [/color]',
          },
        )
      }
      for (const child of node.children()) visit(child)
    }

    visit(getVNextRootView(rev.syntax))
    return out
  },
}

/** Rule 4: Remove empty formatting/wrapper tags (`[b][/b]`, `[color=#fff][/color]`, etc.). */
export const dropEmptyTagsVNextRule: VNextOptimizationRule = {
  id: 'drop-empty-tags',
  label: 'Remove empty formatting tags',
  priority: 70,
  run(rev) {
    if ((rev.syntax.root.extFlagsMask & (VNEXT_EXT_HAS_EMPTY_TAG | VNEXT_EXT_HAS_OSU_UNWRAP)) === 0) {
      return []
    }
    const out: VNextPlannedEdit[] = []
    const visit = (node: VNextNodeView): void => {
      if (OPAQUE_KINDS.has(node.kindName)) return
      if (
        INLINE_FORMAT_KINDS.has(node.kindName) &&
        hasPairedDelimiters(node) &&
        node.innerStart === node.innerEnd
      ) {
        out.push({
          start: node.utf16Start,
          end: node.utf16End,
          insertedText: '',
          ruleId: this.id,
          priority: this.priority,
          label: `Remove empty [${node.kindName}]`,
        })
        return
      }
      for (const child of node.children()) visit(child)
    }
    visit(getVNextRootView(rev.syntax))
    return out
  },
}

/** Rule 5: Shorten 6-digit repeatable hex colors (`#RRGGBB` -> `#RGB`) in `[color=...]`. */
export const shortenHexVNextRule: VNextOptimizationRule = {
  id: 'shorten-hex',
  label: 'Shorten 6-digit hex colours',
  priority: 50,
  run(rev) {
    if ((rev.syntax.root.flagsMask & VNEXT_FLAG_HAS_COLOR) === 0) return []
    const out: VNextPlannedEdit[] = []
    const source = rev.source
    const ruleId = this.id
    const priority = this.priority

    const checkColorOpener = (utf16Start: number, leading: number): void => {
      if (leading < 15) return
      const open = source.slice(utf16Start, utf16Start + leading)
      const eq = open.indexOf('=')
      if (eq > 0 && open.endsWith(']')) {
        const valRaw = open.slice(eq + 1, -1)
        const trimmed = valRaw.trim()
        const quote = (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
                      (trimmed.startsWith("'") && trimmed.endsWith("'"))
          ? trimmed[0]
          : ''
        const innerHex = quote ? trimmed.slice(1, -1) : trimmed
        const short = isShortenableHex(innerHex)
        if (short) {
          const hexIdx = open.indexOf(innerHex, eq + 1)
          if (hexIdx > 0) {
            out.push({
              start: utf16Start + hexIdx,
              end: utf16Start + hexIdx + innerHex.length,
              insertedText: short,
              ruleId,
              priority,
              label: `Shorten ${innerHex} to ${short}`,
            })
          }
        }
      }
    }

    const walkChunk = (chunk: VNextSyntaxChunk, baseOffset: number): void => {
      const cols = readChunkColumnsInternal(chunk)
      const { kindIds, startDelta, leading, subtreeSize } = cols
      const n = chunk.rowCount
      for (let i = 0; i < n; ) {
        const kid = kindIds[i]
        if (kid === VNEXT_KIND_CODE || kid === VNEXT_KIND_INLINE_CODE || kid === VNEXT_KIND_IMAGEMAP) {
          i += subtreeSize[i]
          continue
        }
        if (kid === VNEXT_KIND_COLOR) {
          checkColorOpener(baseOffset + startDelta[i], leading[i])
        }
        i++
      }
    }

    const walkBranch = (branch: VNextChildBranch, baseOffset: number): void => {
      if ((branch.flagsMask & VNEXT_FLAG_HAS_COLOR) === 0) return
      let off = baseOffset
      const kids = branch.children
      for (let i = 0; i < kids.length; i++) {
        const item = kids[i]
        if ((item.flagsMask & VNEXT_FLAG_HAS_COLOR) !== 0) {
          if (item.kind === 'chunk') {
            walkChunk(item, off)
          } else if (item.kind === 'branch') {
            walkBranch(item, off)
          } else {
            const kid = item.kindId
            if (kid !== VNEXT_KIND_CODE && kid !== VNEXT_KIND_INLINE_CODE && kid !== VNEXT_KIND_IMAGEMAP) {
              if (kid === VNEXT_KIND_COLOR) checkColorOpener(off, item.leading)
              walkBranch(item.body, off + item.leading)
            }
          }
        }
        off += item.utf16Width
      }
    }

    walkBranch(rev.syntax.root.body, 0)
    return out
  },
}

/** Rule 6 (opt-in): Canonicalize pure inline wrapper nesting order (`b < i < u < s < size < color`). */
export const reorderWrappersVNextRule: VNextOptimizationRule = {
  id: 'reorder-wrappers',
  label: 'Canonicalize wrapper order',
  priority: 40,
  run(rev) {
    if ((rev.syntax.root.flagsMask & INLINE_FORMAT_FLAG_MASK) === 0) return []
    const out: VNextPlannedEdit[] = []
    const visit = (node: VNextNodeView): void => {
      if (OPAQUE_KINDS.has(node.kindName)) return
      const outerRank = REORDER_RANK[node.kindName]
      const kids = node.children()
      if (outerRank !== undefined && hasPairedDelimiters(node) && kids.length === 1) {
        const only = kids[0]
        const innerRank = REORDER_RANK[only.kindName]
        if (
          innerRank !== undefined &&
          innerRank < outerRank &&
          hasPairedDelimiters(only) &&
          only.utf16Start === node.innerStart &&
          only.utf16End === node.innerEnd
        ) {
          const outerOpen = rev.source.slice(node.utf16Start, node.innerStart)
          const outerClose = rev.source.slice(node.innerEnd, node.utf16End)
          const innerOpen = rev.source.slice(only.utf16Start, only.innerStart)
          const innerClose = rev.source.slice(only.innerEnd, only.utf16End)
          out.push(
            {
              start: node.utf16Start,
              end: only.innerStart,
              insertedText: innerOpen + outerOpen,
              ruleId: this.id,
              priority: this.priority,
              label: `Reorder [${node.kindName}][${only.kindName}]`,
            },
            {
              start: only.innerEnd,
              end: node.utf16End,
              insertedText: outerClose + innerClose,
              ruleId: this.id,
              priority: this.priority,
              label: `Reorder [/${only.kindName}][/${node.kindName}]`,
            },
          )
          // Still recurse inside `only`'s children
          for (const g of only.children()) visit(g)
          return
        }
      }
      for (const child of kids) visit(child)
    }
    visit(getVNextRootView(rev.syntax))
    return out
  },
}

/**
 * Rule 7 (opt-in / osu! repair): Lifts osu!-unsupported block tags nested inside inline
 * wrappers (`[b]before[box=T]x[/box]after[/b]` -> `[b]before[/b][box=T]x[/box][b]after[/b]`).
 */
export const flattenOsuNestingVNextRule: VNextOptimizationRule = {
  id: 'flatten-osu-nesting',
  label: 'Flatten osu!-unsupported block nesting',
  priority: 85,
  run(rev) {
    if (
      ((rev.syntax.root.flagsMask & INLINE_WRAPPER_FLAG_MASK) === 0 && (rev.syntax.root.extFlagsMask & VNEXT_EXT_HAS_EMAIL) === 0) ||
      ((rev.syntax.root.flagsMask & OSU_BLOCK_FLAG_MASK) === 0 && (rev.syntax.root.extFlagsMask & OSU_BLOCK_EXT_MASK) === 0)
    ) {
      return []
    }
    const out: VNextPlannedEdit[] = []
    const visit = (node: VNextNodeView): void => {
      if (OPAQUE_KINDS.has(node.kindName)) return
      const kids = node.children()

      if (INLINE_WRAPPER_KINDS.has(node.kindName) && hasPairedDelimiters(node)) {
        const blockKids = kids.filter((k) => OSU_BLOCK_KINDS.has(k.kindName))
        if (blockKids.length > 0) {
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

          out.push({
            start: node.utf16Start,
            end: node.utf16End,
            insertedText: segments.join(''),
            ruleId: this.id,
            priority: this.priority,
            label: `Lift block out of [${node.kindName}]`,
          })
          return
        }
      }

      for (const child of kids) visit(child)
    }

    visit(getVNextRootView(rev.syntax))
    return out
  },
}

export function defaultVNextOptimizationRules(): VNextOptimizationRule[] {
  return [
    mergeAdjacentVNextRule,
    dropRedundantNestingVNextRule,
    unwrapInvisibleColorVNextRule,
    dropEmptyTagsVNextRule,
    shortenHexVNextRule,
  ]
}

export function allVNextOptimizationRules(): VNextOptimizationRule[] {
  return [
    ...defaultVNextOptimizationRules(),
    flattenOsuNestingVNextRule,
    reorderWrappersVNextRule,
  ]
}

// ─── Optimizer Runners ───────────────────────────────────────────────────────

function buildRuleStats(
  accepted: readonly VNextPlannedEdit[],
  rules: readonly VNextOptimizationRule[],
): VNextRuleStat[] {
  const labels = new Map(rules.map((r) => [r.id, r.label]))
  const totals = new Map<string, { edits: number; savedChars: number }>()
  for (const edit of accepted) {
    const cur = totals.get(edit.ruleId) ?? { edits: 0, savedChars: 0 }
    cur.edits++
    cur.savedChars += edit.end - edit.start - edit.insertedText.length
    totals.set(edit.ruleId, cur)
  }
  return [...totals.entries()]
    .map(([ruleId, stat]) => ({
      ruleId,
      label: labels.get(ruleId) ?? ruleId,
      edits: stat.edits,
      savedChars: stat.savedChars,
    }))
    .sort((a, b) => b.savedChars - a.savedChars || a.ruleId.localeCompare(b.ruleId))
}

/** Runs ONE conflict-arbitrated optimization pass natively over `rev`. */
export function optimizeRevision(
  rev: VNextDocumentRevision,
  options: VNextOptimizeOptions = {},
): VNextOptimizationResult {
  const rules = options.rules ?? defaultVNextOptimizationRules()
  const proposed: VNextPlannedEdit[] = []
  for (const rule of rules) {
    for (const edit of rule.run(rev)) proposed.push(edit)
  }

  const origLen = rev.source.utf16Length
  const resolution = resolveVNextEditPlan(proposed, origLen)
  const plan = createEditPlan(rev, resolution.accepted, {
    label: 'Optimize BBCode',
    origin: 'optimize',
  })

  const nextRev = resolution.accepted.length === 0 ? rev : applyEditPlanToRevision(rev, plan)
  let cachedOutput: string | undefined

  return {
    baseRevision: rev,
    revision: nextRev,
    plan,
    resolution,
    edits: resolution.accepted,
    get output(): string {
      if (cachedOutput === undefined) {
        cachedOutput = nextRev.source.slice(0, nextRev.source.utf16Length)
      }
      return cachedOutput
    },
    savedChars: origLen - nextRev.source.utf16Length,
    stats: buildRuleStats(resolution.accepted, rules),
  }
}

/**
 * Runs cursor-native optimization passes until fixpoint (bounded by `maxPasses`),
 * folding every pass into ONE atomic `VNextEditPlan` against `rev`.
 */
export function optimizeRevisionFully(
  rev: VNextDocumentRevision,
  options: VNextOptimizeOptions = {},
  maxPasses = 8,
): VNextFixpointOptimizationResult {
  const totals = new Map<string, VNextRuleStat>()
  const passEdits: (readonly Utf16Edit[])[] = []
  let current = rev
  let passes = 0

  for (let i = 0; i < maxPasses; i++) {
    const pass = optimizeRevision(current, options)
    if (pass.plan.edits.length === 0) break
    passes++
    passEdits.push(pass.plan.edits)
    current = pass.revision
    for (const stat of pass.stats) {
      const prev = totals.get(stat.ruleId)
      totals.set(
        stat.ruleId,
        prev
          ? { ...prev, edits: prev.edits + stat.edits, savedChars: prev.savedChars + stat.savedChars }
          : stat,
      )
    }
  }

  let composedEdits: readonly Utf16Edit[]
  if (passEdits.length === 0) {
    composedEdits = []
  } else if (passEdits.length === 1) {
    composedEdits = passEdits[0]
  } else {
    const originalSource = rev.source.slice(0, rev.source.utf16Length)
    composedEdits = composeUtf16EditPasses(originalSource, passEdits)
  }

  const plan = createEditPlan(rev, composedEdits, {
    label: 'Optimize BBCode (fixpoint)',
    origin: 'optimize',
  })
  let cachedOutput: string | undefined

  return {
    baseRevision: rev,
    revision: current,
    plan,
    edits: plan.edits,
    get output(): string {
      if (cachedOutput === undefined) {
        cachedOutput = current.source.slice(0, current.source.utf16Length)
      }
      return cachedOutput
    },
    savedChars: rev.source.utf16Length - current.source.utf16Length,
    stats: [...totals.values()].sort((a, b) => b.savedChars - a.savedChars || a.ruleId.localeCompare(b.ruleId)),
    passes,
  }
}

// ─── Cursor-Native Nesting Repair ────────────────────────────────────────────

export interface VNextOrphanCloser {
  readonly tag: string
  readonly start: Utf16Offset
  readonly end: Utf16Offset
}

export interface VNextUnclosedOpener {
  readonly tag: string
  readonly at: Utf16Offset
}

export interface VNextNestingRepairResult {
  readonly plan: VNextEditPlan
  readonly edits: readonly Utf16Edit[]
  readonly orphans: readonly VNextOrphanCloser[]
  readonly unclosed: readonly VNextUnclosedOpener[]
  readonly hasChanges: boolean
  readonly source: string
}

const ORPHAN_CLOSER_RE = /^\[\/([a-zA-Z][a-zA-Z0-9_-]*)\]$/
const OPEN_TAG_NAME_RE = /^\[([a-zA-Z][a-zA-Z0-9_-]*)/
const NO_CLOSE_REQUIRED_KINDS = new Set([
  'document',
  'root',
  'paragraph',
  'text',
  'spacing',
  'empty_line',
  'list_item',
  'separator',
  'hr',
  'discarded_tag',
  'discarded_box_close',
  'osu_icon',
  'flag',
  'autolink',
  'divider',
  'error',
])

/**
 * Repairs BBCode nesting directly over `VNextSyntaxSnapshot` without touching
 * unrelated bytes:
 *  - deletes orphan closing tags (`discarded_tag` or stray `[/tag]` text outside `[code]`);
 *  - inserts missing `[/tag]` closers for unclosed openers at the parser's auto-close boundary.
 */
export function repairRevisionNesting(rev: VNextDocumentRevision): VNextNestingRepairResult {
  const syntax = rev.syntax
  if ((syntax.root.extFlagsMask & REPAIR_EXT_MASK) === 0) {
    const plan = createEditPlan(rev, [], {
      label: 'Repair BBCode nesting',
      origin: 'repair',
    })
    let cachedSource: string | undefined
    return {
      plan,
      edits: plan.edits,
      orphans: EMPTY_ORPHANS,
      unclosed: EMPTY_UNCLOSED,
      hasChanges: false,
      get source(): string {
        if (cachedSource === undefined) {
          cachedSource = rev.source.slice(0, rev.source.utf16Length)
        }
        return cachedSource
      },
    }
  }

  const orphans: VNextOrphanCloser[] = []
  const unclosed: VNextUnclosedOpener[] = []
  const source = rev.source
  const kinds = syntax.kinds

  const walkChunk = (chunk: VNextSyntaxChunk, baseOffset: number): void => {
    const cols = readChunkColumnsInternal(chunk)
    const { kindIds, startDelta, width, leading, trailing, subtreeSize } = cols
    const n = chunk.rowCount
    for (let i = 0; i < n; ) {
      const kid = kindIds[i]
      if (kid === VNEXT_KIND_CODE || kid === VNEXT_KIND_INLINE_CODE) {
        i += subtreeSize[i]
        continue
      }
      if (kid === VNEXT_KIND_DISCARDED_TAG || kid === VNEXT_KIND_DISCARDED_BOX_CLOSE) {
        const s = baseOffset + startDelta[i]
        const e = s + width[i]
        const text = source.slice(s, e)
        const m = ORPHAN_CLOSER_RE.exec(text)
        if (m) orphans.push({ tag: m[1].toLowerCase(), start: s, end: e })
        i += subtreeSize[i]
        continue
      }
      if (kid === VNEXT_KIND_TEXT) {
        const w = width[i]
        if (w >= 4) {
          const s = baseOffset + startDelta[i]
          const e = s + w
          if (
            source.reader.charCodeAt(s) === 91 /* [ */ &&
            source.reader.charCodeAt(s + 1) === 47 /* / */ &&
            source.reader.charCodeAt(e - 1) === 93 /* ] */
          ) {
            const text = source.slice(s, e)
            const m = ORPHAN_CLOSER_RE.exec(text)
            if (m) orphans.push({ tag: m[1].toLowerCase(), start: s, end: e })
          }
        }
        i++
        continue
      }
      const lead = leading[i]
      if (lead > 0 && trailing[i] === 0) {
        const kindName = kinds[kid] ?? 'custom'
        if (!NO_CLOSE_REQUIRED_KINDS.has(kindName)) {
          const s = baseOffset + startDelta[i]
          const openSlice = source.slice(s, s + lead)
          const m = OPEN_TAG_NAME_RE.exec(openSlice)
          if (m) unclosed.push({ tag: m[1].toLowerCase(), at: s + width[i] })
        }
      }
      i++
    }
  }

  const walkBranch = (branch: VNextChildBranch, baseOffset: number): void => {
    if ((branch.extFlagsMask & REPAIR_EXT_MASK) === 0) return
    let off = baseOffset
    const children = branch.children
    for (let i = 0; i < children.length; i++) {
      const item = children[i]
      if ((item.extFlagsMask & REPAIR_EXT_MASK) !== 0) {
        if (item.kind === 'chunk') {
          walkChunk(item, off)
        } else if (item.kind === 'branch') {
          walkBranch(item, off)
        } else {
          walkContainer(item, off)
        }
      }
      off += item.utf16Width
    }
  }

  const walkContainer = (container: VNextContainerNode, baseOffset: number): void => {
    const kid = container.kindId
    if (kid === VNEXT_KIND_CODE || kid === VNEXT_KIND_INLINE_CODE) return
    if (container.leading > 0 && container.trailing === 0) {
      const kindName = kinds[kid] ?? 'custom'
      if (!NO_CLOSE_REQUIRED_KINDS.has(kindName)) {
        const openSlice = source.slice(baseOffset, baseOffset + container.leading)
        const m = OPEN_TAG_NAME_RE.exec(openSlice)
        if (m) unclosed.push({ tag: m[1].toLowerCase(), at: baseOffset + container.utf16Width })
      }
    }
    if ((container.body.extFlagsMask & REPAIR_EXT_MASK) !== 0) {
      walkBranch(container.body, baseOffset + container.leading)
    }
  }

  walkBranch(syntax.root.body, 0)

  // Group insertions at the same offset in LIFO order (innermost closes first)
  const insertAt = new Map<number, string[]>()
  for (let i = unclosed.length - 1; i >= 0; i--) {
    const u = unclosed[i]
    const arr = insertAt.get(u.at)
    const closer = `[/${u.tag}]`
    if (arr) arr.push(closer)
    else insertAt.set(u.at, [closer])
  }

  const rawEdits: Utf16Edit[] = [
    ...orphans.map((o) => ({ start: o.start, end: o.end, insertedText: '' })),
    ...[...insertAt.entries()].map(([at, closers]) => ({
      start: at,
      end: at,
      insertedText: closers.join(''),
    })),
  ]

  const plan = createEditPlan(rev, rawEdits, {
    label: 'Repair BBCode nesting',
    origin: 'repair',
  })

  let cachedSource: string | undefined

  return {
    plan,
    edits: plan.edits,
    orphans,
    unclosed,
    hasChanges: plan.edits.length > 0,
    get source(): string {
      if (cachedSource === undefined) {
        const origSource = rev.source.slice(0, rev.source.utf16Length)
        cachedSource = plan.edits.length === 0 ? origSource : applyUtf16EditsToString(origSource, plan.edits)
      }
      return cachedSource
    },
  }
}

// ─── Cursor-Native Deterministic Formatter ───────────────────────────────────

export interface VNextFormatOptions {
  /** Put a blank line before every block-opening tag. Default: false. */
  readonly blockNewlines?: boolean
  /** Collapse runs of spaces/tabs outside tags and `[code]`. Default: false. */
  readonly normalizeInlineWhitespace?: boolean
  /** Collapse 3+ consecutive newlines to 2 (one blank line) outside `[code]`. Default: false. */
  readonly collapseEmptyLines?: boolean
  /** Export via `exportVNextBBCode` before applying whitespace transforms. Default: true. */
  readonly canonicalizeTags?: boolean
}

const CODE_OPEN_AT = /\[code(?:=[^\]]*)?\]/iy
const CODE_OPEN_INLINE = /\[code(?:=[^\]]*)?\]/gi
const CODE_CLOSE_INLINE = /\[\/code\]/gi
const BLOCK_TAG_AT =
  /\[(heading|list|quote|code|notice|wnotice|spoilerbox|box|boxw|centre|center|right|left|align|imagemap|tables|gallery|columns|separator|scroll|container|effect|anim|style|svg)(?:=|\])/iy

function matchAt(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index
  const m = pattern.exec(text)
  return m === null ? null : m[0]
}

function collapseEmptyLinesText(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let inCode = false
  let prevBlank = false

  for (const line of lines) {
    if (inCode) {
      out.push(line)
      if (/\[\/code\]/i.test(line)) inCode = false
      continue
    }
    if (line.trim() === '') {
      if (!prevBlank) out.push(line)
      prevBlank = true
      continue
    }
    out.push(line)
    prevBlank = false
    if (/\[code(?:=|\])/i.test(line) && !/\[\/code\]/i.test(line)) inCode = true
  }
  return out.join('\n')
}

function collapseSpacesOutsideTags(line: string): string {
  if (line.indexOf('\t') === -1 && line.indexOf('  ') === -1) return line
  const out: string[] = []
  let bracket = 0
  let prevSpace = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '[') bracket++
    else if (ch === ']' && bracket > 0) bracket--
    if (bracket === 0 && (ch === ' ' || ch === '\t')) {
      if (prevSpace) continue
      prevSpace = true
      out.push(' ')
      continue
    }
    prevSpace = false
    out.push(ch)
  }
  return out.join('')
}

function normalizeInlineWhitespaceText(text: string): string {
  const lines = text.split('\n')
  let inCode = false
  const out: string[] = []

  for (const line of lines) {
    if (inCode) {
      out.push(line)
      if (/\[\/code\]/i.test(line)) inCode = false
      continue
    }
    const parts: string[] = []
    let at = 0
    while (at < line.length) {
      CODE_OPEN_INLINE.lastIndex = at
      const open = CODE_OPEN_INLINE.exec(line)
      if (open === null) {
        parts.push(collapseSpacesOutsideTags(line.slice(at)))
        break
      }
      parts.push(collapseSpacesOutsideTags(line.slice(at, open.index)))
      const afterOpen = open.index + open[0].length
      CODE_CLOSE_INLINE.lastIndex = afterOpen
      const close = CODE_CLOSE_INLINE.exec(line)
      if (close === null) {
        parts.push(line.slice(open.index))
        inCode = true
        break
      }
      const end = close.index + close[0].length
      parts.push(line.slice(open.index, end))
      at = end
    }
    out.push(parts.join(''))
  }
  return out.join('\n')
}

function ensureBlockNewlinesText(text: string): string {
  const parts: string[] = []
  let inCode = false
  let trailingBreaks = 0

  const append = (chunk: string): void => {
    if (chunk === '') return
    parts.push(chunk)
    if (chunk.endsWith('\n\n')) trailingBreaks = 2
    else if (chunk.endsWith('\n')) trailingBreaks = Math.min(2, trailingBreaks + 1)
    else trailingBreaks = 0
  }

  let i = 0
  while (i < text.length) {
    if (inCode) {
      CODE_CLOSE_INLINE.lastIndex = i
      const close = CODE_CLOSE_INLINE.exec(text)
      if (close === null) {
        append(text.slice(i))
        break
      }
      const end = close.index + close[0].length
      append(text.slice(i, end))
      i = end
      inCode = false
      continue
    }

    const next = text.indexOf('[', i)
    if (next === -1) {
      append(text.slice(i))
      break
    }
    append(text.slice(i, next))

    const open = matchAt(CODE_OPEN_AT, text, next)
    if (open !== null) {
      append(open)
      i = next + open.length
      inCode = true
      continue
    }
    if (matchAt(BLOCK_TAG_AT, text, next) !== null && parts.length > 0 && trailingBreaks < 2) {
      append(trailingBreaks === 0 ? '\n\n' : '\n')
    }

    let depth = 0
    let j = next
    for (; j < text.length; j++) {
      const ch = text[j]
      if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) {
          j++
          break
        }
      }
    }
    append(text.slice(next, j))
    i = j
  }
  return parts.join('')
}

/** Formats a `VNextDocumentRevision` deterministically, keeping `[code]` opaque. */
export function formatRevision(
  rev: VNextDocumentRevision,
  options: VNextFormatOptions = {},
): string {
  let out =
    options.canonicalizeTags === false
      ? rev.source.slice(0, rev.source.utf16Length)
      : exportVNextBBCode(rev.syntax, rev.source)

  if (options.collapseEmptyLines === true) out = collapseEmptyLinesText(out)
  if (options.normalizeInlineWhitespace === true) out = normalizeInlineWhitespaceText(out)
  if (options.blockNewlines === true) out = ensureBlockNewlinesText(out)
  return out
}

/** Returns a minimal `VNextEditPlan` transforming `rev` into its formatted representation. */
export function formatRevisionPlan(
  rev: VNextDocumentRevision,
  options: VNextFormatOptions = {},
): VNextEditPlan {
  const original = rev.source.slice(0, rev.source.utf16Length)
  const formatted = formatRevision(rev, options)
  const region = changedUtf16Region(original, formatted)
  if (!region) {
    return createEditPlan(rev, [], { label: 'Format BBCode', origin: 'format' })
  }
  return createEditPlan(
    rev,
    [{
      start: region.oldStart,
      end: region.oldEnd,
      insertedText: formatted.slice(region.oldStart, region.newEnd),
    }],
    { label: 'Format BBCode', origin: 'format' },
  )
}
