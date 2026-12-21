#!/usr/bin/env node
// RSI Auto-Minimizer (`ddmin`) — shrinks any diverging BBCode page down to a
// 1-minimal counterexample against real `osu-web` PHP via a single persistent
// Docker PHP worker (~300+ oracle evaluations/sec).
//
// Usage:
//   # Minimize a single failing file:
//   node packages/quasar/scripts/scan/minimize.mjs --file path/to/page.bbcode [--promote case-name]
//
//   # Automatically minimize the top N unexplained signatures from a Layer 1 scan:
//   node packages/quasar/scripts/scan/minimize.mjs \
//     --from-scan /tmp/vnext-scan.jsonl \
//     --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
//     --top 5 [--out /tmp/minimized.json]

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}
const has = (name) => args.includes(`--${name}`)
const need = createRequire(join(REPO_ROOT, 'noop.js'))

const phpTrim = (s) => s.replace(/^[ \t\n\r\0\x0B]+/, '').replace(/[ \t\n\r\0\x0B]+$/, '')

function resolveDefaultHarness() {
  const candidates = [
    join(homedir(), 'Main Bridge', 'miliastry-ecosystem', 'osu-harness'),
    join(homedir(), 'Main Bridge', 'osu-harness'),
  ]
  return candidates.find((p) => existsSync(join(p, 'shim', 'bootstrap.php'))) ?? candidates[0]
}

/**
 * Persistent Docker PHP worker running real osu-web `BBCodeForDB -> BBCodeFromDB`.
 * Reads one JSON line `{"source": "..."}` per request and responds `{"html": "..."}`.
 */
function startPersistentOsuWorker(harnessDir) {
  const phpCode = `
    require '/h/shim/bootstrap.php';
    while (($line = fgets(STDIN)) !== false) {
      $req = json_decode($line, true);
      if (!is_array($req) || !isset($req['source'])) {
        echo json_encode(['error' => 'bad request']) . "\\n";
        fflush(STDOUT);
        continue;
      }
      try {
        $forDb = \\App\\Libraries\\BBCodeForDB::parse($req['source']);
        $html = \\App\\Libraries\\BBCodeFromDB::parse($forDb);
        echo json_encode(['html' => $html]) . "\\n";
      } catch (\\Throwable $e) {
        echo json_encode(['error' => $e->getMessage()]) . "\\n";
      }
      fflush(STDOUT);
    }
  `
  const dockerArgs = [
    'run', '--rm', '-i',
    '-v', `${harnessDir}:/h:ro`,
    '-w', '/h',
    '-e', `HARNESS_BASE_URL=${process.env.HARNESS_BASE_URL ?? 'https://osu.ppy.sh'}`,
    'php:8.4-cli',
    'php', '-d', 'error_reporting=E_ALL & ~E_DEPRECATED', '-r', phpCode,
  ]
  const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: child.stdout })
  const pending = []
  let stderrBuf = ''
  child.stderr.on('data', (d) => { stderrBuf += String(d) })
  rl.on('line', (line) => {
    const next = pending.shift()
    if (!next) return
    try {
      next.resolve(JSON.parse(line))
    } catch (err) {
      next.reject(new Error(`Invalid PHP JSON response: ${line.slice(0, 120)} (${err.message})`))
    }
  })
  child.on('exit', (code) => {
    while (pending.length > 0) {
      pending.shift().reject(new Error(`PHP worker exited (${code}): ${stderrBuf.slice(0, 300)}`))
    }
  })

  return {
    evalOsu(source) {
      return new Promise((resolveFn, rejectFn) => {
        pending.push({ resolve: resolveFn, reject: rejectFn })
        child.stdin.write(JSON.stringify({ source }) + '\n')
      })
    },
    close() {
      child.stdin.end()
      child.kill()
    },
  }
}

const HARNESS = resolve(flag('osu-harness', resolveDefaultHarness()))
if (!existsSync(join(HARNESS, 'shim', 'bootstrap.php'))) {
  console.error(`osu-harness not found at ${HARNESS}. Pass --osu-harness <dir>.`)
  process.exit(2)
}

const FILE = flag('file') && resolve(flag('file'))
const FROM_SCAN = flag('from-scan') && resolve(flag('from-scan'))
const SRC = flag('src') && resolve(flag('src'))
const TOP = Math.max(1, Number(flag('top', 5)))
const MAX_EVALS = Math.max(20, Number(flag('max-evals', 350)))
const OUT = flag('out') && resolve(flag('out'))
const PROMOTE = flag('promote')
const PRESERVE_KIND = !has('any-kind')

if (!FILE && (!FROM_SCAN || !SRC)) {
  console.error('usage: node scripts/scan/minimize.mjs --file <page.bbcode> | (--from-scan <scan.jsonl> --src <dir> [--top 5])')
  process.exit(2)
}

