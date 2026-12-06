/**
 * Quasar vNext — Phase 6D.0 Privacy-Preserving Telemetry Contract
 *
 * Pure TypeScript, closed-enum, runtime-validated telemetry specification.
 *
 * Hard Privacy Invariant:
 *   NEVER collects or transmits document source text, BBCode snippets,
 *   tag arguments, URLs, filenames, titles, usernames, or raw stack traces.
 *   Every event is validated at runtime against closed enum sets and strict
 *   key allowlists before reaching any sink.
 */

export const VNEXT_ENGINE_VERSION = '6d.0-rc1' as const

export const TELEMETRY_BACKENDS = new Set(['vnext', 'aporhelion'] as const)
export type VNextTelemetryBackend = 'vnext' | 'aporhelion'

export const DOC_SIZE_BUCKETS = new Set([
  'xs_lt_4k',
  'sm_4k_32k',
  'md_32k_128k',
  'lg_128k_512k',
  'xl_gt_512k',
] as const)
export type VNextDocSizeBucket =
  | 'xs_lt_4k'
  | 'sm_4k_32k'
  | 'md_32k_128k'
  | 'lg_128k_512k'
  | 'xl_gt_512k'

export const BROWSER_FAMILIES = new Set([
  'chromium',
  'firefox',
  'webkit',
  'node',
  'unknown',
] as const)
export type VNextBrowserFamily = 'chromium' | 'firefox' | 'webkit' | 'node' | 'unknown'

export const EDIT_SURFACES = new Set([
  'ide',
  'folio',
  'canvas',
  'preview',
  'persistence',
  'language',
] as const)
export type VNextEditSurface = 'ide' | 'folio' | 'canvas' | 'preview' | 'persistence' | 'language'

export const REPAIR_TYPES = new Set([
  'none',
  'osu_bounded',
  'unclosed_tag',
  'orphan_close',
  'size_cap',
] as const)
export type VNextRepairType = 'none' | 'osu_bounded' | 'unclosed_tag' | 'orphan_close' | 'size_cap'

export const BOOT_SOURCES = new Set(['default', 'url', 'flag', 'rollback'] as const)
export type VNextBootSource = 'default' | 'url' | 'flag' | 'rollback'

export const PERSISTENCE_OPS = new Set(['save', 'load', 'gc'] as const)
export type VNextPersistenceOp = 'save' | 'load' | 'gc'

export const PERSISTENCE_OUTCOMES = new Set([
  'ok',
  'aborted',
  'corrupted_rebuilt',
  'skipped_no_cross_tab_lock',
  'error',
] as const)
export type VNextPersistenceOutcome =
  | 'ok'
  | 'aborted'
  | 'corrupted_rebuilt'
  | 'skipped_no_cross_tab_lock'
  | 'error'

export const LOCK_MODES = new Set(['web_locks', 'in_process_fallback'] as const)
export type VNextLockMode = 'web_locks' | 'in_process_fallback'

export const LEGACY_API_CODES = new Set([
  'BBCodeDocumentModel',
  'CompatRedView',
  'FlatSyntaxArena',
  'GreenNode',
  'RedNode',
  'HTMLRenderer',
  'other',
] as const)
export type VNextLegacyApiCode =
  | 'BBCodeDocumentModel'
  | 'CompatRedView'
  | 'FlatSyntaxArena'
  | 'GreenNode'
  | 'RedNode'
  | 'HTMLRenderer'
  | 'other'

export const FALLBACK_ERROR_CODES = new Set([
  'legacy_guard_hit',
  'web_locks_security_fallback',
  'gc_skipped_no_cross_tab_lock',
  'error_boundary',
  'manual_rollback',
] as const)
export type VNextFallbackErrorCode =
  | 'legacy_guard_hit'
  | 'web_locks_security_fallback'
  | 'gc_skipped_no_cross_tab_lock'
  | 'error_boundary'
  | 'manual_rollback'

