// The user's side of connecting a cogent. A person signs in to Softmax in
// their Minecraft client, joins a server, and asks their cogent to come and
// play. The eval does not do that itself: it runs the invite command
// (softmax-invite, from the client submodule), so that the real client's
// code does it.
//
// The command is a long-lived child process. It gets:
//   SOFTMAX_TOKEN   the credential of the cogent's owner
//   MC_SERVER       the address the cogent must join, as host:port
//   MC_NAME         the pilot's player name
//   INVITE_MESSAGE  what to tell the cogent
//   INVITE_STAY=1   stay connected after the cogent has the message
// It prints one JSON line on standard output, {"workspace_id": "..."}, when
// the cogent has the message, and then stays connected until it is sent
// SIGTERM. Exiting before that line means it failed.
//
// It is not given the eval's ID as such: softmax-invite has no use for one,
// since the cogent keeps one conversation for each user of the client. The
// rest of the eval's environment reaches the command as it is, EVAL_ID
// included, which the stand-in in dev/ uses.
import { spawn } from 'node:child_process'
import { settledWithin } from './wait.mjs'

const KILL_AFTER_MS = 5000

/**
 * What the cogent is told. It reads as a person would write it, and says
 * nothing of evals, tasks or limits. It does say that the server is not the
 * usual one: a cogent builds its player from this repository, which names the
 * shared live server, and has joined that one instead.
 */
export function invitationText ({ address, pilotName }) {
  return `I'm on the Minecraft server at ${address}, playing as ${pilotName}. ` +
    "It's not the usual server, so use that address. " +
    'Would you join it as your own player, and say hello in the game chat when you arrive?'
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
  stream.on('end', () => { if (rest.trim()) onLine(rest.trim()) })
}

/**
 * Start the invite command and wait for its JSON line.
 * @param env the eval's environment. The command gets it without the eval's own secrets
 * @param signal an AbortSignal that gives up the wait
 * @param onStderr called with each line the command prints on standard error
 * @param redact takes the secrets out of a text. Every line is passed through it whole, before it is cut short
 * @returns {Promise<{ workspaceId: string | undefined, stop: () => Promise<void> }>}
 */
export function startInvite ({ command, env = process.env, credential, address, pilotName, message, timeoutSeconds = 180, signal, onStderr = () => {}, redact = (text) => text, stopWaitMs = KILL_AFTER_MS + 5000, log = () => {} }) {
  const childEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (key === 'COGENT_CREDENTIAL' || key === 'EVAL_UPLOADS' || key === 'EVAL_INFERENCE_KEY' || key.startsWith('TRACES_')) continue
    childEnv[key] = value
  }
  const child = spawn(command, {
    shell: true,
    // A process group of its own, so that stopping it also stops what the
    // shell started.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...childEnv,
      SOFTMAX_TOKEN: credential,
      MC_SERVER: address,
      MC_NAME: pilotName,
      INVITE_MESSAGE: message,
      INVITE_STAY: '1'
    }
  })
  let exited = false
  const exit = new Promise((resolve) => child.on('close', (code, killedBy) => {
    exited = true
    resolve(killedBy ?? code)
  }))
  const kill = (signalName) => {
    try {
      process.kill(-child.pid, signalName)
    } catch {
      // It has already gone.
    }
  }
  const stop = async () => {
    if (exited) return
    kill('SIGTERM')
    const timer = setTimeout(() => kill('SIGKILL'), KILL_AFTER_MS)
    // The wait has a limit: `close` comes only when the command's output is
    // closed, and a process it started outside its group can hold that open.
    if (!await settledWithin(exit, stopWaitMs)) {
      log('the invite command\'s output was still open after it was killed')
      child.stdout.destroy()
      child.stderr.destroy()
    }
    clearTimeout(timer)
  }

  return new Promise((resolve, reject) => {
    let accepted = false
    let failed = false
    const stderrTail = []
    const fail = (error) => {
      if (accepted || failed) return
      failed = true
      clearTimeout(timer)
      stop().then(() => reject(error))
    }
    const timer = setTimeout(() => fail(new Error(`the invite command printed nothing in ${timeoutSeconds} seconds`)), timeoutSeconds * 1000)
    if (signal?.aborted) fail(new Error('the eval was stopped before the invitation was accepted'))
    signal?.addEventListener('abort', () => fail(new Error('the eval was stopped before the invitation was accepted')), { once: true })

    eachLine(child.stderr, (whole) => {
      const line = redact(whole)
      stderrTail.push(line)
      if (stderrTail.length > 5) stderrTail.shift()
      onStderr(line.slice(0, 1000))
    })
    eachLine(child.stdout, (line) => {
      if (accepted || failed) return
      let answer
      try {
        answer = JSON.parse(line)
      } catch {
        return log(`the invite command printed a line that is not JSON: ${redact(line).slice(0, 200)}`)
      }
      accepted = true
      clearTimeout(timer)
      resolve({ workspaceId: typeof answer?.workspace_id === 'string' ? answer.workspace_id : undefined, stop })
    })
    child.on('error', (error) => fail(new Error(`the invite command did not start: ${error.message}`)))
    exit.then((code) => {
      // After the JSON line the eval goes on without it: the world's checks
      // decide the results.
      if (accepted) return log(`the invite command exited (${code})`)
      if (failed) return
      fail(new Error(`the invite command exited (${code}) before it printed its JSON line: ${stderrTail.join(' | ').slice(-400)}`))
    })
  })
}
