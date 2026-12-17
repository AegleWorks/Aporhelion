/**
 * Quasar vNext — Native Structure-of-Arrays (SoA) BBCode Lexer
 *
 * Zero-dependency, zero-object-per-token, zero-substring-slice BBCode scanner
 * purpose-built for Quasar vNext.
 *
 * Emits flat typed arrays (`VNextTokenBuffer`) directly:
 *   - `kinds: Uint8Array`      (TEXT=0, OPEN=1, CLOSE=2, NEWLINE=3)
 *   - `flags: Uint8Array`      (RAW=1, HAS_UPPER=2, HAS_ATTR=4, DEMOTED=8)
 *   - `tagIds: Uint16Array`    (compile-time built-in IDs 1..N, dynamic >= FIRST_DYNAMIC)
 *   - `starts: Uint32Array`    (UTF-16 start offset)
 *   - `ends: Uint32Array`      (UTF-16 end offset)
 *   - `attrStarts: Uint32Array` (trimmed attr start offset, or 0 if empty)
 *   - `attrEnds: Uint32Array`   (trimmed attr end offset, or 0 if empty)
 *
 * Preserves 100% behavioral parity with `BBCodeLexer.ts` (including linear-time
 * bracket matching, osu! flat `[url=`/`[email=` attributes, nested-attribute
 * rules, title-tag `trimStart`, and raw `[code]` isolation under both
 * `'quasar'` and `'osu'` pairing).
 */

// ─── Token Kinds & Flags ───────────────────────────────────────

export const VNEXT_TOK_TEXT = 0
export const VNEXT_TOK_OPEN = 1
export const VNEXT_TOK_CLOSE = 2
export const VNEXT_TOK_NEWLINE = 3
export const VNEXT_TOKEN_KINDS = ['text', 'open', 'close', 'newline'] as const

/** Raw `[code]` body text or its lexer-isolated `[/code]` closer. */
export const VNEXT_TOK_FLAG_RAW = 1
/** Tag name in source contained at least one ASCII uppercase letter (`A-Z`). */
export const VNEXT_TOK_FLAG_HAS_UPPER = 2
/** Open tag has a non-empty trimmed attribute span (`attrEnds[i] > attrStarts[i]`). */
export const VNEXT_TOK_FLAG_HAS_ATTR = 4
/** Open/close token demoted in-place to literal text by `applyVNextOsuPairing`. */
export const VNEXT_TOK_FLAG_DEMOTED = 8

// ─── Compile-Time Built-in Tag Table ───────────────────────────

export const VNEXT_TAG_NONE = 0

// Core osu! tags (1..30)
export const VNEXT_TAG_B = 1
export const VNEXT_TAG_I = 2
export const VNEXT_TAG_U = 3
export const VNEXT_TAG_S = 4
export const VNEXT_TAG_STRIKE = 5
export const VNEXT_TAG_COLOR = 6
export const VNEXT_TAG_COLOUR = 7
export const VNEXT_TAG_SIZE = 8
export const VNEXT_TAG_C = 9
export const VNEXT_TAG_CODE = 10
export const VNEXT_TAG_SPOILER = 11
export const VNEXT_TAG_CENTRE = 12
export const VNEXT_TAG_CENTER = 13
export const VNEXT_TAG_RIGHT = 14
export const VNEXT_TAG_LEFT = 15
export const VNEXT_TAG_URL = 16
export const VNEXT_TAG_EMAIL = 17
export const VNEXT_TAG_PROFILE = 18
export const VNEXT_TAG_IMG = 19
export const VNEXT_TAG_YOUTUBE = 20
export const VNEXT_TAG_AUDIO = 21
export const VNEXT_TAG_IMAGEMAP = 22
export const VNEXT_TAG_QUOTE = 23
export const VNEXT_TAG_NOTICE = 24
export const VNEXT_TAG_SPOILERBOX = 25
export const VNEXT_TAG_BOX = 26
export const VNEXT_TAG_LIST = 27
export const VNEXT_TAG_STAR = 28
export const VNEXT_TAG_HEADING = 29
export const VNEXT_TAG_EMPTY_LINE = 30

