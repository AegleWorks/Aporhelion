// From the workspace root:
// node --max-old-space-size=6144 --expose-gc --import tsx packages/quasar/scripts/bench/structural-convergence.mts 1000000 [previous-quasar/src]
// VNEXT_STRUCTURAL_HISTORY=1 alternates tag edits. VNEXT_STRUCTURAL_RENDER=1 also measures full HTML and diagnostics.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { VNextSyntaxBackend as Backend } from '../../src/VNext/VNextSyntaxBackend'

const [size, src = 'packages/quasar/src'] = process.argv.slice(2)
const count = Number(size)
assert(Number.isSafeInteger(count) && count >= 100)
assert(globalThis.gc)
const { VNextSyntaxBackend } = await import(pathToFileURL(resolve(src, 'VNext/VNextSyntaxBackend.ts')).href) as
  { VNextSyntaxBackend: typeof Backend }
const unit = '[b][i]xyz[/b][/i]\n'
const width = unit.length

function time<T>(run: () => T) {
  const start = performance.now()
  const result = run()
  return { result, ms: performance.now() - start }
}

async function retained() {
  for (let i = 0; i < 3; i++) {
    globalThis.gc!()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const { heapUsed, arrayBuffers } = process.memoryUsage()
  return heapUsed + arrayBuffers
}

function exercise(backend: Backend, n: number) {
  const read = (line: number, code: string) => {
    const start = line * width + 3
    const result = backend.tagBalanceDiagnostics({ start, end: start + 1 })
    assert.equal(result.length, 1)
    assert.equal(result[0].code, code)
    assert.equal(result[0].start, start)
  }
  const structural = (line: number, name: 'i' | 'u') => {
    const start = line * width + 4
    const edit = time(() => backend.applyEdit({ start, end: start + 1, insertedText: name }))
    assert(edit.result.ok)
    const readMs = time(() => read(line, name === 'u' ? 'unclosed-tag' : 'crossed-tags')).ms
    return { editMs: edit.ms, readMs, scope: edit.result.delta?.repairScope }
  }
  const center = Math.floor(n / 2)
  const edit = structural(center, 'u')
  const undoMs = time(() => assert(backend.undo())).ms
  const undoQueryMs = time(() => read(center, 'crossed-tags')).ms
  const redoMs = time(() => assert(backend.redo())).ms
  const redoQueryMs = time(() => read(center, 'unclosed-tag')).ms
  const dispersed = [Math.floor(n / 4), Math.floor(n * 3 / 4)].map(line => structural(line, 'u'))
  return { edit, undoMs, undoQueryMs, redoMs, redoQueryMs, dispersed, read }
}

const warm = VNextSyntaxBackend.open(unit.repeat(1000))
warm.tagBalanceDiagnostics({ start: 3, end: 4 })
exercise(warm, 1000)
warm.dispose()
const { result: backend, ms: parseMs } = time(() => VNextSyntaxBackend.open(unit.repeat(count)))
const beforeIndex = await retained()
const coldIndexMs = time(() => backend.tagBalanceDiagnostics({ start: 3, end: 4 })).ms
const indexBytes = await retained() - beforeIndex
const { read, ...edits } = exercise(backend, count)
const hotQueryUs = time(() => {
  for (let i = 0; i < 10000; i++) read(Math.floor(count / 2), 'unclosed-tag')
}).ms / 10
const historyBefore = await retained()
const beforeHistoryPeakRssKiB = process.resourceUsage().maxRSS
const structuralHistory = process.env.VNEXT_STRUCTURAL_HISTORY === '1'
const historyEditsMs = time(() => {
  for (let i = 0; i < 300; i++) {
    const start = structuralHistory ? Math.floor(count / 2) * width + 4 : (i * 7919 % count) * width + 7
    const old = backend.current.sliceSource(start, start + 1)
    const insert = structuralHistory ? (old === 'u' ? 'i' : 'u') : (old === 'q' ? 'y' : 'q')
    const result = backend.applyEdit({ start, end: start + 1, insertedText: insert })
    assert(result.ok && result.delta?.repairScope === (structuralHistory ? 'local-chunk' : 'fast-prose'))
  }
}).ms
const historyAfter = await retained()
const historyUndoMs = time(() => { for (let i = 0; i < 250; i++) assert(backend.undo()) }).ms
const historyRedoMs = time(() => { for (let i = 0; i < 250; i++) assert(backend.redo()) }).ms
const historyQueryMs = time(() => read(Math.floor(count / 2), 'unclosed-tag')).ms
const historyPeakRssKiB = process.resourceUsage().maxRSS
const fullOutput = process.env.VNEXT_STRUCTURAL_RENDER === '1' ? (() => {
  const html = time(() => backend.renderHtml())
  const diagnostics = time(() => backend.tagBalanceDiagnostics({ start: 0, end: count * width }).length)
  assert.equal(diagnostics.result, count)
  return { renderMs: html.ms, utf16Length: html.result.length, materializeMs: diagnostics.ms, warnings: diagnostics.result }
})() : undefined
console.log(JSON.stringify({
  count, parseMs, coldIndexMs, indexBytes, ...edits, hotQueryUs,
  history: {
    kind: structuralHistory ? 'structural' : 'prose',
    editsMs: historyEditsMs, retainedGrowthBytes: historyAfter - historyBefore, retainedTotalBytes: historyAfter,
    revisions: backend.store.telemetry().totalRevisionsInHistory,
    undoMs: historyUndoMs, redoMs: historyRedoMs, firstQueryMs: historyQueryMs,
    beforeHistoryPeakRssKiB, historyPeakRssKiB,
  },
  fullOutput,
}))
