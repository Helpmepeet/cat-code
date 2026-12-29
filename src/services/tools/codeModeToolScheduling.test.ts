import { expect, test } from 'bun:test'
import type { ToolUseContext } from '../../Tool.js'
import { acquireCodeModeToolLane, codeModeReadSlotsCover, ownBackgroundToolLane } from './codeModeToolScheduling.js'

function context(shared: object, abortController = new AbortController()): ToolUseContext {
  return { readFileState: shared, abortController } as unknown as ToolUseContext
}

async function pending(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([
    promise.then(() => false),
    new Promise<boolean>(resolve => setImmediate(() => resolve(true))),
  ])
}

test('prepared reads share a lane, and ordinary callers retain FIFO across the read barrier', async () => {
  const owner = context({})
  const endBackground = ownBackgroundToolLane(owner)
  const first = (await acquireCodeModeToolLane(owner, () => true))!
  const secondWaiting = acquireCodeModeToolLane(owner, () => true)
  expect(await pending(secondWaiting)).toBe(true)
  first.beginExecution(true)
  const second = (await secondWaiting)!
  expect(() => second.beginExecution(false)).toThrow('eligibility changed')
  second.beginExecution(true)
  const ordinaryWaiting = acquireCodeModeToolLane(owner)
  const laterReadWaiting = acquireCodeModeToolLane(owner, () => true)
  expect(await pending(ordinaryWaiting)).toBe(true)
  expect(await pending(laterReadWaiting)).toBe(true)
  first.release()
  expect(await pending(ordinaryWaiting)).toBe(true)
  second.release()
  const ordinary = (await ordinaryWaiting)!
  ordinary.beginExecution(false)
  expect(await pending(laterReadWaiting)).toBe(true)
  ordinary.release()
  const laterRead = (await laterReadWaiting)!
  laterRead.beginExecution(true)
  laterRead.release()
  endBackground()
  expect(await acquireCodeModeToolLane(owner)).toBeNull()
})

test('an abort settles a queued reservation without overtaking a live owner', async () => {
  const key = {}
  const owner = context(key)
  const releaseBackground = ownBackgroundToolLane(owner)
  const first = (await acquireCodeModeToolLane(owner))!
  const cancelled = new AbortController()
  const skipped = acquireCodeModeToolLane(context(key, cancelled), () => true)
  const successor = acquireCodeModeToolLane(owner)
  cancelled.abort()
  expect(await skipped).toBeUndefined()
  expect(await pending(successor)).toBe(true)
  releaseBackground()
  expect(await pending(successor)).toBe(true)
  first.release()
  ;(await successor)!.release()
  expect(await acquireCodeModeToolLane(owner)).toBeNull()
})

test('eligibility is checked once the prior owner reaches its effect boundary', async () => {
  const owner = context({})
  const endBackground = ownBackgroundToolLane(owner)
  let eligible = true
  const first = (await acquireCodeModeToolLane(owner, () => true))!
  const second = acquireCodeModeToolLane(owner, () => eligible)
  eligible = false
  first.beginExecution(true)
  expect(await pending(second)).toBe(true)
  expect(await acquireCodeModeToolLane(context({}))).toBeNull()
  first.release()
  ;(await second)!.release()
  endBackground()
})

test.each(['drain', 'cancel'] as const)('a preparing read retains its lane position when readers %s', async action => {
  const key = {}
  const owner = context(key)
  const close = ownBackgroundToolLane(owner)
  const first = (await acquireCodeModeToolLane(owner, () => true))!
  first.beginExecution(true)
  const second = (await acquireCodeModeToolLane(owner, () => true))!
  second.beginExecution(true)
  const preparingContext = context(key)
  const preparing = (await acquireCodeModeToolLane(preparingContext, () => true))!
  const order: string[] = []
  const exclusive = preparing.waitForExclusive()!.then(() => order.push('preparing'))
  const following = acquireCodeModeToolLane(owner, action === 'drain' ? () => true : undefined).then(slot => {
    order.push('following')
    slot?.release()
  })
  try {
    expect(() => preparing.beginExecution(false)).toThrow('Read overlap eligibility changed')
    first.release()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(order).toEqual([])
    if (action === 'cancel') {
      preparingContext.abortController.abort()
      await exclusive
      preparing.release()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(order).toEqual(['preparing'])
      second.release()
    } else {
      second.release()
      await exclusive
      expect(order).toEqual(['preparing'])
      preparing.beginExecution(false)
      preparing.release()
    }
    await following
    expect(order).toEqual(['preparing', 'following'])
  } finally {
    first.release()
    second.release()
    preparing.release()
    close()
  }
})

