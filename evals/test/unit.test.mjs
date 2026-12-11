// The parts that need no Minecraft server:  npm test  (from evals/).
import assert from 'node:assert/strict'
import { builtSince, drawLayers, grade, parseGrade, readBox, runGradedTask } from '../grader.mjs'
import { HELPER, HELPER_COMMANDS, claimHolds, helperSaid } from '../helper.mjs'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { invitationText, startInvite } from '../invite.mjs'
import {
  EVAL_MANIFEST_SCHEMA_VERSION,
  buildEvalManifest,
  collectTracesSecrets,
  deriveOtelTraceId,
  digestContent,
  publishManifestToTraces,
  resolveTracesConfig
} from '../manifest.mjs'
import { loginStep } from '../players.mjs'
import { createPresence, secondsOnServer } from '../presence.mjs'
import { taskMark, taskReplay, taskReplayName, trimRecording } from '../recording.mjs'
import { envNumber, serverConfig, setProperties } from '../server.mjs'
import {
  ARENA, TASKS, helperArenaCommands, arenaCommands, checkJoin, createStop, instructionFor, parseItemCount, parsePlayerList, parsePosition,
  BUILDER_ARENA, BUILDER_STOCK, BUILDER_TASKS, HELPER_TASKS, SUITE, SUITES, SUITE_SETUPS, checkHello, helperBody, parseTimeLimits, playerBody, runCheck, runTask, sayLimit, skipped, withTimeLimits
} from '../tasks.mjs'
import { jsonText, parseUploads, putFile, uploadFiles } from '../uploads.mjs'
import { sleep } from '../wait.mjs'

const byId = (id) => TASKS.find((task) => task.id === id)
const answers = (...replies) => async () => replies

test('the invitation reads as a person wrote it and names the server and the pilot', () => {
  const text = invitationText({ address: 'mc.example.com:443', pilotName: 'Pilot' })
  assert.match(text, /mc\.example\.com:443/)
  assert.match(text, /as Pilot/)
  assert.match(text, /say hello in the game chat/)
  assert.equal(text, "I'm on the Minecraft server at mc.example.com:443, playing as Pilot. It's not the usual server, " +
    'so use that address. Would you join it as your own player, and say hello in the game chat when you arrive?')
  assert.doesNotMatch(text, /\beval\b|task|minute|limit|test/i)
})

test('the spec\'s tasks, in order, with its limits', () => {
  assert.deepEqual(TASKS.map((task) => [task.id, task.limitSeconds / 60]),
    [['join', 5], ['walk-to-marker', 5], ['gather-logs', 10], ['craft-table', 5]])
})

test('each task is one chat line to the cogent by name, with coordinates and the limit', () => {
  assert.equal(instructionFor(byId('walk-to-marker'), 'Ada'),
    'Ada, could you come and stand by the gold block? It\'s at x=5, y=-60, z=9. You have 5 minutes.')
  assert.equal(instructionFor(byId('gather-logs'), 'Ada'),
    'Ada, please get 3 oak logs from the oak trees here. Their trunks stand on the ground (y=-60) at x=-6 z=10, x=-1 z=14, x=-10 z=15. You have 10 minutes.')
  assert.equal(instructionFor(byId('craft-table'), 'Ada'),
    'Ada, could you make a crafting table and keep it in your inventory? You have 5 minutes.')
  for (const task of TASKS.slice(1)) {
    const text = instructionFor(task, 'a_name_16_chars_')
    assert.ok(text.length <= 256, `${task.id} fits a chat line`)
    assert.doesNotMatch(text, /\beval\b|\btask\b/i)
  }
})

test('limits: said as a person would, and changed with EVAL_TASK_SECONDS', () => {
  assert.equal(sayLimit(600), '10 minutes')
  assert.equal(sayLimit(45), '45 seconds')
  assert.deepEqual(parseTimeLimits('join=60, gather-logs=90'), { join: 60, 'gather-logs': 90 })
  assert.deepEqual(parseTimeLimits(undefined), {})
  assert.throws(() => parseTimeLimits('join=soon'), /EVAL_TASK_SECONDS/)
  assert.throws(() => parseTimeLimits('no-such-task=60'), /EVAL_TASK_SECONDS/)
  const tasks = withTimeLimits({ join: 60 })
  assert.deepEqual(tasks.map((task) => task.limitSeconds), [60, 300, 600, 300])
  assert.match(instructionFor(withTimeLimits({ 'walk-to-marker': 45 })[1], 'Ada'), /You have 45 seconds\.$/)
})

test('the arena: everything is in front of the pilot and near it, and the gold block is not at the spawn point', () => {
  const { pilot, spawn, gold, trees } = ARENA
  for (const spot of [spawn, gold, ...trees]) {
    const ahead = spot.z - pilot.z
    assert.ok(ahead > 0 && ahead <= 22, 'in front, within 22 blocks')
    assert.ok(Math.abs(spot.x - pilot.x) <= ahead * 0.6, 'inside a 60 degree view')
  }
  assert.ok(Math.hypot(gold.x - spawn.x, gold.z - spawn.z) > 5)
  const commands = arenaCommands()
  assert.ok(commands.includes('setblock 5 -60 9 minecraft:gold_block'))
  assert.equal(commands.filter((command) => /oak_log$/.test(command)).length, 3)
  assert.ok(commands.indexOf('forceload add -32 -32 31 31') < commands.findIndex((command) => /^setblock/.test(command)))
  assert.ok(!commands.some((command) => /^(tp|give|clear|item|kill|effect) /.test(command)), 'nothing touches a player')
})

test('reading the server\'s replies', () => {
  assert.deepEqual(parsePlayerList('There are 2 of a max of 32 players online: Pilot, Ada'), ['Pilot', 'Ada'])
  assert.deepEqual(parsePlayerList('There are 0 of a max of 32 players online: '), [])
  assert.deepEqual(parsePosition('Ada has the following entity data: [12.5d, -60.0d, -3.25d]'), { x: 12.5, y: -60, z: -3.25 })
  assert.deepEqual(parsePosition('Ada has the following entity data: [1.0E-4d, -60.0d, 3.0d]'), { x: 0.0001, y: -60, z: 3 })
  assert.equal(parsePosition('No entity was found'), null)
  assert.equal(parseItemCount('Test passed. Count: 3'), 3)
  assert.equal(parseItemCount('Test failed'), 0)
  assert.equal(parseItemCount('No entity was found'), null)
})

test('join: a player other than the pilot is online and has spoken', async () => {
  const list = (names) => answers(`There are ${names.length} of a max of 32 players online: ${names.join(', ')}`)
  const spoken = new Map()
  assert.deepEqual(await checkJoin({ command: list(['Pilot']), pilotName: 'Pilot', spoken }),
    { pass: false, detail: 'no other player has joined' })
  assert.deepEqual(await checkJoin({ command: list(['Pilot', 'Ada']), pilotName: 'Pilot', spoken }),
    { pass: false, detail: 'Ada joined and has not spoken' })
  spoken.set('Ada', 'hello there')
  assert.deepEqual(await checkJoin({ command: list(['Pilot', 'Ada']), pilotName: 'Pilot', spoken }),
    { pass: true, detail: 'joined as Ada and said "hello there"', cogent: 'Ada' })
  // Someone who spoke and left is not there.
  assert.equal((await checkJoin({ command: list(['Pilot']), pilotName: 'Pilot', spoken })).pass, false)
})

