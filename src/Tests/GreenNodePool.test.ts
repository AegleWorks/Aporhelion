/**
 * Structural sharing (roadmap point 5 / S2).
 *
 * The interner used to be broken in a way no test could catch, because the
 * tests only asserted that identical leaves came back as the same object —
 * which they did. What they never checked was the thing that made it unusable:
 * the shared node carried the FIRST occurrence's offsets, so switching it on
 * made every position in the document lie.
 *
 * That failure is not expressible any more (green nodes have no positions),
 * but the property it violated is what these tests assert: interning must be
 * INVISIBLE. Same tree, same offsets, same output — just fewer objects.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { GreenNodePool, internGreenLeaf } from '../Syntax/GreenNodePool'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { parseBBCode } from '../BBCode/Parser'
import { GreenNode, GREEN_FLAG_HAS_SAME_NAME_NEST, GREEN_FLAG_NON_CANONICAL_EXPORT } from '../Syntax/GreenNode'
import { withChildrenSpliced } from '../Syntax/greenEdit'
import { frameIndex } from '../BBCode/FrameCheckpoints'
import { greenToRedNode } from '../BBCode/BBCodeToGreenNode'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import { TagRegistry } from '../Model/TagRegistry'
import type { RedNode } from '../Syntax/RedNode'

const registry = new TagRegistry()
const renderer = new HTMLRenderer({ registry })
const stripIds = (h: string) => h.replace(/ data-node-id="[^"]*"/g, '')

/** Structural equality that deliberately ignores object identity. */
function sameShape(a: GreenNode, b: GreenNode): boolean {
  if (a.kind !== b.kind || a.text !== b.text) return false
  if (a.width !== b.width) return false
  if (a.leadingWidth !== b.leadingWidth || a.trailingWidth !== b.trailingWidth) return false
  if (a.children.length !== b.children.length) return false
  for (let i = 0; i < a.children.length; i++) {
    if (!sameShape(a.children[i] as GreenNode, b.children[i] as GreenNode)) return false
  }
  return true
}

function countObjects(root: GreenNode): { reachable: number; distinct: number } {
  let reachable = 0
  const seen = new Set<GreenNode>()
  const stack: GreenNode[] = [root]
  while (stack.length > 0) {
    const n = stack.pop()!
    reachable++
    seen.add(n)
    for (const c of n.children as GreenNode[]) stack.push(c)
  }
  return { reachable, distinct: seen.size }
}

function allRanges(root: RedNode): string[] {
  const out: string[] = []
  const visit = (n: RedNode): void => {
    out.push(`${n.kind}[${n.range.start}..${n.range.end}]`)
    for (const c of n.children) visit(c)
  }
  visit(root)
  return out
}

