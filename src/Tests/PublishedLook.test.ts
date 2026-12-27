import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { exportVNextBBCode } from '../VNext/VNextExporter'
import { exportMiliastryToOsu, firstDifference, phpTrim, previewHTML, renderVNextOsuHtml, visibleLines, vNextMiliastryRevision, vNextOsuRevision } from './support/visibleLines'

/**
 * What the editor shows is what osu! publishes: a page written in Miliastry's
 * dialect draws the same lines as its export read back by osu!'s own rules.
 *
 * `PublishedLook.known.json` names the curated pages that still differ. It is a
 * ratchet, as in `OsuGoldens.test.ts`: a new page fails, and so does a listed
 * page that now matches. `UPDATE_PUBLISHED_LOOK_KNOWN=1` rewrites it.
 */

const DOCS = join(__dirname, '../../../../docs/ai')
const KNOWN_FILE = join(__dirname, 'PublishedLook.known.json')

/** The page's lines. An alignment inside the same alignment changes nothing on screen, and the export drops it. */
const linesOf = (html: string): string[] =>
  visibleLines(html).map((line) => {
    const cut = line.indexOf('|')
    if (cut < 0) return line
    let align = ''
    const boxes = line.slice(0, cut).split('>').filter((box) => {
      if (!box.startsWith('bbcode__align-')) return true
      if (box === align) return false
      align = box
      return true
    })
    return boxes.join('>') + line.slice(cut)
  })

const difference = (source: string): string | null => {
  const shown = linesOf(renderVNextOsuHtml(vNextMiliastryRevision(source)))
  const published = linesOf(previewHTML(exportMiliastryToOsu(source)))
  return shown.join('\n') === published.join('\n') ? null : firstDifference(shown, published)
}

describe('the editor shows what osu! publishes', () => {
  it.each([
    ['common tags', '[centre][b]Hi[/b] [i]there[/i][/centre]\n[heading]H[/heading]\ntext [url=https://osu.ppy.sh]link[/url]'],
    ['blocks', '[notice]\nn\n[/notice]\n\n[box=T]\nx\n[/box]\n[quote="Ana"]q[/quote]\nafter\n[list]\n[*]a\n[*]b\n[/list]\n[code]\nc\n[/code]'],
    ['an effect', '[gradient=#ff0000,#0000ff]Hola[/gradient] [rainbow]Hola[/rainbow] [grow]Hola[/grow]'],
    ['a tag left open before a block', '[b]a\n[notice]n[/notice]\nz'],
    ['a tag left open inside a block', '[notice][b]a[/notice]b'],
    ['blocks left open', '[centre]a\n[notice]b'],
    ['tags closed out of order', '[b]a[i]b[/b]c[/i]d'],
    ['blocks closed out of order', '[centre][box=t]x\n\n[/centre]\n\n[/box]\n\nend'],
    ['a value where osu! takes none', '[notice=#ff0000]n[/notice]\n[b=x]b[/b]'],
    ['a box with its title in a colour', '[box=Title:#ff4040]x[/box]\n[box=[b]T[/b] two:#ff4040]x[/box]'],
    ['a quote with no quotation marks', '[quote=Ana]q[/quote]'],
    ['an inline tag open across list items', '[list]\n[*]a[url=https://osu.ppy.sh]x[/url][i]y\n[/list]'],
  ])('%s', (_, source) => {
    expect(difference(source)).toBeNull()
  })
})

describe('export to osu! writes the pairs the editor shows', () => {
  it.each([
    ['[b]a', '[b]a[/b]'],
    ['[b]a[i]b[/b]c[/i]', '[b]a[i]b[/i][/b]c'],
    ['[box=T]a[b]c', '[box=T]a[b]c[/b][/box]'],
    ['[code]x', '[code]x[/code]'],
    ['[quote=Ana]x[/quote]', '[quote="Ana"]x[/quote]'],
    ['[notice=#f00]x[/notice]', '[notice]x[/notice]'],
    ['[b=x]a[/b]', '[b]a[/b]'],
    ['[box=T:#ff4040]x[/box]', '[box=[color=#ff4040]T[/color]]x[/box]'],
    ['[box=At 10:30]x[/box]', '[box=At 10:30]x[/box]'],
    ['[b]a[/b] and [/b]', '[b]a[/b] and [/b]'],
  ])('%s', (source, expected) => {
    expect(exportMiliastryToOsu(source)).toBe(expected)
  })

  it('leaves a page written with osu!\'s own rules as it was typed', () => {
    const source = '[b]a[i]b[/b]c[/i]\n[notice]open\n[quote=Ana]x[/quote]\n[box=T]y'
    const rev = vNextOsuRevision(source)
    expect(exportVNextBBCode(rev.syntax, rev.source, { target: 'osu', pairing: 'osu' })).toBe(source)
  })
})

const pages = ['gallery', 'gallery-osu', 'osu-cases'].flatMap((gallery) => {
  const dir = join(DOCS, gallery)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((file) => file.endsWith('.bbcode')).sort().map((file) => ({
    name: `${gallery}/${file}`,
    diff: difference(phpTrim(readFileSync(join(dir, file), 'utf8'))),
  }))
})

if (process.env.UPDATE_PUBLISHED_LOOK_KNOWN === '1') {
  writeFileSync(KNOWN_FILE, JSON.stringify(pages.filter((p) => p.diff !== null).map((p) => p.name), null, 2) + '\n')
}
const known: string[] = existsSync(KNOWN_FILE) ? JSON.parse(readFileSync(KNOWN_FILE, 'utf8')) : []

describe.skipIf(pages.length === 0)('curated pages show what osu! publishes', () => {
  it.each(pages)('$name', ({ name, diff }) => {
    if (diff !== null && !known.includes(name)) expect.fail(`${name} publishes something else:\n${diff}`)
    if (diff === null && known.includes(name)) expect.fail(`${name} matches now: take it off PublishedLook.known.json`)
  })
})
