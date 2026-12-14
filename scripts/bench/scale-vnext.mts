// Run from the workspace root, for example:
// node --expose-gc --import tsx packages/quasar/scripts/bench/scale-vnext.mts batch 100000
// Pass a previous checkout's Quasar src directory as the third argument for comparison.
// VNEXT_BENCH_EMPTY=1 removes the match in landmarks, tag-range, box-title and list-carriers.
// VNEXT_BENCH_RELOCATE=1 measures rope-restore with a stale selector among repeating boxes in flat text.
// VNEXT_BENCH_FLAT=1 reproduces the previous canvas callers that materialized both snapshots.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { VNextDiffResult } from '../../src/VNext/VNextDiff'

const [scenario, size, src = 'packages/quasar/src'] = process.argv.slice(2)
const count = Number(size)
assert(['batch', 'diff', 'diagnostics', 'region', 'anchors', 'landmarks', 'tag-range', 'rope-anchors',
  'rope-restore', 'canvas-delta', 'box-title', 'list-carriers'].includes(scenario))
assert(Number.isSafeInteger(count) && count > 0 && count % 2 === 0)

const moduleUrl = (name: string) => pathToFileURL(resolve(src, 'VNext', name + '.ts')).href
const { VNextSyntaxBackend } = await import(moduleUrl('VNextSyntaxBackend'))
const { diffVNextRevisions } = await import(moduleUrl('VNextDiff'))
const { renderVNextDocumentHtml } = await import(moduleUrl('VNextRenderer'))
const { changedUtf16Region } = await import(moduleUrl('VNextEditPlan'))
const { VNextAnchorSet, toVNextSelector, restoreVNextAnchors } = await import(moduleUrl('VNextAnchors'))
const { EditedText } = await import(pathToFileURL(resolve(src, 'Source/EditedText.ts')).href)
const { VNextDedicatedQueries } = await import(moduleUrl('SemanticOverlays'))
const { computeUtf16Delta } = await import(moduleUrl('VNextSurgicalReconciler'))

function measure<T>(label: string, run: () => T, times: Record<string, number>): T {
  const start = performance.now()
  const result = run()
  times[label] = performance.now() - start
  return result
}

