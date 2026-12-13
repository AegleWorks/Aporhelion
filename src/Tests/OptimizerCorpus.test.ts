import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createDocumentRevision } from '../VNext/DocumentRevision'
import { applyUtf16EditsToString, classifyUtf16Overlap } from '../VNext/VNextEditPlan'
import { optimizeRevision, optimizeRevisionFully } from '../VNext/VNextTransforms'
import { getVNextRootView, type VNextNodeView } from '../VNext/VNextCommands'

const QUOTES = new Set(['"', "'"])

/**
 * The attribute value a tag node carries, unquoted and trimmed.
 *
 * A node's `text` holds the raw attribute segment of its opening delimiter —
 * `=#FF0000`, `= "#FF0000"`, or `''` for a bare tag.
 */
function attributeValue(node: { text: string }): string {
  const text = node.text || ''
  const eq = text.indexOf('=')
  let value = (eq >= 0 ? text.slice(eq + 1) : text).trim()

  if (value.length >= 2 && QUOTES.has(value[0]) && value[value.length - 1] === value[0]) {
    value = value.slice(1, -1).trim()
  }
  return value
}

const HEX6 = /^#[0-9a-fA-F]{6}$/
const HEX3 = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/

/**
 * Canonical form of a colour value, for equality only.
 *
 * Never written back to the document — `#F00` and `#FF0000` normalise to the
 * same string so the two tags can merge, but whichever one the author wrote is
 * the one that survives.
 */
function normalizeColorValue(raw: string): string {
  const short = HEX3.exec(raw)
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase()
  if (HEX6.test(raw)) return raw.toUpperCase()
  // Keywords (`red`, `Transparent`) are case-insensitive in CSS.
  return raw.toLowerCase()
}

/**
 * The optimizer against real userpages.
 *
 * Synthetic cases prove a rule does what it says; only real documents prove
 * the rules do not do anything *else*. These pages are other people's work,
 * full of spellings, nesting and whitespace nobody would think to invent.
 *
 * `docs/ai/**` is gitignored, so this suite skips wherever the corpus is not
 * present — the same arrangement `OsuNestingFidelity` uses.
 */

const DOCS = join(__dirname, '../../../../docs/ai')
const GALLERIES = ['gallery', 'gallery-osu']

function corpus(): Array<{ name: string; source: string }> {
  const out: Array<{ name: string; source: string }> = []
  for (const gallery of GALLERIES) {
    const dir = join(DOCS, gallery)
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir).filter(f => f.endsWith('.bbcode')).sort()) {
      const source = readFileSync(join(dir, file), 'utf8')
      if (source.trim().length > 0) out.push({ name: `${gallery}/${file}`, source })
    }
  }
  return out
}

const CORPUS = corpus()

// Evaluate the styles independently of the optimizer.
const optimizeDialect = { dialect: 'lyne', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1 } as const

const STRUCTURAL = new Set(['document', 'paragraph', 'group', 'text', 'spacing', 'empty_line'])
const FLAG_KINDS = new Set(['bold', 'italic', 'underline', 'strikethrough', 'mark'])

function computeStyle(stack: readonly { kind: string; value: string }[]): string {
  let color = ''
  let font = ''
  let size = 1
  let sup = 0
  let sub = 0
  const flags = new Set<string>()
  const other: string[] = []

  for (const entry of stack) {
    if (entry.kind === 'color') color = entry.value
    else if (entry.kind === 'font') font = entry.value
    else if (entry.kind === 'font_size') size *= Number(entry.value) || 100
    else if (entry.kind === 'sup') sup++
    else if (entry.kind === 'sub') sub++
    else if (FLAG_KINDS.has(entry.kind)) flags.add(entry.kind)
    else other.push(`${entry.kind}=${entry.value}`)
  }
  return `c:${color}|f:${font}|s:${size}|^${sup}|v${sub}|${[...flags].sort().join('+')}|${other.join('>')}`
}

function styleProfile(source: string): Array<{ char: string; styles: string }> {
  const revision = createDocumentRevision(source, optimizeDialect)
  const root = getVNextRootView(revision.syntax)
  const out: Array<{ char: string; styles: string }> = []
  if (!root) return out

  const stack: { kind: string; value: string }[] = []
  const walk = (node: VNextNodeView): void => {
    if (node.kindName === 'text') {
      const styles = computeStyle(stack)
      for (const char of revision.source.slice(node.innerStart, node.innerEnd)) out.push({ char, styles })
      return
    }
    if (node.kindName === 'spacing' || node.kindName === 'empty_line') {
      out.push({ char: '\n', styles: '' })
      return
    }
    const tracked = !STRUCTURAL.has(node.kindName)
    if (tracked) {
      const raw = attributeValue({ text: node.attrText(revision.source) ?? '' })
      stack.push({
        kind: node.kindName,
        value: node.kindName === 'color' ? normalizeColorValue(raw) : raw.toLowerCase(),
      })
    }
    for (const child of node.children()) walk(child)
    if (tracked) stack.pop()
  }
  walk(root)
  return out
}

