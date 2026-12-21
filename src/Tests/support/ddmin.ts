/**
 * Quasar vNext — Zeller Delta Debugging (`ddmin`) Auto-Minimizer
 *
 * Shrinks any large failing BBCode document (e.g. a 15 KB userpage) down to a
 * 1-minimal counterexample (typically 1-3 lines) while preserving the exact
 * failure predicate.
 */

export interface MinimizeOptions {
  /** Maximum oracle evaluations across all phases. Default: 400. */
  readonly maxEvaluations?: number
  /** Run final character-level polish when reduced below this UTF-16 length. Default: 120. */
  readonly charPolishMaxLen?: number
}

export interface MinimizeResult {
  readonly minimized: string
  readonly originalLength: number
  readonly minimizedLength: number
  readonly evaluations: number
  readonly elapsedMs: number
}

/**
 * Classic Zeller `ddmin` over an arbitrary token sequence (async-capable).
 * Assumes `test(items)` is already true; returns a 1-minimal subsequence.
 */
export async function ddminAsync<T>(
  items: readonly T[],
  test: (candidate: readonly T[]) => Promise<boolean> | boolean,
  budget: { remaining: number; count: number },
): Promise<T[]> {
  let current = [...items]
  let n = 2

  while (current.length >= 2 && budget.remaining > 0) {
    const chunkSize = Math.ceil(current.length / n)
    let reduced = false

    // 1. Try keeping a single chunk (aggressive binary-like reduction).
    for (let i = 0; i < current.length && budget.remaining > 0; i += chunkSize) {
      const subset = current.slice(i, i + chunkSize)
      if (subset.length === current.length) continue
      budget.remaining--
      budget.count++
      if (await test(subset)) {
        current = subset
        n = 2
        reduced = true
        break
      }
    }
    if (reduced) continue

    // 2. Try removing a single chunk (complement).
    for (let i = 0; i < current.length && budget.remaining > 0; i += chunkSize) {
      const complement = [...current.slice(0, i), ...current.slice(i + chunkSize)]
      if (complement.length === 0) continue
      budget.remaining--
      budget.count++
      if (await test(complement)) {
        current = complement
        n = Math.max(n - 1, 2)
        reduced = true
        break
      }
    }
    if (reduced) continue

    // 3. Increase granularity up to individual elements.
    if (n >= current.length) break
    n = Math.min(current.length, n * 2)
  }

  return current
}

/** Split BBCode into tag tokens `[...]` and interstitial text/newline pieces. */
export function tokenizeBBCodeForMinimize(source: string): string[] {
  const tokens: string[] = []
  const RE = /\[[^\[\]\r\n]*\]|\r?\n|[^\[\]\r\n]+/g
  let m: RegExpExecArray | null
  while ((m = RE.exec(source)) !== null) {
    tokens.push(m[0])
  }
  return tokens
}

/**
 * Three-stage BBCode minimizer:
 *   1. Line-level `ddmin` (collapses hundreds of lines to 1-4 lines)
 *   2. Tag/segment-level `ddmin` (removes unrelated tags and prose chunks)
 *   3. Character-level polish for compact repros (`<= charPolishMaxLen`)
 */
export async function minimizeBBCode(
  source: string,
  test: (candidate: string) => Promise<boolean> | boolean,
  options?: MinimizeOptions,
): Promise<MinimizeResult> {
  const t0 = performance.now()
  const budget = { remaining: options?.maxEvaluations ?? 400, count: 0 }
  const charPolishMaxLen = options?.charPolishMaxLen ?? 120

  // Verify the initial input actually satisfies the predicate.
  budget.remaining--
  budget.count++
  if (!(await test(source))) {
    return {
      minimized: source,
      originalLength: source.length,
      minimizedLength: source.length,
      evaluations: budget.count,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    }
  }

  let best = source

  // Stage 1: Line-level ddmin
  const lines = best.split('\n')
  if (lines.length > 1 && budget.remaining > 0) {
    const kept = await ddminAsync(lines, (c) => test(c.join('\n')), budget)
    best = kept.join('\n')
  }

  // Stage 2: Tag & text segment ddmin
  const tokens = tokenizeBBCodeForMinimize(best)
  if (tokens.length > 1 && budget.remaining > 0) {
    const kept = await ddminAsync(tokens, (c) => test(c.join('')), budget)
    best = kept.join('')
  }

  // Stage 3: Character-level polish on compact repros
  if (best.length > 1 && best.length <= charPolishMaxLen && budget.remaining > 0) {
    const chars = [...best]
    const kept = await ddminAsync(chars, (c) => test(c.join('')), budget)
    best = kept.join('')
  }

  return {
    minimized: best,
    originalLength: source.length,
    minimizedLength: best.length,
    evaluations: budget.count,
    elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
  }
}
