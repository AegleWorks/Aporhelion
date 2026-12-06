/**
 * DocumentEngine — BBCodeDocumentModel
 *
 * A DocumentModel subclass that uses the DocumentEngine's built-in
 * BBCode Lexer + Parser to produce GreenNode/RedNode trees.
 *
 * This COMPLETELY replaces the old BBCode parser (MiliastryNovaFeatures/BBCode/Parser).
 * The old parser is DEPRECATED.
 *
 * Architecture:
 *   BBCode text
 *     ↓ BBCodeLexer.createBBCodeScanner()
 *   BBCodeToken, one at a time
 *     ↓ Parser.parseTokensToGreen()
 *   GreenNode
 *     ↓ BBCodeToGreenNode.greenToRedNode()
 *   RedNode
 *     ↓ HTMLRenderer.render()
 *   HTML preview
 *
 * Usage:
 *   const model = new BBCodeDocumentModel({ source: '[b]Hello[/b]' })
 *   const html = new HTMLRenderer().render(model.redRoot!)
 */

import { DocumentModel, type DocumentModelOptions } from '../Model/DocumentModel'
import type { SourceReader } from '../Source/EditedText'
import type { ReparseParseOptions } from '../Incremental/IncrementalParser'
import { GreenNodePool, type InterningMode } from '../Syntax/GreenNodePool'
import { GreenNode, greenLeaf } from '../Syntax/GreenNode'
import { RedNode } from '../Syntax/RedNode'
import { compileNativeResidentSyntax, MAX_RESIDENT_NODES, rememberResidentSyntax, type ResidentSyntax } from '../Syntax/ResidentSyntax'
import { bindResidentPreview, ResidentPreviewIds } from '../Syntax/ResidentPreview'
import { isParsedRoot, markParsedRoot } from '../Syntax/PlainBlocks'
import { greenToRedNode, greenToRedNodeReusing, tagToNodeKind, type BBCodeDialect } from './BBCodeToGreenNode'
import { rememberNeutralTag } from './FrameCheckpoints'
import { parseTokensToGreen, parseTokensWithOutput, type ParseOptions, type RootParseCheckpoint } from './Parser'
import { NativeBBCodeSyntax } from './NativeBBCodeSyntax'
import { createBBCodeScanner, isRawBBCodeToken } from '../Lexer/BBCodeLexer'
import { BBCodeExporter } from '../Visitors/BBCodeExporter'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { renderBBCode, renderBBCodeMany, type BBCodeRenderOptions } from './BBCodeBatch'
import {
  compileBBCodePages, compileLiteralBBCodePages, encodeLiveBBCodePages, openBBCodePages, pageCheckpoints, type BBCodePages,
} from './BBCodePages'
import type { TextChange } from '../Incremental/ChangeTracker'
import { rememberBracketParagraph } from '../Incremental/BracketParagraph'
import { rememberQuoteCloseRun } from '../Incremental/restartFrameEdit'
import { SourceText } from '../Source/SourceText'
import { commonPrefixSuffix } from '../Utils/textDiff'
import type { DocumentEvent } from '../Events/EventBus'
import type { AnalyzeResult } from '../Semantic/SemanticAnalyzer'
import {
  addDiagnostic,
  createDiagnostic,
  createDiagnosticCollection,
  type DiagnosticCollection,
} from '../Types/diagnostics'
import type { EngineBackendKind } from '../VNext/backendContract'
import type { CompatRedNodeView } from '../VNext/CompatRedView'
import { recordLegacyAccess } from '../VNext/VNextLegacyGuard'
import { VNextSyntaxBackend } from '../VNext/VNextSyntaxBackend'

interface CachedGreenFragment {
  readonly green: GreenNode
  readonly stackDepthAtEnd: number
  readonly endAutoClosed: readonly string[] | null
}

/**
 * Bounded LRU cache for repeated large BBCode fragment parses (e.g. pasting the
 * same userpage multiple times). `GreenNode` trees are immutable, so reusing a
 * parsed fragment is 100% sound when dialect, strictness, paragraph mode, and
 * custom tag registry version all match.
 */
const PARSE_FRAGMENT_CACHE = new Map<string, CachedGreenFragment>()
const PARSE_FRAGMENT_CACHE_MAX = 16
const PARSE_FRAGMENT_MIN_CHARS = 1024
const PARSE_FRAGMENT_MAX_CHARS = 512_000

