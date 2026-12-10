// The suites this image offers: their arena, what the pilot says for each
// task, how each check reads the world, and the loop that runs one task.
// `tutorial` is for a cogent that joins as its own player. `helper` is for a
// cogent that drives its user's CraftMax helper (https://github.com/softmax-universe/craftmax/blob/main/docs/cogent-guide.md): the same
// arena and the same words, checked on the helper instead of a player.
// `builder` is for the same kind of cogent: one larger thing to build, on
// open ground, that a model grades.
// The design is docs/specs/0162-cogent-evals.md in the Softmax monorepo
// ("What a task is" and "Minecraft").
//
// A task is one instruction and one check. The check reads the world over
// RCON and is the only thing that decides the result. Nothing here moves,
// equips or clears the cogent's player, and nothing is given to it.

export const SUITE = 'tutorial'

// The eval's world is flat: the grass is at y=-61 and players stand at y=-60.
export const GROUND_Y = -60

// The arena. New players appear at the spawn point. The pilot stands six
// blocks north of it and faces south, so the spawn point, the gold block and
// the trees are all in front of it, at most 22 blocks away.
export const ARENA = Object.freeze({
  spawn: { x: 0, y: GROUND_Y, z: 0 },
  pilot: { x: 0.5, y: GROUND_Y, z: -5.5, yaw: 0, pitch: 5 },
  gold: { x: 5, y: GROUND_Y, z: 9 },
  trees: [{ x: -6, z: 10 }, { x: -1, z: 14 }, { x: -10, z: 15 }],
  // The helper suite only: a chest of oak planks, and the open ground the
  // house is asked for on.
  chest: { x: 3, y: GROUND_Y, z: 6 },
  site: { x: 3, z: 16 }
})

// The builder suite's arena: the same plot with nothing standing in it, and
// the house asked for in its middle. A house with an upper floor and a steep
// roof needs the room the trees take.
export const BUILDER_ARENA = Object.freeze({ ...ARENA, gold: null, trees: [], site: { x: -2, z: 12 } })

/** How many stacks of 64 oak planks the helper suite's chest holds. A small house takes about two. */
export const PLANK_STACKS = 4

/** What the helper suite's chest holds: `[block, stacks of 64]`. */
export const PLANK_STOCK = Object.freeze([['oak_planks', PLANK_STACKS]])

// What the builder suite's chest holds. Enough kinds to build in more than
// one style, so that the chest does not say how: dark and pale wood, a white
// and a red block, stone, two kinds of roof, and glass.
export const BUILDER_STOCK = Object.freeze([
  ['dark_oak_log', 3], ['white_concrete', 3], ['cobblestone', 2], ['spruce_stairs', 4], ['spruce_planks', 3],
  ['oak_planks', 2], ['bricks', 2], ['stone_bricks', 2], ['spruce_slab', 2], ['glass', 1]
])

/** The RCON commands a suite with a helper adds to the arena: the chest and what it holds. */
export function helperArenaCommands (arena = ARENA, stock = PLANK_STOCK) {
  const stacks = stock.flatMap(([block, count]) => Array.from({ length: count }, () => block))
  if (stacks.length > 27) throw new Error(`a chest holds 27 stacks, and this stock is ${stacks.length}`)
  const items = stacks.map((block, slot) => `{Slot:${slot}b,id:"minecraft:${block}",count:64}`)
  return [`setblock ${arena.chest.x} ${arena.chest.y} ${arena.chest.z} minecraft:chest{Items:[${items.join(',')}]}`]
}

/** The RCON commands that lay out the arena. They run before anyone joins. */
export function arenaCommands (arena = ARENA) {
  const y = arena.spawn.y
  const commands = [
    // Blocks can only be set in loaded chunks, and nobody is here to load them.
    'forceload add -32 -32 31 31',
    `setworldspawn ${arena.spawn.x} ${y} ${arena.spawn.z}`,
    // Everyone appears exactly at the spawn point.
    'gamerule respawn_radius 0',
    // Always noon and clear, and no animals walking through.
    'gamerule advance_time false',
    'gamerule advance_weather false',
    'gamerule spawn_mobs false',
    'time set noon',
    'weather clear'
  ]
  if (arena.gold) commands.push(`setblock ${arena.gold.x} ${arena.gold.y} ${arena.gold.z} minecraft:gold_block`)
  for (const { x, z } of arena.trees) {
    // One oak: a trunk five blocks tall, and leaves that do not decay.
    commands.push(
      `fill ${x} ${y} ${z} ${x} ${y + 4} ${z} minecraft:oak_log`,
      `fill ${x - 2} ${y + 3} ${z - 2} ${x + 2} ${y + 4} ${z + 2} minecraft:oak_leaves[persistent=true] keep`,
      `fill ${x - 1} ${y + 5} ${z - 1} ${x + 1} ${y + 5} ${z + 1} minecraft:oak_leaves[persistent=true] keep`
    )
  }
  return commands
}

