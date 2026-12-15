/**
 * Quasar vNext — Phase 5: Cursor-Native Plugin Registry & External Resolvers
 *
 * Zero RedNode / GreenNode dependency. Monotonic version counter allows
 * DiagnosticsOverlay and VNextRenderer to invalidate purely on plugin/config
 * changes even without editing document text.
 */

import type { NodeKind } from '../Types/core'
import type { TokenSource } from '../Tokens'
import type { OccurrenceId, Utf16Offset } from './contracts'

export interface VNextPluginRenderContext {
  readonly occurrenceId: OccurrenceId
  readonly kindName: string
  readonly utf16Start: Utf16Offset
  readonly utf16End: Utf16Offset
  readonly attrText: string | undefined
  readonly innerText: string
  readonly childrenHtml: string
}

export interface VNextPluginTagDefinition {
  readonly tagName: string
  readonly nodeKind?: NodeKind
  readonly render: (ctx: VNextPluginRenderContext) => string
}

export class VNextPluginRegistry {
  private readonly byTag = new Map<string, VNextPluginTagDefinition>()
  private readonly byKind = new Map<string, VNextPluginTagDefinition>()
  private _version = 1

  get version(): number { return this._version }
  get isEmpty(): boolean { return this.byTag.size === 0 }

  register(def: VNextPluginTagDefinition): void {
    const tag = def.tagName.toLowerCase()
    const kind = def.nodeKind ?? (tag as NodeKind)
    const normalized: VNextPluginTagDefinition = { ...def, tagName: tag, nodeKind: kind }
    this.byTag.set(tag, normalized)
    this.byKind.set(kind, normalized)
    this._version++
  }

  unregister(tagName: string): boolean {
    const tag = tagName.toLowerCase()
    const existing = this.byTag.get(tag)
    if (!existing) return false
    this.byTag.delete(tag)
    if (existing.nodeKind) this.byKind.delete(existing.nodeKind)
    this._version++
    return true
  }

  getByKind(kind: string): VNextPluginTagDefinition | undefined {
    return this.byKind.get(kind)
  }

  hasTag(tagName: string): boolean {
    return this.byTag.has(tagName.toLowerCase())
  }

  customTags(): ReadonlyMap<string, NodeKind> | undefined {
    if (this.byTag.size === 0) return undefined
    const map = new Map<string, NodeKind>()
    for (const [tag, def] of this.byTag) map.set(tag, def.nodeKind ?? (tag as NodeKind))
    return map
  }
}

export interface VNextExternalResolvers {
  readonly tokens?: TokenSource
  readonly mediaProxy?: (url: string) => string
  readonly entityLinkResolver?: (kind: string, value: string) => { href: string; external?: boolean } | null
  readonly mentionResolver?: (name: string) => { href: string; external?: boolean } | null
  readonly timestampResolver?: (ms: number, label: string) => { href: string; external?: boolean } | null
  readonly pluginRegistry?: VNextPluginRegistry
}