export interface BBCodeDocumentModelOptions extends DocumentModelOptions {
  /** Optional sidecar for the exact source this model is opening. */
  compiledPages?: BBCodePages
  /** Use native rows for fresh paged documents and their edited fragments. */
  nativeSyntax?: boolean
  /** Source BBCode text to parse */
  source?: string
  /** Language identifier (default: 'bbcode') */
  language?: string
  /** Enforce strict tag nesting (disables osu! auto-close legacy behavior) */
  strictMode?: boolean
  /** BBCode dialect to parse against ('osu' | 'miliastry' | 'lyne'). Default: 'miliastry'. */
  dialect?: BBCodeDialect
  /** Alias for dialect ('osu' | 'miliastry' | 'lyne') */
  mode?: BBCodeDialect
  /**
   * Tag-pairing rule. `'quasar'` (default) is today's structural rule.
   * `'osu'` reproduces osu!'s own lazy/always-seal/count-limited sealing
   * before the tree is built — see `Osu/osuPairing.ts`. Full-parse only:
   * incremental reparses always fall back to a full rebuild under `'osu'`
   * (see `parseToGreen`).
   */
  pairing?: 'quasar' | 'osu'
  /**
   * Deduplicate structurally identical green nodes across the document.
   *
   * Off by default. It is correct now — see the header of `GreenNodePool.ts`
   * for why it was not — but it is a memory/latency trade, and this engine's
   * declared budget is latency: on the 19.6 KB reference document `'leaves'`
   * costs 16% more parse time to save 42% of the green tree's memory. Turn it
   * on for workloads that hold many documents at once; leave it off to type
   * into one.
   */
  interning?: InterningMode
  /**
   * Authoritative syntax backend for this document instance.
   * - `'aporhelion'` (default): legacy GreenNode/RedNode engine.
   * - `'vnext'`: Quasar vNext Chunked Columnar B-Tree engine (`VNextSyntaxBackend`).
   * Exactly ONE backend is instantiated per document; they are never synchronized.
   */
  engineBackend?: EngineBackendKind
}

// ─── BBCodeDocumentModel ────────────────────────────────────

const residentOwners = new WeakMap<RedNode, BBCodeDocumentModel>()

/** Capture persistence inputs before later editor revisions replace the live root. */
export function captureBBCodePagesForSave(root: RedNode, source: string, dialect: BBCodeDialect): (() => BBCodePages | undefined) | undefined {
  return residentOwners.get(root)?.capturePagesForSave(root, source, dialect)
}

export class BBCodeDocumentModel extends DocumentModel {
  private _strictMode: boolean
  private _dialect: BBCodeDialect
  private _pairing: 'quasar' | 'osu'
  private readonly _engineBackend: EngineBackendKind
  private _vnextBackend: VNextSyntaxBackend | null = null
  private _vnextVersion: number = 0
  private _vnextAutoAnalyze: boolean = true
  private _vnextDiagnostics: DiagnosticCollection | null = null
  private _vnextLastAnalyze: AnalyzeResult | null = null
  private _vnextAnalyzedRevId: number = -1
  private _vnextSourceText: SourceText | null = null
  private _vnextSourceTextRevId: number = -1
  private readonly recordCheckpoints: boolean
  private readonly nativeSyntax: boolean
  /** Per-document interner, or null when interning is off. */
  private _interner: GreenNodePool | null
  /** Memoized parser `extraTags`, rebuilt only when the registry changes. */
  private _extraTags: ReadonlyMap<string, import('../Types/core').NodeKind> | null = null
  private _extraTagsVersion: number = -1
  private readonly _compiledResidents = new WeakMap<GreenNode, ResidentSyntax>()
  private readonly residentPreviewIds = new ResidentPreviewIds()

