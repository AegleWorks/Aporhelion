import { describe, expect, it } from 'vitest'
import { getBBCodeTagNames, tagToNodeKind } from '../BBCode/tagKinds'
import { MILIASTRY_TAG_OSU_OUTCOMES, osuPublishOutcomeFor } from '../Utils/TagVocabulary'
import { createDocumentRevision } from '../VNext/DocumentRevision'
import { VNextDiagnosticsOverlay } from '../VNext/VNextDiagnostics'
import { exportVNextBBCode } from '../VNext/VNextExporter'
import {
  VNEXT_RASTERIZABLE_TAGS,
  collectVNextRasterNodes,
  hashVNextRasterNode,
  spliceVNextRasterImages,
} from '../VNext/VNextOutputs'

const OSU_TAGS = new Set(getBBCodeTagNames('osu'))
const MILIASTRY_EXTRA_TAGS = getBBCodeTagNames('miliastry').filter((tag) => !OSU_TAGS.has(tag))

/**
 * Representative usage for every declared Miliastry-only tag, exercising the
 * tag's real form (including parameters for `[paint]` and enclosing
 * `[composition]` for `[pane]`).
 */
const TAG_SAMPLES: Readonly<Record<string, { readonly source: string; readonly expectedText: string }>> = {
  // Expands
  gradient: { source: '[gradient=#ff0000,#0000ff]Hello[/gradient]', expectedText: 'Hello' },
  grow: { source: '[grow=80,150]Hello[/grow]', expectedText: 'Hello' },
  sinewave: { source: '[sinewave]Hello[/sinewave]', expectedText: 'Hello' },
  rainbow: { source: '[rainbow]Hello[/rainbow]', expectedText: 'Hello' },
  paint: { source: '[paint=cols=2;rows=1;pal=ff0000,00ff00;map=12]Hello[/paint]', expectedText: 'Hello' },
  composition: { source: '[composition][pane=50%]Left[/pane][pane=50%]Right[/pane][/composition]', expectedText: 'LeftRight' },
  pane: { source: '[composition][pane=50%]Left[/pane][pane=50%]Right[/pane][/composition]', expectedText: 'LeftRight' },

  // Image (rasterized in export window; non-empty fallback in base exporter)
  profilecard: { source: '[profilecard user=peppy rank=1 pp=10000 country=AU][/profilecard]', expectedText: 'peppy' },
  'profile-card': { source: '[profile-card user=peppy rank=1 pp=10000 country=AU][/profile-card]', expectedText: 'peppy' },
  beatmap: { source: '[beatmap artist=Camellia title=GHOST diff=Expert sr=7.2][/beatmap]', expectedText: 'GHOST' },
  progress: { source: '[progress=75 label="Rank" level=99][/progress]', expectedText: '75%' },
  divider: { source: '[divider=About me]', expectedText: 'About me' },
  score: { source: '[score grade=SS artist=Camellia title=GHOST pp=727]', expectedText: 'GHOST' },

  // Lost (unwrapped; inner text kept)
  font: { source: '[font=Georgia]Hello[/font]', expectedText: 'Hello' },
  zalgo: { source: '[zalgo]Hello[/zalgo]', expectedText: 'Hello' },
  aesthetic: { source: '[aesthetic]Hello[/aesthetic]', expectedText: 'Hello' },
  sparkle: { source: '[sparkle]Hello[/sparkle]', expectedText: 'Hello' },
  bubble: { source: '[bubble]Hello[/bubble]', expectedText: 'Hello' },
  flower: { source: '[flower]Hello[/flower]', expectedText: 'Hello' },
  svg: { source: '[svg]<circle cx="5" cy="5" r="4"/>[/svg]', expectedText: '<circle cx="5" cy="5" r="4"/>' },
  group: { source: '[group]Hello[/group]', expectedText: 'Hello' },
}

const MILIASTRY_CONFIG = { dialect: 'miliastry' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 }
const LYNE_CONFIG = { dialect: 'lyne' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 }

