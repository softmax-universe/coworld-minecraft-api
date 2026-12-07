// Run inside the disposable Paper server's network namespace (see server/RUNBOOK.md).
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { joinPlayer } from '../../players.mjs'

const relay = new WebSocketServer({ host: '127.0.0.1', port: 17889 })
const peers = new Map()
const players = []
const lines = new Map()
const bindings = []
async function until (fn) {
  for (let n = 0; n < 300; n++) {
    const value = fn()
    if (value) return value
    await delay(100)
  }
  throw new Error('Timed out waiting for ' + fn)
}
relay.on('connection', (ws, request) => {
  const workspace = request.url.split('/')[3]
  const index = Number(workspace.slice(-1))
  const thread = 'thread-' + index
  const reply = (id, result) => ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
  const notify = (method, params) => ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }))
  const peer = { ws, states: [], answers: new Map() }
  ws.on('message', bytes => {
    const m = JSON.parse(bytes)
    switch (m.method) {
      case 'hello':
        assert.deepEqual(m.params.actuators.map(a => a.name).sort(), ['mc_goto', 'mc_stop'])
        reply(m.id, { chat: { thread, last_seq: 0, busy: false } })
        peers.set(index, peer)
        break
      case 'chat.history': reply(m.id, { thread, messages: [], more: false, busy: false }); break
      case 'chat.send':
        assert.equal(m.params.text, 'proof-' + index)
        reply(m.id, { thread, seq: 1 })
        for (const [seq, role, text] of [[1, 'user', m.params.text], [2, 'cogent', 'reply-' + index]]) {
          notify('chat.message', { thread, message: { seq, role, text, at: new Date().toISOString() } })
        }
        break
      case 'sense': peer.states.push(m.params.value); break
      default:
        if (m.auth) {
          assert.equal(m.auth.token, 'local-fixture-' + index)
          ws.send(JSON.stringify({ binding: { frontend_id: randomUUID(), version: '2', max_message_bytes: 1048576 } }))
          notify('aide.presence', { present: true })
        } else peer.answers.set(m.id, m)
    }
  })
})
async function call (peer, method, params) {
  const id = randomUUID()
  peer.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  return until(() => peer.answers.get(id))
}
try {
  for (const [i, username] of ['CraftAlice', 'CraftBob'].entries()) {
    const heard = []
    lines.set(i + 1, heard)
    const bot = await joinPlayer({ port: 25565, username, password: randomBytes(12).toString('hex'), onLine: t => heard.push(t) })
    players.push(bot)
    bot.chat('/helper identity')
    const identity = await until(() => heard.map(line => /^CraftMax identity: ([0-9a-f-]+) (\d+)$/.exec(line)).find(Boolean))
    const workspace = '00000000-0000-0000-0000-00000000000' + (i + 1)
    const binding = registered => identity[1] + ':\n  workspace: "' + workspace + '"\n  registered: ' + registered
    writeFileSync('/enroll/owners.yml', [...bindings, binding(Number(identity[2]) - 1)].join('\n') + '\n')
    bot.chat('/helper spawn Pip')
    await until(() => heard.includes('No workspace is bound to this Minecraft registration.'))
    bindings.push(binding(identity[2]))
    writeFileSync('/enroll/owners.yml', bindings.join('\n') + '\n')
    bot.chat('/helper spawn Pip')
    const peer = await until(() => peers.get(i + 1))
    await call(peer, 'subscribe', { sensor: 'mc_state' })
    peer.body = (await until(() => peer.states.at(-1)?.bodies[0])).body
    bot.chat('/helper chat proof-' + (i + 1))
    await until(() => heard.includes('Pip: reply-' + (i + 1)))
  }
  const [a, b] = [peers.get(1), peers.get(2)]
  assert.notEqual(a.body, b.body)
  const envelope = (body, args) => ({ body, deadline_s: 10, args })
  const inventory = await call(a, 'pull', { sensor: 'mc_query', args: envelope(a.body, { what: 'inventory' }) })
  assert.deepEqual(inventory.result.value.result.evidence.inventory, [])
  assert.equal(inventory.result.value.result.code, 'queried')
  for (const [method, selector, args] of [['act', { actuator: 'mc_stop' }, {}], ['pull', { sensor: 'mc_query' }, { what: 'inventory' }]]) {
    const refused = await call(a, method, { ...selector, args: envelope(b.body, args) })
    assert.equal(refused.error.data.code, 'forbidden')
  }
  const from = a.states.at(-1).bodies[0].data.pos
  const offsets = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  const step = offsets.find(offset => [1, 2].every(n => {
    const pos = players[0].entity.position.floored().offset(...offset.map(v => v * n))
    return players[0].blockAt(pos)?.boundingBox === 'empty'
  }))
  assert.ok(step, 'owner spawn has a clear movement target')
  const dest = { x: from.x + 2 * step[0], y: from.y + 2 * step[1], z: from.z + 2 * step[2] }
  const moved = await call(a, 'act', { actuator: 'mc_goto', args: envelope(a.body, dest) })
  assert.equal(moved.result.result.result.code, 'arrived')
  await until(() => a.states.at(-1).bodies.some(h => h.data.pos.x !== from.x || h.data.pos.y !== from.y || h.data.pos.z !== from.z))
  const entity = await until(() => Object.values(players[0].entities).find(e => 'h_' + e.uuid === a.body))
  await until(() => Math.hypot(entity.position.x - dest.x - 0.5, entity.position.y - dest.y, entity.position.z - dest.z - 0.5) < 0.6)
  assert.ok(a.states.every(s => s.bodies.every(h => h.body === a.body)))
  assert.ok(b.states.every(s => s.bodies.every(h => h.body === b.body)))
  assert.ok(!lines.get(2).includes('Pip: reply-1'))
  assert.ok(!lines.get(1).includes('Pip: reply-2'))
  players[0].chat('/helper dismiss')
  await until(() => a.ws.readyState === 3)
  assert.equal(b.ws.readyState, 1)
  assert.equal((await call(b, 'act', { actuator: 'mc_stop', args: envelope(b.body, {}) })).result.result.result.code, 'stopped')
  console.log('Two authenticated owners: chat, subscribe, pull, act, observed Allay movement, foreign-body refusal and independent dismissal passed.')
} finally {
  for (const bot of players) bot.quit()
  for (const ws of relay.clients) ws.terminate()
  relay.close()
}
