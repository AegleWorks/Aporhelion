<div align="center">
  <img src="./assets/quasar-icon.svg" alt="Aporhelion" width="128" height="128">
  <h1>Aporhelion</h1>
  <p><strong>An incremental BBCode document engine for TypeScript.</strong></p>
</div>

---

Aporhelion, formerly Quasar, is the TypeScript document engine behind **Miliastry**. It provides incremental BBCode parsing, diagnostics and quick fixes, visual editing, an osu! preview, and publishing to several formats. The package is available to consumers as `@miliastry/quasar`.

BBCode source is authoritative. Syntax, diagnostics and previews are derived from a revision of that source. Editor commands return source edits as `TextChange` values.

- **Zero runtime dependencies.** Runs in the browser, Node.js, Bun, Deno and Tauri.
- **Error recovery.** The parser handles unfinished, crossed and malformed tags in editor input and reports diagnostics where appropriate.
- **Three BBCode dialects.** `osu` (osu! profile and forum), `miliastry` (the default superset) and `lyne`.

## Quick start

```ts
import { BBCodeDocumentModel, BBCodeExporter } from '@miliastry/quasar'

const doc = new BBCodeDocumentModel({
  source: '[b]Hello[/b] [color=#ff0000]world',
  dialect: 'osu',
})

const html = doc.toHTML()
const diagnostics = doc.diagnostics?.items

// Apply the editor's source offsets directly.
doc.applyChange({ start: 3, end: 8, text: 'Hi' })

const exporter = new BBCodeExporter(doc.tagRegistry, 'osu')
const bbcode = exporter.export(doc.redRoot!, { source: doc.source })
// [b]Hi[/b] [color=#ff0000]world[/color]
```

Read-only views (forum posts, comments) can skip the editor machinery entirely:

```ts
const html = BBCodeDocumentModel.renderForum(source, { dialect: 'lyne' })
```

`renderForum` turns off analysis, undo and node ids, so it is the cheapest way to get one page's HTML. For a feed, `renderBBCodeMany` or `renderBBCodeStream` reuse one parser and renderer across pages; the stream yields one page at a time instead of retaining every result. `BBCodeBatchRenderer.renderDetailed` returns the same HTML with the parse and render times separated, for previews that show where the time went.

## Architecture

- **Paged syntax.** The parser can emit a compact index of syntax rows. Incremental edits share untouched pages and preserve occurrence IDs where the parser can establish continuity. Green/Red views serve callers that need a tree API. [Syntax index](./src/Syntax/ResidentSyntax.ts)
- **Local persistence.** Miliastry stores the compiled index in a local cache keyed by revision and can reuse intact pages when saving. Project files keep the authored source so the index can be rebuilt. [Compiled pages](./src/BBCode/BBCodePages.ts)
- **Rendering and export.** Compatible previews and exports can read syntax rows directly. The full osu! preview uses the Green/Red renderer by default, and plugins can continue to work with `RedNode`. [HTML renderer](./src/Visitors/HTMLRenderer.ts) · [BBCode exporter](./src/Visitors/BBCodeExporter.ts)

## What Aporhelion gives you

