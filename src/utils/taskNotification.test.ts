import { expect, test } from 'bun:test'
import { formatTaskNotificationText, parseTaskNotificationDetails } from './taskNotification.js'

test('round-trips output separately from total usage without reading it from the answer', () => {
  const usage = { totalTokens: 1_132_902, toolUses: 29, durationMs: 225_026 }
  const result = 'Research complete.\nOutput tokens: 999999'
  const details = { summary: 'Agent @Hellman completed', result, usage }

  expect(parseTaskNotificationDetails(formatTaskNotificationText(details))?.usage).toEqual(usage)
  const withOutput = { ...usage, outputTokens: 4_399 }
  expect(parseTaskNotificationDetails(formatTaskNotificationText({ ...details, usage: withOutput }))?.usage).toEqual(withOutput)
})
