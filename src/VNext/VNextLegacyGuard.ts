/**
 * Quasar vNext — Phase 6C.4: Development Legacy-Access Guard
 *
 * Detects accidental invocations of legacy syntax APIs (`CompatRedView`,
 * `FlatSyntaxArena`, `GreenNode`/`RedNode` scratch parses, `QuasarEngineService.parse`,
 * etc.) while Quasar vNext is active.
 *
 * Zero overhead when disabled (`mode === 'off'`).
 */

import { resolveConfiguredEngineBackend } from './backendContract'
import {
  VNEXT_ENGINE_VERSION,
  classifyLegacyApiCode,
  emitVNextTelemetry,
  getVNextTelemetryCounters,
} from './VNextTelemetry'

export type LegacyGuardMode = 'off' | 'record' | 'warn' | 'throw'

export interface LegacyAccessRecord {
  readonly api: string
  readonly detail?: string
  readonly timestamp: number
  readonly stack?: string
}

export class VNextLegacyAccessError extends Error {
  readonly api: string
  readonly detail?: string

  constructor(api: string, detail?: string) {
    super(
      detail
        ? `[vNext Legacy Guard] Accidental legacy API access while vNext is active: ${api} (${detail})`
        : `[vNext Legacy Guard] Accidental legacy API access while vNext is active: ${api}`,
    )
    this.name = 'VNextLegacyAccessError'
    this.api = api
    this.detail = detail
  }
}

const MAX_RECORDS = 500

function resolveInitialGuardMode(): LegacyGuardMode {
  if (typeof window !== 'undefined') {
    try {
      const param = new URLSearchParams(window.location.search).get('vnextLegacyGuard')
      if (param === 'off' || param === 'record' || param === 'warn' || param === 'throw') {
        return param
      }
    } catch { /* ignore */ }
  }
  if (
    typeof process !== 'undefined' &&
    process.env?.NODE_ENV === 'development' &&
    resolveConfiguredEngineBackend() === 'vnext'
  ) {
    return 'throw'
  }
  return 'off'
}

let guardMode: LegacyGuardMode = resolveInitialGuardMode()
let suppressionDepth = 0
const records: LegacyAccessRecord[] = []

export function setVNextLegacyGuardMode(mode: LegacyGuardMode): void {
  guardMode = mode
  exposeGlobalDebugHandle()
}

export function getVNextLegacyGuardMode(): LegacyGuardMode {
  return guardMode
}

export function isVNextLegacyGuardActive(): boolean {
  return guardMode !== 'off' && suppressionDepth === 0
}

export function resetVNextLegacyAccessLog(): void {
  records.length = 0
}

export function getVNextLegacyAccessLog(): readonly LegacyAccessRecord[] {
  return records
}

export function withLegacyGuardSuppressed<T>(fn: () => T): T {
  suppressionDepth++
  try {
    return fn()
  } finally {
    suppressionDepth--
  }
}

export function recordLegacyAccess(api: string, detail?: string): void {
  if (guardMode === 'off' || suppressionDepth > 0) return
  const stack = new Error().stack?.split('\n').slice(2, 8).join('\n')
  if (records.length < MAX_RECORDS) {
    records.push({
      api,
      detail,
      timestamp: Date.now(),
      stack,
    })
  }
  const c = getVNextTelemetryCounters()
  emitVNextTelemetry({
    kind: 'fallback_or_error',
    engineVersion: VNEXT_ENGINE_VERSION,
    backend: 'vnext',
    timestampMs: Date.now(),
    surface: 'ide',
    code: 'legacy_guard_hit',
    apiCode: classifyLegacyApiCode(api),
    totalOps: c.totalOps + 1,
    errorCount: c.legacyGuardHits + 1,
  })
  if (guardMode === 'warn') {
    console.warn(`[vNext Legacy Guard] ${api}${detail ? ` (${detail})` : ''}`, stack ?? '')
  } else if (guardMode === 'throw') {
    throw new VNextLegacyAccessError(api, detail)
  }
}

function exposeGlobalDebugHandle(): void {
  const g = globalThis as Record<string, unknown>
  if (!g.__MILI_VNEXT_GUARD__) {
    g.__MILI_VNEXT_GUARD__ = {
      getMode: getVNextLegacyGuardMode,
      setMode: setVNextLegacyGuardMode,
      getEntries: () => [...records],
      count: () => records.length,
      reset: resetVNextLegacyAccessLog,
    }
  }
}

exposeGlobalDebugHandle()
