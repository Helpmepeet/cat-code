import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { WORKER_PORTRAITS, workerPortraitUrl } from './workerPortraits.js'

test('each cat ships only its Coats SVG, with no external resources', () => {
  const actual = readdirSync(new URL('./assets/worker-portraits/', import.meta.url)).sort()
  const expected = WORKER_PORTRAITS.map(portrait => portrait + '-coats.svg').sort()
  expect(actual).toEqual(expected)
  const markup = WORKER_PORTRAITS.map(portrait => readFileSync(new URL(workerPortraitUrl(portrait)), 'utf8'))
  expect(new Set(markup).size).toBe(WORKER_PORTRAITS.length)
  for (const svg of markup) {
    expect(svg).toContain('viewBox="0 0 15 15"')
    expect(svg).not.toMatch(/(?:href|src)\s*=|\burl\s*\(|<\s*(?:image|script|foreignObject)\b/i)
  }
})
