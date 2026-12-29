import { describe, it, expect } from 'vitest'
import { createDocumentRevision } from '../VNext/DocumentRevision'
import { renderVNextDocumentHtml } from '../VNext/VNextRenderer'
import { exportVNextBBCode } from '../VNext/VNextExporter'
import { BLEND_MODES, blendHex, evaluateEffect, normalizeHex, parseEffectParams, stringifyEffectParams, GRADIENT_DEFAULTS, type EffectKind } from '../Utils/EffectMath'

const NAMED: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' }

/** The colour every visible letter ends up with, the nearest one winning like CSS does. */
function pageColors(src: string, folioMode = false): (string | null)[] {
  const r = createDocumentRevision(src)
  const html = renderVNextDocumentHtml(r.syntax, r.source, folioMode ? { folioMode } : {})
  const open: (string | null)[] = []
  const out: (string | null)[] = []
  for (const [token] of html.matchAll(/<[^>]*>|&\w+;|[^<]/g)) {
    if (token.startsWith('</')) open.pop()
    else if (token.startsWith('<')) {
      if (/^<br|\/>$/.test(token)) continue
      open.push(/style="[^"]*?(?<![-\w])color:\s*(#[0-9A-Fa-f]{6})/.exec(token)?.[1].toUpperCase() ?? open.at(-1) ?? null)
    } else if ((NAMED[token] ?? token).trim() && token !== '\u200B') out.push(open.at(-1) ?? null)
  }
  return out
}

function osuColors(src: string): (string | null)[] {
  const r = createDocumentRevision(src)
  const text = exportVNextBBCode(r.syntax, r.source, { target: 'osu' })
  expect(text, 'osu! deletes a [color] inside another').not.toMatch(/\[color=[^\]]*\](?:(?!\[\/color\]).)*\[color=/s)
  const out: (string | null)[] = []
  let now: string | null = null
  for (const [token] of text.matchAll(/\[\/?[a-z]+(?:=[^\]]*)?\]|./gsu)) {
    const color = /^\[color=(#[0-9A-Fa-f]{6})\]$/.exec(token)
    if (color) now = color[1].toUpperCase()
    else if (token === '[/color]') now = null
    else if (!/^\[.+\]$/.test(token) && token.trim()) out.push(now)
  }
  return out
}

/** What each letter should be, worked out layer by layer from the public pieces. */
function stacked(text: string, base: (string | null)[], layers: [EffectKind, string][]): (string | null)[] {
  let now = base
  for (const [kind, attr] of layers) {
    const { blend = 'normal', opacity = 1, ...alone } = parseEffectParams(attr)
    const own = evaluateEffect(text, kind, alone).flatMap((s) => [...s.text].map(() => s.color ?? null))
    now = now.map((below, i) => own[i] === null ? below : normalizeHex(blendHex(below ?? '#FFFFFF', own[i]!, blend, opacity)))
  }
  return now
}

const TEXT = 'hoshizora'
const BOTTOM = '#8EC9FF,#C9A2FF,#FF9EC7'

describe('one colour effect on top of another', () => {
  it.each(BLEND_MODES)('mixes with %s, the same on the page and in osu!', (blend) => {
    const top = `#FFF200,#FF7A90;blend=${blend};opacity=0.6`
    const src = `[gradient=${BOTTOM}][gradient=${top}]${TEXT}[/gradient][/gradient]`
    const want = stacked(TEXT, Array(9).fill(null), [['gradient', BOTTOM], ['gradient', top]])
    expect(pageColors(src)).toEqual(want)
    expect(pageColors(src, true)).toEqual(want)
    expect(osuColors(src)).toEqual(want)
  })

  it('stacks more than two, of any kind', () => {
    const rainbow = 'spread=360;blend=multiply;opacity=0.5'
    const top = '#FF52F0,#00FFC8;blend=screen;opacity=0.4'
    const src = `[gradient=${BOTTOM}][rainbow=${rainbow}][gradient=${top}]${TEXT}[/gradient][/rainbow][/gradient]`
    const want = stacked(TEXT, Array(9).fill(null), [['gradient', BOTTOM], ['rainbow', rainbow], ['gradient', top]])
    expect(pageColors(src)).toEqual(want)
    expect(osuColors(src)).toEqual(want)
  })

  it('lies on a [color], near or far, and on none of the colours outside it', () => {
    const top = '#FFF200,#FF7A90;blend=multiply'
    for (const [open, close, solid] of [
      ['[color=#8EC9FF]', '[/color]', '#8EC9FF'],
      ['[color=#8ef]', '[/color]', '#88EEFF'],
      ['[color=pink]', '[/color]', '#FFC0CB'],
      ['[color=#FF0000][b][color=#8EC9FF]', '[/color][/b][/color]', '#8EC9FF'],
      ['[gradient=#000000,#FF0000][color=#8EC9FF]', '[/color][/gradient]', '#8EC9FF'],
    ]) {
      const src = `${open}[gradient=${top}]${TEXT}[/gradient]${close}`
      const want = stacked(TEXT, Array(9).fill(solid), [['gradient', top]])
      expect(pageColors(src), src).toEqual(want)
      expect(osuColors(src), src).toEqual(want)
    }
  })

  it('covers only its own letters, and the ramp below goes on past it', () => {
    const src = `[gradient=${BOTTOM}]hos[gradient=#FFF200;opacity=0.5]hi[/gradient]zora[/gradient]`
    const below = stacked(TEXT, Array(9).fill(null), [['gradient', BOTTOM]])
    const want = below.map((c, i) => i === 3 || i === 4 ? normalizeHex(blendHex(c!, '#FFF200', 'normal', 0.5)) : c)
    expect(pageColors(src)).toEqual(want)
    expect(osuColors(src)).toEqual(want)
  })

  it('keeps bold, sizes and line breaks out of the maths', () => {
    const src = `[gradient=${BOTTOM}][grow=min=80;max=140][gradient=#FFF200,#FF7A90;blend=overlay]ho[b]shi[/b]\nzora[/gradient][/grow][/gradient]`
    const want = stacked(TEXT, Array(9).fill(null), [['gradient', BOTTOM], ['gradient', '#FFF200,#FF7A90;blend=overlay']])
    expect(pageColors(src)).toEqual(want)
    expect(osuColors(src)).toEqual(want)
  })

  it('shows what is below where it paints nothing', () => {
    const paint = 'cols=2;rows=1;pal=FF0000;map=1.'
    const below = pageColors(`[gradient=${BOTTOM}]${TEXT}[/gradient]`)
    const now = pageColors(`[gradient=${BOTTOM}][paint=${paint}]${TEXT}[/paint][/gradient]`)
    expect(now[0]).toBe('#FF0000')
    expect(now.at(-1)).toBe(below.at(-1))
  })

  it('leaves every document without layers as it was', () => {
    expect(pageColors(`[gradient=${BOTTOM}][gradient=#FFF200,#FF7A90]${TEXT}[/gradient][/gradient]`)).toEqual(pageColors(`[gradient=#FFF200,#FF7A90]${TEXT}[/gradient]`))
    expect(pageColors('[gradient=#FFF200,#FF7A90;opacity=0.6]ab[/gradient]')).toEqual(['#FFF200', '#FF7A90'])
    expect(pageColors('[gradient=#FFF200,#FF7A90;blend=multiply]ab[/gradient]')).toEqual(['#FFF200', '#FF7A90'])
  })
})

describe('the blend parameter', () => {
  it('reads any case, and drops a mode nobody knows', () => {
    expect(parseEffectParams('#A00000;blend=ColorDodge').blend).toBe('colorDodge')
    expect(parseEffectParams('#A00000;blend=glow').blend).toBeUndefined()
  })
  it('is only written when it changes something', () => {
    expect(stringifyEffectParams({ colors: ['#A00000'], blend: 'normal' }, GRADIENT_DEFAULTS)).toBe('#A00000')
    expect(stringifyEffectParams({ colors: ['#A00000'], blend: 'softLight', opacity: 0.5 }, GRADIENT_DEFAULTS)).toBe('#A00000;opacity=0.5;blend=softLight')
  })
})
