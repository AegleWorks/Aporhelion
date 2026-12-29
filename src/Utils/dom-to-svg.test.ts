import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { domToSVGResult } from './dom-to-svg'

/**
 * El vectorizador del Studio Vector no debe exportar los overlays de EDICIÓN
 * del imagemap (las regiones clicables ni su tooltip de hover): son UI del
 * preview, no contenido real. Antes el skip buscaba la clase legacy
 * `bb-imagemap-area`, pero el HTMLRenderer genera `imagemap-area
 * bbcode-imap-area` — las clases no coincidían y las regiones se colaban en
 * el SVG. El contenedor y la imagen SÍ deben salir.
 */

const IMAGEMAP_HTML = `
  <div class="imagemap-container bbcode-imagemap" style="position:relative;display:inline-block;width:200px;height:100px;">
    <img src="https://example.com/map.png" alt="imagemap" style="width:200px;height:100px;display:block;">
    <a class="imagemap-area bbcode-imap-area" href="https://example.com/1" style="position:absolute;left:10%;top:10%;width:30%;height:30%;"></a>
    <a class="imagemap-area bbcode-imap-area" href="https://example.com/2" style="position:absolute;left:50%;top:10%;width:30%;height:30%;"></a>
    <div class="bb-imagemap-tooltip" style="position:absolute;">tooltip</div>
  </div>
`

/** jsdom no hace layout: rects fake según la posición/el tamaño declarados. */
function mockLayout(root: HTMLElement) {
  const rectFor = (el: HTMLElement): DOMRect => {
    const style = window.getComputedStyle(el)
    const left = parseFloat(style.left) || 0
    const top = parseFloat(style.top) || 0
    const width = parseFloat(style.width) || (el.tagName === 'IMG' ? 200 : 100)
    const height = parseFloat(style.height) || (el.tagName === 'IMG' ? 100 : 50)
    return new DOMRect(left, top, width, height)
  }

  const originals = new Map<Element, () => DOMRect>()
  const walker = (node: Element | null) => {
    if (!node) return
    originals.set(node, node.getBoundingClientRect.bind(node))
    node.getBoundingClientRect = () => rectFor(node as HTMLElement)
    Array.from(node.children).forEach(walker)
  }
  walker(root)

  return () => originals.forEach((orig, el) => {
    el.getBoundingClientRect = orig
  })
}

describe('dom-to-svg · imagemap overlays', () => {
  let restore: () => void

  beforeEach(() => {
    document.body.innerHTML = IMAGEMAP_HTML
    restore = mockLayout(document.body.firstElementChild as HTMLElement)
  })

  afterEach(() => {
    restore()
    document.body.innerHTML = ''
  })

  it('no exporta las regiones clicables (imagemap-area bbcode-imap-area)', () => {
    const result = domToSVGResult(document.body.firstElementChild as HTMLElement, {
      backgroundColor: '#1c1719',
      scale: 1,
    })
    // Las áreas llevan href de las regiones: su ausencia es la prueba.
    expect(result.svg).not.toContain('example.com/1')
    expect(result.svg).not.toContain('example.com/2')
  })

  it('no exporta el tooltip de hover (bb-imagemap-tooltip)', () => {
    const result = domToSVGResult(document.body.firstElementChild as HTMLElement, {
      backgroundColor: '#1c1719',
      scale: 1,
    })
    expect(result.svg).not.toContain('tooltip')
  })

  it('sí exporta la imagen real del imagemap', () => {
    const result = domToSVGResult(document.body.firstElementChild as HTMLElement, {
      backgroundColor: '#1c1719',
      scale: 1,
    })
    expect(result.svg).toContain('map.png')
    expect(result.svg).toContain('<image')
  })

  it('skips osu! imagemap__link overlays while exporting the imagemap__image', () => {
    restore()
    document.body.innerHTML = `
      <div class="imagemap" style="position:relative;display:inline-block;width:200px;height:100px;">
        <img class="imagemap__image" src="https://example.com/osu-map.png" alt="" style="width:200px;height:100px;">
        <a class="imagemap__link" href="https://example.com/area1" style="position:absolute;left:10%;top:10%;width:30%;height:30%;background:#ff66aa;"></a>
      </div>
    `
    restore = mockLayout(document.body.firstElementChild as HTMLElement)
    const result = domToSVGResult(document.body.firstElementChild as HTMLElement, {
      backgroundColor: '#1c1719',
      scale: 1,
    })
    expect(result.svg).toContain('osu-map.png')
    expect(result.svg).not.toContain('area1')
    expect(result.svg).not.toContain('imagemap__link')
  })
})


/**
 * The cut (`maxHeight`). A thumbnail of a very large preview draws only its top
 * band, so the work around it must stay in that band too: no style resolved for
 * what is below, and no `<details>` below it forced open (which re-lays out the
 * whole document twice).
 */
