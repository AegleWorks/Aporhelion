/**
 * Quasar vNext — Fast Synchronous LZ4 Block Codec (Pure TypeScript, Zero Dependencies)
 *
 * Designed for synchronous binary persistence (`QVXB` v2 archives) and compact
 * IndexedDB document storage:
 *  - Adaptive hash-table sizing so small chunks (<1 KB) avoid clearing 64 KB tables.
 *  - Strictly bounds-checked decoder: any truncated stream, zero offset, or
 *    out-of-bounds match throws cleanly for fail-closed integrity handling.
 *  - Handles overlapping RLE matches (`offset < matchLen`) accurately.
 */

const MIN_MATCH = 4
const MFLIMIT = 12
const LAST_LITERALS = 5
const MAX_DISTANCE = 65535
const HASH_MUL = 2654435761

const HASH_TABLE_14 = new Int32Array(1 << 14)

function selectHashLog(inputLen: number): number {
  if (inputLen <= 512) return 8
  if (inputLen <= 4096) return 11
  return 14
}

/**
 * Maximum worst-case output size of `lz4CompressBlock(src)`.
 */
export function lz4MaxCompressedSize(inputLen: number): number {
  return inputLen + ((inputLen / 255) | 0) + 16
}

/**
 * Compress `src` into a standard LZ4 block.
 * Returns `null` if the compressed representation would not be strictly smaller
 * than `maxOutLen` (defaults to `src.byteLength`, so incompressible inputs skip
 * compression with zero wasted copy).
 */
export function lz4CompressBlock(
  src: Uint8Array,
  maxOutLen: number = src.byteLength,
): Uint8Array | null {
  const srcLen = src.byteLength
  if (srcLen < MFLIMIT + 1 || maxOutLen <= 0) return null

  const hashLog = selectHashLog(srcLen)
  const hashSize = 1 << hashLog
  const hashShift = 32 - hashLog
  const table = HASH_TABLE_14
  table.fill(-1, 0, hashSize)

  const outCap = Math.min(maxOutLen, lz4MaxCompressedSize(srcLen))
  const out = new Uint8Array(outCap)

  const mflimit = srcLen - MFLIMIT
  const matchLimit = srcLen - LAST_LITERALS

  let ip = 0
  let anchor = 0
  let op = 0

  while (ip < mflimit) {
    let step = 1
    let searchMatchNb = 1 << 6 // acceleration stride (matches official LZ4)
    let ref = -1
    let matchIp = ip

    while (matchIp < mflimit) {
      const v =
        src[matchIp] |
        (src[matchIp + 1] << 8) |
        (src[matchIp + 2] << 16) |
        (src[matchIp + 3] << 24)
      const h = (Math.imul(v, HASH_MUL) >>> hashShift)
      ref = table[h]
      table[h] = matchIp

      if (
        ref >= 0 &&
        matchIp - ref <= MAX_DISTANCE &&
        src[ref] === src[matchIp] &&
        src[ref + 1] === src[matchIp + 1] &&
        src[ref + 2] === src[matchIp + 2] &&
        src[ref + 3] === src[matchIp + 3]
      ) {
        break
      }

      matchIp += step
      step = searchMatchNb++ >>> 6
      ref = -1
    }

    if (ref < 0) break

    // Extend match backwards into pending literals when possible
    while (matchIp > anchor && ref > 0 && src[matchIp - 1] === src[ref - 1]) {
      matchIp--
      ref--
    }

    const litLen = matchIp - anchor
    const offset = matchIp - ref

    // Extend match forward
    let mEnd = matchIp + MIN_MATCH
    let rEnd = ref + MIN_MATCH
    while (mEnd < matchLimit && src[mEnd] === src[rEnd]) {
      mEnd++
      rEnd++
    }
    const matchLen = mEnd - matchIp - MIN_MATCH

    // Estimate worst-case bytes needed for this sequence
    const needed =
      1 +
      (litLen >= 15 ? ((litLen - 15) / 255 | 0) + 1 : 0) +
      litLen +
      2 +
      (matchLen >= 15 ? ((matchLen - 15) / 255 | 0) + 1 : 0)
    if (op + needed > outCap) return null

    const tokenPos = op++
    let token = 0

    // Write literal length
    if (litLen >= 15) {
      token = 0xf0
      let rem = litLen - 15
      while (rem >= 255) {
        out[op++] = 255
        rem -= 255
      }
      out[op++] = rem
    } else {
      token = litLen << 4
    }

    // Copy literals
    if (litLen > 0) {
      out.set(src.subarray(anchor, matchIp), op)
      op += litLen
    }

    // Write 16-bit LE offset
    out[op++] = offset & 0xff
    out[op++] = (offset >>> 8) & 0xff

    // Write match length
    if (matchLen >= 15) {
      token |= 0x0f
      let rem = matchLen - 15
      while (rem >= 255) {
        out[op++] = 255
        rem -= 255
      }
      out[op++] = rem
    } else {
      token |= matchLen
    }
    out[tokenPos] = token

    ip = mEnd
    anchor = ip

    // Index position right before end of match for better chain density
    if (ip < mflimit && ip >= 2) {
      const prev = ip - 2
      const pv =
        src[prev] |
        (src[prev + 1] << 8) |
        (src[prev + 2] << 16) |
        (src[prev + 3] << 24)
      table[Math.imul(pv, HASH_MUL) >>> hashShift] = prev
    }
  }

  // Emit trailing literals
  const lastLitLen = srcLen - anchor
  const tailNeeded =
    1 +
    (lastLitLen >= 15 ? ((lastLitLen - 15) / 255 | 0) + 1 : 0) +
    lastLitLen
  if (op + tailNeeded > outCap) return null

  if (lastLitLen >= 15) {
    out[op++] = 0xf0
    let rem = lastLitLen - 15
    while (rem >= 255) {
      out[op++] = 255
      rem -= 255
    }
    out[op++] = rem
  } else {
    out[op++] = lastLitLen << 4
  }
  if (lastLitLen > 0) {
    out.set(src.subarray(anchor, srcLen), op)
    op += lastLitLen
  }

  return out.subarray(0, op)
}

