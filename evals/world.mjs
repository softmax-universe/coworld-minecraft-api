// The world of one eval: a private Paper server (server.mjs), the pilot, and
// a camera. The eval host does only what a person does. The pilot is a
// player who stands in the world, the cogent is invited as a person's
// Minecraft client would invite it (invite.mjs), and the cogent's player is
// whatever program the cogent runs in its own workspace. Nothing here runs
// the cogent's player.
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createEventLog } from './events.mjs'
import { invitationText, startInvite } from './invite.mjs'
import { joinPlayer, startRecording } from './players.mjs'
import { serverConfig, startServer } from './server.mjs'
import { GROUND_Y } from './tasks.mjs'
import { settledWithin, sleep } from './wait.mjs'

const PLAYER_NAME = /^[A-Za-z0-9_]{3,16}$/

/** The eval's settings, read from the environment. Throws at start-up when one is missing. See README.md. */
export function evalConfig (env = process.env) {
  const server = serverConfig(env)
  if (!env.EVAL_MC_PUBLIC_HOST) throw new Error('EVAL_MC_PUBLIC_HOST is required: the address the cogent is told to join')
  const config = {
    server,
    publicAddress: `${env.EVAL_MC_PUBLIC_HOST}:${Number(env.EVAL_MC_PUBLIC_PORT || 443)}`,
    inviteCommand: env.EVAL_INVITE_CMD || 'softmax-invite',
    inviteTimeoutSeconds: Number(env.EVAL_INVITE_TIMEOUT_SECONDS || 600),
    pilotName: env.EVAL_PILOT_NAME || 'Pilot',
    cameraName: env.EVAL_CAMERA_NAME || 'Camera',
    camera: env.EVAL_CAMERA !== 'off',
    filesDir: env.EVAL_FILES_DIR || path.join(server.dir, 'files')
  }
  for (const name of [config.pilotName, config.cameraName]) {
    if (!PLAYER_NAME.test(name)) throw new Error(`"${name}" is not a player name: 3 to 16 letters, digits, or underscores`)
  }
  return config
}

/**
 * Set up the world of one eval.
 * @returns {Promise<{ names, command, say, sleep, events, connect, ready, finish }>}
 */
