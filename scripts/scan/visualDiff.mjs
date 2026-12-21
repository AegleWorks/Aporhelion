#!/usr/bin/env node
// Real-Browser Visual & Computed-Layout Parity Harness (Playwright + Chrome + sharp)
//
// Corpus-hardened for 8,761+ userpages:
//   - Streaming JSONL output (`--out`) with automatic resume on re-run
//   - Lazy per-page rendering (constant RAM regardless of corpus size)
//   - `--only-dom-matches <scan.jsonl>` to spend Chrome cycles only on pages where Layer 1 matched
//   - `--layout-only` for ultra-fast computed-geometry audits without PNG encoding
//   - Tab recycling (`--recycle-every 100`) & per-page timeout (`--timeout-ms 15000`)
//   - Safe screenshot height cap (`--max-height 12000`) while layout telemetry always measures 100% of the page
//   - Bounded PNG diff heatmaps (`--artifacts <dir> --max-artifacts 50`)
//
// Modes:
//   - Standard golden mode (default): compares `osu` preview vs `docs/ai/goldens/...` or `--goldens <dir>`
//   - `--roundtrip` mode: exports `Miliastry -> osu`, runs `osu-harness` PHP, and
//     compares Miliastry preview vs real `osu-web(export(miliastry))` in Chrome
//
// Usage:
//   node packages/quasar/scripts/scan/visualDiff.mjs \
//     [--src <dir-or-file>] [--goldens <dir>] [--roundtrip] \
//     [--only-dom-matches <layer1-scan.jsonl>] [--layout-only] \
//     [--osu-css <path>] [--artifacts <dir>] [--max-artifacts 50] [--out <results.jsonl>] \
//     [--threshold 0.005] [--max-height 12000] [--recycle-every 100] [--timeout-ms 15000] \
//     [--jobs 4] [--limit N] [--filter <substr>] [--json]

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  appendFileSync,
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
import { compileOsuWebCss } from './compileOsuCss.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const QUASAR_ROOT = resolve(HERE, '../..')
const REPO_ROOT = resolve(HERE, '../../../..')

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}
const has = (name) => args.includes(`--${name}`)

const need = createRequire(join(REPO_ROOT, 'noop.js'))
const phpTrim = (s) => s.replace(/^[ \t\n\r\0\x0B]+/, '').replace(/[ \t\n\r\0\x0B]+$/, '')
const unwrapOsuHtml = (html) =>
  html.trim().replace(/^<div class='bbcode'>/, '').replace(/<\/div>$/, '')

