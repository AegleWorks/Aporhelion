/**
 * DocumentEngine — DocumentModel
 *
 * THE CORE of the Language Platform.
 *
 * The DocumentModel is the single source of truth for the document.
 * BBCode is just ONE representation of this model.
 * The model is language-agnostic and format-agnostic.
 *
 * Responsibilities:
 * - Hold the current Red Tree
 * - Manage incremental parsing
 * - Coordinate transactions (undo/redo)
 * - Emit change events
 * - Provide query/find capabilities
 * - Manage diagnostics
 *
 * Inspired by ProseMirror's EditorState and Roslyn's Document.
 */

import { RedNode } from '../Syntax/RedNode'
import { GreenNode } from '../Syntax/GreenNode'
import { preserveNodeIds } from '../Syntax/preserveNodeIds'
import { assertRedTree } from '../Syntax/redTreeInvariants'
import { NodeMatcher } from '../Syntax/NodeMatcher'
import type { NodeMatch } from '../Syntax/NodeMatcher'
import {
  IncrementalParser,
  type ReparseParseOptions,
  type FallbackReason,
  type IsolationFailure,
  type SourceSpan,
} from '../Incremental/IncrementalParser'
import { ChangeTracker } from '../Incremental/ChangeTracker'
import { recordBlockReplay, recordBlockSplice, type BlockSplice } from '../Incremental/BlockSplice'
import { isParsedRoot, markParsedRoot } from '../Syntax/PlainBlocks'
import { commonPrefixSuffix } from '../Utils/textDiff'
import { EditedText, type SourceReader } from '../Source/EditedText'
import type { TextChange, TextChangeRange } from '../Incremental/ChangeTracker'
import { SemanticAnalyzer } from '../Semantic/SemanticAnalyzer'
import type { AnalyzeResult, RevisionDiagnostics, Validator } from '../Semantic/SemanticAnalyzer'
import { Transaction } from '../Transactions/Transaction'
import type { Operation } from '../Types/operations'
import { UndoManager } from '../Transactions/UndoManager'
import { TreeBuilder } from '../Syntax/TreeBuilder'
import { ArrayTokenStream } from '../Types/tokens'
import { QueryEngine } from '../Queries/QueryEngine'
import type { Query, QueryResult } from '../Types/queries'
import { SourceText } from '../Source/SourceText'
import type { LineAndCharacter, SourceLine } from '../Source/SourceText'
import type {
  DocumentNode,
  DocumentChangeEvent,
  DocumentChangeKind,
  NodeId,
  NodeKind,
} from '../Types/core'
import { findById, walkPreOrder } from '../Types/core'
import type { DiagnosticCollection } from '../Types/diagnostics'
import { DocumentEventBus } from '../Events/EventBus'
import type { DocumentEvent } from '../Events/EventBus'
import { NodeFactory } from './NodeFactory'
import { TagRegistry } from './TagRegistry'
import { fixAll as runFixAll } from '../Fixes/BatchFixer'
import type {
  BatchResult,
  FixAllOptions,
  FixAllTarget,
} from '../Fixes/BatchFixer'
import { applyEditsToSource } from '../Edits/applyEdits'
import { rememberResidentSyntax, residentSyntaxFor, sharedResidentChildren, updateResidentSyntax, type ResidentSyntax } from '../Syntax/ResidentSyntax'
import { projectSharedRedChildren, type SharedChildRange } from '../Syntax/ChildSumTree'


/**
 * Validate the red tree after every rebuild and incremental reparse
 * (`QUASAR_VALIDATE_TREES=1`), throwing on the first broken invariant.
 *
 * Roslyn runs its tree validator as a debug assertion after every
 * incremental parse, which turns every test that happens to edit a document
 * into a fuzz case for the incremental machinery. Same here: set the variable
 * and run any suite. Off by default — it is a full walk per edit — and read
 * once at module load, so production sees a constant `false`. The `typeof`
 * guard is for Workers, where `process` may not exist.
 */
const VALIDATE_TREES =
  typeof process !== 'undefined' && process.env?.QUASAR_VALIDATE_TREES === '1'

interface SavedRevisionAnalysis {
  state: RevisionDiagnostics
  result: AnalyzeResult
}

interface ReplayRevision {
  source: SourceReader
  root: RedNode
  analysis?: SavedRevisionAnalysis
}

export interface ResidentDocumentRevision {
  readonly source: SourceReader
  readonly green: GreenNode
  readonly syntax: ResidentSyntax
  readonly registry: TagRegistry
  readonly registryVersion: number
}

export interface DocumentModelOptions {
  /** Initial source text */
  source?: string
  /** Language identifier */
  language?: string
  /** Maximum undo stack size */
  maxUndo?: number
  /** Whether to auto-analyze on change */
  autoAnalyze?: boolean
  /**
   * Attempt incremental reparse on `applyChange`. Default `true`.
   *
   * Setting this to `false` makes every change a full rebuild. The result is
   * identical either way — that is the incremental parser's contract, checked
   * differentially over 22.100 edits — so this is a performance switch and a
   * debugging aid, not a correctness one.
   */
  incremental?: boolean
  /** Minimum document width at which to attempt an incremental repair. */
  incrementalMinSourceLength?: number
  /**
   * Reuse red subtrees across incremental reparses. Default `true`.
   *
   * When the splice shares a green subtree by reference, the old red subtree
   * is adopted into the new tree instead of being rebuilt — building red was
   * the largest phase of a keystroke. The trade is a contract: the previous
   * `redRoot` is consumed by the adoption and must not be walked afterwards.
   * No engine or app code does; this switch exists for any future consumer
   * that needs the superseded tree to stay intact.
   */
  reuseRed?: boolean
}

/**
 * A span of the OLD text, in the coordinates of the text `change` produced.
 *
 * An endpoint before the change does not move and one after it moves by the
 * change's delta; one INSIDE it has no image, so it is pushed outwards — the
 * start down to where the change begins, the end up to where the replacement
 * ends. The span this belongs to is a re-validation window, and a window that
 * covers slightly more than it must costs nodes, never correctness.
 */
function shiftSpan(span: SourceSpan | null, change: TextChange): SourceSpan | null {
  if (span === null) return null
  const delta = change.text.length - (change.end - change.start)
  const newEnd = change.start + change.text.length
  const start = span.start <= change.start
    ? span.start
    : span.start >= change.end ? span.start + delta : change.start
  const end = span.end <= change.start
    ? span.end
    : span.end >= change.end ? span.end + delta : newEnd
  return { start, end }
}

/** The smallest span containing both. */
function unionSpans(a: SourceSpan | null, b: SourceSpan): SourceSpan {
  if (a === null) return b
  return { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) }
}

export class DocumentModel {
  // ── Core State ──
  private sourceValue: SourceReader = ''
  private get _source(): string { return this.sourceValue.toString() }
  private set _source(source: string) { this.sourceValue = source }
  /** Lazy line index for `_source`; see {@link sourceText}. */
  private _sourceText: SourceText | null = null
  private _language: string
  private _redRoot: RedNode | null = null
  private _greenRoot: GreenNode | null = null
  private _rootRegistryVersion = 0
  private _version: number = 0
  private applyingChangeBatch = false
  /** One recent structural revision pair. Its trees share the untouched branches. */
  private replay: {
    before: ReplayRevision
    after: ReplayRevision
    forward: TextChange
    reverse: TextChange
    splice: BlockSplice
    registryVersion: number
  } | undefined

