#!/usr/bin/env node
// The entry point of the minecraft-api eval image: run ONE eval of a cogent
// and exit. The contract (the environment variables, results.json, what a
// task is) is docs/specs/0162-cogent-evals.md in the Softmax monorepo;
// README.md beside this file says how this image fills it.
//
// In order: start a private server and lay out the arena; the pilot joins;
// the cogent is connected (the invite command asks it to come as a player,
// or, in the helper suite, the pilot gets a helper and the gateway hands it
// to the cogent); the tasks; stop everything; upload the files, results.json
// last.
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { builtSince, drawLayers, readBox, runGradedTask } from './grader.mjs'
import { CLAIM, HELPER, HELPER_COMMANDS, cogentReady, helperSaid, linkPilot, plotBox, startGateway } from './helper.mjs'
import { invitationText, startInvite } from './invite.mjs'
import {
  DEFAULT_EVAL_APP_ID, EVAL_MANIFEST_FILE, ORIGINAL_PACKETS_FILE, RETIMED_PACKETS_FILE,
  buildEvalManifest, collectTracesSecrets, digestContent, publishManifestToTraces, resolveTracesConfig
} from './manifest.mjs'
import { blockReader, joinPlayer, startRecording } from './players.mjs'
import { createPresence, secondsOnServer } from './presence.mjs'
import { DEFAULT_MAX_GAP_MS, DEFAULT_TAIL_MS, taskMark, taskReplay, taskReplayName, trimRecording } from './recording.mjs'
import { envNumber, serverConfig, startServer } from './server.mjs'
import {
  FLAT_CHECK, GROUND_Y, SUITE, SUITES, SUITE_SETUPS, arenaCommands, checkHello, checkJoin, createStop, helperArenaCommands, helperBody, instructionFor,
  isoSeconds, parseTimeLimits, playerBody, runCheck, runTask, skipped, stopText, withTimeLimits
} from './tasks.mjs'
import { jsonText, parseUploads, uploadFiles } from './uploads.mjs'
import { settledWithin, sleep } from './wait.mjs'

const PILOT = 'Pilot'
const env = process.env
const evalId = env.EVAL_ID || 'unnamed'
const startedAt = Date.now()

// The credential and the upload URLs must reach no log and no file. Every
// line printed and every file written goes through this.
const secrets = [env.COGENT_CREDENTIAL, env.EVAL_INFERENCE_KEY, ...collectTracesSecrets(env)]
let uploads = {}
let uploadsProblem = null
try {
  uploads = parseUploads(env.EVAL_UPLOADS ?? '')
  secrets.push(...Object.values(uploads))
} catch (error) {
  uploadsProblem = error.message
  secrets.push(env.EVAL_UPLOADS)
}
const redact = (text) => secrets.filter(Boolean).reduce((clean, secret) => clean.split(secret).join('[secret]'), String(text))
const message = (error) => redact(String(error?.message || error)).slice(0, 500)
const log = (text) => console.error(redact(`${new Date().toISOString()} eval ${evalId}: ${text}`))

const events = []
const event = (kind, fields = {}) => events.push({ at: new Date().toISOString(), kind, ...fields })
const results = { suite: env.EVAL_SUITE || SUITE, error: null, tasks: [] }
const record = (result) => {
  results.tasks.push(result)
  event('task_end', { task: result.id, status: result.status, detail: result.detail })
  log(`task ${result.id}: ${result.status} (${result.detail})`)
}

// An unknown suite is refused in readConfig. Its results still list the default suite's tasks.
const { arena, stock } = SUITE_SETUPS[results.suite] ?? SUITE_SETUPS[SUITE]
// A suite with a chest is one whose cogent drives the pilot's helper.
const helperSuite = stock !== null
let tasks = SUITES[results.suite] ?? SUITES[SUITE]
let stop = createStop()
let server = null
let pilot = null
let invite = null
let gateway = null
let recording = null
let cogent = null
let workspaceId = null

