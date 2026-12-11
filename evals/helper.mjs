// The helper suite's way of connecting a cogent. A person types three
// commands to get a CraftMax helper, and approves the server once in their
// browser; the server's gateway then connects the helper to their cogent
// (https://github.com/softmax-universe/craftmax/blob/main/docs/cogent-guide.md, and "CraftMax gateway" in server/RUNBOOK.md). The eval
// does the same with the server's own parts: the pilot types the commands,
// the eval runs the installed CraftMax package beside its private
// server, and links the pilot's name with the eval's credential over the
// gateway's own linking route. Nothing here stands in for any of them.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { ARENA, GROUND_Y } from './tasks.mjs'
import { settledWithin, sleep } from './wait.mjs'

/** The helper's name. The adapter only takes a name from its own short list. */
export const HELPER = 'Pip'

// Where the pilot stands to claim. A helper changes blocks only inside its
// owner's plot, which is the 16 by 16 blocks from 8 below to 7 above where
// the owner stood. From here that is x -10 to 5 and z 4 to 19: the gold
// block and every trunk.
export const CLAIM = Object.freeze({ x: -2, z: 12 })

/**
 * The plot as a box, for reading what was built in it: the whole plot, from
 * the ground to `height` blocks up.
 */
export function plotBox (claim = CLAIM, height = 16) {
  return { min: { x: claim.x - 8, y: GROUND_Y, z: claim.z - 8 }, max: { x: claim.x + 7, y: GROUND_Y + height - 1, z: claim.z + 7 } }
}

/** Whether a claim made at `claim` holds the gold block, the trunks, the chest and the building site. */
export function claimHolds (claim = CLAIM, arena = ARENA) {
  const { min, max } = plotBox(claim)
  const inside = ({ x, z }) => x >= min.x && x <= max.x && z >= min.z && z <= max.z
  return [arena.gold, ...arena.trees, arena.chest, arena.site].filter(Boolean).every(inside)
}

/**
 * What the pilot types to get a helper that may work, in order, and the line
 * the server answers each with.
 */
export const HELPER_COMMANDS = Object.freeze([
  { say: '/helper claim', hears: /^helper: claimed/ },
  { say: `/helper spawn ${HELPER}`, hears: new RegExp(`^helper: spawned ${HELPER}$`) },
  { say: '/helper away on', hears: /^helper: away on$/ }
])

/** What the helper tells its owner: `[AI] Pip: <text>`. Null for any other line. */
export function helperSaid (line, name = HELPER) {
  const start = `[AI] ${name}: `
  return line.startsWith(start) ? line.slice(start.length) : null
}

/** Call `onLine` with each whole line a stream prints. */
function eachLine (stream, onLine) {
  let rest = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()
    for (const line of lines) if (line.trim()) onLine(line.trim())
  })
}

/**
 * Start the gateway beside the eval's server. Resolves once it holds the
 * adapter's connection and knows of the helper.
 * @param serverDir the eval's copy of the server's files, gateway included
 * @param workDir where the gateway keeps its link, which holds the credential;
 *   `stop()` deletes it
 * @param api the Softmax API to ask about the credential, or unset for softmax.com
 * @returns {Promise<{ url: string, stop: () => Promise<void> }>}
 */
