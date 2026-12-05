import { describe, expect, it } from 'vitest'
import { parseBBCode } from '../BBCode/Parser'
import { parseNativeBBCode } from '../BBCode/NativeBBCodeSyntax'
import { frameIndex } from '../BBCode/FrameCheckpoints'
import type { GreenNode } from '../Syntax/GreenNode'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { compileBBCodePages, isPagedBBCode } from '../BBCode/BBCodePages'
import {
  compileNativeResidentSyntax, compileResidentSyntax, findResidentSyntaxRow, residentBlocks, residentNodeChain, residentSyntaxFor,
  captureResidentMove, residentOccurrenceId, restoreResidentMove, spliceResidentSyntax,
} from '../Syntax/ResidentSyntax'

describe('resident syntax', () => {
  it('moves a sealed occurrence under a new parent without confusing an identical copy', () => {
    const tag = '[b][i]Same[/i][/b]'
    const prefix = '[quote]Intro '
    const source = `${prefix}${tag}[/quote]\n\n[box=New]Here ${tag} after[/box]`
    const model = new BBCodeDocumentModel({ source, nativeSyntax: true, autoAnalyze: false })
    const start = prefix.length
    const move = captureResidentMove(model.redRoot!, start, start + tag.length)!
    const duplicate = captureResidentMove(model.redRoot!, source.lastIndexOf(tag), source.lastIndexOf(tag) + tag.length)!
    const id = residentOccurrenceId(move.syntax, move.row)
    expect(id).not.toBe(residentOccurrenceId(duplicate.syntax, duplicate.row))
    expect(restoreResidentMove(model.redRoot!, move, duplicate.start)).toBe(false)
    model.applyChange({ start, end: start + tag.length, text: '' })
    const destination = model.source.indexOf(' after')
    model.applyChange({ start: destination, end: destination, text: tag })
    expect(restoreResidentMove(model.redRoot!, move, destination)).toBe(true)
    const placed = captureResidentMove(model.redRoot!, destination, destination + tag.length)!
    const existing = captureResidentMove(model.redRoot!, destination - tag.length, destination)!
    expect(residentOccurrenceId(placed.syntax, placed.row)).toBe(id)
    expect(residentOccurrenceId(placed.syntax, placed.row + 2)).toBe(residentOccurrenceId(move.syntax, move.row + 2))
    expect(residentOccurrenceId(existing.syntax, existing.row)).not.toBe(id)
    expect(model.greenRoot!._hash).toBe(parseBBCode(model.source)._hash)
  })

  it.each(['quasar', 'osu'] as const)('emits the same tag rows, attributes and recovery checkpoints in %s pairing', pairing => {
    const source = (
      '[box=Title]\r\n[b]Hello [color=#ffffff]World[/b] Example[/color]\r\n[/box]\n\n' +
      '[list][*][i]😀[*]second[/i][/list][/list]\n' +
      '[b][/b][url=https://example.test][i]visible[/i][/url][url=x]árbol[/url]\n' +
      '[code][u]Code[/i]\r\n[/code][custom]literal[/custom]\n\n'
    ).repeat(80) + 'tail\ud800'
    const options = { dialect: 'osu' as const, pairing, frameCheckpoints: true }
    const { arena, root } = parseNativeBBCode(source, options)
    const expected = parseBBCode(source, options)
    function check(id: number, node: GreenNode): void {
      expect([arena.kind(id), arena.texts[id], arena.widths[id], arena.leading[id], arena.trailing[id],
        arena.sizes[id], arena.flags[id], arena.childCounts[id]]).toEqual([
        node.kind, node.text, node.width, node.leadingWidth, node.trailingWidth, node.nodeCount,
        node.syntaxFlags, node.childCount,
      ])
      const frame = frameIndex(node)
      const points = frame?.points
      expect(arena.frames.get(id)).toEqual(frame && {
        tag: frame.tag, points: points && Array.from({ length: points.count }, (_, i) => points.at(i)),
      })
      let i = arena.firstChild[id]
      for (const child of node.children) check(arena.children[i++], child)
    }
    check(root, expected)
    const native = compileNativeResidentSyntax(arena, root)
    const reference = compileResidentSyntax(expected)
    for (let offset = 0; offset < source.length; offset += 13) {
      expect(residentNodeChain(native, offset)).toEqual(residentNodeChain(reference, offset))
    }
  })

  it('keeps occurrences and resident buffers on both sides of an edit inside a tagged block', () => {
    const line = '[b]Same 😀[/b]\n'
    const source = '[quote]\n' + line.repeat(1600) + '[/quote]'
    const compiledPages = compileBBCodePages(source, 'miliastry', { residentSyntax: true })
    const model = new BBCodeDocumentModel({ source, compiledPages, autoAnalyze: false })
    const before = model.captureResidentRevision()!
    const start = source.indexOf('Same')
    const middle = start + 800 * line.length
    const last = source.lastIndexOf('Same')
    const leftId = model.redRoot!.findNodeAtOffset(start + 1)!.id
    const rightId = model.redRoot!.findNodeAtOffset(last + 1)!.id
    expect(leftId).not.toBe(rightId)
    model.applyChange({ start: middle + 1, end: middle + 2, text: 'different' })
    const after = model.captureResidentRevision()!
    const oldPages = new Set(before.syntax.pages.map(range => range.page))
    const shared = after.syntax.pages.filter(range => oldPages.has(range.page))
    expect(shared.length).toBeGreaterThan(before.syntax.pages.length - 3)
    expect(after.syntax.pages.at(-1)!.page).toBe(before.syntax.pages.at(-1)!.page)
    expect(model.redRoot!.findNodeAtOffset(start + 1)!.id).toBe(leftId)
    const delta = model.source.length - source.length
    expect(model.redRoot!.findNodeAtOffset(last + 1 + delta)!.id).toBe(rightId)
    const fresh = compileResidentSyntax(parseBBCode(model.source))
    for (let offset = 0; offset < model.source.length; offset += 5) {
      expect(residentNodeChain(after.syntax, offset)).toEqual(residentNodeChain(fresh, offset))
    }
  })

  it.each(['', '[quote]'])('reuses suffix pages after adding and removing a tag inside %s[box]', outer => {
    const line = 'Row 😀 [b]Same[/b] tail\r\n'
    const source = outer + '[box=Title]\r\n' + line.repeat(2600) + '[/box]' + (outer ? '[/quote]' : '') + '\n\nlast'
    const compiledPages = compileBBCodePages(source, 'miliastry', { residentSyntax: true })
    const model = new BBCodeDocumentModel({ source, compiledPages, autoAnalyze: false })
    const middle = source.indexOf('Same') + 1300 * line.length
    const insert = '[i]Same[/i]'
    const before = model.captureResidentRevision()!.syntax
    const distant = middle + 1000 * line.length
    const id = model.redRoot!.findNodeAtOffset(distant + 1)!.id
    const fullRows = (delta: number) => {
      const resident = model.captureResidentRevision()!.syntax
      const green = parseBBCode(model.source)
      const fresh = compileResidentSyntax(green)
      expect(model.lastReparsePath).toBe('incremental')
      expect(model.lastReparseWindow!.end - model.lastReparseWindow!.start).toBeLessThan(4096)
      expect(model.greenRoot!._hash).toBe(green._hash)
      expect(resident.rowCount).toBe(fresh.rowCount)
      expect(residentBlocks(resident, Infinity)).toEqual(residentBlocks(fresh, Infinity))
      for (let offset = 0; offset < model.source.length; offset++) {
        expect(residentNodeChain(resident, offset)).toEqual(residentNodeChain(fresh, offset))
      }
      const after = resident.pages.find(range => range.start > distant + delta)!
      const original = before.pages.find(range => range.page === after.page)
      expect(original?.firstRow).toBe(after.firstRow - (fresh.rowCount - before.rowCount))
      expect(model.redRoot!.findNodeAtOffset(distant + delta + 1)!.id).toBe(id)
      return resident
    }
    model.applyChange({ start: middle, end: middle + 4, text: insert })
    expect(model.source).toBe(source.slice(0, middle) + insert + source.slice(middle + 4))
    expect(fullRows(insert.length - 4).rowCount).toBe(before.rowCount + 1)
    model.applyChange({ start: middle, end: middle + insert.length, text: 'Same' })
    expect(model.source).toBe(source)
    expect(fullRows(0).rowCount).toBe(before.rowCount)
  })

  it('extends the repair when removing a closer changes the interpretation far inside a box', () => {
    const line = 'Row 😀 [b]Same[/b] tail\n'
    const left = '[box=Title]\n' + line.repeat(400) + '[i]first'
    const source = left + '[/i]\n' + line.repeat(900) + 'Distant anchor[/i]\n' + line.repeat(450) + '[/box]'
    const compiledPages = compileBBCodePages(source, 'miliastry', { residentSyntax: true })
    const model = new BBCodeDocumentModel({ source, compiledPages, autoAnalyze: false })
    const before = model.captureResidentRevision()!.syntax
    model.applyChange({ start: left.length, end: left.length + 4, text: '' })
    const full = new BBCodeDocumentModel({ source: model.source, autoAnalyze: false, incremental: false })
    expect(model.greenRoot!._hash).toBe(full.greenRoot!._hash)
    const witness = model.source.indexOf('Distant anchor') + 1
    const window = model.lastReparseWindow
    if (window) expect(window.end).toBeGreaterThan(witness)
    const resident = model.captureResidentRevision()?.syntax
    if (resident) {
      const fresh = compileResidentSyntax(full.greenRoot!)
      expect(residentNodeChain(resident, witness)).toEqual(residentNodeChain(fresh, witness))
      expect(residentNodeChain(resident, witness)).not.toEqual(residentNodeChain(before, witness + 4))
    } else {
      expect(model.lastReparsePath).toBe('full_rebuild')
    }
  })

  it.each([1, 2, 64, 256])('round-trips structural rows and UTF-16 positions with %i rows per page', pageSize => {
    const source = '[b]😀[i]text[/i][/b]\r\n[box=Title][list][*]x[*]y[/list][/box]\n[/b][b]still open'
    const root = parseBBCode(source)
    const snapshot = structuredClone(compileResidentSyntax(root, pageSize))
    const expected: { node: GreenNode; start: number }[] = []
    function walk(node: GreenNode, start: number) {
      expected.push({ node, start })
      let childStart = start + node.leadingWidth
      for (const child of node.children) {
        walk(child, childStart)
        childStart += child.width
      }
    }
    walk(root, 0)

    for (const { page, from, to, start: pageStart, firstRow } of snapshot.pages) {
      if ('literalWords' in page) throw new Error('Green encoding should produce columns')
      for (let slot = from; slot < to; slot++) {
        const { node, start } = expected[firstRow + slot - from]
        expect(snapshot.kinds[page.kinds[slot]]).toBe(node.kind)
        expect(pageStart + page.startDeltas[slot] - page.startDeltas[from]).toBe(start)
        expect(page.widths[slot]).toBe(node.width)
        expect(page.leadingWidths[slot]).toBe(node.leadingWidth)
        expect(page.trailingWidths[slot]).toBe(node.trailingWidth)
        expect(page.subtreeSizes[slot]).toBe(node.nodeCount)
        expect(page.flags[slot]).toBe(node.syntaxFlags)
      }
    }
    for (let offset = 0; offset < source.length; offset++) {
      let row = expected.length - 1
      while (row >= 0 && (expected[row].start > offset || offset >= expected[row].start + expected[row].node.width)) row--
      expect(findResidentSyntaxRow(snapshot, offset)).toBe(row)
    }
  })

  it('queries native literal pages from the same packed buffer as the Green projection', () => {
    const phrase = 'Árbol 😀 $token ]\r\n\r\nOtra línea\ry final\n'
    const source = '\r\n' + phrase.repeat(450) + 'fin\ud800'
    const packed = structuredClone(compileBBCodePages(source, 'miliastry', { residentSyntax: true })!)
    const packedSyntax = packed.residentSyntax!
    expect(packedSyntax.pages.length).toBeGreaterThan(20)
    for (const { page } of packedSyntax.pages.slice(1)) {
      if (!('literalWords' in page)) throw new Error('Expected a native literal page')
      expect(page.literalWords.buffer).toBe(packed.words.buffer)
    }

    const opened = new BBCodeDocumentModel({ source, compiledPages: packed, autoAnalyze: false })
    const created = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const reference = compileResidentSyntax(parseBBCode(source))
    for (const model of [created, opened]) {
      const root = model.redRoot!
      const resident = residentSyntaxFor(root)!
      expect(isPagedBBCode(root.green)).toBe(true)
      expect(root.redTree).not.toHaveProperty('realized')
      expect(resident.rowCount).toBe(reference.rowCount)
      expect(residentBlocks(resident, Infinity)).toEqual(residentBlocks(reference, Infinity))
      for (let offset = 0; offset < source.length; offset += 13) {
        expect(findResidentSyntaxRow(resident, offset)).toBe(findResidentSyntaxRow(reference, offset))
        expect(residentNodeChain(resident, offset)).toEqual(residentNodeChain(reference, offset))
      }
      expect(residentNodeChain(resident, source.length - 1)).toEqual(residentNodeChain(reference, source.length - 1))
      expect(root.redTree).not.toHaveProperty('realized')
    }
  })

  it('keeps native literal pages around a changed slice containing tags', () => {
    const paragraph = 'An unchanged paragraph with Unicode 😀.\n\n'
    const prefix = paragraph.repeat(190)
    const suffix = paragraph.repeat(290)
    const source = prefix + 'Old 😀\n\n' + suffix
    const replacement = prefix + '[b]New 🌊[/b]\n\n' + suffix
    const before = new BBCodeDocumentModel({ source, autoAnalyze: false }).captureResidentRevision()!
    const from = parseBBCode(prefix).childCount
    const green = parseBBCode(replacement)
    const edited = spliceResidentSyntax(before.syntax, before.green, green, { from, oldTo: from + 1, newTo: from + 1 })!
    const fresh = compileResidentSyntax(green)
    expect(edited.pages.at(-1)!.page).toBe(before.syntax.pages.at(-1)!.page)
    expect(edited.pages.some(({ page }) => 'literalWords' in page)).toBe(true)
    expect(residentBlocks(edited, Infinity)).toEqual(residentBlocks(fresh, Infinity))
    for (const offset of [0, prefix.length - 1, prefix.length, prefix.length + 7, prefix.length + 15, replacement.length - 1]) {
      expect(residentNodeChain(edited, offset)).toEqual(residentNodeChain(fresh, offset))
    }
  })

  it('returns no occurrence for offsets outside the source', () => {
    const empty = compileResidentSyntax(parseBBCode(''))
    const content = compileResidentSyntax(parseBBCode('a'))
    expect(findResidentSyntaxRow(empty, 0)).toBeUndefined()
    expect(findResidentSyntaxRow(content, -1)).toBeUndefined()
    expect(findResidentSyntaxRow(content, 0.5)).toBeUndefined()
    expect(findResidentSyntaxRow(content, 1)).toBeUndefined()
  })

  it.each([1, 8, 256])('reuses prefix and suffix pages when rows and offsets shift, with %i rows per page', pageSize => {
    const prefix = '[quote]First[/quote]\n\n'.repeat(90)
    const suffix = '[notice]Last 😀[/notice]\n\n'.repeat(90)
    const original = '[quote]Middle[/quote]'
    const replacement = '[quote][b]New 😀[/b][/quote][box=Extra][i]body[/i][/box]'
    const from = parseBBCode(prefix).childCount
    const oldRoot = parseBBCode(prefix + original + suffix)
    const root = parseBBCode(prefix + replacement + suffix)
    const before = compileResidentSyntax(oldRoot, pageSize)
    const after = spliceResidentSyntax(before, oldRoot, root, { from, oldTo: from + 1, newTo: from + 2 })!
    const full = compileResidentSyntax(root, pageSize)

    expect(after.pages[1].page).toBe(before.pages[1].page)
    expect(after.pages.at(-1)!.page).toBe(before.pages.at(-1)!.page)
    expect(after.pages.at(-1)!.firstRow - before.pages.at(-1)!.firstRow).toBe(root.nodeCount - oldRoot.nodeCount)
    expect(after.pages.at(-1)!.start - before.pages.at(-1)!.start).toBe(replacement.length - original.length)
    expect(residentBlocks(after, Infinity)).toEqual(residentBlocks(full, Infinity))
    for (let offset = 0; offset <= root.width; offset++) {
      expect(residentNodeChain(after, offset)).toEqual(residentNodeChain(full, offset))
    }

    const restored = spliceResidentSyntax(after, root, oldRoot, { from, oldTo: from + 2, newTo: from + 1 })!
    expect(restored.pages.at(-1)!.page).toBe(before.pages.at(-1)!.page)
    expect(residentBlocks(restored, Infinity)).toEqual(residentBlocks(before, Infinity))
  })

  it('drops the resident revision when the model has to rebuild from scratch', () => {
    const source = '[quote]Text[/quote]\n\n'.repeat(480)
    const model = new BBCodeDocumentModel({
      source, autoAnalyze: false, incremental: false, compiledPages: compileBBCodePages(source, 'miliastry', { residentSyntax: true }),
    })
    expect(residentSyntaxFor(model.redRoot!)).toBeDefined()
    model.applyChange({ start: 7, end: 11, text: 'New text' })
    expect(residentSyntaxFor(model.redRoot!)).toBeUndefined()
  })

  it('restores an immutable revision only in the model and grammar that produced it', () => {
    const source = '[quote][b]Text[/b][/quote]\n\n'.repeat(480)
    const compiledPages = compileBBCodePages(source, 'miliastry', { residentSyntax: true })
    const model = new BBCodeDocumentModel({ source, compiledPages, autoAnalyze: false })
    const revision = model.captureResidentRevision()!
    const another = new BBCodeDocumentModel({ source, compiledPages, autoAnalyze: false })
    expect(another.restoreResidentRevision(revision)).toBeUndefined()

    model.applyChange({ start: source.indexOf('Text'), end: source.indexOf('Text') + 4, text: 'Updated' })
    const red = model.restoreResidentRevision(revision)!
    expect(model.sourceReader).toBe(revision.source)
    expect(red.green).toBe(revision.green)
    expect(residentSyntaxFor(red)).toBe(revision.syntax)
    expect(red.redTree).toHaveProperty('green', revision.green.sumTree)
    expect(red.redTree).not.toHaveProperty('realized')

    model.tagRegistry.unregister('b')
    expect(model.captureResidentRevision()).toBeUndefined()
    expect(model.restoreResidentRevision(revision)).toBeUndefined()
    expect(model.redRoot).toBe(red)
  })
})
