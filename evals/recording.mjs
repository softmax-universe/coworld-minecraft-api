// Shortens the pilot's recording for the people who watch it. A recording as
// the recorder leaves it plays back badly in minecraft-web-client:
//
// - The recorder writes each of the pilot's own once-a-second position
//   reports as a `position` packet from the server, which is a teleport. The
//   pilot never moves, so nearly all of them repeat the one before, and each
//   resets the viewer's camera.
// - While the cogent thinks, the server sends nothing but `update_time` once
//   a second, and the viewer plays that back as minutes of an empty arena.
//
// How long things really took is in events.json and in the tasks' times in
// results.json, which nothing here touches.
//
// The viewer plays a recording from its first packet and cannot skip ahead.
// So the eval marks in the recording where each task starts, and writes one
// replay per task: the world as it stood when the task was given, sent at
// once, then that task's packets, and nothing of the tasks after it.

export const DEFAULT_MAX_GAP_MS = 1500
export const DEFAULT_TAIL_MS = 3000

// A packet's line: `S play:<name> +<ms since the line before> <json>`.
const PACKET = /^([SC]) ([^ :]+):([^ :]+) \+(\d+)(?= |$)/

/** What a `position` packet's JSON says of where the player is and looks, as one string. Null when it cannot be read. */
function placeOf (json) {
  try {
    const { x, y, z, yaw, pitch } = JSON.parse(json)
    const place = [x, y, z, yaw, pitch]
    return place.every((number) => typeof number === 'number') ? place.join(' ') : null
  } catch {
    return null
  }
}

/**
 * The text of a .packets.txt file, shortened:
 *
 * - A `position` packet from the server is left out when its x, y, z, yaw
 *   and pitch are those of the last one kept. The first one after a
 *   `respawn` is always kept: a client waits for it before it shows the world.
 * - Every `update_time` packet but the first is left out. The first tells a
 *   viewer the time of day, which an eval fixes at noon.
 * - The time of a packet left out is added to the next packet kept, and then
 *   no packet waits longer than `maxGapMs` after the one before it.
 *
 * The packets kept are in the order they came, and nothing in them changes
 * but that time. A line that is not a packet's (the header, a blank line, a
 * comment, anything this does not know) is passed on as it is.
 */
export function trimRecording (text, { maxGapMs = DEFAULT_MAX_GAP_MS } = {}) {
  const kept = []
  // The time of the packets left out since the last one kept.
  let carried = 0
  let lastPlace = null
  let timeIsKnown = false
  text.split('\n').forEach((line, index) => {
    // The first line is the header.
    const match = index > 0 && PACKET.exec(line)
    if (!match) {
      kept.push(line)
      return
    }
    const [head, side, state, name, ms] = match
    const waited = Number(ms) + carried
    if (side === 'S' && state === 'play' && name === 'update_time') {
      if (timeIsKnown) {
        carried = waited
        return
      }
      timeIsKnown = true
    }
    if (side === 'S' && state === 'play' && name === 'respawn') lastPlace = null
    if (side === 'S' && state === 'play' && name === 'position') {
      const place = placeOf(line.slice(head.length))
      if (place !== null && place === lastPlace) {
        carried = waited
        return
      }
      // One that cannot be read is kept, and so is the one after it.
      lastPlace = place
    }
    carried = 0
    const gap = Math.min(waited, maxGapMs)
    kept.push(gap === Number(ms) ? line : `${side} ${state}:${name} +${gap}${line.slice(head.length)}`)
  })
  return kept.join('\n')
}

/**
 * The line that marks where a task starts. The viewer's reader skips a line
 * that starts with `#`, and so does trimRecording.
 */
export const taskMark = (taskId) => `# task ${taskId}`

/** The name the platform gives a task's replay in EVAL_UPLOADS. */
export const taskReplayName = (taskId) => `${taskId}.replay`

const isTaskMark = (line) => line.startsWith('# task ')

/**
 * One task's replay, from the whole recording: a .packets.txt text that
 * opens at the task and ends with it.
 *
 * - Every packet before the task's mark waits +0. The viewer waits a
 *   packet's time after it sends that packet, so it sends the world and all
 *   that happened before the task at once.
 * - The task's own packets are as the recording has them.
 * - The task ends where the next task's mark is, or where the recording
 *   ends. The packets of the `tailMs` after that are kept, so that the last
 *   thing done is seen; the rest are left out.
 *
 * Null when the recording has no mark for the task: it never started.
 */
export function taskReplay (text, taskId, { tailMs = DEFAULT_TAIL_MS } = {}) {
  const lines = text.split('\n')
  const mark = lines.indexOf(taskMark(taskId))
  if (mark < 0) return null
  const kept = lines.slice(0, mark + 1)
  for (let index = 1; index < mark; index++) {
    const match = PACKET.exec(kept[index])
    if (!match || match[4] === '0') continue
    const [head, side, state, name] = match
    kept[index] = `${side} ${state}:${name} +0${kept[index].slice(head.length)}`
  }
  // Since the task ended: null while it runs, then the time played.
  let after = null
  for (const line of lines.slice(mark + 1)) {
    if (isTaskMark(line)) {
      after ??= 0
      continue
    }
    if (after !== null) {
      const match = PACKET.exec(line)
      if (match) after += Number(match[4])
      if (after > tailMs) break
    }
    kept.push(line)
  }
  // A file's last line ends.
  if (kept.at(-1) !== '') kept.push('')
  return kept.join('\n')
}
