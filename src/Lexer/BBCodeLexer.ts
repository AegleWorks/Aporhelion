/**
 * DocumentEngine — BBCodeLexer
 *
 * A purpose-built lexer for BBCode that produces explicit newline tokens.
 * This replaces the old BBCode parser's Tokenizer by producing a cleaner
 * token stream that allows the parser to make semantic decisions about
 * spacing (single vs double newlines → empty_line nodes).
 *
 * Unlike the generic Lexer base class, this is tuned specifically for BBCode
 * syntax: [tag], [/tag], [tag=value], text content, and newlines.
 *
 * Token types:
 * - open:     [tag] or [tag=attrs]
 * - close:    [/tag]
 * - text:     Any content between tags (never includes newlines or brackets)
 * - newline:  \n or \r\n (explicit — not mixed into text tokens)
 *
 * Architecture: Pure function, no state, no class. Input → Output.
 * Can be used in workers, SSR, or client-side without initialization.
 */

// ─── Token Types ───────────────────────────────────────────────

export interface BBCodeOpenToken {
  kind: 'open'
  tag: string
  attrs: string
  start: number
  end: number
}

export interface BBCodeCloseToken {
  kind: 'close'
  tag: string
  start: number
  end: number
}

export interface BBCodeTextToken {
  kind: 'text'
  value: string
  start: number
  end: number
}

export interface BBCodeNewlineToken {
  kind: 'newline'
  value: string
  start: number
  end: number
}

export type BBCodeToken =
  | BBCodeOpenToken
  | BBCodeCloseToken
  | BBCodeTextToken
  | BBCodeNewlineToken

const rawTokens = new WeakSet<BBCodeToken>()
export function isRawBBCodeToken(token: BBCodeToken): boolean { return rawTokens.has(token) }

function markRaw<T extends BBCodeToken>(token: T): T {
  rawTokens.add(token)
  return token
}

// ─── Raw blocks ────────────────────────────────────────────────

/**
 * Tags whose content is strictly literal: no inner tags, no newline tokens.
 *
 * Exported because the lexer is the ONLY authority on this. Consumers that
 * have to reproduce the rule — a syntax highlighter deciding where to stop
 * tokenising, an editor deciding whether to indent an inserted body — used to
 * carry their own copy of `['code', 'c']`, which is a second lexer waiting to
 * disagree with this one. Adding a raw tag here now reaches them.
 *
 * `[c]` is NOT one, in either pairing. osu!'s `parseInlineSimple` only wraps
 * a `[c]`'s content in the `:uid` markers and escapes nothing, so a tag typed
 * inside one is a real tag (measured: `[c][url=https://x]T[/url][/c]`
 * publishes `<code><a href="https://x">T</a></code>`). Treating it as raw
 * made Quasar print `[c][color=#f00]h[/color][/c]` with its tags as text and
 * drop a `[gradient]` painted over a `[c]` on export.
 */
export const BBCODE_RAW_TAGS: readonly string[] = Object.freeze(['code'])

/**
 * Set lookup instead of the two `===` it replaces.
 *
 * This branch runs once per OPENING TAG, not per character — 760 times on the
 * reference document — so it is not on the per-character hot path the rest of
 * this file is tuned around. Correctness of the shared list wins here.
 */
const RAW_TAG_SET: ReadonlySet<string> = new Set(BBCODE_RAW_TAGS)

/**
 * Tags whose attribute is a free-text title. osu! renders `[box= title ]`
 * with both spaces intact (measured against osu-web's real pipeline), so only
 * the whitespace before the `=` is dropped; every other attribute keeps the
 * full trim its value parsing relies on.
 */
const TITLE_TAG_SET: ReadonlySet<string> = new Set(['box', 'boxw', 'spoilerbox'])

// ─── Tag name validation ───────────────────────────────────────
//
// Tag names used to be handled with two regexes: one tested CHARACTER BY
// CHARACTER to find where the name ends, and one validated the result. Between
// them they cost 30% of the lexer on the reference document — the per-character
// one alone was 20%, because every step allocated a one-character string and
// entered the regex engine to ask a question four integer comparisons answer.
//
// The scan below does the finding, the validating and the case detection in a
// single pass over char codes.

const CHAR_UPPER_A = 65
const CHAR_UPPER_Z = 90
const CHAR_LOWER_A = 97
const CHAR_LOWER_Z = 122
const CHAR_ZERO = 48
const CHAR_NINE = 57
const CHAR_UNDERSCORE = 95
const CHAR_HYPHEN = 45
const CHAR_STAR = 42
const CHAR_BRACKET_OPEN = 91
const CHAR_BRACKET_CLOSE = 93
const CHAR_SLASH = 47
const CHAR_LF = 10
const CHAR_CR = 13
/** Los tres únicos valores que puede llevar un token de salto. */
const LF = '\n'
const CR = '\r'
const CRLF = '\r\n'