  constructor(options: BBCodeDocumentModelOptions = {}) {
    // `source` is deliberately empty here: the base constructor would parse it
    // with `parseToGreen`, which runs before this subclass has set
    // `_strictMode`. The initial parse happens below instead.
    //
    // Everything else must be forwarded. It previously was not, so `autoAnalyze`
    // and `maxUndo` were silently dropped and semantic analysis could not be
    // turned off at all.
    const pairing = options.pairing ?? 'quasar'
    super({
      source: '',
      language: options.language ?? 'bbcode',
      maxUndo: options.maxUndo,
      autoAnalyze: options.autoAnalyze,
      // `osuPairing` needs the FULL document (count-limited quote/list,
      // lazy pairing's "is there a closer anywhere later", imagemap
      // protection) — a windowed incremental reparse only ever sees a
      // slice of it. Forcing a full rebuild here is what
      // `ParseOptions.pairing`'s doc promises ("incremental parser does not
      // pass this through"); it never enables incremental for a caller that
      // asked for it explicitly with `'quasar'` pairing.
      incremental: pairing === 'osu' ? false : options.incremental,
      incrementalMinSourceLength: options.nativeSyntax && pairing === 'quasar' && !options.strictMode && !options.interning
        ? 0 : options.incrementalMinSourceLength,
      reuseRed: options.reuseRed,
    })
    this._strictMode = options.strictMode ?? false
    this._dialect = options.dialect ?? options.mode ?? 'miliastry'
    this._pairing = pairing
    const testBackendOverride =
      typeof process !== 'undefined' && process.env?.QUASAR_TEST_BACKEND === 'vnext' ? 'vnext' : undefined
    this._engineBackend = options.engineBackend ?? testBackendOverride ?? 'aporhelion'
    this._vnextAutoAnalyze = options.autoAnalyze ?? true
    this.recordCheckpoints = pairing === 'quasar' && options.incremental !== false
    this.nativeSyntax = options.nativeSyntax === true && this.recordCheckpoints
    // The analyzer is built by `super()`, before this line could have run,
    // so the dialect it suggests unknown-tag replacements from is set here.
    this.semanticAnalyzer.dialect = this._dialect
    this._interner = options.interning ? GreenNodePool.create(options.interning) : null
    if (this._engineBackend === 'vnext') {
      // Single authoritative backend: never construct GreenNode/RedNode trees when vNext owns the document.
      // Any legacy `compiledPages` sidecar is safely ignored; vNext parses authoritatively from UTF-16 `source`.
      this._vnextBackend = this.openVNextBackend(options.source ?? '')
      if (this._vnextAutoAnalyze && options.source) {
        this.analyze()
      }
      return
    }
    recordLegacyAccess('BBCodeDocumentModel(aporhelion)', `dialect=${this._dialect}`)
    if (options.source) {
      const restored = options.compiledPages && this.pageTree(options.compiledPages, options.source)
      if (restored) {
        if (this.recordCheckpoints && options.source.startsWith('[')) {
          rememberBracketParagraph(restored, options.source)
          rememberQuoteCloseRun(restored, options.source)
        }
        this.rebuildFromGreen(options.source, restored)
      } else this.rebuild(options.source)
      if (this.greenRoot) this.incrementalParser.warmBracketParagraph(this.greenRoot, options.source)
    }
  }

  get engineBackend(): EngineBackendKind {
    return this._engineBackend
  }

  /** Authoritative vNext backend handle when `engineBackend === 'vnext'`, else `null`. */
  get vnextBackend(): VNextSyntaxBackend | null {
    return this._vnextBackend
  }

  /**
   * Strictly temporary, read-only (`Object.freeze`) Red-shaped projection when
   * running on `engineBackend: 'vnext'`. Returns `null` on `'aporhelion'`.
   */
  compatRedView(): CompatRedNodeView | null {
    if (this._vnextBackend) {
      recordLegacyAccess('BBCodeDocumentModel.compatRedView')
      return this._vnextBackend.compatRedRoot()
    }
    return null
  }

  get dialect(): BBCodeDialect {
    return this._dialect
  }

  get pairing(): 'quasar' | 'osu' {
    return this._pairing
  }

  get root(): RedNode | null {
    return this.redRoot
  }

  override get source(): string {
    if (this._vnextBackend) {
      const snap = this._vnextBackend.current
      return snap.sliceSource(0, snap.utf16Length)
    }
    return super.source
  }

  override get sourceLength(): number {
    if (this._vnextBackend) return this._vnextBackend.current.utf16Length
    return super.sourceLength
  }

  override get sourceText(): SourceText {
    if (this._vnextBackend) {
      const revId = this._vnextBackend.current.revisionId as number
      if (this._vnextSourceText === null || this._vnextSourceTextRevId !== revId) {
        this._vnextSourceText = new SourceText(this.source)
        this._vnextSourceTextRevId = revId
      }
      return this._vnextSourceText
    }
    return super.sourceText
  }

