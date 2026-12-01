// The eval host against a fake world: no Paper server, no players, and no
// network beyond loopback. It covers the protocol, the task logic and the
// invite command's handling. The real server, pilot and camera are in
// e2e.test.mjs.
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { createEventLog } from '../events.mjs'
import { createMinecraftEvalHost } from '../host.mjs'
import { invitationText, startInvite } from '../invite.mjs'
import { connectRcon } from '../rcon.mjs'
import { runEvalTask } from '../run-task.mjs'
import { setProperties } from '../server.mjs'
import { TUTORIAL, expand, instructionFor, parseItemCount, parsePosition, parseTimeLimits, withTimeLimits } from '../tasks.mjs'
import { evalConfig } from '../world.mjs'

const KEY = 'test-key-0123456789abcdef'
const TASK = Object.fromEntries(TUTORIAL.tasks.map((task) => [task.id, task]))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A fake world that answers the RCON commands the tasks use. `cogent(world,
 * text)` stands in for the cogent's player: it is called with what the pilot
 * says and changes the world.
 */
function fakeWorld ({ cogent = () => {} } = {}) {
  const state = { online: true, position: { x: 0, y: -60, z: 0 }, items: {}, commands: [], said: [], connected: null, finished: 0 }
  const answer = (command) => {
    state.commands.push(command)
    let match
    if (/^(data get|execute if items|tp|clear|give) /.test(command) && command.includes('Cogent') && !state.online) return 'No entity was found'
    if (command === 'data get entity Cogent Pos') return `Cogent has the following entity data: [${state.position.x}d, ${state.position.y}d, ${state.position.z}d]`
    if ((match = /^execute if items entity Cogent container\.\* (\S+)$/.exec(command))) return state.items[match[1]] ? `Test passed. Count: ${state.items[match[1]]}` : 'Test failed'
    if ((match = /^tp Cogent (\S+) (\S+) (\S+) -90 0$/.exec(command))) {
      state.position = { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) }
      return 'Teleported Cogent'
    }
    if (command === 'clear Cogent') { state.items = {}; return 'Removed items' }
    if ((match = /^give Cogent (\S+) (\d+)$/.exec(command))) { state.items[match[1]] = Number(match[2]); return 'Gave' }
    return ''
  }
  const world = {
    state,
    names: { pilot: 'Pilot', camera: 'Camera', cogent: 'Cogent' },
    events: createEventLog({ evalId: 'fake', names: {} }),
    sleep: (ms) => sleep(Math.max(1, ms / 1000)),
    command: async (...commands) => commands.map(answer),
    say: async (text) => { state.said.push(text); cogent(state, text) },
    connect: async (given) => { state.connected = given; return { workspaceId: 'ws-1' } },
    ready: async () => {},
    finish: async () => { state.finished++; return { files: [] } }
  }
  return world
}
const context = (overrides = {}) => ({ signal: new AbortController().signal, started: () => {}, report: () => {}, pollMs: 5, ...overrides })

test('each instruction is one chat line that names the cogent, says what was done to it, and gives the limit', () => {
  assert.equal(instructionFor(TASK['walk-to-marker'], 'Cogent'),
    'Cogent, new task, earlier ones are over. I moved you to 40 -60 0 and emptied your inventory. Walk to the gold block at 52 -60 0 and stand next to it. You have 10 minutes.')
  for (const task of TUTORIAL.tasks) {
    const line = instructionFor(task, 'a_16_letter_name')
    assert.ok(line.length <= 256, `${task.id}: ${line.length} characters`)
    assert.match(line, /I moved you to -?\d+ -60 -?\d+/)
    assert.doesNotMatch(line, /[{}]/)
  }
  assert.equal(instructionFor({ ...TASK['walk-to-marker'], timeoutSeconds: 45 }, 'Cogent').slice(-20), 'You have 45 seconds.')
  assert.equal(expand('{X-6} {Y+4} {Z}', { x: 0, y: -60, z: 40 }), '-6 -56 40')
})

