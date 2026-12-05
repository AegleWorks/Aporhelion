/**
 * What a BBCode document MEANS under osu!'s renderer, as queries over one red
 * tree: which newlines osu! swallows, which closers it shows nothing for, and
 * which closers a rich box title claims. Facts about the document, not about
 * HTML — so the renderer, the exporter and the edit rules all ask this model
 * instead of each other (docs/10-Semantic-Model-Plan.md).
 *
 * Answers are memoized per node, so a model is valid for ONE tree snapshot:
 * build a new one when the tree changes. It never renders or exports.
 */

import { isRedTreeMutated, type RedNode } from '../../Syntax/RedNode'
import type { GreenNode } from '../../Syntax/GreenNode'
import type { BBCodeDialect } from '../../BBCode/BBCodeToGreenNode'
import { getBlockWindowRoot } from '../../Incremental/BlockSplice'
import { residentPreviewDataIfReady } from '../../Syntax/ResidentPreview'
import { residentRedAtRow, residentRowForNode, residentRowReader } from '../../Syntax/ResidentSyntax'
import { redOccurrenceNavigation } from '../../Syntax/OccurrenceNavigation'
import { OsuNewlines } from './OsuNewlines'
import { OsuTitleClaimQueries, type osuTitleClaimQuery, residentOsuTitleClaims } from './OsuTitleClaims'

export class OsuSemanticModel extends OsuNewlines<RedNode> {
  private readonly titleQueries = new OsuTitleClaimQueries(this.dialect)

  constructor(dialect: BBCodeDialect, literalDocument = false) {
    super(dialect, literalDocument, redOccurrenceNavigation, () => new WeakMap())
  }

  /**
   * Whether a stray closer in a box's body closes a tag its rich title left
   * open — and so, in osu!, shows nothing.
   *
   * osu! pairs lazily over the raw text (see `Osu/osuPairing.ts`), so in
   * `[box=[size=85]🔧 Settings][/size]` the `[/size]` after the `]` closes the
   * title's `[size=85]`; neither shows. Quasar parses the title on its own,
   * which leaves that `[/size]` an orphan text leaf, rendered as literal text
   * (measured with the parity kit's visual comparison on `docs/ai/examples/3`
   * and `docs/ai/hxovc`). The TREE keeps it as text on purpose: the export
   * must still publish it, since osu! needs it to close the title's tag, and
   * the incremental parser must not depend on a title outside its window.
   * Only the preview stops painting it. Not for Lyne, a platform without
   * osu!'s lazy pairing.
   */
  isClaimedByBoxTitle(node: RedNode): boolean {
    if (this.dialect === 'lyne' || node.childCount > 0) return false
    const text = node.text
    if (text.length < 4 || text.charCodeAt(0) !== 91 /* [ */ || text.charCodeAt(1) !== 47 /* / */) return false
    for (let a = node.parent; a !== null; a = a.parent) {
      if ((a.kind === 'box' || a.kind === 'spoilerbox') && this.titleClaims(a).has(node)) return true
    }
    return false
  }

  /** An element inside a rich-titled box whose closer the title claimed. */
  isClaimedElement(node: RedNode): boolean {
    if (this.dialect === 'lyne') return false
    for (let a = node.parent; a !== null; a = a.parent) {
      if ((a.kind === 'box' || a.kind === 'spoilerbox') && this.titleClaims(a).has(node)) return true
    }
    return false
  }

  /** The title tag's spelling each claimed element answers to, for its literal opener. */
  private readonly claimedTag = new WeakMap<RedNode, string>()

  /** The title tag's spelling a claimed element answers to, for its literal opener. */
  claimedTagOf(node: RedNode): string | undefined {
    return this.claimedTag.get(node)
  }

  /** Per box: the closers its title claims (leaves or elements). See `isClaimedByBoxTitle`. */
  private readonly titleClaimCache = new WeakMap<RedNode, ReadonlySet<RedNode>>()

  private titleClaims(box: RedNode): ReadonlySet<RedNode> {
    const cached = this.titleClaimCache.get(box)
    if (cached !== undefined) return cached
    const claims = new Set<RedNode>()
    const rawTitle = box.metadata?.rawTitle
    if (typeof rawTitle === 'string' && rawTitle.includes('[')) {
      const query = this.titleQueries.query(rawTitle)
      let { remaining } = query
      if (!remaining) {
        this.titleClaimCache.set(box, claims)
        return claims
      }
      const pending = new Map(query.pending)
      const claim = (tag: string, n: RedNode, left: number): void => {
        claims.add(n)
        this.claimedTag.set(n, tag)
        pending.set(tag, left - 1)
        remaining--
      }
      const mutated = isRedTreeMutated(box)
      const fromRows = remaining && !mutated ? this.titleClaimsFromRows(box, query) : undefined
      if (fromRows) {
        for (const [node, tag] of fromRows) claim(tag, node, pending.get(tag)!)
      } else if (mutated) {
        const walk = (node: RedNode): void => {
          for (let i = 0; remaining > 0 && i < node.childCount; i++) {
            const child = node.childAt(i)!
            if (child.kind === 'code') continue
            walk(child)
            const tag = query.tag(child.kind, child.text, child.childCount > 0, child.green.trailingWidth)
            const left = tag === undefined ? 0 : pending.get(tag) ?? 0
            if (tag !== undefined && left > 0) claim(tag, child, left)
          }
        }
        walk(box)
      } else {
        const path: number[] = []
        const walk = (node: GreenNode): void => {
          for (let i = 0; remaining > 0 && i < node.childCount; i++) {
            const child = node.childAt(i)!
            if (child.kind === 'code') continue
            path.push(i)
            if (child.childCount > 0) walk(child)
            const tag = query.tag(child.kind, child.text, child.childCount > 0, child.trailingWidth)
            const left = tag === undefined ? 0 : pending.get(tag) ?? 0
            if (tag !== undefined && left > 0) {
              let projected = box
              for (const rank of path) projected = projected.childAt(rank)!
              claim(tag, projected, left)
            }
            path.pop()
          }
        }
        walk(box.green)
      }
    }
    this.titleClaimCache.set(box, claims)
    return claims
  }

  private titleClaimsFromRows(box: RedNode, query: ReturnType<typeof osuTitleClaimQuery>): [RedNode, string][] | undefined {
    const resident = residentPreviewDataIfReady(getBlockWindowRoot(box.root))
    if (!resident) return
    const { syntax, source } = resident
    const read = residentRowReader(syntax)
    const start = residentRowForNode(syntax, box, read)
    if (start === undefined) return
    const claims: [RedNode, string][] = []
    for (const [row, tag] of residentOsuTitleClaims(start, box.green.nodeCount, read, source, query)) {
      const projected = residentRedAtRow(box, row - start)
      if (!projected) return
      claims.push([projected, tag])
    }
    return claims
  }
}
