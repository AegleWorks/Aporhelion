import { describe, expect, it } from 'vitest'
import type { BackendSnapshotHandle } from './backendContract'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'

describe('backend snapshot handle lifetime', () => {
  it('keeps UTF-16 source slices after history eviction and disposal', () => {
    const original = '[b]✧🌊[/b]\n' + 'abcdefghijklmnop\n'.repeat(300)
    const backend = VNextSyntaxBackend.open(original, undefined, undefined, 2)
    const initial = backend.current
    let emitted: BackendSnapshotHandle | undefined
    const off = backend.on('revision_changed', ({ current }) => { emitted ??= current })
    try {
      const at = original.indexOf('🌊')
      const result = backend.applyEdit({ start: at, end: at + 2, insertedText: '☀' })
      expect(result.ok).toBe(true)
      const after = backend.getSnapshot(result.snapshot.revisionId)
      expect(after?.sliceSource(at, at + 1)).toBe('☀')
      expect(backend.applyEdit({ start: at, end: at + 1, insertedText: '雨' }).ok).toBe(true)
      expect(backend.getSnapshot(initial.revisionId)).toBeUndefined()
      expect(backend.current.sliceSource(at, at + 1)).toBe('雨')
      backend.dispose()
      expect(initial.sliceSource(at, at + 2)).toBe('🌊')
      expect(initial.sliceSource(0, initial.utf16Length)).toBe(original)
      expect(result.snapshot.sliceSource(0, result.snapshot.utf16Length)).toBe(original.replace('🌊', '☀'))
      expect(emitted?.sliceSource(at, at + 1)).toBe('☀')
      expect(after?.sliceSource(at, at + 1)).toBe('☀')
    } finally {
      off()
      backend.dispose()
    }
  })
})
