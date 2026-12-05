#!/usr/bin/env node
// A stand-in for the invite command (see ../invite.mjs) that needs no
// Softmax and no AI. It prints the JSON line at once, as if a cogent had
// the message, and then is itself the "cogent": a scripted
// Mineflayer player that joins the server it was told of, says hello, and
// does each task when the pilot asks. It stays until SIGTERM.
//
//   EVAL_INVITE_CMD='node evals/dev/fake-invite.mjs'
//
// It reads MC_SERVER and MC_NAME as the real command does, EVAL_ID from the
// eval's own environment, to name its made-up workspace, and:
//   FAKE_COGENT_NAME        the player's name (default fake_cogent)
//   FAKE_COGENT_SKIP        tasks it hears and does not do, as a
//                           comma-separated list of walk, logs, craft
//   FAKE_COGENT_NEVER_JOIN  1: print the line and never join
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

if (process.env.FAKE_COGENT_NEVER_JOIN === '1') {
  log('not joining')
  process.on('SIGTERM', () => process.exit(0))
  setInterval(() => {}, 60000)
  await new Promise(() => {})
}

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

const items = bot.registry.itemsByName
const count = (item) => bot.inventory.items().filter((held) => held.type === item.id).reduce((sum, held) => sum + held.count, 0)

// Each task gets a number. A task stops when a later one has begun.
let taskNumber = 0
const stillOn = (number) => number === taskNumber

/** Walk in a straight line (the eval's world is flat) until within `stopAt` blocks of x, z. */
async function walkTo (x, z, stopAt, mine) {
  const giveUpAt = Date.now() + 30000
  while (stillOn(mine) && Date.now() < giveUpAt) {
    const position = bot.entity.position
    if (Math.hypot(position.x - x, position.z - z) <= stopAt) break
    await bot.lookAt(new Vec3(x, position.y + 1.6, z), true)
    bot.setControlState('forward', true)
    await sleep(50)
  }
  bot.setControlState('forward', false)
}

/** Dig oak logs from the nearest trunk, lowest first, until it holds `wanted`. */
async function gatherLogs (wanted, mine) {
  for (let tries = 0; tries < 12 && stillOn(mine) && count(items.oak_log) < wanted; tries++) {
    const found = bot.findBlocks({ matching: bot.registry.blocksByName.oak_log.id, maxDistance: 48, count: 64 })
    if (!found.length) return log('I see no oak log')
    const here = bot.entity.position
    const far = (spot) => Math.hypot(spot.x - here.x, spot.z - here.z) + (spot.y - here.y) * 0.01
    const spot = found.sort((a, b) => far(a) - far(b))[0]
    await walkTo(spot.x + 0.5, spot.z + 0.5, 2, mine)
    const block = bot.blockAt(spot)
    if (block?.name === 'oak_log') await bot.dig(block)
    // The log lies where the trunk stood. Walk onto it to pick it up.
    await walkTo(spot.x + 0.5, spot.z + 0.5, 0.3, mine)
    await sleep(500)
  }
}

async function craftTable (mine) {
  const craft = async (item) => {
    const [recipe] = bot.recipesFor(item.id, null, 1, null)
    if (!recipe) throw new Error(`no recipe for ${item.name} with what I hold`)
    await bot.craft(recipe, 1, null)
    await sleep(1000) // the server corrects the inventory when it refused a click
  }
  // The server refuses a click made just after it changed the inventory
  // itself, so try until the table is really held.
  for (let tries = 0; tries < 10 && stillOn(mine) && !count(items.crafting_table); tries++) {
    try {
      // Nothing is given: with no planks and no log, get a log from a tree.
      if (count(items.oak_planks) < 4 && !count(items.oak_log)) await gatherLogs(1, mine)
      if (count(items.oak_planks) < 4) await craft(items.oak_planks)
      await craft(items.crafting_table)
    } catch (error) {
      log(`crafting did not work yet: ${error.message}`)
      await sleep(1000)
    }
  }
}

async function doTask (text) {
  const mine = ++taskNumber
  let match
  if ((match = /gold block.* x=(-?\d+), y=(-?\d+), z=(-?\d+)/.exec(text))) {
    if (skip.includes('walk')) return log('heard the walk task; not doing it')
    await walkTo(Number(match[1]) + 0.5, Number(match[3]) + 0.5, 1.5, mine)
  } else if (/oak logs/.test(text)) {
    if (skip.includes('logs')) return log('heard the logs task; not doing it')
    await gatherLogs(3, mine)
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