function resolveChromePath() {
  const candidates = [
    process.env.CHROMIUM,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge-stable',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p))
}

function resolveDefaultHarness() {
  const candidates = [
    join(homedir(), 'Main Bridge', 'miliastry-ecosystem', 'osu-harness'),
    join(homedir(), 'Main Bridge', 'osu-harness'),
  ]
  return candidates.find((p) => existsSync(join(p, 'regenerate-goldens.sh'))) ?? candidates[0]
}

/** Deterministic SVG image placeholder keyed by URL SHA-256 (zero external network). */
function deterministicSvgForUrl(url, width = 320, height = 140) {
  const hash = createHash('sha256').update(url).digest('hex')
  const hue = parseInt(hash.slice(0, 4), 16) % 360
  const tag = hash.slice(0, 8)
  const w = Math.max(16, Math.min(2000, Math.round(width)))
  const h = Math.max(16, Math.min(2000, Math.round(height)))
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <rect x="0" y="0" width="${w}" height="${h}" fill="hsl(${hue}, 38%, 26%)" stroke="hsl(${hue}, 65%, 65%)" stroke-width="3"/>
    <text x="16" y="${Math.min(h - 8, Math.max(24, Math.round(h / 2)))}" fill="#ffffff" font-family="monospace" font-size="18">img:${tag}</text>
  </svg>`
}

/** Extract explicit `width`/`height` or inline `style="width: ...px; aspect-ratio: ..."` hints from golden `<img>` tags so synthetic SVGs match real image intrinsic sizes. */
function registerImageDimensionHints(html, dimMap) {
  const IMG_TAG_RE = /<img\b[^>]*>/gi
  let m
  while ((m = IMG_TAG_RE.exec(html)) !== null) {
    const tag = m[0]
    const srcM = /\bsrc=["']([^"']+)["']/i.exec(tag)
    if (!srcM) continue
    const src = srcM[1].replace(/&amp;/g, '&').trim()
    const wM = /\bwidth=["']?(\d+)["']?/i.exec(tag)
    const hM = /\bheight=["']?(\d+)["']?/i.exec(tag)
    if (wM && hM) {
      const w = Number(wM[1])
      const h = Number(hM[1])
      if (w > 0 && h > 0) {
        dimMap.set(src, { w, h })
        continue
      }
    }
    const styleM = /\bstyle=["']([^"']+)["']/i.exec(tag)
    if (styleM) {
      const style = styleM[1]
      const swM = /\bwidth\s*:\s*(\d+(?:\.\d+)?)px/i.exec(style)
      const shM = /\bheight\s*:\s*(\d+(?:\.\d+)?)px/i.exec(style)
      const arM = /\baspect-ratio\s*:\s*(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?/i.exec(style)
      if (swM && shM) {
        const w = Math.round(Number(swM[1]))
        const h = Math.round(Number(shM[1]))
        if (w > 0 && h > 0) dimMap.set(src, { w, h })
      } else if (swM && arM) {
        const w = Math.round(Number(swM[1]))
        const ratio = arM[2] ? Number(arM[1]) / Number(arM[2]) : Number(arM[1])
        const h = ratio > 0 ? Math.round(w / ratio) : 0
        if (w > 0 && h > 0) dimMap.set(src, { w, h })
      }
    }
  }
}

function buildHtmlDocument(innerHtml, cssText, rootClass = 'bbcode-preview', extraCss = '') {
  // Strip `loading="lazy"` so images inside tall documents or expanded spoilerboxes always load immediately.
  const eagerHtml = innerHtml.replace(/\sloading=["']lazy["']/gi, '')
  const dialectAttr = rootClass === 'bbcode-preview' ? ' data-dialect="osu"' : ''
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after {
    animation: none !important;
    transition: none !important;
    box-sizing: border-box;
  }
  html, body {
    margin: 0;
    padding: 0;
    background: #1c1719;
    color: #ffffff;
    font-family: "DejaVu Sans", "Liberation Sans", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  #stage {
    width: 900px;
    padding: 16px;
    background: #1c1719;
  }
  ${cssText}
  /* Visual-harness determinizers: expand spoilerboxes up front & highlight imagemap links */
  .${rootClass} .bbcode-spoilerbox__body {
    display: block !important;
  }
  .${rootClass} .imagemap__link {
    background: rgba(255, 102, 170, 0.16) !important;
    box-shadow: inset 0 0 0 1px rgba(255, 102, 170, 0.85) !important;
  }
  .${rootClass} iframe {
    width: 480px;
    height: 270px;
    border: 1px solid #665566;
    background: #141012;
  }
  .${rootClass} audio {
    width: 300px;
    height: 36px;
  }
  ${extraCss}
</style>
</head>
<body>
  <div id="stage">
    <div id="root" class="${rootClass}"${dialectAttr}>${eagerHtml}</div>
  </div>
</body>
</html>`
}

function collectPages(srcArg, goldensArg, roundtrip) {
  const out = []
  if (srcArg) {
    const abs = resolve(srcArg)
    if (!existsSync(abs)) {
      console.error(`Source path not found: ${abs}`)
      process.exit(2)
    }
    const st = statSync(abs)
    const files = []
    if (st.isFile()) {
      files.push({ name: basename(abs), path: abs })
    } else {
      const walk = (d) => {
        for (const f of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const p = join(d, f.name)
          if (f.isDirectory()) walk(p)
          else if (f.name.endsWith('.bbcode')) files.push({ name: relative(abs, p), path: p })
        }
      }
      walk(abs)
    }
    for (const f of files) {
      const g = goldensArg ? join(resolve(goldensArg), f.name.replace(/\.bbcode$/, '.osu.html')) : null
      if (!roundtrip && (!g || !existsSync(g))) continue
      out.push({ name: f.name, sourcePath: f.path, goldenPath: g })
    }
    return out
  }

  const docsAi = join(REPO_ROOT, 'docs', 'ai')
  for (const gallery of ['gallery', 'gallery-osu', 'osu-cases']) {
    const dir = join(docsAi, gallery)
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.bbcode')).sort()) {
      const g = join(docsAi, 'goldens', gallery, f.replace(/\.bbcode$/, '.osu.html'))
      if (!roundtrip && !existsSync(g)) continue
      out.push({ name: `${gallery}/${f}`, sourcePath: join(dir, f), goldenPath: g })
    }
  }
  return out
}

