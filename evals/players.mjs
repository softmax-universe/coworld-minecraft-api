// The eval's own player, the pilot: a Mineflayer bot that joins the eval's server
// and logs in as docs/login.md describes. Its client is recorded
// for playback in minecraft-web-client (https://mcraft.fun).
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const mineflayer = require('mineflayer')
const { Vec3 } = require('vec3')
const { viewerConnector } = require('mcraft-fun-mineflayer')

// The recorder passes on a fixed list of the server's packets, and the list
// is older than some of them. Without these, another player stays where it
// was when it is teleported, and its arm and held item never show.
const EXTRA_RECORDED_PACKETS = ['sync_entity_position', 'entity_head_rotation', 'animation', 'entity_equipment', 'collect']

/**
 * The recorder as a Mineflayer plugin. The recorder starts a once-a-second
 * timer and has no way to stop it, so the timer would outlive the bot and
 * keep its recording in memory. This catches the timer as the recorder
 * starts, and stops it when the bot leaves.
 *
 * The recorder also makes SIGTERM and SIGINT end the process at once (its
 * exit-hook package calls process.exit). An eval must upload its results
 * after SIGTERM, so those handlers are taken off again.
 */
function recorderPlugin (bot) {
  const realSetInterval = globalThis.setInterval
  const timers = []
  globalThis.setInterval = (...args) => {
    const timer = realSetInterval(...args)
    timers.push(timer)
    return timer
  }
  const signals = ['SIGTERM', 'SIGINT']
  const before = signals.map((name) => process.listeners(name))
  try {
    viewerConnector({ tcpEnabled: false, websocketEnabled: false })(bot)
  } finally {
    globalThis.setInterval = realSetInterval
    signals.forEach((name, index) => {
      for (const listener of process.listeners(name)) if (!before[index].includes(listener)) process.removeListener(name, listener)
    })
  }
  bot.once('end', () => timers.forEach((timer) => clearInterval(timer)))
}

/**
 * What a player does about one line from the server while it logs in.
 *
 * "Successfully registered!" is not the end: the server then logs the player
 * in by itself, and only "Successful login!" says that it has. On a slow
 * machine that login can come before the registration is stored. The server
 * then says "This user isn't registered!" and goes on asking for /register,
 * though the name is registered now and /login is what it takes. So once
 * registered, every further prompt is answered with /login.
 * @param state { registered, sentRegister }, changed here
 * @returns {{ done?: boolean, say?: string }}
 */
export function loginStep (state, text, password) {
  if (/successful login/i.test(text)) return { done: true }
  if (/successfully registered/i.test(text)) {
    state.registered = true
    return {}
  }
  if (text.includes('/login') || (state.registered && text.includes('/register'))) return { say: `/login ${password}` }
  if (text.includes('/register') && !state.sentRegister) {
    state.sentRegister = true
    return { say: `/register ${password} ${password}` }
  }
  return {}
}

/**
 * Join, register, and resolve with the bot once it is logged in.
 * @param onLine called with (text, position) for every line the server sends
 */
export function joinPlayer ({ host = '127.0.0.1', port, username, password, onLine = () => {}, record = false, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const bot = mineflayer.createBot({ host, port, username, auth: 'offline' })
    // The recorder must be loaded before the client spawns.
    if (record) bot.loadPlugin(recorderPlugin)
    let loggedIn = false
    const timer = setTimeout(() => {
      bot.end()
      reject(new Error(`${username} did not log in within ${timeoutMs / 1000} seconds`))
    }, timeoutMs)
    const login = { registered: false, sentRegister: false }
    bot.on('messagestr', (text, position) => {
      onLine(text, position)
      if (loggedIn) return
      const step = loginStep(login, text, password)
      if (step.say) bot.chat(step.say)
      if (step.done) {
        loggedIn = true
        clearTimeout(timer)
        resolve(bot)
      }
    })
    bot.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    bot.on('end', (reason) => {
      clearTimeout(timer)
      reject(new Error(`${username} was disconnected before it logged in: ${reason}`))
    })
  })
}

/**
 * The name of the block at a place, as this bot's client has the world.
 * Throws for a place the server has not sent it.
 */
export function blockReader (bot) {
  return (x, y, z) => {
    const block = bot.blockAt(new Vec3(x, y, z))
    if (!block) throw new Error(`the pilot's client has no block at ${x} ${y} ${z}`)
    return block.name
  }
}

/**
 * Start copying every packet the server sends this bot. Call it once the
 * bot has spawned.
 * @returns {{ text: () => string, note: (line: string) => void }} `text`
 *   returns the recording so far, as the text of a .packets.txt file. `note`
 *   adds a line of its own to the recording, after the last packet.
 */
export function startRecording (bot) {
  let packets = null
  bot.webViewer._unstable.startRecording((logger) => { packets = logger })
  for (const name of EXTRA_RECORDED_PACKETS) {
    bot._client.on(name, (data) => {
      try {
        packets?.log(true, { name, state: 'play' }, data)
      } catch {
        // A recording is never worth an eval.
      }
    })
  }
  return {
    text: () => packets.contents,
    note: (line) => {
      try {
        packets.logStr(line)
      } catch {
        // A recording is never worth an eval.
      }
    }
  }
}