describe('domToSVGResult — maxHeight cut', () => {
  let root: HTMLElement

  /** jsdom has no layout: `data-top` is where each box starts, relative to the root. */
  function layoutFromDataTop(el: HTMLElement) {
    for (const node of [el, ...Array.from(el.querySelectorAll<HTMLElement>('*'))]) {
      node.getBoundingClientRect = () => {
        const hidden = node.closest('details:not([open])') && node.tagName !== 'DETAILS' && node.tagName !== 'SUMMARY'
        if (hidden) return new DOMRect(0, 0, 0, 0)
        const top = Number(node.dataset.top ?? 0)
        return new DOMRect(0, top, 100, 40)
      }
    }
  }

  beforeEach(() => {
    root = document.createElement('div')
    root.dataset.top = '0'
    root.innerHTML = `
      <div class="near" data-top="10"></div>
      <details class="d-near" data-top="60"><summary data-top="60"></summary><div class="inner" data-top="100"></div></details>
      <div class="far" data-top="5000"></div>
      <details class="d-far" data-top="6000"><summary data-top="6000"></summary><div class="inner" data-top="6040"></div></details>
    `
    document.body.appendChild(root)
    layoutFromDataTop(root)
  })

  afterEach(() => {
    root.remove()
    vi.restoreAllMocks()
  })

  it('opens only the <details> that start inside the cut, and restores them', () => {
    const opened: string[] = []
    const original = Element.prototype.setAttribute
    vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (this: Element, name: string, value: string) {
      if (name === 'open' && this.tagName === 'DETAILS') opened.push(this.className)
      return original.call(this, name, value)
    })

    domToSVGResult(root, { maxHeight: 600 })

    expect(opened).toEqual(['d-near'])
    expect(root.querySelector('.d-near')!.hasAttribute('open')).toBe(false)
    expect(root.querySelector('.d-far')!.hasAttribute('open')).toBe(false)
  })

  it('without maxHeight it still opens every closed <details>', () => {
    const opened: string[] = []
    const original = Element.prototype.setAttribute
    vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (this: Element, name: string, value: string) {
      if (name === 'open' && this.tagName === 'DETAILS') opened.push(this.className)
      return original.call(this, name, value)
    })

    domToSVGResult(root, {})

    expect(opened.sort()).toEqual(['d-far', 'd-near'])
  })

  it("opens osu!'s spoilerboxes the same way, and closes them after", () => {
    root.innerHTML = `
      <div class="js-spoilerbox s-near" data-top="60"><div data-top="100"></div></div>
      <div class="js-spoilerbox js-spoilerbox--open s-open" data-top="200"></div>
      <div class="js-spoilerbox s-far" data-top="6000"></div>
    `
    layoutFromDataTop(root)
    const opened: string[] = []
    const original = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      for (const box of root.querySelectorAll('.js-spoilerbox--open')) {
        const name = box.className.match(/\bs-(?:near|open|far)\b/)![0]
        if (!opened.includes(name)) opened.push(name)
      }
      return original(el, pseudo)
    })

    domToSVGResult(root, { maxHeight: 600 })

    expect(opened.sort()).toEqual(['s-near', 's-open'])
    expect([...root.querySelectorAll('.js-spoilerbox--open')].map((el) => el.className)).toEqual(['js-spoilerbox js-spoilerbox--open s-open'])
  })

  it('resolves no computed style for elements below the cut', () => {
    const styled: string[] = []
    const original = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      styled.push((el as HTMLElement).className)
      return original(el, pseudo)
    })

    domToSVGResult(root, { maxHeight: 600 })

    expect(styled).toContain('near')
    expect(styled).not.toContain('far')
    expect(styled).not.toContain('d-far')
  })
})


/**
 * Block containment (`data-bb-contain`, very large documents). A block that
 * skips layout reports an estimated size, so the export must lift it before it
 * reads geometry, and put it back afterwards.
 */
describe('domToSVGResult — block containment', () => {
  let root: HTMLElement

  beforeEach(() => {
    root = document.createElement('div')
    root.setAttribute('data-bb-contain', 'on')
    root.dataset.top = '0'
    root.innerHTML = Array.from({ length: 6 }, (_, i) => `<div class="blk" data-top="${i * 300}"></div>`).join('')
    document.body.appendChild(root)
    for (const node of [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))]) {
      node.getBoundingClientRect = () => new DOMRect(0, Number(node.dataset.top ?? 0), 100, 300)
    }
  })

  afterEach(() => {
    root.remove()
  })

  /** What `contentVisibility` each block has WHILE the export reads geometry. */
  function liftedDuringExport(options: { maxHeight?: number }): boolean[] {
    const seen: boolean[] = []
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('.blk'))
    const original = window.getComputedStyle.bind(window)
    const spy = (el: Element, pseudo?: string | null) => {
      if (el === root) blocks.forEach((b, i) => { seen[i] = b.style.contentVisibility === 'visible' })
      return original(el, pseudo)
    }
    window.getComputedStyle = spy as typeof window.getComputedStyle
    try {
      domToSVGResult(root, options)
    } finally {
      window.getComputedStyle = original
    }
    return seen
  }

  it('lifts every block for a full export, and puts the containment back', () => {
    expect(liftedDuringExport({})).toEqual([true, true, true, true, true, true])
    expect(Array.from(root.querySelectorAll<HTMLElement>('.blk')).every((b) => b.style.contentVisibility === '')).toBe(true)
  })

  it('lifts only the blocks that make up the band when maxHeight is given', () => {
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('.blk'))
    blocks[0].style.setProperty('content-visibility', 'auto', 'important')
    blocks[2].style.contentVisibility = 'hidden'
    const lifted = liftedDuringExport({ maxHeight: 500 })
    // 300px per block: two blocks reach 500px, the rest stay skipped.
    expect(lifted.slice(0, 2)).toEqual([true, true])
    expect(lifted.slice(2).every((x) => x === false)).toBe(true)
    expect(blocks[0].style.contentVisibility).toBe('auto')
    expect(blocks[0].style.getPropertyPriority('content-visibility')).toBe('important')
    expect(blocks[2].style.contentVisibility).toBe('hidden')
  })

  it('does nothing for a document that is not marked', () => {
    root.removeAttribute('data-bb-contain')
    expect(liftedDuringExport({})).toEqual([false, false, false, false, false, false])
  })
})

