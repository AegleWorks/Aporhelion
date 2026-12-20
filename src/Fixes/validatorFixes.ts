/**
 * Quasar Lightbulb Engine — built-in validator fixes.
 *
 * The other half of the analyzer split: validators emit diagnostics carrying
 * `{ code, data, equivalenceKey }` and no longer embed fixes. Each entry here
 * rebuilds the exact `FixOperation[]` the validator used to inline, purely
 * from the diagnostic `data` plus the provider context — never by mutating.
 *
 * A provider with missing or misshapen `data` (a legacy diagnostic, a foreign
 * producer) returns `[]`: resolution proceeds by code alone and the host
 * simply offers nothing. Descriptions are the validator originals verbatim so
 * the app keeps translating by code with the engine text as fallback.
 */

import type { Diagnostic, FixOperation } from '../Types/diagnostics'
import {
  defineBuiltinCodeFix,
  resetCodeFixes,
  type CodeFixMeta,
} from './CodeFixRegistry'

interface NameRange { start: number; end: number }

function rangeOf(value: unknown): NameRange | null {
  if (typeof value !== 'object' || value === null) return null
  const { start, end } = value as { start: unknown; end: unknown }
  return typeof start === 'number' && typeof end === 'number'
    ? { start, end }
    : null
}

interface BuiltinFix {
  code: string
  meta: CodeFixMeta
  fix: (data: any) => FixOperation[]
}