test('the replies of the world are read as they come over RCON', () => {
  assert.deepEqual(parsePosition('Target has the following entity data: [60.5d, -60.0d, -6.552208452875185d]'), { x: 60.5, y: -60, z: -6.552208452875185 })
  assert.equal(parsePosition('No entity was found'), null)
  assert.equal(parseItemCount('Test passed. Count: 3'), 3)
  assert.equal(parseItemCount('Test failed'), 0)
  assert.equal(parseItemCount('No entity was found'), null)
})

test('time limits and server properties come from config', () => {
  assert.deepEqual(parseTimeLimits('walk-to-marker=30, craft-table=45'), { 'walk-to-marker': 30, 'craft-table': 45 })
  assert.throws(() => parseTimeLimits('walk-to-marker'), /not <task id>=<seconds>/)
  assert.deepEqual(withTimeLimits(TUTORIAL, { 'gather-logs': 7 }).tasks.map((task) => task.timeoutSeconds), [600, 7, 900])
  assert.equal(setProperties('a=1\nrcon.password=\n', { 'rcon.password': 'x', 'level-type': 'flat' }), 'a=1\nrcon.password=x\nlevel-type=flat\n')
  assert.throws(() => evalConfig({}), /EVAL_MC_PUBLIC_HOST is required/)
  const config = evalConfig({ EVAL_MC_PUBLIC_HOST: '203.0.113.7' })
  assert.equal(config.publicAddress, '203.0.113.7:443')
  assert.equal(config.inviteCommand, 'softmax-invite')
  assert.throws(() => evalConfig({ EVAL_MC_PUBLIC_HOST: 'x', EVAL_PILOT_NAME: 'no spaces' }), /not a player name/)
})

test('a task lays its plot out, moves the player, tells the cogent once after that, and passes when the world shows it', async () => {
  const order = []
  const world = fakeWorld({ cogent: (state) => { order.push('told'); state.position = { x: 51.2, y: -60, z: 0.5 } } })
  const verdict = await runEvalTask(world, TASK['walk-to-marker'], context({ started: () => order.push('started') }))
  assert.deepEqual(verdict, { status: 'passed', detail: '1.3 blocks from the marker (needs 2.5 or less)', metrics: { blocks_from_marker: 1.3 } })
  assert.deepEqual(order, ['started', 'told'], 'the clock starts as the instruction is given, after the setup')
  const commands = world.state.commands
  const marker = commands.indexOf('setblock 52 -60 0 minecraft:gold_block')
  const moved = commands.indexOf('tp Cogent 40.5 -60 0.5 -90 0')
  assert.ok(marker >= 0 && moved > marker, 'the marker is placed before the player is moved')
  assert.ok(commands.includes('tp Pilot 38.5 -60 3.5') && commands.includes('clear Cogent'))
  assert.equal(world.state.said.length, 1, 'one line, and never a word about stopping')
  assert.equal(commands.at(-1), 'forceload remove 24 -16 56 16', 'the plot is cleaned up')
  assert.deepEqual(world.events.data.events.map((event) => event.kind), ['task', 'check', 'result'])
})

test('a task the cogent does not do reports what the check sees, and returns when the host stops it', async () => {
  const world = fakeWorld()
  const control = new AbortController()
  const reports = []
  const running = runEvalTask(world, TASK['gather-logs'], context({ signal: control.signal, report: (progress) => reports.push(progress) }))
  while (!reports.length) await sleep(5)
  world.state.items['minecraft:oak_log'] = 2
  while (reports.at(-1).metrics.held !== 2) await sleep(5)
  control.abort()
  assert.deepEqual(await running, { status: 'failed', detail: 'holds 2 of 3 oak_log', metrics: { held: 2 } })
  assert.equal(world.state.said.length, 1)
  assert.ok(world.state.commands.includes('fill 8 -60 40 8 -56 40 minecraft:oak_log'), 'a tree stands 8 blocks east of the plot')
  assert.ok(world.state.commands.includes('fill 5 -60 31 11 -54 49 minecraft:air'), 'a stopped task still cleans its plot')
})