| Area | What you get | Entry points |
|---|---|---|
| **Syntax** | Paged syntax rows, immutable Green nodes, and Red views with parents and absolute ranges. | `ResidentSyntax`, `residentOccurrenceAt`, `GreenNode`, `RedNode` |
| **Incremental parsing** | Repairs the affected window and reuses regions when the parse converges with the previous revision. | `DocumentModel.applyChange`, `IncrementalParser` |
| **Diagnostics** | Unclosed, orphan and crossed tags, unknown tags (with replacements suggested per dialect), empty or redundant markup, unsafe URLs, and osu! pitfalls: markup the preview shows as fine but osu! publishes differently. | `SemanticAnalyzer`, `Linter` |
| **Lightbulb** | Quick fixes and refactorings at the caret, Fix All across one document or many. Each action exposes its edits and a lazy preview. | `queryLightbulb`, `fixAll`, `registerCodeFix`, `registerRefactoring` |
| **Optimizer** | Rules that shrink BBCode without changing the result: merge adjacent tags, drop empty or redundant ones, shorten hex colors. Conflicting edits are resolved by one shared plan. | `optimizeBBCode`, `optimizeTree`, `resolveEditConflicts` |
| **WYSIWYG canvas** | A `contenteditable` painted by the renderer. Bold, color, Enter, Backspace and paste become minimal source edits that keep the author's casing and spacing. | `CanvasDocument`, `toggleInlineFormat`, `insertContent` |
| **osu! fidelity** | Reproduces osu!'s own tag pairing and newline rules, with an incremental preview tree that patches the DOM block by block. | `OsuPreviewTree`, `patchBlocksInto`, `pairing: 'osu'` |
| **Rendering and export** | HTML (with osu! and Lyne themes), in-place DOM morphing, SVG, BBCode per target dialect, Markdown, JSON and Tiptap. | `HTMLRenderer`, `morphHTML`, `BBCodeExporter`, `domToSVG` |
| **Import** | Markdown, HTML and MilHibri (a hybrid of BBCode and Markdown) are translated into the same tree. Inside MilHibri, a BBCode document keeps the BBCode engine for its blocks — so it inherits the measured osu! rules — and Markdown inline syntax (`**`, links, images, inline code) is translated only inside its text leaves. Markdown blocks (headings, fences, `:::`, quotes, callouts, arrows and lists) are rewritten into the equivalent BBCode tags before pairing, so they nest inside the existing block stack instead of switching parsers; a bare dash list in a pasted osu! page stays literal until another Markdown block declares the intent. Only a document without osu! BBCode, or one using Miliastry-only tags, goes to the Markdown importer. | `MarkdownDocumentModel`, `HTMLDocumentModel`, `MilHibriDocumentModel` |
| **Text effects** | Gradients, rainbows, waves and grow effects baked into BBCode, plus the math behind them: OKLab mixing, easing, noise, masks, paint grids and user expressions. | `evaluateEffect`, `parseEffectParams`, `mixHexOklab` |
| **Analysis pipeline** | Pass-based analysis that finds collapsible gradients, mergeable colors and decorative symbol runs, and remaps a document to a palette. | `PipelineBuilder`, `GradientAnalyzer`, `PaletteRemapDecision` |
| **Anchors** | Ranges that follow the text through edits and survive a reload, for comments, open boxes or ignored warnings. | `AnchorSet`, `toSelector`, `restoreAnchors` |
| **Collaboration** | Offset and range transforms for a text CRDT (Yjs or similar). Every edit carries an `origin`, so you can tell your own echo apart. | `transformOffset`, `transformRange` |
| **Language service** | Diagnostics, outline, quick info, definition, references, rename, completion, semantic tokens, folding and code actions over one document, cached per version. A `Workspace` adds project/solution Fix-All across models. | `LanguageService`, `Workspace` |
| **Editor services** | CSS-like structural queries, a symbol table (headings + `[url=#fragment]`, plus plugin `id`/`goto`), tree diffing, transactions with undo, five built-in commands that plan their edit as text changes, a formatter and nesting repair. | `QueryEngine`, `SymbolTable`, `TreeDiffer`, `Transaction`, `createCommandRegistry`, `repairNesting` |
| **Extensibility** | One plugin can contribute tags, commands, validators, lint rules, code fixes, refactorings, render hooks and CSS. Design tokens resolve at export time. | `PluginRegistry`, `TagRegistry`, `toTokenResolver` |

Everything listed is exported from the package root. Nothing requires a deep import.

## Guarantees

Every promise has an enforcer: the type system, a constructor, the tree validator or a property test. The full table is in [9. Guarantees](./docs/09-Guarantees.md). The ones you rely on most:

- **Round-trip.** For BBCode, every text leaf holds exactly the source characters its range covers.
- **Incremental equals full.** An incremental re-parse produces the same tree a full parse of the same text would, checked over 144 000 fuzzed edits with 0 divergences.
- **Publishing never depends on presentation.** The exporter and the optimizer cannot import a renderer. A test walks the import graph to enforce it.

The Markdown, HTML and MilHibri models are importers: they keep every tree invariant, but they do not reproduce their own source text.

## Performance

Measured on a 547 KB document and on the 65-document Miliastry corpus. The method is in [12. Incremental performance](./docs/12-Incremental-Performance.md).

