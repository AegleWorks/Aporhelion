import type { BBCodeDialect } from '../BBCode/BBCodeToGreenNode'
import type { SourceReader } from '../Source/EditedText'
import type { TokenResolverFn } from '../Tokens'
import type { Diagnostic, DiagnosticCollection } from '../Types/diagnostics'
import { addDiagnostic } from '../Types/diagnostics'
import {
  findResidentSyntaxRow, residentAncestors, residentOccurrenceId, residentRowReader, residentRowsOfKinds, type ResidentSyntax,
} from '../Syntax/ResidentSyntax'

export interface ResidentValidationNode {
  readonly id: string
  readonly row: number
  readonly parentRow: number | undefined
  readonly kind: string
  readonly start: number
  readonly end: number
  readonly innerStart: number
  readonly innerEnd: number
  readonly subtreeSize: number
}

export interface ResidentValidationContext {
  readonly dialect: BBCodeDialect
  readonly source: SourceReader
  readonly resolveToken: TokenResolverFn | undefined
  node(row: number): ResidentValidationNode | undefined
  atOffset(offset: number): ResidentValidationNode | undefined
  ofKind(kind: string): Iterable<ResidentValidationNode>
  /** Immediate children in source order. Row addresses belong to this analysis revision. */
  children(row: number): Iterable<ResidentValidationNode>
  /** Nearest parent first. Moving an occurrence can change this traversal while preserving its id. */
  ancestors(row: number): Iterable<ResidentValidationNode>
}

export interface ResidentValidator {
  readonly code: string
  readonly kinds: readonly string[]
  /** Report source diagnostics. Use the document kind for a rule that runs once per revision. */
  validate(node: ResidentValidationNode, context: ResidentValidationContext): Diagnostic | readonly Diagnostic[] | null
}

export function validateResidentSyntax(
  syntax: ResidentSyntax, source: SourceReader, dialect: BBCodeDialect, resolveToken: TokenResolverFn | undefined,
  validators: Iterable<ResidentValidator>, out: DiagnosticCollection,
): void {
  const byKind = new Map<string, ResidentValidator[]>()
  for (const validator of validators) {
    for (const kind of new Set(validator.kinds)) {
      const group = byKind.get(kind)
      if (group) group.push(validator)
      else byKind.set(kind, [validator])
    }
  }
  if (byKind.size === 0) return
  const read = residentRowReader(syntax)
  const node = (row: number): ResidentValidationNode | undefined => {
    if (!Number.isSafeInteger(row)) return
    const entry = read(row)
    const id = entry && residentOccurrenceId(syntax, row)
    if (!entry || id === undefined) return
    const end = entry.start + entry.width
    return { id, row, parentRow: entry.parent, kind: entry.kind, start: entry.start, end,
      innerStart: entry.start + entry.leading, innerEnd: end - entry.trailing, subtreeSize: entry.size }
  }
  const context: ResidentValidationContext = {
    source, dialect, resolveToken, node,
    atOffset(offset) {
      const row = findResidentSyntaxRow(syntax, offset)
      return row === undefined ? undefined : node(row)
    },
    *ofKind(kind) {
      for (const row of residentRowsOfKinds(syntax, new Set([kind]))) {
        const match = node(row)
        if (match) yield match
      }
    },
    *children(row) {
      const entry = Number.isSafeInteger(row) ? read(row) : undefined
      if (!entry) return
      for (let child = row + 1; child < row + entry.size;) {
        const match = node(child)
        if (!match || match.subtreeSize < 1) return
        yield match
        child += match.subtreeSize
      }
    },
    *ancestors(row) {
      if (!Number.isSafeInteger(row)) return
      for (const parent of residentAncestors(read, row)) {
        const match = node(parent.row)
        if (match) yield match
      }
    },
  }
  for (const row of residentRowsOfKinds(syntax, new Set(byKind.keys()))) {
    const candidate = node(row)
    if (!candidate) continue
    for (const validator of byKind.get(candidate.kind) ?? []) {
      try {
        const verdict = validator.validate(candidate, context)
        if (!verdict) continue
        for (const diagnostic of Array.isArray(verdict) ? verdict : [verdict]) {
          addDiagnostic(out, diagnostic.range ? { ...diagnostic, range: { ...diagnostic.range } } : diagnostic)
        }
      } catch (error) {
        console.warn(`[DocumentEngine] Validator ${validator.code} error:`, error)
      }
    }
  }
}