function loadDomMatchAllowlist(scanJsonlPath) {
  const abs = resolve(scanJsonlPath)
  if (!existsSync(abs)) {
    console.error(`--only-dom-matches file not found: ${abs}`)
    process.exit(2)
  }
  const allow = new Set()
  for (const line of readFileSync(abs, 'utf8').split('\n')) {
    if (!line) continue
    const row = JSON.parse(line)
    if (row.osu === 'match') allow.add(row.name)
  }
  return allow
}

function loadResumeMap(outPath) {
  const existing = []
  const done = new Set()
  if (!outPath || !existsSync(outPath)) return { existing, done }
  for (const line of readFileSync(outPath, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const row = JSON.parse(line)
      if (row && typeof row.name === 'string') {
        done.add(row.name)
        existing.push(row)
      }
    } catch {
      // Ignore a truncated trailing line after a hard crash.
    }
  }
  return { existing, done }
}

const ROUNDTRIP = has('roundtrip')
const LAYOUT_ONLY = has('layout-only')
const LIMIT = Number(flag('limit', Infinity))
const JOBS = Math.max(1, Number(flag('jobs', 4)))
const PIXEL_THRESHOLD = Number(flag('threshold', 0.005))
const MAX_HEIGHT = Math.max(400, Number(flag('max-height', 12000)))
const RECYCLE_EVERY = Math.max(1, Number(flag('recycle-every', 100)))
const TIMEOUT_MS = Math.max(1000, Number(flag('timeout-ms', 15000)))
const ARTIFACTS_DIR = flag('artifacts') && resolve(flag('artifacts'))
const MAX_ARTIFACTS_RAW = Number(flag('max-artifacts', 50))
const MAX_ARTIFACTS = MAX_ARTIFACTS_RAW === 0 ? Infinity : Math.max(1, MAX_ARTIFACTS_RAW)
const OUT = flag('out') && resolve(flag('out'))
const REAL_OSU_CSS = has('real-osu-css')
const OSU_CSS_OVERRIDE = flag('osu-css') && resolve(flag('osu-css'))
const ONLY_DOM_MATCHES = flag('only-dom-matches')
const FILTER = flag('filter')

const domAllowlist = ONLY_DOM_MATCHES ? loadDomMatchAllowlist(ONLY_DOM_MATCHES) : null
const { existing: resumedRows, done: alreadyDone } = loadResumeMap(OUT)

const allPages = collectPages(flag('src'), flag('goldens'), ROUNDTRIP)
  .filter((p) => (!domAllowlist ? true : domAllowlist.has(p.name)))
  .filter((p) => (!FILTER ? true : p.name.includes(FILTER)))

const todoPages = allPages.filter((p) => !alreadyDone.has(p.name)).slice(0, LIMIT)

if (allPages.length === 0) {
  console.error('No pages matched.')
  process.exit(2)
}

console.error(
  `[visual-diff] ${allPages.length} matched pages, ${alreadyDone.size} already scanned, ${todoPages.length} to do, ${JOBS} tabs${LAYOUT_ONLY ? ', layout-only' : `, max-height=${MAX_HEIGHT}px`}${domAllowlist ? `, dom-match allowlist=${domAllowlist.size}` : ''}`,
)