// Miliastry & Lyne built-in tags (31..99)
export const VNEXT_TAG_FONT = 31
export const VNEXT_TAG_ZALGO = 32
export const VNEXT_TAG_AESTHETIC = 33
export const VNEXT_TAG_SPARKLE = 34
export const VNEXT_TAG_BUBBLE = 35
export const VNEXT_TAG_FLOWER = 36
export const VNEXT_TAG_GRADIENT = 37
export const VNEXT_TAG_GROW = 38
export const VNEXT_TAG_SINEWAVE = 39
export const VNEXT_TAG_RAINBOW = 40
export const VNEXT_TAG_PAINT = 41
export const VNEXT_TAG_SVG = 42
export const VNEXT_TAG_GROUP = 43
export const VNEXT_TAG_PROFILECARD = 44
export const VNEXT_TAG_PROFILE_CARD = 45
export const VNEXT_TAG_BEATMAP = 46
export const VNEXT_TAG_PROGRESS = 47
export const VNEXT_TAG_DIVIDER = 48
export const VNEXT_TAG_SCORE = 49
export const VNEXT_TAG_COMPOSITION = 50
export const VNEXT_TAG_PANE = 51
export const VNEXT_TAG_GUILD = 52
export const VNEXT_TAG_MAP = 53
export const VNEXT_TAG_VIDEO = 54
export const VNEXT_TAG_WNOTICE = 55
export const VNEXT_TAG_BOXW = 56
export const VNEXT_TAG_ALIGN = 57
export const VNEXT_TAG_HR = 58
export const VNEXT_TAG_SEPARATOR = 59
export const VNEXT_TAG_SCROLL = 60
export const VNEXT_TAG_TABLES = 61
export const VNEXT_TAG_ROW = 62
export const VNEXT_TAG_COL = 63
export const VNEXT_TAG_TH = 64
export const VNEXT_TAG_GALLERY = 65
export const VNEXT_TAG_COLUMNS = 66
export const VNEXT_TAG_SUP = 67
export const VNEXT_TAG_SUB = 68
export const VNEXT_TAG_ABBR = 69
export const VNEXT_TAG_MARK = 70
export const VNEXT_TAG_KBD = 71
export const VNEXT_TAG_TOOLTIP = 72
export const VNEXT_TAG_FLIP = 73
export const VNEXT_TAG_RAW = 74
export const VNEXT_TAG_NOPARSE = 75
export const VNEXT_TAG_PLAIN = 76
export const VNEXT_TAG_EFFECT = 77
export const VNEXT_TAG_ANIM = 78
export const VNEXT_TAG_CONTAINER = 79
export const VNEXT_TAG_STYLE = 80
export const VNEXT_TAG_GLOW = 81
export const VNEXT_TAG_NEON = 82
export const VNEXT_TAG_OUTLINE = 83
export const VNEXT_TAG_SHIMMER = 84
export const VNEXT_TAG_GHOST = 85
export const VNEXT_TAG_FIRE = 86
export const VNEXT_TAG_ICE = 87
export const VNEXT_TAG_TYPEWRITER = 88
export const VNEXT_TAG_WAVE = 89
export const VNEXT_TAG_PULSE = 90
export const VNEXT_TAG_GLITCH = 91
export const VNEXT_TAG_LEVITATE = 92
export const VNEXT_TAG_STACK = 93
export const VNEXT_TAG_FLEX = 94
export const VNEXT_TAG_GRID = 95
export const VNEXT_TAG_MIDDLE = 96
export const VNEXT_TAG_SQUARE = 97
export const VNEXT_TAG_CIRCLE = 98
export const VNEXT_TAG_CARD = 99
export const VNEXT_TAG_GLASS = 100
export const VNEXT_TAG_NEON_BOX = 101
export const VNEXT_TAG_NEONBOX = 102

export const VNEXT_FIRST_DYNAMIC_TAG_ID = 103

export const VNEXT_BUILTIN_TAG_NAMES: readonly string[] = Object.freeze([
  '', // 0 = NONE
  'b', 'i', 'u', 's', 'strike', 'color', 'colour', 'size', 'c', 'code',
  'spoiler', 'centre', 'center', 'right', 'left', 'url', 'email', 'profile', 'img', 'youtube',
  'audio', 'imagemap', 'quote', 'notice', 'spoilerbox', 'box', 'list', '*', 'heading', 'empty_line',
  'font', 'zalgo', 'aesthetic', 'sparkle', 'bubble', 'flower', 'gradient', 'grow', 'sinewave', 'rainbow',
  'paint', 'svg', 'group', 'profilecard', 'profile-card', 'beatmap', 'progress', 'divider', 'score', 'composition',
  'pane', 'guild', 'map', 'video', 'wnotice', 'boxw', 'align', 'hr', 'separator', 'scroll',
  'tables', 'row', 'col', 'th', 'gallery', 'columns', 'sup', 'sub', 'abbr', 'mark',
  'kbd', 'tooltip', 'flip', 'raw', 'noparse', 'plain', 'effect', 'anim', 'container', 'style',
  'glow', 'neon', 'outline', 'shimmer', 'ghost', 'fire', 'ice', 'typewriter', 'wave', 'pulse',
  'glitch', 'levitate', 'stack', 'flex', 'grid', 'middle', 'square', 'circle', 'card', 'glass',
  'neon-box', 'neonbox',
])

