/**
 * Text dividers: lines drawn with characters (`⊱ ───── ✦ ───── ⊰`).
 *
 * The one place that knows what a divider looks like. The editor's divider
 * panel composes and re-opens them with this grammar, and anything that reads
 * a page for its words (naming a file) uses it to pass over them.
 *
 *     ⊱  ─────  ✦  ─────  ⊰
 *    cap  fill  centre fill cap
 *
 * The right half is the left half mirrored (`⊱` → `⊰`) or repeated as is.
 * `parseDividerBody` returns parts whose `composeDividerBody` is the input,
 * byte for byte, or nothing.
 */

/** Pairs that face each other: the right cap is the left one turned around. */
const MIRROR_PAIRS: readonly (readonly [string, string])[] = [
  ['༺', '༻'], ['꧁', '꧂'], ['╔', '╗'], ['╚', '╝'], ['╭', '╮'], ['╰', '╯'], ['┌', '┐'], ['└', '┘'],
  ['┏', '┓'], ['┗', '┛'], ['╒', '╕'], ['╓', '╖'], ['╘', '╛'], ['╙', '╜'], ['├', '┤'], ['╠', '╣'],
  ['【', '】'], ['『', '』'], ['「', '」'], ['〖', '〗'], ['〈', '〉'], ['《', '》'], ['〔', '〕'], ['〘', '〙'],
  ['⟦', '⟧'], ['⟨', '⟩'], ['⟪', '⟫'], ['⦃', '⦄'], ['⦅', '⦆'], ['⊱', '⊰'], ['«', '»'], ['‹', '›'],
  ['❮', '❯'], ['❰', '❱'], ['❨', '❩'], ['❪', '❫'], ['❬', '❭'], ['❲', '❳'], ['❴', '❵'],
  ['◄', '►'], ['◀', '▶'], ['◁', '▷'], ['◂', '▸'], ['←', '→'], ['⟵', '⟶'], ['↢', '↣'],
  ['⋘', '⋙'], ['≪', '≫'], ['⊂', '⊃'], ['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'],
  ['/', '\\'], ['╱', '╲'], ['◢', '◣'], ['◥', '◤'], ['◖', '◗'], ['ʚ', 'ɞ'], ['୨', '୧'], ['︵', '︵'],
]

const MIRROR = new Map<string, string>()
for (const [a, b] of MIRROR_PAIRS) {
  MIRROR.set(a, b)
  MIRROR.set(b, a)
}

/**
 * Whether turning a glyph never changes its length in UTF-16 units. It holds
 * for every pair above, and it is what lets `readHalf` find the middle of a
 * line by arithmetic before it pays for a mirror.
 */
const MIRROR_KEEPS_LENGTH = MIRROR_PAIRS.every(([a, b]) => a.length === b.length)

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

/** User-perceived characters: a ZWJ emoji or a combining mark stays whole. */
export function graphemes(text: string): string[] {
  if (!segmenter) return Array.from(text)
  return Array.from(segmenter.segment(text), s => s.segment)
}

/**
 * `graphemes(text).length`, but it stops counting past `limit`: a caller
 * that only needs "more than N" must not segment a whole long line.
 */
function graphemeCountUpTo(text: string, limit: number): number {
  const parts: Iterator<unknown> = segmenter
    ? segmenter.segment(text)[Symbol.iterator]()
    : text[Symbol.iterator]()
  let count = 0
  while (count <= limit && !parts.next().done) count++
  return count
}

/** The text as seen in a mirror: order reversed, facing glyphs turned. */
export function mirrorText(text: string): string {
  return graphemes(text).reverse().map(g => MIRROR.get(g) ?? g).join('')
}

/** The space around the centre: none, one or two spaces, or one ideographic space. */
export type DividerGap = 0 | 1 | 2 | 3

const DIVIDER_GAP_TEXT: Readonly<Record<DividerGap, string>> = { 0: '', 1: ' ', 2: '  ', 3: '　' }

export interface Divider {
  /** The left cap; may be empty. */
  left: string
  /** The unit repeated on each side; never empty. May be several glyphs (`┈•`). */
  fill: string
  /** The ornament in the middle; may be empty. */
  center: string
  /** How many times `fill` repeats on each side. */
  count: number
  /** Whether the right half is the left one mirrored, or repeated as is. */
  mirror: boolean
  gap: DividerGap
}

export function composeDividerBody(d: Divider): string {
  const side = d.fill.repeat(Math.max(1, d.count))
  const pad = DIVIDER_GAP_TEXT[d.gap]
  const middle = d.center ? `${pad}${d.center}${pad}` : ''
  const right = d.mirror ? `${mirrorText(side)}${mirrorText(d.left)}` : `${side}${d.left}`
  return `${d.left}${side}${middle}${right}`
}

