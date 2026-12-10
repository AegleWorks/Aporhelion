import { describe, it, expect } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { RestyleAnalyzer } from '../Analysis/Passes/Analysis/RestyleAnalyzer'
import { GradientAnalyzer } from '../Analysis/Passes/Analysis/GradientAnalyzer'
import { ColorUsageAnalyzer } from '../Analysis/Passes/Analysis/ColorUsageAnalyzer'
import { GradientTagAnalyzer } from '../Analysis/Passes/Analysis/GradientTagAnalyzer'
import { SymbolAnalyzer } from '../Analysis/Passes/Analysis/SymbolAnalyzer'
import type { Contribution } from '../Analysis/Contracts/Contribution'
import type { PipelineContext } from '../Analysis/Contracts/PipelineContext'

const SOURCE = [
  '[heading]Intro[/heading]',
  '[url=#intro]go to intro[/url]',
  '[box=Details][b]Bold[/b] text[/box]',
  '[heading]Intro[/heading]',
  '[url=#intro-2]second[/url]',
  '[code]✧ literal[/code]',
].join('\n')

const context: PipelineContext = {
  mode: 'interactive',
  target: 'miliastry',
  featureFlags: {},
  metadata: {},
}

describe('RestyleAnalyzer — one pass, same facts', () => {
  it('produces the same contributions as the four separate analyzers', () => {
    const doc = new BBCodeDocumentModel({ source: SOURCE + '\n✧ ━━━ ✧', autoAnalyze: false })
    const green = doc.greenRoot!

    const separate: Contribution[] = [
      ...new GradientAnalyzer().run(green, context),
      ...new ColorUsageAnalyzer().run(green, context),
      ...new GradientTagAnalyzer(doc.source).run(green, context),
      ...new SymbolAnalyzer().run(green, context),
    ]
    const combined = new RestyleAnalyzer(doc.source).run(green, context)

    const key = (c: Contribution): string => {
      if (c.kind === 'semantic') {
        return `${c.label}:${c.range.start}:${c.range.end}:${c.confidence.toFixed(6)}`
      }
      return c.kind
    }

    expect(combined.map(key).sort()).toEqual(separate.map(key).sort())
  })
})