/**
 * Decompress an LZ4 block of exact expected `uncompressedLen` bytes.
 * Throws on any malformed, truncated, or mismatched-length input.
 */
export function lz4DecompressBlock(
  src: Uint8Array,
  uncompressedLen: number,
): Uint8Array {
  if (!Number.isInteger(uncompressedLen) || uncompressedLen < 0) {
    throw new Error(`Invalid LZ4 uncompressedLen: ${uncompressedLen}`)
  }
  const out = new Uint8Array(uncompressedLen)
  if (uncompressedLen === 0) {
    if (src.byteLength !== 0) throw new Error('Trailing bytes in empty LZ4 block')
    return out
  }

  const srcLen = src.byteLength
  let ip = 0
  let op = 0

  while (ip < srcLen) {
    const token = src[ip++]

    // 1. Literal length
    let litLen = token >>> 4
    if (litLen === 15) {
      let b: number
      do {
        if (ip >= srcLen) throw new Error('Truncated LZ4 literal length')
        b = src[ip++]
        litLen += b
      } while (b === 255)
    }

    if (ip + litLen > srcLen || op + litLen > uncompressedLen) {
      throw new Error('LZ4 literal run out of bounds')
    }
    if (litLen > 0) {
      if (litLen <= 32) {
        for (let i = 0; i < litLen; i++) out[op + i] = src[ip + i]
      } else {
        out.set(src.subarray(ip, ip + litLen), op)
      }
      ip += litLen
      op += litLen
    }

    // End of block check (last sequence has no match part)
    if (ip >= srcLen) break

    // 2. Match offset (16-bit LE)
    if (ip + 2 > srcLen) throw new Error('Truncated LZ4 match offset')
    const offset = src[ip] | (src[ip + 1] << 8)
    ip += 2
    if (offset === 0 || offset > op) {
      throw new Error(`Invalid LZ4 match offset ${offset} at output ${op}`)
    }

    // 3. Match length
    let matchLen = (token & 0x0f) + MIN_MATCH
    if ((token & 0x0f) === 15) {
      let b: number
      do {
        if (ip >= srcLen) throw new Error('Truncated LZ4 match length')
        b = src[ip++]
        matchLen += b
      } while (b === 255)
    }

    if (op + matchLen > uncompressedLen) {
      throw new Error('LZ4 match overflows output buffer')
    }

    let ref = op - offset
    if (offset >= matchLen) {
      if (matchLen <= 32) {
        for (let i = 0; i < matchLen; i++) out[op + i] = out[ref + i]
      } else {
        out.copyWithin(op, ref, ref + matchLen)
      }
      op += matchLen
    } else if (offset === 1) {
      out.fill(out[ref], op, op + matchLen)
      op += matchLen
    } else if (matchLen <= 16) {
      const end = op + matchLen
      while (op < end) {
        out[op++] = out[ref++]
      }
    } else {
      // Overlapping match: copy initial `offset` bytes, then double via copyWithin
      for (let i = 0; i < offset; i++) out[op + i] = out[ref + i]
      let copied = offset
      while (copied < matchLen) {
        const step = copied < matchLen - copied ? copied : matchLen - copied
        if (step <= 16) {
          for (let i = 0; i < step; i++) out[op + copied + i] = out[op + i]
        } else {
          out.copyWithin(op + copied, op, op + step)
        }
        copied += step
      }
      op += matchLen
    }
  }

  if (op !== uncompressedLen) {
    throw new Error(`LZ4 decoded length mismatch: got ${op}, expected ${uncompressedLen}`)
  }
  return out
}

const SHARED_ENCODER = new TextEncoder()
const SHARED_DECODER = new TextDecoder()

/** Encode UTF-8 string and LZ4-compress if smaller; returns `{ data, rawByteLen, compressed }`. */
export function compressUtf8String(text: string): {
  readonly data: Uint8Array
  readonly rawByteLen: number
  readonly compressed: boolean
} {
  const raw = SHARED_ENCODER.encode(text)
  const compressed = lz4CompressBlock(raw, raw.byteLength - 8)
  if (compressed) {
    // The viewport cache retains this value; do not retain the raw-size
    // compressor workspace through a short subarray.
    return { data: compressed.slice(), rawByteLen: raw.byteLength, compressed: true }
  }
  return { data: raw, rawByteLen: raw.byteLength, compressed: false }
}

/** Decode UTF-8 string from raw or LZ4-compressed bytes. */
export function decompressUtf8String(
  data: Uint8Array,
  rawByteLen: number,
  compressed: boolean,
): string {
  const bytes = compressed ? lz4DecompressBlock(data, rawByteLen) : data
  return SHARED_DECODER.decode(bytes)
}
