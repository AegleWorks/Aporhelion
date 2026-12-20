/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest'
import { createDocumentRevision, applyEditToRevision } from './DocumentRevision'
import { renderVNextDocumentHtml } from './VNextRenderer'
import { patchVNextBlocksInto, tryPatchVNextFastProse } from './VNextBlockPatcher'
import type { BackendRevisionDelta } from './backendContract'

const BASE_OPTS = {
  dialect: 'miliastry' as const,
  pairing: 'quasar' as const,
  strictMode: false,
  tagRegistryVersion: 1,
}

const RENDER_OPTS = {
  theme: 'miliastry' as const,
  folioMode: true,
  emitOccurrenceIds: true,
  emitNodeIds: true,
}

function mountRevision(source: string) {
  const rev = createDocumentRevision(source, BASE_OPTS)
  const container = document.createElement('div')
  container.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...RENDER_OPTS, revision: rev })
  return { rev, container }
}

function fullHtml(rev: ReturnType<typeof createDocumentRevision>) {
  const tmp = document.createElement('div')
  tmp.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...RENDER_OPTS, revision: rev })
  return tmp.innerHTML
}

describe('tryPatchVNextFastProse multi-revision surgical parity', () => {
  it('patches a 10-keystroke burst with null directDelta and preserves untouched DOM nodes', () => {
    const initial = '[box=First]Alpha text[/box]\n[box=Second]Hello world[/box]\n[box=Third]Omega text[/box]'
    const { rev: rev0, container } = mountRevision(initial)
    const firstBoxBefore = container.children[0]
    const thirdBoxBefore = container.children[2]

    // Simulate 10 rapid keystrokes between two rAF frames inside "Second" box
    let rev = rev0
    const insertBase = initial.indexOf('Hello') + 5
    for (let i = 0; i < 10; i++) {
      rev = applyEditToRevision(rev, {
        start: insertBase + i,
        end: insertBase + i,
        insertedText: String.fromCharCode(65 + i),
      })
    }

    // directDelta is null (coalesced across 10 revisions)
    const patched = tryPatchVNextFastProse(container, rev, null, RENDER_OPTS, rev0)
    expect(patched).toBe(true)
    expect(container.children[0]).toBe(firstBoxBefore)
    expect(container.children[2]).toBe(thirdBoxBefore)
    expect(container.innerHTML).toBe(fullHtml(rev))
  })

  it('patches multi-line paste and inline structural tags inside a promoted box while preserving open state', () => {
    const inner = Array.from({ length: 45 }, (_, i) => `[b]Item ${i}[/b] body line\n`).join('')
    const initial = `[box=One]Before[/box]\n[box=Two]${inner}Inside box[/box]\n[box=Three]After[/box]`
    const { rev: rev0, container } = mountRevision(initial)
    const boxes = container.querySelectorAll('details, .js-spoilerbox')
    const secondBox = boxes[1] as HTMLElement
    expect(secondBox).toBeTruthy()
    secondBox.setAttribute('open', '')
    const firstElBefore = container.firstElementChild
    const lastElBefore = container.lastElementChild

    const pos = initial.indexOf('Inside') + 6
    const rev1 = applyEditToRevision(rev0, {
      start: pos,
      end: pos,
      insertedText: ' [b]pasted bold[/b]\n[i]second line[/i]',
    })

    const patched = tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)
    expect(patched).toBe(true)
    expect(container.firstElementChild).toBe(firstElBefore)
    expect(container.lastElementChild).toBe(lastElBefore)
    expect(secondBox.hasAttribute('open')).toBe(true)

    secondBox.removeAttribute('open')
    expect(container.innerHTML).toBe(fullHtml(rev1))
  })

  it('patches multi-step undo/redo inside a promoted container with exact HTML parity', () => {
    const inner = Array.from({ length: 45 }, (_, i) => `[b]Row ${i}[/b] text\n`).join('')
    const initial = `[box=Head]Top[/box]\n[quote]${inner}Start text here[/quote]\n[box=Foot]End[/box]`
    const { rev: rev0, container } = mountRevision(initial)
    const lastElBefore = container.lastElementChild

    const pos = initial.indexOf('here') + 4
    const rev1 = applyEditToRevision(rev0, { start: pos, end: pos, insertedText: ' [u]added[/u]' })
    expect(tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)).toBe(true)
    expect(container.innerHTML).toBe(fullHtml(rev1))

    // Undo back to original text
    const rev2 = applyEditToRevision(rev1, { start: pos, end: pos + 13, insertedText: '' })
    expect(tryPatchVNextFastProse(container, rev2, null, RENDER_OPTS, rev1)).toBe(true)
    expect(container.lastElementChild).toBe(lastElBefore)
    expect(container.innerHTML).toBe(fullHtml(rev2))
  })

  it('splices top-level inserted/pasted/undone blocks between unchanged block anchors with exact HTML parity', () => {
    const filler = Array.from({ length: 45 }, (_, i) => `[b]Line ${i}[/b] text\n`).join('')
    const initial = `[box=Before]${filler}Top[/box]\nMiddle line\n[box=After]${filler}Bottom[/box]`
    const { rev: rev0, container } = mountRevision(initial)
    const beforeBox = container.firstElementChild
    const afterBox = container.lastElementChild

    const insertPos = initial.indexOf('Middle line')
    const pasted = '[box=Inserted][b]Pasted[/b] block[/box]\n[quote]Second pasted[/quote]\n'
    const rev1 = applyEditToRevision(rev0, { start: insertPos, end: insertPos, insertedText: pasted })

    expect(tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)).toBe(true)
    expect(container.firstElementChild).toBe(beforeBox)
    expect(container.lastElementChild).toBe(afterBox)
    expect(container.innerHTML).toBe(fullHtml(rev1))

    // Undo the top-level structural insertion
    const rev2 = applyEditToRevision(rev1, { start: insertPos, end: insertPos + pasted.length, insertedText: '' })
    expect(tryPatchVNextFastProse(container, rev2, null, RENDER_OPTS, rev1)).toBe(true)
    expect(container.firstElementChild).toBe(beforeBox)
    expect(container.lastElementChild).toBe(afterBox)
    expect(container.innerHTML).toBe(fullHtml(rev2))
  })

  it('falls back cleanly (returns false) when a top-level sibling is deleted or added', () => {
    const initial = '[box=One]A[/box]\n[box=Two]B[/box]'
    const { rev: rev0, container } = mountRevision(initial)

    // Delete the entire first top-level box
    const rev1 = applyEditToRevision(rev0, { start: 0, end: initial.indexOf('\n') + 1, insertedText: '' })
    expect(tryPatchVNextFastProse(container, rev1, null, RENDER_OPTS, rev0)).toBe(false)
  })
})