  // ── Subsystems ──
  readonly tagRegistry: TagRegistry
  readonly nodeFactory: NodeFactory
  readonly treeBuilder: TreeBuilder
  readonly nodeMatcher: NodeMatcher
  readonly semanticAnalyzer: SemanticAnalyzer
  readonly incrementalParser: IncrementalParser
  readonly changeTracker: ChangeTracker
  readonly undoManager: UndoManager
  readonly queryEngine: QueryEngine
  readonly events: DocumentEventBus

  // ── State ──
  private _diagnostics: DiagnosticCollection | null = null
  private _lastAnalyzeResult: AnalyzeResult | null = null
  private restoredAnalysis: SavedRevisionAnalysis | undefined
  /**
   * The document `version` the last analysis describes.
   *
   * Equal to `version` only until the next edit, which is the memo's first
   * condition (see {@link analyze}). The window flags cover the rest: an edit
   * always leaves a pending window or marks the analysis broken.
   */
  private _analyzedVersion: number = -1
  /**
   * Source range of the last applied edit — see {@link TextChangeRange}.
   * `null` after a full rebuild, which is not an edit.
   */
  private _lastChangeRange: TextChangeRange | null = null
  private _options: Required<Omit<DocumentModelOptions, 'incrementalMinSourceLength'>>
  private _analyzeTimeout: ReturnType<typeof setTimeout> | null = null
  /** The debounced post-edit work, kept so `ensureAnalyzed` can run it early. */
  private _pendingAnalyze: (() => void) | null = null

  // ── Diagnostics info ──
  /**
   * Last edit route: `'incremental'`, `'full_rebuild'`, or `'text_leaf'` for
   * the MilHibri one-leaf splice (see {@link adoptTextLeafSplice}).
   */
  lastReparsePath: string = ''
  /** Why the last reparse fell back to a full rebuild, if it did. */
  lastReparseFallbackReason: FallbackReason | null = null
  /** For a `region-not-isolated` fallback, which isolation check failed. */
  lastReparseIsolation: IsolationFailure | null = null
  lastReparseTimings: { findAffected: number; safeBoundary: number; parse: number; buildRed: number; mutate: number; other: number } | null = null
  /**
   * The span of the current source the last reparse actually re-parsed, in
   * CURRENT coordinates — `null` after a full rebuild, where the answer is
   * "all of it". See {@link ReparseResult.window}.
   */
  lastReparseWindow: SourceSpan | null = null

  // ── Incremental analysis bookkeeping ──
  //
  // `analyzeWindow` re-validates the nodes an edit could have changed and
  // keeps every other node's verdict. What makes that sound is a promise only
  // the model can make: that this tree grew out of the analysed one through
  // incremental reparses WITH red-subtree reuse, so every node outside the
  // windows is the same object over the same text. These two fields are that
  // promise, tracked edit by edit.

  /**
   * The union of every reparse window since the last analysis, in CURRENT
   * coordinates — `null` when nothing is pending. A bounding span rather than
   * a list: over-covering only means re-validating a few more nodes, and the
   * arithmetic to keep several spans current across later edits costs more
   * than the nodes do.
   */
  private _analysisWindow: SourceSpan | null = null
  /** Set by anything a window pass cannot be built on: a rebuild, a reparse that fell back. */
  private _analysisWindowBroken = true

  constructor(options: DocumentModelOptions = {}) {
    this._options = {
      source: options.source ?? '',
      language: options.language ?? 'bbcode',
      maxUndo: options.maxUndo ?? 50,
      autoAnalyze: options.autoAnalyze ?? true,
      incremental: options.incremental ?? true,
      reuseRed: options.reuseRed ?? true,
    }

    this._source = this._options.source
    this._language = this._options.language

    // Initialize subsystems
    this.tagRegistry = new TagRegistry()
    this.nodeFactory = new NodeFactory(this.tagRegistry)
    this.treeBuilder = new TreeBuilder()
    this.nodeMatcher = new NodeMatcher()
    this.semanticAnalyzer = new SemanticAnalyzer()
    this.incrementalParser = new IncrementalParser({ minSourceLength: options.incrementalMinSourceLength })
    this.changeTracker = new ChangeTracker()
    this.undoManager = new UndoManager(this._options.maxUndo)
    this.queryEngine = new QueryEngine()
    this.events = new DocumentEventBus()

    // Bootstrap: parse initial source
    if (this._source) {
      this.rebuild(this._source)
    }
  }

  // ── Properties ──

  get source(): string {
    return this._source
  }

  /** PieceTree / string reader for O(log P) slicing without forcing full materialization. */
  get sourceReader(): SourceReader {
    return this.sourceValue
  }

  /** Current UTF-16 source length in O(1), without flattening an active PieceTree. */
  get sourceLength(): number {
    return this.sourceValue.length
  }

  get language(): string {
    return this._language
  }

  /**
   * The current source as a line-indexed snapshot.
   *
   * Rebuilt lazily when `sourceValue` changes and kept otherwise, so repeated
   * `positionAt` calls — one per visible diagnostic in an error panel — scan
   * the document once, not once each. When `sourceValue` is a PieceTree
   * ({@link EditedText}), line/column lookups stay O(log P) across edits
   * without flattening or rescanning the base buffer.
   */
  get sourceText(): SourceText {
    if (this._sourceText === null || this._sourceText.reader !== this.sourceValue) {
      this._sourceText = new SourceText(this.sourceValue)
    }
    return this._sourceText
  }

  /**
   * Absolute offset → 0-based line and character. See {@link SourceText}.
   * This is the translation a diagnostic panel, an LSP bridge or a "jump to
   * line" command needs; the engine stores offsets, never positions.
   */
  positionAt(offset: number): LineAndCharacter {
    return this.sourceText.positionAt(offset)
  }

  /** 0-based line and character → absolute offset, clamped. */
  offsetAt(line: number, character: number): number {
    return this.sourceText.offsetAt(line, character)
  }

  /** The line containing `offset`, with its text and break offsets. */
  lineAt(offset: number): SourceLine {
    return this.sourceText.lineAt(offset)
  }

  get version(): number {
    return this._version
  }

  get redRoot(): RedNode | null {
    return this._redRoot
  }

  get greenRoot(): GreenNode | null {
    return this._greenRoot
  }

  get diagnostics(): DiagnosticCollection | null {
    return this._diagnostics
  }

  /**
   * What the last analysis cost and how it was obtained — its `scope` says
   * whether it walked the document or only the edit's window, and `window`
   * carries that span when it did. The diagnostics themselves are on
   * {@link diagnostics}, and are the whole document's on either route.
   *
   * A repeat `analyze()` with nothing new to analyse returns that same result
   * object, `duration` included; see {@link analyze}.
   */
  get lastAnalyze(): AnalyzeResult | null {
    return this._lastAnalyzeResult
  }

  /**
   * The source range of the last applied edit, in new-source coordinates.
   *
   * `null` after a `rebuild` (there is no incremental edit to point at). The
   * BlockPatcher reads this to reconcile only the blocks around the edit
   * instead of walking the whole document. The same range is also attached to
   * the current `redRoot` (`__changeRange`), so a consumer that only holds the
   * AST — like the live preview — can find it without plumbing the model.
   */
  get lastChangeRange(): TextChangeRange | null {
    return this._lastChangeRange
  }

  // ── Document Operations ──

  /**
   * Full rebuild from source text.
   * Used for initial load or when incremental parsing isn't possible.
   */
  rebuild(source: string): void {
    this.rebuildFor(source)
  }

  protected rebuildFromGreen(source: string, green: GreenNode): void {
    this.rebuildFor(source, undefined, green)
  }

