/**
 * What each tag can hold once osu! has published it. The buttons that write
 * tags and the linter read the same tables, so the editor never writes what it
 * would then warn about.
 */

const ALIGNMENTS: ReadonlySet<string> = new Set(['center', 'left', 'right', 'align'])

/** Blocks HTMLPurifier cannot leave inside `[b]`, `[i]`, `[u]`, `[s]`. An alignment is fine: osu! opens the format again in it. */
export const BLOCKS_CUT_BY_FORMAT: ReadonlySet<string> = new Set([
  'box', 'boxw', 'spoilerbox', 'quote', 'list', 'notice', 'heading', 'code', 'imagemap',
])
/** Blocks that end the `<span>` of `[color]`, `[size]`, `[spoiler]`, and the `<h2>` of `[heading]`. */
export const BLOCKS_CUT_BY_SPAN: ReadonlySet<string> = new Set([...BLOCKS_CUT_BY_FORMAT, 'center', 'left', 'right'])
/** What cannot be inside a link. */
export const BLOCKS_CUT_BY_LINK: ReadonlySet<string> = new Set([...BLOCKS_CUT_BY_FORMAT, 'profile'])

/** Tags osu! only reads when they open and close on one line. */
export const ONE_LINE_KINDS: ReadonlySet<string> = new Set(['heading', 'inline_code', 'url', 'email', 'audio', 'profile', 'video'])

/** Tags whose first closer ends the outer one: inside itself, the inner pair is printed as text. */
const NEVER_IN_ITSELF: ReadonlySet<string> = new Set([
  'center', 'left', 'right', 'notice', 'heading', 'code', 'inline_code', 'spoiler', 'url', 'email',
])

const CUT_BY: Readonly<Record<string, ReadonlySet<string>>> = {
  bold: BLOCKS_CUT_BY_FORMAT,
  italic: BLOCKS_CUT_BY_FORMAT,
  underline: BLOCKS_CUT_BY_FORMAT,
  strikethrough: BLOCKS_CUT_BY_FORMAT,
  color: BLOCKS_CUT_BY_SPAN,
  font_size: BLOCKS_CUT_BY_SPAN,
  spoiler: BLOCKS_CUT_BY_SPAN,
  heading: BLOCKS_CUT_BY_SPAN,
  url: BLOCKS_CUT_BY_LINK,
}

/** Whether a block of kind `block` ends the tag of kind `holder` it is written in. */
export function cutsHolder(holder: string, block: string): boolean {
  return CUT_BY[holder]?.has(block) === true
}

export function isOneLineKind(kind: string): boolean {
  return ONE_LINE_KINDS.has(kind)
}

export function canNestInItself(kind: string): boolean {
  return !NEVER_IN_ITSELF.has(kind)
}

/** Whether a new `added` takes the place of a `present` inside it: the same tag, or another alignment. */
export function replacesInside(added: string, present: string): boolean {
  if (ALIGNMENTS.has(added)) return ALIGNMENTS.has(present)
  return added === present && !canNestInItself(added)
}