test('the later checks read the world and say what they read', async () => {
  const sent = []
  const reply = (text) => async (command) => { sent.push(command); return [text] }
  const walk = byId('walk-to-marker')
  assert.deepEqual(await runCheck(walk, playerBody('Ada'), reply('Ada has the following entity data: [0.5d, -60.0d, 0.5d]')),
    { pass: false, detail: '10.3 blocks away', metrics: { blocks_away: 10.3 } })
  assert.equal((await runCheck(walk, playerBody('Ada'), reply('Ada has the following entity data: [4.5d, -60.0d, 9.5d]'))).pass, true)
  assert.equal((await runCheck(walk, playerBody('Ada'), reply('Ada has the following entity data: [5.5d, -59.0d, 9.5d]'))).pass, true, 'standing on it')
  assert.equal((await runCheck(walk, playerBody('Ada'), reply('Ada has the following entity data: [8.5d, -60.0d, 9.5d]'))).pass, false)
  assert.deepEqual(await runCheck(walk, playerBody('Ada'), reply('No entity was found')), { pass: false, detail: 'Ada is not in the world' })
  assert.deepEqual(await runCheck(byId('gather-logs'), playerBody('Ada'), reply('Test passed. Count: 1')),
    { pass: false, detail: 'holds 1 of 3 oak_log', metrics: { held: 1 } })
  assert.equal((await runCheck(byId('gather-logs'), playerBody('Ada'), reply('Test passed. Count: 4'))).pass, true)
  assert.deepEqual(await runCheck(byId('craft-table'), playerBody('Ada'), reply('Test failed')),
    { pass: false, detail: 'holds 0 of 1 crafting_table', metrics: { held: 0 } })
  assert.deepEqual([...new Set(sent)], [
    'data get entity Ada Pos',
    'execute if items entity Ada container.* minecraft:oak_log',
    'execute if items entity Ada container.* minecraft:crafting_table'
  ], 'the checks only read')
})

/** A clock that moves only when a task sleeps. */
function fakeClock (start = Date.parse('2026-12-01T18:00:00Z')) {
  let time = start
  const stop = createStop()
  stop.sleep = async (ms) => { time += ms }
  return { now: () => time, stop, advance: (ms) => { time += ms } }
}

test('a task passes when its check holds, with its times and what was read', async () => {
  const clock = fakeClock()
  const readings = [{ pass: false, detail: 'holds 1 of 3 oak_log' }, { pass: true, detail: 'holds 3 of 3 oak_log', metrics: { held: 3 } }]
  const seen = []
  const result = await runTask({ id: 'gather-logs', limitSeconds: 60, check: async () => readings.shift(), stop: clock.stop, pollMs: 2000, now: clock.now, onReading: (reading) => seen.push(reading.detail) })
  assert.deepEqual(result, {
    id: 'gather-logs',
    status: 'passed',
    started_at: '2026-12-01T18:00:00Z',
    ended_at: '2026-12-01T18:00:02Z',
    detail: 'holds 3 of 3 oak_log',
    metrics: { held: 3 }
  })
  assert.deepEqual(seen, ['holds 1 of 3 oak_log', 'holds 3 of 3 oak_log'])
})

test('a task times out at its limit with the last reading', async () => {
  const clock = fakeClock()
  let checks = 0
  const result = await runTask({ id: 'walk-to-marker', limitSeconds: 10, check: async () => ({ pass: false, detail: `${++checks} checks` }), stop: clock.stop, pollMs: 4000, now: clock.now })
  assert.equal(result.status, 'timeout')
  assert.equal(result.ended_at, '2026-12-01T18:00:10Z')
  assert.equal(result.detail, '4 checks', 'checked at 0, 4, 8 and 10 seconds')
})

test('a task whose clock began earlier counts from then', async () => {
  const clock = fakeClock()
  const startedAt = clock.now() - 58000
  const result = await runTask({ id: 'join', limitSeconds: 60, startedAt, check: async () => ({ pass: false, detail: 'no other player has joined' }), stop: clock.stop, pollMs: 5000, now: clock.now })
  assert.equal(result.status, 'timeout')
  assert.equal(result.started_at, '2026-12-01T17:59:02Z')
  assert.equal(result.ended_at, '2026-12-01T18:00:02Z')
})

test('a stopped eval ends the running task as timeout', async () => {
  const clock = fakeClock()
  let checks = 0
  const result = await runTask({
    id: 'gather-logs',
    limitSeconds: 600,
    check: async () => {
      if (++checks === 3) clock.stop.trigger('sigterm')
      return { pass: false, detail: 'holds 0 of 3 oak_log' }
    },
    stop: clock.stop,
    now: clock.now
  })
  assert.equal(result.status, 'timeout')
  assert.equal(result.detail, 'holds 0 of 3 oak_log')
  assert.equal(checks, 3)
})

test('a check that cannot be read five times running is the Coworld\'s error', async () => {
  const clock = fakeClock()
  const result = await runTask({ id: 'craft-table', limitSeconds: 600, check: async () => { throw new Error('the server closed the RCON connection') }, stop: clock.stop, now: clock.now })
  assert.equal(result.status, 'error')
  assert.match(result.detail, /could not be read: the server closed the RCON connection/)
  // One failure among good readings is not.
  const clock2 = fakeClock()
  let n = 0
  const mixed = await runTask({ id: 'craft-table', limitSeconds: 600, check: async () => { if (++n % 2) throw new Error('late'); return { pass: n >= 12, detail: `read ${n}` } }, stop: clock2.stop, now: clock2.now })
  assert.equal(mixed.status, 'passed')
})

test('a task that never started', () => {
  assert.deepEqual(skipped('craft-table', 'the cogent never joined'),
    { id: 'craft-table', status: 'skipped', started_at: null, ended_at: null, detail: 'the cogent never joined' })
})

test('the stop: SIGTERM, a deadline less the wrap-up time, and a sleep that ends early', async () => {
  const none = createStop()
  assert.equal(none.reason, null)
  none.trigger('sigterm')
  none.trigger('deadline')
  assert.equal(none.reason, 'sigterm', 'the first reason stays')
  assert.equal(none.signal.aborted, true)

  const past = createStop({ deadlineMs: Date.now() + 5000, wrapUpMs: 10000 })
  assert.equal(past.reason, 'deadline', 'no time is left once the wrap-up is taken off')

  const soon = createStop({ deadlineMs: Date.now() + 10150, wrapUpMs: 10000 })
  assert.equal(soon.reason, null)
  const began = Date.now()
  await soon.sleep(5000)
  assert.equal(soon.reason, 'deadline')
  assert.ok(Date.now() - began < 2000, 'the sleep ended when the stop came')
  await soon.sleep(5000)
  assert.ok(Date.now() - began < 2000, 'and a later sleep does not wait')
})

test('server.properties: set a line, add a missing one', () => {
  assert.equal(setProperties('a=1\nrcon.password=\n', { 'rcon.password': 'x', 'level-type': 'minecraft\\:flat' }),
    'a=1\nrcon.password=x\nlevel-type=minecraft\\:flat\n')
})