// ── Reading back ─────────────────────────────────────────────────────────

/** A fill unit is ornament, never words: no letters, digits or spaces in it. */
const WORDISH = /[\p{L}\p{N}\s[\]]/u

const MAX_CAP = 3
const MAX_UNIT = 4
const MAX_CENTER = 4

/** Lines longer than this are text, not dividers, and are not segmented. */
export const MAX_DIVIDER_BODY = 600

function matchesGap(middle: string): { gap: DividerGap; center: string } | null {
  if (middle === '') return { gap: 0, center: '' }
  // Widest pad first, so `✦` between two spaces is gap 1, not a centre ` ✦ `.
  for (const gap of [3, 2, 1, 0] as const) {
    const pad = DIVIDER_GAP_TEXT[gap]
    if (middle.length <= pad.length * 2) continue
    if (!middle.startsWith(pad) || !middle.endsWith(pad)) continue
    const center = middle.slice(pad.length, middle.length - pad.length)
    // `parseDividerBody` offers one middle per candidate count, most of them long:
    // cheapest test first. Whitespace is BMP, so a leading or trailing space
    // is one code unit.
    if (/\s/.test(center[0]) || /\s/.test(center[center.length - 1])) continue
    // Words in the middle make a heading, not a divider. ASCII only, as in
    // the editor's own line scan: `୨♡୧` and `ι` are ornaments that happen to be
    // letters or digits in their own scripts.
    if (/[A-Za-z0-9]/.test(center)) continue
    // A grapheme is at least one code unit, so a short centre needs no segmenter.
    if (center.length > MAX_CENTER && graphemeCountUpTo(center, MAX_CENTER) > MAX_CENTER) continue
    return { gap, center }
  }
  return null
}

/**
 * The parts of a divider body, or `null` when the text does not have that
 * shape. The result always composes back to `text` exactly.
 *
 * Among the readings that fit, the one with the most fill wins: `═══════`
 * is seven fills, not a cap and six.
 */
export function parseDividerBody(text: string): Divider | null {
  if (text.length < 3 || text.length > MAX_DIVIDER_BODY) return null
  const g = graphemes(text)
  if (g.length < 3) return null
  // `g.join('')` is `text`: segmenting splits a string, it never rewrites it.

  let best: Divider | null = null
  let bestFill = 0

  for (let capLen = 0; capLen <= MAX_CAP; capLen++) {
    const left = g.slice(0, capLen).join('')
    if (/\s/.test(left)) break
    for (let unitLen = 1; unitLen <= MAX_UNIT; unitLen++) {
      if (capLen + unitLen > g.length) break
      const unitParts = g.slice(capLen, capLen + unitLen)
      const fill = unitParts.join('')
      if (WORDISH.test(fill)) continue

      let repeats = 0
      while (g.slice(capLen + repeats * unitLen, capLen + (repeats + 1) * unitLen).join('') === fill) repeats++

      for (let count = repeats; count >= 1; count--) {
        if (count * unitLen * 2 <= bestFill) break
        for (const mirror of [true, false]) {
          const candidate = readHalf(text, left, fill, count, mirror)
          if (candidate) {
            best = candidate
            bestFill = count * unitLen * 2
            break
          }
        }
        if (best && bestFill === count * unitLen * 2) break
      }
    }
  }

  // A divider is mostly fill: two glyphs of it at least, and no less than half the line.
  if (!best || bestFill < 2 || bestFill * 2 < g.length) return null
  return best
}

/**
 * The divider whose left half is `left` + `count` fills, if `text` is one.
 *
 * `parseDividerBody` asks this for every count from the longest run down, so it must
 * be cheap when the answer is no. Mirroring segments the text into graphemes,
 * and doing it first made a long line of symbols quadratic: 450 ms of a
 * 547 KB document's open went to segmenting the same run once per count. The
 * right half is exactly as long as the left (mirroring swaps glyphs of equal
 * length), so the middle is found by arithmetic and checked first; the mirror
 * is built only for a candidate that already has a valid middle. Same answers,
 * in the same order.
 */
function readHalf(
  text: string,
  left: string,
  fill: string,
  count: number,
  mirror: boolean,
): Divider | null {
  const half = left.length + fill.length * count
  const halfText = () => {
    const side = fill.repeat(count)
    return mirror ? `${mirrorText(side)}${mirrorText(left)}` : `${side}${left}`
  }
  let middle: string
  let rightHalf: string | null = null
  if (MIRROR_KEEPS_LENGTH) {
    if (half * 2 > text.length) return null
    middle = text.slice(half, text.length - half)
  } else {
    rightHalf = halfText()
    const rest = text.slice(half)
    if (!rest.endsWith(rightHalf)) return null
    middle = rest.slice(0, rest.length - rightHalf.length)
  }
  const centre = matchesGap(middle)
  if (!centre) return null
  rightHalf ??= halfText()
  if (!text.endsWith(rightHalf)) return null
  const divider: Divider = { left, fill, center: centre.center, count, mirror, gap: centre.gap }
  return composeDividerBody(divider) === text ? divider : null
}


