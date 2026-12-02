// Who was on the eval's server, and when. The recording is shortened for
// watching (recording.mjs), which hides how long the cogent took, so each
// task's metrics say how long the cogent's player was there.

/**
 * Keeps each player's stays on the server: `joined(name)` and `left(name)`
 * as they happen, and `stays(name)` for one player's stays, or everyone's
 * when no name is given.
 * @returns {{ joined, left, stays: (name?: string) => { from: number, to: number | null }[] }}
 *   a stay's times are in milliseconds, and `to` is null while the player is still on
 */
export function createPresence ({ now = Date.now } = {}) {
  const byName = new Map()
  return {
    joined (name, at = now()) {
      const stays = byName.get(name) ?? []
      byName.set(name, stays)
      // Told twice of the same join: it is one stay.
      if (stays.at(-1)?.to !== null) stays.push({ from: at, to: null })
    },
    left (name, at = now()) {
      const stay = byName.get(name)?.at(-1)
      if (stay?.to === null) stay.to = at
    },
    stays: (name) => name === undefined ? [...byName.values()].flat() : byName.get(name) ?? []
  }
}

/**
 * How many seconds of the window from `startMs` to `endMs` fall inside the
 * stays, to a tenth of a second. Stays that overlap (two players') are
 * counted once.
 */
export function secondsOnServer (stays, startMs, endMs) {
  const inWindow = stays
    .map(({ from, to }) => ({ from: Math.max(from, startMs), to: Math.min(to ?? endMs, endMs) }))
    .filter(({ from, to }) => to > from)
    .sort((one, other) => one.from - other.from)
  let ms = 0
  let countedTo = startMs
  for (const { from, to } of inWindow) {
    if (to <= countedTo) continue
    ms += to - Math.max(from, countedTo)
    countedTo = to
  }
  return Math.round(ms / 100) / 10
}
