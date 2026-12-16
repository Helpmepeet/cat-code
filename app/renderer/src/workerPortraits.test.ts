import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { WORKER_PORTRAIT_LOOKS, WORKER_PORTRAITS, workerPortraitUrl } from './workerPortraits.js'

test('each selectable cat ships both standalone SVG looks, with no external resources', () => {
  const actual = readdirSync(new URL('./assets/worker-portraits/', import.meta.url)).sort()
  const expected = WORKER_PORTRAITS.flatMap(portrait => WORKER_PORTRAIT_LOOKS.map(look => `${portrait}-${look}.svg`)).sort()
  expect(actual).toEqual(expected)
  for (const look of WORKER_PORTRAIT_LOOKS) {
    const markup = WORKER_PORTRAITS.map(portrait => readFileSync(new URL(workerPortraitUrl(portrait, look)), 'utf8'))
    expect(new Set(markup).size).toBe(WORKER_PORTRAITS.length)
    for (const svg of markup) {
      expect(svg).toContain('viewBox="0 0 15 15"')
      expect(svg).not.toMatch(/(?:href|src)\s*=|\burl\s*\(|<\s*(?:image|script|foreignObject)\b/i)
    }
  }
})
