/**
 * Quasar vNext — Native SoA BBCode Parser & Osu Pairing Engine
 *
 * Zero-legacy-dependency parser operating directly on `VNextTokenBuffer` typed
 * arrays and emitting directly into `VNextNativeCollector` typed arrays:
 *   - Compile-time numeric `kindId` tables (O(1) array lookup per dialect, 0 Map hashing)
 *   - Zero substring slicing for text leaves, newlines, and canonical tags
 *   - Amortized O(1) monotonic `$` / newline flag scanning
 *   - In-place SoA `applyVNextOsuPairing` (marks `VNEXT_TOK_FLAG_DEMOTED` without
 *     copying tokens or allocating `BBCodeToken` objects)
 *
 * Preserves 100% behavioral parity with `BBCode/Parser.ts` and `Osu/osuPairing.ts`.
 */

import {
  VNEXT_FIRST_DYNAMIC_TAG_ID,
  VNEXT_TAG_ABBR,
  VNEXT_TAG_AESTHETIC,
  VNEXT_TAG_ALIGN,
  VNEXT_TAG_ANIM,
  VNEXT_TAG_AUDIO,
  VNEXT_TAG_B,
  VNEXT_TAG_BEATMAP,
  VNEXT_TAG_BOX,
  VNEXT_TAG_BOXW,
  VNEXT_TAG_BUBBLE,
  VNEXT_TAG_C,
  VNEXT_TAG_CARD,
  VNEXT_TAG_CENTER,
  VNEXT_TAG_CENTRE,
  VNEXT_TAG_CIRCLE,
  VNEXT_TAG_CODE,
  VNEXT_TAG_COL,
  VNEXT_TAG_COLOR,
  VNEXT_TAG_COLOUR,
  VNEXT_TAG_COLUMNS,
  VNEXT_TAG_COMPOSITION,
  VNEXT_TAG_CONTAINER,
  VNEXT_TAG_DIVIDER,
  VNEXT_TAG_EFFECT,
  VNEXT_TAG_EMAIL,
  VNEXT_TAG_EMPTY_LINE,
  VNEXT_TAG_FIRE,
  VNEXT_TAG_FLEX,
  VNEXT_TAG_FLIP,
  VNEXT_TAG_FLOWER,
  VNEXT_TAG_FONT,
  VNEXT_TAG_GALLERY,
  VNEXT_TAG_GHOST,
  VNEXT_TAG_GLASS,
  VNEXT_TAG_GLITCH,
  VNEXT_TAG_GLOW,
  VNEXT_TAG_GRADIENT,
  VNEXT_TAG_GRID,
  VNEXT_TAG_GROUP,
  VNEXT_TAG_GROW,
  VNEXT_TAG_GUILD,
  VNEXT_TAG_HEADING,
  VNEXT_TAG_HR,
  VNEXT_TAG_I,
  VNEXT_TAG_ICE,
  VNEXT_TAG_IMAGEMAP,
  VNEXT_TAG_IMG,
  VNEXT_TAG_KBD,
  VNEXT_TAG_LEFT,
  VNEXT_TAG_LEVITATE,
  VNEXT_TAG_LIST,
  VNEXT_TAG_MAP,
  VNEXT_TAG_MARK,
  VNEXT_TAG_MIDDLE,
  VNEXT_TAG_NEON,
  VNEXT_TAG_NEONBOX,
  VNEXT_TAG_NEON_BOX,
  VNEXT_TAG_NOPARSE,
  VNEXT_TAG_NOTICE,
  VNEXT_TAG_OUTLINE,
  VNEXT_TAG_PAINT,
  VNEXT_TAG_PANE,
  VNEXT_TAG_PLAIN,
  VNEXT_TAG_PROFILE,
  VNEXT_TAG_PROFILECARD,
  VNEXT_TAG_PROFILE_CARD,
  VNEXT_TAG_PROGRESS,
  VNEXT_TAG_PULSE,
  VNEXT_TAG_QUOTE,
  VNEXT_TAG_RAINBOW,
  VNEXT_TAG_RAW,
  VNEXT_TAG_RIGHT,
  VNEXT_TAG_ROW,
  VNEXT_TAG_S,
  VNEXT_TAG_SCORE,
  VNEXT_TAG_SCROLL,
  VNEXT_TAG_SEPARATOR,
  VNEXT_TAG_SHIMMER,
  VNEXT_TAG_SINEWAVE,
  VNEXT_TAG_SIZE,
  VNEXT_TAG_SPARKLE,
  VNEXT_TAG_SPOILER,
  VNEXT_TAG_SPOILERBOX,
  VNEXT_TAG_SQUARE,
  VNEXT_TAG_STACK,
  VNEXT_TAG_STAR,
  VNEXT_TAG_STRIKE,
  VNEXT_TAG_STYLE,
  VNEXT_TAG_SUB,
  VNEXT_TAG_SUP,
  VNEXT_TAG_SVG,
  VNEXT_TAG_TABLES,
  VNEXT_TAG_TH,
  VNEXT_TAG_TOOLTIP,
  VNEXT_TAG_TYPEWRITER,
  VNEXT_TAG_U,
  VNEXT_TAG_URL,
  VNEXT_TAG_VIDEO,
  VNEXT_TAG_WAVE,
  VNEXT_TAG_WNOTICE,
  VNEXT_TAG_YOUTUBE,
  VNEXT_TAG_ZALGO,
  VNEXT_TOK_CLOSE,
  VNEXT_TOK_FLAG_DEMOTED,
  VNEXT_TOK_FLAG_HAS_ATTR,
  VNEXT_TOK_FLAG_HAS_UPPER,
  VNEXT_TOK_FLAG_RAW,
  VNEXT_TOK_NEWLINE,
  VNEXT_TOK_OPEN,
  VNEXT_TOK_TEXT,
  type VNextTokenBuffer,
} from './VNextLexer'

// ─── Node Flags (bit-identical to GreenNode flags) ─────────────

export const VNEXT_FLAG_HAS_CROSSING = 1
export const VNEXT_FLAG_NON_CANONICAL_EXPORT = 2
export const VNEXT_FLAG_HAS_DOLLAR = 4
export const VNEXT_FLAG_HAS_SAME_NAME_NEST = 8
export const VNEXT_FLAG_HAS_NEWLINE = 16
export const VNEXT_FLAG_HAS_MULTILINE_BLOCK = 32
export const VNEXT_FLAG_HAS_SYMBOL = 64
export const VNEXT_FLAG_HAS_FRAGMENT_URL = 128
export const VNEXT_FLAG_HAS_COLOR = 256
export const VNEXT_FLAG_HAS_COLOR_RUN = 512
export const VNEXT_FLAG_HAS_LANDMARK = 1024
export const VNEXT_FLAG_LINT_UNCLEAN = 2048
export const VNEXT_FLAG_HAS_ALIGN = 4096
export const VNEXT_FLAG_HAS_BOLD = 8192
export const VNEXT_FLAG_HAS_ITALIC = 16384
export const VNEXT_FLAG_HAS_UNDERLINE = 32768
export const VNEXT_FLAG_HAS_STRIKE = 65536
export const VNEXT_FLAG_HAS_URL = 131072
export const VNEXT_FLAG_HAS_NOTICE = 262144
export const VNEXT_FLAG_HAS_INLINE_CODE = 524288
const VNEXT_FLAG_HAS_CENTER = 1 << 20
const VNEXT_FLAG_HAS_LEFT = 1 << 21
const VNEXT_FLAG_HAS_RIGHT = 1 << 22
const VNEXT_FLAG_HAS_HEADING = 1 << 23
const VNEXT_FLAG_HAS_SPOILER = 1 << 24
const VNEXT_FLAG_HAS_LIST = 1 << 25
const VNEXT_FLAG_HAS_CODE = 1 << 26
const VNEXT_FLAG_HAS_FONT_SIZE = 1 << 27
export const VNEXT_EXPORT_FLAGS_MASK = VNEXT_FLAG_NON_CANONICAL_EXPORT | VNEXT_FLAG_HAS_DOLLAR

export const VNEXT_MAX_NESTING_DEPTH = 256

// ─── Compile-Time Built-in Kind Table ──────────────────────────

export const VNEXT_KIND_CUSTOM = 0
export const VNEXT_KIND_DOCUMENT = 1
export const VNEXT_KIND_PARAGRAPH = 2
export const VNEXT_KIND_TEXT = 3
export const VNEXT_KIND_SPACING = 4
export const VNEXT_KIND_EMPTY_LINE = 5
export const VNEXT_KIND_BOLD = 6
export const VNEXT_KIND_ITALIC = 7
export const VNEXT_KIND_UNDERLINE = 8
export const VNEXT_KIND_STRIKETHROUGH = 9
export const VNEXT_KIND_COLOR = 10
export const VNEXT_KIND_FONT_SIZE = 11
export const VNEXT_KIND_INLINE_CODE = 12
export const VNEXT_KIND_CODE = 13
export const VNEXT_KIND_SPOILER = 14
export const VNEXT_KIND_CENTER = 15
export const VNEXT_KIND_RIGHT = 16
export const VNEXT_KIND_LEFT = 17
export const VNEXT_KIND_URL = 18
export const VNEXT_KIND_EMAIL = 19
export const VNEXT_KIND_PROFILE = 20
export const VNEXT_KIND_IMAGE = 21
export const VNEXT_KIND_VIDEO = 22
export const VNEXT_KIND_AUDIO = 23
export const VNEXT_KIND_IMAGEMAP = 24
export const VNEXT_KIND_QUOTE = 25
export const VNEXT_KIND_NOTICE = 26
export const VNEXT_KIND_SPOILERBOX = 27
export const VNEXT_KIND_BOX = 28
export const VNEXT_KIND_LIST = 29
export const VNEXT_KIND_LIST_ITEM = 30
export const VNEXT_KIND_HEADING = 31
export const VNEXT_KIND_DISCARDED_TAG = 32
export const VNEXT_KIND_DISCARDED_BOX_CLOSE = 33
export const VNEXT_KIND_BOX_TAIL = 34
export const VNEXT_KIND_TITLE_DIV = 35
export const VNEXT_KIND_ERROR = 36
export const VNEXT_KIND_FONT = 37
export const VNEXT_KIND_ZALGO = 38
export const VNEXT_KIND_AESTHETIC = 39
export const VNEXT_KIND_SPARKLE = 40
export const VNEXT_KIND_BUBBLE = 41
export const VNEXT_KIND_FLOWER = 42
export const VNEXT_KIND_GRADIENT = 43
export const VNEXT_KIND_GROW = 44
export const VNEXT_KIND_SINEWAVE = 45
export const VNEXT_KIND_RAINBOW = 46
export const VNEXT_KIND_PAINT = 47
export const VNEXT_KIND_SVG = 48
export const VNEXT_KIND_GROUP = 49
export const VNEXT_KIND_PROFILECARD = 50
export const VNEXT_KIND_BEATMAP = 51
export const VNEXT_KIND_PROGRESS = 52
export const VNEXT_KIND_DIVIDER = 53
export const VNEXT_KIND_SCORE = 54
export const VNEXT_KIND_COMPOSITION = 55
export const VNEXT_KIND_PANE = 56
export const VNEXT_KIND_GUILD = 57
export const VNEXT_KIND_MAP = 58
export const VNEXT_KIND_WNOTICE = 59
export const VNEXT_KIND_BOXW = 60
export const VNEXT_KIND_ALIGN = 61
export const VNEXT_KIND_SEPARATOR = 62
export const VNEXT_KIND_SCROLL = 63
export const VNEXT_KIND_TABLES = 64
export const VNEXT_KIND_TABLE_ROW = 65
export const VNEXT_KIND_TABLE_COL = 66
export const VNEXT_KIND_TABLE_TH = 67
export const VNEXT_KIND_GALLERY = 68
export const VNEXT_KIND_COLUMNS = 69
export const VNEXT_KIND_SUP = 70
export const VNEXT_KIND_SUB = 71
export const VNEXT_KIND_ABBR = 72
export const VNEXT_KIND_MARK = 73
export const VNEXT_KIND_KBD = 74
export const VNEXT_KIND_TOOLTIP = 75
export const VNEXT_KIND_FLIP = 76
export const VNEXT_KIND_RAW = 77
export const VNEXT_KIND_PLAIN = 78
export const VNEXT_KIND_EFFECT = 79
export const VNEXT_KIND_ANIM = 80
export const VNEXT_KIND_CONTAINER = 81
export const VNEXT_KIND_STYLE_TAG = 82