function toBackendDelta(rev: ReturnType<typeof createDocumentRevision>): BackendRevisionDelta | null {
  const d = rev.deltaFromParent
  if (!d) return null
  return {
    baseRevisionId: d.baseRevisionId,
    nextRevisionId: d.nextRevisionId,
    editKind: d.editKind,
    repairScope: d.repairScope ?? 'full-document',
    utf16Edits: d.utf16Edits,
    movedOccurrences: d.movedOccurrences,
    tagBalanceUnchanged: d.tagBalanceUnchanged,
  }
}

function sourceText(rev: ReturnType<typeof createDocumentRevision>): string {
  return rev.source.slice(0, rev.source.utf16Length)
}

function stripRuntimeClasses(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement
  const runtime = ['js-spoilerbox--open', 'open', 'is-open', 'cursor-highlight', 'cursor-context']
  for (const el of Array.from(clone.querySelectorAll('*'))) {
    for (const cls of runtime) el.classList.remove(cls)
    if (el.getAttribute('class') === '') el.removeAttribute('class')
  }
  return clone.innerHTML
}

describe('syncElementAttributes runtime class preservation & incremental parity', () => {
  const DIALECTS = [
    {
      name: 'osu',
      revOpts: { dialect: 'osu' as const, pairing: 'osu' as const, strictMode: false, tagRegistryVersion: 1 },
      renderOpts: { theme: 'osu' as const, folioMode: true, emitOccurrenceIds: true, emitNodeIds: true },
      noticeSel: '.well',
      centreSel: '.bbcode__align-centre',
    },
    {
      name: 'lyne',
      revOpts: { dialect: 'lyne' as const, pairing: 'quasar' as const, strictMode: false, tagRegistryVersion: 1 },
      renderOpts: { theme: 'lyne' as const, folioMode: true, emitOccurrenceIds: true, emitNodeIds: true },
      noticeSel: '.lyne-notice',
      centreSel: 'div[style*="text-align:center"]',
    },
  ] as const

  for (const cfg of DIALECTS) {
    it(`[${cfg.name}] preserves [notice] classes when cursor-context/cursor-highlight is active across Enter + typing + deleting`, () => {
      const initial = [
        '[img]https://files.catbox.moe/7akdd5.webp[/img]',
        '[notice]',
        '[centre]',
        '[heading][gradient=#6EE7C8, #C9F7E8]WELCOME TO MY USERPAGE[/gradient][/heading]',
        '[size=85] ✨ [i]Feel free to ask for mutual[/i] ✨ [/size]',
        '[/centre]',
        '[/notice]',
        '[centre][size=150][gradient=#6ee7c8,#e6c47e]',
        '───────── ୨♡୧ ─────────[/gradient][/size][/centre]',
        '[img]https://files.catbox.moe/0o458i.webp[/img]',
        '[notice]',
        '[heading][/heading]',
        '[/notice]',
      ].join('\n')

      let rev = createDocumentRevision(initial, cfg.revOpts)
      const container = document.createElement('div')
      container.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...cfg.renderOpts, revision: rev })

      const noticeEl = container.querySelector(cfg.noticeSel) as HTMLElement
      expect(noticeEl).toBeTruthy()
      const baseClasses = Array.from(noticeEl.classList)

      const step = (edit: { start: number; end: number; insertedText: string }, runtimeClass: 'cursor-context' | 'cursor-highlight') => {
        const prev = rev
        // Simulate useBlockHighlight marking the active notice block
        noticeEl.classList.add(runtimeClass)
        rev = applyEditToRevision(prev, edit)

        // 1. Incremental parse MUST match fresh full parse (ignoring occurrence/node IDs which may differ after local repair)
        const freshRev = createDocumentRevision(sourceText(rev), cfg.revOpts)
        const freshContainer = document.createElement('div')
        freshContainer.innerHTML = renderVNextDocumentHtml(freshRev.syntax, freshRev.source, { ...cfg.renderOpts, revision: freshRev })

        const incContainer = document.createElement('div')
        incContainer.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...cfg.renderOpts, revision: rev })
        const stripIds = (html: string) => html.replace(/ data-(?:occ-id|node-id|bb-leaf)="\d+"/g, '')
        expect(stripIds(incContainer.innerHTML)).toBe(stripIds(freshContainer.innerHTML))

        // 2. Patch live DOM (with fallback to fresh HTML if patcher returns false)
        const patched = tryPatchVNextFastProse(container, rev, toBackendDelta(rev), cfg.renderOpts, prev)
        if (!patched) {
          container.innerHTML = incContainer.innerHTML
        }

        // 3. Both notice elements MUST still have all their rendered classes (e.g. .well / .lyne-notice)
        const allNotices = container.querySelectorAll(cfg.noticeSel)
        expect(allNotices.length, `both notices must keep their class after edit "${edit.insertedText}" with ${runtimeClass}`).toBe(2)
        const liveNotice = allNotices[0] as HTMLElement
        for (const cls of baseClasses) {
          expect(liveNotice.classList.contains(cls)).toBe(true)
        }
        if (patched) {
          expect(liveNotice.classList.contains(runtimeClass)).toBe(true)
        }
        // 4. Stripping runtime classes MUST match full render HTML
        expect(stripIds(stripRuntimeClasses(container))).toBe(stripIds(freshContainer.innerHTML))
      }

      // Step 1: Press Enter twice after [/centre]
      const afterCentre = sourceText(rev).indexOf('[/centre]') + '[/centre]'.length
      step({ start: afterCentre, end: afterCentre, insertedText: '\n' }, 'cursor-context')
      step({ start: afterCentre + 1, end: afterCentre + 1, insertedText: '\n' }, 'cursor-context')

      // Step 2: Type "Hi my name is (Username) I" character by character / burst
      step({ start: afterCentre + 2, end: afterCentre + 2, insertedText: 'H' }, 'cursor-context')
      step({ start: afterCentre + 3, end: afterCentre + 3, insertedText: 'i my name is (Username) I' }, 'cursor-context')

      // Step 3: Delete blank line between [/centre] and "Hi..."
      step({ start: afterCentre, end: afterCentre + 1, insertedText: '' }, 'cursor-highlight')

      // Step 4: Re-add blank line
      step({ start: afterCentre, end: afterCentre, insertedText: '\n' }, 'cursor-context')

      // Step 5: Type "'m" at end of line
      const endOfLine = sourceText(rev).indexOf('(Username) I') + '(Username) I'.length
      step({ start: endOfLine, end: endOfLine, insertedText: "'m" }, 'cursor-context')

      // Step 6: Delete the whole line content
      const lineStart = sourceText(rev).indexOf('Hi my name')
      const lineEnd = sourceText(rev).indexOf('\n[/notice]')
      step({ start: lineStart, end: lineEnd, insertedText: '' }, 'cursor-highlight')
    })

    it(`[${cfg.name}] preserves [centre] classes when cursor-context/cursor-highlight is active during nested edits`, () => {
      const initial = '[centre]\n[b]Header[/b]\n[/centre]\n[notice]After[/notice]'
      let rev = createDocumentRevision(initial, cfg.revOpts)
      const container = document.createElement('div')
      container.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...cfg.renderOpts, revision: rev })

      const centreEl = container.querySelector(cfg.centreSel) as HTMLElement
      expect(centreEl).toBeTruthy()
      const origClassAttr = centreEl.getAttribute('class')

      const prev = rev
      centreEl.classList.add('cursor-context')
      const pos = initial.indexOf('[/b]') + '[/b]'.length
      rev = applyEditToRevision(prev, { start: pos, end: pos, insertedText: '\n\nTyped line' })

      const patched = tryPatchVNextFastProse(container, rev, toBackendDelta(rev), cfg.renderOpts, prev)
      expect(patched).toBe(true)

      if (origClassAttr) {
        for (const cls of origClassAttr.split(/\s+/).filter(Boolean)) {
          expect(centreEl.classList.contains(cls)).toBe(true)
        }
      }
      expect(centreEl.classList.contains('cursor-context')).toBe(true)

      const freshRev = createDocumentRevision(sourceText(rev), cfg.revOpts)
      const freshDiv = document.createElement('div')
      freshDiv.innerHTML = renderVNextDocumentHtml(freshRev.syntax, freshRev.source, { ...cfg.renderOpts, revision: freshRev })
      const stripIds = (html: string) => html.replace(/ data-(?:occ-id|node-id|bb-leaf)="\d+"/g, '')
      expect(stripIds(stripRuntimeClasses(container))).toBe(stripIds(freshDiv.innerHTML))
    })

    it(`[${cfg.name}] preserves spoilerbox / box classes alongside js-spoilerbox--open and cursor-context`, () => {
      const initial = '[box=Info]\nLine 1\n[/box]\n[notice]Tail[/notice]'
      let rev = createDocumentRevision(initial, cfg.revOpts)
      const container = document.createElement('div')
      container.innerHTML = renderVNextDocumentHtml(rev.syntax, rev.source, { ...cfg.renderOpts, revision: rev })

      const boxEl = container.firstElementChild as HTMLElement
      expect(boxEl).toBeTruthy()
      const origClasses = Array.from(boxEl.classList)

      const prev = rev
      boxEl.classList.add('js-spoilerbox--open', 'cursor-context')
      const pos = initial.indexOf('Line 1') + 'Line 1'.length
      rev = applyEditToRevision(prev, { start: pos, end: pos, insertedText: '\n\nLine 2' })

      const patched = tryPatchVNextFastProse(container, rev, toBackendDelta(rev), cfg.renderOpts, prev)
      expect(patched).toBe(true)
      for (const cls of origClasses) {
        expect(boxEl.classList.contains(cls)).toBe(true)
      }
      expect(boxEl.classList.contains('js-spoilerbox--open')).toBe(true)
      expect(boxEl.classList.contains('cursor-context')).toBe(true)
    })

    it(`[${cfg.name}] patchVNextBlocksInto preserves [notice] classes when cursor-context is active`, () => {
      const initial = '[notice]\nHello\n[/notice]\n[notice]\nWorld\n[/notice]'
      let rev = createDocumentRevision(initial, cfg.revOpts)
      const container = document.createElement('div')
      patchVNextBlocksInto(container, rev, { renderOptions: cfg.renderOpts })

      const noticeEl = container.querySelector(cfg.noticeSel) as HTMLElement
      expect(noticeEl).toBeTruthy()
      const origClasses = Array.from(noticeEl.classList)
      noticeEl.classList.add('cursor-context')

      const prev = rev
      const pos = initial.indexOf('Hello') + 'Hello'.length
      rev = applyEditToRevision(prev, { start: pos, end: pos, insertedText: '\n\nAdded' })
      patchVNextBlocksInto(container, rev, { delta: toBackendDelta(rev), renderOptions: cfg.renderOpts })

      for (const cls of origClasses) {
        expect(noticeEl.classList.contains(cls)).toBe(true)
      }
      expect(noticeEl.classList.contains('cursor-context')).toBe(true)
    })
  }
})
