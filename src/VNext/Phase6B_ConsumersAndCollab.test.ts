import { VNextSyntaxBackend } from './VNextSyntaxBackend'
import { describe, expect, it } from 'vitest'
import { applyEditsToSource } from '../Edits/applyEdits'
import { registerValidatorFixes } from '../Fixes/validatorFixes'
import {
  provideNeutralCodeActions,
  provideNeutralDocumentColors,
  provideNeutralDocumentSymbols,
  provideNeutralHover,
} from './VNextMonacoProviders'

describe('VNext Monaco providers', () => {

  it('3. Native Monaco Providers (colors, symbols, hover, quick fixes)', () => {
    registerValidatorFixes()
    const src = '[heading]Intro[/heading]\n[color=#ff2244]Red[/color]\n[b][i]cross[/b][/i]\n[u]unclosed'

    const backend = VNextSyntaxBackend.open(src, {
      dialect: 'osu', pairing: 'quasar', strictMode: false, tagRegistryVersion: 1,
    })
    try {

      const colors = provideNeutralDocumentColors(backend)
      expect(colors.length).toBeGreaterThanOrEqual(1)
      expect(colors[0].color.toLowerCase()).toBe('#ff2244')

      const symbols = provideNeutralDocumentSymbols(backend)
      expect(symbols.some((s) => s.kind === 'heading')).toBe(true)

      const hover = provideNeutralHover(backend, src.indexOf('Red'))
      expect(hover).not.toBeNull()

      const actions = provideNeutralCodeActions(backend)
      const unclosedAction = actions.find((a) => a.code === 'unclosed-tag')
      const crossedAction = actions.find((a) => a.code === 'crossed-tags')
      expect(unclosedAction).toBeDefined()
      expect(unclosedAction!.isAutomatic).toBe(true)
      expect(crossedAction).toBeDefined()
      expect(crossedAction!.isAutomatic).toBe(false)

      // Applying the unclosed-tag quick fix closes [u] cleanly
      const fixed = applyEditsToSource(src, [...unclosedAction!.edits])
      expect(fixed.endsWith('[/u]')).toBe(true)

    } finally {
      backend.dispose()
    }
  })
})