  captureResidentRevision(): ResidentDocumentRevision | undefined {
    const root = this._redRoot
    const syntax = root && residentSyntaxFor(root)
    if (!root || !syntax || !isParsedRoot(root) || this._rootRegistryVersion !== this.tagRegistry.version) return
    return {
      source: this.sourceValue,
      green: root.green,
      syntax,
      registry: this.tagRegistry,
      registryVersion: this.tagRegistry.version,
    }
  }

  /** Restore the source and immutable syntax together under the same grammar. */
  restoreResidentRevision(revision: ResidentDocumentRevision, expectedSource: SourceReader = revision.source): RedNode | undefined {
    if (revision.registry !== this.tagRegistry || revision.registryVersion !== this.tagRegistry.version) return
    if (!EditedText.equals(revision.source, expectedSource)) return
    this.rebuildFor(revision.source, undefined, revision.green, revision.syntax)
    return this._redRoot!
  }

  /**
   * `rebuild`, saying why when an edit led here: an edit the incremental
   * parser could not splice (or a model built without it) still announces
   * its `change` and `origin`, so a collaboration layer can tell its own
   * echo apart whichever path the edit took. `kind` stays `'full_rebuild'`:
   * the tree was rebuilt, not spliced.
   */
  private rebuildFor(
    source: SourceReader,
    cause?: { change: TextChange; origin: string },
    green?: GreenNode,
    resident?: ResidentSyntax,
  ): void {
    this.replay = undefined
    this.restoredAnalysis = undefined
    const oldRoot = this._redRoot
    // Analysis runs synchronously below; a debounced pass queued by an
    // earlier edit would only re-announce it.
    if (this._analyzeTimeout) {
      clearTimeout(this._analyzeTimeout)
      this._analyzeTimeout = null
    }
    this._pendingAnalyze = null

    // Parse via the tree builder (overridable by language-specific parser)
    this.sourceValue = !resident && typeof source === 'string' && source.length >= 8192 ? EditedText.from(source) : source
    this._greenRoot = green ?? this.parseToGreen(source.toString())
    this._rootRegistryVersion = this.tagRegistry.version
    this._redRoot = this.buildRedFromGreen(this._greenRoot, resident !== undefined)
    if (resident) {
      const root = this._redRoot
      const before = oldRoot && residentSyntaxFor(oldRoot)
      const tree = root.redTree
      let shared: SharedChildRange[] = []
      if (this._options.reuseRed && oldRoot?.redTree && before && tree && 'build' in tree && tree.build) {
        shared = sharedResidentChildren(before, oldRoot.green, resident, root.green)
        if (shared.length > 0) {
          root.initSumTree(projectSharedRedChildren(tree.green, oldRoot.redTree, tree.build, shared))
          root.id = oldRoot.id
        }
      }
      recordBlockReplay(root, oldRoot, shared)
      rememberResidentSyntax(this._redRoot, resident)
      this.lastReparsePath = 'revision_replay'
      this.lastReparseFallbackReason = null
      this.lastReparseIsolation = null
      this.lastReparseTimings = null
      this.changeTracker.clear()
      this._lastAnalyzeResult = null
      this._diagnostics = null
    }
    // A rebuild is not an edit: there is no "changed region" to reconcile
    // incrementally, so the range is cleared. A resident replay carries its
    // own occurrence correspondence for the preview.
    this._lastChangeRange = null
    this.lastReparseWindow = null
    // A rebuild replaces every node in the tree, so nothing a previous
    // analysis knew about any of them survives. Set BEFORE `analyze()` below,
    // which reads it.
    this._analysisWindow = null
    this._analysisWindowBroken = true
    this._attachChangeRange(this._redRoot)
    // Unchanged nodes keep the identity they had before the rebuild, so the
    // HTML of untouched subtrees stays byte-identical between renders and the
    // DOMMorpher's isEqualNode fast path actually fires.
    if (oldRoot && !resident) {
      preserveNodeIds(oldRoot, this._redRoot)
    }
    if (VALIDATE_TREES) this.validateTree('rebuild')
    this._version++

    if (this.applyingChangeBatch) return

    // Run semantic analysis
    if (this._options.autoAnalyze) {
      this.analyze()
    }

    // Emit event — building the payload (and the lazy nodeMatch accessor) is
    // pointless when nobody subscribed, which is the common case. An opted-in
    // history counts as a subscriber.
    if (this.events.hasListeners('document_changed') || this.events.recordHistory) {
      const event = {
        type: 'document_changed' as const,
        kind: 'full_rebuild' as const,
        version: this._version,
        source: this._source,
        ...(cause ? { change: cause.change, origin: cause.origin } : {}),
        timestamp: Date.now(),
      }
      this.defineLazyNodeMatch(event, oldRoot, this._redRoot)
      this.events.emit(event as DocumentEvent)
    }
    // After `document_changed`, never before: a subscriber hears about the
    // new document first, then about what the analysis found in it.
    if (this._options.autoAnalyze) this.emitDiagnosticsUpdated(oldRoot)
  }

  /** `diagnostics_updated` for the analysis just run, if anyone listens. */
  private emitDiagnosticsUpdated(oldRoot: RedNode | null): void {
    if (!this.events.hasListeners('diagnostics_updated') && !this.events.recordHistory) return
    const diagnosticsEvent = {
      type: 'diagnostics_updated' as const,
      version: this._version,
      source: this._source,
      diagnostics: this._diagnostics,
      // How they were arrived at, not what they are: `diagnostics` is the
      // whole document's on both routes. See `DocumentEvent.analysisScope`.
      analysisScope: this._lastAnalyzeResult?.scope,
      analysisWindow: this._lastAnalyzeResult?.window ?? null,
      timestamp: Date.now()
    }
    this.defineLazyNodeMatch(diagnosticsEvent, oldRoot, this._redRoot)
    this.events.emit(diagnosticsEvent as DocumentEvent)
  }

  /**
   * Install `nodeMatch` on an event as an accessor, so the match is only
   * computed if a subscriber actually reads it.
   *
   * Matching two 1736-node trees costs ~3.5 ms and allocates a result entry per
   * node plus five Maps/Sets — and it ran on *every* keystroke to populate a
   * field that no subscriber in this codebase reads. The capability is real
   * (preserving selection and scroll across re-parses is what it is for), so it
   * stays available; it just stops running speculatively.
   *
   * Callers still write `event.nodeMatch` and see a `NodeMatch | null`. Note the
   * closure keeps `oldRoot` alive for as long as the event object is retained.
   */
  private defineLazyNodeMatch(
    event: object,
    oldRoot: RedNode | null,
    newRoot: RedNode | null,
  ): void {
    if (!oldRoot || !newRoot) {
      Object.defineProperty(event, 'nodeMatch', { value: null, enumerable: true })
      return
    }

    const matcher = this.nodeMatcher
    let memo: NodeMatch | null = null

    Object.defineProperty(event, 'nodeMatch', {
      enumerable: true,
      configurable: true,
      get(): NodeMatch {
        if (memo === null) memo = matcher.match(oldRoot, newRoot)
        return memo
      },
    })
  }

  /**
   * Whether the tree is a syntax tree OF `source` — every character owned by
   * exactly one node, text leaves holding their own characters.
   *
   * True for BBCode. The HTML, Markdown and MilHibri models are importers:
   * they translate their source into a BBCode-shaped tree, whose widths
   * describe the translation, not the input. They override this to false, and
   * the validator then checks their tree's own consistency (parents, ranges
   * against widths, ids) without asking it to reproduce text it never held.
   */
  protected get treeMirrorsSource(): boolean {
    return true
  }

