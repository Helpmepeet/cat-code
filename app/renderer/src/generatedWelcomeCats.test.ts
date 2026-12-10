import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { generatedWelcomeCats } from './generatedWelcomeCats.js'

test('Welcome rotation includes every optimized action image exactly once', () => {
  const folder = new URL('./assets/generated-welcome-cats/', import.meta.url)
  const displayNames = readdirSync(folder).filter(name => name.endsWith('.webp')).sort()
  expect(generatedWelcomeCats.map(image => basename(image)).sort()).toEqual(displayNames)
  let total = 0
  for (const name of displayNames) {
    const file = new URL(name, folder)
    const header = readFileSync(file).subarray(0, 12)
    expect(header.subarray(0, 4).toString()).toBe('RIFF')
    expect(header.subarray(8, 12).toString()).toBe('WEBP')
    total += statSync(file).size
  }
  // Keep the full rotation at 2x display resolution with lossless transparency.
  expect(total).toBeLessThan(25_000_000)
})
