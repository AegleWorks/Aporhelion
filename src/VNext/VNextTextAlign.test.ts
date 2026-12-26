import { describe, expect, it } from 'vitest'
import { renderVNextSourceHtml } from './VNextRenderer'

const mark = (source: string) =>
  /data-text-align="(\w+)"/.exec(renderVNextSourceHtml(source, { dialect: 'lyne', theme: 'lyne' } as never))?.[1]

// lyne.css aligns table headers and box titles by this mark: reading `style`
// inside `:has()` restyles the host page on every inline style write.
describe('data-text-align', () => {
  it.each([
    ['[centre]a[/centre]', 'center'],
    ['[right]a[/right]', 'right'],
    ['[style=color:red;text-align: right]a[/style]', 'right'],
  ])('repeats the alignment of %s', (source, align) => {
    expect(mark(source)).toBe(align)
  })

  it('is absent without one', () => {
    expect(mark('[b]a[/b]')).toBeUndefined()
    expect(mark('[style=color:red]a[/style]')).toBeUndefined()
  })
})
