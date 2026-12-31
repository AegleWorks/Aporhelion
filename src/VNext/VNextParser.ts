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
  VNEXT_BUILTIN_TAG_NAMES,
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
  VNEXT_TOK_FLAG_FAST_HEX_COLOR,
  VNEXT_TOK_FLAG_HAS_ATTR,
  VNEXT_TOK_FLAG_HAS_UPPER,
  VNEXT_TOK_FLAG_RAW,
  VNEXT_TOK_FLAG_TEXT_BRACKET,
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
export const VNEXT_FLAG_HAS_CENTER = 1 << 20
export const VNEXT_FLAG_HAS_LEFT = 1 << 21
export const VNEXT_FLAG_HAS_RIGHT = 1 << 22
export const VNEXT_FLAG_HAS_HEADING = 1 << 23
export const VNEXT_FLAG_HAS_SPOILER = 1 << 24
export const VNEXT_FLAG_HAS_LIST = 1 << 25
export const VNEXT_FLAG_HAS_CODE = 1 << 26
export const VNEXT_FLAG_HAS_FONT_SIZE = 1 << 27
export const VNEXT_EXPORT_FLAGS_MASK = VNEXT_FLAG_NON_CANONICAL_EXPORT | VNEXT_FLAG_HAS_DOLLAR

// ─── Extended Chunk/Branch Presence Monoid Bits (0 bytes/row, 4 bytes/chunk) ──

export const VNEXT_EXT_HAS_IMAGEMAP = 1 << 0
export const VNEXT_EXT_HAS_IMAGE = 1 << 1
export const VNEXT_EXT_HAS_VIDEO = 1 << 2
export const VNEXT_EXT_HAS_AUDIO = 1 << 3
export const VNEXT_EXT_HAS_GRADIENT = 1 << 4
export const VNEXT_EXT_HAS_EFFECT = 1 << 5
export const VNEXT_EXT_HAS_OSU_CARD = 1 << 6
export const VNEXT_EXT_HAS_UNBALANCED = 1 << 7
export const VNEXT_EXT_HAS_LITERAL_BRACKET = 1 << 8
export const VNEXT_EXT_HAS_SYNTHETIC = 1 << 9
export const VNEXT_EXT_HAS_QUOTE = 1 << 10
export const VNEXT_EXT_HAS_BOX = 1 << 11
export const VNEXT_EXT_HAS_EMAIL = 1 << 12
export const VNEXT_EXT_HAS_FONT = 1 << 13
export const VNEXT_EXT_HAS_CUSTOM = 1 << 14
export const VNEXT_EXT_HAS_DEPRECATED = 1 << 15
export const VNEXT_EXT_HAS_EMPTY_TAG = 1 << 16
export const VNEXT_EXT_HAS_COMPOSITION = 1 << 17
export const VNEXT_EXT_HAS_BOX_MISSING_EQ = 1 << 18
export const VNEXT_EXT_HAS_RICH_TITLE = 1 << 19
export const VNEXT_EXT_HAS_OSU_UNWRAP = 1 << 20
export const VNEXT_EXT_HAS_SYMBOL_CANDIDATE = 1 << 21
export const VNEXT_EXT_HAS_TABLE = 1 << 22
export const VNEXT_EXT_HAS_DEEP_NEST = 1 << 23
export const VNEXT_EXT_HAS_DIAG_ATTR = 1 << 24
export const VNEXT_EXT_HAS_ROOT_COLOR = 1 << 25
export const VNEXT_EXT_ALL_MASK = 0x03ff_ffff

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
export const VNEXT_KIND_SAME_NAME_FLAG = new Uint32Array(BUILTIN_KIND_COUNT)
export const VNEXT_KIND_EXT_FLAG = new Uint32Array(BUILTIN_KIND_COUNT)
export const VNEXT_KIND_EMPTY_CHECK = new Uint8Array(BUILTIN_KIND_COUNT)
export const VNEXT_KIND_NO_CLOSE_REQUIRED = new Uint8Array(BUILTIN_KIND_COUNT)
const VNEXT_KIND_CANON_TAG_ID = new Uint16Array(BUILTIN_KIND_COUNT)
const VNEXT_KIND_ALLOWS_CANON_ATTR = new Uint8Array(BUILTIN_KIND_COUNT)
export const VNEXT_KIND_IS_BLOCK_DIAG_TARGET = new Uint8Array(BUILTIN_KIND_COUNT)
export const VNEXT_KIND_IS_INLINE_DIAG_PARENT = new Uint8Array(BUILTIN_KIND_COUNT)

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
  VNEXT_KIND_QUOTE, VNEXT_KIND_NOTICE, VNEXT_KIND_HEADING, VNEXT_KIND_IMAGEMAP, VNEXT_KIND_COMPOSITION,
]) {
  VNEXT_KIND_IS_LANDMARK[k] = 1
}

VNEXT_KIND_EXT_FLAG[VNEXT_KIND_IMAGEMAP] = VNEXT_EXT_HAS_IMAGEMAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_IMAGE] = VNEXT_EXT_HAS_IMAGE
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_VIDEO] = VNEXT_EXT_HAS_VIDEO
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_AUDIO] = VNEXT_EXT_HAS_AUDIO
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_GRADIENT] = VNEXT_EXT_HAS_GRADIENT | VNEXT_EXT_HAS_EFFECT
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_GROW] = VNEXT_EXT_HAS_EFFECT
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_SINEWAVE] = VNEXT_EXT_HAS_EFFECT
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_RAINBOW] = VNEXT_EXT_HAS_EFFECT
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_PAINT] = VNEXT_EXT_HAS_EFFECT
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_PROFILECARD] = VNEXT_EXT_HAS_OSU_CARD | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_BEATMAP] = VNEXT_EXT_HAS_OSU_CARD | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_SCORE] = VNEXT_EXT_HAS_OSU_CARD | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_PROGRESS] = VNEXT_EXT_HAS_OSU_CARD | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_DISCARDED_TAG] = VNEXT_EXT_HAS_UNBALANCED
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_DISCARDED_BOX_CLOSE] = VNEXT_EXT_HAS_UNBALANCED
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_QUOTE] = VNEXT_EXT_HAS_QUOTE
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_BOX] = VNEXT_EXT_HAS_BOX
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_BOXW] = VNEXT_EXT_HAS_BOX | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_SPOILERBOX] = VNEXT_EXT_HAS_BOX | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_EMAIL] = VNEXT_EXT_HAS_EMAIL
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_FONT] = VNEXT_EXT_HAS_FONT | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_CUSTOM] = VNEXT_EXT_HAS_CUSTOM
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_COMPOSITION] = VNEXT_EXT_HAS_COMPOSITION | VNEXT_EXT_HAS_OSU_UNWRAP
VNEXT_KIND_EXT_FLAG[VNEXT_KIND_TABLES] = VNEXT_EXT_HAS_TABLE | VNEXT_EXT_HAS_OSU_UNWRAP
for (const k of [
  VNEXT_KIND_ZALGO, VNEXT_KIND_AESTHETIC, VNEXT_KIND_SPARKLE, VNEXT_KIND_BUBBLE, VNEXT_KIND_FLOWER,
  VNEXT_KIND_SVG, VNEXT_KIND_GROUP, VNEXT_KIND_DIVIDER, VNEXT_KIND_PANE, VNEXT_KIND_WNOTICE,
  VNEXT_KIND_TABLE_ROW, VNEXT_KIND_TABLE_COL, VNEXT_KIND_TABLE_TH, VNEXT_KIND_GALLERY, VNEXT_KIND_COLUMNS,
  VNEXT_KIND_SEPARATOR, VNEXT_KIND_SCROLL, VNEXT_KIND_SUP, VNEXT_KIND_SUB, VNEXT_KIND_ABBR,
  VNEXT_KIND_MARK, VNEXT_KIND_KBD, VNEXT_KIND_TOOLTIP, VNEXT_KIND_FLIP, VNEXT_KIND_RAW,
  VNEXT_KIND_PLAIN, VNEXT_KIND_GUILD, VNEXT_KIND_MAP, VNEXT_KIND_ALIGN, VNEXT_KIND_EFFECT,
  VNEXT_KIND_ANIM, VNEXT_KIND_CONTAINER, VNEXT_KIND_STYLE_TAG,
]) {
  VNEXT_KIND_EXT_FLAG[k] |= VNEXT_EXT_HAS_OSU_UNWRAP
}
for (const k of [
  VNEXT_KIND_BOLD, VNEXT_KIND_ITALIC, VNEXT_KIND_UNDERLINE, VNEXT_KIND_STRIKETHROUGH,
  VNEXT_KIND_COLOR, VNEXT_KIND_FONT_SIZE, VNEXT_KIND_SPOILER, VNEXT_KIND_HEADING,
  VNEXT_KIND_NOTICE, VNEXT_KIND_LIST_ITEM,
]) {
  VNEXT_KIND_EMPTY_CHECK[k] = 1
}
for (const k of [
  VNEXT_KIND_DOCUMENT, VNEXT_KIND_PARAGRAPH, VNEXT_KIND_TEXT, VNEXT_KIND_SPACING,
  VNEXT_KIND_EMPTY_LINE, VNEXT_KIND_LIST_ITEM, VNEXT_KIND_SEPARATOR, VNEXT_KIND_DISCARDED_TAG,
  VNEXT_KIND_DISCARDED_BOX_CLOSE, VNEXT_KIND_DIVIDER, VNEXT_KIND_ERROR, VNEXT_KIND_SCORE,
]) {
  VNEXT_KIND_NO_CLOSE_REQUIRED[k] = 1
}
export const VNEXT_KIND_OSU_SINGLE_LINE = new Uint8Array(BUILTIN_KIND_COUNT)
for (const k of [
  VNEXT_KIND_HEADING, VNEXT_KIND_INLINE_CODE, VNEXT_KIND_URL, VNEXT_KIND_EMAIL,
  VNEXT_KIND_AUDIO, VNEXT_KIND_VIDEO, VNEXT_KIND_PROFILE,
]) {
  VNEXT_KIND_OSU_SINGLE_LINE[k] = 1
}
for (const k of [
  VNEXT_KIND_BOX, VNEXT_KIND_BOXW, VNEXT_KIND_SPOILERBOX,
  VNEXT_KIND_QUOTE, VNEXT_KIND_LIST, VNEXT_KIND_NOTICE, VNEXT_KIND_HEADING,
  VNEXT_KIND_CENTER, VNEXT_KIND_LEFT, VNEXT_KIND_RIGHT, VNEXT_KIND_CODE,
  VNEXT_KIND_IMAGEMAP, VNEXT_KIND_PROFILE,
]) {
  VNEXT_KIND_IS_BLOCK_DIAG_TARGET[k] = 1
}
for (const k of [
  VNEXT_KIND_BOLD, VNEXT_KIND_ITALIC, VNEXT_KIND_UNDERLINE, VNEXT_KIND_STRIKETHROUGH,
  VNEXT_KIND_COLOR, VNEXT_KIND_FONT_SIZE, VNEXT_KIND_URL, VNEXT_KIND_EMAIL, VNEXT_KIND_SPOILER, VNEXT_KIND_HEADING,
]) {
  VNEXT_KIND_IS_INLINE_DIAG_PARENT[k] = 1
}