export async function createEvalWorld ({ evalId, env = process.env, log = () => {}, signal }) {
  const config = evalConfig(env)
  const names = { pilot: config.pilotName, camera: config.cameraName, cogent: null }
  const events = createEventLog({ evalId, names })
  const recordings = [] // { who, contents() }
  const closers = [] // run in order by finish(): last added, first run
  let server = null
  let pilot = null
  let finishing = null

  const note = (text) => {
    log(`eval ${evalId}: ${text}`)
    events.add('note', { text })
  }

  /** Stop everything, write the eval's files, and delete the server. Always resolves. */
  const finish = () => {
    finishing ??= (async () => {
      const files = []
      const keep = (name, write) => {
        try {
          const file = path.join(config.filesDir, name)
          mkdirSync(config.filesDir, { recursive: true })
          write(file)
          files.push({ name, path: file })
        } catch (error) {
          log(`eval ${evalId}: ${name} was not written: ${String(error?.message || error).slice(0, 200)}`)
        }
      }
      for (const recording of recordings) {
        keep(`${evalId}.${recording.who}.packets.txt`, (file) => writeFileSync(file, recording.contents()))
      }
      for (const close of closers.splice(0).reverse()) {
        // One stuck step must not keep the server up.
        const closing = Promise.resolve().then(close)
        closing.catch((error) => log(`eval ${evalId}: a cleanup step failed: ${String(error?.message || error).slice(0, 200)}`))
        await settledWithin(closing, 30000)
      }
      keep(`${evalId}.events.json`, (file) => events.write(file))
      try {
        await server?.stop()
      } catch (error) {
        log(`eval ${evalId}: the server was not removed: ${String(error?.message || error).slice(0, 200)}`)
      }
      return { files }
    })()
    return finishing
  }

  /** Join one of the host's own players and start recording its client. */
  const join = async (username) => {
    const bot = await joinPlayer({
      port: config.server.mcPort,
      username,
      password: randomBytes(12).toString('hex'),
      record: true,
      onLine: username === names.pilot ? onPilotLine : undefined
    })
    closers.push(() => bot.quit('the eval is over'))
    bot.on('kicked', (reason) => note(`${username} was kicked: ${JSON.stringify(reason).slice(0, 200)}`))
    bot.on('error', (error) => note(`${username}: ${error.message}`))
    try {
      recordings.push({ who: username === names.pilot ? 'pilot' : 'cogent', contents: startRecording(bot) })
    } catch (error) {
      note(`no recording of ${username}: ${String(error?.message || error).slice(0, 200)}`)
    }
    return bot
  }

  // Everything the server sends the pilot that is not a player's chat.
  function onPilotLine (text, position) {
    if (position !== 'chat' && text.trim()) events.add('server', { text })
  }

  // The cogent's player is the first player, other than ours, to say
  // something in public chat or to whisper the pilot. A player cannot chat
  // before it has logged in, so speaking shows all three: joined, logged in,
  // and able to talk. Lines that only look like chat (a plugin's notice)
  // come from no player and do not count.
  const heard = (kind) => (from, text) => {
    events.add(kind, { from, text })
    if (names.cogent || from === names.pilot || from === names.camera) return
    if (!pilot.players[from] || !PLAYER_NAME.test(from)) return
    names.cogent = from
    events.add('ready', { cogent: from })
    log(`eval ${evalId}: the cogent's player is ${from}`)
  }

  /**
   * A second view, from beside the cogent's player. The camera is an operator
   * so that it may use SimpleSpectate's /spectate, which puts it in spectator
   * mode at the player, where no one sees it. That command moves it once and
   * does not follow, so the host keeps moving it with RCON.
   */
  const startCamera = async () => {
    if (finishing) return
    const camera = await join(names.camera)
    await server.command(`op ${names.camera}`)
    // Mineflayer would let a spectator fall to the ground. It stays where it is put.
    camera.physicsEnabled = false
    camera.chat(`/spectate ${names.cogent}`)
    let moving = false
    const follow = setInterval(async () => {
      if (moving) return
      moving = true
      try {
        await server.command(`execute at ${names.cogent} run tp ${names.camera} ~-3 ~2.5 ~-3 facing entity ${names.cogent}`)
      } catch {
        // A missed move is never worth an eval.
      }
      moving = false
    }, 250)
    closers.push(() => clearInterval(follow))
  }

  try {
    server = await startServer({ evalId, config: config.server, log: (text) => log(`eval ${evalId}: ${text}`), signal })
    const [flat] = await server.command(
      'forceload add 0 0',
      `execute if block 0 ${GROUND_Y - 1} 0 minecraft:grass_block`,
      'forceload remove 0 0',
      `setworldspawn 0 ${GROUND_Y} 0`,
      'gamerule respawn_radius 0',
      // Always noon and clear, with no animals walking over a plot.
      'gamerule advance_time false',
      'gamerule advance_weather false',
      'gamerule spawn_mobs false',
      'time set noon',
      'weather clear'
    ).then((replies) => replies.slice(1))
    if (!/Test passed/.test(flat)) throw new Error(`the world is not flat at y=${GROUND_Y - 1}: the plots would not fit`)

    pilot = await join(names.pilot)
    pilot.on('chat', heard('chat'))
    pilot.on('whisper', heard('whisper'))
    // The pilot's recording is the view from outside, so the pilot watches
    // the cogent's player, as a person would.
    const watch = setInterval(() => {
      const position = pilot.players[names.cogent]?.entity?.position
      if (position) pilot.lookAt(position.offset(0, 1.5, 0)).catch(() => {})
    }, 500)
    closers.push(() => clearInterval(watch))
  } catch (error) {
    await finish()
    throw error
  }

  return {
    names,
    events,
    sleep,
    config,
    command: server.command,
    finish,

    /** The pilot says one line in public chat. A chat line holds 256 characters. */
    async say (text) {
      if (text.length > 256) throw new Error('a chat line holds 256 characters')
      pilot.chat(text)
    },

    /** Invite the cogent, as a person's client would. The invite command stays connected for the whole eval. */
    async connect (cogent, { signal }) {
      const message = invitationText({ address: config.publicAddress, pilotName: names.pilot })
      events.add('invite', { command: config.inviteCommand, address: config.publicAddress, message })
      const invite = await startInvite({
        command: config.inviteCommand,
        env,
        credential: cogent.credential,
        address: config.publicAddress,
        pilotName: names.pilot,
        evalId,
        message,
        timeoutSeconds: config.inviteTimeoutSeconds,
        signal,
        onStderr: (line) => {
          log(`eval ${evalId}: invite: ${line}`)
          events.add('invite', { stderr: line })
        },
        log: note
      })
      closers.push(invite.stop)
      events.add('invite', { workspaceId: invite.workspaceId ?? null })
      return { workspaceId: invite.workspaceId }
    },

    /** Resolves when the cogent's player has spoken. Nothing is asked of it here. */
    async ready ({ signal }) {
      while (!names.cogent && !signal.aborted) await sleep(500)
      if (!names.cogent) return
      if (config.camera) startCamera().catch((error) => note(`no camera: ${String(error?.message || error).slice(0, 200)}`))
    }
  }
}
