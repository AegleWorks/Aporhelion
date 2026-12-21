/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest'
import { applyEditToRevision, createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import { renderVNextDocumentHtml } from './VNextRenderer'
import { tryPatchVNextFastProse, vnextEffectPatch, vnextLeafPatch } from './VNextBlockPatcher'
import type { Utf16Edit } from './contracts'
import type { BackendRevisionDelta } from './backendContract'

/**
 * The text-leaf patch rewrites one `<span data-bb-leaf>` instead of
 * re-rendering and morphing the enclosing element. It is only correct if the
 * rest of the page would have rendered identically, so every case here is
 * checked against a full render of the edited document, at every offset of
 * every fixture.
 */

type Flavor = 'miliastry' | 'osu'

const FIXTURES: Record<Flavor, readonly string[]> = {
  miliastry: [
    'Plain prose with words and more words.',
    '[centre]Hello [b]bold[/b] and [i]italic[/i] text[/centre]',
    '[box=Title]Inside a box with text[/box]\nAfter the box',
    '[color=#ff0055]Red text[/color] then [size=150]big[/size] tail',
    'Line one\nLine two\n\nLine four after a blank',
    '[url=https://osu.ppy.sh]a link[/url] and text after',
    '[code]raw [b]code[/b] text[/code] prose',
    '[list][*]first item[*]second item[/list]',
    '[quote=Someone]quoted words[/quote]\ntext',
    'Entities & < > " \' and émojis 😀 here',
    'Unpaired [b bracket and ] stray',
    'Mail me@example.com or see www.example.com',
    '[img]https://i.ppy.sh/a.png[/img] caption text',
    '[centre][box=Outer][box=Inner]deep text[/box][/box][/centre]',
  ],
  osu: [
    'Plain osu! prose with words.',
    '[centre][b]Title[/b]\nbody text here[/centre]',
    '[box=Drawer]drawer body text[/box]\noutside',
    '[color=red]colored[/color] text https://osu.ppy.sh/users/2 after',
    '[heading]A heading[/heading]\nparagraph',
    '[notice]notice text[/notice]',
    '[spoilerbox]hidden text[/spoilerbox]',
    'text with a url osu.ppy.sh/beatmapsets and more',
  ],
}

const OPTS: Record<Flavor, { revision: Parameters<typeof createDocumentRevision>[1]; render: { theme: 'miliastry' | 'osu' } }> = {
  miliastry: {
    revision: { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 },
    render: { theme: 'miliastry' },
  },
  osu: {
    revision: { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 },
    render: { theme: 'osu' },
  },
}

const RENDER = { folioMode: true, emitOccurrenceIds: true, emitNodeIds: true, allowBlobImages: true } as const

/** The delta the app receives, built the way `VNextSyntaxBackend` builds it. */
function backendDelta(rev: VNextDocumentRevision): BackendRevisionDelta | null {
  const d = rev.deltaFromParent
  if (!d) return null
  return {
    baseRevisionId: d.baseRevisionId,
    targetRevisionId: d.targetRevisionId,
    repairScope: d.repairScope ?? 'full-document',
    utf16Edits: d.utf16Edits,
    chunksCreated: d.chunksCreated,
    bytesAllocated: d.bytesAllocated,
  }
}

function fullHtml(rev: VNextDocumentRevision, flavor: Flavor): string {
  const tmp = document.createElement('div')
  tmp.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...RENDER, ...OPTS[flavor].render, revision: rev })
  return tmp.innerHTML
}

function mount(rev: VNextDocumentRevision, flavor: Flavor): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = fullHtml(rev, flavor)
  return el
}

/** Applies the edits one revision at a time, as typing does. */
function applyAll(rev: VNextDocumentRevision, edits: readonly Utf16Edit[]): VNextDocumentRevision {
  return edits.reduce((r, e) => applyEditToRevision(r, e), rev)
}

/** Patches `prev`'s mounted DOM to `next`; when the patcher says it handled it, the DOM must equal a full render. */
function checkPatch(prev: VNextDocumentRevision, next: VNextDocumentRevision, flavor: Flavor, direct: boolean): boolean {
  const container = mount(prev, flavor)
  const delta = direct ? backendDelta(next) : null
  const handled = tryPatchVNextFastProse(container, next, delta, { ...RENDER, ...OPTS[flavor].render }, prev)
  if (handled) expect(container.innerHTML, JSON.stringify(next.source.slice(0, next.source.utf16Length))).toBe(fullHtml(next, flavor))
  return handled
}