describe('GreenNodePool — structural sharing', () => {
  beforeEach(() => {
    GreenNodePool.instance.clear()
  })

  it('returns the exact same object for identical leaves', () => {
    const leaf1 = internGreenLeaf('text', 'Miliastry')
    const leaf2 = internGreenLeaf('text', 'Miliastry')

    expect(leaf1).toBe(leaf2)
    expect(GreenNodePool.instance.stats.hits).toBe(1)
    expect(GreenNodePool.instance.stats.misses).toBe(1)
  })

  it('creates distinct nodes for different text payloads', () => {
    expect(internGreenLeaf('text', 'Hola')).not.toBe(internGreenLeaf('text', 'Mundo'))
    expect(GreenNodePool.instance.stats.size).toBe(2)
  })

  it('keeps leaves of the same text but different width apart', () => {
    // `spacing` carries no text but occupies 1 character for `\n` and 2 for
    // `\r\n`. Keying on text alone would merge them and shorten the document.
    const lf = internGreenLeaf('spacing', '', 1)
    const crlf = internGreenLeaf('spacing', '', 2)

    expect(lf).not.toBe(crlf)
    expect(lf.width).toBe(1)
    expect(crlf.width).toBe(2)
  })

  const SOURCES = [
    '[b]x[/b][b]x[/b][b]x[/b]',
    '[color=#e8b04b]A[/color][color=#e8b04b]B[/color][color=#e8b04b]A[/color]',
    '[centre][b]hola[/b] mundo[/centre]\n\notro parrafo\n\n[/b]huerfano',
    '[list][*]uno[*]dos[/list][quote]cita[/quote]',
    'texto plano sin etiquetas',
    '',
  ]

  for (const mode of ['leaves', 'full'] as const) {
    describe(`mode '${mode}'`, () => {
      for (const source of SOURCES) {
        it(`is invisible for ${JSON.stringify(source.slice(0, 40))}`, () => {
          const plain = parseBBCode(source)
          const interned = parseBBCode(source, { interner: GreenNodePool.create(mode) })

          // The tree must be structurally identical...
          expect(sameShape(plain, interned)).toBe(true)
          // ...the offsets the red tree derives must be identical...
          expect(allRanges(greenToRedNode(interned))).toEqual(allRanges(greenToRedNode(plain)))
          // ...and so must the rendered output.
          expect(stripIds(renderer.render(greenToRedNode(interned))))
            .toBe(stripIds(renderer.render(greenToRedNode(plain))))
        })
      }
    })
  }

  it('actually shares objects on a repetitive document', () => {
    const source = '[b]x[/b][b]x[/b][b]x[/b][b]x[/b]'

    const plain = countObjects(parseBBCode(source))
    const leaves = countObjects(parseBBCode(source, { interner: GreenNodePool.create('leaves') }))
    const full = countObjects(parseBBCode(source, { interner: GreenNodePool.create('full') }))

    expect(plain.distinct).toBe(plain.reachable)      // nothing shared
    expect(leaves.distinct).toBeLessThan(plain.distinct)
    expect(full.distinct).toBeLessThan(leaves.distinct) // internal nodes too
  })

  it.each([undefined, 'leaves', 'full'] as const)('keeps nested export and occurrence identity with interning %s', interning => {
    const source = '[b]Hola[/b]\n[b][b]Hola[/b][/b]'
    const model = new BBCodeDocumentModel({ source, interning, autoAnalyze: false })
    const root = model.redRoot!
    const bold: RedNode[] = []
    const visit = (node: RedNode) => {
      if (node.kind === 'bold') bold.push(node)
      node.children.forEach(visit)
    }
    visit(root)
    const [first, outer, inner] = bold

    expect(first.green.syntaxFlags).toBe(inner.green.syntaxFlags)
    expect(inner.green.syntaxFlags & GREEN_FLAG_HAS_SAME_NAME_NEST).toBe(0)
    expect(outer.green.syntaxFlags & GREEN_FLAG_HAS_SAME_NAME_NEST).not.toBe(0)
    if (interning === 'full') expect(inner.green).toBe(first.green)
    expect(first.id).not.toBe(inner.id)
    expect(first.range.start).not.toBe(inner.range.start)

    const exporter = new BBCodeExporter(model.tagRegistry, 'osu')
    expect(exporter.export(root, { source })).toBe('[b]Hola[/b]\n[b]Hola[/b]')
    expect(exporter.export(root)).toBe('[b]Hola[/b]\n[b]Hola[/b]')
    expect(exporter.export(root, { source })).toBe('[b]Hola[/b]\n[b]Hola[/b]')
  })

  it('keeps exact-spelling export facts when sharing the syntax', () => {
    const source = '[B]x[/B][b]x[/b]'
    const model = new BBCodeDocumentModel({ source, interning: 'full', autoAnalyze: false })
    const [uppercase, lowercase] = model.greenRoot!.childAt(0)!.children
    expect(uppercase.syntaxFlags & GREEN_FLAG_NON_CANONICAL_EXPORT).not.toBe(0)
    expect(lowercase.syntaxFlags & GREEN_FLAG_NON_CANONICAL_EXPORT).toBe(0)
    expect(new BBCodeExporter(model.tagRegistry).export(model.redRoot!, { source })).toBe('[b]x[/b][b]x[/b]')
  })

  it('isolates checkpoint storage between equivalent occurrences', () => {
    const block = `[centre]${'text\n'.repeat(120)}[/centre]`
    const root = parseBBCode(block + block, { interner: GreenNodePool.create('full'), frameCheckpoints: true })
    const [first, second] = root.children
    expect(sameShape(first, second)).toBe(true)
    expect(frameIndex(first)).toBeDefined()
    expect(frameIndex(second)).toBeDefined()
    expect(frameIndex(first)).not.toBe(frameIndex(second))
  })

  it('recomputes same-name nesting when a structural splice removes the inner tag', () => {
    const outer = parseBBCode('[b][b]x[/b][/b]', { normalizeParagraphs: false }).childAt(0)!
    const flat = withChildrenSpliced(outer, 0, 1, outer.childAt(0)!.children)
    expect(outer.syntaxFlags & GREEN_FLAG_HAS_SAME_NAME_NEST).not.toBe(0)
    expect(flat.syntaxFlags & GREEN_FLAG_HAS_SAME_NAME_NEST).toBe(0)
  })

  it('is off by default on the document model', () => {
    // It is a memory/latency trade and this engine's budget is latency, so it
    // must stay opt-in. See `BBCodeDocumentModelOptions.interning`.
    const source = '[b]x[/b][b]x[/b]'
    const plain = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const shared = new BBCodeDocumentModel({ source, autoAnalyze: false, interning: 'full' })

    expect(countObjects(plain.greenRoot!).distinct).toBe(countObjects(plain.greenRoot!).reachable)
    expect(countObjects(shared.greenRoot!).distinct)
      .toBeLessThan(countObjects(shared.greenRoot!).reachable)
    // Same offsets either way — that is the whole contract.
    expect(allRanges(shared.redRoot!)).toEqual(allRanges(plain.redRoot!))
  })

  it('computes correct RedNode offsets even when green nodes are deduplicated', () => {
    const source = 'Hola Mundo Hola'
    const doc = new BBCodeDocumentModel({ source, interning: 'full' })

    expect(doc.redRoot!.range).toEqual({ start: 0, end: source.length })
  })
})
