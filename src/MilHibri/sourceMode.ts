// ── Source mode ────────────────────────────────────────────────────

/**
 * The tags osu! itself knows, exactly as `osuPairing` spells them. A document
 * made only of these is BBCode, and must go through the BBCode engine so it
 * inherits every measured osu! rule (lazy pairing, div-count closing, the
 * `[box=]` empty title, newline budgets, …) instead of the Markdown rules
 * that were written for prose.
 */
const OSU_BBCODE_TAGS = new Set([
  'b', 'i', 'u', 's', 'strike', 'spoiler', 'notice', 'centre', 'left', 'right',
  'color', 'size', 'heading', 'audio', 'profile', 'email', 'url', 'youtube',
  'imagemap', 'c', 'code', 'img', 'box', 'spoilerbox', 'quote', 'list',
])

/**
 * Tags that only exist in Miliastry/Lyne. Their presence means the source is
 * not pure osu! BBCode: the Markdown importer has to run to understand them.
 */
const MILIASTRY_ONLY_TAGS = new Set([
  'neon', 'glow', 'outline', 'shimmer', 'ghost', 'rainbow', 'fire', 'ice',
  'emboss', 'engrave', 'typewriter', 'wave', 'sparkle', 'glitch', 'levitate',
  'pulse', 'bounce', 'shake', 'fade-in', 'fade-out', 'card', 'glass',
  'neon-box', 'neonbox', 'square', 'circle', 'stack', 'flex', 'grid', 'middle',
  'columns', 'tables', 'row', 'th', 'col', 'scroll', 'effect', 'anim',
  'container', 'raw', 'noparse', 'plain', 'boxw', 'align', 'font', 'gradient',
  'group', 'svg', 'image', 'video', 'separator', 'hr', 'br',
])

const OPENING_TAG = /\[([a-z][a-z0-9_-]*)(?:[= \t][^\]]*)?\]/gi

function tagNames(source: string): string[] {
  const out: string[] = []
  OPENING_TAG.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = OPENING_TAG.exec(source)) !== null) out.push(match[1].toLowerCase())
  return out
}

/**
 * A Markdown link, not a BBCode tag followed by prose in parentheses.
 *
 * `[color=#fff](note)` is BBCode; `[Beatmap](https://osu.ppy.sh/b/1)` is a
 * Markdown link. The label of a BBCode opener starts with a tag name, so that
 * is what decides. Quasar's tag vocabulary is shared with the sets above.
 */
function hasMarkdownLink(source: string): boolean {
  const link = /\[([^\]\n]+)\]\(([^)\n]+)\)/g
  let match: RegExpExecArray | null
  while ((match = link.exec(source)) !== null) {
    const label = match[1]
    const head = /^\/?([a-z][a-z0-9_-]*)/i.exec(label)?.[1]?.toLowerCase()
    // A known BBCode tag followed by parentheses is BBCode prose, not a
    // Markdown link: userpages are full of `[b](note)` and `[size](x)`.
    if (head && (OSU_BBCODE_TAGS.has(head) || MILIASTRY_ONLY_TAGS.has(head))) continue
    if (label.includes('[/')) continue
    return true
  }
  return false
}

/**
 * Markdown constructs that own a BLOCK, not just a span of prose.
 *
 * These make `prefersOsuBBCode` false, but they no longer force the Markdown
 * importer when an osu! tag is present: `usesBBCodeStructure` keeps the BBCode
 * engine and `rewriteMarkdownBlocks` translates them into its own tags.
 * Inline emphasis, links and inline code were already handled inside text runs.
 */
function hasMarkdownBlockExtension(source: string): boolean {
  return /^ {0,3}#{1,6} /m.test(source)
    || /^ {0,3}```/m.test(source)
    || /^ {0,3}:::/m.test(source)
    || /^ {0,3}>/m.test(source)
    || /^ {0,3}->.*<-[ \t]*$/m.test(source)
}

/** Markdown syntax the MilHibri importer renders as Markdown, not as prose. */
function hasMarkdownExtension(source: string): boolean {
  return hasMarkdownBlockExtension(source)
    || /\*\*[^*\n]+\*\*/.test(source)
    || /\+\+[^+\n]+\+\+/.test(source)
    || /~~[^~\n]+~~/.test(source)
    || /`[^`\n]+`/.test(source)
    || hasMarkdownLink(source)
}

/**
 * Markdown-only prose that the importer would render as structure. Counted
 * only when there is no osu! tag in the document: a userpage with `[centre]`
 * and a `- item` line is BBCode prose, and osu! publishes the dash literally.
 * A Markdown document with no BBCode at all keeps its lists and emphasis.
 */
function hasPlainMarkdown(source: string): boolean {
  return /^ {0,3}[-*+]\s+\S/m.test(source)
    || /^ {0,3}\d+\.\s+\S/m.test(source)
    || /^ {0,3}<[a-z][^>]*>/im.test(source)
    || /(?<!\*)\*[^*\n]+\*(?!\*)/.test(source)
    || /(?<!\w)_[^_\n]+_(?!\w)/.test(source)
}

/**
 * Whether the BBCode engine should parse this source instead of the Markdown
 * importer.
 *
 * The default assumption is Markdown-with-BBCode (the hybrid language). The
 * BBCode engine takes over only when ALL of these hold:
 *
 *  - it contains no Miliastry/Lyne-only tag (`[neon]`, `[card]`, …);
 *  - it contains no unambiguous Markdown extension (heading, fence, `:::`, a
 *    Markdown link, emphasis, inline code);
 *  - if it contains no osu! tag at all (plain prose), it also has no list or
 *    single-emphasis Markdown, which only the Markdown importer renders.
 *
 * Ambiguous prose (`- list-looking line`, `*emphasis*`, `#1`) is deliberately
 * NOT counted when the document already has an osu! tag. osu! userpages are
 * full of it, and treating it as Markdown is exactly what makes a pasted page
 * diverge. Plain prose without BBCode stays Markdown-first, so a Markdown-only
 * document keeps its lists and italics.
 */
export function prefersOsuBBCode(source: string): boolean {
  if (source === '') return false
  const tags = tagNames(source)
  if (tags.some((tag) => MILIASTRY_ONLY_TAGS.has(tag))) return false
  if (hasMarkdownExtension(source)) return false
  const hasOsuTag = tags.some((tag) => OSU_BBCODE_TAGS.has(tag))
  if (!hasOsuTag) return !hasPlainMarkdown(source)
  return true
}

/**
 * Whether the source takes the BBCode-structure + Markdown hybrid path.
 *
 * This is not `prefersOsuBBCode`: a document with `[box]` and `**bold**` is not
 * pure BBCode (the old predicate says false), but it is still a BBCode document
 * whose prose uses Markdown. The distinction is the whole point of the hybrid.
 *
 * A Markdown BLOCK no longer disqualifies the source. `rewriteMarkdownBlocks`
 * turns headings, fences, quotes, `:::` containers, callouts, arrows and
 * (Markdown-declared) lists into the BBCode tag with the same meaning before
 * the BBCode engine runs, so the block stack is still the measured osu! one and
 * Markdown blocks can nest inside `[box]`/`[notice]` instead of replacing them.
 */
export function usesBBCodeStructure(source: string): boolean {
  if (source === '') return false
  const tags = tagNames(source)
  if (tags.some((tag) => MILIASTRY_ONLY_TAGS.has(tag))) return false
  return tags.some((tag) => OSU_BBCODE_TAGS.has(tag))
}

