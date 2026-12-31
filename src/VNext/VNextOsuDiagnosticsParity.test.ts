import { describe, expect, it } from 'vitest'
import type { DialectConfig } from './contracts'
import { createDocumentRevision } from './DocumentRevision'
import { VNextDiagnosticsOverlay } from './VNextDiagnostics'
import { VNextDocumentStore } from './VNextDocumentStore'
import { applyUtf16EditsToString } from './VNextEditPlan'
import { applyAllVNextFixes, createDefaultVNextCodeFixRegistry } from './VNextFixes'

const OSU_CFG: DialectConfig = { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 }
const MILI_CFG: DialectConfig = { dialect: 'miliastry', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 }
const LYNE_CFG: DialectConfig = { dialect: 'lyne', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 }

function codesOf(source: string, cfg: DialectConfig): string[] {
  const rev = createDocumentRevision(source, cfg)
  return new VNextDiagnosticsOverlay().analyze(rev).diagnostics.map((d) => d.code)
}

function diagsOf(source: string, cfg: DialectConfig) {
  const rev = createDocumentRevision(source, cfg)
  return new VNextDiagnosticsOverlay().analyze(rev).diagnostics
}

describe('VNextDiagnostics — osu! ground-truth parity (osu & miliastry dialects)', () => {
  it.each([
    ['osu', OSU_CFG],
    ['miliastry', MILI_CFG],
  ] as const)('catches [size] wrapping [centre] and nested [size] inside [size] in %s', (_label, cfg) => {
    const source = [
      '[notice]',
      '[size=150][centre]',
      '[color=#7FE0C4]—[/color]',
      '[size=50][url=https://discord.gg/][color=#B8F5D8]Discord[/color][/url][/size]',
      '[/centre][/size]',
      '[/notice]',
    ].join('\n')

    const diags = diagsOf(source, cfg)
    const unsup = diags.filter((d) => d.code === 'osu-unsupported-nesting')
    expect(unsup.length).toBeGreaterThanOrEqual(2)
    expect(unsup.some((d) => d.message.includes('centre'))).toBe(true)
    expect(unsup.some((d) => d.message.includes('[size]'))).toBe(true)
    // Never misreport a known osu! tag as an unknown tag or self-suggest `[size] -> [size]`.
    expect(diags.some((d) => d.code === 'unknown-tag')).toBe(false)
  })

  it('flags a block inside [heading], and its fix puts the heading inside', () => {
    for (const block of ['centre', 'left', 'notice', 'quote']) {
      const src = `[heading][${block}]hi[/${block}][/heading]`
      expect(codesOf(src, OSU_CFG), src).toContain('osu-unsupported-nesting')
      expect(codesOf(src, MILI_CFG), src).toContain('osu-unsupported-nesting')
    }
    expect(codesOf('[centre][heading]hi[/heading][/centre]', MILI_CFG)).not.toContain('osu-unsupported-nesting')
    expect(codesOf('[heading][size=150]hi[/size][/heading]', MILI_CFG)).not.toContain('osu-unsupported-nesting')

    const src = '[heading][centre]hi[/centre][/heading]'
    const rev = createDocumentRevision(src, MILI_CFG)
    const found = diagsOf(src, MILI_CFG).find((d) => d.code === 'osu-unsupported-nesting')!
    const edits = createDefaultVNextCodeFixRegistry().get(found.code)!.computeEdits(found, rev)
    expect(applyUtf16EditsToString(src, edits)).toBe('[centre][heading]hi[/heading][/centre]')
  })

  it.each([
    ['osu', OSU_CFG],
    ['miliastry', MILI_CFG],
  ] as const)('flags HTMLPurifier <span>-wiped blocks ([color]/[size]/[spoiler] wrapping alignment or blocks) in %s', (_label, cfg) => {
    for (const src of [
      '[color=#ff0000][centre]hi[/centre][/color]',
      '[size=150][left]hi[/left][/size]',
      '[spoiler][right]hi[/right][/spoiler]',
      '[color=#ff0000][heading]hi[/heading][/color]',
      '[size=150][notice]hi[/notice][/size]',
      '[size=150][code]a[/code][/size]',
      '[url=https://example.com][box=Title]hi[/box][/url]',
    ]) {
      expect(codesOf(src, cfg), src).toContain('osu-unsupported-nesting')
    }
  })

  it.each([
    ['osu', OSU_CFG],
    ['miliastry', MILI_CFG],
  ] as const)('does not flag [b][centre] where HTMLPurifier reopens <strong> in %s', (_label, cfg) => {
    expect(codesOf('[b][centre]hi[/centre][/b]', cfg)).not.toContain('osu-unsupported-nesting')
  })

  it.each([
    ['osu', OSU_CFG],
    ['miliastry', MILI_CFG],
  ] as const)('catches non-nesting lazy-regex osu! tags in %s', (_label, cfg) => {
    expect(codesOf('[centre]a[centre]b[/centre]c[/centre]', cfg)).toContain('osu-nested-alignment')
    expect(codesOf('[left]a[left]b[/left]c[/left]', cfg)).toContain('osu-nested-alignment')
    expect(codesOf('[notice]a[notice]b[/notice]c[/notice]', cfg)).toContain('osu-unsupported-nesting')
    expect(codesOf('[c]a[c]b[/c]c[/c]', cfg)).toContain('osu-unsupported-nesting')
    expect(codesOf('[size=150]a[size=50]b[/size]c[/size]', cfg)).toContain('osu-unsupported-nesting')
    expect(codesOf('[b]a[b]b[/b]c[/b]', cfg)).toContain('redundant-nesting')
    expect(diagsOf('[b]a[b]b[/b]c[/b]', cfg).find((d) => d.code === 'redundant-nesting')?.severity).toBe('warning')
  })

  it.each([
    ['osu', OSU_CFG],
    ['miliastry', MILI_CFG],
  ] as const)('catches uppercase tags, [center], [colour], and auto-fixes them in %s', (_label, cfg) => {
    expect(codesOf('[B]hi[/B]', cfg)).toContain('osu-uppercase-tag')
    expect(codesOf('[center]hi[/center]', cfg)).toContain('deprecated-tag')
    expect(codesOf('[colour=#ff0000]hi[/colour]', cfg)).toContain('deprecated-tag')
    expect(codesOf('[center]hi[/center]', cfg)).not.toContain('unknown-tag')
    expect(codesOf('[colour=#ff0000]hi[/colour]', cfg)).not.toContain('unknown-tag')

    const rev = createDocumentRevision('[B]hi[/B]', cfg)
    const diags = new VNextDiagnosticsOverlay().analyze(rev).diagnostics
    const batch = applyAllVNextFixes(rev, diags)
    expect(batch.revision.source.slice(0, batch.revision.source.utf16Length)).toBe('[b]hi[/b]')
  })

  it.each([
    ['osu', OSU_CFG],
    ['miliastry', MILI_CFG],
  ] as const)('enforces strict osu! color, size, url, quote, img, profile, code, spoilerbox, and imagemap rules in %s', (_label, cfg) => {
    // 3-digit hex & rgb() fail in osu!
    expect(codesOf('[color=#fff]hi[/color]', cfg)).toContain('INVALID_COLOR')
    expect(codesOf('[color=rgb(255,0,0)]hi[/color]', cfg)).toContain('INVALID_COLOR')
    expect(codesOf('[color=#6EE7C8]hi[/color]', cfg)).toEqual([])
    expect(codesOf('[color=crimson]hi[/color]', cfg)).toEqual([])

    // Non-integer [size] fails in osu!
    expect(codesOf('[size=150%]hi[/size]', cfg)).toContain('INVALID_SIZE')
    expect(codesOf('[size=150]hi[/size]', cfg)).toEqual([])

    // Multiline single-line tags fail in osu!
    expect(codesOf('[heading]a\nb[/heading]', cfg)).toContain('osu-multiline-tag')
    expect(codesOf('[c]a\nb[/c]', cfg)).toContain('osu-multiline-tag')
    expect(codesOf('[url=https://a.com]a\nb[/url]', cfg)).toContain('osu-multiline-tag')

    // Strict osu! URL protocols & Markdown links
    expect(codesOf('[url=mailto:a@b.com]hi[/url]', cfg)).toContain('invalid-url-protocol')
    expect(codesOf('[url=/users/1]hi[/url]', cfg)).toContain('invalid-url-protocol')
    expect(codesOf('[url=#top]hi[/url]', cfg)).toContain('invalid-url-protocol')
    expect(codesOf('[url=https://a.com][/url]', cfg)).toContain('empty-link')
    expect(codesOf('[url=[https://a.com](https://a.com?utm_source=x)]hi[/url]', cfg)).toContain('url-markdown-link')

    // [quote=Author] requires double quotes
    expect(codesOf('[quote=Author]hi[/quote]', cfg)).toContain('osu-invalid-quote')
    expect(codesOf('[quote="Author"]hi[/quote]', cfg)).toEqual([])

    // [img] rejects attributes, empty, and '[' / nested tags
    expect(codesOf('[img=100]https://a.com/x.png[/img]', cfg)).toContain('osu-invalid-img')
    expect(codesOf('[img][/img]', cfg)).toContain('osu-invalid-img')
    expect(codesOf('[img][b]https://a.com/x.png[/b][/img]', cfg)).toContain('osu-invalid-img')
    expect(codesOf('[img][img][/img][/img]', cfg)).toContain('osu-invalid-img')
    expect(codesOf('[img]https://a.com/x.png[/img]', cfg)).toEqual([])

    // [box] requires '=', [spoilerbox] forbids '='
    expect(codesOf('[box]hi[/box]', cfg)).toContain('box-missing-equals')
    expect(codesOf('[box=Title]hi[/box]', cfg)).toEqual([])
    expect(codesOf('[spoilerbox]hi[/spoilerbox]', cfg)).toEqual([])
    expect(codesOf('[spoilerbox=Title]hi[/spoilerbox]', cfg)).toContain('osu-titled-spoilerbox')

    // Empty [code][/code] renders literally in osu!
    expect(codesOf('[code][/code]', cfg)).toContain('empty-tag')

    // Invalid [profile] ID
    expect(codesOf('[profile=abc]user[/profile]', cfg)).toContain('osu-invalid-profile')
    expect(codesOf('[profile=123]user[/profile]', cfg)).toEqual([])

    // [imagemap] validation
    expect(codesOf('[imagemap]\nhttps://a.com/x.png\n[/imagemap]', cfg)).toContain('osu-invalid-imagemap')
    expect(codesOf('[imagemap]\nhttps://a.com/x.png\n0 0 10% 10% https://a.com\n[/imagemap]', cfg)).toContain('osu-invalid-imagemap')
    expect(codesOf('[imagemap]\nhttps://a.com/x.png\n0 0 10 10 https://a.com\n[/imagemap]', cfg)).toEqual([])
  })

  it('never leaks osu!-only restrictions into lyne dialect', () => {
    expect(codesOf('[color=#fff]hi[/color]', LYNE_CFG)).toEqual([])
    expect(codesOf('[size=150][centre]hi[/centre][/size]', LYNE_CFG)).toEqual([])
    expect(codesOf('[B]hi[/B]', LYNE_CFG)).toEqual([])
  })

  it('preserves incremental cache sufficiency when toggling osu! pitfalls across edits', () => {
    const store = VNextDocumentStore.open('[heading]Title[/heading]\n[color=#6EE7C8]ok[/color]', MILI_CFG)
    expect(store.diagnostics().diagnostics).toEqual([])

    // Introduce newline inside [heading] -> must invalidate rootClean and emit osu-multiline-tag
    expect(store.edit({ start: 11, end: 11, insertedText: '\n' }).ok).toBe(true)
    const inc = store.diagnostics()
    const oracle = new VNextDiagnosticsOverlay().analyze(store.current)
    expect(inc.diagnostics).toEqual(oracle.diagnostics)
    expect(inc.diagnostics.map((d) => d.code)).toContain('osu-multiline-tag')

    // Change #6EE7C8 -> #fff -> must emit INVALID_COLOR matching fresh oracle
    const hexPos = store.current.source.slice(0, store.current.source.utf16Length).indexOf('#6EE7C8')
    expect(store.edit({ start: hexPos, end: hexPos + 7, insertedText: '#fff' }).ok).toBe(true)
    const inc2 = store.diagnostics()
    const oracle2 = new VNextDiagnosticsOverlay().analyze(store.current)
    expect(inc2.diagnostics).toEqual(oracle2.diagnostics)
    expect(inc2.diagnostics.map((d) => d.code)).toContain('INVALID_COLOR')
    store.dispose()
  })
})