/** Valid in a tag name: `a-z A-Z 0-9 _ * -` — the old `/[a-zA-Z0-9_*-]/`. */
function isNameChar(c: number): boolean {
  return (
    (c >= CHAR_LOWER_A && c <= CHAR_LOWER_Z) ||
    (c >= CHAR_UPPER_A && c <= CHAR_UPPER_Z) ||
    (c >= CHAR_ZERO && c <= CHAR_NINE) ||
    c === CHAR_UNDERSCORE ||
    c === CHAR_HYPHEN ||
    c === CHAR_STAR
  )
}

/**
 * How many valid name characters run from `from`, and whether any is uppercase.
 *
 * The uppercase flag is what lets the caller skip `toLowerCase()` — a second
 * 18% of the lexer, spent overwhelmingly on strings that were already lower
 * case and came back as identical copies.
 *
 * Returns the length in the low bits and the uppercase flag in bit 31, so the
 * hot path allocates nothing. `limit` is exclusive.
 */
function scanNameChars(source: string, from: number, limit: number): number {
  let i = from
  let hasUpper = false
  while (i < limit) {
    const c = source.charCodeAt(i)
    if (!isNameChar(c)) break
    if (c >= CHAR_UPPER_A && c <= CHAR_UPPER_Z) hasUpper = true
    i++
  }
  const length = i - from
  return hasUpper ? length | 0x4000_0000 : length
}

const NAME_LENGTH_MASK = 0x3fff_ffff
const NAME_HAS_UPPER = 0x4000_0000

/**
 * Intern the most frequent lowercase BBCode tag names directly from char codes
 * so hot parses avoid ~1M redundant short `source.slice` allocations.
 */
function readLowerTagName(source: string, start: number, len: number): string {
  if (len === 1) {
    const c0 = source.charCodeAt(start)
    if (c0 === 98) return 'b'
    if (c0 === 105) return 'i'
    if (c0 === 117) return 'u'
    if (c0 === 115) return 's'
    if (c0 === 99) return 'c'
    if (c0 === 42) return '*'
    return source.slice(start, start + 1)
  }
  if (len === 3) {
    const c0 = source.charCodeAt(start)
    if (c0 === 98 && source.charCodeAt(start + 1) === 111 && source.charCodeAt(start + 2) === 120) return 'box'
    if (c0 === 117 && source.charCodeAt(start + 1) === 114 && source.charCodeAt(start + 2) === 108) return 'url'
    if (c0 === 105 && source.charCodeAt(start + 1) === 109 && source.charCodeAt(start + 2) === 103) return 'img'
    return source.slice(start, start + 3)
  }
  if (len === 4) {
    const c0 = source.charCodeAt(start)
    if (c0 === 115 && source.charCodeAt(start + 1) === 105 && source.charCodeAt(start + 2) === 122 && source.charCodeAt(start + 3) === 101) return 'size'
    if (c0 === 99 && source.charCodeAt(start + 1) === 111 && source.charCodeAt(start + 2) === 100 && source.charCodeAt(start + 3) === 101) return 'code'
    if (c0 === 108 && source.charCodeAt(start + 1) === 105 && source.charCodeAt(start + 2) === 115 && source.charCodeAt(start + 3) === 116) return 'list'
    if (c0 === 98 && source.charCodeAt(start + 1) === 111 && source.charCodeAt(start + 2) === 120 && source.charCodeAt(start + 3) === 119) return 'boxw'
    return source.slice(start, start + 4)
  }
  if (len === 5) {
    const c0 = source.charCodeAt(start)
    if (c0 === 99 && source.charCodeAt(start + 1) === 111 && source.charCodeAt(start + 2) === 108 && source.charCodeAt(start + 3) === 111 && source.charCodeAt(start + 4) === 114) return 'color'
    if (c0 === 113 && source.charCodeAt(start + 1) === 117 && source.charCodeAt(start + 2) === 111 && source.charCodeAt(start + 3) === 116 && source.charCodeAt(start + 4) === 101) return 'quote'
    return source.slice(start, start + 5)
  }
  if (len === 6) {
    const c0 = source.charCodeAt(start)
    if (c0 === 99 && source.charCodeAt(start + 1) === 101 && source.charCodeAt(start + 2) === 110 && source.charCodeAt(start + 3) === 116 && source.charCodeAt(start + 4) === 114 && source.charCodeAt(start + 5) === 101) return 'centre'
    if (c0 === 110 && source.charCodeAt(start + 1) === 111 && source.charCodeAt(start + 2) === 116 && source.charCodeAt(start + 3) === 105 && source.charCodeAt(start + 4) === 99 && source.charCodeAt(start + 5) === 101) return 'notice'
    return source.slice(start, start + 6)
  }
  if (len === 7) {
    const c0 = source.charCodeAt(start)
    if (c0 === 104 && source.charCodeAt(start + 1) === 101 && source.charCodeAt(start + 2) === 97 && source.charCodeAt(start + 3) === 100 && source.charCodeAt(start + 4) === 105 && source.charCodeAt(start + 5) === 110 && source.charCodeAt(start + 6) === 103) return 'heading'
    if (c0 === 115 && source.charCodeAt(start + 1) === 112 && source.charCodeAt(start + 2) === 111 && source.charCodeAt(start + 3) === 105 && source.charCodeAt(start + 4) === 108 && source.charCodeAt(start + 5) === 101 && source.charCodeAt(start + 6) === 114) return 'spoiler'
    return source.slice(start, start + 7)
  }
  return source.slice(start, start + len)
}

