/**
 * DocumentEngine — GreenNode (Immutable Syntax Tree)
 *
 * The Green Tree is IMMUTABLE. It never changes after creation.
 * This is the "compiled" representation of the source text.
 *
 * Properties:
 * - Fully immutable (readonly)
 * - Contains only structural information (kind, text, children, widths)
 * - **No absolute position** — see below
 * - No parent references
 * - No identity (IDs live in Red Tree)
 * - Can be shared across document versions
 * - Safe to cache
 *
 * ─── Why there is no `range` ────────────────────────────────────────────────
 *
 * A green node knows how WIDE it is, not WHERE it is. That is the whole point:
 * the two `[color=#e8b04b]` runs in a gradient are the same structure, and if
 * each carried its own offsets they could never be the same object. Measured on
 * the reference document: 1736 nodes, but only 702 distinct structures — 59.6%
 * of the tree is duplicate.
 *
 * Position is a property of a node's PLACE in a tree, so it lives on the red
 * node, which is the thing that has a place. `RedNode.range` computes it once
 * at construction by accumulating widths from the root and caches it, so
 * consumers see exactly the same `{start, end}` they always did.
 *
 * This also makes incremental editing cheaper: text inserted before a subtree
 * changes where it is, not what it is, so nothing about it needs rebuilding.
 * `shiftGreen` — which used to deep-copy every following sibling to bump its
 * offsets — no longer exists, because there is nothing left to shift.
 *
 * ─── Why `width` is derived and never passed ────────────────────────────────
 *
 * `width = leadingWidth + (children ? Σ child widths : ownWidth) + trailingWidth`
 *
 * The partition invariant of roadmap point 14 — every character owned exactly
 * once — used to be a runtime check that a careless caller could violate. Now
 * it is arithmetic the constructor performs, so a tree that does not partition
 * its source cannot be built. `Syntax/partition.ts` still exists to verify the
 * one thing this cannot: that the root's width matches the source length.
 *
 * Inspired by Roslyn's Green Tree and SwiftSyntax.
 */

import { FNV_OFFSET, FNV_PRIME, hashString, hashUint32 } from './hash'
import { isCountedBlockKind } from './blockKinds'
import {
  SUM_TREE_THRESHOLD,
  buildGreenSumTree,
  flattenGreenSumTree,
  greenSumAt,
  greenSumFindAtOffset,
  greenSumOffsetOfIndex,
  greenSumSlice,
  type GreenSumNode,
} from './ChildSumTree'

/**
 * Shared frozen empty array for childless nodes.
 *
 * Over half the nodes in a document are leaves, and each was allocating and
 * freezing its own empty array — 930 of them on the reference document, for
 * 17% of the parser. They cannot differ from one another; one instance does.
 */
const NO_CHILDREN: readonly GreenNode[] = Object.freeze([])

/**
 * Whether to freeze children lists at all.
 *
 * `Object.freeze` per node cost 32% of the parser, buying a runtime guard
 * against a mutation that `readonly GreenNode[]` already rejects at compile
 * time. Keeping it outside production means the throw still happens where
 * mistakes are made and caught — in development and in the test suite — and
 * production pays nothing for a check that has never once fired there.
 *
 * Evaluated once at module load, so the hot path sees a constant. Without a
 * `process` at all (a browser bundle nobody shimmed, a Worker) there is no
 * way to tell development from production, and the answer is the fast one:
 * the guard is a development aid, and it used to be the other way round —
 * on in exactly the places where nothing could turn it off.
 */
const FREEZE_CHILDREN =
  typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'

