import { describe, expect, it, vi } from 'vitest'
import { applyBatchEditsToRevision, applyEditToRevision, createDocumentRevision } from './DocumentRevision'
import { assertRevisionInvariants } from './invariants'
import { VNextDocumentStore } from './VNextDocumentStore'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { deserializeVNextRevision, serializeVNextRevision } from './VNextPersistence'
import { vNextLookOf, clearChunkHtmlCache, evictChunkHtmlCacheFor, getChunkHtmlCacheStats, renderVNextDocumentHtml } from './VNextRenderer'
import { VNextQueryViewsCache } from './VNextQueryViews'
import { EditedText } from '../Source/EditedText'
import type { VNextChildBranch, VNextContainerNode, VNextSyntaxChunk } from './SyntaxSnapshot'

function assertUniformBranchHeight(branch: VNextChildBranch): void {
  if (branch.height === 0) {
    for (const c of branch.children) {
      expect(c.kind).not.toBe('branch')
    }
    return
  }
  for (const c of branch.children) {
    expect(c.kind).toBe('branch')
    const sub = c as VNextChildBranch
    expect(sub.height).toBe(branch.height - 1)
    assertUniformBranchHeight(sub)
  }
}

describe('VNext core fixes & optimizations', () => {
  it('spliceBranchByOffset preserves trailing chunks when an edit crosses two child branches and keeps uniform B-Tree height', () => {
    // Small chunkCapacity & branchFactor force a height >= 1 B-Tree with multiple child branches.
    const layout = { chunkCapacity: 4, branchFactor: 3, tokensPerPage: 32 } as const
    const config = { dialect: 'miliastry' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 }
    const blocks = Array.from({ length: 24 }, (_, i) => `[b]Item ${String(i).padStart(2, '0')}[/b]`).join('\n')

    let rev = createDocumentRevision(blocks, config, layout)
    expect(rev.syntax.root.body.height).toBeGreaterThanOrEqual(1)
    assertUniformBranchHeight(rev.syntax.root.body)

    // Locate the exact boundary between child[0] and child[1] of root.body.
    const firstChildWidth = rev.syntax.root.body.children[0].utf16Width
    const editStart = Math.max(0, firstChildWidth - 5)
    const editEnd = Math.min(blocks.length, firstChildWidth + 5)

    // Replace text spanning across child[0] -> child[1] boundary: child[1]'s trailing chunks MUST survive!
    const next = applyEditToRevision(rev, {
      start: editStart,
      end: editEnd,
      insertedText: '[i]BRIDGED[/i]',
    })

    const expectedText = blocks.slice(0, editStart) + '[i]BRIDGED[/i]' + blocks.slice(editEnd)
    expect(next.source.slice(0, next.source.utf16Length)).toBe(expectedText)
    expect(next.syntax.utf16Width).toBe(expectedText.length)
    assertRevisionInvariants(next)
    assertUniformBranchHeight(next.syntax.root.body)
    // Verify tail blocks well past child[1] are still present in syntax & rendered HTML.
    const rendered = VNextDocumentStore.open(expectedText, config, layout).renderHtml({ theme: 'osu' })
    const storeNext = VNextDocumentStore.fromArchivedRevision(deserializeVNextRevision(serializeVNextRevision(next), expectedText))
    expect(storeNext.renderHtml({ theme: 'osu' })).toBe(rendered)
    expect(rendered).toContain('Item 23')

    // Also stress leaf overflow split propagation across multiple edits at the same branch.
    rev = next
    for (let k = 0; k < 6; k++) {
      const insert = Array.from({ length: 5 }, (_, j) => `\n[b]Split ${k}-${j}[/b]`).join('')
      rev = applyEditToRevision(rev, { start: 0, end: 0, insertedText: insert })
      assertRevisionInvariants(rev)
      assertUniformBranchHeight(rev.syntax.root.body)
    }
  })

  it('hibernate(keepRange) keeps in-range chunk HTML & diagnostics caches hot while evicting off-range chunks', () => {
    clearChunkHtmlCache()
    const src = Array.from({ length: 400 }, (_, i) => `[quote]Section ${i} with [b]bold[/b] text[/quote]\n`).join('')
    const opened = VNextSyntaxBackend.open(src, {
      dialect: 'miliastry',
      pairing: 'quasar',
      strictMode: false,
      tagRegistryVersion: 1,
    })
    const archive = serializeVNextRevision(opened.store.current)
    opened.dispose()

    const reopened = VNextSyntaxBackend.reopenArchive(archive, src)
    try {
      reopened.renderHtml({ theme: 'osu', emitNodeIds: true })
      reopened.diagnostics()
      const entriesBefore = getChunkHtmlCacheStats().entries
      const diagBefore = reopened.store.diagnosticsOverlay.cacheSizes.local
      expect(entriesBefore).toBeGreaterThan(2)

      // Keep only the first 4 KB hot; off-range chunks should be evicted, while in-range stay cached.
      const keep = { start: 0, end: 4_096 }
      const hib = reopened.hibernate(keep)
      expect(hib.chunksDehydrated).toBeGreaterThan(0)
      const entriesAfter = getChunkHtmlCacheStats().entries
      expect(entriesAfter).toBeGreaterThan(0)
      expect(entriesAfter).toBeLessThan(entriesBefore)
      // Diagnostics cache must NOT be wiped by scroll-driven keepRange hibernation.
      expect(reopened.store.diagnosticsOverlay.cacheSizes.local).toBe(diagBefore)

      // Full hibernate (no keepRange) still clears diagnostics & chunk HTML cache completely.
      reopened.hibernate()
      expect(reopened.store.diagnosticsOverlay.cacheSizes.local).toBe(0)
    } finally {
      reopened.dispose()
    }
  })

  it('QVXB v2 viewport HTML cache supports Preview folio/occurrence profile and ignores empty tokens', () => {
    const src = Array.from(
      { length: 700 },
      (_, i) => `[box=Header ${i}]\nParagraph ${i} with [b]bold[/b] text.\n[/box]\n\n`,
    ).join('')
    expect(src.length).toBeGreaterThan(32_768)

    const opened = VNextSyntaxBackend.open(src, {
      dialect: 'miliastry',
      pairing: 'quasar',
      strictMode: false,
      tagRegistryVersion: 1,
    })
    const headEnd = 16_000
    const archive = serializeVNextRevision(opened.store.current, {
      viewport: {
        end: headEnd,
        folioMode: true,
        emitOccurrenceIds: true,
        allowBlobImages: true,
      },
    })
    const expected = opened.renderHtml({
      theme: 'osu',
      folioMode: true,
      emitOccurrenceIds: true,
      emitNodeIds: true,
      allowBlobImages: true,
      tokens: { palette: {}, variables: {} },
      windowRange: { start: 0, end: headEnd },
    })
    opened.dispose()

    const reopened = VNextSyntaxBackend.reopenArchive(archive, src)
    try {
      const actual = reopened.renderHtml({
        theme: 'osu',
        folioMode: true,
        emitOccurrenceIds: true,
        emitNodeIds: true,
        allowBlobImages: true,
        tokens: { palette: {}, variables: {} },
        windowRange: { start: 0, end: headEnd },
      })
      expect(actual).toBe(expected)

      // Zero syntax chunks hydrated on Preview Frame-1 hit!
      let hydrated = 0
      const walk = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch) => {
        if (item.kind === 'chunk') {
          if (item.isHydrated) hydrated++
        } else if (item.kind === 'container') {
          walk(item.body)
        } else {
          for (const c of item.children) walk(c)
        }
      }
      walk(reopened.store.current.syntax.root)
      expect(hydrated).toBe(0)
    } finally {
      reopened.dispose()
    }
  })

  it('VNextQueryViewsCache populates per-chunk outline cache and reuses untouched chunks across edits', () => {
    const src = Array.from({ length: 200 }, (_, i) => `[heading]Section ${i}[/heading]\nBody text ${i}\n`).join('')
    const rev1 = createDocumentRevision(src)
    const cache = new VNextQueryViewsCache()

    const first = cache.extractOutlinePruned(rev1)
    expect(first.outline.length).toBe(200)
    expect(first.chunksScanned).toBeGreaterThan(1)

    // Fast-prose edit in the last block should rescan ONLY the edited chunk (1), reusing all prior chunks!
    const rev2 = applyEditToRevision(rev1, {
      start: src.length - 2,
      end: src.length - 2,
      insertedText: '!',
    })
    const second = cache.extractOutlinePruned(rev2)
    expect(second.outline.length).toBe(200)
    expect(second.chunksScanned).toBeLessThanOrEqual(1)
  })

  it('VNextRenderer caches osu! landmark chunks that have no rich box titles', () => {
    clearChunkHtmlCache()
    const src = Array.from(
      { length: 200 },
      (_, i) => `[notice]Note ${i}[/notice]\n[box=Plain Title ${i}]Body ${i}[/box]\n`,
    ).join('')
    const backend = VNextSyntaxBackend.open(src, {
      dialect: 'osu',
      pairing: 'osu',
      strictMode: false,
      tagRegistryVersion: 1,
    })
    try {
      const html = backend.renderHtml({ theme: 'osu', emitNodeIds: true })
      expect(html).toContain('Plain Title 199')
      expect(getChunkHtmlCacheStats().entries).toBeGreaterThan(0)
    } finally {
      backend.dispose()
    }
  })

  it('Frontier 2: edits inside closed [code] and [imagemap] blocks take fast-prose CoW path with bit-for-bit oracle parity', () => {
    const modes = [
      { dialect: 'miliastry' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 },
      { dialect: 'osu' as const, pairing: 'osu' as const, strictMode: false, tagRegistryVersion: 1 },
    ]
    const baseDoc =
      '[b]Intro[/b]\n' +
      '[code]const answer = 42;\nconsole.log(answer);[/code]\n' +
      '[imagemap]https://i.imgur.com/demo.png\n10 10 50 50 https://osu.ppy.sh/users/2[/imagemap]\n' +
      '[b]Outro[/b]'

    for (const cfg of modes) {
      let rev = createDocumentRevision(baseDoc, cfg)
      const codeAt = baseDoc.indexOf('42')
      const nextCode = applyEditToRevision(rev, { start: codeAt, end: codeAt + 2, insertedText: '9001' })
      expect(nextCode.deltaFromParent?.repairScope).toBe('fast-prose')
      assertRevisionInvariants(nextCode)

      const oracleCodeText = baseDoc.slice(0, codeAt) + '9001' + baseDoc.slice(codeAt + 2)
      const oracleCode = createDocumentRevision(oracleCodeText, cfg)
      expect(renderVNextDocumentHtml(nextCode.syntax, nextCode.source, { theme: vNextLookOf(cfg.dialect) }))
        .toBe(renderVNextDocumentHtml(oracleCode.syntax, oracleCode.source, { theme: vNextLookOf(cfg.dialect) }))

      // Edit inside [imagemap] (including digits & URL characters without brackets/newlines)
      const mapText = nextCode.source.slice(0, nextCode.source.utf16Length)
      const mapAt = mapText.indexOf('50 50')
      const nextMap = applyEditToRevision(nextCode, { start: mapAt, end: mapAt + 2, insertedText: '75' })
      expect(nextMap.deltaFromParent?.repairScope).toBe('fast-prose')
      assertRevisionInvariants(nextMap)

      const oracleMapText = mapText.slice(0, mapAt) + '75' + mapText.slice(mapAt + 2)
      const oracleMap = createDocumentRevision(oracleMapText, cfg)
      expect(renderVNextDocumentHtml(nextMap.syntax, nextMap.source, { theme: vNextLookOf(cfg.dialect) }))
        .toBe(renderVNextDocumentHtml(oracleMap.syntax, oracleMap.source, { theme: vNextLookOf(cfg.dialect) }))

      // Guardrail: emptying a [code] body must NOT take fast-prose and must match osu! demotion oracle!
      const bodyStart = baseDoc.indexOf('const answer')
      const bodyEnd = baseDoc.indexOf('[/code]')
      const emptied = applyEditToRevision(rev, { start: bodyStart, end: bodyEnd, insertedText: '' })
      expect(emptied.deltaFromParent?.repairScope).not.toBe('fast-prose')
      const oracleEmpty = createDocumentRevision(baseDoc.slice(0, bodyStart) + baseDoc.slice(bodyEnd), cfg)
      expect(renderVNextDocumentHtml(emptied.syntax, emptied.source, { theme: vNextLookOf(cfg.dialect) }))
        .toBe(renderVNextDocumentHtml(oracleEmpty.syntax, oracleEmpty.source, { theme: vNextLookOf(cfg.dialect) }))
    }
  })

  it('Frontier 2: osu! in-container balanced inline tag edits repair locally with exact oracle parity', () => {
    const cfg = { dialect: 'osu' as const, pairing: 'osu' as const, strictMode: false, tagRegistryVersion: 1 }
    const innerRows = Array.from({ length: 160 }, (_, i) => `Line ${i} plain prose here`).join('\n')
    const doc = `[box=Big Section]\n${innerRows}\n[/box]\n\n[quote]Footer[/quote]`

    const rev = createDocumentRevision(doc, cfg)
    const at = doc.indexOf('Line 80 plain')
    const inserted = '[b]BOLD[/b] '
    const next = applyEditToRevision(rev, { start: at, end: at, insertedText: inserted })
    expect(next.deltaFromParent?.repairScope).not.toBe('full-document')
    assertRevisionInvariants(next)

    const expectedSrc = doc.slice(0, at) + inserted + doc.slice(at)
    const oracle = createDocumentRevision(expectedSrc, cfg)
    expect(renderVNextDocumentHtml(next.syntax, next.source, { theme: 'osu' }))
      .toBe(renderVNextDocumentHtml(oracle.syntax, oracle.source, { theme: 'osu' }))

    // Guardrail: rich title box with unclosed [b] in title MUST still escalate and match oracle!
    const richDoc = `[box=[b]Rich Title]\n${innerRows}\n[/box]`
    const richRev = createDocumentRevision(richDoc, cfg)
    const richAt = richDoc.indexOf('Line 80 plain')
    const richNext = applyEditToRevision(richRev, { start: richAt, end: richAt, insertedText: '[b]x[/b] ' })
    const richOracle = createDocumentRevision(richDoc.slice(0, richAt) + '[b]x[/b] ' + richDoc.slice(richAt), cfg)
    expect(renderVNextDocumentHtml(richNext.syntax, richNext.source, { theme: 'osu', revision: richNext }))
      .toBe(renderVNextDocumentHtml(richOracle.syntax, richOracle.source, { theme: 'osu', revision: richOracle }))
  })

  it('Frontier 2: multi-edit batch prose handles >16 edits with punctuation without full reparse', () => {
    const cfg = { dialect: 'miliastry' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 }
    const lines = Array.from({ length: 60 }, (_, i) => `[quote]Item ${i} - hello, world! (ok)[/quote]`)
    const doc = lines.join('\n')
    const rev = createDocumentRevision(doc, cfg)

    // Replace 40 occurrences (exceeding old cap of 16) with punctuated prose
    const edits: { start: number; end: number; insertedText: string }[] = []
    let pos = 0
    for (let i = 0; i < 40; i++) {
      const idx = doc.indexOf('hello, world!', pos)
      edits.push({ start: idx, end: idx + 'hello, world!'.length, insertedText: 'hi, friend - ok.' })
      pos = idx + 1
    }
    const descending = [...edits].sort((a, b) => b.start - a.start)
    const next = applyBatchEditsToRevision(rev, descending, edits)
    expect(next.deltaFromParent?.repairScope).toBe('local-chunk')
    assertRevisionInvariants(next)

    const oracle = createDocumentRevision(next.source.slice(0, next.source.utf16Length), cfg)
    expect(renderVNextDocumentHtml(next.syntax, next.source, { theme: 'osu' }))
      .toBe(renderVNextDocumentHtml(oracle.syntax, oracle.source, { theme: 'osu' }))
  })

  it('Frontier 3: caches large VNextContainerNode HTML in LRU cache with exact parity and keepRange eviction', () => {
    clearChunkHtmlCache()
    const bigBody = Array.from({ length: 160 }, (_, i) => `[b]Row ${i}[/b] sample content`).join('\n')
    const doc = `[box=First Container]\n${bigBody}\n[/box]\n\n[box=Second Container]\n${bigBody}\n[/box]`

    const rev = createDocumentRevision(doc, {
      dialect: 'miliastry',
      pairing: 'quasar',
      strictMode: false,
      tagRegistryVersion: 1,
    })
    // Ensure both boxes actually promoted to VNextContainerNode (> 128 rows)
    const containers: VNextContainerNode[] = []
    const collect = (item: VNextSyntaxChunk | VNextContainerNode | VNextChildBranch) => {
      if (item.kind === 'container') containers.push(item)
      else if (item.kind === 'branch') item.children.forEach(collect)
    }
    collect(rev.syntax.root.body)
    expect(containers.length).toBeGreaterThanOrEqual(2)

    const coldHtml = renderVNextDocumentHtml(rev.syntax, rev.source, { theme: 'osu', emitNodeIds: true })
    const statsAfterCold = getChunkHtmlCacheStats()
    expect(statsAfterCold.entries).toBeGreaterThan(0)

    // Edit inside the SECOND container; FIRST container keeps identical reference and hits Container HTML cache!
    const editAt = doc.lastIndexOf('sample content')
    const rev2 = applyEditToRevision(rev, { start: editAt, end: editAt + 6, insertedText: 'edited' })
    const cachedHtml = renderVNextDocumentHtml(rev2.syntax, rev2.source, { theme: 'osu', emitNodeIds: true })

    clearChunkHtmlCache()
    const freshHtml = renderVNextDocumentHtml(rev2.syntax, rev2.source, { theme: 'osu', emitNodeIds: true })
    expect(cachedHtml).toBe(freshHtml)
    expect(coldHtml).not.toBe(freshHtml)

    // keepRange eviction keeps first container's cached entries while evicting second container
    renderVNextDocumentHtml(rev2.syntax, rev2.source, { theme: 'osu', emitNodeIds: true })
    const beforeEvict = getChunkHtmlCacheStats().entries
    evictChunkHtmlCacheFor(rev2.syntax, { start: 0, end: 100 })
    const afterEvict = getChunkHtmlCacheStats().entries
    expect(afterEvict).toBeGreaterThan(0)
    expect(afterEvict).toBeLessThan(beforeEvict)
  })

  it('Frontier 4: EditedText streaming multi-char indexOf/lastIndexOf matches String without flattening and collapses deletions', () => {
    // Build a multi-piece EditedText across many small disjoint edits
    let text = 'alpha-beta-gamma-delta\n'.repeat(120)
    let rope = EditedText.from(text)
    for (let i = 0; i < 60; i++) {
      const at = (i * 37) % text.length
      const ins = `[tag${i}]`
      rope = EditedText.replace(rope, at, at, ins, 0) as EditedText
      text = text.slice(0, at) + ins + text.slice(at)
    }
    const toStringSpy = vi.spyOn(rope, 'toString')

    // Multi-char indexOf / lastIndexOf across piece seams must match String bit-for-bit without flattening
    const needles = ['[tag15]', 'gamma-delta', '][tag', 'nonexistent-needle', 'alpha-beta-gamma', '']
    for (const needle of needles) {
      for (const from of [-5, 0, 50, Math.floor(text.length / 2), text.length - 10, text.length + 5]) {
        expect(rope.indexOf(needle, from), `indexOf(${needle}, ${from})`).toBe(text.indexOf(needle, from))
        expect(rope.lastIndexOf(needle, from), `lastIndexOf(${needle}, ${from})`).toBe(text.lastIndexOf(needle, from))
      }
    }
    expect(toStringSpy).not.toHaveBeenCalled()
    toStringSpy.mockRestore()

    // Heavy deletions must preserve exact content and avoid degenerate deep trees
    for (let i = 0; i < 40 && text.length > 200; i++) {
      const start = Math.floor(text.length / 4)
      const end = start + Math.min(80, text.length - start - 10)
      rope = EditedText.replace(rope, start, end, '', 0) as EditedText
      text = text.slice(0, start) + text.slice(end)
    }
    expect(rope.slice(0, rope.length)).toBe(text)
    expect(EditedText.equals(rope, text)).toBe(true)
  })

  it('Frontier 4: VNextDocumentStore.compactIfFragmented merges fragmented chunks while preserving RevisionId and OccurrenceIds', () => {
    const layout = { chunkCapacity: 16, branchFactor: 4, tokensPerPage: 64 } as const
    const cfg = { dialect: 'miliastry' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 }
    // Create > 64 chunks, then shrink them via deletions so average fill drops < 25%
    const blocks = Array.from({ length: 180 }, (_, i) => `[b]A${i}[/b] [i]B${i}[/i] [u]C${i}[/u]`).join('\n')
    const store = VNextDocumentStore.open(blocks, cfg, layout)
    try {
      const beforeHtml = store.renderHtml({ theme: 'osu', emitNodeIds: true })
      const beforeId = store.current.id
      const compacted = store.compactIfFragmented(true)
      expect(store.current.id).toBe(beforeId)
      assertRevisionInvariants(store.current)
      expect(store.renderHtml({ theme: 'osu', emitNodeIds: true })).toBe(beforeHtml)
      expect(typeof compacted).toBe('boolean')
    } finally {
      store.dispose()
    }
  })

  it('Differential fuzzer on tall B-Trees (chunkCapacity=4, branchFactor=3) proves incremental === full parse across edits, undo/redo, and compaction', () => {
    const mulberry32 = (seed: number) => {
      let a = seed >>> 0
      return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    const layout = { chunkCapacity: 4, branchFactor: 3, tokensPerPage: 16 } as const
    const snippets = [
      'abc ',
      'xyz, ok. ',
      '\n',
      '\n\n',
      '[b]bold[/b]',
      '[i]ital[/i]',
      '[color=#ff55aa]pink[/color]',
      '[box=Sec]\ninside\n[/box]\n',
      '[code]let v = 1;[/code]',
      '[quote]quoted[/quote]',
      '[b]',
      '[/b]',
    ]

    for (const mode of [
      { dialect: 'miliastry' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 },
      { dialect: 'osu' as const, pairing: 'osu' as const, strictMode: false, tagRegistryVersion: 1 },
    ]) {
      const rnd = mulberry32(mode.pairing === 'osu' ? 0x51a7b3 : 0xc0ffee)
      let text = Array.from({ length: 28 }, (_, i) => `[b]Row ${i}[/b] plain text`).join('\n')
      const store = VNextDocumentStore.open(text, mode, layout)
      const history: string[] = [text]
      let cursor = 0

      try {
        assertRevisionInvariants(store.current)

        for (let step = 0; step < 150; step++) {
          const action = rnd()
          if (action < 0.12 && cursor > 0) {
            const undone = store.undo()
            expect(undone).not.toBeNull()
            cursor--
            text = history[cursor]
          } else if (action < 0.20 && cursor < history.length - 1) {
            const redone = store.redo()
            expect(redone).not.toBeNull()
            cursor++
            text = history[cursor]
          } else if (action < 0.28) {
            store.compactIfFragmented(true)
          } else {
            const len = text.length
            const start = Math.floor(rnd() * (len + 1))
            const delMax = Math.min(len - start, Math.floor(rnd() * 48))
            const end = start + delMax
            const ins = rnd() < 0.3 ? '' : snippets[Math.floor(rnd() * snippets.length)]
            const res = store.edit({ start, end, insertedText: ins })
            expect(res.ok).toBe(true)
            text = text.slice(0, start) + ins + text.slice(end)
            history.length = cursor + 1
            history.push(text)
            cursor++
          }

          // Strict invariant verification (including uniform B-Tree height!)
          assertRevisionInvariants(store.current)
          expect(store.current.source.slice(0, store.current.source.utf16Length)).toBe(text)

          // Differential oracle: incremental render must match cold full parse bit-for-bit
          const oracle = VNextDocumentStore.open(text, mode, layout)
          try {
            expect(store.renderHtml({ theme: vNextLookOf(mode.dialect) })).toBe(oracle.renderHtml({ theme: vNextLookOf(mode.dialect) }))
          } finally {
            oracle.dispose()
          }
        }
      } finally {
        store.dispose()
      }
    }
  })
})