export const VNEXT_BUILTIN_KIND_NAMES: readonly string[] = Object.freeze([
  'custom', 'document', 'paragraph', 'text', 'spacing', 'empty_line',
  'bold', 'italic', 'underline', 'strikethrough', 'color', 'font_size',
  'inline_code', 'code', 'spoiler', 'center', 'right', 'left',
  'url', 'email', 'profile', 'image', 'video', 'audio',
  'imagemap', 'quote', 'notice', 'spoilerbox', 'box', 'list',
  'list_item', 'heading', 'discarded_tag', 'discarded_box_close', 'box_tail', 'title_div',
  'error', 'font', 'zalgo', 'aesthetic', 'sparkle', 'bubble',
  'flower', 'gradient', 'grow', 'sinewave', 'rainbow', 'paint',
  'svg', 'group', 'profilecard', 'beatmap', 'progress', 'divider',
  'score', 'composition', 'pane', 'guild', 'map', 'wnotice',
  'boxw', 'align', 'separator', 'scroll', 'tables', 'table_row',
  'table_col', 'table_th', 'gallery', 'columns', 'sup', 'sub',
  'abbr', 'mark', 'kbd', 'tooltip', 'flip', 'raw',
  'plain', 'effect', 'anim', 'container', 'style_tag',
])

const BUILTIN_KIND_COUNT = VNEXT_BUILTIN_KIND_NAMES.length

const KIND_NAME_TO_ID = new Map<string, number>()
for (let i = 0; i < BUILTIN_KIND_COUNT; i++) KIND_NAME_TO_ID.set(VNEXT_BUILTIN_KIND_NAMES[i], i)

export function isVNextCountedBlockKind(kind: string): number {
  const id = KIND_NAME_TO_ID.get(kind)
  return id !== undefined ? VNEXT_KIND_IS_COUNTED_BLOCK[id] : 0
}

export function isVNextLandmarkKind(kind: string): number {
  const id = KIND_NAME_TO_ID.get(kind)
  return id !== undefined ? VNEXT_KIND_IS_LANDMARK[id] : 0
}

/** A zero mask means the parser cannot exclude every queried kind by flags. */
export function vNextKindPresenceMask(kinds: ReadonlySet<string>): number {
  let mask = 0
  for (const kind of kinds) {
    const id = KIND_NAME_TO_ID.get(kind)
    if (id === undefined) return 0
    const bit = VNEXT_KIND_IS_LANDMARK[id] ? VNEXT_FLAG_HAS_LANDMARK : VNEXT_KIND_SAME_NAME_FLAG[id]
    if (bit === 0) return 0
    mask |= bit
  }
  return mask
}

// ─── Static Kind Property Tables (O(1) lookup) ─────────────────

export const VNEXT_KIND_IS_COUNTED_BLOCK = new Uint8Array(BUILTIN_KIND_COUNT)
export const VNEXT_KIND_IS_LANDMARK = new Uint8Array(BUILTIN_KIND_COUNT)
export const VNEXT_KIND_BREAKS_PARAGRAPH = new Uint8Array(BUILTIN_KIND_COUNT)
const VNEXT_KIND_SAME_NAME_FLAG = new Uint32Array(BUILTIN_KIND_COUNT)
const VNEXT_KIND_CANON_TAG_ID = new Uint16Array(BUILTIN_KIND_COUNT)
const VNEXT_KIND_ALLOWS_CANON_ATTR = new Uint8Array(BUILTIN_KIND_COUNT)

for (const k of [
  VNEXT_KIND_NOTICE, VNEXT_KIND_WNOTICE, VNEXT_KIND_SPOILERBOX, VNEXT_KIND_BOX, VNEXT_KIND_BOXW,
  VNEXT_KIND_LIST, VNEXT_KIND_QUOTE, VNEXT_KIND_CODE, VNEXT_KIND_SVG,
  VNEXT_KIND_HEADING, VNEXT_KIND_CENTER, VNEXT_KIND_RIGHT, VNEXT_KIND_LEFT, VNEXT_KIND_ALIGN,
  VNEXT_KIND_IMAGEMAP, VNEXT_KIND_LIST_ITEM, VNEXT_KIND_PARAGRAPH,
  VNEXT_KIND_TABLES, VNEXT_KIND_TABLE_ROW, VNEXT_KIND_GALLERY, VNEXT_KIND_COLUMNS,
  VNEXT_KIND_SEPARATOR, VNEXT_KIND_SCROLL, VNEXT_KIND_CONTAINER,
  VNEXT_KIND_PROFILECARD, VNEXT_KIND_BEATMAP, VNEXT_KIND_PROGRESS, VNEXT_KIND_DIVIDER, VNEXT_KIND_SCORE,
  VNEXT_KIND_COMPOSITION, VNEXT_KIND_PANE,
]) {
  VNEXT_KIND_IS_COUNTED_BLOCK[k] = 1
  VNEXT_KIND_BREAKS_PARAGRAPH[k] = 1
}
VNEXT_KIND_BREAKS_PARAGRAPH[VNEXT_KIND_DOCUMENT] = 1
VNEXT_KIND_BREAKS_PARAGRAPH[VNEXT_KIND_SPACING] = 1
VNEXT_KIND_BREAKS_PARAGRAPH[VNEXT_KIND_EMPTY_LINE] = 1
VNEXT_KIND_BREAKS_PARAGRAPH[VNEXT_KIND_DISCARDED_TAG] = 1

for (const k of [
  VNEXT_KIND_BOX, VNEXT_KIND_BOXW, VNEXT_KIND_SPOILERBOX,
  VNEXT_KIND_QUOTE, VNEXT_KIND_NOTICE, VNEXT_KIND_HEADING, VNEXT_KIND_IMAGEMAP,
]) {
  VNEXT_KIND_IS_LANDMARK[k] = 1
}

VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_BOLD] = VNEXT_FLAG_HAS_BOLD
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_ITALIC] = VNEXT_FLAG_HAS_ITALIC
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_UNDERLINE] = VNEXT_FLAG_HAS_UNDERLINE
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_STRIKETHROUGH] = VNEXT_FLAG_HAS_STRIKE
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_CENTER] = VNEXT_FLAG_HAS_CENTER
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_LEFT] = VNEXT_FLAG_HAS_LEFT
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_RIGHT] = VNEXT_FLAG_HAS_RIGHT
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_HEADING] = VNEXT_FLAG_HAS_HEADING
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_SPOILER] = VNEXT_FLAG_HAS_SPOILER
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_NOTICE] = VNEXT_FLAG_HAS_NOTICE
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_COLOR] = VNEXT_FLAG_HAS_COLOR
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_FONT_SIZE] = VNEXT_FLAG_HAS_FONT_SIZE
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_URL] = VNEXT_FLAG_HAS_URL
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_LIST] = VNEXT_FLAG_HAS_LIST
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_CODE] = VNEXT_FLAG_HAS_CODE
VNEXT_KIND_SAME_NAME_FLAG[VNEXT_KIND_INLINE_CODE] = VNEXT_FLAG_HAS_INLINE_CODE

VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_BOLD] = VNEXT_TAG_B
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_ITALIC] = VNEXT_TAG_I
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_UNDERLINE] = VNEXT_TAG_U
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_STRIKETHROUGH] = VNEXT_TAG_S
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_CENTER] = VNEXT_TAG_CENTRE
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_LEFT] = VNEXT_TAG_LEFT
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_RIGHT] = VNEXT_TAG_RIGHT
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_QUOTE] = VNEXT_TAG_QUOTE
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_NOTICE] = VNEXT_TAG_NOTICE
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_SPOILER] = VNEXT_TAG_SPOILER
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_HEADING] = VNEXT_TAG_HEADING
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_CODE] = VNEXT_TAG_CODE
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_INLINE_CODE] = VNEXT_TAG_C
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_LIST] = VNEXT_TAG_LIST
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_BOX] = VNEXT_TAG_BOX
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_COLOR] = VNEXT_TAG_COLOR
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_URL] = VNEXT_TAG_URL
VNEXT_KIND_CANON_TAG_ID[VNEXT_KIND_FONT_SIZE] = VNEXT_TAG_SIZE

VNEXT_KIND_ALLOWS_CANON_ATTR[VNEXT_KIND_BOX] = 1
VNEXT_KIND_ALLOWS_CANON_ATTR[VNEXT_KIND_COLOR] = 1
VNEXT_KIND_ALLOWS_CANON_ATTR[VNEXT_KIND_URL] = 1
VNEXT_KIND_ALLOWS_CANON_ATTR[VNEXT_KIND_FONT_SIZE] = 1

// ─── Dialect TagId → KindId Tables (O(1) lookup) ───────────────

const OSU_TAG_TO_KIND = new Uint16Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
OSU_TAG_TO_KIND[VNEXT_TAG_B] = VNEXT_KIND_BOLD
OSU_TAG_TO_KIND[VNEXT_TAG_I] = VNEXT_KIND_ITALIC
OSU_TAG_TO_KIND[VNEXT_TAG_U] = VNEXT_KIND_UNDERLINE
OSU_TAG_TO_KIND[VNEXT_TAG_S] = VNEXT_KIND_STRIKETHROUGH
OSU_TAG_TO_KIND[VNEXT_TAG_STRIKE] = VNEXT_KIND_STRIKETHROUGH
OSU_TAG_TO_KIND[VNEXT_TAG_COLOR] = VNEXT_KIND_COLOR
OSU_TAG_TO_KIND[VNEXT_TAG_COLOUR] = VNEXT_KIND_COLOR
OSU_TAG_TO_KIND[VNEXT_TAG_SIZE] = VNEXT_KIND_FONT_SIZE
OSU_TAG_TO_KIND[VNEXT_TAG_C] = VNEXT_KIND_INLINE_CODE
OSU_TAG_TO_KIND[VNEXT_TAG_CODE] = VNEXT_KIND_CODE
OSU_TAG_TO_KIND[VNEXT_TAG_SPOILER] = VNEXT_KIND_SPOILER
OSU_TAG_TO_KIND[VNEXT_TAG_CENTRE] = VNEXT_KIND_CENTER
OSU_TAG_TO_KIND[VNEXT_TAG_CENTER] = VNEXT_KIND_CENTER
OSU_TAG_TO_KIND[VNEXT_TAG_RIGHT] = VNEXT_KIND_RIGHT
OSU_TAG_TO_KIND[VNEXT_TAG_LEFT] = VNEXT_KIND_LEFT
OSU_TAG_TO_KIND[VNEXT_TAG_URL] = VNEXT_KIND_URL
OSU_TAG_TO_KIND[VNEXT_TAG_EMAIL] = VNEXT_KIND_EMAIL
OSU_TAG_TO_KIND[VNEXT_TAG_PROFILE] = VNEXT_KIND_PROFILE
OSU_TAG_TO_KIND[VNEXT_TAG_IMG] = VNEXT_KIND_IMAGE
OSU_TAG_TO_KIND[VNEXT_TAG_YOUTUBE] = VNEXT_KIND_VIDEO
OSU_TAG_TO_KIND[VNEXT_TAG_AUDIO] = VNEXT_KIND_AUDIO
OSU_TAG_TO_KIND[VNEXT_TAG_IMAGEMAP] = VNEXT_KIND_IMAGEMAP
OSU_TAG_TO_KIND[VNEXT_TAG_QUOTE] = VNEXT_KIND_QUOTE
OSU_TAG_TO_KIND[VNEXT_TAG_NOTICE] = VNEXT_KIND_NOTICE
OSU_TAG_TO_KIND[VNEXT_TAG_SPOILERBOX] = VNEXT_KIND_SPOILERBOX
OSU_TAG_TO_KIND[VNEXT_TAG_BOX] = VNEXT_KIND_BOX
OSU_TAG_TO_KIND[VNEXT_TAG_LIST] = VNEXT_KIND_LIST
OSU_TAG_TO_KIND[VNEXT_TAG_STAR] = VNEXT_KIND_LIST_ITEM
OSU_TAG_TO_KIND[VNEXT_TAG_HEADING] = VNEXT_KIND_HEADING
OSU_TAG_TO_KIND[VNEXT_TAG_EMPTY_LINE] = VNEXT_KIND_EMPTY_LINE