  override get version(): number {
    if (this._vnextBackend) return this._vnextVersion
    return super.version
  }

  override get diagnostics(): DiagnosticCollection | null {
    if (this._vnextBackend) return this._vnextDiagnostics
    return super.diagnostics
  }

  override get lastAnalyze(): AnalyzeResult | null {
    if (this._vnextBackend) return this._vnextLastAnalyze
    return super.lastAnalyze
  }

  override toString(): string {
    return this.source
  }

  override rebuild(source: string): void {
    if (this._vnextBackend) {
      this._vnextBackend.dispose()
      this._vnextBackend = this.openVNextBackend(source)
      this._vnextVersion++
      this._vnextSourceText = null
      this._vnextSourceTextRevId = -1
      this._vnextDiagnostics = null
      this._vnextLastAnalyze = null
      if (this._vnextAutoAnalyze) {
        this.analyze()
      }
      if (this.events.hasListeners('document_changed') || this.events.recordHistory) {
        this.events.emit({
          type: 'document_changed',
          kind: 'full_rebuild',
          version: this._vnextVersion,
          source,
          nodeMatch: null,
          timestamp: Date.now(),
        } as unknown as DocumentEvent)
      }
      return
    }
    super.rebuild(source)
  }

  override applyChange(change: TextChange, origin: string = 'local', resultingSource?: SourceReader): void {
    if (this._vnextBackend) {
      const outcome = this._vnextBackend.applyEdit({
        start: change.start,
        end: change.end,
        insertedText: change.text,
      })
      if (!outcome.ok) {
        throw outcome.error
      }
      this._vnextVersion++
      this._vnextSourceText = null
      this._vnextSourceTextRevId = -1
      this.afterVNextMutation(change, origin)
      return
    }
    super.applyChange(change, origin, resultingSource)
  }

  override applyTextUpdate(newSource: string, origin: string = 'local'): void {
    if (this._vnextBackend) {
      const currentSource = this.source
      if (currentSource === newSource) return
      const { prefix: start, suffixStartA: oldEnd, suffixStartB: newEnd } = commonPrefixSuffix(currentSource, newSource)
      this.applyChange({ start, end: oldEnd, text: newSource.slice(start, newEnd) }, origin, newSource)
      return
    }
    super.applyTextUpdate(newSource, origin)
  }

  /** Apply a sequence of exact edits as one document revision and one event. */
  applyChanges(changes: readonly TextChange[], baseVersion: number, origin = 'local', expectedSource?: SourceReader): boolean {
    if (this._vnextBackend) {
      if (baseVersion !== this._vnextVersion) return false
      const outcome = this._vnextBackend.applyEdits(
        changes.map((c) => ({ start: c.start, end: c.end, insertedText: c.text })),
      )
      if (!outcome.ok) return false
      this._vnextVersion++
      this._vnextSourceText = null
      this._vnextSourceTextRevId = -1
      const last = changes[changes.length - 1]
      if (last) {
        this.afterVNextMutation(last, origin, changes)
      }
      return true
    }
    return this.applyChangeBatch(changes, baseVersion, origin, expectedSource)
  }

  override undo(): boolean {
    if (this._vnextBackend) {
      const snap = this._vnextBackend.undo()
      if (!snap) return false
      this._vnextVersion++
      this._vnextSourceText = null
      this._vnextSourceTextRevId = -1
      if (this.events.hasListeners('undo_performed') || this.events.recordHistory) {
        this.events.emit({
          type: 'undo_performed',
          version: this._vnextVersion,
          source: this.source,
          timestamp: Date.now(),
        } as unknown as DocumentEvent)
      }
      if (this._vnextAutoAnalyze) {
        this._vnextBackend.scheduleDiagnostics(10)
      }
      return true
    }
    return super.undo()
  }

  override redo(): boolean {
    if (this._vnextBackend) {
      const snap = this._vnextBackend.redo()
      if (!snap) return false
      this._vnextVersion++
      this._vnextSourceText = null
      this._vnextSourceTextRevId = -1
      if (this.events.hasListeners('redo_performed') || this.events.recordHistory) {
        this.events.emit({
          type: 'redo_performed',
          version: this._vnextVersion,
          source: this.source,
          timestamp: Date.now(),
        } as unknown as DocumentEvent)
      }
      if (this._vnextAutoAnalyze) {
        this._vnextBackend.scheduleDiagnostics(10)
      }
      return true
    }
    return super.redo()
  }

