import { compileNativeResidentSyntax, type ResidentSyntax } from '../Syntax/ResidentSyntax'
import { parseNativeBBCode } from './NativeBBCodeSyntax'

/** A title slot uses the ordinary, ungrouped fragment grammar. */
export function residentTitleSyntax(raw: string, cache: Map<string, ResidentSyntax>): ResidentSyntax {
  const cached = cache.get(raw)
  if (cached) return cached
  const { arena, root } = parseNativeBBCode(raw, { normalizeParagraphs: false })
  const syntax = compileNativeResidentSyntax(arena, root)
  if (raw.length <= 2048 && cache.size < 128) cache.set(raw, syntax)
  return syntax
}