const MILIASTRY_TAG_TO_KIND = new Uint16Array(OSU_TAG_TO_KIND)
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_FONT] = VNEXT_KIND_FONT
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_ZALGO] = VNEXT_KIND_ZALGO
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_AESTHETIC] = VNEXT_KIND_AESTHETIC
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_SPARKLE] = VNEXT_KIND_SPARKLE
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_BUBBLE] = VNEXT_KIND_BUBBLE
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_FLOWER] = VNEXT_KIND_FLOWER
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_GRADIENT] = VNEXT_KIND_GRADIENT
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_GROW] = VNEXT_KIND_GROW
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_SINEWAVE] = VNEXT_KIND_SINEWAVE
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_RAINBOW] = VNEXT_KIND_RAINBOW
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_PAINT] = VNEXT_KIND_PAINT
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_SVG] = VNEXT_KIND_SVG
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_GROUP] = VNEXT_KIND_GROUP
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_PROFILECARD] = VNEXT_KIND_PROFILECARD
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_PROFILE_CARD] = VNEXT_KIND_PROFILECARD
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_BEATMAP] = VNEXT_KIND_BEATMAP
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_PROGRESS] = VNEXT_KIND_PROGRESS
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_DIVIDER] = VNEXT_KIND_DIVIDER
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_SCORE] = VNEXT_KIND_SCORE
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_COMPOSITION] = VNEXT_KIND_COMPOSITION
MILIASTRY_TAG_TO_KIND[VNEXT_TAG_PANE] = VNEXT_KIND_PANE

const LYNE_TAG_TO_KIND = new Uint16Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
LYNE_TAG_TO_KIND[VNEXT_TAG_B] = VNEXT_KIND_BOLD
LYNE_TAG_TO_KIND[VNEXT_TAG_I] = VNEXT_KIND_ITALIC
LYNE_TAG_TO_KIND[VNEXT_TAG_U] = VNEXT_KIND_UNDERLINE
LYNE_TAG_TO_KIND[VNEXT_TAG_S] = VNEXT_KIND_STRIKETHROUGH
LYNE_TAG_TO_KIND[VNEXT_TAG_STRIKE] = VNEXT_KIND_STRIKETHROUGH
LYNE_TAG_TO_KIND[VNEXT_TAG_COLOR] = VNEXT_KIND_COLOR
LYNE_TAG_TO_KIND[VNEXT_TAG_COLOUR] = VNEXT_KIND_COLOR
LYNE_TAG_TO_KIND[VNEXT_TAG_SIZE] = VNEXT_KIND_FONT_SIZE
LYNE_TAG_TO_KIND[VNEXT_TAG_FONT] = VNEXT_KIND_FONT
LYNE_TAG_TO_KIND[VNEXT_TAG_C] = VNEXT_KIND_INLINE_CODE
LYNE_TAG_TO_KIND[VNEXT_TAG_CODE] = VNEXT_KIND_CODE
LYNE_TAG_TO_KIND[VNEXT_TAG_URL] = VNEXT_KIND_URL
LYNE_TAG_TO_KIND[VNEXT_TAG_EMAIL] = VNEXT_KIND_EMAIL
LYNE_TAG_TO_KIND[VNEXT_TAG_PROFILE] = VNEXT_KIND_PROFILE
LYNE_TAG_TO_KIND[VNEXT_TAG_GUILD] = VNEXT_KIND_GUILD
LYNE_TAG_TO_KIND[VNEXT_TAG_MAP] = VNEXT_KIND_MAP
LYNE_TAG_TO_KIND[VNEXT_TAG_IMG] = VNEXT_KIND_IMAGE
LYNE_TAG_TO_KIND[VNEXT_TAG_YOUTUBE] = VNEXT_KIND_VIDEO
LYNE_TAG_TO_KIND[VNEXT_TAG_AUDIO] = VNEXT_KIND_AUDIO
LYNE_TAG_TO_KIND[VNEXT_TAG_VIDEO] = VNEXT_KIND_VIDEO
LYNE_TAG_TO_KIND[VNEXT_TAG_IMAGEMAP] = VNEXT_KIND_IMAGEMAP
LYNE_TAG_TO_KIND[VNEXT_TAG_HEADING] = VNEXT_KIND_HEADING
LYNE_TAG_TO_KIND[VNEXT_TAG_NOTICE] = VNEXT_KIND_NOTICE
LYNE_TAG_TO_KIND[VNEXT_TAG_WNOTICE] = VNEXT_KIND_WNOTICE
LYNE_TAG_TO_KIND[VNEXT_TAG_QUOTE] = VNEXT_KIND_QUOTE
LYNE_TAG_TO_KIND[VNEXT_TAG_BOX] = VNEXT_KIND_BOX
LYNE_TAG_TO_KIND[VNEXT_TAG_BOXW] = VNEXT_KIND_BOXW
LYNE_TAG_TO_KIND[VNEXT_TAG_SPOILERBOX] = VNEXT_KIND_SPOILERBOX
LYNE_TAG_TO_KIND[VNEXT_TAG_SPOILER] = VNEXT_KIND_SPOILER
LYNE_TAG_TO_KIND[VNEXT_TAG_LIST] = VNEXT_KIND_LIST
LYNE_TAG_TO_KIND[VNEXT_TAG_STAR] = VNEXT_KIND_LIST_ITEM
LYNE_TAG_TO_KIND[VNEXT_TAG_CENTRE] = VNEXT_KIND_CENTER
LYNE_TAG_TO_KIND[VNEXT_TAG_CENTER] = VNEXT_KIND_CENTER
LYNE_TAG_TO_KIND[VNEXT_TAG_RIGHT] = VNEXT_KIND_RIGHT
LYNE_TAG_TO_KIND[VNEXT_TAG_ALIGN] = VNEXT_KIND_ALIGN
LYNE_TAG_TO_KIND[VNEXT_TAG_HR] = VNEXT_KIND_SEPARATOR
LYNE_TAG_TO_KIND[VNEXT_TAG_SEPARATOR] = VNEXT_KIND_SEPARATOR
LYNE_TAG_TO_KIND[VNEXT_TAG_PROFILECARD] = VNEXT_KIND_PROFILECARD
LYNE_TAG_TO_KIND[VNEXT_TAG_BEATMAP] = VNEXT_KIND_BEATMAP
LYNE_TAG_TO_KIND[VNEXT_TAG_PROGRESS] = VNEXT_KIND_PROGRESS
LYNE_TAG_TO_KIND[VNEXT_TAG_DIVIDER] = VNEXT_KIND_DIVIDER
LYNE_TAG_TO_KIND[VNEXT_TAG_SCORE] = VNEXT_KIND_SCORE
LYNE_TAG_TO_KIND[VNEXT_TAG_SCROLL] = VNEXT_KIND_SCROLL
LYNE_TAG_TO_KIND[VNEXT_TAG_EMPTY_LINE] = VNEXT_KIND_EMPTY_LINE
LYNE_TAG_TO_KIND[VNEXT_TAG_TABLES] = VNEXT_KIND_TABLES
LYNE_TAG_TO_KIND[VNEXT_TAG_ROW] = VNEXT_KIND_TABLE_ROW
LYNE_TAG_TO_KIND[VNEXT_TAG_COL] = VNEXT_KIND_TABLE_COL
LYNE_TAG_TO_KIND[VNEXT_TAG_TH] = VNEXT_KIND_TABLE_TH
LYNE_TAG_TO_KIND[VNEXT_TAG_GALLERY] = VNEXT_KIND_GALLERY
LYNE_TAG_TO_KIND[VNEXT_TAG_COLUMNS] = VNEXT_KIND_COLUMNS
LYNE_TAG_TO_KIND[VNEXT_TAG_SUP] = VNEXT_KIND_SUP
LYNE_TAG_TO_KIND[VNEXT_TAG_SUB] = VNEXT_KIND_SUB
LYNE_TAG_TO_KIND[VNEXT_TAG_ABBR] = VNEXT_KIND_ABBR
LYNE_TAG_TO_KIND[VNEXT_TAG_MARK] = VNEXT_KIND_MARK
LYNE_TAG_TO_KIND[VNEXT_TAG_KBD] = VNEXT_KIND_KBD
LYNE_TAG_TO_KIND[VNEXT_TAG_TOOLTIP] = VNEXT_KIND_TOOLTIP
LYNE_TAG_TO_KIND[VNEXT_TAG_FLIP] = VNEXT_KIND_FLIP
LYNE_TAG_TO_KIND[VNEXT_TAG_GRADIENT] = VNEXT_KIND_GRADIENT
LYNE_TAG_TO_KIND[VNEXT_TAG_RAW] = VNEXT_KIND_RAW
LYNE_TAG_TO_KIND[VNEXT_TAG_NOPARSE] = VNEXT_KIND_RAW
LYNE_TAG_TO_KIND[VNEXT_TAG_PLAIN] = VNEXT_KIND_PLAIN
LYNE_TAG_TO_KIND[VNEXT_TAG_EFFECT] = VNEXT_KIND_EFFECT
LYNE_TAG_TO_KIND[VNEXT_TAG_ANIM] = VNEXT_KIND_ANIM
LYNE_TAG_TO_KIND[VNEXT_TAG_CONTAINER] = VNEXT_KIND_CONTAINER
LYNE_TAG_TO_KIND[VNEXT_TAG_STYLE] = VNEXT_KIND_STYLE_TAG
for (const t of [VNEXT_TAG_GLOW, VNEXT_TAG_NEON, VNEXT_TAG_OUTLINE, VNEXT_TAG_SHIMMER, VNEXT_TAG_GHOST, VNEXT_TAG_RAINBOW, VNEXT_TAG_FIRE, VNEXT_TAG_ICE]) {
  LYNE_TAG_TO_KIND[t] = VNEXT_KIND_EFFECT
}
for (const t of [VNEXT_TAG_TYPEWRITER, VNEXT_TAG_WAVE, VNEXT_TAG_PULSE, VNEXT_TAG_SPARKLE, VNEXT_TAG_GLITCH, VNEXT_TAG_LEVITATE]) {
  LYNE_TAG_TO_KIND[t] = VNEXT_KIND_ANIM
}
for (const t of [VNEXT_TAG_STACK, VNEXT_TAG_FLEX, VNEXT_TAG_GRID, VNEXT_TAG_MIDDLE, VNEXT_TAG_SQUARE, VNEXT_TAG_CIRCLE, VNEXT_TAG_CARD, VNEXT_TAG_GLASS, VNEXT_TAG_NEON_BOX, VNEXT_TAG_NEONBOX]) {
  LYNE_TAG_TO_KIND[t] = VNEXT_KIND_CONTAINER
}

const DIV_UNITS_BY_TAG = new Uint8Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
DIV_UNITS_BY_TAG[VNEXT_TAG_BOX] = 2
DIV_UNITS_BY_TAG[VNEXT_TAG_SPOILERBOX] = 2
DIV_UNITS_BY_TAG[VNEXT_TAG_NOTICE] = 1
DIV_UNITS_BY_TAG[VNEXT_TAG_CENTRE] = 1
DIV_UNITS_BY_TAG[VNEXT_TAG_LEFT] = 1
DIV_UNITS_BY_TAG[VNEXT_TAG_RIGHT] = 1

const TAG_LEN_BY_ID = new Uint8Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
for (let i = 1; i < VNEXT_FIRST_DYNAMIC_TAG_ID; i++) {
  TAG_LEN_BY_ID[i] =
    i === VNEXT_TAG_B || i === VNEXT_TAG_I || i === VNEXT_TAG_U || i === VNEXT_TAG_S || i === VNEXT_TAG_C || i === VNEXT_TAG_STAR ? 1 :
    i === VNEXT_TAG_BOX || i === VNEXT_TAG_URL || i === VNEXT_TAG_IMG ? 3 :
    i === VNEXT_TAG_SIZE || i === VNEXT_TAG_CODE || i === VNEXT_TAG_LIST || i === VNEXT_TAG_LEFT || i === VNEXT_TAG_BOXW ? 4 :
    i === VNEXT_TAG_COLOR || i === VNEXT_TAG_QUOTE || i === VNEXT_TAG_RIGHT || i === VNEXT_TAG_EMAIL || i === VNEXT_TAG_AUDIO ? 5 :
    i === VNEXT_TAG_CENTRE || i === VNEXT_TAG_NOTICE || i === VNEXT_TAG_CENTER || i === VNEXT_TAG_STRIKE || i === VNEXT_TAG_COLOUR ? 6 :
    i === VNEXT_TAG_HEADING || i === VNEXT_TAG_SPOILER || i === VNEXT_TAG_PROFILE || i === VNEXT_TAG_YOUTUBE ? 7 :
    i === VNEXT_TAG_IMAGEMAP ? 8 :
    i === VNEXT_TAG_SPOILERBOX ? 10 : 0
}

// ─── Native SoA Postorder Collector ────────────────────────────

export class VNextNativeCollector {
  readonly source: string
  readonly kinds: string[]
  private customKindIndex: Map<string, number> | null = null

  kindIds: Uint16Array
  widths: Uint32Array
  leading: Uint32Array
  trailing: Uint32Array
  firstChild: Uint32Array
  childCounts: Uint32Array
  sizes: Uint32Array
  blocks: Uint32Array
  landmarks: Uint32Array
  flags: Uint32Array
  attrStarts: Uint32Array
  attrEnds: Uint32Array
  syntheticAttrs: Map<number, string> | null = null
  children: Uint32Array
  childrenCount = 0
  count = 0