  /**
   * Assert every red-tree invariant (`checkRedTree`) on the current tree.
   * Debug-only: see `VALIDATE_TREES`.
   */
  private validateTree(after: string): void {
    if (!this._redRoot) return
    try {
      assertRedTree(this._redRoot, this.treeMirrorsSource ? { source: this._source } : {})
    } catch (err) {
      throw new Error(`[QUASAR_VALIDATE_TREES] after ${after}: ${(err as Error).message}`)
    }
  }

  /**
   * Attach the last change range to a root node.
   *
   * The range travels with the AST so the preview can read it from the root it
   * is about to patch — no prop drilling through workspace → window → preview.
   * `__changeRange` is deliberately not part of RedNode's API; it is a runtime
   * marker owned by the model (the BlockPatcher reads it with a cast).
   */
  private _attachChangeRange(root: RedNode | null): void {
    if (root) {
      ;(root as RedNode & { __changeRange?: TextChangeRange | null }).__changeRange = this._lastChangeRange
    }
  }

  /**
   * Apply one exact source change — THE edit path, and the one an editor
   * should use.
   *
   * An editor already knows what the user did: Monaco's
   * `onDidChangeModelContent` hands over `rangeOffset`, `rangeLength` and
   * `text`, which is exactly a {@link TextChange}. Handing that over instead
   * of the new document text skips the only part of the pipeline that is
   * unavoidably proportional to the whole document — the prefix/suffix diff
   * in {@link applyTextUpdate} — and the difference is not marginal. Typing
   * 120 characters into the middle of the 500 KB fixture, per keystroke:
   *
   *     applyTextUpdate   p50 7.35 ms   p95 28.79 ms
   *     applyChange       p50 1.85 ms   p95  8.18 ms
   *
   * Everything downstream is already windowed, so what is left after the diff
   * goes is work proportional to the edit.
   *
   * `origin` tags where the change came from — `'local'` (default) for the
   * user's own editing, anything else for programmatic or synced sources
   * (`'remote'`, `'sync'`, a peer id…). It travels on the emitted events, so
   * a collaboration layer can tell its own echo apart from user edits — the
   * classic infinite-loop bug when wiring a CRDT. See `QuasarCollab.MD`.
   */
  /**
   * Incrementally pre-warm line-offset and bracket-depth indexes inside an
   * idle time budget (`maxMs`, default 6 ms) so subsequent structural edits
   * and `positionAt()` calls pay 0 ms cold-index overhead.
   *
   * Returns `true` when all indexes are warm for the current revision, or
   * `false` when more idle slices remain.
   */
  prewarmIndexes(maxMs = 6): boolean {
    const start = performance.now()
    const reader = this.sourceValue
    if (reader instanceof EditedText) {
      reader.prewarmLineIndex()
    }
    const green = this._greenRoot
    if (!green) return true
    if (this.incrementalParser.isBracketIndexWarm(green)) return true
    const remaining = Math.max(0.5, maxMs - (performance.now() - start))
    return this.incrementalParser.prewarmBrackets(green, reader, remaining)
  }

  applyChange(change: TextChange, origin: string = 'local', resultingSource?: SourceReader): void {
    if (typeof resultingSource === 'string' && this.replayKnownChange(change, resultingSource, origin)) return
    this.applyExactChange(change, origin, resultingSource)
  }

  /** Check the existing literal splice path without mutating the syntax tree. */
  canApplySmallLiteralEdit(change: TextChange, resultingSource: SourceReader): boolean {
    const reader = this.sourceValue
    if (!this._options.incremental || !this._redRoot || this._greenRoot?.width !== reader.length ||
      !Number.isInteger(change.start) || !Number.isInteger(change.end) ||
      change.start < 0 || change.end < change.start || change.end > reader.length ||
      change.end - change.start > 256 || change.text.length > 256 ||
      reader.length - (change.end - change.start) + change.text.length !== resultingSource.length) return false
    return this.incrementalParser.canReparseSmallLiteralEdit(
      this._redRoot, change, reader.slice(change.start, change.end), resultingSource.length,
    )
  }

  /** Restore a previously parsed adjacent revision after verifying the exact source. */
  replayKnownChange(change: TextChange, source: string, origin = 'local'): boolean {
    const replay = this.replay
    const live = this._redRoot
    if (!replay || !live || !isParsedRoot(live) || replay.registryVersion !== this.tagRegistry.version) return false
    const forwards = live.green === replay.before.root.green
    const from = forwards ? replay.before : replay.after
    const to = forwards ? replay.after : replay.before
    const expected = forwards ? replay.forward : replay.reverse
    if (live.green !== from.root.green || change.start !== expected.start || change.end !== expected.end ||
      change.text.length !== expected.text.length || source.length !== to.source.length ||
      source !== to.source.toString() || !isParsedRoot(to.root)) return false
    const body = to.root.redTree
    if (!body) return false

    // Wide children resync their offsets and parent lazily. Publish a fresh
    // root so that subscribers never see an old render or an old change range.
    const root = new RedNode(to.root.green, { kind: to.root.kind, metadata: to.root.metadata, start: 0, id: to.root.id })
    root.initSumTree(body)
    markParsedRoot(root)
    const resident = residentSyntaxFor(to.root)
    if (resident) rememberResidentSyntax(root, resident)
    const { from: block, oldTo, newTo } = replay.splice
    recordBlockSplice(root, live.green, { from: block, oldTo: forwards ? oldTo : newTo, newTo: forwards ? newTo : oldTo })
    this.sourceValue = source.length >= 8192 ? EditedText.from(source) : source
    this._greenRoot = root.green
    this._redRoot = root
    this.onRevisionReplayed(root)
    this._lastChangeRange = { start: expected.start, end: expected.start + expected.text.length, endOld: expected.end }
    this._attachChangeRange(root)
    this.lastReparsePath = 'revision_replay'
    this.lastReparseFallbackReason = null
    this.lastReparseIsolation = null
    this.lastReparseTimings = null
    this.lastReparseWindow = null
    this._analysisWindow = null
    this._analysisWindowBroken = true
    this.changeTracker.track(expected)
    this._version++
    this.restoredAnalysis = undefined
    const analysis = to.analysis
    if (analysis && !this.applyingChangeBatch && this.semanticAnalyzer.revisionDiagnosticsAreCurrent(analysis.state)) {
      this.semanticAnalyzer.restoreRevisionDiagnostics(analysis.state, root)
      this.restoredAnalysis = analysis
      this._lastAnalyzeResult = analysis.result
      this._diagnostics = analysis.result.diagnostics
      this._analyzedVersion = this._version
    }
    if (VALIDATE_TREES) this.validateTree('revision replay')
    this.afterTextChange(live, expected, origin)
    return true
  }

  protected onRevisionReplayed(_root: RedNode): void {}

