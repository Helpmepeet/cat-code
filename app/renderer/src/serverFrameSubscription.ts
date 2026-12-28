import type { CatCodeBridge } from '../../shared/protocol.js'

type FrameSource = Pick<CatCodeBridge, 'subscribe'>
type Listener = Parameters<FrameSource['subscribe']>[0]
type Subscription = {
  listeners: readonly { receive: Listener }[]
  disconnect: () => void
}

const subscriptions = new WeakMap<FrameSource, Subscription>()

// Keep the long-lived callback independent of the first listener's lifetime.
function connect(bridge: FrameSource, subscription: Subscription): void {
  subscriptions.set(bridge, subscription)
  try {
    subscription.disconnect = bridge.subscribe(frames => {
      for (const { receive } of subscription.listeners) receive(frames)
    })
  } catch (error) {
    subscriptions.delete(bridge)
    throw error
  }
}

// Each bridge subscription copies the full batch across context isolation and
// records another preload receipt. Share one delivery in the renderer. Replace
// the listener list only on registration changes so dispatch keeps its initial
// order even when a question settles and unsubscribes mid-batch.
export function subscribeToServerFrames(bridge: FrameSource, receive: Listener): () => void {
  const registration = { receive }
  const existing = subscriptions.get(bridge)
  const subscription: Subscription = existing ?? { listeners: [], disconnect: () => {} }
  subscription.listeners = [...subscription.listeners, registration]
  if (!existing) connect(bridge, subscription)

  return () => {
    if (!subscription.listeners.includes(registration)) return
    subscription.listeners = subscription.listeners.filter(item => item !== registration)
    if (subscription.listeners.length === 0) {
      subscriptions.delete(bridge)
      subscription.disconnect()
    }
  }
}