  override analyze(): AnalyzeResult {
    if (this._vnextBackend) {
      const revId = this._vnextBackend.current.revisionId as number
      if (this._vnextLastAnalyze && this._vnextAnalyzedRevId === revId) {
        return this._vnextLastAnalyze
      }
      const t0 = performance.now()
      const raw = this._vnextBackend.diagnostics()
      const duration = performance.now() - t0
      const collection = createDiagnosticCollection()
      for (const d of raw) {
        const autoEquiv =
          d.code === 'unclosed-tag' ||
          d.code === 'empty-tag' ||
          d.code === 'deprecated-tag' ||
          d.code === 'box-missing-equals' ||
          d.code === 'missing-url-protocol'
            ? d.code
            : undefined
        addDiagnostic(
          collection,
          createDiagnostic(d.code, d.message, d.severity, {
            range: { start: d.start, end: d.end },
            nodeKind: (d.nodeKind as import('../Types/core').NodeKind | undefined) ?? null,
            data: d.data,
            equivalenceKey: autoEquiv,
            fixes: d.fixes ? [...d.fixes] : undefined,
            related: d.related?.map((r) => ({
              message: r.message,
              range: { start: r.start, end: r.end },
              nodeId: null,
            })),
            source: 'quasar-vnext',
          }),
        )
      }
      const result: AnalyzeResult = {
        diagnostics: collection,
        duration,
        nodesAnalyzed: this._vnextBackend.current.nodeCount,
        scope: 'full',
        window: null,
      }
      this._vnextDiagnostics = collection
      this._vnextLastAnalyze = result
      this._vnextAnalyzedRevId = revId
      return result
    }
    return super.analyze()
  }

  override ensureAnalyzed(): void {
    if (this._vnextBackend) {
      if (this._vnextAutoAnalyze) {
        this.analyze()
      }
      return
    }
    super.ensureAnalyzed()
  }

  override asFixAllTarget() {
    if (this._vnextBackend) {
      const baseTarget = super.asFixAllTarget()
      return {
        ...baseTarget,
        getDiagnostics: () => {
          this.ensureAnalyzed()
          return this.diagnostics?.items ?? []
        },
        findNode: () => null,
      }
    }
    return super.asFixAllTarget()
  }

  exportBBCode(): string {
    if (this._vnextBackend) {
      return this._vnextBackend.exportBBCode().text
    }
    if (!this.redRoot) return ''
    return this.exportSource(this.redRoot)
  }

  dispose(): void {
    if (this._vnextBackend) {
      this._vnextBackend.dispose()
    }
  }

  private openVNextBackend(source: string): VNextSyntaxBackend {
    const backend = VNextSyntaxBackend.open(source, {
      dialect: this._dialect,
      pairing: this._pairing,
      strictMode: this._strictMode,
      tagRegistryVersion: this.tagRegistry.version,
    })
    backend.on('diagnostics_updated', ({ revisionId, diagnostics }) => {
      // Revision-stamped guard: ignore any stale emission that does not match live revision
      if (!this._vnextBackend || this._vnextBackend.current.revisionId !== revisionId) return
      const collection = createDiagnosticCollection()
      for (const d of diagnostics) {
        addDiagnostic(
          collection,
          createDiagnostic(d.code, d.message, d.severity, {
            range: { start: d.start, end: d.end },
            source: 'quasar-vnext',
          }),
        )
      }
      this._vnextDiagnostics = collection
      if (this.events.hasListeners('diagnostics_updated') || this.events.recordHistory) {
        this.events.emit({
          type: 'diagnostics_updated',
          version: this._vnextVersion,
          revisionId,
          diagnostics: collection,
          timestamp: Date.now(),
        } as unknown as DocumentEvent)
      }
    })
    return backend
  }

  private afterVNextMutation(change: TextChange, origin: string, changes?: readonly TextChange[]): void {
    if (!this._vnextBackend) return
    if (this.events.hasListeners('document_changed') || this.events.recordHistory) {
      this.events.emit({
        type: 'document_changed',
        kind: 'text_changed',
        version: this._vnextVersion,
        revisionId: this._vnextBackend.current.revisionId,
        source: this.source,
        nodeMatch: null,
        change,
        ...(changes ? { changes } : {}),
        origin,
        timestamp: Date.now(),
      } as unknown as DocumentEvent)
    }
    if (this._vnextAutoAnalyze) {
      this._vnextBackend.scheduleDiagnostics(10)
    }
  }

