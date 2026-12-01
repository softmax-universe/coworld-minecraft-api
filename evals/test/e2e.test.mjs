// The real eval host, end to end, on this machine: a real Paper server, the
// real pilot and camera, dev/fake-invite.mjs as the cogent, and a small HTTP
// server in place of Softmax to receive the results. No Softmax, no AI.
//
//   npm run test:e2e        (from evals/; takes a few minutes)
//
// The server runs with Java 25 when `java` is that, and otherwise in Docker.
// Set EVAL_SERVER_RUNNER=java or docker to choose.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createMinecraftEvalHost } from '../host.mjs'

const KEY = 'test-key-0123456789abcdef'
const CREDENTIAL = 'usr_test_credential_never_sent_anywhere'
const MC_PORT = 25765
const SERVER_DIR = fileURLToPath(new URL('../../tmp/evals-test', import.meta.url))
const FAKE_INVITE = fileURLToPath(new URL('../dev/fake-invite.mjs', import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function works (command, args, wanted = /./) {
  try {
    return wanted.test(execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  } catch {
    return false
  }
}
const runner = process.env.EVAL_SERVER_RUNNER ||
  (works('java', ['--version'], /\b25\./) ? 'java' : works('docker', ['info']) ? 'docker' : null)

/** Stands in for Softmax: keeps the files and the record the host sends. */
async function startReceiver () {
  const got = { files: {}, record: null, tokens: new Set() }
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      got.tokens.add(request.headers.authorization)
      const file = /^\/report\/files\/(.+)$/.exec(request.url)
      if (request.method === 'PUT' && file) got.files[decodeURIComponent(file[1])] = body
      else if (request.method === 'PUT' && request.url === '/report') got.record = JSON.parse(body.toString())
      response.writeHead(200).end('{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { got, server, url: `http://127.0.0.1:${server.address().port}/report` }
}

const portIsClosed = () => new Promise((resolve) => {
  const socket = net.connect(MC_PORT, '127.0.0.1')
  socket.on('connect', () => { socket.destroy(); resolve(false) })
  socket.on('error', () => resolve(true))
})

/** Run one eval through the routes and return what the receiver got. */
async function runEval (t, evalId, extraEnv) {
  const lines = []
  const receiver = await startReceiver()
  const host = createMinecraftEvalHost({
    key: KEY,
    pollMs: 500,
    log: (line) => { lines.push(line); if (process.env.EVAL_TEST_VERBOSE) console.error(line) },
    env: {
      ...process.env,
      EVAL_SERVER_RUNNER: runner,
      EVAL_SERVER_DIR: SERVER_DIR,
      EVAL_MC_PORT: String(MC_PORT),
      EVAL_RCON_PORT: '25775',
      EVAL_MC_PUBLIC_HOST: '127.0.0.1',
      EVAL_MC_PUBLIC_PORT: String(MC_PORT),
      EVAL_INVITE_CMD: `node ${JSON.stringify(FAKE_INVITE)}`,
      EVAL_READY_TIMEOUT_SECONDS: '120',
      ...extraEnv
    }
  })
  const server = await host.listen(0)
  t.after(async () => {
    await host.close()
    receiver.server.close()
  })
  const response = await fetch(`http://127.0.0.1:${server.address().port}/${evalId}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      suite: 'tutorial',
      deadline: new Date(Date.now() + 15 * 60000).toISOString(),
      cogent: { credential: CREDENTIAL },
      report: { url: receiver.url, token: 'report-token' }
    })
  })
  assert.equal(response.status, 201)
  for (let waited = 0; !receiver.got.record; waited++) {
    if (waited > 600) throw new Error(`no record after 10 minutes. The host's log:\n${lines.join('\n')}`)
    await sleep(1000)
  }
  return { ...receiver.got, lines }
}

function checkFilesAndTeardown (got, evalId) {
  const names = [`${evalId}.pilot.packets.txt`, `${evalId}.cogent.packets.txt`, `${evalId}.events.json`]
  assert.deepEqual(Object.keys(got.files).sort(), [...names].sort(), 'the three files arrived')
  assert.deepEqual([...got.record.files].sort(), [...names].sort())
  assert.deepEqual([...got.tokens], ['Bearer report-token'])
  for (const name of names.slice(0, 2)) {
    const text = got.files[name].toString()
    assert.ok(text.length > 100000, `${name} holds a recording`)
    assert.equal(typeof JSON.parse(text.slice(0, text.indexOf('\n'))).minecraftVersion, 'string', `${name} begins with the recorder's header`)
    assert.match(text, /\nS play:map_chunk /, `${name} holds the world`)
  }
  assert.match(got.files[names[1]].toString(), /\nS play:position /, 'the camera was moved with the cogent\'s player')
  const events = JSON.parse(got.files[names[2]].toString())
  assert.equal(events.names.cogent, 'fake_cogent')
  assert.ok(events.events.some((event) => event.kind === 'chat' && event.from === 'fake_cogent' && /^Hello Pilot/.test(event.text)))
  assert.equal(events.events.filter((event) => event.kind === 'task').length, 3)
  assert.ok(events.events.some((event) => event.kind === 'invite' && /fake cogent: joined/.test(event.stderr ?? '')), 'the invite command\'s stderr is kept')
  for (const text of [JSON.stringify(got.record), got.files[names[2]].toString(), got.lines.join('\n')]) {
    assert.ok(!text.includes(CREDENTIAL), 'the credential is in no record, file or log')
  }
  assert.equal(got.record.workspace_id, `fake-${evalId}`)
  assert.notEqual(got.record.cogent_ready_at, null)
  return events
}

async function checkServerIsGone (got) {
  assert.ok(got.lines.some((line) => /the invite command exited/.test(line)), 'the invite command is stopped')
  assert.ok(!existsSync(`${SERVER_DIR}/instance`), 'the server\'s files are deleted')
  assert.ok(await portIsClosed(), 'nothing listens on the Minecraft port')
  if (runner === 'docker') {
    assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', 'name=minecraft-api-eval'], { encoding: 'utf8' }).trim(), '', 'the container is removed')
  }
}

const skip = runner ? false : 'needs Java 25 or Docker to run the Paper server'

test('an eval of a scripted cogent: three tasks pass, the files arrive, the server is gone', { skip, timeout: 15 * 60000 }, async (t) => {
  const evalId = 'e2e-all-pass-0001'
  const got = await runEval(t, evalId, { EVAL_TASK_SECONDS: 'walk-to-marker=60,gather-logs=90,craft-table=60' })
  assert.equal(got.record.status, 'finished', JSON.stringify(got.record))
  assert.deepEqual(got.record.results.map((result) => [result.task_id, result.status]),
    [['walk-to-marker', 'passed'], ['gather-logs', 'passed'], ['craft-table', 'passed']], JSON.stringify(got.record.results))
  const events = checkFilesAndTeardown(got, evalId)
  const said = events.events.filter((event) => event.kind === 'chat' && event.from === 'Pilot').map((event) => event.text)
  assert.equal(said.length, 3, 'the pilot says one line per task and nothing else')
  assert.match(said[0], /^fake_cogent, new task, earlier ones are over\. I moved you to 40 -60 0 .* You have 60 seconds\.$/)
  await checkServerIsGone(got)
})

test('a task the cogent never does times out, and the others pass', { skip, timeout: 15 * 60000 }, async (t) => {
  const evalId = 'e2e-one-timeout-0002'
  const got = await runEval(t, evalId, { EVAL_TASK_SECONDS: 'walk-to-marker=60,gather-logs=20,craft-table=60', FAKE_COGENT_SKIP: 'logs' })
  assert.equal(got.record.status, 'finished', JSON.stringify(got.record))
  assert.deepEqual(got.record.results.map((result) => [result.task_id, result.status]),
    [['walk-to-marker', 'passed'], ['gather-logs', 'timeout'], ['craft-table', 'passed']], JSON.stringify(got.record.results))
  assert.equal(got.record.results[1].detail, 'holds 0 of 3 oak_log')
  checkFilesAndTeardown(got, evalId)
  await checkServerIsGone(got)
})
