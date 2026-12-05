import { describe, expect, it, vi } from 'vitest'
import { OsuPreviewTree } from '../Osu/OsuPreviewTree'
import { residentSyntaxFor } from '../Syntax/ResidentSyntax'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'

const crossings = '[size=150][b]pre[centre]inside[/centre]post[/b][/size]\n' +
  '[heading]Opening[notice]Crossed[/notice]tail[/heading]\n' +
  '[centre][box=Drawer]body[/centre]tail[/box]\n\n'
const links = 'Lead https://a.example/x[b]B[/b]TAIL https://b.example/y\n' +
  'https://a.example/x[/url][i]next[/i]tail\n\n'

describe('resident osu! HTML', () => {
  it('serializes cuts, crossed boxes and spanning autolinks without reading Red children', () => {
    const source = (crossings + links).repeat(80)
    const tree = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true })
    const root = tree.update(source)
    expect(residentSyntaxFor(root)).toBeDefined()
    const expected = new HTMLRenderer({ dialect: 'osu', idMode: 'none' }).render(root)
    const readRedChildren = vi.spyOn(root, 'children', 'get')
    try {
      const renderer = new HTMLRenderer({ dialect: 'osu', idMode: 'none', residentOsuMarkup: true })
      const actual = renderer.render(root)
      expect(actual).toBe(expected)
      expect(actual).toContain('<a href="https://a.example/x" rel="nofollow">https://a.example/x<strong>B</strong>TAIL</a>')
      expect(readRedChildren).not.toHaveBeenCalled()
    } finally { readRedChildren.mockRestore() }
  })

  it('emits rich titles, their claimed closers and contextual lists from rows', () => {
    const source = (crossings + '[box=[b]Rich title[/b]]body[/box]\n' +
      '[box=[color=#aa2233]T][color=#123456]x[/color]more[/box]\n' +
      '[centre][box=X[/centre]]body[/box]\n' +
      '[centre][box=X[/centre][centre]]A[/centre]B[/box]\n' +
      '[list=1]Title[box=x][*]one[/box][*]two[/list]\n' +
      '[list][color=#000000]\n[*]one[*]two[/color][/list]\n' +
      '[box=a][list=1][/box][box=b][list]\n[*]Body[/list][list]\n[*]End[/list][/box]\n' +
      '[b][list][*]one\n\n[*]two[/list][/b]\n\n').repeat(80)
    const root = new OsuPreviewTree({ dialect: 'osu', residentSyntax: true }).update(source)
    expect(residentSyntaxFor(root)).toBeDefined()
    const reference = new HTMLRenderer({ dialect: 'osu', idMode: 'none' }).render(root)
    const renderer = new HTMLRenderer({ dialect: 'osu', idMode: 'none', residentOsuMarkup: true })
    const readRedChildren = vi.spyOn(root, 'children', 'get')
    try {
      expect(renderer.render(root)).toBe(reference)
      expect(readRedChildren).not.toHaveBeenCalled()
    } finally { readRedChildren.mockRestore() }
  })
})
