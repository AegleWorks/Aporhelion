/**
 * DocumentEngine — FlatSyntaxArena (Data-Oriented SoA TypedArray AST)
 *
 * Stores an entire parsed BBCode syntax tree inside flat Structure-of-Arrays
 * (SoA) TypedArrays backed by contiguous raw memory instead of JS heap objects.
 *
 * Memory layout per node (28 bytes fixed, 0 JS heap objects, 0 GC tracing):
 *   - kinds       : Uint8Array  (1 B)  — FlatNodeKind numeric tag
 *   - flags       : Uint8Array  (1 B)  — bitflags (leaf, raw, auto-closed, attr, block)
 *   - tagIds      : Uint16Array (2 B)  — interned numeric tag identifier
 *   - starts      : Uint32Array (4 B)  — UTF-16 start offset in `source`
 *   - widths      : Uint32Array (4 B)  — total UTF-16 width (including delimiters)
 *   - leadings    : Uint16Array (2 B)  — opening delimiter length
 *   - trailings   : Uint16Array (2 B)  — closing delimiter length
 *   - parents     : Int32Array  (4 B)  — parent node index (-1 for root)
 *   - firstChild  : Int32Array  (4 B)  — first child node index (-1 if none)
 *   - nextSibling : Int32Array  (4 B)  — next sibling node index (-1 if none)
 *
 * Compared to GreenNode + RedNode (~350 B/node on V8 heap across multiple
 * objects, arrays, metadata maps, and sliced strings), FlatSyntaxArena packs
 * the full tree into ~28 B/node (~12x smaller) with zero substring allocations
 * during lex/parse and contiguous L1/L2 cache-local scans for queries and
 * headless rendering.
 */

import { MAX_NESTING_DEPTH } from '../BBCode/Parser'
import { sanitizeColor, sanitizeFontFamily, sanitizeFontSize } from './nodeAttr'
import type { BBCodeDialect } from '../BBCode/BBCodeToGreenNode'

// ─── Node Kinds (Uint8) ────────────────────────────────────────────────────

export const enum FlatNodeKind {
  Document = 0,
  Paragraph = 1,
  Text = 2,
  Spacing = 3,
  EmptyLine = 4,
  Bold = 5,
  Italic = 6,
  Underline = 7,
  Strikethrough = 8,
  Color = 9,
  FontSize = 10,
  Font = 11,
  InlineCode = 12,
  Code = 13,
  Spoiler = 14,
  Center = 15,
  Left = 16,
  Right = 17,
  Url = 18,
  Email = 19,
  Profile = 20,
  Image = 21,
  Video = 22,
  Audio = 23,
  Imagemap = 24,
  Quote = 25,
  Notice = 26,
  Spoilerbox = 27,
  Box = 28,
  List = 29,
  ListItem = 30,
  Heading = 31,
  Divider = 32,
  Effect = 33,
  Unknown = 255,
}

export const FLAT_KIND_NAME: readonly string[] = [
  'document',
  'paragraph',
  'text',
  'spacing',
  'empty_line',
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'color',
  'font_size',
  'font',
  'inline_code',
  'code',
  'spoiler',
  'center',
  'left',
  'right',
  'url',
  'email',
  'profile',
  'image',
  'video',
  'audio',
  'imagemap',
  'quote',
  'notice',
  'spoilerbox',
  'box',
  'list',
  'list_item',
  'heading',
  'divider',
  'effect',
]

// ─── Node Flags (Uint8 bitmask) ────────────────────────────────────────────

export const FLAT_FLAG_LEAF = 1 << 0
export const FLAT_FLAG_RAW = 1 << 1
export const FLAT_FLAG_AUTO_CLOSED = 1 << 2
export const FLAT_FLAG_HAS_ATTR = 1 << 3
export const FLAT_FLAG_BLOCK = 1 << 4
export const FLAT_FLAG_UNCLOSED = 1 << 5

// ─── Built-in Tag Table (zero string allocation on hot tags) ───────────────

const enum BuiltinTag {
  None = 0,
  B = 1,
  I = 2,
  U = 3,
  S = 4,
  Strike = 5,
  C = 6,
  Color = 7,
  Colour = 8,
  Size = 9,
  Font = 10,
  Code = 11,
  Spoiler = 12,
  Centre = 13,
  Center = 14,
  Left = 15,
  Right = 16,
  Url = 17,
  Email = 18,
  Profile = 19,
  Img = 20,
  Youtube = 21,
  Audio = 22,
  Imagemap = 23,
  Quote = 24,
  Notice = 25,
  Spoilerbox = 26,
  Box = 27,
  List = 28,
  Star = 29,
  Heading = 30,
  Divider = 31,
  Gradient = 32,
  Rainbow = 33,
  Grow = 34,
  Sinewave = 35,
  Paint = 36,
  Zalgo = 37,
  Aesthetic = 38,
  Sparkle = 39,
  Bubble = 40,
  Flower = 41,
  Svg = 42,
  Group = 43,
  Profilecard = 44,
  Beatmap = 45,
  Progress = 46,
  Score = 47,
  Composition = 48,
  Pane = 49,
}

const BUILTIN_TAG_NAMES: readonly string[] = [
  '', 'b', 'i', 'u', 's', 'strike', 'c', 'color', 'colour', 'size', 'font',
  'code', 'spoiler', 'centre', 'center', 'left', 'right', 'url', 'email',
  'profile', 'img', 'youtube', 'audio', 'imagemap', 'quote', 'notice',
  'spoilerbox', 'box', 'list', '*', 'heading', 'divider', 'gradient',
  'rainbow', 'grow', 'sinewave', 'paint', 'zalgo', 'aesthetic', 'sparkle',
  'bubble', 'flower', 'svg', 'group', 'profilecard', 'beatmap', 'progress',
  'score', 'composition', 'pane',
]