// Collect target pages to minimize
const targets = []
if (FILE) {
  targets.push({ name: basename(FILE), path: FILE, expectedSignature: null })
} else {
  const rows = readFileSync(FROM_SCAN, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const sigCounts = new Map()
  const sigShortest = new Map()
  for (const r of rows) {
    if (r.osu !== 'diverges' || !r.worstUnexplained || !r.signature) continue
    sigCounts.set(r.signature, (sigCounts.get(r.signature) ?? 0) + 1)
    const prev = sigShortest.get(r.signature)
    // Pick the smallest page per signature so ddmin converges even faster!
    if (!prev || r.bytes < prev.bytes) sigShortest.set(r.signature, r)
  }
  const topSigs = [...sigCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP)
  for (const [sig, count] of topSigs) {
    const rep = sigShortest.get(sig)
    targets.push({
      name: rep.name,
      path: join(SRC, rep.name),
      expectedSignature: sig,
      affectedPages: count,
    })
  }
}

// Bundle scan.ts + ddmin.ts once via esbuild
const work = mkdtempSync(join(tmpdir(), 'quasar-ddmin-'))
const esbuild = need('esbuild')
const entryFile = join(work, 'entry.ts')
writeFileSync(
  entryFile,
  `
    export { judgeOsuPageParity } from ${JSON.stringify(join(HERE, '../../src/Tests/support/parityJudge.ts'))};
    export { minimizeBBCode } from ${JSON.stringify(join(HERE, '../../src/Tests/support/ddmin.ts'))};
  `,
)
const bundle = join(work, 'ddmin.cjs')
await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: bundle,
  logLevel: 'error',
})

const { JSDOM } = need('jsdom')
const dom = new JSDOM('<!doctype html><html><body></body></html>')
for (const k of ['window', 'document', 'DOMParser', 'Node', 'HTMLElement', 'Element', 'NodeFilter', 'DocumentFragment']) {
  globalThis[k] = dom.window[k]
}
const { judgeOsuPageParity, minimizeBBCode } = createRequire(import.meta.url)(bundle)

const php = startPersistentOsuWorker(HARNESS)
const results = []

try {
  for (const t of targets) {
    const source = phpTrim(readFileSync(t.path, 'utf8'))
    const initial = await php.evalOsu(source)
    if (initial.error) {
      results.push({ name: t.name, error: initial.error })
      continue
    }
    const baseParity = judgeOsuPageParity(source, initial.html)
    if (baseParity.match || !baseParity.worstUnexplained) {
      results.push({ name: t.name, note: 'already matches or known-cause only' })
      continue
    }
    const targetKind = baseParity.worstUnexplained

    const minRes = await minimizeBBCode(
      source,
      async (candidate) => {
        const trimmed = phpTrim(candidate)
        if (!trimmed) return false
        const out = await php.evalOsu(trimmed)
        if (out.error || !out.html) return false
        const p = judgeOsuPageParity(trimmed, out.html)
        if (p.match || !p.worstUnexplained) return false
        return PRESERVE_KIND ? p.worstUnexplained === targetKind : true
      },
      { maxEvaluations: MAX_EVALS },
    )

    const finalOsu = await php.evalOsu(phpTrim(minRes.minimized))
    const finalParity = judgeOsuPageParity(phpTrim(minRes.minimized), finalOsu.html ?? '')
    const focus = finalParity.worstUnexplainedWindow ?? finalParity.windows[0]

    results.push({
      name: t.name,
      affectedPages: t.affectedPages ?? 1,
      originalSignature: t.expectedSignature ?? focus?.signature,
      targetKind,
      originalLength: minRes.originalLength,
      minimizedLength: minRes.minimizedLength,
      evaluations: minRes.evaluations,
      elapsedMs: minRes.elapsedMs,
      minimized: minRes.minimized,
      firstDiff: finalParity.firstDiff,
    })

    if (PROMOTE && targets.length === 1) {
      const dest = join(REPO_ROOT, 'docs', 'ai', 'osu-cases', `${PROMOTE.replace(/\.bbcode$/, '')}.bbcode`)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, minRes.minimized + '\n', 'utf8')
      console.error(`[minimize] promoted minimal repro -> ${dest}`)
    }
  }
} finally {
  php.close()
  rmSync(work, { recursive: true, force: true })
}

if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(results, null, 2) + '\n', 'utf8')
}

if (has('json')) {
  console.log(JSON.stringify(results, null, 2))
} else {
  const lines = [`# RSI Auto-Minimizer (ddmin): ${results.length} counterexamples`, '']
  for (const r of results) {
    if (r.error || r.note) {
      lines.push(`## ${r.name}`, `- ${r.error ?? r.note}`, '')
      continue
    }
    lines.push(
      `## ${r.name} (${r.affectedPages} pages affected · ${r.targetKind})`,
      `- Shrunk: ${r.originalLength} -> ${r.minimizedLength} chars (${r.evaluations} PHP evals in ${r.elapsedMs}ms)`,
      `- Signature: ${r.originalSignature}`,
      '```bbcode',
      r.minimized,
      '```',
      '```text',
      r.firstDiff ?? '',
      '```',
      '',
    )
  }
  console.log(lines.join('\n'))
}
