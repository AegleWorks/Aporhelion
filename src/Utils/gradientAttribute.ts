import { parseColorStops } from './EffectMath'

const HEX_TOKEN = /^(\s*)(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})(?![0-9A-Fa-f])/

/** `#abc` → `#AABBCC`; `#aabbcc` → `#AABBCC`. */
export function canonicalStopHex(token: string): string {
  const body = token.slice(1)
  const full = body.length === 3 ? body.replace(/./g, c => c + c) : body
  return `#${full.toUpperCase()}`
}

/**
 * Find the hex stops of a gradient attribute, offsets relative to it.
 *
 * Mirrors `parseEffectParams`: segments split on `;`, the one without an `=` is
 * the stop list, and a later stop list replaces an earlier one. Parts are
 * aligned with `parseColorStops` by skipping the same empty entries it drops.
 */
export function locateGradientStops(
  attribute: string,
): { hex: string; position: number; start: number; end: number }[] {
  const eq = attribute.indexOf('=')
  if (eq < 0) return []

  let found: { hex: string; position: number; start: number; end: number }[] = []
  let segmentStart = eq + 1

  for (const segment of attribute.slice(eq + 1).split(';')) {
    const isStopList = segment.trim() !== '' && !segment.includes('=')

    if (isStopList) {
      const positions = parseColorStops(segment.trim())
      const stops: typeof found = []
      let partStart = segmentStart
      let index = 0

      for (const part of segment.split(',')) {
        if (part.trim() !== '') {
          const match = HEX_TOKEN.exec(part)
          if (match && positions[index]) {
            const start = partStart + match[1].length
            stops.push({
              hex: canonicalStopHex(match[2]),
              position: positions[index].position,
              start,
              end: start + match[2].length,
            })
          }
          index++
        }
        partStart += part.length + 1
      }

      if (stops.length > 0) found = stops
    }

    segmentStart += segment.length + 1
  }

  return found
}

/** The tag name at the head of a delimiter, case as the parser accepts it. */
export const GRADIENT_HEAD = /^\[gradient(?![a-z0-9_])/i