/** Read the environment. Throws with every problem at once. */
function readConfig () {
  const problems = []
  if (uploadsProblem) problems.push(uploadsProblem)
  else if (!uploads['results.json']) problems.push('EVAL_UPLOADS has no URL for results.json')
  const number = (name, fallback, lowest) => {
    try {
      return envNumber(env, name, fallback, lowest)
    } catch (error) {
      problems.push(error.message)
      return fallback
    }
  }
  for (const name of ['EVAL_ID', 'COGENT_CREDENTIAL', 'EVAL_PUBLIC_HOST']) if (!env[name]) problems.push(`${name} is not set`)
  if (!SUITES[results.suite]) problems.push(`this image has no suite "${results.suite}": its suites are ${Object.keys(SUITES).join(', ')}`)
  let deadlineMs = null
  if (env.EVAL_DEADLINE) {
    deadlineMs = Date.parse(env.EVAL_DEADLINE)
    if (Number.isNaN(deadlineMs)) problems.push('EVAL_DEADLINE is not an ISO 8601 time')
  }
  const config = {
    deadlineMs,
    // The platform stops a pod five minutes after the deadline, which is time enough to stop and upload.
    wrapUpMs: number('EVAL_WRAP_UP_SECONDS', 0, 0) * 1000,
    pollMs: number('EVAL_POLL_MS', 2000, 100),
    address: `${env.EVAL_PUBLIC_HOST}:${number('EVAL_PUBLIC_PORT', 443)}`,
    inviteCommand: env.EVAL_INVITE_CMD || 'softmax-invite',
    inviteTimeoutSeconds: number('EVAL_INVITE_TIMEOUT_SECONDS', 180),
    gatewayPort: number('EVAL_GATEWAY_PORT', 25681),
    softmaxApi: env.SOFTMAX_API_URL || null,
    // What a graded task asks a model with. No key: a graded task is an `error`.
    inference: env.EVAL_INFERENCE_KEY
      ? { key: env.EVAL_INFERENCE_KEY, url: env.EVAL_INFERENCE_URL || 'https://openrouter.ai/api/v1', model: env.EVAL_GRADER_MODEL || 'anthropic/claude-opus-5.5' }
      : null,
    workDir: env.EVAL_WORK_DIR || path.join(os.tmpdir(), 'minecraft-api-eval')
  }
  try {
    tasks = withTimeLimits(parseTimeLimits(env.EVAL_TASK_SECONDS), tasks)
    config.server = serverConfig(env)
  } catch (error) {
    problems.push(error.message)
  }
  try {
    config.traces = resolveTracesConfig(env)
  } catch (error) {
    problems.push(error.message)
  }
  if (problems.length) throw new Error(`the environment is wrong: ${problems.join('; ')}`)
  return config
}

