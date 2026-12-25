/** Public API for VNext documents, rendering and editing. */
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
export { scanVNextTokens, VNEXT_TOKEN_KINDS, type VNextTokenBuffer, type VNextScanOptions } from './VNext/VNextLexer'
export const BBCODE_RAW_TAGS: readonly string[] = Object.freeze(['code'])
export type { Token, TokenKind, Trivia, TriviaKind } from './Types/tokens'

export type { VNextVisualNode } from './VNext/VNextVisualNode'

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
export {
  composeDividerBody,
  graphemes as dividerGraphemes,
  isDividerText,
  MAX_DIVIDER_BODY,
  mirrorText as mirrorDividerText,
  parseDividerBody,
  textWithoutDividers,
  type Divider,
  type DividerGap,
} from './Semantic/dividers'
export { lineOf, linesOf, resolveLineId, isLineId, hasLines, bearsLines, breaksLine, LINE_ID_PREFIX, type TextLine } from './Semantic/lines'
export type { Diagnostic, DiagnosticSeverity, DiagnosticTag, DiagnosticFix, FixOperation, CodeActionKind } from './Types/diagnostics'

// ── Tag Registry ──
export { TagRegistry, type TagDefinition, type TagHandler } from './Model/TagRegistry'
// El texto plano de un subárbol. Se exporta porque fuera de Quasar nadie puede
// reimplementarlo bien: `[code]` es literal y los saltos de línea son hojas
// `spacing` sin texto propio, así que un recorrido ingenuo los pierde.
export { extractTextContent } from './Model/TagRegistry'
export type { TextChange } from './Edits/TextChange'

export { MILIASTRY_ONLY_TAGS, LYNE_ONLY_TAGS, type ExportTarget } from './BBCode/exportTargets'
export { CODE_LEAF_PREFIX, editableCodeEdges, SWALLOWED_NEWLINE_ATTR, TERMINAL_LINE_ATTR, TEXT_LEAF_ATTR, TITLE_LEAF_PREFIX } from './Visitors/domMarkers'
export { blockBoundaryKind, closesBlockBoundary } from './BBCode/BlockBoundaries'
export { findPreviewTextLeaf, findPreviewTextLeafIn } from './Visitors/PreviewTextLeaves'
export { morphHTML, morphElement, morphWindowSpan } from './Visitors/DOMMorpher'
export { HeightSumTree, type HeightLookupHit, type ViewportSlice } from './Visitors/HeightSumTree'

// ── Commands ──
export { insertLineBreak, joinBackward, joinForward, deleteSelection, deleteRange } from './Commands/StructuralEdits'
export { insertContent, insertTypedText, replaceWithLineBreak, isBlockContent, type ParseSource } from './Commands/InsertContent'
export { toggleInlineFormat, inlineFormatsAt, inlineFormatHostAt, wrapInTag, applyColor, type ToggleFormat, type FormatEdit, type SourceSelection } from './Commands/InlineFormat'
export { alignmentAt, alignmentOf, toggleAlignment, type Alignment } from './Commands/Alignment'

export { registerLinterFixes } from './Fixes/linterFixes'

export { computeTextDelta, type SurgicalEdit as QuasarSurgicalEdit } from './Utils/textDiff'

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
export {
  classifyOverlap, editsConflict, compareEditPriority, resolveEditConflicts,
  type PlannedEdit, type RejectedEdit, type ResolvedEditPlan, type EditRejectionReason, type OverlapRelation,
} from './Edits/EditPlan'
export { applyEditsToSource } from './Edits/applyEdits'
export { rebaseEdits, rebaseEditsThrough, rebaseOffset, changedRegion, type ChangedRegion } from './Edits/rebaseEdits'
export { fixToSurgicalEdits } from './Edits/fixEdits'

// ── BBCode Bridge ──
export { MAX_NESTING_DEPTH } from './BBCode/tagKinds'
export {
  tagToNodeKind,
  nodeKindToTag,
  isBlockKind,
  BBCODE_TAG_NAMES,
  getBBCodeTagNames,
  type BBCodeDialect,
} from './BBCode/tagKinds'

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
export { usesBBCodeStructure } from './MilHibri/sourceMode'

// ── Markdown Bridge ──
export { scanMarkdown, type MarkdownToken } from './Markdown/MarkdownLexer'

// ── HTML Bridge ──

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

export type { RemapAction } from './Restyle/applyRemapActions'
export { locateGradientStops } from './Utils/gradientAttribute'
export { applyRemapActions } from './Restyle/applyRemapActions'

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
export { exportVNextPortableMarkdown, type PortableMarkdownResult } from './Visitors/PortableMarkdownExporter'