export function readTagAttrs(source: string, attrStart: number, closeBracket: number, tagName: string): string {
  if (attrStart >= closeBracket) return ''
  // Fast-path: no leading/trailing ASCII whitespace (99.9% of `[color=#...]`, `[box=Title]`, `[url=...]`)
  if (source.charCodeAt(attrStart) > 32 && source.charCodeAt(closeBracket - 1) > 32) {
    return source.slice(attrStart, closeBracket)
  }
  const rawAttrs = source.slice(attrStart, closeBracket)
  return TITLE_TAG_SET.has(tagName) ? rawAttrs.trimStart() : rawAttrs.trim()
}

// ─── Scan ──────────────────────────────────────────────────────

export interface ScanBBCodeOptions {
  /**
   * The tag-pairing rule the caller will run on these tokens afterward (see
   * `ParseOptions.pairing` in `BBCode/Parser.ts`). Only `'osu'` changes
   * anything here — see the RAW BLOCK HANDLING comment below. Omitting this,
   * or passing `'quasar'`, keeps today's unconditional raw-block behavior.
   */
  pairing?: 'quasar' | 'osu'
  /** Resolve balanced brackets against the document when scanning a slice. */
  matchingBracket?: (from: number) => number
  /**
   * Streaming zero-allocation mode for single-pass consumers (`parseTokensToGreen`
   * under `'quasar'` pairing): reuses 4 mutable token objects across `next()`
   * calls instead of allocating ~2M short-lived token objects per 12M parse.
   * Callers MUST NOT retain references to returned tokens across `next()`.
   */
  reuseToken?: boolean
}

/**
 * Scan BBCode source text into a flat array of tokens.
 *
 * The lexer distinguishes between:
 * - Valid BBCode tags: [b], [color=red], [/b], [*]
 * - Invalid syntax:    [bogus stuff, [unclosed, lone [
 *
 * Invalid syntax is treated as plain text — the parser will never
 * see malformed tokens.
 *
 * Newlines are always emitted as distinct tokens so the parser
 * can precisely determine spacing semantics.
 */
/**
 * Whether an opening tag's span `[attrStart, closeBracket)` is a valid
 * attribute: always when it holds no `[`, and when it does, only if it is a
 * value (`=`, after optional spaces), the one place BBCode may nest.
 */
function attributeMayNest(source: string, attrStart: number, closeBracket: number): boolean {
  const nested = source.indexOf('[', attrStart)
  if (nested === -1 || nested >= closeBracket) return true
  let i = attrStart
  while (i < closeBracket && source.charCodeAt(i) === 32 /* space */) i++
  return source.charCodeAt(i) === 61 /* = */
}

/**
 * ¿Empieza en `pos` un `[url=`/`[email=` con el `=` pegado al nombre?
 *
 * Es la forma en que osu! corta el atributo en el PRIMER `]` en vez de contar
 * corchetes: `BBCodeForDB::parseUrl`/`parseEmail` lo capturan con un `.+?\]`
 * perezoso, así que un corchete suelto dentro del valor no abre nada — el tag
 * termina ahí. Medido con el harness (`.cache/url-close`, C03/C18/C30):
 * `[url=https://x[/url]T[/url]` publica el href `https://x[/url]` y el texto
 * `T`, y `[url=https://x[i:1]T[/url]` publica el href `https://x[i:1`.
 *
 * Sólo con el `=` PEGADO al nombre. `[url = x]` no es un `[url=` para osu! (su
 * regex no admite el espacio), así que sus corchetes se cuentan como siempre y
 * el conjunto acaba siendo texto plano — donde decide el autolink de dentro.
 */