const BUILTIN_TAG_KIND = new Uint8Array([
  FlatNodeKind.Unknown,       // None
  FlatNodeKind.Bold,          // b
  FlatNodeKind.Italic,        // i
  FlatNodeKind.Underline,     // u
  FlatNodeKind.Strikethrough, // s
  FlatNodeKind.Strikethrough, // strike
  FlatNodeKind.InlineCode,    // c
  FlatNodeKind.Color,         // color
  FlatNodeKind.Color,         // colour
  FlatNodeKind.FontSize,      // size
  FlatNodeKind.Font,          // font
  FlatNodeKind.Code,          // code
  FlatNodeKind.Spoiler,       // spoiler
  FlatNodeKind.Center,        // centre
  FlatNodeKind.Center,        // center
  FlatNodeKind.Left,          // left
  FlatNodeKind.Right,         // right
  FlatNodeKind.Url,           // url
  FlatNodeKind.Email,         // email
  FlatNodeKind.Profile,       // profile
  FlatNodeKind.Image,         // img
  FlatNodeKind.Video,         // youtube
  FlatNodeKind.Audio,         // audio
  FlatNodeKind.Imagemap,      // imagemap
  FlatNodeKind.Quote,         // quote
  FlatNodeKind.Notice,        // notice
  FlatNodeKind.Spoilerbox,    // spoilerbox
  FlatNodeKind.Box,           // box
  FlatNodeKind.List,          // list
  FlatNodeKind.ListItem,      // *
  FlatNodeKind.Heading,       // heading
  FlatNodeKind.Divider,       // divider
  FlatNodeKind.Effect,        // gradient
  FlatNodeKind.Effect,        // rainbow
  FlatNodeKind.Effect,        // grow
  FlatNodeKind.Effect,        // sinewave
  FlatNodeKind.Effect,        // paint
  FlatNodeKind.Effect,        // zalgo
  FlatNodeKind.Effect,        // aesthetic
  FlatNodeKind.Effect,        // sparkle
  FlatNodeKind.Effect,        // bubble
  FlatNodeKind.Effect,        // flower
  FlatNodeKind.Effect,        // svg
  FlatNodeKind.Effect,        // group
  FlatNodeKind.Effect,        // profilecard
  FlatNodeKind.Effect,        // beatmap
  FlatNodeKind.Effect,        // progress
  FlatNodeKind.Effect,        // score
  FlatNodeKind.Effect,        // composition
  FlatNodeKind.Effect,        // pane
])

const BUILTIN_TAG_IS_BLOCK = new Uint8Array(BUILTIN_TAG_NAMES.length)
{
  const blockIds = [
    BuiltinTag.Code, BuiltinTag.Center, BuiltinTag.Centre, BuiltinTag.Left,
    BuiltinTag.Right, BuiltinTag.Quote, BuiltinTag.Notice, BuiltinTag.Spoilerbox,
    BuiltinTag.Box, BuiltinTag.List, BuiltinTag.Star, BuiltinTag.Heading,
    BuiltinTag.Divider, BuiltinTag.Imagemap, BuiltinTag.Composition, BuiltinTag.Pane,
  ]
  for (let i = 0; i < blockIds.length; i++) BUILTIN_TAG_IS_BLOCK[blockIds[i]] = 1
}

const BUILTIN_TAG_LEN = new Uint8Array(BUILTIN_TAG_NAMES.length)
for (let i = 0; i < BUILTIN_TAG_NAMES.length; i++) {
  BUILTIN_TAG_LEN[i] = BUILTIN_TAG_NAMES[i].length
}

/** Case-insensitive ASCII charCode match of `source[start..end)` against lowercase literal `lit`. */
function matchLowerAscii(source: string, start: number, lit: string): boolean {
  for (let i = 0; i < lit.length; i++) {
    let c = source.charCodeAt(start + i)
    if (c >= 65 && c <= 90) c |= 32
    if (c !== lit.charCodeAt(i)) return false
  }
  return true
}

/**
 * Zero-allocation tag classifier.
 *
 * Matches `source[start..end)` directly via charCodes + length dispatch.
 * Returns `BuiltinTag.None` for unknown tags (which stay literal text).
 */