/** Everything up to the last task. A throw from here is the top-level error: the suite could not run. */
async function runSuite (config) {
  server = await startServer({ config: config.server, workDir: config.workDir, helper: helperSuite, log, signal: stop.signal })
  const commands = [...arenaCommands(arena), ...(helperSuite ? helperArenaCommands(arena, stock) : []), FLAT_CHECK]
  const replies = await server.command(...commands)
  event('arena', { commands: commands.map((command, index) => ({ command, reply: replies[index] })) })
  const refused = commands.findIndex((command, index) =>
    (/^setblock /.test(command) && !/^Changed the block/.test(replies[index])) ||
    (/^fill /.test(command) && !/^Successfully filled/.test(replies[index])))
  if (refused >= 0) throw new Error(`the arena was not laid out: "${commands[refused]}" answered "${replies[refused].slice(0, 200)}"`)
  if (!/^Test passed/.test(replies.at(-1))) throw new Error('the world is not flat where the arena goes')
  log('the server is up and the arena is laid out')

  const lines = new EventEmitter()
  pilot = await joinPlayer({
    port: config.server.mcPort,
    username: PILOT,
    password: randomBytes(12).toString('hex'),
    record: true,
    // Everything the server sends the pilot that is not a player's chat.
    onLine: (text, position) => {
      if (position === 'chat' || !text.trim()) return
      event('server', { text })
      lines.emit('line', text)
    }
  })
  pilot.on('error', (error) => log(`the pilot's client: ${message(error)}`))
  // Without the pilot nothing can be said or heard, so no check counts.
  let pilotLost = null
  pilot.on('end', (reason) => {
    pilotLost = `the pilot lost its connection to the server (${reason})`
    log(`the pilot left the server: ${reason}`)
  })
  recording = startRecording(pilot)
  // Who else is on the server, and when: the pilot's client is told of every
  // join and leave. Every name is kept, for nobody knows which player is the
  // cogent's until `join` passes.
  const presence = createPresence()
  for (const name of Object.keys(pilot.players)) if (name !== PILOT) presence.joined(name)
  pilot.on('playerJoined', (player) => { if (player.username !== PILOT) presence.joined(player.username) })
  pilot.on('playerLeft', (player) => presence.left(player.username))
  // The recording is shortened for watching, so each task says how long the
  // cogent's player was on the server while it ran. Before the cogent's
  // player is known, any player but the pilot counts. With the pilot lost
  // nothing is heard of joins and leaves, and nothing is said.
  const timed = (result, taskStartedAt) => {
    // A helper is the server's own and never leaves it.
    if (pilotLost || helperSuite) return result
    const seconds = secondsOnServer(presence.stays(cogent ?? undefined), taskStartedAt, Date.now())
    return { ...result, metrics: { ...result.metrics, seconds_on_server: seconds } }
  }
  // Who has spoken, in public chat or in a whisper to the pilot.
  const spoken = new Map()
  const heard = (kind) => (from, text) => {
    event(kind, { from, text })
    if (from !== PILOT && !spoken.has(from)) spoken.set(from, text)
  }
  pilot.on('chat', heard('chat'))
  pilot.on('whisper', heard('whisper'))
  const runOne = (task, check, startedAt) => runTask({
    id: task.id,
    limitSeconds: task.limitSeconds,
    check: async () => {
      if (pilotLost) throw new Error(pilotLost)
      return check()
    },
    stop,
    pollMs: config.pollMs,
    startedAt,
    onReading: (reading) => event('check', { task: task.id, pass: reading.pass, detail: reading.detail })
  })
  // The pilot stands back from the spawn point and faces the arena. It stays there.
  const standBack = async () => {
    const { x, y, z, yaw, pitch } = arena.pilot
    await server.command(`tp ${PILOT} ${x} ${y} ${z} ${yaw} ${pitch}`)
    await sleep(1000)
  }
  const join = tasks[0]
  // The cogent's body, once `join` has passed: what the later checks read.
  let body = null
  // What the helper has told the pilot, in order: the cogent's words.
  const helperLines = []

  if (helperSuite) {
    // The pilot gets a helper as a person does: three commands, typed where
    // the plot should be. Then it stands back.
    await server.command(`tp ${PILOT} ${CLAIM.x} ${GROUND_Y} ${CLAIM.z}`)
    await sleep(1000)
    for (const { say, hears } of HELPER_COMMANDS) {
      const answered = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { lines.off('line', onLine); reject(new Error(`the server did not answer "${say}"`)) }, 15000)
        const onLine = (text) => {
          if (!hears.test(text)) return
          clearTimeout(timer)
          lines.off('line', onLine)
          resolve()
        }
        lines.on('line', onLine)
      })
      pilot.chat(say)
      await answered
    }
    // The server shows a cogent's own words only to a player an operator has
    // marked an adult. Anyone else gets one of a few fixed sentences.
    const [marked] = await server.command(`helper class ${PILOT} adult`)
    event('helper', { name: HELPER, claim: CLAIM, class: marked })
    await standBack()
    log(`the pilot joined as ${PILOT} and has the helper ${HELPER}`)

    if (stop.reason) throw new Error(`${stopText(stop.reason)} before the cogent had the helper`)
    // A throw from here to the first task means the cogent never had the
    // helper: the gateway did not start, Softmax refused the credential, or
    // the cogent's workspace did not come up.
    gateway = await startGateway({
      serverDir: server.dir,
      workDir: config.workDir,
      port: config.gatewayPort,
      api: config.softmaxApi,
      signal: stop.signal,
      onLine: (line) => { log(`gateway: ${line.slice(0, 1000)}`); event('gateway', { line: line.slice(0, 1000) }) }
    })
    const giveUpAt = Date.now() + config.inviteTimeoutSeconds * 1000
    workspaceId = await linkPilot({ url: gateway.url, credential: env.COGENT_CREDENTIAL, player: PILOT, giveUpAt, signal: stop.signal })
    event('link', { workspace_id: workspaceId ?? null })
    await cogentReady({ url: gateway.url, player: PILOT, giveUpAt, signal: stop.signal })
    log(`the cogent of workspace ${workspaceId} has the helper`)

    // What the helper tells the pilot is the cogent's, but for one line the
    // server says for it when nothing drives it.
    const said = helperLines
    lines.on('line', (text) => {
      const words = helperSaid(text)
      if (words !== null && words !== 'resting while disconnected.') said.push(words)
    })
    const hello = instructionFor(join, HELPER, arena)
    event('task_start', { task: join.id, said: hello })
    recording.note(taskMark(join.id))
    log(`task ${join.id}: started`)
    const joinStartedAt = Date.now()
    pilot.chat(hello)
    const joined = await runOne(join, async () => checkHello({ helperName: HELPER, said }), joinStartedAt)
    record(joined)
    if (joined.status !== 'passed') return
    cogent = HELPER
    body = helperBody(HELPER)
  } else {
    await standBack()
    log(`the pilot joined as ${PILOT}`)

    if (stop.reason) throw new Error(`${stopText(stop.reason)} before the cogent was invited`)
    // The invitation is join's instruction. A throw here (the command failed,
    // or the eval was stopped first) means the cogent was never told.
    const invitation = invitationText({ address: config.address, pilotName: PILOT })
    event('invite', { invitation, address: config.address })
    invite = await startInvite({
      command: config.inviteCommand,
      env,
      credential: env.COGENT_CREDENTIAL,
      address: config.address,
      pilotName: PILOT,
      message: invitation,
      timeoutSeconds: config.inviteTimeoutSeconds,
      signal: stop.signal,
      onStderr: (line) => { log(`invite: ${line}`); event('invite', { stderr: line }) },
      redact,
      log
    })
    // join's limit counts from here: the cogent's workspace has the message.
    const joinStartedAt = Date.now()
    event('task_start', { task: join.id, invitation })
    recording.note(taskMark(join.id))
    log(`task ${join.id}: started`)
    workspaceId = invite.workspaceId ?? null
    event('invite', { workspace_id: workspaceId })
    log(`the invitation was accepted${workspaceId ? ` by workspace ${workspaceId}` : ''}`)

    record(timed(await runOne(join, async () => {
      const reading = await checkJoin({ command: server.command, pilotName: PILOT, spoken })
      cogent = reading.cogent ?? null
      return reading
    }, joinStartedAt), joinStartedAt))
    if (!cogent) return
    body = playerBody(cogent)
  }

  for (const task of tasks.slice(1)) {
    if (stop.reason) return
    const said = instructionFor(task, cogent, arena)
    event('task_start', { task: task.id, said })
    recording.note(taskMark(task.id))
    log(`task ${task.id}: started`)
    // A graded task is judged on what changed in the plot while it ran.
    const blockAt = blockReader(pilot)
    const before = task.grade ? readBox(blockAt, plotBox()) : null
    const saidBefore = helperLines.length
    const taskStartedAt = Date.now()
    try {
      pilot.chat(said)
    } catch (error) {
      record(timed({ id: task.id, status: 'error', started_at: isoSeconds(taskStartedAt), ended_at: isoSeconds(Date.now()), detail: `the pilot could not say the task: ${message(error)}` }, taskStartedAt))
      continue
    }
    if (!task.grade) {
      record(timed(await runOne(task, () => runCheck(task, body, server.command, arena), taskStartedAt), taskStartedAt))
      continue
    }
    record(await runGradedTask({
      task,
      asked: said,
      finished: () => helperLines.slice(saidBefore).some((words) => task.finished.test(words)),
      look: async () => {
        if (pilotLost) throw new Error(pilotLost)
        const built = builtSince(before, readBox(blockAt, plotBox()))
        const drawing = drawLayers(built)
        event('built', { task: task.id, blocks: built.length, drawing })
        return { drawing, blocks: built.length }
      },
      inference: config.inference,
      stop,
      pollMs: config.pollMs,
      startedAt: taskStartedAt
    }))
  }
}

