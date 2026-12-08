/**
 * MiliastryPlatform / DocumentEngine — Public API
 *
 * Language Platform agnóstica. El BBCode es solo una representación.
 * Todo pasa por el Document Model.
 *
 * @see MILIASTRY_DOCUMENT_ENGINE_ARCHITECTURE.md
 */

// ═══════════════════════════════════════════════════
// 🟢 PUBLIC API
// ═══════════════════════════════════════════════════

export { DocumentModel } from './Model/DocumentModel'
export type {
  DocumentNode,
  NodeId,
  NodeKind,
  NodeAttributes,
  NodeMetadata,
  DocumentChangeEvent,
  SourceRange
} from './Types/core'

// ── Lexer ──
export { scanBBCode, createBBCodeScanner, type BBCodeTokenCursor, BBCODE_RAW_TAGS, type BBCodeToken, type BBCodeOpenToken, type BBCodeCloseToken, type BBCodeTextToken, type BBCodeNewlineToken } from './Lexer/BBCodeLexer'
export type { Token, TokenKind, Trivia, TriviaKind } from './Types/tokens'

// ── Green/Red Tree ──
export {
  GreenNode,
  greenNode,
  greenLeaf,
  GREEN_FLAG_HAS_CROSSING,
  GREEN_FLAG_NON_CANONICAL_EXPORT,
  GREEN_FLAG_HAS_DOLLAR,
  GREEN_FLAG_HAS_SAME_NAME_NEST,
  GREEN_FLAG_HAS_NEWLINE,
  GREEN_FLAG_HAS_MULTILINE_BLOCK,
  GREEN_FLAG_HAS_SYMBOL,
  GREEN_FLAG_HAS_FRAGMENT_URL,
  GREEN_FLAG_HAS_COLOR,
  GREEN_FLAG_HAS_COLOR_RUN,
  GREEN_FLAG_HAS_LANDMARK,
  GREEN_FLAG_LINT_UNCLEAN,
  GREEN_FLAG_HAS_URL,
} from './Syntax/GreenNode'
export { RedNode, NO_DIAGNOSTICS, NO_METADATA, isRedTreeMutated } from './Syntax/RedNode'
export {
  FlatSyntaxArena,
  FlatNodeKind,
  FLAT_KIND_NAME,
  FLAT_BYTES_PER_NODE,
  FLAT_FLAG_LEAF,
  FLAT_FLAG_RAW,
  FLAT_FLAG_AUTO_CLOSED,
  FLAT_FLAG_HAS_ATTR,
  FLAT_FLAG_BLOCK,
  FLAT_FLAG_UNCLOSED,
  parseFlatBBCode,
  renderFlatHTML,
  renderFlatBBCode,
  type FlatParseOptions,
} from './Syntax/FlatArena'
export { diffRedSumTrees, type RedSumDiff } from './Syntax/ChildSumTree'

// ── Source text and locations ──
//
// Offsets are the tree's currency; line/column is the reader's. `SourceText`
// owns the translation (including CRLF, which is where hand-rolled copies
// drift), and `formatDiagnostic` renders a diagnostic the way a compiler does.
export { EditedText, type SourceReader } from './Source/EditedText'
export {
  SourceText,
  formatDiagnostic,
  formatDiagnostics,
  type LineAndCharacter,
  type SourceLine,
  type FormatDiagnosticOptions,
} from './Source/SourceText'
export { checkRedTree, assertRedTree } from './Syntax/redTreeInvariants'
export type { RedTreeViolation, RedTreeViolationKind, CheckRedTreeOptions } from './Syntax/redTreeInvariants'
export { RedNodeStore } from './Syntax/RedNodeStore'
export { TreeBuilder, type BuildResult } from './Syntax/TreeBuilder'
export { NodeMatcher, type MatchResult } from './Syntax/NodeMatcher'

// ── Semantic ──
export { lineOf, linesOf, resolveLineId, isLineId, hasLines, bearsLines, breaksLine, LINE_ID_PREFIX, type TextLine } from './Semantic/lines'
export { SemanticAnalyzer, type AnalyzeResult, type SemanticAnalyzerOptions, type CrossedTags, type UnknownTag } from './Semantic/SemanticAnalyzer'
export type { ResidentValidator, ResidentValidationContext, ResidentValidationNode } from './Semantic/ResidentValidation'
/**
 * Whether an analysis walked the document or only the edit — see
 * {@link AnalyzeResult.scope}.
 *
 * `'full'` every node was validated afresh; `'window'` only the nodes an edit
 * could have changed were, and every other node kept the verdict it already
 * had. The DIAGNOSTICS ARE THE SAME EITHER WAY: this says how they were
 * arrived at, not what they are.
 *
 * Worth reading if you are timing the engine, deciding whether a slow frame
 * was the analysis, or writing a test that must not silently lose the
 * incremental path. NOT worth branching your rendering on — a consumer that
 * treats `'window'` results as partial and merges them into what it already
 * had will double-report, because `AnalyzeResult.diagnostics` is always the
 * whole document's.
 *
 * `AnalyzeResult.window` carries the span that was re-validated on a
 * `'window'` pass, and is `null` on a full one.
 */
