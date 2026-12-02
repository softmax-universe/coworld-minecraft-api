// Two small helpers for waiting.

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Wait for a promise, but no longer than `ms`. Resolves true when the
 * promise settled in time and false when it did not. It never rejects.
 */
export function settledWithin (promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    const done = () => {
      clearTimeout(timer)
      resolve(true)
    }
    Promise.resolve(promise).then(done, done)
  })
}