  constructor(source: string, existingKinds?: readonly string[], estimatedNodes?: number) {
    this.source = source
    this.kinds = existingKinds && existingKinds.length >= BUILTIN_KIND_COUNT
      ? existingKinds.slice()
      : VNEXT_BUILTIN_KIND_NAMES.slice()
    const cap = Math.max(64, estimatedNodes ?? Math.min(Math.max(128, source.length >> 3), 1 << 20))
    this.kindIds = new Uint16Array(cap)
    this.widths = new Uint32Array(cap)
    this.leading = new Uint32Array(cap)
    this.trailing = new Uint32Array(cap)
    this.firstChild = new Uint32Array(cap)
    this.childCounts = new Uint32Array(cap)
    this.sizes = new Uint32Array(cap)
    this.blocks = new Uint32Array(cap)
    this.landmarks = new Uint32Array(cap)
    this.flags = new Uint32Array(cap)
    this.attrStarts = new Uint32Array(cap)
    this.attrEnds = new Uint32Array(cap)
    this.children = new Uint32Array(cap)
  }

  private growChildren(minCap: number): void {
    let nextCap = this.children.length * 2
    while (nextCap < minCap) nextCap *= 2
    const next = new Uint32Array(nextCap)
    next.set(this.children)
    this.children = next
  }

  private grow(newCap: number): void {
    const growU32 = (a: Uint32Array) => { const n = new Uint32Array(newCap); n.set(a); return n }
    const nKind = new Uint16Array(newCap); nKind.set(this.kindIds); this.kindIds = nKind
    this.widths = growU32(this.widths)
    this.leading = growU32(this.leading)
    this.trailing = growU32(this.trailing)
    this.firstChild = growU32(this.firstChild)
    this.childCounts = growU32(this.childCounts)
    this.sizes = growU32(this.sizes)
    this.blocks = growU32(this.blocks)
    this.landmarks = growU32(this.landmarks)
    this.flags = growU32(this.flags)
    this.attrStarts = growU32(this.attrStarts)
    this.attrEnds = growU32(this.attrEnds)
  }

  internKind(kind: string): number {
    if (this.customKindIndex === null) {
      this.customKindIndex = new Map()
      for (let i = 0; i < this.kinds.length; i++) this.customKindIndex.set(this.kinds[i], i)
    }
    let id = this.customKindIndex.get(kind)
    if (id === undefined) {
      id = this.kinds.length
      this.customKindIndex.set(kind, id)
      this.kinds.push(kind)
    }
    return id
  }

  attrTextOf(row: number): string {
    const syn = this.syntheticAttrs?.get(row)
    if (syn !== undefined) return syn
    const s = this.attrStarts[row]
    const e = this.attrEnds[row]
    return e > s ? this.source.slice(s, e) : ''
  }

  /** Zero-slice check for `[` inside a row's attribute span. */
  attrHasBracket(row: number): boolean {
    const syn = this.syntheticAttrs?.get(row)
    if (syn !== undefined) return syn.indexOf('[') !== -1
    const s = this.attrStarts[row]
    const e = this.attrEnds[row]
    if (e <= s) return false
    const idx = this.source.indexOf('[', s)
    return idx !== -1 && idx < e
  }

  appendLeaf(kindId: number, width: number, nodeFlags: number, srcStart: number, srcEnd: number): number {
    const idx = this.count++
    if (idx === this.widths.length) this.grow(idx * 2)
    this.kindIds[idx] = kindId
    this.widths[idx] = width
    this.sizes[idx] = 1
    this.blocks[idx] = kindId < BUILTIN_KIND_COUNT ? VNEXT_KIND_IS_COUNTED_BLOCK[kindId] : 0
    this.landmarks[idx] = kindId < BUILTIN_KIND_COUNT ? VNEXT_KIND_IS_LANDMARK[kindId] : 0
    this.flags[idx] = nodeFlags
    this.attrStarts[idx] = srcStart
    this.attrEnds[idx] = srcEnd
    return idx
  }

  appendNode(
    kindId: number,
    children: readonly number[],
    leading: number,
    trailing: number,
    selfExportFlags: number,
    attrStart: number,
    attrEnd: number,
    syntheticAttr?: string,
  ): number {
    const first = this.childrenCount
    let width = leading + trailing
    let size = 1
    const isBlock = kindId < BUILTIN_KIND_COUNT ? VNEXT_KIND_IS_COUNTED_BLOCK[kindId] : 0
    let blocks = isBlock
    let landmarks = kindId < BUILTIN_KIND_COUNT ? VNEXT_KIND_IS_LANDMARK[kindId] : 0
    let childFlags = 0
    let colors = 0
    const len = children.length
    if (first + len > this.children.length) this.growChildren(first + len)
    const dst = this.children
    for (let i = 0; i < len; i++) {
      const c = children[i]
      dst[first + i] = c
      width += this.widths[c]
      size += this.sizes[c]
      blocks += this.blocks[c]
      landmarks += this.landmarks[c]
      childFlags |= this.flags[c]
      if (colors < 3 && this.kindIds[c] === VNEXT_KIND_COLOR) colors++
    }
    this.childrenCount = first + len

    const selfExport = selfExportFlags < 0
      ? defaultNodeExportFlags(kindId, this.source, attrStart, attrEnd, syntheticAttr)
      : selfExportFlags & VNEXT_EXPORT_FLAGS_MASK

    let summary = childFlags | selfExport | computeNodeStructuralFlags(
      kindId,
      len,
      childFlags,
      colors,
      isBlock,
      this.source,
      attrStart,
      attrEnd,
      syntheticAttr,
    )
    if (trailing > 0 && len > 0) {
      const last = children[len - 1]
      if (this.leading[last] > 0 && this.trailing[last] === 0) {
        summary |= VNEXT_FLAG_HAS_CROSSING
      }
    }

    const idx = this.count++
    if (idx === this.widths.length) this.grow(idx * 2)
    this.kindIds[idx] = kindId
    this.widths[idx] = width
    this.leading[idx] = leading
    this.trailing[idx] = trailing
    this.firstChild[idx] = first
    this.childCounts[idx] = len
    this.sizes[idx] = size
    this.blocks[idx] = blocks
    this.landmarks[idx] = landmarks
    this.flags[idx] = summary
    this.attrStarts[idx] = attrStart
    this.attrEnds[idx] = attrEnd
    if (syntheticAttr !== undefined) {
      (this.syntheticAttrs ??= new Map()).set(idx, syntheticAttr)
    }
    return idx
  }
}

// ─── Zero-Slice Flag Helpers ───────────────────────────────────

function spanHasChar(source: string, start: number, end: number, code: number): boolean {
  for (let i = start; i < end; i++) {
    if (source.charCodeAt(i) === code) return true
  }
  return false
}

function spanHasNewline(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i)
    if (c === 10 || c === 13) return true
  }
  return false
}

function defaultNodeExportFlags(
  kindId: number,
  source: string,
  attrStart: number,
  attrEnd: number,
  syntheticAttr?: string,
): number {
  if (kindId === VNEXT_KIND_DOCUMENT || kindId === VNEXT_KIND_PARAGRAPH) return 0
  const hasDollar = syntheticAttr !== undefined
    ? syntheticAttr.indexOf('$') !== -1
    : (attrEnd > attrStart && spanHasChar(source, attrStart, attrEnd, 36 /* $ */))
  return hasDollar
    ? VNEXT_FLAG_NON_CANONICAL_EXPORT | VNEXT_FLAG_HAS_DOLLAR
    : VNEXT_FLAG_NON_CANONICAL_EXPORT
}

function computeNodeStructuralFlags(
  kindId: number,
  childCount: number,
  childFlags: number,
  directColors: number,
  isBlock: number,
  source: string,
  attrStart: number,
  attrEnd: number,
  syntheticAttr?: string,
): number {
  const tagBit = kindId < BUILTIN_KIND_COUNT ? VNEXT_KIND_SAME_NAME_FLAG[kindId] : 0
  let flags = tagBit !== 0 && (childFlags & tagBit) !== 0 ? tagBit | VNEXT_FLAG_HAS_SAME_NAME_NEST : tagBit

  if (syntheticAttr !== undefined) {
    if (syntheticAttr.length > 0 && (syntheticAttr.indexOf('\n') !== -1 || syntheticAttr.indexOf('\r') !== -1)) {
      flags |= VNEXT_FLAG_HAS_NEWLINE
    }
  } else if (attrEnd > attrStart && spanHasNewline(source, attrStart, attrEnd)) {
    flags |= VNEXT_FLAG_HAS_NEWLINE
  }
  if (directColors >= 3) flags |= VNEXT_FLAG_HAS_COLOR_RUN

  switch (kindId) {
    case VNEXT_KIND_DOCUMENT:
      flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_PARAGRAPH:
      if (childCount === 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_BOX:
      flags |= VNEXT_FLAG_HAS_LANDMARK
      if (childCount === 0 || attrEnd - attrStart <= 1 || source.charCodeAt(attrStart) !== 61) {
        flags |= VNEXT_FLAG_LINT_UNCLEAN
      }
      break
    case VNEXT_KIND_BOXW:
    case VNEXT_KIND_SPOILERBOX:
    case VNEXT_KIND_QUOTE:
    case VNEXT_KIND_IMAGEMAP:
      flags |= VNEXT_FLAG_HAS_LANDMARK | VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_HEADING:
      flags |= VNEXT_FLAG_HAS_SYMBOL | VNEXT_FLAG_HAS_LANDMARK
      if (childCount === 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_MAP:
      flags |= VNEXT_FLAG_HAS_SYMBOL | VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_COLOR:
      flags |= VNEXT_FLAG_HAS_COLOR
      if (childCount === 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_SPOILER:
      if (childCount === 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_BOLD:
      flags |= VNEXT_FLAG_HAS_BOLD
      if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_BOLD) !== 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_ITALIC:
      flags |= VNEXT_FLAG_HAS_ITALIC
      if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_ITALIC) !== 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_UNDERLINE:
      flags |= VNEXT_FLAG_HAS_UNDERLINE
      if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_UNDERLINE) !== 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_STRIKETHROUGH:
      flags |= VNEXT_FLAG_HAS_STRIKE
      if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_STRIKE) !== 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_NOTICE:
      flags |= VNEXT_FLAG_HAS_NOTICE | VNEXT_FLAG_HAS_LANDMARK
      if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_NOTICE) !== 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_INLINE_CODE:
      flags |= VNEXT_FLAG_HAS_INLINE_CODE
      if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_INLINE_CODE) !== 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_CENTER:
    case VNEXT_KIND_LEFT:
    case VNEXT_KIND_RIGHT:
      flags |= VNEXT_FLAG_HAS_ALIGN
      if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_ALIGN) !== 0) flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
    case VNEXT_KIND_URL:
      flags |= VNEXT_FLAG_HAS_URL | VNEXT_FLAG_LINT_UNCLEAN
      if (attrEnd > attrStart && spanHasChar(source, attrStart, attrEnd, 35 /* # */)) {
        flags |= VNEXT_FLAG_HAS_FRAGMENT_URL
      }
      break
    default:
      flags |= VNEXT_FLAG_LINT_UNCLEAN
      break
  }

  if (isBlock === 1 && ((flags | childFlags) & VNEXT_FLAG_HAS_NEWLINE) !== 0) {
    flags |= VNEXT_FLAG_HAS_MULTILINE_BLOCK
  }
  return flags
}