test('the crafting task gives its logs and checks only the table', async () => {
  const world = fakeWorld({ cogent: (state) => { state.items = { 'minecraft:oak_planks': 0, 'minecraft:crafting_table': 1 } } })
  world.state.items['minecraft:crafting_table'] = 5 // left from before: the setup empties the inventory
  const verdict = await runEvalTask(world, TASK['craft-table'], context())
  assert.equal(verdict.status, 'passed')
  assert.equal(verdict.detail, 'holds 1 of 1 crafting_table')
  assert.ok(world.state.commands.includes('give Cogent minecraft:oak_log 4'))
})

test('a task fails when the cogent\'s player is not in the world, and breaks when its setup does', async () => {
  const absent = fakeWorld()
  absent.state.online = false
  const verdict = await runEvalTask(absent, TASK['walk-to-marker'], context({ absentGraceSeconds: 0.05 }))
  assert.deepEqual(verdict, { status: 'failed', detail: 'Cogent was not in the world when the task began', metrics: {} })
  assert.equal(absent.state.said.length, 0)

  const broken = fakeWorld()
  const command = broken.command
  broken.command = async (...commands) => (await command(...commands)).map((reply, index) => (/^setblock .*gold_block/.test(commands[index]) ? 'That position is not loaded' : reply))
  await assert.rejects(runEvalTask(broken, TASK['walk-to-marker'], context()), /That position is not loaded/)
})

test('an eval over the routes: connect, ready, three tasks, one timed out, world torn down', async (t) => {
  const world = fakeWorld({
    cogent: (state, text) => {
      if (/gold block/.test(text)) state.position = { x: 52.5, y: -60, z: 1.5 }
      if (/crafting table/.test(text)) state.items['minecraft:crafting_table'] = 1
      // Told to get logs, it does nothing.
    }
  })
  const host = createMinecraftEvalHost({
    key: KEY,
    env: { EVAL_TASK_SECONDS: 'walk-to-marker=5,gather-logs=0.15,craft-table=5' },
    createWorld: async () => world,
    pollMs: 5,
    abortGraceSeconds: 0.2
  })
  const server = await host.listen(0)
  t.after(() => host.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (method, path, body, key = KEY) => {
    const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await call('GET', '/', null, 'wrong-key')).status, 401)
  assert.deepEqual((await call('GET', '/')).body.suites[0].tasks.map((task) => task.id), ['walk-to-marker', 'gather-logs', 'craft-table'])
  const request = { deadline: new Date(Date.now() + 60000).toISOString(), cogent: { credential: 'usr_secret' } }
  assert.equal((await call('PUT', '/eval-mc-0001', { deadline: request.deadline })).status, 400)
  assert.equal((await call('PUT', '/eval-mc-0001', request)).status, 201)
  assert.equal((await call('PUT', '/eval-mc-0002', request)).status, 409, 'one eval at a time')
  let record
  for (let tries = 0; tries < 600 && record?.status !== 'finished'; tries++) {
    await sleep(10)
    record = (await call('GET', '/eval-mc-0001')).body
  }
  assert.deepEqual(world.state.connected, { credential: 'usr_secret' })
  assert.equal(record.workspace_id, 'ws-1')
  assert.notEqual(record.cogent_ready_at, null)
  assert.deepEqual(record.results.map((result) => [result.task_id, result.status]), [['walk-to-marker', 'passed'], ['gather-logs', 'timeout'], ['craft-table', 'passed']])
  assert.equal(record.results[1].detail, 'holds 0 of 3 oak_log')
  assert.ok(!JSON.stringify(record).includes('usr_secret'))
  assert.equal(world.state.finished, 1)
})

