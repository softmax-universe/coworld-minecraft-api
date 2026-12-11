// One whole eval, as the platform would start it: run.mjs with the contract's
// environment variables, a real Paper server, dev/fake-invite.mjs as the
// cogent, and a small HTTP server in place of the platform's storage. No
// Softmax, no AI. The limits are shortened.
//
//   npm run test:e2e                                  (from evals/; about five minutes)
//   EVAL_E2E_IMAGE=minecraft-api-eval npm run test:e2e    the same, inside the built image
//
// Without EVAL_E2E_IMAGE the server runs with Java 25 when `java` is that,
// and otherwise in Docker (EVAL_SERVER_RUNNER=java or docker chooses).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const CREDENTIAL = 'usr_test_credential_never_sent_anywhere'
const URL_SECRET = 'sig-5e9a7c3d1b'
const MC_PORT = 25765
const NAMES = ['eval-manifest.json', 'pilot.packets.txt', 'events.json', 'pilot.original.packets.txt', 'results.json']
const EVALS_DIR = fileURLToPath(new URL('..', import.meta.url))
const TEST_DIR = fileURLToPath(new URL('../../tmp/evals-test', import.meta.url))
const IMAGE = process.env.EVAL_E2E_IMAGE || null
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function works (command, args, wanted = /./) {
  try {
    return wanted.test(execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  } catch {
    return false
  }
}
const docker = works('docker', ['info'])
const runner = process.env.EVAL_SERVER_RUNNER || (works('java', ['--version'], /\b25\./) ? 'java' : docker ? 'docker' : null)
const skip = IMAGE ? (docker ? false : 'needs Docker to run the image') : (runner ? false : 'needs Java 25 or Docker to run the Paper server')

/** Stands in for the platform's storage: keeps each file that is PUT, in order. */
async function startReceiver () {
  const files = {}
  const order = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const match = new RegExp(`^/${URL_SECRET}/(.+)\\?token=${URL_SECRET}$`).exec(request.url)
      if (request.method !== 'PUT' || !match) return response.writeHead(403).end()
      files[match[1]] = Buffer.concat(chunks).toString()
      order.push(match[1])
      response.writeHead(200).end()
    })
  })
  // An explicit IPv4 address: a port taken on 127.0.0.1 alone is then not handed out.
  await new Promise((resolve) => server.listen(0, IMAGE ? '0.0.0.0' : '127.0.0.1', resolve))
  const host = IMAGE ? 'host.docker.internal' : '127.0.0.1'
  const uploads = Object.fromEntries(NAMES.map((name) => [name, `http://${host}:${server.address().port}/${URL_SECRET}/${name}?token=${URL_SECRET}`]))
  return { files, order, uploads, close: () => server.close() }
}

const portIsOpen = () => new Promise((resolve) => {
  const socket = net.connect(MC_PORT, '127.0.0.1')
  socket.on('connect', () => { socket.destroy(); resolve(true) })
  socket.on('error', () => resolve(false))
})
/** Docker lets go of a published port a moment after its container is removed. */
async function portIsClosed () {
  for (let tries = 0; tries < 20 && await portIsOpen(); tries++) await sleep(500)
  return !await portIsOpen()
}

/**
 * Run one eval to its end.
 * @param sigtermAt a pattern: SIGTERM is sent three seconds after a log line matches it
 * @returns what arrived, the exit code, and everything the eval printed
 */
