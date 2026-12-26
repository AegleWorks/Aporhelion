import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const SRC = resolve(__dirname, '..')

function importGraph(): Map<string, string[]> {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'Tests' && entry.name !== '__tests__') walk(path)
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        files.push(path)
      }
    }
  }
  walk(SRC)
  const graph = new Map<string, string[]>()
  const IMPORT = /^\s*(?:import|export)\s+(type\s+)?[^'"]*?from\s+['"](\.[^'"]+)['"]/gm
  for (const file of files) {
    const targets: string[] = []
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      if (m[1]) continue
      const base = resolve(dirname(file), m[2])
      const hit = [`${base}.ts`, join(base, 'index.ts')].find(existsSync)
      if (hit) targets.push(hit)
    }
    graph.set(file, targets)
  }
  return graph
}

/** The import chain from `from` to `to`, or null when there is none. */
function chain(graph: Map<string, string[]>, from: string, to: string): string[] | null {
  const start = join(SRC, from)
  const goal = join(SRC, to)
  const previous = new Map<string, string | null>([[start, null]])
  const queue = [start]
  while (queue.length > 0) {
    const file = queue.shift()!
    if (file === goal) {
      const path: string[] = []
      for (let at: string | null = goal; at !== null; at = previous.get(at) ?? null) path.unshift(relative(SRC, at).replaceAll('\\', '/'))
      return path
    }
    for (const next of graph.get(file) ?? []) {
      if (!previous.has(next)) { previous.set(next, file); queue.push(next) }
    }
  }
  return null
}

describe('architecture — publishing never depends on presentation', () => {
  const graph = importGraph()

  it.each([
    'VNext/VNextExporter.ts',
    'VNext/VNextTransforms.ts',
    'Semantic/osu/newlineRules.ts',
    'Semantic/lines.ts',
  ])('%s does not reach the preview renderer', (file) => {
    expect(graph.has(join(SRC, file))).toBe(true)
    expect(chain(graph, file, 'VNext/VNextRenderer.ts')).toBeNull()
  })

  it('sees the renderer use the shared newline rules', () => {
    expect(chain(graph, 'VNext/VNextRenderer.ts', 'Semantic/osu/newlineRules.ts'))
      .toContain('Semantic/osu/newlineRules.ts')
  })
})

describe('native SDK', () => {
  it('keeps the old engine out of the public API', async () => {
    const sdk = await import('../index')
    expect(sdk.VNextSyntaxBackend).toBeDefined()
    for (const name of [
      'BBCodeDocumentModel', 'HTMLDocumentModel', 'HTMLRenderer', 'BBCodeExporter',
      'GreenNode', 'RedNode', 'IncrementalParser', 'SurgicalReconciler',
      'CanvasHistory', 'scanBBCode', 'createBBCodeScanner',
      'TagRegistry', 'RenderTree', 'VNextVisualNode',
      'AnchorSet', 'toggleInlineFormat', 'applyEditsToSource',
      'LightbulbHost', 'transformOffset', 'nodeAttrValue', 'maxFontSizeScale',
    ]) {
      expect(sdk).not.toHaveProperty(name)
    }
  })
})
