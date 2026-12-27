import { sanitizeColor } from '../Syntax/nodeAttr'
import { resolveTokenValue, type TokenResolverFn } from '../Tokens'

const BOX_TITLE_ACCENT_RE = /:(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3}|\$[a-zA-Z0-9_-]+)$/

/**
 * `[box=Title:#hex]`: a title and its colour, written together. It is Miliastry's
 * shorthand for `[box=[color=#hex]Title[/color]]`, which is how it is published.
 */
export function splitBoxAccent(
  title: string,
  resolveToken: TokenResolverFn | null | undefined,
): { readonly title: string; readonly color: string } | null {
  const match = BOX_TITLE_ACCENT_RE.exec(title)
  if (match === null) return null
  const color = sanitizeColor(resolveToken ? resolveTokenValue(match[1], resolveToken) ?? match[1] : match[1])
  return color ? { title: title.slice(0, match.index), color } : null
}
