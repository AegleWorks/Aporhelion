import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { REFERENCE_DOCUMENT } from './referenceDocument'
import type { RedNode } from '../Syntax/RedNode'
import { getBlockSplice } from '../Incremental/BlockSplice'
import { compileResidentSyntax, rememberResidentSyntax, residentSyntaxFor } from '../Syntax/ResidentSyntax'

/**
 * The incremental parser's contract, fuzzed: after every edit, the patched tree
 * is the tree a full parse of the same text builds — every node's kind, range
 * and text. Run over real-shaped documents (the 547 KB fixture's sections, the
 * reference document, list-heavy nesting), with edits biased towards tag
 * syntax, where the parser's guards and its candidate-window ladder do their
 * work.
 *
 * Each bug this has caught stays caught: a pending name whose span ended
 * exactly at a window's start (`PendingSpans.covers`), crossings born and
 * retired inside one window (`shifted`'s `born` spans), and a root paragraph
 * split across a window's edge (`paragraphSeam`).
 */

const FIXTURE = readFileSync(resolve(__dirname, '../../500KCharsTest'), 'utf8')
const LISTY = Array.from({ length: 12 }, (_, i) =>
  `[centre][list]\n[*]uno [b]${i}[/b]\n[*]dos\n[list=1]\n[*]a\n[*]b [color=red]c[/color]\n[/list]\n[*]tres\n[/list][/centre]\n`
  + '[box=T][list]\n[*]x\n[*]y\n[/list][/box]\n\n').join('\n')

const DOCS = [
  ...Array.from({ length: 6 }, (_, i) => FIXTURE.slice(i * 60_000, i * 60_000 + 12_000)),
  REFERENCE_DOCUMENT.repeat(3),
  LISTY,
]

const TOKENS = ['x', ' ', '\n', '\n\n', '[*]', '[list]', '[/list]', '[list=1]', '[b]', '[/b]', '[i]', '[/i]',
  '[color=red]', '[/color]', '[centre]', '[/centre]', '[box=T]', '[/box]', '[notice]', '[/notice]', '[', ']', '[/',
  '[size=150]', '[/size]', '[code]', '[/code]', '[quote]', '[/quote]', '[url=x]', '[/url]']

