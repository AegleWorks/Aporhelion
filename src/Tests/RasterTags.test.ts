import { describe, it, expect } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'

describe('raster tags — osu!-native cards', () => {
  it('degrades to plain content on osu target (safe fallback before raster)', () => {
    const model = new BBCodeDocumentModel({
      source: '[progress=72]texto[/progress]',
      autoAnalyze: false,
    })
    const exported = new BBCodeExporter(model.tagRegistry, 'osu').export(model.redRoot!)
    expect(exported).not.toContain('[progress')
    expect(exported).toContain('texto')
  })
})
