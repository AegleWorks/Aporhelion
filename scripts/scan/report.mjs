#!/usr/bin/env node
// Report: summarize render parity AND diagnostics oracle health from a vNext scan.
//   node packages/quasar/scripts/scan/report.mjs <scan.jsonl> [--top 15] [--json]
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const topIdx = process.argv.indexOf('--top')
const TOP = topIdx === -1 ? 15 : Number(process.argv[topIdx + 1])
if (!file || file.startsWith('--')) {
  console.error('usage: node scripts/scan/report.mjs <scan.jsonl> [--top N] [--json]')
  process.exit(2)
}

const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const bump = (m, k, n = 1) => m.set(k, (m.get(k) ?? 0) + n)
const top = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, TOP)
const pct = (n, d) => (d === 0 ? '-' : `${((100 * n) / d).toFixed(2)}%`)
const quantile = (xs, q) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] : 0)

const osu = { match: 0, diverges: 0, 'no-golden': 0, 'osu-error': 0 }
const severityAll = { content: 0, media: 0, structure: 0, style: 0, spacing: 0 }
const severityUnexplained = { content: 0, media: 0, structure: 0, style: 0, spacing: 0 }
let knownOnlyPages = 0

const sigCounts = new Map()
const sigExample = new Map()
const codePages = new Map()
const codeTotal = new Map()
const diagOracle = {
  pagesWithLeaks: 0,
  osuMissedLeak: 0,
  miliastryMissedLeak: 0,
  pagesWithSpanWipes: 0,
  osuMissedSpanWipe: 0,
  miliastryMissedSpanWipe: 0,
  selfSuggestTotal: 0,
  knownAsUnknownTotal: 0,
}

const crashed = rows.filter((r) => r.error)

for (const r of rows) {
  osu[r.osu] = (osu[r.osu] ?? 0) + 1
  if (r.osu === 'diverges') {
    if (r.worst) severityAll[r.worst] = (severityAll[r.worst] ?? 0) + 1
    if (r.worstUnexplained) {
      severityUnexplained[r.worstUnexplained] = (severityUnexplained[r.worstUnexplained] ?? 0) + 1
      if (r.signature) {
        bump(sigCounts, r.signature)
        if (!sigExample.has(r.signature)) sigExample.set(r.signature, r.name)
      }
    } else {
      knownOnlyPages++
    }
  }
  for (const [c, n] of Object.entries(r.codes ?? {})) {
    bump(codePages, c)
    bump(codeTotal, c, n)
  }
  if (r.diagnostics) {
    const d = r.diagnostics
    if (d.leakedKnownTags.length > 0) diagOracle.pagesWithLeaks++
    if (d.osuMissedLeak) diagOracle.osuMissedLeak++
    if (d.miliastryMissedLeak) diagOracle.miliastryMissedLeak++
    if (d.spanBlockWipes > 0) diagOracle.pagesWithSpanWipes++
    if (d.osuMissedSpanWipe) diagOracle.osuMissedSpanWipe++
    if (d.miliastryMissedSpanWipe) diagOracle.miliastryMissedSpanWipe++
    diagOracle.selfSuggestTotal += d.selfSuggestCount
    diagOracle.knownAsUnknownTotal += d.knownAsUnknownCount
  }
}

const compared = osu.match + osu.diverges
const effectiveMatch = osu.match + knownOnlyPages
const summary = {
  pages: rows.length,
  quasarCrashes: crashed.length,
  osu,
  strictMatchRate: compared ? osu.match / compared : null,
  effectiveMatchRateExcludingKnown: compared ? effectiveMatch / compared : null,
  knownOnlyPages,
  severityAll,
  severityUnexplained,
  diagOracle,
  ms: {
    osuParseP50: quantile(rows.map((r) => r.osuParseMs), 0.5),
    osuParseP95: quantile(rows.map((r) => r.osuParseMs), 0.95),
    renderP50: quantile(rows.map((r) => r.renderMs), 0.5),
    renderP95: quantile(rows.map((r) => r.renderMs), 0.95),
    analyzeP50: quantile(rows.map((r) => r.analyzeMs), 0.5),
    analyzeP95: quantile(rows.map((r) => r.analyzeMs), 0.95),
    judgeP50: quantile(rows.map((r) => r.judgeMs), 0.5),
    judgeP95: quantile(rows.map((r) => r.judgeMs), 0.95),
  },
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ summary, topUnexplainedSignatures: top(sigCounts), topCodes: top(codePages) }, null, 2))
  process.exit(0)
}

const out = [
  `# Quasar vNext Parity Scan: ${rows.length} pages`,
  '',
  `- Quasar crashes: ${crashed.length}`,
  `- Render parity (strict): ${osu.match}/${compared} match (${pct(osu.match, compared)}), ${osu.diverges} diverge, ${osu['osu-error']} osu-web errors`,
  `- Render parity (excl. per-window known causes): ${effectiveMatch}/${compared} (${pct(effectiveMatch, compared)}), ${knownOnlyPages} known-only`,
  `- Unexplained divergences by worst severity: content=${severityUnexplained.content}, media=${severityUnexplained.media}, structure=${severityUnexplained.structure}, style=${severityUnexplained.style}, spacing=${severityUnexplained.spacing}`,
  `- Timing p50/p95 (ms): parse ${summary.ms.osuParseP50}/${summary.ms.osuParseP95}, render ${summary.ms.renderP50}/${summary.ms.renderP95}, analyze ${summary.ms.analyzeP50}/${summary.ms.analyzeP95}, judge ${summary.ms.judgeP50}/${summary.ms.judgeP95}`,
  '',
  '## Error Checker Oracle (against real osu-web golden breakages)',
  '',
  `- Leaked literal tags: ${diagOracle.pagesWithLeaks} pages — missed in osu=${diagOracle.osuMissedLeak}, missed in miliastry=${diagOracle.miliastryMissedLeak}`,
  `- HTMLPurifier <span>-before-block wipes: ${diagOracle.pagesWithSpanWipes} pages — missed in osu=${diagOracle.osuMissedSpanWipe}, missed in miliastry=${diagOracle.miliastryMissedSpanWipe}`,
  `- Self-suggesting unknown-tag bugs: ${diagOracle.selfSuggestTotal}`,
  `- Known osu! tags misclassified as unknown-tag: ${diagOracle.knownAsUnknownTotal}`,
  '',
  '## Top unexplained render divergence signatures',
  '',
  ...top(sigCounts).map(([sig, count]) => `- ${count} pages (e.g. ${sigExample.get(sig)})\n  ${sig}`),
  '',
  '## Top Error Checker diagnostics (osu dialect)',
  '',
  ...top(codePages).map(([code, count]) => `- ${code}: ${count} pages (${pct(count, rows.length)}), ${codeTotal.get(code)} findings`),
]

if (crashed.length) {
  out.push('', '## Quasar crashes', ...crashed.slice(0, TOP).map((r) => `- ${r.name}: ${r.error}`))
}
console.log(out.join('\n'))
