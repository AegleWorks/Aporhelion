import { describe, expect, it } from 'vitest'
import { VNextDocumentStore } from './VNextDocumentStore'

const cfg = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 0 } as const
const row = '[box=noches 🌙][quote][b][b]é夜[/b][/b] [colour=red]A[/colour][/quote]\n[cuustom]文[/cuustom] [cuustom]字[/cuustom] [b][i]x[/b][/i][/box]\r\n'
const replacement = '[box=mañana][code][b]literal[/b][/code]\n[font=Inter]ß[/font]\uFEFF [custom]x[/custom] [color=#ffffff]💫[/color][/box]\n'
const withoutIds = (xs: readonly unknown[]) => JSON.stringify(xs, (k, v) => k === 'occurrenceId' ? undefined : v)

describe('diagnostics following a broad structural replacement', () => {
  it.each([0.5, 0.9, 1])('matches a clean analysis after replacing %s of UTF-16 source', f => {
    const src = row.repeat(410)
    const start = Math.floor(src.length * (1 - f) / 2)
    const end = start + Math.round(src.length * f)
    const size = end - start
    const longCode = '[code]' + '字'.repeat(17_000) + '[b]x[/b][/code]'
    const insert = (longCode + replacement.repeat(750)).slice(0, size)
    const expected = src.slice(0, start) + insert + src.slice(end)
    const d = VNextDocumentStore.open(src, cfg)
    d.diagnostics()
    expect(d.edit({ start, end, insertedText: insert }).ok).toBe(true)
    const oracle = VNextDocumentStore.open(expected, cfg)
    const canonical = oracle.diagnostics({ maxDocumentUtf16: 1000 })
    const result = d.diagnostics({ maxDocumentUtf16: 1000 })
    expect(result.tierCounts).toEqual(canonical.tierCounts)
    expect(withoutIds(result.diagnostics)).toBe(withoutIds(canonical.diagnostics))
    expect(withoutIds(d.diagnostics({ maxDocumentUtf16: 1000 }).diagnostics)).toBe(withoutIds(canonical.diagnostics))
    expect(result.diagnostics.some(x => x.code === 'nested-tags-in-code')).toBe(true)
    d.dispose(); oracle.dispose()
  })

  it('does not flatten a previously non-materialized rope or retain transient windows', () => {
    const d = VNextDocumentStore.open(row.repeat(350), cfg)
    const field = d.current.source.slice(0, 700).indexOf('é')
    expect(d.edit({ start: field, end: field + 1, insertedText: '夜桜' }).ok).toBe(true)
    const reader = d.current.source.reader
    expect(typeof reader).toBe('object')
    if (typeof reader === 'string') throw new Error('expected rope')
    expect(reader.isMaterialized).toBe(false)
    d.diagnostics()
    expect(reader.isMaterialized).toBe(false)
    d.dispose()
  })
})
