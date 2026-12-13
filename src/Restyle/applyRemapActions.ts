export interface RemapAction {
  readonly kind: 'recolor' | 'regradient' | 'resymbol' | 'reseparator'
  readonly payload: {
    /** Source span to overwrite. */
    readonly range: { readonly start: number; readonly end: number }
    /** Literal text to write in its place. */
    readonly replacement: string
    /** What is there now, for previewing the change. */
    readonly from: string
    /** What it becomes. */
    readonly to: string
    readonly confidence: number
    readonly recommended: boolean
    /** On `recolor`: whether the tag belonged to a detected gradient. Always true on `regradient`. */
    readonly gradient?: boolean
    /**
     * Only on `regradient`: the stops before and after, aligned by index, with
     * the position each sits at — enough to draw both ramps side by side.
     */
    readonly stops?: {
      readonly from: readonly string[]
      readonly to: readonly string[]
      readonly positions: readonly number[]
    }
  }
}

/**
 * Apply a remap plan to source text in one pass.
 *
 * The obvious loop — splice once per action, last range first — is correct and
 * quadratic in the wrong direction: every splice copies the whole document.
 * A style-heavy page has thousands of colour actions, so a 250 KB page with
 * 4 000 actions copies roughly a billion characters (~half a second). Walking
 * forward once and joining the untouched spans is linear and turns that into a
 * few milliseconds. This is the same shape as `applyEditsToSource`, which is
 * the general form; this one avoids materialising a second array of edits.
 *
 * Overlapping actions are skipped rather than interleaved: a plan should not
 * contain them, and a caller passing an arbitrary subset gets the same
 * "first in reading order wins" contract as the segment preview.
 */
export function applyRemapActions(
  source: string,
  actions: readonly RemapAction[],
): string {
  if (actions.length === 0) return source

  let ordered: readonly RemapAction[] = actions
  for (let i = 1; i < actions.length; i++) {
    if (actions[i].payload.range.start < actions[i - 1].payload.range.start) {
      ordered = [...actions].sort(
        (a, b) => a.payload.range.start - b.payload.range.start ||
          a.payload.range.end - b.payload.range.end,
      )
      break
    }
  }

  const segments: string[] = []
  let cursor = 0

  for (const action of ordered) {
    const { start, end } = action.payload.range
    if (start < cursor) continue
    if (start > cursor) segments.push(source.slice(cursor, start))
    if (action.payload.replacement !== '') segments.push(action.payload.replacement)
    cursor = end
  }

  if (cursor < source.length) segments.push(source.slice(cursor))
  return segments.join('')
}