export type { AnalyzeScope } from './Semantic/SemanticAnalyzer'
/**
 * `AnalyzeResult` plus the id→node index — see
 * {@link SemanticAnalyzer.analyze}. `allNodes` is a getter that builds the
 * index on first read, so a caller that never asks never pays for the walk.
 */
export type { IndexedAnalyzeResult } from './Semantic/SemanticAnalyzer'
export type { Diagnostic, DiagnosticSeverity, DiagnosticTag, DiagnosticFix, FixOperation, CodeActionKind } from './Types/diagnostics'

// ── Tag Registry ──
export { TagRegistry, type TagDefinition, type TagHandler } from './Model/TagRegistry'
// El texto plano de un subárbol. Se exporta porque fuera de Quasar nadie puede
// reimplementarlo bien: `[code]` es literal y los saltos de línea son hojas
// `spacing` sin texto propio, así que un recorrido ingenuo los pierde.
export { extractTextContent } from './Model/TagRegistry'
export { NodeFactory } from './Model/NodeFactory'

// ── Incremental ──
export { IncrementalParser, type EditOperation } from './Incremental/IncrementalParser'
export { ChangeTracker, type TextChange } from './Incremental/ChangeTracker'
/**
 * A half-open span of the source, `[start, end)`, in the coordinates of the
 * text whose result carries it.
 *
 * The same shape everywhere it appears — {@link ReparseResult.window},
 * `AnalyzeResult.window`, `DocumentModel.lastReparseWindow` — because it
 * always means the same thing: the part of the CURRENT text that the engine
 * actually looked at.
 */
export type { SourceSpan } from './Incremental/IncrementalParser'
/**
 * What a reparse did, including {@link ReparseResult.window} — the span of the
 * new text that went through the parser, or `null` after a full rebuild,
 * where the answer is "all of it".
 *
 * Everything outside that span came across from the previous tree by
 * reference, so a consumer holding per-node state (a rendered block, a
 * measured height, a decoration) can keep it for every node the span does not
 * touch. `DocumentModel.lastReparseWindow` is the same value for the model's
 * last edit, which is usually the easier place to read it.
 */
export type { ReparseResult } from './Incremental/IncrementalParser'
/**
 * Why a reparse rebuilt the whole document instead of splicing a window.
 *
 * Useful when a document is unexpectedly slow to edit: a reason that repeats
 * on every keystroke is a document shape the window guards will not accept —
 * an unclosed `[` before the caret (`open-bracket-before`), a stray closing
 * tag inside the window (`region-not-isolated`), an edit that changes what the
 * parser leaves pending for the text after it (`pending-auto-close`).
 */
export type { FallbackReason } from './Incremental/IncrementalParser'

// ── Diff ──

