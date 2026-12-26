/**
 * Quasar vNext — On-demand, zero-tree-allocation node metadata & navigation helpers.
 *
 * Parses opening delimiter attributes/metadata lazily for ONE `VNextNodeView`
 * when a UI inspector, block renderer, or tool asks for it — avoiding any O(N)
 * eager full-tree `VNextVisualNode` projection.
 */

import { parseEffectParams } from '../Utils/EffectMath'
import type { BBCodeDialect } from '../BBCode/tagKinds'
import type { OccurrenceId } from './contracts'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { extractSourceAttrText } from './SyntaxCursor'
import type { VNextSyntaxSnapshot } from './SyntaxSnapshot'
import {
  findVNextAncestorChain,
  findVNextNodeView,
  getVNextRootView,
  vNextNodeAttrValue,
  type VNextNodeView,
} from './VNextCommands'

export interface VNextNodeMeta {
  readonly attributes: Readonly<Record<string, string>>
  readonly metadata: Readonly<Record<string, unknown>>
}

const SIMPLE_ATTR_KEYS: Readonly<Record<string, readonly string[]>> = {
  color: ['color'],
  font_size: ['size'],
  url: ['url', 'href'],
  quote: ['author'],
  font: ['font'],
  composition: ['spec'],
  pane: ['spec'],
  image: ['size'],
  profile: ['user'],
}

const KV_PAIR_RE = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/g

function extractAliasTag(openDelim: string): string {
  const m = /^\[([a-zA-Z0-9_-]+)/.exec(openDelim)
  return m ? m[1].toLowerCase() : 'effect'
}

/**
 * Lazily parses BBCode attributes and structured metadata from a single
 * `VNextNodeView`'s opening delimiter in O(delimiter length).
 */
export function readVNextNodeMeta(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
): VNextNodeMeta {
  const attributes: Record<string, string> = {}
  const metadata: Record<string, unknown> = {}
  const kind = node.kindName
  const source = rev.source
  const start = node.utf16Start
  const end = node.utf16End
  const leading = node.leading

  const setBoth = (key: string, value: string) => {
    attributes[key] = value
    metadata[key] = value
  }

  const parseKvPairs = (input: string, lowerKeys: boolean) => {
    KV_PAIR_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = KV_PAIR_RE.exec(input)) !== null) {
      setBoth(lowerKeys ? m[1].toLowerCase() : m[1], m[2] ?? m[3] ?? m[4] ?? '')
    }
  }

  const rawAttr = node.attrText(source) ?? (leading > 0 ? extractSourceAttrText(source, start, leading) : undefined)
  if (rawAttr !== undefined) {
    const val = rawAttr.startsWith('=') ? rawAttr.slice(1) : rawAttr
    const trimmed = val.trim()
    const unquoted =
      (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
        ? trimmed.slice(1, -1)
        : trimmed
    setBoth('value', unquoted)

    const simpleKeys = SIMPLE_ATTR_KEYS[kind]
    if (simpleKeys) {
      for (const k of simpleKeys) setBoth(k, unquoted)
    } else if (kind === 'box' || kind === 'boxw' || kind === 'spoilerbox') {
      const accentRe = /:(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3}|\$[a-zA-Z0-9_-]+)$/
      const accentMatch = accentRe.exec(unquoted)
      const rawAccentMatch = accentRe.exec(val)
      setBoth('title', accentMatch ? unquoted.slice(0, accentMatch.index) : unquoted)
      metadata.rawTitle = rawAccentMatch ? val.slice(0, rawAccentMatch.index) : val
      metadata.rawAttr = val
      if (accentMatch) {
        setBoth('color', accentMatch[1])
        metadata.accent = accentMatch[1]
      }
    } else if (kind === 'gradient' || kind === 'rainbow' || kind === 'grow' || kind === 'sinewave' || kind === 'paint') {
      const parsed = parseEffectParams(unquoted)
      Object.assign(metadata, parsed)
      if (parsed.colors) attributes.colors = parsed.colors.join(',')
    } else if (kind === 'effect') {
      const aliasTag = extractAliasTag(leading > 0 ? source.slice(start, start + leading) : '')
      if (aliasTag !== 'effect') {
        setBoth('effectType', aliasTag)
        if (unquoted) setBoth('color', unquoted)
      } else if (unquoted.includes(':')) {
        const [effectType, ...rest] = unquoted.split(':')
        setBoth('effectType', effectType)
        setBoth('color', rest.join(':'))
      } else if (unquoted) {
        setBoth('effectType', unquoted)
      }
    } else if (kind === 'list') {
      if (unquoted.length > 0) {
        metadata.ordered = true
        metadata.listType = unquoted
        attributes.ordered = 'true'
        attributes.type = unquoted
      }
    } else if (trimmed.includes('=')) {
      parseKvPairs(trimmed, false)
    }
  }

  const openLen =
    leading > 0
      ? leading
      : (kind === 'score' || kind === 'progress' || kind === 'profilecard' || kind === 'beatmap' || kind === 'divider'
          ? Math.max(0, end - start)
          : 0)
  if (openLen > 0) {
    const openDelim = source.slice(start, start + openLen)
    if (kind === 'composition' || kind === 'pane') {
      const tailMatch = /^\[[a-zA-Z0-9_-]+(?:=|\s+)([\s\S]*)\]$/.exec(openDelim)
      if (tailMatch) setBoth('spec', tailMatch[1].trim())
    }
    const spaceIdx = openDelim.search(/\s/)
    if (spaceIdx > 0 && openDelim.endsWith(']')) {
      if (kind === 'progress' && typeof metadata.value === 'string') {
        setBoth('value', metadata.value.split(/\s/, 1)[0])
      }
      parseKvPairs(openDelim.slice(spaceIdx, -1), true)
    }
  }

  if (kind === 'effect' && leading > 0 && !metadata.effectType) {
    const aliasTag = extractAliasTag(source.slice(start, start + leading))
    if (aliasTag !== 'effect') setBoth('effectType', aliasTag)
  }

  return { attributes, metadata }
}

