import { describe, it, expect } from 'vitest'
import { type DialectConfig } from './contracts'
import { VNextDocumentStore } from './VNextDocumentStore'

const OSU_CONFIG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }

describe('Phase 5.1 & 7A — Strict Parity Closure + Measured Isolated Optimizations', () => {
  it('1. Phase 5.1: 3-tier DiagnosticsOverlay sufficiency (local vs contextual vs global invalidation)', () => {
    // Inner chunk has `[b]inner[/b]` and `[quote]q[/quote]`
    const inner = '[b]inner[/b]\n[quote]q[/quote]'
    const store = VNextDocumentStore.open(inner)

    const dBase = store.diagnostics({ maxDocumentUtf16: 1000 })
    expect(dBase.diagnostics.map(d => d.code)).not.toContain('redundant-nesting')
    expect(dBase.diagnostics.map(d => d.code)).not.toContain('max-quote-depth')
    expect(dBase.tierCounts.global).toBe(0)

    // Wrap the document in `[b][quote][quote][quote]...` -> outer ancestor changes!
    // Contextual tier MUST invalidate & detect BOTH redundant-nesting and max-quote-depth!
    store.edit({ start: 0, end: 0, insertedText: '[b][quote][quote][quote]' })
    store.edit({ start: store.current.source.utf16Length, end: store.current.source.utf16Length, insertedText: '[/quote][/quote][/quote][/b]' })
    const dWrapped = store.diagnostics({ maxDocumentUtf16: 40 })
    const codes = dWrapped.diagnostics.map(d => d.code)
    expect(codes).toContain('redundant-nesting')
    expect(codes).toContain('max-quote-depth')
    expect(codes).toContain('document-length-limit')
    expect(dWrapped.tierCounts.contextual).toBeGreaterThan(0)
    expect(dWrapped.tierCounts.global).toBe(1)

    // Verify additional closed SemanticAnalyzer rules: deprecated-tag, empty-tag, invalid-url-protocol, empty-link
    const edgeStore = VNextDocumentStore.open('[strike]old[/strike][b][/b][url=javascript:alert(1)]xss[/url][url][/url]')
    const edgeCodes = edgeStore.diagnostics().diagnostics.map(d => d.code)
    expect(edgeCodes).toContain('deprecated-tag')
    expect(edgeCodes).toContain('empty-tag')
    expect(edgeCodes).toContain('invalid-url-protocol')
    expect(edgeCodes).toContain('empty-link')
  })

  it('2. Phase 5.1: osu! block-closing newline-eating + Lyne theme + [audio] widget parity', () => {
    // osu! block-closing newline-eating: `[box=T]hi[/box]\nafter` swallows the single `\n` after `[/box]`!
    const boxSrc = '[box=T]hi[/box]\nafter'
    const boxStore = VNextDocumentStore.open(boxSrc, OSU_CONFIG)
    const boxHtml = boxStore.renderHtml({ theme: 'osu' })
    expect(boxHtml).toContain('class="js-spoilerbox bbcode-spoilerbox"')
    expect(boxHtml).toContain('</div></div><span data-bb-nl hidden></span><span class="bb-paragraph">after</span>')
    expect(boxHtml).not.toContain('</div></div><br>')

    // Lyne theme classes + [audio] player with global 20% volume default
    const lyneSrc = '[box=Cyber]body[/box][audio]https://example.com/song.mp3[/audio]'
    const lyneStore = VNextDocumentStore.open(lyneSrc)
    const lyneHtml = lyneStore.renderHtml({ theme: 'lyne' })
    expect(lyneHtml).toContain('class="lyne-box"')
    expect(lyneHtml).toContain('lyne-audio-player')
    expect(lyneHtml).toContain('data-volume="0.2"')
  })
})
