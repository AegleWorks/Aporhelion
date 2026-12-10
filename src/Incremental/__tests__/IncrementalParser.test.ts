import { describe, it, expect } from 'vitest'
import { BBCodeDocumentModel } from '../../BBCode/BBCodeDocumentModel'
import { GreenNode } from '../../Syntax/GreenNode'
import { IncrementalParser, type ReparseParseOptions } from '../IncrementalParser'
import { PendingOffsets } from '../PendingOffsets'

/**
 * The contract of an incremental reparse is not "it is fast" — it is "you
 * cannot tell". Every test here compares the incrementally updated tree
 * against a full rebuild of the same final text and demands they be identical,
 * because the failure mode of the old implementation was precisely a tree that
 * looked plausible and rendered wrong.
 *
 * Note that RedNode identity is deliberately NOT preserved: the red tree is
 * derived from the new green root, exactly as a full rebuild would derive it.
 * The previous implementation kept ids for untouched siblings by splicing red
 * nodes in place, which is also how it ended up with ranges that no longer
 * described the text. Nothing depends on those ids — `DOMMorpher` matches on
 * structure (`isEqualNode`), not on `data-node-id`.
 */

/** First structural difference between two green trees, or null if identical. */
function firstDiff(a: GreenNode, b: GreenNode, path = a.kind): string | null {
  if (a.kind !== b.kind) return `${path}: kind ${a.kind} vs ${b.kind}`
  if (a.text !== b.text) return `${path}: text ${JSON.stringify(a.text)} vs ${JSON.stringify(b.text)}`
  if (a.width !== b.width) return `${path}: width ${a.width} vs ${b.width}`
  if (a.leadingWidth !== b.leadingWidth || a.trailingWidth !== b.trailingWidth) {
    return `${path}: widths ${a.leadingWidth}/${a.trailingWidth} vs ${b.leadingWidth}/${b.trailingWidth}`
  }
  if (a.children.length !== b.children.length) {
    return `${path}: ${a.children.length} children vs ${b.children.length}`
  }
  for (let i = 0; i < a.children.length; i++) {
    const child = a.children[i] as GreenNode
    const d = firstDiff(child, b.children[i] as GreenNode, `${path}/${child.kind}[${i}]`)
    if (d) return d
  }
  return null
}

/**
 * Apply `edits` incrementally and assert the result matches a full rebuild.
 *
 * The size thresholds are lifted so these documents stay short and readable:
 * they are performance tuning, and what is under test here is the splice.
 */
function expectMatchesRebuild(source: string, edits: string[]): BBCodeDocumentModel {
  const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
  ;(model as { incrementalParser: IncrementalParser }).incrementalParser =
    new IncrementalParser({ minSourceLength: 0, maxRegionFraction: 1 })
  for (const text of edits) model.applyTextUpdate(text)

  const final = edits[edits.length - 1]
  const truth = new BBCodeDocumentModel({ source: final, autoAnalyze: false })

  expect(firstDiff(model.greenRoot!, truth.greenRoot!)).toBeNull()
  // The red tree must describe the same text as the green one it came from.
  expect(model.redRoot!.range).toEqual({ start: 0, end: final.length })
  return model
}