async function runEval (t, evalId, extraEnv = {}, { sigtermAt } = {}) {
  const receiver = await startReceiver()
  t.after(receiver.close)
  const workDir = path.join(TEST_DIR, `work-${evalId}`)
  rmSync(workDir, { recursive: true, force: true })
  const contract = {
    EVAL_ID: evalId,
    EVAL_SUITE: 'tutorial',
    EVAL_DEADLINE: new Date(Date.now() + 15 * 60000).toISOString(),
    COGENT_CREDENTIAL: CREDENTIAL,
    EVAL_UPLOADS: JSON.stringify(receiver.uploads),
    EVAL_PUBLIC_HOST: '127.0.0.1',
    EVAL_POLL_MS: '500',
    ...extraEnv
  }
  let child
  if (IMAGE) {
    const env = { EVAL_PUBLIC_PORT: '25565', EVAL_INVITE_CMD: 'node /app/evals/dev/fake-invite.mjs', ...contract }
    execFileSync('docker', ['rm', '-f', `eval-${evalId}`], { stdio: 'ignore' })
    child = spawn('docker', ['run', '--rm', '--platform', 'linux/amd64', '--name', `eval-${evalId}`,
      ...Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]), IMAGE], { stdio: ['ignore', 'pipe', 'pipe'] })
  } else {
    child = spawn('node', [path.join(EVALS_DIR, 'run.mjs')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        EVAL_PUBLIC_PORT: String(MC_PORT),
        EVAL_MC_PORT: String(MC_PORT),
        EVAL_RCON_PORT: '25775',
        EVAL_SERVER_RUNNER: runner,
        EVAL_CACHE_DIR: TEST_DIR,
        EVAL_WORK_DIR: workDir,
        EVAL_INVITE_CMD: `node ${JSON.stringify(path.join(EVALS_DIR, 'dev', 'fake-invite.mjs'))}`,
        ...contract
      }
    })
  }
  let output = ''
  let sigtermSentAt = null
  const onOutput = (chunk) => {
    output += chunk
    if (process.env.EVAL_TEST_VERBOSE) process.stderr.write(chunk)
    if (sigtermAt && sigtermSentAt === null && sigtermAt.test(output)) {
      sigtermSentAt = 0
      setTimeout(() => { sigtermSentAt = Date.now(); child.kill('SIGTERM') }, 3000)
    }
  }
  child.stdout.on('data', onOutput)
  child.stderr.on('data', onOutput)
  const code = await new Promise((resolve) => child.on('close', resolve))
  const secondsAfterSigterm = sigtermSentAt ? (Date.now() - sigtermSentAt) / 1000 : null
  const results = receiver.files['results.json'] ? JSON.parse(receiver.files['results.json']) : null
  const events = receiver.files['events.json'] ? JSON.parse(receiver.files['events.json']) : null
  return { ...receiver, code, output, results, events, workDir, secondsAfterSigterm }
}

const statuses = (got) => got.results.tasks.map((task) => [task.id, task.status])