const BUILTIN_TAG_MAP = new Map<string, number>()
for (let i = 1; i < VNEXT_BUILTIN_TAG_NAMES.length; i++) {
  BUILTIN_TAG_MAP.set(VNEXT_BUILTIN_TAG_NAMES[i], i)
}

/** O(1) osu! monoid family bit indexed by built-in `tagId`. Matches `OSU_TAG_BIT` in `TokenIndex.ts`. */
export const VNEXT_TAG_OSU_BIT = new Uint32Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
VNEXT_TAG_OSU_BIT[VNEXT_TAG_B] = 1 << 0
VNEXT_TAG_OSU_BIT[VNEXT_TAG_I] = 1 << 1
VNEXT_TAG_OSU_BIT[VNEXT_TAG_U] = 1 << 2
VNEXT_TAG_OSU_BIT[VNEXT_TAG_S] = 1 << 3
VNEXT_TAG_OSU_BIT[VNEXT_TAG_COLOR] = 1 << 4
VNEXT_TAG_OSU_BIT[VNEXT_TAG_SIZE] = 1 << 5
VNEXT_TAG_OSU_BIT[VNEXT_TAG_URL] = 1 << 6
VNEXT_TAG_OSU_BIT[VNEXT_TAG_EMAIL] = 1 << 7
VNEXT_TAG_OSU_BIT[VNEXT_TAG_IMG] = 1 << 8
VNEXT_TAG_OSU_BIT[VNEXT_TAG_HEADING] = 1 << 9
VNEXT_TAG_OSU_BIT[VNEXT_TAG_NOTICE] = 1 << 10
VNEXT_TAG_OSU_BIT[VNEXT_TAG_CENTRE] = 1 << 11
VNEXT_TAG_OSU_BIT[VNEXT_TAG_BOX] = 1 << 12
VNEXT_TAG_OSU_BIT[VNEXT_TAG_SPOILERBOX] = 1 << 13
VNEXT_TAG_OSU_BIT[VNEXT_TAG_SPOILER] = 1 << 14
VNEXT_TAG_OSU_BIT[VNEXT_TAG_QUOTE] = 1 << 15
VNEXT_TAG_OSU_BIT[VNEXT_TAG_LIST] = 1 << 16
VNEXT_TAG_OSU_BIT[VNEXT_TAG_CODE] = 1 << 17
VNEXT_TAG_OSU_BIT[VNEXT_TAG_IMAGEMAP] = 1 << 18
VNEXT_TAG_OSU_BIT[VNEXT_TAG_C] = 1 << 19
VNEXT_TAG_OSU_BIT[VNEXT_TAG_AUDIO] = 1 << 20
VNEXT_TAG_OSU_BIT[VNEXT_TAG_YOUTUBE] = 1 << 21
VNEXT_TAG_OSU_BIT[VNEXT_TAG_PROFILE] = 1 << 22

// ─── Token Buffer (SoA) ────────────────────────────────────────

export class VNextTokenBuffer {
  readonly source: string
  count: number
  kinds: Uint8Array
  flags: Uint8Array
  tagIds: Uint16Array
  starts: Uint32Array
  ends: Uint32Array
  attrStarts: Uint32Array
  attrEnds: Uint32Array
  customTags: string[]
  private customTagIndex: Map<string, number> | null = null

  constructor(source: string, initialCapacity: number) {
    this.source = source
    this.count = 0
    const cap = Math.max(32, initialCapacity)
    this.kinds = new Uint8Array(cap)
    this.flags = new Uint8Array(cap)
    this.tagIds = new Uint16Array(cap)
    this.starts = new Uint32Array(cap)
    this.ends = new Uint32Array(cap)
    this.attrStarts = new Uint32Array(cap)
    this.attrEnds = new Uint32Array(cap)
    this.customTags = []
  }

  grow(): void {
    const newCap = this.kinds.length * 2
    const nk = new Uint8Array(newCap); nk.set(this.kinds); this.kinds = nk
    const nf = new Uint8Array(newCap); nf.set(this.flags); this.flags = nf
    const nt = new Uint16Array(newCap); nt.set(this.tagIds); this.tagIds = nt
    const ns = new Uint32Array(newCap); ns.set(this.starts); this.starts = ns
    const ne = new Uint32Array(newCap); ne.set(this.ends); this.ends = ne
    const nas = new Uint32Array(newCap); nas.set(this.attrStarts); this.attrStarts = nas
    const nae = new Uint32Array(newCap); nae.set(this.attrEnds); this.attrEnds = nae
  }

