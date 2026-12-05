import type { BBCodeDialect } from '../../BBCode/BBCodeToGreenNode'
import type { SourceReader } from '../../Source/EditedText'
import { isResidentLiteral, residentRowReader, type ResidentSyntax } from '../../Syntax/ResidentSyntax'
import { residentOccurrenceNavigation } from '../../Syntax/OccurrenceNavigation'
import { OsuNewlines } from './OsuNewlines'

/** The same boundary rules over preorder rows, without opening a compatibility tree. */
export function residentOsuNewlines(
  syntax: ResidentSyntax, source: Pick<SourceReader, 'slice'>, dialect: BBCodeDialect,
  read = residentRowReader(syntax),
): OsuNewlines<number> {
  return new OsuNewlines(dialect, isResidentLiteral(syntax), residentOccurrenceNavigation(read, source), () => new Map())
}
