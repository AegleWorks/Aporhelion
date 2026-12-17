import { describe, expect, it } from 'vitest'
import { VNextDiagnosticsOverlay, type DiagnosticsOverlayOptions } from './VNextDiagnostics'
import { VNextDocumentStore } from './VNextDocumentStore'
import { VNextPluginRegistry } from './VNextPlugins'

const cfg = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 0 } as const
const layout = { chunkCapacity: 4, branchFactor: 16, tokensPerPage: 1024 }
const row = '[b][b]x[/b][/b]'

function check(store: VNextDocumentStore, options: DiagnosticsOverlayOptions = {}) {
  const result = store.diagnostics(options)
  const oracle = new VNextDiagnosticsOverlay().analyze(store.current, { pluginRegistry: store.pluginRegistry, ...options })
  expect(result.diagnostics).toEqual(oracle.diagnostics) // includes order, ranges, IDs and related data
  expect(result.tierCounts).toEqual(oracle.tierCounts)
  return result
}

describe('bounded diagnostic scan admission', () => {
  it.each([1023, 1024, 1025, 1080])('retains resident chunks during a scan of %i chunks', n => {
    const d = VNextDocumentStore.open(row.repeat(n), cfg, layout)
    expect(d.current.syntax.chunkCount).toBe(n)
    expect(check(d).localChunksAnalyzed).toBe(n)
    const warm = check(d)
    expect(warm.localChunksReused).toBe(Math.min(n, 1024))
    expect(warm.contextualChunksReused).toBe(Math.min(n, 1024))
    expect(d.diagnosticsOverlay.cacheSizes).toEqual({ local: Math.min(n, 1024), contextual: Math.min(n, 1024) })
    expect(d.edit({ start: 6, end: 7, insertedText: 'xx' }).ok).toBe(true)
    const after = check(d)
    expect(after.localChunksReused).toBeGreaterThanOrEqual(Math.min(n, 1024) - 1)
    expect(after.contextualChunksReused).toBeGreaterThanOrEqual(Math.min(n, 1024) - 1)
    const next = check(d)
    expect(next.localChunksReused).toBeGreaterThanOrEqual(Math.min(n, 1024) - 1)
    expect(check(d).localChunksReused).toBe(Math.min(n, 1024))
    expect(d.diagnosticsOverlay.cacheSizes.local).toBeLessThanOrEqual(1024)
    d.diagnosticsOverlay.clearCache()
    expect(d.diagnosticsOverlay.cacheSizes).toEqual({ local: 0, contextual: 0 })
    expect(check(d).contextualChunksReused).toBe(0)
    d.dispose()
  })

  it('reclaims a saturated obsolete working set instead of pinning the old document', () => {
    const d = VNextDocumentStore.open(row.repeat(1025), cfg, layout)
    d.diagnostics()
    d.updateDialectConfig({ ...cfg, pairing: 'quasar', strictMode: true })
    expect(check(d).localChunksReused).toBe(0)
    check(d)
    expect(check(d).localChunksReused).toBe(1024)
    d.dispose()
  })

  it('uses current tokens, plugin identity/version, limits and pairing, without changing text', () => {
    const d = VNextDocumentStore.open('[color=$paint]ink[/color]\n[custombadge]x[/custombadge]\n[b][i]x[/b][/i]', { ...cfg, dialect: 'miliastry', pairing: 'quasar' })
    const tokens = { palette: { paint: 'red' } }
    const codes = (options: DiagnosticsOverlayOptions = {}) => check(d, options).diagnostics.map(x => x.code)
    expect(codes({ tokens })).not.toContain('unresolved-token')
    tokens.palette.paint = '$paint'
    expect(codes({ tokens })).toContain('unresolved-token') // same unversioned mutable object
    expect(codes({ tokens, tokenVersion: 5 })).toContain('unresolved-token')
    expect(codes({ tokens: { palette: { paint: 'red' } }, tokenVersion: 5 })).not.toContain('unresolved-token')
    tokens.palette.paint = 'red'
    expect(codes({ tokens, tokenVersion: 6 })).not.toContain('unresolved-token')
    const one = new VNextPluginRegistry(), two = new VNextPluginRegistry()
    one.register({ tagName: 'custombadge', render: () => '' })
    two.register({ tagName: 'elsewhere', render: () => '' })
    expect(codes({ pluginRegistry: one })).not.toContain('unknown-tag')
    expect(codes({ pluginRegistry: two })).toContain('unknown-tag')
    two.register({ tagName: 'custombadge', render: () => '' })
    expect(codes({ pluginRegistry: two })).not.toContain('unknown-tag')
    expect(codes({ maxDocumentUtf16: 1 })).toContain('document-length-limit')
    expect(codes()).not.toContain('document-length-limit')
    d.updateDialectConfig({ ...cfg, strictMode: true })
    check(d)
    d.dispose()
  })
})