export const SESSION_DURATION_BUCKETS = new Set([
  'lt_1m',
  '1m_10m',
  '10m_60m',
  'gt_60m',
] as const)
export type VNextSessionDurationBucket = 'lt_1m' | '1m_10m' | '10m_60m' | 'gt_60m'

interface VNextTelemetryBase {
  readonly engineVersion: string
  readonly backend: VNextTelemetryBackend
  readonly timestampMs: number
}

export type VNextTelemetryEvent =
  | (VNextTelemetryBase & {
      readonly kind: 'engine_boot'
      readonly source: VNextBootSource
      readonly browserFamily: VNextBrowserFamily
      readonly webLocksAvailable: boolean
    })
  | (VNextTelemetryBase & {
      readonly kind: 'edit_latency'
      readonly surface: VNextEditSurface
      readonly sizeBucket: VNextDocSizeBucket
      readonly repairType: VNextRepairType
      readonly parseMs: number
      readonly renderMs: number
      readonly totalOps: number
    })
  | (VNextTelemetryBase & {
      readonly kind: 'memory_sample'
      readonly sizeBucket: VNextDocSizeBucket
      readonly usedJsHeapBytes: number | null
      readonly liveChunks: number
    })
  | (VNextTelemetryBase & {
      readonly kind: 'persistence_op'
      readonly op: VNextPersistenceOp
      readonly outcome: VNextPersistenceOutcome
      readonly lockMode: VNextLockMode
      readonly durationMs: number
      readonly totalOps: number
      readonly errorCount: number
      readonly abortedCount: number
      readonly fallbackCount: number
      readonly chunksWritten: number
      readonly chunksSkipped: number
    })
  | (VNextTelemetryBase & {
      readonly kind: 'fallback_or_error'
      readonly surface: VNextEditSurface
      readonly code: VNextFallbackErrorCode
      readonly apiCode: VNextLegacyApiCode | null
      readonly totalOps: number
      readonly errorCount: number
    })
  | (VNextTelemetryBase & {
      readonly kind: 'session_summary'
      readonly browserFamily: VNextBrowserFamily
      readonly durationBucket: VNextSessionDurationBucket
      readonly sizeBucket: VNextDocSizeBucket
      readonly editCount: number
      readonly modeSwitchCount: number
      readonly errorCount: number
      readonly fallbackCount: number
      readonly totalOps: number
    })

export type VNextTelemetrySink = (event: VNextTelemetryEvent) => void

export function classifyDocSizeBucket(utf16Length: number): VNextDocSizeBucket {
  if (utf16Length < 4_096) return 'xs_lt_4k'
  if (utf16Length < 32_768) return 'sm_4k_32k'
  if (utf16Length < 131_072) return 'md_32k_128k'
  if (utf16Length < 524_288) return 'lg_128k_512k'
  return 'xl_gt_512k'
}

export function classifyLegacyApiCode(rawApi: string): VNextLegacyApiCode {
  if (rawApi.startsWith('BBCodeDocumentModel')) return 'BBCodeDocumentModel'
  if (rawApi.startsWith('CompatRedView')) return 'CompatRedView'
  if (rawApi.startsWith('FlatSyntaxArena')) return 'FlatSyntaxArena'
  if (rawApi.startsWith('GreenNode')) return 'GreenNode'
  if (rawApi.startsWith('RedNode')) return 'RedNode'
  if (rawApi.startsWith('HTMLRenderer')) return 'HTMLRenderer'
  return 'other'
}