describe('text-leaf patch: parity with a full render', () => {
  for (const flavor of ['miliastry', 'osu'] as const) {
    it(`single keystrokes at every offset (${flavor})`, () => {
      const before = vnextLeafPatch.hits
      for (const source of FIXTURES[flavor]) {
        const rev0 = createDocumentRevision(source, OPTS[flavor].revision)
        for (let at = 0; at <= source.length; at++) {
          for (const text of ['x', 'é', ' ', '.', ':', '/', 'w', '&', '😀']) {
            checkPatch(rev0, applyEditToRevision(rev0, { start: at, end: at, insertedText: text }), flavor, true)
          }
          if (at < source.length) {
            checkPatch(rev0, applyEditToRevision(rev0, { start: at, end: at + 1, insertedText: '' }), flavor, true)
            checkPatch(rev0, applyEditToRevision(rev0, { start: at, end: at + 1, insertedText: 'Z' }), flavor, true)
          }
        }
      }
      // The path must actually run, not just fall back everywhere.
      expect(vnextLeafPatch.hits - before).toBeGreaterThan(100)
    })

    it(`held-key bursts coalesced without a delta (${flavor})`, () => {
      const before = vnextLeafPatch.hits
      for (const source of FIXTURES[flavor]) {
        const rev0 = createDocumentRevision(source, OPTS[flavor].revision)
        for (let at = 0; at <= source.length; at++) {
          const typed = applyAll(rev0, [0, 1, 2].map((i) => ({ start: at + i, end: at + i, insertedText: 'abc'[i] })))
          checkPatch(rev0, typed, flavor, false)
          // Typed then erased: the text comes back to where it was.
          const erased = applyAll(typed, [{ start: at, end: at + 3, insertedText: '' }])
          checkPatch(typed, erased, flavor, false)
          // A burst that builds a link marker on the way must not leaf-patch wrongly.
          const linky = applyAll(rev0, [...'www.'].map((c, i) => ({ start: at + i, end: at + i, insertedText: c })))
          checkPatch(rev0, linky, flavor, false)
        }
      }
      expect(vnextLeafPatch.hits - before).toBeGreaterThan(50)
    })
  }

  it('writes the existing Text node in place and leaves its neighbours alone', () => {
    const flavor = 'miliastry'
    const rev0 = createDocumentRevision('[centre]Hello [b]bold[/b] world[/centre]', OPTS[flavor].revision)
    const container = mount(rev0, flavor)
    const leaves = [...container.querySelectorAll('[data-bb-leaf]')]
    const target = leaves.find((el) => el.textContent === 'Hello ')!
    const textNode = target.firstChild
    const others = leaves.filter((el) => el !== target).map((el) => [el, el.firstChild])

    const rev1 = applyEditToRevision(rev0, { start: 13, end: 13, insertedText: 'x' })
    const before = vnextLeafPatch.hits
    expect(tryPatchVNextFastProse(container, rev1, backendDelta(rev1), { ...RENDER, ...OPTS[flavor].render }, rev0)).toBe(true)
    expect(vnextLeafPatch.hits).toBe(before + 1)
    expect(target.firstChild).toBe(textNode)
    expect(textNode!.textContent).toBe('Hellox ')
    for (const [el, child] of others) expect((el as Element).firstChild).toBe(child)
    expect(container.innerHTML).toBe(fullHtml(rev1, flavor))
  })
})

function extractPaintedRuns(el: Element): Array<{ text: string; color: string; fontSize: string }> {
  const leaf = el.querySelector('[data-bb-leaf]') ?? el.querySelector('.bbcode-effect')
  if (!leaf) return []
  return Array.from(leaf.childNodes).map((node) => {
    if (node.nodeType === 1) {
      const span = node as HTMLElement
      return { text: span.textContent ?? '', color: span.style.color, fontSize: span.style.fontSize }
    }
    return { text: node.nodeValue ?? '', color: '', fontSize: '' }
  })
}

