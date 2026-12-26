import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { evaluateEffect, type EffectKind, type EffectParams, type StyledSegment } from '../Utils/EffectMath'
import type { NodeMetadata } from '../Types/core'

const CASES: Array<{ kind: EffectKind; text: string; metadata: NodeMetadata }> = [
  { kind: 'gradient', text: 'Hola Mundo', metadata: { colors: ['#FF0000', '#00FF00', '#0000FF'], unit: 'character', easing: 'linear' } },
  { kind: 'gradient', text: 'uno dos tres', metadata: { colors: ['#112233', '#445566'], unit: 'word', easing: 'ease-in' } },
  { kind: 'gradient', text: 'abcdef', metadata: { colors: ['#FF66AB'], unit: 'character', easing: 'linear', globalOffset: 3, documentLength: 20 } },
  { kind: 'sinewave', text: 'ola marina', metadata: { min: 30, max: 90, freq: 0.5, step: 'char' } },
  { kind: 'sinewave', text: 'una frase con olas', metadata: { min: 40, max: 120, freq: 0.8, step: 'word' } },
  { kind: 'grow', text: 'creciendo', metadata: { min: 50, max: 200, cycles: 2 } },
  { kind: 'grow', text: 'x', metadata: { min: 50, max: 150, cycles: 1, globalOffset: 5, documentLength: 12 } },
  { kind: 'rainbow', text: 'arcoiris!', metadata: { saturation: 90, lightness: 55, spread: 320, offset: 15 } },
  { kind: 'gradient', text: '', metadata: { colors: ['#FF0000', '#00FF00'] } },
]

interface SnapshotCase { kind: string; text: string; bb: string; rn: unknown }
const SNAPSHOT: SnapshotCase[] = JSON.parse(
  readFileSync(join(__dirname, 'EffectSegments.snapshot.json'), 'utf8'),
)

function segmentsToBBCode(segments: StyledSegment[]): string {
  let out = ''
  for (const s of segments) {
    if (s.color !== undefined) out += `[color=${s.color}]${s.text}[/color]`
    else if (s.size !== undefined) out += `[size=${s.size}]${s.text}[/size]`
    else out += s.text
  }
  return out
}

describe('effect evaluator matches the pre-consolidation snapshot exactly', () => {
  CASES.forEach((c, i) => {
    it(`${c.kind} ${JSON.stringify(c.text)}`, () => {
      const expected = SNAPSHOT[i]
      expect(expected.kind).toBe(c.kind)
      expect(expected.text).toBe(c.text)

      const { globalOffset, documentLength, ...rest } = c.metadata as Record<string, unknown>
      const segments = c.text
        ? evaluateEffect(c.text, c.kind, rest as EffectParams, {
            globalOffset: globalOffset as number | undefined,
            documentLength: documentLength as number | undefined,
          })
        : []
      const bb = segments.length === 0 ? 'FALLBACK' : segmentsToBBCode(segments)
      expect(bb).toBe(expected.bb)
    })
  })
})