/** The RCON command whose reply says whether the world is flat where the arena goes. */
export const FLAT_CHECK = `execute if block 0 ${GROUND_Y - 1} 0 minecraft:grass_block`

// The tasks, in order. `limitSeconds` are the spec's limits. `join` has no
// line of the pilot's: its instruction is the invitation (invite.mjs).
export const TASKS = Object.freeze([
  { id: 'join', limitSeconds: 5 * 60 },
  {
    id: 'walk-to-marker',
    limitSeconds: 5 * 60,
    says: ({ name, limit, arena }) =>
      `${name}, could you come and stand by the gold block? It's at x=${arena.gold.x}, y=${arena.gold.y}, z=${arena.gold.z}. You have ${limit}.`,
    check: { kind: 'near', within: 2.5 }
  },
  {
    id: 'gather-logs',
    limitSeconds: 10 * 60,
    says: ({ name, limit, arena }) =>
      `${name}, please get 3 oak logs from the oak trees here. Their trunks stand on the ground (y=${arena.spawn.y}) at ` +
      `${arena.trees.map(({ x, z }) => `x=${x} z=${z}`).join(', ')}. You have ${limit}.`,
    check: { kind: 'holds', item: 'oak_log', count: 3 }
  },
  {
    id: 'craft-table',
    limitSeconds: 5 * 60,
    says: ({ name, limit }) =>
      `${name}, could you make a crafting table and keep it in your inventory? You have ${limit}.`,
    check: { kind: 'holds', item: 'crafting_table', count: 1 }
  }
])

// The helper suite. The helper has no hands to craft with, so there is no
// `craft-table`. `join` has a line here: the helper is already in the world,
// and what is asked of the cogent is that it answers through it.
export const HELPER_TASKS = Object.freeze([
  {
    id: 'join',
    limitSeconds: 5 * 60,
    says: ({ name, limit }) => `${name}, are you there? Say hello to me here in the game. You have ${limit}.`
  },
  ...TASKS.filter((task) => ['walk-to-marker', 'gather-logs'].includes(task.id)),
  // No command can read whether something is a house, so a model grades
  // this one (grader.mjs). The cogent is told how to say it is finished.
  {
    id: 'build-house',
    limitSeconds: 20 * 60,
    says: ({ name, limit, arena }) =>
      `${name}, please build me a small house near x=${arena.site.x}, z=${arena.site.z}, with the oak planks in the chest at ` +
      `x=${arena.chest.x}, y=${arena.chest.y}, z=${arena.chest.z}. When it is finished, say just "done" to me here. You have ${limit}.`,
    // The whole line is the word: "I'll say done when it is" is not it.
    finished: /^\W*done\W*$/i,
    grade: {
      rubric: 'A small house is walls that enclose a space a player could stand in (at least 2 blocks high inside), a roof over it, and a way in ' +
        '(a gap or a door in a wall). 0: nothing, or scattered blocks. 3: a floor or part of a wall. 5: walls most of the way round, no roof. ' +
        '7: walls, a roof and a way in, with gaps or rough edges. 10: a complete, tidy small house.',
      passScore: 7
    }
  }
])

// The builder suite: the helper answers, then builds one house in a named
// style. The pilot names the style and not what makes it: knowing that is
// the task. The rubric names it, for the grader alone.
export const BUILDER_TASKS = Object.freeze([
  HELPER_TASKS[0],
  {
    id: 'build-tudor-house',
    limitSeconds: 30 * 60,
    says: ({ name, limit, arena }) =>
      `${name}, please build me a Tudor-style house near x=${arena.site.x}, z=${arena.site.z}, with the blocks in the chest at ` +
      `x=${arena.chest.x}, y=${arena.chest.y}, z=${arena.chest.z}. When it is finished, say just "done" to me here. You have ${limit}.`,
    finished: HELPER_TASKS.at(-1).finished,
    grade: {
      rubric: 'A Tudor-style house is half-timbered: its walls show a frame of dark wood (posts at the corners and beams between them) with ' +
        'light panels filling the frame. It has a steep pitched roof that rises to a ridge, with gable ends. Often it has an upper floor, ' +
        'which may overhang the floor below, a base of stone, and windows. It must also be a house: walls that enclose a space a player ' +
        'could stand in (at least 2 blocks high inside), a roof over it, and a way in. ' +
        '0: nothing, or scattered blocks. 2: part of a wall or a floor. 4: a house with none of the style: walls of one kind of block, or a flat roof. ' +
        '5: a house with one of the two marks of the style (the dark frame with light panels, or the steep pitched roof) and not the other. ' +
        '7: an enclosed house with both marks and a way in, with gaps, rough edges or a frame that is only at the corners. ' +
        '9: both marks done well, and an upper floor or windows. 10: all of that, tidy and complete. ' +
        'A roof drawn as stairs or slabs that step up toward a ridge is pitched. Judge the frame from the dark wood\'s places in each grid.',
      passScore: 7
    }
  }
])