describe('effect tag patch: typing inside [gradient]/[rainbow]/[grow] preserves and updates the effect', () => {
  const flavor: Flavor = 'miliastry'

  it('re-evaluates [gradient] in place on consecutive keystrokes, bursts, and backspace without destroying the effect', () => {
    const source = '[gradient=#ff0000,#0000ff]Hola[/gradient]'
    let rev = createDocumentRevision(source, OPTS[flavor].revision)
    const container = mount(rev, flavor)

    const effectSpan = container.querySelector('.bbcode-effect')!
    const leafSpan = container.querySelector('[data-bb-leaf]')!
    const firstCharSpan = leafSpan.firstChild!

    const hitsBefore = vnextEffectPatch.hits

    // Type " Mundo" one character at a time inside [gradient]...[/gradient]
    const insertAt = source.indexOf('[/gradient]')
    for (let i = 0; i < ' Mundo'.length; i++) {
      const next = applyEditToRevision(rev, { start: insertAt + i, end: insertAt + i, insertedText: ' Mundo'[i] })
      const ok = tryPatchVNextFastProse(container, next, backendDelta(next), { ...RENDER, ...OPTS[flavor].render }, rev)
      expect(ok).toBe(true)
      rev = next
    }

    expect(vnextEffectPatch.hits - hitsBefore).toBe(' Mundo'.length)
    // Exact DOM identity preserved: zero innerHTML / template re-parse!
    expect(container.querySelector('.bbcode-effect')).toBe(effectSpan)
    expect(container.querySelector('[data-bb-leaf]')).toBe(leafSpan)
    expect(leafSpan.firstChild).toBe(firstCharSpan)

    const expectedEl = mount(rev, flavor)
    expect(extractPaintedRuns(container)).toEqual(extractPaintedRuns(expectedEl))
    expect(extractPaintedRuns(container).every((r) => r.text.trim() === '' || r.color !== '')).toBe(true)

    // Backspace 3 characters in a coalesced burst (no direct delta)
    const delStart = rev.source.slice(0, rev.source.utf16Length).indexOf('[/gradient]') - 3
    const afterDel = applyAll(rev, [{ start: delStart, end: delStart + 3, insertedText: '' }])
    const delHitsBefore = vnextEffectPatch.hits
    expect(tryPatchVNextFastProse(container, afterDel, null, { ...RENDER, ...OPTS[flavor].render }, rev)).toBe(true)
    expect(vnextEffectPatch.hits).toBe(delHitsBefore + 1)
    expect(extractPaintedRuns(container)).toEqual(extractPaintedRuns(mount(afterDel, flavor)))
  })

  it('preserves and updates [rainbow] and [grow] in place', () => {
    for (const source of [
      '[rainbow]Hello[/rainbow]',
      '[grow=min=80;max=160]Hello[/grow]',
    ]) {
      const rev0 = createDocumentRevision(source, OPTS[flavor].revision)
      const container = mount(rev0, flavor)
      const at = source.indexOf('Hello') + 5
      const rev1 = applyEditToRevision(rev0, { start: at, end: at, insertedText: 'x' })
      const hitsBefore = vnextEffectPatch.hits
      expect(tryPatchVNextFastProse(container, rev1, backendDelta(rev1), { ...RENDER, ...OPTS[flavor].render }, rev0)).toBe(true)
      expect(vnextEffectPatch.hits).toBe(hitsBefore + 1)
      expect(extractPaintedRuns(container)).toEqual(extractPaintedRuns(mount(rev1, flavor)))
    }
  })

  it('re-paints the full enclosing [gradient] when typing inside nested tags like [b]', () => {
    const source = '[gradient=#ff0000,#0000ff]ab[b]cd[/b]ef[/gradient]'
    const rev0 = createDocumentRevision(source, OPTS[flavor].revision)
    const container = mount(rev0, flavor)
    const at = source.indexOf('cd') + 2
    const rev1 = applyEditToRevision(rev0, { start: at, end: at, insertedText: 'XX' })

    expect(tryPatchVNextFastProse(container, rev1, backendDelta(rev1), { ...RENDER, ...OPTS[flavor].render }, rev0)).toBe(true)
    expect(container.innerHTML).toBe(fullHtml(rev1, flavor))
  })

  it('preserves multi-line [gradient] with <br> when typing inside it', () => {
    const source = '[gradient=#ff0000,#0000ff]line1\nline2[/gradient]'
    const rev0 = createDocumentRevision(source, OPTS[flavor].revision)
    const container = mount(rev0, flavor)
    const at = source.indexOf('line2') + 5
    const rev1 = applyEditToRevision(rev0, { start: at, end: at, insertedText: '!' })

    expect(tryPatchVNextFastProse(container, rev1, backendDelta(rev1), { ...RENDER, ...OPTS[flavor].render }, rev0)).toBe(true)
    expect(container.innerHTML).toBe(fullHtml(rev1, flavor))
  })
})