export function detectBrowserFamily(): VNextBrowserFamily {
  if (typeof navigator === 'undefined') return 'node'
  const ua = navigator.userAgent || ''
  if (/Firefox\//i.test(ua)) return 'firefox'
  if (/Chrome\/|Chromium\/|Edg\//i.test(ua)) return 'chromium'
  if (/Safari\//i.test(ua)) return 'webkit'
  return 'unknown'
}

function isNonNegativeFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

function hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false
  }
  return true
}

const KEYS_ENGINE_BOOT = new Set(['kind', 'engineVersion', 'backend', 'timestampMs', 'source', 'browserFamily', 'webLocksAvailable'])
const KEYS_EDIT_LATENCY = new Set(['kind', 'engineVersion', 'backend', 'timestampMs', 'surface', 'sizeBucket', 'repairType', 'parseMs', 'renderMs', 'totalOps'])
const KEYS_MEMORY_SAMPLE = new Set(['kind', 'engineVersion', 'backend', 'timestampMs', 'sizeBucket', 'usedJsHeapBytes', 'liveChunks'])
const KEYS_PERSISTENCE_OP = new Set(['kind', 'engineVersion', 'backend', 'timestampMs', 'op', 'outcome', 'lockMode', 'durationMs', 'totalOps', 'errorCount', 'abortedCount', 'fallbackCount', 'chunksWritten', 'chunksSkipped'])
const KEYS_FALLBACK_ERROR = new Set(['kind', 'engineVersion', 'backend', 'timestampMs', 'surface', 'code', 'apiCode', 'totalOps', 'errorCount'])
const KEYS_SESSION_SUMMARY = new Set(['kind', 'engineVersion', 'backend', 'timestampMs', 'browserFamily', 'durationBucket', 'sizeBucket', 'editCount', 'modeSwitchCount', 'errorCount', 'fallbackCount', 'totalOps'])

/**
 * Strict runtime validator for `VNextTelemetryEvent`.
 * Rejects any unknown fields, non-enum strings, NaN/Infinity/negative numbers,
 * or malformed payloads so private user content can never leak through telemetry.
 */
export function validateVNextTelemetryEvent(input: unknown): VNextTelemetryEvent | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const e = input as Record<string, unknown>

  if (typeof e.engineVersion !== 'string' || !/^[0-9a-zA-Z._-]{1,24}$/.test(e.engineVersion)) return null
  if (!TELEMETRY_BACKENDS.has(e.backend as VNextTelemetryBackend)) return null
  if (!isNonNegativeFinite(e.timestampMs)) return null

  switch (e.kind) {
    case 'engine_boot':
      if (!hasOnlyAllowedKeys(e, KEYS_ENGINE_BOOT)) return null
      if (!BOOT_SOURCES.has(e.source as VNextBootSource)) return null
      if (!BROWSER_FAMILIES.has(e.browserFamily as VNextBrowserFamily)) return null
      if (typeof e.webLocksAvailable !== 'boolean') return null
      return e as unknown as VNextTelemetryEvent

    case 'edit_latency':
      if (!hasOnlyAllowedKeys(e, KEYS_EDIT_LATENCY)) return null
      if (!EDIT_SURFACES.has(e.surface as VNextEditSurface)) return null
      if (!DOC_SIZE_BUCKETS.has(e.sizeBucket as VNextDocSizeBucket)) return null
      if (!REPAIR_TYPES.has(e.repairType as VNextRepairType)) return null
      if (!isNonNegativeFinite(e.parseMs) || !isNonNegativeFinite(e.renderMs) || !isNonNegativeFinite(e.totalOps)) return null
      return e as unknown as VNextTelemetryEvent

    case 'memory_sample':
      if (!hasOnlyAllowedKeys(e, KEYS_MEMORY_SAMPLE)) return null
      if (!DOC_SIZE_BUCKETS.has(e.sizeBucket as VNextDocSizeBucket)) return null
      if (e.usedJsHeapBytes !== null && !isNonNegativeFinite(e.usedJsHeapBytes)) return null
      if (!isNonNegativeFinite(e.liveChunks)) return null
      return e as unknown as VNextTelemetryEvent

    case 'persistence_op':
      if (!hasOnlyAllowedKeys(e, KEYS_PERSISTENCE_OP)) return null
      if (!PERSISTENCE_OPS.has(e.op as VNextPersistenceOp)) return null
      if (!PERSISTENCE_OUTCOMES.has(e.outcome as VNextPersistenceOutcome)) return null
      if (!LOCK_MODES.has(e.lockMode as VNextLockMode)) return null
      if (
        !isNonNegativeFinite(e.durationMs) ||
        !isNonNegativeFinite(e.totalOps) ||
        !isNonNegativeFinite(e.errorCount) ||
        !isNonNegativeFinite(e.abortedCount) ||
        !isNonNegativeFinite(e.fallbackCount) ||
        !isNonNegativeFinite(e.chunksWritten) ||
        !isNonNegativeFinite(e.chunksSkipped)
      ) {
        return null
      }
      return e as unknown as VNextTelemetryEvent

    case 'fallback_or_error':
      if (!hasOnlyAllowedKeys(e, KEYS_FALLBACK_ERROR)) return null
      if (!EDIT_SURFACES.has(e.surface as VNextEditSurface)) return null
      if (!FALLBACK_ERROR_CODES.has(e.code as VNextFallbackErrorCode)) return null
      if (e.apiCode !== null && !LEGACY_API_CODES.has(e.apiCode as VNextLegacyApiCode)) return null
      if (!isNonNegativeFinite(e.totalOps) || !isNonNegativeFinite(e.errorCount)) return null
      return e as unknown as VNextTelemetryEvent

    case 'session_summary':
      if (!hasOnlyAllowedKeys(e, KEYS_SESSION_SUMMARY)) return null
      if (!BROWSER_FAMILIES.has(e.browserFamily as VNextBrowserFamily)) return null
      if (!SESSION_DURATION_BUCKETS.has(e.durationBucket as VNextSessionDurationBucket)) return null
      if (!DOC_SIZE_BUCKETS.has(e.sizeBucket as VNextDocSizeBucket)) return null
      if (
        !isNonNegativeFinite(e.editCount) ||
        !isNonNegativeFinite(e.modeSwitchCount) ||
        !isNonNegativeFinite(e.errorCount) ||
        !isNonNegativeFinite(e.fallbackCount) ||
        !isNonNegativeFinite(e.totalOps)
      ) {
        return null
      }
      return e as unknown as VNextTelemetryEvent

    default:
      return null
  }
}