const BUILTIN_FIXES: BuiltinFix[] = [
  {
    code: 'unknown-tag',
    meta: {
      isAutomatic: false,
      title: (d: Diagnostic) => {
        const data = (d.data ?? {}) as { tag?: string; suggestion?: string }
        return `Replace [${data.tag}] with [${data.suggestion}]`
      },
    },
    fix: (data) => {
      if (typeof data.suggestion !== 'string') return []
      const opener = rangeOf(data.openerName)
      const closer = rangeOf(data.closerName)
      if (!opener || !closer) return []
      return [
        { kind: 'replace_text', range: opener, newText: data.suggestion },
        { kind: 'replace_text', range: closer, newText: data.suggestion },
      ]
    },
  },
  {
    code: 'orphan-closing-tag',
    meta: {
      isAutomatic: false,
      title: (d: Diagnostic) =>
        `Delete [/${(d.data as { tag?: string } | undefined)?.tag}]`,
    },
    fix: (data) => {
      const range = rangeOf(data.range)
      return range ? [{ kind: 'delete_range', range }] : []
    },
  },
  {
    code: 'deprecated-tag',
    meta: {
      isAutomatic: true,
      title: (d: Diagnostic) => {
        const data = (d.data ?? {}) as { spelling?: string; replacement?: string }
        return `Replace [${data.spelling}] with [${data.replacement}]`
      },
    },
    fix: (data) => {
      const open = rangeOf(data.openRange)
      if (!open || typeof data.replacement !== 'string') return []
      const ops: FixOperation[] = [
        { kind: 'replace_text', range: open, newText: data.replacement },
      ]
      const close = rangeOf(data.closeRange)
      if (close) ops.push({ kind: 'replace_text', range: close, newText: data.replacement })
      return ops
    },
  },
  {
    code: 'osu-uppercase-tag',
    meta: {
      isAutomatic: true,
      title: (d: Diagnostic) => {
        const data = (d.data ?? {}) as { spelling?: string; replacement?: string }
        return `Replace [${data.spelling}] with [${data.replacement}]`
      },
    },
    fix: (data) => {
      const open = rangeOf(data.openRange)
      if (!open || typeof data.replacement !== 'string') return []
      const ops: FixOperation[] = [
        { kind: 'replace_text', range: open, newText: data.replacement },
      ]
      const close = rangeOf(data.closeRange)
      if (close) ops.push({ kind: 'replace_text', range: close, newText: data.replacement })
      return ops
    },
  },
  {
    code: 'empty-tag',
    meta: { title: 'Remove the empty tag', isAutomatic: true },
    fix: (data) => {
      const range = rangeOf(data.range)
      return range ? [{ kind: 'delete_range', range }] : []
    },
  },
  {
    code: 'unclosed-tag',
    meta: {
      isAutomatic: true,
      // Tags nested in each other and left open together all close at one
      // offset: one insertion, innermost closer first (`[/i][/b]`).
      mergeInsertions: 'innermost-first',
      title: (d: Diagnostic) =>
        `Insert [/${(d.data as { name?: string } | undefined)?.name}]`,
    },
    fix: (data) =>
      typeof data.name === 'string' && typeof data.position === 'number'
        ? [{ kind: 'insert_text', position: data.position, text: `[/${data.name}]` }]
        : [],
  },
  {
    code: 'crossed-tags',
    meta: {
      isAutomatic: false,
      title: (d: Diagnostic) =>
        `Move [/${(d.data as { tag?: string } | undefined)?.tag}] to where the tag actually closes`,
    },
    fix: (data) => {
      const closer = rangeOf(data.closerRange)
      if (typeof data.tag !== 'string' || typeof data.at !== 'number' || !closer) return []
      return [
        { kind: 'insert_text', position: data.at, text: `[/${data.tag}]` },
        { kind: 'delete_range', range: closer },
      ]
    },
  },
  {
    code: 'missing-url-protocol',
    meta: { title: 'Prefix the link with https://', isAutomatic: true },
    fix: (data) =>
      typeof data.position === 'number'
        ? [{ kind: 'insert_text', position: data.position, text: typeof data.text === 'string' ? data.text : 'https://' }]
        : [],
  },
  {
    code: 'empty-link',
    meta: {
      isAutomatic: false,
      title: (d: Diagnostic) =>
        `Use "${(d.data as { href?: string } | undefined)?.href}" as the link text`,
    },
    fix: (data) =>
      typeof data.href === 'string' && typeof data.position === 'number'
        ? [{ kind: 'insert_text', position: data.position, text: data.href }]
        : [],
  },
  {
    code: 'box-missing-equals',
    meta: { title: "Add '=' to [box]", isAutomatic: true },
    fix: (data) => {
      const range = rangeOf(data.range)
      return range ? [{ kind: 'replace_text', range, newText: '[box=]' }] : []
    },
  },
  {
    code: 'hash-before-token',
    meta: {
      // Manual: the colour starts to apply, so the render changes.
      isAutomatic: false,
      title: (d: Diagnostic) => `Use $${(d.data as { name?: string } | undefined)?.name ?? ''}`,
    },
    fix: (data) => {
      const range = rangeOf(data.range)
      return range ? [{ kind: 'delete_range', range }] : []
    },
  },
  {
    code: 'redundant-nesting',
    meta: {
      isAutomatic: false,
      title: (d: Diagnostic) =>
        `Unwrap the inner [${(d.data as { name?: string } | undefined)?.name}]`,
    },
    fix: (data) => {
      const open = rangeOf(data.openRange)
      const close = rangeOf(data.closeRange)
      // Both ends or nothing: half an unwrap leaves an orphan closing tag.
      return open && close
        ? [
            { kind: 'delete_range', range: open },
            { kind: 'delete_range', range: close },
          ]
        : []
    },
  },
  {
    code: 'url-markdown-link',
    meta: { title: 'Use the address the Markdown wrapped', isAutomatic: true },
    fix: (data) => {
      const range = rangeOf(data.range)
      return range && typeof data.url === 'string' ? [{ kind: 'replace_text', range, newText: data.url }] : []
    },
  },
  {
    code: 'unicode-url',
    meta: { title: 'Write the address in plain letters', isAutomatic: true },
    fix: (data) => {
      if (!Array.isArray(data.edits)) return []
      const ops: FixOperation[] = []
      for (const e of data.edits) {
        const range = rangeOf(e)
        if (!range || typeof e.text !== 'string') return []
        ops.push({ kind: 'replace_text', range, newText: e.text })
      }
      return ops
    },
  },
  {
    code: 'osu-titled-spoilerbox',
    meta: { title: 'Write it as [box=…]', isAutomatic: true },
    fix: (data) => {
      const open = rangeOf(data.open)
      const close = rangeOf(data.close)
      // Both ends or nothing: renaming one leaves the other orphaned.
      return open && close
        ? [
            { kind: 'replace_text', range: open, newText: '[box' },
            { kind: 'replace_text', range: close, newText: '[/box]' },
          ]
        : []
    },
  },
  {
    code: 'osu-nested-alignment',
    meta: { title: 'Unwrap the inner alignment tag', isAutomatic: false },
    fix: (data) => {
      const open = rangeOf(data.openRange)
      const close = rangeOf(data.closeRange)
      return open && close
        ? [
            { kind: 'delete_range', range: open },
            { kind: 'delete_range', range: close },
          ]
        : []
    },
  },
  {
    code: 'gradient-outlier',
    meta: {
      isAutomatic: false,
      title: (d: Diagnostic) => `Use ${(d.data as { color?: string } | undefined)?.color ?? 'the run colour'}`,
    },
    fix: (data) => {
      const range = rangeOf(data.range)
      return range && typeof data.color === 'string' ? [{ kind: 'replace_text', range, newText: data.color }] : []
    },
  },
  {
    code: 'collapsible-gradient',
    meta: { title: 'Collapse into [gradient]', isAutomatic: false },
    fix: (data) => {
      const range = rangeOf(data.range)
      return range && typeof data.replacementText === 'string'
        ? [{ kind: 'replace_text', range, newText: data.replacementText }]
        : []
    },
  },
]

let defined = false

/**
 * Make sure the built-in validator fixes are defined. Cheap after the first
 * call. Everything that resolves fixes by code on its own (Fix-All, the
 * lightbulb, `fixForDiagnostic`) calls it, so they work in a process where
 * nobody registered anything — Fix-All used to answer "nothing to fix" there.
 * It never touches a runtime override.
 */
export function ensureValidatorFixes(): void {
  if (defined) return
  defined = true
  for (const { code, meta, fix } of BUILTIN_FIXES) {
    defineBuiltinCodeFix(
      code,
      (diagnostic) => {
        // One guard here, not per-fix: every `fix` body below dereferences
        // `data.*` directly, so a diagnostic with no data (or a foreign one
        // whose `data` is not an object at all) must never reach it.
        const { data } = diagnostic
        if (typeof data !== 'object' || data === null) return []
        return fix(data)
      },
      meta,
    )
  }
}

/**
 * Put every built-in validator fix in force: defined, and not overridden or
 * hidden by a runtime registration. Idempotent — safe from each test file's
 * setup, where it restores what a test replaced or removed.
 */
export function registerValidatorFixes(): void {
  ensureValidatorFixes()
  resetCodeFixes(BUILTIN_FIXES.map(f => f.code))
}