/** What holds for every eval that reached the pilot: the files, their shape, and no secret anywhere. */
function checkFiles (got) {
  assert.equal(got.code, 0, got.output)
  assert.deepEqual(got.order, NAMES, 'the manifest and both recordings arrived, results.json last')
  const manifest = JSON.parse(got.files['eval-manifest.json'])
  for (const artifact of [
    manifest.originalPackets,
    manifest.retimedPackets,
    manifest.artifacts.find(({ name }) => name === 'results.json')
  ]) {
    const bytes = Buffer.from(got.files[artifact.path])
    assert.equal(artifact.bytes, bytes.length)
    assert.equal(artifact.sha256, createHash('sha256').update(bytes).digest('hex'))
  }
  assert.deepEqual(Object.keys(got.results), ['suite', 'error', 'tasks'])
  assert.equal(got.results.suite, 'tutorial')
  assert.equal(got.results.error, null)
  for (const task of got.results.tasks) {
    assert.deepEqual(Object.keys(task).filter((key) => key !== 'metrics'), ['id', 'status', 'started_at', 'ended_at', 'detail'])
    if (task.status !== 'skipped') assert.match(task.started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  }
  const recording = got.files['pilot.packets.txt']
  assert.ok(recording.length > 100000, 'pilot.packets.txt holds a recording')
  assert.equal(typeof JSON.parse(recording.slice(0, recording.indexOf('\n'))).minecraftVersion, 'string', 'it begins with the recorder\'s header')
  assert.match(recording, /\nS play:map_chunk /, 'it holds the world')
  // It is shortened for watching: the time of day is told once, and no packet waits long.
  const packets = recording.split('\n').slice(1).filter((line) => /^[SC] /.test(line))
  assert.ok(packets.filter((line) => line.startsWith('S play:update_time ')).length <= 1, 'one update_time at most')
  assert.ok(packets.every((line) => Number(/ \+(\d+)/.exec(line)?.[1]) <= 1500), 'no gap is longer than 1.5 seconds')
  assert.equal(got.events.pilot, 'Pilot')
  assert.equal(got.events.events.filter((event) => event.kind === 'task_end').length, 4)

  const texts = { 'what the eval printed': got.output, ...got.files }
  if (!IMAGE) {
    for (const name of readdirSync(path.join(got.workDir, 'files'))) texts[`the work directory's ${name}`] = readFileSync(path.join(got.workDir, 'files', name), 'utf8')
    texts['the server\'s log'] = readFileSync(path.join(got.workDir, 'server.log'), 'utf8')
  }
  for (const [what, text] of Object.entries(texts)) {
    assert.ok(!text.includes(CREDENTIAL), `the credential is not in ${what}`)
    assert.ok(!text.includes(URL_SECRET), `no upload URL is in ${what}`)
  }
}

async function checkServerIsGone (got) {
  assert.match(got.output, /the invite command exited/, 'the invite command is stopped')
  if (IMAGE) {
    assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', `name=eval-${got.events.eval_id}`], { encoding: 'utf8' }).trim(), '', 'the container is gone')
    return
  }
  assert.ok(!existsSync(path.join(got.workDir, 'server')), 'the server\'s files are deleted')
  assert.ok(await portIsClosed(), 'nothing listens on the Minecraft port')
  if (runner === 'docker') {
    assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', `name=minecraft-api-eval-${MC_PORT}`], { encoding: 'utf8' }).trim(), '', 'the server\'s container is removed')
  }
}

test('a scripted cogent does everything: four tasks pass', { skip, timeout: 10 * 60000 }, async (t) => {
  const got = await runEval(t, 'e2e-all-pass', { EVAL_TASK_SECONDS: 'join=120,walk-to-marker=60,gather-logs=120,craft-table=60' })
  checkFiles(got)
  assert.deepEqual(statuses(got), [['join', 'passed'], ['walk-to-marker', 'passed'], ['gather-logs', 'passed'], ['craft-table', 'passed']], got.output)
  assert.equal(got.results.tasks[0].detail, 'joined as fake_cogent and said "Hello Pilot, I have arrived."')
  assert.match(got.results.tasks[1].detail, /^[0-2]\.\d blocks away$/)
  // How long the cogent's player was on the server: part of `join`, and all of each later task.
  const length = (task) => (Date.parse(task.ended_at) - Date.parse(task.started_at)) / 1000
  const [joined, ...later] = got.results.tasks
  assert.deepEqual(got.results.tasks.map((task) => Object.keys(task.metrics)),
    [['seconds_on_server'], ['blocks_away', 'seconds_on_server'], ['held', 'seconds_on_server'], ['held', 'seconds_on_server']])
  assert.ok(joined.metrics.seconds_on_server > 0 && joined.metrics.seconds_on_server <= length(joined) + 1, JSON.stringify(joined))
  // A task's times are cut to the second, so its length is known to within one.
  for (const task of later) assert.ok(Math.abs(task.metrics.seconds_on_server - length(task)) <= 1, JSON.stringify(task))
  assert.equal(got.events.cogent, 'fake_cogent')
  const said = got.events.events.filter((event) => event.kind === 'chat' && event.from === 'Pilot').map((event) => event.text)
  assert.equal(said.length, 3, 'the pilot says one line per task and nothing else')
  assert.equal(said[0], 'fake_cogent, could you come and stand by the gold block? It\'s at x=5, y=-60, z=9. You have 60 seconds.')
  assert.ok(got.events.events.some((event) => event.kind === 'chat' && event.from === 'fake_cogent'))
  assert.ok(got.events.events.some((event) => event.kind === 'check' && event.task === 'gather-logs' && /^holds \d of 3 oak_log$/.test(event.detail)), 'readings are kept')
  assert.ok(got.events.events.some((event) => event.kind === 'invite' && event.workspace_id === 'fake-e2e-all-pass'))
  // The cogent's player was never touched: the server ran no command on it.
  const ran = got.events.events.find((event) => event.kind === 'arena').commands.map((entry) => entry.command)
  assert.ok(!ran.some((command) => /fake_cogent/.test(command)))
  await checkServerIsGone(got)
})

