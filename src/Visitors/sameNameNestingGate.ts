/**
 * The cheap gate in front of the osu! flatten re-parse.
 *
 * `BBCodeExporter` runs `FlattenOsuNestingRule` over every osu! export, but the
 * rule needs a full re-parse of the exported text and most pages have nothing
 * for it to do. This gate answers "can this export contain a flattenable tag
 * nested inside one of the same name?" so those pages skip the re-parse.
 *
 * It is a hand-written scanner over exactly the grammar of
 *
 *   /\[(\/?)(b|i|u|s|strike|spoiler|heading|centre|left|right|color|size)(?:=[^\]]*)?\]/g
 *
 * with the same global-scan semantics (a match resumes after its `]`, so a `[`
 * inside a `=value` is never a tag; a failed attempt resumes at the next `[`).
 * The regex version allocated a match array and capture strings per tag and was
 * a third of the whole osu! export on the 547 KB fixture (~13 ms of ~25 ms);
 * `sameNameNestingGate.test.ts` keeps it as the oracle.
 *
 * A false positive only costs the re-parse. A false negative is impossible:
 * every nested pair the rule could act on shows up here as a second opener
 * while the first is still open.
 */

const CLOSE_BRACKET = 93 // ]
const SLASH = 47 // /
const EQUALS = 61 // =
// The spelling determines the cursor advance. The mask lets aliases share
// state, so [strike] followed by [s] still counts as nesting.
const TAG_LENGTHS = [1, 1, 1, 1, 7, 7, 6, 4, 5, 5, 4, 6]
const TAG_MASKS = TAG_LENGTHS.map((_, i) => 1 << (i === 11 ? 3 : i))

function flattenableTag(source: string, start: number): number {
  switch (source.charCodeAt(start)) {
    case 98: return 0 // b
    case 105: return 1 // i
    case 117: return 2 // u
    case 115: // s, spoiler, size, strike
      if (source.startsWith('size', start)) return 10
      if (source.startsWith('spoiler', start)) return 4
      return source.startsWith('strike', start) ? 11 : 3
    case 104: return source.startsWith('heading', start) ? 5 : -1
    case 99: // colour and alignment are both common
      if (source.startsWith('color', start)) return 9
      return source.startsWith('centre', start) ? 6 : -1
    case 108: return source.startsWith('left', start) ? 7 : -1
    case 114: return source.startsWith('right', start) ? 8 : -1
    default: return -1
  }
}

export function mayHaveSameNameNesting(source: string): boolean {
  let open = 0
  let at = source.indexOf('[')

  while (at !== -1) {
    let cursor = at + 1
    const closing = source.charCodeAt(cursor) === SLASH
    if (closing) cursor++

    const tag = flattenableTag(source, cursor)
    let end = -1
    if (tag !== -1) {
      cursor += TAG_LENGTHS[tag]
      // Checking the delimiter rejects longer names with a matching prefix.
      const next = source.charCodeAt(cursor)
      if (next === CLOSE_BRACKET) end = cursor
      else if (next === EQUALS) {
        end = source.indexOf(']', cursor + 1)
        // Every tag needs a closing bracket. No later opener can match either.
        if (end === -1) return false
      }
    }

    if (end === -1) {
      at = source.indexOf('[', at + 1)
      continue
    }

    const mask = TAG_MASKS[tag]
    if (closing) {
      open &= ~mask
    } else {
      if ((open & mask) !== 0) return true
      open |= mask
    }
    at = source.indexOf('[', end + 1)
  }

  return false
}
