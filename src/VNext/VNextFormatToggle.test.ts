import { describe, expect, it } from 'vitest'
import { createVNextRevision, isInlineFormatOn, setInlineFormatPlan, toggleInlineFormatPlan, toggleInlineFormatRangesPlan, type VNextEditPlan } from '../index'

/** `‹…›` is what is chosen. */
const read = (drawn: string) => ({
  source: drawn.replace(/[‹›]/g, ''),
  start: drawn.indexOf('‹'),
  end: drawn.indexOf('›') - 1,
})
const write = (source: string, plan: VNextEditPlan) => {
  let out = source
  for (const edit of [...plan.edits].sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.insertedText + out.slice(edit.end)
  const { start, end } = plan.selection!
  return `${out.slice(0, start)}‹${out.slice(start, end)}›${out.slice(end)}`
}
const toggle = (drawn: string) => {
  const { source, start, end } = read(drawn)
  return write(source, toggleInlineFormatPlan(createVNextRevision(source, 'miliastry'), { start, end }, 'bold'))
}

describe('a format toggled over chosen text', () => {
  it.each([
    ['a word', 'a ‹word› b', 'a [b]‹word›[/b] b'],
    ['two lines', '‹one\ntwo›', '[b]‹one\ntwo›[/b]'],
    ['with a colour inside', '‹[color=red]word[/color]›', '[b]‹[color=red]word[/color]›[/b]'],
    ['in a colour', '[color=red]‹word›[/color]', '[color=red][b]‹word›[/b][/color]'],
    ['the middle of a pair', '[b]one[/b]‹ two ›[b]three[/b]', '[b]one[/b][b]‹ two ›[/b][b]three[/b]'],
  ])('is on, then off, and the text is the same: %s', (_name, off, on) => {
    expect(toggle(off)).toBe(on)
    expect(toggle(on)).toBe(off)
  })

  it('comes off when the tags are chosen too', () => {
    expect(toggle('a ‹[b]word[/b]› b')).toBe('a ‹word› b')
  })

  it.each([
    ['[b][color=red]‹word›[/color][/b]', '[color=red]‹word›[/color]'],
    ['[b][i]‹x›[/i][/b]', '[i]‹x›[/i]'],
    ['[b][color=red]w‹or›d[/color][/b]', '[color=red][b]w[/b]‹or›[b]d[/b][/color]'],
    ['[b]a [color=red]w‹or›d[/color] z[/b]', '[b]a [/b][color=red][b]w[/b]‹or›[b]d[/b][/color][b] z[/b]'],
  ])('never crosses a tag between it and the text: %s', (from, to) => {
    expect(toggle(from)).toBe(to)
  })

  it.each([
    ['‹[b]be[/b]cause›', '[b]‹because›[/b]'],
    ['‹x [b]be[/b] y [b]c[/b]›', '[b]‹x be y c›[/b]'],
    ['[b]b‹e[/b]cau›se', '[b]b‹ecau›[/b]se'],
    ['‹[b]one[/b] [b]two[/b] three›', '[b]‹one two three›[/b]'],
  ])('leaves one pair when only a part had it: %s', (from, to) => {
    expect(toggle(from)).toBe(to)
  })

  it('takes every pair off at once', () => {
    expect(toggle('[b][b][b]‹x›[/b][/b][/b]')).toBe('‹x›')
    expect(toggle('‹[b][b]x[/b][/b]›')).toBe('‹x›')
    expect(toggle('‹[b]one[/b] [b]two[/b]›')).toBe('‹one two›')
  })

  it('goes in pieces where the choice crosses a tag', () => {
    const on = toggle('[color=red]a‹b[/color]c›d')
    expect(on).toBe('[color=red]a[b]‹b[/b][/color][b]c›[/b]d')
    expect(toggle(on)).toBe('[color=red]a‹b[/color]c›d')
  })

  it('leaves the rest of the text with it', () => {
    expect(toggle('[b]one ‹two› three[/b]')).toBe('[b]one [/b]‹two›[b] three[/b]')
    expect(toggle('[B]one ‹two›[/B]')).toBe('[B]one [/B]‹two›')
  })

  it('can be asked for by name, and asking twice changes nothing', () => {
    const rev = createVNextRevision('[b]one[/b] two', 'miliastry')
    expect(isInlineFormatOn(rev, { start: 3, end: 6 }, 'bold')).toBe(true)
    expect(isInlineFormatOn(rev, { start: 3, end: 14 }, 'bold')).toBe(false)
    expect(setInlineFormatPlan(rev, { start: 3, end: 6 }, 'bold', true).edits).toEqual([])
    expect(setInlineFormatPlan(rev, { start: 11, end: 14 }, 'bold', false).edits).toEqual([])
  })
})

describe('several choices at once', () => {
  const press = (source: string, spans: { start: number; end: number }[]) => {
    const { edits, selections } = toggleInlineFormatRangesPlan(createVNextRevision(source, 'miliastry'), spans, 'bold')
    let out = source
    for (const edit of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.insertedText + out.slice(edit.end)
    return { out, selections, words: selections.map(({ start, end }) => out.slice(start, end)) }
  }

  it('gets one answer, and comes back', () => {
    const on = press('uno dos tres', [{ start: 8, end: 12 }, { start: 0, end: 3 }])
    expect(on.out).toBe('[b]uno[/b] dos [b]tres[/b]')
    expect(on.words).toEqual(['tres', 'uno'])
    const off = press(on.out, on.selections)
    expect(off.out).toBe('uno dos tres')
    expect(off.words).toEqual(['tres', 'uno'])
  })

  it('is on for all when one lacks it', () => {
    expect(press('[b]uno[/b] dos', [{ start: 3, end: 6 }, { start: 11, end: 14 }]).out).toBe('[b]uno[/b] [b]dos[/b]')
  })

  it('takes two words out of the same pair', () => {
    const { out, words } = press('[b]uno dos tres[/b]', [{ start: 3, end: 6 }, { start: 11, end: 15 }])
    expect(out).toBe('uno[b] dos [/b]tres')
    expect(words).toEqual(['uno', 'tres'])
  })
})
