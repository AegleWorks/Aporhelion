// From the workspace root:
// node --expose-gc --import tsx packages/quasar/scripts/bench/tag-balance.mts 1000000 /path/to/baseline/quasar/src
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { VNextSyntaxBackend } from '../../src/VNext/VNextSyntaxBackend'
import type { VNextDiagnostic } from '../../src/VNext/VNextDiagnostics'

const [size, baselineSrc] = process.argv.slice(2)
const count = Number(size)
assert(Number.isSafeInteger(count) && count >= 100)
assert(baselineSrc)
const { VNextDiagnosticsOverlay: Baseline } = await import(
  pathToFileURL(resolve(baselineSrc, 'VNext', 'VNextDiagnostics.ts')).href
)

const unit = '[b][i]x[/b][/i]\n'
const source = unit.repeat(count)
const intervals = Array.from({ length: 100 }, (_, i) => {
  const start = Math.floor((i + 0.5) * count / 100) * unit.length + 3
  return { start, end: start + 1 }
})
function time<T>(run: () => T): { result: T; ms: number } {
  const start = performance.now()
  const result = run()
  return { result, ms: performance.now() - start }
}
function select(diagnostics: readonly VNextDiagnostic[], range: typeof intervals[number]) {
  return diagnostics.filter(d => d.start < range.end && d.end > range.start &&
    (d.code === 'crossed-tags' || d.code === 'unclosed-tag'))
}
function verify(item: VNextDiagnostic, start: number) {
  assert.equal(item.start, start)
  assert.equal(item.related?.[0].start, start + 8)
}

for (let i = 0; i < 3; i++) {
  const warm = VNextSyntaxBackend.open(unit.repeat(100))
  new Baseline().analyze(warm.store.current)
  warm.tagBalanceDiagnostics({ start: 3, end: 4 })
  warm.store.diagnostics()
}
globalThis.gc?.()
const { result: backend, ms: parseMs } = time(() => VNextSyntaxBackend.open(source))
globalThis.gc?.()
const { result: old, ms: oldFullMs } = time(() => new Baseline().analyze(backend.store.current).diagnostics)
assert.equal(old.length, count)
globalThis.gc?.()
const { result: first, ms: firstRangeMs } = time(() => backend.tagBalanceDiagnostics(intervals[0]))
assert.equal(first.length, 1)
verify(first[0], intervals[0].start)

for (const range of intervals) assert.deepEqual(backend.tagBalanceDiagnostics(range), select(old, range))
const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]
function sampleRanges(read: (range: typeof intervals[number]) => readonly VNextDiagnostic[], rounds: number) {
  const batch = () => {
    let checksum = 0
    for (let i = 0; i < rounds; i++) {
      for (const range of intervals) checksum += read(range)[0].related![0].start
    }
    return checksum
  }
  const expected = rounds * intervals.reduce((sum, range) => sum + range.start + 8, 0)
  return median(Array.from({ length: 5 }, () => {
    const { result, ms } = time(batch)
    assert.equal(result, expected)
    return ms / (intervals.length * rounds)
  }))
}
const filterMs = sampleRanges(range => select(old, range), 1)
const indexedMs = sampleRanges(range => backend.tagBalanceDiagnostics(range), 100)
globalThis.gc?.()
const { result: full, ms: fullWithIndexMs } = time(() => backend.store.diagnostics().diagnostics)
assert.equal(full.length, old.length)
for (let i = 0; i < count; i++) {
  verify(full[i], i * unit.length + 3)
}
console.log(JSON.stringify({ count, parseMs, oldFullMs, firstRangeMs, filterMs, indexedMs, fullWithIndexMs }))
