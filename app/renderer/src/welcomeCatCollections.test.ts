import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { basename } from 'node:path'
import { welcomeCatPoses, welcomeCatActions } from './welcomeCatCollections.js'

test('original mascot poses and generated action scenes cover separate asset families', () => {
  const originals = readdirSync(new URL('./assets/mascot-100/', import.meta.url))
    .filter(name => name.endsWith('.png')).sort()
  expect(welcomeCatPoses.map(image => basename(image)).sort()).toEqual(originals)
  expect(welcomeCatPoses.every(image => image.includes('/assets/mascot-100/'))).toBe(true)
  expect(welcomeCatActions.every(image => image.includes('/assets/generated-welcome-cats/'))).toBe(true)
  expect(new Set([...welcomeCatPoses, ...welcomeCatActions]).size)
    .toBe(welcomeCatPoses.length + welcomeCatActions.length)
})