function isHexDigit(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

function frameExportFlagsNative(
  kindId: number,
  tagId: number,
  openHasUpper: boolean,
  closeHasUpper: boolean,
  attrStart: number,
  attrEnd: number,
  leadingWidth: number,
  trailingWidth: number,
  source: string,
): number {
  const attrLen = attrEnd - attrStart
  const flags = attrLen > 0 && spanHasChar(source, attrStart, attrEnd, 36 /* $ */) ? VNEXT_FLAG_HAS_DOLLAR : 0
  if (trailingWidth <= 0 || openHasUpper || closeHasUpper || kindId >= BUILTIN_KIND_COUNT) {
    return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
  }
  const canonTagId = VNEXT_KIND_CANON_TAG_ID[kindId]
  if (canonTagId === 0 || tagId !== canonTagId) {
    return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
  }
  const canonLen = TAG_LEN_BY_ID[canonTagId]
  if (trailingWidth !== canonLen + 3) {
    return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
  }

  if (VNEXT_KIND_ALLOWS_CANON_ATTR[kindId] === 0) {
    return attrLen === 0 && leadingWidth === canonLen + 2
      ? flags
      : flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
  }

  if (kindId === VNEXT_KIND_BOX) {
    if (attrLen === 0) return leadingWidth === 5 ? flags : flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    if (attrLen <= 1 || source.charCodeAt(attrStart) !== 61 || leadingWidth !== 5 + attrLen) {
      return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    }
    const c1 = source.charCodeAt(attrStart + 1)
    if (c1 === 34 || c1 === 39) return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    for (let i = attrStart + 1; i < attrEnd; i++) {
      const c = source.charCodeAt(i)
      if (c === 58 /* : */ || c === 91 /* [ */) return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    }
    return flags
  }

  if (kindId === VNEXT_KIND_COLOR) {
    if (
      attrLen !== 8 ||
      leadingWidth !== 15 ||
      source.charCodeAt(attrStart) !== 61 ||
      source.charCodeAt(attrStart + 1) !== 35 ||
      !isHexDigit(source.charCodeAt(attrStart + 2)) ||
      !isHexDigit(source.charCodeAt(attrStart + 3)) ||
      !isHexDigit(source.charCodeAt(attrStart + 4)) ||
      !isHexDigit(source.charCodeAt(attrStart + 5)) ||
      !isHexDigit(source.charCodeAt(attrStart + 6)) ||
      !isHexDigit(source.charCodeAt(attrStart + 7))
    ) {
      return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    }
    return flags
  }

  if (kindId === VNEXT_KIND_URL) {
    if (attrLen <= 1 || source.charCodeAt(attrStart) !== 61 || leadingWidth !== 5 + attrLen) {
      return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    }
    const c1 = source.charCodeAt(attrStart + 1)
    if (c1 === 34 || c1 === 39 || c1 === 32 || source.charCodeAt(attrEnd - 1) === 32) {
      return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    }
    return flags
  }

  // font_size: canonical only within osu! safe clamp range [50, 150]
  if (attrLen < 3 || attrLen > 4 || source.charCodeAt(attrStart) !== 61 || leadingWidth !== 6 + attrLen) {
    return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
  }
  let val = 0
  for (let i = attrStart + 1; i < attrEnd; i++) {
    const c = source.charCodeAt(i)
    if (c < 48 || c > 57) return flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
    val = val * 10 + (c - 48)
  }
  return val >= 50 && val <= 150 ? flags : flags | VNEXT_FLAG_NON_CANONICAL_EXPORT
}

// ─── Native SoA Osu Pairing ────────────────────────────────────

export interface VNextOsuTitleEvent {
  readonly pos: number
  readonly open: boolean
  readonly tagId: number
}

export interface VNextOsuListCarrier {
  readonly headStart: number
  readonly ordered: boolean
}

interface TitleTagRef {
  readonly pos: number
  readonly ownerIndex: number
  readonly ownerStart: number
}

interface TitleTagBuckets {
  openers: TitleTagRef[]
  closers: TitleTagRef[]
}

const OSU_URL_VALUE_RE = /^(?:https?|ftp):\/\/[^\n]+$/
const OSU_EMAIL_VALUE_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z-]+$/
const TITLE_CLOSER_RE = /\[\/(box|spoilerbox|notice|centre|left|right)\]/g
const TITLE_OPENER_RE = /\[(centre|left|right|notice)\]/g

const TITLE_NAME_TO_TAG_ID: Readonly<Record<string, number>> = {
  box: VNEXT_TAG_BOX,
  spoilerbox: VNEXT_TAG_SPOILERBOX,
  notice: VNEXT_TAG_NOTICE,
  centre: VNEXT_TAG_CENTRE,
  left: VNEXT_TAG_LEFT,
  right: VNEXT_TAG_RIGHT,
}

function isValidOsuColorSpan(source: string, start: number, end: number): boolean {
  const len = end - start
  if (len === 0) return false
  if (source.charCodeAt(start) === 35 /* # */) {
    if (len !== 7) return false
    for (let i = start + 1; i < end; i++) {
      if (!isHexDigit(source.charCodeAt(i))) return false
    }
    return true
  }
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i)
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false
  }
  return true
}

function isValidOsuDigitsSpan(source: string, start: number, end: number): boolean {
  if (end <= start) return false
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return true
}

function isQuoteOpenerValid(source: string, attrStart: number, attrEnd: number): boolean {
  const len = attrEnd - attrStart
  if (len === 0) return true
  if (len < 3) return false
  if (source.charCodeAt(attrStart) !== 61 /* = */) return false
  if (source.charCodeAt(attrStart + 1) !== 34 /* " */) return false
  if (source.charCodeAt(attrEnd - 1) !== 34 /* " */) return false
  for (let i = attrStart + 2; i < attrEnd - 1; i++) {
    const c = source.charCodeAt(i)
    if (c === 34 || c === 10 || c === 13) return false
  }
  return true
}

function isListOpenerValid(source: string, attrStart: number, attrEnd: number): boolean {
  const len = attrEnd - attrStart
  if (len === 0) return true
  if (len !== 2 || source.charCodeAt(attrStart) !== 61) return false
  const c = source.charCodeAt(attrStart + 1)
  return c === 49 /* 1 */ || c === 97 /* a */
}

interface OsuPairingAux {
  titleEvents?: Map<number, VNextOsuTitleEvent[]>
  listCarriers?: Map<number, VNextOsuListCarrier>
  listHeadItems?: Map<number, VNextOsuListCarrier>
}

// Lazy tag spec bitflags
const LAZY_DOTALL = 1
const LAZY_ALLOW_EMPTY = 2
const LAZY_VAL_COLOR = 4
const LAZY_VAL_DIGITS = 8
const LAZY_VAL_URL = 16
const LAZY_VAL_EMAIL = 32
const LAZY_HAS_BARE = 64

const LAZY_TAGS: readonly [tagId: number, spec: number][] = [
  [VNEXT_TAG_B, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_I, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_U, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_S, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_STRIKE, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_SPOILER, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_NOTICE, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_CENTRE, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_LEFT, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_RIGHT, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_C, LAZY_DOTALL | LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_COLOR, LAZY_DOTALL | LAZY_ALLOW_EMPTY | LAZY_VAL_COLOR],
  [VNEXT_TAG_SIZE, LAZY_DOTALL | LAZY_ALLOW_EMPTY | LAZY_VAL_DIGITS],
  [VNEXT_TAG_HEADING, LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_AUDIO, LAZY_ALLOW_EMPTY],
  [VNEXT_TAG_PROFILE, LAZY_VAL_DIGITS | LAZY_HAS_BARE],
  [VNEXT_TAG_EMAIL, LAZY_VAL_EMAIL | LAZY_HAS_BARE],
  [VNEXT_TAG_URL, LAZY_VAL_URL | LAZY_HAS_BARE],
  [VNEXT_TAG_YOUTUBE, 0],
]

/**
 * In-place SoA osu! pairing pass over `VNextTokenBuffer`.
 * Unsealed open/close tokens are marked with `VNEXT_TOK_FLAG_DEMOTED` — zero
 * token array copies and zero `BBCodeToken` object allocations.
 */