  capturePagesForSave(root: RedNode, source: string, dialect: BBCodeDialect): (() => BBCodePages | undefined) | undefined {
    if (this._vnextBackend) return undefined
    if (root !== this.redRoot || dialect !== this._dialect || this._pairing !== 'quasar' ||
      this._strictMode || this._interner || this.tagRegistry.customTags()) return
    const revision = this.captureResidentRevision()
    if (!revision || source !== revision.source.toString()) return
    const { green, syntax, registryVersion } = revision
    const checkpoints = this.incrementalParser.checkpointsFor(green, registryVersion)
    return () => encodeLiveBBCodePages(source, dialect, green, syntax, checkpoints)
  }

  toHTML(renderer?: HTMLRenderer): string {
    if (this._vnextBackend) {
      const explicitTokens = renderer
        ? (renderer as unknown as { options?: { tokens?: import('../Tokens').TokenSource } }).options?.tokens
        : undefined
      return this._vnextBackend.renderHtml({
        theme: this._dialect === 'lyne' ? 'lyne' : 'osu',
        ...(explicitTokens ? { tokens: explicitTokens } : {}),
      })
    }
    if (!this.redRoot) return ''
    // With the registry, so a plugin tag renders through its handler
    // instead of as bare children.
    const r = renderer ?? new HTMLRenderer({ dialect: this._dialect, theme: this._dialect === 'lyne' ? 'lyne' : 'osu', registry: this.tagRegistry })
    return r.render(this.redRoot, this.sourceReader)
  }

  /**
   * Fast-path read-only rendering for forum posts, comments, and static views.
   *
   * Completely bypasses semantic analysis (linter), undo stack allocations, and
   * editor node ids (idMode: 'none') to maximize throughput and minimize memory.
   */
  /**
   * Render a feed of pages with one parser configuration and no models
   * retained. The result is one HTML string per input page.
   */
  static renderMany(sources: Iterable<string>, options: BBCodeRenderOptions = {}): string[] {
    return renderBBCodeMany(sources, options)
  }

  static renderForum(source: string, options: BBCodeRenderOptions = {}): string {
    // Delegates to the stateless path: same lexer/parser/red tree/HTMLRenderer
    // and the same `idMode: 'none'`, but without constructing a DocumentModel
    // (undo, events, semantic analyzer, incremental parser) for a page nobody
    // is editing. The registry and renderer are still per call, so a resolver
    // callback can render another page recursively without sharing state.
    return renderBBCode(source, options)
  }