function classifyTag(source: string, start: number, len: number, allowMiliastryExtras: boolean): number {
  if (len === 0 || len > 12) return BuiltinTag.None
  let c0 = source.charCodeAt(start)
  if (c0 >= 65 && c0 <= 90) c0 |= 32

  switch (len) {
    case 1:
      if (c0 === 98) return BuiltinTag.B      // b
      if (c0 === 105) return BuiltinTag.I     // i
      if (c0 === 117) return BuiltinTag.U     // u
      if (c0 === 115) return BuiltinTag.S     // s
      if (c0 === 99) return BuiltinTag.C      // c
      if (c0 === 42) return BuiltinTag.Star   // *
      return BuiltinTag.None

    case 3:
      if (c0 === 117 && matchLowerAscii(source, start, 'url')) return BuiltinTag.Url
      if (c0 === 105 && matchLowerAscii(source, start, 'img')) return BuiltinTag.Img
      if (c0 === 98 && matchLowerAscii(source, start, 'box')) return BuiltinTag.Box
      if (allowMiliastryExtras && c0 === 115 && matchLowerAscii(source, start, 'svg')) return BuiltinTag.Svg
      return BuiltinTag.None

    case 4:
      if (c0 === 115 && matchLowerAscii(source, start, 'size')) return BuiltinTag.Size
      if (c0 === 99 && matchLowerAscii(source, start, 'code')) return BuiltinTag.Code
      if (c0 === 108) {
        if (matchLowerAscii(source, start, 'list')) return BuiltinTag.List
        if (matchLowerAscii(source, start, 'left')) return BuiltinTag.Left
      }
      if (allowMiliastryExtras) {
        if (c0 === 102 && matchLowerAscii(source, start, 'font')) return BuiltinTag.Font
        if (c0 === 103 && matchLowerAscii(source, start, 'grow')) return BuiltinTag.Grow
        if (c0 === 112 && matchLowerAscii(source, start, 'pane')) return BuiltinTag.Pane
      }
      return BuiltinTag.None

    case 5:
      if (c0 === 99 && matchLowerAscii(source, start, 'color')) return BuiltinTag.Color
      if (c0 === 113 && matchLowerAscii(source, start, 'quote')) return BuiltinTag.Quote
      if (c0 === 114 && matchLowerAscii(source, start, 'right')) return BuiltinTag.Right
      if (c0 === 101 && matchLowerAscii(source, start, 'email')) return BuiltinTag.Email
      if (c0 === 97 && matchLowerAscii(source, start, 'audio')) return BuiltinTag.Audio
      if (allowMiliastryExtras) {
        if (c0 === 112 && matchLowerAscii(source, start, 'paint')) return BuiltinTag.Paint
        if (c0 === 122 && matchLowerAscii(source, start, 'zalgo')) return BuiltinTag.Zalgo
        if (c0 === 103 && matchLowerAscii(source, start, 'group')) return BuiltinTag.Group
        if (c0 === 115 && matchLowerAscii(source, start, 'score')) return BuiltinTag.Score
      }
      return BuiltinTag.None

    case 6:
      if (c0 === 99) {
        if (matchLowerAscii(source, start, 'centre')) return BuiltinTag.Centre
        if (matchLowerAscii(source, start, 'center')) return BuiltinTag.Center
        if (matchLowerAscii(source, start, 'colour')) return BuiltinTag.Colour
      }
      if (c0 === 110 && matchLowerAscii(source, start, 'notice')) return BuiltinTag.Notice
      if (c0 === 115 && matchLowerAscii(source, start, 'strike')) return BuiltinTag.Strike
      if (allowMiliastryExtras) {
        if (c0 === 98 && matchLowerAscii(source, start, 'bubble')) return BuiltinTag.Bubble
        if (c0 === 102 && matchLowerAscii(source, start, 'flower')) return BuiltinTag.Flower
      }
      return BuiltinTag.None

    case 7:
      if (c0 === 115 && matchLowerAscii(source, start, 'spoiler')) return BuiltinTag.Spoiler
      if (c0 === 104 && matchLowerAscii(source, start, 'heading')) return BuiltinTag.Heading
      if (c0 === 112 && matchLowerAscii(source, start, 'profile')) return BuiltinTag.Profile
      if (c0 === 121 && matchLowerAscii(source, start, 'youtube')) return BuiltinTag.Youtube
      if (allowMiliastryExtras) {
        if (c0 === 100 && matchLowerAscii(source, start, 'divider')) return BuiltinTag.Divider
        if (c0 === 114 && matchLowerAscii(source, start, 'rainbow')) return BuiltinTag.Rainbow
        if (c0 === 115 && matchLowerAscii(source, start, 'sparkle')) return BuiltinTag.Sparkle
        if (c0 === 98 && matchLowerAscii(source, start, 'beatmap')) return BuiltinTag.Beatmap
      }
      return BuiltinTag.None

    case 8:
      if (c0 === 105 && matchLowerAscii(source, start, 'imagemap')) return BuiltinTag.Imagemap
      if (allowMiliastryExtras) {
        if (c0 === 103 && matchLowerAscii(source, start, 'gradient')) return BuiltinTag.Gradient
        if (c0 === 115 && matchLowerAscii(source, start, 'sinewave')) return BuiltinTag.Sinewave
        if (c0 === 112 && matchLowerAscii(source, start, 'progress')) return BuiltinTag.Progress
      }
      return BuiltinTag.None

    case 9:
      if (allowMiliastryExtras && c0 === 97 && matchLowerAscii(source, start, 'aesthetic')) return BuiltinTag.Aesthetic
      return BuiltinTag.None

    case 10:
      if (c0 === 115 && matchLowerAscii(source, start, 'spoilerbox')) return BuiltinTag.Spoilerbox
      return BuiltinTag.None

    case 11:
      if (allowMiliastryExtras) {
        if (c0 === 112 && matchLowerAscii(source, start, 'profilecard')) return BuiltinTag.Profilecard
        if (c0 === 99 && matchLowerAscii(source, start, 'composition')) return BuiltinTag.Composition
      }
      return BuiltinTag.None

    default:
      return BuiltinTag.None
  }
}

// ─── Charcode helpers ──────────────────────────────────────────────────────

function isTagNameChar(c: number): boolean {
  return (
    (c >= 97 && c <= 122) || // a-z
    (c >= 65 && c <= 90) ||  // A-Z
    (c >= 48 && c <= 57) ||  // 0-9
    c === 95 ||              // _
    c === 45 ||              // -
    c === 42                 // *
  )
}

/**
 * Bytes per node inside a packed single-ArrayBuffer slab:
 *   Uint32: starts(4) + widths(4) + parents(4) + firstChild(4) + nextSibling(4) = 20
 *   Uint16: tagIds(2) + leadings(2) + trailings(2) = 6
 *   Uint8 : kinds(1) + flags(1) = 2
 *   Total = 28 bytes/node (exact 4-byte alignment when capacity is rounded to multiple of 4).
 */
export const FLAT_BYTES_PER_NODE = 28

/**
 * Data-Oriented Structure-of-Arrays (SoA) syntax tree stored inside a single
 * contiguous `ArrayBuffer`.
 */
export class FlatSyntaxArena {
  readonly source: string
  readonly dialect: BBCodeDialect
  readonly count: number
  readonly capacity: number
  readonly buffer: ArrayBuffer

  // 4-byte aligned views first, then 2-byte, then 1-byte
  readonly starts: Uint32Array
  readonly widths: Uint32Array
  readonly parents: Int32Array
  readonly firstChild: Int32Array
  readonly nextSibling: Int32Array
  readonly tagIds: Uint16Array
  readonly leadings: Uint16Array
  readonly trailings: Uint16Array
  readonly kinds: Uint8Array
  readonly flags: Uint8Array

  /** Overflow map for opening delimiters exceeding 65,535 UTF-16 code units (rare). */
  readonly leadingOverflow: Map<number, number> | null
  /** True when the document contains complex tags (effects, imagemap, media, etc.). */
  readonly hasComplexTags: boolean