const work = mkdtempSync(join(tmpdir(), 'quasar-visual-diff-'))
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

const { renderForVisualHarness, diffRawRgbaBuffers, diffLayoutTelemetry } = createRequire(import.meta.url)(bundle)
const osuCss = readFileSync(join(QUASAR_ROOT, 'src', 'Visuals', 'osu.css'), 'utf8')
let oracleCssPath = OSU_CSS_OVERRIDE
if (!oracleCssPath && REAL_OSU_CSS) {
  oracleCssPath = compileOsuWebCss({ harnessDir: flag('osu-harness') })
  console.error(`[visual-diff] compiled real osu-web oracle CSS -> ${oracleCssPath}`)
}
const oracleCss = oracleCssPath ? readFileSync(oracleCssPath, 'utf8') : osuCss
const oracleRootClass = oracleCssPath ? 'bbcode' : 'bbcode-preview'

// In --roundtrip mode, batch-generate osu-web HTML for the pending queue first.
let roundtripGoldenDir = null
if (ROUNDTRIP && todoPages.length > 0) {
  const harness = resolve(flag('osu-harness', resolveDefaultHarness()))
  const regen = join(harness, 'regenerate-goldens.sh')
  if (!existsSync(regen)) {
    console.error(`osu-harness not found at ${harness}. Pass --osu-harness <dir>.`)
    rmSync(work, { recursive: true, force: true })
    process.exit(2)
  }
  const expDir = join(work, 'exported')
  roundtripGoldenDir = join(work, 'goldens')
  mkdirSync(expDir, { recursive: true })
  mkdirSync(roundtripGoldenDir, { recursive: true })

  for (const p of todoPages) {
    const source = phpTrim(readFileSync(p.sourcePath, 'utf8'))
    const { exportedOsu } = renderForVisualHarness(source, 'miliastry')
    const expPath = join(expDir, p.name)
    mkdirSync(dirname(expPath), { recursive: true })
    writeFileSync(expPath, phpTrim(exportedOsu), 'utf8')
  }

  console.error(`[visual-diff] --roundtrip: generating osu-web HTML for ${todoPages.length} exported pages...`)
  execFileSync(regen, [expDir, roundtripGoldenDir], { stdio: ['ignore', 'inherit', 'inherit'] })
}

if (OUT) mkdirSync(dirname(OUT), { recursive: true })
if (ARTIFACTS_DIR) mkdirSync(ARTIFACTS_DIR, { recursive: true })

const newRows = []
let artifactsWritten = 0
let processedCount = 0
let passCount = 0
let failCount = 0
let errorCount = 0
const t0 = Date.now()

