import { describe, expect, it } from 'vitest'
import { EditedText } from '../Source/EditedText'
import { applyEditToRevision, createDocumentRevision } from './DocumentRevision'
import { applyUtf16EditsToString } from './VNextEditPlan'
import { findVNextMatches, planVNextReplace, planVNextReplaceAll } from './VNextSearch'
import { renderVNextDocumentHtml } from './VNextRenderer'

describe('VNextSearch — chunk-cached zero-flatten search & tag-aware replace', () => {
  it('ignores markup in text mode and matches phrases crossing inline formatting tags', () => {
    const src = '[color=#ff0000]hel[/color][b]lo wo[/b]rld and [i]color[/i]'
    const rev = createDocumentRevision(src)

    const colorHits = findVNextMatches(rev, 'color')
    expect(colorHits).toHaveLength(1)
    expect(src.slice(colorHits[0].start, colorHits[0].end)).toBe('color')

    const phraseHits = findVNextMatches(rev, 'hello world')
    expect(phraseHits).toHaveLength(1)
    expect(src.slice(phraseHits[0].start, phraseHits[0].end)).toBe('hel[/color][b]lo wo[/b]rld')

    // Tag-preserving replace keeps all BBCode delimiters balanced
    const edits = planVNextReplace(rev, phraseHits[0], 'HI')
    expect(applyUtf16EditsToString(src, edits)).toBe('[color=#ff0000]HI[/color][b][/b] and [i]color[/i]')
  })

  it('matches phrases spanning multiple VNextSyntaxChunk boundaries without flattening EditedText', () => {
    const unit = '[box=Title]alpha beta gamma delta epsilon[/box]\n'
    const base = unit.repeat(260) // ~12KB -> multiple syntax chunks
    const rev0 = createDocumentRevision(base)
    expect(rev0.syntax.chunkCount).toBeGreaterThan(2)

    // Inject a cross-chunk needle right across chunk 0 -> chunk 1 boundary
    const firstChunkWidth = rev0.syntax.root.body.children[0].utf16Width
    const rev1 = applyEditToRevision(rev0, {
      start: firstChunkWidth - 5,
      end: firstChunkWidth - 5,
      insertedText: 'BOUNDARY_LEFT_',
    })
    const rev2 = applyEditToRevision(rev1, {
      start: firstChunkWidth + 14,
      end: firstChunkWidth + 14,
      insertedText: 'BOUNDARY_RIGHT',
    })

    // Ensure reader stays unmaterialized
    const reader = rev2.source.reader
    expect(reader).toBeInstanceOf(EditedText)
    expect((reader as EditedText).isMaterialized).toBe(false)

    // Exact match count for 'beta' across all chunks
    const betaHits = findVNextMatches(rev2, 'beta')
    expect(betaHits).toHaveLength(260)
    expect((reader as EditedText).isMaterialized).toBe(false)

    // inMarkup search also never flattens EditedText
    const markupHits = findVNextMatches(rev2, '[box=Title]', { inMarkup: true })
    expect(markupHits).toHaveLength(260)
    expect((reader as EditedText).isMaterialized).toBe(false)

    // ReplaceAll parity on all 260 occurrences
    const plan = planVNextReplaceAll(rev2, 'beta', 'BETA')
    expect(plan.replaced).toBe(260)
    expect(plan.edits).toHaveLength(260)
    const flatBefore = rev2.source.slice(0, rev2.source.utf16Length)
    const replacedText = applyUtf16EditsToString(flatBefore, plan.edits)
    expect(replacedText).toBe(flatBefore.replaceAll('beta', 'BETA'))
  })

  it('finds cross-boundary matches spanning tags across chunks and normalizes styled Unicode', () => {
    const filler = '[b]hello[/b] '.repeat(350) // forces multi-chunk
    const src = `${filler}STAR[i]LIGHT[/i]${filler}`
    const rev = createDocumentRevision(src)
    expect(rev.syntax.chunkCount).toBeGreaterThan(1)

    // Match spanning across tags in middle of multi-chunk doc
    const hits = findVNextMatches(rev, 'starlight', { matchCase: false })
    expect(hits).toHaveLength(1)
    expect(src.slice(hits[0].start, hits[0].end)).toBe('STAR[i]LIGHT')

    // Multi-word query crossing chunk boundary directly
    const crossQuery = 'hello hello hello hello hello'
    const crossHits = findVNextMatches(rev, crossQuery)
    expect(crossHits.length).toBeGreaterThan(20)

    // Custom Unicode normalizer maps mathematical bold surrogate pairs to ASCII
    const styled = 'Hello 𝐇𝐞𝐥𝐥𝐨 world'
    const sRev = createDocumentRevision(styled)
    const fakeStrip = (s: string) => s.replace('𝐇', 'H').replace('𝐞', 'e').replace('𝐥', 'l').replace('𝐨', 'o')
    const sHits = findVNextMatches(sRev, 'hello', { matchCase: false, normalizeText: fakeStrip })
    expect(sHits).toHaveLength(2)
    expect(styled.slice(sHits[1].start, sHits[1].end)).toBe('𝐇𝐞𝐥𝐥𝐨')
  })

  it('renders nested box accent colors and promoted container gradients properly', () => {
    // 1. Nested box with explicit accent vs plain inner box reset
    const nestedSrc = '[box=Outer:#ff4040][box=Inner]Body[/box][/box]'
    const nestedRev = createDocumentRevision(nestedSrc)
    const html = renderVNextDocumentHtml(nestedRev.syntax, nestedRev.source, { theme: 'miliastry' })
    expect(html).toContain('--box-accent:#ff4040;')
    expect(html).toContain('>Outer<')
    expect(html).toContain('--box-accent:initial;')
    expect(html).toContain('>Inner<')

    // 2. Promoted container [gradient] wrapping many boxes must still paint inner boxes and titles
    const bigBody = '[box=Tile]Sample text inside box[/box]\n'.repeat(120)
    const gradSrc = `[gradient=#ff0000,#0000ff]${bigBody}[/gradient]`
    const gradRev = createDocumentRevision(gradSrc)
    const gradHtml = renderVNextDocumentHtml(gradRev.syntax, gradRev.source, { theme: 'miliastry' })
    expect(gradHtml).toContain('bbcode-effect--gradient')
    expect(gradHtml).toContain('style="color:#')
  })
})
