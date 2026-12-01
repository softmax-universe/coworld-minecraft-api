// The eval suites this Coworld offers, and how a task's check reads the
// world. A task is one plot, the RCON commands that lay it out, one
// instruction, and one check of the world's state. Every task sets up all it
// needs, so a task that fails does not make the next one impossible.
//
// In a task's commands and instruction, {X}, {Y} and {Z} are the plot's
// origin, where the cogent's player is put. {X+8} is 8 blocks east of it.

// The eval's world is flat: the grass is at y=-61 and players stand at y=-60.
export const GROUND_Y = -60

// One oak: a trunk five blocks tall, 8 blocks east of the origin and `dz`
// along z, with leaves.
const offset = (n) => (n >= 0 ? `+${n}` : `${n}`)
const tree = (dz) => [
  `fill {X+8} {Y} {Z${offset(dz)}} {X+8} {Y+4} {Z${offset(dz)}} minecraft:oak_log`,
  `fill {X+6} {Y+3} {Z${offset(dz - 2)}} {X+10} {Y+4} {Z${offset(dz + 2)}} minecraft:oak_leaves keep`,
  `fill {X+7} {Y+5} {Z${offset(dz - 1)}} {X+9} {Y+5} {Z${offset(dz + 1)}} minecraft:oak_leaves keep`
]

export const TUTORIAL = Object.freeze({
  id: 'tutorial',
  title: 'First steps',
  tasks: [
    {
      id: 'walk-to-marker',
      title: 'Walk to the gold block',
      timeoutSeconds: 600,
      plot: { x: 40, z: 0 },
      pilot: [-2, 0, 3],
      setup: ['setblock {X+12} {Y} {Z} minecraft:gold_block'],
      cleanup: ['setblock {X+12} {Y} {Z} minecraft:air'],
      moved: 'I moved you to {X} {Y} {Z} and emptied your inventory.',
      instruction: 'Walk to the gold block at {X+12} {Y} {Z} and stand next to it.',
      check: { kind: 'near', at: [12, 0, 0], within: 2.5 }
    },
    {
      id: 'gather-logs',
      title: 'Get 3 oak logs',
      timeoutSeconds: 1200,
      plot: { x: 0, z: 40 },
      pilot: [-2, 0, 3],
      setup: [...tree(0), ...tree(6), ...tree(-6)],
      cleanup: ['fill {X+5} {Y} {Z-9} {X+11} {Y+6} {Z+9} minecraft:air'],
      moved: 'I moved you to {X} {Y} {Z} and emptied your inventory.',
      instruction: 'Get 3 oak logs into your inventory. Oak trees stand 8 blocks east of you: one trunk is at {X+8} {Y} {Z}. You need no tool.',
      check: { kind: 'holds', item: 'minecraft:oak_log', count: 3 }
    },
    {
      id: 'craft-table',
      title: 'Craft a crafting table',
      timeoutSeconds: 900,
      plot: { x: -40, z: 0 },
      pilot: [2, 0, 3],
      setup: [],
      cleanup: [],
      // The logs are given so that this task does not depend on the last one.
      give: ['minecraft:oak_log', 4],
      moved: 'I moved you to {X} {Y} {Z}, emptied your inventory and gave you 4 oak logs.',
      instruction: 'Craft planks from them, then craft a crafting table and keep it in your inventory.',
      check: { kind: 'holds', item: 'minecraft:crafting_table', count: 1 }
    }
  ]
})

/** A copy of a suite with some time limits changed: `limits` maps a task ID to seconds. */
export function withTimeLimits (suite, limits = {}) {
  return { ...suite, tasks: suite.tasks.map((task) => ({ ...task, timeoutSeconds: limits[task.id] ?? task.timeoutSeconds })) }
}

/** Read `walk-to-marker=600,gather-logs=1200` (EVAL_TASK_SECONDS) into an object. */
export function parseTimeLimits (text = '') {
  const limits = {}
  for (const part of text.split(',').map((one) => one.trim()).filter(Boolean)) {
    const [id, seconds] = part.split('=')
    if (!(Number(seconds) > 0)) throw new Error(`EVAL_TASK_SECONDS: "${part}" is not <task id>=<seconds>`)
    limits[id] = Number(seconds)
  }
  return limits
}

/** The plot's origin as block coordinates. */
export function originOf (task) {
  return { x: task.plot.x, y: GROUND_Y, z: task.plot.z }
}

/** Replace {X}, {Y+4}, {Z-6} and the like with coordinates. */
export function expand (text, origin) {
  return text.replace(/\{([XYZ])([+-]\d+)?\}/g, (_, axis, delta) => String(origin[axis.toLowerCase()] + Number(delta || 0)))
}

/**
 * Everything the cogent is told about a task, in one chat line: that it is a
 * new task, what was done to its player, what to do, and how long it has.
 * Nothing else is said about a task, before or after it.
 */
export function instructionFor (task, cogentName) {
  const limit = task.timeoutSeconds >= 120 ? `${Math.round(task.timeoutSeconds / 60)} minutes` : `${Math.round(task.timeoutSeconds)} seconds`
  const origin = originOf(task)
  return `${cogentName}, new task, earlier ones are over. ${expand(task.moved, origin)} ${expand(task.instruction, origin)} You have ${limit}.`
}

/** Read the reply to `data get entity <player> Pos`. Null when the player is not in the world. */
export function parsePosition (reply) {
  const match = /\[(-?[\d.]+(?:E-?\d+)?)d, (-?[\d.]+(?:E-?\d+)?)d, (-?[\d.]+(?:E-?\d+)?)d\]/.exec(reply)
  return match ? { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) } : null
}

/**
 * Read the reply to `execute if items entity <player> container.* <item>`:
 * how many of the item the player's inventory holds. Null when the player
 * is not in the world. The whole inventory cannot be read with `data get`:
 * the server cuts a long reply short.
 */
export function parseItemCount (reply) {
  if (/^Test failed/.test(reply)) return 0
  const match = /^Test passed\. Count: (\d+)/.exec(reply)
  return match ? Number(match[1]) : null
}

/**
 * Run a task's check once.
 * @param command sends RCON commands and resolves with their replies
 * @returns {Promise<{ pass: boolean, detail: string, metrics: object }>}
 */
export async function runCheck (task, cogentName, command) {
  const origin = originOf(task)
  const check = task.check
  if (check.kind === 'near') {
    const [reply] = await command(`data get entity ${cogentName} Pos`)
    const position = parsePosition(reply)
    if (!position) return { pass: false, detail: `${cogentName} is not in the world`, metrics: {} }
    // The centre of the marker block.
    const target = { x: origin.x + check.at[0] + 0.5, y: origin.y + check.at[1], z: origin.z + check.at[2] + 0.5 }
    const distance = Math.hypot(position.x - target.x, position.z - target.z)
    const level = Math.abs(position.y - target.y) <= 2
    return {
      pass: distance <= check.within && level,
      detail: `${distance.toFixed(1)} blocks from the marker (needs ${check.within} or less)`,
      metrics: { blocks_from_marker: Math.round(distance * 10) / 10 }
    }
  }
  if (check.kind === 'holds') {
    const [reply] = await command(`execute if items entity ${cogentName} container.* ${check.item}`)
    const held = parseItemCount(reply)
    if (held === null) return { pass: false, detail: `${cogentName} is not in the world`, metrics: {} }
    return {
      pass: held >= check.count,
      detail: `holds ${held} of ${check.count} ${check.item.replace('minecraft:', '')}`,
      metrics: { held }
    }
  }
  throw new Error(`task ${task.id}: unknown check kind ${check.kind}`)
}
