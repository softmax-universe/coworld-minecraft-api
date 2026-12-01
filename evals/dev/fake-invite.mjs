#!/usr/bin/env node
// A stand-in for the invite command (see ../invite.mjs) that needs no
// Softmax and no AI. It prints the JSON line at once, as if a workspace had
// accepted the message, and then is itself the "cogent": a scripted
// Mineflayer player that joins the server it was told of, says hello, and
// does each tutorial task when the pilot gives it. It stays until SIGTERM.
//
//   EVAL_INVITE_CMD='node evals/dev/fake-invite.mjs'
//
// It reads MC_SERVER, MC_NAME and EVAL_ID as the real command does, and:
//   FAKE_COGENT_NAME  the player's name (default fake_cogent)
//   FAKE_COGENT_SKIP  tasks it hears and does not do, as a comma-separated
//                     list of walk, logs, craft (default none)
import { createRequire } from 'node:module'
import { joinPlayer } from '../players.mjs'

const require = createRequire(import.meta.url)
const { Vec3 } = require('vec3')

const [host, port] = (process.env.MC_SERVER || '').split(':')
const user = process.env.MC_NAME
const name = process.env.FAKE_COGENT_NAME || 'fake_cogent'
const skip = (process.env.FAKE_COGENT_SKIP || '').split(',').map((word) => word.trim())
const log = (line) => console.error(`fake cogent: ${line}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

if (!host || !port || !user) {
  console.error('fake-invite needs MC_SERVER (host:port) and MC_NAME')
  process.exit(2)
}

console.log(JSON.stringify({ workspace_id: `fake-${process.env.EVAL_ID || 'workspace'}` }))
log(`invited: ${process.env.INVITE_MESSAGE || '(no message)'}`)

const bot = await joinPlayer({ host, port: Number(port), username: name, password: 'fake-cogent-password' })
process.on('SIGTERM', () => {
  bot.quit('the invite command was stopped')
  setTimeout(() => process.exit(0), 200)
})
bot.on('end', (reason) => {
  log(`disconnected: ${reason}`)
  process.exit(0)
})
bot.on('error', (error) => log(error.message))

// Each task gets a number. A task stops when a later one has begun.
let taskNumber = 0
const stillOn = (number) => number === taskNumber

/** Walk in a straight line (the eval's world is flat) until within `stopAt` blocks of x, z. */
async function walkTo (x, z, stopAt, mine) {
  const giveUpAt = Date.now() + 60000
  while (stillOn(mine) && Date.now() < giveUpAt) {
    const position = bot.entity.position
    if (Math.hypot(position.x - x, position.z - z) <= stopAt) break
    await bot.lookAt(new Vec3(x, position.y + 1.6, z), true)
    bot.setControlState('forward', true)
    await sleep(50)
  }
  bot.setControlState('forward', false)
}

async function gatherLogs (trunk, mine) {
  await walkTo(trunk.x + 0.5, trunk.z + 0.5, 2, mine)
  for (let dy = 0; dy < 3 && stillOn(mine); dy++) {
    const block = bot.blockAt(trunk.offset(0, dy, 0))
    if (block?.name === 'oak_log') await bot.dig(block)
  }
  // The logs lie where the trunk stood. Walk onto them to pick them up.
  await walkTo(trunk.x + 0.5, trunk.z + 0.5, 0.3, mine)
}

async function craftTable (mine) {
  const items = bot.registry.itemsByName
  const holds = (item) => bot.inventory.items().some((held) => held.type === item.id)
  const craft = async (item) => {
    const [recipe] = bot.recipesFor(item.id, null, 1, null)
    if (!recipe) throw new Error(`no recipe for ${item.name} with what I hold`)
    await bot.craft(recipe, 1, null)
    await sleep(1000) // the server corrects the inventory when it refused a click
  }
  // The server refuses a click made just after it changed the inventory
  // itself, so try until the table is really held.
  for (let tries = 0; tries < 10 && stillOn(mine) && !holds(items.crafting_table); tries++) {
    try {
      if (!holds(items.oak_planks)) await craft(items.oak_planks)
      await craft(items.crafting_table)
    } catch (error) {
      log(`crafting did not work yet: ${error.message}`)
      await sleep(1000)
    }
  }
}

async function doTask (text) {
  const mine = ++taskNumber
  await sleep(1000) // let the teleport and the given items arrive
  let match
  if ((match = /gold block at (-?\d+) (-?\d+) (-?\d+)/.exec(text))) {
    if (skip.includes('walk')) return log('heard the walk task; not doing it')
    await walkTo(Number(match[1]) + 0.5, Number(match[3]) + 0.5, 1.5, mine)
  } else if ((match = /trunk is at (-?\d+) (-?\d+) (-?\d+)/.exec(text))) {
    if (skip.includes('logs')) return log('heard the logs task; not doing it')
    await gatherLogs(new Vec3(Number(match[1]), Number(match[2]), Number(match[3])), mine)
  } else if (/crafting table/.test(text)) {
    if (skip.includes('craft')) return log('heard the craft task; not doing it')
    await craftTable(mine)
  } else {
    return log(`heard something that is not a task I know: ${text}`)
  }
  log('did what the task asked')
}

// Only its user's lines, addressed to it by name, are tasks.
bot.on('chat', (from, text) => {
  if (from !== user || !text.startsWith(`${name},`)) return
  doTask(text).catch((error) => log(`task failed: ${error.message}`))
})

await sleep(500)
bot.chat(`Hello ${user}, I have arrived.`)
log(`joined ${host}:${port} as ${name}`)
