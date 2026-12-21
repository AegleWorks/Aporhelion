# Quasar vNext osu! Parity, Visual & RSI Harness

Four-layer parity and Recursive Self-Improvement (RSI) verification suite for **Quasar vNext** (`VNextParser` + `VNextRenderer` + `VNextExporter` + `VNextDiagnosticsOverlay`) against real `osu-web` (`BBCodeForDB` -> `BBCodeFromDB` -> `HTMLPurifier`) via `osu-harness`:

## Layers

1. **Layer 1 — Semantic DOM + Diagnostics Oracle (`run.mjs` + `report.mjs`, jsdom, ~120 pages/s)**:
   - Myers O(ND) line-diff into minimal change windows (`parityJudge.ts` + `visibleLines.ts`).
   - Order-preserving severity classification: `content` (missing/extra/mixed/reordered), `media` (`<img>`, `[imagemap]` `<a|span class="imagemap__link">`, `<audio>`, `<iframe>`), `structure` (containers & line-break shifts), `style` (inline formatting, color, compounded relative `font-size`, `href`, `spoiler`, `code`), and `spacing` (blank lines only).
   - Preserves exact `<pre>` whitespace and line breaks.
   - Per-window `knownCause` attribution (`profile-name-resolution`, `parseColour-swallow`) so a known cause in one window never masks an unrelated bug elsewhere on the page.
   - Cross-checks `VNextDiagnosticsOverlay` (`osu` and `miliastry` dialects) against observable breakages in the osu-web golden (leaked known tags, HTMLPurifier `<span>`-before-block wipes, zero self-suggestions, zero known tags misreported as `unknown-tag`).

2. **Layer 2 — Full Export Roundtrip (`exportRoundtrip.mjs`, real Docker `osu-web` PHP)**:
   - Exports Miliastry BBCode to osu! BBCode (`exportMiliastryToOsu`), runs the exported output through `osu-harness/regenerate-goldens.sh` (guarded by `68/68` conformance), and verifies:
     - Zero leaked Miliastry-only tags (`[gradient]`, `[rainbow]`, `[composition]`, `[pane]`, cards, etc.).
     - Render parity between Miliastry preview (`osu` theme) and real `osu-web(export(miliastry))`.
     - Error Checker oracle consistency on the exported BBCode.

3. **Layer 3 — Real-Browser Chrome Visual & Layout Diff (`visualDiff.mjs` + `compileOsuCss.mjs`, Playwright + Headless Chrome + `sharp`)**:
   - Renders preview HTML vs osu-web golden HTML (or `--roundtrip` live exported output) inside real headless Chrome with deterministic SHA-256 SVG media stubs (zero external network), expanded spoilerboxes, and highlighted imagemap link overlays.
   - Supports `--real-osu-css`: compiles `osu-web`'s real `.less` stylesheets (`bbcode.less`, `bbcode-spoilerbox.less`, `imagemap.less`) ephemerally into `/tmp/quasar-osu-web-oracle.css` (cached by mtime, zero AGPL files stored in the repository) so the golden side uses real osu! CSS while the Quasar preview uses `osu.css`.
   - Measures BOTH computed browser layout (`height`, horizontal overflow, broken images, `<img>`/`<audio>`/`<iframe>`/`.imagemap__link` bounding rects across 100% of the page) AND exact RGBA pixel diff (clipped safely to `--max-height 12000`, with bounded PNG heatmaps via `--artifacts <dir> --max-artifacts 50`).
   - Corpus-hardened for 8,761+ pages: streaming JSONL `--out` with automatic resume, lazy per-page rendering, tab recycling (`--recycle-every 100`), per-page timeout (`--timeout-ms 15000`), `--only-dom-matches <layer1-scan.jsonl>` to spend Chrome cycles only on pages where Layer 1 matched, and `--layout-only` for high-speed computed-geometry sweeps.

4. **Layer 4 — IDE / Folio / Canvas Selection & Differential Edit Fuzzer (`scripts/research/run-modes-lab.mjs`)**:
   - Exercises real corpus pages across IDE (`previewProjection`), Folio (`VNextCanvasPositions` DOM ↔ source caret roundtrips), and Canvas (`VNextCanvasModel` invariants).
   - With `--fuzz-edits`: applies an interactive edit sequence (`type-text` -> `insert-newline` -> `wrap-bold` -> `delete-range` -> `undo all` -> `redo all`), verifying incremental `renderHtml()` equivalence against a fresh from-scratch parse/render plus post-edit caret roundtrips.

## RSI Loop Tools

- **Auto-Minimizer (`minimize.mjs` + `src/Tests/support/ddmin.ts`)**:
  - Uses a persistent single `php:8.4-cli` Docker worker against `osu-harness/shim/bootstrap.php` and 3-stage Zeller delta debugging (lines -> BBCode tags/segments -> characters) to shrink any large failing corpus page to a 1-minimal counterexample and optionally promote it to `docs/ai/osu-cases/<name>.bbcode` (`--promote`).
- **Unified RSI Scorecard Gate (`scripts/research/rsi-gate.mjs`)**:
  - Runs Layers 1, 3 (`--real-osu-css`), and 4 (`--fuzz-edits`) (plus optional Layer 2 via `--with-export-roundtrip`), emits a unified JSON/Markdown scorecard, and exits non-zero if any metric regresses against `--baseline <file>`.

## Usage

```sh
# 1. Unified RSI Scorecard Gate (curated goldens, save + verify baseline)
node scripts/research/rsi-gate.mjs --save-baseline /tmp/rsi-baseline.json
node scripts/research/rsi-gate.mjs --baseline /tmp/rsi-baseline.json

# 2. Auto-minimize top failing pages from a Layer 1 scan (requires Docker)
node packages/quasar/scripts/scan/minimize.mjs \
  --from-scan /tmp/vnext-scan.jsonl \
  --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
  --top 5

# 3. Corpus-wide semantic DOM + diagnostics scan (8,761 pages)
node packages/quasar/scripts/scan/run.mjs \
  --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
  --goldens "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/out/goldens4/osu" \
  --out /tmp/vnext-scan.jsonl
node packages/quasar/scripts/scan/report.mjs /tmp/vnext-scan.jsonl

# 4. Full Miliastry -> export(osu) -> osu-web PHP roundtrip over curated goldens
node packages/quasar/scripts/scan/exportRoundtrip.mjs

# 5. Real-browser Chrome pixel & computed-layout diff with real osu-web CSS oracle
node packages/quasar/scripts/scan/visualDiff.mjs --real-osu-css --artifacts /tmp/visual-diffs

# 6. Corpus-scale Chrome visual sweep over all DOM-matching pages (resumable!)
node packages/quasar/scripts/scan/visualDiff.mjs \
  --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
  --goldens "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/out/goldens4/osu" \
  --only-dom-matches /tmp/vnext-scan.jsonl \
  --real-osu-css --out /tmp/vnext-visual.jsonl \
  --artifacts /tmp/vnext-visual-diffs --max-artifacts 50 \
  --jobs 8

# 7. IDE / Folio / Canvas selection + differential edit fuzzer
node scripts/research/run-modes-lab.mjs \
  --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
  --out /tmp/modes-fuzz.jsonl --dialect osu --fuzz-edits --limit 500 --jobs 4
```
