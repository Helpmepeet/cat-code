import { expect, test } from 'bun:test'
import { RetainedText } from './retainedText.js'

test('retains distinct compacted text with identical samples', () => {
  const values = ['a', 'b', 'c', 'd'].map(character =>
    'x'.repeat(17) + character + 'x'.repeat(8192 - 18),
  )
  const sequence = [0, 1, 1, 2, 3, 0, 3, 3, 2, 1]
  const retained = sequence.map(index => new RetainedText(values[index]!))

  for (const text of retained) expect(text.compact()).toBe(true)
  for (let index = retained.length - 1; index >= 0; index--) {
    expect(retained[index]!.read()).toBe(values[sequence[index]!])
  }
})

test('preserves UTF-16 text when a lone surrogate collides with replacement text', () => {
  const prefix = 'x'.repeat(17)
  const suffix = 'x'.repeat(8192 - 18)
  const wellFormed = prefix + '\ufffd' + suffix
  const loneSurrogate = prefix + '\ud800' + suffix
  const replacement = new RetainedText(wellFormed)
  const malformed = new RetainedText(loneSurrogate)

  expect(replacement.compact()).toBe(true)
  expect(malformed.compact()).toBe(false)
  const reuse = new RetainedText(wellFormed)
  expect(reuse.compact()).toBe(true)
  expect(reuse.read()).toBe(wellFormed)
  expect(malformed.read()).toBe(loneSurrogate)
  expect(replacement.read()).toBe(wellFormed)
})