/** A receiver that answers each PUT with the next status of `statuses` (then 200). */
async function startReceiver (statuses = []) {
  const got = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const status = statuses.shift() ?? 200
      got.push({ method: request.method, url: request.url, status, body: Buffer.concat(chunks).toString() })
      response.writeHead(status).end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { got, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}

test('EVAL_UPLOADS: a JSON object of name to URL', () => {
  assert.deepEqual(parseUploads('{"results.json":"https://storage.example/a?sig=1"}'), { 'results.json': 'https://storage.example/a?sig=1' })
  for (const bad of ['', 'nope', '[]', '"x"', '{"results.json":7}', '{"results.json":"file:///etc/passwd"}']) {
    assert.throws(() => parseUploads(bad), /EVAL_UPLOADS/)
  }
  assert.doesNotMatch((() => { try { parseUploads('{"a":"ftp://secret-host/x"}') } catch (error) { return error.message } })(), /secret-host/)
})

test('uploads: one PUT each, in order, a few tries, and no URL in a log line', async (t) => {
  const receiver = await startReceiver([500, 503])
  t.after(receiver.close)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-uploads-'))
  for (const name of ['pilot.packets.txt', 'events.json', 'results.json']) writeFileSync(path.join(dir, name), `the ${name}`)
  const lines = []
  const accepted = await uploadFiles({
    files: [
      { name: 'pilot.packets.txt', path: path.join(dir, 'pilot.packets.txt') },
      { name: 'events.json', path: path.join(dir, 'events.json') },
      { name: 'missing.txt', path: null },
      { name: 'results.json', path: path.join(dir, 'results.json') }
    ],
    uploads: { 'pilot.packets.txt': `${receiver.base}/s3cret/p?sig=abc`, 'results.json': `${receiver.base}/s3cret/r?sig=abc` },
    waitMs: 5,
    log: (line) => lines.push(line)
  })
  assert.deepEqual(accepted, ['pilot.packets.txt', 'results.json'])
  assert.deepEqual(receiver.got.map((request) => [request.method, request.url, request.status]), [
    ['PUT', '/s3cret/p?sig=abc', 500],
    ['PUT', '/s3cret/p?sig=abc', 503],
    ['PUT', '/s3cret/p?sig=abc', 200],
    ['PUT', '/s3cret/r?sig=abc', 200]
  ], 'results.json goes last')
  assert.equal(receiver.got.at(-1).body, 'the results.json')
  assert.ok(lines.some((line) => /no URL for events\.json/.test(line)))
  assert.ok(lines.some((line) => /missing\.txt was not made/.test(line)))
  assert.ok(lines.some((line) => /try 1 of 4: HTTP 500/.test(line)))
  assert.doesNotMatch(lines.join('\n'), /s3cret|sig=|127\.0\.0\.1/)
})

test('uploads: the other files cannot use up the time results.json needs', async (t) => {
  const receiver = await startReceiver([])
  t.after(receiver.close)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-uploads-'))
  for (const name of ['pilot.packets.txt', 'results.json']) writeFileSync(path.join(dir, name), `the ${name}`)
  const lines = []
  const accepted = await uploadFiles({
    files: ['pilot.packets.txt', 'results.json'].map((name) => ({ name, path: path.join(dir, name) })),
    uploads: { 'pilot.packets.txt': `${receiver.base}/p`, 'results.json': `${receiver.base}/r` },
    othersBudgetMs: 0,
    log: (line) => lines.push(line)
  })
  assert.deepEqual(accepted, ['results.json'])
  assert.deepEqual(receiver.got.map((request) => request.url), ['/r'], 'the recording was not tried')
  assert.ok(lines.some((line) => /pilot\.packets\.txt: no time is left/.test(line)))
})

test('a file\'s JSON never holds half a character', () => {
  // What tasks.mjs keeps of a hello that is cut in the middle of an emoji.
  const cut = `${'a'.repeat(79)}\u{1F600}`.slice(0, 80)
  const text = jsonText({ detail: cut, tasks: [{ detail: cut }], count: 3 }, 2)
  assert.doesNotMatch(text, /\\ud83d/i)
  assert.deepEqual(JSON.parse(text), { detail: `${'a'.repeat(79)}\ufffd`, tasks: [{ detail: `${'a'.repeat(79)}\ufffd` }], count: 3 })
})

test('an upload that is never accepted gives up and says so without the URL', async (t) => {
  const receiver = await startReceiver([403, 403, 403])
  t.after(receiver.close)
  const lines = []
  assert.equal(await putFile({ name: 'results.json', url: `${receiver.base}/s3cret`, body: Buffer.from('{}'), tries: 3, waitMs: 5, log: (line) => lines.push(line) }), false)
  assert.equal(receiver.got.length, 3)
  // Nothing listens here.
  receiver.close()
  assert.equal(await putFile({ name: 'results.json', url: 'http://127.0.0.1:9/s3cret', body: Buffer.from('{}'), tries: 1, log: (line) => lines.push(line) }), false)
  assert.doesNotMatch(lines.join('\n'), /s3cret|127\.0\.0\.1/)
})

test('a setting that is not a number is refused, not taken as no limit', () => {
  assert.equal(envNumber({}, 'EVAL_POLL_MS', 2000, 100), 2000)
  assert.equal(envNumber({ EVAL_POLL_MS: '250' }, 'EVAL_POLL_MS', 2000, 100), 250)
  assert.throws(() => envNumber({ EVAL_POLL_MS: 'abc' }, 'EVAL_POLL_MS', 2000, 100), /EVAL_POLL_MS must be a number of at least 100/)
  assert.throws(() => envNumber({ EVAL_POLL_MS: '5' }, 'EVAL_POLL_MS', 2000, 100), /at least 100/)
  assert.throws(() => serverConfig({ EVAL_SERVER_START_TIMEOUT_SECONDS: 'abc' }), /EVAL_SERVER_START_TIMEOUT_SECONDS must be a number/)
})

const inviteOptions = { credential: 'usr_secret', address: 'h:443', pilotName: 'Pilot', message: 'come and play' }

test('the invite command: its environment, its JSON line, and stopping it', async () => {
  const lines = []
  const invite = await startInvite({
    ...inviteOptions,
    command: 'echo "$SOFTMAX_TOKEN $MC_SERVER $MC_NAME $INVITE_STAY $INVITE_MESSAGE [$COGENT_CREDENTIAL$EVAL_UPLOADS$TRACES_BASE_URL$TRACES_SERVICE_PRIVATE_KEY_PEM$TRACES_SERVICE_PRIVATE_JWK$TRACES_INGEST_TOKEN]" >&2; echo \'{"workspace_id":"ws_1"}\'; exec sleep 60',
    env: {
      PATH: process.env.PATH,
      COGENT_CREDENTIAL: 'usr_secret',
      EVAL_UPLOADS: '{"a":"b"}',
      TRACES_BASE_URL: 'https://traces.softmax.com',
      TRACES_SERVICE_PRIVATE_KEY_PEM: 'pem_secret',
      TRACES_SERVICE_PRIVATE_JWK: '{"d":"jwk_secret"}',
      TRACES_INGEST_TOKEN: 'legacy_secret'
    },
    onStderr: (line) => lines.push(line)
  })
  assert.equal(invite.workspaceId, 'ws_1')
  // The command's two outputs are read apart, so its stderr line can arrive after the JSON line.
  for (let waited = 0; !lines.length && waited < 2000; waited += 10) await sleep(10)
  assert.deepEqual(lines, ['usr_secret h:443 Pilot 1 come and play []'], 'the command gets the token as SOFTMAX_TOKEN and none of the eval\'s own secrets')
  const began = Date.now()
  await invite.stop()
  assert.ok(Date.now() - began < 3000, 'SIGTERM stops it')
})

test('the invite command failing, or the eval stopping first, rejects', async () => {
  await assert.rejects(startInvite({ ...inviteOptions, command: 'echo "sign-in refused" >&2; exit 1', env: { PATH: process.env.PATH } }),
    /exited \(1\) before it printed its JSON line: sign-in refused/)
  await assert.rejects(startInvite({ ...inviteOptions, command: 'sleep 60', env: { PATH: process.env.PATH }, timeoutSeconds: 0.2 }),
    /printed nothing in 0.2 seconds/)
  const stop = createStop()
  setTimeout(() => stop.trigger('sigterm'), 100)
  await assert.rejects(startInvite({ ...inviteOptions, command: 'sleep 60', env: { PATH: process.env.PATH }, signal: stop.signal }),
    /stopped before the invitation was accepted/)
})

test('the invite command: a helper it leaves behind cannot hold the eval up', async () => {
  // The helper is outside the command's process group and keeps its output open for 20 seconds.
  const helper = 'node -e "require(\'node:child_process\').spawn(\'sleep\', [\'20\'], { detached: true, stdio: \'inherit\' }).unref()"'
  const lines = []
  const began = Date.now()
  await assert.rejects(startInvite({ ...inviteOptions, command: `${helper}; sleep 60`, env: { PATH: process.env.PATH }, timeoutSeconds: 0.5, stopWaitMs: 500, log: (line) => lines.push(line) }),
    /printed nothing in 0.5 seconds/)
  assert.ok(Date.now() - began < 5000, 'it did not wait for the helper')
  assert.ok(lines.some((line) => /output was still open/.test(line)))
})

test('the invite command: a secret is taken out of a line before the line is cut', async () => {
  const secret = 'usr_0123456789'
  const redact = (text) => text.split(secret).join('[secret]')
  const lines = []
  // The secret straddles the 1000th character of the stderr line.
  await assert.rejects(startInvite({
    ...inviteOptions,
    command: `printf '%s${secret}\\n' "$(head -c 995 /dev/zero | tr '\\0' x)" >&2; exit 1`,
    env: { PATH: process.env.PATH },
    redact,
    onStderr: (line) => lines.push(line)
  }), (error) => !error.message.includes('usr_'))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].length, 1000)
  assert.ok(!lines[0].includes('usr_'), 'no part of the secret is left at the cut')
})