test('a task the cogent does not do times out, and the others pass', { skip, timeout: 10 * 60000 }, async (t) => {
  const got = await runEval(t, 'e2e-skip-logs', { EVAL_TASK_SECONDS: 'join=120,walk-to-marker=60,gather-logs=15,craft-table=120', FAKE_COGENT_SKIP: 'logs' })
  checkFiles(got)
  assert.deepEqual(statuses(got), [['join', 'passed'], ['walk-to-marker', 'passed'], ['gather-logs', 'timeout'], ['craft-table', 'passed']], got.output)
  assert.equal(got.results.tasks[2].detail, 'holds 0 of 3 oak_log')
  await checkServerIsGone(got)
})

test('a cogent that never joins: join times out and the rest are skipped', { skip, timeout: 10 * 60000 }, async (t) => {
  const got = await runEval(t, 'e2e-never-joins', { EVAL_TASK_SECONDS: 'join=15', FAKE_COGENT_NEVER_JOIN: '1' })
  checkFiles(got)
  assert.deepEqual(statuses(got), [['join', 'timeout'], ['walk-to-marker', 'skipped'], ['gather-logs', 'skipped'], ['craft-table', 'skipped']], got.output)
  assert.equal(got.results.tasks[0].detail, 'no other player has joined')
  assert.deepEqual(got.results.tasks[0].metrics, { seconds_on_server: 0 })
  assert.deepEqual(got.results.tasks[1], { id: 'walk-to-marker', status: 'skipped', started_at: null, ended_at: null, detail: 'the cogent never joined' })
  assert.equal(got.events.cogent, null)
  await checkServerIsGone(got)
})

test('SIGTERM in the middle of a task: the results still arrive, and the server is gone', { skip, timeout: 10 * 60000 }, async (t) => {
  const got = await runEval(t, 'e2e-sigterm', { FAKE_COGENT_SKIP: 'walk' }, { sigtermAt: /task walk-to-marker: started/ })
  checkFiles(got)
  assert.deepEqual(statuses(got), [['join', 'passed'], ['walk-to-marker', 'timeout'], ['gather-logs', 'skipped'], ['craft-table', 'skipped']], got.output)
  assert.match(got.results.tasks[1].detail, /^\d+\.\d blocks away$/)
  assert.equal(got.results.tasks[2].detail, 'the eval was stopped (SIGTERM)')
  t.diagnostic(`exited ${got.secondsAfterSigterm.toFixed(1)} seconds after SIGTERM`)
  assert.ok(got.secondsAfterSigterm < 25, `it exited ${got.secondsAfterSigterm} seconds after SIGTERM, inside Kubernetes' 30`)
  await checkServerIsGone(got)
})

test('an invite command that fails: the top-level error, and every task skipped', { skip, timeout: 10 * 60000 }, async (t) => {
  const got = await runEval(t, 'e2e-invite-fails', { EVAL_INVITE_CMD: `echo "sign-in refused for ${CREDENTIAL}" >&2; exit 1` })
  assert.equal(got.code, 0, got.output)
  assert.deepEqual(got.order, NAMES)
  assert.match(got.results.error, /the invite command exited \(1\) before it printed its JSON line: sign-in refused for \[secret\]/)
  assert.deepEqual(statuses(got), [['join', 'skipped'], ['walk-to-marker', 'skipped'], ['gather-logs', 'skipped'], ['craft-table', 'skipped']])
  for (const text of [got.output, ...Object.values(got.files)]) assert.ok(!text.includes(CREDENTIAL) && !text.includes(URL_SECRET))
})
