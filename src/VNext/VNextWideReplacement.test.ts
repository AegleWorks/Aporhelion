import { describe, expect, it } from 'vitest'
import type { DialectConfig } from './contracts'
import { walkPreorder } from './SyntaxCursor'
import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import type { VNextDocumentRevision } from './DocumentRevision'
import { exportVNextBBCode } from './VNextExporter'
import { assertRevisionInvariants } from './invariants'

function rows(r: VNextDocumentRevision) {
  const list: unknown[] = []
  walkPreorder(r.syntax, n => list.push([n.kindName,n.utf16Start,n.utf16End,n.leading,n.trailing,n.attrText,n.syntheticText]), r.source)
  return list
}
const base = '[box=α][b]Árbol 🌸[/b][/box]\r\n[code]x[/code]\n'.repeat(990)
const nextText = '[list][*]δ\r\n[*][color=#E10F9A]🌟[/color][/list]\n'.repeat(990)
const diags = (b: VNextSyntaxBackend) => b.diagnostics().map(d => [d.start, d.end, d.code])

describe.each(['osu','quasar'] as const)('large genuine replacement (%s)', pairing => {
  const config: DialectConfig = { dialect: pairing === 'osu' ? 'osu' : 'miliastry', pairing, strictMode:false, tagRegistryVersion:1 }
  it.each([50,90,100])('matches an independently parsed document when replacing %i percent', percent => {
    const width = Math.ceil(base.length * percent / 100), start=Math.floor((base.length-width)/2)
    const payload = (percent === 100 ? 'Plain text ☃ '.repeat(5000) : nextText).slice(0,width) + (percent === 90 ? '\r\n[code]shift🌸[/code]' : '')
    const expected = base.slice(0,start)+payload+base.slice(start+width)
    const b=VNextSyntaxBackend.open(base,config), ref=VNextSyntaxBackend.open(expected,config)
    try {
      const before=b.store.current; let events=0; b.on('revision_changed',()=>events++)
      const result=b.applyEdit({start,end:start+width,insertedText:payload})
      if(!result.ok)throw result.error
      const r=b.store.current, truth=ref.store.current
      expect(events).toBe(1);expect(r.parentRevisionId).toBe(before.id)
      expect(result.delta?.repairScope).toBe('full-document')
      expect(r.syntax.root.occurrenceId).not.toBe(before.syntax.root.occurrenceId)
      expect(r.source.slice(0,r.source.utf16Length)).toBe(expected)
      expect(typeof r.source.reader === 'string' || r.source.reader.isMaterialized).toBe(percent === 100)
      expect(rows(r)).toEqual(rows(truth))
      expect(r.tokenIndex.pages.map(p=>p.summary)).toEqual(truth.tokenIndex.pages.map(p=>p.summary))
      expect(b.renderHtml()).toBe(ref.renderHtml());expect(diags(b)).toEqual(diags(ref))
      expect(typeof r.source.reader === 'string' || r.source.reader.isMaterialized).toBe(percent === 100)
      expect(exportVNextBBCode(r.syntax,r.source,{target:'osu'})).toBe(exportVNextBBCode(truth.syntax,truth.source,{target:'osu'}))
      assertRevisionInvariants(r)
      expect(b.undo()?.revisionId).toBe(before.id);expect(b.canUndo).toBe(false);expect(b.redo()?.revisionId).toBe(r.id)
    } finally{b.dispose();ref.dispose()}
  })
  it('does not force whole-document repair when a wide ordinary prose edit is local',()=>{
    const b=VNextSyntaxBackend.open('z'.repeat(50000),config)
    try {
      const tx=b.applyEdit({start:100,end:40000,insertedText:'a'.repeat(29000)})
      if(!tx.ok)throw tx.error
      expect(tx.delta?.repairScope).toBe('fast-prose')
      const r=b.store.current
      expect(typeof r.source.reader !== 'string' && !r.source.reader.isMaterialized).toBe(true)
    } finally{b.dispose()}
  })
})