  constructor(
    source: string,
    dialect: BBCodeDialect,
    count: number,
    capacity: number,
    buffer: ArrayBuffer,
    starts: Uint32Array,
    widths: Uint32Array,
    parents: Int32Array,
    firstChild: Int32Array,
    nextSibling: Int32Array,
    tagIds: Uint16Array,
    leadings: Uint16Array,
    trailings: Uint16Array,
    kinds: Uint8Array,
    flags: Uint8Array,
    leadingOverflow: Map<number, number> | null,
    hasComplexTags: boolean,
  ) {
    this.source = source
    this.dialect = dialect
    this.count = count
    this.capacity = capacity
    this.buffer = buffer
    this.starts = starts
    this.widths = widths
    this.parents = parents
    this.firstChild = firstChild
    this.nextSibling = nextSibling
    this.tagIds = tagIds
    this.leadings = leadings
    this.trailings = trailings
    this.kinds = kinds
    this.flags = flags
    this.leadingOverflow = leadingOverflow
    this.hasComplexTags = hasComplexTags
  }

  /** Total raw TypedArray memory occupied by the arena in bytes. */
  get byteLength(): number {
    return this.buffer.byteLength
  }

  /** Opening delimiter length of node `idx` (handles rare >65535 overflow). */
  leadingWidthOf(idx: number): number {
    const w = this.leadings[idx]
    if (w !== 0xffff || this.leadingOverflow === null) return w
    return this.leadingOverflow.get(idx) ?? w
  }

  /** Lazy zero-copy slice of the raw source span owned by node `idx`. */
  rawSlice(idx: number): string {
    const s = this.starts[idx]
    return this.source.slice(s, s + this.widths[idx])
  }

  /** Lazy zero-copy slice of a leaf node's text content. */
  textOf(idx: number): string {
    const k = this.kinds[idx]
    if (k === FlatNodeKind.Text || k === FlatNodeKind.Spacing || k === FlatNodeKind.EmptyLine) {
      const s = this.starts[idx]
      return this.source.slice(s, s + this.widths[idx])
    }
    return ''
  }

  /** Lazy zero-copy extraction of a tag node's attribute value (empty string if none). */
  attrOf(idx: number): string {
    if ((this.flags[idx] & FLAT_FLAG_HAS_ATTR) === 0) return ''
    const start = this.starts[idx]
    const lead = this.leadingWidthOf(idx)
    const tagLen = BUILTIN_TAG_LEN[this.tagIds[idx]]
    // Opening delimiter is `[<tag>=<attr>]` (or whitespace before `=`).
    let eq = start + 1 + tagLen
    const end = start + lead - 1
    while (eq < end && this.source.charCodeAt(eq) !== 61) eq++
    if (eq >= end) return ''
    let aStart = eq + 1
    let aEnd = end
    const tid = this.tagIds[idx]
    // Preserve box/spoilerbox title spaces, trim other tag attributes.
    if (tid !== BuiltinTag.Box && tid !== BuiltinTag.Spoilerbox) {
      while (aStart < aEnd && this.source.charCodeAt(aStart) <= 32) aStart++
      while (aEnd > aStart && this.source.charCodeAt(aEnd - 1) <= 32) aEnd--
    }
    return this.source.slice(aStart, aEnd)
  }

  /** Count nodes of a given `FlatNodeKind` via tight linear Uint8Array scan. */
  countKind(kind: FlatNodeKind): number {
    const kinds = this.kinds
    const n = this.count
    let total = 0
    for (let i = 0; i < n; i++) {
      if (kinds[i] === kind) total++
    }
    return total
  }

  /** Collect all node indices matching `kind` into a packed `Int32Array`. */
  queryKind(kind: FlatNodeKind): Int32Array {
    const kinds = this.kinds
    const n = this.count
    let hits = 0
    for (let i = 0; i < n; i++) {
      if (kinds[i] === kind) hits++
    }
    const out = new Int32Array(hits)
    let w = 0
    for (let i = 0; i < n; i++) {
      if (kinds[i] === kind) out[w++] = i
    }
    return out
  }

  /**
   * Find the deepest node covering UTF-16 `offset` with zero heap allocations.
   * Returns 0 (root) if offset is at root boundary or -1 if out of bounds.
   */
  findAtOffset(offset: number): number {
    if (offset < 0 || offset > this.widths[0]) return -1
    const starts = this.starts
    const widths = this.widths
    const firstChild = this.firstChild
    const nextSibling = this.nextSibling

    let cur = 0
    while (true) {
      let child = firstChild[cur]
      let found = -1
      while (child !== -1) {
        const s = starts[child]
        if (offset < s) break
        if (offset < s + widths[child]) {
          found = child
          break
        }
        child = nextSibling[child]
      }
      if (found === -1) return cur
      cur = found
    }
  }

  /** Count direct children of `nodeIdx`. */
  childCountOf(nodeIdx: number): number {
    let c = 0
    let child = this.firstChild[nodeIdx]
    while (child !== -1) {
      c++
      child = this.nextSibling[child]
    }
    return c
  }

  /** Human-readable kind string matching Quasar's `NodeKind`. */
  kindNameOf(nodeIdx: number): string {
    return FLAT_KIND_NAME[this.kinds[nodeIdx]] ?? 'unknown'
  }
}

// ─── Arena Builder (single-pass slab allocator) ────────────────────────────

function align4(n: number): number {
  return (n + 3) & ~3
}

interface ArenaSlab {
  cap: number
  buffer: ArrayBuffer
  starts: Uint32Array
  widths: Uint32Array
  parents: Int32Array
  firstChild: Int32Array
  nextSibling: Int32Array
  tagIds: Uint16Array
  leadings: Uint16Array
  trailings: Uint16Array
  kinds: Uint8Array
  flags: Uint8Array
}

