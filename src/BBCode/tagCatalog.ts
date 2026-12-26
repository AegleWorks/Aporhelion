/**
 * Quasar vNext — Pure Static Built-in Tag Metadata Catalog.
 *
 * Replaces legacy `Model/TagRegistry.ts` without `RenderNode`, `VNextVisualNode`,
 * or handler closures: purely declarative metadata for completions, toolbars,
 * and property panels.
 */

import type { NodeKind } from '../Types/core'

export interface PropertyDefinition {
  name: string
  label: string
  type: 'text' | 'color' | 'number' | 'select' | 'boolean' | 'slider'
  defaultValue?: string | number | boolean
  options?: { label: string; value: string }[]
  min?: number
  max?: number
  step?: number
  placeholder?: string
  description?: string
}

export interface TagDefinition {
  name: string
  kind: NodeKind
  label: string
  category?: 'formatting' | 'layout' | 'media' | 'special' | 'text'
  icon?: string
  isInline: boolean
  isSelfClosing: boolean
  canHaveChildren: boolean
  isDeprecated?: boolean
  deprecatedReplacement?: string
  toolbar?: {
    group: string
    label: string
    icon?: string
    shortcut?: string
  }
  properties?: PropertyDefinition[]
}

const BUILTIN_TAG_LIST: readonly TagDefinition[] = [
  // ── Formatting ──
  { name: 'b', kind: 'bold', label: 'Bold', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'formatting', label: 'Bold', icon: 'Bold', shortcut: 'Ctrl+B' } },
  { name: 'i', kind: 'italic', label: 'Italic', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'formatting', label: 'Italic', icon: 'Italic', shortcut: 'Ctrl+I' } },
  { name: 'u', kind: 'underline', label: 'Underline', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'formatting', label: 'Underline', icon: 'Underline', shortcut: 'Ctrl+U' } },
  { name: 's', kind: 'strikethrough', label: 'Strikethrough', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'strike', kind: 'strikethrough', label: 'Strikethrough (deprecated)', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true, isDeprecated: true, deprecatedReplacement: 's' },
  { name: 'color', kind: 'color', label: 'Color', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'formatting', label: 'Color', icon: 'Palette' }, properties: [{ name: 'color', label: 'Color', type: 'color', defaultValue: '#FF66AB' }] },
  { name: 'size', kind: 'font_size', label: 'Font Size', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true, properties: [{ name: 'size', label: 'Size (%)', type: 'slider', defaultValue: 100, min: 50, max: 200, step: 5 }] },
  { name: 'c', kind: 'inline_code', label: 'Inline Code', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'font', kind: 'font', label: 'Font', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'spoiler', kind: 'spoiler', label: 'Spoiler', category: 'formatting', isInline: true, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'formatting', label: 'Spoiler', icon: 'EyeOff' } },
  { name: 'zalgo', kind: 'zalgo', label: 'Zalgo', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'aesthetic', kind: 'aesthetic', label: 'Aesthetic', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'sparkle', kind: 'sparkle', label: 'Sparkle', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'bubble', kind: 'bubble', label: 'Bubble', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'flower', kind: 'flower', label: 'Flower', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },

  // ── Text Effects ──
  { name: 'gradient', kind: 'gradient', label: 'Gradient', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'sinewave', kind: 'sinewave', label: 'Sine Wave', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'grow', kind: 'grow', label: 'Grow', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'paint', kind: 'paint', label: 'Paint', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'rainbow', kind: 'rainbow', label: 'Rainbow', category: 'text', isInline: true, isSelfClosing: false, canHaveChildren: true },

  // ── Layout ──
  { name: 'centre', kind: 'center', label: 'Centre', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'layout', label: 'Centre', icon: 'AlignCenter' } },
  { name: 'center', kind: 'center', label: 'Center', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true, isDeprecated: true, deprecatedReplacement: 'centre' },
  { name: 'right', kind: 'right', label: 'Right', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'left', kind: 'left', label: 'Left', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'heading', kind: 'heading', label: 'Heading', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'notice', kind: 'notice', label: 'Notice', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'wnotice', kind: 'wnotice', label: 'Warning Notice', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'square', kind: 'container', label: 'Square Badge', category: 'layout', isInline: true, isSelfClosing: false, canHaveChildren: true },
  { name: 'circle', kind: 'container', label: 'Square Badge', category: 'layout', isInline: true, isSelfClosing: false, canHaveChildren: true, isDeprecated: true, deprecatedReplacement: 'square' },
  { name: 'spacing', kind: 'spacing', label: 'Spacing', category: 'layout', isInline: false, isSelfClosing: true, canHaveChildren: false },
  { name: 'empty_line', kind: 'empty_line', label: 'Empty Line', category: 'layout', isInline: false, isSelfClosing: true, canHaveChildren: false },

  // ── Media ──
  { name: 'img', kind: 'image', label: 'Image', category: 'media', isInline: false, isSelfClosing: false, canHaveChildren: false },
  { name: 'youtube', kind: 'video', label: 'YouTube', category: 'media', isInline: false, isSelfClosing: false, canHaveChildren: false },
  { name: 'audio', kind: 'audio', label: 'Audio', category: 'media', isInline: false, isSelfClosing: false, canHaveChildren: false },
  { name: 'imagemap', kind: 'imagemap', label: 'Image Map', category: 'media', isInline: false, isSelfClosing: false, canHaveChildren: true },

  // ── Special ──
  { name: 'quote', kind: 'quote', label: 'Quote', category: 'special', isInline: false, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'special', label: 'Quote', icon: 'Quote' } },
  { name: 'code', kind: 'code', label: 'Code Block', category: 'special', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'svg', kind: 'svg', label: 'SVG Canvas', category: 'special', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'spoilerbox', kind: 'spoilerbox', label: 'Spoiler Box', category: 'special', isInline: false, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'special', label: 'Spoiler Box', icon: 'ChevronDown' } },
  { name: 'box', kind: 'box', label: 'Box', category: 'special', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'boxw', kind: 'boxw', label: 'Box (líneas)', category: 'special', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'list', kind: 'list', label: 'List', category: 'special', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: '*', kind: 'list_item', label: 'List Item', category: 'special', isInline: false, isSelfClosing: true, canHaveChildren: false },
  { name: 'url', kind: 'url', label: 'URL', category: 'special', isInline: true, isSelfClosing: false, canHaveChildren: false },
  { name: 'email', kind: 'email', label: 'Email', category: 'special', isInline: true, isSelfClosing: false, canHaveChildren: false },
  { name: 'profile', kind: 'profile', label: 'Profile', category: 'special', isInline: true, isSelfClosing: false, canHaveChildren: false },
  { name: 'group', kind: 'group', label: 'Group', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },

  // ── Raster cards & composition ──
  { name: 'profilecard', kind: 'profilecard', label: 'Profile Card', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'special', label: 'Profile Card', icon: 'User' }, properties: [{ name: 'user', label: 'Username', type: 'text', defaultValue: '' }, { name: 'rank', label: 'Rank', type: 'text', defaultValue: '' }, { name: 'pp', label: 'pp', type: 'text', defaultValue: '' }, { name: 'country', label: 'Country', type: 'text', defaultValue: '' }] },
  { name: 'composition', kind: 'composition', label: 'Composition', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'pane', kind: 'pane', label: 'Pane', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true },
  { name: 'beatmap', kind: 'beatmap', label: 'Beatmap Card', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: true, toolbar: { group: 'special', label: 'Beatmap Card', icon: 'Music' }, properties: [{ name: 'artist', label: 'Artist', type: 'text', defaultValue: '' }, { name: 'title', label: 'Title', type: 'text', defaultValue: '' }, { name: 'diff', label: 'Difficulty', type: 'text', defaultValue: '' }, { name: 'sr', label: 'Star rating', type: 'text', defaultValue: '' }, { name: 'mapper', label: 'Mapper', type: 'text', defaultValue: '' }, { name: 'status', label: 'Status', type: 'select', defaultValue: 'ranked', options: [{ label: 'Ranked', value: 'ranked' }, { label: 'Loved', value: 'loved' }, { label: 'Pending', value: 'pending' }, { label: 'Graveyard', value: 'graveyard' }] }] },
  { name: 'progress', kind: 'progress', label: 'Level Progress', category: 'layout', isInline: false, isSelfClosing: false, canHaveChildren: false, toolbar: { group: 'special', label: 'Level', icon: 'Gauge' }, properties: [{ name: 'value', label: 'Value (%)', type: 'slider', defaultValue: 50, min: 0, max: 100, step: 1 }, { name: 'label', label: 'Label', type: 'text', defaultValue: '' }, { name: 'level', label: 'Level', type: 'text', defaultValue: '' }] },
  { name: 'divider', kind: 'divider', label: 'Section Header', category: 'layout', isInline: false, isSelfClosing: true, canHaveChildren: false, toolbar: { group: 'layout', label: 'Section', icon: 'Minus' }, properties: [{ name: 'label', label: 'Title (empty = plain line)', type: 'text', defaultValue: '' }] },
  { name: 'score', kind: 'score', label: 'Top Play', category: 'layout', isInline: false, isSelfClosing: true, canHaveChildren: false, toolbar: { group: 'special', label: 'Top Play', icon: 'Trophy' }, properties: [{ name: 'grade', label: 'Grade', type: 'select', defaultValue: 'S', options: [{ label: 'X', value: 'X' }, { label: 'SS', value: 'SS' }, { label: 'S', value: 'S' }, { label: 'A', value: 'A' }, { label: 'B', value: 'B' }, { label: 'C', value: 'C' }, { label: 'D', value: 'D' }] }, { name: 'artist', label: 'Artist', type: 'text', defaultValue: '' }, { name: 'title', label: 'Title', type: 'text', defaultValue: '' }, { name: 'diff', label: 'Difficulty', type: 'text', defaultValue: '' }, { name: 'mapper', label: 'Mapper', type: 'text', defaultValue: '' }, { name: 'mods', label: 'Mods', type: 'text', defaultValue: '' }, { name: 'acc', label: 'Accuracy', type: 'text', defaultValue: '' }, { name: 'combo', label: 'Combo (1234x/1500x)', type: 'text', defaultValue: '' }, { name: 'pp', label: 'pp', type: 'text', defaultValue: '' }] },
]

const BY_NAME = new Map<string, TagDefinition>(BUILTIN_TAG_LIST.map((t) => [t.name, t]))
const BY_KIND = new Map<NodeKind, TagDefinition>(BUILTIN_TAG_LIST.map((t) => [t.kind, t]))

export function getTagDefinition(name: string): TagDefinition | undefined {
  return BY_NAME.get(name)
}

export function getTagDefinitionByKind(kind: NodeKind): TagDefinition | undefined {
  return BY_KIND.get(kind)
}

export function hasTagDefinition(name: string): boolean {
  return BY_NAME.has(name)
}

export function getAllTagDefinitions(): readonly TagDefinition[] {
  return BUILTIN_TAG_LIST
}