// ── Visitors ──
export { Visitor, type VisitorContext } from './Visitors/Visitor'
export { BBCodeExporter, MILIASTRY_ONLY_TAGS, LYNE_ONLY_TAGS, type ExportTarget, type BBCodeExporterOptions, type BBCodeExportOptions } from './Visitors/BBCodeExporter'
export { HTMLRenderer, type HTMLRendererOptions } from './Visitors/HTMLRenderer'
export { CODE_LEAF_PREFIX, editableCodeEdges, SWALLOWED_NEWLINE_ATTR, TERMINAL_LINE_ATTR, TEXT_LEAF_ATTR, TITLE_LEAF_PREFIX } from './Visitors/domMarkers'
export { getBlockSplice, getBlockWindow, getBlockWindowRoot, getMountedBlockReplay, hasOnlyLiteralEditsSince, rebaseBlockWindow, rebaseResidentBlockWindow, registerBlockWindow } from './Incremental/BlockSplice'
export { residentTextMarkerAt } from './Syntax/ResidentPreview'
export {
  bbCodeLineStartHint, bbCodeNativeSaveWork, bbCodePayloadsNear, canProjectLiteralResidentSyntax, compileBBCodePages, compileLiteralBBCodePages,
  nativeDirectoryFromLeaves, nativeMetadataPages, NATIVE_DIRECTORY_STRIDE, type NativeBBCodePageMetadata, type NativeFrameSlices,
  BBCODE_PAGE_FORMAT, MIN_PAGED_SOURCE, offsetInBBCodePages, projectLiteralResidentSyntax, type BBCodePages,
} from './BBCode/BBCodePages'
export {
  captureResidentMove, restoreResidentMove, residentBlocks, residentNodeChain, residentNodesOfKind, residentOccurrenceAt, residentOccurrenceId,
  residentKindCounts, residentRangeCopies, residentSyntaxBytes, residentSyntaxFor, type ResidentMove, type ResidentSpan, type ResidentSyntax,
} from './Syntax/ResidentSyntax'
export { blockBoundaryKind, closesBlockBoundary, compiledBlockBoundaries, type BlockBoundarySummary } from './BBCode/BlockBoundaries'
export { hasLiteralAlignmentLines, hasWindowedLiteralLines, hasWindowedBoxLines, isParsedRoot } from './Syntax/PlainBlocks'
export { findPreviewTextLeaf, findPreviewTextLeafIn } from './Visitors/PreviewTextLeaves'
export { morphHTML, morphElement, morphWindowSpan } from './Visitors/DOMMorpher'
export {
  computeWindow,
  morphRedRange,
  clearWindowedMorphCache,
  type WindowRange,
  type MorphRedRangeOptions,
  type MorphRedRangeResult,
} from './Visitors/windowedMorph'
export { patchBlocksInto, clearPatchCache, type PatchBlocksOptions, type PatchBlocksStats } from './Visitors/BlockPatcher'
export { RunSumTree, type RunEntry, type RunEntryKind, type RunLookupHit } from './Visitors/RunSumTree'
export {
  HeightSumTree,
  ViewportVirtualizer,
  sliceRootForViewport,
  type HeightLookupHit,
  type ViewportSlice,
  type ViewportSpec,
  type ViewportSyncResult,
  type ViewportVirtualizerOptions,
} from './Visitors/ViewportVirtualizer'

// ── Transactions ──
export { Transaction } from './Transactions/Transaction'
export type { Operation } from './Types/operations'
export { UndoManager, type UndoEntry } from './Transactions/UndoManager'

// ── Commands ──
export { insertLineBreak, joinBackward, joinForward, deleteSelection, deleteRange } from './Commands/StructuralEdits'
export { insertContent, insertTypedText, replaceWithLineBreak, isBlockContent, type ParseSource } from './Commands/InsertContent'
export { toggleInlineFormat, inlineFormatsAt, inlineFormatHostAt, wrapInTag, applyColor, type ToggleFormat, type FormatEdit, type SourceSelection } from './Commands/InlineFormat'
export { alignmentAt, alignmentOf, toggleAlignment, type Alignment } from './Commands/Alignment'

// ── Language service (Roslyn-shaped answers over one model) ──
//
// Diagnostics, outline, quick info, navigation, rename, completion, semantic
// tokens and folding, cached per document version. A Workspace adds the
// multi-document set and project/solution Fix-All.

// ── Queries ──
//
// `query()` compiles the selector string; `QueryEngine` executes it. Both are
// needed to use the feature, and the builder used to be missing from the
// barrel, leaving `DocumentModel.query` reachable only through a deep import.
export { QueryEngine } from './Queries/QueryEngine'
export { query } from './Types/queries'
export type { Query, QueryMatch, QueryResult, QuerySelector, QueryStep, QueryCombinator } from './Types/queries'

// ── Formatter ──

// ── Linter ──
export { Linter, registerLinterFixes, type LintRule, type LintResult } from './Linter/Linter'

// ── Symbols ──

// ── Render Pipeline ──
export { RenderTree, type RenderNode, type RenderVariant } from './RenderPipeline/RenderTree'

// ── Plugin API ──

// ── Repair ──

// ── Reconciler ──
export { reconcileVisualDOMToBBCode, computeTextDelta, type SurgicalEdit as QuasarSurgicalEdit, type ReconcileResult, type ReconcileRoute, type ReconcileFullReason, type ReconcileCounts, type ReconcileOptions } from './Reconciler/SurgicalReconciler'
export { sourceOffsetOfDomPoint, exactSourceOffset, domPointOfSourceOffset, revealLine, textOffsetOfSource, sourceOffsetOfText, REVEALED_LINE_ATTR } from './Reconciler/CanvasPositions'
export { CanvasHistory, type HistoryStep } from './Reconciler/CanvasHistory'