// ── Telling a divider from words ─────────────────────────────────────────

/** Letters and digits together, with the marks they carry; `Ⓛⓤⓝⓐ` and `🄻🅄` are letters too. */
const TOKEN = /[\p{L}\p{M}\p{N}Ⓐ-ⓩ🄰-🆉]+/gu

/** What a title is written in even one character at a time, styled alphabets (`𝓛𝓾𝓷𝓪`) included. */
const PLAIN = /[0-9０-９A-Za-zÀ-ɏⒶ-ⓩ🄰-🆉\u{1D400}-\u{1D7FF}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/** Half-width kana marks and iteration signs: `･ﾟ✧` is a sparkle, not Japanese. */
const KANA_MARKS = /[ﾞﾟ゛゜ー〆々ゝゞヽヾ]/gu

/** Letters nobody writes a page in: `𓆩♡𓆪` and `𓂃𓈒𓏸` are drawings. */
const DRAWN = /[\p{Script=Egyptian_Hieroglyphs}\p{Script=Linear_A}\p{Script=Linear_B}\p{Script=Cuneiform}]/gu

/** The equalizer `ılı.lıllılı.ıllı`: only strokes, and at least one dotless. */
const EQUALIZER = /^(?=.*ı)[ıilI]+$/u

/**
 * Whether a run of letters is something to read. Ornaments borrow letters
 * from many scripts (`୨♡୧`, `ʚɞ`, `ﺤ`), one or two at a time; a word in one
 * of those scripts has at least three, not all the same.
 */
function isWord(token: string): boolean {
  const text = token.replace(DRAWN, '').replace(KANA_MARKS, '')
  if (EQUALIZER.test(text)) return false
  if (PLAIN.test(text)) return true
  const letters = text.match(/\p{L}/gu) ?? []
  return letters.length >= 3 && new Set(letters).size >= 2
}

/** A short unit at least three times in a row: `───`, `-x-x-x`, `✿⋆✿⋆✿⋆`. */
const REPEATED = /(\S{1,4}?)\1{2,}/gu

/** A drawn glyph. Punctuation is not one: `Hello!!!` ends in a shout, not in a divider. */
const GLYPH = /[^\p{L}\p{M}\p{N}\s!?.,;:'"()¡¿]/u

function hasDrawnRun(text: string): boolean {
  for (const [, unit] of text.replace(/\s+/gu, '').matchAll(REPEATED)) {
    if (GLYPH.test(unit)) return true
  }
  return false
}

/** Where the words of `text` start and end, or `null` when it has none. */
function wordSpan(text: string): { start: number; end: number } | null {
  const words = [...text.matchAll(TOKEN)].filter((match) => isWord(match[0]))
  if (words.length === 0) return null
  const last = words[words.length - 1]
  return { start: words[0].index, end: last.index + last[0].length }
}

/** Whether the whole line is one unit over and over (`-x-x-x-x-`), whatever it is made of. */
function isPattern(text: string): boolean {
  const compact = text.replace(/\s+/gu, '')
  const match = /^(\S{1,4}?)\1{2,}/u.exec(compact)
  if (!match || !GLYPH.test(match[1])) return false
  return match[1].startsWith(compact.slice(match[0].length))
}

/**
 * Whether a line of visible text (no tags) is decoration rather than words.
 *
 * Wider than `parseDividerBody`, which only accepts lines it can take apart
 * and write back: scattered sparkles and frames with no fill count too. A
 * lone letter in the middle (`─── ツ ───`) is still a divider; a word there
 * is a title with ornaments around it.
 */
export function isDividerText(text: string): boolean {
  const line = text.trim()
  if (!wordSpan(line) || isPattern(line)) return true
  const divider = parseDividerBody(line)
  return divider !== null && graphemes(divider.center.replace(/[^\p{L}\p{N}]/gu, '')).length < 2
}

/**
 * What a line says once its divider is taken off: `━━━ ✿ Luna ✿ ━━━` is
 * `Luna`, a line that is only a divider is `null`, and a line with no drawn
 * run beside its words comes back as it was.
 */
export function textWithoutDividers(text: string): string | null {
  const line = text.trim()
  if (isDividerText(line)) return null
  const { start, end } = wordSpan(line)!
  const from = hasDrawnRun(line.slice(0, start)) ? start : 0
  const to = hasDrawnRun(line.slice(end)) ? end : line.length
  return line.slice(from, to).trim()
}
