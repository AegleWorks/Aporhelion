import { describe, expect, it } from 'vitest'
import { scanVNextTokens, VNEXT_TOK_CLOSE, VNEXT_TOK_FLAG_HAS_UPPER, VNEXT_TOK_FLAG_RAW } from './VNextLexer'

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
})