  internCustomTag(lowerName: string): number {
    const builtin = BUILTIN_TAG_MAP.get(lowerName)
    if (builtin !== undefined) return builtin
    let map = this.customTagIndex
    if (map === null) {
      map = new Map()
      this.customTagIndex = map
    }
    let id = map.get(lowerName)
    if (id === undefined) {
      id = VNEXT_FIRST_DYNAMIC_TAG_ID + this.customTags.length
      this.customTags.push(lowerName)
      map.set(lowerName, id)
    }
    return id
  }

  tagNameOf(tagId: number): string {
    if (tagId < VNEXT_FIRST_DYNAMIC_TAG_ID) return VNEXT_BUILTIN_TAG_NAMES[tagId]
    return this.customTags[tagId - VNEXT_FIRST_DYNAMIC_TAG_ID]
  }

  attrSlice(idx: number): string {
    const s = this.attrStarts[idx]
    const e = this.attrEnds[idx]
    return e > s ? this.source.slice(s, e) : ''
  }

  attrLength(idx: number): number {
    const d = this.attrEnds[idx] - this.attrStarts[idx]
    return d > 0 ? d : 0
  }
}

// ─── Char Code Constants & Helpers ─────────────────────────────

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

const NAME_LENGTH_MASK = 0x3fff_ffff
const NAME_HAS_UPPER = 0x4000_0000
// A malformed opener can be followed by an entire document-sized word.
const NAME_PROBE_WIDTH = 12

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
  return hasUpper ? length | NAME_HAS_UPPER : length
}

/** Lowercase an ASCII letter code without branching; non-letters unchanged for a-z comparison. */
function asciiLower(c: number): number {
  return c >= 65 && c <= 90 ? c + 32 : c
}

/**
 * Resolve a tag name span `[start, start + len)` directly to a built-in numeric
 * `tagId` without allocating a substring. Returns `0` if not in the hot table.
 */