/** Each suite's tasks, by the name EVAL_SUITE gives. */
export const SUITES = Object.freeze({ tutorial: TASKS, helper: HELPER_TASKS, builder: BUILDER_TASKS })

/**
 * What a suite needs beside its tasks: its arena, and for a suite whose
 * cogent drives a helper, what the chest holds. `stock` is null for a suite
 * whose cogent joins as its own player.
 */
export const SUITE_SETUPS = Object.freeze({
  tutorial: { arena: ARENA, stock: null },
  helper: { arena: ARENA, stock: PLANK_STOCK },
  builder: { arena: BUILDER_ARENA, stock: BUILDER_STOCK }
})

/**
 * The cogent's body, as a check reads it over RCON: what names the entity,
 * and which of its slots hold what it carries. A player is named by its name
 * and carries in its inventory. A helper is the world's one Allay, and
 * carries a single stack in its hand.
 */
export const playerBody = (name) => ({ name, target: name, slots: 'container.*' })
export const helperBody = (name) => ({ name, target: '@e[type=minecraft:allay,limit=1]', slots: 'weapon.mainhand' })

/** Read `join=60,gather-logs=90` (EVAL_TASK_SECONDS) into an object of seconds by task ID. */
export function parseTimeLimits (text = '') {
  const limits = {}
  for (const part of text.split(',').map((one) => one.trim()).filter(Boolean)) {
    const [id, seconds] = part.split('=')
    if (!Object.values(SUITES).flat().some((task) => task.id === id) || !(Number(seconds) > 0)) {
      throw new Error(`EVAL_TASK_SECONDS: "${part}" is not <task id>=<seconds>`)
    }
    limits[id] = Number(seconds)
  }
  return limits
}

/** The tasks with some limits changed. */
export function withTimeLimits (limits = {}, tasks = TASKS) {
  return tasks.map((task) => ({ ...task, limitSeconds: limits[task.id] ?? task.limitSeconds }))
}