  /**
   * Parse BBCode text directly to a GreenNode tree using the
   * DocumentEngine's built-in BBCode Lexer + Parser.
   * No dependency on the deprecated old parser.
   */
  protected parseToGreen(source: string, options?: ReparseParseOptions): GreenNode {
    try {
      if (options?.neutralTag) {
        const name = /^\[([A-Za-z0-9_*-]+)[^\[\]\r\n]*\]$/.exec(source)?.[1]?.toLowerCase()
        if (!name || tagToNodeKind(name, this._dialect) !== 'custom' || this._extraTags?.has(name)) {
          return new GreenNode('document', '')
        }
        const leaf = greenLeaf('text', source)
        rememberNeutralTag(leaf)
        return leaf
      }
      if (this._pairing === 'quasar' && !this._interner && !options?.frameResume && options?.normalizeParagraphs !== false &&
        !options?.depth && options?.checkpoint?.initialAutoClosed == null) {
        const pages = compileLiteralBBCodePages(source, this._dialect, { residentSyntax: options === undefined })
        const literal = pages && this.pageTree(pages, source, options)
        if (literal) return literal
      }
      if (this.nativeSyntax && !options && !this._strictMode && !this._interner && !this.tagRegistry.customTags()) {
        const pages = source.length > 0 && compileBBCodePages(source, this._dialect, { preferNative: true })
        const root = pages && this.pageTree(pages, source)
        if (root) {
          rememberBracketParagraph(root, source)
          rememberQuoteCloseRun(root, source)
          return root
        }
      }
      // 1. Check fragment cache BEFORE allocating a lexer scanner.
      const resume = options?.frameResume
      const checkpoints: RootParseCheckpoint[] | undefined =
        options === undefined && this.recordCheckpoints && source.length >= 8192 ? [] : undefined
      const canUseFragmentCache =
        this._pairing === 'quasar' &&
        !this._interner &&
        !resume &&
        !options?.depth &&
        options?.checkpoint?.initialAutoClosed == null &&
        checkpoints === undefined &&
        !options?.checkpoint?.output?.rootCheckpoints &&
        source.length >= PARSE_FRAGMENT_MIN_CHARS &&
        source.length <= PARSE_FRAGMENT_MAX_CHARS
      const cacheKey = canUseFragmentCache
        ? `${this._dialect ?? ''}|${this._strictMode ? 1 : 0}|${options?.normalizeParagraphs !== false ? 1 : 0}|${this.tagRegistry.version}|${source}`
        : null
      if (cacheKey !== null) {
        const hit = PARSE_FRAGMENT_CACHE.get(cacheKey)
        if (hit !== undefined) {
          PARSE_FRAGMENT_CACHE.delete(cacheKey)
          PARSE_FRAGMENT_CACHE.set(cacheKey, hit)
          if (options?.checkpoint?.output) {
            options.checkpoint.output.stackDepthAtEnd = hit.stackDepthAtEnd
            options.checkpoint.output.endAutoClosed = hit.endAutoClosed
          }
          return hit.green
        }
      }

      // 2. Lex: BBCode text → tokens (with explicit newline tokens)
      // A cursor, not an array: see `createBBCodeScanner`. Under `'quasar'`
      // pairing the parser consumes one token at a time and never retains it,
      // so `reuseToken: true` avoids allocating ~2M short-lived token objects.
      const tokens = createBBCodeScanner(source, { pairing: this._pairing, reuseToken: this._pairing !== 'osu' })
      let unsafe = false
      const input = resume ? {
        next() {
          const token = tokens.next()
          if (token && (isRawBBCodeToken(token) || (token.kind === 'open' && token.tag === 'code') ||
            (token.kind === 'text' && token.value === '['))) unsafe = true
          return token
        },
      } : tokens

      // Plugin tags reach the parser here. Memoized against the registry's
      // version: with no plugins (the common case) this is one integer
      // compare and `extraTags` stays undefined — the parser's zero-cost path.
      if (this._extraTagsVersion !== this.tagRegistry.version) {
        this._extraTags = this.tagRegistry.customTags()
        this._extraTagsVersion = this.tagRegistry.version
      }

      // 3. Parse: tokens → GreenNode (with proper empty_line handling)
      const state: ParseOptions['parseStateOut'] = options?.checkpoint?.output ??
        (checkpoints
          ? { stackDepthAtEnd: 0, endAutoClosed: null, rootCheckpoints: checkpoints }
          : cacheKey !== null
            ? { stackDepthAtEnd: 0, endAutoClosed: null }
            : undefined)
      const parseOptions: ParseOptions = {
        strictMode: this._strictMode,
        dialect: this._dialect,
        normalizeParagraphs: options?.normalizeParagraphs ?? true,
        depth: options?.depth,
        interner: this._interner ?? undefined,
        extraTags: this._extraTags ?? undefined,
        pairing: this._pairing,
        initialAutoClosed: options?.checkpoint?.initialAutoClosed ?? undefined,
        frameCheckpoints: !this._interner && (checkpoints !== undefined || resume !== undefined),
        frameResume: resume,
        parseStateOut: state,
      }
      const arena = this.nativeSyntax && (options || this._extraTags) && !this._strictMode && !this._interner
        ? new NativeBBCodeSyntax(source.length) : undefined
      let green: GreenNode
      if (arena) {
        const row = parseTokensWithOutput(input, source, parseOptions, arena)
        green = arena.projectFragment(row, options !== undefined)
        if (!options && green.kind === 'document' && green.width === source.length && green.nodeCount <= MAX_RESIDENT_NODES) {
          this._compiledResidents.set(green, compileNativeResidentSyntax(arena, row))
        }
      } else {
        green = parseTokensToGreen(input, source, parseOptions)
      }

      if (cacheKey !== null && state) {
        if (PARSE_FRAGMENT_CACHE.size >= PARSE_FRAGMENT_CACHE_MAX) {
          const oldest = PARSE_FRAGMENT_CACHE.keys().next().value
          if (oldest !== undefined) PARSE_FRAGMENT_CACHE.delete(oldest)
        }
        PARSE_FRAGMENT_CACHE.set(cacheKey, {
          green,
          stackDepthAtEnd: state.stackDepthAtEnd,
          endAutoClosed: state.endAutoClosed,
        })
      }

      if (resume && unsafe) {
        resume.matched = false
        resume.outgoingOverflow = undefined
      }
      if (checkpoints) this.incrementalParser.rememberCheckpoints(green, checkpoints, this.tagRegistry.version)
      if (checkpoints) this.incrementalParser.rememberFrameVersion(green, this.tagRegistry.version)
      if (checkpoints && !this._interner) rememberBracketParagraph(green, source)
      if (checkpoints && !this._interner) rememberQuoteCloseRun(green, source)
      return green
    } catch (error) {
      console.warn('[BBCodeDocumentModel] Parse error:', error)
      // Fallback: preserve source as a text node
      return greenLeaf('text', source)
    }
  }