function allocSlab(requestedCap: number): ArenaSlab {
  const cap = align4(Math.max(16, requestedCap))
  const buffer = new ArrayBuffer(cap * FLAT_BYTES_PER_NODE)
  let off = 0
  const starts = new Uint32Array(buffer, off, cap); off += cap * 4
  const widths = new Uint32Array(buffer, off, cap); off += cap * 4
  const parents = new Int32Array(buffer, off, cap); off += cap * 4
  const firstChild = new Int32Array(buffer, off, cap); off += cap * 4
  const nextSibling = new Int32Array(buffer, off, cap); off += cap * 4
  const tagIds = new Uint16Array(buffer, off, cap); off += cap * 2
  const leadings = new Uint16Array(buffer, off, cap); off += cap * 2
  const trailings = new Uint16Array(buffer, off, cap); off += cap * 2
  const kinds = new Uint8Array(buffer, off, cap); off += cap
  const flags = new Uint8Array(buffer, off, cap)
  return { cap, buffer, starts, widths, parents, firstChild, nextSibling, tagIds, leadings, trailings, kinds, flags }
}

function copySlab(src: ArenaSlab, count: number, newCap: number): ArenaSlab {
  const dst = allocSlab(newCap)
  dst.starts.set(src.starts.subarray(0, count))
  dst.widths.set(src.widths.subarray(0, count))
  dst.parents.set(src.parents.subarray(0, count))
  dst.firstChild.set(src.firstChild.subarray(0, count))
  dst.nextSibling.set(src.nextSibling.subarray(0, count))
  dst.tagIds.set(src.tagIds.subarray(0, count))
  dst.leadings.set(src.leadings.subarray(0, count))
  dst.trailings.set(src.trailings.subarray(0, count))
  dst.kinds.set(src.kinds.subarray(0, count))
  dst.flags.set(src.flags.subarray(0, count))
  return dst
}

// ─── Fused Zero-Alloc Lexer + Parser ───────────────────────────────────────

export interface FlatParseOptions {
  dialect?: BBCodeDialect
  /** Compact the slab to exact `count` after parsing to minimize steady-state RAM. Default: `true`. */
  compact?: boolean
}

// Reusable scratch stacks for parser frames (single-threaded JS, zero allocation per parse!)
const STACK_MAX = MAX_NESTING_DEPTH + 4
const frameNode = new Int32Array(STACK_MAX)
const frameTagId = new Uint16Array(STACK_MAX)
const frameLastChild = new Int32Array(STACK_MAX)

import { recordLegacyAccess } from '../VNext/VNextLegacyGuard'

/**
 * Parse BBCode directly from `source` into a contiguous `FlatSyntaxArena`.
 *
 * Performs fused single-pass charCode lexing + LIFO stack parsing with ZERO
 * token objects, ZERO AST node objects, and ZERO substring allocations.
 */