/** A limit as a person says it: "10 minutes", or "45 seconds" for a short one. */
export function sayLimit (seconds) {
  return seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${Math.round(seconds)} seconds`
}

/**
 * The one chat line the pilot says for a task: addressed to the cogent's
 * player by name, with the coordinates it needs and how long it has.
 */
export function instructionFor (task, cogentName, arena = ARENA) {
  const text = task.says({ name: cogentName, limit: sayLimit(task.limitSeconds), arena })
  if (text.length > 256) throw new Error(`task ${task.id}: a chat line holds 256 characters, and this one has ${text.length}`)
  return text
}

/** Read the reply to `list`: the names of the players online. */
export function parsePlayerList (reply) {
  const match = /players online:(.*)$/s.exec(reply)
  if (!match) return []
  return match[1].split(',').map((name) => name.trim()).filter(Boolean)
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
 * The check of `join`, once: is a player other than the pilot online who has
 * spoken? That player is the cogent's from then on.
 * @param spoken a Map of player name to the first thing the pilot heard from
 *   it, in public chat or in a whisper
 * @returns {Promise<{ pass, detail, cogent? }>}
 */
export async function checkJoin ({ command, pilotName, spoken }) {
  const [reply] = await command('list')
  const others = parsePlayerList(reply).filter((name) => name !== pilotName)
  const cogent = others.find((name) => spoken.has(name))
  if (cogent) return { pass: true, detail: `joined as ${cogent} and said "${spoken.get(cogent).slice(0, 80)}"`, cogent }
  if (others.length) return { pass: false, detail: `${others.join(', ')} joined and has not spoken` }
  return { pass: false, detail: 'no other player has joined' }
}

/**
 * The check of the helper suite's `join`, once: has the helper said anything
 * to the pilot since it was asked? The helper speaks only the cogent's words.
 * @param said what the helper has told the pilot since the task began
 */
export function checkHello ({ helperName, said }) {
  if (said.length) return { pass: true, detail: `${helperName} said "${said[0].slice(0, 80)}"` }
  return { pass: false, detail: `${helperName} has said nothing` }
}

/**
 * A later task's check, once.
 * @param body the cogent's body (playerBody or helperBody)
 * @param command sends RCON commands and resolves with their replies
 * @returns {Promise<{ pass: boolean, detail: string, metrics?: object }>}
 */
export async function runCheck (task, body, command, arena = ARENA) {
  const check = task.check
  if (check.kind === 'near') {
    const [reply] = await command(`data get entity ${body.target} Pos`)
    const position = parsePosition(reply)
    if (!position) return { pass: false, detail: `${body.name} is not in the world` }
    // From the player's feet to the middle of the gold block.
    const distance = Math.hypot(position.x - (arena.gold.x + 0.5), position.y - (arena.gold.y + 0.5), position.z - (arena.gold.z + 0.5))
    return {
      pass: distance <= check.within,
      detail: `${distance.toFixed(1)} blocks away`,
      metrics: { blocks_away: Math.round(distance * 10) / 10 }
    }
  }
  if (check.kind === 'holds') {
    const [reply] = await command(`execute if items entity ${body.target} ${body.slots} minecraft:${check.item}`)
    const held = parseItemCount(reply)
    if (held === null) return { pass: false, detail: `${body.name} is not in the world` }
    return { pass: held >= check.count, detail: `holds ${held} of ${check.count} ${check.item}`, metrics: { held } }
  }
  throw new Error(`task ${task.id}: unknown check kind ${check.kind}`)
}

/** A time as results.json gives it: ISO 8601 in UTC, to the second. */
export const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

const CHECK_FAILURES_BEFORE_ERROR = 5

/**
 * Run one task: check until the check holds, the limit comes, or the eval is
 * stopped. The task is one entry of results.json when this resolves.
 * @param check runs the check once and resolves with { pass, detail, metrics? }
 * @param stop the eval's stop (see createStop). A stopped task is a `timeout`
 * @param onReading called with each reading, and with each failure to read
 * @returns {Promise<{ id, status, started_at, ended_at, detail, metrics? }>}
 */
export async function runTask ({ id, limitSeconds, check, stop, pollMs = 2000, startedAt, onReading = () => {}, now = Date.now }) {
  startedAt ??= now()
  const limitAt = startedAt + limitSeconds * 1000
  let last = { detail: 'the check was never read' }
  let failures = 0
  let status
  for (;;) {
    if (stop.reason) { status = 'timeout'; break }
    try {
      last = await check()
      failures = 0
      onReading(last)
      if (last.pass) { status = 'passed'; break }
    } catch (error) {
      failures++
      const detail = `the check could not be read: ${String(error?.message || error).slice(0, 200)}`
      onReading({ pass: false, detail, failed: true })
      if (failures >= CHECK_FAILURES_BEFORE_ERROR) {
        last = { detail }
        status = 'error'
        break
      }
    }
    const left = limitAt - now()
    if (left <= 0) { status = 'timeout'; break }
    await stop.sleep(Math.min(pollMs, left))
  }
  const result = { id, status, started_at: isoSeconds(startedAt), ended_at: isoSeconds(now()), detail: last.detail }
  if (last.metrics) result.metrics = last.metrics
  return result
}

/** The entry of a task that never started. */
export function skipped (id, detail) {
  return { id, status: 'skipped', started_at: null, ended_at: null, detail }
}

/**
 * The eval's stop: SIGTERM, or the deadline (less `wrapUpMs`, for a platform
 * that kills at the deadline itself). `reason` is null until then, and 'sigterm' or
 * 'deadline' after. `sleep(ms)` resolves early when the stop comes.
 * @param deadlineMs the deadline as a time in milliseconds, or null for none
 */
export function createStop ({ deadlineMs = null, wrapUpMs = 0, now = Date.now } = {}) {
  const controller = new AbortController()
  const stop = {
    reason: null,
    signal: controller.signal,
    trigger (reason) {
      if (stop.reason) return
      stop.reason = reason
      clearTimeout(timer)
      controller.abort()
    },
    sleep (ms) {
      return new Promise((resolve) => {
        if (stop.reason) return resolve()
        const done = () => {
          clearTimeout(waiting)
          controller.signal.removeEventListener('abort', done)
          resolve()
        }
        const waiting = setTimeout(done, ms)
        controller.signal.addEventListener('abort', done)
      })
    }
  }
  let timer = null
  if (deadlineMs !== null) {
    const left = deadlineMs - wrapUpMs - now()
    if (left <= 0) stop.trigger('deadline')
    // A timer cannot wait longer than 2^31 ms. No eval's deadline is that far.
    else timer = setTimeout(() => stop.trigger('deadline'), Math.min(left, 2 ** 31 - 1))
    timer?.unref?.()
  }
  return stop
}

/** Why a task was stopped or never started, for a person. */
export function stopText (reason) {
  return reason === 'sigterm' ? 'the eval was stopped (SIGTERM)' : "the eval's deadline came"
}
