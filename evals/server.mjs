// The private Paper server of one eval. It runs the same files and config as
// the live server (../server): fetch.sh downloads them once into a cached
// template directory, and each eval gets a fresh copy of that template with a
// new world, new ports, and a new RCON password. Stopping the server deletes
// the copy.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectRcon } from './rcon.mjs'
import { settledWithin, sleep } from './wait.mjs'

const REPO_SERVER_DIR = fileURLToPath(new URL('../server', import.meta.url))
const CONTAINER_NAME = 'minecraft-api-eval'
const CONTAINER_DIR = '/opt/minecraft-api'

/** The server settings, read from the environment. See README.md for each. */
export function serverConfig (env = process.env) {
  const runner = env.EVAL_SERVER_RUNNER || 'java'
  if (runner !== 'java' && runner !== 'docker') throw new Error('EVAL_SERVER_RUNNER must be java or docker')
  const mcPort = Number(env.EVAL_MC_PORT || 25565)
  return {
    runner,
    dir: env.EVAL_SERVER_DIR || path.join(os.homedir(), '.cache', 'coworld-minecraft-api', 'evals'),
    mcPort,
    rconPort: Number(env.EVAL_RCON_PORT || 25575),
    heap: env.EVAL_MC_HEAP || '2G',
    dockerImage: env.EVAL_DOCKER_IMAGE || 'amazoncorretto:25',
    startTimeoutSeconds: Number(env.EVAL_SERVER_START_TIMEOUT_SECONDS || 300)
  }
}

/** Run a command to its end. Rejects with the end of its output when it fails. */
function run (command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(output)
      else reject(new Error(`${command} ${args[0] ?? ''} exited with ${code}: ${output.trim().slice(-400)}`))
    })
  })
}

/** Run a command inside a Java container, with one host directory mounted. */
function runInDocker (config, mounts, workdir, command) {
  const args = ['run', '--rm']
  for (const [hostPath, containerPath] of mounts) args.push('-v', `${hostPath}:${containerPath}`)
  args.push('-w', workdir, config.dockerImage, ...command)
  return run('docker', args)
}

/**
 * Download the pinned server files once. The template's name holds a hash of
 * versions.env and fetch.sh, so a version change makes a new template.
 */
async function prepareTemplate (config, log) {
  const pinned = await readFile(path.join(REPO_SERVER_DIR, 'versions.env'), 'utf8') +
    await readFile(path.join(REPO_SERVER_DIR, 'fetch.sh'), 'utf8')
  const key = createHash('sha256').update(pinned).update(config.runner).digest('hex').slice(0, 12)
  const template = path.join(config.dir, `template-${key}`)
  const readyFile = path.join(template, '.ready')
  if (existsSync(readyFile)) return template

  log(`downloading the server files into ${template}`)
  await rm(template, { recursive: true, force: true })
  await mkdir(template, { recursive: true })
  // The second step makes Paper download and patch the Minecraft server jar
  // now, so that an eval's server does not do it at every start.
  const patchOnly = ['java', '-Dpaperclip.patchonly=true', '-jar', 'paper.jar']
  if (config.runner === 'docker') {
    const mounts = [[REPO_SERVER_DIR, '/src/server:ro'], [template, CONTAINER_DIR]]
    await runInDocker(config, mounts, CONTAINER_DIR, ['/src/server/fetch.sh', CONTAINER_DIR])
    await runInDocker(config, mounts, CONTAINER_DIR, patchOnly)
  } else {
    await run('bash', [path.join(REPO_SERVER_DIR, 'fetch.sh'), template])
    await run(patchOnly[0], patchOnly.slice(1), { cwd: template })
  }
  await writeFile(readyFile, `${new Date().toISOString()}\n`)
  return template
}

