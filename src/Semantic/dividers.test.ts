import { describe, expect, it } from 'vitest'
import { composeDividerBody, isDividerText, parseDividerBody, textWithoutDividers } from './dividers'

describe('isDividerText', () => {
  it.each([
    '━━━━━━━━━━', '----------', '- - - - -', '=-=-=-=-=', '-x-x-x-x-x-', '⊱ ───── ✦ ───── ⊰', '─── ツ ───',
    '▬▬ι═══════ﺤ═══════ι▬▬', '⋆.˚ ☾⭒.˚', '✧･ﾟ: *✧･ﾟ:*', '⋅˚₊‧ ୨୧ ‧₊˚ ⋅', 'ʚ♡ɞ', 'ʚɞ', '𓆩♡𓆪', '𓂃𓈒𓏸',
    '꧁━━━━━━━━꧂', '•┈┈┈୨♡୧┈┈┈•', 'ılı.lıllılı.ıllı.ılı', '. . . . .', '',
  ])('%s is decoration', (line) => {
    expect(isDividerText(line)).toBe(true)
    expect(textWithoutDividers(line)).toBeNull()
  })

  it.each([
    'Luna', 'Hello!!!', '2', '永', 'ルナのページ', '내 페이지', 'Привет', 'ⓛⓤⓝⓐ', '𝓛𝓾𝓷𝓪', 'ʟᴜɴᴀ', 'สวัสดี', 'გამარჯობა',
    '🌸 Luna 🌸', 'my-osu-page', 'hahaha',
  ])('%s is words, and comes back as it was', (line) => {
    expect(isDividerText(line)).toBe(false)
    expect(textWithoutDividers(line)).toBe(line)
  })
})

describe('textWithoutDividers', () => {
  it.each([
    ['━━━ ✿ Luna ✿ ━━━', 'Luna'],
    ['=== About me ===', 'About me'],
    ['───自己紹介───', '自己紹介'],
    ['Luna ┈┈┈┈┈', 'Luna'],
    ['୨୧ ┈┈┈ my page ┈┈┈ ୨୧', 'my page'],
  ])('%s says %s', (line, words) => {
    expect(textWithoutDividers(line)).toBe(words)
  })
})

describe('parseDividerBody', () => {
  it('reads back what it wrote', () => {
    const body = composeDividerBody({ left: '⊱', fill: '─', center: '✦', count: 5, mirror: true, gap: 1 })
    expect(body).toBe('⊱───── ✦ ─────⊰')
    expect(composeDividerBody(parseDividerBody(body)!)).toBe(body)
  })
})