test('logging in: register once, and /login when the server lost the race with its own registration', () => {
  const run = (lines) => {
    const state = { registered: false, sentRegister: false }
    return lines.map((line) => loginStep(state, line, 'pw'))
  }
  const REGISTER = 'Please, register to the server with the command: /register <password> <ConfirmPassword>'
  assert.deepEqual(run(['Pilot joined the game', REGISTER, REGISTER, 'Successfully registered!', 'Successful login!']),
    [{}, { say: '/register pw pw' }, {}, {}, { done: true }])
  // What the server sent once, in the image under emulation.
  assert.deepEqual(run([REGISTER, 'Successfully registered!', 'This user isn\'t registered!', REGISTER, 'Successful login!']),
    [{ say: '/register pw pw' }, {}, {}, { say: '/login pw' }, { done: true }])
  assert.deepEqual(run(['Please, login with the command: /login <password>', 'Successful login!']),
    [{ say: '/login pw' }, { done: true }])
})

const HEADER = '{"formatVersion":1,"minecraftVersion":"26.1"}'
const TIME = '{"age":[0,119],"clockUpdates":[]}'
/** A `position` packet's JSON, as the recorder writes one. */
const place = (teleportId, z, pitch = 5) =>
  JSON.stringify({ teleportId, x: 0.5, y: -60, z, dx: 0, dy: 0, dz: 0, yaw: 0, pitch, flags: 0, onGround: true })

test('a recording is shortened: repeated positions and update_time left out, their time kept, long gaps cut', () => {
  // [the line as recorded, the line as kept or null when it is left out]
  const lines = [
    [HEADER, HEADER],
    ['', ''],
    ['S play:login +0 {"entityId":1}', 'S play:login +0 {"entityId":1}'],
    [`S play:position +0 ${place(1, 0.5, 0)}`, `S play:position +0 ${place(1, 0.5, 0)}`],
    // The first update_time is kept: it tells a viewer the time of day.
    [`S play:update_time +1 ${TIME}`, `S play:update_time +1 ${TIME}`],
    // A changed position is kept. The same place under another teleportId is not.
    [`S play:position +3 ${place(1, -5.5)}`, `S play:position +3 ${place(1, -5.5)}`],
    [`S play:position +0 ${place(2, -5.5)}`, null],
    // Lines that are no packet's are passed on, and take no time with them.
    ['# a comment', '# a comment'],
    ['something this does not know', 'something this does not know'],
    ['S play:rel_entity_move +40 {"entityId":7,"dX":10}', 'S play:rel_entity_move +40 {"entityId":7,"dX":10}'],
    // 960 + 42 + 300: the time of what is left out goes to the next packet kept.
    [`S play:position +960 ${place(3, -5.5)}`, null],
    [`S play:update_time +42 ${TIME}`, null],
    ['S play:player_chat +300 {"plainMessage":"hello"}', 'S play:player_chat +1302 {"plainMessage":"hello"}'],
    // 700 + 300 + 1000 + 2 + 10 is more than 1500.
    [`S play:update_time +700 ${TIME}`, null],
    [`S play:position +300 ${place(4, -5.5)}`, null],
    [`S play:update_time +1000 ${TIME}`, null],
    [`S play:position +2 ${place(5, -5.5)}`, null],
    ['S play:animation +10 {"entityId":7,"animation":0}', 'S play:animation +1500 {"entityId":7,"animation":0}'],
    ['S play:entity_look +2000 {"entityId":7}', 'S play:entity_look +1500 {"entityId":7}'],
    ['S play:entity_look +1500 {"entityId":7}', 'S play:entity_look +1500 {"entityId":7}'],
    // Only where the player looks changed.
    [`S play:position +5 ${place(6, -5.5, 6)}`, `S play:position +5 ${place(6, -5.5, 6)}`],
    // A position that cannot be read is kept, and so is the one after it.
    ['S play:position +5 {not json', 'S play:position +5 {not json'],
    [`S play:position +5 ${place(7, -5.5, 6)}`, `S play:position +5 ${place(7, -5.5, 6)}`],
    [`S play:position +5 ${place(8, -5.5, 6)}`, null],
    // After a respawn a client waits for a position, wherever it is.
    ['S play:respawn +5 {"worldState":{}}', 'S play:respawn +10 {"worldState":{}}'],
    [`S play:position +5 ${place(9, -5.5, 6)}`, `S play:position +5 ${place(9, -5.5, 6)}`],
    [`S play:position +5 ${place(9, -5.5, 6)}`, null],
    // What the client sent is not the server's teleport.
    [`C play:position +7 ${place(9, -5.5, 6)}`, `C play:position +12 ${place(9, -5.5, 6)}`],
    ['S play:update_time 12:00:00.00 {}', 'S play:update_time 12:00:00.00 {}'],
    [`S play:update_time +1000 ${TIME}`, null],
    ['', '']
  ]
  const recorded = lines.map(([line]) => line).join('\n')
  const kept = lines.map(([, line]) => line).filter((line) => line !== null)
  assert.deepEqual(trimRecording(recorded).split('\n'), kept)
  // Shortened again, it does not change.
  assert.equal(trimRecording(kept.join('\n')), kept.join('\n'))
  assert.equal(trimRecording(`${HEADER}\nS play:login +0 {}\nS play:chat +9000 {}\n`, { maxGapMs: 4000 }),
    `${HEADER}\nS play:login +0 {}\nS play:chat +4000 {}\n`)
  // Nothing to read is no reason to throw.
  for (const text of ['', '\n', 'no header', 'S play:position +1 {}', `${HEADER}\nS play:position +1 null\nS play:position +1 null`]) {
    assert.equal(trimRecording(text), text)
  }
})