function matchHotTagId(source: string, start: number, len: number): number {
  if (len === 1) {
    const c0 = asciiLower(source.charCodeAt(start))
    if (c0 === 98) return VNEXT_TAG_B
    if (c0 === 105) return VNEXT_TAG_I
    if (c0 === 117) return VNEXT_TAG_U
    if (c0 === 115) return VNEXT_TAG_S
    if (c0 === 99) return VNEXT_TAG_C
    if (c0 === 42) return VNEXT_TAG_STAR
    return 0
  }
  if (len === 3) {
    const c0 = asciiLower(source.charCodeAt(start))
    const c1 = asciiLower(source.charCodeAt(start + 1))
    const c2 = asciiLower(source.charCodeAt(start + 2))
    if (c0 === 98 && c1 === 111 && c2 === 120) return VNEXT_TAG_BOX
    if (c0 === 117 && c1 === 114 && c2 === 108) return VNEXT_TAG_URL
    if (c0 === 105 && c1 === 109 && c2 === 103) return VNEXT_TAG_IMG
    if (c0 === 115 && c1 === 118 && c2 === 103) return VNEXT_TAG_SVG
    return 0
  }
  if (len === 4) {
    const c0 = asciiLower(source.charCodeAt(start))
    const c1 = asciiLower(source.charCodeAt(start + 1))
    const c2 = asciiLower(source.charCodeAt(start + 2))
    const c3 = asciiLower(source.charCodeAt(start + 3))
    if (c0 === 115 && c1 === 105 && c2 === 122 && c3 === 101) return VNEXT_TAG_SIZE
    if (c0 === 99 && c1 === 111 && c2 === 100 && c3 === 101) return VNEXT_TAG_CODE
    if (c0 === 108 && c1 === 105 && c2 === 115 && c3 === 116) return VNEXT_TAG_LIST
    if (c0 === 98 && c1 === 111 && c2 === 120 && c3 === 119) return VNEXT_TAG_BOXW
    if (c0 === 108 && c1 === 101 && c2 === 102 && c3 === 116) return VNEXT_TAG_LEFT
    if (c0 === 102 && c1 === 111 && c2 === 110 && c3 === 116) return VNEXT_TAG_FONT
    return 0
  }
  if (len === 5) {
    const c0 = asciiLower(source.charCodeAt(start))
    const c1 = asciiLower(source.charCodeAt(start + 1))
    const c2 = asciiLower(source.charCodeAt(start + 2))
    const c3 = asciiLower(source.charCodeAt(start + 3))
    const c4 = asciiLower(source.charCodeAt(start + 4))
    if (c0 === 99 && c1 === 111 && c2 === 108 && c3 === 111 && c4 === 114) return VNEXT_TAG_COLOR
    if (c0 === 113 && c1 === 117 && c2 === 111 && c3 === 116 && c4 === 101) return VNEXT_TAG_QUOTE
    if (c0 === 114 && c1 === 105 && c2 === 103 && c3 === 104 && c4 === 116) return VNEXT_TAG_RIGHT
    if (c0 === 101 && c1 === 109 && c2 === 97 && c3 === 105 && c4 === 108) return VNEXT_TAG_EMAIL
    if (c0 === 97 && c1 === 117 && c2 === 100 && c3 === 105 && c4 === 111) return VNEXT_TAG_AUDIO
    return 0
  }
  if (len === 6) {
    const c0 = asciiLower(source.charCodeAt(start))
    const c1 = asciiLower(source.charCodeAt(start + 1))
    const c2 = asciiLower(source.charCodeAt(start + 2))
    const c3 = asciiLower(source.charCodeAt(start + 3))
    const c4 = asciiLower(source.charCodeAt(start + 4))
    const c5 = asciiLower(source.charCodeAt(start + 5))
    if (c0 === 99 && c1 === 101 && c2 === 110 && c3 === 116 && c4 === 114 && c5 === 101) return VNEXT_TAG_CENTRE
    if (c0 === 110 && c1 === 111 && c2 === 116 && c3 === 105 && c4 === 99 && c5 === 101) return VNEXT_TAG_NOTICE
    if (c0 === 99 && c1 === 101 && c2 === 110 && c3 === 116 && c4 === 101 && c5 === 114) return VNEXT_TAG_CENTER
    if (c0 === 115 && c1 === 116 && c2 === 114 && c3 === 105 && c4 === 107 && c5 === 101) return VNEXT_TAG_STRIKE
    if (c0 === 99 && c1 === 111 && c2 === 108 && c3 === 111 && c4 === 117 && c5 === 114) return VNEXT_TAG_COLOUR
    return 0
  }
  if (len === 7) {
    const c0 = asciiLower(source.charCodeAt(start))
    const c1 = asciiLower(source.charCodeAt(start + 1))
    const c2 = asciiLower(source.charCodeAt(start + 2))
    const c3 = asciiLower(source.charCodeAt(start + 3))
    const c4 = asciiLower(source.charCodeAt(start + 4))
    const c5 = asciiLower(source.charCodeAt(start + 5))
    const c6 = asciiLower(source.charCodeAt(start + 6))
    if (c0 === 104 && c1 === 101 && c2 === 97 && c3 === 100 && c4 === 105 && c5 === 110 && c6 === 103) return VNEXT_TAG_HEADING
    if (c0 === 115 && c1 === 112 && c2 === 111 && c3 === 105 && c4 === 108 && c5 === 101 && c6 === 114) return VNEXT_TAG_SPOILER
    if (c0 === 112 && c1 === 114 && c2 === 111 && c3 === 102 && c4 === 105 && c5 === 108 && c6 === 101) return VNEXT_TAG_PROFILE
    if (c0 === 121 && c1 === 111 && c2 === 117 && c3 === 116 && c4 === 117 && c5 === 98 && c6 === 101) return VNEXT_TAG_YOUTUBE
    return 0
  }
  if (len === 8) {
    const c0 = asciiLower(source.charCodeAt(start))
    if (
      c0 === 105 &&
      asciiLower(source.charCodeAt(start + 1)) === 109 &&
      asciiLower(source.charCodeAt(start + 2)) === 97 &&
      asciiLower(source.charCodeAt(start + 3)) === 103 &&
      asciiLower(source.charCodeAt(start + 4)) === 101 &&
      asciiLower(source.charCodeAt(start + 5)) === 109 &&
      asciiLower(source.charCodeAt(start + 6)) === 97 &&
      asciiLower(source.charCodeAt(start + 7)) === 112
    ) return VNEXT_TAG_IMAGEMAP
    if (
      c0 === 103 &&
      asciiLower(source.charCodeAt(start + 1)) === 114 &&
      asciiLower(source.charCodeAt(start + 2)) === 97 &&
      asciiLower(source.charCodeAt(start + 3)) === 100 &&
      asciiLower(source.charCodeAt(start + 4)) === 105 &&
      asciiLower(source.charCodeAt(start + 5)) === 101 &&
      asciiLower(source.charCodeAt(start + 6)) === 110 &&
      asciiLower(source.charCodeAt(start + 7)) === 116
    ) return VNEXT_TAG_GRADIENT
    return 0
  }
  if (len === 10) {
    if (
      asciiLower(source.charCodeAt(start)) === 115 &&
      asciiLower(source.charCodeAt(start + 1)) === 112 &&
      asciiLower(source.charCodeAt(start + 2)) === 111 &&
      asciiLower(source.charCodeAt(start + 3)) === 105 &&
      asciiLower(source.charCodeAt(start + 4)) === 108 &&
      asciiLower(source.charCodeAt(start + 5)) === 101 &&
      asciiLower(source.charCodeAt(start + 6)) === 114 &&
      asciiLower(source.charCodeAt(start + 7)) === 98 &&
      asciiLower(source.charCodeAt(start + 8)) === 111 &&
      asciiLower(source.charCodeAt(start + 9)) === 120
    ) return VNEXT_TAG_SPOILERBOX
  }
  return 0
}