describe('dom-to-svg · gradient text', () => {
  let restore: () => void
  let originalGetComputedStyle: typeof window.getComputedStyle

  beforeEach(() => {
    document.body.innerHTML =
      '<div id="root" style="width:200px;height:40px"><span id="g" style="left:0px;top:0px;width:200px;height:20px">hola</span></div>'
    restore = mockLayout(document.getElementById('root') as HTMLElement)

    // jsdom has no text layout: one 200x20 line per text node.
    Range.prototype.getClientRects = (() => [new DOMRect(0, 0, 200, 20)]) as unknown as Range['getClientRects']
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 200, 20)

    // jsdom drops `background-clip` and `-webkit-text-fill-color`: report them by hand.
    originalGetComputedStyle = window.getComputedStyle
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      const real = originalGetComputedStyle(el, pseudo)
      if (el.id !== 'g') return real
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'getPropertyValue') {
            return (name: string) => {
              if (name === '-webkit-text-fill-color') return 'rgba(0, 0, 0, 0)'
              if (name === 'background-clip') return 'text'
              return target.getPropertyValue(name)
            }
          }
          if (prop === 'backgroundImage') {
            return 'linear-gradient(to right, rgb(255, 0, 0), rgb(0, 255, 0) 25%, rgb(0, 0, 255))'
          }
          const v = Reflect.get(target, prop)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
    }) as typeof window.getComputedStyle
  })

  afterEach(() => {
    delete (Range.prototype as Partial<Range>).getClientRects
    delete (Range.prototype as Partial<Range>).getBoundingClientRect
    window.getComputedStyle = originalGetComputedStyle
    restore()
    document.body.innerHTML = ''
  })

  it('draws a clipped CSS gradient as an SVG gradient fill', () => {
    const { svg } = domToSVGResult(document.getElementById('root') as HTMLElement)
    const id = svg.match(/<linearGradient id="([^"]+)"/)?.[1]
    expect(id).toBeTruthy()
    expect(svg).toContain(`fill="url(#${id})"`)
    expect(svg).toContain('stop-color="#ff0000"')
    expect(svg).toContain('stop-color="#0000ff"')
    expect(svg).toMatch(/<stop offset="0\.2500" stop-color="#00ff00"/)
    expect(svg).toMatch(/x1="0\.00"[^>]*x2="200\.00"/)
  })
})

describe('dom-to-svg · published size and colours', () => {
  const draw = (css: string, options: { scale: number; naturalSize?: boolean }): string => {
    document.body.innerHTML = '<div></div>'
    const root = document.body.firstElementChild as HTMLElement
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 92, width: 640, height: 92, x: 0, y: 0, toJSON: () => ({}) })
    const computed = window.getComputedStyle.bind(window)
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = computed(el, pseudo)
      return el === root ? new Proxy(style, { get: (t, k) => (k === 'backgroundColor' ? css : Reflect.get(t, k, t)) }) : style
    })
    try {
      return domToSVGResult(root, { includeBackground: false, ...options }).svg
    } finally {
      spy.mockRestore()
      document.body.innerHTML = ''
    }
  }

  it('declares the element size and leaves the scale to the viewBox', () => {
    expect(draw('rgb(0, 0, 0)', { scale: 2, naturalSize: true })).toContain('width="640" height="92" viewBox="0 0 1280 184"')
    expect(draw('rgb(0, 0, 0)', { scale: 2 })).toContain('width="1280" height="184" viewBox="0 0 1280 184"')
  })

  it('writes color(srgb …) as hex and opacity', () => {
    expect(draw('color(srgb 0.164706 0.135294 0.147059)', { scale: 1 })).toContain('fill="#2a2226"')
    expect(draw('color(srgb 1 0 0 / 0.5)', { scale: 1 })).toContain('fill="#ff0000" fill-opacity="0.500"')
  })
})