function dump(root: RedNode): string {
  const out: string[] = []
  const walk = (n: RedNode): void => {
    out.push(`${n.kind}@${n.range.start}-${n.range.end}${n.children.length === 0 ? `:${n.text}` : ''}`)
    n.children.forEach(walk)
  }
  walk(root)
  return out.join('|')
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

describe('incremental parser — differential fuzz against full parses', () => {
  it('retains diagnostics on untouched pages when an earlier edit moves their ranges', () => {
    const source = 'Plain editable paragraph for sparse diagnostic proof.\n\n'.repeat(1200) + '[zz]Warn[/zz]'
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    expect(model.analyze().diagnostics.items.map(item => item.code)).toEqual(['unknown-tag'])
    const anchor = model.redRoot!.findNodeAtOffset(source.lastIndexOf('[zz]'))!
    const previousId = anchor.id
    const at = Math.floor(source.length / 2)
    model.applyChange({ start: at, end: at, text: 'exact text' })
    const actual = model.analyze()
    const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
    const signature = (result: ReturnType<BBCodeDocumentModel['analyze']>) =>
      result.diagnostics.items.map(({ code, range, data }) => ({ code, range, data }))
    expect(actual.scope).toBe('window')
    expect(signature(actual)).toEqual(signature(fresh.analyze()))
    expect(model.redRoot!.findNodeAtOffset(model.source.lastIndexOf('[zz]'))?.id).toBe(previousId)
  })

  it.each([
    ['brackets', '[[]'.repeat(3400)],
    ['overflow', '[quote]'.repeat(1000) + 'x' + '[/quote]'.repeat(1000)],
  ])('resumes the ten edits in %s, retaining source ranges and exact syntax', (_name, source) => {
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false, maxUndo: 0 })
    for (let i = 0; i < 10; i++) {
      const at = Math.floor(model.source.length / 2) + i
      model.applyChange({ start: at, end: at, text: 'q' })
      expect(model.lastReparsePath).toBe('incremental')
      const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
      expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
      expect(model.greenRoot!._hash).toBe(fresh.greenRoot!._hash)
    }
    const outside = Math.floor(model.source.length * 0.8)
    model.applyChange({ start: outside, end: outside, text: '[code]\r\n' })
    const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
    expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
  })

  it('replays both sides of a large adjacent edit with the original nodes and exact offsets', () => {
    const paragraph = 'One literal paragraph with enough text.\n\n'
    const source = paragraph.repeat(600) + 'Tail'
    const at = paragraph.length * 100
    const length = paragraph.length * 250
    const reduced = source.slice(0, at) + source.slice(at + length)
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const original = model.greenRoot
    const originalSyntax = compileResidentSyntax(original!)
    rememberResidentSyntax(model.redRoot!, originalSyntax)
    const kept = model.redRoot!.childAt(1200)!
    const removed = model.redRoot!.childAt(450)!
    model.applyChange({ start: at, end: at + length, text: '' }, 'local', reduced)
    const smaller = model.greenRoot
    const smallerSyntax = residentSyntaxFor(model.redRoot!)
    expect(smallerSyntax).toBeDefined()
    for (let i = 0; i < 5; i++) {
      expect(model.replayKnownChange({ start: at, end: at, text: source.slice(at, at + length) }, 'X' + source.slice(1))).toBe(false)
      expect(model.replayKnownChange({ start: at, end: at, text: source.slice(at, at + length) }, source)).toBe(true)
      expect(model.greenRoot).toBe(original)
      expect(residentSyntaxFor(model.redRoot!)).toBe(originalSyntax)
      expect(model.redRoot!.childAt(450)).toBe(removed)
      expect(model.redRoot!.childAt(1200)).toBe(kept)
      expect(kept.range.start).toBe(paragraph.length * 400)
      expect(model.replayKnownChange({ start: at, end: at + length, text: '' }, reduced)).toBe(true)
      expect(model.greenRoot).toBe(smaller)
      expect(residentSyntaxFor(model.redRoot!)).toBe(smallerSyntax)
      expect(model.redRoot!.childAt(450)).toBe(kept)
      expect(kept.range.start).toBe(paragraph.length * 150)
    }
    const tailEdit = reduced.length - 2
    model.applyChange({ start: tailEdit, end: tailEdit + 1, text: 'Z' }, 'remote')
    const fragment = source.slice(at, at + length)
    model.applyChange({ start: at, end: at, text: fragment })
    expect(model.lastReparsePath).toBe('incremental')
    expect(model.redRoot!.childAt(450)?.green).toBe(removed.green)
    expect(model.source.endsWith('TaZl')).toBe(true)
    const fresh = new BBCodeDocumentModel({ source: model.source, incremental:false, autoAnalyze:false })
    expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
  })

  it('can graft the same compiled fragment twice with distinct Red identities', () => {
    const paragraph = 'An unchanged paragraph with literal text.\n\n'
    const model = new BBCodeDocumentModel({ source: paragraph.repeat(450) + 'Tail', autoAnalyze: false })
    const insertion = 'A separately compiled literal line.\n\n'.repeat(260)
    const first = paragraph.length * 80
    model.applyChange({ start: first, end: first, text: insertion })
    const probe = model.redRoot!.childAt(350)!
    const id = probe.id
    const second = paragraph.length * 310 + insertion.length
    model.applyChange({ start: second, end: second, text: insertion })
    const root = model.redRoot!
    expect(root.childAt(350)).toBe(probe)
    const duplicate = root.childAt(310 * 3 + 260 * 3 + 110)!
    expect(duplicate.green).toBe(probe.green)
    expect(duplicate.id).not.toBe(id)
    expect(duplicate.parent).toBe(root)
    const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
    expect(dump(root)).toBe(dump(fresh.redRoot!))
    // Editing a materialized boundary after the graft preserves other ranks.
    model.applyChange({ start: first + 5, end: first + 5, text: 'X' })
    expect(model.redRoot!.childAt(310 * 3 + 260 * 3 + 110)).toBe(duplicate)
  })
  it.each(['center', 'quote'])('resumes inside a wide %s and keeps the suffix after a large splice', (tag) => {
    const line = 'A line with literal text 😀\r\n'
    const opening = `[${tag}]`
    const model = new BBCodeDocumentModel({ source: opening + line.repeat(500) + `tail[/${tag}]`, autoAnalyze: false })
    const suffix = model.greenRoot!.childAt(0)!.childAt(900)
    const start = opening.length + line.length * 42 + 6
    const removed = model.source.slice(start, start + line.length * 280)
    for (const { end, text } of [
      { end: start + removed.length, text: '' },
      { end: start, text: removed },
      { end: start, text: '\n\nNew\r\n' },
    ]) {
      const previous = model.greenRoot
      model.applyChange({ start, end, text })
      expect(getBlockSplice(model.redRoot!, previous)?.children).toBeDefined()
      const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
      expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
      expect(model.greenRoot!.childAt(0)!.children).toContain(suffix)
    }
    model.applyChange({ start, end: start, text: '[code]' })
    const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
    expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
  })

  it('validates a batch before publishing one version and one exact event', () => {
    const source = 'Plain paragraph where offsets stay exact.\n\n'.repeat(300) + 'tail'
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const version = model.version
    const events: unknown[] = []
    model.events.on('document_changed', event => events.push(event))
    const changes = [{ start: 9005, end: 9006, text: 'two' }, { start: 500, end: 502, text: '1' }]
    const expected = changes.reduce((s, edit) => s.slice(0, edit.start) + edit.text + s.slice(edit.end), source)
    expect(model.applyChanges(changes, version - 1, 'local', expected)).toBe(false)
    expect(model.applyChanges(changes, version, 'local', expected.slice(1))).toBe(false)
    expect(model.applyChanges(changes, version, 'local', 'Z' + expected.slice(1))).toBe(false)
    expect(model.source).toBe(source)
    expect(events).toHaveLength(0)
    expect(model.applyChanges(changes, version, 'local', expected)).toBe(true)
    expect(model.version).toBe(version + 1)
    expect(events).toMatchObject([{ changes, source: expected, version: version + 1 }])
    const fresh = new BBCodeDocumentModel({ source: expected, incremental: false, autoAnalyze: false })
    expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
  })

  it('splices complete paragraphs at hard breaks without changing CRLF seams', () => {
    const paragraph = 'One paragraph with unchanged surrounding text.\r\n\r\n'
    const model = new BBCodeDocumentModel({ source: paragraph.repeat(450) + 'Tail', autoAnalyze: false })
    const start = paragraph.length * 80
    const paste = 'Other literal text.\n\r\n'.repeat(150)
    for (const { end, text } of [{ end: start, text: paste }, { end: start + paste.length, text: '' }]) {
      const previous = model.greenRoot
      model.applyChange({ start, end, text })
      expect(getBlockSplice(model.redRoot!, previous)).toMatchObject({ from: 240 })
      const fresh = new BBCodeDocumentModel({ source: model.source, incremental: false, autoAnalyze: false })
      expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
    }
  })
  it('handles offset edits across retained source pieces with the same UTF-16 tree as a full parse', () => {
    const initial = 'Before 😀 [b]bold[/b] after.\n\n'.repeat(330)
    let source = initial
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    for (let i = 0; i < 36; i++) {
      const start = (i * 337) % (source.length - 4)
      const end = start + i % 4
      const text = i % 5 === 0 ? '😀[b]' : 'x'
      model.applyChange({ start, end, text })
      source = source.slice(0, start) + text + source.slice(end)
    }
    expect(model.source).toBe(source)
    const fresh = new BBCodeDocumentModel({ source, incremental: false, autoAnalyze: false })
    expect(dump(model.redRoot!)).toBe(dump(fresh.redRoot!))
  })

  it.each(['miliastry', 'osu'] as const)('every patched tree is the full parse (%s)', (dialect) => {
    let incremental = 0
    let edits = 0
    for (let seed = 1; seed <= 150; seed++) {
      const rand = mulberry32(seed * 7919 + (dialect === 'osu' ? 1 : 0))
      let source = DOCS[Math.floor(rand() * DOCS.length)]
      const model = new BBCodeDocumentModel({ source, dialect, autoAnalyze: false })
      for (let step = 0; step < 6; step++) {
        const at = Math.floor(rand() * (source.length + 1))
        const del = rand() < 0.3 ? Math.floor(rand() * 6) : 0
        const ins = rand() < 0.85 ? TOKENS[Math.floor(rand() * TOKENS.length)] : ''
        source = source.slice(0, at) + ins + source.slice(at + del)
        model.applyTextUpdate(source)
        edits++
        if (model.lastReparsePath === 'incremental') incremental++
        const fresh = new BBCodeDocumentModel({ source, dialect, incremental: false, autoAnalyze: false })
        expect(dump(model.redRoot!), `seed ${seed} step ${step}: ${JSON.stringify({ at, del, ins })}`).toBe(dump(fresh.redRoot!))
      }
    }
    // Not vacuous: most edits really are splices.
    expect(incremental / edits).toBeGreaterThan(0.35) // measured: 0.46 (miliastry)
  })
})