export function parseFlatBBCode(source: string, options: FlatParseOptions = {}): FlatSyntaxArena {
  recordLegacyAccess('parseFlatBBCode', `len=${source.length}`)
  const dialect = options.dialect ?? 'miliastry'
  const allowExtras = dialect !== 'osu'
  const compact = options.compact !== false
  const len = source.length

  // Estimate initial capacity: ~1 node per 8 chars for dense BBCode, min 32.
  let slab = allocSlab(Math.max(32, (len >>> 3) + 16))
  let cap = slab.cap
  let starts = slab.starts
  let widths = slab.widths
  let parents = slab.parents
  let firstChild = slab.firstChild
  let nextSibling = slab.nextSibling
  let tagIds = slab.tagIds
  let leadings = slab.leadings
  let trailings = slab.trailings
  let kinds = slab.kinds
  let flags = slab.flags
  let count = 0
  let leadingOverflow: Map<number, number> | null = null
  let hasComplexTags = false

  const grow = (): void => {
    slab = copySlab(slab, count, cap * 2)
    cap = slab.cap
    starts = slab.starts
    widths = slab.widths
    parents = slab.parents
    firstChild = slab.firstChild
    nextSibling = slab.nextSibling
    tagIds = slab.tagIds
    leadings = slab.leadings
    trailings = slab.trailings
    kinds = slab.kinds
    flags = slab.flags
  }

  // Allocate root document node (index 0)
  kinds[0] = FlatNodeKind.Document
  flags[0] = FLAT_FLAG_BLOCK
  tagIds[0] = BuiltinTag.None
  starts[0] = 0
  widths[0] = len
  leadings[0] = 0
  trailings[0] = 0
  parents[0] = -1
  firstChild[0] = -1
  nextSibling[0] = -1
  count = 1

  // Parser frame stack (depth 0 = Document root)
  let sp = 0
  frameNode[0] = 0
  frameTagId[0] = BuiltinTag.None
  frameLastChild[0] = -1

  const emitText = (start: number, end: number): void => {
    const prev = frameLastChild[sp]
    if (prev !== -1 && kinds[prev] === FlatNodeKind.Text && starts[prev] + widths[prev] === start) {
      widths[prev] += end - start
      return
    }
    if (count === cap) grow()
    const idx = count++
    kinds[idx] = FlatNodeKind.Text
    flags[idx] = FLAT_FLAG_LEAF
    tagIds[idx] = BuiltinTag.None
    starts[idx] = start
    widths[idx] = end - start
    leadings[idx] = 0
    trailings[idx] = 0
    parents[idx] = frameNode[sp]
    firstChild[idx] = -1
    nextSibling[idx] = -1
    if (prev === -1) firstChild[frameNode[sp]] = idx
    else nextSibling[prev] = idx
    frameLastChild[sp] = idx
  }

  let pos = 0
  let textStart = 0

  while (pos < len) {
    const ch = source.charCodeAt(pos)

    // Fast path: skip ordinary prose characters in a tight inner loop
    if (ch !== 91 && ch !== 10 && ch !== 13) {
      pos++
      while (pos < len) {
        const c = source.charCodeAt(pos)
        if (c === 91 || c === 10 || c === 13) break
        pos++
      }
      continue
    }

    // ── Newline handling (\n or \r\n) ─────────────────────────
    if (ch === 10 || ch === 13) {
      if (pos > textStart) emitText(textStart, pos)

      const nlStart = pos
      let nlCount = 0
      while (pos < len) {
        const c = source.charCodeAt(pos)
        if (c === 13) {
          pos += (pos + 1 < len && source.charCodeAt(pos + 1) === 10) ? 2 : 1
          nlCount++
        } else if (c === 10) {
          pos++
          nlCount++
        } else {
          break
        }
      }
      if (count === cap) grow()
      const idx = count++
      kinds[idx] = nlCount === 1 ? FlatNodeKind.Spacing : FlatNodeKind.EmptyLine
      flags[idx] = FLAT_FLAG_LEAF
      tagIds[idx] = BuiltinTag.None
      starts[idx] = nlStart
      widths[idx] = pos - nlStart
      leadings[idx] = 0
      trailings[idx] = 0
      parents[idx] = frameNode[sp]
      firstChild[idx] = -1
      nextSibling[idx] = -1
      const prev = frameLastChild[sp]
      if (prev === -1) firstChild[frameNode[sp]] = idx
      else nextSibling[prev] = idx
      frameLastChild[sp] = idx
      textStart = pos
      continue
    }

    // ── Potential BBCode tag `[` ──────────────────────────────
    const next = pos + 1 < len ? source.charCodeAt(pos + 1) : 0

    // ── Closing tag `[/tag]` ──
    if (next === 47) {
      const nameStart = pos + 2
      let p = nameStart
      while (p < len && isTagNameChar(source.charCodeAt(p))) p++
      const nameLen = p - nameStart
      if (nameLen > 0 && p < len && source.charCodeAt(p) === 93) {
        const closeEnd = p + 1
        const tagId = classifyTag(source, nameStart, nameLen, allowExtras)
        if (tagId !== BuiltinTag.None) {
          let matchDepth = -1
          for (let d = sp; d >= 1; d--) {
            if (frameTagId[d] === tagId) {
              matchDepth = d
              break
            }
          }
          if (matchDepth !== -1) {
            if (pos > textStart) emitText(textStart, pos)
            while (sp > matchDepth) {
              const unclosedIdx = frameNode[sp]
              widths[unclosedIdx] = pos - starts[unclosedIdx]
              flags[unclosedIdx] |= FLAT_FLAG_AUTO_CLOSED
              sp--
            }
            const matchedIdx = frameNode[sp]
            widths[matchedIdx] = closeEnd - starts[matchedIdx]
            trailings[matchedIdx] = closeEnd - pos
            sp--
            pos = closeEnd
            textStart = pos
            continue
          }
        }
      }
      pos++
      continue
    }

    // ── Opening tag `[tag]` or `[tag=attr]` ──
    const nameStart = pos + 1
    let p = nameStart
    while (p < len && isTagNameChar(source.charCodeAt(p))) p++
    const nameLen = p - nameStart
    if (nameLen > 0 && p < len) {
      const delim = source.charCodeAt(p)
      let closeBracket = -1
      let hasAttr = false

      if (delim === 93) {
        closeBracket = p
      } else if (delim === 61 || delim === 32) {
        let scan = p
        while (scan < len && source.charCodeAt(scan) === 32) scan++
        if (scan < len && source.charCodeAt(scan) === 61) {
          hasAttr = true
          scan++
          let depth = 0
          while (scan < len) {
            const sc = source.charCodeAt(scan)
            if (sc === 91) {
              depth++
            } else if (sc === 93) {
              if (depth === 0) {
                closeBracket = scan
                break
              }
              depth--
            } else if (sc === 10 || sc === 13) {
              const tid = classifyTag(source, nameStart, nameLen, allowExtras)
              if (tid !== BuiltinTag.Box && tid !== BuiltinTag.Spoilerbox) break
            }
            scan++
          }
        }
      }

      if (closeBracket !== -1) {
        const openEnd = closeBracket + 1
        const tagId = classifyTag(source, nameStart, nameLen, allowExtras)
        if (tagId !== BuiltinTag.None && sp < MAX_NESTING_DEPTH) {
          if (pos > textStart) emitText(textStart, pos)

          const kind = BUILTIN_TAG_KIND[tagId] as FlatNodeKind
          if (
            kind === FlatNodeKind.Effect ||
            kind === FlatNodeKind.Imagemap ||
            kind === FlatNodeKind.Video ||
            kind === FlatNodeKind.Audio ||
            kind === FlatNodeKind.Divider
          ) {
            hasComplexTags = true
          }

          // Self-terminating `[*]` inside `[list]`
          if (tagId === BuiltinTag.Star && frameTagId[sp] === BuiltinTag.Star) {
            const prevItem = frameNode[sp]
            widths[prevItem] = pos - starts[prevItem]
            sp--
          }

          const openLen = openEnd - pos
          if (count === cap) grow()
          const idx = count++
          kinds[idx] = kind
          flags[idx] =
            (hasAttr ? FLAT_FLAG_HAS_ATTR : 0) |
            (BUILTIN_TAG_IS_BLOCK[tagId] ? FLAT_FLAG_BLOCK : 0) |
            (tagId === BuiltinTag.Code ? FLAT_FLAG_RAW : 0)
          tagIds[idx] = tagId
          starts[idx] = pos
          widths[idx] = openLen
          if (openLen >= 0xffff) {
            leadings[idx] = 0xffff
            leadingOverflow ??= new Map()
            leadingOverflow.set(idx, openLen)
          } else {
            leadings[idx] = openLen
          }
          trailings[idx] = 0
          parents[idx] = frameNode[sp]
          firstChild[idx] = -1
          nextSibling[idx] = -1
          const prev = frameLastChild[sp]
          if (prev === -1) firstChild[frameNode[sp]] = idx
          else nextSibling[prev] = idx
          frameLastChild[sp] = idx

          // Raw `[code]` block: scan straight to case-insensitive `[/code]`
          if (tagId === BuiltinTag.Code) {
            const bodyStart = openEnd
            let q = bodyStart
            let closedAt = -1
            while (q + 6 < len) {
              const qc = source.charCodeAt(q)
              if (
                qc === 91 &&
                source.charCodeAt(q + 1) === 47 &&
                (source.charCodeAt(q + 2) | 32) === 99 &&
                (source.charCodeAt(q + 3) | 32) === 111 &&
                (source.charCodeAt(q + 4) | 32) === 100 &&
                (source.charCodeAt(q + 5) | 32) === 101 &&
                source.charCodeAt(q + 6) === 93
              ) {
                closedAt = q
                break
              }
              q++
            }
            if (closedAt !== -1) {
              if (closedAt > bodyStart) {
                if (count === cap) grow()
                const txt = count++
                kinds[txt] = FlatNodeKind.Text
                flags[txt] = FLAT_FLAG_LEAF | FLAT_FLAG_RAW
                tagIds[txt] = BuiltinTag.None
                starts[txt] = bodyStart
                widths[txt] = closedAt - bodyStart
                leadings[txt] = 0
                trailings[txt] = 0
                parents[txt] = idx
                firstChild[txt] = -1
                nextSibling[txt] = -1
                firstChild[idx] = txt
              }
              widths[idx] = (closedAt + 7) - pos
              trailings[idx] = 7
              pos = closedAt + 7
              textStart = pos
              continue
            } else {
              if (len > bodyStart) {
                if (count === cap) grow()
                const txt = count++
                kinds[txt] = FlatNodeKind.Text
                flags[txt] = FLAT_FLAG_LEAF | FLAT_FLAG_RAW
                tagIds[txt] = BuiltinTag.None
                starts[txt] = bodyStart
                widths[txt] = len - bodyStart
                leadings[txt] = 0
                trailings[txt] = 0
                parents[txt] = idx
                firstChild[txt] = -1
                nextSibling[txt] = -1
                firstChild[idx] = txt
              }
              widths[idx] = len - pos
              flags[idx] |= FLAT_FLAG_UNCLOSED
              pos = len
              textStart = len
              continue
            }
          }

          sp++
          frameNode[sp] = idx
          frameTagId[sp] = tagId
          frameLastChild[sp] = -1
          pos = openEnd
          textStart = pos
          continue
        }
      }
    }

    pos++
  }

  // Flush trailing text
  if (len > textStart) emitText(textStart, len)

  // Close any remaining unclosed frames at EOF
  while (sp > 0) {
    const idx = frameNode[sp]
    widths[idx] = len - starts[idx]
    flags[idx] |= FLAT_FLAG_UNCLOSED
    sp--
  }

  // Pack into an exact-sized single ArrayBuffer when compact mode is enabled
  if (compact && count < cap) {
    slab = copySlab(slab, count, count)
  }

  return new FlatSyntaxArena(
    source,
    dialect,
    count,
    slab.cap,
    slab.buffer,
    slab.starts,
    slab.widths,
    slab.parents,
    slab.firstChild,
    slab.nextSibling,
    slab.tagIds,
    slab.leadings,
    slab.trailings,
    slab.kinds,
    slab.flags,
    leadingOverflow,
    hasComplexTags,
  )
}