| Measure | Result |
|---|---|
| Real typing on the corpus handled incrementally | 96.4% |
| Typing in prose, 547 KB, per keystroke | 0.30 ms |
| Random keystrokes, 547 KB, p50 / p90 / p99 | 0.89 / 2.02 / 28.6 ms |
| Full rebuild, 547 KB | about 55 ms |
| First full semantic analysis, 547 KB | 62 ms (was 85 ms) |
| Repeated `analyze()` with no edit, 547 KB | 0 ms (was 65 ms) |
| Restyle plan, 547 KB | 67 ms (was 131 ms) |
| Change restyle theme on the same page | 11 ms (was 131 ms) |
| Apply 16 848 restyle actions, 547 KB | 2.6 ms (was 4–7 s) |
| Semantic tokens after one edit, 547 KB | 10.6 ms (was 30 ms) |
| Outline after one edit, 547 KB | 0.9 ms (was 12 ms) |
| Structural query over every node, 547 KB | 3.1 ms (was 5.1 ms) |

Prefer `applyChange` when your editor gives you the change. `applyTextUpdate` has to diff the whole text first. For restyling, `PaletteRemapPlanner` keeps the parse and analysis across theme changes; `applyRemapActions` rewrites the page in one linear pass.

## Installation

Inside the Miliastry monorepo, Aporhelion is the `@miliastry/quasar` workspace package.

To install a release from GitHub Packages, configure the package scope in your project's `.npmrc`.

```
@miliastry:registry=https://npm.pkg.github.com/
```

Then:

```bash
npm install @miliastry/quasar
```

Themes ship as separate stylesheets:

```ts
import '@miliastry/quasar/Visuals/osu.css'
import '@miliastry/quasar/Visuals/lyne.css'
```

For a step-by-step integration into an existing site, see [INTEGRATION-LYNE.md](./INTEGRATION-LYNE.md).

## Development

| Command | What it does |
|---|---|
| `npm test` | Runs the Vitest suite. |
| `npm run test:validate` | Runs the suite with the tree validator after every rebuild and re-parse. |
| `npm run typecheck` | Type-checks without emitting. |
| `npm run verify` | Typecheck, then tests. Run it before publishing. |
| `npm run build` | Builds ESM, CJS, type declarations and the theme stylesheets into `dist/`. |
| `npm run bench -- [--base <ref>]` | Benchmarks the corpus, the 547 KB fixture, restyle and language-service workloads and adversarial inputs at growing sizes, each workload in its own process, alternating with `<ref>` when given. `--budget <file>` and `--baseline <file> --check` gate a run. |
| `node scripts/differential/run.mjs <ref> --corpus <dir>` | Checks that every output (renders, exports, effects, the HTML importer) is byte-identical to `<ref>`'s. |

## Documentation

| Start here if you want to… | Read |
|---|---|
| Understand the original Green/Red architecture | [Architecture reference](./QuasarArch.MD) |
| Know what the engine promises | [9. Guarantees](./docs/09-Guarantees.md) |
| Build an editor on the canvas | [13. WYSIWYG canvas](./docs/13-WYSIWYG.md) |
| Find out where a keystroke's time goes | [12. Incremental performance](./docs/12-Incremental-Performance.md) |
| Read the latest audit, findings and contracts | [14. Engineering audit](./docs/14-Engineering-Audit-2026-10-21.md) |
| Use the language service or speed up restyling | [15. Language service and restyle performance](./docs/15-Language-Service-and-Restyle-Performance.md) |
| Attach data to parts of a document | [11. Anchors](./docs/11-Anchors-Plan.md) |
| See how osu! semantics are modeled | [10. Semantic model](./docs/10-Semantic-Model-Plan.md) |
| Add real-time collaboration | [QuasarCollab.MD](./QuasarCollab.MD) |
| See what is planned | [QuasarRoadmap.MD](./QuasarRoadmap.MD) |

The [docs index](./docs/_Sidebar.md) lists every page.

## License

[**Miliastry Source License (MSL-1.1)**](LICENSE). Copyright (c) 2026 hxovc / Miliastry Team.

Aporhelion is source-available. The license describes permitted uses and redistribution terms.