// ── Lightbulb Engine (fixes, refactorings, fix-all, host) ──
//
// The public surface for the lightbulb migration: parents used to reach
// these through `@miliastry/quasar/src/Fixes/...` deep imports against
// source, which put engine internals on the wrong side of the package
// boundary. They belong here instead, same as everything else the barrel
// already re-exports.
export {
  registerCodeFix,
  getCodeFix,
  getCodeFixMeta,
  unregisterCodeFix,
  isAutomaticFix,
  type CodeFixContext,
  type CodeFixProvider,
  type CodeFixMeta,
} from './Fixes/CodeFixRegistry'
export {
  planFixAll,
  planFixAllGroups,
  fixAll,
  fixAllDocuments,
  UnimplementedError,
  MAX_FIX_ALL_PASSES,
  type FixAllScope,
  type BatchResult,
  type FixAllOptions,
  type FixAllTarget,
  type FixAllPlan,
} from './Fixes/BatchFixer'
export {
  LightbulbHost,
  queryLightbulb,
  type LightbulbQuery,
  type LightbulbAction,
} from './Fixes/LightbulbHost'
export {
  registerRefactoring,
  unregisterRefactoring,
  getRefactoring,
  matchRefactorings,
  previewRefactoring,
  type RefactoringProvider,
} from './Fixes/RefactoringRegistry'
export { combineBoldsProvider } from './Fixes/refactorings/combineBolds'
export { registerValidatorFixes, ensureValidatorFixes } from './Fixes/validatorFixes'
export { AcceptedEdits, mergeInsertionRuns, type FixCandidate } from './Fixes/fixSet'
export { fixForDiagnostic } from './Fixes/fixForDiagnostic'

// ── BBCode Optimizer (edit plan, conflict contract, rules) ──
export * from './Edits'

// ── BBCode Bridge ──
export { BBCodeDocumentModel, captureBBCodePagesForSave, renderForumBBCode } from './BBCode/BBCodeDocumentModel'
export type { BBCodeDocumentModelOptions } from './BBCode/BBCodeDocumentModel'
export type { ResidentDocumentRevision } from './Model/DocumentModel'
export {
  BBCodeBatchRenderer,
  renderBBCode,
  renderBBCodeMany,
  renderBBCodeStream,
  type BBCodeRenderOptions,
  type BBCodeRenderResult,
} from './BBCode/BBCodeBatch'
export { MAX_NESTING_DEPTH } from './BBCode/Parser'
export {
  bbBlocksToRedTree,
  bbBlocksToGreenTree,
  bbBlockToGreenNode,
  greenToRedNode,
  greenToRedNodeReusing,
  tagToNodeKind,
  nodeKindToTag,
  isBlockKind,
  BBCODE_TAG_NAMES,
  getBBCodeTagNames,
  type BBCodeDialect,
} from './BBCode/BBCodeToGreenNode'
export type { BBBlock } from './BBCode/BBCodeToGreenNode'

// ── Events ──
export { DocumentEventBus, type DocumentEvent, type DocumentEventHandler } from './Events/EventBus'

// ── Collab (position transforms — see QuasarCollab.MD) ──
export { transformOffset, transformRange, type TransformBias } from './Collab/positions'

// ── Visuals ──
export { bindBoxDrawer, toggleBoxWithDrawer, toggleSpoilerboxWithDrawer, BOX_TOGGLE_EVENT } from './Visuals/BoxDrawer'
export type { BoxDrawerOptions, BoxToggleDetail } from './Visuals/BoxDrawer'

// ── Raster tags (osu!-native cards exported as images) ──
export * from './Composition'
export { splitMods, starColor, flagUrl, formatLength, groupNumber, cardImageUrl } from './Visitors/osuCards'

// ── DOM Utilities ──
export { domToSVG, domToSVGResult, collectFontUses } from './Utils/dom-to-svg'
export type { DomToSVGOptions, DomToSVGResult, SVGLayerInfo, FontUse } from './Utils/dom-to-svg'
export { embedFontFaces, readFontFaceSources, selectFontFaces } from './Utils/embedFontFaces'
export type { FontFaceSource } from './Utils/embedFontFaces'

// ── MilHibri Unified Hybrid Language ──
export { MilHibriDocumentModel, usesBBCodeStructure, type MilHibriDocumentModelOptions } from './MilHibri/MilHibriDocumentModel'

// ── Markdown Bridge ──
export { scanMarkdown, type MarkdownToken } from './Markdown/MarkdownLexer'
export { markdownAstToGreenTree, markdownAstToRedTree } from './Markdown/MarkdownToGreenNode'

// ── HTML Bridge ──
export { HTMLDocumentModel } from './HTML/HTMLDocumentModel'
export { htmlStringToGreenTree } from './HTML/HTMLToGreenNode'

// ── Colour Maths ──
// Perceptual colour utilities. Previously reachable only through the `./src/*`
// subpath, which resolves against source rather than `dist` and so breaks for
// any consumer of the built package.
export {
  compileEase,
  ease,
  solveCubicBezierY,
  hslToHex,
  hexToRgb,
  hexToHsl,
  hexToOklab,
  mixHex,
  mixHexOklab,
  mixMultiple,
  mixMultipleStops,
  perceptualDistance,
} from './Utils/ColorMath'
export type { Easing, ColorStop } from './Utils/ColorMath'
export { isHexColor } from './Utils/ColorMath'