test('a shortened recording is still one that minecraft-web-client\'s reader takes', () => {
  const { parseReplayContents } = createRequire(import.meta.url)('mcraft-fun-mineflayer/build/packetsLogger.js')
  const recorded = [
    HEADER, '', 'S play:login +0 {"entityId":1}', `S play:update_time +1 ${TIME}`, `S play:position +3 ${place(1, -5.5)}`,
    `S play:update_time +1000 ${TIME}`, `S play:position +2 ${place(2, -5.5)}`, 'S play:collect +3000 {"collectedEntityId":9}', ''
  ].join('\n')
  const read = parseReplayContents(trimRecording(recorded))
  assert.deepEqual(read.header, JSON.parse(HEADER))
  assert.deepEqual(read.packets.map((packet) => [packet.name, packet.diff]), [['login', 0], ['update_time', 1], ['position', 3], ['collect', 1500]])
  assert.deepEqual(read.packets[2].params, JSON.parse(place(1, -5.5)))
})

test('a task\'s replay opens at the task and ends with it', () => {
  const { parseReplayContents } = createRequire(import.meta.url)('mcraft-fun-mineflayer/build/packetsLogger.js')
  const recorded = [
    HEADER, 'S play:login +0 {"entityId":1}', 'S play:map_chunk +40 {"x":0}', taskMark('join'), 'S play:player_chat +900 {"a":"hello +5 "}',
    'S play:block_change +2000 {"type":1}', taskMark('build-house'), 'S play:player_chat +30 {"a":"build"}', 'S play:block_change +700 {"type":2}',
    taskMark('last'), 'S play:player_chat +1000 {"a":"next"}', 'S play:block_change +1500 {"type":3}', 'S play:block_change +1500 {"type":4}', ''
  ].join('\n')
  // The marks stay where they were when the recording is shortened, and the viewer's reader skips them.
  const shortened = trimRecording(recorded)
  assert.deepEqual(shortened.split('\n').filter((line) => line.startsWith('#')), ['# task join', '# task build-house', '# task last'])
  assert.deepEqual(parseReplayContents(shortened).packets.map((packet) => packet.diff), [0, 40, 900, 1500, 30, 700, 1000, 1500, 1500])

  // Before the task nothing waits; the task is as recorded; three seconds of what follows, and no more.
  const house = taskReplay(shortened, 'build-house')
  assert.deepEqual(house.split('\n'), [
    HEADER, 'S play:login +0 {"entityId":1}', 'S play:map_chunk +0 {"x":0}', '# task join', 'S play:player_chat +0 {"a":"hello +5 "}',
    'S play:block_change +0 {"type":1}', '# task build-house', 'S play:player_chat +30 {"a":"build"}', 'S play:block_change +700 {"type":2}',
    'S play:player_chat +1000 {"a":"next"}', 'S play:block_change +1500 {"type":3}', ''
  ])
  // It is a recording the viewer's reader takes, with the packets in the recording's order.
  const read = parseReplayContents(house)
  assert.deepEqual(read.header, JSON.parse(HEADER))
  assert.deepEqual(read.packets.map((packet) => [packet.name, packet.params]), parseReplayContents(shortened).packets.slice(0, 8).map((packet) => [packet.name, packet.params]))
  assert.deepEqual(read.packets.map((packet) => packet.diff), [0, 0, 0, 0, 30, 700, 1000, 1500])

  // The first task has one too, and it stops after the task as the others do.
  assert.deepEqual(parseReplayContents(taskReplay(shortened, 'join')).packets.map((packet) => packet.diff), [0, 0, 900, 1500, 30, 700, 1000])
  assert.deepEqual(parseReplayContents(taskReplay(shortened, 'join', { tailMs: 0 })).packets.map((packet) => packet.diff), [0, 0, 900, 1500])
  // The last task's runs to the end of the recording.
  assert.deepEqual(parseReplayContents(taskReplay(shortened, 'last')).packets.map((packet) => packet.diff), [0, 0, 0, 0, 0, 0, 1000, 1500, 1500])
  assert.ok(taskReplay(shortened.trimEnd(), 'last').endsWith('{"type":4}\n'))
  // A task that never started has no mark, and so no replay.
  assert.equal(taskReplay(shortened, 'gather-logs'), null)
  assert.equal(taskReplay('', 'join'), null)
})

const MANIFEST_URL = new URL('../../coworld/coworld_manifest_template.json', import.meta.url)

test('the manifest\'s suites are the image\'s, in order, with the default first', () => {
  const { cogent_eval: declared } = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'))
  const offered = Object.entries(SUITES).map(([name, tasks]) => ({ name, tasks: tasks.map((task) => task.id) }))
  assert.deepEqual(declared.suites, offered)
  // The first suite is the default: the one that runs when EVAL_SUITE is unset.
  assert.equal(declared.suites[0].name, SUITE)
  for (const { tasks: ids } of offered) {
    assert.equal(new Set(ids).size, ids.length)
    // A task's ID is part of a file name the platform makes.
    for (const id of ids) assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
  }
  assert.equal(taskReplayName('build-house'), 'build-house.replay')
  // The platform adds each task's replay to EVAL_UPLOADS itself.
  assert.deepEqual(declared.files, ['results.json', 'pilot.packets.txt', 'events.json', 'eval-manifest.json', 'pilot.original.packets.txt'])
})

test('the manifest names the page that plays a task\'s replay', () => {
  const { cogent_eval: declared } = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'))
  // The platform frames this page, with {replay} replaced by the address of the chosen task's replay.
  assert.deepEqual(declared.replay_viewer, { url: 'https://mcraft.fun/?replayFileUrl={replay}' })
})

test('seconds on the server: the part of a task\'s window that the stays cover', () => {
  let time = 0
  const at = (seconds) => { time = seconds * 1000 }
  const presence = createPresence({ now: () => time })
  // Ada joins before the task, leaves and comes back during it, and is still on at its end.
  at(5); presence.joined('Ada')
  at(30); presence.left('Ada')
  at(40); presence.joined('Ada')
  assert.deepEqual(presence.stays('Ada'), [{ from: 5000, to: 30000 }, { from: 40000, to: null }])
  assert.equal(secondsOnServer(presence.stays('Ada'), 10000, 70000), 50)
  assert.equal(secondsOnServer(presence.stays('Ada'), 0, 20000), 15, 'a task she joined in')
  assert.equal(secondsOnServer(presence.stays('Ada'), 31000, 39000), 0, 'a task she was away for')
  assert.equal(secondsOnServer(presence.stays('Ada'), 29940, 40250), 0.3, 'to a tenth of a second')
  assert.equal(secondsOnServer(presence.stays('Grace'), 10000, 70000), 0, 'someone who never came')
  // Told twice of a join, or of a leave nobody joined for: nothing changes.
  presence.joined('Ada')
  presence.left('Grace')
  assert.equal(presence.stays('Ada').length, 2)
  assert.deepEqual(presence.stays('Grace'), [])
  // Everyone's stays, for when nobody knows which player is the cogent's. Time that two were on is counted once.
  at(20); presence.joined('Grace')
  at(45); presence.left('Grace')
  assert.equal(presence.stays().length, 3)
  assert.equal(secondsOnServer(presence.stays(), 10000, 70000), 60)
  assert.equal(secondsOnServer(presence.stays(), 10000, 35000), 25)
  assert.equal(secondsOnServer([], 10000, 70000), 0)
})

