/**
 * Quasar vNext — Phase 2: SourceSnapshot (Immutable UTF-16 Piece-Rope Wrapper)
 */

import { EditedText, type SourceReader } from '../Source/EditedText'
import type { SourceSnapshot, Utf16Length, Utf16Offset } from './contracts'

export class VNextSourceSnapshot implements SourceSnapshot {
  readonly utf16Length: Utf16Length
  readonly reader: SourceReader
  private cachedChecksum: number | undefined

  private constructor(reader: SourceReader) {
    this.reader = reader
    this.utf16Length = reader.length
  }

  static fromString(source: string): VNextSourceSnapshot {
    // Use EditedText piece-rope for docs >= 4 KB to guarantee zero ConsString flattening
    const reader: SourceReader = source.length >= 4096 ? EditedText.from(source) : source
    return new VNextSourceSnapshot(reader)
  }

  static fromReader(reader: SourceReader): VNextSourceSnapshot {
    return new VNextSourceSnapshot(reader)
  }

  replace(start: Utf16Offset, end: Utf16Offset, insertedText: string): VNextSourceSnapshot {
    const nextReader = EditedText.replace(this.reader, start, end, insertedText)
    return new VNextSourceSnapshot(nextReader)
  }

  slice(start: Utf16Offset, end: Utf16Offset): string {
    return this.reader.slice(start, end)
  }

  checksumUtf16(): number {
    if (this.cachedChecksum !== undefined) return this.cachedChecksum
    // Chunked FNV-1a over UTF-16 code units (avoids flattening huge EditedText into one string)
    let h = 0x811c9dc5
    const len = this.utf16Length
    const STEP = 16384
    for (let off = 0; off < len; off += STEP) {
      const part = this.reader.slice(off, Math.min(len, off + STEP))
      for (let i = 0; i < part.length; i++) {
        const c = part.charCodeAt(i)
        h ^= c & 0xff
        h = Math.imul(h, 0x01000193)
        h ^= (c >>> 8) & 0xff
        h = Math.imul(h, 0x01000193)
      }
    }
    this.cachedChecksum = h >>> 0
    return this.cachedChecksum
  }
}