if (todoPages.length > 0) {
  const { chromium } = need('playwright')
  const sharp = LAYOUT_ONLY ? null : need('sharp')
  const executablePath = resolveChromePath()

  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : null),
    headless: true,
    args: ['--disable-gpu', '--force-device-scale-factor=1', '--font-render-hinting=none', '--disable-lcd-text'],
  })

  const imageDimHints = new Map()
  const context = await browser.newContext({ viewport: { width: 920, height: 800 }, deviceScaleFactor: 1 })
  await context.route(/^https?:\/\//i, async (route) => {
    const req = route.request()
    const url = req.url()
    const type = req.resourceType()
    if (type === 'image' || /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)(?:\?|$)/i.test(url)) {
      const hint = imageDimHints.get(url)
      await route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: deterministicSvgForUrl(url, hint?.w, hint?.h),
      })
      return
    }
    if (type === 'document' || type === 'subdocument') {
      const tag = createHash('sha256').update(url).digest('hex').slice(0, 8)
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><body style="margin:0;background:#141012;color:#fff;font:14px monospace;display:flex;align-items:center;justify-content:center;height:100vh">embed:${tag}</body>`,
      })
      return
    }
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(0) })
  })

  async function openTab() {
    const p = await context.newPage()
    p.setDefaultTimeout(TIMEOUT_MS)
    await p.setViewportSize({ width: 920, height: 800 })
    return p
  }

  async function captureFrame(page, htmlDoc) {
    await page.setContent(htmlDoc, { waitUntil: 'load', timeout: TIMEOUT_MS })
    // Expand all spoilerboxes & details identically on both sides and await every image decode.
    const telemetry = await page.evaluate(async () => {
      for (const el of document.querySelectorAll('.js-spoilerbox')) {
        el.classList.add('js-spoilerbox--open')
      }
      for (const el of document.querySelectorAll('details')) {
        el.setAttribute('open', '')
      }
      await Promise.all(
        [...document.querySelectorAll('img')].map((img) => {
          if (!img.getAttribute('src')) return Promise.resolve()
          if (img.complete) return img.decode().catch(() => {})
          return new Promise((res) => {
            img.addEventListener('load', () => res(), { once: true })
            img.addEventListener('error', () => res(), { once: true })
            setTimeout(res, 1500)
          })
        }),
      )
      const stage = document.getElementById('stage')
      const root = document.getElementById('root')
      const stageRect = stage.getBoundingClientRect()
      const round = (n) => Math.round(n)

      const boxOf = (el) => {
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return {
          tag: el.tagName.toLowerCase(),
          cls: (el.getAttribute('class') || '').trim(),
          src: (el.getAttribute('src') || '').trim(),
          href: (el.getAttribute('href') || '').trim(),
          x: round(r.left - stageRect.left),
          y: round(r.top - stageRect.top),
          w: round(r.width),
          h: round(r.height),
          display: cs.display,
        }
      }

      const media = [...root.querySelectorAll('img, audio, iframe')].map(boxOf)
      const imagemapLinks = [...root.querySelectorAll('.imagemap__link')].map(boxOf)
      const brokenImages = [...root.querySelectorAll('img')].filter(
        (img) => !img.complete || img.naturalWidth === 0,
      ).length

      return {
        width: round(stageRect.width),
        height: round(stageRect.height),
        scrollWidth: root.scrollWidth,
        clientWidth: root.clientWidth,
        hasHorizontalOverflow: root.scrollWidth > root.clientWidth + 2,
        media,
        imagemapLinks,
        brokenImages,
      }
    })

    if (LAYOUT_ONLY) {
      return { telemetry, pngBuf: null, raw: null, truncatedHeight: false }
    }

    const clipHeight = Math.max(1, Math.min(telemetry.height, MAX_HEIGHT))
    const clipWidth = Math.max(1, telemetry.width)
    const truncatedHeight = telemetry.height > MAX_HEIGHT
    const pngBuf = await page.screenshot({
      type: 'png',
      animations: 'disabled',
      clip: { x: 0, y: 0, width: clipWidth, height: clipHeight },
      timeout: TIMEOUT_MS,
    })
    const raw = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    return { telemetry, pngBuf, raw, truncatedHeight }
  }

  let cursor = 0
  const logInterval = Math.min(100, Math.max(25, Math.floor(todoPages.length / 20) || 25))

  await Promise.all(
    Array.from({ length: Math.min(JOBS, todoPages.length) }, async () => {
      let page = await openTab()
      let handledInTab = 0
      try {
        while (true) {
          const idx = cursor++
          if (idx >= todoPages.length) break
          const entry = todoPages[idx]

          if (handledInTab >= RECYCLE_EVERY) {
            await page.close().catch(() => {})
            page = await openTab()
            handledInTab = 0
          }

          let row
          try {
            const source = phpTrim(readFileSync(entry.sourcePath, 'utf8'))
            const { previewHtml } = renderForVisualHarness(source, ROUNDTRIP ? 'miliastry' : 'osu')
            const goldenPath = ROUNDTRIP
              ? join(roundtripGoldenDir, entry.name.replace(/\.bbcode$/, '.osu.html'))
              : entry.goldenPath
            const osuHtml = goldenPath && existsSync(goldenPath) ? unwrapOsuHtml(readFileSync(goldenPath, 'utf8')) : ''
            registerImageDimensionHints(osuHtml, imageDimHints)

            const pv = await captureFrame(page, buildHtmlDocument(previewHtml, osuCss, 'bbcode-preview'))
            const os = await captureFrame(page, buildHtmlDocument(osuHtml, oracleCss, oracleRootClass))
            handledInTab++

            const layoutIssues = diffLayoutTelemetry(pv.telemetry, os.telemetry)
            let diffRatio = 0
            let diffPixels = 0
            let maxChannelDelta = 0
            let artifactPath = null
            const truncatedHeight = pv.truncatedHeight || os.truncatedHeight

            if (!LAYOUT_ONLY && pv.raw && os.raw) {
              const wantHeatmap = Boolean(ARTIFACTS_DIR && artifactsWritten < MAX_ARTIFACTS)
              const pixel = diffRawRgbaBuffers(
                pv.raw.data,
                pv.raw.info.width,
                pv.raw.info.height,
                os.raw.data,
                os.raw.info.width,
                os.raw.info.height,
                { channelTolerance: 8, buildHeatmap: wantHeatmap },
              )
              diffRatio = Number((pixel.diffRatio * 100).toFixed(4))
              diffPixels = pixel.diffPixels
              maxChannelDelta = pixel.maxChannelDelta

              const pixelFail = pixel.diffRatio > PIXEL_THRESHOLD
              if ((pixelFail || layoutIssues.length > 0) && wantHeatmap && pixel.heatmap && artifactsWritten < MAX_ARTIFACTS) {
                artifactsWritten++
                const safeName = entry.name.replace(/[^a-zA-Z0-9._-]+/g, '_')
                const w = pixel.width
                const h = pixel.height
                const pad = async (buf, hSrc) =>
                  sharp(buf)
                    .extend({
                      top: 0,
                      bottom: Math.max(0, h - hSrc),
                      left: 0,
                      right: 0,
                      background: { r: 28, g: 23, b: 25, alpha: 1 },
                    })
                    .png()
                    .toBuffer()
                const leftPng = await pad(pv.pngBuf, pv.raw.info.height)
                const midPng = await pad(os.pngBuf, os.raw.info.height)
                const rightPng = await sharp(Buffer.from(pixel.heatmap), { raw: { width: w, height: h, channels: 4 } })
                  .png()
                  .toBuffer()
                artifactPath = join(ARTIFACTS_DIR, `${safeName}.diff.png`)
                await sharp({
                  create: { width: w * 3 + 8, height: h, channels: 4, background: { r: 60, g: 50, b: 55, alpha: 1 } },
                })
                  .composite([
                    { input: leftPng, left: 0, top: 0 },
                    { input: midPng, left: w + 4, top: 0 },
                    { input: rightPng, left: w * 2 + 8, top: 0 },
                  ])
                  .png()
                  .toFile(artifactPath)
              }
            }

            const pass = (LAYOUT_ONLY ? true : diffRatio <= PIXEL_THRESHOLD * 100) && layoutIssues.length === 0
            row = {
              name: entry.name,
              pass,
              diffRatio,
              diffPixels,
              maxChannelDelta,
              previewHeight: pv.telemetry.height,
              osuHeight: os.telemetry.height,
              truncatedHeight,
              layoutIssues,
              ...(artifactPath ? { artifactPath } : null),
            }
            if (pass) passCount++
            else failCount++
          } catch (err) {
            errorCount++
            row = {
              name: entry.name,
              pass: false,
              diffRatio: 0,
              diffPixels: 0,
              maxChannelDelta: 0,
              previewHeight: 0,
              osuHeight: 0,
              truncatedHeight: false,
              layoutIssues: [],
              error: String(err?.message ?? err).split('\n')[0].slice(0, 240),
            }
            // Recycle tab after any page timeout/crash so the worker stays clean.
            await page.close().catch(() => {})
            page = await openTab()
            handledInTab = 0
          }

          if (OUT) appendFileSync(OUT, JSON.stringify(row) + '\n')
          newRows.push(row)
          processedCount++

          if (todoPages.length >= 50 && processedCount % logInterval === 0) {
            const elapsed = (Date.now() - t0) / 1000
            const rate = processedCount / Math.max(0.01, elapsed)
            const etaMin = ((todoPages.length - processedCount) / Math.max(0.01, rate) / 60).toFixed(1)
            console.error(
              `[visual-diff] ${processedCount}/${todoPages.length} (${((100 * processedCount) / todoPages.length).toFixed(1)}%) ${rate.toFixed(1)} pág/s, eta ${etaMin}m, pass=${passCount}, fail=${failCount}, err=${errorCount}`,
            )
          }
        }
      } finally {
        await page.close().catch(() => {})
      }
    }),
  )

  await browser.close()
}

rmSync(work, { recursive: true, force: true })

const secs = (Date.now() - t0) / 1000
const allResults = [...resumedRows, ...newRows]
const passed = allResults.filter((r) => r.pass).length
const errored = allResults.filter((r) => r.error)
const failed = allResults
  .filter((r) => !r.pass && !r.error)
  .sort((a, b) => b.diffRatio - a.diffRatio || b.layoutIssues.length - a.layoutIssues.length)
const truncatedCount = allResults.filter((r) => r.truncatedHeight).length
const issueCounts = {}
for (const r of allResults) {
  for (const iss of r.layoutIssues ?? []) issueCounts[iss.kind] = (issueCounts[iss.kind] ?? 0) + 1
}

const summary = {
  mode: ROUNDTRIP ? 'miliastry-export-roundtrip' : LAYOUT_ONLY ? 'osu-golden-layout-only' : 'osu-golden',
  pages: allResults.length,
  newlyScanned: newRows.length,
  resumed: resumedRows.length,
  passed,
  failed: failed.length,
  errors: errored.length,
  truncatedHeightPages: truncatedCount,
  artifactsWritten,
  passRate: Number(((100 * passed) / Math.max(1, allResults.length)).toFixed(2)),
  pixelThresholdPct: Number((PIXEL_THRESHOLD * 100).toFixed(3)),
  seconds: Number(secs.toFixed(2)),
  pagesPerSec: newRows.length > 0 ? Number((newRows.length / Math.max(0.01, secs)).toFixed(2)) : 0,
  layoutIssueCounts: issueCounts,
}

if (has('json')) {
  console.log(JSON.stringify({ summary, failed: failed.slice(0, 30), errors: errored.slice(0, 15) }, null, 2))
} else {
  const lines = [
    `# Real-Browser Chrome Visual Diff (${summary.mode}): ${allResults.length} pages (${newRows.length} new in ${summary.seconds}s, ${summary.pagesPerSec} pág/s)`,
    '',
    `- Passed (${LAYOUT_ONLY ? '0 layout issues' : `pixel diff <= ${summary.pixelThresholdPct}% & 0 layout issues`}): ${passed}/${allResults.length} (${summary.passRate}%)`,
    `- Failed: ${failed.length}, Errors: ${errored.length}, Truncated-height screenshots (>${MAX_HEIGHT}px): ${truncatedCount}`,
    `- Layout issues by kind: ${Object.entries(issueCounts).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`,
  ]
  if (ARTIFACTS_DIR) {
    lines.push(`- Diff PNG artifacts written: ${artifactsWritten} (cap=${MAX_ARTIFACTS === Infinity ? 'unlimited' : MAX_ARTIFACTS}) -> ${ARTIFACTS_DIR}`)
  }
  if (failed.length > 0) {
    lines.push(
      '',
      '## Top visual/layout divergences',
      ...failed.slice(0, 20).map((r) => {
        const issues = (r.layoutIssues ?? []).map((i) => `${i.kind}: ${i.detail}`).join('; ')
        return `- ${r.name} — pixelDiff=${r.diffRatio}% (height ${r.previewHeight}px vs ${r.osuHeight}px)${issues ? ` | ${issues}` : ''}`
      }),
    )
  }
  if (errored.length > 0) {
    lines.push('', '## Page errors', ...errored.slice(0, 10).map((r) => `- ${r.name}: ${r.error}`))
  }
  console.log(lines.join('\n'))
}
