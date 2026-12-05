import { tagToNodeKind, type BBCodeDialect } from '../../BBCode/BBCodeToGreenNode'
import { scanBBCode } from '../../Lexer/BBCodeLexer'
import type { SourceReader } from '../../Source/EditedText'
import type { residentRowReader } from '../../Syntax/ResidentSyntax'

/** Closers belong to the title according to osu!'s case-sensitive tag pass. */
export function osuTitleClaimQuery(raw: string, dialect: BBCodeDialect) {
  const pending = new Map<string, number>()
  for (const token of scanBBCode(raw)) {
    if ((token.kind !== 'open' && token.kind !== 'close') || token.tag === '*') continue
    const name = token.start + (token.kind === 'close' ? 2 : 1)
    if (raw.slice(name, name + token.tag.length) !== token.tag) continue
    pending.set(token.tag, (pending.get(token.tag) ?? 0) + (token.kind === 'open' ? 1 : -1))
  }
  let remaining = 0
  const kinds = new Map<string, string>()
  for (const [name, count] of pending) {
    remaining += Math.max(count, 0)
    kinds.set(tagToNodeKind(name, dialect), name)
  }
  return {
    pending, remaining,
    tag(kind: string, text: string, hasChildren: boolean, trailing: number): string | undefined {
      if (kind === 'text' && !hasChildren) return /^\[\/([a-z0-9_-]+)\]$/.exec(text)?.[1]
      return trailing > 0 ? kinds.get(kind) : undefined
    },
  }
}

export class OsuTitleClaimQueries {
  private readonly titles = new Map<string, ReturnType<typeof osuTitleClaimQuery>>()

  constructor(private readonly dialect: BBCodeDialect) {}

  query(raw: string) {
    const cached = this.titles.get(raw)
    if (cached) return cached
    const query = osuTitleClaimQuery(raw, this.dialect)
    if (raw.length <= 2048 && this.titles.size < 128) this.titles.set(raw, query)
    return query
  }
}

export function residentOsuTitleClaims(
  start: number, size: number, read: ReturnType<typeof residentRowReader>, source: Pick<SourceReader, 'slice'>,
  query: ReturnType<typeof osuTitleClaimQuery>,
): Map<number, string> {
  const claims = new Map<number, string>()
  const left = new Map(query.pending)
  let remaining = query.remaining
  function visit(from: number, size: number): void {
    for (let row = from + 1; remaining > 0 && row < from + size;) {
      const entry = read(row)!
      if (entry.kind !== 'code') {
        if (entry.size > 1) visit(row, entry.size)
        const tag = query.tag(entry.kind, entry.kind === 'text' ? source.slice(entry.start, entry.start + entry.width) : '',
          entry.size > 1, entry.trailing)
        const count = tag === undefined ? 0 : left.get(tag) ?? 0
        if (tag !== undefined && count > 0) {
          left.set(tag, count - 1)
          claims.set(row, tag)
          remaining--
        }
      }
      row += entry.size
    }
  }
  visit(start, size)
  return claims
}
