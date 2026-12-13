import type { NodeId, NodeKind } from '../Types/core'

/** Read-only projection of an occurrence in a VNext revision. */
export interface VNextVisualNode {
  readonly id: NodeId
  readonly kind: NodeKind
  readonly range: { readonly start: number; readonly end: number }
  readonly innerStart: number
  readonly innerEnd: number
  readonly text: string
  readonly attributes: Readonly<Record<string, string>>
  readonly metadata: Readonly<Record<string, unknown>>
  readonly children: readonly VNextVisualNode[]
  readonly childCount: number
  readonly parent: VNextVisualNode | null
  readonly previousSibling: VNextVisualNode | null
  readonly nextSibling: VNextVisualNode | null
  readonly indexInParent: number
  readonly index: number
  childAt(index: number): VNextVisualNode | undefined
  findById(id: NodeId | string): VNextVisualNode | null
  findNodeAtOffset(offset: number): VNextVisualNode | null
  walk(visitor: (node: VNextVisualNode) => void | 'skip' | false): void
}