test('a shell can yield to reads and retain its completion barrier across cancellation', async () => {
  const key = {}
  const owner = context(key)
  const end = ownBackgroundToolLane(owner)
  const shell = (await acquireCodeModeToolLane(owner))!
  shell.beginExecution(false)
  const inspection = acquireCodeModeToolLane(owner, () => true)
  expect(await pending(inspection)).toBe(true)
  shell.allowReads()
  const read = (await inspection)!
  read.beginExecution(true)
  const controller = new AbortController()
  const stopped = acquireCodeModeToolLane(context(key, controller))
  const write = acquireCodeModeToolLane(owner)
  controller.abort()
  expect(await stopped).toBeUndefined()
  read.release()
  expect(await pending(write)).toBe(true)
  shell.release()
  shell.allowReads()
  const next = (await write)!
  next.beginExecution(false)
  next.release()
  end()
  expect(await acquireCodeModeToolLane(owner)).toBeNull()
})

function child(cellId: string, toolName: string) {
  return { cellId, toolUseId: cellId + ':' + toolName, toolName }
}

test('an eligible Bash reader may pass the managed shell but cannot overtake a queued write', async () => {
  const owner = context({})
  const end = ownBackgroundToolLane(owner)
  const shell = (await acquireCodeModeToolLane(owner, undefined, child('a', 'Bash')))!
  shell.beginExecution(false)
  shell.allowReads(() => true)
  const read = (await acquireCodeModeToolLane(owner, () => true, child('b', 'Bash')))!
  read.beginExecution(true)
  const write = acquireCodeModeToolLane(owner, undefined, child('c', 'Write'))
  const bash = acquireCodeModeToolLane(owner, () => true, child('d', 'Bash'))
  expect(await pending(write)).toBe(true)
  expect(await pending(bash)).toBe(true)
  shell.release()
  expect(await pending(write)).toBe(true)
  read.release()
  const writing = (await write)!
  writing.beginExecution(false)
  expect(await pending(bash)).toBe(true)
  writing.release()
  ;(await bash)!.release()
  end()
})

test('only a live execution read slot attests released reader admission', async () => {
  const owner = context({})
  const end = ownBackgroundToolLane(owner)
  const writer = child('a', 'Bash')
  const reader = child('b', 'Bash')
  const shell = (await acquireCodeModeToolLane(owner, undefined, writer))!
  shell.beginExecution(false)
  shell.allowReads(() => true)
  expect(codeModeReadSlotsCover(owner, 'a', [writer.toolUseId])).toBe(false)
  const slot = (await acquireCodeModeToolLane(owner, () => true, reader))!
  expect(codeModeReadSlotsCover(owner, 'b', [reader.toolUseId])).toBe(false)
  slot.beginExecution(true)
  expect(codeModeReadSlotsCover(owner, 'b', [reader.toolUseId])).toBe(true)
  expect(codeModeReadSlotsCover(owner, 'b', [reader.toolUseId, 'unreleased'])).toBe(false)
  slot.release()
  expect(codeModeReadSlotsCover(owner, 'b', [reader.toolUseId])).toBe(false)
  shell.release()
  end()
})

test('a prepared Bash read cannot start after a live shell-sharing fence changes', async () => {
  const owner = context({})
  const end = ownBackgroundToolLane(owner)
  const shell = (await acquireCodeModeToolLane(owner, undefined, child('a', 'Bash')))!
  shell.beginExecution(false)
  let safe = true
  shell.allowReads(() => safe)
  const read = (await acquireCodeModeToolLane(owner, () => true, child('b', 'Bash')))!
  safe = false
  expect(() => read.beginExecution(true)).toThrow('Read overlap eligibility changed')
  read.release()
  shell.release()
  end()
})