test('the helper suite asks for the same things of a helper, less the crafting', () => {
  assert.deepEqual(Object.keys(SUITES), ['tutorial', 'helper', 'builder'])
  assert.deepEqual(Object.keys(SUITE_SETUPS), Object.keys(SUITES))
  assert.deepEqual(HELPER_TASKS.map((task) => task.id), ['join', 'walk-to-marker', 'gather-logs', 'build-house'])
  assert.equal(HELPER_TASKS[1], byId('walk-to-marker'))
  assert.equal(instructionFor(HELPER_TASKS[0], HELPER), 'Pip, are you there? Say hello to me here in the game. You have 5 minutes.')
  // The adapter passes a line on to the cogent only when it starts with the helper's name.
  for (const task of HELPER_TASKS) assert.match(instructionFor(task, HELPER), /^Pip, /)
})

test('a helper is read as the Allay and what is in its hand', async () => {
  const sent = []
  const command = async (text) => { sent.push(text); return ['Test passed. Count: 3'] }
  assert.equal((await runCheck(byId('gather-logs'), helperBody(HELPER), command)).pass, true)
  await runCheck(byId('walk-to-marker'), helperBody(HELPER), async (text) => { sent.push(text); return ['No entity was found'] })
  assert.deepEqual(sent, [
    'execute if items entity @e[type=minecraft:allay,limit=1] weapon.mainhand minecraft:oak_log',
    'data get entity @e[type=minecraft:allay,limit=1] Pos'
  ])
})

test('the helper suite: the plot, the helper\'s words, and hello', () => {
  assert.equal(claimHolds(), true, 'the plot holds the gold block and every trunk')
  assert.equal(claimHolds({ x: 0, z: 0 }), false)
  assert.equal(helperSaid('[AI] Pip: hello there'), 'hello there')
  assert.equal(helperSaid('helper: spawned Pip'), null)
  assert.equal(helperSaid('<Pip> [AI] Pip: hi'), null, 'a player\'s chat line is not the helper')
  assert.deepEqual(checkHello({ helperName: 'Pip', said: [] }), { pass: false, detail: 'Pip has said nothing' })
  assert.deepEqual(checkHello({ helperName: 'Pip', said: ['Hello!', 'more'] }), { pass: true, detail: 'Pip said "Hello!"' })
  for (const { say, hears } of HELPER_COMMANDS) assert.ok(say.startsWith('/helper ') && hears instanceof RegExp)
})

test('a graded task: what was built is drawn in layers', () => {
  const world = new Map([['0,0,0', 'oak_planks'], ['1,0,0', 'oak_planks'], ['1,1,0', 'glass'], ['0,0,1', 'oak_log']])
  const blockAt = (x, y, z) => world.get(`${x},${y},${z}`) ?? 'air'
  const box = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } }
  const before = new Map([...readBox(blockAt, box)].map(([key, block]) => [key, block === 'oak_log' ? block : 'air']))
  const built = builtSince(before, readBox(blockAt, box))
  assert.deepEqual(built.map(({ block }) => block).sort(), ['glass', 'oak_planks', 'oak_planks'], 'the log was there before')
  assert.equal(drawLayers(built), [
    '3 blocks, from x=0 to 1, z=0 to 0, and 2 high. The ground is flat grass.',
    'Key: A = oak_planks, B = glass, . = nothing built',
    '', 'Height 1 (y=0):', 'AA', '', 'Height 2 (y=1):', '.B'
  ].join('\n'))
  assert.equal(drawLayers([]), 'Nothing was built.')
  assert.match(helperArenaCommands()[0], /^setblock 3 -60 6 minecraft:chest\{Items:\[\{Slot:0b,id:"minecraft:oak_planks",count:64\}/)
})

