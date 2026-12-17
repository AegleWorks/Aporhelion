import { describe, expect, it } from 'vitest'
import { mixHexOklab } from '../Utils/ColorMath'
import { VNextDocumentStore } from './VNextDocumentStore'
import { isVNextCollapsibleColorSequence } from './VNextGradientDetect'
import { findAtOffset } from './SyntaxCursor'

function ramp(points: string[], width: number): string[] {
  return points.slice(1)
    .flatMap((right, i) => Array.from({ length: width }, (_, j) => mixHexOklab(points[i], right, j / width)))
    .concat(points[points.length - 1])
}

describe('gradient diagnostics', () => {
  it('scores both sides of a stop boundary and retains the confidence options on a warmed run', () => {
    const colors = ramp(['#BB83A2', '#AABBEE', '#8899AA'], 73)
    expect(isVNextCollapsibleColorSequence(colors, false, 0.985)).toBe(true)
    expect(isVNextCollapsibleColorSequence(colors, true, 0.985)).toBe(false)
    expect(isVNextCollapsibleColorSequence(colors, true, 0.95)).toBe(true)
    expect(isVNextCollapsibleColorSequence(colors, false, 0.993)).toBe(false)
  })

  it('keeps the short-run monotonicity and rejects a dense zigzag or excessive step', () => {
    expect(isVNextCollapsibleColorSequence(['#151515', '#333333', '#555555'])).toBe(true)
    expect(isVNextCollapsibleColorSequence(['#333333', '#333333', '#333333'])).toBe(false)
    const zigzag = ['#4879a5', '#bc7545', '#84a84b', '#af5d97']
    expect(isVNextCollapsibleColorSequence(Array.from({ length: 512 }, (_, i) => zigzag[i % 4]), false, 0)).toBe(false)
    expect(isVNextCollapsibleColorSequence(['#050505', '#ffffff', '#050505', '#ffffff'], false, 0)).toBe(false)
  })

  it('keeps the cross-chunk diagnosis and its UTF-16 span and occurrence through edit, undo, and redo', () => {
    const prefix = '⚡🌙 A é\r\n\r\n'
    const colors = ramp(['#BB83A2', '#AABBEE', '#8899AA'], 194)
    const body = colors.map((color, i) => `[color=${color}]${i % 4 === 2 ? '漢字' : '😀'}[/color]`).join('')
    const store = VNextDocumentStore.open(prefix + body + '\r\nfin')
    const gradientDiagnostics = () => store.diagnostics().diagnostics.filter(d => d.code === 'collapsible-gradient')
    expect(store.current.syntax.chunkCount).toBeGreaterThan(1)
    const original = {
      code: 'collapsible-gradient',
      tier: 'local',
      severity: 'info',
      message: 'Sequence of 389 colors can be collapsed into [gradient]',
      occurrenceId: findAtOffset(store.current.syntax, prefix.length + 1)!.occurrenceId,
      start: prefix.length,
      end: prefix.length + body.length,
      nodeKind: 'color',
    }
    expect(gradientDiagnostics()).toEqual([original])
    const insertedText = '☀️𐐷'
    expect(store.edit({ start: 4, end: 4, insertedText }).ok).toBe(true)
    const moved = { ...original, start: original.start + insertedText.length, end: original.end + insertedText.length }
    expect(gradientDiagnostics()).toEqual([moved])
    store.undo()
    expect(gradientDiagnostics()).toEqual([original])
    store.redo()
    expect(gradientDiagnostics()).toEqual([moved])
  })
})
