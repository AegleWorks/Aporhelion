import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { VNextDiagnosticsOverlay } from '../VNext/VNextDiagnostics'
import { judgeDiagnosticsAgainstOsuGolden, judgeOsuPageParity } from './support/parityJudge'
import { phpTrim } from './support/visibleLines'

/**
 * Quasar vNext osu! parity goldens — render parity AND diagnostics oracle.
 *
 * `docs/ai/goldens/<gallery>/<page>.osu.html` is osu-web's real output produced
 * by the Docker harness (`osu-harness/regenerate-goldens.sh`). Runs offline with
 * zero Docker dependency and skips when `docs/ai/goldens` is absent.
 *
 * Every page is checked on TWO independent contracts:
 *  1. Render parity (via vNext `visibleLines` + Myers `parityJudge`, covering
 *     text, containers, inline styles, compounded font sizes, `<pre>` whitespace,
 *     and media/void elements: `<img>`, `[imagemap]` links, `<audio>`, `<iframe>`).
 *  2. Diagnostics oracle parity: `VNextDiagnosticsOverlay` never self-suggests
 *     (`unknown-tag` suggesting a tag to itself), never misclassifies a known
 *     osu! tag as `unknown-tag`, and catches real osu-web breakages in the golden.
 *
 * Divergences are a strict ratchet: any unexplained divergence not in
 * `OsuGoldens.known.json` fails (regression); any listed page that now matches
 * also fails (shrink the list). `UPDATE_OSU_GOLDEN_KNOWN=1` updates the list.
 */

const DOCS = join(__dirname, '../../../../docs/ai')
const KNOWN_FILE = join(__dirname, 'OsuGoldens.known.json')
const GALLERIES = ['gallery', 'gallery-osu', 'osu-cases']

interface GoldenPage {
  readonly name: string
  readonly source: string
  readonly golden: string
}

function loadGoldenPages(): GoldenPage[] {
  const out: GoldenPage[] = []
  for (const gallery of GALLERIES) {
    const dir = join(DOCS, gallery)
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.bbcode')).sort()) {
      const goldenPath = join(DOCS, 'goldens', gallery, file.replace(/\.bbcode$/, '.osu.html'))
      if (!existsSync(goldenPath)) continue
      out.push({
        name: `${gallery}/${file}`,
        source: phpTrim(readFileSync(join(dir, file), 'utf8')),
        golden: readFileSync(goldenPath, 'utf8'),
      })
    }
  }
  return out
}

const PAGES = loadGoldenPages()
const diffs = new Map<string, string>()
for (const p of PAGES) {
  const parity = judgeOsuPageParity(p.source, p.golden)
  if (!parity.match) {
    const focus = parity.worstUnexplainedWindow ?? parity.windows[0]
    diffs.set(
      p.name,
      `[${focus.kind}${focus.knownCause ? `:${focus.knownCause}` : ''}] ${focus.detail}\n${parity.firstDiff ?? ''}`,
    )
  }
}

if (process.env.UPDATE_OSU_GOLDEN_KNOWN === '1') {
  writeFileSync(KNOWN_FILE, JSON.stringify([...diffs.keys()], null, 2) + '\n')
}
if (process.env.OSU_GOLDEN_DUMP) {
  writeFileSync(process.env.OSU_GOLDEN_DUMP, [...diffs].map(([n, d]) => `## ${n}\n${d}`).join('\n\n') + '\n')
}
const known: string[] = existsSync(KNOWN_FILE) ? JSON.parse(readFileSync(KNOWN_FILE, 'utf8')) : []

describe.skipIf(PAGES.length === 0)('osu! goldens — vNext render parity against osu-web', () => {
  it.each(PAGES.map((p) => p.name))('%s', (name) => {
    const diff = diffs.get(name)
    if (diff && !known.includes(name)) expect.fail(`${name} diverges from osu!:\n${diff}`)
    if (!diff && known.includes(name)) expect.fail(`${name} now matches osu!; remove it from OsuGoldens.known.json`)
  })
})

describe.skipIf(PAGES.length === 0)('osu! goldens — vNext diagnostics oracle parity', () => {
  const overlays = { osu: new VNextDiagnosticsOverlay(), miliastry: new VNextDiagnosticsOverlay() }

  it('never misclassifies known osu! tags or misses golden breakages across all fixtures', () => {
    const failures: string[] = []
    for (const p of PAGES) {
      const verdict = judgeDiagnosticsAgainstOsuGolden(p.source, p.golden, overlays)
      if (verdict.selfSuggestCount > 0) failures.push(`${p.name}: selfSuggestCount=${verdict.selfSuggestCount}`)
      if (verdict.knownAsUnknownCount > 0) failures.push(`${p.name}: knownAsUnknownCount=${verdict.knownAsUnknownCount}`)
      if (verdict.osuMissedLeak) failures.push(`${p.name}: osuMissedLeak (${verdict.leakedKnownTags.join(',')})`)
      if (verdict.osuMissedSpanWipe) failures.push(`${p.name}: osuMissedSpanWipe`)
      if (verdict.miliastryMissedSpanWipe) failures.push(`${p.name}: miliastryMissedSpanWipe`)
    }
    expect(failures).toEqual([])
  })
})