function osuFlatAttrStart(source: string, pos: number): boolean {
  const c = source.charCodeAt(pos + 1)
  if (c === 117 /* u */) return source.startsWith('[url=', pos)
  if (c === 101 /* e */) return source.startsWith('[email=', pos)
  return false
}

export function scanBBCode(source: string, options?: ScanBBCodeOptions): BBCodeToken[] {
  const cursor = createBBCodeScanner(source, options)
  const tokens: BBCodeToken[] = []
  for (let t = cursor.next(); t !== null; t = cursor.next()) tokens.push(t)
  return tokens
}

/** Hands out the tokens of a source one at a time — see {@link createBBCodeScanner}. */
export interface BBCodeTokenCursor {
  /** The next token, or null once the source is exhausted. */
  next(): BBCodeToken | null
}

/**
 * The same scan as {@link scanBBCode}, as a cursor: each `next()` runs the
 * scanner only as far as the next token.
 *
 * This is what a full parse reads. Collected into an array first, every token
 * of a large document stayed alive until the tree was built, so each young-
 * generation collection during the parse had to COPY all of them — on the
 * 547 KB fixture, 54.733 tokens and a fifth of a cold open. Handed over one
 * at a time, a token is garbage by the time the next collection runs, and a
 * dead object costs a collector nothing.
 *
 * Tokens are scanned in batches of `BATCH` into a small reused buffer rather
 * than one per call: one call per token kept the scanner's loop too short
 * for V8 to optimise it early, which a cold open (the first document of a
 * session) pays for in full. A batch is still garbage long before the tree is.
 */
/** Tokens per scanner batch — see {@link createBBCodeScanner}. */
const BATCH = 512

