import type { Diagnostic, FixOperation } from '../Types/diagnostics'
import { defineBuiltinCodeFix, resetCodeFixes, type CodeFixMeta } from './CodeFixRegistry'

interface LinterFixDefinition {
  code: string
  meta: CodeFixMeta
  fix: (diagnostic: Diagnostic) => FixOperation[]
}

function linterData(diagnostic: Diagnostic): any {
  return diagnostic.data ?? {}
}

/**
 * The 4 builtin rules as `FixOperation[]` providers. The two structural rules
 * without a safe rewrite (`max-quote-depth`, `invalid-url-protocol`) register
 * empty providers on purpose: unwrapping a quote or rewriting an unsafe
 * scheme changes what the reader sees, so there is nothing automatic to offer
 * and the host stays silent for them.
 */
const LINTER_FIXES: LinterFixDefinition[] = [
  {
    code: 'no-nested-bold',
    meta: { title: 'Unwrap the inner tag', isAutomatic: false },
    fix: (diagnostic) => {
      const data = linterData(diagnostic)
      const open = data.openRange
      const close = data.closeRange
      if (!open || !close) return []
      return [
        { kind: 'delete_range', range: { start: open.start, end: open.end } },
        { kind: 'delete_range', range: { start: close.start, end: close.end } },
      ]
    },
  },
  {
    code: 'no-empty-tags',
    meta: { title: 'Remove the empty tag', isAutomatic: true },
    fix: (diagnostic) => {
      const range = linterData(diagnostic).range
      return range ? [{ kind: 'delete_range', range: { start: range.start, end: range.end } }] : []
    },
  },
  {
    code: 'max-quote-depth',
    meta: { title: 'Unwrap the quote', isAutomatic: false },
    fix: () => [],
  },
  {
    code: 'invalid-url-protocol',
    meta: { title: 'Fix the URL protocol', isAutomatic: false },
    fix: () => [],
  },
]

let lintFixesDefined = false

/**
 * Make sure the Linter's built-in providers are defined (see
 * `ensureValidatorFixes`). Never touches a runtime override.
 */
export function ensureLinterFixes(): void {
  if (lintFixesDefined) return
  lintFixesDefined = true
  for (const { code, meta, fix } of LINTER_FIXES) {
    defineBuiltinCodeFix(code, (diagnostic, _context) => fix(diagnostic), meta)
  }
}

/**
 * Put the Linter's built-in providers in force: defined, and not overridden
 * or hidden by a runtime registration. Idempotent.
 */
export function registerLinterFixes(): void {
  ensureLinterFixes()
  resetCodeFixes(LINTER_FIXES.map(f => f.code))
}