/** Bitmask flags summarized across a `GreenNode` subtree in O(1). */
export const GREEN_FLAG_HAS_CROSSING = 1
/** Subtree may serialize differently from `source.slice(start, end)` in `BBCodeExporter`. */
export const GREEN_FLAG_NON_CANONICAL_EXPORT = 2
/** Subtree contains a `$` character (may expand a design token when `expandTokens` is active). */
export const GREEN_FLAG_HAS_DOLLAR = 4
/** A tracked osu! tag and a same-kind descendant both occur inside this subtree. */
export const GREEN_FLAG_HAS_SAME_NAME_NEST = 8
/** Subtree contains a newline character or line-break leaf (`spacing`/`empty_line`). */
export const GREEN_FLAG_HAS_NEWLINE = 16
/** Subtree contains a counted content block node that spans a newline (folding candidate). */
export const GREEN_FLAG_HAS_MULTILINE_BLOCK = 32
/** Subtree contains a heading symbol definition candidate. */
export const GREEN_FLAG_HAS_SYMBOL = 64
/** Subtree contains a `[url=#...]` fragment reference candidate. */
export const GREEN_FLAG_HAS_FRAGMENT_URL = 128
/** Subtree contains a `color` node. */
export const GREEN_FLAG_HAS_COLOR = 256
/** Subtree contains a parent with >= 3 direct `color` children (collapsible gradient candidate). */
export const GREEN_FLAG_HAS_COLOR_RUN = 512
/** Subtree contains an outline landmark (`heading`, `box`, `boxw`, `spoilerbox`, `quote`, `notice`, `imagemap`). */
export const GREEN_FLAG_HAS_LANDMARK = 1024
/** Subtree contains a node not guaranteed clean for built-in `SemanticAnalyzer` rules. */
export const GREEN_FLAG_LINT_UNCLEAN = 2048
/** Subtree contains an alignment wrapper (`center`, `left`, `right`). */
export const GREEN_FLAG_HAS_ALIGN = 4096
/** Subtree contains a `bold` node. */
export const GREEN_FLAG_HAS_BOLD = 8192
/** Subtree contains an `italic` node. */
export const GREEN_FLAG_HAS_ITALIC = 16384
/** Subtree contains an `underline` node. */
export const GREEN_FLAG_HAS_UNDERLINE = 32768
/** Subtree contains a `strikethrough` node. */
export const GREEN_FLAG_HAS_STRIKE = 65536
/** Subtree contains a `url` node. */
export const GREEN_FLAG_HAS_URL = 131072
/** Subtree contains a `notice` node. */
export const GREEN_FLAG_HAS_NOTICE = 262144
/** Subtree contains an `inline_code` node. */
export const GREEN_FLAG_HAS_INLINE_CODE = 524288
const GREEN_FLAG_HAS_CENTER = 1 << 20
const GREEN_FLAG_HAS_LEFT = 1 << 21
const GREEN_FLAG_HAS_RIGHT = 1 << 22
const GREEN_FLAG_HAS_HEADING = 1 << 23
const GREEN_FLAG_HAS_SPOILER = 1 << 24
const GREEN_FLAG_HAS_LIST = 1 << 25
const GREEN_FLAG_HAS_CODE = 1 << 26
const GREEN_FLAG_HAS_FONT_SIZE = 1 << 27
/** Export-related self bits preserved across structural edits. */
export const GREEN_EXPORT_FLAGS_MASK =
  GREEN_FLAG_NON_CANONICAL_EXPORT | GREEN_FLAG_HAS_DOLLAR

/** Presence bit for a family whose same-name nesting matters to osu! export or lint. */
export function sameNameTagFlag(kind: string): number {
  switch (kind) {
    case 'bold': return GREEN_FLAG_HAS_BOLD
    case 'italic': return GREEN_FLAG_HAS_ITALIC
    case 'underline': return GREEN_FLAG_HAS_UNDERLINE
    case 'strikethrough': return GREEN_FLAG_HAS_STRIKE
    case 'center': return GREEN_FLAG_HAS_CENTER
    case 'left': return GREEN_FLAG_HAS_LEFT
    case 'right': return GREEN_FLAG_HAS_RIGHT
    case 'heading': return GREEN_FLAG_HAS_HEADING
    case 'spoiler': return GREEN_FLAG_HAS_SPOILER
    case 'notice': return GREEN_FLAG_HAS_NOTICE
    case 'color': return GREEN_FLAG_HAS_COLOR
    case 'font_size': return GREEN_FLAG_HAS_FONT_SIZE
    case 'url': return GREEN_FLAG_HAS_URL
    case 'list': return GREEN_FLAG_HAS_LIST
    case 'code': return GREEN_FLAG_HAS_CODE
    case 'inline_code': return GREEN_FLAG_HAS_INLINE_CODE
    default: return 0
  }
}

function ownNestingFlags(kind: string, childFlags: number): number {
  const tag = sameNameTagFlag(kind)
  return (childFlags & tag) !== 0 ? tag | GREEN_FLAG_HAS_SAME_NAME_NEST : tag
}

/** Returns 1 if `kind` is an outline landmark (`heading`, `box`, `boxw`, `spoilerbox`, `quote`, `notice`, `imagemap`), else 0. */
export function isLandmarkKind(kind: string): number {
  switch (kind) {
    case 'box':
    case 'boxw':
    case 'spoilerbox':
    case 'quote':
    case 'notice':
    case 'heading':
    case 'imagemap':
      return 1
    default:
      return 0
  }
}

export function defaultSelfExportFlags(kind: string, text: string, ownWidth: number): number {
  if (kind === 'text') return text.indexOf('$') !== -1 ? GREEN_FLAG_HAS_DOLLAR : 0
  if (kind === 'spacing' || kind === 'empty_line') return ownWidth !== 1 ? GREEN_FLAG_NON_CANONICAL_EXPORT : 0
  if (kind === 'document' || kind === 'paragraph') return 0
  return text.indexOf('$') !== -1
    ? GREEN_FLAG_NON_CANONICAL_EXPORT | GREEN_FLAG_HAS_DOLLAR
    : GREEN_FLAG_NON_CANONICAL_EXPORT
}

function isAsciiString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return false
  }
  return true
}