// ─── Direct Zero-AST Flat HTML Renderer ────────────────────────────────────

function escapeHtmlSlice(src: string, start: number, end: number): string {
  // Fast scan: return raw slice directly when no HTML-special chars exist (95%+ of runs)
  let firstSpecial = -1
  for (let i = start; i < end; i++) {
    const c = src.charCodeAt(i)
    if (c === 38 || c === 60 || c === 62 || c === 34 || c === 39) {
      firstSpecial = i
      break
    }
  }
  if (firstSpecial === -1) return src.slice(start, end)

  let out = src.slice(start, firstSpecial)
  let last = firstSpecial
  for (let i = firstSpecial; i < end; i++) {
    const c = src.charCodeAt(i)
    let ent: string | null = null
    if (c === 38) ent = '&amp;'
    else if (c === 60) ent = '&lt;'
    else if (c === 62) ent = '&gt;'
    else if (c === 34) ent = '&quot;'
    else if (c === 39) ent = '&#39;'
    if (ent !== null) {
      if (i > last) out += src.slice(last, i)
      out += ent
      last = i + 1
    }
  }
  if (last < end) out += src.slice(last, end)
  return out
}

function escapeAttr(val: string): string {
  return escapeHtmlSlice(val, 0, val.length)
}

function isSafeHref(url: string): boolean {
  const trimmed = url.trim()
  if (trimmed.length === 0) return false
  const lower = trimmed.toLowerCase()
  return (
    lower.startsWith('https://') ||
    lower.startsWith('http://') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('/')
  )
}

// Reusable iterative traversal stack for zero-recursion rendering
const RENDER_STACK_CAP = 512
const renderNodeStack = new Int32Array(RENDER_STACK_CAP)
const renderPhaseStack = new Uint8Array(RENDER_STACK_CAP)

/**
 * Compile a `FlatSyntaxArena` directly into an HTML string (`idMode: 'none'`).
 *
 * Uses an iterative `Int32Array` traversal stack (no recursion, no closures,
 * no intermediate `GreenNode`/`RedNode` allocations).
 */