// ── Effect math: the kernel shared by the tag handlers, the HTML
// renderer and @miliastry/quasar-studio. ──
export {
  hashSeed, randAt, valueNoise, fbm,
  validateExpression, compileExpression, EXPRESSION_VARS,
  waveform, WAVE_KINDS, DEFAULT_WAVE_OPTIONS, clamp01,
  blendHex, BLEND_MODES, rgbToHex, adjustHsl, posterizeHex, clampRange,
  buildSampleTable, buildRangeScope, documentScope, axisValue, expressionVars, AXES,
  effectiveAxis, mergeStyledSegments, normalizeHex,
  parseColorStops, stringifyColorStops, parseEffectParams, stringifyEffectParams,
  EFFECT_PARAM_KEYS, EFFECT_UNITS,
  evaluateEffect, GRADIENT_DEFAULTS, RAINBOW_DEFAULTS, GROW_DEFAULTS, NEUTRAL_SIZE,
  PAINT_DEFAULTS, SPATIAL_DEFAULTS,
  // ── Placeable geometry, masks and paint grids ──
  SPATIAL_AXES, DEFAULT_CELL_ASPECT, DEFAULT_SPATIAL, spatialPoint,
  MASK_SHAPES, DEFAULT_MASK, maskValue, maskDistance,
  spatialFromParams, maskFromParams, gridFromParams,
  PAINT_MAX_COLORS, parsePaintGrid, samplePaintGrid,
  stringifyPaintCells, stringifyPaintPalette,
} from './Utils/EffectMath'
export type {
  WaveKind, WaveOptions, BlendMode, ExpressionVars, CompiledExpression,
  CharSample, SampleTable, RangeScope, SampleContext, Axis,
  EffectParams, EffectUnit, EffectKind, EffectSpan, StyledSegment,
  SpatialOptions, SpatialPoint, MaskShape, MaskOptions, PaintGrid,
} from './Utils/EffectMath'

// ── Tag Vocabulary ──
export {
  attributeVocabularyFor, allAttributeVocabularies,
  EFFECT_TYPES, ANIM_TYPES, CONTAINER_TYPES,
  SEPARATOR_VARIANTS, TABLE_FLAGS, IMG_MODIFIERS,
} from './Utils/TagVocabulary'
export type { AttributeVocabulary, VocabularySyntax } from './Utils/TagVocabulary'
export { maxFontSizeFor, clampFontSizeValue } from './Utils/FontSizeLimits'

// ── Analysis Framework ──
export {
  Pipeline,
  PipelineBuilder,
  PipelineStage,
  ContributionKind,
  PipelineMode,
  CharacterCountAnalyzer,
  MergeableColorAnalyzer,
  GradientAnalyzer,
  findCollapsibleGradients,
  formatGradientTag,
  RainbowAnalyzer,
  WaveAnalyzer,
  SymbolAnalyzer,
  ColorUsageAnalyzer,
  GradientTagAnalyzer,
  locateGradientStops,
  RestyleAnalyzer,
  DefaultDecision,
  PaletteRemapDecision,
  CollapseGradientTransform,
  RainbowCollapseTransform,
  WaveCollapseTransform,
  MergeColorsTransform,
} from './Analysis/index'
export type {
  CollapsibleGradient,
  Pass,
  AnalyzerPass,
  DecisionPass,
  TransformPass,
  TransformationPlan,
  TransformAction,
  Contribution,
  SemanticContribution,
  DiagnosticContribution,
  OptimizationContribution,
  MetricsContribution,
  AnalysisReport,
  PipelineContext,
  PipelineResult,
  GradientModel,
  GradientDiagnostics,
  GradientStop,
  RainbowModel,
  RainbowDiagnostics,
  WaveModel,
  WaveDiagnostics,
  SymbolGlyph,
  SymbolRunModel,
  ColorUsageModel,
  GradientTagModel,
  GradientTagStop,
  Palette,
  PaletteRemapOptions,
  RemapAction,
} from './Analysis/index'

// ── Restyle planner: analysis cached across palette changes ──
//
// Restyling has two lifetimes — understanding the document (source only) and
// deciding what changes (source + palette). The planner keeps the first and
// reuses it while a theme picker changes the second.
export {
  PaletteRemapPlanner,
  applyRemapActions,
  type PaletteRemapPlannerOptions,
  type PaletteRemapPlannerStats,
} from './Restyle/PaletteRemapPlanner'