function bench(n: number) {
  const times: Record<string, number> = {}
  const start = performance.now()
  if (scenario === 'canvas-delta') {
    const line = '[i]hello[/i]\n'
    const at = line.length * (n / 2) + 3
    const backend = VNextSyntaxBackend.open(line.repeat(n))
    const before = backend.store.current
    assert(backend.applyEdit({ start: at, end: at + 1, insertedText: 'y' }).ok)
    const after = backend.store.current
    const delta = () => process.env.VNEXT_BENCH_FLAT
      ? computeUtf16Delta(after.source.slice(0, after.source.utf16Length), before.source.slice(0, before.source.utf16Length))
      : computeUtf16Delta(after.source.reader, before.source.reader)
    times.prepare = performance.now() - start
    assert.deepEqual(measure('apply', delta, times), [{ start: at, end: at + 1, insertedText: 'h' }])
    return { times, nodeCount: before.syntax.nodeCount }
  }
  if (scenario === 'box-title' || scenario === 'list-carriers') {
    const prose = '[i]hello[/i]\n'.repeat(n)
    const empty = !!process.env.VNEXT_BENCH_EMPTY
    const source = scenario === 'box-title' ? '[box=[b]Title]' + prose + (empty ? '' : '[/b]') + '[/box]'
      : empty ? prose : '[box=[list]Title]first[/box]' + prose + '[list][*]last[/list]'
    const backend = VNextSyntaxBackend.open(source, { dialect: 'osu', pairing: 'osu', strictMode: false, tagRegistryVersion: 1 })
    const revision = backend.store.current
    const query = new VNextDedicatedQueries()
    const box = scenario === 'box-title' ? backend.findNodesByKind(new Set(['box']))[0] : undefined
    times.prepare = performance.now() - start
    const lookup = () => box ? query.computeBoxTitleClaims(revision, box.occurrenceId)
      : query.resolveCrossBoxListCarriers(revision)
    const result = measure('apply', lookup, times)
    const visited = query.telemetry.chunksInspected
    assert.equal(result.size, empty ? 0 : 1)
    for (const [id, value] of result) {
      const node = backend.findByOccurrenceId(id)!
      if (box) {
        assert.equal(value, 'b')
        assert.equal(source.slice(node.start, node.end).trim(), '[/b]')
      } else {
        assert.equal(node.kind, 'box')
        assert(typeof value === 'number')
        assert.equal(backend.findByOccurrenceId(value)?.kind, 'list')
      }
    }
    const warm = Array.from({ length: 5 }, () => {
      assert.equal(measure('warm', lookup, times).size, result.size)
      return times.warm
    })
    times.warm = warm.sort((a, b) => a - b)[2]
    return { times, nodeCount: revision.syntax.nodeCount, matches: result.size, visited }
  }
  if (scenario === 'rope-restore') {
    const opener = '[box=Saved]'
    const block = opener + 'content[/box]'
    if (process.env.VNEXT_BENCH_RELOCATE) {
      const source = block.repeat(n)
      const original = new VNextAnchorSet(source)
      const anchor = original.add(block.length * 3, block.length * 3 + opener.length, { id: 'saved' })
      const selectors = [toVNextSelector(anchor, source)]
      const set = new VNextAnchorSet(Buffer.from('!' + source).toString())
      times.prepare = performance.now() - start
      assert.deepEqual(measure('apply', () => restoreVNextAnchors(set, selectors), times), [])
      assert.deepEqual(set.get(anchor.id), { ...anchor, start: anchor.start + 1, end: anchor.end + 1 })
      return { times }
    }
    const source = 'ab'.repeat(n / 2) + block + 'ab'.repeat(n / 2)
    let reader = EditedText.from(source)
    for (let i = 0; i < Math.min(128, n / 2); i++) reader = EditedText.replace(reader, i * 2, i * 2 + 1, 'x')
    const original = new VNextAnchorSet(reader)
    const anchor = original.add(n, n + opener.length, { id: 'saved' })
    const selectors = [toVNextSelector(anchor, reader)]
    const set = new VNextAnchorSet(reader)
    times.prepare = performance.now() - start
    assert.deepEqual(measure('apply', () => restoreVNextAnchors(set, selectors), times), [])
    assert.deepEqual(set.get(anchor.id), anchor)
    const flattened = reader.isMaterialized
    assert.equal(measure('materializeSource', () => set.text, times).slice(n, n + opener.length), opener)
    return { times, flattened }
  }
  if (scenario === 'rope-anchors') {
    const repeated = 'ab'.repeat(n)
    const before = EditedText.replace(EditedText.from('!' + repeated + '!'), 0, 1, '?')
    const after = EditedText.replace(before, n + 1, n + 3, '')
    const set = new VNextAnchorSet(before)
    const anchor = set.add(3, 5)
    times.prepare = performance.now() - start
    assert(measure('apply', () => set.updateText(after), times))
    const updated = set.get(anchor.id)
    assert(updated.start === 1 && updated.end === 3 && !updated.deleted)
    const flattened = after.isMaterialized
    assert.equal(measure('materializeSource', () => set.text, times), '?' + repeated.slice(2) + '!')
    return { times, flattened }
  }
  if (scenario === 'landmarks' || scenario === 'tag-range') {
    const map = '[imagemap]\nhttps://example.com/image.png\n[/imagemap]'
    const crossing = '[b][i]hello[/b][/i]'
    const tail = process.env.VNEXT_BENCH_EMPTY ? '' : scenario === 'landmarks' ? map : crossing
    const source = '[b]hello[/b]\n'.repeat(n) + tail
    const backend = VNextSyntaxBackend.open(source)
    const kinds = new Set(['imagemap'])
    const offset = source.length - tail.length + (tail ? 3 : -5)
    const query = () => scenario === 'landmarks' ? backend.findNodesByKind(kinds)
      : backend.tagBalanceDiagnostics({ start: offset, end: offset + 1 })
    times.prepare = performance.now() - start
    const matches = measure('apply', query, times)
    assert.equal(matches.length, tail ? 1 : 0)
    if (tail && scenario === 'landmarks') assert.equal(source.slice(matches[0].start, matches[0].end), map)
    if (tail && scenario === 'tag-range') assert.equal(matches[0].start, offset)
    const warm = Array.from({ length: 5 }, () => {
      const start = performance.now()
      const result = query()
      const ms = performance.now() - start
      assert.equal(result.length, matches.length)
      return ms
    })
    times.warm = warm.sort((a, b) => a - b)[2]
    return { times, nodeCount: backend.current.nodeCount, matches: matches.length }
  }
  if (scenario === 'anchors') {
    const header = 'h'.repeat(256)
    const before = header + 'ab'.repeat(n)
    const after = header + 'b'.repeat(n)
    const set = new VNextAnchorSet(before)
    for (let i = 0; i < 128; i++) set.add(i * 2, i * 2 + 1, { id: String(i) })
    set.add(256, 257, { id: 'deleted' })
    set.add(257, 258, { id: 'shifted' })
    const edits = Array.from({ length: n }, (_, i) => ({ start: 256 + i * 2, deleteCount: 1, insert: '' }))
    times.prepare = performance.now() - start
    assert(measure('apply', () => set.applyDocumentEdits(edits, after, before), times))
    assert.equal(measure('materializeSource', () => set.text, times), after)
    for (let i = 0; i < 128; i++) {
      const anchor = set.get(String(i))
      assert(anchor.start === i * 2 && anchor.end === i * 2 + 1 && !anchor.deleted)
    }
    assert(set.get('deleted').deleted)
    assert.equal(set.get('shifted').start, 256)
    return { times }
  }
  if (scenario === 'region') {
    const prefix = 'a'.repeat(n / 2)
    const suffix = 'b'.repeat(n / 2 - 1)
    const before = prefix + 'x' + suffix
    const after = prefix + 'y' + suffix
    times.prepare = performance.now() - start
    const region = measure('apply', () => changedUtf16Region(before, after), times)
    assert.deepEqual(region, { oldStart: n / 2, oldEnd: n / 2 + 1, newEnd: n / 2 + 1, delta: 0 })
    return { times }
  }
  const crossed = '[b][i]x[/b][/i]\n'
  const source = scenario === 'diagnostics' ? crossed.repeat(n)
    : scenario === 'batch' ? 'ab'.repeat(n) : '[divider=a][divider=b]'.repeat(n / 2)
  const initial = VNextSyntaxBackend.open(source)
  const edits = scenario === 'batch'
    ? Array.from({ length: n }, (_, i) => ({ start: i * 2, end: i * 2 + 1, insertedText: 'x' }))
    : undefined
  const reordered = scenario === 'diff' ? VNextSyntaxBackend.open('[divider=b][divider=a]'.repeat(n / 2)) : undefined
  times.prepare = performance.now() - start
  if (process.env.VNEXT_BENCH_PROGRESS && n === count) {
    console.error(JSON.stringify({ scenario, count, prepareMs: times.prepare, stage: 'apply' }))
  }

  if (scenario === 'diagnostics') {
    const { store } = initial
    const result = measure('apply', () => store.diagnosticsOverlay.analyze(store.current), times)
    assert.equal(result.diagnostics.length, n)
    for (let i = 0; i < n; i++) {
      const diagnostic = result.diagnostics[i]
      assert.equal(diagnostic.code, 'crossed-tags')
      assert.equal(diagnostic.start, i * crossed.length + 3)
      assert.equal(diagnostic.related?.[0].start, i * crossed.length + 11)
    }
  } else if (edits) {
    assert(measure('apply', () => initial.applyEdits(edits), times).ok)
  } else {
    const diff: VNextDiffResult = measure('apply', () => diffVNextRevisions(initial.store.current, reordered!.store.current), times)
    assert.equal(diff.stats.moves, n)
    assert.equal(diff.operations.length, n)
    for (let i = 0; i < n; i++) {
      assert.equal(diff.operations[i].oldIndex, i ^ 1)
      assert.equal(diff.operations[i].newIndex, i)
    }
  }

  const { syntax, source: finalSource } = (reordered ?? initial).store.current
  const flat = measure('materializeSource', () => finalSource.slice(0, finalSource.utf16Length), times)
  const html = measure('render', () => renderVNextDocumentHtml(syntax, finalSource), times)
  assert.equal(flat, scenario === 'diagnostics' ? source
    : scenario === 'batch' ? 'xb'.repeat(n) : '[divider=b][divider=a]'.repeat(n / 2))
  assert(html.length > 0)
  return { times, htmlHash: createHash('sha256').update(html).digest('hex') }
}

for (let i = 0; i < 2; i++) bench(100)
const samples = Number(process.env.VNEXT_BENCH_SAMPLES ?? 3)
assert(Number.isInteger(samples) && samples > 0)
const results = Array.from({ length: samples }, () => {
  globalThis.gc?.()
  return bench(count)
})
assert(results.every(r => r.htmlHash === results[0].htmlHash))
const medians = Object.fromEntries(Object.keys(results[0].times).map(label => [
  label, Number(results.map(r => r.times[label]).sort((a, b) => a - b)[samples >> 1].toFixed(6)),
]))
console.log(JSON.stringify({ scenario, count, samples, milliseconds: medians, htmlHash: results[0].htmlHash,
  nodeCount: results[0].nodeCount, matches: results[0].matches, flattened: results[0].flattened, visited: results[0].visited }))
