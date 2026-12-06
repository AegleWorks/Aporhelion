/**
 * Quasar vNext — Phase 1: Exhaustive Algebraic Verification of the 2-State Monoid
 *
 * For any single tag family f, the 2-state bidirectional transition element is a
 * 4-bit tuple (outIf0, outIf1, closesIf1, survives1) ∈ {0, 1}^4 (at most 16 states).
 *
 * Because this state space is finite and small, we do NOT rely on random sampling:
 * we compute the exact reachable closure M from the 4 atomic generators and
 * EXHAUSTIVELY verify closure, identity, associativity over all (a, b, c) ∈ M³,
 * and exact semantic equivalence against step-by-step automaton simulation for
 * ALL 21,845 token sequences of length 0..7.
 *
 * Because the 23 tag families occupy disjoint bit positions in u32 masks,
 * exhaustive verification on 1 bit proves the property for all 23 families in parallel.
 */

export interface SingleFamilyElement {
  readonly outIf0: 0 | 1
  readonly outIf1: 0 | 1
  readonly closesIf1: 0 | 1
  readonly survives1: 0 | 1
}

export const GEN_IDENTITY: SingleFamilyElement = { outIf0: 0, outIf1: 1, closesIf1: 0, survives1: 1 }
export const GEN_OPEN: SingleFamilyElement     = { outIf0: 1, outIf1: 1, closesIf1: 0, survives1: 1 }
export const GEN_CLOSE: SingleFamilyElement    = { outIf0: 0, outIf1: 0, closesIf1: 1, survives1: 0 }
export const GEN_NEWLINE: SingleFamilyElement  = { outIf0: 0, outIf1: 0, closesIf1: 0, survives1: 0 }

export function encodeElement(e: SingleFamilyElement): number {
  return (e.outIf0 << 3) | (e.outIf1 << 2) | (e.closesIf1 << 1) | e.survives1
}

export function decodeElement(code: number): SingleFamilyElement {
  return {
    outIf0: ((code >> 3) & 1) as 0 | 1,
    outIf1: ((code >> 2) & 1) as 0 | 1,
    closesIf1: ((code >> 1) & 1) as 0 | 1,
    survives1: (code & 1) as 0 | 1,
  }
}

export function compose1Bit(a: SingleFamilyElement, b: SingleFamilyElement): SingleFamilyElement {
  return {
    outIf0: ((a.outIf0 & b.outIf1) | ((1 - a.outIf0) & b.outIf0)) as 0 | 1,
    outIf1: ((a.outIf1 & b.outIf1) | ((1 - a.outIf1) & b.outIf0)) as 0 | 1,
    closesIf1: (a.closesIf1 | (a.survives1 & b.closesIf1)) as 0 | 1,
    survives1: (a.survives1 & b.survives1) as 0 | 1,
  }
}

/** Exact sequential 2-state automaton simulation for ground-truth verification. */
export type AtomicTokenKind = 'other' | 'open' | 'close' | 'newline'

export function simulateSequential(seq: readonly AtomicTokenKind[], nonDotall: boolean): SingleFamilyElement {
  const runFrom = (initial: 0 | 1): { endState: 0 | 1; closedBeforeKill: 0 | 1; survived: 0 | 1 } => {
    let state: 0 | 1 = initial
    let alive: 0 | 1 = initial
    let closed: 0 | 1 = 0
    for (let i = 0; i < seq.length; i++) {
      const tok = seq[i]
      if (tok === 'open') {
        state = 1
      } else if (tok === 'close') {
        if (alive === 1) {
          closed = 1
          alive = 0
        }
        state = 0
      } else if (tok === 'newline' && nonDotall) {
        state = 0
        alive = 0
      }
    }
    return { endState: state, closedBeforeKill: closed, survived: alive }
  }

  const from0 = runFrom(0)
  const from1 = runFrom(1)
  return {
    outIf0: from0.endState,
    outIf1: from1.endState,
    closesIf1: from1.closedBeforeKill,
    survives1: from1.survived,
  }
}