  /** Offset edits are sequential, each relative to the version made by the previous edit. */
  protected applyChangeBatch(
    changes: readonly TextChange[], baseVersion: number, origin: string, expectedSource?: SourceReader,
  ): boolean {
    if (baseVersion !== this._version || this.applyingChangeBatch) return false
    // Validate sequential bounds and compute the overall change envelope over
    // the original edits first so invalid batches fail identically.
    let len = this.sourceValue.length
    let envelope: TextChangeRange | null = null
    for (let i = 0; i < changes.length; i++) {
      const change = changes[i]
      if (!Number.isInteger(change.start) || !Number.isInteger(change.end) ||
        change.start < 0 || change.end < change.start || change.end > len) return false
      const end = change.start + change.text.length
      const delta = end - change.end
      envelope = envelope ? {
        start: Math.min(envelope.start, change.start),
        endOld: envelope.endOld + Math.max(0, change.end - envelope.end),
        end: change.end <= envelope.end ? Math.max(end, envelope.end + delta) : end,
      } : { start: change.start, end, endOld: change.end }
      len += delta
    }
    if (!envelope) return true

    // Coalesce adjacent contiguous typing/backspace/delete edits within the
    // frame into a single splice so incremental parsing runs once per burst
    // instead of once per character.
    const merged: TextChange[] = []
    for (let i = 0; i < changes.length; i++) {
      const next = changes[i]
      const prev = merged.length > 0 ? merged[merged.length - 1] : null
      if (prev !== null) {
        const prevEnd = prev.start + prev.text.length
        if (next.start === prevEnd && next.end === prevEnd) {
          merged[merged.length - 1] = { start: prev.start, end: prev.end, text: prev.text + next.text }
          continue
        }
        if (next.text.length === 0 && next.end === prevEnd && next.start >= prev.start) {
          merged[merged.length - 1] = { start: prev.start, end: prev.end, text: prev.text.slice(0, next.start - prev.start) }
          continue
        }
        if (next.text.length === 0 && prev.text.length === 0 && next.end === prev.start) {
          merged[merged.length - 1] = { start: next.start, end: prev.end, text: '' }
          continue
        }
        if (next.text.length === 0 && prev.text.length === 0 && next.start === prev.start) {
          merged[merged.length - 1] = { start: prev.start, end: prev.end + (next.end - next.start), text: '' }
          continue
        }
      }
      merged.push(next)
    }

    let source = this.sourceValue
    const sources: SourceReader[] = []
    for (let i = 0; i < merged.length; i++) {
      const change = merged[i]
      source = EditedText.replace(source, change.start, change.end, change.text, 256)
      sources.push(source)
    }
    if (expectedSource !== undefined) {
      if (typeof expectedSource === 'string') {
        if (source.toString() !== expectedSource) return false
      } else {
        if (source.length !== expectedSource.length) return false
        const checkStart = envelope.start
        const checkEnd = envelope.end
        if (source.slice(checkStart, checkEnd) !== expectedSource.slice(checkStart, checkEnd)) return false
        if (checkStart > 0 && source.charCodeAt(checkStart - 1) !== expectedSource.charCodeAt(checkStart - 1)) return false
        if (checkEnd < source.length && source.charCodeAt(checkEnd) !== expectedSource.charCodeAt(checkEnd)) return false
      }
    }

    const oldRoot = this._redRoot
    const oldSource = this.sourceValue
    this.applyingChangeBatch = true
    try {
      for (let i = 0; i < merged.length; i++) {
        this.applyExactChange(merged[i], origin, i === merged.length - 1 ? expectedSource ?? sources[i] : sources[i])
      }
    } catch (error) {
      this.rebuildFor(oldSource.toString())
      this._version = baseVersion
      throw error
    } finally {
      this.applyingChangeBatch = false
    }
    for (const change of changes) this.changeTracker.track(change)
    this._version = baseVersion + 1
    this._lastChangeRange = envelope
    this._attachChangeRange(this._redRoot)
    this.afterTextChange(oldRoot, {
      start: envelope.start, end: envelope.endOld,
      text: this.events.hasListeners('document_changed') || this.events.recordHistory
        ? this.sourceValue.slice(envelope.start, envelope.end) : '',
    }, origin, changes)
    return true
  }

  private applyExactChange(change: TextChange, origin: string, resultingSource?: SourceReader): void {
    const oldRoot = this._redRoot
    this.replay = undefined

    // Track the change
    if (!this.applyingChangeBatch) this.changeTracker.track(change)

    // The edit range, in both coordinate systems. `change.end` is the OLD
    // end; `start + change.text.length` is the NEW end after the splice.
    this._lastChangeRange = {
      start: change.start,
      end: change.start + change.text.length,
      endOld: change.end,
    }

    // Apply to source. When the caller already holds the resulting text
    // (`applyTextUpdate` does: it is what the editor handed over), that text
    // is used as is. Concatenating it again made a ConsString, and the first
    // character read of it — the bracket index, in the reparse below —
    // flattened all of it: on the 547 KB fixture, more than half of every
    // keystroke went to that copy.
    // What the edit removes — the parser rebuilds the old window's brackets
    // from it (`IncrementalParser.unmatchedStayUnmatched`). Usually a few
    // characters; a slice of a flat string, so no copy of the document.
    const reader = this.sourceValue
    const validRange = Number.isInteger(change.start) && Number.isInteger(change.end) &&
      change.start >= 0 && change.end >= change.start && change.end <= reader.length
    const removedText = (validRange ? reader : this._source).slice(change.start, change.end)
    const concatenated = change.start + change.text.length + (reader.length - change.end)
    if (resultingSource !== undefined && resultingSource.length === concatenated) {
      this.sourceValue = resultingSource
    } else if (validRange && this._options.incremental && reader.length >= 8192) {
      this.sourceValue = EditedText.replace(reader, change.start, change.end, change.text)
    } else {
      const before = this._source.slice(0, change.start)
      const after = this._source.slice(change.end)
      this._source = before + change.text + after
    }

    // Incremental parse (or fall back to full rebuild)
    if (this._redRoot && this._greenRoot && this._options.incremental) {
      try {
        // With `reuseRed`, subtrees whose green is shared by reference are
        // adopted from the old red tree instead of rebuilt. This CONSUMES
        // `oldRoot` (adopted nodes are reparented into the new tree) — safe
        // because nothing walks a superseded red tree, and `oldRoot` is only
        // used below for id preservation and the lazy nodeMatch, both of
        // which tolerate shared nodes.
        // `adopted` counts nodes carried over from the old tree. It decides
        // below which mechanism preserved identity — the two must never both
        // run over the same tree.
        const reuse = { adopted: 0 }
        // An independent parse may still share interned separators by reference.
        // Let the structural ID walk match the whole tree in that case.
        const buildRed = (green: GreenNode, fullRebuild?: boolean): RedNode =>
          !fullRebuild && this._options.reuseRed && oldRoot
            ? this.buildRedFromGreenReusing(green, oldRoot, reuse)
            : this.buildRedFromGreen(green)
        const result = this.incrementalParser.reparse(
          this._redRoot,
          this._greenRoot,
          change,
          this.sourceValue,
          (text: string, opts?: ReparseParseOptions) => this.parseToGreen(text, opts),
          buildRed,
          removedText,
          this.tagRegistry.version,
        )
        // `reparse` always returns a result now: when it cannot splice safely
        // it does the full rebuild itself rather than handing back a null the
        // caller has to interpret.
        this.lastReparsePath = result.path
        this.lastReparseFallbackReason = result.reason ?? null
        this.lastReparseIsolation = result.isolation ?? null
        this.lastReparseTimings = result.timings
        this.lastReparseWindow = result.window
        if (reuse.adopted > 0 && result.blockSplice) {
          recordBlockSplice(result.red, this._greenRoot, result.blockSplice)
          if (!this.applyingChangeBatch && oldRoot?.redTree && result.red.redTree && isParsedRoot(oldRoot) &&
            isParsedRoot(result.red) && result.blockSplice.oldTo !== result.blockSplice.newTo &&
            Math.max(change.text.length, removedText.length) >= 8192) {
            this.replay = {
              before: { source: reader, root: oldRoot, analysis: this.captureRevisionAnalysis(oldRoot) },
              after: { source: this.sourceValue, root: result.red },
              forward: { ...change }, reverse: { start: change.start, end: change.start + change.text.length, text: removedText },
              splice: result.blockSplice, registryVersion: this.tagRegistry.version,
            }
          }
        }
        this._greenRoot = result.green
        this._redRoot = result.red
        if (oldRoot && result.blockSplice) updateResidentSyntax(oldRoot, result.red, result.blockSplice)
        // Identity across the edit, by whichever mechanism applies.
        //
        // When subtrees were reused, they ARE the previous nodes and already
        // carry their ids — and running the id walk on top would actively
        // corrupt them: it pairs positionally, so inserting a block makes it
        // pair each survivor with its neighbour and overwrite a live node's
        // id with a different node's (duplicating ids, and changing the
        // `data-node-id` of blocks that never changed). The nodes it would
        // renumber are the re-parsed ones, which are genuinely new.
        //
        // Without reuse every node is fresh, so the walk is what carries
        // identity across — same as in `rebuild`. Note `reparse` can decide
        // on a full rebuild internally, and then nothing is adopted even
        // though reuse was enabled: the count, not the option, is what tells
        // the two situations apart.
        if (oldRoot && reuse.adopted === 0) {
          preserveNodeIds(oldRoot, this._redRoot)
        }
        // Carry the analysis window across this edit, or give up on it. Both
        // conditions matter: without a reparse window every node is new, and
        // without adopted subtrees `preserveNodeIds` has just moved ids
        // between different nodes, which is exactly what an id-keyed snapshot
        // of the previous analysis cannot survive.
        if (result.window === null || reuse.adopted === 0) {
          this._analysisWindow = null
          this._analysisWindowBroken = true
        } else if (!this._analysisWindowBroken) {
          this._analysisWindow = unionSpans(
            shiftSpan(this._analysisWindow, change),
            result.window,
          )
        }
        this.restoredAnalysis = undefined
        this._version++
        // The incremental path resolved: the range stays attached to the new
        // root so the preview can find the edited region.
        this._attachChangeRange(this._redRoot)
      } catch {
        this.lastReparsePath = 'full_rebuild'
        this.lastReparseTimings = null
        this.lastReparseWindow = null
        // `rebuild` clears the analysis window itself.
        this.rebuildFor(this._source, { change, origin })
        return
      }
    } else {
      this.rebuildFor(this._source, { change, origin })
      return
    }

    // Outside the try above on purpose: its catch falls back to a full
    // rebuild on ANY error, and would swallow the violation it exists to
    // report.
    if (VALIDATE_TREES) this.validateTree('incremental reparse')

    if (!this.applyingChangeBatch) this.afterTextChange(oldRoot, change, origin)
  }