export function renderFlatHTML(arena: FlatSyntaxArena): string {
  const { source, kinds, starts, widths, firstChild, nextSibling } = arena
  if (arena.count <= 1) return ''

  let out = ''
  let top = 0
  // Push root's first child
  let cur = firstChild[0]
  if (cur === -1) return ''

  renderNodeStack[0] = cur
  renderPhaseStack[0] = 0

  // Stack of closing tags for currently open containers
  const closeTags: string[] = []

  while (top >= 0) {
    const idx = renderNodeStack[top]
    const phase = renderPhaseStack[top]

    if (phase === 1) {
      // Closing phase
      const closer = closeTags.pop()
      if (closer) out += closer
      const sib = nextSibling[idx]
      if (sib !== -1) {
        renderNodeStack[top] = sib
        renderPhaseStack[top] = 0
      } else {
        top--
      }
      continue
    }

    const kind = kinds[idx] as FlatNodeKind
    const child = firstChild[idx]

    // Fast path for leaves (Text, Spacing, EmptyLine)
    if (kind === FlatNodeKind.Text) {
      const s = starts[idx]
      out += escapeHtmlSlice(source, s, s + widths[idx])
      const sib = nextSibling[idx]
      if (sib !== -1) renderNodeStack[top] = sib
      else top--
      continue
    }
    if (kind === FlatNodeKind.Spacing) {
      out += '<br>'
      const sib = nextSibling[idx]
      if (sib !== -1) renderNodeStack[top] = sib
      else top--
      continue
    }
    if (kind === FlatNodeKind.EmptyLine) {
      // Count how many line breaks live in this run
      const s = starts[idx]
      const e = s + widths[idx]
      for (let i = s; i < e; i++) {
        const c = source.charCodeAt(i)
        if (c === 13) {
          if (i + 1 < e && source.charCodeAt(i + 1) === 10) i++
          out += '<br>'
        } else if (c === 10) {
          out += '<br>'
        }
      }
      const sib = nextSibling[idx]
      if (sib !== -1) renderNodeStack[top] = sib
      else top--
      continue
    }

    let openTag = ''
    let closeTag = ''

    switch (kind) {
      case FlatNodeKind.Bold:
        openTag = '<strong>'; closeTag = '</strong>'; break
      case FlatNodeKind.Italic:
        openTag = '<em>'; closeTag = '</em>'; break
      case FlatNodeKind.Underline:
        openTag = '<u>'; closeTag = '</u>'; break
      case FlatNodeKind.Strikethrough:
        openTag = '<del>'; closeTag = '</del>'; break
      case FlatNodeKind.InlineCode:
        openTag = '<code>'; closeTag = '</code>'; break
      case FlatNodeKind.Code:
        openTag = '<pre><code>'; closeTag = '</code></pre>'; break
      case FlatNodeKind.Spoiler:
        openTag = '<span class="bbcode-spoiler">'; closeTag = '</span>'; break
      case FlatNodeKind.Center:
        openTag = '<div style="text-align:center;">'; closeTag = '</div>'; break
      case FlatNodeKind.Left:
        openTag = '<div style="text-align:left;">'; closeTag = '</div>'; break
      case FlatNodeKind.Right:
        openTag = '<div style="text-align:right;">'; closeTag = '</div>'; break
      case FlatNodeKind.Heading:
        openTag = '<h2>'; closeTag = '</h2>'; break
      case FlatNodeKind.Notice:
        openTag = '<div class="well">'; closeTag = '</div>'; break
      case FlatNodeKind.List: {
        const attr = arena.attrOf(idx)
        if (attr) {
          openTag = '<ol>'; closeTag = '</ol>'
        } else {
          openTag = '<ul>'; closeTag = '</ul>'
        }
        break
      }
      case FlatNodeKind.ListItem:
        openTag = '<li>'; closeTag = '</li>'; break
      case FlatNodeKind.Quote: {
        const attr = arena.attrOf(idx)
        openTag = attr
          ? `<blockquote><h4>${escapeAttr(attr)} wrote:</h4>`
          : '<blockquote>'
        closeTag = '</blockquote>'
        break
      }
      case FlatNodeKind.Box:
      case FlatNodeKind.Spoilerbox: {
        const title = arena.attrOf(idx) || 'Spoiler'
        openTag = `<details class="bbcode-box"><summary>${escapeAttr(title)}</summary><div class="bbcode-box-body">`
        closeTag = '</div></details>'
        break
      }
      case FlatNodeKind.Color: {
        const safe = sanitizeColor(arena.attrOf(idx))
        if (safe) {
          openTag = `<span style="color:${safe};">`; closeTag = '</span>'
        }
        break
      }
      case FlatNodeKind.FontSize: {
        const safe = sanitizeFontSize(arena.attrOf(idx))
        if (safe) {
          openTag = `<span style="font-size:${safe};">`; closeTag = '</span>'
        }
        break
      }
      case FlatNodeKind.Font: {
        const safe = sanitizeFontFamily(arena.attrOf(idx))
        if (safe) {
          openTag = `<span style="font-family:${safe};">`; closeTag = '</span>'
        }
        break
      }
      case FlatNodeKind.Url: {
        const attr = arena.attrOf(idx)
        const href = attr || (child !== -1 ? arena.textOf(child) : '')
        if (isSafeHref(href)) {
          openTag = `<a href="${escapeAttr(href)}" rel="noopener noreferrer" target="_blank">`; closeTag = '</a>'
        }
        break
      }
      case FlatNodeKind.Image: {
        const url = child !== -1 ? arena.textOf(child).trim() : ''
        if (isSafeHref(url)) {
          out += `<img src="${escapeAttr(url)}" alt="" loading="lazy">`
        }
        // Image consumes its child text directly — advance to sibling
        const sib = nextSibling[idx]
        if (sib !== -1) renderNodeStack[top] = sib
        else top--
        continue
      }
      default:
        break
    }

    if (openTag) out += openTag

    if (child !== -1 && top + 1 < RENDER_STACK_CAP) {
      closeTags.push(closeTag)
      renderPhaseStack[top] = 1
      top++
      renderNodeStack[top] = child
      renderPhaseStack[top] = 0
    } else {
      if (closeTag) out += closeTag
      const sib = nextSibling[idx]
      if (sib !== -1) renderNodeStack[top] = sib
      else top--
    }
  }

  return out
}

/**
 * Single-call headless BBCode → HTML compilation via `FlatSyntaxArena`.
 */
export function renderFlatBBCode(source: string, options: FlatParseOptions = {}): string {
  const arena = parseFlatBBCode(source, { ...options, compact: false })
  return renderFlatHTML(arena)
}