// NOTE: `ExportTarget` from Analysis is intentionally omitted to avoid
// naming collision with the existing `ExportTarget` from Visitors/BBCodeExporter.
// Consumers who need the Analysis export target can import directly:
// `import { ExportTarget } from '@miliastry/quasar/src/Analysis/Contracts/PipelineContext'`
// The `src/` segment is not optional: `./src/*` is the subpath the exports map
// actually publishes, and the deep specifier without it resolves to nothing.

// Semántica de atributos de etiqueta, compartida con quien pinte BBCode
// fuera del HTMLRenderer (los presets del lienzo, por ejemplo).
export {
  nodeAttrValue,
  parseImgAttr,
  sanitizeColor,
  sanitizeFontSize,
  sanitizeFontFamily,
  maxFontSizeScale,
} from './Syntax/nodeAttr'
export type { ImgAttr } from './Syntax/nodeAttr'

// ── Design Tokens ──
export {
  toTokenResolver,
  resolveTokenValue,
} from './Tokens/index'
export type {
  DocumentTokens,
  TokenResolverFn,
  TokenSource,
} from './Tokens/index'

// ── Audio Runtime ──
export { setupLyneAudioRuntime, bindLyneAudio } from './Visuals/LyneAudio'


// ── Anchors (docs/11-Anchors-Plan.md) ──
export {
  AnchorSet, mapOffset, mapAnchor, diffText,
  type Anchor, type AddAnchorOptions, type Stickiness, type TextEdit,
} from './Anchors/AnchorSet'
export { anchorForNode, resolveNode, openerRange } from './Anchors/bind'
export { convertMarkdownToOsu, type MarkdownToOsuResult } from './Markdown/MarkdownToOsu'
export { type MarkdownLoss } from './Markdown/MarkdownLoss'
export { exportPortableMarkdown, type PortableMarkdownResult } from './Visitors/PortableMarkdownExporter'