/** Stop one thing, and never let it hold up the rest. */
async function close (what, closing) {
  const done = Promise.resolve().then(closing)
  done.catch((error) => log(`${what} did not stop cleanly: ${message(error)}`))
  if (!await settledWithin(done, 20000)) log(`${what} did not stop in 20 seconds`)
}

async function main () {
  let config = null
  try {
    config = readConfig()
    const early = stop.reason
    stop = createStop({ deadlineMs: config.deadlineMs, wrapUpMs: config.wrapUpMs })
    if (early) stop.trigger(early)
    await runSuite(config)
  } catch (error) {
    results.error = message(error)
    log(`the suite could not run: ${results.error}`)
  }
  if (stop.reason) {
    log(stopText(stop.reason))
    event('stop', { reason: stop.reason })
  }

  // Every task has an entry. One that never started says why.
  const joined = results.tasks.find((result) => result.id === tasks[0].id)
  const why = results.error
    ? 'the suite could not run'
    : stop.reason
      ? stopText(stop.reason)
      : joined?.status === 'timeout' ? (helperSuite ? 'the cogent never answered' : 'the cogent never joined') : 'an earlier task ended the eval'
  for (const task of tasks) {
    if (!results.tasks.some((result) => result.id === task.id)) record(skipped(task.id, why))
  }

  // Stop everything. The recording is read once the pilot has left.
  if (pilot) await close('the pilot', () => pilot.quit('the eval is over'))
  if (invite) await close('the invite command', invite.stop)
  if (gateway) await close('the gateway', gateway.stop)
  if (server) await close('the server', server.stop)

  const dir = path.join(config?.workDir ?? path.join(os.tmpdir(), 'minecraft-api-eval'), 'files')
  const files = []
  const artifactDigests = []
  // Redact at most once per artifact so hashed bytes match the exact bytes written to disk.
  const write = (name, contents, { alreadyRedacted = false } = {}) => {
    try {
      mkdirSync(dir, { recursive: true })
      const raw = contents()
      const text = alreadyRedacted ? String(raw) : redact(raw)
      writeFileSync(path.join(dir, name), text)
      files.push({ name, path: path.join(dir, name) })
      artifactDigests.push({ name, path: name, ...digestContent(text) })
      return text
    } catch (error) {
      log(`${name} was not written: ${message(error)}`)
      files.push({ name, path: null })
      return null
    }
  }
  // The recording is shortened for watching (recording.mjs). A recording is
  // never worth an eval: if that fails, it is written as it was recorded.
  // Both original and retimed SHA-256 digests are captured for eval-manifest.json.
  let shortened = null
  let originalPacketMeta = null
  let retimedPacketMeta = null
  let retimingApplied = false
  let originalText = null
  if (recording) {
    try {
      originalText = redact(recording.text())
    } catch (error) {
      log(`the original recording was not read: ${message(error)}`)
    }
    const writtenRetimed = write(RETIMED_PACKETS_FILE, () => {
      if (originalText === null) throw new Error('original recording unavailable')
      shortened = originalText
      try {
        shortened = trimRecording(originalText, { maxGapMs: DEFAULT_MAX_GAP_MS })
        retimingApplied = true
      } catch (error) {
        log(`the recording was not shortened: ${message(error)}`)
      }
      return shortened
    }, { alreadyRedacted: true })
    if (writtenRetimed !== null) {
      retimedPacketMeta = { path: RETIMED_PACKETS_FILE, ...digestContent(writtenRetimed) }
    }
  } else files.push({ name: RETIMED_PACKETS_FILE, path: null })

  const endedAt = Date.now()
  write('events.json', () => jsonText({
    eval_id: evalId,
    suite: results.suite,
    pilot: PILOT,
    cogent,
    started_at: new Date(startedAt).toISOString(),
    ended_at: new Date(endedAt).toISOString(),
    events
  }, 1))
  if (originalText !== null && (Object.hasOwn(uploads, ORIGINAL_PACKETS_FILE) || env.EVAL_WRITE_ORIGINAL_PACKETS === '1')) {
    const writtenOriginal = write(ORIGINAL_PACKETS_FILE, () => originalText, { alreadyRedacted: true })
    if (writtenOriginal !== null) originalPacketMeta = { path: ORIGINAL_PACKETS_FILE, ...digestContent(writtenOriginal) }
  }
  // One replay per task that started, under the name the platform gives it
  // (`<task-id>.replay`): it opens at the task and ends with it. An older
  // platform gives no such name, and uploadFiles then leaves the file out.
  // The last task's goes first: it is the one most watched, and each holds
  // the whole world. They go after events.json, so they never use up its time.
  const taskReplayManifests = []
  for (const task of tasks.toReversed()) {
    let replay = null
    try {
      replay = shortened === null ? null : taskReplay(shortened, task.id, { tailMs: DEFAULT_TAIL_MS })
    } catch (error) {
      log(`the replay of ${task.id} was not made: ${message(error)}`)
    }
    if (replay !== null) {
      const replayName = taskReplayName(task.id)
      const writtenReplay = write(replayName, () => replay, { alreadyRedacted: true })
      if (writtenReplay !== null) {
        taskReplayManifests.push({
          taskId: task.id,
          path: replayName,
          ...digestContent(writtenReplay),
          tailMs: DEFAULT_TAIL_MS
        })
      }
    }
  }

  // Write results.json with single-pass redaction; isolate manifest generation so
  // an optional manifest error can never prevent results.json delivery.
  const redactedResults = redact(jsonText(results, 2))
  const resultsDigest = digestContent(redactedResults)
  let manifest = null
  try {
    const cleanOptional = (value) => (value == null ? null : redact(String(value)))
    manifest = buildEvalManifest({
      appId: redact(String(env.EVAL_APP_ID || DEFAULT_EVAL_APP_ID)),
      evalId: redact(String(evalId)),
      suite: results.suite,
      traceId: redact(String(env.EVAL_TRACE_ID || evalId)),
      spanId: env.EVAL_SPAN_ID || null,
      startedAt,
      endedAt,
      pilotName: PILOT,
      cogent: cleanOptional(cogent),
      workspaceId: cleanOptional(workspaceId),
      cogentIdentitySub: cleanOptional(env.EVAL_COGENT_SUB || null),
      originalPackets: originalPacketMeta,
      retimedPackets: retimedPacketMeta,
      retiming: {
        applied: retimingApplied,
        maxGapMs: DEFAULT_MAX_GAP_MS,
        tailMs: DEFAULT_TAIL_MS
      },
      taskReplays: taskReplayManifests,
      artifacts: [...artifactDigests, { name: 'results.json', path: 'results.json', ...resultsDigest }]
    })
    if (write(EVAL_MANIFEST_FILE, () => jsonText(manifest, 2), { alreadyRedacted: true }) === null) {
      manifest = null
    } else {
      files.unshift(files.pop())
    }
  } catch (error) {
    log(`${EVAL_MANIFEST_FILE} was not made: ${message(error)}`)
  }
  // results.json is always written and uploaded last.
  write('results.json', () => redactedResults, { alreadyRedacted: true })

  // A stopped eval has only the pod's last two minutes, so the other files get less of them.
  const accepted = await uploadFiles({ files, uploads, log, othersBudgetMs: (stop.reason ? 45 : 240) * 1000 })

  if (manifest && config?.traces?.enabled) {
    await publishManifestToTraces({
      manifest,
      serviceClientId: config.traces.serviceClientId,
      uploadedFiles: accepted,
      baseUrl: config.traces.baseUrl,
      tokenProvider: config.traces.tokenProvider,
      onToken: (token) => { if (token && !secrets.includes(token)) secrets.push(token) },
      log
    })
  }

  if (!accepted.includes('results.json')) {
    log('results.json was not accepted: the eval has no results')
    return 1
  }
  log('done')
  return 0
}

process.on('SIGTERM', () => stop.trigger('sigterm'))
process.on('SIGINT', () => stop.trigger('sigterm'))
// A fault in a client library's packet handling is never worth an eval.
process.on('uncaughtException', (error) => log(`uncaught: ${message(error)}`))
process.on('unhandledRejection', (error) => log(`unhandled: ${message(error)}`))

main().then((code) => process.exit(code), (error) => {
  log(`the eval broke: ${message(error)}`)
  process.exit(1)
})
