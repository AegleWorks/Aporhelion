import type { RootParseCheckpoint } from '../BBCode/Parser'

export interface CheckpointSlice<T> {
  readonly points: readonly T[]
  readonly from: number
  readonly to: number
  readonly shift: number
}
type Piece<T> = CheckpointSlice<T>

const MAX_PIECES = 32
const MAX_MERGED_POINTS = 128

function pushPiece<T>(target: Piece<T>[], piece: Piece<T>): void {
  if (piece.to <= piece.from) return
  const prev = target.length > 0 ? target[target.length - 1] : null
  // Coalesce contiguous slices of the same backing array with identical shift in O(1).
  if (prev && prev.points === piece.points && prev.to === piece.from && prev.shift === piece.shift) {
    target[target.length - 1] = { points: prev.points, from: prev.from, to: piece.to, shift: prev.shift }
    return
  }
  target.push(piece)
}

function pointAt<T extends { offset: number }>(piece: Piece<T>, index: number): T {
  const point = piece.points[index]
  return piece.shift === 0 ? point : { ...point, offset: point.offset + piece.shift }
}

/** Sorted root checkpoints in shared slices with relative suffix shifts. */
export class ParseCheckpoints<T extends { offset: number } = RootParseCheckpoint> {
  readonly count: number

  private constructor(private readonly pieces: readonly Piece<T>[], readonly registryVersion: number) {
    this.count = pieces.reduce((sum, piece) => sum + piece.to - piece.from, 0)
  }

  static from<T extends { offset: number }>(points: readonly T[], registryVersion: number): ParseCheckpoints<T> {
    return new ParseCheckpoints(points.length ? [{ points, from: 0, to: points.length, shift: 0 }] : [], registryVersion)
  }

  static fromSlices<T extends { offset: number }>(slices: readonly CheckpointSlice<T>[], registryVersion: number): ParseCheckpoints<T> {
    return new ParseCheckpoints(slices, registryVersion)
  }

  get slices(): readonly CheckpointSlice<T>[] {
    return this.pieces
  }

  at(index: number): T | undefined {
    if (index < 0) return undefined
    for (const piece of this.pieces) {
      const size = piece.to - piece.from
      if (index < size) return pointAt(piece, piece.from + index)
      index -= size
    }
    return undefined
  }

  /** Insertion index immediately after the checkpoints at or before `offset`. */
  after(offset: number): number {
    let index = 0
    for (const piece of this.pieces) {
      const target = offset - piece.shift
      if (piece.points[piece.to - 1].offset <= target) {
        index += piece.to - piece.from
        continue
      }
      let lo = piece.from
      let hi = piece.to
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2)
        if (piece.points[mid].offset <= target) lo = mid + 1
        else hi = mid
      }
      return index + lo - piece.from
    }
    return index
  }

  private appendRange(target: Piece<T>[], from: number, to: number, shift: number): void {
    let index = 0
    for (const piece of this.pieces) {
      const left = Math.max(piece.from, piece.from + from - index)
      const right = Math.min(piece.to, piece.from + to - index)
      if (left < right) {
        const bias = piece.shift + shift
        if (piece.points.length >= 1024 && (right - left) * 16 < piece.points.length) {
          const points = piece.points.slice(left, right)
          pushPiece(target, { points, from: 0, to: points.length, shift: bias })
        } else {
          pushPiece(target, { points: piece.points, from: left, to: right, shift: bias })
        }
      }
      index += piece.to - piece.from
      if (index >= to) break
    }
  }

  replace(from: number, to: number, inserted: readonly T[], delta: number): ParseCheckpoints<T> {
    const pieces: Piece<T>[] = []
    this.appendRange(pieces, 0, from, 0)
    if (inserted.length) pushPiece(pieces, { points: inserted, from: 0, to: inserted.length, shift: 0 })
    this.appendRange(pieces, to, this.count, delta)

    // Compact small adjacent slices and keep wider persisted pages shared.
    while (pieces.length > MAX_PIECES) {
      let bestIdx = 0
      let bestSize = Infinity
      for (let i = 0; i < pieces.length - 1; i++) {
        const size = (pieces[i].to - pieces[i].from) + (pieces[i + 1].to - pieces[i + 1].from)
        if (size < bestSize) {
          bestSize = size
          bestIdx = i
        }
      }
      if (bestSize > MAX_MERGED_POINTS) break
      const a = pieces[bestIdx]
      const b = pieces[bestIdx + 1]
      const merged = new Array<T>(bestSize)
      let w = 0
      for (let i = a.from; i < a.to; i++) merged[w++] = pointAt(a, i)
      for (let i = b.from; i < b.to; i++) merged[w++] = pointAt(b, i)
      pieces.splice(bestIdx, 2, { points: merged, from: 0, to: merged.length, shift: 0 })
    }
    return new ParseCheckpoints(pieces, this.registryVersion)
  }
}
