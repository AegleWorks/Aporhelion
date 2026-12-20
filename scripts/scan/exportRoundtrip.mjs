#!/usr/bin/env node
// Export Roundtrip Verifier:
//   Miliastry source -> Quasar vNext export(osu) -> real osu-web PHP (osu-harness)
//   and compare:
//     1. Zero leaked Miliastry-only tags in exported BBCode
//     2. Render parity: preview(miliastry, osu-theme) vs osu-web(export(miliastry))
//     3. Diagnostics oracle on the exported BBCode vs osu-web output
//
// Usage:
//   node packages/quasar/scripts/scan/exportRoundtrip.mjs \
//     [--src <dir-or-file>] [--out <results.jsonl>] [--keep-dir <dir>] \
//     [--osu-harness <dir>] [--limit N] [--json]

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}
const has = (name) => args.includes(`--${name}`)

const need = createRequire(join(process.cwd(), 'noop.js'))
const phpTrim = (s) => s.replace(/^[ \t\n\r\0\x0B]+/, '').replace(/[ \t\n\r\0\x0B]+$/, '')

function resolveDefaultHarness() {
  const candidates = [
    join(homedir(), 'Main Bridge', 'miliastry-ecosystem', 'osu-harness'),
    join(homedir(), 'Main Bridge', 'osu-harness'),
  ]
  return candidates.find((p) => existsSync(join(p, 'regenerate-goldens.sh'))) ?? candidates[0]
}

function collectSources(srcArg) {
  const out = []
  if (srcArg) {
    const abs = resolve(srcArg)
    if (!existsSync(abs)) {
      console.error(`Source path not found: ${abs}`)
      process.exit(2)
    }
    const st = statSync(abs)
    if (st.isFile()) {
      out.push({ name: basename(abs), path: abs })
      return out
    }
    const walk = (d) => {
      for (const f of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const p = join(d, f.name)
        if (f.isDirectory()) walk(p)
        else if (f.name.endsWith('.bbcode')) out.push({ name: relative(abs, p), path: p })
      }
    }
    walk(abs)
    return out
  }

  const docsAi = join(REPO_ROOT, 'docs', 'ai')
  for (const gallery of ['gallery', 'gallery-osu', 'osu-cases']) {
    const dir = join(docsAi, gallery)
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.bbcode')).sort()) {
      out.push({ name: `${gallery}/${f}`, path: join(dir, f) })
    }
  }
  return out
}

const LIMIT = Number(flag('limit', Infinity))
const OUT = flag('out') && resolve(flag('out'))
const KEEP_DIR = flag('keep-dir') && resolve(flag('keep-dir'))
const HARNESS = resolve(flag('osu-harness', resolveDefaultHarness()))
const REGEN = join(HARNESS, 'regenerate-goldens.sh')

if (!existsSync(REGEN)) {
  console.error(`osu-harness not found at ${HARNESS} (expected regenerate-goldens.sh). Pass --osu-harness <dir>.`)
  process.exit(2)
}

const files = collectSources(flag('src')).slice(0, LIMIT)
if (files.length === 0) {
  console.error('No .bbcode files found.')
  process.exit(2)
}

const work = KEEP_DIR ?? mkdtempSync(join(tmpdir(), 'quasar-export-roundtrip-'))
const exportedDir = join(work, 'exported')
const goldensDir = join(work, 'goldens')
mkdirSync(exportedDir, { recursive: true })
mkdirSync(goldensDir, { recursive: true })