function resolveTagId(buf: VNextTokenBuffer, source: string, start: number, len: number, hasUpper: boolean): number {
  const hot = matchHotTagId(source, start, len)
  if (hot !== 0) return hot
  const raw = source.slice(start, start + len)
  return buf.internCustomTag(hasUpper ? raw.toLowerCase() : raw)
}

function isJsWhitespace(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13)
  if (c < 160) return false
  return c === 0x00a0 || c === 0xfeff || c === 0x2028 || c === 0x2029 || (c >= 0x2000 && c <= 0x200a) || c === 0x1680 || c === 0x202f || c === 0x205f || c === 0x3000
}

function isTitleTagId(tagId: number): boolean {
  return tagId === VNEXT_TAG_BOX || tagId === VNEXT_TAG_BOXW || tagId === VNEXT_TAG_SPOILERBOX
}

function attributeMayNest(source: string, attrStart: number, closeBracket: number): boolean {
  const nested = source.indexOf('[', attrStart)
  if (nested === -1 || nested >= closeBracket) return true
  let i = attrStart
  while (i < closeBracket && source.charCodeAt(i) === 32) i++
  return source.charCodeAt(i) === 61 /* = */
}

function osuFlatAttrStart(source: string, pos: number): boolean {
  const c = source.charCodeAt(pos + 1)
  if (c === 117 /* u */) return source.startsWith('[url=', pos)
  if (c === 101 /* e */) return source.startsWith('[email=', pos)
  return false
}

// ─── Scanner Entry Point ───────────────────────────────────────

export interface VNextScanOptions {
  readonly pairing?: 'quasar' | 'osu'
  readonly matchingBracket?: (from: number) => number
}

