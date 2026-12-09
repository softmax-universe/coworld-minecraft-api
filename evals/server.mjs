// The private Paper server of one eval. It runs the same files and config as
// the live server (../server), on a flat world. The files come from a
// template directory: the image holds one made at build time
// (EVAL_SERVER_TEMPLATE), and outside the image fetch.sh downloads one once
// into a cache. Each eval gets a fresh copy of the template with a new world
// and a new RCON password. Stopping the server deletes the copy.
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
const CONTAINER_DIR = '/opt/minecraft-api'
// Where the CraftMax adapter listens (server/config/plugins/CraftmaxAdapter/config.yml).
const ADAPTER_PORT = 25680

/**
 * A number from the environment. Throws when it is set to something that is
 * not a number of at least `lowest`: a limit that is not a number is no limit.
 */
export function envNumber (env, name, fallback, lowest = 1) {
  const value = env[name] ? Number(env[name]) : fallback
  if (!Number.isFinite(value) || value < lowest) throw new Error(`${name} must be a number of at least ${lowest}`)
  return value
}

/** The server settings, read from the environment. README.md describes each. */
export function serverConfig (env = process.env) {
  const runner = env.EVAL_SERVER_RUNNER || 'java'
  if (runner !== 'java' && runner !== 'docker') throw new Error('EVAL_SERVER_RUNNER must be java or docker')
  return {
    runner,
    template: env.EVAL_SERVER_TEMPLATE || null,
    cacheDir: env.EVAL_CACHE_DIR || path.join(os.homedir(), '.cache', 'coworld-minecraft-api', 'evals'),
    mcPort: envNumber(env, 'EVAL_MC_PORT', 25565),
    rconPort: envNumber(env, 'EVAL_RCON_PORT', 25575),
    heap: env.EVAL_MC_HEAP || '2G',
    dockerImage: env.EVAL_DOCKER_IMAGE || 'amazoncorretto:25',
    startTimeoutSeconds: envNumber(env, 'EVAL_SERVER_START_TIMEOUT_SECONDS', 300)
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

/** Run a command inside a Java container, with host directories mounted. */
function runInDocker (config, mounts, workdir, command) {
  const args = ['run', '--rm']
  for (const [hostPath, containerPath] of mounts) args.push('-v', `${hostPath}:${containerPath}`)
  args.push('-w', workdir, config.dockerImage, ...command)
  return run('docker', args)
}

/**
 * The directory of server files to copy. Without EVAL_SERVER_TEMPLATE the
 * pinned files are downloaded once into the cache. The cached template's
 * name holds a hash of the files that pin them, so a version change makes
 * a new one.
 */
async function prepareTemplate (config, log) {
  if (config.template) {
    if (!existsSync(path.join(config.template, '.ready'))) {
      throw new Error(`EVAL_SERVER_TEMPLATE (${config.template}) holds no finished server template`)
    }
    return config.template
  }
  let pinned = ''
  for (const name of ['versions.env', 'fetch.sh', 'fetch-libraries.sh', 'authme-libraries.lock', 'fetch-gateway.sh', 'craftmax-gateway/package-lock.json']) {
    pinned += await readFile(path.join(REPO_SERVER_DIR, name), 'utf8')
  }
  const key = createHash('sha256').update(pinned).update(config.runner).digest('hex').slice(0, 12)
  const template = path.join(config.cacheDir, `template-${key}`)
  const readyFile = path.join(template, '.ready')
  if (existsSync(readyFile)) return template

  log(`downloading the server files into ${template}`)
  await rm(template, { recursive: true, force: true })
  await mkdir(template, { recursive: true })
  // The same three steps as the image's build (Dockerfile, stage `template`).
  // The last two fetch now what a server would download when it first
  // starts: the libraries AuthMe loads, and the Minecraft server jar, which
  // Paper downloads and patches.
  const patchOnly = ['java', '-Dpaperclip.patchonly=true', '-jar', 'paper.jar']
  if (config.runner === 'docker') {
    const mounts = [[REPO_SERVER_DIR, '/src/server:ro'], [template, CONTAINER_DIR]]
    await runInDocker(config, mounts, CONTAINER_DIR, ['/src/server/fetch.sh', CONTAINER_DIR])
    await runInDocker(config, mounts, CONTAINER_DIR, ['/src/server/fetch-libraries.sh', CONTAINER_DIR])
    await runInDocker(config, mounts, CONTAINER_DIR, patchOnly)
  } else {
    await run('bash', [path.join(REPO_SERVER_DIR, 'fetch.sh'), template])
    await run('bash', [path.join(REPO_SERVER_DIR, 'fetch-libraries.sh'), template])
    await run(patchOnly[0], patchOnly.slice(1), { cwd: template })
  }
  // The CraftMax gateway, for the helper suite. It is this process's kind of
  // program (Node.js), so it is fetched here whichever way the server runs.
  await run('bash', [path.join(REPO_SERVER_DIR, 'fetch-gateway.sh'), template])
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
 * @param workDir the eval's own directory: the server's files and log go in it
 * @param helper whether the eval runs the CraftMax gateway beside the server
 * @param signal an AbortSignal that gives up the wait for the server
 * @returns {{ command, stop, logFile, dir }} `command(...commands)` sends RCON
 *   commands and resolves with their replies; `stop()` kills the server and
 *   deletes its files; `dir` is the server's own copy of its files.
 */
export async function startServer ({ config, workDir, helper = false, log = () => {}, signal }) {
  const template = await prepareTemplate(config, log)
  const instance = path.join(workDir, 'server')
  const logFile = path.join(workDir, 'server.log')
  const containerName = `minecraft-api-eval-${config.mcPort}`
  const password = randomBytes(24).toString('hex')

  // Remove what a run that crashed here left.
  if (config.runner === 'docker') await run('docker', ['rm', '-f', containerName]).catch(() => {})
  await rm(instance, { recursive: true, force: true })
  await mkdir(workDir, { recursive: true })
  await cp(template, instance, { recursive: true })
  if (!config.template) {
    // A cached template takes its config from the repo at every start, so a
    // config change needs no new download.
    await cp(path.join(REPO_SERVER_DIR, 'config'), instance, { recursive: true })
    await cp(path.join(REPO_SERVER_DIR, 'start.sh'), path.join(instance, 'start.sh'))
    for (const name of ['gateway.mjs', 'cogent.mjs']) {
      await cp(path.join(REPO_SERVER_DIR, 'craftmax-gateway', name), path.join(instance, 'craftmax-gateway', name))
    }
  }
  // The gateway runs in this process's place, not in the server's container,
  // so there the adapter must listen on more than the container's loopback.
  // The port is published on this machine's loopback only.
  const adapterOutside = helper && config.runner === 'docker'
  if (adapterOutside) {
    const adapterFile = path.join(instance, 'plugins', 'CraftmaxAdapter', 'config.yml')
    await writeFile(adapterFile, (await readFile(adapterFile, 'utf8')).replace(/^bind: .*$/m, 'bind: 0.0.0.0'))
  }
  await rm(path.join(instance, '.ready'), { force: true })
  const propertiesFile = path.join(instance, 'server.properties')
  await writeFile(propertiesFile, setProperties(await readFile(propertiesFile, 'utf8'), {
    'server-port': config.mcPort,
    'rcon.port': config.rconPort,
    'rcon.password': password,
    // A flat world: grass at y=-61 everywhere, and players stand at y=-60.
    'level-type': 'minecraft\\:flat',
    'generate-structures': 'false'
  }))

  const output = createWriteStream(logFile)
  let child
  if (config.runner === 'docker') {
    child = spawn('docker', [
      'run', '--rm', '--name', containerName,
      '-p', `${config.mcPort}:${config.mcPort}`,
      // RCON on the loopback address only.
      '-p', `127.0.0.1:${config.rconPort}:${config.rconPort}`,
      ...(adapterOutside ? ['-p', `127.0.0.1:${ADAPTER_PORT}:${ADAPTER_PORT}`] : []),
      '-e', `MC_HEAP=${config.heap}`,
      '-v', `${instance}:${CONTAINER_DIR}`,
      config.dockerImage, `${CONTAINER_DIR}/start.sh`
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
  } else {
    // start.sh ends in `exec java`, so this child is the server itself.
    child = spawn('bash', [path.join(instance, 'start.sh')], {
      cwd: instance,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, JAVA_HOME: process.env.JAVA_HOME ?? '', MC_HEAP: config.heap },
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

  // The world is thrown away, so the server is killed, not asked to save.
  let stopping = null
  const stop = () => {
    stopping ??= (async () => {
      connecting?.then((connection) => connection.close(), () => {})
      if (config.runner === 'docker') await run('docker', ['rm', '-f', containerName]).catch(() => {})
      else if (!exited) child.kill('SIGKILL')
      if (!await settledWithin(exit, 15000)) log('the server was still running 15 seconds after it was killed')
      await rm(instance, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    })()
    return stopping
  }

  try {
    const giveUpAt = Date.now() + config.startTimeoutSeconds * 1000
    for (;;) {
      if (signal?.aborted) throw new Error('the eval was stopped while the server was starting')
      if (exited) throw new Error('the server exited while it was starting')
      if (Date.now() > giveUpAt) throw new Error(`the server did not answer RCON in ${config.startTimeoutSeconds} seconds`)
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
  return { command, stop, logFile, dir: instance }
}