// Bundle scan.ts once via esbuild
const esbuild = need('esbuild')
const bundle = join(work, 'scan.cjs')
await esbuild.build({
  entryPoints: [join(HERE, 'scan.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: bundle,
  logLevel: 'error',
})

// Boot jsdom for visibleLines DOMParser
const { JSDOM } = need('jsdom')
const dom = new JSDOM('<!doctype html><html><body></body></html>')
for (const k of ['window', 'document', 'DOMParser', 'Node', 'HTMLElement', 'Element', 'NodeFilter', 'DocumentFragment']) {
  globalThis[k] = dom.window[k]
}

const { renderForVisualHarness, judgeExportRoundtrip } = createRequire(import.meta.url)(bundle)

// 1. Export every page Miliastry -> osu!
const entries = files.map((f) => {
  const source = phpTrim(readFileSync(f.path, 'utf8'))
  const { exportedOsu } = renderForVisualHarness(source, 'miliastry')
  const trimmedExport = phpTrim(exportedOsu)
  const expPath = join(exportedDir, f.name)
  mkdirSync(dirname(expPath), { recursive: true })
  writeFileSync(expPath, trimmedExport, 'utf8')
  return { name: f.name, source, exported: trimmedExport }
})

// 2. Run ALL exported pages through real osu-web PHP via osu-harness
console.error(`export-roundtrip: running ${entries.length} exported pages through ${REGEN}...`)
execFileSync(REGEN, [exportedDir, goldensDir], { stdio: ['ignore', 'inherit', 'inherit'] })

// 3. Judge preview(miliastry) vs osu-web(export(miliastry))
const results = []
for (const e of entries) {
  const base = join(goldensDir, e.name.replace(/\.bbcode$/, ''))
  const golden = existsSync(`${base}.osu.html`) ? readFileSync(`${base}.osu.html`, 'utf8') : null
  const osuError = existsSync(`${base}.osu.error.txt`) ? readFileSync(`${base}.osu.error.txt`, 'utf8').trim() : null
  results.push(judgeExportRoundtrip(e.name, e.source, e.exported, golden, osuError))
}

if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, results.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

const total = results.length
const matches = results.filter((r) => r.osu === 'match').length
const knownOnly = results.filter((r) => r.osu === 'diverges' && !r.worstUnexplained).length
const unexplained = results.filter((r) => r.osu === 'diverges' && r.worstUnexplained)
const leakedEffectPages = results.filter((r) => r.leakedMiliastryTags.length > 0)
const changedCount = results.filter((r) => r.changedOnExport).length
const osuErrors = results.filter((r) => r.osu === 'osu-error').length
const crashes = results.filter((r) => r.error).length
const sevCounts = { content: 0, media: 0, structure: 0, style: 0, spacing: 0 }
for (const r of unexplained) sevCounts[r.worstUnexplained] = (sevCounts[r.worstUnexplained] ?? 0) + 1

const summary = {
  pages: total,
  changedOnExport: changedCount,
  leakedMiliastryTagPages: leakedEffectPages.length,
  quasarCrashes: crashes,
  osuErrors,
  strictMatch: matches,
  effectiveMatchExclKnown: matches + knownOnly,
  knownOnly,
  unexplainedCount: unexplained.length,
  severityUnexplained: sevCounts,
}

if (has('json')) {
  console.log(JSON.stringify({ summary, leakedEffectPages, unexplained: unexplained.slice(0, 25) }, null, 2))
} else {
  const pct = (n) => `${((100 * n) / Math.max(1, total)).toFixed(2)}%`
  const lines = [
    `# Miliastry -> export(osu) -> osu-web Roundtrip: ${total} pages`,
    '',
    `- Modified by exporter: ${changedCount}/${total}`,
    `- Leaked Miliastry-only tags after export: ${leakedEffectPages.length}`,
    `- Quasar crashes: ${crashes}, osu-web errors: ${osuErrors}`,
    `- Strict parity (preview(miliastry) vs osu-web(export)): ${matches}/${total} (${pct(matches)})`,
    `- Effective parity (excl. per-window known causes): ${matches + knownOnly}/${total} (${pct(matches + knownOnly)}), ${knownOnly} known-only`,
    `- Unexplained divergences by worst severity: content=${sevCounts.content}, media=${sevCounts.media}, structure=${sevCounts.structure}, style=${sevCounts.style}, spacing=${sevCounts.spacing}`,
  ]
  if (leakedEffectPages.length > 0) {
    lines.push('', '## Leaked Miliastry-only tags', ...leakedEffectPages.map((r) => `- ${r.name}: ${r.leakedMiliastryTags.join(', ')}`))
  }
  if (unexplained.length > 0) {
    lines.push(
      '',
      '## Unexplained roundtrip divergences (top 20)',
      ...unexplained.slice(0, 20).map((r) => `- ${r.name}: ${r.signature}`),
    )
  }
  console.log(lines.join('\n'))
}

if (!KEEP_DIR) rmSync(work, { recursive: true, force: true })
