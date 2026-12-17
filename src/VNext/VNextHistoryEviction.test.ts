import { afterEach, describe, expect, it } from 'vitest'
import type { DialectConfig } from './contracts'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { clearChunkHtmlCache, getChunkHtmlCacheStats } from './VNextRenderer'
import { assertRevisionInvariants } from './invariants'

const DIALECT: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 0 }
const PAGE = '[b]Scoreboard[/b] [color=#aa66cc]Calibration[/color]\nCalm prose Ω: every edit records immutable history.\r\n'.repeat(288)

afterEach(() => clearChunkHtmlCache())

describe('vNext history HTML eviction', () => {
  it('evicts both current and older preview HTML from the closed history, keeps unrelated hot HTML and last undo steps', () => {
    const foreign = VNextSyntaxBackend.open('Foreign tab\n' + PAGE.slice(0, 5200), DIALECT)
    const html = foreign.renderHtml()
    const foreignCache = getChunkHtmlCacheStats()
    expect(foreignCache.entries).toBeGreaterThan(0)

    const edited = VNextSyntaxBackend.open(PAGE, DIALECT)
    const head = edited.store.current
    const at = PAGE.indexOf('prose', PAGE.length >>> 1) + 2
    const range = { windowRange: { start: at - 3200, end: at + 3200 } }
    edited.renderHtml(range)

    for (let i = 0; i < 31; i++) {
      expect(edited.applyEdit({ start: at, end: at + 1, insertedText: i % 2 === 0 ? 'x' : 'y' }).ok).toBe(true)
      expect(edited.store.current.deltaFromParent?.repairScope).toBe('fast-prose')
    }
    const before = edited.store.current
    const parent = edited.store.getRevision(before.parentRevisionId!)!
    edited.renderHtml(range)
    expect(getChunkHtmlCacheStats().entries).toBeGreaterThan(foreignCache.entries)

    const result = edited.hibernate()
    expect(result.revisionsPruned).toBe(24)
    expect(result.estimatedBytesFreed).toBeGreaterThan(0)
    expect(edited.store.getRevision(head.id)).toBeUndefined()
    expect(edited.store.current).toBe(before)
    expect(getChunkHtmlCacheStats()).toEqual(foreignCache)
    expect(foreign.renderHtml()).toBe(html)
    expect(edited.undo()?.revisionId).toBe(parent.id)
    expect(edited.redo()?.revisionId).toBe(before.id)
    expect(edited.current.sliceSource(0, PAGE.length)).toBe(PAGE.slice(0, at) + 'x' + PAGE.slice(at + 1))
    assertRevisionInvariants(edited.store.current)

    edited.dispose()
    expect(getChunkHtmlCacheStats()).toEqual(foreignCache)
    foreign.dispose()
    expect(getChunkHtmlCacheStats().entries).toBe(0)
  })

  it('handles a branch jump and history roots from full re-parses on disposal', () => {
    const foreign = VNextSyntaxBackend.open('Other editor\n' + PAGE.slice(0, 5200), DIALECT)
    foreign.renderHtml()
    const foreignCache = getChunkHtmlCacheStats()
    const edited = VNextSyntaxBackend.open(PAGE, DIALECT)
    const start = PAGE.indexOf('prose') + 1
    const first = edited.applyEdit({ start, end: start + 1, insertedText: 'X' })
    expect(first.ok).toBe(true)
    edited.renderHtml()
    expect(edited.undo()).not.toBeNull()
    const second = edited.applyEdit({ start, end: start, insertedText: 'β\n' })
    expect(second.ok).toBe(true)
    edited.renderHtml()
    for (let i = 0; i < 5; i++) {
      edited.updateDialectConfig({ ...DIALECT, tagRegistryVersion: i + 1 })
      edited.renderHtml()
    }
    expect(getChunkHtmlCacheStats().entries).toBeGreaterThan(foreignCache.entries)
    edited.dispose()
    expect(getChunkHtmlCacheStats()).toEqual(foreignCache)
    foreign.dispose()
  })
})
