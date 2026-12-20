# Quasar vNext osu! Parity & Visual Harness

Three-layer parity verification suite for **Quasar vNext** (`VNextParser` + `VNextRenderer` + `VNextExporter` + `VNextDiagnosticsOverlay`) against real `osu-web` (`BBCodeForDB` -> `BBCodeFromDB` -> `HTMLPurifier`) via `osu-harness`:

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

3. **Layer 3 — Real-Browser Chrome Visual & Layout Diff (`visualDiff.mjs`, Playwright + Headless Chrome + `sharp`)**:
   - Renders preview HTML vs osu-web golden HTML (or `--roundtrip` live exported output) inside real headless Chrome with `osu.css`, deterministic SHA-256 SVG media stubs (zero external network), expanded spoilerboxes, and highlighted imagemap link overlays.
   - Measures BOTH computed browser layout (`height`, horizontal overflow, broken images, `<img>`/`<audio>`/`<iframe>`/`.imagemap__link` bounding rects across 100% of the page) AND exact RGBA pixel diff (clipped safely to `--max-height 12000`, with bounded PNG heatmaps via `--artifacts <dir> --max-artifacts 50`).
   - Corpus-hardened for 8,761+ pages: streaming JSONL `--out` with automatic resume, lazy per-page rendering, tab recycling (`--recycle-every 100`), per-page timeout (`--timeout-ms 15000`), `--only-dom-matches <layer1-scan.jsonl>` to spend Chrome cycles only on pages where Layer 1 matched, and `--layout-only` for high-speed computed-geometry sweeps.

## Usage

```sh
# 1. Corpus-wide semantic DOM + diagnostics scan (8,761 pages)
node packages/quasar/scripts/scan/run.mjs \
  --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
  --goldens "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/out/goldens4/osu" \
  --out /tmp/vnext-scan.jsonl
node packages/quasar/scripts/scan/report.mjs /tmp/vnext-scan.jsonl

# 2. Full Miliastry -> export(osu) -> osu-web PHP roundtrip over curated goldens
node packages/quasar/scripts/scan/exportRoundtrip.mjs

# 3. Real-browser Chrome pixel & computed-layout diff over curated goldens
node packages/quasar/scripts/scan/visualDiff.mjs --artifacts /tmp/visual-diffs

# 4. Corpus-scale Chrome visual sweep over all DOM-matching pages (resumable!)
node packages/quasar/scripts/scan/visualDiff.mjs \
  --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
  --goldens "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/out/goldens4/osu" \
  --only-dom-matches /tmp/vnext-scan.jsonl \
  --out /tmp/vnext-visual.jsonl \
  --artifacts /tmp/vnext-visual-diffs --max-artifacts 50 \
  --jobs 8

# 5. Ultra-fast computed-layout sweep across all 8,761 pages (no PNG encode)
node packages/quasar/scripts/scan/visualDiff.mjs \
  --src "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/pages/osu" \
  --goldens "$HOME/Main Bridge/miliastry-ecosystem/BBCode-corpus/out/goldens4/osu" \
  --layout-only --out /tmp/vnext-layout.jsonl --jobs 8

# 6. Combined Miliastry export roundtrip + real Chrome visual diff on any page/folder
node packages/quasar/scripts/scan/visualDiff.mjs --roundtrip --src path/to/page.bbcode --artifacts /tmp/visual-roundtrip
```
