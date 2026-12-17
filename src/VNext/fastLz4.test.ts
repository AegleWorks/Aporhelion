import { describe, it, expect } from 'vitest'
import {
  compressUtf8String,
  decompressUtf8String,
  lz4CompressBlock,
  lz4DecompressBlock,
} from './fastLz4'
import {
  deserializeVNextRevision,
  PersistenceCorruptionError,
  serializeVNextRevision,
} from './VNextPersistence'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { assertRevisionInvariants } from './invariants'
import { planVNextProgressiveSlices } from './VNextRenderer'
import { toTokenResolver } from '../Tokens/TokenResolver'

describe('fastLz4 + QVXB v2 compact lazy persistence', () => {
  it('round-trips arbitrary UTF-8, emojis, overlapping RLE runs, and incompressible payloads', () => {
    const samples = [
      '',
      'short',
      'a'.repeat(50_000),
      'abc'.repeat(10_000),
      '[b][color=#ff0055]こんにちは 🌌🔥[/color][/b]\n'.repeat(500),
      // Pseudo-random incompressible text
      Array.from({ length: 2048 }, (_, i) => String.fromCharCode(33 + ((i * 7919 + (i >> 2) * 104729) % 90))).join(''),
    ]
    for (const s of samples) {
      const packed = compressUtf8String(s)
      const restored = decompressUtf8String(packed.data, packed.rawByteLen, packed.compressed)
      expect(restored).toBe(s)
      expect(packed.data.buffer.byteLength).toBe(packed.data.byteLength)
    }

    // Repetitive RLE input must compress aggressively
    const raw = new TextEncoder().encode('X'.repeat(20_000))
    const comp = lz4CompressBlock(raw)
    expect(comp).not.toBeNull()
    expect(comp!.byteLength).toBeLessThan(200)
    const decompressed = lz4DecompressBlock(comp!, raw.byteLength)
    expect(decompressed.byteLength).toBe(raw.byteLength)
    expect(new TextDecoder().decode(decompressed)).toBe('X'.repeat(20_000))
  })

  it('rejects truncated or corrupted LZ4 blocks fail-closed', () => {
    const raw = new TextEncoder().encode('[quote]hello world[/quote]\n'.repeat(200))
    const comp = lz4CompressBlock(raw)!
    expect(() => lz4DecompressBlock(comp.subarray(0, comp.byteLength - 4), raw.byteLength)).toThrow()
    expect(() => lz4DecompressBlock(comp, raw.byteLength + 10)).toThrow()
  })

  it('reopens QVXB v2 lazily, deduplicates repeated chunks, supports knownSource fast path, and stays invariant-valid', () => {
    const src = '[b][color=#ff0055]Header[/color][/b]\n' +
      '[quote]Repeated body row with [i]italics[/i] and text.[/quote]\n\n'.repeat(400)
    const opened = VNextSyntaxBackend.open(src)
    try {
      const archive = serializeVNextRevision(opened.store.current)
      // Deduplicated + LZ4 archive must be vastly smaller than raw source
      expect(archive.byteLength).toBeLessThan(src.length * 0.15)

      const reopened = VNextSyntaxBackend.reopenArchive(archive, src)
      try {
        // Count unhydrated chunks right after reopen: virtually all chunks stay lazy
        let hydratedBefore = 0
        let lazyBefore = 0
        const count = (item: any) => {
          if (item.kind === 'chunk') {
            if (item.isHydrated) hydratedBefore++
            else lazyBefore++
          } else if (item.kind === 'container') {
            count(item.body)
          } else {
            for (const c of item.children) count(c)
          }
        }
        count(reopened.store.current.syntax.root)
        expect(hydratedBefore).toBe(0)
        expect(lazyBefore).toBeGreaterThan(5)

        // Windowed HTML render & distant query match fresh open identically
        const windowRange = { start: 0, end: 4000 }
        expect(reopened.renderHtml({ windowRange })).toBe(opened.renderHtml({ windowRange }))
        const farOffset = Math.floor(src.length * 0.9)
        expect(reopened.findAtOffset(farOffset)).toEqual(opened.findAtOffset(farOffset))

        // Full invariants + lazy tokenIndex + subsequent edit all succeed
        assertRevisionInvariants(reopened.store.current)
        const editRes = reopened.applyEdit({ start: 5, end: 5, insertedText: '!' })
        expect(editRes.ok).toBe(true)
        expect(reopened.exportBBCode().text).toBe(src.slice(0, 5) + '!' + src.slice(5))
      } finally {
        reopened.dispose()
      }

      // Corrupting any byte inside payload fails closed
      const tampered = archive.slice()
      tampered[tampered.byteLength - 7] ^= 0x40
      expect(() => deserializeVNextRevision(tampered)).toThrow(PersistenceCorruptionError)
    } finally {
      opened.dispose()
    }
  })

  it('keeps byte-identical v2 archives when lazy chunks reference the same pool entry', () => {
    const src = '[b]A calm introduction[/b]\r\n' +
      '[quote]Tournament e\u0301 🐈 [i]日本語[/i][/quote]\r\n'.repeat(800)
    const opened = VNextSyntaxBackend.open(src)
    try {
      const archive = serializeVNextRevision(opened.store.current)
      const reopened = deserializeVNextRevision(archive, src)
      const resaved = serializeVNextRevision(reopened)
      expect(resaved).toEqual(archive)
      expect(resaved.byteOffset).toBe(0)
      expect(resaved.buffer.byteLength).toBe(resaved.byteLength)
    } finally {
      opened.dispose()
    }
  })

  it('serves pre-rendered first-viewport HTML with 0 hydrated chunks, keeps container titleSubtrees lazy, and bypasses cache on option/edit changes', () => {
    const bigBoxBody = Array.from(
      { length: 70 },
      (_, j) => `Line ${j}: [b]bold[/b] and [i]italic[/i] prose.\n`,
    ).join('')
    const src = Array.from(
      { length: 14 },
      (_, i) => `[box=[b][color=#ff55aa]Section ${i}[/color][/b]]\n${bigBoxBody}[/box]\n\n`,
    ).join('')
    expect(src.length).toBeGreaterThan(32_768)

    const opened = VNextSyntaxBackend.open(src, {
      dialect: 'miliastry',
      pairing: 'quasar',
      strictMode: false,
      tagRegistryVersion: 1,
    })
    try {
      const archive = serializeVNextRevision(opened.store.current)
      const reopened = VNextSyntaxBackend.reopenArchive(archive, src)
      try {
        const countState = () => {
          let hydratedChunks = 0
          let lazyTitles = 0
          let hydratedTitles = 0
          const walk = (item: any) => {
            if (item.kind === 'chunk') {
              if (item.isHydrated) hydratedChunks++
            } else if (item.kind === 'container') {
              if (item.hasTitleSubtree) {
                if (item.peekLazyTitleBytes() !== null) lazyTitles++
                else hydratedTitles++
              }
              walk(item.body)
            } else {
              for (const c of item.children) walk(c)
            }
          }
          walk(reopened.store.current.syntax.root)
          return { hydratedChunks, lazyTitles, hydratedTitles }
        }

        const beforePaint = countState()
        expect(beforePaint.hydratedChunks).toBe(0)
        expect(beforePaint.lazyTitles).toBeGreaterThan(0)
        expect(beforePaint.hydratedTitles).toBe(0)

        const vpRange = { start: 0, end: Math.min(32_000, src.length) }
        const fastHtml = reopened.renderHtml({
          theme: 'miliastry',
          emitNodeIds: true,
          windowRange: vpRange,
        })
        const expectedHtml = opened.renderHtml({
          theme: 'miliastry',
          emitNodeIds: true,
          windowRange: vpRange,
        })
        expect(fastHtml).toBe(expectedHtml)

        // Cached viewport HTML hit must have hydrated ZERO chunks and ZERO container titles!
        const afterFastPaint = countState()
        expect(afterFastPaint.hydratedChunks).toBe(0)
        expect(afterFastPaint.hydratedTitles).toBe(0)

        // Different theme / options must bypass cache and match fresh open bit-for-bit
        expect(
          reopened.renderHtml({ theme: 'lyne', emitNodeIds: true, windowRange: vpRange }),
        ).toBe(opened.renderHtml({ theme: 'lyne', emitNodeIds: true, windowRange: vpRange }))
        expect(
          reopened.renderHtml({ theme: 'miliastry', folioMode: true, emitNodeIds: true, windowRange: vpRange }),
        ).toBe(opened.renderHtml({ theme: 'miliastry', folioMode: true, emitNodeIds: true, windowRange: vpRange }))

        // Re-serializing an untouched reopened archive must round-trip cleanly
        const rearchived = serializeVNextRevision(reopened.store.current)
        const reopenedAgain = VNextSyntaxBackend.reopenArchive(rearchived, src)
        try {
          expect(
            reopenedAgain.renderHtml({ theme: 'miliastry', emitNodeIds: true, windowRange: vpRange }),
          ).toBe(expectedHtml)
        } finally {
          reopenedAgain.dispose()
        }

        // Editing invalidates viewport HTML cache cleanly
        const editRes = reopened.applyEdit({ start: 0, end: 0, insertedText: '[b]EDITED[/b]\n' })
        expect(editRes.ok).toBe(true)
        const editedHtml = reopened.renderHtml({
          theme: 'miliastry',
          emitNodeIds: true,
          windowRange: { start: 0, end: Math.min(32_000, reopened.current.utf16Length) },
        })
        expect(editedHtml).toContain('>EDITED</strong>')
      } finally {
        reopened.dispose()
      }
    } finally {
      opened.dispose()
    }
  })

  it('produces bit-for-bit identical HTML across planVNextProgressiveSlices (rich boxes + flat chunks) and returns undefined for empty TokenSource', () => {
    expect(toTokenResolver({ palette: {}, variables: {} })).toBeUndefined()
    expect(toTokenResolver({ palette: { accent: '#ff0055' }, variables: {} })?.('accent')).toBe('#ff0055')

    const bigBoxBody = Array.from(
      { length: 70 },
      (_, j) => `Line ${j}: [b]bold[/b] and [i]italic[/i] prose.\n`,
    ).join('')
    const richSrc = Array.from(
      { length: 16 },
      (_, i) => `[box=[b][color=#ff55aa]Section ${i}[/color][/b]]\n${bigBoxBody}[/box]\n\n`,
    ).join('')
    const flatSrc = Array.from(
      { length: 500 },
      (_, i) => `[quote]Quoted block ${i} with [b]emphasis[/b].[/quote]\nFollowing line ${i}.\n\n`,
    ).join('')

    for (const src of [richSrc, flatSrc]) {
      for (const dialect of ['miliastry', 'lyne'] as const) {
        const backend = VNextSyntaxBackend.open(src, {
          dialect,
          pairing: 'quasar',
          strictMode: false,
          tagRegistryVersion: 1,
        })
        try {
          const opts = {
            theme: dialect,
            folioMode: true,
            emitOccurrenceIds: true,
            emitNodeIds: true,
            allowBlobImages: true,
            tokens: { palette: {}, variables: {} },
            boxTitleLineBreaks: true,
          }
          const slices = planVNextProgressiveSlices(backend.store.current.syntax, 8_000, 16_000)
          expect(slices.length).toBeGreaterThan(2)
          const stitched = slices.map(windowRange => backend.renderHtml({ ...opts, windowRange })).join('')
          const full = backend.renderHtml(opts)
          expect(stitched).toBe(full)
        } finally {
          backend.dispose()
        }
      }
    }
  })
})
