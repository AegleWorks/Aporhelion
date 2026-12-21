#!/usr/bin/env node
// Ephemeral osu-web BBCode CSS Oracle Compiler (zero AGPL files in Miliastry!)
//
// Compiles `$OSU_HARNESS/osu-web/resources/css/{bbcode,bem/bbcode-spoilerbox,bem/imagemap}.less`
// into `/tmp/quasar-osu-web-oracle.css` using `npx --yes less` so Chrome visualDiff
// can compare Miliastry's `osu.css` directly against real `osu-web` styles.
//
// Usage:
//   node packages/quasar/scripts/scan/compileOsuCss.mjs [--osu-harness <dir>] [--out /tmp/osu-web-oracle.css]

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function resolveDefaultHarness() {
  const candidates = [
    join(homedir(), 'Main Bridge', 'miliastry-ecosystem', 'osu-harness'),
    join(homedir(), 'Main Bridge', 'osu-harness'),
  ]
  return candidates.find((p) => existsSync(join(p, 'osu-web', 'resources', 'css', 'bbcode.less'))) ?? candidates[0]
}

/**
 * Compiles real `osu-web` BBCode LESS rules into an ephemeral CSS file in `/tmp`.
 * Caches by source mtime so repeated runs take <1ms.
 */
export function compileOsuWebCss(options = {}) {
  const harnessDir = resolve(options.harnessDir ?? resolveDefaultHarness())
  const cssDir = join(harnessDir, 'osu-web', 'resources', 'css')
  const bbcodeLess = join(cssDir, 'bbcode.less')
  const baseLess = join(cssDir, 'base.less')
  const utilitiesLess = join(cssDir, 'utilities.less')
  const spoilerLess = join(cssDir, 'bem', 'bbcode-spoilerbox.less')
  const imagemapLess = join(cssDir, 'bem', 'imagemap.less')

  for (const f of [bbcodeLess, baseLess, utilitiesLess, spoilerLess, imagemapLess]) {
    if (!existsSync(f)) {
      throw new Error(`Missing osu-web LESS source at ${f}. Pass --osu-harness <dir>.`)
    }
  }

  const outFile = resolve(options.outFile ?? join(tmpdir(), 'quasar-osu-web-oracle.css'))
  const latestMtime = Math.max(
    statSync(bbcodeLess).mtimeMs,
    statSync(baseLess).mtimeMs,
    statSync(utilitiesLess).mtimeMs,
    statSync(spoilerLess).mtimeMs,
    statSync(imagemapLess).mtimeMs,
    statSync(fileURLToPath(import.meta.url)).mtimeMs,
  )
  if (!options.force && existsSync(outFile) && statSync(outFile).mtimeMs >= latestMtime) {
    return outFile
  }

  const work = mkdtempSync(join(tmpdir(), 'quasar-less-'))
  try {
    const stripAppImport = (filePath) =>
      readFileSync(filePath, 'utf8')
        .replace(/^\s*@import\s+["']app["'];\s*$/gm, '')
        .replace(/@font-face\s*\{[\s\S]*?\}/g, '')
    const rawColors = stripAppImport(join(cssDir, 'colors.less'))
    const rawVars = stripAppImport(join(cssDir, 'variables.less'))
    const rawFuncs = stripAppImport(join(cssDir, 'functions.less'))
    const rawBbcode = stripAppImport(bbcodeLess)
    const rawSpoiler = stripAppImport(spoilerLess)
    const rawImagemap = stripAppImport(imagemapLess)

    const entryLess = join(work, 'oracle.less')
    writeFileSync(
      entryLess,
      `
@screen-xs-min: 480px;
@screen-sm-min: 900px;
@screen-md-min: 1000px;
@screen-lg-min: 1200px;
@border-radius-base: 4px;
@font-size-base: 14px;
@line-height-base: 1.5;
${rawColors}
${rawVars}
${rawFuncs}

@fa-var-angle-right: "\\25B8";
@fa-var-angle-down: "\\25BE";
.content-font() { font-size: 14px; }
.default-border-radius() { border-radius: 4px; }
.reset-input() { border: none; background: transparent; padding: 0; color: inherit; }
.link-default() { color: hsl(var(--hsl-l2)); text-decoration: none; }
.fas() { font-style: normal; font-weight: 700; }

:root, .bbcode {
  --font-content: "Inter", sans-serif;
  --base-hue: 338;
  --hsl-h1: var(--base-hue), 100%, 70%;
  --hsl-h2: var(--base-hue), 50%, 45%;
  --hsl-c1: var(--base-hue), 40%, 100%;
  --hsl-c2: var(--base-hue), 40%, 90%;
  --hsl-l1: var(--base-hue), 40%, 80%;
  --hsl-l2: var(--base-hue), 40%, 75%;
  --hsl-l3: var(--base-hue), 40%, 70%;
  --hsl-l4: var(--base-hue), 40%, 50%;
  --hsl-b1: var(--base-hue), 10%, 40%;
  --hsl-b2: var(--base-hue), 10%, 30%;
  --hsl-b3: var(--base-hue), 10%, 25%;
  --hsl-b4: var(--base-hue), 10%, 20%;
  --hsl-b5: var(--base-hue), 10%, 15%;
  --hsl-b6: var(--base-hue), 10%, 10%;
}

/* Bootstrap 3 + osu-web base.less + utilities.less defaults active on osu.ppy.sh */
.bbcode a { color: hsl(var(--hsl-l2)); text-decoration: none; }
.bbcode img { max-width: 100%; height: auto; vertical-align: middle; }
.bbcode h2 { margin: 10px 0 0 0; line-height: 1.1; }
.bbcode blockquote { margin: 0 0 20px 0; }
.bbcode ul, .bbcode ol { margin-top: 0; margin-bottom: 10px; }
.bbcode pre { margin: 0 0 10px 0; }
.bbcode .well { padding: 19px; border-radius: 4px; margin-bottom: 20px; }
.bbcode .u-embed-wide { display: block; aspect-ratio: 16 / 9; width: 100%; }
.bbcode .u-embed-wide--bbcode { max-width: 425px; display: inline-block; }

${rawBbcode}
${rawSpoiler}
${rawImagemap}
`,
      'utf8',
    )

    mkdirSync(dirname(outFile), { recursive: true })
    execFileSync('npx', ['--yes', 'less', `--include-path=${cssDir}`, entryLess, outFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return outFile
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const flag = (n, fb) => {
    const i = args.indexOf(`--${n}`)
    return i === -1 ? fb : args[i + 1]
  }
  const out = compileOsuWebCss({
    harnessDir: flag('osu-harness'),
    outFile: flag('out'),
    force: args.includes('--force'),
  })
  console.log(out)
}
