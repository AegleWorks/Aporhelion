// From the workspace root:
// node --expose-gc --import tsx packages/quasar/scripts/bench/tag-balance-update.mts 1000000 [previous-quasar/src]
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { VNextSyntaxBackend as Backend } from '../../src/VNext/VNextSyntaxBackend'

const [size, src = 'packages/quasar/src'] = process.argv.slice(2)
const count = Number(size)
assert(Number.isSafeInteger(count) && count >= 100)
assert(globalThis.gc, 'Run with --expose-gc to measure retained heap')
const { VNextSyntaxBackend } = await import(pathToFileURL(resolve(src, 'VNext/VNextSyntaxBackend.ts')).href) as
  { VNextSyntaxBackend: typeof Backend }

const unit = '[b][i]xyz[/b][/i]\n'
const length = unit.length
const midpoint = Math.floor(count / 2)

function time<T>(fn: () => T) {
  const start = performance.now()
  const value = fn()
  return { value, ms: performance.now() - start }
}

async function heap() {
  // Let V8 finish releasing the parser's ArrayBuffers before counting the index.
  for (let i = 0; i < 3; i++) {
    globalThis.gc!()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const { heapUsed, arrayBuffers } = process.memoryUsage()
  return heapUsed + arrayBuffers
}

function isolatedParagraph(n: number) {
  const left = unit.repeat(Math.floor(n / 2))
  const paragraph = '[b]uno[/b]\n'
  const { value: backend, ms: parseMs } = time(() => VNextSyntaxBackend.open(left + paragraph + unit.repeat(Math.ceil(n / 2))))
  const range = { start: left.length + paragraph.length + 3, end: left.length + paragraph.length + 4 }
  backend.tagBalanceDiagnostics(range)
  const at = left.length + 1
  const edit = time(() => backend.applyEdit({ start: at, end: at + 1, insertedText: 'B' }))
  assert(edit.value.ok)
  const query = time(() => backend.tagBalanceDiagnostics(range))
  assert.equal(query.value[0]?.code, 'crossed-tags')
  assert.equal(query.value[0]?.related?.[0].start, range.start + 10)
  return { count: n, parseMs, repairScope: edit.value.delta?.repairScope, editMs: edit.ms, firstQueryMs: query.ms }
}

async function run(n: number) {
  const { value: backend, ms: parseMs } = time(() => VNextSyntaxBackend.open(unit.repeat(n)))
  const line = Math.floor(n / 2)
  const ranges = Array.from({ length: 100 }, (_, i) => Math.floor(i * n / 100))
  const read = (row: number, inserted: boolean) => {
    const start = row * length + 3 + Number(inserted && row > line)
    return backend.tagBalanceDiagnostics({ start, end: start + 1 })[0]
  }
  const verify = (row: number, inserted: boolean) => {
    const d = read(row, inserted)
    assert.equal(d.start, row * length + 3 + Number(inserted && row > line))
    assert.equal(d.related?.[0].start, row * length + 13 + Number(inserted && row >= line))
  }
  const hot = (inserted: boolean) => {
    for (const row of ranges) verify(row, inserted)
    const samples = Array.from({ length: 5 }, () => time(() => {
      let checksum = 0
      for (let j = 0; j < 20; j++) {
        for (const row of ranges) checksum += read(row, inserted).start
      }
      const expected = ranges.reduce((sum, row) => sum + row * length + 3 + Number(inserted && row > line), 0)
      assert.equal(checksum, expected * 20)
    }).ms / (20 * ranges.length))
    return samples.sort((a, b) => a - b)[2]
  }
  const probe = line + 1
  const startHeap = await heap()
  const cold = time(() => read(probe, false))
  const builtHeap = await heap()
  const coldPeakRssKiB = process.resourceUsage().maxRSS
  const coldHotMs = hot(false)

  const edit = async (inserted: boolean) => {
    const start = line * length + 7
    const applied = time(() => backend.applyEdit({ start, end: start + Number(!inserted), insertedText: 'q' }))
    assert(applied.value.ok)
    assert.equal(applied.value.delta?.repairScope, 'fast-prose')
    const beforeQuery = await heap()
    const query = time(() => read(probe, inserted))
    const afterQuery = await heap()
    verify(line, inserted)
    return {
      editMs: applied.ms, firstQueryMs: query.ms, warmQueryMs: hot(inserted),
      retainedQueryBytes: afterQuery - beforeQuery,
      peakRssKiB: process.resourceUsage().maxRSS,
    }
  }

  const result = {
    parseMs, coldMs: cold.ms, coldHotMs, retainedIndexBytes: builtHeap - startHeap, coldPeakRssKiB,
    replacement: await edit(false), insertion: await edit(true),
  }
  if (process.env.VNEXT_STRUCTURAL_CONTROL && n === count) {
    const start = line * length + 4
    const edited = time(() => backend.applyEdit({ start, end: start + 1, insertedText: 'u' }))
    assert(edited.value.ok)
    const query = time(() => backend.tagBalanceDiagnostics({ start, end: start + 1 }))
    assert.equal(query.value[0]?.code, 'unclosed-tag')
    return { ...result, structural: { repairScope: edited.value.delta?.repairScope, editMs: edited.ms, firstQueryMs: query.ms } }
  }
  if (process.env.VNEXT_DISJOINT_CONTROL && n === count) {
    const later = Math.floor(n * 0.75)
    const at = later * length + 8
    const edited = time(() => backend.applyEdit({ start: at, end: at, insertedText: 'z' }))
    assert(edited.value.ok && edited.value.delta?.repairScope === 'fast-prose')
    const start = (later + 1) * length + 5
    const range = { start, end: start + 1 }
    const first = time(() => backend.tagBalanceDiagnostics(range))
    assert.equal(first.value[0]?.start, start)
    assert.equal(first.value[0]?.related?.[0].start, start + 10)
    return { ...result, disjoint: { editMs: edited.ms, firstQueryMs: first.ms } }
  }
  return result
}

if (process.env.VNEXT_ISOLATED_CONTROL) {
  isolatedParagraph(Math.min(1000, count))
  globalThis.gc!()
  console.log(JSON.stringify(isolatedParagraph(count)))
} else {
  await run(Math.min(1000, count))
  await heap()
  console.log(JSON.stringify({ count, ...await run(count) }))
}