  /**
   * Adopt a tree a language model built itself for a text edit it knows is
   * confined to one text leaf.
   *
   * The model still owns every piece of state that makes an edit observable —
   * source, version, node ids, the change range, events and the debounced
   * analysis — so a fast path cannot forget one and drift from the normal
   * one. The caller only proves the GREEN tree: the old one with one text
   * leaf swapped and the ancestors above it rebuilt.
   *
   * Used by MilHibri, whose hybrid parse (BBCode pairing + Markdown blocks and
   * inline) cannot be windowed: a leaf splice is the only way to type into a
   * large page without re-running the whole import. It reports itself as
   * `text_leaf` in `lastReparsePath`, never as an incremental window it did
   * not compute.
   */
  protected adoptTextLeafSplice(
    source: string,
    green: GreenNode,
    change: TextChange,
    origin: string,
    path: string = 'text_leaf',
    red?: RedNode,
  ): void {
    const oldRoot = this._redRoot
    if (this._analyzeTimeout) {
      clearTimeout(this._analyzeTimeout)
      this._analyzeTimeout = null
    }
    this._pendingAnalyze = null

    this.sourceValue = source.length >= 8192 ? EditedText.from(source) : source
    this._greenRoot = green
    // A caller that already built the red tree by REUSING untouched subtrees
    // hands it over: those nodes keep their ids, and the only new nodes are
    // the leaf and its ancestors, so the positional id walk must not run.
    this._redRoot = red ?? this.buildRedFromGreen(green)
    this._lastChangeRange = {
      start: change.start,
      end: change.start + change.text.length,
      endOld: change.end,
    }
    this.lastReparsePath = path
    this.lastReparseFallbackReason = null
    this.lastReparseIsolation = null
    this.lastReparseTimings = null
    this.lastReparseWindow = { start: change.start, end: change.start + change.text.length }
    this._analysisWindow = null
    this._analysisWindowBroken = true
    this._attachChangeRange(this._redRoot)
    // Without a reused red tree every node is fresh: positional pairing is
    // what carries identity across. With one, the survivors ARE the previous
    // nodes; pairing would overwrite their live ids (same corruption the
    // incremental path documents).
    if (oldRoot && red === undefined) preserveNodeIds(oldRoot, this._redRoot)
    if (VALIDATE_TREES) this.validateTree(path)
    this._version++
    this.afterTextChange(oldRoot, change, origin)
  }

  /**
   * Everything an edit announces once its tree is in place: the synchronous
   * `document_changed`, then the debounced analysis and its event.
   *
   * Shared by the incremental path and `adoptTextLeafSplice` so the two
   * cannot disagree about ordering or about `nodeMatch`.
   */
  private afterTextChange(oldRoot: RedNode | null, change: TextChange, origin: string, changes?: readonly TextChange[]): void {
    if (this.events.hasListeners('document_changed') || this.events.recordHistory) {
      const reader = this.sourceValue
      const event: Record<string, unknown> = {
        type: 'document_changed',
        kind: 'text_changed',
        version: this._version,
        nodeMatch: null,
        change,
        ...(changes ? { changes } : {}),
        origin,
        timestamp: Date.now(),
      }
      if (typeof reader === 'string') {
        event.source = reader
      } else {
        Object.defineProperty(event, 'source', {
          enumerable: true,
          configurable: true,
          get: () => reader.toString(),
        })
      }
      this.events.emit(event as unknown as DocumentEvent)
    }

    if (this._analyzeTimeout) {
      clearTimeout(this._analyzeTimeout)
    }
    const runPendingAnalyze = () => {
      this._analyzeTimeout = null
      this._pendingAnalyze = null

      if (this._options.autoAnalyze) {
        this.analyze()
      }

      this.emitDiagnosticsUpdated(oldRoot)
    }
    this._pendingAnalyze = runPendingAnalyze
    this._analyzeTimeout = setTimeout(runPendingAnalyze, 10)
  }

  /**
   * Flush the debounced post-edit analysis, so `diagnostics` describes the
   * *current* tree.
   *
   * `applyChange` defers analysis by a few milliseconds to keep the keystroke
   * path lean. A caller that reads `diagnostics` synchronously right after an
   * edit would otherwise be looking at the previous document's errors — which
   * is exactly what the editor's error panel did.
   */
  ensureAnalyzed(): void {
    const pending = this._pendingAnalyze
    if (!pending) return
    if (this._analyzeTimeout) {
      clearTimeout(this._analyzeTimeout)
    }
    pending()
  }

