import { expect, test } from 'vitest'
import { textParts } from './text-parts'

test.each([
  ['nothing', ''],
  ['a short text', 'Hello\nthere'],
  ['a text of one part', 'x'.repeat(250)]
])('%s is one part', (_, text) => {
  expect(textParts(text)).toEqual([text])
})

test.each([
  ['letters without a space', 'x'.repeat(60_000)],
  ['words', 'some words '.repeat(5000)],
  ['family emoji', '👨‍👩‍👧‍👦'.repeat(2000)],
  ['letters with marks', 'e\u0301\u0323'.repeat(5000)],
  ['one letter with thousands of marks', `x${'\u0301'.repeat(5000)}`],
  ['one emoji joined to itself for ever', '👩\u200d'.repeat(5000)],
  ['flags', '🇨🇳'.repeat(1000)],
  ['halves of characters', '\ud83d'.repeat(1000)]
])('%s: the parts are the text, and none is long', (_, text) => {
  const parts = textParts(text)
  expect(parts.join('')).toBe(text)
  expect(Math.max(...parts.map((p) => p.length))).toBeLessThanOrEqual(250)
  // No text is drawn as thousands of parts
  expect(parts.length).toBeLessThan(text.length / 100)
})

test('no part ends within a character', () => {
  for (const character of ['👨‍👩‍👧‍👦', 'e\u0301\u0323', '🇨🇳', '\r\n']) {
    for (const part of textParts(`a${character.repeat(1000)}`)) {
      expect(part.replace(/^a/, '').replaceAll(character, '')).toBe('')
    }
  }
})

test('a character longer than a part is cut, but not within a code point', () => {
  // Each begins one unit later, so that a part would end between two halves in one of them
  for (const text of ['👩\u200d'.repeat(5000), `a${'👩\u200d'.repeat(5000)}`, `ab${'👩\u200d'.repeat(5000)}`]) {
    for (const part of textParts(text)) expect(Buffer.from(part).toString()).toBe(part)
  }
})