export async function startGateway ({ serverDir, workDir, port, api, onLine = () => {}, signal, timeoutSeconds = 60 }) {
  const dir = path.join(serverDir, 'craftmax-gateway')
  const adapterDir = path.join(serverDir, 'plugins', 'CraftmaxAdapter')
  if (!existsSync(path.join(dir, 'run-connector.sh'))) throw new Error('the server files hold no CraftMax gateway')
  const giveUpAt = Date.now() + timeoutSeconds * 1000
  const waitUntil = async (what, ready) => {
    for (;;) {
      if (signal?.aborted) throw new Error(`the eval was stopped while ${what}`)
      if (await ready()) return
      if (Date.now() > giveUpAt) throw new Error(`${what} took more than ${timeoutSeconds} seconds`)
      await sleep(500)
    }
  }
  // The adapter writes both when it first starts, and the gateway reads them once.
  await waitUntil('the CraftMax adapter was starting', () =>
    ['adapter.token', 'player-key'].every((name) => existsSync(path.join(adapterDir, name))))

  const state = path.join(workDir, 'gateway')
  await rm(state, { recursive: true, force: true })
  await mkdir(state, { recursive: true })
  const child = spawn('bash', ['run-connector.sh'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CRAFTMAX_ADAPTER_DIR: adapterDir,
      CRAFTMAX_LISTEN: `127.0.0.1:${port}`,
      CRAFTMAX_LINKS: path.join(state, 'links.json'),
      CRAFTMAX_TEXT_LEDGER: path.join(state, 'text-ledger'),
      // Released craftmax-gateway reads SOFTMAX_API.
      ...(api ? { SOFTMAX_API: api } : {})
    }
  })
  let exited = null
  const exit = new Promise((resolve) => {
    child.on('error', (error) => { exited = error.message; resolve() })
    child.on('close', (code, killedBy) => { exited ??= `exited (${killedBy ?? code})`; resolve() })
  })
  eachLine(child.stdout, onLine)
  eachLine(child.stderr, onLine)
  const stop = async () => {
    if (exited === null) child.kill('SIGTERM')
    if (!await settledWithin(exit, 5000)) child.kill('SIGKILL')
    await rm(state, { recursive: true, force: true })
  }

  const url = `http://127.0.0.1:${port}`
  try {
    await waitUntil('the CraftMax gateway was starting', async () => {
      if (exited !== null) throw new Error(`the CraftMax gateway ${exited}`)
      const health = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2000) }).then((response) => response.json(), () => null)
      return health?.adapter_connected && health.helpers >= 1
    })
  } catch (error) {
    await stop()
    throw error
  }
  return { url, stop }
}

/**
 * Link the pilot's name to the account the credential is for, as a player's
 * client does once its player has approved the server. The gateway asks
 * Softmax whose the credential is and which workspace is theirs. An account
 * whose workspace is not made yet is asked for again until the limit.
 * @returns {Promise<string>} the workspace's ID
 */
export async function linkPilot ({ url, credential, player, giveUpAt, signal }) {
  for (;;) {
    if (signal?.aborted) throw new Error('the eval was stopped before the helper was linked')
    const response = await fetch(`${url}/v1/link`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ player }),
      signal: AbortSignal.timeout(30000)
    })
    const answer = await response.json().catch(() => ({}))
    if (response.ok) return answer.workspace
    const waiting = ['no_workspace', 'softmax_unavailable'].includes(answer.error)
    if (!waiting || Date.now() > giveUpAt) throw new Error(`the gateway did not link the pilot: ${answer.error ?? response.status}`)
    await sleep(3000)
  }
}

/**
 * Wait until the cogent has the helper: its workspace is up, the cogent is
 * connected, and the helper's sensors and actuators are registered with it.
 * What the pilot says before then reaches nobody.
 */
export async function cogentReady ({ url, player, giveUpAt, signal }) {
  let status = {}
  for (;;) {
    if (signal?.aborted) throw new Error('the eval was stopped before the cogent had the helper')
    // The gateway answers at once when the status is news, and after 25 seconds when it is not.
    status = await fetch(`${url}/v1/link/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ player, known: status.version }),
      signal: AbortSignal.any([AbortSignal.timeout(40000), ...(signal ? [signal] : [])])
    }).then((response) => response.json(), () => status)
    if (status.cogent === 'ready') return
    if (Date.now() > giveUpAt) throw new Error(`the cogent did not take the helper in time: its state is "${status.cogent ?? 'not connected'}"`)
    await sleep(500)
  }
}
