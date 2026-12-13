/**
 * VNextLexer — decisions on malformed input.
 *
 * The lexer had no tests of its own, which is backwards: its whole job is to
 * make a defensible decision about garbage, and an editor's buffer is garbage
 * most of the time — half-typed tags, lone brackets, unclosed raw blocks. The
 * happy path was covered incidentally by every other suite; the states that
 * actually exercise it were covered by nothing.
 *
 * Two properties matter here beyond "it returns the right tokens":
 *
 *  - **Coverage.** Tokens must tile `[0..source.length)` with no gap and no
 *    overlap. The parser builds the partition invariant (point 14) on top of
 *    this, so a hole here becomes a hole in the tree.
 *  - **Case folding.** Tag names are lower-cased, and the fast path skips the
 *    allocation when there is nothing to fold. `[COLOR]` and `[color]` must
 *    stay indistinguishable to everything downstream.
 */
import { describe, it, expect } from 'vitest'
import { REFERENCE_DOCUMENT, REFERENCE_DOCUMENT_WITH_GRADIENT } from './referenceDocument'
import { scanVNextTokens, VNEXT_TOKEN_KINDS } from '../VNext/VNextLexer'

function brief(source: string): string[] {
  const buf = scanVNextTokens(source)
  return Array.from({ length: buf.count }, (_, i) => {
    const kind = VNEXT_TOKEN_KINDS[buf.kinds[i]]
    if (kind === 'open' || kind === 'close') {
      const attrs = buf.attrSlice(i)
      return `${kind}:${buf.tagNameOf(buf.tagIds[i])}${attrs ? `(${attrs})` : ''}`
    }
    return `${kind === 'newline' ? 'nl' : kind}:${JSON.stringify(source.slice(buf.starts[i], buf.ends[i]))}`
  })
}

function coverageGap(source: string): string | null {
  const buf = scanVNextTokens(source)
  let expected = 0
  for (let i = 0; i < buf.count; i++) {
    const start = buf.starts[i]
    const end = buf.ends[i]
    if (start !== expected || end <= start || end > source.length) {
      return `token en [${start}..${end}] pero se esperaba empezar en ${expected}`
    }
    expected = end
  }
  return expected === source.length ? null : `los tokens acaban en ${expected}, la fuente mide ${source.length}`
}

