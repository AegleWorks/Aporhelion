# Quasar vNext

`@miliastry/quasar` is the TypeScript document engine behind Miliastry. It parses, edits, renders, and exports the osu!, Miliastry, and Lyne dialects of BBCode. Each syntax revision references the document's source text. Editor operations use UTF-16 offsets, the same coordinates as JavaScript string slices.

## Edit a document

```ts
import { VNextSyntaxBackend, exportVNextBBCode } from '@miliastry/quasar'

const document = VNextSyntaxBackend.open('[b]Hello[/b]', {
  dialect: 'osu',
  pairing: 'osu',
  strictMode: false,
  tagRegistryVersion: 1,
})

try {
  const edit = document.applyEdit({ start: 3, end: 8, insertedText: 'Hi' })
  if (!edit.ok) throw edit.error

  const html = document.renderHtml({ theme: 'osu' })
  const diagnostics = document.diagnostics()
  const { syntax, source } = document.store.current
  const bbcode = exportVNextBBCode(syntax, source, { target: 'osu' })
} finally {
  document.dispose()
}
```

Use `applyEdits` to apply multiple edits in the original revision's coordinates as one transaction. Use `saveArchive` and `VNextSyntaxBackend.reopenArchive` to cache a revision alongside the project's source.

## Render a BBCode string

```ts
import { renderVNextSourceHtml } from '@miliastry/quasar'
import '@miliastry/quasar/Visuals/osu.css'

const html = renderVNextSourceHtml('[b]Hello[/b]', {
  dialect: 'osu',
  pairing: 'osu',
})
```

For the Lyne theme, use `dialect: 'lyne'` and import `@miliastry/quasar/Visuals/lyne.css`.

## Work with a revision

| Task | API |
|---|---|
| Parse BBCode once | `createDocumentRevision` |
| Import Markdown, HTML, or MilHibri | `importMarkdownToVNext`, `importHtmlToVNext`, `importMilHibriToVNext` |
| Read syntax and locate text | `walkPreorder`, `findVNextAtOffset` |
| Inspect blocks, outline, and colors | `VNextSyntaxBackend`, `VNextQueryViewsCache` |
| Render HTML and export markup | `renderVNextDocumentHtml`, `exportVNextBBCode`, `exportVNextPortableMarkdown` |
| Minify, format, and repair nesting | `optimizeRevisionFully`, `formatRevision`, `repairRevisionNesting` |
| Plan palette changes | `buildVNextRemapPlan` |

## Installation and development

Inside Miliastry this package is a workspace. For releases from GitHub Packages, configure the `@miliastry` scope in your project's `.npmrc`.

```ini
@miliastry:registry=https://npm.pkg.github.com/
```

```sh
npm install @miliastry/quasar
```

`npm run verify` runs type checking and tests. `npm run build` emits ESM, CommonJS, TypeScript declarations, and the theme stylesheets.

## License

[Miliastry Source License (MSL-1.1)](LICENSE). Copyright (c) 2026 hxovc / Miliastry Team.
