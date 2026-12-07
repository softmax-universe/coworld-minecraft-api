// Verify that Paper accepts requests only on the authenticated helper owner's connection.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { joinPlayer } from '../../players.mjs'

const channel = 'softmax:craftmax'
const players = []
let sequence = 0
async function until (fn) {
  for (let n = 0; n < 300; n++) {
    const value = fn()
    if (value) return value
    await delay(100)
  }
  throw new Error('Timed out waiting for ' + fn)
}
async function call (bot, op, args, body = bot.helper.body) {
  const id = ++sequence
  const request = { body, op, args, id, deadline_s: 10 }
  bot._client.write('custom_payload', { channel, data: Buffer.from(JSON.stringify(request)) })
  return until(() => bot.receipts.get(id))
}
try {
  for (const username of ['CraftAlice', 'CraftBob']) {
    const bot = await joinPlayer({ port: Number(process.argv[2]), username, password: randomBytes(12).toString('hex') })
    players.push(bot)
    bot.receipts = new Map()
    bot._client.on('custom_payload', p => {
      if (p.channel !== channel) return
      const message = JSON.parse(p.data)
      if (message.type === 'state') bot.helper = message
      if (message.type === 'result') bot.receipts.set(message.id, message.result)
      if (message.type === 'closed') bot.helper = null
    })
    bot._client.write('custom_payload', { channel: 'minecraft:register', data: Buffer.from(channel) })
    await until(() => bot.helper)
  }
  const [a, b] = players
  assert.notEqual(a.helper.body, b.helper.body)
  const inventory = await call(a, 'mc_query', { what: 'inventory' })
  assert.equal(inventory.code, 'queried')
  assert.deepEqual(inventory.evidence.inventory, [])
  assert.equal((await call(a, 'mc_stop', {}, b.helper.body)).code, 'foreign_body')
  const from = a.helper.data.pos
  const offsets = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  const step = offsets.find(offset => [1, 2].every(n => {
    const pos = players[0].entity.position.floored().offset(...offset.map(v => v * n))
    return players[0].blockAt(pos)?.boundingBox === 'empty'
  }))
  assert.ok(step, 'owner spawn has a clear movement target')
  const dest = { x: from.x + 2 * step[0], y: from.y + 2 * step[1], z: from.z + 2 * step[2] }
  const moved = await call(a, 'mc_goto', dest)
  assert.equal(moved.code, 'arrived')
  assert.deepEqual(moved.evidence.pos, dest)
  await until(() => Object.keys(dest).every(key => a.helper.data.pos[key] === dest[key]))
  const entity = await until(() => Object.values(a.entities).find(e => 'h_' + e.uuid === a.helper.body))
  await until(() => Math.hypot(entity.position.x - dest.x - 0.5, entity.position.y - dest.y, entity.position.z - dest.z - 0.5) < 0.05)
  const old = a.helper.body
  a.chat('/helper dismiss')
  await until(() => !a.helper)
  a.chat('/helper spawn')
  await until(() => a.helper)
  assert.equal((await call(a, 'mc_stop', {}, old)).code, 'foreign_body')
  assert.equal((await call(b, 'mc_stop', {})).code, 'stopped')
  console.log('Paper attached two owners automatically, rejected foreign and stale bodies, and moved the observed Allay.')
} finally {
  for (const bot of players) bot.quit()
}