describe('Miliastry extra tag osu! publish outcomes', () => {
  it('declares an outcome for every Miliastry extra tag and no stale entries', () => {
    const declared = Object.keys(MILIASTRY_TAG_OSU_OUTCOMES).sort()
    expect(declared).toEqual([...MILIASTRY_EXTRA_TAGS].sort())
  })

  it('keeps declared image kinds aligned with VNEXT_RASTERIZABLE_TAGS', () => {
    const imageKinds = [...new Set(
      Object.entries(MILIASTRY_TAG_OSU_OUTCOMES)
        .filter(([, outcome]) => outcome === 'image')
        .map(([tag]) => tagToNodeKind(tag, 'miliastry')),
    )].sort()
    expect(imageKinds).toEqual([...VNEXT_RASTERIZABLE_TAGS].sort())
  })

  it.each(MILIASTRY_EXTRA_TAGS)('[%s] matches its declared outcome in the exporter and rasterizer', (tag) => {
    const outcome = osuPublishOutcomeFor(tag)
    expect(outcome).not.toBeNull()

    const sample = TAG_SAMPLES[tag]
    expect(sample, `Missing TAG_SAMPLES entry for [${tag}]`).toBeDefined()

    const rev = createDocumentRevision(sample.source, MILIASTRY_CONFIG)
    const baseOut = exportVNextBBCode(rev.syntax, rev.source, { target: 'osu' })
    const rasterNodes = collectVNextRasterNodes(rev)

    // Nothing may vanish silently, and no Miliastry-only tag may leak into osu! output.
    expect(baseOut.trim().length, `[${tag}] vanished to empty on base osu! export`).toBeGreaterThan(0)
    expect(baseOut).not.toMatch(new RegExp(`\\[/?${tag}(?:[\\s=\\]])`, 'i'))

    if (outcome === 'expands') {
      expect(rasterNodes).toHaveLength(0)
      expect(baseOut).not.toBe(sample.expectedText)
    } else if (outcome === 'image') {
      expect(rasterNodes.length).toBeGreaterThan(0)
      const urlByHash = new Map(rasterNodes.map((n, i) => [hashVNextRasterNode(rev, n), `https://img.example/${i}.svg`]))
      const spliced = spliceVNextRasterImages(rev, (h) => urlByHash.get(h))
      expect(spliced.output).toContain('[centre][img]https://img.example/0.svg[/img][/centre]')
      expect(baseOut).toContain(sample.expectedText)
    } else {
      expect(rasterNodes).toHaveLength(0)
      expect(baseOut).toBe(sample.expectedText)
    }
  })

  it('never vanishes on bare [divider] or bare [paint]', () => {
    const bareDivider = createDocumentRevision('[divider]', MILIASTRY_CONFIG)
    expect(exportVNextBBCode(bareDivider.syntax, bareDivider.source, { target: 'osu' })).toBe('───────────────')

    const labeledDivider = createDocumentRevision('[divider label="Top Plays"]', MILIASTRY_CONFIG)
    expect(exportVNextBBCode(labeledDivider.syntax, labeledDivider.source, { target: 'osu' })).toBe('─── [b]Top Plays[/b] ───')

    const barePaint = createDocumentRevision('[paint]Hello[/paint]', MILIASTRY_CONFIG)
    expect(exportVNextBBCode(barePaint.syntax, barePaint.source, { target: 'osu' })).toBe('Hello')
  })

  it('emits non-nagging info diagnostics in miliastry only for lost and image tags, never for expanding tags or lyne', () => {
    const overlay = new VNextDiagnosticsOverlay()

    for (const tag of MILIASTRY_EXTRA_TAGS) {
      const outcome = osuPublishOutcomeFor(tag)!
      const { source } = TAG_SAMPLES[tag]
      const milDiags = overlay.analyze(createDocumentRevision(source, MILIASTRY_CONFIG)).diagnostics
      const outcomeDiags = milDiags.filter((d) => d.code === 'osu-tag-lost' || d.code === 'osu-tag-becomes-image')

      if (outcome === 'expands') {
        expect(outcomeDiags, `[${tag}] expands and must stay silent`).toEqual([])
      } else if (outcome === 'image') {
        expect(outcomeDiags).toHaveLength(1)
        expect(outcomeDiags[0]).toMatchObject({
          code: 'osu-tag-becomes-image',
          severity: 'info',
          message: `[${tag}] becomes an image when published to osu!`,
        })
      } else {
        expect(outcomeDiags).toHaveLength(1)
        expect(outcomeDiags[0]).toMatchObject({
          code: 'osu-tag-lost',
          severity: 'info',
          message: `[${tag}] is lost when published to osu!`,
        })
      }

      // Never in Lyne dialect.
      const lyneDiags = overlay.analyze(createDocumentRevision(source, LYNE_CONFIG)).diagnostics
      expect(
        lyneDiags.filter((d) => d.code === 'osu-tag-lost' || d.code === 'osu-tag-becomes-image'),
        `[${tag}] must not emit osu! publish diagnostics in Lyne`,
      ).toEqual([])
    }

    // Context-dependent cases: [composition mode=svg] becomes an image; standalone [pane] is lost.
    const svgComp = overlay.analyze(
      createDocumentRevision('[composition mode=svg][pane=50%]A[/pane][/composition]', MILIASTRY_CONFIG),
    ).diagnostics.filter((d) => d.code === 'osu-tag-lost' || d.code === 'osu-tag-becomes-image')
    expect(svgComp).toHaveLength(1)
    expect(svgComp[0]).toMatchObject({
      code: 'osu-tag-becomes-image',
      severity: 'info',
      message: '[composition] becomes an image when published to osu!',
    })

    const lonePane = overlay.analyze(
      createDocumentRevision('[pane=50%]Alone[/pane]', MILIASTRY_CONFIG),
    ).diagnostics.filter((d) => d.code === 'osu-tag-lost' || d.code === 'osu-tag-becomes-image')
    expect(lonePane).toHaveLength(1)
    expect(lonePane[0]).toMatchObject({
      code: 'osu-tag-lost',
      severity: 'info',
      message: '[pane] is lost when published to osu!',
    })
  })
})