let activeSink: VNextTelemetrySink | null = null
let rejectedCount = 0

export interface VNextTelemetryCounters {
  readonly totalOps: number
  readonly persistenceOps: number
  readonly persistenceErrors: number
  readonly persistenceAborts: number
  readonly lockFallbacks: number
  readonly legacyGuardHits: number
  readonly rejectedEvents: number
}

let counters = {
  totalOps: 0,
  persistenceOps: 0,
  persistenceErrors: 0,
  persistenceAborts: 0,
  lockFallbacks: 0,
  legacyGuardHits: 0,
}

export function setVNextTelemetrySink(sink: VNextTelemetrySink | null): void {
  activeSink = sink
}

export function resetVNextTelemetryCounters(): void {
  counters = {
    totalOps: 0,
    persistenceOps: 0,
    persistenceErrors: 0,
    persistenceAborts: 0,
    lockFallbacks: 0,
    legacyGuardHits: 0,
  }
  rejectedCount = 0
}

export function getVNextTelemetryCounters(): VNextTelemetryCounters {
  return { ...counters, rejectedEvents: rejectedCount }
}

/**
 * Validate and emit a privacy-preserving telemetry event.
 * Returns `true` if valid and dispatched (or accepted with no-op sink), `false` if rejected.
 */
export function emitVNextTelemetry(event: VNextTelemetryEvent): boolean {
  const valid = validateVNextTelemetryEvent(event)
  if (!valid) {
    rejectedCount++
    return false
  }
  counters.totalOps++
  if (valid.kind === 'persistence_op') {
    counters.persistenceOps++
    if (valid.outcome === 'error' || valid.outcome === 'corrupted_rebuilt') counters.persistenceErrors++
    if (valid.outcome === 'aborted') counters.persistenceAborts++
    if (valid.lockMode === 'in_process_fallback') counters.lockFallbacks++
  } else if (valid.kind === 'fallback_or_error') {
    if (valid.code === 'legacy_guard_hit') counters.legacyGuardHits++
    if (valid.code === 'web_locks_security_fallback') counters.lockFallbacks++
  }
  if (activeSink) {
    try {
      activeSink(valid)
    } catch {
      // Telemetry sinks must never disrupt editor operations.
    }
  }
  return true
}