describe('VNextLexer', () => {
  describe('etiquetas válidas', () => {
    it('abre y cierra', () => {
      expect(brief('[b]x[/b]')).toEqual(['open:b', 'text:"x"', 'close:b'])
    })

    it('separa el nombre de los atributos', () => {
      expect(brief('[color=#FF0000]x[/color]'))
        .toEqual(['open:color(=#FF0000)', 'text:"x"', 'close:color'])
    })

    it('resuelve el `]` correcto con BBCode anidado en los atributos', () => {
      expect(brief('[box=[b]t[/b]]c[/box]'))
        .toEqual(['open:box(=[b]t[/b])', 'text:"c"', 'close:box'])
    })

    it('acepta `_` y `*` en el nombre', () => {
      expect(brief('[*]')).toEqual(['open:*'])
      expect(brief('[_custom]')).toEqual(['open:_custom'])
    })
  })

  describe('normalización de mayúsculas', () => {
    // El camino rápido evita `toLowerCase()` cuando no hay nada que plegar,
    // así que hay que comprobar las dos ramas.
    it('pliega el nombre pero NO los atributos', () => {
      expect(brief('[COLOR=#E8B04B]x[/COLOR]'))
        .toEqual(['open:color(=#E8B04B)', 'text:"x"', 'close:color'])
    })

    it('mayúsculas y minúsculas dan el mismo nombre', () => {
      for (const [a, b] of [['[B]', '[b]'], ['[/B]', '[/b]'], ['[BoX=1]', '[box=1]']]) {
        expect([a, brief(a)]).toEqual([a, brief(b).map(x => x)])
      }
    })

    it('un nombre mixto se pliega entero', () => {
      expect(brief('[SpOiLeRbOx]')).toEqual(['open:spoilerbox'])
    })
  })

  describe('sintaxis inválida → texto literal', () => {
    const cases: [string, string[]][] = [
      ['[', ['text:"["']],
      [']', ['text:"]"']],
      ['[]', ['text:"["', 'text:"]"']],
      ['[/]', ['text:"["', 'text:"/]"']],
      ['[ ]', ['text:"["', 'text:" ]"']],
      ['[=]', ['text:"["', 'text:"=]"']],
      ['[/has space]', ['text:"["', 'text:"/has space]"']],
      ['x[y', ['text:"x"', 'text:"["', 'text:"y"']],
    ]
    for (const [source, expected] of cases) {
      it(JSON.stringify(source), () => {
        expect(brief(source)).toEqual(expected)
      })
    }
  })

  describe('apertura y cierre NO son simétricos', () => {
    // Esto sorprende y es deliberado, así que queda fijado aquí.
    //
    // En una APERTURA el nombre es la tirada inicial de caracteres válidos y
    // todo lo demás pasa a ser atributos, por permisiva que quede la etiqueta.
    // En un CIERRE el nombre debe llenar el hueco entero.
    //
    // No es inofensivo por accidente: el parser convierte las etiquetas que no
    // conoce (`has`, `123`) en nodos `text`, así que el usuario ve lo que
    // escribió. Por eso nadie lo había notado.
    it('en apertura, lo que no es nombre se vuelve atributos', () => {
      expect(brief('[has space]')).toEqual(['open:has(space)'])
      expect(brief('[123+456]')).toEqual(['open:123(+456)'])
    })

    it('en cierre, el nombre debe llenar todo el hueco', () => {
      expect(brief('[/has space]')).toEqual(['text:"["', 'text:"/has space]"'])
      expect(brief('[/b x]')).toEqual(['text:"["', 'text:"/b x]"'])
    })
  })

  describe('saltos de línea', () => {
    it('emite \\r\\n como un solo token', () => {
      expect(brief('a\r\nb')).toEqual(['text:"a"', 'nl:"\\r\\n"', 'text:"b"'])
    })

    it('emite \\n y \\r sueltos por separado', () => {
      expect(brief('a\n\rb')).toEqual(['text:"a"', 'nl:"\\n"', 'nl:"\\r"', 'text:"b"'])
    })
  })

  describe('bloques raw', () => {
    it('el contenido de [code] es literal', () => {
      expect(brief('[code]raw [b]x[/b][/code]'))
        .toEqual(['open:code', 'text:"raw [b]x[/b]"', 'close:code'])
    })

    it('[c] NO es raw: sus etiquetas internas son etiquetas, como en osu!', () => {
      expect(brief('[c][i]y[/i][/c]')).toEqual(['open:c', 'open:i', 'text:"y"', 'close:i', 'close:c'])
    })

    it('un [c] sin cerrar no se traga el resto', () => {
      expect(brief('[c]resto [b]x[/b]')).toEqual(['open:c', 'text:"resto "', 'open:b', 'text:"x"', 'close:b'])
    })

    it('un [code] sin cerrar se traga el resto', () => {
      expect(brief('[code]resto [b]x')).toEqual(['open:code', 'text:"resto [b]x"'])
    })

    it('encuentra el cierre aunque difiera en mayúsculas', () => {
      // El source en minúsculas se calcula de forma perezosa; este es el único
      // caso que lo necesita, y por eso importa que siga funcionando.
      expect(brief('[code]x[/CODE]')).toEqual(['open:code', 'text:"x"', 'close:code'])
    })

    it('[code] vacío no emite token de texto', () => {
      expect(brief('[code][/code]')).toEqual(['open:code', 'close:code'])
    })
  })

  describe('los tokens cubren la fuente exactamente', () => {
    // Was two untracked `.milia` files read from disk; they vanished and took
    // seven tests with them. See `referenceDocument.ts`.
    const fixtures = {
      'reference document': REFERENCE_DOCUMENT,
      'reference document with gradient': REFERENCE_DOCUMENT_WITH_GRADIENT,
    }
    for (const [name, source] of Object.entries(fixtures)) {
      it(`fixture ${name}`, () => {
        expect(coverageGap(source)).toBeNull()
      })
    }

    const cases = [
      '', '[', ']', '[]', '[b]', '[/b]', '[b]x[/b]', '[[[[[[', ']]]]]]',
      '[code]x', '[code]x[/code]', '[c]x', 'a\r\nb', '\r', '\n\n\n',
      '[box=[b]t[/b]]c[/box]', '🎵[b]á€ñ[/b]🎵', '[has space]', '[/b x]',
    ]
    for (const source of cases) {
      it(JSON.stringify(source), () => {
        expect(coverageGap(source)).toBeNull()
      })
    }
  })

  describe('fuzz con semilla', () => {
    function mulberry32(seed: number): () => number {
      let a = seed >>> 0
      return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    const PIECES = [
      '[b]', '[/b]', '[COLOR=#FF0000]', '[/COLOR]', '[size=50]', '[', ']', '[[',
      ']]', '[/', '[]', '[/]', '[ ]', '[has space]', '[123+456]', '[_custom]',
      '[*]', '[code]', '[/code]', '[c]', '[/c]', '[box=[b]t[/b]]', 'texto',
      ' ', '\n', '\r\n', '🎵', 'á€ñ', '[b', 'b]', '[=]', '[b =x]',
    ]

    for (const seed of [1, 42, 1337, 0x5eed1a57]) {
      it(`semilla ${seed}: 2000 documentos se cubren enteros`, () => {
        const rnd = mulberry32(seed)
        for (let i = 0; i < 2000; i++) {
          const n = 1 + Math.floor(rnd() * 30)
          let source = ''
          for (let j = 0; j < n; j++) source += PIECES[Math.floor(rnd() * PIECES.length)]

          const gap = coverageGap(source)
          if (gap) throw new Error(`semilla ${seed} #${i}: ${gap}\n  src=${JSON.stringify(source)}`)
        }
      })
    }
  })
})

describe('scanVNextTokens — brackets nest only inside an attribute value', () => {
  // A stray `[word` before a real tag used to span to the balanced `]` and
  // swallow the tag into one unknown "tag", rendered as literal text. osu!
  // pairs the inner tag (measured with the parity harness on
  // docs/ai/examples/Mimiyu.bbc: `RGB [Lekker [color=#4ed9d4]L60[/color] …]`).
  const kinds = (src: string) => {
    const buf = scanVNextTokens(src)
    return Array.from({ length: buf.count }, (_, i) =>
      `${VNEXT_TOKEN_KINDS[buf.kinds[i]]}:${src.slice(buf.starts[i], buf.ends[i])}`)
  }

  it('a bracketed word before a tag leaves the tag a tag', () => {
    expect(kinds('a [Lekker [color=red]L60[/color]] z')).toEqual([
      'text:a ', 'text:[Lekker ', 'open:[color=red]', 'text:L60', 'close:[/color]', 'text:] z',
    ])
  })

  it('a value may still hold nested BBCode: rich box titles', () => {
    expect(kinds('[box=[b]Rico[/b] titulo]x[/box]')).toEqual([
      'open:[box=[b]Rico[/b] titulo]', 'text:x', 'close:[/box]',
    ])
    expect(kinds('[box =[b]R[/b]]x[/box]')[0]).toBe('open:[box =[b]R[/b]]')
  })

  it('attributes without brackets are untouched, `=` or not', () => {
    expect(kinds('[img round]u[/img]')[0]).toBe('open:[img round]')
    expect(kinds('[color=red]x[/color]')[0]).toBe('open:[color=red]')
  })
})
