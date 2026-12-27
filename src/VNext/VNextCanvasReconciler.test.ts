import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDocumentRevision, type VNextDocumentRevision } from './DocumentRevision'
import {
  domPointOfSourceOffsetVNext,
  exactSourceOffsetVNext,
  sourceOffsetOfDomPointVNext,
  sourceOffsetOfVNextText,
  textOffsetOfVNextSource,
} from './VNextCanvasPositions'
import {
  reconcileVNextDomToEditPlan,
  serializeDomToBBCode,
} from './VNextSurgicalReconciler'
import {
  OwnedVNextCanvasHost,
  VNextCanvasDocument,
  type VNextCanvasHost,
} from './VNextCanvasDocument'
import { replaceWithLineBreakVNext, toggleInlineFormatPlan } from './VNextCommands'

function makeRev(source: string, dialect: 'osu' | 'miliastry' | 'lyne' = 'lyne'): VNextDocumentRevision {
  return createDocumentRevision(source, {
    dialect,
    pairing: dialect === 'osu' ? 'osu' : 'quasar',
    strictMode: false,
    tagRegistryVersion: 1,
  })
}

function makeContainer(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

// ─── 1. VNextCanvasPositions ─────────────────────────────────────────────────

describe('VNextCanvasPositions DOM <-> UTF-16 source mapping', () => {
  it('round-trips source offsets <-> DOM points inside formatted text and effect runs', () => {
    const container = makeContainer()
    try {
      const host = new OwnedVNextCanvasHost('[b]Hello[/b] [color=#ff0000]World[/color]')
      const canvas = new VNextCanvasDocument(container, { host })
      canvas.show({ repaint: true })

      const rev = canvas.revision!
      // Inside "Hello": source offset 5 is 'l' (index 2 of "Hello")
      const pt = domPointOfSourceOffsetVNext(rev, container, 5)
      expect(pt).not.toBeNull()
      expect(pt!.node.nodeType).toBe(3)
      expect(sourceOffsetOfDomPointVNext(rev, container, pt!.node, pt!.offset)).toBe(5)
      expect(exactSourceOffsetVNext(rev, container, pt!.node, pt!.offset)).toBe(5)

      // Markup-stripped text coordinate round-trip
      const textOff = textOffsetOfVNextSource(rev, 5)
      expect(textOff).toBe(2)
      expect(sourceOffsetOfVNextText(rev, textOff)).toBe(5)

      // Selection read/restore round-trip
      expect(canvas.restoreSelection({ start: 3, end: 8 })).toBe(true)
      expect(canvas.readSelection()).toEqual({ start: 3, end: 8 })

      canvas.dispose()
    } finally {
      container.remove()
    }
  })

  it('pairs per-letter effect spans ([gradient]) back to exact source offsets', () => {
    const container = makeContainer()
    try {
      const host = new OwnedVNextCanvasHost('[gradient=#ff0000,#0000ff]ABCD[/gradient]')
      const canvas = new VNextCanvasDocument(container, { host })
      canvas.show({ repaint: true })

      const rev = canvas.revision!
      const startOfC = '[gradient=#ff0000,#0000ff]AB'.length
      const pt = domPointOfSourceOffsetVNext(rev, container, startOfC)
      expect(pt).not.toBeNull()
      expect(sourceOffsetOfDomPointVNext(rev, container, pt!.node, pt!.offset)).toBe(startOfC)

      canvas.dispose()
    } finally {
      container.remove()
    }
  })
})

// ─── 2. VNextSurgicalReconciler ──────────────────────────────────────────────

describe('VNextSurgicalReconciler cursor-native DOM -> VNextEditPlan', () => {
  it('reconciles surgical text leaf edits preserving author tag casing and hex spelling', () => {
    const container = makeContainer()
    try {
      const initial = '[box=Alpha][B][color=#FF00AA]hello[/color][/B][/box]\n[box=Beta]world[/box]'
      const host = new OwnedVNextCanvasHost(initial)
      const canvas = new VNextCanvasDocument(container, { host })
      canvas.show({ repaint: true })

      // Opening a spoilerbox is view state, NOT a document edit
      const box = container.querySelector('.js-spoilerbox')
      expect(box).not.toBeNull()
      box!.classList.add('js-spoilerbox--open')
      expect(canvas.reconcile().route).toBe('unchanged')

      // Mutate only the text node inside the second block ("world" -> "osu!")
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
      let targetText: Text | null = null
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (n.nodeValue === 'world') {
          targetText = n as Text
          break
        }
      }
      expect(targetText).not.toBeNull()
      targetText!.nodeValue = 'osu!'

      const rec = canvas.reconcile()
      expect(rec.route).toBe('surgical')
      expect(rec.hasChanges).toBe(true)
      expect(rec.counts.textLeaves).toBe(1)
      expect(canvas.lastDirtyBlocks).toBe(1)
      // Untouched first block preserves exact [B] and #FF00AA casing!
      expect(rec.resultingSource).toBe('[box=Alpha][B][color=#FF00AA]hello[/color][/B][/box]\n[box=Beta]osu![/box]')

      canvas.dispose()
    } finally {
      container.remove()
    }
  })

  it('preserves [gradient] wrapper on surgical typing inside single-wrapper effect docs', () => {
    const container = makeContainer()
    try {
      const host = new OwnedVNextCanvasHost('[gradient=#ff0000,#0000ff]Hello[/gradient]')
      const canvas = new VNextCanvasDocument(container, { host })
      canvas.show({ repaint: true })

      // Simulate browser rewriting text inside the effect container
      container.textContent = 'Hello World'
      const rec = reconcileVNextDomToEditPlan(canvas.revision!, container)
      expect(rec.route).toBe('surgical')
      expect(rec.resultingSource).toBe('[gradient=#ff0000,#0000ff]Hello World[/gradient]')

      canvas.dispose()
    } finally {
      container.remove()
    }
  })

  it('isolates structural HTML edits to ONLY the dirty block (element route) and serializes DOM cleanly', () => {
    const el = document.createElement('div')
    el.innerHTML = '<b>bold</b> <i>ital</i> <a href="https://osu.ppy.sh">osu</a>'
    expect(serializeDomToBBCode(el)).toBe('[b]bold[/b] [i]ital[/i] [url=https://osu.ppy.sh]osu[/url]')

    const container = makeContainer()
    try {
      const initial = '[box=One][B]KEEP_CASE[/B][/box]\n[box=Two]plain[/box]'
      const host = new OwnedVNextCanvasHost(initial)
      const canvas = new VNextCanvasDocument(container, { host })
      canvas.show({ repaint: true })

      // Structurally replace the second block wrapper's inner HTML with a <u> tag
      const secondWrapper = container.children[container.children.length - 1] as HTMLElement
      secondWrapper.innerHTML = '<u>underlined</u>'

      const rec = canvas.reconcile()
      expect(rec.route).toBe('element')
      expect(rec.counts.reserialized).toBe(1)
      // First block stayed byte-identical!
      expect(rec.resultingSource.startsWith('[box=One][B]KEEP_CASE[/B][/box]')).toBe(true)
      expect(rec.resultingSource).toContain('[u]underlined[/u]')

      canvas.dispose()
    } finally {
      container.remove()
    }
  })
})