export function createBBCodeScanner(source: string, options?: ScanBBCodeOptions): BBCodeTokenCursor {
  const tokens: BBCodeToken[] = []
  let head = 0
  const length = source.length
  let pos = 0

  // Lower-cased copy of the WHOLE source, allocated lazily. It exists only to
  // find the end of a raw `[code]` block, and most documents contain none —
  // the reference document does not, and paid for a 19.6 KB copy anyway.
  let lowerSource: string | null = null
  const lowerOf = (): string => (lowerSource ??= source.toLowerCase())

  // ── Bracket matching memo ──────────────────────────────────
  //
  // Naively rescanning for the closing bracket at every `[` is O(n^2): a
  // document of unmatched brackets (`[[[[[...`, common in code snippets and
  // ASCII art) made a 16 KB paste cost ~550 ms and froze the editor.
  //
  // A single scan already discovers the answer for EVERY `[` it walks past —
  // the bracket stack tells us exactly which `]` closes each one. Recording
  // those results makes the total work linear in the source length.

  /** `[` offset → offset of its matching `]` at depth 0, or -1 if unmatched. */
  const bracketMatch = new Map<number, number>()
  /** Sticky: once `indexOf(']')` fails, no `]` exists in the rest of the source. */
  let noCloseBracketRemains = false

  // Where plain text ends: the next `[`, `\n` or `\r`. Each position is
  // cached and searched again (natively) only once the scan has passed it, so
  // the three searches stay linear over the whole source — a document with no
  // `\r` at all asks for it once, not once per text run. `length` means none.
  let nextBracket = -1
  let nextLF = -1
  let nextCR = -1
  function nextStop(at: number): number {
    if (nextBracket < at) { nextBracket = source.indexOf('[', at); if (nextBracket === -1) nextBracket = length }
    if (nextLF < at) { nextLF = source.indexOf('\n', at); if (nextLF === -1) nextLF = length }
    if (nextCR < at) { nextCR = source.indexOf('\r', at); if (nextCR === -1) nextCR = length }
    return nextBracket < nextLF ? (nextBracket < nextCR ? nextBracket : nextCR) : (nextLF < nextCR ? nextLF : nextCR)
  }

  function findMatchingBracket(from: number): number {
    // The map is empty on any document without unmatched brackets, and a size
    // check is cheaper than a lookup that is going to miss. Instrumented on the
    // reference document: 804 lookups, 0 hits.
    if (bracketMatch.size !== 0) {
      const memo = bracketMatch.get(from)
      if (memo !== undefined) return memo
    }

    // The common case, answered natively: no `[` before the next `]`, so that
    // `]` is at depth 0. `indexOf` is a native scan, fast even before V8 has
    // optimised this function — which is the whole of a cold open, where the
    // char loop below ran in the interpreter for every tag of the document.
    // No `]` left at all is sticky (`noCloseBracketRemains`): a run of
    // `[[[[…` asks once, not once per bracket.
    if (noCloseBracketRemains) return -1
    const close = source.indexOf(']', from + 1)
    if (close === -1) {
      noCloseBracketRemains = true
      return -1
    }
    if (nextBracket <= from) {
      nextBracket = source.indexOf('[', from + 1)
      if (nextBracket === -1) nextBracket = length
    }
    if (nextBracket > close) return close

    const open: number[] = []
    let result = -1

    for (let j = from + 1; j < source.length; j++) {
      const cj = source.charCodeAt(j)
      if (cj === CHAR_BRACKET_OPEN) {
        open.push(j)
      } else if (cj === CHAR_BRACKET_CLOSE) {
        if (open.length === 0) {
          // First `]` at depth 0 relative to `from` — this is the answer.
          result = j
          break
        }
        // Closes a nested `[` (e.g. `[box=[b]title[/b]]`). Stack discipline
        // guarantees this is that bracket's first depth-0 `]` too.
        bracketMatch.set(open.pop()!, j)
      }
    }

    // Deliberately NOT recording the answer for `from` itself. The main loop
    // never asks twice: on success it jumps past `result`, and on failure it
    // emits `[` as text and moves to `from + 1`. Either way it never comes back,
    // so that entry could only ever be written, never read — 804 wasted `set`s
    // on the reference document, which is what kept the map from being empty
    // and made every lookup above pay for a miss.
    //
    // The entries for brackets found *inside* the scan are a different matter:
    // when this scan fails, the main loop walks into them one by one, and those
    // hits are the whole reason the memo exists. On `[`×16000 it turns 15.999
    // rescans into 15.999 lookups.
    //
    // We only exit the loop with a non-empty stack when we reached the end of
    // the source, so everything still open is genuinely unmatched.
    for (const unmatched of open) bracketMatch.set(unmatched, -1)
    return result
  }

  if (options?.reuseToken) {
    const openTok: BBCodeOpenToken = { kind: 'open', tag: '', attrs: '', start: 0, end: 0 }
    const closeTok: BBCodeCloseToken = { kind: 'close', tag: '', start: 0, end: 0 }
    const textTok: BBCodeTextToken = { kind: 'text', value: '', start: 0, end: 0 }
    const nlTok: BBCodeNewlineToken = { kind: 'newline', value: LF, start: 0, end: 0 }
    const pendingRaw: BBCodeToken[] = []
    let pendingHead = 0
    const isOsu = options.pairing === 'osu'
    const customMatch = options.matchingBracket

    return {
      next(): BBCodeToken | null {
        if (pendingHead < pendingRaw.length) {
          const t = pendingRaw[pendingHead++]
          if (pendingHead === pendingRaw.length) {
            pendingRaw.length = 0
            pendingHead = 0
          }
          return t
        }
        if (pos >= length) return null

        const ch = source.charCodeAt(pos)
        if (ch === CHAR_LF || ch === CHAR_CR) {
          const start = pos
          const crlf = ch === CHAR_CR && pos + 1 < length && source.charCodeAt(pos + 1) === CHAR_LF
          pos += crlf ? 2 : 1
          nlTok.value = crlf ? CRLF : ch === CHAR_CR ? CR : LF
          nlTok.start = start
          nlTok.end = pos
          return nlTok
        }

        if (ch === CHAR_BRACKET_OPEN) {
          const next = source.charCodeAt(pos + 1)
          if (next !== CHAR_SLASH && !isNameChar(next)) {
            textTok.value = '['
            textTok.start = pos
            textTok.end = ++pos
            return textTok
          }
          if (next === CHAR_SLASH) {
            const closeBracket = noCloseBracketRemains ? -1 : source.indexOf(']', pos)
            if (closeBracket === -1) noCloseBracketRemains = true
            if (closeBracket !== -1) {
              const nameStart = pos + 2
              const scanned = scanNameChars(source, nameStart, closeBracket)
              const nameLength = scanned & NAME_LENGTH_MASK
              if (nameLength > 0 && nameStart + nameLength === closeBracket) {
                closeTok.tag = (scanned & NAME_HAS_UPPER) !== 0
                  ? source.slice(nameStart, closeBracket).toLowerCase()
                  : readLowerTagName(source, nameStart, nameLength)
                closeTok.start = pos
                closeTok.end = closeBracket + 1
                pos = closeBracket + 1
                return closeTok
              }
            }
            textTok.value = '['
            textTok.start = pos
            textTok.end = ++pos
            return textTok
          }

          const flatClose = isOsu && osuFlatAttrStart(source, pos) ? source.indexOf(']', pos) : -1
          const closeBracket = flatClose !== -1 ? flatClose : (customMatch ? customMatch(pos) : findMatchingBracket(pos))
          if (closeBracket === -1) {
            textTok.value = '['
            textTok.start = pos
            textTok.end = ++pos
            return textTok
          }

          const nameStart = pos + 1
          const scanned = scanNameChars(source, nameStart, closeBracket)
          const nameEnd = scanned & NAME_LENGTH_MASK

          if (nameEnd > 0 && !attributeMayNest(source, nameStart + nameEnd, closeBracket)) {
            let end = pos + 1
            while (end < length) {
              const c = source.charCodeAt(end)
              if (c === CHAR_BRACKET_OPEN || c === CHAR_LF || c === CHAR_CR) break
              end++
            }
            textTok.value = source.slice(pos, end)
            textTok.start = pos
            textTok.end = end
            pos = end
            return textTok
          }

          if (nameEnd > 0) {
            const tagName = (scanned & NAME_HAS_UPPER) !== 0
              ? source.slice(nameStart, nameStart + nameEnd).toLowerCase()
              : readLowerTagName(source, nameStart, nameEnd)
            openTok.tag = tagName
            openTok.attrs = readTagAttrs(source, nameStart + nameEnd, closeBracket, tagName)
            openTok.start = pos
            openTok.end = closeBracket + 1
            pos = closeBracket + 1

            if (RAW_TAG_SET.has(tagName)) {
              const endTag = `[/${tagName}]`
              let closeIdx = lowerOf().indexOf(endTag, pos)
              if (isOsu && closeIdx === pos) closeIdx = lowerOf().indexOf(endTag, pos + 1)
              const isolate = closeIdx !== -1
              if (isolate) {
                if (closeIdx > pos) {
                  pendingRaw.push(markRaw({
                    kind: 'text',
                    value: source.slice(pos, closeIdx),
                    start: pos,
                    end: closeIdx,
                  }))
                }
                pendingRaw.push(markRaw({
                  kind: 'close',
                  tag: tagName,
                  start: closeIdx,
                  end: closeIdx + endTag.length,
                }))
                pos = closeIdx + endTag.length
              } else if (!isOsu && pos < length) {
                pendingRaw.push(markRaw({
                  kind: 'text',
                  value: source.slice(pos),
                  start: pos,
                  end: length,
                }))
                pos = length
              }
            }
            return openTok
          }

          textTok.value = '['
          textTok.start = pos
          textTok.end = ++pos
          return textTok
        }

        const start = pos
        pos = nextStop(pos)
        textTok.value = source.slice(start, pos)
        textTok.start = start
        textTok.end = pos
        return textTok
      },
    }
  }

  function fill(): void {
    while (pos < length && tokens.length < BATCH) {
      const ch = source.charCodeAt(pos)

      // ── Newlines ───────────────────────────────────────────────
      if (ch === CHAR_LF || ch === CHAR_CR) {
        const start = pos
        // Consume \r\n as a single token
        const crlf = ch === CHAR_CR && pos + 1 < length && source.charCodeAt(pos + 1) === CHAR_LF
        if (crlf) {
          pos += 2
        } else {
          pos++
        }
        tokens.push({
          kind: 'newline',
          // La cadena se toma del propio origen, no de una rebanada: un
          // documento de 32 000 líneas gastaba 32 000 cadenas de una línea
          // para decir `\n`, y eso era presión de recolector, no trabajo.
          value: crlf ? CRLF : ch === CHAR_CR ? CR : LF,
          start,
          end: pos,
        })
        continue
      }

      // ── Potential tag: [...] ───────────────────────────────────
      if (ch === CHAR_BRACKET_OPEN) {
        const next = source.charCodeAt(pos + 1)
        if (next !== CHAR_SLASH && !isNameChar(next)) {
          tokens.push({ kind: 'text', value: '[', start: pos, end: pos + 1 })
          pos++
          continue
        }
        // ── Closing tags: [/tag] ──────────────────────────────
        // Simple ] find is sufficient since close tags never nest.
        if (next === CHAR_SLASH) {
          const closeBracket = noCloseBracketRemains ? -1 : source.indexOf(']', pos)
          if (closeBracket === -1) noCloseBracketRemains = true
          if (closeBracket !== -1) {
            // Validate in place. The name must fill the whole span — `[/has space]`
            // is not a close tag — which is exactly what the old
            // `isValidTagName(slice)` checked, without the slice or the regex.
            const nameStart = pos + 2
            const scanned = scanNameChars(source, nameStart, closeBracket)
            const nameLength = scanned & NAME_LENGTH_MASK
            if (nameLength > 0 && nameStart + nameLength === closeBracket) {
              const tagName = (scanned & NAME_HAS_UPPER) !== 0
                ? source.slice(nameStart, closeBracket).toLowerCase()
                : readLowerTagName(source, nameStart, nameLength)
              tokens.push({
                kind: 'close',
                tag: tagName,
                start: pos,
                end: closeBracket + 1,
              })
              pos = closeBracket + 1
              continue
            }
          }
          // Invalid close tag → treat '[' as text
          tokens.push({ kind: 'text', value: '[', start: pos, end: pos + 1 })
          pos++
          continue
        }

        // ── Opening tags: [tag] or [tag=nested[bb]code[/bb]] ─
        // Bracket depth is tracked so nested BBCode in attributes
        // (e.g. [box=[b]title[/b]]) resolves to the right `]`.
        // osu!'s `[url=`/`[email=` cut the attribute at the FIRST `]`: their
        // value never balances brackets (see `osuFlatAttrStart`). The flat
        // answer wins even when the balanced scan gives up, which is exactly
        // the `[url=https://x[/url]T[/url]` shape.
        const flatClose = options?.pairing === 'osu' && osuFlatAttrStart(source, pos) ? source.indexOf(']', pos) : -1
        const closeBracket = flatClose !== -1 ? flatClose : (options?.matchingBracket ?? findMatchingBracket)(pos)

        // No matching closing bracket → lone '[' = plain text
        if (closeBracket === -1) {
          tokens.push({ kind: 'text', value: '[', start: pos, end: pos + 1 })
          pos++
          continue
        }

        // The name runs from just after the `[`. Scanned over char codes, so no
        // `inner` slice is needed to find it and no second regex to validate it:
        // every character the scan accepted is by definition a valid name
        // character, so the old `isValidTagName(tagName)` could only ever be true.
        const nameStart = pos + 1
        const scanned = scanNameChars(source, nameStart, closeBracket)
        const nameEnd = scanned & NAME_LENGTH_MASK

        // Nested brackets belong to an attribute VALUE (`[box=[b]title[/b]]`),
        // so they are honoured only after `=`. `[Lekker [color=red]L60[/color]]`
        // is not a tag with a bracketed attribute: it is a literal `[`, a word,
        // and a real `[color]` — which is what osu! shows (measured with the
        // parity harness on `docs/ai/examples/Mimiyu.bbc`). Spanning to the
        // balanced `]` swallowed the colour into one unknown tag, rendered as
        // text. Without a nested `[` nothing changes, so bare-word attributes
        // (`[img round]`) are untouched.
        //
        // The `[` goes out TOGETHER with the plain text after it (`[Lekker `),
        // never as a bare `[` leaf. The incremental parser reads a bare `[` as
        // "no `]` matched it", a decision that depends on text past its window,
        // and refuses to splice (`regionIsSelfContained`). This one is local:
        // the nested `[` and the matching `]` both lie between the `[` and its
        // `]`, so a window holding the `[` but not the `]` never gets here — the
        // `[` is unmatched there, and that path still emits it bare.
        if (nameEnd > 0 && !attributeMayNest(source, nameStart + nameEnd, closeBracket)) {
          let end = pos + 1
          while (end < length) {
            const c = source.charCodeAt(end)
            if (c === CHAR_BRACKET_OPEN || c === CHAR_LF || c === CHAR_CR) break
            end++
          }
          tokens.push({ kind: 'text', value: source.slice(pos, end), start: pos, end })
          pos = end
          continue
        }

        if (nameEnd > 0) {
          {
            const tagName = (scanned & NAME_HAS_UPPER) !== 0
              ? source.slice(nameStart, nameStart + nameEnd).toLowerCase()
              : readLowerTagName(source, nameStart, nameEnd)
            const attrs = readTagAttrs(source, nameStart + nameEnd, closeBracket, tagName)
            tokens.push({
              kind: 'open',
              tag: tagName,
              attrs,
              start: pos,
              end: closeBracket + 1,
            })
            pos = closeBracket + 1

            // ── RAW BLOCK HANDLING (see BBCODE_RAW_TAGS) ──
            // Contents of raw blocks are strictly literal. No inner tags or newline tokens.
            //
            // Only `code`: `[c]` tokenises normally (see `BBCODE_RAW_TAGS`).
            // Under `pairing: 'osu'` its sealing rule (bare `[c]`, non-dotall,
            // empty content allowed) is the lazy family in `Osu/osuPairing.ts`.
            const isOsu = options?.pairing === 'osu'
            if (RAW_TAG_SET.has(tagName)) {
              const endTag = `[/${tagName}]`
              let closeIdx = lowerOf().indexOf(endTag, pos)

              // Un cierre PEGADO deja el cuerpo vacío, y el `.+?` de osu! no lo
              // acepta: su escaneo perezoso sigue creciendo hasta el PRIMER
              // `[/tag]` que deje al menos un carácter de cuerpo. Así, un
              // `[code][/code]` suelto no protege nada, pero
              // `[code][/code]a[/code]` sí sella — con `[/code]a` como cuerpo
              // literal — y `[code][/code]\n[code]x[/code]` publica un único
              // `<pre>` con las dos etiquetas dentro (medido, `.cache/c-code2`,
              // e01/e03/e04/e07). Sólo `pairing: 'osu'`: el dialecto de Quasar
              // mantiene su aislamiento por el primer cierre.
              if (isOsu && closeIdx === pos) closeIdx = lowerOf().indexOf(endTag, pos + 1)

              // Under `pairing: 'osu'`, only ISOLATE the block — protecting its
              // content from normal tokenising — when osu! itself would seal
              // this occurrence, i.e. when a closer exists at all (`code` is
              // dotall in osu!; the only raw tag left here in this mode).
              const isolate = closeIdx !== -1

              if (isolate) {
                if (closeIdx > pos) {
                  tokens.push(markRaw({
                    kind: 'text',
                    value: source.slice(pos, closeIdx),
                    start: pos,
                    end: closeIdx,
                  }))
                }
                tokens.push(markRaw({
                  kind: 'close',
                  tag: tagName,
                  start: closeIdx,
                  end: closeIdx + endTag.length,
                }))
                pos = closeIdx + endTag.length
              } else if (!isOsu) {
                // Unclosed raw block consumes the rest of the document — only
                // under the default 'quasar' pairing. Under 'osu' an opener
                // that would not seal (no closer) is left as the ordinary
                // 'open' token already pushed above, and lexing just continues
                // normally from here: `applyOsuPairing` demotes it to literal
                // text once it fails to find a sealed contiguous pair,
                // exactly like every other lazy-family tag, and everything
                // after it — including `[/tag]` itself, if one exists — keeps
                // tokenising normally instead of being swallowed. Real osu!
                // measured behaviour: `[code]a[b]y[/b]` → `[code]a<strong>y
                // </strong>` (the unclosed opener protects nothing).
                if (pos < length) {
                  tokens.push(markRaw({
                    kind: 'text',
                    value: source.slice(pos),
                    start: pos,
                    end: length,
                  }))
                  pos = length
                }
              }
            }

            continue
          }
        }

        // Invalid tag syntax → treat '[' as text
        tokens.push({ kind: 'text', value: '[', start: pos, end: pos + 1 })
        pos++
        continue
      }

      // ── Plain text (anything that isn't a tag start or newline) ─
      // Up to the next `[`, `\n` or `\r`, found natively: see `nextStop`.
      const start = pos
      pos = nextStop(pos)
      tokens.push({
        kind: 'text',
        value: source.slice(start, pos),
        start,
        end: pos,
      })
    }
  }

  return {
    next(): BBCodeToken | null {
      if (head === tokens.length) {
        tokens.length = 0
        head = 0
        fill()
        if (tokens.length === 0) return null
      }
      return tokens[head++]
    },
  }
}

// ─── Helpers ───────────────────────────────────────────────────

/**
 * Debug: format tokens for inspection.
 */
export function formatTokens(tokens: BBCodeToken[]): string {
  return tokens
    .map(t => {
      switch (t.kind) {
        case 'open':
          return `OPEN  [${t.tag}] attrs="${t.attrs}" [${t.start}..${t.end}]`
        case 'close':
          return `CLOSE [/${t.tag}] [${t.start}..${t.end}]`
        case 'text':
          return `TEXT  "${t.value.slice(0, 40)}" [${t.start}..${t.end}]`
        case 'newline':
          return `NL    [${t.start}..${t.end}]`
      }
    })
    .join('\n')
}
