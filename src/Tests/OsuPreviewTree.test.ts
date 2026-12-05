import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import type { BBCodeDialect } from '../BBCode/BBCodeToGreenNode'
import { parseNativeBBCode } from '../BBCode/NativeBBCodeSyntax'
import { OsuPreviewTree } from '../Osu/OsuPreviewTree'
import { EditedText } from '../Source/EditedText'
import { patchBlocksInto } from '../Visitors/BlockPatcher'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import type { RedNode } from '../Syntax/RedNode'
import { checkRedTree } from '../Syntax/redTreeInvariants'
import { compileNativeResidentSyntax, compileResidentSyntax, residentNodeChain, residentSyntaxFor } from '../Syntax/ResidentSyntax'

/**
 * `OsuPreviewTree` rebuilds the osu! preview tree with a FULL osu parse and
 * then adopts every block of the previous tree whose green is equal. Two
 * properties, checked after every edit of every sequence:
 *
 *   1. Fidelity: the tree equals a fresh `BBCodeDocumentModel` built with
 *      `pairing: 'osu'` from the same text — kind, text, range, metadata and
 *      rich box titles at every node. Only ids may differ.
 *   2. The patcher contract: the container patched incrementally from these
 *      trees equals a full render of the same tree with ids stripped, and no
 *      id appears twice.
 *
 * osu! pairing is document-global — a closer typed at the end can re-pair a
 * block at the top — so the edits are drawn from the tokens that move pairing
 * the most (orphan closers, div-counted block tags, lists, rich titles), not
 * just from text.
 */

const DIALECTS: readonly BBCodeDialect[] = ['osu', 'miliastry']

/**
 * The container's DOM, serialized with attributes sorted and ids dropped.
 * `morphElement` updates attributes in place, so a morphed element can list
 * them in another order than a fresh parse — the same DOM either way.
 */
function canonical(root: Node): string {
  let out = ''
  root.childNodes.forEach((n) => {
    if (n.nodeType === 3) out += JSON.stringify((n as Text).data)
    else if (n.nodeType === 1) {
      const el = n as Element
      const attrs = Array.from(el.attributes)
        .filter((a) => a.name !== 'data-node-id')
        .map((a) => `${a.name}=${JSON.stringify(a.value)}`)
        .sort()
      out += `<${el.tagName} ${attrs.join(' ')}>${canonical(el)}</${el.tagName}>`
    }
  })
  return out
}

function fullOsuRoot(source: string, dialect: BBCodeDialect): RedNode {
  return new BBCodeDocumentModel({
    source, dialect, pairing: 'osu', incremental: false, autoAnalyze: false, maxUndo: 0,
  }).redRoot!
}

/** Everything but the id, rich box titles included. */
function dump(n: RedNode): string {
  const md: Record<string, unknown> = { ...n.metadata }
  const titles = md.titleNodes as RedNode[] | undefined
  delete md.titleNodes
  return `${n.kind}[${n.range.start},${n.range.end}]${JSON.stringify(n.text)}${JSON.stringify(md)}` +
    (titles ? `T(${titles.map(dump).join(',')})` : '') +
    (n.children.length ? `(${n.children.map(dump).join(',')})` : '')
}

