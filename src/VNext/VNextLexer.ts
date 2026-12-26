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
/** Text token starts with literal `[` (rare cold path — allows parser to skip `charCodeAt` on 99.9% of text tokens). */
export const VNEXT_TOK_FLAG_TEXT_BRACKET = 16
/** Open `[color=#RRGGBB]` already verified by lexer fast-path (6 valid hex digits, canonical width 15). */
export const VNEXT_TOK_FLAG_FAST_HEX_COLOR = 32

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
  source: string
  count: number
  kinds: Uint8Array
  flags: Uint8Array
  tagIds: Uint16Array
  starts: Uint32Array
  ends: Uint32Array
  attrStarts: Uint32Array
  attrEnds: Uint32Array
  customTags: string[]
  hasBoxAttrs = false
  hasImagemap = false
  hasAttrBracket = false
  hasAttrNewline = false
  hasUnclosedBracket = false
  firstUnclosedTokIdx = -1
  lastUnclosedTokIdx = -1
  private customTagIndex: Map<string, number> | null = null

  constructor(source: string, initialCapacity: number) {
    this.source = source
    this.count = 0
    const cap = Math.max(32, (initialCapacity + 3) & ~3)
    const raw = new ArrayBuffer(cap * 20)
    this.starts = new Uint32Array(raw, 0, cap)
    this.ends = new Uint32Array(raw, cap * 4, cap)
    this.attrStarts = new Uint32Array(raw, cap * 8, cap)
    this.attrEnds = new Uint32Array(raw, cap * 12, cap)
    this.tagIds = new Uint16Array(raw, cap * 16, cap)
    this.kinds = new Uint8Array(raw, cap * 18, cap)
    this.flags = new Uint8Array(raw, cap * 19, cap)
    this.customTags = []
  }

  reset(source: string, minCapacity: number): void {
    this.source = source
    this.count = 0
    this.hasBoxAttrs = false
    this.hasImagemap = false
    this.hasAttrBracket = false
    this.hasAttrNewline = false
    this.hasUnclosedBracket = false
    this.firstUnclosedTokIdx = -1
    this.lastUnclosedTokIdx = -1
    if (this.customTags.length > 0) this.customTags.length = 0
    if (this.customTagIndex !== null) this.customTagIndex.clear()
    if (this.kinds.length < minCapacity) {
      let cap = this.kinds.length
      while (cap < minCapacity) cap *= 2
      cap = (cap + 3) & ~3
      const raw = new ArrayBuffer(cap * 20)
      this.starts = new Uint32Array(raw, 0, cap)
      this.ends = new Uint32Array(raw, cap * 4, cap)
      this.attrStarts = new Uint32Array(raw, cap * 8, cap)
      this.attrEnds = new Uint32Array(raw, cap * 12, cap)
      this.tagIds = new Uint16Array(raw, cap * 16, cap)
      this.kinds = new Uint8Array(raw, cap * 18, cap)
      this.flags = new Uint8Array(raw, cap * 19, cap)
    }
  }

  grow(): void {
    const oldCap = this.kinds.length
    const newCap = oldCap * 2
    const raw = new ArrayBuffer(newCap * 20)
    const ns = new Uint32Array(raw, 0, newCap); ns.set(this.starts); this.starts = ns
    const ne = new Uint32Array(raw, newCap * 4, newCap); ne.set(this.ends); this.ends = ne
    const nas = new Uint32Array(raw, newCap * 8, newCap); nas.set(this.attrStarts); this.attrStarts = nas
    const nae = new Uint32Array(raw, newCap * 12, newCap); nae.set(this.attrEnds); this.attrEnds = nae
    const nt = new Uint16Array(raw, newCap * 16, newCap); nt.set(this.tagIds); this.tagIds = nt
    const nk = new Uint8Array(raw, newCap * 18, newCap); nk.set(this.kinds); this.kinds = nk
    const nf = new Uint8Array(raw, newCap * 19, newCap); nf.set(this.flags); this.flags = nf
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

// 0 = invalid name char
// 1 = valid lowercase/digit/symbol name char
// 3 = valid ASCII uppercase name char (bit 1 = HAS_UPPER)
const NAME_CHAR_TABLE = new Uint8Array(128)
for (let c = CHAR_LOWER_A; c <= CHAR_LOWER_Z; c++) NAME_CHAR_TABLE[c] = 1
for (let c = CHAR_UPPER_A; c <= CHAR_UPPER_Z; c++) NAME_CHAR_TABLE[c] = 3
for (let c = CHAR_ZERO; c <= CHAR_NINE; c++) NAME_CHAR_TABLE[c] = 1
NAME_CHAR_TABLE[CHAR_UNDERSCORE] = 1
NAME_CHAR_TABLE[CHAR_HYPHEN] = 1
NAME_CHAR_TABLE[CHAR_STAR] = 1

// Fast 1-char built-in tag lookup indexed directly by ASCII char code (case-insensitive)
const SINGLE_CHAR_TAG_TABLE = new Uint8Array(128)
SINGLE_CHAR_TAG_TABLE[98] = SINGLE_CHAR_TAG_TABLE[66] = VNEXT_TAG_B
SINGLE_CHAR_TAG_TABLE[105] = SINGLE_CHAR_TAG_TABLE[73] = VNEXT_TAG_I
SINGLE_CHAR_TAG_TABLE[117] = SINGLE_CHAR_TAG_TABLE[85] = VNEXT_TAG_U
SINGLE_CHAR_TAG_TABLE[115] = SINGLE_CHAR_TAG_TABLE[83] = VNEXT_TAG_S
SINGLE_CHAR_TAG_TABLE[99] = SINGLE_CHAR_TAG_TABLE[67] = VNEXT_TAG_C
SINGLE_CHAR_TAG_TABLE[42] = VNEXT_TAG_STAR

// Branchless ASCII hex digit lookup for [color=#RRGGBB] fast path (0 = non-hex, 1 = hex)
const HEX_DIGIT_TABLE = new Uint8Array(128)
for (let c = CHAR_ZERO; c <= CHAR_NINE; c++) HEX_DIGIT_TABLE[c] = 1
for (let c = 65; c <= 70; c++) HEX_DIGIT_TABLE[c] = 1
for (let c = 97; c <= 102; c++) HEX_DIGIT_TABLE[c] = 1

function isSixHexDigits(source: string, at: number): boolean {
  const h1 = source.charCodeAt(at)
  const h2 = source.charCodeAt(at + 1)
  const h3 = source.charCodeAt(at + 2)
  const h4 = source.charCodeAt(at + 3)
  const h5 = source.charCodeAt(at + 4)
  const h6 = source.charCodeAt(at + 5)
  return (
    (h1 | h2 | h3 | h4 | h5 | h6) < 128 &&
    (HEX_DIGIT_TABLE[h1] & HEX_DIGIT_TABLE[h2] & HEX_DIGIT_TABLE[h3] &
     HEX_DIGIT_TABLE[h4] & HEX_DIGIT_TABLE[h5] & HEX_DIGIT_TABLE[h6]) !== 0
  )
}

function scanNameChars(source: string, from: number, limit: number): number {
  let i = from
  let bits = 0
  while (i < limit) {
    const c = source.charCodeAt(i)
    if (c >= 128) break
    const t = NAME_CHAR_TABLE[c]
    if (t === 0) break
    bits |= t
    i++
  }
  const length = i - from
  return (bits & 2) !== 0 ? length | NAME_HAS_UPPER : length
}

/**
 * Resolve a validated tag name span `[start, start + len)` directly to a built-in
 * numeric `tagId` without allocating a substring. Safe to use `c | 32` because
 * every character in the span already passed `NAME_CHAR_TABLE`.
 */
function matchHotTagId(source: string, start: number, len: number): number {
  switch (len) {
    case 1: {
      const c0 = source.charCodeAt(start) | 32
      if (c0 === 98) return VNEXT_TAG_B
      if (c0 === 105) return VNEXT_TAG_I
      if (c0 === 117) return VNEXT_TAG_U
      if (c0 === 115) return VNEXT_TAG_S
      if (c0 === 99) return VNEXT_TAG_C
      if (c0 === 42) return VNEXT_TAG_STAR
      return 0
    }
    case 2: {
      const c0 = source.charCodeAt(start) | 32
      const c1 = source.charCodeAt(start + 1) | 32
      if (c0 === 104 && c1 === 114) return VNEXT_TAG_HR
      if (c0 === 116 && c1 === 104) return VNEXT_TAG_TH
      return 0
    }
    case 3: {
      const c0 = source.charCodeAt(start) | 32
      const c1 = source.charCodeAt(start + 1) | 32
      const c2 = source.charCodeAt(start + 2) | 32
      if (c0 === 98 && c1 === 111 && c2 === 120) return VNEXT_TAG_BOX
      if (c0 === 117 && c1 === 114 && c2 === 108) return VNEXT_TAG_URL
      if (c0 === 105 && c1 === 109 && c2 === 103) return VNEXT_TAG_IMG
      if (c0 === 115 && c1 === 118 && c2 === 103) return VNEXT_TAG_SVG
      if (c0 === 114 && c1 === 111 && c2 === 119) return VNEXT_TAG_ROW
      if (c0 === 99 && c1 === 111 && c2 === 108) return VNEXT_TAG_COL
      if (c0 === 115 && c1 === 117 && c2 === 112) return VNEXT_TAG_SUP
      if (c0 === 115 && c1 === 117 && c2 === 98) return VNEXT_TAG_SUB
      if (c0 === 109 && c1 === 97 && c2 === 112) return VNEXT_TAG_MAP
      if (c0 === 114 && c1 === 97 && c2 === 119) return VNEXT_TAG_RAW
      return 0
    }
    case 4: {
      const c0 = source.charCodeAt(start) | 32
      const c1 = source.charCodeAt(start + 1) | 32
      const c2 = source.charCodeAt(start + 2) | 32
      const c3 = source.charCodeAt(start + 3) | 32
      if (c0 === 115 && c1 === 105 && c2 === 122 && c3 === 101) return VNEXT_TAG_SIZE
      if (c0 === 99 && c1 === 111 && c2 === 100 && c3 === 101) return VNEXT_TAG_CODE
      if (c0 === 108 && c1 === 105 && c2 === 115 && c3 === 116) return VNEXT_TAG_LIST
      if (c0 === 98 && c1 === 111 && c2 === 120 && c3 === 119) return VNEXT_TAG_BOXW
      if (c0 === 108 && c1 === 101 && c2 === 102 && c3 === 116) return VNEXT_TAG_LEFT
      if (c0 === 102 && c1 === 111 && c2 === 110 && c3 === 116) return VNEXT_TAG_FONT
      if (c0 === 103 && c1 === 114 && c2 === 111 && c3 === 119) return VNEXT_TAG_GROW
      if (c0 === 109 && c1 === 97 && c2 === 114 && c3 === 107) return VNEXT_TAG_MARK
      if (c0 === 112 && c1 === 97 && c2 === 110 && c3 === 101) return VNEXT_TAG_PANE
      return 0
    }
    case 5: {
      const c0 = source.charCodeAt(start) | 32
      const c1 = source.charCodeAt(start + 1) | 32
      const c2 = source.charCodeAt(start + 2) | 32
      const c3 = source.charCodeAt(start + 3) | 32
      const c4 = source.charCodeAt(start + 4) | 32
      if (c0 === 99 && c1 === 111 && c2 === 108 && c3 === 111 && c4 === 114) return VNEXT_TAG_COLOR
      if (c0 === 113 && c1 === 117 && c2 === 111 && c3 === 116 && c4 === 101) return VNEXT_TAG_QUOTE
      if (c0 === 114 && c1 === 105 && c2 === 103 && c3 === 104 && c4 === 116) return VNEXT_TAG_RIGHT
      if (c0 === 101 && c1 === 109 && c2 === 97 && c3 === 105 && c4 === 108) return VNEXT_TAG_EMAIL
      if (c0 === 97 && c1 === 117 && c2 === 100 && c3 === 105 && c4 === 111) return VNEXT_TAG_AUDIO
      if (c0 === 112 && c1 === 97 && c2 === 105 && c3 === 110 && c4 === 116) return VNEXT_TAG_PAINT
      if (c0 === 97 && c1 === 108 && c2 === 105 && c3 === 103 && c4 === 110) return VNEXT_TAG_ALIGN
      if (c0 === 115 && c1 === 99 && c2 === 111 && c3 === 114 && c4 === 101) return VNEXT_TAG_SCORE
      if (c0 === 103 && c1 === 114 && c2 === 111 && c3 === 117 && c4 === 112) return VNEXT_TAG_GROUP
      if (c0 === 118 && c1 === 105 && c2 === 100 && c3 === 101 && c4 === 111) return VNEXT_TAG_VIDEO
      return 0
    }
    case 6: {
      const c0 = source.charCodeAt(start) | 32
      const c1 = source.charCodeAt(start + 1) | 32
      const c2 = source.charCodeAt(start + 2) | 32
      const c3 = source.charCodeAt(start + 3) | 32
      const c4 = source.charCodeAt(start + 4) | 32
      const c5 = source.charCodeAt(start + 5) | 32
      if (c0 === 99 && c1 === 101 && c2 === 110 && c3 === 116 && c4 === 114 && c5 === 101) return VNEXT_TAG_CENTRE
      if (c0 === 110 && c1 === 111 && c2 === 116 && c3 === 105 && c4 === 99 && c5 === 101) return VNEXT_TAG_NOTICE
      if (c0 === 99 && c1 === 101 && c2 === 110 && c3 === 116 && c4 === 101 && c5 === 114) return VNEXT_TAG_CENTER
      if (c0 === 115 && c1 === 116 && c2 === 114 && c3 === 105 && c4 === 107 && c5 === 101) return VNEXT_TAG_STRIKE
      if (c0 === 99 && c1 === 111 && c2 === 108 && c3 === 111 && c4 === 117 && c5 === 114) return VNEXT_TAG_COLOUR
      if (c0 === 116 && c1 === 97 && c2 === 98 && c3 === 108 && c4 === 101 && c5 === 115) return VNEXT_TAG_TABLES
      return 0
    }
    case 7: {
      const c0 = source.charCodeAt(start) | 32
      const c1 = source.charCodeAt(start + 1) | 32
      const c2 = source.charCodeAt(start + 2) | 32
      const c3 = source.charCodeAt(start + 3) | 32
      const c4 = source.charCodeAt(start + 4) | 32
      const c5 = source.charCodeAt(start + 5) | 32
      const c6 = source.charCodeAt(start + 6) | 32
      if (c0 === 104 && c1 === 101 && c2 === 97 && c3 === 100 && c4 === 105 && c5 === 110 && c6 === 103) return VNEXT_TAG_HEADING
      if (c0 === 115 && c1 === 112 && c2 === 111 && c3 === 105 && c4 === 108 && c5 === 101 && c6 === 114) return VNEXT_TAG_SPOILER
      if (c0 === 112 && c1 === 114 && c2 === 111 && c3 === 102 && c4 === 105 && c5 === 108 && c6 === 101) return VNEXT_TAG_PROFILE
      if (c0 === 121 && c1 === 111 && c2 === 117 && c3 === 116 && c4 === 117 && c5 === 98 && c6 === 101) return VNEXT_TAG_YOUTUBE
      if (c0 === 100 && c1 === 105 && c2 === 118 && c3 === 105 && c4 === 100 && c5 === 101 && c6 === 114) return VNEXT_TAG_DIVIDER
      if (c0 === 114 && c1 === 97 && c2 === 105 && c3 === 110 && c4 === 98 && c5 === 111 && c6 === 119) return VNEXT_TAG_RAINBOW
      if (c0 === 98 && c1 === 101 && c2 === 97 && c3 === 116 && c4 === 109 && c5 === 97 && c6 === 112) return VNEXT_TAG_BEATMAP
      if (c0 === 119 && c1 === 110 && c2 === 111 && c3 === 116 && c4 === 105 && c5 === 99 && c6 === 101) return VNEXT_TAG_WNOTICE
      return 0
    }
    case 8: {
      const c0 = source.charCodeAt(start) | 32
      if (
        c0 === 105 &&
        (source.charCodeAt(start + 1) | 32) === 109 &&
        (source.charCodeAt(start + 2) | 32) === 97 &&
        (source.charCodeAt(start + 3) | 32) === 103 &&
        (source.charCodeAt(start + 4) | 32) === 101 &&
        (source.charCodeAt(start + 5) | 32) === 109 &&
        (source.charCodeAt(start + 6) | 32) === 97 &&
        (source.charCodeAt(start + 7) | 32) === 112
      ) return VNEXT_TAG_IMAGEMAP
      if (
        c0 === 103 &&
        (source.charCodeAt(start + 1) | 32) === 114 &&
        (source.charCodeAt(start + 2) | 32) === 97 &&
        (source.charCodeAt(start + 3) | 32) === 100 &&
        (source.charCodeAt(start + 4) | 32) === 105 &&
        (source.charCodeAt(start + 5) | 32) === 101 &&
        (source.charCodeAt(start + 6) | 32) === 110 &&
        (source.charCodeAt(start + 7) | 32) === 116
      ) return VNEXT_TAG_GRADIENT
      if (
        c0 === 112 &&
        (source.charCodeAt(start + 1) | 32) === 114 &&
        (source.charCodeAt(start + 2) | 32) === 111 &&
        (source.charCodeAt(start + 3) | 32) === 103 &&
        (source.charCodeAt(start + 4) | 32) === 114 &&
        (source.charCodeAt(start + 5) | 32) === 101 &&
        (source.charCodeAt(start + 6) | 32) === 115 &&
        (source.charCodeAt(start + 7) | 32) === 115
      ) return VNEXT_TAG_PROGRESS
      if (
        c0 === 115 &&
        (source.charCodeAt(start + 1) | 32) === 105 &&
        (source.charCodeAt(start + 2) | 32) === 110 &&
        (source.charCodeAt(start + 3) | 32) === 101 &&
        (source.charCodeAt(start + 4) | 32) === 119 &&
        (source.charCodeAt(start + 5) | 32) === 97 &&
        (source.charCodeAt(start + 6) | 32) === 118 &&
        (source.charCodeAt(start + 7) | 32) === 101
      ) return VNEXT_TAG_SINEWAVE
      return 0
    }
    case 10: {
      if (
        (source.charCodeAt(start) | 32) === 115 &&
        (source.charCodeAt(start + 1) | 32) === 112 &&
        (source.charCodeAt(start + 2) | 32) === 111 &&
        (source.charCodeAt(start + 3) | 32) === 105 &&
        (source.charCodeAt(start + 4) | 32) === 108 &&
        (source.charCodeAt(start + 5) | 32) === 101 &&
        (source.charCodeAt(start + 6) | 32) === 114 &&
        (source.charCodeAt(start + 7) | 32) === 98 &&
        (source.charCodeAt(start + 8) | 32) === 111 &&
        (source.charCodeAt(start + 9) | 32) === 120
      ) return VNEXT_TAG_SPOILERBOX
      return 0
    }
    default:
      return 0
  }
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

let pooledTokenBuf: VNextTokenBuffer | null = null
let pooledTokenBufInUse = false

/** Acquire a reusable pre-faulted token buffer for synchronous top-level parsing. */
export function acquireScratchTokenBuffer(source: string, minCap: number): VNextTokenBuffer {
  if (!pooledTokenBufInUse) {
    pooledTokenBufInUse = true
    if (pooledTokenBuf === null) {
      pooledTokenBuf = new VNextTokenBuffer(source, minCap)
    } else {
      pooledTokenBuf.reset(source, minCap)
    }
    return pooledTokenBuf
  }
  return new VNextTokenBuffer(source, minCap)
}

/** Drop pooled scratch token buffers above ~2.6 MB so opening one giant doc does not pin RAM forever. */
const MAX_POOLED_TOKEN_CAP = 131_072

export function releaseScratchTokenBuffer(buf: VNextTokenBuffer): void {
  if (buf === pooledTokenBuf) {
    buf.source = ''
    buf.count = 0
    if (buf.customTags.length > 0) buf.customTags.length = 0
    if (buf.starts.length > MAX_POOLED_TOKEN_CAP) pooledTokenBuf = null
    pooledTokenBufInUse = false
  }
}

export interface VNextScanOptions {
  readonly pairing?: 'quasar' | 'osu'
  readonly matchingBracket?: (from: number) => number
  readonly reuseBuf?: VNextTokenBuffer
}

const TEXT_INLINE_LIMIT = 16

interface SlowScanState {
  codeCloser: RegExp | null
  noCodeCloserRemains: boolean
  bracketMatch: Map<number, number> | null
  nextClose: number
  nextBracket: number
}

function findMatchingCloseSlow(
  source: string,
  pos: number,
  length: number,
  isOsu: boolean,
  customMatch: ((from: number) => number) | undefined,
  state: SlowScanState,
): number {
  if (isOsu && osuFlatAttrStart(source, pos)) {
    if (state.nextClose < pos) {
      const nc = source.indexOf(']', pos)
      state.nextClose = nc === -1 ? length : nc
    }
    if (state.nextClose !== length) return state.nextClose
  }
  if (customMatch !== undefined) return customMatch(pos)

  const bm = state.bracketMatch
  if (bm !== null && bm.size !== 0) {
    const memo = bm.get(pos)
    if (memo !== undefined) return memo
  }

  if (state.nextClose <= pos) {
    const nc = source.indexOf(']', pos + 1)
    state.nextClose = nc === -1 ? length : nc
  }
  if (state.nextClose === length) return -1

  if (state.nextBracket <= pos) {
    const nb = source.indexOf('[', pos + 1)
    state.nextBracket = nb === -1 ? length : nb
  }
  if (state.nextBracket > state.nextClose) return state.nextClose

  const open: number[] = []
  let result = -1
  let map = state.bracketMatch
  for (let j = pos + 1; j < length; j++) {
    const cj = source.charCodeAt(j)
    if (cj === CHAR_BRACKET_OPEN) {
      open.push(j)
    } else if (cj === CHAR_BRACKET_CLOSE) {
      if (open.length === 0) {
        result = j
        break
      }
      if (map === null) { map = new Map(); state.bracketMatch = map }
      map.set(open.pop()!, j)
    }
  }
  if (open.length > 0) {
    if (map === null) { map = new Map(); state.bracketMatch = map }
    for (let k = 0; k < open.length; k++) map.set(open[k], -1)
  }
  return result
}

function scanCodeRawBlock(
  source: string,
  pos: number,
  length: number,
  isOsu: boolean,
  buf: VNextTokenBuffer,
  count: number,
  state: SlowScanState,
): { pos: number; count: number } {
  let closeIdx = -1
  if (!state.noCodeCloserRemains) {
    let re = state.codeCloser
    if (re === null) {
      re = /\[\/code\]/gi
      state.codeCloser = re
    }
    re.lastIndex = isOsu ? pos + 1 : pos
    if (re.test(source)) closeIdx = re.lastIndex - 7
    else state.noCodeCloserRemains = true
  }
  if (closeIdx !== -1) {
    if (closeIdx > pos) {
      buf.kinds[count] = VNEXT_TOK_TEXT
      buf.flags[count] = VNEXT_TOK_FLAG_RAW
      buf.starts[count] = pos
      buf.ends[count] = closeIdx
      count++
    }
    let closeUpper = false
    for (let k = closeIdx + 2; k < closeIdx + 6; k++) {
      const cc = source.charCodeAt(k)
      if (cc >= CHAR_UPPER_A && cc <= CHAR_UPPER_Z) { closeUpper = true; break }
    }
    buf.kinds[count] = VNEXT_TOK_CLOSE
    buf.flags[count] = VNEXT_TOK_FLAG_RAW | (closeUpper ? VNEXT_TOK_FLAG_HAS_UPPER : 0)
    buf.tagIds[count] = VNEXT_TAG_CODE
    buf.starts[count] = closeIdx
    buf.ends[count] = closeIdx + 7
    count++
    pos = closeIdx + 7
  } else if (!isOsu && pos < length) {
    buf.kinds[count] = VNEXT_TOK_TEXT
    buf.flags[count] = VNEXT_TOK_FLAG_RAW
    buf.starts[count] = pos
    buf.ends[count] = length
    count++
    pos = length
  }
  return { pos, count }
}

function scanVNextTokensCore(
  source: string,
  buf: VNextTokenBuffer,
  isOsu: boolean,
  isReused: boolean,
  customMatch: ((from: number) => number) | undefined,
): VNextTokenBuffer {
  const length = source.length
  const state: SlowScanState = {
    codeCloser: null,
    noCodeCloserRemains: false,
    bracketMatch: null,
    nextClose: -2,
    nextBracket: -2,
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
  let hasBoxAttrs = false
  let hasImagemap = false
  let hasAttrBracket = false
  let hasAttrNewline = false
  let firstUnclosedTokIdx = -1
  let lastUnclosedTokIdx = -1
  let nextClose = -2
  let nextBracket = -2
  let nextLF = -2
  let nextCR = -2

  let pos = 0
  while (pos < length) {
    if (count + 3 > cap) {
      buf.count = count
      buf.grow()
      kinds = buf.kinds; flags = buf.flags; tagIds = buf.tagIds
      starts = buf.starts; ends = buf.ends; attrStarts = buf.attrStarts; attrEnds = buf.attrEnds
      cap = kinds.length
    }

    const ch = source.charCodeAt(pos)

    // ── Plain text run (reuses cached SIMD cursors in O(1) when valid, inline <=16 chars otherwise) ──
    if (ch !== CHAR_BRACKET_OPEN && ch !== CHAR_LF && ch !== CHAR_CR) {
      const start = pos
      pos++
      if (nextBracket >= pos && nextLF >= pos && nextCR >= pos) {
        pos = nextBracket < nextLF ? (nextBracket < nextCR ? nextBracket : nextCR) : (nextLF < nextCR ? nextLF : nextCR)
      } else {
        const inlineLimit = pos + TEXT_INLINE_LIMIT < length ? pos + TEXT_INLINE_LIMIT : length
        while (pos < inlineLimit) {
          const tc = source.charCodeAt(pos)
          if (tc === CHAR_BRACKET_OPEN || tc === CHAR_LF || tc === CHAR_CR) break
          pos++
        }
        if (pos === inlineLimit && pos < length) {
          if (nextBracket < pos) { nextBracket = source.indexOf('[', pos); if (nextBracket === -1) nextBracket = length }
          if (nextLF < pos) { nextLF = source.indexOf('\n', pos); if (nextLF === -1) nextLF = length }
          if (nextCR < pos) { nextCR = source.indexOf('\r', pos); if (nextCR === -1) nextCR = length }
          pos = nextBracket < nextLF ? (nextBracket < nextCR ? nextBracket : nextCR) : (nextLF < nextCR ? nextLF : nextCR)
        }
      }
      kinds[count] = VNEXT_TOK_TEXT
      if (isReused) flags[count] = 0
      starts[count] = start
      ends[count] = pos
      count++
      continue
    }

    // ── Newlines ──
    if (ch !== CHAR_BRACKET_OPEN) {
      const start = pos
      pos += (ch === CHAR_CR && pos + 1 < length && source.charCodeAt(pos + 1) === CHAR_LF) ? 2 : 1
      kinds[count] = VNEXT_TOK_NEWLINE
      if (isReused) flags[count] = 0
      starts[count] = start
      ends[count] = pos
      count++
      continue
    }

    // ── Potential tag: [...] ──
    const next = source.charCodeAt(pos + 1)

    // ── Closing tag: [/tag] ──
    if (next === CHAR_SLASH) {
      const c0 = source.charCodeAt(pos + 2)
      // Ultra-fast paths for the highest-frequency BBCode closers
      if (source.charCodeAt(pos + 3) === CHAR_BRACKET_CLOSE && c0 < 128) {
        const singleId = SINGLE_CHAR_TAG_TABLE[c0]
        if (singleId !== 0) {
          kinds[count] = VNEXT_TOK_CLOSE
          if (c0 >= CHAR_UPPER_A && c0 <= CHAR_UPPER_Z) flags[count] = VNEXT_TOK_FLAG_HAS_UPPER
          else if (isReused) flags[count] = 0
          tagIds[count] = singleId
          starts[count] = pos
          ends[count] = pos + 4
          count++
          pos += 4
          continue
        }
      } else if (
        c0 === 99 /* c */ &&
        source.charCodeAt(pos + 7) === CHAR_BRACKET_CLOSE &&
        source.charCodeAt(pos + 3) === 111 &&
        source.charCodeAt(pos + 4) === 108 &&
        source.charCodeAt(pos + 5) === 111 &&
        source.charCodeAt(pos + 6) === 114
      ) {
        kinds[count] = VNEXT_TOK_CLOSE
        if (isReused) flags[count] = 0
        tagIds[count] = VNEXT_TAG_COLOR
        starts[count] = pos
        ends[count] = pos + 8
        count++
        pos += 8
        continue
      } else if (
        c0 === 115 /* s */ &&
        source.charCodeAt(pos + 6) === CHAR_BRACKET_CLOSE &&
        source.charCodeAt(pos + 3) === 105 &&
        source.charCodeAt(pos + 4) === 122 &&
        source.charCodeAt(pos + 5) === 101
      ) {
        kinds[count] = VNEXT_TOK_CLOSE
        if (isReused) flags[count] = 0
        tagIds[count] = VNEXT_TAG_SIZE
        starts[count] = pos
        ends[count] = pos + 7
        count++
        pos += 7
        continue
      } else if (
        c0 === 98 /* b */ &&
        source.charCodeAt(pos + 5) === CHAR_BRACKET_CLOSE &&
        source.charCodeAt(pos + 3) === 111 &&
        source.charCodeAt(pos + 4) === 120
      ) {
        kinds[count] = VNEXT_TOK_CLOSE
        if (isReused) flags[count] = 0
        tagIds[count] = VNEXT_TAG_BOX
        starts[count] = pos
        ends[count] = pos + 6
        count++
        pos += 6
        continue
      } else if (
        c0 === 117 /* u */ &&
        source.charCodeAt(pos + 5) === CHAR_BRACKET_CLOSE &&
        source.charCodeAt(pos + 3) === 114 &&
        source.charCodeAt(pos + 4) === 108
      ) {
        kinds[count] = VNEXT_TOK_CLOSE
        if (isReused) flags[count] = 0
        tagIds[count] = VNEXT_TAG_URL
        starts[count] = pos
        ends[count] = pos + 6
        count++
        pos += 6
        continue
      } else if (
        c0 === 105 /* i */ &&
        source.charCodeAt(pos + 5) === CHAR_BRACKET_CLOSE &&
        source.charCodeAt(pos + 3) === 109 &&
        source.charCodeAt(pos + 4) === 103
      ) {
        kinds[count] = VNEXT_TOK_CLOSE
        if (isReused) flags[count] = 0
        tagIds[count] = VNEXT_TAG_IMG
        starts[count] = pos
        ends[count] = pos + 6
        count++
        pos += 6
        continue
      }

      const nameStart = pos + 2
      const probeEnd = nameStart + NAME_PROBE_WIDTH < length ? nameStart + NAME_PROBE_WIDTH : length
      let scanned = scanNameChars(source, nameStart, probeEnd)
      let closeBracket = nameStart + (scanned & NAME_LENGTH_MASK)
      if (closeBracket === nameStart + NAME_PROBE_WIDTH && source.charCodeAt(closeBracket) !== CHAR_BRACKET_CLOSE) {
        if (nextClose < pos) {
          nextClose = source.indexOf(']', pos)
          if (nextClose === -1) nextClose = length
        }
        closeBracket = nextClose === length ? -1 : nextClose
        if (closeBracket !== -1) scanned = scanNameChars(source, nameStart, closeBracket)
      }
      const nameLength = scanned & NAME_LENGTH_MASK
      if (nameLength > 0 && closeBracket === nameStart + nameLength &&
          source.charCodeAt(closeBracket) === CHAR_BRACKET_CLOSE) {
        const hasUpper = (scanned & NAME_HAS_UPPER) !== 0
        const tagId = resolveTagId(buf, source, nameStart, nameLength, hasUpper)
        if (tagId === VNEXT_TAG_IMAGEMAP) hasImagemap = true
        kinds[count] = VNEXT_TOK_CLOSE
        if (hasUpper) flags[count] = VNEXT_TOK_FLAG_HAS_UPPER
        else if (isReused) flags[count] = 0
        tagIds[count] = tagId
        starts[count] = pos
        ends[count] = closeBracket + 1
        count++
        pos = closeBracket + 1
        continue
      }
      kinds[count] = VNEXT_TOK_TEXT
      flags[count] = VNEXT_TOK_FLAG_TEXT_BRACKET
      starts[count] = pos
      ends[count] = ++pos
      count++
      continue
    }

    if (next >= 128 || NAME_CHAR_TABLE[next] === 0) {
      kinds[count] = VNEXT_TOK_TEXT
      flags[count] = VNEXT_TOK_FLAG_TEXT_BRACKET
      starts[count] = pos
      ends[count] = ++pos
      count++
      continue
    }

    // Ultra-fast 1-char built-in opener: [b], [i], [u], [s], [c], [*]
    if (customMatch === undefined && source.charCodeAt(pos + 2) === CHAR_BRACKET_CLOSE) {
      const singleId = SINGLE_CHAR_TAG_TABLE[next]
      if (singleId !== 0) {
        kinds[count] = VNEXT_TOK_OPEN
        if (next >= CHAR_UPPER_A && next <= CHAR_UPPER_Z) flags[count] = VNEXT_TOK_FLAG_HAS_UPPER
        else if (isReused) flags[count] = 0
        tagIds[count] = singleId
        starts[count] = pos
        ends[count] = pos + 3
        if (isReused) { attrStarts[count] = 0; attrEnds[count] = 0 }
        count++
        pos += 3
        continue
      }
    }

    // ── Opening tag: [tag] or [tag=attrs] ──
    const nameStart = pos + 1
    let tagId = 0
    let nameEnd = nameStart
    let nameLen = 0
    let hasUpper = false
    let closeBracket = -1
    let noNestedBracket = false
    let attrNoNewline = false

    if (customMatch === undefined) {
      // Zero-loop fast recognition for top attributed tags: [color=...], [size=...], [box=...], [url=...]
      if (
        next === 99 /* c */ &&
        source.charCodeAt(pos + 6) === 61 /* = */ &&
        source.charCodeAt(pos + 2) === 111 &&
        source.charCodeAt(pos + 3) === 108 &&
        source.charCodeAt(pos + 4) === 111 &&
        source.charCodeAt(pos + 5) === 114
      ) {
        // Ultra-fast branchless [color=#RRGGBB] emission (zero indexOf, zero trim, zero nested/newline checks)
        if (
          source.charCodeAt(pos + 7) === 35 /* # */ &&
          source.charCodeAt(pos + 14) === CHAR_BRACKET_CLOSE &&
          isSixHexDigits(source, pos + 8)
        ) {
          kinds[count] = VNEXT_TOK_OPEN
          flags[count] = VNEXT_TOK_FLAG_HAS_ATTR | VNEXT_TOK_FLAG_FAST_HEX_COLOR
          tagIds[count] = VNEXT_TAG_COLOR
          starts[count] = pos
          ends[count] = pos + 15
          attrStarts[count] = pos + 6
          attrEnds[count] = pos + 14
          count++
          pos += 15
          continue
        }
        tagId = VNEXT_TAG_COLOR
        nameLen = 5
        nameEnd = pos + 6
      } else if (
        next === 115 /* s */ &&
        source.charCodeAt(pos + 5) === 61 &&
        source.charCodeAt(pos + 2) === 105 &&
        source.charCodeAt(pos + 3) === 122 &&
        source.charCodeAt(pos + 4) === 101
      ) {
        tagId = VNEXT_TAG_SIZE
        nameLen = 4
        nameEnd = pos + 5
      } else if (
        next === 98 /* b */ &&
        source.charCodeAt(pos + 4) === 61 &&
        source.charCodeAt(pos + 2) === 111 &&
        source.charCodeAt(pos + 3) === 120
      ) {
        tagId = VNEXT_TAG_BOX
        nameLen = 3
        nameEnd = pos + 4
      } else if (
        next === 117 /* u */ &&
        source.charCodeAt(pos + 4) === 61 &&
        source.charCodeAt(pos + 2) === 114 &&
        source.charCodeAt(pos + 3) === 108
      ) {
        tagId = VNEXT_TAG_URL
        nameLen = 3
        nameEnd = pos + 4
      } else {
        const probeEnd = nameStart + NAME_PROBE_WIDTH < length ? nameStart + NAME_PROBE_WIDTH : length
        const scanned = scanNameChars(source, nameStart, probeEnd)
        nameLen = scanned & NAME_LENGTH_MASK
        hasUpper = (scanned & NAME_HAS_UPPER) !== 0
        nameEnd = nameStart + nameLen
      }

      if (tagId === 0 && source.charCodeAt(nameEnd) === CHAR_BRACKET_CLOSE) {
        closeBracket = nameEnd
        noNestedBracket = true
        attrNoNewline = true
      } else {
        // Inline <=14-char attribute scan: handles short tags ([box=B12345], [size=120]) with
        // zero indexOf calls while letting longer tags ([url=https://...]) use SIMD indexOf(']')
        // and advance `nextBracket` for O(1) plain-text runs afterwards.
        let p = nameEnd
        const lim = p + 14 < length ? p + 14 : length
        while (p < lim) {
          const ac = source.charCodeAt(p)
          if (ac === CHAR_BRACKET_CLOSE) {
            closeBracket = p
            noNestedBracket = true
            attrNoNewline = true
            break
          }
          if (ac === CHAR_BRACKET_OPEN || ac === CHAR_LF || ac === CHAR_CR) break
          p++
        }
        if (closeBracket === -1) {
          if (nextClose <= pos) {
            nextClose = source.indexOf(']', pos + 1)
            if (nextClose === -1) nextClose = length
          }
          if (nextClose === length) {
            closeBracket = -1
          } else {
            if (nextBracket <= pos) {
              nextBracket = source.indexOf('[', pos + 1)
              if (nextBracket === -1) nextBracket = length
            }
            if (nextBracket > nextClose) {
              closeBracket = nextClose
              noNestedBracket = true
            } else {
              state.nextClose = nextClose
              state.nextBracket = nextBracket
              closeBracket = findMatchingCloseSlow(source, pos, length, isOsu, undefined, state)
              nextClose = state.nextClose
              nextBracket = state.nextBracket
            }
          }
        }
        if (closeBracket !== -1 && tagId === 0 && nameLen === NAME_PROBE_WIDTH) {
          const scanned = scanNameChars(source, nameStart, closeBracket)
          nameLen = scanned & NAME_LENGTH_MASK
          hasUpper = (scanned & NAME_HAS_UPPER) !== 0
          nameEnd = nameStart + nameLen
        }
      }
    } else {
      closeBracket = findMatchingCloseSlow(source, pos, length, isOsu, customMatch, state)
      if (closeBracket !== -1) {
        const scanned = scanNameChars(source, nameStart, closeBracket)
        nameLen = scanned & NAME_LENGTH_MASK
        hasUpper = (scanned & NAME_HAS_UPPER) !== 0
        nameEnd = nameStart + nameLen
      }
    }

    if (closeBracket === -1) {
      if (firstUnclosedTokIdx === -1) firstUnclosedTokIdx = count
      lastUnclosedTokIdx = count
      kinds[count] = VNEXT_TOK_TEXT
      flags[count] = VNEXT_TOK_FLAG_TEXT_BRACKET
      starts[count] = pos
      ends[count] = ++pos
      count++
      continue
    }

    if (
      !noNestedBracket &&
      nameLen > 0 &&
      nameEnd < closeBracket &&
      (customMatch !== undefined || nextBracket < closeBracket) &&
      !attributeMayNest(source, nameEnd, closeBracket)
    ) {
      if (firstUnclosedTokIdx === -1) firstUnclosedTokIdx = count
      lastUnclosedTokIdx = count
      let end = pos + 1
      while (end < length) {
        const c = source.charCodeAt(end)
        if (c === CHAR_BRACKET_OPEN || c === CHAR_LF || c === CHAR_CR) break
        end++
      }
      kinds[count] = VNEXT_TOK_TEXT
      flags[count] = VNEXT_TOK_FLAG_TEXT_BRACKET
      starts[count] = pos
      ends[count] = end
      count++
      pos = end
      continue
    }

    if (nameLen > 0) {
      if (tagId === 0) tagId = resolveTagId(buf, source, nameStart, nameLen, hasUpper)

      let aStart = nameEnd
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
      const openFlags = (hasUpper ? VNEXT_TOK_FLAG_HAS_UPPER : 0) | (hasAttr ? VNEXT_TOK_FLAG_HAS_ATTR : 0)
      if (hasAttr) {
        if (isTitleTagId(tagId)) hasBoxAttrs = true
        if (!noNestedBracket && !hasAttrBracket) {
          if (nextBracket < aStart) { nextBracket = source.indexOf('[', aStart); if (nextBracket === -1) nextBracket = length }
          if (nextBracket < aEnd) hasAttrBracket = true
        }
        if (!attrNoNewline && !hasAttrNewline) {
          if (nextLF < aStart) { nextLF = source.indexOf('\n', aStart); if (nextLF === -1) nextLF = length }
          if (nextLF < aEnd) {
            hasAttrNewline = true
          } else {
            if (nextCR < aStart) { nextCR = source.indexOf('\r', aStart); if (nextCR === -1) nextCR = length }
            if (nextCR < aEnd) hasAttrNewline = true
          }
        }
      }
      if (tagId === VNEXT_TAG_IMAGEMAP) hasImagemap = true

      kinds[count] = VNEXT_TOK_OPEN
      if (openFlags !== 0 || isReused) flags[count] = openFlags
      tagIds[count] = tagId
      starts[count] = pos
      ends[count] = closeBracket + 1
      if (hasAttr) {
        attrStarts[count] = aStart
        attrEnds[count] = aEnd
      } else if (isReused) {
        attrStarts[count] = 0
        attrEnds[count] = 0
      }
      count++
      pos = closeBracket + 1

      if (tagId === VNEXT_TAG_CODE) {
        const res = scanCodeRawBlock(source, pos, length, isOsu, buf, count, state)
        pos = res.pos
        count = res.count
      }
      continue
    }

    kinds[count] = VNEXT_TOK_TEXT
    flags[count] = VNEXT_TOK_FLAG_TEXT_BRACKET
    starts[count] = pos
    ends[count] = ++pos
    count++
  }

  buf.count = count
  buf.hasBoxAttrs = hasBoxAttrs
  buf.hasImagemap = hasImagemap
  buf.hasAttrBracket = hasAttrBracket
  buf.hasAttrNewline = hasAttrNewline
  buf.hasUnclosedBracket = firstUnclosedTokIdx !== -1
  buf.firstUnclosedTokIdx = firstUnclosedTokIdx
  buf.lastUnclosedTokIdx = lastUnclosedTokIdx
  return buf
}

export function scanVNextTokens(source: string, options?: VNextScanOptions): VNextTokenBuffer {
  const length = source.length
  const isOsu = options !== undefined && options.pairing === 'osu'
  const customMatch = options !== undefined ? options.matchingBracket : undefined
  const reuseBuf = options !== undefined ? options.reuseBuf : undefined
  const isReused = reuseBuf !== undefined

  const initCap = length < 256 ? 64 : Math.min(Math.max(256, (length >> 2) + 64), 1 << 23)
  let buf: VNextTokenBuffer
  if (isReused) {
    buf = reuseBuf
    buf.reset(source, initCap)
  } else {
    buf = new VNextTokenBuffer(source, initCap)
  }
  return scanVNextTokensCore(source, buf, isOsu, isReused, customMatch)
}