// ── Quasar vNext ──
export type {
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
export { VNextSyntaxBackend } from './VNext/VNextSyntaxBackend'
export { VNextDocumentStore } from './VNext/VNextDocumentStore'
export {
  VNextDifferentialChunkStore,
  serializeVNextRevision,
  deserializeVNextRevision,
  fastUtf16Hash,
  PersistenceCorruptionError,
  type DifferentialSaveMetrics,
} from './VNext/VNextPersistence'
export {
  lz4CompressBlock,
  lz4DecompressBlock,
  lz4MaxCompressedSize,
  compressUtf8String,
  decompressUtf8String,
} from './VNext/fastLz4'
export { VNextIndexedDBChunkStore } from './VNext/VNextIndexedDBStore'
export {
  patchVNextBlocksInto,
  tryPatchVNextFastProse,
  clearVNextPatchState,
  type VNextPatchStats,
} from './VNext/VNextBlockPatcher'
export {
  clearSharedMonacoViews,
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
  extractOutlineView,
  detectSectionsView,
  extractColorSpansView,
  extractDocumentStatsView,
  extractLinksView,
  extractImagemapsView,
  extractFoldingRangesView,
  extractCodeLensTargetsView,
  extractTokenCensusView,
  planRenameTokenView,
  extractGradientTagsView,
  type OutlineEntry,
  type DetectedSection,
  type ColorSpan,
  type LinkEntry,
  type ImagemapEntry,
  type FoldingSpan,
  type CodeLensTarget,
  type TokenCensusEntry,
  type GradientTagEntry,
  type DocumentStatsView,
  type FusedQueryViewsResult,
} from './VNext/VNextQueryViews'
export {
  VNEXT_FLAG_NON_CANONICAL_EXPORT,
  VNEXT_FLAG_HAS_DOLLAR,
  VNEXT_FLAG_HAS_NEWLINE,
  VNEXT_FLAG_HAS_MULTILINE_BLOCK,
  VNEXT_FLAG_HAS_SAME_NAME_NEST,
  VNEXT_FLAG_HAS_CROSSING,
  VNEXT_FLAG_HAS_FRAGMENT_URL,
  VNEXT_FLAG_HAS_SYMBOL,
  VNEXT_FLAG_HAS_COLOR,
  VNEXT_FLAG_HAS_COLOR_RUN,
  VNEXT_FLAG_HAS_LANDMARK,
  VNEXT_FLAG_HAS_ALIGN,
  VNEXT_FLAG_HAS_BOLD,
  VNEXT_FLAG_HAS_ITALIC,
  VNEXT_FLAG_HAS_UNDERLINE,
  VNEXT_FLAG_HAS_STRIKE,
  VNEXT_FLAG_HAS_URL,
  VNEXT_FLAG_HAS_NOTICE,
  VNEXT_FLAG_HAS_INLINE_CODE,
  VNEXT_FLAG_HAS_CENTER,
  VNEXT_FLAG_HAS_LEFT,
  VNEXT_FLAG_HAS_RIGHT,
  VNEXT_FLAG_HAS_HEADING,
  VNEXT_FLAG_HAS_SPOILER,
  VNEXT_FLAG_HAS_LIST,
  VNEXT_FLAG_HAS_CODE,
  VNEXT_FLAG_HAS_FONT_SIZE,
  VNEXT_EXT_HAS_IMAGEMAP,
  VNEXT_EXT_HAS_IMAGE,
  VNEXT_EXT_HAS_VIDEO,
  VNEXT_EXT_HAS_AUDIO,
  VNEXT_EXT_HAS_GRADIENT,
  VNEXT_EXT_HAS_EFFECT,
  VNEXT_EXT_HAS_OSU_CARD,
  VNEXT_EXT_HAS_UNBALANCED,
  VNEXT_EXT_HAS_LITERAL_BRACKET,
  VNEXT_EXT_HAS_SYNTHETIC,
  VNEXT_EXT_HAS_QUOTE,
  VNEXT_EXT_HAS_BOX,
  VNEXT_EXT_HAS_EMAIL,
  VNEXT_EXT_HAS_FONT,
  VNEXT_EXT_HAS_CUSTOM,
  VNEXT_EXT_HAS_DEPRECATED,
  VNEXT_EXT_HAS_EMPTY_TAG,
  VNEXT_EXT_HAS_COMPOSITION,
  VNEXT_EXT_HAS_BOX_MISSING_EQ,
  VNEXT_EXT_HAS_RICH_TITLE,
  VNEXT_EXT_HAS_OSU_UNWRAP,
  VNEXT_EXT_HAS_TABLE,
} from './VNext/VNextParser'
export {
  clearChunkHtmlCache,
  collectVNextTopLevelUnits,
  evictChunkHtmlCacheFor,
  getChunkHtmlCacheStats,
  planVNextProgressiveSlices,
  renderVNextDocumentHtml,
  renderVNextSourceHtml,
  isOsuImagemapBody,
  parseImagemapFields,
  type VNextRenderOptions,
  type VNextTopLevelUnit,
} from './VNext/VNextRenderer'
export type { VNextHibernateResult } from './VNext/VNextDocumentStore'
export { NEWLINE_RULES, WIDTHLESS_CLOSE, WIDTHLESS_OPEN } from './Semantic/osu/newlineRules'
export { OSU_LINK_RE, mayLinkifyOsuText } from './Visitors/OsuLinkProjection'
export { osuPurifiedHref } from './Osu/osuUrl'
export { buildVNextRemapPlan } from './VNext/VNextRestyleAnalyzer'
export {
  findAncestorsAtOffset,
  visitAncestorsAtOffset,
  walkPreorder,
  walkRangePreorder,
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
export { importMarkdownToVNext, importHtmlToVNext, importMilHibriToVNext } from './VNext/VNextImporters'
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
  findVNextMatches,
  planVNextReplace,
  planVNextReplaceAll,
  type VNextSearchOptions,
  type VNextSearchMatch,
  type VNextReplaceAllPlan,
} from './VNext/VNextSearch'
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