export function scanVNextTokens(source: string, options?: VNextScanOptions): VNextTokenBuffer {
  const length = source.length
  const isOsu = options?.pairing === 'osu'
  const customMatch = options?.matchingBracket

  // Estimate initial capacity: ~1 token per 8 chars on dense BBCode, clamped safely
  const initCap = length < 256 ? 64 : Math.min(Math.max(256, length >> 3), 1 << 20)
  const buf = new VNextTokenBuffer(source, initCap)

  const codeCloser = /\[\/code\]/gi
  let noCodeCloserRemains = false
  let bracketMatch: Map<number, number> | null = null
  // Lookups advance with pos. Malformed tags can share the same distant ']'.
  let nextClose = -1
  function firstClose(at: number): number {
    if (nextClose < at) {
      nextClose = source.indexOf(']', at)
      if (nextClose === -1) nextClose = length
    }
    return nextClose === length ? -1 : nextClose
  }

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
    if (bracketMatch !== null && bracketMatch.size !== 0) {
      const memo = bracketMatch.get(from)
      if (memo !== undefined) return memo
    }
    const close = firstClose(from + 1)
    if (close === -1) return -1
    if (nextBracket <= from) {
      nextBracket = source.indexOf('[', from + 1)
      if (nextBracket === -1) nextBracket = length
    }
    if (nextBracket > close) return close

    const open: number[] = []
    let result = -1
    for (let j = from + 1; j < length; j++) {
      const cj = source.charCodeAt(j)
      if (cj === CHAR_BRACKET_OPEN) {
        open.push(j)
      } else if (cj === CHAR_BRACKET_CLOSE) {
        if (open.length === 0) {
          result = j
          break
        }
        bracketMatch ??= new Map()
        bracketMatch.set(open.pop()!, j)
      }
    }
    if (open.length > 0) {
      bracketMatch ??= new Map()
      for (let k = 0; k < open.length; k++) bracketMatch.set(open[k], -1)
    }
    return result
  }

  let kinds = buf.kinds
  let flags = buf.flags
  let tagIds = buf.tagIds
  let starts = buf.starts
  let ends = buf.ends
  let attrStarts = buf.attrStarts
  let attrEnds = buf.attrEnds
  let cap = kinds.length
  let count = 0

  function ensureCap(): void {
    buf.count = count
    buf.grow()
    kinds = buf.kinds
    flags = buf.flags
    tagIds = buf.tagIds
    starts = buf.starts
    ends = buf.ends
    attrStarts = buf.attrStarts
    attrEnds = buf.attrEnds
    cap = kinds.length
  }

  let pos = 0
  while (pos < length) {
    const ch = source.charCodeAt(pos)

    // ── Newlines ──
    if (ch === CHAR_LF || ch === CHAR_CR) {
      const start = pos
      const crlf = ch === CHAR_CR && pos + 1 < length && source.charCodeAt(pos + 1) === CHAR_LF
      pos += crlf ? 2 : 1
      if (count === cap) ensureCap()
      kinds[count] = VNEXT_TOK_NEWLINE
      starts[count] = start
      ends[count] = pos
      count++
      continue
    }

    // ── Potential tag: [...] ──
    if (ch === CHAR_BRACKET_OPEN) {
      const next = source.charCodeAt(pos + 1)
      if (next !== CHAR_SLASH && !isNameChar(next)) {
        if (count === cap) ensureCap()
        starts[count] = pos
        ends[count] = ++pos
        count++
        continue
      }

      // ── Closing tag: [/tag] ──
      if (next === CHAR_SLASH) {
        const nameStart = pos + 2
        const probeEnd = nameStart + NAME_PROBE_WIDTH
        let scanned = scanNameChars(source, nameStart, probeEnd)
        let closeBracket = nameStart + (scanned & NAME_LENGTH_MASK)
        if (closeBracket === probeEnd && source.charCodeAt(closeBracket) !== CHAR_BRACKET_CLOSE) {
          closeBracket = firstClose(pos)
          if (closeBracket !== -1) scanned = scanNameChars(source, nameStart, closeBracket)
        }
        const nameLength = scanned & NAME_LENGTH_MASK
        if (nameLength > 0 && closeBracket === nameStart + nameLength &&
            source.charCodeAt(closeBracket) === CHAR_BRACKET_CLOSE) {
          const hasUpper = (scanned & NAME_HAS_UPPER) !== 0
          const tagId = resolveTagId(buf, source, nameStart, nameLength, hasUpper)
          if (count === cap) ensureCap()
          kinds[count] = VNEXT_TOK_CLOSE
          flags[count] = hasUpper ? VNEXT_TOK_FLAG_HAS_UPPER : 0
          tagIds[count] = tagId
          starts[count] = pos
          ends[count] = closeBracket + 1
          count++
          pos = closeBracket + 1
          continue
        }
        if (count === cap) ensureCap()
        kinds[count] = VNEXT_TOK_TEXT
        flags[count] = 0
        tagIds[count] = 0
        starts[count] = pos
        ends[count] = ++pos
        attrStarts[count] = 0
        attrEnds[count] = 0
        count++
        continue
      }

      // ── Opening tag: [tag] or [tag=attrs] ──
      const nameStart = pos + 1
      // A ']' immediately after the name needs no bracket search. Attributes
      // and caller-supplied matching still use the general delimiter path.
      const probeEnd = nameStart + NAME_PROBE_WIDTH
      let scanned = customMatch === undefined ? scanNameChars(source, nameStart, probeEnd) : 0
      const nameEnd = nameStart + (scanned & NAME_LENGTH_MASK)
      let closeBracket = nameEnd
      if (customMatch !== undefined || source.charCodeAt(closeBracket) !== CHAR_BRACKET_CLOSE) {
        const flatClose = isOsu && osuFlatAttrStart(source, pos) ? firstClose(pos) : -1
        closeBracket = flatClose !== -1 ? flatClose : (customMatch ? customMatch(pos) : findMatchingBracket(pos))
        if (closeBracket !== -1 && (customMatch !== undefined || nameEnd === probeEnd)) {
          scanned = scanNameChars(source, nameStart, closeBracket)
        }
      }
      if (closeBracket === -1) {
        if (count === cap) ensureCap()
        kinds[count] = VNEXT_TOK_TEXT
        flags[count] = 0
        tagIds[count] = 0
        starts[count] = pos
        ends[count] = ++pos
        attrStarts[count] = 0
        attrEnds[count] = 0
        count++
        continue
      }

      const nameLen = scanned & NAME_LENGTH_MASK

      if (
        nameLen > 0 &&
        nameStart + nameLen < closeBracket &&
        (customMatch !== undefined || nextBracket < closeBracket) &&
        !attributeMayNest(source, nameStart + nameLen, closeBracket)
      ) {
        let end = pos + 1
        while (end < length) {
          const c = source.charCodeAt(end)
          if (c === CHAR_BRACKET_OPEN || c === CHAR_LF || c === CHAR_CR) break
          end++
        }
        if (count === cap) ensureCap()
        kinds[count] = VNEXT_TOK_TEXT
        flags[count] = 0
        tagIds[count] = 0
        starts[count] = pos
        ends[count] = end
        attrStarts[count] = 0
        attrEnds[count] = 0
        count++
        pos = end
        continue
      }

      if (nameLen > 0) {
        const hasUpper = (scanned & NAME_HAS_UPPER) !== 0
        const tagId = resolveTagId(buf, source, nameStart, nameLen, hasUpper)

        // Compute trimmed attribute span in-place (zero substring slice)
        let aStart = nameStart + nameLen
        let aEnd = closeBracket
        if (aStart < aEnd) {
          const cFirst = source.charCodeAt(aStart)
          const cLast = source.charCodeAt(aEnd - 1)
          if (cFirst <= 32 || cFirst >= 160 || cLast <= 32 || cLast >= 160) {
            while (aStart < aEnd && isJsWhitespace(source.charCodeAt(aStart))) aStart++
            if (!isTitleTagId(tagId)) {
              while (aEnd > aStart && isJsWhitespace(source.charCodeAt(aEnd - 1))) aEnd--
            }
          }
        }
        const hasAttr = aEnd > aStart

        if (count === cap) ensureCap()
        kinds[count] = VNEXT_TOK_OPEN
        flags[count] = (hasUpper ? VNEXT_TOK_FLAG_HAS_UPPER : 0) | (hasAttr ? VNEXT_TOK_FLAG_HAS_ATTR : 0)
        tagIds[count] = tagId
        starts[count] = pos
        ends[count] = closeBracket + 1
        if (hasAttr) {
          attrStarts[count] = aStart
          attrEnds[count] = aEnd
        }
        count++
        pos = closeBracket + 1

        // ── Raw block handling (`[code]`) ──
        if (tagId === VNEXT_TAG_CODE) {
          // Search the original string to preserve offsets across Unicode case
          // expansions. osu requires at least one character of raw content.
          let closeIdx = -1
          if (!noCodeCloserRemains) {
            codeCloser.lastIndex = isOsu ? pos + 1 : pos
            if (codeCloser.test(source)) closeIdx = codeCloser.lastIndex - 7
            else noCodeCloserRemains = true
          }
          if (closeIdx !== -1) {
            if (closeIdx > pos) {
              if (count === cap) ensureCap()
              kinds[count] = VNEXT_TOK_TEXT
              flags[count] = VNEXT_TOK_FLAG_RAW
              tagIds[count] = 0
              starts[count] = pos
              ends[count] = closeIdx
              attrStarts[count] = 0
              attrEnds[count] = 0
              count++
            }
            // Detect uppercase in the isolated `[/code]` closer for osu case sensitivity
            let closeUpper = false
            for (let k = closeIdx + 2; k < closeIdx + 6; k++) {
              const cc = source.charCodeAt(k)
              if (cc >= CHAR_UPPER_A && cc <= CHAR_UPPER_Z) { closeUpper = true; break }
            }
            if (count === cap) ensureCap()
            kinds[count] = VNEXT_TOK_CLOSE
            flags[count] = VNEXT_TOK_FLAG_RAW | (closeUpper ? VNEXT_TOK_FLAG_HAS_UPPER : 0)
            tagIds[count] = VNEXT_TAG_CODE
            starts[count] = closeIdx
            ends[count] = closeIdx + 7
            attrStarts[count] = 0
            attrEnds[count] = 0
            count++
            pos = closeIdx + 7
          } else if (!isOsu && pos < length) {
            if (count === cap) ensureCap()
            kinds[count] = VNEXT_TOK_TEXT
            flags[count] = VNEXT_TOK_FLAG_RAW
            tagIds[count] = 0
            starts[count] = pos
            ends[count] = length
            attrStarts[count] = 0
            attrEnds[count] = 0
            count++
            pos = length
          }
        }
        continue
      }

      if (count === cap) ensureCap()
      kinds[count] = VNEXT_TOK_TEXT
      flags[count] = 0
      tagIds[count] = 0
      starts[count] = pos
      ends[count] = ++pos
      attrStarts[count] = 0
      attrEnds[count] = 0
      count++
      continue
    }

    // ── Plain text run up to next `[`, `\n`, or `\r` ──
    const start = pos
    pos = nextStop(pos)
    if (count === cap) ensureCap()
    starts[count] = start
    ends[count] = pos
    count++
  }

  buf.count = count
  return buf
}
