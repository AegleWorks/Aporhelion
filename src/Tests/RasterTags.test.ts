import { describe, it, expect } from 'vitest'
import { createDocumentRevision } from '../VNext/DocumentRevision'
import { renderVNextDocumentHtml } from '../VNext/VNextRenderer'
import { exportVNextBBCode } from '../VNext/VNextExporter'
import { VNEXT_RASTERIZABLE_TAGS, collectVNextRasterNodes, hashVNextRasterNode, describeVNextRasterNode } from '../VNext/VNextOutputs'

describe('raster tags — osu!-native cards', () => {
  it('exposes the rasterizable tags', () => {
    expect([...VNEXT_RASTERIZABLE_TAGS]).toEqual(['profilecard', 'beatmap', 'progress', 'divider', 'score', 'svg'])
  })

  it('parses, renders and round-trips each tag', () => {
    const sources = [
      '[profilecard user=hxovc rank=#12,345 pp=9,876 country=MX]hola[/profilecard]',
      '[beatmap artist=Camellia title=Ghost diff=Expert mapper=Pro sr=6.21 status=ranked][/beatmap]',
      '[progress=72 label="Level" level=102][/progress]',
      '[divider=Top Plays]',
      '[score grade=S artist=Camellia title=Ghost diff=Expert mapper=Pro mods=HDHR acc=98.5 combo=1234x/1500x pp=456]',
    ]
    for (const source of sources) {
      const revision = createDocumentRevision(source)
      const nodes = collectVNextRasterNodes(revision)
      expect(nodes).toHaveLength(1)
      const html = renderVNextDocumentHtml(revision.syntax, revision.source)
      expect(html).toContain('bb-')
      const exported = exportVNextBBCode(revision.syntax, revision.source)
      expect(exported).toBe(source)
      expect(hashVNextRasterNode(revision, nodes[0])).toMatch(/^raster-/)
      expect(describeVNextRasterNode(revision, nodes[0]).length).toBeGreaterThan(0)
    }
  })

  it('degrades to plain content on osu target (safe fallback before raster)', () => {
    const revision = createDocumentRevision('[progress=72]texto[/progress]')
    const exported = exportVNextBBCode(revision.syntax, revision.source, { target: 'osu' })
    expect(exported).not.toContain('[progress')
    expect(exported).toContain('texto')
  })
})
