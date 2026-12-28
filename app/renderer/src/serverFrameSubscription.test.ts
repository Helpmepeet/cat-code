import { expect, test } from 'bun:test'
import { PROTOCOL_VERSION, type CatCodeBridge, type ServerFrame } from '../../shared/protocol.js'
import { subscribeToServerFrames } from './serverFrameSubscription.js'

type Listener = Parameters<CatCodeBridge['subscribe']>[0]

function makeBridge(onSubscribe?: (listener: Listener) => void) {
  const listeners = new Set<Listener>()
  let subscriptions = 0
  let unsubscriptions = 0
  const bridge: Pick<CatCodeBridge, 'subscribe'> = {
    subscribe(listener) {
      subscriptions++
      onSubscribe?.(listener)
      listeners.add(listener)
      return () => {
        unsubscriptions++
        listeners.delete(listener)
      }
    },
  }
  return {
    bridge,
    get subscriptions() { return subscriptions },
    get unsubscriptions() { return unsubscriptions },
    deliver(frames: ServerFrame[]) {
      for (const listener of [...listeners]) listener(frames)
    },
  }
}

function batch(nonce: string): ServerFrame[] {
  return [{ kind: 'pong', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', nonce }]
}

test('listeners share one bridge subscription and receive the same batch in registration order', () => {
  const source = makeBridge()
  const received: Array<{ name: string; frames: ServerFrame[] }> = []
  const stopFirst = subscribeToServerFrames(source.bridge, frames => received.push({ name: 'first', frames }))
  const stopSecond = subscribeToServerFrames(source.bridge, frames => received.push({ name: 'second', frames }))
  expect(source.subscriptions).toBe(1)

  const frames = batch('one')
  source.deliver(frames)
  expect(received.map(entry => entry.name)).toEqual(['first', 'second'])
  expect(received[0]?.frames).toBe(frames)
  expect(received[1]?.frames).toBe(frames)

  stopFirst()
  stopFirst()
  expect(source.unsubscriptions).toBe(0)
  source.deliver(batch('two'))
  expect(received.map(entry => entry.name)).toEqual(['first', 'second', 'second'])

  stopSecond()
  stopSecond()
  expect(source.unsubscriptions).toBe(1)
  source.deliver(batch('three'))
  expect(received).toHaveLength(3)

  const stopAgain = subscribeToServerFrames(source.bridge, frames => received.push({ name: 'again', frames }))
  expect(source.subscriptions).toBe(2)
  source.deliver(batch('four'))
  expect(received.map(entry => entry.name)).toEqual(['first', 'second', 'second', 'again'])
  stopAgain()
  expect(source.unsubscriptions).toBe(2)
})

test('distinct bridges have isolated listeners and subscription lifetimes', () => {
  const first = makeBridge()
  const second = makeBridge()
  const received: ServerFrame[][] = []
  const stopFirst = subscribeToServerFrames(first.bridge, frames => received.push(frames))
  const stopSecond = subscribeToServerFrames(second.bridge, frames => received.push(frames))
  const firstBatch = batch('first')
  const secondBatch = batch('second')
  first.deliver(firstBatch)
  expect(received).toEqual([firstBatch])
  stopFirst()
  expect(first.subscriptions).toBe(1)
  expect(first.unsubscriptions).toBe(1)
  expect(second.subscriptions).toBe(1)
  expect(second.unsubscriptions).toBe(0)
  second.deliver(secondBatch)
  expect(received).toEqual([firstBatch, secondBatch])
  stopSecond()
  expect(second.unsubscriptions).toBe(1)
})

test('registering the same callback twice creates independent subscriptions', () => {
  const source = makeBridge()
  const received: ServerFrame[][] = []
  const listener: Listener = frames => received.push(frames)
  const stopFirst = subscribeToServerFrames(source.bridge, listener)
  const stopSecond = subscribeToServerFrames(source.bridge, listener)
  const frames = batch('one')
  source.deliver(frames)
  expect(received).toEqual([frames, frames])
  stopFirst()
  source.deliver(frames)
  expect(received).toEqual([frames, frames, frames])
  expect(source.unsubscriptions).toBe(0)
  stopSecond()
  expect(source.subscriptions).toBe(1)
  expect(source.unsubscriptions).toBe(1)
})

test('adding and removing listeners during delivery affects only subsequent batches', () => {
  const source = makeBridge()
  const received: string[] = []
  let stopSecond = () => {}
  let stopAdded: (() => void) | undefined
  const stopFirst = subscribeToServerFrames(source.bridge, () => {
    received.push('first')
    stopSecond()
    stopAdded ??= subscribeToServerFrames(source.bridge, () => received.push('added'))
  })
  stopSecond = subscribeToServerFrames(source.bridge, () => received.push('second'))
  const stopThird = subscribeToServerFrames(source.bridge, () => received.push('third'))

  source.deliver(batch('one'))
  expect(received).toEqual(['first', 'second', 'third'])
  source.deliver(batch('two'))
  expect(received).toEqual(['first', 'second', 'third', 'first', 'third', 'added'])
  expect(source.subscriptions).toBe(1)
  stopFirst()
  stopThird()
  stopAdded?.()
  expect(source.unsubscriptions).toBe(1)
})

test('the first listener receives synchronous delivery inside bridge.subscribe', () => {
  const frames = batch('synchronous')
  const source = makeBridge(listener => listener(frames))
  const received: ServerFrame[][] = []
  const stop = subscribeToServerFrames(source.bridge, delivered => received.push(delivered))
  expect(received).toHaveLength(1)
  expect(received[0]).toBe(frames)
  stop()
  expect(source.unsubscriptions).toBe(1)
})

test('a throwing bridge.subscribe leaves no stale listeners and can be retried', () => {
  const failure = new Error('subscribe failed')
  let attempt = 0
  const source = makeBridge(() => {
    if (++attempt === 1) throw failure
  })
  const received: string[] = []
  expect(() => subscribeToServerFrames(source.bridge, () => received.push('stale'))).toThrow(failure)
  const stop = subscribeToServerFrames(source.bridge, () => received.push('active'))
  expect(source.subscriptions).toBe(2)
  source.deliver(batch('retry'))
  expect(received).toEqual(['active'])
  stop()
  expect(source.unsubscriptions).toBe(1)
})