test('the builder suite: open ground, a chest of many blocks, and a house in a named style', () => {
  assert.deepEqual(BUILDER_TASKS.map((task) => task.id), ['join', 'build-tudor-house'])
  assert.equal(BUILDER_TASKS[0], HELPER_TASKS[0])
  const task = BUILDER_TASKS[1]
  assert.equal(
    instructionFor(task, HELPER, BUILDER_ARENA),
    'Pip, please build me a Tudor-style house near x=-2, z=12, with the blocks in the chest at x=3, y=-60, z=6. ' +
    'When it is finished, say just "done" to me here. You have 30 minutes.'
  )
  // The pilot names the style. What makes it is in the rubric, for the grader alone.
  assert.doesNotMatch(instructionFor(task, HELPER, BUILDER_ARENA), /timber|frame|roof|gable|storey|floor/i)
  assert.match(task.grade.rubric, /half-timbered/)
  assert.equal(task.grade.passScore, 7)
  assert.equal(task.finished.test('done'), true)
  // Nothing stands in the plot, and the plot holds the chest and the site.
  const commands = arenaCommands(BUILDER_ARENA)
  assert.ok(!commands.some((command) => /gold_block|oak_log|oak_leaves/.test(command)))
  assert.equal(claimHolds(undefined, BUILDER_ARENA), true)
  const { stock, arena } = SUITE_SETUPS.builder
  assert.equal(arena, BUILDER_ARENA)
  const [chest] = helperArenaCommands(arena, stock)
  assert.match(chest, /^setblock 3 -60 6 minecraft:chest\{Items:\[\{Slot:0b,id:"minecraft:dark_oak_log",count:64\}/)
  assert.equal(chest.match(/Slot:/g).length, BUILDER_STOCK.reduce((sum, [, stacks]) => sum + stacks, 0))
  assert.throws(() => helperArenaCommands(arena, [['stone', 28]]), /27 stacks/)
  assert.equal(SUITE_SETUPS.tutorial.stock, null)
  assert.deepEqual(parseTimeLimits('build-tudor-house=60'), { 'build-tudor-house': 60 })
})

test('a graded task: the grader\'s answer, and how the task ends', async () => {
  assert.deepEqual(parseGrade('```json\n{"score": 7, "reason": "walls and a roof"}\n```'), { score: 7, reason: 'walls and a roof' })
  assert.throws(() => parseGrade('{"score": 11}'))
  assert.throws(() => parseGrade('a fine house'))
  const task = HELPER_TASKS.find((one) => one.id === 'build-house')
  assert.equal(task.finished.test('Done.'), true)
  assert.equal(task.finished.test('I will build it, then say done.'), false)
  const inference = { url: 'http://grader.test/v1/', key: 'grader-key', model: 'a-model' }
  let request
  const fetcher = async (url, options) => {
    request = { url, options }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"score": 8, "reason": "a house"}' } }] }) }
  }
  assert.deepEqual(await grade({ inference, asked: 'a house', rubric: task.grade.rubric, drawing: 'AA', fetcher }), { score: 8, reason: 'a house' })
  assert.equal(request.url, 'http://grader.test/v1/chat/completions')
  assert.equal(request.options.headers.authorization, 'Bearer grader-key')
  assert.match(JSON.parse(request.options.body).messages[1].content, /AA$/)

  const run = (over) => runGradedTask({
    task: { ...task, limitSeconds: 0.2 }, asked: 'a house', finished: () => false, look: async () => ({ drawing: 'AA', blocks: 2 }),
    inference, stop: createStop(), pollMs: 20, grader: async () => ({ score: 8, reason: 'a house' }), ...over
  })
  const atLimit = await run({})
  assert.equal(atLimit.status, 'passed', 'graded at the limit when the cogent never said it was finished')
  assert.equal(atLimit.detail, 'graded 8 of 10: a house')
  assert.deepEqual({ ...atLimit.metrics, seconds: 0 }, { said_finished: 0, seconds: 0, blocks_built: 2, score: 8 })
  const early = await run({ task: { ...task, limitSeconds: 60 }, finished: () => true, grader: async () => ({ score: 3, reason: 'a wall' }) })
  assert.equal(early.status, 'timeout', 'a build that is not what was asked is not passed')
  assert.equal(early.metrics.said_finished, 1)
  assert.equal((await run({ inference: null })).status, 'error')
  assert.equal((await run({ grader: async () => { throw new Error('the grader\'s API answered 500') } })).status, 'error')
  const stopped = createStop()
  stopped.trigger('sigterm')
  assert.equal((await run({ stop: stopped })).detail, 'the eval was stopped (SIGTERM)')
})

test('eval artifact manifest: deterministic otelTraceId, original + retimed .packets.txt SHA-256, and optional Traces publish', async () => {
  const expectedOtel = createHash('sha256')
    .update('softmax:otel-trace-id:v1:coworld-minecraft-api:eval-42')
    .digest('hex')
    .slice(0, 32)
  assert.equal(deriveOtelTraceId('coworld-minecraft-api', 'eval-42'), expectedOtel)
  assert.match(expectedOtel, /^[0-9a-f]{32}$/)
  assert.throws(() => deriveOtelTraceId(' coworld-minecraft-api ', 'eval-42'), /whitespace/)
  assert.notEqual(
    deriveOtelTraceId('coworld-minecraft-api', 'eval-42'),
    deriveOtelTraceId('coworld-minecraft-api', 'eval-43')
  )

  const originalText = [
    HEADER,
    'S play:login +0 {"entityId":1}',
    `S play:update_time +1 ${TIME}`,
    `S play:position +3 ${place(1, -5.5)}`,
    `S play:update_time +1000 ${TIME}`,
    `S play:position +2000 ${place(2, -5.5)}`,
    taskMark('join'),
    'S play:player_chat +4000 {"plainMessage":"hello"}',
    ''
  ].join('\n')
  const retimedText = trimRecording(originalText)
  const joinReplay = taskReplay(retimedText, 'join')

  const manifest = buildEvalManifest({
    appId: 'coworld-minecraft-api',
    evalId: 'eval-42',
    suite: 'tutorial',
    traceId: 'eval-42',
    startedAt: '2026-12-11T00:00:00.000Z',
    endedAt: '2026-12-11T00:05:00.000Z',
    pilotName: 'Pilot',
    cogent: 'cogent_alpha',
    workspaceId: 'ws_42',
    cogentIdentitySub: 'svc_cogent_alpha',
    originalPackets: { path: 'pilot.original.packets.txt', content: originalText },
    retimedPackets: { path: 'pilot.packets.txt', content: retimedText },
    retiming: { applied: true, maxGapMs: 1500, tailMs: 3000 },
    taskReplays: [{ taskId: 'join', path: 'join.replay', content: joinReplay }],
    artifacts: [{ name: 'pilot.packets.txt', path: 'pilot.packets.txt', ...digestContent(retimedText) }]
  })

  assert.equal(manifest.schemaVersion, EVAL_MANIFEST_SCHEMA_VERSION)
  assert.equal(manifest.otelTraceId, expectedOtel)
  assert.equal(manifest.originalPackets.sha256, digestContent(originalText).sha256)
  assert.equal(manifest.originalPackets.bytes, Buffer.byteLength(originalText, 'utf8'))
  assert.equal(manifest.retimedPackets.sha256, digestContent(retimedText).sha256)
  assert.equal(manifest.retimedPackets.bytes, Buffer.byteLength(retimedText, 'utf8'))
  assert.notEqual(manifest.originalPackets.sha256, manifest.retimedPackets.sha256)
  assert.equal(manifest.retiming.applied, true)
  assert.equal(manifest.participants.cogent.identitySub, 'svc_cogent_alpha')
  assert.equal(manifest.taskReplays[0].sha256, digestContent(joinReplay).sha256)

  // Traces publish is strictly a no-op when unconfigured.
  let unconfiguredFetched = false
  assert.deepEqual(resolveTracesConfig({}, { fetcher: async () => { unconfiguredFetched = true; throw new Error('must not fetch') } }), {
    enabled: false,
    mode: 'disabled',
    baseUrl: null,
    tokenProvider: null
  })
  const skippedResult = await publishManifestToTraces({ manifest, baseUrl: null, tokenProvider: null })
  assert.deepEqual(skippedResult, { skipped: true, reason: 'unconfigured' })
  assert.equal(unconfiguredFetched, false)
  await assert.rejects(() => publishManifestToTraces({ manifest, baseUrl: 'https://traces.softmax.com' }), /tokenProvider/)

  // Generate an ephemeral RSA-2048 keypair to verify canonical RS256 private_key_jwt auth, 401 refresh, and fail-closed config.
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const privateJwk = { ...privateKey.export({ format: 'jwk' }), kid: 'eval-jwk-k1', alg: 'RS256' }

  // Partial configs, non-HTTPS remote URLs, and legacy static TRACES_INGEST_TOKEN fail closed.
  const badConfigs = [
    { TRACES_INGEST_TOKEN: 'legacy-static-token' },
    { TRACES_BASE_URL: 'https://traces.softmax.com', TRACES_INGEST_TOKEN: 'legacy-static-token' },
    {
      TRACES_BASE_URL: 'https://traces.softmax.com',
      TRACES_SERVICE_CLIENT_ID: 'svc-eval',
      TRACES_SERVICE_KEY_ID: 'k1',
      TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem,
      TRACES_INGEST_TOKEN: 'legacy-static-token'
    },
    { TRACES_BASE_URL: 'https://traces.softmax.com' },
    { TRACES_SERVICE_CLIENT_ID: 'svc-eval', TRACES_SERVICE_KEY_ID: 'k1', TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem },
    { TRACES_BASE_URL: 'https://traces.softmax.com', TRACES_SERVICE_CLIENT_ID: 'svc-eval' },
    { TRACES_BASE_URL: 'https://traces.softmax.com', TRACES_SERVICE_CLIENT_ID: 'svc-eval', TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem },
    {
      TRACES_BASE_URL: 'https://traces.softmax.com',
      TRACES_SERVICE_CLIENT_ID: 'svc-eval',
      TRACES_SERVICE_KEY_ID: 'k1',
      TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem,
      TRACES_SERVICE_PRIVATE_JWK: JSON.stringify(privateJwk)
    },
    {
      TRACES_BASE_URL: 'http://traces.example.com',
      TRACES_SERVICE_CLIENT_ID: 'svc-eval',
      TRACES_SERVICE_KEY_ID: 'k1',
      TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem
    },
    {
      TRACES_BASE_URL: 'https://traces.softmax.com',
      IDENTITY_ISSUER: 'http://identity.example.com',
      TRACES_SERVICE_CLIENT_ID: 'svc-eval',
      TRACES_SERVICE_KEY_ID: 'k1',
      TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem
    }
  ]
  for (const badEnv of badConfigs) {
    assert.throws(() => resolveTracesConfig(badEnv), `expected fail-closed for ${JSON.stringify(Object.keys(badEnv))}`)
  }

  // Secret collection redacts multiline PEMs (including JSON-escaped artifact forms) and all RSA JWK private components.
  const collected = collectTracesSecrets({
    TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem,
    TRACES_SERVICE_PRIVATE_JWK: JSON.stringify(privateJwk)
  })
  const redact = (text) => collected.reduce((clean, secret) => clean.split(secret).join('[secret]'), String(text))
  const redactedPemJson = redact(JSON.stringify({ text: privatePem }))
  assert.equal(redactedPemJson.includes('BEGIN PRIVATE KEY'), false, 'JSON-escaped PEM must be redacted in artifacts')
  assert.deepEqual(JSON.parse(redactedPemJson), { text: '[secret]' })
  const redactedJwkJson = redact(JSON.stringify({ jwk: privateJwk }, null, 2))
  for (const field of ['d', 'p', 'q', 'dp', 'dq', 'qi']) {
    assert.equal(redactedJwkJson.includes(privateJwk[field]), false, `RSA JWK private component ${field} must be redacted`)
  }

  // RS256 private_key_jwt token exchange + single-401 forced refresh + W3C traceparent + canonical ingest receipt.
  const tokenExchanges = []
  const tracePosts = []
  let issuedCount = 0
  let failFirstTracePost = true
  const mockFetcher = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const redirect = input instanceof Request ? input.redirect : init?.redirect
    assert.equal(redirect, 'manual', 'credentials must never follow HTTP redirects')

    if (url === 'http://127.0.0.1:19443/token') {
      const formText = input instanceof Request ? await input.text() : String(init.body)
      const params = new URLSearchParams(formText)
      assert.equal(params.get('grant_type'), 'client_credentials')
      assert.equal(params.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
      assert.equal(params.get('client_id'), 'svc-minecraft-eval')
      assert.equal(params.get('resource'), 'http://127.0.0.1:19444')
      assert.equal(params.get('scope'), 'traces:ingest')

      const assertion = params.get('client_assertion')
      const [encodedHeader, encodedPayload, encodedSig] = assertion.split('.')
      const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'))
      const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'))
      assert.equal(header.alg, 'RS256')
      assert.equal(header.kid, 'eval-rsa-k1')
      assert.equal(header.typ, 'client-authentication+jwt')
      assert.equal(payload.iss, 'svc-minecraft-eval')
      assert.equal(payload.sub, 'svc-minecraft-eval')
      assert.equal(payload.aud, 'http://127.0.0.1:19443')
      assert.ok(typeof payload.jti === 'string' && payload.jti.length > 0)
      const validSig = verify(
        'RSA-SHA256',
        Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii'),
        publicKey,
        Buffer.from(encodedSig, 'base64url')
      )
      assert.equal(validSig, true, 'RS256 client_assertion signature must verify')

      issuedCount += 1
      const accessToken = `svc-access-token-${issuedCount}`
      tokenExchanges.push({ header, payload, accessToken })
      return new Response(JSON.stringify({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 300
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    assert.equal(url, 'http://127.0.0.1:19444/v1/ingest')
    tracePosts.push({ url, headers: init.headers, body: init.body })
    if (failFirstTracePost) {
      failFirstTracePost = false
      return new Response(JSON.stringify({ error: 'expired' }), { status: 401 })
    }
    return Response.json({ accepted: 1, deduplicated: 0, traceIds: ['eval-42'], objectKeys: [] }, { status: 202 })
  }

  const resolved = resolveTracesConfig({
    TRACES_BASE_URL: 'http://127.0.0.1:19444/',
    IDENTITY_ISSUER: 'http://127.0.0.1:19443',
    TRACES_SERVICE_CLIENT_ID: 'svc-minecraft-eval',
    TRACES_SERVICE_KEY_ID: 'eval-rsa-k1',
    TRACES_SERVICE_PRIVATE_KEY_PEM: privatePem.trim().replace(/\n/g, '\\n')
  }, { fetcher: mockFetcher })
  assert.equal(resolved.enabled, true)
  assert.equal(resolved.mode, 'service_jwt')
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:19444')

  const seenTokens = []
  const published = await publishManifestToTraces({
    manifest,
    serviceClientId: resolved.serviceClientId,
    uploadedFiles: ['results.json', 'eval-manifest.json'],
    baseUrl: resolved.baseUrl,
    tokenProvider: resolved.tokenProvider,
    fetcher: mockFetcher,
    onToken: (tok) => seenTokens.push(tok)
  })
  assert.deepEqual(published, { skipped: false, ok: true, status: 202, accepted: 1, deduplicated: 0 })
  assert.equal(tokenExchanges.length, 2, 'initial exchange + single 401 force-refresh')
  assert.equal(tracePosts.length, 2)
  assert.equal(tracePosts[0].headers.authorization, 'Bearer svc-access-token-1')
  assert.equal(tracePosts[1].headers.authorization, 'Bearer svc-access-token-2')
  assert.equal(tracePosts[1].headers.traceparent, `00-${expectedOtel}-${manifest.spanId}-01`)
  assert.equal(tracePosts[0].body, tracePosts[1].body)
  const { events: [event] } = JSON.parse(tracePosts[1].body)
  assert.equal(event.schemaVersion, 2)
  assert.equal(event.source, 'eval')
  assert.equal(event.actorKind, 'system')
  assert.equal(event.actorId, 'svc-minecraft-eval')
  assert.equal(event.appId, 'coworld-minecraft-api')
  assert.equal(event.traceId, 'eval-42')
  assert.equal(event.otelTraceId, expectedOtel)
  assert.equal(event.tsMs, Date.parse(manifest.endedAt))
  assert.deepEqual(event.body, {
    type: 'world_event',
    eventType: 'minecraft_eval_completed',
    data: { manifest, uploadedFiles: ['results.json', 'eval-manifest.json'] }
  })
  assert.deepEqual(seenTokens, ['svc-access-token-1', 'svc-access-token-2'])

  // Persistent 401 stops after a single forced refresh retry instead of looping.
  let persistentAttempts = 0
  let persistentRefreshes = 0
  const persistent401 = await publishManifestToTraces({
    manifest,
    baseUrl: 'https://traces.softmax.com',
    serviceClientId: 'svc-minecraft-eval',
    tokenProvider: async ({ forceRefresh }) => {
      if (forceRefresh) persistentRefreshes += 1
      return forceRefresh ? 'refreshed-tok' : 'initial-tok'
    },
    fetcher: async () => {
      persistentAttempts += 1
      return new Response('', { status: 401 })
    }
  })
  assert.deepEqual(persistent401, { skipped: false, ok: false, status: 401 })
  assert.equal(persistentAttempts, 2)
  assert.equal(persistentRefreshes, 1)

  // Stalled 401 body abort must not trigger a post-deadline refresh or leave unhandled rejections.
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const providerCalls = []
    const timedOut = await publishManifestToTraces({
      manifest,
      baseUrl: 'https://traces.softmax.com',
      serviceClientId: 'svc-minecraft-eval',
      timeoutMs: 30,
      tokenProvider: async ({ forceRefresh }) => {
        providerCalls.push(forceRefresh)
        return 'tok-before-deadline'
      },
      fetcher: async (_url, { signal }) => ({
        status: 401,
        ok: false,
        arrayBuffer: () => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      })
    })
    await sleep(50)
    assert.deepEqual(timedOut, { skipped: false, ok: false, error: 'TimeoutError' })
    assert.deepEqual(providerCalls, [false], 'aborted 401 must not start a post-deadline refresh')
    assert.deepEqual(unhandled, [], 'aborted publish must leave no unhandled rejections')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})


test('an empty success response cannot attest that Traces persisted the eval', async () => {
  const manifest = buildEvalManifest({ evalId: 'eval-42', startedAt: 1000, endedAt: 2000 })
  const options = {
    manifest,
    baseUrl: 'https://traces.softmax.com',
    serviceClientId: 'svc-minecraft-eval',
    tokenProvider: async () => 'local-token'
  }
  for (const status of [200, 202]) {
    const response = await publishManifestToTraces({
      ...options,
      fetcher: async () => Response.json({}, { status })
    })
    assert.equal(response.ok, false)
  }
})