// ─── 3. VNextCanvasDocument & OwnedVNextCanvasHost ───────────────────────────

describe('VNextCanvasDocument incremental patching, read-only guard, discard & history', () => {
  it.each([
    ['[box=T]first\nsecond[/box]', 'first'],
    ['[list]\n[*]first\n[*]second\n[/list]', 'first'],
    ['[box=T][i]first[/i]\n[/box]', 'first'],
    ['[notice]first[/notice]', 'first'],
    ['first', 'first'],
  ])('keeps the caret on the inserted line in a later block of %s', (body, word) => {
    const container = makeContainer()
    const source = 'prefix\n\n' + body
    const host = new OwnedVNextCanvasHost(source)
    const canvas = new VNextCanvasDocument(container, { host, renderOptions: { theme: 'osu' } })
    try {
      canvas.show({ repaint: true })
      const at = source.indexOf(word) + word.length
      const selection = { start: at, end: at }
      expect(canvas.restoreSelection(selection)).toBe(true)
      expect(canvas.readSelection()).toEqual(selection)
      const plan = replaceWithLineBreakVNext(canvas.revision!, selection)!
      canvas.edit(plan)
      expect(canvas.restoreSelection(plan.selection!)).toBe(true)
      const range = window.getSelection()!.getRangeAt(0)
      expect(exactSourceOffsetVNext(canvas.revision!, container, range.startContainer, range.startOffset))
        .toBe(plan.selection!.start)
    } finally {
      canvas.dispose()
      container.remove()
    }
  })

  it('preserves untouched block DOM identity across edits and supports undo/redo via OwnedVNextCanvasHost', () => {
    const container = makeContainer()
    try {
      const host = new OwnedVNextCanvasHost('[box=First]alpha[/box]\n[box=Second]beta[/box]')
      const canvas = new VNextCanvasDocument(container, { host })
      canvas.show({ repaint: true })

      const firstBlockBefore = container.children[0]
      expect(container.children.length).toBeGreaterThanOrEqual(2)

      // Apply an edit strictly inside the second block
      const rev = canvas.revision!
      const betaStart = canvas.source.indexOf('beta')
      const plan = toggleInlineFormatPlan(rev, { start: betaStart, end: betaStart + 4 }, 'bold')
      const stats = canvas.edit(plan)

      expect(stats?.mode).toBe('delta-blocks')
      expect(container.children[0]).toBe(firstBlockBefore)
      expect(canvas.source).toBe('[box=First]alpha[/box]\n[box=Second][b]beta[/b][/box]')

      // Undo & redo through OwnedVNextCanvasHost
      expect(host.canUndo).toBe(true)
      host.undo()
      canvas.show()
      expect(canvas.source).toBe('[box=First]alpha[/box]\n[box=Second]beta[/box]')

      host.redo()
      canvas.show()
      expect(canvas.source).toBe('[box=First]alpha[/box]\n[box=Second][b]beta[/b][/box]')

      canvas.dispose()
    } finally {
      container.remove()
    }
  })

  it('reverts DOM when a read-only VNextCanvasHost refuses edits, and discards dirty IME mutations locally', () => {
    const container = makeContainer()
    try {
      const fixedRev = makeRev('[box=Locked]cannot edit[/box]\n[box=Second]stay[/box]')
      const readOnlyHost: VNextCanvasHost = {
        current: () => fixedRev,
        apply: () => {
          // Intentionally refuse all edits (read-only session)
        },
      }

      const canvas = new VNextCanvasDocument(container, { host: readOnlyHost })
      canvas.show({ repaint: true })

      // Mutate DOM and attempt to commit via edit()
      const secondBefore = container.children[container.children.length - 1]
      const firstBlock = container.children[0] as HTMLElement
      firstBlock.textContent = 'HACKED'
      const rec = canvas.reconcile()
      canvas.edit(rec.plan)
      expect(container.textContent).toContain('cannot edit')
      expect(container.textContent).not.toContain('HACKED')

      // IME discardDomEdits restores dirty block without touching sibling identity
      const firstRef = container.children[0] as HTMLElement
      const siblingRef = container.children[container.children.length - 1]
      void secondBefore
      firstRef.textContent = 'IME_COMPOSITION_TEMP'
      canvas.discardDomEdits()
      expect(container.textContent).toContain('cannot edit')
      expect(container.children[container.children.length - 1]).toBe(siblingRef)

      canvas.dispose()
    } finally {
      container.remove()
    }
  })

  it('serializes osu! spoilerboxes, wells, and alignment classes back to BBCode', () => {
    const host = document.createElement('div')
    host.innerHTML =
      '<div class="js-spoilerbox bbcode-spoilerbox js-spoilerbox--open">' +
      '<a class="js-spoilerbox__link bbcode-spoilerbox__link" href="#">' +
      '<span class="bbcode-spoilerbox__link-icon"></span>' +
      '<span class="bbcode-spoilerbox__link-text">Title</span></a>' +
      '<div class="js-spoilerbox__body bbcode-spoilerbox__body">Inside</div></div>' +
      '<div class="well">Heads up</div>' +
      '<div class="bbcode__align-centre">Mid</div>' +
      '<div class="bbcode__align-right">End</div>' +
      '<div class="bbcode__align-left">Start</div>'
    expect(serializeDomToBBCode(host)).toBe(
      '[box=Title]Inside[/box][notice]Heads up[/notice][centre]Mid[/centre][right]End[/right][left]Start[/left]',
    )
  })
})

// ─── 4. Architectural Zero-Legacy Invariant ──────────────────────────────────

describe('VNext Canvas/Reconciler architectural purity', () => {
  it('imports zero legacy RedNode/HTMLRenderer/BBCodeExporter/BlockPatcher/HTMLDocumentModel modules', () => {
    const files = [
      'VNextCanvasPositions.ts',
      'VNextSurgicalReconciler.ts',
      'VNextCanvasDocument.ts',
    ]
    const forbidden = [
      'Syntax/RedNode',
      'Syntax/GreenNode',
      'Visitors/HTMLRenderer',
      'Visitors/BBCodeExporter',
      'Visitors/BlockPatcher',
      'Visitors/DOMMorpher',
      'HTML/HTMLDocumentModel',
      'Incremental/ChangeTracker',
      'Reconciler/',
    ]
    for (const file of files) {
      const src = readFileSync(resolve(__dirname, file), 'utf8')
      const importLines = src
        .split('\n')
        .filter((line) => /^\s*(import|export)\b.*from\s+['"]/.test(line))
        .join('\n')
      for (const bad of forbidden) {
        expect(importLines, `${file} must not import ${bad}`).not.toContain(bad)
      }
    }
  })
})