test('the invitation reads as a person wrote it', () => {
  const text = invitationText({ address: '203.0.113.7:443', pilotName: 'Pilot' })
  assert.equal(text, 'I am on the Minecraft server at 203.0.113.7:443 as Pilot. Please join it as your own player, and say hello in the game chat when you have arrived.')
  assert.doesNotMatch(text, /eval|task|minute|limit/i)
})

test('the invite command stays connected: its JSON line connects, its stderr is kept, and it is stopped with SIGTERM', async () => {
  const stderr = []
  const script = [
    'const e = process.env',
    'process.stderr.write("told " + e.MC_NAME + " at " + e.MC_SERVER + " stay=" + e.INVITE_STAY + " token=" + e.SOFTMAX_TOKEN + " key=" + e.SOFTMAX_EVAL_KEY + "\\n")',
    'console.log(JSON.stringify({workspace_id: "ws-" + process.env.EVAL_ID}))',
    'process.on("SIGTERM", () => { process.stderr.write("bye\\n"); process.exit(0) })',
    'setInterval(() => {}, 1000)'
  ].join(';')
  const options = { env: { PATH: process.env.PATH, SOFTMAX_EVAL_KEY: 'host-key' }, credential: 'usr_secret', address: '127.0.0.1:443', pilotName: 'Pilot', evalId: 'e1', message: 'hello', onStderr: (line) => stderr.push(line) }
  const invite = await startInvite({ ...options, command: `node -e '${script}'` })
  assert.equal(invite.workspaceId, 'ws-e1')
  await sleep(100)
  assert.deepEqual(stderr, ['told Pilot at 127.0.0.1:443 stay=1 token=[credential] key=undefined'], 'the credential is cut from what is logged, and the host\'s key is not passed on')
  await invite.stop()
  assert.deepEqual(stderr.slice(1), ['bye'])

  await assert.rejects(startInvite({ ...options, command: 'echo sign-in refused usr_secret >&2; exit 3' }), /exited \(3\) before it printed its JSON line: sign-in refused \[credential\]/)
  await assert.rejects(startInvite({ ...options, command: 'sleep 30', timeoutSeconds: 0.2 }), /printed nothing in 0.2 seconds/)
  const spaced = await startInvite({ ...options, command: 'echo \'{"workspace_id":"compact"}\'; sleep 30' })
  assert.equal(spaced.workspaceId, 'compact')
  await spaced.stop()
})

test('the RCON client joins a reply the server split over several packets', async (t) => {
  const packet = (id, type, body) => {
    const text = Buffer.from(body)
    const buffer = Buffer.alloc(14 + text.length)
    buffer.writeInt32LE(10 + text.length, 0)
    buffer.writeInt32LE(id, 4)
    buffer.writeInt32LE(type, 8)
    text.copy(buffer, 12)
    return buffer
  }
  // A server as Minecraft's: one packet per read, long replies in 4096-byte pieces.
  const server = net.createServer((socket) => {
    socket.on('data', (data) => {
      const id = data.readInt32LE(4)
      const type = data.readInt32LE(8)
      const body = data.subarray(12, data.length - 2).toString()
      if (type === 3) socket.write(packet(body === 'right' ? id : -1, 2, ''))
      else if (type !== 2) socket.write(packet(id, 0, `Unknown request ${type.toString(16)}`))
      else if (body === 'long') socket.write(Buffer.concat([packet(id, 0, 'a'.repeat(4096)), packet(id, 0, 'b'.repeat(4096)), packet(id, 0, 'c')]))
      else socket.write(packet(id, 0, `did ${body}`))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port
  await assert.rejects(connectRcon({ port, password: 'wrong' }), /wrong password/)
  const connection = await connectRcon({ port, password: 'right' })
  const [first, long, last] = await Promise.all([connection.send('one'), connection.send('long'), connection.send('two')])
  assert.equal(first, 'did one')
  assert.equal(long.length, 8193)
  assert.equal(last, 'did two')
  connection.close()
  await assert.rejects(connection.send('three'), /closed/)
})