function isCleanUrlBody(children: readonly GreenNode[]): boolean {
  let hasVisible = false
  const walk = (kids: readonly GreenNode[]): boolean => {
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]
      if (c.sumTree !== null) return false
      if (c.kind === 'text') {
        const t = c.text
        for (let j = 0; j < t.length; j++) {
          const ch = t.charCodeAt(j)
          if (ch > 0x7f) return false
          if (ch > 32) hasVisible = true
        }
      } else {
        if (c.text.length > 0 && !isAsciiString(c.text)) return false
        if (!c.isLeaf && !walk(c.children)) return false
      }
    }
    return true
  }
  return walk(children) && hasVisible
}

/**
 * Derive structural monoid self-flags for a `GreenNode` in O(1) (except short
 * `[url]` body ASCII checks). Shared by `GreenNode` construction and
 * `greenEdit.ts` structural splices.
 */
export function computeStructuralSelfFlags(
  kind: string,
  text: string,
  childCount: number,
  childFlags: number,
  directColors: number,
  childrenOrNull: readonly GreenNode[] | null,
  cleanUrlBody?: () => boolean,
): number {
  if (kind === 'spacing' || kind === 'empty_line') return GREEN_FLAG_HAS_NEWLINE
  if (kind === 'text') {
    let f = 0
    if (text.indexOf('\n') !== -1 || text.indexOf('\r') !== -1) f |= GREEN_FLAG_HAS_NEWLINE
    if (text.length >= 3 && text.charCodeAt(0) === 0x5b && text.charCodeAt(text.length - 1) === 0x5d) {
      f |= GREEN_FLAG_LINT_UNCLEAN
    }
    return f
  }

  let flags = ownNestingFlags(kind, childFlags)
  if (text.length > 0 && (text.indexOf('\n') !== -1 || text.indexOf('\r') !== -1)) {
    flags |= GREEN_FLAG_HAS_NEWLINE
  }
  if (directColors >= 3) flags |= GREEN_FLAG_HAS_COLOR_RUN

  switch (kind) {
    case 'document':
      flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'paragraph':
      if (childCount === 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'box':
      flags |= GREEN_FLAG_HAS_LANDMARK
      if (childCount === 0 || text.length <= 1 || text.charCodeAt(0) !== 61) {
        flags |= GREEN_FLAG_LINT_UNCLEAN
      }
      break
    case 'boxw':
    case 'spoilerbox':
    case 'quote':
    case 'imagemap':
      flags |= GREEN_FLAG_HAS_LANDMARK | GREEN_FLAG_LINT_UNCLEAN
      break
    case 'heading':
      flags |= GREEN_FLAG_HAS_SYMBOL | GREEN_FLAG_HAS_LANDMARK
      if (childCount === 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'map':
      flags |= GREEN_FLAG_HAS_SYMBOL | GREEN_FLAG_LINT_UNCLEAN
      break
    case 'color':
      flags |= GREEN_FLAG_HAS_COLOR
      if (childCount === 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'spoiler':
      if (childCount === 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'bold':
      flags |= GREEN_FLAG_HAS_BOLD
      if (childCount === 0 || (childFlags & GREEN_FLAG_HAS_BOLD) !== 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'italic':
      flags |= GREEN_FLAG_HAS_ITALIC
      if (childCount === 0 || (childFlags & GREEN_FLAG_HAS_ITALIC) !== 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'underline':
      flags |= GREEN_FLAG_HAS_UNDERLINE
      if (childCount === 0 || (childFlags & GREEN_FLAG_HAS_UNDERLINE) !== 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'strikethrough':
      flags |= GREEN_FLAG_HAS_STRIKE
      if (childCount === 0 || (childFlags & GREEN_FLAG_HAS_STRIKE) !== 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'notice':
      flags |= GREEN_FLAG_HAS_NOTICE | GREEN_FLAG_HAS_LANDMARK
      if (childCount === 0 || (childFlags & GREEN_FLAG_HAS_NOTICE) !== 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'inline_code':
      flags |= GREEN_FLAG_HAS_INLINE_CODE
      if (childCount === 0 || (childFlags & GREEN_FLAG_HAS_INLINE_CODE) !== 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'center':
    case 'left':
    case 'right':
      flags |= GREEN_FLAG_HAS_ALIGN
      if (childCount === 0 || (childFlags & GREEN_FLAG_HAS_ALIGN) !== 0) flags |= GREEN_FLAG_LINT_UNCLEAN
      break
    case 'url':
      flags |= GREEN_FLAG_HAS_URL
      if (text.indexOf('#') !== -1) flags |= GREEN_FLAG_HAS_FRAGMENT_URL
      if (
        childCount === 0 ||
        (childFlags & GREEN_FLAG_HAS_URL) !== 0 ||
        !(text.startsWith('=https://') || text.startsWith('=http://')) ||
        text.indexOf('[') !== -1 ||
        text.indexOf('](') !== -1 ||
        !isAsciiString(text) ||
        !(cleanUrlBody?.() ?? (childrenOrNull !== null && isCleanUrlBody(childrenOrNull)))
      ) {
        flags |= GREEN_FLAG_LINT_UNCLEAN
      }
      break
    default:
      flags |= GREEN_FLAG_LINT_UNCLEAN
      break
  }

  if (isCountedBlockKind(kind) === 1 && ((flags | childFlags) & GREEN_FLAG_HAS_NEWLINE) !== 0) {
    flags |= GREEN_FLAG_HAS_MULTILINE_BLOCK
  }
  return flags
}

const sumHashCache = new WeakMap<GreenSumNode, { readonly h: number; readonly pow: number }>()

/**
 * Associative polynomial rolling hash over `GreenSumNode` in Z / 2^32 Z.
 *
 * Produces the exact same 32-bit sequence hash as folding `children` left-to-right
 * with `seq = (Math.imul(seq, FNV_PRIME) + child._hash) >>> 0`, independent of
 * B-Tree leaf/branch splits or merges, while recomputing only O(log N) changed
 * path nodes after structural edits.
 */
function hashGreenSumTree(tree: GreenSumNode): { readonly h: number; readonly pow: number } {
  const cached = sumHashCache.get(tree)
  if (cached !== undefined) return cached
  let h = 0
  let pow = 1
  if ('items' in tree) {
    const items = tree.items
    for (let i = 0; i < items.length; i++) {
      h = (Math.imul(h, FNV_PRIME) + items[i]._hash) >>> 0
      pow = Math.imul(pow, FNV_PRIME) >>> 0
    }
  } else {
    const kids = tree.children
    for (let i = 0; i < kids.length; i++) {
      const sub = hashGreenSumTree(kids[i])
      h = (Math.imul(h, sub.pow) + sub.h) >>> 0
      pow = Math.imul(pow, sub.pow) >>> 0
    }
  }
  const entry = { h, pow }
  sumHashCache.set(tree, entry)
  return entry
}

// ─── Green Node ────────────────────────────────────────────────

export class GreenNode {
  /** Syntax kind — maps to TokenKind for leaves, NodeKind for internals */
  readonly kind: string
  /** Raw text of this node (empty for internal nodes) */
  readonly text: string
  /** Backing flat children array (null when backed by a persistent SumTree until lazily read). */
  private declare _childrenArr: readonly GreenNode[] | null
  /** Persistent B-Tree backing wide nodes (`count >= SUM_TREE_THRESHOLD`), or null for small nodes. */
  private declare _sumTree: GreenSumNode | null
  /** Total width of this node in characters, delimiters included */
  readonly width: number
  /** Whether this is a leaf (token) or internal node */
  readonly isLeaf: boolean
  /**
   * Total number of content block nodes in this subtree (self + descendants),
   * excluding `document`, `empty_line`, and `spacing`.
   *
   * Maintained as an O(1) monoid summary alongside `width` (and propagated
   * through `ChildSumTree` in O(log N) on edits), avoiding O(N) full-tree walks
   * to count blocks on multi-MB documents.
   *
   * `declare` avoids per-instance `Object.defineProperty` overhead under ES2022.
   */
  declare readonly blockCount: number
  /**
   * Total number of `GreenNode` instances in this subtree (self + descendants).
   * Maintained as an O(1) monoid summary alongside `width` and `blockCount`.
   */
  declare readonly nodeCount: number
  /**
   * Total number of outline landmark nodes in this subtree (self + descendants).
   * Maintained as an O(1) monoid summary so `OutlinePanel` can open lazily in O(1).
   */
  declare readonly landmarkCount: number
  /**
   * Bitwise OR summary of structural syntax flags across this subtree.
   */
  declare readonly syntaxFlags: number

  /**
   * Characters this node owns BEFORE its first child — its opening delimiter.
   * For `[b]hola[/b]` that is the 3 characters of `[b]`.
   *
   * `declare` is load-bearing here for the same reason as `_hashCache` below:
   * a plain field declaration would emit a `defineProperty` per construction.
   */
  declare readonly leadingWidth: number
  /** Characters this node owns AFTER its last child — its closing delimiter. */
  declare readonly trailingWidth: number

  /**
   * Memoized structural hash — computed on first access, never invalidated.
   *
   * `declare` is load-bearing: with `target: ES2022`, TypeScript defaults
   * `useDefineForClassFields` to true, so a plain field declaration emits a
   * per-construction `defineProperty`. Measured on a 19.6 KB document that
   * cost 23% of the parse phase (0.583 ms → 0.718 ms) for a slot most nodes
   * never read. `declare` emits nothing; the constructor assigns it directly,
   * which keeps the object shape monomorphic without the field-init overhead.
   */
  private declare _hashCache: number
  /**
   * Lazy chunked prefix-sum index for medium-wide flat nodes (`128 <= len < SUM_TREE_THRESHOLD`).
   * Nodes with `>= SUM_TREE_THRESHOLD` children use `_sumTree` directly.
   */
  private declare _chunkOffsets: Float64Array | null

  /**
   * @param ownWidth  Width of a childless node's own content: the length of a
   *                  `text` token, or the 1-2 characters of a newline. Ignored
   *                  when there are children, whose widths sum to the same
   *                  thing. An empty element like `[b][/b]` passes 0 and gets
   *                  its width from its two delimiters.
   * @param adoptExact  Internal fast path for structural splices (`greenEdit.ts`):
   *                    takes ownership of a freshly-built exact-sized `children`
   *                    array and trusts `ownWidth` as the precomputed sum of
   *                    child widths, avoiding a redundant O(N) copy and sum.
   * @param chunkOffsets Optional pre-shifted chunk prefix-sum index carried over
   *                     from a previous version of this node.
   * @param sumTree Optional pre-built persistent `GreenSumNode` (O(1) adoption).
   */
  constructor(
    kind: string,
    text: string,
    children: GreenNode[] = [],
    leadingWidth: number = 0,
    trailingWidth: number = 0,
    ownWidth: number = 0,
    adoptExact: boolean = false,
    chunkOffsets: Float64Array | null = null,
    sumTree: GreenSumNode | null = null,
    innerBlockCount: number = -1,
    selfSyntaxFlags: number = -1,
    takeOwnership: boolean = false,
  ) {
    this.kind = kind
    this.text = text
    this.leadingWidth = leadingWidth
    this.trailingWidth = trailingWidth

    // Monomorphic fast-path for plain `text` leaves (~60% of all parsed nodes):
    // skips SumTree checks, child loops, block/landmark lookups, and switch dispatch.
    if (children === NO_CHILDREN && sumTree === null && leadingWidth === 0 && trailingWidth === 0 && kind === 'text') {
      this._sumTree = null
      this._childrenArr = NO_CHILDREN
      this.isLeaf = true
      this.width = ownWidth
      this.blockCount = 0
      this.nodeCount = 1
      this.landmarkCount = 0
      let flags = 0
      if (text.indexOf('$') !== -1) flags |= GREEN_FLAG_HAS_DOLLAR
      if (text.indexOf('\n') !== -1 || text.indexOf('\r') !== -1) flags |= GREEN_FLAG_HAS_NEWLINE
      if (text.length >= 3 && text.charCodeAt(0) === 91 && text.charCodeAt(text.length - 1) === 93) {
        flags |= GREEN_FLAG_LINT_UNCLEAN
      }
      this.syntaxFlags = flags
      this._hashCache = -1
      this._chunkOffsets = null
      return
    }

    const selfBlocks = isCountedBlockKind(kind)
    const selfLandmarks = isLandmarkKind(kind)

    if (sumTree !== null) {
      this._sumTree = sumTree
      this._childrenArr = null
      this.isLeaf = sumTree.count === 0
      this.width = leadingWidth + sumTree.width + trailingWidth
      this.blockCount = selfBlocks + sumTree.blockCount
      this.nodeCount = 1 + sumTree.nodeCount
      this.landmarkCount = selfLandmarks + sumTree.landmarkCount
      if (selfSyntaxFlags >= 0) {
        this.syntaxFlags = selfSyntaxFlags | ownNestingFlags(kind, sumTree.syntaxFlags) | sumTree.syntaxFlags
      } else {
        let selfFlags =
          defaultSelfExportFlags(kind, text, sumTree.width) |
          computeStructuralSelfFlags(kind, text, sumTree.count, sumTree.syntaxFlags, sumTree.directColors, null)
        if (trailingWidth > 0 && sumTree.count > 0) {
          const last = greenSumAt(sumTree, sumTree.count - 1)
          if (last !== undefined && last.leadingWidth > 0 && last.trailingWidth === 0) {
            selfFlags |= GREEN_FLAG_HAS_CROSSING
          }
        }
        this.syntaxFlags = selfFlags | sumTree.syntaxFlags
      }
      this._hashCache = -1
      this._chunkOffsets = null
      return
    }

    const count = children.length
    if (count >= SUM_TREE_THRESHOLD) {
      const tree = buildGreenSumTree(children)
      this._sumTree = tree
      this._childrenArr = null
      this.isLeaf = false
      this.width = leadingWidth + tree.width + trailingWidth
      this.blockCount = selfBlocks + tree.blockCount
      this.nodeCount = 1 + tree.nodeCount
      this.landmarkCount = selfLandmarks + tree.landmarkCount
      let selfFlags =
        (selfSyntaxFlags >= 0
          ? (selfSyntaxFlags & GREEN_EXPORT_FLAGS_MASK)
          : defaultSelfExportFlags(kind, text, tree.width)) |
        computeStructuralSelfFlags(kind, text, tree.count, tree.syntaxFlags, tree.directColors, null)
      if (trailingWidth > 0) {
        const last = children[count - 1]
        if (last.leadingWidth > 0 && last.trailingWidth === 0) {
          selfFlags |= GREEN_FLAG_HAS_CROSSING
        }
      }
      this.syntaxFlags = selfFlags | tree.syntaxFlags
      this._hashCache = -1
      this._chunkOffsets = null
      return
    }

    this._sumTree = null
    this._childrenArr =
      count === 0
        ? NO_CHILDREN
        : adoptExact || takeOwnership
          ? (FREEZE_CHILDREN ? Object.freeze(children) : children)
          : FREEZE_CHILDREN
            ? Object.freeze([...children])
            : [...children]
    this.isLeaf = count === 0

    let inner = ownWidth
    let blocks = innerBlockCount >= 0 ? innerBlockCount : 0
    let nodes = 1
    let landmarks = selfLandmarks
    let directColors = 0
    let childFlags = 0
    if (count > 0 && !adoptExact) {
      inner = 0
      blocks = 0
      for (let i = 0; i < count; i++) {
        const child = children[i]
        inner += child.width
        blocks += child.blockCount
        nodes += child.nodeCount
        landmarks += child.landmarkCount
        if (child.kind === 'color' && directColors < 3) directColors++
        childFlags |= child.syntaxFlags
      }
    } else if (count > 0) {
      if (innerBlockCount < 0) {
        for (let i = 0; i < count; i++) {
          const child = children[i]
          blocks += child.blockCount
          nodes += child.nodeCount
          landmarks += child.landmarkCount
          if (child.kind === 'color' && directColors < 3) directColors++
          childFlags |= child.syntaxFlags
        }
      } else {
        for (let i = 0; i < count; i++) {
          const child = children[i]
          nodes += child.nodeCount
          landmarks += child.landmarkCount
          if (child.kind === 'color' && directColors < 3) directColors++
          childFlags |= child.syntaxFlags
        }
      }
    }
    let selfFlags =
      (selfSyntaxFlags >= 0
        ? (selfSyntaxFlags & GREEN_EXPORT_FLAGS_MASK)
        : defaultSelfExportFlags(kind, text, inner)) |
      computeStructuralSelfFlags(kind, text, count, childFlags, directColors, children)
    if (trailingWidth > 0 && count > 0) {
      const last = children[count - 1]
      if (last.leadingWidth > 0 && last.trailingWidth === 0) {
        selfFlags |= GREEN_FLAG_HAS_CROSSING
      }
    }
    this.width = leadingWidth + inner + trailingWidth
    this.blockCount = selfBlocks + blocks
    this.nodeCount = nodes
    this.landmarkCount = landmarks
    this.syntaxFlags = selfFlags | childFlags

    // -1 is the "not yet computed" sentinel: `_hash` is always `>>> 0`, so it
    // can never legitimately be negative.
    this._hashCache = -1
    this._chunkOffsets = chunkOffsets
  }

  /** Construct a wide `GreenNode` directly from an existing persistent `GreenSumNode` in O(1). */
  static fromSumTree(
    kind: string,
    text: string,
    sumTree: GreenSumNode,
    leadingWidth: number = 0,
    trailingWidth: number = 0,
    selfSyntaxFlags: number = -1,
  ): GreenNode {
    return new GreenNode(kind, text, NO_CHILDREN as GreenNode[], leadingWidth, trailingWidth, 0, false, null, sumTree, -1, selfSyntaxFlags)
  }

  /** Persistent SumTree backing this node when wide, or null. */
  get sumTree(): GreenSumNode | null {
    return this._sumTree
  }

  /** Child nodes (lazily flattened if backed by a persistent SumTree). */
  get children(): readonly GreenNode[] {
    let arr = this._childrenArr
    if (arr === null) {
      const flat = flattenGreenSumTree(this._sumTree!)
      arr = FREEZE_CHILDREN ? Object.freeze(flat) : flat
      this._childrenArr = arr
    }
    return arr
  }

  // ─── Structural Identity ─────────────────────────────────

  /**
   * Structural hash of this subtree: `(kind, text, widths, children hashes)`.
   *
   * Two subtrees that render identically at different offsets ARE structurally
   * identical — that is the entire premise of structural sharing, and now that
   * green nodes carry no position it is simply true rather than something the
   * hash had to be careful to arrange.
   *
   * The widths ARE folded in: they are structure, not position. A `text` leaf
   * of width 4 and one of width 5 are different nodes.
   *
   * Computed lazily: parsing paths that never intern pay nothing. Safe to
   * memoize because a GreenNode is immutable once constructed.
   */
  get _hash(): number {
    let h = this._hashCache
    if (h === -1) {
      h = hashString(FNV_OFFSET, this.kind)
      h = hashString(h, this.text)
      h = hashUint32(h, this.width)
      h = hashUint32(h, this.leadingWidth)
      h = hashUint32(h, this.trailingWidth)
      if (this._sumTree !== null) {
        h = hashUint32(h, this._sumTree.count)
        h = hashUint32(h, hashGreenSumTree(this._sumTree).h)
      } else {
        const kids = this._childrenArr!
        h = hashUint32(h, kids.length)
        let seq = 0
        for (let i = 0; i < kids.length; i++) {
          seq = (Math.imul(seq, FNV_PRIME) + kids[i]._hash) >>> 0
        }
        h = hashUint32(h, seq)
      }
      this._hashCache = h
    }
    return h
  }

  // ─── Query Methods ───────────────────────────────────────

  /** Get child at index in O(1) (flat) or O(log N) (SumTree). */
  childAt(index: number): GreenNode | undefined {
    if (this._sumTree !== null) return greenSumAt(this._sumTree, index)
    return this._childrenArr![index]
  }

  /** Slice children `[start, end)` in O(log N + K) without flattening a SumTree. */
  sliceChildren(start: number, end: number): GreenNode[] {
    if (this._sumTree !== null) return greenSumSlice(this._sumTree, start, end)
    return (this._childrenArr as GreenNode[]).slice(start, end)
  }

  /** Find first child matching predicate */
  findChild(predicate: (n: GreenNode) => boolean): GreenNode | undefined {
    return (this.children as GreenNode[]).find(predicate)
  }

  /** Count of direct children in O(1) without flattening a SumTree. */
  get childCount(): number {
    return this._sumTree !== null ? this._sumTree.count : this._childrenArr!.length
  }

  /** Check if this node has a specific kind */
  isKind(kind: string): boolean {
    return this.kind === kind
  }

  /**
   * Offset of this node's first child, relative to this node's own start.
   * Equal to `leadingWidth`; named for the places that read it as a position.
   */
  get innerOffset(): number {
    return this.leadingWidth
  }

  /** Width of the span between this node's delimiters. */
  get innerWidth(): number {
    return this.width - this.leadingWidth - this.trailingWidth
  }

  /**
   * Return the lazy chunk prefix-sum table (1 entry per 64 children) for wide
   * nodes (`children.length >= 128`), building it once on first demand.
   */
  private ensureChunkOffsets(): Float64Array {
    let table = this._chunkOffsets
    if (table !== null) return table
    const kids = this.children as readonly GreenNode[]
    const chunks = ((kids.length + 63) >> 6) + 1
    table = new Float64Array(chunks)
    let acc = 0
    for (let i = 0; i < kids.length; i++) {
      if ((i & 63) === 0) table[i >> 6] = acc
      acc += kids[i].width
    }
    table[chunks - 1] = acc
    this._chunkOffsets = table
    return table
  }

  /**
   * Copy and shift this node's existing chunk table after an in-place child
   * replacement at `index` with width delta `delta`, if the table was already
   * built. Returns `null` when no table existed (stays lazy).
   */
  shiftChunkOffsets(index: number, delta: number): Float64Array | null {
    const prev = this._chunkOffsets
    if (prev === null) return null
    const next = new Float64Array(prev)
    if (delta !== 0) {
      const firstShifted = (index >> 6) + 1
      for (let c = firstShifted; c < next.length; c++) {
        next[c] += delta
      }
    }
    return next
  }

  /**
   * Start offset of `children[index]` relative to `leadingWidth`.
   * O(log N) for SumTree-backed nodes, O(1) (<=63 steps) for chunked flat nodes.
   */
  childStartOffset(index: number): number {
    if (this._sumTree !== null) return greenSumOffsetOfIndex(this._sumTree, index)
    const kids = this._childrenArr!
    const clamped = index < 0 ? 0 : index > kids.length ? kids.length : index
    if (kids.length >= 128) {
      const table = this.ensureChunkOffsets()
      const chunk = clamped >> 6
      let offset = table[chunk]
      for (let i = chunk << 6; i < clamped; i++) offset += kids[i].width
      return offset
    }
    let offset = 0
    for (let i = 0; i < clamped; i++) offset += kids[i].width
    return offset
  }

  /**
   * Locate the first child index `i` whose end offset (`relStart + width`) is
   * `>= relOffset` (relative to `leadingWidth`), returning `{ index, offset }`.
   * Uses O(log N) SumTree descent or chunked binary search for wide nodes.
   */
  findChildAtRelOffset(relOffset: number): { index: number; offset: number } {
    if (this._sumTree !== null) return greenSumFindAtOffset(this._sumTree, relOffset)
    const kids = this._childrenArr!
    const len = kids.length
    if (len === 0) return { index: 0, offset: 0 }
    let i = 0
    let offset = 0
    if (len >= 128) {
      const table = this.ensureChunkOffsets()
      // Binary search for the last chunk `c` with `table[c] < relOffset`.
      let lo = 0
      let hi = table.length - 2 // last valid chunk index
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (table[mid] < relOffset) lo = mid
        else hi = mid - 1
      }
      i = lo << 6
      offset = table[lo]
    }
    while (i < len && offset + kids[i].width < relOffset) {
      offset += kids[i].width
      i++
    }
    return { index: i, offset }
  }

  /** Walk all descendants in pre-order */
  walk(visitor: (node: GreenNode, depth: number) => void | 'skip', depth: number = 0): void {
    const result = visitor(this, depth)
    if (result !== 'skip') {
      for (const child of this.children as GreenNode[]) {
        child.walk(visitor, depth + 1)
      }
    }
  }

  /**
   * Walk all descendants in pre-order, with each node's absolute offset.
   *
   * The replacement for the walks that used to read `node.range`. Offsets are
   * accumulated on the way down, which is the only place they exist.
   */
  walkWithOffset(
    visitor: (node: GreenNode, start: number, depth: number) => void | 'skip',
    start: number = 0,
    depth: number = 0,
  ): void {
    if (visitor(this, start, depth) === 'skip') return
    let offset = start + this.leadingWidth
    for (const child of this.children as GreenNode[]) {
      child.walkWithOffset(visitor, offset, depth + 1)
      offset += child.width
    }
  }

  /** Convert to a debug string */
  toString(depth: number = 0, start: number = 0): string {
    const indent = '  '.repeat(depth)
    const rangeStr = `[${start}..${start + this.width}]`
    const textPreview = this.text.length > 20
      ? this.text.slice(0, 20) + '...'
      : this.text

    let result = `${indent}${this.kind} ${rangeStr} "${textPreview}"`
    if (this.children.length > 0) {
      let offset = start + this.leadingWidth
      const parts: string[] = []
      for (const child of this.children as GreenNode[]) {
        parts.push(child.toString(depth + 1, offset))
        offset += child.width
      }
      result += '\n' + parts.join('\n')
    }
    return result
  }

  /** Get the source text for this node, given where it starts. */
  getSourceText(source: string, start: number): string {
    return source.slice(start, start + this.width)
  }
}

// ─── Green Tree Factory ────────────────────────────────────────

/**
 * Build an internal node. Its width comes from its children plus its own
 * delimiters — there is no way to declare a width that disagrees with them.
 */
export function greenNode(
  kind: string,
  text: string,
  children: GreenNode[] = [],
  leadingWidth: number = 0,
  trailingWidth: number = 0,
  ownWidth: number = 0,
  selfSyntaxFlags: number = -1,
): GreenNode {
  return new GreenNode(kind, text, children, leadingWidth, trailingWidth, ownWidth, false, null, null, -1, selfSyntaxFlags)
}

/**
 * Internal parser fast-path: identical to `greenNode`, but takes ownership of
 * a freshly allocated `children` array that will never be mutated again,
 * avoiding a redundant `[...children]` clone per parsed element.
 */
export function greenNodeOwned(
  kind: string,
  text: string,
  children: GreenNode[],
  leadingWidth: number = 0,
  trailingWidth: number = 0,
  ownWidth: number = 0,
  selfSyntaxFlags: number = -1,
): GreenNode {
  return new GreenNode(kind, text, children, leadingWidth, trailingWidth, ownWidth, false, null, null, -1, selfSyntaxFlags, true)
}

/**
 * Absolute offsets of `node`'s children, given where `node` itself starts.
 *
 * Returns `children.length + 1` entries: entry `i` is where child `i` begins
 * and entry `i + 1` is where it ends, so a run of children `[a, b)` spans
 * `offsets[a] .. offsets[b]`.
 *
 * For code that walks the green tree and needs source positions — analyzers
 * reporting diagnostics, transforms recording what they collapsed. Green nodes
 * have no positions of their own, so a walk that needs them accumulates them,
 * and this is the one-liner for doing that at a single level.
 */
export function childOffsets(node: GreenNode, start: number): number[] {
  const children = node.children as readonly GreenNode[]
  const offsets = new Array<number>(children.length + 1)
  let offset = start + node.leadingWidth
  for (let i = 0; i < children.length; i++) {
    offsets[i] = offset
    offset += children[i].width
  }
  offsets[children.length] = offset
  return offsets
}

/**
 * Shared immutable singletons for the four universal newline leaves (`\n` and `\r\n`
 * spacing/empty_line). GreenNodes carry no position or identity, so reusing these
 * eliminates ~400k+ object allocations on a 12M-char document.
 */
const SINGLETON_SPACING_1 = new GreenNode('spacing', '', NO_CHILDREN as GreenNode[], 0, 0, 1)
const SINGLETON_SPACING_2 = new GreenNode('spacing', '', NO_CHILDREN as GreenNode[], 0, 0, 2)
const SINGLETON_EMPTY_1 = new GreenNode('empty_line', '', NO_CHILDREN as GreenNode[], 0, 0, 1)
const SINGLETON_EMPTY_2 = new GreenNode('empty_line', '', NO_CHILDREN as GreenNode[], 0, 0, 2)

/**
 * Build a token. `width` defaults to the text's own length, which is right for
 * every leaf whose text IS its source (`text` nodes). Leaves whose `text` holds
 * something else — `spacing` and `empty_line` carry `''` but occupy 1-2
 * characters, element nodes carry their attributes — must pass it.
 */
export function greenLeaf(kind: string, text: string, width: number = text.length): GreenNode {
  if (text.length === 0) {
    if (kind === 'spacing') {
      if (width === 1) return SINGLETON_SPACING_1
      if (width === 2) return SINGLETON_SPACING_2
    } else if (kind === 'empty_line') {
      if (width === 1) return SINGLETON_EMPTY_1
      if (width === 2) return SINGLETON_EMPTY_2
    }
  }
  return new GreenNode(kind, text, NO_CHILDREN as GreenNode[], 0, 0, width)
}