/**
 * Transportable aggregated telemetry batch (zero double-counting).
 * Aggregates validated events by backend and kind, computing exact
 * denominators from logical operation counts rather than raw event counts.
 */
export interface VNextTelemetryBatchSummary {
  readonly engineVersion: string
  readonly backend: VNextTelemetryBackend
  readonly flushedAtMs: number
  readonly totalLogicalOps: number
  readonly persistence: {
    readonly totalOps: number
    readonly okCount: number
    readonly errorCount: number
    readonly abortedCount: number
    readonly skippedNoLockCount: number
    readonly fallbackCount: number
  }
  readonly edits: {
    readonly totalOps: number
    readonly parseMsSum: number
    readonly renderMsSum: number
  }
  readonly fallbacks: {
    readonly legacyGuardHits: number
    readonly errorBoundaries: number
    readonly manualRollbacks: number
  }
  readonly rejectedCount: number
}

export class VNextTelemetryAggregator {
  private readonly events: VNextTelemetryEvent[] = []
  private rejected = 0

  record(input: unknown): boolean {
    const valid = validateVNextTelemetryEvent(input)
    if (!valid) {
      this.rejected++
      return false
    }
    this.events.push(valid)
    return true
  }

  flush(transport?: (batches: readonly VNextTelemetryBatchSummary[]) => void): readonly VNextTelemetryBatchSummary[] {
    const byBackend = new Map<VNextTelemetryBackend, VNextTelemetryEvent[]>()
    for (const ev of this.events) {
      let arr = byBackend.get(ev.backend)
      if (!arr) {
        arr = []
        byBackend.set(ev.backend, arr)
      }
      arr.push(ev)
    }
    const now = Date.now()
    const summaries: VNextTelemetryBatchSummary[] = []
    for (const [backend, list] of byBackend.entries()) {
      let totalLogicalOps = 0
      let pTotal = 0, pOk = 0, pErr = 0, pAbort = 0, pSkipped = 0, pFallback = 0
      let eTotal = 0, eParse = 0, eRender = 0
      let legacyHits = 0, errBounds = 0, rollbacks = 0
      for (const ev of list) {
        if (ev.kind === 'persistence_op') {
          totalLogicalOps++
          pTotal++
          if (ev.outcome === 'ok') pOk++
          else if (ev.outcome === 'aborted') pAbort++
          else if (ev.outcome === 'skipped_no_cross_tab_lock') pSkipped++
          else pErr++
          if (ev.lockMode === 'in_process_fallback') pFallback++
        } else if (ev.kind === 'edit_latency') {
          totalLogicalOps++
          eTotal++
          eParse += ev.parseMs
          eRender += ev.renderMs
        } else if (ev.kind === 'fallback_or_error') {
          totalLogicalOps++
          if (ev.code === 'legacy_guard_hit') legacyHits++
          else if (ev.code === 'error_boundary') errBounds++
          else if (ev.code === 'manual_rollback') rollbacks++
        } else if (ev.kind === 'engine_boot') {
          totalLogicalOps++
        }
      }
      summaries.push({
        engineVersion: VNEXT_ENGINE_VERSION,
        backend,
        flushedAtMs: now,
        totalLogicalOps,
        persistence: {
          totalOps: pTotal,
          okCount: pOk,
          errorCount: pErr,
          abortedCount: pAbort,
          skippedNoLockCount: pSkipped,
          fallbackCount: pFallback,
        },
        edits: { totalOps: eTotal, parseMsSum: eParse, renderMsSum: eRender },
        fallbacks: { legacyGuardHits: legacyHits, errorBoundaries: errBounds, manualRollbacks: rollbacks },
        rejectedCount: this.rejected,
      })
    }
    this.events.length = 0
    this.rejected = 0
    if (transport && summaries.length > 0) {
      try {
        transport(summaries)
      } catch {
        // Transport failures must never disrupt editing.
      }
    }
    return summaries
  }
}
