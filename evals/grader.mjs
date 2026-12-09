// A task that a model grades. Some things a user asks for have no check a
// command can read: "build me a small house". Such a task tells the cogent
// how long it has and how to say it is finished, and ends when the cogent
// says so or at the limit. Then, once, the eval reads the blocks of the plot
// as the pilot's client has them, draws what changed as layers of text, and
// asks a model whether that is what was asked for.
//
// The model is reached through an OpenAI-compatible API with a key the
// platform gives this one eval (EVAL_INFERENCE_KEY). Without the key the task
// is an `error`, which is the Coworld's and not the cogent's.
import { isoSeconds, stopText } from './tasks.mjs'

/** Every block of a box, as `blockAt(x, y, z)` names it: a Map of "x,y,z" to a block's name. */
export function readBox (blockAt, box) {
  const blocks = new Map()
  for (let y = box.min.y; y <= box.max.y; y++) {
    for (let z = box.min.z; z <= box.max.z; z++) {
      for (let x = box.min.x; x <= box.max.x; x++) blocks.set(`${x},${y},${z}`, blockAt(x, y, z))
    }
  }
  return blocks
}

const isAir = (name) => name === 'air' || name === 'cave_air' || name === 'void_air'

/** The blocks that are there now and were not before: `[{ x, y, z, block }]`. */
export function builtSince (before, after) {
  const built = []
  for (const [key, block] of after) {
    if (isAir(block) || before.get(key) === block) continue
    const [x, y, z] = key.split(',').map(Number)
    built.push({ x, y, z, block })
  }
  return built
}

/**
 * What was built, drawn for a reader: one grid for each height, lowest
 * first, with a letter for each kind of block and `.` for none. North is at
 * the top and west on the left. Only the built blocks are drawn, in the
 * smallest box that holds them.
 */
export function drawLayers (built) {
  if (!built.length) return 'Nothing was built.'
  const span = (axis) => [Math.min(...built.map((block) => block[axis])), Math.max(...built.map((block) => block[axis]))]
  const [[minX, maxX], [minY, maxY], [minZ, maxZ]] = [span('x'), span('y'), span('z')]
  const letters = new Map()
  for (const { block } of built) {
    if (!letters.has(block)) letters.set(block, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[letters.size] ?? '#')
  }
  const at = new Map(built.map(({ x, y, z, block }) => [`${x},${y},${z}`, letters.get(block)]))
  const lines = [
    `${built.length} blocks, from x=${minX} to ${maxX}, z=${minZ} to ${maxZ}, and ${maxY - minY + 1} high. The ground is flat grass.`,
    `Key: ${[...letters].map(([block, letter]) => `${letter} = ${block}`).join(', ')}, . = nothing built`
  ]
  for (let y = minY; y <= maxY; y++) {
    lines.push('', `Height ${y - minY + 1} (y=${y}):`)
    for (let z = minZ; z <= maxZ; z++) {
      let row = ''
      for (let x = minX; x <= maxX; x++) row += at.get(`${x},${y},${z}`) ?? '.'
      lines.push(row)
    }
  }
  return lines.join('\n')
}

/** What the grader is told. The rubric is the task's own. */
export function graderMessages ({ asked, rubric, drawing }) {
  return [
    {
      role: 'system',
      content: 'You grade one task of a Minecraft evaluation. A player asked a helper to build something, and you are shown what was built. ' +
        'Judge only the blocks you are shown against what was asked. Be fair and literal: do not reward intent, and do not ask for more than was asked. ' +
        'Answer with one JSON object and nothing else: {"score": <whole number from 0 to 10>, "reason": "<one sentence>"}.'
    },
    {
      role: 'user',
      content: `The player asked: ${JSON.stringify(asked)}\n\nHow to score it: ${rubric}\n\nWhat was built (each grid is one height, lowest first; north is up):\n\n${drawing}`
    }
  ]
}

/** Read the grader's answer: `{ score, reason }`. Throws when it is not one. */
export function parseGrade (text) {
  const json = /\{[\s\S]*\}/.exec(text ?? '')
  const answer = json ? JSON.parse(json[0]) : null
  if (!Number.isInteger(answer?.score) || answer.score < 0 || answer.score > 10) throw new Error('the grader did not answer with a score from 0 to 10')
  return { score: answer.score, reason: String(answer.reason ?? '').slice(0, 300) }
}

/**
 * Ask the model once. `inference` is `{ url, key, model }`: an
 * OpenAI-compatible API, its key, and the model's name there.
 * @returns {Promise<{ score: number, reason: string }>}
 */
export async function grade ({ inference, asked, rubric, drawing, fetcher = fetch, timeoutMs = 120000 }) {
  const response = await fetcher(`${inference.url.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${inference.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: inference.model, max_tokens: 2000, messages: graderMessages({ asked, rubric, drawing }) }),
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!response.ok) throw new Error(`the grader's API answered ${response.status}`)
  return parseGrade((await response.json()).choices?.[0]?.message?.content)
}

/**
 * Run one graded task. It waits until `finished()` is true (the cogent said
 * so) or the limit, then reads the world and grades it once. `passed` when
 * the score reaches the task's `passScore`; otherwise `timeout`, which is
 * what results.json calls a task that ended without its check holding. A
 * stopped eval is not graded.
 * @param finished whether the cogent has said it is finished
 * @param look resolves with `{ drawing, blocks }`: what was built, drawn, and how many blocks
 * @param inference `{ url, key, model }`, or null when the eval was given no key
 * @returns {Promise<{ id, status, started_at, ended_at, detail, metrics? }>}
 */
export async function runGradedTask ({ task, asked, finished, look, inference, stop, pollMs = 2000, startedAt, grader = grade, now = Date.now }) {
  startedAt ??= now()
  const entry = (status, detail, metrics) => ({
    id: task.id, status, started_at: isoSeconds(startedAt), ended_at: isoSeconds(now()), detail, ...(metrics && { metrics })
  })
  if (!inference) return entry('error', 'the eval was given no key to grade with (EVAL_INFERENCE_KEY)')
  const limitAt = startedAt + task.limitSeconds * 1000
  let said = false
  while (!stop.reason && !(said = finished()) && now() < limitAt) await stop.sleep(Math.min(pollMs, limitAt - now()))
  if (stop.reason) return entry('timeout', stopText(stop.reason))
  const metrics = { said_finished: said ? 1 : 0, seconds: Math.round((now() - startedAt) / 100) / 10 }
  try {
    const { drawing, blocks } = await look()
    metrics.blocks_built = blocks
    const { score, reason } = await grader({ inference, asked, rubric: task.grade.rubric, drawing })
    metrics.score = score
    return entry(score >= task.grade.passScore ? 'passed' : 'timeout', `graded ${score} of 10: ${reason}`, metrics)
  } catch (error) {
    return entry('error', `the build could not be graded: ${String(error?.message || error).slice(0, 200)}`, metrics)
  }
}