// ── Quasar vNext (Phase 6A alternative backend contract — opt-in, default remains 'aporhelion') ──
export {
  resolveConfiguredEngineBackend,
  registerPendingEditFlusher,
  flushPendingEditsBeforeTransition,
  isBackendTransitionInProgress,
  subscribeBackendTransition,
  executeSafeBackendTransition,
  type SafeBackendTransitionOptions,
  type SafeBackendTransitionResult,
} from './VNext/backendContract'
export type {
  EngineBackendKind,
  DocumentSyntaxBackend,
  BackendSnapshotHandle,
  BackendNodeView,
  BackendRevisionDelta,
  BackendDiagnostic,
  BackendEventMap,
  BackendEventName,
  BackendEventListener,
  BackendTransactionOutcome,
} from './VNext/backendContract'
export type { OccurrenceId, RevisionId, DialectConfig, Utf16Edit, Utf16Span, Utf16Offset } from './VNext/contracts'
export { OsuPreviewTree, type OsuPreviewTreeOptions, type OsuPreviewUpdateStats } from './Osu/OsuPreviewTree'
export { VNextSyntaxBackend } from './VNext/VNextSyntaxBackend'
export { VNextDocumentStore } from './VNext/VNextDocumentStore'
export {
  VNextDifferentialChunkStore,
  PersistenceCorruptionError,
  type DifferentialSaveMetrics,
} from './VNext/VNextPersistence'
export { VNextIndexedDBChunkStore } from './VNext/VNextIndexedDBStore'
export {
  patchVNextBlocksInto,
  tryPatchVNextFastProse,
  clearVNextPatchState,
  type VNextPatchStats,
} from './VNext/VNextBlockPatcher'
export {
  provideNeutralDocumentColors,
  provideNeutralDocumentSymbols,
  provideNeutralCodeActions,
  provideNeutralHover,
  type NeutralColorSwatch,
  type NeutralDocumentSymbol,
  type NeutralCodeAction,
  type NeutralHoverInfo,
} from './VNext/VNextMonacoProviders'
export {
  VNextEditingSession,
  type EditingMode,
  type NeutralBlockInfo,
  type NeutralNodeMatch,
  type CaretContext,
  type PaletteEntry,
  type EditingSessionEvent,
} from './VNext/VNextEditingSession'
export {
  VNextQueryViewsCache,
  type OutlineEntry,
  type DetectedSection,
  type ColorSpan,
  type DocumentStatsView,
  type FusedQueryViewsResult,
} from './VNext/VNextQueryViews'
export type { CompatRedNodeView } from './VNext/CompatRedView'
export {
  VNextLegacyAccessError,
  setVNextLegacyGuardMode,
  getVNextLegacyGuardMode,
  isVNextLegacyGuardActive,
  resetVNextLegacyAccessLog,
  getVNextLegacyAccessLog,
  withLegacyGuardSuppressed,
  recordLegacyAccess,
  type LegacyGuardMode,
  type LegacyAccessRecord,
} from './VNext/VNextLegacyGuard'
export {
  renderVNextDocumentHtml,
  isOsuImagemapBody,
  parseImagemapFields,
  type VNextRenderOptions,
} from './VNext/VNextRenderer'
export { NEWLINE_RULES, WIDTHLESS_CLOSE, WIDTHLESS_OPEN } from './Semantic/osu/newlineRules'
export { OSU_LINK_RE, mayLinkifyOsuText } from './Visitors/OsuLinkProjection'
export { osuPurifiedHref } from './Osu/osuUrl'
export { buildVNextRemapPlan } from './VNext/VNextRestyleAnalyzer'
export {
  walkPreorder,
  findAtOffset as findVNextAtOffset,
  findByOccurrenceId as findVNextByOccurrenceId,
  extractSourceAttrText as extractVNextSourceAttrText,
} from './VNext/SyntaxCursor'
export {
  createDocumentRevision,
  applyEditToRevision,
  applyBatchEditsToRevision,
  moveTopLevelItem,
  type VNextDocumentRevision,
} from './VNext/DocumentRevision'
export {
  VNextDiagnosticsOverlay,
  type VNextDiagnostic,
  type VNextDiagnosticSeverity,
  type DiagnosticsOverlayOptions,
  type DiagnosticsRunResult,
} from './VNext/VNextDiagnostics'
export { exportVNextBBCode, type VNextExportOptions } from './VNext/VNextExporter'
export { importMarkdownToVNext, importHtmlToVNext } from './VNext/VNextImporters'
export type {
  VNextChildBranch,
  VNextContainerNode,
  VNextSyntaxChunk,
  VNextSyntaxSnapshot,
} from './VNext/SyntaxSnapshot'
export {
  VNEXT_ENGINE_VERSION,
  classifyDocSizeBucket,
  classifyLegacyApiCode,
  detectBrowserFamily,
  validateVNextTelemetryEvent,
  setVNextTelemetrySink,
  resetVNextTelemetryCounters,
  getVNextTelemetryCounters,
  emitVNextTelemetry,
  VNextTelemetryAggregator,
  type VNextTelemetryBatchSummary,
  type VNextTelemetryBackend,
  type VNextDocSizeBucket,
  type VNextBrowserFamily,
  type VNextEditSurface,
  type VNextRepairType,
  type VNextBootSource,
  type VNextPersistenceOp,
  type VNextPersistenceOutcome,
  type VNextLockMode,
  type VNextLegacyApiCode,
  type VNextFallbackErrorCode,
  type VNextSessionDurationBucket,
  type VNextTelemetryEvent,
  type VNextTelemetrySink,
  type VNextTelemetryCounters,
} from './VNext/VNextTelemetry'
export {
  classifyUtf16Overlap,
  utf16EditsConflict,
  compareVNextEditPriority,
  resolveVNextEditPlan,
  applyUtf16EditsToString,
  normalizeUtf16Edits,
  composeUtf16EditPasses,
  changedUtf16Region,
  rebaseUtf16Offset,
  mapOffsetThroughEdits,
  rebaseUtf16Edits,
  createEditPlan,
  applyEditPlanToRevision,
  applyEditPlanToStore,
  VNextHistoryController,
  type VNextSelection,
  type VNextPlannedEdit,
  type VNextEditPlan,
  type VNextEditRejectionReason,
  type VNextRejectedEdit,
  type VNextResolvedEditPlan,
  type Utf16OverlapRelation,
  type Utf16ChangedRegion,
  type VNextHistoryOptions,
} from './VNext/VNextEditPlan'
export {
  getVNextRootView,
  findVNextNodeView,
  findVNextAncestorChain,
  insertTextPlan,
  replaceRangePlan,
  wrapSelectionPlan,
  queryInlineFormatsAtRange,
  toggleInlineFormatPlan,
  setInlineAttrFormatPlan,
  alignmentAtRange,
  toggleAlignmentPlan,
  insertContentPlan,
  deleteNodePlan,
  unwrapNodePlan,
  duplicateNodePlan,
  setNodeAttributePlan,
  splitNodeAtOffsetPlan,
  mergeAdjacentNodesPlan,
  moveTopLevelBlockRevision,
  VNextCommandRegistry,
  createDefaultVNextCommandRegistry,
  VNEXT_NBSP,
  inRawVNext,
  collapsesVNext,
  collapsesBeforeVNext,
  isBlockContentVNext,
  insertLineBreakVNext,
  joinBackwardVNext,
  joinForwardVNext,
  deleteSelectionVNext,
  deleteRangeVNext,
  insertContentVNext,
  replaceWithLineBreakVNext,
  insertTypedTextVNext,
  type VNextNodeView,
  type VNextAttrFormatTag,
  type InsertContentOptions,
  type VNextCommandDefinition,
} from './VNext/VNextCommands'
export {
  mergeAdjacentVNextRule,
  dropRedundantNestingVNextRule,
  unwrapInvisibleColorVNextRule,
  dropEmptyTagsVNextRule,
  shortenHexVNextRule,
  reorderWrappersVNextRule,
  flattenOsuNestingVNextRule,
  defaultVNextOptimizationRules,
  allVNextOptimizationRules,
  optimizeRevision,
  optimizeRevisionFully,
  repairRevisionNesting,
  formatRevision,
  formatRevisionPlan,
  type VNextOptimizationRule,
  type VNextRuleStat,
  type VNextOptimizationResult,
  type VNextFixpointOptimizationResult,
  type VNextOptimizeOptions,
  type VNextOrphanCloser,
  type VNextUnclosedOpener,
  type VNextNestingRepairResult,
  type VNextFormatOptions,
} from './VNext/VNextTransforms'
export {
  VNextCodeFixRegistry,
  createDefaultVNextCodeFixRegistry,
  VNextRefactoringRegistry,
  createDefaultVNextRefactoringRegistry,
  applyAllVNextFixes,
  VNextLightbulbHost,
  type VNextCodeFixProvider,
  type VNextRefactoringContext,
  type VNextRefactoringProvider,
  type VNextBatchFixOptions,
  type VNextBatchFixResult,
  type VNextLightbulbQuery,
  type VNextLightbulbAction,
} from './VNext/VNextFixes'
export {
  transformUtf16Offset,
  transformUtf16Span,
  transformOffsetThroughDelta,
  transformSpanThroughDelta,
  VNextPresenceTracker,
  type VNextTransformBias,
  type VNextPeerPresence,
} from './VNext/VNextCollab'
export {
  mapVNextOffset,
  diffUtf16Text,
  mapVNextAnchor,
  VNextAnchorSet,
  vNextOpenerSpan,
  anchorForVNextNode,
  resolveVNextNode,
  VNEXT_SELECTOR_CONTEXT,
  VNEXT_MIN_CONTEXT_SCORE,
  VNEXT_DISTANCE_SCALE,
  VNEXT_DISTANCE_WEIGHT,
  toVNextSelector,
  fromVNextSelector,
  restoreVNextAnchors,
  type VNextStickiness,
  type VNextAnchor,
  type VNextAddAnchorOptions,
  type VNextAnchorSelector,
  type VNextReanchored,
} from './VNext/VNextAnchors'
export {
  VNextTreeDiffer,
  diffVNextRevisions,
  type VNextDiffKind,
  type VNextDiffOperation,
  type VNextDiffStats,
  type VNextDiffResult,
} from './VNext/VNextDiff'
export {
  VNEXT_REVEALED_LINE_ATTR,
  readElementOccurrenceId,
  sourceOffsetOfDomPointVNext,
  exactSourceOffsetVNext,
  domPointOfSourceOffsetVNext,
  revealVNextLine,
  textOffsetOfVNextSource,
  sourceOffsetOfVNextText,
  type VNextDomPoint,
} from './VNext/VNextCanvasPositions'
export {
  computeUtf16Delta,
  serializeDomToBBCode,
  reconcileVNextDomToEditPlan,
  type VNextReconcileRoute,
  type VNextReconcileFullReason,
  type VNextReconcileCounts,
  type VNextReconcileResult,
  type VNextReconcileOptions,
} from './VNext/VNextSurgicalReconciler'
export {
  OwnedVNextCanvasHost,
  VNextCanvasDocument,
  type VNextCanvasHost,
  type VNextCanvasDocumentOptions,
  type VNextShowOptions,
} from './VNext/VNextCanvasDocument'
export {
  renderVNextSvg,
  exportVNextMarkdown,
  VNEXT_RASTERIZABLE_TAGS,
  isVNextSvgComposition,
  isVNextRasterizable,
  collectVNextRasterNodes,
  hashVNextRasterNode,
  vNextRasterImageBBCode,
  vNextRasterReplacementFor,
  spliceVNextRasterImagesPlan,
  spliceVNextRasterImages,
  describeVNextRasterNode,
  bindVNextVisuals,
  type VNextSvgRenderOptions,
  type VNextRasterizableTag,
  type VNextVisualsOptions,
  type VNextVisualsBinding,
} from './VNext/VNextOutputs'
export {
  compileVNextCompositionText,
  compileVNextCompositionsPlan,
  compileVNextCompositions,
  type VNextCompositionIssue,
  type VNextTextCompilation,
} from './VNext/VNextComposition'
