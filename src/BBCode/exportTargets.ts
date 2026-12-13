/**
 * Export target for BBCode.
 * - 'osu': Expands Miliastry/Lyne-native tags into osu!-compatible BBCode.
 * - 'miliastry': Preserves Miliastry-native tags as-is for round-trip editing.
 * - 'lyne': Preserves Lyne-native tags as-is for round-trip editing.
 */
export type ExportTarget = 'osu' | 'miliastry' | 'lyne'

class FrozenSet<T> extends Set<T> {
  private sealed = false
  constructor(values: Iterable<T>) {
    super(values)
    this.sealed = true
  }
  override add(value: T): this {
    if (this.sealed) throw new TypeError('This tag set is read-only')
    return super.add(value)
  }
  override delete(_value: T): boolean {
    throw new TypeError('This tag set is read-only')
  }
  override clear(): void {
    throw new TypeError('This tag set is read-only')
  }
}

export const MILIASTRY_ONLY_TAGS: ReadonlySet<string> = new FrozenSet([
  'font', 'zalgo', 'aesthetic', 'sparkle', 'bubble', 'flower', 'svg', 'group',
  'profilecard', 'beatmap', 'progress', 'divider', 'score', 'composition', 'pane',
])

export const LYNE_ONLY_TAGS: ReadonlySet<string> = new FrozenSet([
  'boxw', 'wnotice', 'tables', 'table_row', 'table_col', 'table_th', 'gallery', 'columns',
  'separator', 'scroll', 'sup', 'sub', 'abbr', 'mark', 'kbd', 'tooltip', 'flip',
  'raw', 'plain', 'guild', 'map', 'align', 'effect', 'anim', 'container', 'style_tag',
  'neon', 'shimmer', 'glitch', 'typewriter', 'wave', 'fire', 'ice', 'ghost', 'glow',
  'outline', 'emboss', 'engrave', 'pulse', 'bounce', 'shake', 'levitate', 'fade-in', 'fade-out',
  'card', 'glass', 'neon-box', 'square', 'row', 'col', 'th',
])