  /**
   * Recover the edit from the new document text, then apply it.
   *
   * For a caller that holds the new text: a textarea's `value`, an editor's
   * `getValue()`, a CRDT that hands over a materialised document. It is a
   * shared-prefix/shared-suffix diff, compared in blocks (0.04 ms on the 547
   * KB fixture), and the text it is given becomes the model's source as is.
   *
   * That second part makes it the FASTER entry point for a flat string, not
   * the fallback it used to be: {@link applyChange} has to build the new text
   * by concatenation, and the first character read of that ConsString
   * flattens all of it (0.79 ms per keystroke at 547 KB, against 0.33 ms
   * here). Use `applyChange` when there is no resulting text at hand.
   */
  applyTextUpdate(newSource: string, origin: string = 'local'): void {
    if (this._source === newSource) return

    // One forward pass and one backward pass, and that is the whole diff —
    // block-wise rather than char by char (see `commonPrefixSuffix`).
    //
    // There used to be two `startsWith` fast paths in front of this, for "pure
    // append" and "pure delete at the end". They were not shortcuts: both are
    // just this scan with a particular answer, and reaching that answer took a
    // full comparison of the shared prefix — which the general case then
    // repeated from scratch. An edit in the middle of a document paid for the
    // same prefix twice, once to rule out the fast path and once to compute
    // the diff it was going to compute anyway.
    //
    // The two cases still come out right, they are simply not special: an
    // append leaves `start === oldLen` and the backward pass stops on the spot,
    // a delete at the end leaves `start === newLen` and likewise.
    const { prefix: start, suffixStartA: oldEnd, suffixStartB: newEnd } = commonPrefixSuffix(this._source, newSource)

    this.applyChange({ start, end: oldEnd, text: newSource.slice(start, newEnd) }, origin, newSource)

    // The diff computed here is authoritative: `newEnd`/`oldEnd` are the exact
    // boundary in each coordinate system (applyChange derived the same values
    // from the TextChange — this just re-states them and re-attaches, since
    // the range must ride the current root).
    this._lastChangeRange = { start, end: newEnd, endOld: oldEnd }
    this._attachChangeRange(this._redRoot)

    // Overwrite with the flat source from the textarea to prevent
    // deep ConsStrings from accumulating across edits.
    this._source = newSource
  }

  /**
   * Execute operations within a transaction (undoable).
   *
   * Coherence contract: after a `transact` the model's `source`, green tree
   * and red tree all describe the same document. The transaction mutates the
   * red tree, the result is serialized back to text via `exportSource`, and
   * the model rebuilds from that text — parse stays the single source of
   * truth, exactly as in `applyChange`. (The previous implementation swapped
   * `_redRoot` and left `_source`/`_greenRoot` describing the old document,
   * so the next text edit diffed against a source the tree no longer matched.)
   *
   * Because the result is the EXPORT of the whole tree, the whole document
   * comes back in canonical BBCode (`[B]` → `[b]`, `\r\n` → `\n`, synthetic
   * closers), not just the part the operations touched. For edits that must
   * keep the author's text, write ranges instead (`SurgicalEdit[]` through
   * `applyTextUpdate`, as `asFixAllTarget` does).
   *
   * Only `Transaction.APPLICABLE` kinds are carried out; a transaction with
   * any other kind is refused whole.
   *
   * Returns `true` if the document changed.
   */
  transact(operations: Operation[], label?: string): boolean {
    if (!this._redRoot) return false

    const before = this._source
    const tx = new Transaction(operations)
    // All or nothing. A transaction with an operation kind the tree side
    // does not carry out is refused before anything is touched (it used to
    // skip it, normalise the document and report success). One that fails
    // part-way has already changed the live tree, so the tree is rebuilt
    // from the source it still describes.
    if (!tx.canApply()) return false
    const applied = tx.apply(this._redRoot)
    if (!applied) {
      this.rebuild(before)
      return false
    }

    // The transaction mutated the red tree in place, so even a no-op result
    // must go through export + rebuild to restore red/green coherence.
    const after = this.exportSource(applied)
    this.rebuild(after)

    if (after === before) return false
    this.undoManager.push({ before, after }, label ?? tx.getLabel())
    this.emitSimple('transaction_applied', { operations: tx.operations })
    return true
  }

  /**
   * BatchFixer entry — document Fix-All without touching `transact()`.
   *
   * This adapter is the real `FixAllTarget` behind the interface U2 left at
   * interface level: `BatchFixer.fixAll` batches same-`equivalenceKey` fixes
   * and hands each accepted batch to `target.transact` — the sole edit path,
   * one call per pass — then re-reads diagnostics for the next pass (multipass
   * bound `MAX_FIX_ALL_PASSES` with a cycle warning; `project`/`solution`
   * scope throws `UnimplementedError`).
   *
   * Why the batch travels via `applyTextUpdate`, not `transact(Operation[])`:
   * `Transaction` has no text-span operation kind — all thirteen `Operation`
   * kinds address nodes or text objects (`insert_node`, `set_text`, …), so a
   * `SurgicalEdit[]` over source offsets is not expressible as `Operation[]`
   * today. The smallest coherent wiring is one accepted batch rendered with
   * `applyEditsToSource` and applied as a single `applyTextUpdate`, which
   * diffs it to one `TextChange` and runs the incremental pipeline (reparse,
   * events, debounced analysis) exactly as a typed edit would. No new op
   * kind, no `transact()` behavior change.
   *
   * Two behaviors of `transact()` are preserved explicitly because the
   * `applyChange` path does not provide them:
   * - Undo: the adapter pushes a `{ before, after }` snapshot, so Fix-All
   *   stays undoable like any transaction (no-op batches push nothing).
   * - Freshness: `getDiagnostics` flushes the debounced post-edit analysis
   *   first, so every pass decides on the current document's findings.
   */
  asFixAllTarget(): FixAllTarget {
    return {
      getSource: () => this.source,
      getDiagnostics: () => {
        this.ensureAnalyzed()
        return this._diagnostics?.items ?? []
      },
      findNode: (diagnostic) =>
        diagnostic.nodeId ? (this.findNode(diagnostic.nodeId) ?? null) : null,
      transact: (edits) => {
        const before = this.source
        const after = applyEditsToSource(before, edits)
        if (after === before) return
        this.applyTextUpdate(after, 'fix-all')
        this.undoManager.push({ before, after }, 'Fix all')
      },
    }
  }

  /**
   * Document Fix-All: apply every fix sharing one `equivalenceKey` through
   * {@link asFixAllTarget}. See that method for the wiring contract.
   */
  fixAll(equivalenceKey: string, options: FixAllOptions = {}): BatchResult {
    return runFixAll(this.asFixAllTarget(), equivalenceKey, options)
  }

  /**
   * Undo the last transaction.
   *
   * Undo/redo replay *source snapshots*, not stored tree mutations: a rebuild
   * replaces every node id, so a retained `Transaction` could never be
   * re-applied against the current tree — and its `invert()` was only defined
   * for one of the six operation kinds anyway. Text is always replayable.
   */
  undo(): boolean {
    const entry = this.undoManager.undo()
    if (!entry) return false
    this.rebuild(entry.before)
    this.emitSimple('undo_performed')
    return true
  }

  /** An event with nothing to it but what happened, if anyone listens. */
  private emitSimple(type: 'undo_performed' | 'redo_performed' | 'transaction_applied', extra?: object): void {
    if (!this.events.hasListeners(type) && !this.events.recordHistory) return
    this.events.emit({ type, version: this._version, source: this._source, ...extra, timestamp: Date.now() } as DocumentEvent)
  }

  /**
   * Redo the last undone transaction. See `undo` for why this replays text.
   */
  redo(): boolean {
    const entry = this.undoManager.redo()
    if (!entry) return false
    this.rebuild(entry.after)
    this.emitSimple('redo_performed')
    return true
  }

