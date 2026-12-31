import { expect, test } from 'bun:test'
import type { AccountsSnapshot } from '../shared/protocol.js'
import { createAccountFacts } from './accountFacts.js'

const pool = (poolCount: number) => ({ poolCount }) as AccountsSnapshot

test('the chat opened at launch waits for the first account read', async () => {
  const facts = createAccountFacts(1_000)
  const reading = facts.read()
  facts.publish(pool(1))
  expect(await reading).toEqual(pool(1))
})

test('an account change is re-read instead of answered from the old pool', async () => {
  const facts = createAccountFacts(1_000)
  facts.publish(pool(1))
  facts.invalidate()
  const reading = facts.read()
  facts.publish(pool(2))
  expect(await reading).toEqual(pool(2))
})

test('a read that never lands delays one chat, not every chat', async () => {
  const facts = createAccountFacts(30)
  expect(await facts.read()).toBeNull()
  const started = performance.now()
  expect(await facts.read()).toBeNull()
  expect(performance.now() - started).toBeLessThan(20)
  facts.publish(pool(3))
  expect(await facts.read()).toEqual(pool(3))
})