/** Direct child views of a node's rich title subtree (e.g. `[box=[b]Title[/b]]`), if any. */
export function getVNextTitleChildren(node: VNextNodeView): VNextNodeView[] {
  return node.titleSubtree ? getVNextRootView(node.titleSubtree).children() : []
}

/** O(log N) parent lookup for a node inside `snapshot`. Returns `null` for the root. */
export function findVNextParent(
  snapshot: VNextSyntaxSnapshot,
  node: VNextNodeView,
): VNextNodeView | null {
  if (node.kindName === 'document' && node.utf16Start === 0) return null
  const chain = findVNextAncestorChain(snapshot, node.utf16Start)
  for (let i = chain.length - 1; i >= 1; i--) {
    if (chain[i]!.occurrenceId === node.occurrenceId) return chain[i - 1]!
  }
  return null
}

/** O(log N) node lookup accepting either numeric `OccurrenceId`, stringified id, or `'doc'`. */
export function findVNextNodeById(
  snapshot: VNextSyntaxSnapshot,
  id: string | OccurrenceId,
): VNextNodeView | null {
  if (id === 'doc') return getVNextRootView(snapshot)
  const num = typeof id === 'number' ? id : Number(id)
  if (!Number.isInteger(num) || num < 0) return null
  return findVNextNodeView(snapshot, num as OccurrenceId)
}

/** O(log N) deepest `VNextNodeView` covering `offset`. */
export function findVNextNodeAtOffset(
  snapshot: VNextSyntaxSnapshot,
  offset: number,
): VNextNodeView | null {
  const chain = findVNextAncestorChain(snapshot, offset)
  return chain.length > 0 ? chain[chain.length - 1]! : null
}

/** Lazy preorder walk over `VNextNodeView` without allocating a full mirror tree. */
export function walkVNextNodeViews(
  node: VNextNodeView,
  visitor: (node: VNextNodeView) => void | 'skip' | false,
): boolean {
  const res = visitor(node)
  if (res === false) return false
  if (res === 'skip') return true
  const kids = node.children()
  for (let i = 0; i < kids.length; i++) {
    if (!walkVNextNodeViews(kids[i]!, visitor)) return false
  }
  return true
}

/**
 * Convenience read-only `VNextDocumentRevision` constructor for standalone readers & tests
 * (replaces legacy `parseReadOnlyVisualRoot`).
 */
export function createVNextRevision(
  source: string,
  dialect: BBCodeDialect = 'miliastry',
  pairing: 'quasar' | 'osu' = dialect === 'osu' ? 'osu' : 'quasar',
): VNextDocumentRevision {
  return createDocumentRevision(source, {
    dialect,
    pairing,
    strictMode: false,
    tagRegistryVersion: 1,
  })
}

/** Reads a named attribute from `node` via lazy metadata parsing, falling back to its raw `=value`. */
export function vNextNodeAttr(
  rev: VNextDocumentRevision,
  node: VNextNodeView,
  key?: string,
): string {
  if (key) {
    const meta = readVNextNodeMeta(rev, node)
    const val = meta.attributes[key]
    if (val) return val
    const m = meta.metadata[key]
    if (typeof m === 'string' && m) return m
  }
  return vNextNodeAttrValue(rev, node)
}
