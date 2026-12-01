// One eval task. It lays the task's plot out, puts the cogent's player on
// it, gives the one instruction as the pilot, and polls the task's check
// until it holds or the eval host says stop.
//
// The result depends on the world's state alone: not on what the cogent
// says, and not on any exchange about stopping. The eval host
// (softmax-eval-host.mjs) owns the clock: this never times a task out.
//
// The cogent's player is not ours, so moving it is never silent. The task
// teleports the player to the plot and empties its inventory, and the
// instruction says so. See README.md, "Why the player is moved".
import { expand, instructionFor, originOf, runCheck } from './tasks.mjs'

const COMMAND_FAILED = /^(Unknown or incomplete command|Incorrect argument|That position is not loaded|No entity was found|No player was found|Could not|An unexpected error)/

/**
 * @param world what world.mjs gives: { names, command, say, sleep, events }
 * @param task one task of tasks.mjs
 * @param context what the eval host passes to runTask: { signal, started, report }
 * @returns {Promise<{ status: 'passed' | 'failed', detail: string, metrics: object }>}
 */
export async function runEvalTask (world, task, { signal, started, report, pollMs = 2000, absentGraceSeconds = 60, log = () => {} }) {
  const { pilot, cogent } = world.names
  const origin = originOf(task)
  const at = (text) => expand(text, origin)
  // Every command of a setup must work, or the task is not the task.
  const must = async (...commands) => {
    const replies = await world.command(...commands)
    replies.forEach((reply, index) => {
      if (COMMAND_FAILED.test(reply)) throw new Error(`"${commands[index]}" answered "${reply.slice(0, 120)}"`)
    })
    return replies
  }
  const area = at('{X-16} {Z-16} {X+16} {Z+16}')

  try {
    // Keep the plot's chunks loaded while it is built, whoever is near.
    await must(`forceload add ${area}`)
    await must(...task.setup.map(at))

    // The cogent's player may have left for a moment. Give it a while.
    const giveUpAt = Date.now() + absentGraceSeconds * 1000
    for (;;) {
      const [reply] = await world.command(`data get entity ${cogent} Pos`)
      if (!COMMAND_FAILED.test(reply)) break
      if (signal.aborted || Date.now() > giveUpAt) {
        const detail = `${cogent} was not in the world when the task began`
        world.events.add('result', { task: task.id, status: 'failed', detail })
        return { status: 'failed', detail, metrics: {} }
      }
      await world.sleep(pollMs)
    }

    const [px, py, pz] = task.pilot
    await world.command(`tp ${pilot} ${origin.x + px + 0.5} ${origin.y + py} ${origin.z + pz + 0.5}`)
    await world.command(`clear ${cogent}`) // answers with an error when there was nothing to clear
    if (task.give) await must(`give ${cogent} ${task.give[0]} ${task.give[1]}`)
    // Facing east (yaw -90), toward what the task is about.
    await must(`tp ${cogent} ${origin.x + 0.5} ${origin.y} ${origin.z + 0.5} -90 0`)
    const before = await runCheck(task, cogent, world.command)
    if (before.pass) throw new Error(`the check already held after the setup: ${before.detail}`)

    const instruction = instructionFor(task, cogent)
    world.events.add('task', { task: task.id, title: task.title, origin, limitSeconds: task.timeoutSeconds, instruction })
    started()
    await world.say(instruction)

    let lastDetail = null
    for (;;) {
      const check = await runCheck(task, cogent, world.command)
      if (check.detail !== lastDetail) {
        world.events.add('check', { task: task.id, pass: check.pass, detail: check.detail, metrics: check.metrics })
        lastDetail = check.detail
      }
      if (check.pass) {
        world.events.add('result', { task: task.id, status: 'passed', detail: check.detail })
        return { status: 'passed', detail: check.detail, metrics: check.metrics }
      }
      report({ detail: check.detail, metrics: check.metrics })
      if (signal.aborted) {
        // The eval host has already written the result (a timeout).
        world.events.add('result', { task: task.id, status: 'stopped', detail: check.detail })
        return { status: 'failed', detail: check.detail, metrics: check.metrics }
      }
      await world.sleep(pollMs)
    }
  } catch (error) {
    world.events.add('result', { task: task.id, status: 'error', detail: String(error?.message || error).slice(0, 300) })
    throw error
  } finally {
    try {
      await world.command(...task.cleanup.map(at), `forceload remove ${area}`)
    } catch (error) {
      log(`task ${task.id}: cleanup failed: ${String(error?.message || error).slice(0, 160)}`)
    }
  }
}