  private pageTree(pages: BBCodePages, source: string, options?: ReparseParseOptions): GreenNode | undefined {
    if (this._pairing !== 'quasar' || this._interner ||
      ((pages.mixed || pages.native) && (this._strictMode || this.tagRegistry.customTags()))) return undefined
    const root = openBBCodePages(pages, source, this._dialect)
    if (!root) return undefined
    if (!options && pages.residentSyntax) this._compiledResidents.set(root, pages.residentSyntax)
    const state = options?.checkpoint?.output
    if (state) {
      state.stackDepthAtEnd = 0
      state.endAutoClosed = null
      if (state.rootCheckpoints) {
        for (const mark of pageCheckpoints(pages)) state.rootCheckpoints.push(mark)
      }
    } else if (!options && this.recordCheckpoints) {
      if (pages.native) {
        this.incrementalParser.rememberCheckpoints(root, pageCheckpoints(pages), this.tagRegistry.version)
      } else {
        this.incrementalParser.rememberDeferredCheckpoints(root, () => pageCheckpoints(pages), this.tagRegistry.version)
      }
      this.incrementalParser.rememberFrameVersion(root, this.tagRegistry.version)
    }
    return root
  }

  /**
   * Build a RedNode from a GreenNode, extracting metadata
   * from BBCode attributes in the process.
   */
  protected buildRedFromGreen(green: GreenNode, deferWide = false): RedNode {
    return this.attachCompiledResident(markParsedRoot(greenToRedNode(green, null, undefined, 0, deferWide)))
  }

  /**
   * Reuse-aware red build for the incremental path: adopts old red subtrees
   * wherever the splice shared their green by reference. See the contract on
   * `greenToRedNodeReusing` — the old tree is consumed.
   */
  protected buildRedFromGreenReusing(
    green: GreenNode,
    oldRed: RedNode,
    stats?: { adopted: number },
  ): RedNode {
    const current = greenToRedNodeReusing(green, oldRed, 0, stats)
    return isParsedRoot(oldRed) ? this.attachCompiledResident(markParsedRoot(current)) : current
  }

  private attachCompiledResident(root: RedNode): RedNode {
    residentOwners.set(root, this)
    if (this.nativeSyntax) bindResidentPreview(root, this.sourceReader, this.residentPreviewIds)
    const resident = this._compiledResidents.get(root.green)
    if (resident) {
      this._compiledResidents.delete(root.green)
      rememberResidentSyntax(root, resident)
    }
    return root
  }

  protected onRevisionReplayed(root: RedNode): void {
    this.attachCompiledResident(root)
  }

  /**
   * Serialize the red tree back to BBCode, so `transact`/`undo`/`redo` can
   * rebuild from text. Target 'miliastry' keeps native tags (gradient, grow,
   * …) as-is instead of expanding them, which is what round-tripping needs.
   */
  protected exportSource(root: RedNode): string {
    const exportTarget = this._dialect === 'lyne' ? 'lyne' : this._dialect === 'osu' ? 'osu' : 'miliastry'
    const reader = this.sourceReader
    return new BBCodeExporter(this.tagRegistry, exportTarget).export(root, {
      target: exportTarget,
      source: typeof reader === 'string' ? reader : undefined,
    })
  }
}

export const renderForumBBCode = BBCodeDocumentModel.renderForum