export interface ExhaustiveMonoidProofResult {
  readonly reachableCount: number
  readonly reachableCodes: readonly number[]
  readonly triplesChecked: number
  readonly sequencesChecked: number
  readonly closureVerified: boolean
  readonly identityVerified: boolean
  readonly associativityVerified: boolean
  readonly sequentialSoundnessVerified: boolean
}

/**
 * Exhaustively computes the reachable sub-monoid M from {IDENTITY, OPEN, CLOSE, NEWLINE}
 * and verifies all monoid axioms + exact sequential soundness for all sequences up to maxSeqLen.
 */
export function verifyTwoStateMonoidExhaustively(maxSeqLen = 7): ExhaustiveMonoidProofResult {
  // 1. Compute exact closure M under compose1Bit
  const reachable = new Set<number>([
    encodeElement(GEN_IDENTITY),
    encodeElement(GEN_OPEN),
    encodeElement(GEN_CLOSE),
    encodeElement(GEN_NEWLINE),
  ])
  let grew = true
  while (grew) {
    grew = false
    const snapshot = [...reachable]
    for (const ca of snapshot) {
      const a = decodeElement(ca)
      for (const cb of snapshot) {
        const c = encodeElement(compose1Bit(a, decodeElement(cb)))
        if (!reachable.has(c)) {
          reachable.add(c)
          grew = true
        }
      }
    }
  }

  const elements = [...reachable].sort((a, b) => a - b).map(decodeElement)

  // 2. Verify closure & identity exhaustively over M
  let closureVerified = true
  let identityVerified = true
  for (const a of elements) {
    if (encodeElement(compose1Bit(GEN_IDENTITY, a)) !== encodeElement(a) ||
        encodeElement(compose1Bit(a, GEN_IDENTITY)) !== encodeElement(a)) {
      identityVerified = false
    }
    for (const b of elements) {
      if (!reachable.has(encodeElement(compose1Bit(a, b)))) {
        closureVerified = false
      }
    }
  }

  // 3. Verify associativity exhaustively over ALL (a, b, c) ∈ M³
  let associativityVerified = true
  let triplesChecked = 0
  for (const a of elements) {
    for (const b of elements) {
      const ab = compose1Bit(a, b)
      for (const c of elements) {
        triplesChecked++
        const left = encodeElement(compose1Bit(ab, c))
        const right = encodeElement(compose1Bit(a, compose1Bit(b, c)))
        if (left !== right) associativityVerified = false
      }
    }
  }

  // 4. Verify exact soundness vs. sequential simulation for ALL sequences of length 0..maxSeqLen
  const alphabet: readonly AtomicTokenKind[] = ['other', 'open', 'close', 'newline']
  const genMap: Record<AtomicTokenKind, SingleFamilyElement> = {
    other: GEN_IDENTITY,
    open: GEN_OPEN,
    close: GEN_CLOSE,
    newline: GEN_NEWLINE,
  }
  let sequentialSoundnessVerified = true
  let sequencesChecked = 0

  const seq: AtomicTokenKind[] = []
  const dfs = (targetLen: number) => {
    if (seq.length === targetLen) {
      sequencesChecked++
      let folded = GEN_IDENTITY
      for (let i = 0; i < seq.length; i++) folded = compose1Bit(folded, genMap[seq[i]])
      const sim = simulateSequential(seq, true)
      if (encodeElement(folded) !== encodeElement(sim)) {
        sequentialSoundnessVerified = false
      }
      return
    }
    for (let i = 0; i < alphabet.length; i++) {
      seq.push(alphabet[i])
      dfs(targetLen)
      seq.pop()
    }
  }
  for (let len = 0; len <= maxSeqLen; len++) dfs(len)

  return {
    reachableCount: elements.length,
    reachableCodes: [...reachable].sort((a, b) => a - b),
    triplesChecked,
    sequencesChecked,
    closureVerified,
    identityVerified,
    associativityVerified,
    sequentialSoundnessVerified,
  }
}
