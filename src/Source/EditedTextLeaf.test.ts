import { describe, expect, it } from 'vitest'
import { EditedText } from './EditedText'

function lineStarts(text: string): number[] {
  return [0, ...Array.from(text.matchAll(/\r\n|[\r\n]/g), (m) => m.index + m[0].length)]
}

describe('EditedText leaf replacement', () => {
  it('keeps exact UTF-16 slices, cross-piece CRLF and old snapshots through a leaf split', () => {
    const base = 'line\r\n𠮷abc\rnext\n'.repeat(310)
    let reader = EditedText.from(base)
    let expected = base
    const history = [[reader, expected]] as [EditedText, string][]
    let seed = 0x48d29e8c
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    let branched = false
    const inserts = ['🙂', '\r', '', '\n', 'é', '\r\n']
    for (let i = 0; i < 100; i++) {
      const start = random() % expected.length
      const end = Math.min(expected.length, start + random() % 7)
      const text = inserts[random() % inserts.length]
      const next = EditedText.replace(reader, start, end, text) as EditedText
      expected = expected.slice(0, start) + text + expected.slice(end)
      expect(next.length).toBe(expected.length)
      expect(next.slice(0, next.length)).toBe(expected)
      expect(next.slice(-15)).toBe(expected.slice(-15))
      const lines = lineStarts(expected)
      expect(next.lineCount).toBe(lines.length)
      const offset = random() % (expected.length + 1)
      let line = lines.length - 1
      while (lines[line] > offset) line--
      expect(next.positionAt(offset)).toEqual({ line, character: offset - lines[line] })
      expect(next.getLineStart(line)).toBe(lines[line])
      reader = next
      if (next.height > 0) branched = true
      if (i % 13 === 0) history.push([next, expected])
    }
    expect(branched).toBe(true)
    for (const [old, original] of history) expect(old.slice(0, old.length)).toBe(original)
  })

  it('retains neighbours when removing a long selection and clamps document edges', () => {
    const text = '✦\r'.repeat(4_000) + '\n' + '🙂end'.repeat(4_000)
    const source = EditedText.from(text)
    const left = 3
    const right = text.length - 9
    const next = EditedText.replace(source, left, right, '\nβ')
    const expected = text.slice(0, left) + '\nβ' + text.slice(right)
    expect(next.slice(0)).toBe(expected)
    const head = EditedText.replace(next, -4, 1, 'α')
    expect(head.slice(0)).toBe('α' + expected.slice(1))
    const tail = EditedText.replace(next, next.length, next.length + 15, '\r\n')
    expect(tail.slice(0)).toBe(expected + '\r\n')
    expect(EditedText.replace(next, 0, next.length, '')).toBe('')
    expect(source.slice(0)).toBe(text)
  })
})