export function applyVNextOsuPairing(buf: VNextTokenBuffer): OsuPairingAux {
  const n = buf.count
  const source = buf.source
  const kinds = buf.kinds
  const flags = buf.flags
  const tagIds = buf.tagIds
  const starts = buf.starts
  const ends = buf.ends
  const attrStarts = buf.attrStarts
  const attrEnds = buf.attrEnds

  const aux: OsuPairingAux = {}
  const hasBoxAttrs = source.includes('[box=') || source.includes('[boxw=') || source.includes('[spoilerbox=')
  let titleTags: Map<number, TitleTagBuckets> | null = null

  // Pass 1: Demote neverSeal (`center`, `colour`) and collect box-title block tags
  for (let i = 0; i < n; i++) {
    const k = kinds[i]
    if (k === VNEXT_TOK_OPEN) {
      const tid = tagIds[i]
      if (tid === VNEXT_TAG_CENTER || tid === VNEXT_TAG_COLOUR) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED
        continue
      }
      if (hasBoxAttrs && (tid === VNEXT_TAG_BOX || tid === VNEXT_TAG_BOXW || tid === VNEXT_TAG_SPOILERBOX)) {
        const as = attrStarts[i]
        const ae = attrEnds[i]
        if (ae > as) {
          const attrs = source.slice(as, ae)
          if (attrs.includes('[')) {
            const base = ends[i] - attrs.length
            TITLE_CLOSER_RE.lastIndex = 0
            let m: RegExpExecArray | null
            while ((m = TITLE_CLOSER_RE.exec(attrs)) !== null) {
              const targetTid = TITLE_NAME_TO_TAG_ID[m[1]]
              titleTags ??= new Map()
              let entry = titleTags.get(targetTid)
              if (entry === undefined) titleTags.set(targetTid, (entry = { openers: [], closers: [] }))
              entry.closers.push({ pos: base + m.index, ownerIndex: i, ownerStart: starts[i] })
            }
            TITLE_OPENER_RE.lastIndex = 0
            while ((m = TITLE_OPENER_RE.exec(attrs)) !== null) {
              const targetTid = TITLE_NAME_TO_TAG_ID[m[1]]
              titleTags ??= new Map()
              let entry = titleTags.get(targetTid)
              if (entry === undefined) titleTags.set(targetTid, (entry = { openers: [], closers: [] }))
              entry.openers.push({ pos: base + m.index, ownerIndex: i, ownerStart: starts[i] })
            }
          }
        }
      }
    } else if (k === VNEXT_TOK_CLOSE) {
      const tid = tagIds[i]
      if (tid === VNEXT_TAG_CENTER || tid === VNEXT_TAG_COLOUR) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED
      }
    }
  }

  // Pass 2: `imagemap` content protection + newline collapsing
  let collapsed: Uint8Array | null = null
  if (source.indexOf('imagemap') !== -1) {
    collapsed = new Uint8Array(n)
    const closers: number[] = []
    for (let j = 0; j < n; j++) {
      if (kinds[j] === VNEXT_TOK_CLOSE && tagIds[j] === VNEXT_TAG_IMAGEMAP && (flags[j] & VNEXT_TOK_FLAG_HAS_UPPER) === 0) {
        closers.push(j)
      }
    }
    let nextCloser = 0
    let cursor = 0
    while (cursor < n) {
      let openIdx = -1
      for (let i = cursor; i < n; i++) {
        if ((flags[i] & VNEXT_TOK_FLAG_DEMOTED) !== 0 || kinds[i] !== VNEXT_TOK_OPEN || tagIds[i] !== VNEXT_TAG_IMAGEMAP) continue
        if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
        openIdx = i
        break
      }
      if (openIdx === -1) break
      while (nextCloser < closers.length && closers[nextCloser] <= openIdx) nextCloser++
      const closeIdx = nextCloser < closers.length ? closers[nextCloser] : -1
      if (closeIdx === -1) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; cursor = openIdx + 1; continue }
      if (starts[closeIdx] === ends[openIdx]) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; cursor = openIdx + 1; continue }
      for (let k = openIdx + 1; k < closeIdx; k++) {
        const tk = kinds[k]
        if (tk === VNEXT_TOK_OPEN || tk === VNEXT_TOK_CLOSE) flags[k] |= VNEXT_TOK_FLAG_DEMOTED
        else if (tk === VNEXT_TOK_NEWLINE) collapsed[k] = 1
      }
      cursor = closeIdx + 1
    }
  }

  // Pass 3: Single-pass integer-indexed token buckets + newline prefix sums
  const openersByTag: (number[] | undefined)[] = new Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
  const closersByTag: (number[] | undefined)[] = new Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
  const allByTag: (number[] | undefined)[] = new Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
  const nlBefore = new Int32Array(n + 1)
  let nl = 0
  for (let i = 0; i < n; i++) {
    const k = kinds[i]
    if (k === VNEXT_TOK_NEWLINE && (collapsed === null || collapsed[i] === 0)) nl++
    nlBefore[i + 1] = nl
    if (k !== VNEXT_TOK_OPEN && k !== VNEXT_TOK_CLOSE) continue
    const tid = tagIds[i]
    if (tid >= VNEXT_FIRST_DYNAMIC_TAG_ID) continue
    if (k === VNEXT_TOK_OPEN) {
      const list = openersByTag[tid]
      if (list !== undefined) list.push(i)
      else openersByTag[tid] = [i]
    } else {
      const list = closersByTag[tid]
      if (list !== undefined) list.push(i)
      else closersByTag[tid] = [i]
    }
    if (tid === VNEXT_TAG_BOX || tid === VNEXT_TAG_SPOILERBOX || tid === VNEXT_TAG_QUOTE || tid === VNEXT_TAG_LIST) {
      const all = allByTag[tid]
      if (all !== undefined) all.push(i)
      else allByTag[tid] = [i]
    }
  }

  // Pass 4: Lazy families
  const consumedClose = new Uint8Array(n)
  for (let li = 0; li < LAZY_TAGS.length; li++) {
    const [tid, spec] = LAZY_TAGS[li]
    const openers = openersByTag[tid]
    const closers = closersByTag[tid]
    const title = titleTags?.get(tid)
    const dotall = (spec & LAZY_DOTALL) !== 0
    if (dotall && title !== undefined && (title.closers.length > 0 || title.openers.length > 0)) {
      sealVNextLazyWithTitle(
        tid, spec, buf, openers ?? [], closers ?? [], title.openers, title.closers,
        aux.titleEvents ??= new Map(),
      )
      continue
    }
    if (openers === undefined && closers === undefined) continue
    const openersList = openers ?? []
    const closersList = closers ?? []
    const openersLen = openersList.length
    const closersLen = closersList.length
    const allowEmpty = (spec & LAZY_ALLOW_EMPTY) !== 0
    const hasVal = (spec & (LAZY_VAL_COLOR | LAZY_VAL_DIGITS | LAZY_VAL_URL | LAZY_VAL_EMAIL)) !== 0
    const hasBare = (spec & LAZY_HAS_BARE) !== 0
    const tagLen = TAG_LEN_BY_ID[tid]

    let nextOpener = 0
    let nextCloser = 0
    while (nextOpener < openersLen) {
      const openIdx = openersList[nextOpener++]
      if ((flags[openIdx] & VNEXT_TOK_FLAG_DEMOTED) !== 0) continue
      if ((flags[openIdx] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue }

      const rawAttrStart = starts[openIdx] + 1 + tagLen
      const rawAttrEnd = ends[openIdx] - 1
      const rawAttrLen = rawAttrEnd - rawAttrStart
      const valued = rawAttrLen > 0 && source.charCodeAt(rawAttrStart) === 61 /* = */

      if (hasVal) {
        if (valued) {
          let valid: boolean
          if ((spec & LAZY_VAL_COLOR) !== 0) valid = isValidOsuColorSpan(source, rawAttrStart + 1, rawAttrEnd)
          else if ((spec & LAZY_VAL_DIGITS) !== 0) valid = isValidOsuDigitsSpan(source, rawAttrStart + 1, rawAttrEnd)
          else if ((spec & LAZY_VAL_URL) !== 0) valid = OSU_URL_VALUE_RE.test(source.slice(rawAttrStart + 1, rawAttrEnd))
          else valid = OSU_EMAIL_VALUE_RE.test(source.slice(rawAttrStart + 1, rawAttrEnd))
          if (!valid) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue }
        } else if (!hasBare) {
          flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED
          continue
        }
      }
      if (hasBare && !valued && rawAttrLen !== 0) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      if (!hasVal && !hasBare && rawAttrLen !== 0) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue }

      while (
        nextCloser < closersLen &&
        (closersList[nextCloser] <= openIdx || (flags[closersList[nextCloser]] & (VNEXT_TOK_FLAG_DEMOTED | VNEXT_TOK_FLAG_HAS_UPPER)) !== 0)
      ) nextCloser++
      let closeIdx = nextCloser < closersLen ? closersList[nextCloser] : -1
      if (closeIdx !== -1 && !dotall && nlBefore[closeIdx] > nlBefore[openIdx + 1]) closeIdx = -1

      while (closeIdx !== -1 && !allowEmpty && starts[closeIdx] === ends[openIdx]) {
        flags[closeIdx] |= VNEXT_TOK_FLAG_DEMOTED
        nextCloser++
        while (nextCloser < closersLen && (flags[closersList[nextCloser]] & (VNEXT_TOK_FLAG_DEMOTED | VNEXT_TOK_FLAG_HAS_UPPER)) !== 0) nextCloser++
        closeIdx = nextCloser < closersLen ? closersList[nextCloser] : -1
        if (closeIdx !== -1 && !dotall && nlBefore[closeIdx] > nlBefore[openIdx + 1]) closeIdx = -1
      }

      if (closeIdx === -1) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue }

      if (hasBare && !valued) {
        if ((spec & LAZY_VAL_URL) !== 0) {
          if (!OSU_URL_VALUE_RE.test(source.slice(ends[openIdx], starts[closeIdx]))) {
            flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue
          }
        } else if ((spec & LAZY_VAL_EMAIL) !== 0) {
          if (!OSU_EMAIL_VALUE_RE.test(source.slice(ends[openIdx], starts[closeIdx]))) {
            flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue
          }
        }
      }

      while (nextOpener < openersLen && openersList[nextOpener] < closeIdx) {
        flags[openersList[nextOpener++]] |= VNEXT_TOK_FLAG_DEMOTED
      }
      consumedClose[closeIdx] = 1
      nextCloser++
    }

    for (let k = 0; k < closersLen; k++) {
      const i = closersList[k]
      if ((flags[i] & VNEXT_TOK_FLAG_DEMOTED) !== 0) continue
      if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0 || consumedClose[i] === 0) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED
      }
    }
  }

  // Pass 5: rawBlock (`code`)
  const codeOpeners = openersByTag[VNEXT_TAG_CODE]
  if (codeOpeners !== undefined) {
    for (let k = 0; k < codeOpeners.length; k++) {
      const i = codeOpeners[k]
      if ((flags[i] & VNEXT_TOK_FLAG_DEMOTED) !== 0) continue
      if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      if (ends[i] - 1 !== starts[i] + 5) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      let j = i + 1
      if (j < n && kinds[j] === VNEXT_TOK_TEXT && starts[j] === ends[i]) j++
      const isContiguousClose =
        j < n && kinds[j] === VNEXT_TOK_CLOSE && tagIds[j] === VNEXT_TAG_CODE &&
        starts[j] === (j > i + 1 ? ends[j - 1] : ends[i])
      if (!isContiguousClose) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      if ((flags[j] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0 || j === i + 1) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED
        flags[j] |= VNEXT_TOK_FLAG_DEMOTED
      }
    }
  }

  // Pass 6: alwaysSeal (`box`, `spoilerbox`)
  const boxAll = allByTag[VNEXT_TAG_BOX]
  if (boxAll !== undefined) {
    for (let k = 0; k < boxAll.length; k++) {
      const i = boxAll[k]
      if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      if (kinds[i] === VNEXT_TOK_OPEN) {
        const as = attrStarts[i]
        const ae = attrEnds[i]
        if (ae <= as || source.charCodeAt(as) !== 61 /* = */) flags[i] |= VNEXT_TOK_FLAG_DEMOTED
      }
    }
  }
  const sboxAll = allByTag[VNEXT_TAG_SPOILERBOX]
  if (sboxAll !== undefined) {
    for (let k = 0; k < sboxAll.length; k++) {
      const i = sboxAll[k]
      if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      if (kinds[i] === VNEXT_TOK_OPEN && attrEnds[i] > attrStarts[i]) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED
      }
    }
  }

  // Pass 7: countLimited (`quote`, `list`) + listCarriers
  for (const tid of [VNEXT_TAG_QUOTE, VNEXT_TAG_LIST]) {
    const all = allByTag[tid]
    if (all === undefined) continue
    const openers: number[] = []
    const closers: number[] = []
    for (let k = 0; k < all.length; k++) {
      const i = all[k]
      if ((flags[i] & VNEXT_TOK_FLAG_DEMOTED) !== 0) continue
      if (kinds[i] === VNEXT_TOK_OPEN) {
        if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) {
          flags[i] |= VNEXT_TOK_FLAG_DEMOTED
        } else {
          const ok = tid === VNEXT_TAG_QUOTE
            ? isQuoteOpenerValid(source, attrStarts[i], attrEnds[i])
            : isListOpenerValid(source, attrStarts[i], attrEnds[i])
          if (!ok) flags[i] |= VNEXT_TOK_FLAG_DEMOTED
          else openers.push(i)
        }
      } else if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) === 0) {
        closers.push(i)
      } else {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED
      }
    }
    const limit = openers.length < closers.length ? openers.length : closers.length
    for (let k = limit; k < openers.length; k++) flags[openers[k]] |= VNEXT_TOK_FLAG_DEMOTED
    for (let k = limit; k < closers.length; k++) flags[closers[k]] |= VNEXT_TOK_FLAG_DEMOTED

    if (tid === VNEXT_TAG_LIST && limit > 0) {
      findVNextListCarriers(buf, allByTag, openersByTag, openers.slice(0, limit), aux)
    }
  }

  // Pass 8: `img`
  const imgOpeners = openersByTag[VNEXT_TAG_IMG]
  if (imgOpeners !== undefined) {
    for (let k = 0; k < imgOpeners.length; k++) {
      const i = imgOpeners[k]
      if ((flags[i] & VNEXT_TOK_FLAG_DEMOTED) !== 0) continue
      if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      if (ends[i] - 1 !== starts[i] + 4) { flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      let j = i + 1
      while (j < n && kinds[j] !== VNEXT_TOK_OPEN && kinds[j] !== VNEXT_TOK_CLOSE) j++
      if (j >= n || kinds[j] !== VNEXT_TOK_CLOSE || tagIds[j] !== VNEXT_TAG_IMG) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue
      }
      if ((flags[j] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0 || starts[j] <= ends[i]) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue
      }
      const bPos = source.indexOf('[', ends[i])
      if (bPos !== -1 && bPos < starts[j]) {
        flags[i] |= VNEXT_TOK_FLAG_DEMOTED; continue
      }
    }
  }

  if (aux.titleEvents !== undefined) {
    if (aux.titleEvents.size === 0) aux.titleEvents = undefined
    else for (const events of aux.titleEvents.values()) events.sort((a, b) => a.pos - b.pos)
  }

  return aux
}