  /**
   * Run semantic analysis on the current tree.
   *
   * Incremental when it can be: if every edit since the last analysis was an
   * incremental reparse that adopted subtrees, only the nodes inside those
   * reparse windows — plus the ones whose document-wide facts the edits moved
   * — are re-validated, and every other node keeps the verdict it already
   * had. The DIAGNOSTICS ARE THE SAME EITHER WAY; the difference is how long
   * it took to arrive at them, and {@link AnalyzeResult.scope} says which
   * route was taken. The differential in `Chars500kAnalysis.test.ts` compares
   * the two, edit by edit, on the real fixture.
   *
   * Falls back to the full pass whenever the window pass declines — no
   * previous pass to build on, the validator set or the token source changed
   * under it, or a validator whose verdicts are not a function of one node
   * (see `Validator.scope`).
   *
   * Asking again with nothing new to analyse is free. When the model has not
   * edited since the last pass and nothing that feeds a verdict changed
   * (validators, tokens, dialect), this returns the previous result — the same
   * object, with the duration that pass originally took. It is the same
   * question about the same document, so there is no second answer to compute.
   * This is what makes `ensureAnalyzed` and repeated diagnostics reads cheap
   * on a large document: the first call pays, the rest are a version compare.
   *
   * "Unchanged" means unchanged THROUGH THE MODEL. `version` is the identity
   * every consumer already caches against (the editor's tree cache, the
   * preview's reconcile); a tree mutated behind the model's back is not
   * observed here either. Mutate by rebuilding or applying the edit through
   * the model, not by editing the red tree it handed out.
   */
  analyze(): AnalyzeResult {
    if (!this._redRoot) {
      throw new Error('Cannot analyze: no document loaded')
    }
    if (this.restoredAnalysis && this.hasRestoredDiagnostics) return this.restoredAnalysis.result
    this.restoredAnalysis = undefined
    if (
      this._lastAnalyzeResult !== null &&
      this._analyzedVersion === this._version &&
      this._analysisWindow === null &&
      !this._analysisWindowBroken &&
      this.semanticAnalyzer.analysisIsCurrent(this._redRoot, this.sourceValue)
    ) {
      return this._lastAnalyzeResult
    }
    const window = this._analysisWindowBroken ? null : this._analysisWindow
    const result =
      (window !== null
        ? this.semanticAnalyzer.analyzeWindow(this._redRoot, this.sourceValue, window)
        : null)
      ?? this.semanticAnalyzer.analyze(this._redRoot, this.sourceValue)
    // Whatever route it took, the tree is now fully analysed and the next
    // edit starts a fresh window on top of this pass.
    this._analysisWindow = null
    this._analysisWindowBroken = false
    this._diagnostics = result.diagnostics

    // Keep the id index out of the retained result: holding it would pin every
    // RedNode of the *previous* tree alive until the next analyze — a leak in
    // all but name, and measured at +1.3 ms per rebuild in GC pressure alone.
    // It is a getter now, so simply not reading it also means never building it.
    this._lastAnalyzeResult = {
      diagnostics: result.diagnostics,
      duration: result.duration,
      nodesAnalyzed: result.nodesAnalyzed,
      scope: result.scope,
      window: result.window,
    }
    this._analyzedVersion = this._version
    if (this.replay) {
      const { before, after } = this.replay
      const revision = this._redRoot.green === before.root.green ? before : after
      if (this._redRoot.redTree === revision.root.redTree) {
        revision.analysis = this.captureRevisionAnalysis(this._redRoot)
      }
    }

    // Attaching diagnostics to nodes used to happen here, and needed an id→node
    // Map of the whole document to do it — a second full walk plus 1736
    // `Map.set` calls, 23% of `analyze()`. The analyzer attaches them during
    // its own walk instead: it has the node in hand at the moment the
    // diagnostic is produced, so both the index and the walk that built it were
    // solving a problem created by separating the two steps.

    return this._lastAnalyzeResult
  }

  get hasRestoredDiagnostics(): boolean {
    return this.restoredAnalysis !== undefined && this._analyzedVersion === this._version &&
      this.semanticAnalyzer.revisionDiagnosticsAreCurrent(this.restoredAnalysis.state)
  }

  private captureRevisionAnalysis(root: RedNode): SavedRevisionAnalysis | undefined {
    if (this._analyzedVersion !== this._version || !this._lastAnalyzeResult) return
    if (this.hasRestoredDiagnostics) return this.restoredAnalysis
    const state = this.semanticAnalyzer.captureRevisionDiagnostics(root)
    if (state) return { state, result: this._lastAnalyzeResult }
  }

  /**
   * Find a node by its ID.
   */
  findNode(id: NodeId): RedNode | null {
    return this._redRoot?.findById(id) ?? null
  }

  /**
   * Parse `source` with this document's dialect and pairing, without touching
   * the document.
   *
   * Commands use it to decide whether inserted content is block-level, and
   * that answer depends on how THIS document reads tags. Exposing the same
   * parser keeps the decision here instead of making every host build a
   * throwaway model with the right options.
   */
  parseSource(source: string): RedNode {
    return this.buildRedFromGreen(this.parseToGreen(source))
  }

  /**
   * Query the document tree.
   */
  query(q: Query): QueryResult {
    if (!this._redRoot) {
      return { matches: [], total: 0, time: 0 }
    }
    return this.queryEngine.execute(q, this._redRoot)
  }

  /**
   * Register a semantic validator.
   */
  registerValidator(validator: Validator): void {
    this.semanticAnalyzer.register(validator)
  }

  // ── Serialization ──

  /**
   * Get the current document as a DocumentNode tree.
   */
  toDocumentNode(): DocumentNode | null {
    return this._redRoot?.toDocumentNode() ?? null
  }

  /**
   * Get the current source text.
   */
  toString(): string {
    return this._source
  }

  // ── Internal ──

  /**
   * Parse source text to a GreenNode tree.
   * Override this for language-specific parsing.
   *
   * `options.normalizeParagraphs === false` means the text is the inner span
   * of a container rather than a whole document, and root-level grouping must
   * be skipped. Languages without such grouping can ignore it.
   */
  protected parseToGreen(source: string, options?: ReparseParseOptions): GreenNode {
    // Default: use the TreeBuilder
    // Language-specific overrides (BBCodeParser) will provide
    // proper tag-aware parsing.
    return this.treeBuilder.build(
      new ArrayTokenStream([]),
    ).green
  }

  /**
   * Build a RedNode tree from a GreenNode.
   */
  protected buildRedFromGreen(green: GreenNode, _deferWide = false): RedNode {
    return this.treeBuilder.buildRed(green)
  }

  /**
   * Build a red tree for `green`, reusing subtrees of `oldRed` where the green
   * is shared by reference. The base model has no reuse-aware builder, so it
   * falls back to a full build; language models override this
   * (BBCodeDocumentModel uses `greenToRedNodeReusing`).
   */
  protected buildRedFromGreenReusing(
    green: GreenNode,
    oldRed: RedNode,
    stats?: { adopted: number },
  ): RedNode {
    return this.buildRedFromGreen(green)
  }

  /**
   * Serialize a red tree back to source text. `transact`/`undo`/`redo` rebuild
   * from this text to keep source, green and red coherent.
   *
   * The base model has no syntax to serialize to, so this throws; language
   * models override it (BBCodeDocumentModel uses the BBCodeExporter).
   * Failing loudly here beats the alternative: silently desynchronizing the
   * model's three representations.
   */
  protected exportSource(root: RedNode): string {
    throw new Error(
      `DocumentModel.exportSource is not implemented for language '${this._language}' — ` +
        'override it in the language-specific model to enable transact/undo/redo',
    )
  }
}