export function isFastCleanUrlAttr(source: string, aStart: number, aEnd: number, childCount: number, childFlags: number): boolean {
  if (childCount === 0 || (childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) return false
  const aLen = aEnd - aStart
  if (aLen < 9 || source.charCodeAt(aStart) !== 61 /* = */) return false
  const c1 = source.charCodeAt(aStart + 1) | 32
  const c2 = source.charCodeAt(aStart + 2) | 32
  const c3 = source.charCodeAt(aStart + 3) | 32
  const c4 = source.charCodeAt(aStart + 4) | 32
  let ok = false
  if (c1 === 104 && c2 === 116 && c3 === 116 && c4 === 112) {
    const c5 = source.charCodeAt(aStart + 5) | 32
    if (c5 === 58 && source.charCodeAt(aStart + 6) === 47 && source.charCodeAt(aStart + 7) === 47) {
      ok = aLen > 8
    } else if (c5 === 115 && aLen > 9 && source.charCodeAt(aStart + 6) === 58 && source.charCodeAt(aStart + 7) === 47 && source.charCodeAt(aStart + 8) === 47) {
      ok = true
    }
  }
  if (!ok) return false
  for (let i = aStart + 1; i < aEnd; i++) {
    const ch = source.charCodeAt(i)
    if (ch > 0x7f || ch === 91 /* [ */ || ch === 40 /* ( */ || ch <= 32) return false
  }
  return true
}

export function isFastCleanHex6Attr(source: string, aStart: number, aEnd: number): boolean {
  if (aEnd - aStart !== 8 || source.charCodeAt(aStart) !== 61 || source.charCodeAt(aStart + 1) !== 35) return false
  return (
    isHexDigit(source.charCodeAt(aStart + 2)) &&
    isHexDigit(source.charCodeAt(aStart + 3)) &&
    isHexDigit(source.charCodeAt(aStart + 4)) &&
    isHexDigit(source.charCodeAt(aStart + 5)) &&
    isHexDigit(source.charCodeAt(aStart + 6)) &&
    isHexDigit(source.charCodeAt(aStart + 7))
  )
}

/**
 * Exact O(1) presence check over `(flagsMask, extFlagsMask)` for a queried kind set.
 * Returns `{ flagMask, extMask }` where non-zero masks can prune branches/chunks in O(1).
 */
export function vNextKindExtPresenceMask(kinds: ReadonlySet<string>): { readonly flagMask: number; readonly extMask: number; readonly exact: boolean } {
  let flagMask = 0
  let extMask = 0
  for (const kind of kinds) {
    const id = KIND_NAME_TO_ID.get(kind)
    if (id === undefined) return { flagMask: 0, extMask: 0, exact: false }
    const eb = VNEXT_KIND_EXT_FLAG[id]
    if (eb !== 0) {
      extMask |= eb
      continue
    }
    const fb = VNEXT_KIND_SAME_NAME_FLAG[id]
    if (fb !== 0) {
      flagMask |= fb
      continue
    }
    if (VNEXT_KIND_IS_LANDMARK[id]) {
      flagMask |= VNEXT_FLAG_HAS_LANDMARK
      continue
    }
    return { flagMask: 0, extMask: 0, exact: false }
  }
  return { flagMask, extMask, exact: true }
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

export function resolveVNextTagKindIdByName(
  tagName: string,
  dialect: 'osu' | 'miliastry' | 'lyne',
): number {
  const table =
    dialect === 'osu' ? OSU_TAG_TO_KIND :
    dialect === 'lyne' ? LYNE_TAG_TO_KIND :
    MILIASTRY_TAG_TO_KIND
  for (let i = 1; i < VNEXT_FIRST_DYNAMIC_TAG_ID; i++) {
    if (VNEXT_BUILTIN_TAG_NAMES[i] === tagName) return table[i]
  }
  return VNEXT_KIND_CUSTOM
}

export function getVNextDialectTagTable(dialect: 'osu' | 'miliastry' | 'lyne'): Uint16Array {
  return dialect === 'osu' ? OSU_TAG_TO_KIND : dialect === 'lyne' ? LYNE_TAG_TO_KIND : MILIASTRY_TAG_TO_KIND
}

export function isKnownVNextTagId(tagId: number, dialect: 'osu' | 'miliastry' | 'lyne'): boolean {
  if (tagId >= VNEXT_FIRST_DYNAMIC_TAG_ID) return false
  const table = dialect === 'osu' ? OSU_TAG_TO_KIND : dialect === 'lyne' ? LYNE_TAG_TO_KIND : MILIASTRY_TAG_TO_KIND
  return table[tagId] !== VNEXT_KIND_CUSTOM
}

// ─── Native Cache-Line-Aligned AoS Postorder Collector ─────────
// Single flat `Uint32Array` with 16 u32 fields (64 bytes = 1 L1d cache line) per node.
// Eliminates 14-way L1d set-associativity cache thrashing and reduces V8 TurboFan
// live array pointers from 14 down to 1 across both parsing and chunk packing.

export const COL_NODE_STRIDE = 16
export const COL_KIND = 0
export const COL_WIDTH = 1
export const COL_LEADING = 2
export const COL_TRAILING = 3
export const COL_FIRST_CHILD = 4
export const COL_CHILD_COUNT = 5
export const COL_SIZE = 6
export const COL_BLOCKS = 7
export const COL_LANDMARKS = 8
export const COL_FLAGS = 9
export const COL_EXT_FLAGS = 10
export const COL_MAX_LT = 11
export const COL_ATTR_START = 12
export const COL_ATTR_END = 13

export class VNextNativeCollector {
  source: string
  kinds: string[]
  private customKindIndex: Map<string, number> | null = null

  /** Interleaved 64-byte-per-node buffer (`base = row << 4`, fields `COL_KIND..COL_ATTR_END`). */
  nodes: Uint32Array
  capacity: number
  syntheticAttrs: Map<number, string> | null = null
  children: Uint32Array
  childrenCount = 0
  count = 0

  constructor(source: string, existingKinds?: readonly string[], estimatedNodes?: number) {
    this.source = source
    this.kinds = existingKinds && existingKinds.length >= BUILTIN_KIND_COUNT
      ? existingKinds.slice()
      : VNEXT_BUILTIN_KIND_NAMES.slice()
    const cap = Math.max(64, ((estimatedNodes ?? Math.min(Math.max(128, (source.length >> 3) + (source.length >> 5)), 1 << 23)) + 63) & ~63)
    this.capacity = cap
    this.nodes = new Uint32Array(cap << 4)
    this.children = new Uint32Array(cap)
  }

  reset(source: string, existingKinds?: readonly string[], minCap?: number): void {
    this.source = source
    this.count = 0
    this.childrenCount = 0
    if (this.syntheticAttrs !== null) this.syntheticAttrs.clear()
    if (existingKinds && existingKinds.length > BUILTIN_KIND_COUNT) {
      this.kinds = existingKinds.slice()
      this.customKindIndex = null
    } else if (this.kinds.length > BUILTIN_KIND_COUNT) {
      this.kinds.length = BUILTIN_KIND_COUNT
      this.customKindIndex = null
    }
    if (minCap !== undefined && minCap > this.capacity) {
      const nextCap = (Math.max(minCap, (this.capacity * 3) >> 1) + 63) & ~63
      this.capacity = nextCap
      this.nodes = new Uint32Array(nextCap << 4)
      if (this.children.length < nextCap) this.children = new Uint32Array(nextCap)
    }
  }

  /** Return an immutable kind table safe to attach to a long-lived VNextSyntaxSnapshot. */
  snapshotKinds(): readonly string[] {
    return this.kinds.length === BUILTIN_KIND_COUNT ? VNEXT_BUILTIN_KIND_NAMES : this.kinds.slice()
  }

  /** @internal */
  growChildren(minCap: number): void {
    let nextCap = this.children.length * 2
    while (nextCap < minCap) nextCap *= 2
    const next = new Uint32Array(nextCap)
    next.set(this.children)
    this.children = next
  }

  /** @internal */
  grow(newCap: number): void {
    const cap = (newCap + 63) & ~63
    const next = new Uint32Array(cap << 4)
    next.set(this.nodes.subarray(0, this.count << 4))
    this.nodes = next
    this.capacity = cap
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
    const b = row << 4
    const s = this.nodes[b + COL_ATTR_START]
    const e = this.nodes[b + COL_ATTR_END]
    return e > s ? this.source.slice(s, e) : ''
  }

  /** Zero-slice check for `[` inside a row's attribute span. */
  attrHasBracket(row: number): boolean {
    const syn = this.syntheticAttrs?.get(row)
    if (syn !== undefined) return syn.indexOf('[') !== -1
    const b = row << 4
    const s = this.nodes[b + COL_ATTR_START]
    const e = this.nodes[b + COL_ATTR_END]
    if (e <= s) return false
    const idx = this.source.indexOf('[', s)
    return idx !== -1 && idx < e
  }

  appendLeaf(kindId: number, width: number, nodeFlags: number, srcStart: number, srcEnd: number, leafExtFlags = 0): number {
    const idx = this.count++
    if (idx === this.capacity) this.grow(idx * 2)
    const nodes = this.nodes
    const b = idx << 4
    const isBuiltin = kindId < BUILTIN_KIND_COUNT
    nodes[b + COL_KIND] = kindId
    nodes[b + COL_WIDTH] = width
    nodes[b + COL_LEADING] = 0
    nodes[b + COL_TRAILING] = 0
    nodes[b + COL_CHILD_COUNT] = 0
    nodes[b + COL_SIZE] = 1
    nodes[b + COL_BLOCKS] = isBuiltin ? VNEXT_KIND_IS_COUNTED_BLOCK[kindId] : 0
    nodes[b + COL_LANDMARKS] = isBuiltin ? VNEXT_KIND_IS_LANDMARK[kindId] : 0
    nodes[b + COL_FLAGS] = nodeFlags
    nodes[b + COL_EXT_FLAGS] = (isBuiltin ? VNEXT_KIND_EXT_FLAG[kindId] : 0) | leafExtFlags
    nodes[b + COL_MAX_LT] = 0
    nodes[b + COL_ATTR_START] = srcStart
    nodes[b + COL_ATTR_END] = srcEnd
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
    selfExtFlags = 0,
    hasAnyDollar = true,
  ): number {
    const first = this.childrenCount
    let width = leading + trailing
    let size = 1
    const isBuiltin = kindId < BUILTIN_KIND_COUNT
    const isBlock = isBuiltin ? VNEXT_KIND_IS_COUNTED_BLOCK[kindId] : 0
    let blocks = isBlock
    let landmarks = isBuiltin ? VNEXT_KIND_IS_LANDMARK[kindId] : 0
    let childFlags = 0
    let childExt = (isBuiltin ? VNEXT_KIND_EXT_FLAG[kindId] : 0) | selfExtFlags
    let maxLT = leading > trailing ? leading : trailing
    let colors = 0
    const len = children.length
    if (first + len > this.children.length) this.growChildren(first + len)
    const dst = this.children
    const nodes = this.nodes
    for (let i = 0; i < len; i++) {
      const c = children[i]
      dst[first + i] = c
      const cb = c << 4
      width += nodes[cb + COL_WIDTH]
      size += nodes[cb + COL_SIZE]
      blocks += nodes[cb + COL_BLOCKS]
      landmarks += nodes[cb + COL_LANDMARKS]
      childFlags |= nodes[cb + COL_FLAGS]
      childExt |= nodes[cb + COL_EXT_FLAGS]
      const m = nodes[cb + COL_MAX_LT]
      if (m > maxLT) maxLT = m
      if (colors < 3 && nodes[cb + COL_KIND] === VNEXT_KIND_COLOR) colors++
    }
    this.childrenCount = first + len
    return this.finishNode(
      kindId, first, len, width, size, blocks, landmarks, childFlags, childExt, maxLT,
      colors, isBlock, leading, trailing, selfExportFlags, attrStart, attrEnd, syntheticAttr, hasAnyDollar,
    )
  }

  /** Zero-allocation node emission reading children directly from a flat Uint32Array slice. */
  appendNodeFromStack(
    kindId: number,
    srcStack: Uint32Array,
    srcStart: number,
    len: number,
    leading: number,
    trailing: number,
    selfExportFlags: number,
    attrStart: number,
    attrEnd: number,
    syntheticAttr?: string,
    selfExtFlags = 0,
    hasAnyDollar = true,
    openTokFlags = -1,
  ): number {
    const first = this.childrenCount
    let width = leading + trailing
    let size = 1
    const isBuiltin = kindId < BUILTIN_KIND_COUNT
    const isBlock = isBuiltin ? VNEXT_KIND_IS_COUNTED_BLOCK[kindId] : 0
    let blocks = isBlock
    let landmarks = isBuiltin ? VNEXT_KIND_IS_LANDMARK[kindId] : 0
    let childFlags = 0
    let childExt = (isBuiltin ? VNEXT_KIND_EXT_FLAG[kindId] : 0) | selfExtFlags
    let maxLT = leading > trailing ? leading : trailing
    let colors = 0
    if (first + len > this.children.length) this.growChildren(first + len)
    const dst = this.children
    const nodes = this.nodes
    for (let i = 0; i < len; i++) {
      const c = srcStack[srcStart + i]
      dst[first + i] = c
      const cb = c << 4
      width += nodes[cb + COL_WIDTH]
      size += nodes[cb + COL_SIZE]
      blocks += nodes[cb + COL_BLOCKS]
      landmarks += nodes[cb + COL_LANDMARKS]
      childFlags |= nodes[cb + COL_FLAGS]
      childExt |= nodes[cb + COL_EXT_FLAGS]
      const m = nodes[cb + COL_MAX_LT]
      if (m > maxLT) maxLT = m
      if (colors < 3 && nodes[cb + COL_KIND] === VNEXT_KIND_COLOR) colors++
    }
    this.childrenCount = first + len
    return this.finishNode(
      kindId, first, len, width, size, blocks, landmarks, childFlags, childExt, maxLT,
      colors, isBlock, leading, trailing, selfExportFlags, attrStart, attrEnd, syntheticAttr, hasAnyDollar, openTokFlags,
    )
  }

  private finishNode(
    kindId: number,
    first: number,
    len: number,
    width: number,
    size: number,
    blocks: number,
    landmarks: number,
    childFlags: number,
    childExt: number,
    maxLT: number,
    colors: number,
    isBlock: number,
    leading: number,
    trailing: number,
    selfExportFlags: number,
    attrStart: number,
    attrEnd: number,
    syntheticAttr: string | undefined,
    hasAnyDollar: boolean,
    openTokFlags = -1,
  ): number {
    const isBuiltin = kindId < BUILTIN_KIND_COUNT
    const selfExport = selfExportFlags < 0
      ? defaultNodeExportFlags(kindId, this.source, attrStart, attrEnd, syntheticAttr, hasAnyDollar)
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
      openTokFlags,
    )
    if (trailing > 0 && len > 0) {
      const lb = this.children[first + len - 1] << 4
      if (this.nodes[lb + COL_LEADING] > 0 && this.nodes[lb + COL_TRAILING] === 0) {
        summary |= VNEXT_FLAG_HAS_CROSSING
      }
    }
    if (leading > 0 && trailing === 0 && (!isBuiltin || VNEXT_KIND_NO_CLOSE_REQUIRED[kindId] === 0)) {
      childExt |= VNEXT_EXT_HAS_UNBALANCED
    }
    if (isBuiltin && VNEXT_KIND_EMPTY_CHECK[kindId] === 1 && leading > 0 && width === leading + trailing) {
      childExt |= VNEXT_EXT_HAS_EMPTY_TAG
    }
    if (kindId === VNEXT_KIND_BOX && leading > 0 && attrEnd <= attrStart) {
      childExt |= VNEXT_EXT_HAS_BOX_MISSING_EQ
    }
    if (kindId === VNEXT_KIND_SPOILERBOX && leading > 0 && attrEnd > attrStart) {
      childExt |= VNEXT_EXT_HAS_DIAG_ATTR
    }
    if ((kindId === VNEXT_KIND_BOX || kindId === VNEXT_KIND_BOXW || kindId === VNEXT_KIND_SPOILERBOX) && attrEnd > attrStart) {
      if (openTokFlags === -1 || (openTokFlags & 256) !== 0) {
        const idx = this.source.indexOf('[', attrStart)
        if (idx !== -1 && idx < attrEnd) childExt |= VNEXT_EXT_HAS_RICH_TITLE
      }
    }
    if (isBuiltin && VNEXT_KIND_OSU_SINGLE_LINE[kindId] === 1 && (childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) {
      childExt |= VNEXT_EXT_HAS_DIAG_ATTR
    }
    if (kindId === VNEXT_KIND_COLOR && leading > 0) {
      if (syntheticAttr !== undefined || !isFastCleanHex6Attr(this.source, attrStart, attrEnd)) {
        childExt |= VNEXT_EXT_HAS_DIAG_ATTR
      }
    } else if (kindId === VNEXT_KIND_URL && leading > 0) {
      if (syntheticAttr !== undefined || !isFastCleanUrlAttr(this.source, attrStart, attrEnd, len, childFlags)) {
        childExt |= VNEXT_EXT_HAS_DIAG_ATTR
      }
    } else if (kindId === VNEXT_KIND_IMAGE && leading > 0) {
      if (
        attrEnd > attrStart ||
        len !== 1 ||
        (childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0 ||
        (childExt & VNEXT_EXT_HAS_LITERAL_BRACKET) !== 0
      ) {
        childExt |= VNEXT_EXT_HAS_DIAG_ATTR
      } else {
        const c0 = this.children[first] << 4
        if (this.nodes[c0 + COL_KIND] !== VNEXT_KIND_TEXT) {
          childExt |= VNEXT_EXT_HAS_DIAG_ATTR
        } else {
          const ts = this.nodes[c0 + COL_ATTR_START]
          const te = this.nodes[c0 + COL_ATTR_END]
          for (let j = ts; j < te; j++) {
            const ch = this.source.charCodeAt(j)
            if (ch === 91 /* [ */ || ch > 0x7f) { childExt |= VNEXT_EXT_HAS_DIAG_ATTR; break }
          }
        }
      }
    } else if (kindId === VNEXT_KIND_PROFILE && leading > 0) {
      if (attrEnd > attrStart || len === 0) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
    }

    const idx = this.count++
    if (idx === this.capacity) this.grow(idx * 2)
    const nodes = this.nodes
    const b = idx << 4
    nodes[b + COL_KIND] = kindId
    nodes[b + COL_WIDTH] = width
    nodes[b + COL_LEADING] = leading
    nodes[b + COL_TRAILING] = trailing
    nodes[b + COL_FIRST_CHILD] = first
    nodes[b + COL_CHILD_COUNT] = len
    nodes[b + COL_SIZE] = size
    nodes[b + COL_BLOCKS] = blocks
    nodes[b + COL_LANDMARKS] = landmarks
    nodes[b + COL_FLAGS] = summary
    nodes[b + COL_EXT_FLAGS] = childExt
    nodes[b + COL_MAX_LT] = maxLT
    nodes[b + COL_ATTR_START] = attrStart
    nodes[b + COL_ATTR_END] = attrEnd
    if (syntheticAttr !== undefined) {
      (this.syntheticAttrs ??= new Map()).set(idx, syntheticAttr)
    }
    return idx
  }
}

let pooledCollector: VNextNativeCollector | null = null
let pooledCollectorInUse = false

/** Acquire a reusable pre-faulted collector for synchronous top-level parsing. */
export function acquireScratchCollector(source: string, existingKinds?: readonly string[], estimatedNodes?: number): VNextNativeCollector {
  if (!pooledCollectorInUse) {
    pooledCollectorInUse = true
    if (pooledCollector === null) {
      pooledCollector = new VNextNativeCollector(source, existingKinds, estimatedNodes)
    } else {
      pooledCollector.reset(source, existingKinds, estimatedNodes)
    }
    return pooledCollector
  }
  return new VNextNativeCollector(source, existingKinds, estimatedNodes)
}

/** Drop oversized pooled collectors (> ~4.4 MB) / child stacks (> 256 KB) after giant parses. */
const MAX_POOLED_COLLECTOR_CAP = 65_536
const MAX_POOLED_CHILD_STACK_CAP = 65_536

export function releaseScratchCollector(col: VNextNativeCollector): void {
  if (col === pooledCollector) {
    col.source = ''
    col.count = 0
    col.childrenCount = 0
    if (col.syntheticAttrs !== null) col.syntheticAttrs.clear()
    if (col.capacity > MAX_POOLED_COLLECTOR_CAP) pooledCollector = null
    pooledCollectorInUse = false
  }
}

let pooledChildStack: Uint32Array | null = null
let pooledChildStackInUse = false
const POOLED_MAX_ST = VNEXT_MAX_NESTING_DEPTH + 16
const pooledStTagId = new Uint16Array(POOLED_MAX_ST)
const pooledStKindId = new Uint16Array(POOLED_MAX_ST)
const pooledStOpenFlags = new Uint16Array(POOLED_MAX_ST)
const pooledStAttrStart = new Uint32Array(POOLED_MAX_ST)
const pooledStAttrEnd = new Uint32Array(POOLED_MAX_ST)
const pooledStLeading = new Uint32Array(POOLED_MAX_ST)
const pooledStChildBase = new Uint32Array(POOLED_MAX_ST)
const pooledStBodyClosed = new Uint8Array(POOLED_MAX_ST)
const pooledStPreClosed = new Uint8Array(POOLED_MAX_ST)
const pooledStCarried = new Uint8Array(POOLED_MAX_ST)
const pooledStSelfExt = new Uint32Array(POOLED_MAX_ST)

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
  hasAnyDollar = true,
): number {
  if (kindId === VNEXT_KIND_DOCUMENT || kindId === VNEXT_KIND_PARAGRAPH) return 0
  const hasDollar = syntheticAttr !== undefined
    ? syntheticAttr.indexOf('$') !== -1
    : (hasAnyDollar && attrEnd > attrStart && spanHasChar(source, attrStart, attrEnd, 36 /* $ */))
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
  openTokFlags = -1,
): number {
  const tagBit = kindId < BUILTIN_KIND_COUNT ? VNEXT_KIND_SAME_NAME_FLAG[kindId] : 0
  let flags = tagBit !== 0 && (childFlags & tagBit) !== 0 ? tagBit | VNEXT_FLAG_HAS_SAME_NAME_NEST : tagBit

  if (syntheticAttr !== undefined) {
    if (syntheticAttr.length > 0 && (syntheticAttr.indexOf('\n') !== -1 || syntheticAttr.indexOf('\r') !== -1)) {
      flags |= VNEXT_FLAG_HAS_NEWLINE
    }
  } else if (attrEnd > attrStart) {
    if (openTokFlags === -1 || (openTokFlags & 512) !== 0) {
      if (spanHasNewline(source, attrStart, attrEnd)) flags |= VNEXT_FLAG_HAS_NEWLINE
    }
  }
  if (directColors >= 3) flags |= VNEXT_FLAG_HAS_COLOR_RUN

  switch (kindId) {
    case VNEXT_KIND_DOCUMENT:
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
      if (attrEnd > attrStart && (openTokFlags === -1 || (openTokFlags & 1024) === 0)) {
        if (spanHasChar(source, attrStart, attrEnd, 35 /* # */)) {
          flags |= VNEXT_FLAG_HAS_FRAGMENT_URL
        }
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
  hasAnyDollar: boolean,
  openTokFlags = -1,
): number {
  const attrLen = attrEnd - attrStart
  const flags = hasAnyDollar && attrLen > 0 && spanHasChar(source, attrStart, attrEnd, 36 /* $ */) ? VNEXT_FLAG_HAS_DOLLAR : 0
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

const MAX_POOLED_OSU_PAIRING_CAP = 131_072
let pooledOsuNlBefore: Int32Array | null = null
let pooledOsuConsumedClose: Uint8Array | null = null
let pooledOsuScratchInUse = false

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
  const hasBoxAttrs = buf.hasBoxAttrs
  let titleTags: Map<number, TitleTagBuckets> | null = null

  const ownsScratch = !pooledOsuScratchInUse
  let nlBefore: Int32Array
  let consumedClose: Uint8Array
  if (ownsScratch) {
    pooledOsuScratchInUse = true
    if (pooledOsuNlBefore === null || pooledOsuNlBefore.length < n + 1) {
      pooledOsuNlBefore = new Int32Array(n + 1)
    }
    if (pooledOsuConsumedClose === null || pooledOsuConsumedClose.length < n) {
      pooledOsuConsumedClose = new Uint8Array(n)
    } else if (n > 0) {
      pooledOsuConsumedClose.fill(0, 0, n)
    }
    nlBefore = pooledOsuNlBefore
    consumedClose = pooledOsuConsumedClose
  } else {
    nlBefore = new Int32Array(n + 1)
    consumedClose = new Uint8Array(n)
  }

  try {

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
  if (buf.hasImagemap) {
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
  nlBefore[0] = 0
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
  } finally {
    if (ownsScratch) {
      if (pooledOsuNlBefore !== null && pooledOsuNlBefore.length > MAX_POOLED_OSU_PAIRING_CAP + 1) {
        pooledOsuNlBefore = null
      }
      if (pooledOsuConsumedClose !== null && pooledOsuConsumedClose.length > MAX_POOLED_OSU_PAIRING_CAP) {
        pooledOsuConsumedClose = null
      }
      pooledOsuScratchInUse = false
    }
  }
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

function isWhitespaceSpan(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return false
  }
  return true
}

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
    topOpenTagId?: number
  }
}

/**
 * Zero-closure, register-allocated flat hot-loop parser for standard Quasar/Miliastry/Lyne mode
 * (`!isOsu && !strictMode && extraTags === undefined`).
 * Pre-sizes collector arrays once before the loop so EVERY array pointer is `const` and ZERO
 * nested closures exist (zero V8 Context slots, zero per-token grow checks, zero 20-arg spills).
 */
export function computeDirectCloseFlags(
  kindId: number,
  tagId: number,
  openTokFlags: number,
  closeHasUpper: boolean,
  aStart: number,
  aEnd: number,
  leadW: number,
  closeWidth: number,
  len: number,
  childFlags: number,
  colors: number,
  isBlock: number,
  source: string,
): number {
  const selfExport = frameExportFlagsNative(
    kindId, tagId, (openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0, closeHasUpper,
    aStart, aEnd, leadW, closeWidth, source, false, openTokFlags,
  ) & VNEXT_EXPORT_FLAGS_MASK
  return childFlags | selfExport | computeNodeStructuralFlags(
    kindId, len, childFlags, colors, isBlock, source, aStart, aEnd, undefined, openTokFlags,
  )
}

/** Lookup table marking tagIds that need special open handling (`*`, self-closing leaves, Lyne effect/anim/container aliases). */
export const VNEXT_TAG_IS_SPECIAL_OPEN = new Uint8Array(VNEXT_FIRST_DYNAMIC_TAG_ID)
VNEXT_TAG_IS_SPECIAL_OPEN[VNEXT_TAG_STAR] = 1
VNEXT_TAG_IS_SPECIAL_OPEN[VNEXT_TAG_HR] = 1
VNEXT_TAG_IS_SPECIAL_OPEN[VNEXT_TAG_SEPARATOR] = 1
VNEXT_TAG_IS_SPECIAL_OPEN[VNEXT_TAG_SCORE] = 1
VNEXT_TAG_IS_SPECIAL_OPEN[VNEXT_TAG_DIVIDER] = 1
for (let t = 1; t < VNEXT_FIRST_DYNAMIC_TAG_ID; t++) {
  const k = LYNE_TAG_TO_KIND[t]
  if (k === VNEXT_KIND_EFFECT || k === VNEXT_KIND_ANIM || k === VNEXT_KIND_CONTAINER ||
      k === VNEXT_KIND_SEPARATOR || k === VNEXT_KIND_SCORE || k === VNEXT_KIND_DIVIDER) {
    VNEXT_TAG_IS_SPECIAL_OPEN[t] = 1
  }
}

interface QuasarColdState {
  sp: number
  childTop: number
  colCount: number
  colChildrenCount: number
  nextDollar: number
  autoClosed: Set<number> | null
  overflow: Map<number, number> | null
  stSyntheticAttr: (string | undefined)[] | null
}

function handleOpenColdQuasar(
  st: QuasarColdState,
  buf: VNextTokenBuffer,
  col: VNextNativeCollector,
  source: string,
  srcLen: number,
  hasAnyDollar: boolean,
  depthLimit: number,
  tagId: number,
  kindId: number,
  tokStart: number,
  tokEnd: number,
  as: number,
  ae: number,
  openTokFlags: number,
  childStack: Uint32Array,
  stTagId: Uint16Array,
  stKindId: Uint16Array,
  stOpenFlags: Uint16Array,
  stAttrStart: Uint32Array,
  stAttrEnd: Uint32Array,
  stLeading: Uint32Array,
  stChildBase: Uint32Array,
  stSelfExt: Uint32Array,
): void {
  const nodes = col.nodes
  if (kindId === VNEXT_KIND_CUSTOM) {
    const w = tokEnd - tokStart
    let tf = 0
    let ext = 0
    if (hasAnyDollar) {
      if (st.nextDollar < tokStart) { st.nextDollar = source.indexOf('$', tokStart); if (st.nextDollar === -1) st.nextDollar = srcLen }
      if (st.nextDollar < tokEnd) tf = VNEXT_FLAG_HAS_DOLLAR
    }
    if (w >= 3 && source.charCodeAt(tokStart) === 91) {
      ext = VNEXT_EXT_HAS_LITERAL_BRACKET
      if (source.charCodeAt(tokEnd - 1) === 93) tf |= VNEXT_FLAG_LINT_UNCLEAN
    }
    const idx = st.colCount++
    const b = idx << 4
    nodes[b + COL_KIND] = VNEXT_KIND_TEXT; nodes[b + COL_WIDTH] = w; nodes[b + COL_LEADING] = 0; nodes[b + COL_TRAILING] = 0
    nodes[b + COL_CHILD_COUNT] = 0; nodes[b + COL_SIZE] = 1; nodes[b + COL_MAX_LT] = 0; nodes[b + COL_BLOCKS] = 0; nodes[b + COL_LANDMARKS] = 0
    nodes[b + COL_FLAGS] = tf; nodes[b + COL_EXT_FLAGS] = ext; nodes[b + COL_ATTR_START] = tokStart; nodes[b + COL_ATTR_END] = tokEnd
    childStack[st.childTop++] = idx
    return
  }

  if (tagId === VNEXT_TAG_STAR) {
    if (st.sp > 0 && stTagId[st.sp - 1] === VNEXT_TAG_STAR) {
      col.count = st.colCount; col.childrenCount = st.colChildrenCount
      const closed = emitCloseFrameQuasarFast(
        col, source, hasAnyDollar, childStack, stTagId, stKindId, stOpenFlags,
        stAttrStart, stAttrEnd, stLeading, stChildBase, stSelfExt, st.stSyntheticAttr,
        st.overflow, --st.sp, st.childTop, 0, false,
      )
      st.childTop = stChildBase[st.sp]
      st.colCount = col.count; st.colChildrenCount = col.childrenCount
      childStack[st.childTop++] = closed
    }
    if (st.sp >= depthLimit) {
      st.overflow ??= new Map()
      st.overflow.set(tagId, (st.overflow.get(tagId) ?? 0) + 1)
      const idx = st.colCount++
      const b = idx << 4
      nodes[b + COL_KIND] = VNEXT_KIND_TEXT; nodes[b + COL_WIDTH] = tokEnd - tokStart; nodes[b + COL_LEADING] = 0; nodes[b + COL_TRAILING] = 0
      nodes[b + COL_CHILD_COUNT] = 0; nodes[b + COL_SIZE] = 1; nodes[b + COL_MAX_LT] = 0; nodes[b + COL_BLOCKS] = 0; nodes[b + COL_LANDMARKS] = 0
      nodes[b + COL_FLAGS] = VNEXT_FLAG_LINT_UNCLEAN; nodes[b + COL_EXT_FLAGS] = VNEXT_EXT_HAS_LITERAL_BRACKET
      nodes[b + COL_ATTR_START] = tokStart; nodes[b + COL_ATTR_END] = tokEnd
      childStack[st.childTop++] = idx
      return
    }
    if (st.autoClosed !== null && st.autoClosed.size > 0) st.autoClosed.delete(tagId)
    const fIdx = st.sp++
    stTagId[fIdx] = tagId; stKindId[fIdx] = kindId; stOpenFlags[fIdx] = openTokFlags
    stAttrStart[fIdx] = as; stAttrEnd[fIdx] = ae; stLeading[fIdx] = tokEnd - tokStart
    stChildBase[fIdx] = st.childTop; stSelfExt[fIdx] = 0
    return
  }

  if (kindId === VNEXT_KIND_SEPARATOR || kindId === VNEXT_KIND_SCORE || kindId === VNEXT_KIND_DIVIDER) {
    const lf = defaultNodeExportFlags(kindId, source, as, ae, undefined, hasAnyDollar) |
      computeNodeStructuralFlags(kindId, 0, 0, 0, VNEXT_KIND_IS_COUNTED_BLOCK[kindId], source, as, ae, undefined, openTokFlags)
    const idx = st.colCount++
    const b = idx << 4
    nodes[b + COL_KIND] = kindId; nodes[b + COL_WIDTH] = tokEnd - tokStart; nodes[b + COL_LEADING] = 0; nodes[b + COL_TRAILING] = 0
    nodes[b + COL_CHILD_COUNT] = 0; nodes[b + COL_SIZE] = 1; nodes[b + COL_MAX_LT] = 0
    nodes[b + COL_BLOCKS] = VNEXT_KIND_IS_COUNTED_BLOCK[kindId]; nodes[b + COL_LANDMARKS] = VNEXT_KIND_IS_LANDMARK[kindId]
    nodes[b + COL_FLAGS] = lf; nodes[b + COL_EXT_FLAGS] = VNEXT_KIND_EXT_FLAG[kindId]
    nodes[b + COL_ATTR_START] = as; nodes[b + COL_ATTR_END] = ae
    childStack[st.childTop++] = idx
    return
  }

  let synAttr: string | undefined
  if (kindId === VNEXT_KIND_EFFECT || kindId === VNEXT_KIND_ANIM || kindId === VNEXT_KIND_CONTAINER) {
    const canonicalTag = kindId === VNEXT_KIND_EFFECT ? VNEXT_TAG_EFFECT : kindId === VNEXT_KIND_ANIM ? VNEXT_TAG_ANIM : VNEXT_TAG_CONTAINER
    if (tagId !== canonicalTag) {
      const tagName = buf.tagNameOf(tagId)
      const rawA = ae > as ? source.slice(as, ae) : ''
      const param = rawA.startsWith('=') ? rawA.slice(1) : rawA
      synAttr = param ? `=${tagName}:${param}` : `=${tagName}`
    }
  }

  if (st.sp >= depthLimit) {
    st.overflow ??= new Map()
    st.overflow.set(tagId, (st.overflow.get(tagId) ?? 0) + 1)
    const w = tokEnd - tokStart
    let tf = w >= 3 && source.charCodeAt(tokStart) === 91 && source.charCodeAt(tokEnd - 1) === 93 ? VNEXT_FLAG_LINT_UNCLEAN : 0
    if (hasAnyDollar) {
      if (st.nextDollar < tokStart) { st.nextDollar = source.indexOf('$', tokStart); if (st.nextDollar === -1) st.nextDollar = srcLen }
      if (st.nextDollar < tokEnd) tf |= VNEXT_FLAG_HAS_DOLLAR
    }
    const idx = st.colCount++
    const b = idx << 4
    nodes[b + COL_KIND] = VNEXT_KIND_TEXT; nodes[b + COL_WIDTH] = w; nodes[b + COL_LEADING] = 0; nodes[b + COL_TRAILING] = 0
    nodes[b + COL_CHILD_COUNT] = 0; nodes[b + COL_SIZE] = 1; nodes[b + COL_MAX_LT] = 0; nodes[b + COL_BLOCKS] = 0; nodes[b + COL_LANDMARKS] = 0
    nodes[b + COL_FLAGS] = tf; nodes[b + COL_EXT_FLAGS] = w >= 3 && source.charCodeAt(tokStart) === 91 ? VNEXT_EXT_HAS_LITERAL_BRACKET : 0
    nodes[b + COL_ATTR_START] = tokStart; nodes[b + COL_ATTR_END] = tokEnd
    childStack[st.childTop++] = idx
    return
  }

  if (st.autoClosed !== null && st.autoClosed.size > 0) st.autoClosed.delete(tagId)
  let selfExt = (tagId === VNEXT_TAG_STRIKE || tagId === VNEXT_TAG_COLOUR || tagId === VNEXT_TAG_CENTER) ? VNEXT_EXT_HAS_DEPRECATED : 0
  if ((openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) selfExt |= VNEXT_EXT_HAS_DIAG_ATTR
  if (st.sp >= 16) selfExt |= VNEXT_EXT_HAS_DEEP_NEST
  if (st.sp > 0 && VNEXT_KIND_IS_BLOCK_DIAG_TARGET[kindId] === 1) {
    for (let s = st.sp - 1; s >= 0; s--) {
      if (VNEXT_KIND_IS_INLINE_DIAG_PARENT[stKindId[s]] === 1) { selfExt |= VNEXT_EXT_HAS_DIAG_ATTR; break }
    }
  }
  const fIdx = st.sp++
  stTagId[fIdx] = tagId; stKindId[fIdx] = kindId; stOpenFlags[fIdx] = openTokFlags
  stAttrStart[fIdx] = as; stAttrEnd[fIdx] = ae; stLeading[fIdx] = tokEnd - tokStart
  stChildBase[fIdx] = st.childTop; stSelfExt[fIdx] = selfExt
  if (synAttr !== undefined) {
    st.stSyntheticAttr ??= new Array(VNEXT_MAX_NESTING_DEPTH + 16)
    st.stSyntheticAttr[fIdx] = synAttr
  }
}

function handleCloseColdQuasar(
  st: QuasarColdState,
  col: VNextNativeCollector,
  source: string,
  srcLen: number,
  hasAnyDollar: boolean,
  tagId: number,
  tokStart: number,
  tokEnd: number,
  closeWidth: number,
  closeHasUpper: boolean,
  childStack: Uint32Array,
  stTagId: Uint16Array,
  stKindId: Uint16Array,
  stOpenFlags: Uint16Array,
  stAttrStart: Uint32Array,
  stAttrEnd: Uint32Array,
  stLeading: Uint32Array,
  stChildBase: Uint32Array,
  stSelfExt: Uint32Array,
): void {
  const nodes = col.nodes
  if (st.overflow !== null && st.overflow.size > 0) {
    const owed = st.overflow.get(tagId)
    if (owed !== undefined) {
      if (owed > 1) st.overflow.set(tagId, owed - 1)
      else st.overflow.delete(tagId)
      const idx = st.colCount++
      const b = idx << 4
      nodes[b + COL_KIND] = VNEXT_KIND_TEXT; nodes[b + COL_WIDTH] = closeWidth; nodes[b + COL_LEADING] = 0; nodes[b + COL_TRAILING] = 0
      nodes[b + COL_CHILD_COUNT] = 0; nodes[b + COL_SIZE] = 1; nodes[b + COL_MAX_LT] = 0; nodes[b + COL_BLOCKS] = 0; nodes[b + COL_LANDMARKS] = 0
      nodes[b + COL_FLAGS] = closeWidth >= 3 && source.charCodeAt(tokStart) === 91 && source.charCodeAt(tokEnd - 1) === 93 ? VNEXT_FLAG_LINT_UNCLEAN : 0
      nodes[b + COL_EXT_FLAGS] = closeWidth >= 3 && source.charCodeAt(tokStart) === 91 ? VNEXT_EXT_HAS_LITERAL_BRACKET : 0
      nodes[b + COL_ATTR_START] = tokStart; nodes[b + COL_ATTR_END] = tokEnd
      childStack[st.childTop++] = idx
      return
    }
  }

  if (st.autoClosed !== null && st.autoClosed.size > 0 && st.autoClosed.has(tagId)) {
    st.autoClosed.delete(tagId)
    let df = VNEXT_FLAG_NON_CANONICAL_EXPORT | VNEXT_FLAG_LINT_UNCLEAN
    if (hasAnyDollar) {
      if (st.nextDollar < tokStart) { st.nextDollar = source.indexOf('$', tokStart); if (st.nextDollar === -1) st.nextDollar = srcLen }
      if (st.nextDollar < tokEnd) df |= VNEXT_FLAG_HAS_DOLLAR
    }
    if (spanHasNewline(source, tokStart, tokEnd)) df |= VNEXT_FLAG_HAS_NEWLINE
    const idx = st.colCount++
    const b = idx << 4
    nodes[b + COL_KIND] = VNEXT_KIND_DISCARDED_TAG; nodes[b + COL_WIDTH] = closeWidth; nodes[b + COL_LEADING] = 0; nodes[b + COL_TRAILING] = 0
    nodes[b + COL_CHILD_COUNT] = 0; nodes[b + COL_SIZE] = 1; nodes[b + COL_MAX_LT] = 0; nodes[b + COL_BLOCKS] = 0; nodes[b + COL_LANDMARKS] = 0
    nodes[b + COL_FLAGS] = df; nodes[b + COL_EXT_FLAGS] = VNEXT_EXT_HAS_UNBALANCED; nodes[b + COL_ATTR_START] = tokStart; nodes[b + COL_ATTR_END] = tokEnd
    childStack[st.childTop++] = idx
    return
  }

  let found = -1
  for (let j = st.sp - 1; j >= 0; j--) {
    if (stTagId[j] === tagId) { found = j; break }
  }
  if (found !== -1) {
    const autoClosedHere: number[] = []
    col.count = st.colCount; col.childrenCount = st.colChildrenCount
    while (st.sp - 1 > found) {
      autoClosedHere.push(stTagId[st.sp - 1])
      const inner = emitCloseFrameQuasarFast(
        col, source, hasAnyDollar, childStack, stTagId, stKindId, stOpenFlags,
        stAttrStart, stAttrEnd, stLeading, stChildBase, stSelfExt, st.stSyntheticAttr,
        st.overflow, --st.sp, st.childTop, 0, false,
      )
      st.childTop = stChildBase[st.sp]
      childStack[st.childTop++] = inner
    }
    const closed = emitCloseFrameQuasarFast(
      col, source, hasAnyDollar, childStack, stTagId, stKindId, stOpenFlags,
      stAttrStart, stAttrEnd, stLeading, stChildBase, stSelfExt, st.stSyntheticAttr,
      st.overflow, --st.sp, st.childTop, closeWidth, closeHasUpper,
    )
    st.childTop = stChildBase[st.sp]
    st.colCount = col.count; st.colChildrenCount = col.childrenCount
    childStack[st.childTop++] = closed
    for (let k2 = 0; k2 < autoClosedHere.length; k2++) (st.autoClosed ??= new Set()).add(autoClosedHere[k2])
  } else {
    let tf = closeWidth >= 3 && source.charCodeAt(tokStart) === 91 && source.charCodeAt(tokEnd - 1) === 93 ? VNEXT_FLAG_LINT_UNCLEAN : 0
    if (hasAnyDollar) {
      if (st.nextDollar < tokStart) { st.nextDollar = source.indexOf('$', tokStart); if (st.nextDollar === -1) st.nextDollar = srcLen }
      if (st.nextDollar < tokEnd) tf |= VNEXT_FLAG_HAS_DOLLAR
    }
    const idx = st.colCount++
    const b = idx << 4
    nodes[b + COL_KIND] = VNEXT_KIND_TEXT; nodes[b + COL_WIDTH] = closeWidth; nodes[b + COL_LEADING] = 0; nodes[b + COL_TRAILING] = 0
    nodes[b + COL_CHILD_COUNT] = 0; nodes[b + COL_SIZE] = 1; nodes[b + COL_MAX_LT] = 0; nodes[b + COL_BLOCKS] = 0; nodes[b + COL_LANDMARKS] = 0
    nodes[b + COL_FLAGS] = tf; nodes[b + COL_EXT_FLAGS] = closeWidth >= 3 && source.charCodeAt(tokStart) === 91 ? VNEXT_EXT_HAS_LITERAL_BRACKET : 0
    nodes[b + COL_ATTR_START] = tokStart; nodes[b + COL_ATTR_END] = tokEnd
    childStack[st.childTop++] = idx
  }
}

function parseVNextTokensQuasarFast(
  buf: VNextTokenBuffer,
  dialectTable: Uint16Array,
  normalizeParagraphs: boolean,
  col: VNextNativeCollector,
  depthLimit: number,
  parseStateOut: VNextParseOptions['parseStateOut'],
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

  const srcLen = source.length
  let nextDollar = source.indexOf('$')
  const hasAnyDollar = nextDollar !== -1
  if (!hasAnyDollar) nextDollar = srcLen
  let nextHash = source.indexOf('#')
  const hasAnyHash = nextHash !== -1
  if (!hasAnyHash) nextHash = srcLen
  const hasAttrBracket = buf.hasAttrBracket
  const hasAttrNewline = buf.hasAttrNewline
  const docAttrFlags = (hasAttrBracket ? 256 : 0) | (hasAttrNewline ? 512 : 0)
  const fastCleanCloseEnv = !hasAnyDollar && !hasAttrNewline

  const minNodes = col.count + n + (n >> 1) + 64
  if (col.capacity < minNodes) {
    col.grow(Math.max(minNodes, (col.capacity * 3) >> 1))
  }
  if (col.children.length < minNodes) {
    col.growChildren(minNodes)
  }

  const MAX_ST = VNEXT_MAX_NESTING_DEPTH + 16
  const initChildCap = Math.max(256, n + 64)
  let ownsPooledChildStack = false
  let childStack: Uint32Array
  let stTagId: Uint16Array
  let stKindId: Uint16Array
  let stOpenFlags: Uint16Array
  let stAttrStart: Uint32Array
  let stAttrEnd: Uint32Array
  let stLeading: Uint32Array
  let stChildBase: Uint32Array
  let stSelfExt: Uint32Array
  if (!pooledChildStackInUse) {
    pooledChildStackInUse = true
    ownsPooledChildStack = true
    if (pooledChildStack === null || pooledChildStack.length < initChildCap) {
      pooledChildStack = new Uint32Array(initChildCap)
    }
    childStack = pooledChildStack
    stTagId = pooledStTagId
    stKindId = pooledStKindId
    stOpenFlags = pooledStOpenFlags
    stAttrStart = pooledStAttrStart
    stAttrEnd = pooledStAttrEnd
    stLeading = pooledStLeading
    stChildBase = pooledStChildBase
    stSelfExt = pooledStSelfExt
  } else {
    childStack = new Uint32Array(initChildCap)
    stTagId = new Uint16Array(MAX_ST)
    stKindId = new Uint16Array(MAX_ST)
    stOpenFlags = new Uint16Array(MAX_ST)
    stAttrStart = new Uint32Array(MAX_ST)
    stAttrEnd = new Uint32Array(MAX_ST)
    stLeading = new Uint32Array(MAX_ST)
    stChildBase = new Uint32Array(MAX_ST)
    stSelfExt = new Uint32Array(MAX_ST)
  }

  let stSyntheticAttr: (string | undefined)[] | null = null
  let sp = 0
  let childTop = 0
  let autoClosed: Set<number> | null = null
  let overflow: Map<number, number> | null = null
  let hasColdState = false

  const nodes = col.nodes
  const cChildren = col.children
  let colCount = col.count
  let colChildrenCount = col.childrenCount

  let i = 0
  while (i < n) {
    const k = kinds[i]
    const f = flags[i]

    if (k === VNEXT_TOK_TEXT) {
      const s = starts[i]
      const e = ends[i]
      const w = e - s
      let tf = 0
      let ext = 0
      if (hasAnyDollar) {
        if (nextDollar < s) { nextDollar = source.indexOf('$', s); if (nextDollar === -1) nextDollar = srcLen }
        if (nextDollar < e) tf = VNEXT_FLAG_HAS_DOLLAR
      }
      if ((f & (VNEXT_TOK_FLAG_RAW | VNEXT_TOK_FLAG_TEXT_BRACKET)) !== 0) {
        if ((f & VNEXT_TOK_FLAG_RAW) !== 0 && spanHasNewline(source, s, e)) tf |= VNEXT_FLAG_HAS_NEWLINE
        if (w >= 3) {
          const c0 = source.charCodeAt(s)
          if (c0 === 91 /* [ */) {
            ext = VNEXT_EXT_HAS_LITERAL_BRACKET
            if (source.charCodeAt(e - 1) === 93 /* ] */) tf |= VNEXT_FLAG_LINT_UNCLEAN
          } else if ((f & VNEXT_TOK_FLAG_RAW) !== 0 && c0 <= 32 && w <= 64) {
            const bi = source.indexOf('[', s)
            if (bi !== -1 && bi < e) ext = VNEXT_EXT_HAS_LITERAL_BRACKET
          }
        }
      }
      const idx = colCount++
      const b = idx << 4
      nodes[b + COL_KIND] = VNEXT_KIND_TEXT
      nodes[b + COL_WIDTH] = w
      nodes[b + COL_LEADING] = 0
      nodes[b + COL_TRAILING] = 0
      nodes[b + COL_CHILD_COUNT] = 0
      nodes[b + COL_SIZE] = 1
      nodes[b + COL_BLOCKS] = 0
      nodes[b + COL_LANDMARKS] = 0
      nodes[b + COL_FLAGS] = tf
      nodes[b + COL_EXT_FLAGS] = ext
      nodes[b + COL_MAX_LT] = 0
      nodes[b + COL_ATTR_START] = s
      nodes[b + COL_ATTR_END] = e
      childStack[childTop++] = idx
      i++
      continue
    }

    if (k === VNEXT_TOK_NEWLINE) {
      let firstNl = true
      while (i < n && kinds[i] === VNEXT_TOK_NEWLINE) {
        const s = starts[i]
        const e = ends[i]
        const w = e - s
        const idx = colCount++
        const b = idx << 4
        nodes[b + COL_KIND] = firstNl ? VNEXT_KIND_SPACING : VNEXT_KIND_EMPTY_LINE
        nodes[b + COL_WIDTH] = w
        nodes[b + COL_LEADING] = 0
        nodes[b + COL_TRAILING] = 0
        nodes[b + COL_CHILD_COUNT] = 0
        nodes[b + COL_SIZE] = 1
        nodes[b + COL_BLOCKS] = 0
        nodes[b + COL_LANDMARKS] = 0
        nodes[b + COL_FLAGS] = w === 1 ? VNEXT_FLAG_HAS_NEWLINE : (VNEXT_FLAG_HAS_NEWLINE | VNEXT_FLAG_NON_CANONICAL_EXPORT)
        nodes[b + COL_EXT_FLAGS] = 0
        nodes[b + COL_MAX_LT] = 0
        nodes[b + COL_ATTR_START] = s
        nodes[b + COL_ATTR_END] = e
        childStack[childTop++] = idx
        firstNl = false
        i++
      }
      continue
    }

    if (k === VNEXT_TOK_OPEN) {
      const tagId = tagIds[i]
      const tokStart = starts[i]
      const tokEnd = ends[i]
      const as = attrStarts[i]
      const ae = attrEnds[i]
      let openTokFlags = f | docAttrFlags
      const kindId = tagId < VNEXT_FIRST_DYNAMIC_TAG_ID ? dialectTable[tagId] : VNEXT_KIND_CUSTOM

      if (kindId === VNEXT_KIND_CUSTOM || VNEXT_TAG_IS_SPECIAL_OPEN[tagId] !== 0 || sp >= depthLimit) {
        const st: QuasarColdState = { sp, childTop, colCount, colChildrenCount, nextDollar, autoClosed, overflow, stSyntheticAttr }
        handleOpenColdQuasar(
          st, buf, col, source, srcLen, hasAnyDollar, depthLimit,
          tagId, kindId, tokStart, tokEnd, as, ae, openTokFlags,
          childStack, stTagId, stKindId, stOpenFlags, stAttrStart, stAttrEnd, stLeading, stChildBase, stSelfExt,
        )
        sp = st.sp; childTop = st.childTop; colCount = st.colCount; colChildrenCount = st.colChildrenCount
        nextDollar = st.nextDollar; autoClosed = st.autoClosed; overflow = st.overflow; stSyntheticAttr = st.stSyntheticAttr
        hasColdState = (autoClosed !== null && autoClosed.size > 0) || (overflow !== null && overflow.size > 0) || stSyntheticAttr !== null
        i++
        continue
      }

      if (hasColdState && autoClosed !== null && autoClosed.size > 0) autoClosed.delete(tagId)
      if (kindId === VNEXT_KIND_URL && ae > as) {
        if (!hasAnyHash) {
          openTokFlags |= 1024
        } else {
          if (nextHash < as) { nextHash = source.indexOf('#', as); if (nextHash === -1) nextHash = srcLen }
          if (nextHash >= ae) openTokFlags |= 1024
        }
      }

      let selfExt = (tagId === VNEXT_TAG_STRIKE || tagId === VNEXT_TAG_COLOUR || tagId === VNEXT_TAG_CENTER) ? VNEXT_EXT_HAS_DEPRECATED : 0
      if ((openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) selfExt |= VNEXT_EXT_HAS_DIAG_ATTR
      if (sp >= 16) selfExt |= VNEXT_EXT_HAS_DEEP_NEST
      if (sp > 0 && VNEXT_KIND_IS_BLOCK_DIAG_TARGET[kindId] === 1) {
        for (let s = sp - 1; s >= 0; s--) {
          if (VNEXT_KIND_IS_INLINE_DIAG_PARENT[stKindId[s]] === 1) { selfExt |= VNEXT_EXT_HAS_DIAG_ATTR; break }
        }
      }
      const fIdx = sp++
      stTagId[fIdx] = tagId
      stKindId[fIdx] = kindId
      stOpenFlags[fIdx] = openTokFlags
      stAttrStart[fIdx] = as
      stAttrEnd[fIdx] = ae
      stLeading[fIdx] = tokEnd - tokStart
      stChildBase[fIdx] = childTop
      stSelfExt[fIdx] = selfExt
      i++
      continue
    }

    if (k === VNEXT_TOK_CLOSE) {
      const tagId = tagIds[i]
      const tokStart = starts[i]
      const tokEnd = ends[i]
      const closeWidth = tokEnd - tokStart
      const closeHasUpper = (f & VNEXT_TOK_FLAG_HAS_UPPER) !== 0

      if (sp > 0 && stTagId[sp - 1] === tagId && !hasColdState) {
        const fIdx = --sp
        const fKindId = stKindId[fIdx]
        const openTokFlags = stOpenFlags[fIdx]
        const aStart = stAttrStart[fIdx]
        const aEnd = stAttrEnd[fIdx]
        const leadW = stLeading[fIdx]
        const base = stChildBase[fIdx]
        const len = childTop - base
        childTop = base
        const first = colChildrenCount
        let width = leadW + closeWidth
        let size = 1
        const isBlock = VNEXT_KIND_IS_COUNTED_BLOCK[fKindId]
        let blocks = isBlock
        let landmarks = VNEXT_KIND_IS_LANDMARK[fKindId]
        let childFlags = 0
        let childExt = VNEXT_KIND_EXT_FLAG[fKindId] | stSelfExt[fIdx]
        let maxLT = leadW > closeWidth ? leadW : closeWidth
        let colors = 0
        for (let ci = 0; ci < len; ci++) {
          const c = childStack[base + ci]
          cChildren[first + ci] = c
          const cb = c << 4
          width += nodes[cb + COL_WIDTH]
          size += nodes[cb + COL_SIZE]
          blocks += nodes[cb + COL_BLOCKS]
          landmarks += nodes[cb + COL_LANDMARKS]
          childFlags |= nodes[cb + COL_FLAGS]
          childExt |= nodes[cb + COL_EXT_FLAGS]
          const m = nodes[cb + COL_MAX_LT]
          if (m > maxLT) maxLT = m
          if (colors < 3 && nodes[cb + COL_KIND] === VNEXT_KIND_COLOR) colors++
        }
        colChildrenCount = first + len

        let summary = childFlags
        const openHasUpper = (openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0
        // Ultra-fast inline flag computation for the highest-frequency canonical tags
        // (eliminates 11-arg frameExportFlagsNative + 10-arg computeNodeStructuralFlags calls!)
        if (fastCleanCloseEnv && !openHasUpper && !closeHasUpper && fKindId === VNEXT_KIND_BOX) {
          summary |= VNEXT_FLAG_HAS_LANDMARK
          if ((childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) summary |= VNEXT_FLAG_HAS_MULTILINE_BLOCK
          if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
          const aLen = aEnd - aStart
          if (aLen === 0) {
            summary |= VNEXT_FLAG_LINT_UNCLEAN
            if (leadW !== 5 || closeWidth !== 6) summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
            if (leadW > 0) childExt |= VNEXT_EXT_HAS_BOX_MISSING_EQ
          } else {
            if (len === 0 || aLen <= 1 || source.charCodeAt(aStart) !== 61) {
              summary |= VNEXT_FLAG_LINT_UNCLEAN | VNEXT_FLAG_NON_CANONICAL_EXPORT
            } else if (leadW !== 5 + aLen || closeWidth !== 6) {
              summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
            } else {
              const c1 = source.charCodeAt(aStart + 1)
              if (c1 === 34 || c1 === 39) {
                summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
              } else {
                for (let j = aStart + 1; j < aEnd; j++) {
                  const cj = source.charCodeAt(j)
                  if (cj === 58 || cj === 91) { summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT; break }
                }
              }
            }
            if ((openTokFlags & 256) !== 0) {
              const bi = source.indexOf('[', aStart)
              if (bi !== -1 && bi < aEnd) childExt |= VNEXT_EXT_HAS_RICH_TITLE
            }
          }
          if (len > 0) {
            const lb = cChildren[first + len - 1] << 4
            if (nodes[lb + COL_LEADING] > 0 && nodes[lb + COL_TRAILING] === 0) summary |= VNEXT_FLAG_HAS_CROSSING
          }
        } else if (fastCleanCloseEnv && !openHasUpper && !closeHasUpper && fKindId === VNEXT_KIND_URL) {
          if ((childFlags & VNEXT_FLAG_HAS_URL) !== 0) summary |= VNEXT_FLAG_HAS_SAME_NAME_NEST
          summary |= VNEXT_FLAG_HAS_URL | VNEXT_FLAG_LINT_UNCLEAN
          if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
          const aLen = aEnd - aStart
          const c0 = aLen > 0 ? source.charCodeAt(aStart) : 0
          if (aLen <= 1 || c0 !== 61 || leadW !== 5 + aLen || closeWidth !== 6) {
            summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
          } else {
            const c1 = source.charCodeAt(aStart + 1)
            if (c1 === 34 || c1 === 39 || c1 === 32 || source.charCodeAt(aEnd - 1) === 32) {
              summary |= VNEXT_FLAG_NON_CANONICAL_EXPORT
            }
          }
          if (aLen > 0 && (openTokFlags & 1024) === 0 && spanHasChar(source, aStart, aEnd, 35)) {
            summary |= VNEXT_FLAG_HAS_FRAGMENT_URL
          }
          if (!isFastCleanUrlAttr(source, aStart, aEnd, len, childFlags)) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
          if (len > 0) {
            const lb = cChildren[first + len - 1] << 4
            if (nodes[lb + COL_LEADING] > 0 && nodes[lb + COL_TRAILING] === 0) summary |= VNEXT_FLAG_HAS_CROSSING
          }
        } else if (fastCleanCloseEnv && !openHasUpper && !closeHasUpper && fKindId === VNEXT_KIND_COLOR && (openTokFlags & VNEXT_TOK_FLAG_FAST_HEX_COLOR) !== 0 && closeWidth === 8) {
          if ((childFlags & VNEXT_FLAG_HAS_COLOR) !== 0) summary |= VNEXT_FLAG_HAS_SAME_NAME_NEST
          summary |= VNEXT_FLAG_HAS_COLOR
          if (len === 0) {
            summary |= VNEXT_FLAG_LINT_UNCLEAN
            childExt |= VNEXT_EXT_HAS_EMPTY_TAG
          } else {
            if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
            const lb = cChildren[first + len - 1] << 4
            if (nodes[lb + COL_LEADING] > 0 && nodes[lb + COL_TRAILING] === 0) summary |= VNEXT_FLAG_HAS_CROSSING
          }
        } else if (fastCleanCloseEnv && !openHasUpper && !closeHasUpper && fKindId >= VNEXT_KIND_BOLD && fKindId <= VNEXT_KIND_UNDERLINE && leadW === 3 && closeWidth === 4) {
          const selfBit = fKindId === VNEXT_KIND_BOLD ? VNEXT_FLAG_HAS_BOLD : fKindId === VNEXT_KIND_ITALIC ? VNEXT_FLAG_HAS_ITALIC : VNEXT_FLAG_HAS_UNDERLINE
          if ((childFlags & selfBit) !== 0) summary |= VNEXT_FLAG_HAS_SAME_NAME_NEST | VNEXT_FLAG_LINT_UNCLEAN
          summary |= selfBit
          if (colors >= 3) summary |= VNEXT_FLAG_HAS_COLOR_RUN
          if (len === 0) {
            summary |= VNEXT_FLAG_LINT_UNCLEAN
            childExt |= VNEXT_EXT_HAS_EMPTY_TAG
          } else {
            const lb = cChildren[first + len - 1] << 4
            if (nodes[lb + COL_LEADING] > 0 && nodes[lb + COL_TRAILING] === 0) summary |= VNEXT_FLAG_HAS_CROSSING
          }
        } else {
          const selfExport = frameExportFlagsNative(
            fKindId, tagId, openHasUpper, closeHasUpper,
            aStart, aEnd, leadW, closeWidth, source, hasAnyDollar, openTokFlags,
          ) & VNEXT_EXPORT_FLAGS_MASK

          summary |= selfExport | computeNodeStructuralFlags(
            fKindId, len, childFlags, colors, isBlock, source, aStart, aEnd, undefined, openTokFlags,
          )
          if (len > 0) {
            const lb = cChildren[first + len - 1] << 4
            if (nodes[lb + COL_LEADING] > 0 && nodes[lb + COL_TRAILING] === 0) summary |= VNEXT_FLAG_HAS_CROSSING
          }
          if (VNEXT_KIND_EMPTY_CHECK[fKindId] === 1 && leadW > 0 && width === leadW + closeWidth) {
            childExt |= VNEXT_EXT_HAS_EMPTY_TAG
          }
          if (openHasUpper || closeHasUpper) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
          if (fKindId < BUILTIN_KIND_COUNT && VNEXT_KIND_OSU_SINGLE_LINE[fKindId] === 1 && (childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0) {
            childExt |= VNEXT_EXT_HAS_DIAG_ATTR
          }
          if (fKindId === VNEXT_KIND_BOX || fKindId === VNEXT_KIND_SPOILERBOX || fKindId === VNEXT_KIND_BOXW) {
            if (fKindId === VNEXT_KIND_BOX && leadW > 0 && aEnd <= aStart) childExt |= VNEXT_EXT_HAS_BOX_MISSING_EQ
            if (fKindId === VNEXT_KIND_SPOILERBOX && leadW > 0 && aEnd > aStart) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
            if (aEnd > aStart && (openTokFlags & 256) !== 0) {
              const bi = source.indexOf('[', aStart)
              if (bi !== -1 && bi < aEnd) childExt |= VNEXT_EXT_HAS_RICH_TITLE
            }
          } else if (fKindId === VNEXT_KIND_COLOR && leadW > 0) {
            if ((openTokFlags & VNEXT_TOK_FLAG_FAST_HEX_COLOR) === 0 && !isFastCleanHex6Attr(source, aStart, aEnd)) {
              childExt |= VNEXT_EXT_HAS_DIAG_ATTR
            }
          } else if (fKindId === VNEXT_KIND_URL && leadW > 0) {
            if (!isFastCleanUrlAttr(source, aStart, aEnd, len, childFlags)) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
          } else if (fKindId === VNEXT_KIND_IMAGE && leadW > 0) {
            if (
              aEnd > aStart ||
              len !== 1 ||
              (childFlags & VNEXT_FLAG_HAS_NEWLINE) !== 0 ||
              (childExt & VNEXT_EXT_HAS_LITERAL_BRACKET) !== 0
            ) {
              childExt |= VNEXT_EXT_HAS_DIAG_ATTR
            } else {
              const c0 = cChildren[first] << 4
              if (nodes[c0 + COL_KIND] !== VNEXT_KIND_TEXT) {
                childExt |= VNEXT_EXT_HAS_DIAG_ATTR
              } else {
                const ts = nodes[c0 + COL_ATTR_START]
                const te = nodes[c0 + COL_ATTR_END]
                for (let j = ts; j < te; j++) {
                  const ch = source.charCodeAt(j)
                  if (ch === 91 /* [ */ || ch > 0x7f) { childExt |= VNEXT_EXT_HAS_DIAG_ATTR; break }
                }
              }
            }
          } else if (fKindId === VNEXT_KIND_PROFILE && leadW > 0) {
            if (aEnd > aStart || len === 0) childExt |= VNEXT_EXT_HAS_DIAG_ATTR
          }
        }

        const nIdx = colCount++
        const nb = nIdx << 4
        nodes[nb + COL_KIND] = fKindId
        nodes[nb + COL_WIDTH] = width
        nodes[nb + COL_LEADING] = leadW
        nodes[nb + COL_TRAILING] = closeWidth
        nodes[nb + COL_FIRST_CHILD] = first
        nodes[nb + COL_CHILD_COUNT] = len
        nodes[nb + COL_SIZE] = size
        nodes[nb + COL_BLOCKS] = blocks
        nodes[nb + COL_LANDMARKS] = landmarks
        nodes[nb + COL_FLAGS] = summary
        nodes[nb + COL_EXT_FLAGS] = childExt
        nodes[nb + COL_MAX_LT] = maxLT
        nodes[nb + COL_ATTR_START] = aStart
        nodes[nb + COL_ATTR_END] = aEnd
        childStack[childTop++] = nIdx
        i++
        continue
      }

      const st: QuasarColdState = { sp, childTop, colCount, colChildrenCount, nextDollar, autoClosed, overflow, stSyntheticAttr }
      handleCloseColdQuasar(
        st, col, source, srcLen, hasAnyDollar,
        tagId, tokStart, tokEnd, closeWidth, closeHasUpper,
        childStack, stTagId, stKindId, stOpenFlags, stAttrStart, stAttrEnd, stLeading, stChildBase, stSelfExt,
      )
      sp = st.sp; childTop = st.childTop; colCount = st.colCount; colChildrenCount = st.colChildrenCount
      nextDollar = st.nextDollar; autoClosed = st.autoClosed; overflow = st.overflow; stSyntheticAttr = st.stSyntheticAttr
      hasColdState = (autoClosed !== null && autoClosed.size > 0) || (overflow !== null && overflow.size > 0) || stSyntheticAttr !== null
      i++
      continue
    }

    i++
  }

  if (parseStateOut !== undefined) {
    const finalAutoClosed = autoClosed as Set<number> | null
    parseStateOut.stackDepthAtEnd = sp
    parseStateOut.topOpenTagId = sp > 0 ? stTagId[sp - 1] : 0
    parseStateOut.endAutoClosed = finalAutoClosed !== null && finalAutoClosed.size > 0
      ? Array.from(finalAutoClosed, tid => buf.tagNameOf(tid))
      : null
  }

  col.count = colCount
  col.childrenCount = colChildrenCount
  while (sp > 0) {
    const closed = emitCloseFrameQuasarFast(
      col, source, hasAnyDollar, childStack, stTagId, stKindId, stOpenFlags,
      stAttrStart, stAttrEnd, stLeading, stChildBase, stSelfExt, stSyntheticAttr,
      overflow, --sp, childTop, 0, false,
    )
    childTop = stChildBase[sp]
    childStack[childTop++] = closed
  }

  let docRow: number
  if (!normalizeParagraphs) {
    docRow = col.appendNodeFromStack(VNEXT_KIND_DOCUMENT, childStack, 0, childTop, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar)
  } else {
    const rootCount = childTop
    let needsPara = false
    for (let r = 0; r < rootCount; r++) {
      const ck = nodes[(childStack[r] << 4) + COL_KIND]
      if (ck >= BUILTIN_KIND_COUNT || VNEXT_KIND_BREAKS_PARAGRAPH[ck] === 0) {
        needsPara = true
        break
      }
    }
    if (!needsPara) {
      docRow = col.appendNodeFromStack(VNEXT_KIND_DOCUMENT, childStack, 0, rootCount, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar)
    } else {
      let writeIdx = 0
      let paraStart = -1
      for (let r = 0; r < rootCount; r++) {
        const child = childStack[r]
        const ck = nodes[(child << 4) + COL_KIND]
        if (ck < BUILTIN_KIND_COUNT && VNEXT_KIND_BREAKS_PARAGRAPH[ck] === 1) {
          if (paraStart !== -1) {
            childStack[writeIdx++] = col.appendNodeFromStack(
              VNEXT_KIND_PARAGRAPH, childStack, paraStart, r - paraStart, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar,
            )
            paraStart = -1
          }
          childStack[writeIdx++] = child
        } else if (paraStart === -1) {
          paraStart = r
        }
      }
      if (paraStart !== -1) {
        childStack[writeIdx++] = col.appendNodeFromStack(
          VNEXT_KIND_PARAGRAPH, childStack, paraStart, rootCount - paraStart, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar,
        )
      }
      docRow = col.appendNodeFromStack(VNEXT_KIND_DOCUMENT, childStack, 0, writeIdx, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar)
    }
  }
  if (ownsPooledChildStack) {
    if (pooledChildStack !== null && pooledChildStack.length > MAX_POOLED_CHILD_STACK_CAP) {
      pooledChildStack = null
    }
    pooledChildStackInUse = false
  }
  return docRow
}

function emitCloseFrameQuasarFast(
  col: VNextNativeCollector,
  source: string,
  hasAnyDollar: boolean,
  childStack: Uint32Array,
  stTagId: Uint16Array,
  stKindId: Uint16Array,
  stOpenFlags: Uint16Array,
  stAttrStart: Uint32Array,
  stAttrEnd: Uint32Array,
  stLeading: Uint32Array,
  stChildBase: Uint32Array,
  stSelfExt: Uint32Array,
  stSyntheticAttr: (string | undefined)[] | null,
  overflow: Map<number, number> | null,
  fIdx: number,
  childTop: number,
  trailingWidth: number,
  closeHasUpper: boolean,
): number {
  if (overflow !== null && overflow.size > 0) overflow.clear()
  const fTagId = stTagId[fIdx]
  const fKindId = stKindId[fIdx]
  const openTokFlags = stOpenFlags[fIdx]
  const openHasUpper = (openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0
  const aStart = stAttrStart[fIdx]
  const aEnd = stAttrEnd[fIdx]
  const leadW = stLeading[fIdx]
  const base = stChildBase[fIdx]
  let selfExt = stSelfExt[fIdx]
  if (fTagId === VNEXT_TAG_STRIKE || fTagId === VNEXT_TAG_COLOUR || fTagId === VNEXT_TAG_CENTER) selfExt |= VNEXT_EXT_HAS_DEPRECATED
  if (openHasUpper || closeHasUpper) selfExt |= VNEXT_EXT_HAS_DIAG_ATTR
  let synAttr: string | undefined
  if (stSyntheticAttr !== null) {
    synAttr = stSyntheticAttr[fIdx]
    stSyntheticAttr[fIdx] = undefined
  }
  const len = childTop - base
  const selfFlags = synAttr !== undefined
    ? (VNEXT_FLAG_NON_CANONICAL_EXPORT | (synAttr.indexOf('$') !== -1 ? VNEXT_FLAG_HAS_DOLLAR : 0))
    : frameExportFlagsNative(fKindId, fTagId, openHasUpper, closeHasUpper, aStart, aEnd, leadW, trailingWidth, source, hasAnyDollar)
  return col.appendNodeFromStack(
    fKindId, childStack, base, len, leadW, trailingWidth, selfFlags, aStart, aEnd, synAttr, selfExt, hasAnyDollar, openTokFlags,
  )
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

  if (!isOsu && !strictMode && extraTags === undefined) {
    return parseVNextTokensQuasarFast(buf, dialectTable, normalizeParagraphs, col, depthLimit, options.parseStateOut)
  }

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

  // Amortized O(1) monotonic `$` cursor for text leaves & attributes
  const srcLen = source.length
  let nextDollar = source.indexOf('$')
  const hasAnyDollar = nextDollar !== -1
  if (!hasAnyDollar) nextDollar = srcLen
  const docAttrFlags = (buf.hasAttrBracket ? 256 : 0) | (buf.hasAttrNewline ? 512 : 0)

  // Flat typed parser stacks (pooled alongside childStack — zero TypedArray allocations per edit!)
  const MAX_ST = VNEXT_MAX_NESTING_DEPTH + 16
  const initChildCap = Math.max(256, Math.min((n >> 2) + 64, 1 << 21))
  let ownsPooledChildStack = false
  let childStack: Uint32Array
  let stTagId: Uint16Array
  let stKindId: Uint16Array
  let stOpenFlags: Uint16Array
  let stAttrStart: Uint32Array
  let stAttrEnd: Uint32Array
  let stLeading: Uint32Array
  let stChildBase: Uint32Array
  let stBodyClosed: Uint8Array
  let stPreClosed: Uint8Array
  let stCarried: Uint8Array
  let stSelfExt: Uint32Array
  if (!pooledChildStackInUse) {
    pooledChildStackInUse = true
    ownsPooledChildStack = true
    if (pooledChildStack === null || pooledChildStack.length < initChildCap) {
      pooledChildStack = new Uint32Array(initChildCap)
    }
    childStack = pooledChildStack
    stTagId = pooledStTagId
    stKindId = pooledStKindId
    stOpenFlags = pooledStOpenFlags
    stAttrStart = pooledStAttrStart
    stAttrEnd = pooledStAttrEnd
    stLeading = pooledStLeading
    stChildBase = pooledStChildBase
    stBodyClosed = pooledStBodyClosed
    stPreClosed = pooledStPreClosed
    stCarried = pooledStCarried
    stSelfExt = pooledStSelfExt
  } else {
    childStack = new Uint32Array(initChildCap)
    stTagId = new Uint16Array(MAX_ST)
    stKindId = new Uint16Array(MAX_ST)
    stOpenFlags = new Uint16Array(MAX_ST)
    stAttrStart = new Uint32Array(MAX_ST)
    stAttrEnd = new Uint32Array(MAX_ST)
    stLeading = new Uint32Array(MAX_ST)
    stChildBase = new Uint32Array(MAX_ST)
    stBodyClosed = new Uint8Array(MAX_ST)
    stPreClosed = new Uint8Array(MAX_ST)
    stCarried = new Uint8Array(MAX_ST)
    stSelfExt = new Uint32Array(MAX_ST)
  }
  let stSyntheticAttr: (string | undefined)[] | null = null
  let stCarrier: (VNextOsuListCarrier | undefined)[] | null = null
  let stTailChildren: (number[] | undefined)[] | null = null
  let sp = 0
  let childStackCap = childStack.length
  let childTop = 0

  let autoClosed: Set<number> | null = null
  let overflow: Map<number, number> | null = null

  function pushChild(nodeRow: number): void {
    if (sp > 0 && stBodyClosed[sp - 1] === 1) {
      stTailChildren![sp - 1]!.push(nodeRow)
      return
    }
    if (childTop === childStackCap) {
      childStackCap <<= 1
      const next = new Uint32Array(childStackCap)
      next.set(childStack)
      childStack = next
      if (ownsPooledChildStack) pooledChildStack = next
    }
    childStack[childTop++] = nodeRow
  }

  function emitTextLeaf(start: number, end: number, isRaw: boolean): number {
    const width = end - start
    if (hasAnyDollar && nextDollar < start) {
      nextDollar = source.indexOf('$', start)
      if (nextDollar === -1) nextDollar = srcLen
    }
    let f = hasAnyDollar && nextDollar < end ? VNEXT_FLAG_HAS_DOLLAR : 0
    let ext = 0
    if (isRaw && spanHasNewline(source, start, end)) f |= VNEXT_FLAG_HAS_NEWLINE
    if (width >= 3) {
      const c0 = source.charCodeAt(start)
      if (c0 === 91 /* [ */) {
        ext |= VNEXT_EXT_HAS_LITERAL_BRACKET
        if (source.charCodeAt(end - 1) === 93 /* ] */) f |= VNEXT_FLAG_LINT_UNCLEAN
      } else if (c0 <= 32 && width <= 64) {
        // Possible leading whitespace before a literal closer (` [/tag]`)
        const idx = source.indexOf('[', start)
        if (idx !== -1 && idx < end) ext |= VNEXT_EXT_HAS_LITERAL_BRACKET
      }
    }
    return col.appendLeaf(VNEXT_KIND_TEXT, width, f, start, end, ext)
  }

  function emitDiscardedLeaf(kindId: number, start: number, end: number): number {
    const width = end - start
    if (hasAnyDollar && nextDollar < start) {
      nextDollar = source.indexOf('$', start)
      if (nextDollar === -1) nextDollar = srcLen
    }
    let f = VNEXT_FLAG_NON_CANONICAL_EXPORT | VNEXT_FLAG_LINT_UNCLEAN
    if (hasAnyDollar && nextDollar < end) f |= VNEXT_FLAG_HAS_DOLLAR
    if (spanHasNewline(source, start, end)) f |= VNEXT_FLAG_HAS_NEWLINE
    return col.appendLeaf(kindId, width, f, start, end, VNEXT_EXT_HAS_UNBALANCED)
  }

  function closeTopFrame(trailingWidth: number, closeHasUpper = false): number {
    const idx = --sp
    if (overflow !== null && overflow.size > 0) overflow.clear()
    const tagId = stTagId[idx]
    const kindId = stKindId[idx]
    const openTokFlags = stOpenFlags[idx]
    const openHasUpper = (openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0
    const attrStart = stAttrStart[idx]
    const attrEnd = stAttrEnd[idx]
    const leadingWidth = stLeading[idx]
    const bodyClosed = stBodyClosed[idx] === 1
    const base = stChildBase[idx]
    let selfExt = stSelfExt[idx]
    if (tagId === VNEXT_TAG_STRIKE || tagId === VNEXT_TAG_COLOUR || tagId === VNEXT_TAG_CENTER) {
      selfExt |= VNEXT_EXT_HAS_DEPRECATED
    }
    if (openHasUpper || closeHasUpper) {
      selfExt |= VNEXT_EXT_HAS_DIAG_ATTR
    }
    let syntheticAttr: string | undefined
    if (stSyntheticAttr !== null) {
      syntheticAttr = stSyntheticAttr[idx]
      stSyntheticAttr[idx] = undefined
    }
    if (stCarrier !== null) stCarrier[idx] = undefined
    let tailArr: number[] | undefined
    if (bodyClosed && stTailChildren !== null) {
      tailArr = stTailChildren[idx]
      stTailChildren[idx] = undefined
    }
    stBodyClosed[idx] = 0
    stPreClosed[idx] = 0
    stCarried[idx] = 0

    const hasTail = bodyClosed && tailArr !== undefined && tailArr.length > 0
    if (hasTail) {
      const tailNode = col.appendNode(VNEXT_KIND_BOX_TAIL, tailArr!, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar)
      if (childTop === childStackCap) {
        childStackCap <<= 1
        const next = new Uint32Array(childStackCap)
        next.set(childStack)
        childStack = next
      }
      childStack[childTop++] = tailNode
    }
    const len = childTop - base
    childTop = base

    const selfFlags = hasTail || bodyClosed || syntheticAttr !== undefined
      ? VNEXT_FLAG_NON_CANONICAL_EXPORT | (
          syntheticAttr !== undefined
            ? (syntheticAttr.indexOf('$') !== -1 ? VNEXT_FLAG_HAS_DOLLAR : 0)
            : (hasAnyDollar && attrEnd > attrStart && spanHasChar(source, attrStart, attrEnd, 36) ? VNEXT_FLAG_HAS_DOLLAR : 0)
        )
      : frameExportFlagsNative(
          kindId,
          tagId,
          openHasUpper,
          closeHasUpper,
          attrStart,
          attrEnd,
          leadingWidth,
          trailingWidth,
          source,
          hasAnyDollar,
        )
    return col.appendNodeFromStack(
      kindId,
      childStack,
      base,
      len,
      leadingWidth,
      trailingWidth,
      selfFlags,
      attrStart,
      attrEnd,
      syntheticAttr,
      selfExt,
      hasAnyDollar,
      openTokFlags,
    )
  }

  function availableDivUnits(idx: number): number {
    const tid = stTagId[idx]
    if (tid >= VNEXT_FIRST_DYNAMIC_TAG_ID) return 0
    const total = DIV_UNITS_BY_TAG[tid]
    if (total === 0) return 0
    return total - stPreClosed[idx] - stBodyClosed[idx]
  }

  function closeDivUnits(tagId: number, closeWidth: number, tokStart: number, tokEnd: number, closeHasUpper: boolean, titlePhase = false): void {
    const needed = DIV_UNITS_BY_TAG[tagId]
    let anyAvailable = false
    for (let j = sp - 1; j >= 0; j--) {
      if (availableDivUnits(j) > 0) { anyAvailable = true; break }
    }
    if (!anyAvailable) {
      pushChild(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_BOX_CLOSE, tokStart, tokEnd))
      return
    }

    const top0Idx = sp - 1
    const clean = !titlePhase && stTagId[top0Idx] === tagId && availableDivUnits(top0Idx) === needed
    let remaining = needed
    while (remaining > 0 && sp > 0) {
      const topIdx = sp - 1
      const avail = availableDivUnits(topIdx)
      if (avail === 0) {
        const innerTid = stTagId[topIdx]
        pushChild(closeTopFrame(0))
        ;(autoClosed ??= new Set()).add(innerTid)
        continue
      }
      const take = avail < remaining ? avail : remaining
      remaining -= take
      if (take === avail) {
        const isCleanTop = clean && topIdx === top0Idx
        pushChild(closeTopFrame(isCleanTop ? closeWidth : 0, isCleanTop && closeHasUpper))
      } else if (titlePhase) {
        stPreClosed[topIdx] += take
      } else {
        stBodyClosed[topIdx] = 1
        stTailChildren ??= new Array(MAX_ST)
        stTailChildren[topIdx] = []
      }
    }
    if (!clean && !titlePhase) {
      pushChild(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_TAG, tokStart, tokEnd))
    }
  }

  function keepTooDeep(tagId: number, tokStart: number, tokEnd: number): void {
    pushChild(emitTextLeaf(tokStart, tokEnd, false))
    overflow ??= new Map()
    overflow.set(tagId, (overflow.get(tagId) ?? 0) + 1)
  }

  function pushFrame(
    tagId: number,
    kindId: number,
    openFlags: number,
    attrStart: number,
    attrEnd: number,
    leadingWidth: number,
    selfExt: number,
    syntheticAttr?: string,
    carrier?: VNextOsuListCarrier,
  ): void {
    const idx = sp++
    stTagId[idx] = tagId
    stKindId[idx] = kindId
    stOpenFlags[idx] = openFlags
    stAttrStart[idx] = attrStart
    stAttrEnd[idx] = attrEnd
    stLeading[idx] = leadingWidth
    stChildBase[idx] = childTop
    stBodyClosed[idx] = 0
    stPreClosed[idx] = 0
    stCarried[idx] = 0
    stSelfExt[idx] = selfExt
    if (syntheticAttr !== undefined) {
      stSyntheticAttr ??= new Array(MAX_ST)
      stSyntheticAttr[idx] = syntheticAttr
    }
    if (carrier !== undefined) {
      stCarrier ??= new Array(MAX_ST)
      stCarrier[idx] = carrier
    }
  }

  function onOpen(i: number): void {
    const tagId = tagIds[i]
    const tokStart = starts[i]
    const tokEnd = ends[i]
    const as = attrStarts[i]
    const ae = attrEnds[i]
    const openTokFlags = flags[i] | docAttrFlags

    let kindId = tagId < VNEXT_FIRST_DYNAMIC_TAG_ID ? dialectTable[tagId] : VNEXT_KIND_CUSTOM
    if (kindId === VNEXT_KIND_CUSTOM) {
      if (extraTags !== undefined) {
        const pluginKind = extraTags.get(buf.tagNameOf(tagId))
        if (pluginKind !== undefined) {
          kindId = col.internKind(pluginKind)
        }
      }
      if (kindId === VNEXT_KIND_CUSTOM) {
        pushChild(emitTextLeaf(tokStart, tokEnd, false))
        return
      }
    }

    if (tagId === VNEXT_TAG_STAR) {
      if (sp > 0 && stTagId[sp - 1] === VNEXT_TAG_STAR) {
        pushChild(closeTopFrame(0))
      }
      if (sp >= depthLimit) {
        keepTooDeep(tagId, tokStart, tokEnd)
        return
      }
      if (autoClosed !== null && autoClosed.size > 0) autoClosed.delete(tagId)
      const parentIdx = sp - 1
      const headBody = listHeadItems?.get(tokStart)
      if (headBody !== undefined && sp + 1 < depthLimit) {
        if (autoClosed !== null && autoClosed.size > 0) autoClosed.delete(VNEXT_TAG_LIST)
        if (sp > 0 && stBodyClosed[sp - 1] === 1) {
          const bucket = stTailChildren![sp - 1]!
          const absorbed: number[] = []
          while (bucket.length > 0) {
            const last = bucket[bucket.length - 1]
            const lb = last << 4
            const lk = col.nodes[lb + COL_KIND]
            if (lk !== VNEXT_KIND_SPACING && lk !== VNEXT_KIND_EMPTY_LINE &&
                !(lk === VNEXT_KIND_TEXT && isWhitespaceSpan(source, col.nodes[lb + COL_ATTR_START], col.nodes[lb + COL_ATTR_END]))) break
            absorbed.push(bucket.pop()!)
          }
          pushFrame(VNEXT_TAG_LIST, VNEXT_KIND_LIST, 0, 0, 0, 0, 0, headBody.ordered ? '=1' : '')
          for (let a = absorbed.length - 1; a >= 0; a--) pushChild(absorbed[a])
        } else {
          const floor = sp > 0 ? stChildBase[sp - 1] : 0
          let keep = childTop
          while (keep > floor) {
            const last = childStack[keep - 1]
            const lb = last << 4
            const lk = col.nodes[lb + COL_KIND]
            if (lk !== VNEXT_KIND_SPACING && lk !== VNEXT_KIND_EMPTY_LINE &&
                !(lk === VNEXT_KIND_TEXT && isWhitespaceSpan(source, col.nodes[lb + COL_ATTR_START], col.nodes[lb + COL_ATTR_END]))) break
            keep--
          }
          const idx = sp++
          stTagId[idx] = VNEXT_TAG_LIST
          stKindId[idx] = VNEXT_KIND_LIST
          stOpenFlags[idx] = 0
          stAttrStart[idx] = 0
          stAttrEnd[idx] = 0
          stLeading[idx] = 0
          stChildBase[idx] = keep
          stBodyClosed[idx] = 0
          stPreClosed[idx] = 0
          stCarried[idx] = 0
          stSelfExt[idx] = 0
          stSyntheticAttr ??= new Array(MAX_ST)
          stSyntheticAttr[idx] = headBody.ordered ? '=1' : ''
        }
      }
      pushFrame(tagId, kindId, openTokFlags, as, ae, tokEnd - tokStart, 0)
      if (headBody === undefined && sp + 2 <= depthLimit && parentIdx >= 0 &&
          stTagId[parentIdx] === VNEXT_TAG_LIST && stCarrier !== null && stCarrier[parentIdx] !== undefined && stCarried[parentIdx] === 0) {
        stCarried[parentIdx] = 1
        const carrier = stCarrier[parentIdx]!
        pushFrame(VNEXT_TAG_LIST, VNEXT_KIND_LIST, 0, 0, 0, 0, 0, carrier.ordered ? '=1' : '')
        pushFrame(VNEXT_TAG_STAR, VNEXT_KIND_LIST_ITEM, 0, 0, 0, 0, 0)
      }
      return
    }

    if (kindId === VNEXT_KIND_SEPARATOR || kindId === VNEXT_KIND_SCORE || kindId === VNEXT_KIND_DIVIDER) {
      const f = defaultNodeExportFlags(kindId, source, as, ae, undefined, hasAnyDollar) |
        computeNodeStructuralFlags(kindId, 0, 0, 0, VNEXT_KIND_IS_COUNTED_BLOCK[kindId], source, as, ae, undefined, openTokFlags)
      pushChild(col.appendLeaf(kindId, tokEnd - tokStart, f, as, ae))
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

    if (sp >= depthLimit) {
      keepTooDeep(tagId, tokStart, tokEnd)
      return
    }

    if (autoClosed !== null && autoClosed.size > 0) autoClosed.delete(tagId)
    let selfExt = (tagId === VNEXT_TAG_STRIKE || tagId === VNEXT_TAG_COLOUR || tagId === VNEXT_TAG_CENTER) ? VNEXT_EXT_HAS_DEPRECATED : 0
    if ((openTokFlags & VNEXT_TOK_FLAG_HAS_UPPER) !== 0) selfExt |= VNEXT_EXT_HAS_DIAG_ATTR
    if (sp >= 16) selfExt |= VNEXT_EXT_HAS_DEEP_NEST
    if (sp > 0 && kindId < BUILTIN_KIND_COUNT && VNEXT_KIND_IS_BLOCK_DIAG_TARGET[kindId] === 1) {
      for (let s = sp - 1; s >= 0; s--) {
        const sk = stKindId[s]
        if (sk < BUILTIN_KIND_COUNT && VNEXT_KIND_IS_INLINE_DIAG_PARENT[sk] === 1) {
          selfExt |= VNEXT_EXT_HAS_DIAG_ATTR
          break
        }
      }
    }
    pushFrame(
      tagId,
      kindId,
      openTokFlags,
      as,
      ae,
      tokEnd - tokStart,
      selfExt,
      syntheticAttr,
      listCarriers?.get(tokStart),
    )

    if (titleEvents !== undefined) {
      const events = titleEvents.get(tokStart)
      if (events !== undefined) {
        for (let e = 0; e < events.length; e++) {
          const ev = events[e]
          if (!ev.open) {
            closeDivUnits(ev.tagId, 0, tokStart, tokEnd, false, true)
            continue
          }
          pushFrame(ev.tagId, VNEXT_KIND_TITLE_DIV, 0, 0, 0, 0, 0, buf.tagNameOf(ev.tagId))
        }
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
        pushChild(emitTextLeaf(tokStart, tokEnd, false))
        return
      }
    }

    if (strictMode) {
      if (sp > 0 && stTagId[sp - 1] === VNEXT_TAG_STAR && tagId === VNEXT_TAG_LIST) {
        pushChild(closeTopFrame(0))
      }
      if (sp > 0 && stTagId[sp - 1] === tagId) {
        pushChild(closeTopFrame(closeWidth, closeHasUpper))
      } else {
        const expected = sp > 0 ? buf.tagNameOf(stTagId[sp - 1]) : 'nothing'
        const errMsg = `Syntax Error: Expected /${expected}, got /${buf.tagNameOf(tagId)}`
        const child = emitTextLeaf(tokStart, tokEnd, false)
        pushChild(col.appendNode(VNEXT_KIND_ERROR, [child], 0, 0, -1, 0, 0, errMsg, 0, hasAnyDollar))
      }
    } else if (isOsu && tagId < VNEXT_FIRST_DYNAMIC_TAG_ID && DIV_UNITS_BY_TAG[tagId] !== 0) {
      closeDivUnits(tagId, closeWidth, tokStart, tokEnd, closeHasUpper)
    } else if (autoClosed !== null && autoClosed.size > 0 && autoClosed.has(tagId)) {
      autoClosed.delete(tagId)
      pushChild(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_TAG, tokStart, tokEnd))
    } else {
      // Fast common case: closing the innermost open tag directly
      if (sp > 0 && stTagId[sp - 1] === tagId) {
        pushChild(closeTopFrame(closeWidth, closeHasUpper))
        return
      }
      let found = -1
      for (let j = sp - 2; j >= 0; j--) {
        if (stTagId[j] === tagId) { found = j; break }
      }
      let divAbove = false
      if (found !== -1 && isOsu) {
        for (let j = found + 1; j < sp; j++) {
          const stid = stTagId[j]
          if (stid < VNEXT_FIRST_DYNAMIC_TAG_ID && DIV_UNITS_BY_TAG[stid] !== 0) { divAbove = true; break }
        }
      }

      if (divAbove) {
        pushChild(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_TAG, tokStart, tokEnd))
      } else if (found !== -1) {
        const autoClosedHere: number[] = []
        while (sp - 1 > found) {
          const innerTid = stTagId[sp - 1]
          autoClosedHere.push(innerTid)
          pushChild(closeTopFrame(0))
        }
        pushChild(closeTopFrame(closeWidth, closeHasUpper))
        for (let k = 0; k < autoClosedHere.length; k++) (autoClosed ??= new Set()).add(autoClosedHere[k])
      } else if (isOsu && (tagId === VNEXT_TAG_LIST || tagId === VNEXT_TAG_QUOTE)) {
        pushChild(emitDiscardedLeaf(VNEXT_KIND_DISCARDED_BOX_CLOSE, tokStart, tokEnd))
      } else {
        pushChild(emitTextLeaf(tokStart, tokEnd, false))
      }
    }
  }

  // ── Main token loop ──
  let i = 0
  while (i < n) {
    const k = kinds[i]
    const f = flags[i]

    if (k === VNEXT_TOK_TEXT || (f & VNEXT_TOK_FLAG_DEMOTED) !== 0) {
      pushChild(emitTextLeaf(starts[i], ends[i], (f & VNEXT_TOK_FLAG_RAW) !== 0))
      i++
      continue
    }

    if (k === VNEXT_TOK_NEWLINE) {
      let first = true
      while (i < n && kinds[i] === VNEXT_TOK_NEWLINE) {
        const w = ends[i] - starts[i]
        const nf = VNEXT_FLAG_HAS_NEWLINE | (w !== 1 ? VNEXT_FLAG_NON_CANONICAL_EXPORT : 0)
        pushChild(col.appendLeaf(first ? VNEXT_KIND_SPACING : VNEXT_KIND_EMPTY_LINE, w, nf, starts[i], ends[i]))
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
    const finalAutoClosed = autoClosed as Set<number> | null
    options.parseStateOut.stackDepthAtEnd = sp
    options.parseStateOut.topOpenTagId = sp > 0 ? stTagId[sp - 1] : 0
    options.parseStateOut.endAutoClosed = finalAutoClosed !== null && finalAutoClosed.size > 0
      ? Array.from(finalAutoClosed, tid => buf.tagNameOf(tid))
      : null
  }

  while (sp > 0) {
    pushChild(closeTopFrame(0))
  }

  let docRow: number
  if (!normalizeParagraphs) {
    docRow = col.appendNodeFromStack(VNEXT_KIND_DOCUMENT, childStack, 0, childTop, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar)
  } else {
    // Group top-level inline nodes into paragraphs using flat scratch without per-paragraph JS arrays
    const rootCount = childTop
    let needsPara = false
    const colNodes = col.nodes
    for (let r = 0; r < rootCount; r++) {
      const ck = colNodes[(childStack[r] << 4) + COL_KIND]
      if (ck >= BUILTIN_KIND_COUNT || VNEXT_KIND_BREAKS_PARAGRAPH[ck] === 0) {
        needsPara = true
        break
      }
    }
    if (!needsPara) {
      docRow = col.appendNodeFromStack(VNEXT_KIND_DOCUMENT, childStack, 0, rootCount, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar)
    } else {
      let writeIdx = 0
      let paraStart = -1
      for (let r = 0; r < rootCount; r++) {
        const child = childStack[r]
        const ck = colNodes[(child << 4) + COL_KIND]
        if (ck < BUILTIN_KIND_COUNT && VNEXT_KIND_BREAKS_PARAGRAPH[ck] === 1) {
          if (paraStart !== -1) {
            childStack[writeIdx++] = col.appendNodeFromStack(
              VNEXT_KIND_PARAGRAPH, childStack, paraStart, r - paraStart, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar,
            )
            paraStart = -1
          }
          childStack[writeIdx++] = child
        } else if (paraStart === -1) {
          paraStart = r
        }
      }
      if (paraStart !== -1) {
        childStack[writeIdx++] = col.appendNodeFromStack(
          VNEXT_KIND_PARAGRAPH, childStack, paraStart, rootCount - paraStart, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar,
        )
      }
      docRow = col.appendNodeFromStack(VNEXT_KIND_DOCUMENT, childStack, 0, writeIdx, 0, 0, -1, 0, 0, undefined, 0, hasAnyDollar)
    }
  }
  if (ownsPooledChildStack) {
    if (pooledChildStack !== null && pooledChildStack.length > MAX_POOLED_CHILD_STACK_CAP) {
      pooledChildStack = null
    }
    pooledChildStackInUse = false
  }
  return docRow
}