function sealVNextLazyWithTitle(
  tid: number,
  spec: number,
  buf: VNextTokenBuffer,
  openers: readonly number[],
  closers: readonly number[],
  titleOpeners: readonly TitleTagRef[],
  titleClosers: readonly TitleTagRef[],
  titleSink: Map<number, VNextOsuTitleEvent[]>,
): void {
  const source = buf.source
  const flags = buf.flags
  const starts = buf.starts
  const ends = buf.ends
  const tagLen = TAG_LEN_BY_ID[tid]
  const allowEmpty = (spec & LAZY_ALLOW_EMPTY) !== 0

  const opPos: number[] = []
  const opTok: number[] = []
  const opOwner: (TitleTagRef | null)[] = []
  const clPos: number[] = []
  const clTok: number[] = []
  const clOwner: (TitleTagRef | null)[] = []

  let a = 0, b = 0
  while (a < openers.length || b < titleOpeners.length) {
    const rPos = a < openers.length ? starts[openers[a]] : Infinity
    const tPos = b < titleOpeners.length ? titleOpeners[b].pos : Infinity
    if (rPos <= tPos) { opPos.push(rPos); opTok.push(openers[a++]); opOwner.push(null) }
    else { opPos.push(tPos); opTok.push(-1); opOwner.push(titleOpeners[b++]) }
  }
  a = 0; b = 0
  while (a < closers.length || b < titleClosers.length) {
    const rPos = a < closers.length ? starts[closers[a]] : Infinity
    const tPos = b < titleClosers.length ? titleClosers[b].pos : Infinity
    if (rPos <= tPos) { clPos.push(rPos); clTok.push(closers[a++]); clOwner.push(null) }
    else { clPos.push(tPos); clTok.push(-1); clOwner.push(titleClosers[b++]) }
  }

  const record = (owner: TitleTagRef, open: boolean, pos: number) => {
    const events = titleSink.get(owner.ownerStart)
    if (events === undefined) titleSink.set(owner.ownerStart, [{ pos, open, tagId: tid }])
    else events.push({ pos, open, tagId: tid })
  }

  const consumedClose = new Set<number>()
  let nextOpener = 0
  let nextCloser = 0
  while (nextOpener < opPos.length) {
    const openPos = opPos[nextOpener]
    const openIdx = opTok[nextOpener]
    const openOwner = opOwner[nextOpener]
    nextOpener++
    if (openIdx !== -1) {
      if ((flags[openIdx] & VNEXT_TOK_FLAG_DEMOTED) !== 0) continue
      if ((flags[openIdx] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) { flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue }
      if (ends[openIdx] - 1 !== starts[openIdx] + 1 + tagLen) {
        flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED; continue
      }
    }

    let hit = -1
    while (nextCloser < clPos.length) {
      if (clPos[nextCloser] <= openPos) { nextCloser++; continue }
      const cTok = clTok[nextCloser]
      if (cTok !== -1 && (flags[cTok] & (VNEXT_TOK_FLAG_DEMOTED | VNEXT_TOK_FLAG_HAS_UPPER)) !== 0) {
        nextCloser++; continue
      }
      hit = nextCloser
      break
    }
    if (hit === -1) {
      if (openIdx !== -1) flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED
      continue
    }

    const closeTok = clTok[hit]
    if (openIdx !== -1 && closeTok !== -1 && !allowEmpty && starts[closeTok] === ends[openIdx]) {
      flags[openIdx] |= VNEXT_TOK_FLAG_DEMOTED
      nextCloser++
      continue
    }

    const limit = clPos[hit]
    while (nextOpener < opPos.length && opPos[nextOpener] < limit) {
      const swallowed = opTok[nextOpener++]
      if (swallowed !== -1) flags[swallowed] |= VNEXT_TOK_FLAG_DEMOTED
    }

    const closeTitle = clOwner[hit]
    if (openOwner !== null && closeTitle !== null && closeTitle.ownerIndex === openOwner.ownerIndex) {
      nextCloser++
      continue
    }
    if (closeTitle !== null) record(closeTitle, false, clPos[hit])
    else consumedClose.add(closeTok)
    if (openOwner !== null) record(openOwner, true, openPos)
    nextCloser++
  }

  for (let k = 0; k < closers.length; k++) {
    const i = closers[k]
    if ((flags[i] & VNEXT_TOK_FLAG_DEMOTED) !== 0) continue
    if ((flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0 || !consumedClose.has(i)) {
      flags[i] |= VNEXT_TOK_FLAG_DEMOTED
    }
  }
}

function findVNextListCarriers(
  buf: VNextTokenBuffer,
  allByTag: (number[] | undefined)[],
  openersByTag: (number[] | undefined)[],
  sealedOpeners: readonly number[],
  aux: OsuPairingAux,
): void {
  const boxes = allByTag[VNEXT_TAG_BOX] ?? []
  const spoilerboxes = allByTag[VNEXT_TAG_SPOILERBOX] ?? []
  const items = openersByTag[VNEXT_TAG_STAR]
  if ((boxes.length === 0 && spoilerboxes.length === 0) || items === undefined || items.length === 0) return

  const kinds = buf.kinds
  const flags = buf.flags
  const tagIds = buf.tagIds
  const starts = buf.starts
  const attrStarts = buf.attrStarts
  const attrEnds = buf.attrEnds
  const source = buf.source

  const controls = [...boxes, ...spoilerboxes, ...(allByTag[VNEXT_TAG_LIST] ?? []), ...items].sort((a, b) => a - b)
  const n = controls.length
  const depth = new Int32Array(n + 1)
  for (let i = 0; i < n; i++) {
    const tok = controls[i]
    let d = depth[i]
    if ((flags[tok] & VNEXT_TOK_FLAG_HAS_UPPER) === 0) {
      const k = kinds[tok]
      const tid = tagIds[tok]
      if (k === VNEXT_TOK_OPEN) {
        if ((tid === VNEXT_TAG_BOX && attrEnds[tok] > attrStarts[tok] && source.charCodeAt(attrStarts[tok]) === 61) ||
            (tid === VNEXT_TAG_SPOILERBOX && attrEnds[tok] === attrStarts[tok])) d++
      } else if (k === VNEXT_TOK_CLOSE && (tid === VNEXT_TAG_BOX || tid === VNEXT_TAG_SPOILERBOX)) {
        if (d > 0) d--
      }
    }
    depth[i + 1] = d
  }

  const sealed = new Set(sealedOpeners)
  findCarrier: for (let o = 0; o < n; o++) {
    const opening = controls[o]
    if (!sealed.has(opening)) continue
    const atDepth = depth[o]
    if (atDepth === 0) continue

    let crossedBoundary = false
    let firstItem = -1
    let carrierToken = -1
    for (let i = o + 1; i < n; i++) {
      const tok = controls[i]
      const k = kinds[tok]
      const tid = tagIds[tok]
      const caseOk = (flags[tok] & VNEXT_TOK_FLAG_HAS_UPPER) === 0
      // A list close before the first item or multiple carriers rule out adoption.
      if (k === VNEXT_TOK_CLOSE && tid === VNEXT_TAG_LIST && caseOk) continue findCarrier
      if (k === VNEXT_TOK_OPEN && tid === VNEXT_TAG_STAR) { firstItem = i; break }
      if (sealed.has(tok)) {
        if (!crossedBoundary || carrierToken !== -1) continue findCarrier
        carrierToken = tok
      }
      if (k === VNEXT_TOK_CLOSE && caseOk && (tid === VNEXT_TAG_BOX || tid === VNEXT_TAG_SPOILERBOX) && depth[i + 1] < atDepth) {
        crossedBoundary = true
      }
    }

    if (!crossedBoundary || firstItem === -1) continue

    const as = attrStarts[opening]
    const ae = attrEnds[opening]
    const ordered = ae - as === 2 && source.charCodeAt(as) === 61 && (source.charCodeAt(as + 1) === 49 || source.charCodeAt(as + 1) === 97)
    const carrier: VNextOsuListCarrier = { headStart: starts[opening], ordered }

    if (carrierToken !== -1) {
      const cStart = starts[carrierToken]
      aux.listCarriers ??= new Map()
      if (!aux.listCarriers.has(cStart)) aux.listCarriers.set(cStart, carrier)
    } else {
      const itemStart = starts[controls[firstItem]]
      aux.listHeadItems ??= new Map()
      if (!aux.listHeadItems.has(itemStart)) aux.listHeadItems.set(itemStart, carrier)
    }
  }
}

// ─── Native Parser Entry Point ─────────────────────────────────

export interface VNextParseOptions {
  readonly dialect?: 'osu' | 'miliastry' | 'lyne'
  readonly pairing?: 'quasar' | 'osu'
  readonly strictMode?: boolean
  readonly normalizeParagraphs?: boolean
  readonly extraTags?: ReadonlyMap<string, string>
  readonly depth?: number
  readonly parseStateOut?: {
    stackDepthAtEnd: number
    endAutoClosed: readonly string[] | null
  }
}

interface ParserFrame {
  tagId: number
  kindId: number
  openHasUpper: boolean
  attrStart: number
  attrEnd: number
  syntheticAttr?: string
  children: number[]
  leadingWidth: number
  bodyClosed?: boolean
  tailChildren?: number[]
  preClosed?: number
  carrier?: VNextOsuListCarrier
  carried?: boolean
}

function isWhitespaceSpan(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return false
  }
  return true
}

export function parseVNextTokens(
  buf: VNextTokenBuffer,
  options: VNextParseOptions,
  col: VNextNativeCollector,
): number {
  const source = buf.source
  const n = buf.count
  const kinds = buf.kinds
  const flags = buf.flags
  const tagIds = buf.tagIds
  const starts = buf.starts
  const ends = buf.ends
  const attrStarts = buf.attrStarts
  const attrEnds = buf.attrEnds

  const strictMode = options.strictMode ?? false
  const dialect = options.dialect ?? 'miliastry'
  const isOsu = options.pairing === 'osu'
  const normalizeParagraphs = options.normalizeParagraphs ?? true
  const extraTags = options.extraTags
  const depthLimit = VNEXT_MAX_NESTING_DEPTH - (options.depth ?? 0)

  const dialectTable =
    dialect === 'osu' ? OSU_TAG_TO_KIND :
    dialect === 'lyne' ? LYNE_TAG_TO_KIND :
    MILIASTRY_TAG_TO_KIND

  // In-place osu! pairing (zero token array copy!)
  let titleEvents: Map<number, VNextOsuTitleEvent[]> | undefined
  let listCarriers: Map<number, VNextOsuListCarrier> | undefined
  let listHeadItems: Map<number, VNextOsuListCarrier> | undefined
  if (isOsu) {
    const aux = applyVNextOsuPairing(buf)
    titleEvents = aux.titleEvents
    listCarriers = aux.listCarriers
    listHeadItems = aux.listHeadItems
  }

  // Amortized O(1) monotonic `$` cursor for text leaves
  const srcLen = source.length
  let nextDollar = source.indexOf('$')
  if (nextDollar === -1) nextDollar = srcLen

  function emitTextLeaf(start: number, end: number, isRaw: boolean): number {
    const width = end - start
    if (nextDollar < start) {
      nextDollar = source.indexOf('$', start)
      if (nextDollar === -1) nextDollar = srcLen
    }
    let f = nextDollar < end ? VNEXT_FLAG_HAS_DOLLAR : 0
    if (isRaw && spanHasNewline(source, start, end)) f |= VNEXT_FLAG_HAS_NEWLINE
    if (width >= 3 && source.charCodeAt(start) === 91 && source.charCodeAt(end - 1) === 93) {
      f |= VNEXT_FLAG_LINT_UNCLEAN
    }
    return col.appendLeaf(VNEXT_KIND_TEXT, width, f, start, end)
  }

  function emitDiscardedLeaf(kindId: number, start: number, end: number): number {
    const width = end - start
    if (nextDollar < start) {
      nextDollar = source.indexOf('$', start)
      if (nextDollar === -1) nextDollar = srcLen
    }
    let f = VNEXT_FLAG_NON_CANONICAL_EXPORT | VNEXT_FLAG_LINT_UNCLEAN
    if (nextDollar < end) f |= VNEXT_FLAG_HAS_DOLLAR
    if (spanHasNewline(source, start, end)) f |= VNEXT_FLAG_HAS_NEWLINE
    return col.appendLeaf(kindId, width, f, start, end)
  }

  const root: number[] = []
  const stack: ParserFrame[] = []
  const autoClosed = new Set<number>()
  let overflow: Map<number, number> | null = null

  function currentBucket(): number[] {
    if (stack.length === 0) return root
    const top = stack[stack.length - 1]
    return top.bodyClosed ? top.tailChildren! : top.children
  }

  function addToParent(node: number): void {
    currentBucket().push(node)
  }

  function closeFrame(frame: ParserFrame, trailingWidth: number, closeHasUpper = false): number {
    if (overflow !== null && overflow.size > 0) overflow.clear()
    const hasTail = frame.bodyClosed === true && frame.tailChildren !== undefined && frame.tailChildren.length > 0
    const children = hasTail
      ? [...frame.children, col.appendNode(VNEXT_KIND_BOX_TAIL, frame.tailChildren!, 0, 0, -1, 0, 0)]
      : frame.children
    const selfFlags = hasTail || frame.bodyClosed === true || frame.syntheticAttr !== undefined
      ? VNEXT_FLAG_NON_CANONICAL_EXPORT | (
          frame.syntheticAttr !== undefined
            ? (frame.syntheticAttr.indexOf('$') !== -1 ? VNEXT_FLAG_HAS_DOLLAR : 0)
            : (frame.attrEnd > frame.attrStart && spanHasChar(source, frame.attrStart, frame.attrEnd, 36) ? VNEXT_FLAG_HAS_DOLLAR : 0)
        )
      : frameExportFlagsNative(
          frame.kindId,
          frame.tagId,
          frame.openHasUpper,
          closeHasUpper,
          frame.attrStart,
          frame.attrEnd,
          frame.leadingWidth,
          trailingWidth,
          source,
        )
    return col.appendNode(
      frame.kindId,
      children,
      frame.leadingWidth,
      trailingWidth,
      selfFlags,
      frame.attrStart,
      frame.attrEnd,
      frame.syntheticAttr,
    )
  }

  function availableDivUnits(frame: ParserFrame): number {
    const tid = frame.tagId
    if (tid >= VNEXT_FIRST_DYNAMIC_TAG_ID) return 0
    const total = DIV_UNITS_BY_TAG[tid]
    if (total === 0) return 0
    return total - (frame.preClosed ?? 0) - (frame.bodyClosed ? 1 : 0)
  }

  function closeDivUnits(tagId: number, closeWidth: number, tokStart: number, tokEnd: number, closeHasUpper: boolean, titlePhase = false): void {
    const needed = DIV_UNITS_BY_TAG[tagId]
    let anyAvailable = false
    for (let j = stack.length - 1; j >= 0; j--) {
      if (availableDivUnits(stack[j]) > 0) { anyAvailable = true; break }
    }
    if (!anyAvailable) {
      currentBucket().push(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_BOX_CLOSE, tokStart, tokEnd))
      return
    }

    const top0 = stack[stack.length - 1]
    const clean = !titlePhase && top0.tagId === tagId && availableDivUnits(top0) === needed
    let remaining = needed
    while (remaining > 0 && stack.length > 0) {
      const top = stack[stack.length - 1]
      const avail = availableDivUnits(top)
      if (avail === 0) {
        const inner = stack.pop()!
        currentBucket().push(closeFrame(inner, 0))
        autoClosed.add(inner.tagId)
        continue
      }
      const take = avail < remaining ? avail : remaining
      remaining -= take
      if (take === avail) {
        stack.pop()
        const isCleanTop = clean && top === top0
        currentBucket().push(closeFrame(top, isCleanTop ? closeWidth : 0, isCleanTop && closeHasUpper))
      } else if (titlePhase) {
        top.preClosed = (top.preClosed ?? 0) + take
      } else {
        top.bodyClosed = true
        top.tailChildren = []
      }
    }
    if (!clean && !titlePhase) {
      currentBucket().push(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_TAG, tokStart, tokEnd))
    }
  }

  function keepTooDeep(tagId: number, tokStart: number, tokEnd: number): void {
    currentBucket().push(emitTextLeaf(tokStart, tokEnd, false))
    overflow ??= new Map()
    overflow.set(tagId, (overflow.get(tagId) ?? 0) + 1)
  }

  function onOpen(i: number): void {
    const tagId = tagIds[i]
    const tokStart = starts[i]
    const tokEnd = ends[i]
    const as = attrStarts[i]
    const ae = attrEnds[i]
    const openHasUpper = (flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0

    let kindId = tagId < VNEXT_FIRST_DYNAMIC_TAG_ID ? dialectTable[tagId] : VNEXT_KIND_CUSTOM
    if (kindId === VNEXT_KIND_CUSTOM) {
      if (extraTags !== undefined) {
        const pluginKind = extraTags.get(buf.tagNameOf(tagId))
        if (pluginKind !== undefined) {
          kindId = col.internKind(pluginKind)
        }
      }
      if (kindId === VNEXT_KIND_CUSTOM) {
        currentBucket().push(emitTextLeaf(tokStart, tokEnd, false))
        return
      }
    }

    if (tagId === VNEXT_TAG_STAR) {
      if (stack.length > 0 && stack[stack.length - 1].tagId === VNEXT_TAG_STAR) {
        addToParent(closeFrame(stack.pop()!, 0))
      }
      if (stack.length >= depthLimit) {
        keepTooDeep(tagId, tokStart, tokEnd)
        return
      }
      autoClosed.delete(tagId)
      const parent = stack[stack.length - 1]
      const headBody = listHeadItems?.get(tokStart)
      if (headBody !== undefined && stack.length + 1 < depthLimit) {
        autoClosed.delete(VNEXT_TAG_LIST)
        const bucket = currentBucket()
        const absorbed: number[] = []
        while (bucket.length > 0) {
          const last = bucket[bucket.length - 1]
          const lk = col.kindIds[last]
          if (lk !== VNEXT_KIND_SPACING && lk !== VNEXT_KIND_EMPTY_LINE &&
              !(lk === VNEXT_KIND_TEXT && isWhitespaceSpan(source, col.attrStarts[last], col.attrEnds[last]))) break
          absorbed.push(bucket.pop()!)
        }
        absorbed.reverse()
        stack.push({
          tagId: VNEXT_TAG_LIST,
          kindId: VNEXT_KIND_LIST,
          openHasUpper: false,
          attrStart: 0,
          attrEnd: 0,
          syntheticAttr: headBody.ordered ? '=1' : '',
          children: absorbed,
          leadingWidth: 0,
        })
      }
      stack.push({
        tagId,
        kindId,
        openHasUpper,
        attrStart: as,
        attrEnd: ae,
        children: [],
        leadingWidth: tokEnd - tokStart,
      })
      if (headBody === undefined && stack.length + 2 <= depthLimit && parent !== undefined &&
          parent.tagId === VNEXT_TAG_LIST && parent.carrier !== undefined && !parent.carried) {
        parent.carried = true
        stack.push({
          tagId: VNEXT_TAG_LIST,
          kindId: VNEXT_KIND_LIST,
          openHasUpper: false,
          attrStart: 0,
          attrEnd: 0,
          syntheticAttr: parent.carrier.ordered ? '=1' : '',
          children: [],
          leadingWidth: 0,
        })
        stack.push({
          tagId: VNEXT_TAG_STAR,
          kindId: VNEXT_KIND_LIST_ITEM,
          openHasUpper: false,
          attrStart: 0,
          attrEnd: 0,
          children: [],
          leadingWidth: 0,
        })
      }
      return
    }

    if (kindId === VNEXT_KIND_SEPARATOR || kindId === VNEXT_KIND_SCORE || kindId === VNEXT_KIND_DIVIDER) {
      const f = defaultNodeExportFlags(kindId, source, as, ae) |
        computeNodeStructuralFlags(kindId, 0, 0, 0, VNEXT_KIND_IS_COUNTED_BLOCK[kindId], source, as, ae)
      currentBucket().push(col.appendLeaf(kindId, tokEnd - tokStart, f, as, ae))
      return
    }

    let syntheticAttr: string | undefined
    if (kindId === VNEXT_KIND_EFFECT || kindId === VNEXT_KIND_ANIM || kindId === VNEXT_KIND_CONTAINER) {
      const canonicalTag = kindId === VNEXT_KIND_EFFECT ? VNEXT_TAG_EFFECT : kindId === VNEXT_KIND_ANIM ? VNEXT_TAG_ANIM : VNEXT_TAG_CONTAINER
      if (tagId !== canonicalTag) {
        const tagName = buf.tagNameOf(tagId)
        const rawA = ae > as ? source.slice(as, ae) : ''
        const param = rawA.startsWith('=') ? rawA.slice(1) : rawA
        syntheticAttr = param ? `=${tagName}:${param}` : `=${tagName}`
      }
    }

    if (stack.length >= depthLimit) {
      keepTooDeep(tagId, tokStart, tokEnd)
      return
    }

    if (autoClosed.size > 0) autoClosed.delete(tagId)
    stack.push({
      tagId,
      kindId,
      openHasUpper,
      attrStart: as,
      attrEnd: ae,
      syntheticAttr,
      children: [],
      leadingWidth: tokEnd - tokStart,
      carrier: listCarriers?.get(tokStart),
    })

    const events = titleEvents?.get(tokStart)
    if (events !== undefined) {
      for (let e = 0; e < events.length; e++) {
        const ev = events[e]
        if (!ev.open) {
          closeDivUnits(ev.tagId, 0, tokStart, tokEnd, false, true)
          continue
        }
        stack.push({
          tagId: ev.tagId,
          kindId: VNEXT_KIND_TITLE_DIV,
          openHasUpper: false,
          attrStart: 0,
          attrEnd: 0,
          syntheticAttr: buf.tagNameOf(ev.tagId),
          children: [],
          leadingWidth: 0,
        })
      }
    }
  }

  function onClose(i: number): void {
    const tagId = tagIds[i]
    const tokStart = starts[i]
    const tokEnd = ends[i]
    const closeWidth = tokEnd - tokStart
    const closeHasUpper = (flags[i] & VNEXT_TOK_FLAG_HAS_UPPER) !== 0

    if (overflow !== null && overflow.size > 0) {
      const owed = overflow.get(tagId)
      if (owed !== undefined) {
        if (owed > 1) overflow.set(tagId, owed - 1)
        else overflow.delete(tagId)
        currentBucket().push(emitTextLeaf(tokStart, tokEnd, false))
        return
      }
    }

    if (strictMode) {
      if (stack.length > 0 && stack[stack.length - 1].tagId === VNEXT_TAG_STAR && tagId === VNEXT_TAG_LIST) {
        addToParent(closeFrame(stack.pop()!, 0))
      }
      if (stack.length > 0 && stack[stack.length - 1].tagId === tagId) {
        addToParent(closeFrame(stack.pop()!, closeWidth, closeHasUpper))
      } else {
        const expected = stack.length > 0 ? buf.tagNameOf(stack[stack.length - 1].tagId) : 'nothing'
        const errMsg = `Syntax Error: Expected /${expected}, got /${buf.tagNameOf(tagId)}`
        const child = emitTextLeaf(tokStart, tokEnd, false)
        currentBucket().push(col.appendNode(VNEXT_KIND_ERROR, [child], 0, 0, -1, 0, 0, errMsg))
      }
    } else if (isOsu && tagId < VNEXT_FIRST_DYNAMIC_TAG_ID && DIV_UNITS_BY_TAG[tagId] !== 0) {
      closeDivUnits(tagId, closeWidth, tokStart, tokEnd, closeHasUpper)
    } else if (autoClosed.size > 0 && autoClosed.has(tagId)) {
      autoClosed.delete(tagId)
      currentBucket().push(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_TAG, tokStart, tokEnd))
    } else {
      let found = -1
      for (let j = stack.length - 1; j >= 0; j--) {
        if (stack[j].tagId === tagId) { found = j; break }
      }
      let divAbove = false
      if (found !== -1 && isOsu) {
        for (let j = found + 1; j < stack.length; j++) {
          const stid = stack[j].tagId
          if (stid < VNEXT_FIRST_DYNAMIC_TAG_ID && DIV_UNITS_BY_TAG[stid] !== 0) { divAbove = true; break }
        }
      }

      if (divAbove) {
        currentBucket().push(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_TAG, tokStart, tokEnd))
      } else if (found !== -1) {
        if (stack.length - 1 === found) {
          addToParent(closeFrame(stack.pop()!, closeWidth, closeHasUpper))
        } else {
          const autoClosedHere: number[] = []
          while (stack.length - 1 > found) {
            const inner = stack.pop()!
            autoClosedHere.push(inner.tagId)
            currentBucket().push(closeFrame(inner, 0))
          }
          addToParent(closeFrame(stack.pop()!, closeWidth, closeHasUpper))
          for (let k = 0; k < autoClosedHere.length; k++) autoClosed.add(autoClosedHere[k])
        }
      } else if (isOsu && (tagId === VNEXT_TAG_LIST || tagId === VNEXT_TAG_QUOTE)) {
        currentBucket().push(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_BOX_CLOSE, tokStart, tokEnd))
      } else {
        currentBucket().push(emitTextLeaf(tokStart, tokEnd, false))
      }
    }
  }

  // ── Main token loop ──
  let i = 0
  while (i < n) {
    const k = kinds[i]
    const f = flags[i]

    if (k === VNEXT_TOK_TEXT || (f & VNEXT_TOK_FLAG_DEMOTED) !== 0) {
      currentBucket().push(emitTextLeaf(starts[i], ends[i], (f & VNEXT_TOK_FLAG_RAW) !== 0))
      i++
      continue
    }

    if (k === VNEXT_TOK_NEWLINE) {
      let first = true
      while (i < n && kinds[i] === VNEXT_TOK_NEWLINE) {
        const w = ends[i] - starts[i]
        const nf = VNEXT_FLAG_HAS_NEWLINE | (w !== 1 ? VNEXT_FLAG_NON_CANONICAL_EXPORT : 0)
        currentBucket().push(col.appendLeaf(first ? VNEXT_KIND_SPACING : VNEXT_KIND_EMPTY_LINE, w, nf, starts[i], ends[i]))
        first = false
        i++
      }
      continue
    }

    if (k === VNEXT_TOK_OPEN) {
      onOpen(i)
      i++
      continue
    }

    if (k === VNEXT_TOK_CLOSE) {
      onClose(i)
      i++
      continue
    }

    i++
  }

  if (options.parseStateOut !== undefined) {
    options.parseStateOut.stackDepthAtEnd = stack.length
    options.parseStateOut.endAutoClosed = autoClosed.size > 0
      ? Array.from(autoClosed, tid => buf.tagNameOf(tid))
      : null
  }

  while (stack.length > 0) {
    addToParent(closeFrame(stack.pop()!, 0))
  }

  if (!normalizeParagraphs) {
    return col.appendNode(VNEXT_KIND_DOCUMENT, root, 0, 0, -1, 0, 0)
  }

  // Group top-level inline nodes into paragraphs
  const normalizedRoot: number[] = []
  let currentParagraph: number[] = []
  for (let r = 0; r < root.length; r++) {
    const child = root[r]
    const ck = col.kindIds[child]
    if (ck < BUILTIN_KIND_COUNT && VNEXT_KIND_BREAKS_PARAGRAPH[ck] === 1) {
      if (currentParagraph.length > 0) {
        normalizedRoot.push(col.appendNode(VNEXT_KIND_PARAGRAPH, currentParagraph, 0, 0, -1, 0, 0))
        currentParagraph = []
      }
      normalizedRoot.push(child)
    } else {
      currentParagraph.push(child)
    }
  }
  if (currentParagraph.length > 0) {
    normalizedRoot.push(col.appendNode(VNEXT_KIND_PARAGRAPH, currentParagraph, 0, 0, -1, 0, 0))
  }

  return col.appendNode(VNEXT_KIND_DOCUMENT, normalizedRoot, 0, 0, -1, 0, 0)
}
