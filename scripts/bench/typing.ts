// From the workspace root: node --import tsx packages/quasar/scripts/bench/typing.ts
import { readFileSync } from 'node:fs'
import { applyEditToRevision, createDocumentRevision } from '../../src/VNext/DocumentRevision'

const fixture = readFileSync('packages/quasar/500KCharsTest', 'utf8')
for (const [name, source, start] of [
  ['fixture', fixture, fixture.indexOf('hxovc | Feel comfortable checking!')],
  ['formatted', '[b]hola[/b]\n'.repeat(45000), 270007],
  ['paragraph', 'hola '.repeat(110000), 275000],
  ['large paragraph', 'hola '.repeat(1000000), 2500000],
] as const) {
  let rev = createDocumentRevision(source)
  const times: number[] = []
  const scopes = new Map<string, number>()
  const text = 'Hola qué tal '
  for (let i = 0; i < 150; i++) {
    const edit = { start: start + i, end: start + i, insertedText: text[i % text.length] }
    const t = performance.now()
    rev = applyEditToRevision(rev, edit)
    times.push(performance.now() - t)
    const scope = rev.deltaFromParent!.repairScope
    scopes.set(scope, (scopes.get(scope) ?? 0) + 1)
  }
  const expected = source.slice(0, start) + text.repeat(150).slice(0, 150) + source.slice(start)
  if (rev.source.slice(0, expected.length) !== expected) throw Error(name)
  times.sort((a, b) => a - b)
  console.log(name, times[75], times[142], scopes)
}
