import type { AccountsSnapshot } from '../shared/protocol.js'

/**
 * The latest account pool for decisions made while a chat starts. Launch opens a
 * chat before the first read lands, and an account change makes the held pool
 * wrong, so a read waits briefly in both cases. One missed wait is enough: later
 * chats do not wait again until something is published or invalidated.
 */
export function createAccountFacts(waitMs = 2_000) {
  const pending = () => {
    let resolve = () => {}
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  let pool: AccountsSnapshot | null = null
  let next: ReturnType<typeof pending> | null = pending()
  return {
    publish(value: AccountsSnapshot): void {
      pool = value
      next?.resolve()
      next = null
    },
    invalidate(): void {
      pool = null
      next ??= pending()
    },
    async read(): Promise<AccountsSnapshot | null> {
      const waiting = next
      if (waiting) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const missed = await Promise.race([
          waiting.promise.then(() => false),
          new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), waitMs) }),
        ])
        clearTimeout(timer)
        if (missed && next === waiting) next = null
      }
      return pool
    },
  }
}
