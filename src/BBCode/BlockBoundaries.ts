const visualBlocks = new Set([
  'notice', 'wnotice', 'spoilerbox', 'box', 'boxw', 'list', 'list_item', 'quote',
  'code', 'heading', 'center', 'right', 'left', 'align', 'imagemap', 'tables',
  'gallery', 'columns', 'separator', 'scroll', 'container',
])

const END = 0
const TEXT = 1
const BREAK = 2
const BLOCK = 3

export function blockBoundaryKind(kind: string | undefined): number {
  if (kind === undefined) return END
  if (kind === 'spacing' || kind === 'empty_line') return BREAK
  return visualBlocks.has(kind) ? BLOCK : TEXT
}

export function closesBlockBoundary(kind: number, next: number): boolean {
  return next === END || kind === BREAK || next === BLOCK || (kind === BLOCK && next !== BREAK)
}