function collectIds(n: RedNode, into: string[]): string[] {
  into.push(n.id)
  for (const c of n.children) collectIds(c, into)
  return into
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TOKENS = [
  'texto ', 'otra palabra ', 'x', '\n', '\n\n', '\r\n',
  '[b]', '[/b]', '[i]', '[/i]', '[u]', '[/u]', '[color=#ff66ab]', '[/color]',
  '[size=150]', '[/size]', '[url=https://osu.ppy.sh]', '[/url]',
  '[centre]', '[/centre]', '[notice]', '[/notice]', '[quote]', '[quote="peppy"]', '[/quote]',
  '[box=Titulo]', '[box=[b]Rico[/b] titulo]', '[/box]', '[spoilerbox]', '[/spoilerbox]',
  '[list]', '[list=1]', '[*]', '[/list]', '[code]', '[/code]', '[heading]', '[/heading]',
  '[img]https://a.b/c.png[/img]', '[imagemap]\nhttps://a.b/i.png\n0 0 10 10 https://x Tip\n[/imagemap]',
]

function seedDoc(rand: () => number, blocks: number): string {
  const parts: string[] = []
  for (let i = 0; i < blocks; i++) {
    switch (Math.floor(rand() * 6)) {
      case 0: parts.push(`parrafo ${i} con [b]negrita[/b] y [color=red]color[/color]`); break
      case 1: parts.push(`[box=Caja ${i}]dentro de la caja ${i}\n\nsegunda linea[/box]`); break
      case 2: parts.push(`[notice]aviso ${i} con [i]cursiva[/i][/notice]`); break
      case 3: parts.push(`[list]\n[*]uno ${i}\n[*]dos\n[/list]`); break
      case 4: parts.push(`[quote="alguien"]cita ${i}[/quote]`); break
      default: parts.push(`[centre][size=150]titulo ${i}[/size][/centre]`)
    }
  }
  return parts.join('\n\n')
}

function randomEdit(source: string, rand: () => number): string {
  const at = Math.floor(rand() * (source.length + 1))
  const r = rand()
  if (r < 0.55) {
    const token = TOKENS[Math.floor(rand() * TOKENS.length)]
    return source.slice(0, at) + token + source.slice(at)
  }
  if (r < 0.85) {
    const len = 1 + Math.floor(rand() * 12)
    return source.slice(0, at) + source.slice(Math.min(source.length, at + len))
  }
  // Move a span (cut + paste elsewhere): a multi-block structural edit.
  const len = Math.floor(rand() * 80)
  const cut = source.slice(at, at + len)
  const rest = source.slice(0, at) + source.slice(at + len)
  const to = Math.floor(rand() * (rest.length + 1))
  return rest.slice(0, to) + cut + rest.slice(to)
}

describe('OsuPreviewTree — a full osu parse that keeps unchanged blocks', () => {
  describe.each(DIALECTS)('dialect=%s', (dialect) => {
    it('equals a fresh full osu parse after every random edit, and the patched DOM equals a full render', () => {
      const renderer = new HTMLRenderer({ dialect, theme: 'osu' })
      let adoptedTotal = 0
      for (let seed = 1; seed <= 24; seed++) {
        const rand = mulberry32(seed)
        let source = seedDoc(rand, 6 + Math.floor(rand() * 14))
        const tree = new OsuPreviewTree({ dialect })
        const container = document.createElement('div')
        // `minWindowedBlocks: 0` drives these small documents through the
        // windowed reconcile the 547 KB document takes.
        patchBlocksInto(container, tree.update(source), { renderer, minWindowedBlocks: 0 })
        for (let step = 0; step < 30; step++) {
          source = randomEdit(source, rand)
          const root = tree.update(source)
          adoptedTotal += tree.lastStats!.adopted
          const where = `seed ${seed} step ${step}`

          expect(dump(root), where).toBe(dump(fullOsuRoot(source, dialect)))
          const ids = collectIds(root, [])
          expect(new Set(ids).size, `${where}: duplicate ids`).toBe(ids.length)
          expect(checkRedTree(root, { source, limit: 3 }), where).toEqual([])

          patchBlocksInto(container, root, { renderer, minWindowedBlocks: 0 })
          const full = document.createElement('div')
          full.innerHTML = renderer.render(root)
          expect(canonical(container), where).toBe(canonical(full))
        }
      }
      // The point of the exercise: most edits leave most blocks alone.
      expect(adoptedTotal).toBeGreaterThan(0)
      // 24 seeds × 30 edits × two dialect cases is ~8 s of parse on an idle
      // machine, and the suite runs files in parallel: the 20 s global budget
      // (`vitest.config.ts`) ends up measuring the other workers' load more
      // than this loop, which runs at the same speed as before the osu!
      // pairing work. A budget that does not depend on the machine's core
      // count, like every other heavy test in this package.
    }, 120_000)
  })

  it('keeps unchanged blocks as the same RedNode objects (ids included) and moves the ones after the edit', () => {
    const block = '[b]negrita[/b] parrafo\n\n[box=Caja]dentro[/box]\n\n[notice]aviso[/notice]'
    const source = `primer parrafo\n\n${block}\n\n${block}`
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    const before = tree.update(source)
    const blocks = [...before.children]
    const last = blocks[blocks.length - 1]
    const lastStart = last.range.start

    // Type inside the first paragraph.
    const at = 'primer'.length
    const after = tree.update(source.slice(0, at) + 'XYZ' + source.slice(at))

    expect(after).not.toBe(before)
    expect(after.children.length).toBe(blocks.length)
    expect(after.children[0]).not.toBe(blocks[0])
    for (let i = 1; i < blocks.length; i++) {
      expect(after.children[i], `block ${i}`).toBe(blocks[i])
      expect(after.children[i].parent).toBe(after)
    }
    expect(last.range.start).toBe(lastStart + 3)
    // The span covers the one block that changed, in both coordinate systems.
    const firstEnd = blocks[0].green.width
    expect(tree.lastStats!.change).toEqual({ start: 0, end: firstEnd + 3, endOld: firstEnd })
  })

  it('returns the same root for the same source, so asking twice consumes nothing', () => {
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    const a = tree.update('[b]hola[/b]\n\n[notice]x[/notice]')
    expect(tree.update('[b]hola[/b]\n\n[notice]x[/notice]')).toBe(a)
  })

  it('re-pairs a block far from the edit when osu pairing says so, and still matches a full parse', () => {
    // An orphan `[/box]` typed at the END closes the box opened at the top:
    // the edit is one span, the change in the tree is not.
    const source = '[box=Arriba]uno\n\ndos\n\ntres\n\ncuatro'
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    tree.update(source)
    const edited = source + '[/box]'
    expect(dump(tree.update(edited))).toBe(dump(fullOsuRoot(edited, 'osu')))
    const reverted = tree.update(source)
    expect(dump(reverted)).toBe(dump(fullOsuRoot(source, 'osu')))
  })

  it('drops the tree on dispose', () => {
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    tree.update('hola')
    tree.dispose()
    expect(tree.root).toBeNull()
    expect(tree.source).toBeNull()
  })
})

// ── The 547 KB fixture: the scenario this exists for ─────────────────────────

function loadFixture(): string | null {
  const candidates = [
    join(process.cwd(), 'packages', 'quasar', '500KCharsTest'),
    join(process.cwd(), '500KCharsTest'),
    join(__dirname, '..', '..', '500KCharsTest'),
  ]
  const p = candidates.find(c => existsSync(c))
  return p ? readFileSync(p, 'utf-8') : null
}

describe('OsuPreviewTree @ 547 KB — every rebuild after a local edit is windowed', () => {
  const fixture = loadFixture()
  it.skipIf(!fixture)('typing, a deleted closer and a pasted block: windowed patches, fidelity kept', () => {
    const src = fixture!
    const renderer = new HTMLRenderer({ dialect: 'osu', theme: 'osu' })
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    const container = document.createElement('div')
    patchBlocksInto(container, tree.update(src), { renderer })

    const at = src.indexOf(' ', Math.floor(src.length / 2)) + 1
    const closer = src.indexOf('[/box]', Math.floor(src.length / 3))
    const steps: string[] = []
    let s = src
    for (const ch of 'hola') {
      const i = at + steps.length
      s = s.slice(0, i) + ch + s.slice(i)
      steps.push(s)
    }
    steps.push(s.slice(0, closer) + s.slice(closer + '[/box]'.length))
    steps.push(s.slice(0, at) + '\n\n[box=Pegado]bloque [b]pegado[/b][/box]\n\n' + s.slice(at))

    for (const [i, next] of steps.entries()) {
      const stats = patchBlocksInto(container, tree.update(next), { renderer })
      // Typing is exactly the case the windowed reconcile is for.
      if (i < 4) expect(stats.windowed, `step ${i}`).toBe(true)
    }
    const last = steps[steps.length - 1]
    expect(dump(tree.root!)).toBe(dump(fullOsuRoot(last, 'osu')))
    const full = document.createElement('div')
    full.innerHTML = renderer.render(tree.root!)
    expect(canonical(container)).toBe(canonical(full))
  })
})

describe('OsuPreviewTree — hyper-speed paged pairing, nested leaf, and DOM parity', () => {
  it.each([false, true])('matches directly emitted rows, live preview and the full parser on crossed osu! tags (cold projection %s)', nativeColdProjection => {
    const source = ('[centre][box=a]x[/centre]y[/box]\r\n' +
      '[notice]x[centre]y[/notice]z[/centre]\n' +
      '[list][*][i]😀[*]second[/i][/list][/list]\n\n').repeat(100)
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true, nativeColdProjection })
    const root = tree.update(source)
    const full = fullOsuRoot(source, 'osu')
    const resident = residentSyntaxFor(root)!
    const native = parseNativeBBCode(source, { dialect: 'osu', pairing: 'osu' })
    const direct = compileNativeResidentSyntax(native.arena, native.root)
    const reference = compileResidentSyntax(full.green)
    expect(resident.rowCount).toBe(reference.rowCount)
    expect(direct.rowCount).toBe(reference.rowCount)
    expect(dump(root)).toBe(dump(full))
    for (let offset = 0; offset < source.length; offset += 13) {
      const spans = residentNodeChain(reference, offset)
      expect(residentNodeChain(resident, offset)).toEqual(spans)
      expect(residentNodeChain(direct, offset)).toEqual(spans)
    }
    const renderer = new HTMLRenderer({ dialect: 'osu', theme: 'osu' })
    const clean = (html: string) => html.replace(/ data-node-id="[^"]*"/g, '')
    expect(clean(renderer.render(root))).toBe(clean(renderer.render(full)))
  })

  it('retains resident pages inside a document consisting of a single wide osu! box', () => {
    const line = 'Row 😀 [b]Same[/b] tail\r\n'
    const source = '[box=Title]\r\n' + line.repeat(2600) + '[/box]'
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const initial = tree.update(source)
    expect(initial.childCount).toBe(1)
    const before = residentSyntaxFor(initial)!
    const start = source.indexOf('Same') + line.length * 1300
    const tail = source.lastIndexOf('Same')
    const tailId = initial.findNodeAtOffset(tail + 1)!.id
    const tagged = '[i]Same[/i]'
    const apply = (end: number, text: string, delta: number) => {
      const root = tree.applyChange({ start, end, text })
      const syntax = residentSyntaxFor(root)!
      const full = fullOsuRoot(tree.source!, 'osu')
      expect(dump(root)).toBe(dump(full))
      expect(tree.lastStats?.reparseWindow?.end).toBeLessThan(start + 256)
      expect(syntax.pages.at(-1)!.page).toBe(before.pages.at(-1)!.page)
      expect(root.findNodeAtOffset(tail + delta + 1)!.id).toBe(tailId)
      const expected = compileResidentSyntax(full.green)
      for (let i = 0; i < tree.source!.length; i += 17) {
        expect(residentNodeChain(syntax, i)).toEqual(residentNodeChain(expected, i))
      }
    }
    apply(start + 4, tagged, tagged.length - 4)
    apply(start + tagged.length, 'Same', 0)
    expect(tree.source).toBe(source)
  })

  it('extends the dirty span when the global quote budget changes, then retains the converged suffix', () => {
    const lead = '[notice]Start[/notice]\n\n[quote]' + 'Earlier text 😀\n'.repeat(600)
    const tail = '\n\n[notice]Untouched [b]control[/b][/notice]'.repeat(650)
    const source = lead + '[quote]Second[/quote]' + tail
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const initial = tree.update(source)
    const before = residentSyntaxFor(initial)!
    const insert = '[/quote]\n\n'
    const reader = EditedText.replace(EditedText.from(source), lead.length, lead.length, insert) as EditedText
    const root = tree.applyChange({ start: lead.length, end: lead.length, text: insert }, reader)
    const resident = residentSyntaxFor(root)!
    const full = fullOsuRoot(reader.toString(), 'osu')
    expect(dump(root)).toBe(dump(full))
    const window = tree.lastStats?.reparseWindow
    expect(window?.start).toBeLessThan(lead.length - 9000)
    expect(window?.end).toBeLessThan(lead.length + 200)
    expect(resident.pages.at(-1)!.page).toBe(before.pages.at(-1)!.page)
    const reference = compileResidentSyntax(full.green)
    for (const offset of [31, lead.length - 1, lead.length + insert.length, reader.length - 10]) {
      expect(residentNodeChain(resident, offset)).toEqual(residentNodeChain(reference, offset))
    }
  })

  it.each([
    { label: 'an ancestor closer in a title', fragment: '[centre][box=T[/centre]]Body[/box]', from: '[/centre]', to: '[/right]', reaches: 'Body' },
    { label: 'a carrier in the next box', fragment: '[box=a][list][/box][box=b][list]\n[*]Body[/list][list]\n[*]End[/list][/box]', from: '[list]', to: '[list=1]', reaches: '[*]Body' },
    { label: 'a synthetic list after the box', fragment: '[box=a][list]\nTitle\n[/box]\n\n[*]Body\n[*]End[/list]', from: '[list]', to: '[list=a]', reaches: '[*]Body' },
  ])('keeps the resident suffix after reparsing $label', ({ fragment, from, to, reaches }) => {
    const prefix = '[notice]First[/notice]\n\n'
    const tail = '\n\n[notice]Untouched [b]control[/b][/notice]'.repeat(650)
    const source = prefix + fragment + tail
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const initial = tree.update(source)
    const resident = residentSyntaxFor(initial)!
    const start = prefix.length + fragment.indexOf(from)
    const distant = source.lastIndexOf('control') + 3
    const id = initial.findNodeAtOffset(distant)!.id
    for (const [remove, insert] of [[from, to], [to, from]]) {
      const next = tree.applyChange({ start, end: start + remove.length, text: insert })
      if (from === '[list]' && tree.sourceReader instanceof EditedText && process.env.QUASAR_VALIDATE_TREES !== '1') {
        expect(tree.sourceReader.isMaterialized).toBe(false)
      }
      const full = fullOsuRoot(tree.source!, 'osu')
      expect(dump(next)).toBe(dump(full))
      const window = tree.lastStats?.reparseWindow
      expect(window?.start).toBeLessThanOrEqual(start)
      expect(window?.end).toBeGreaterThan(tree.source!.indexOf(reaches))
      expect(window?.end).toBeLessThan(prefix.length + fragment.length + 200)
      expect(residentSyntaxFor(next)!.pages.at(-1)!.page).toBe(resident.pages.at(-1)!.page)
      expect(next.findNodeAtOffset(distant + tree.source!.length - source.length)!.id).toBe(id)
    }
    expect(tree.source).toBe(source)
  })

  it('renames a simple box while retaining pairing pages for a crossed title elsewhere', () => {
    const source = '[box=Old]Body[/box]\n\n[centre][box=T[/centre]]Crossed[/box]\n\n' +
      '[notice]Untouched[/notice]\n\n'.repeat(600)
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const before = residentSyntaxFor(tree.update(source))!
    const start = source.indexOf('Old')
    const reader = EditedText.replace(EditedText.from(source), start, start + 3, 'New title') as EditedText
    const root = tree.applyChange({ start, end: start + 3, text: 'New title' }, reader)
    if (process.env.QUASAR_VALIDATE_TREES !== '1') expect(reader.isMaterialized).toBe(false)
    expect(dump(root)).toBe(dump(fullOsuRoot(reader.toString(), 'osu')))
    expect(residentSyntaxFor(root)!.pages.at(-1)!.page).toBe(before.pages.at(-1)!.page)
  })

  it.each(['quote', 'list'])('changes the global %s budget using only matching token pages', tag => {
    const startTag = `[${tag}]`
    const endTag = `[/${tag}]`
    const lead = tag === 'list' ? '[*]First' : 'First'
    const source = startTag + lead + '\n\n' + 'Far [b]text[/b]\n\n'.repeat(1300)
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    tree.updateReader(EditedText.from(source))
    const start = source.length
    const change = { start, end: start, text: endTag }
    const next = EditedText.replace(tree.sourceReader!, start, start, endTag) as EditedText
    const root = tree.applyChange(change, next)
    const reference = fullOsuRoot(source + endTag, 'osu')
    expect(tree.lastStats?.globalPairingLex).toBeUndefined()
    expect(dump(root)).toBe(dump(reference))
    expect(root.childAt(0)?.kind).toBe(tag)
    const distant = source.lastIndexOf('text')
    const fromRows = residentNodeChain(residentSyntaxFor(root)!, distant)
    expect(fromRows).toBeDefined()
    expect(fromRows).toEqual(residentNodeChain(compileResidentSyntax(reference.green), distant))
  })

  it('invalidates an unchanged title opener when a distant closer loses its seal', () => {
    const prefix = '[notice]First[/notice]\n\n'
    const fragment = '[centre][box=X[/centre][centre]]Body[/box][/centre]'
    const tail = '\n\n[notice]Untouched[/notice]'.repeat(650)
    const source = prefix + fragment + tail
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const before = residentSyntaxFor(tree.update(source))!
    const start = prefix.length + fragment.lastIndexOf('[/centre]')
    const root = tree.applyChange({ start, end: start + '[/centre]'.length, text: '' })
    expect(dump(root)).toBe(dump(fullOsuRoot(tree.source!, 'osu')))
    expect(tree.lastStats?.globalPairingLex).toBe('window')
    expect(tree.lastStats?.reparseWindow?.start).toBeLessThanOrEqual(source.indexOf('[box='))
    expect(residentSyntaxFor(root)!.pages.at(-1)!.page).toBe(before.pages.at(-1)!.page)
  })

  it('reuses token pages for an unrelated edit and rebases both kinds of cross-block events', () => {
    const line = 'Row [b]Same[/b] tail\n'
    const prefix = '[box=Wide]\n' + line.repeat(900) + '[/box]\n\n'
    const crossedTitle = '[centre][box=T[/centre]]Body[/box]'
    const crossedList = '[box=a][list][/box]\n[*]Body\n[*]End[/list]'
    const source = prefix + crossedTitle + '\n\n' + crossedList + '\n\n[notice]Last[/notice]'
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const before = residentSyntaxFor(tree.updateReader(EditedText.from(source)))!
    const start = source.indexOf('Same') + line.length * 440
    const brace = '[i]Same[/i]'
    const next = EditedText.replace(tree.sourceReader!, start, start + 4, brace) as EditedText
    const root = tree.applyChange({ start, end: start + 4, text: brace }, next)
    if (process.env.QUASAR_VALIDATE_TREES !== '1') expect(next.isMaterialized).toBe(false)
    expect(tree.lastStats?.reparseWindow?.end).toBeLessThan(start + 256)
    const retained = residentSyntaxFor(root)!
    expect(retained.pages.at(-1)!.page).toBe(before.pages.at(-1)!.page)
    expect(dump(root)).toBe(dump(fullOsuRoot(tree.source!, 'osu')))
    const changedSource = tree.source!
    const list = changedSource.indexOf('[list]')
    const editedAgain = tree.applyChange({ start: list, end: list + '[list]'.length, text: '[list=1]' })
    expect(dump(editedAgain)).toBe(dump(fullOsuRoot(tree.source!, 'osu')))
  })

  it('rebuilds the suffix when a new cross-box list leaves a different auto-close state', () => {
    const source = '[notice]First[/notice]\n\n[box=a][list]Title[/box]\n\nBody[/list]' +
      '\n\n[notice]Untouched[/notice]'.repeat(650)
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const before = residentSyntaxFor(tree.update(source))!
    const start = source.indexOf('Body')
    const root = tree.applyChange({ start, end: start, text: '[*]' })
    expect(dump(root)).toBe(dump(fullOsuRoot(tree.source!, 'osu')))
    expect(tree.lastStats?.globalPairingLex).toBe('window')
    expect(root.children.find(node => node.kind === 'list')?.green.leadingWidth).toBe(0)
    expect(tree.lastStats?.reparseWindow).toBeUndefined()
    expect(residentSyntaxFor(root)!.pages.at(-1)!.page).not.toBe(before.pages.at(-1)!.page)
  })

  it.each(['', '[code]force full pairing[/code]\n\n'])('keeps exact spelling when tokens normalize it (%s)', prefix => {
    const before = '[notatag =one]'
    const after = '[notatag=one ]'
    const source = prefix + '[box=Title]left ' + before + ' right[/box]\n\n[notice]Tail[/notice]'
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    tree.update(source)
    const start = source.indexOf(before)
    const root = tree.applyChange({ start, end: start + before.length, text: after })
    expect(dump(root)).toBe(dump(fullOsuRoot(source.replace(before, after), 'osu')))
    expect(root.findNodeAtOffset(start + 1)?.text).toBe(after)
  })

  it('patches prose inside attributed [url=...] in place via nested-text-leaf while rejecting bare [url]', () => {
    const renderer = new HTMLRenderer({ dialect: 'osu', theme: 'osu', lineHandles: true, textLeafIds: true })
    const lines = Array.from({ length: 40 }, (_, i) =>
      i === 20
        ? '[size=120][url=https://twitch.tv/user][color=#D4C5FF]Twitch[/color][/url][/size] | [url=https://osu.ppy.sh]osu![/url]'
        : `line ${i} [b]bold ${i}[/b]`,
    )
    const initial = `[centre]\n${lines.join('\n')}\n[/centre]\n\n[url]https://example.com[/url]`
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    const container = document.createElement('div')
    patchBlocksInto(container, tree.update(initial), { renderer, minWindowedBlocks: 0 })

    // Locate the live DOM <a> and Text node for "Twitch" before editing.
    const twitchAnchorBefore = container.querySelector('a[href="https://twitch.tv/user"]')!
    expect(twitchAnchorBefore).toBeTruthy()
    const twitchSpanBefore = twitchAnchorBefore.querySelector('[data-bb-leaf]')!
    const twitchTextBefore = twitchSpanBefore.firstChild!

    let reader: EditedText = EditedText.from(initial)
    let pos = initial.indexOf('Twitch') + 3
    for (const ch of 'XYZ') {
      const next = EditedText.replace(reader, pos, pos, ch) as EditedText
      const root = tree.applyChange({ start: pos, end: pos, text: ch }, next)
      if (process.env.QUASAR_VALIDATE_TREES !== '1') {
        expect(next.isMaterialized).toBe(false)
      }
      patchBlocksInto(container, root, { renderer, minWindowedBlocks: 0 })
      reader = next
      pos++
    }

    // Same live DOM anchor, leaf span, and Text node updated via replaceData.
    expect(container.querySelector('a[href="https://twitch.tv/user"]')).toBe(twitchAnchorBefore)
    expect(twitchAnchorBefore.querySelector('[data-bb-leaf]')).toBe(twitchSpanBefore)
    expect(twitchSpanBefore.firstChild).toBe(twitchTextBefore)
    expect(twitchTextBefore.textContent).toBe('TwiXYZtch')

    const afterProse = reader.toString()
    expect(dump(tree.root!)).toBe(dump(fullOsuRoot(afterProse, 'osu')))
    const full1 = document.createElement('div')
    full1.innerHTML = renderer.render(tree.root!)
    expect(canonical(container)).toBe(canonical(full1))

    // Bare [url]https://example.com[/url]: breaking its URL body must demote to literal text.
    const urlStart = afterProse.indexOf('https://example.com')
    const broken = afterProse.slice(0, urlStart) + 'not-a-url' + afterProse.slice(urlStart + 'https://example.com'.length)
    const root2 = tree.update(broken)
    expect(dump(root2)).toBe(dump(fullOsuRoot(broken, 'osu')))
    patchBlocksInto(container, root2, { renderer, minWindowedBlocks: 0 })
    const full2 = document.createElement('div')
    full2.innerHTML = renderer.render(root2)
    expect(canonical(container)).toBe(canonical(full2))
  })

  it('keeps OsuTokenStore synced across prose, structural tags, Enter, mid-tag bare [, and global [/box] re-pair without materializing EditedText', () => {
    const renderer = new HTMLRenderer({ dialect: 'osu', theme: 'osu', lineHandles: true, textLeafIds: true })
    // > 250 blocks (~3,000 tokens across multiple OsuTokenPages)
    const blocks = Array.from({ length: 260 }, (_, i) => {
      if (i === 130) {
        return `[box=Panel ${i}]\n${Array.from({ length: 36 }, (__, l) => `row ${l} [b]item[/b] [color=#61afef]ok[/color]`).join('\n')}\n[/box]`
      }
      if (i % 4 === 0) return `[quote=Author${i}]text [b]bold ${i}[/b] [color=#ff66ab]hi[/color][/quote]`
      if (i % 4 === 1) return `[url=https://example.com/${i}]link ${i}[/url] and [c]code ${i}[/c]`
      return `paragraph ${i} with [i]italic ${i}[/i] and [u]under ${i}[/u]`
    })
    const initial = blocks.join('\n\n')
    const tree = new OsuPreviewTree({ dialect: 'osu' })
    const container = document.createElement('div')
    patchBlocksInto(container, tree.update(initial), { renderer, minWindowedBlocks: 0 })

    let text = initial
    let reader = EditedText.from(initial)
    let pos = initial.indexOf('row 18 [b]item') + 'row 18 [b]it'.length

    const applyAndAssert = (start: number, end: number, insert: string, expectUnmaterialized: boolean, label: string) => {
      text = text.slice(0, start) + insert + text.slice(end)
      const next = EditedText.replace(reader, start, end, insert) as EditedText
      const root = tree.applyChange({ start, end, text: insert }, next)
      if (expectUnmaterialized && process.env.QUASAR_VALIDATE_TREES !== '1') {
        expect(next.isMaterialized, `${label}: should not materialize EditedText`).toBe(false)
      }
      expect(dump(root), label).toBe(dump(fullOsuRoot(text, 'osu')))
      expect(checkRedTree(root, { source: text, limit: 3 }), label).toEqual([])
      patchBlocksInto(container, root, { renderer, minWindowedBlocks: 0 })
      const full = document.createElement('div')
      full.innerHTML = renderer.render(root)
      expect(canonical(container), `${label}: DOM parity`).toBe(canonical(full))
      reader = next
    }

    // 1. Prose burst inside nested osu [box] -> [b]
    for (const ch of 'abc') {
      applyAndAssert(pos, pos, ch, true, `prose '${ch}'`)
      pos++
    }

    // 2. Character-by-character mid-tag typing of `[i]hi[/i]` (includes bare `[`, `[i`, `[/i`)
    for (const ch of '[i]hi[/i]') {
      applyAndAssert(pos, pos, ch, true, `mid-tag '${ch}'`)
      pos++
    }

    // 3. Structural `[b]dup[/b]` (same tag as 100+ existing `[b]` pairs across pages)
    applyAndAssert(pos, pos, '[b]dup[/b]', true, 'same-family [b]')
    pos += '[b]dup[/b]'.length

    // 4. Enter inside `[box]` next to inline text + osu newline-swallowing block insertion
    const row19End = text.indexOf('row 19 [b]item[/b] [color=#61afef]ok[/color]') + 'row 19 '.length
    applyAndAssert(row19End, row19End, '\n', true, 'enter inside box')

    // 5. Non-dotall `[c]` broken by newline (must demote `[c]`/`[/c]` to literal text)
    const cPos = text.indexOf('[c]code 1[/c]') + '[c]co'.length
    applyAndAssert(cPos, cPos, '\n', true, 'newline inside non-dotall [c]')

    // 6. Global fallback (`[/box]` orphan at EOF) must preserve RedSumTree & green ref sync
    //    so the VERY NEXT edit still adopts > 200 blocks!
    applyAndAssert(text.length, text.length, '\n\n[/box]', false, 'global orphan [/box]')
    expect(tree.root!.redTree).not.toBeNull()
    const nextProsePos = text.indexOf('paragraph 2 with ') + 'paragraph 2 with '.length
    applyAndAssert(nextProsePos, nextProsePos, 'Z', true, 'post-global-fallback edit')
    expect(tree.lastStats!.adopted).toBeGreaterThan(200)
  }, 60_000)
})