/** Set `key=value` lines in a server.properties text, adding the missing ones. */
export function setProperties (text, values) {
  const lines = text.replace(/\n+$/, '').split('\n')
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`
    const index = lines.findIndex((existing) => existing.startsWith(`${key}=`))
    if (index >= 0) lines[index] = line
    else lines.push(line)
  }
  return `${lines.join('\n')}\n`
}

/**
 * Start a clean server for one eval. Resolves once RCON answers.
 * @returns {{ command, stop, mcPort, logFile }} `command(...commands)` sends
 *   RCON commands and resolves with their replies; `stop()` stops the server
 *   and deletes its files.
 */
export async function startServer ({ evalId, config, log = () => {}, signal }) {
  await mkdir(config.dir, { recursive: true })
  const template = await prepareTemplate(config, log)
  const instance = path.join(config.dir, 'instance')
  const logFile = path.join(config.dir, 'logs', `${evalId}.server.log`)
  const password = randomBytes(24).toString('hex')

  // One eval at a time, so one instance. Remove what a crashed host left.
  if (config.runner === 'docker') await run('docker', ['rm', '-f', CONTAINER_NAME]).catch(() => {})
  await rm(instance, { recursive: true, force: true })
  await cp(template, instance, { recursive: true })
  // The config comes from the repo at every start, so a config change needs
  // no new template.
  await cp(path.join(REPO_SERVER_DIR, 'config'), instance, { recursive: true })
  await cp(path.join(REPO_SERVER_DIR, 'start.sh'), path.join(instance, 'start.sh'))
  await rm(path.join(instance, '.ready'), { force: true })
  const propertiesFile = path.join(instance, 'server.properties')
  await writeFile(propertiesFile, setProperties(await readFile(propertiesFile, 'utf8'), {
    'server-port': config.mcPort,
    'rcon.port': config.rconPort,
    'rcon.password': password,
    // A flat world: grass at y=-61 everywhere, so every plot is the same.
    'level-type': 'minecraft\\:flat',
    'generate-structures': 'false'
  }))

  await mkdir(path.dirname(logFile), { recursive: true })
  const output = createWriteStream(logFile)
  let child
  if (config.runner === 'docker') {
    child = spawn('docker', [
      'run', '--rm', '--name', CONTAINER_NAME,
      '-p', `${config.mcPort}:${config.mcPort}`,
      // RCON on the loopback address only.
      '-p', `127.0.0.1:${config.rconPort}:${config.rconPort}`,
      '-e', `MC_HEAP=${config.heap}`,
      '-v', `${instance}:${CONTAINER_DIR}`,
      config.dockerImage, `${CONTAINER_DIR}/start.sh`
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
  } else {
    child = spawn('bash', [path.join(instance, 'start.sh')], {
      cwd: instance,
      env: { ...process.env, MC_HEAP: config.heap },
      stdio: ['ignore', 'pipe', 'pipe']
    })
  }
  child.stdout.pipe(output, { end: false })
  child.stderr.pipe(output, { end: false })
  let exited = false
  const exit = new Promise((resolve) => {
    child.on('error', (error) => { log(`the server did not start: ${error.message}`); exited = true; resolve() })
    child.on('close', () => { exited = true; output.end(); resolve() })
  })

  // One RCON connection, opened at the first command and again after a failure.
  let connecting = null
  const command = async (...commands) => {
    connecting ??= connectRcon({ port: config.rconPort, password })
    const mine = connecting
    try {
      const connection = await mine
      const replies = []
      for (const text of commands) replies.push(await connection.send(text))
      return replies
    } catch (error) {
      if (connecting === mine) connecting = null
      mine.then((connection) => connection.close(), () => {})
      throw error
    }
  }

  let stopping = null
  const stop = () => {
    stopping ??= (async () => {
      if (!exited) await command('stop').catch(() => {})
      await settledWithin(exit, 60000)
      if (!exited) {
        log('the server did not stop in 60 seconds: killing it')
        if (config.runner === 'docker') await run('docker', ['rm', '-f', CONTAINER_NAME]).catch(() => {})
        else child.kill('SIGKILL')
        await settledWithin(exit, 10000)
      }
      connecting?.then((connection) => connection.close(), () => {})
      await rm(instance, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    })()
    return stopping
  }

  try {
    const giveUpAt = Date.now() + config.startTimeoutSeconds * 1000
    for (;;) {
      if (signal?.aborted) throw new Error('the eval ended while the server was starting')
      if (exited) throw new Error(`the server exited while starting; see ${logFile}`)
      if (Date.now() > giveUpAt) throw new Error(`the server did not answer RCON in ${config.startTimeoutSeconds} seconds; see ${logFile}`)
      try {
        await command('list')
        break
      } catch {
        await sleep(2000)
      }
    }
  } catch (error) {
    await stop()
    throw error
  }
  return { command, stop, mcPort: config.mcPort, instance, logFile }
}