describe('IncrementalParser', () => {
  it('resumes a large paste from the exact root state and reuses the suffix when it converges', () => {
    class MeasuredModel extends BBCodeDocumentModel {
      restarted = false
      protected parseToGreen(source: string, options?: ReparseParseOptions): GreenNode {
        if (options?.checkpoint) this.restarted = true
        return super.parseToGreen(source, options)
      }
    }
    let prefix = '[b][i]crossed[/b]\n\n' + 'first paragraph\n\n'.repeat(400)
    const suffix = 'last paragraph\n\n'.repeat(400) + '[/i]'
    const model = new MeasuredModel({ source: prefix + suffix, autoAnalyze: false })
    const lastId = model.redRoot!.childAt(model.redRoot!.childCount - 1)!.id
    model.applyChange({ start: 301, end: 301, text: 'Z' })
    prefix = prefix.slice(0, 301) + 'Z' + prefix.slice(301)
    const paste = '[quote]new block[/quote]\n\n'.repeat(60)
    const after = prefix + paste + suffix
    model.applyChange({ start: prefix.length, end: prefix.length, text: paste })

    expect(model.restarted).toBe(true)
    expect(model.lastReparsePath).toBe('incremental')
    expect(model.redRoot!.childAt(model.redRoot!.childCount - 1)!.id).toBe(lastId)
    expect(firstDiff(model.greenRoot!, new BBCodeDocumentModel({ source: after, autoAnalyze: false }).greenRoot!)).toBeNull()

    // This time the inserted closer spends the pending italic name. A cached
    // suffix would wrongly discard its own closer instead of showing it.
    const consuming = '[/i]' + paste
    const changedState = prefix + consuming + suffix
    model.applyChange({ start: prefix.length, end: prefix.length + paste.length, text: consuming })
    expect(firstDiff(model.greenRoot!, new BBCodeDocumentModel({ source: changedState, autoAnalyze: false }).greenRoot!)).toBeNull()
  })

  it('keeps pending tag offsets ordered through repeated splits and compaction', () => {
    const offsets = Array.from({ length: 128 }, (_, i) => i * 4)
    const initial = PendingOffsets.fromOffsets(new Map([['b', offsets]]))
    let pending = initial
    let expected = offsets
    for (let i = 0; i < 64; i++) {
      const start = i * 5
      const end = start + 1
      const inserted = [start, start + 1]
      pending = pending.replace(start, end, 1, new Map([['b', inserted]]))
      expected = expected.filter(offset => offset < start)
        .concat(inserted, expected.filter(offset => offset >= end).map(offset => offset + 1))
    }
    for (let offset = 0; offset <= 580; offset++) {
      expect(pending.firstAtOrAfter('b', offset)).toBe(expected.find(value => value >= offset) ?? -1)
    }
    expect(initial.firstAtOrAfter('b', 13)).toBe(16)
  })

  it('reparses only the affected container', () => {
    const source = '[quote]Hello[/quote][box]World[/box]'
    const model = expectMatchesRebuild(source, ['[quote]Hello![/quote][box]World[/box]'])

    expect(model.lastReparsePath).toBe('incremental')
    const quote = model.redRoot!.children.find(c => c.kind === 'quote')!
    expect(quote.children[0].text).toContain('Hello!')
  })

  it('shifts the ranges of everything after the edit', () => {
    // The defect this pins: siblings and ancestors used to keep stale ranges.
    const model = expectMatchesRebuild(
      '[quote]ab[/quote][box]cd[/box]',
      ['[quote]abXYZ[/quote][box]cd[/box]'],
    )

    expect(model.lastReparsePath).toBe('incremental')
    const box = model.redRoot!.children.find(c => c.kind === 'box')!
    // '[quote]abXYZ[/quote]' is 20 chars, so [box] must start at 20, not 17.
    expect(box.range.start).toBe(20)
  })

  it('keeps green and red describing the same tree', () => {
    // `reparse` used to return the OLD green root while returning a NEW red
    // one, leaving the model permanently desynchronised.
    const model = expectMatchesRebuild('[notice]uno[/notice]', ['[notice]uno dos[/notice]'])

    expect(model.greenRoot).toBe(model.redRoot!.green)
    expect(model.greenRoot!.width).toBe('[notice]uno dos[/notice]'.length)
  })

  it('survives a long sequence of edits in the same container', () => {
    const base = '[centre][b]hola[/b] mundo[/centre]'
    const edits: string[] = []
    let text = base
    for (const ch of 'abcdefghij') {
      text = text.slice(0, 15) + ch + text.slice(15)
      edits.push(text)
    }
    const model = expectMatchesRebuild(base, edits)
    expect(model.lastReparsePath).toBe('incremental')
  })

  describe('edita a nivel de raíz sin caer a rebuild', () => {
    // Escribir al final de un post es la posición de caret más común que hay, y
    // durante mucho tiempo fue la que peor se comportaba: ningún contenedor de
    // bloque la envolvía, así que cada pulsación reconstruía el documento
    // entero. Con la ventana de hermanos, el padre es el propio `document`.
    it('añadir al final', () => {
      const model = expectMatchesRebuild('[quote]hola[/quote]', ['[quote]hola[/quote]cola'])
      expect(model.lastReparsePath).toBe('incremental')
    })

    it('escribir dentro de un párrafo suelto', () => {
      const model = expectMatchesRebuild(
        'primer parrafo\n\nsegundo parrafo',
        ['primer parrafo\n\nsegundo parrafoX'],
      )
      expect(model.lastReparsePath).toBe('incremental')
    })

    it('una línea en blanco nueva PARTE el párrafo', () => {
      // El caso que obliga a que `paragraph` sea opaco: la división solo es
      // visible reparseando a nivel de raíz, no dentro del párrafo.
      expectMatchesRebuild('uno dos tres', ['uno\n\ndos tres'])
    })

    it('borrar la línea en blanco FUNDE los párrafos', () => {
      // El caso que obliga a ensanchar la ventana: el cambio solo toca el nodo
      // de en medio, y la fusión ocurre entre sus dos vecinos.
      expectMatchesRebuild('uno\n\ndos', ['uno\ndos', 'unodos'])
    })
  })

  it('handles deletions as well as insertions', () => {
    expectMatchesRebuild('[quote]abcdefgh[/quote]tail', [
      '[quote]abcdefg[/quote]tail',
      '[quote]abcdef[/quote]tail',
      '[quote]abc[/quote]tail',
    ])
  })

  describe('declines to splice when it cannot be sure', () => {
    const cases: [string, string, string][] = [
      // A nested container of the same kind would steal the closing delimiter.
      ['un [centre] anidado', '[centre]hola[/centre]', '[centre]ho[centre]la[/centre]'],
      // A half-typed tag whose bracket a `]` after the region would pair.
      ['un [ a medias que un ] posterior empareja', '[quote]hola[/quote]]', '[quote]ho[la[/quote]]'],
      // An unclosed [code] would swallow past the region.
      ['un [code] sin cerrar', '[quote]hola[/quote]', '[quote]ho[code]la[/quote]'],
    ]

    for (const [name, source, edited] of cases) {
      it(name, () => {
        const model = expectMatchesRebuild(source, [edited])
        // The narrow window is declined. The candidate ladder may then find a
        // wider one that stands on its own — here, the whole outer container,
        // delimiters included — or rebuild; never splice the narrow one.
        if (model.lastReparsePath === 'incremental') {
          expect(model.lastReparseWindow).toEqual({ start: 0, end: edited.length })
        } else {
          expect(model.lastReparseFallbackReason).not.toBeNull()
        }
      })
    }

    it('a half-typed `[` that nothing after the window can pair splices narrowly', () => {
      // No `]` after the window closes anything before it, so the `[` is bare
      // in the full parse too.
      const model = expectMatchesRebuild('[quote]hola[/quote]', ['[quote]ho[la[/quote]'])
      expect(model.lastReparsePath).toBe('incremental')
      expect(model.lastReparseWindow).toEqual({ start: 7, end: 12 })
    })

    it('a stray closer of a KNOWN tag after an auto-close elsewhere: the full parse discards it', () => {
      // `[/quote]` auto-closes the inner `[b]`; the `[/b]` typed two blocks
      // later is a `discarded_tag` in a full parse (invisible, not exported)
      // but plain text in a window that never saw the `[quote]`. Found by
      // the differential; pinned here.
      const filler = Array.from({ length: 40 }, (_, i) => `relleno ${i}`).join('\n') + '\n\n'
      const base = filler + '[quote][b]x[/quote]\n\ny\n\n' + filler
      const at = base.indexOf('\n\ny\n\n') + 3
      const model = expectMatchesRebuild(base, [base.slice(0, at) + '[/b]' + base.slice(at)])
      expect(model.lastReparsePath).toBe('full_rebuild')
      expect(model.lastReparseFallbackReason).toBe('region-not-isolated')
      const kinds: string[] = []
      model.redRoot!.walk(n => { kinds.push(n.kind) })
      expect(kinds).toContain('discarded_tag')
    })

    it('a stray closer of an UNKNOWN tag is text either way and stays windowed', () => {
      const filler = Array.from({ length: 40 }, (_, i) => `relleno ${i}`).join('\n') + '\n\n'
      const base = filler + '[quote][b]x[/quote]\n\ny\n\n' + filler
      const at = base.indexOf('\n\ny\n\n') + 3
      const model = expectMatchesRebuild(base, [base.slice(0, at) + '[/bold]' + base.slice(at)])
      expect(model.lastReparsePath).toBe('incremental')
    })

    it('an edit that undoes a crossing INSIDE the window changes a [/b] outside it', () => {
      // The leak the bracket differential found, minimised. `[/notice]`
      // overtakes the `[b]`, which leaves `b` pending in the parser's
      // `autoClosed`; the `[/b]` two blocks down is therefore a
      // `discarded_tag` — invisible, not exported. Closing the `[b]` by hand
      // retires the pending name, and that `[/b]` becomes visible text. It
      // sits outside the window, so the splice would have adopted the stale
      // `discarded_tag` and the document would render a tag the author
      // deleted. Against the old guard this test fails with
      // `kind discarded_tag vs text`.
      const filler = 'relleno de relleno\n\n'
      const base = filler + '[notice]a[b]b[/notice]c\n\n' + filler + '[/b]\n\n' + filler
      const at = base.indexOf('b[/notice]') + 1
      const edited = base.slice(0, at) + '[/b]' + base.slice(at)
      const model = expectMatchesRebuild(base, [edited])
      // The narrow window is still turned down (it would adopt the stale
      // tag); the candidate ladder then widens it until the `[/b]` outside is
      // INSIDE the re-parsed region, instead of rebuilding the document.
      expect(model.lastReparsePath).toBe('incremental')
      const strayAt = edited.lastIndexOf('[/b]')
      expect(model.lastReparseWindow!.start).toBeLessThanOrEqual(strayAt)
      expect(model.lastReparseWindow!.end).toBeGreaterThan(strayAt)
    })

    it('an untouched crossing in the window is not a reason to rebuild', () => {
      // The check compares the window's effect on `autoClosed` before and
      // after; a crossing that both sides share cancels out, so a document
      // with crossed tags still edits incrementally.
      const filler = 'relleno de relleno\n\n'
      const base = filler + '[notice]a[b]b[/notice]c\n\n' + filler + '[/b]\n\n' + filler
      const at = base.indexOf('[/notice]c') + '[/notice]'.length
      const model = expectMatchesRebuild(base, [base.slice(0, at) + 'XYZ' + base.slice(at)])
      expect(model.lastReparsePath).toBe('incremental')
    })

    it('a stray closer inside [code] is content, not a reason to rebuild', () => {
      const filler = Array.from({ length: 40 }, (_, i) => `relleno ${i}`).join('\n') + '\n\n'
      const base = filler + '[code][/b][/code]\n\ny\n\n' + filler
      const at = base.indexOf('\n\ny\n\n') + 3
      const model = expectMatchesRebuild(base, [base.slice(0, at) + 'z' + base.slice(at)])
      expect(model.lastReparsePath).toBe('incremental')
    })
  })

  describe('the bracket boundary check', () => {
    // The check used to scan the whole prefix on every keystroke. It now
    // reads an index that is carried across edits, so the question here is
    // twofold: does it still say exactly what the scan said (the differential
    // below, on documents full of stray brackets, where the answer flips
    // often), and does it read only a bounded slice of text (the last test).
    function mulberry32(seed: number): () => number {
      let a = seed >>> 0
      return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    it('differential over 400 bracket-heavy edits: incremental tree == rebuild', () => {
      const rand = mulberry32(0xb4ac)
      const pieces = ['hola', ' ', '\n', '\n\n', '[b]', '[/b]', '[i]', '[/i]', '[', ']', '[color=red]', '[/color]', '[notice]', '[/notice]', '[quote]', '[/quote]']
      let src = ''
      for (let i = 0; i < 1200; i++) src += pieces[Math.floor(rand() * pieces.length)]
      const model = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
      let incremental = 0
      for (let edit = 0; edit < 400; edit++) {
        const pos = Math.floor(rand() * (src.length + 1))
        const next = rand() < 0.65
          ? src.slice(0, pos) + pieces[Math.floor(rand() * pieces.length)] + src.slice(pos)
          : src.slice(0, pos) + src.slice(Math.min(src.length, pos + 1 + Math.floor(rand() * 4)))
        model.applyTextUpdate(next)
        src = next
        if (model.lastReparsePath === 'incremental') incremental++
        const truth = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
        expect(firstDiff(model.greenRoot!, truth.greenRoot!), `edit ${edit}`).toBeNull()
      }
      // The guard must not have become a blanket rebuild. The bar is low
      // because this document is deliberately the worst case there is: an
      // eighth of it is bare `[` and `]`, so most edits have a genuinely
      // unmatched `[` somewhere before their window and CANNOT be spliced.
      // What a real document does is pinned by the 500 KB battery instead;
      // this one is here for the differential, and the count only guards
      // against the guard collapsing to "never".
      //
      // Measured split: 298 `open-bracket-before`, 81 `region-not-isolated`,
      // 17 `region-too-large`, 4 incremental. It was 254 / 107 / 0 / 37 until
      // the lexer stopped spanning `[word [tag]…]` as one unknown tag (see
      // `attributeMayNest`): in this bracket soup those spans are now real
      // tags, which moves where windows start. On the 65 real documents of
      // the parity corpus the same typing bursts go 972 → 891 incremental of
      // 2 880 edits on documents above the incremental threshold (the 547 KB
      // fixture unchanged), bought for a preview that shows what osu! shows.
      expect(incremental).toBeGreaterThan(3)
    })

    it('reads a bounded slice of the prefix, wherever the caret is', () => {
      let src = Array.from({ length: 4000 }, (_, i) => `linea ${i} con [b]negrita[/b] y [i]cursiva[/i]`).join('\n')
      const model = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
      const parser = model.incrementalParser
      // At the very end, then in the middle, then at the start.
      for (const at of [src.length, Math.floor(src.length / 2), 0]) {
        const next = src.slice(0, at) + 'x' + src.slice(at)
        model.applyTextUpdate(next)
        src = next
        expect(model.lastReparsePath).toBe('incremental')
        expect(parser.lastBoundaryScan).toBeLessThanOrEqual(8192)
      }
      expect(model.redRoot!.range.end).toBe(src.length)
    })
  })

  describe('the window ladder and its guards (found by the differential fuzz, minimised)', () => {
    it('typing in a list item splices: an item left open is closed by the next [*]', () => {
      const items = Array.from({ length: 40 }, (_, i) => `[*]elemento ${i} con algo de texto`).join('\n')
      const base = `[list]\n${items}\n[/list]\n`
      const at = base.indexOf('elemento 20') + 'elemento'.length
      const model = expectMatchesRebuild(base, [base.slice(0, at) + 'X' + base.slice(at)])
      expect(model.lastReparsePath).toBe('incremental')
      // Only the items around the caret went back through the parser.
      expect(model.lastReparseWindow!.end - model.lastReparseWindow!.start).toBeLessThan(200)
    })

    it('a space typed inside a closing tag splices: its bare `[` is decided by a `]` in the window', () => {
      const para = Array.from({ length: 30 }, (_, i) => `[color=#FF94C4]${i}[/color]`).join('')
      const base = `${para}\n\n${para}\n`
      const at = base.indexOf('[/color]', 200) + '[/col'.length
      const model = expectMatchesRebuild(base, [base.slice(0, at) + ' ' + base.slice(at)])
      expect(model.lastReparsePath).toBe('incremental')
    })

    it('a name pending since exactly the window start is pending there (covers is end-inclusive)', () => {
      // `[/color]` auto-closes `[size=]`, and the `[/size]` right after it
      // retires that name at the very offset it became pending. A window
      // starting there used to see an empty span and keep the `[/size]` as
      // visible text; the full parse discards it.
      const base = '[box][color=][size=][/color][/size][s'
      expectMatchesRebuild(base, [base.slice(0, 35) + '[/code]' + base.slice(37)])
    })

    it('a root paragraph is never split across a window edge', () => {
      // `[/notice]` typed so that a notice's tail becomes loose text right
      // before a paragraph outside a climbed window: the full parse merges them.
      const base = ' March[/url]\n[/box][/notice]\n[box][box=][/box][notice][box][/box][/box][/notice]/'
      expectMatchesRebuild(base, [base.slice(0, 54) + '[/notice]' + base.slice(54)])
    })
  })

  describe('a stray `[` before the window (open-bracket-before)', () => {
    /** Rebuilt, or re-parsed from a window that holds the `[` itself. */
    const expectReparsedFrom = (model: BBCodeDocumentModel, bracket: number): void => {
      if (model.lastReparsePath === 'incremental') expect(model.lastReparseWindow!.start).toBeLessThanOrEqual(bracket)
    }

    // One unpaired `[` near the top — prose, a half-typed tag — left the
    // bracket depth above 0 for the rest of the document, and every edit
    // after it rebuilt everything.
    const blocks = Array.from({ length: 30 }, (_, i) => `[b]bloque ${i}[/b] con [color=red]texto[/color]`).join('\n\n')
    const base = `Nota [sic: sin cerrar\n\n${blocks}\n`

    it('typing far after it splices', () => {
      const at = base.indexOf('bloque 20') + 'bloque'.length
      const model = expectMatchesRebuild(base, [base.slice(0, at) + 'X' + base.slice(at)])
      expect(model.lastReparsePath).toBe('incremental')
      expect(model.lastReparseWindow!.start).toBeGreaterThan(base.indexOf('bloque 19'))
    })

    it('a `]` typed after it pairs it, and the tree says so', () => {
      // The new `]` closes `[sic…` into one bracketed run: the text before
      // the window changes meaning, which no window after it can express.
      const at = base.indexOf('bloque 20')
      const model = expectMatchesRebuild(base, [base.slice(0, at) + ']' + base.slice(at)])
      expectReparsedFrom(model, base.indexOf('[sic'))
    })

    it('deleting the `]` that paired it is seen on the old side too', () => {
      // Before the edit the stray `]` paired the `[`; after it the `[` is
      // bare. Only the OLD window shows the dependency.
      const paired = base.replace('bloque 20', 'bloque ] 20')
      const at = paired.indexOf('] 20')
      const model = expectMatchesRebuild(paired, [paired.slice(0, at) + paired.slice(at + 1)])
      expectReparsedFrom(model, paired.indexOf('[sic'))
    })

    it('deleting a `[` whose `]` is far after the window hands that `]` to the stray one', () => {
      // `[ 20` pairs with the `]` in the last block; delete it and that `]`
      // pairs `[sic…` instead. The window itself stays balanced: only the
      // text AFTER it shows the change.
      const far = base.replace('bloque 20', 'bloque [ 20').replace('bloque 29', 'bloque ] 29')
      const at = far.indexOf('[ 20')
      const model = expectMatchesRebuild(far, [far.slice(0, at) + far.slice(at + 1)])
      expectReparsedFrom(model, far.indexOf('[sic'))
    })

    it('backspacing the `]` of a `[b]` splices when no `]` after the window can pair its `[`', () => {
      const at = base.indexOf('[b]bloque 20') + 2
      const model = expectMatchesRebuild(base, [base.slice(0, at) + base.slice(at + 1)])
      expect(model.lastReparsePath).toBe('incremental')
    })

    it('…and does not when a stray `]` after the window would', () => {
      const stray = base + 'fin ]\n'
      const at = stray.indexOf('[b]bloque 20') + 2
      const model = expectMatchesRebuild(stray, [stray.slice(0, at) + stray.slice(at + 1)])
      // Rebuilt, or re-parsed through the `]` that now pairs the `[`.
      if (model.lastReparsePath === 'incremental') expect(model.lastReparseWindow!.end).toBeGreaterThanOrEqual(stray.length - 2)
    })

    it('an unpaired `[/` before the window still refuses it', () => {
      const slashed = base.replace('[sic', '[/sic')
      const at = slashed.indexOf('bloque 20') + 'bloque'.length
      expectMatchesRebuild(slashed, [slashed.slice(0, at) + 'X' + slashed.slice(at)])
    })
  })
})