const BLANK = /\s/
const inked = (profile: Array<{ char: string; styles: string }>) =>
  profile.filter(c => !BLANK.test(c.char)).map(c => `${c.char}{${c.styles}}`)

// ── Suite ─────────────────────────────────────────────────────────

describe.skipIf(CORPUS.length === 0)('optimizer against real userpages', () => {
  it('found a corpus to run against', () => {
    expect(CORPUS.length).toBeGreaterThan(0)
  })

  for (const { name, source } of CORPUS) {
    describe(name, () => {
      const result = optimizeRevision(createDocumentRevision(source, optimizeDialect))

      it('never grows the document', () => {
        expect(result.output.length).toBeLessThanOrEqual(source.length)
      })

      it('preserves every visible character', () => {
        const before = styleProfile(source)
        const after = styleProfile(result.output)
        expect(after.map(c => c.char).join('')).toBe(before.map(c => c.char).join(''))
      })

      it('preserves the computed style of every inked character', () => {
        expect(inked(styleProfile(result.output))).toEqual(inked(styleProfile(source)))
      })

      it('emits pairwise disjoint edits', () => {
        const edits = result.edits
        for (let i = 0; i < edits.length; i++) {
          for (let j = i + 1; j < edits.length; j++) {
            expect(classifyUtf16Overlap(edits[i], edits[j])).toBe('disjoint')
          }
        }
      })

      it('emits no straddling conflicts', () => {
        expect(result.resolution.rejected.filter(r => r.reason === 'straddle')).toEqual([])
      })

      it('emits no invalid ranges', () => {
        expect(result.resolution.rejected.filter(r => r.reason === 'invalid-range')).toEqual([])
      })

      it('introduces no unparseable tags', () => {
        const discarded = (text: string): number => {
          const revision = createDocumentRevision(text, optimizeDialect)
          let count = 0
          const walk = (node: VNextNodeView): void => {
            if (node.kindName === 'discarded_tag') count++
            for (const child of node.children()) walk(child)
          }
          walk(getVNextRootView(revision.syntax))
          return count
        }
        expect(discarded(result.output)).toBeLessThanOrEqual(discarded(source))
      })

      it('converges in one pass', () => {
        // The maximality claim: rules produce their normal form directly, so
        // optimizing the output again must find nothing left to do.
        expect(optimizeRevision(result.revision).output).toBe(result.output)
      })

      it('agrees with a plain replay of its own edits', () => {
        // The two appliers must not be able to disagree. Monaco resolves the
        // batch against its model; this is the other half, replayed by hand.
        expect(applyUtf16EditsToString(source, result.edits)).toBe(result.output)
      })

      it('the fixpoint composes to the same batch-replay agreement', () => {
        // What the in-place minifier actually applies: every pass
        // optimizeRevisionFully ran, composed into one edit list against this
        // same `source`, must replay to that exact fixpoint output.
        const fully = optimizeRevisionFully(result.baseRevision)
        expect(applyUtf16EditsToString(source, fully.edits)).toBe(fully.output)
      })
    })
  }

  it('reports what it saved across the corpus', () => {
    let before = 0
    let after = 0
    const perRule = new Map<string, number>()

    for (const { source } of CORPUS) {
      const result = optimizeRevision(createDocumentRevision(source, optimizeDialect))
      before += source.length
      after += result.output.length
      for (const stat of result.stats) {
        perRule.set(stat.ruleId, (perRule.get(stat.ruleId) ?? 0) + stat.savedChars)
      }
    }

    // Not an assertion about a specific ratio — real pages vary far too much
    // for that to be anything but a brittle snapshot. What is worth pinning is
    // that the optimizer is doing *something* and never inflating.
    expect(after).toBeLessThanOrEqual(before)
    console.log(
      `\ncorpus: ${CORPUS.length} pages, ${before} → ${after} chars ` +
        `(-${before - after}, ${((1 - after / before) * 100).toFixed(2)}%)\n` +
        [...perRule.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([id, saved]) => `  ${id}: -${saved}`)
          .join('\n'),
    )
  })
})
