import { describe, expect, it } from 'vitest'
import { scanVNextTokens, VNEXT_TOK_CLOSE, VNEXT_TOK_FLAG_HAS_ATTR, VNEXT_TOK_FLAG_HAS_UPPER, VNEXT_TOK_FLAG_RAW, VNEXT_TOK_TEXT } from './VNextLexer'

describe('vNext lexer delimiter searches', () => {
  it('keeps original UTF-16 offsets for mixed-case code closers', () => {
    const source = 'İ[code]İ[/CoDe]x'
    const tokens = scanVNextTokens(source)
    expect(tokens.count).toBe(5)
    expect(tokens.flags[3]).toBe(VNEXT_TOK_FLAG_RAW | VNEXT_TOK_FLAG_HAS_UPPER)
    expect(source.slice(tokens.starts[3], tokens.ends[3])).toBe('[/CoDe]')
    expect(tokens.starts[4]).toBe(source.length - 1)
  })

  it('skips an immediate closer only in osu mode', () => {
    const source = '[code][/code]x[/CODE]'
    const osu = scanVNextTokens(source, { pairing: 'osu' })
    expect(source.slice(osu.starts[1], osu.ends[1])).toBe('[/code]x')
    expect(scanVNextTokens(source).kinds[1]).toBe(VNEXT_TOK_CLOSE)
  })

  it('continues recognizing valid tags after incomplete osu markup', () => {
    const prefix = '[code]'.repeat(2000) + '[/b'.repeat(2000)
    const tokens = scanVNextTokens(prefix + '[b]x[/b]' + '[url='.repeat(2000), { pairing: 'osu' })
    const close = tokens.starts.indexOf(prefix.length + 4)
    expect(tokens.kinds[close]).toBe(VNEXT_TOK_CLOSE)
  })

  it.each([
    ['quasar', '=https://e.test/a[b]'],
    ['osu', '=https://e.test/a[b'],
  ] as const)('preserves names, spans and delimiter behavior for %s', (pairing, urlAttr) => {
    const source = '[B][custom_2-Tag]😀[/custom_2-tag][/b][/b extra]\r\n' +
      '[box= [i]title[/i] ][url=https://e.test/a[b]]x[/url][/box]'
    const tokens = scanVNextTokens(source, { pairing })
    const tags = Array.from({ length: tokens.count }, (_, i) => ({
      width: tokens.ends[i] - tokens.starts[i],
      start: tokens.starts[i],
      tag: tokens.tagNameOf(tokens.tagIds[i]),
      attr: tokens.attrSlice(i),
      flags: tokens.flags[i],
    }))
    let nextStart = 0
    for (const { start, width } of tags) {
      expect(start).toBe(nextStart)
      nextStart += width
    }
    expect(nextStart).toBe(source.length)
    expect(tags.filter((t) => t.tag !== '').map(({ tag, attr, flags }) => [tag, attr, flags])).toEqual([
      ['b', '', VNEXT_TOK_FLAG_HAS_UPPER],
      ['custom_2-tag', '', VNEXT_TOK_FLAG_HAS_UPPER],
      ['custom_2-tag', '', 0],
      ['b', '', 0],
      ['box', '= [i]title[/i] ', VNEXT_TOK_FLAG_HAS_ATTR],
      ['url', urlAttr, VNEXT_TOK_FLAG_HAS_ATTR],
      ['url', '', 0],
      ['box', '', 0],
    ])
  })

  it('still asks a caller-supplied matcher about simple opening tags', () => {
    const source = '[b]no[i]yes[/i]'
    const starts: number[] = []
    const tokens = scanVNextTokens(source, {
      matchingBracket(from) {
        starts.push(from)
        return from === 0 ? -1 : source.indexOf(']', from)
      },
    })
    expect(starts).toEqual([0, source.indexOf('[i]')])
    expect(tokens.kinds[0]).toBe(VNEXT_TOK_TEXT)
    expect(tokens.ends[0]).toBe(1)
    expect(tokens.tagNameOf(tokens.tagIds[2])).toBe('i')
  })

  it('preserves long custom names and falls back to text for an unfinished tag at EOF', () => {
    const tag = 'a'.repeat(20) + 'B'
    const source = `[${tag}=color][${tag}]x[/${tag}][/[${tag}`
    const tokens = scanVNextTokens(source)
    expect(tokens.customTags).toEqual([tag.toLowerCase()])
    expect(tokens.attrSlice(0)).toBe('=color')
    expect(tokens.flags[1]).toBe(VNEXT_TOK_FLAG_HAS_UPPER)
    expect(tokens.kinds[3]).toBe(VNEXT_TOK_CLOSE)
    expect(tokens.flags[3]).toBe(VNEXT_TOK_FLAG_HAS_UPPER)
    expect(source.slice(tokens.starts[4])).toBe(`[/[${tag}`)
    expect(tokens.ends[tokens.count - 1]).toBe(source.length)
  })

  it.each(['[', '[/'])('treats a document-sized unfinished %s name as literal text', (prefix) => {
    const source = prefix + 'a'.repeat(500_000)
    const tokens = scanVNextTokens(source)
    expect(tokens.count).toBe(2)
    expect([...tokens.kinds.subarray(0, 2)]).toEqual([VNEXT_TOK_TEXT, VNEXT_TOK_TEXT])
    expect([...tokens.starts.subarray(0, 2)]).toEqual([0, 1])
    expect([...tokens.ends.subarray(0, 2)]).toEqual([1, source.length])
  })

})
