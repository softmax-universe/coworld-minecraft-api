#!/usr/bin/env node
// The eval host of the minecraft-api Coworld. Softmax asks it for an eval
// and gives it a cogent's credential. It starts a private copy of the
// server, invites the cogent, gives each task in game chat, checks the
// world, and sends back one result per task with the eval's files.
//
//   SOFTMAX_EVAL_KEY=<32 or more random characters> \
//   EVAL_MC_PUBLIC_HOST=<this machine's public address> node evals/host.mjs
//
// The routes and the eval's record are softmax-eval-host.mjs. This file is
// only what this Coworld does in each step. See README.md.
import { pathToFileURL } from 'node:url'
import { runEvalTask } from './run-task.mjs'
import { createEvalHost } from './softmax-eval-host.mjs'
import { TUTORIAL, parseTimeLimits, withTimeLimits } from './tasks.mjs'
import { createEvalWorld, evalConfig } from './world.mjs'

/**
 * @param options `key` (required), `env`, `createWorld` (tests pass a fake
 *   world), `pollMs`, `log`, and anything createEvalHost takes, which wins
 *   over the defaults here.
 */
export function createMinecraftEvalHost ({ key, env = process.env, createWorld = createEvalWorld, pollMs = 2000, log = () => {}, ...hostOptions }) {
  return createEvalHost({
    key,
    suites: [withTimeLimits(TUTORIAL, parseTimeLimits(env.EVAL_TASK_SECONDS))],
    // A fresh cogent has no player. It must write one before it can join,
    // so it gets a long time to arrive.
    readyTimeoutSeconds: Number(env.EVAL_READY_TIMEOUT_SECONDS) || 2700,
    abortGraceSeconds: 20, // a task that is stopped still has its plot to clean up
    log,
    ...hostOptions,
    setUp: ({ evalId, signal }) => createWorld({ evalId, env, log, signal }),
    connect: (world, cogent, { signal }) => world.connect(cogent, { signal }),
    ready: (world, { signal }) => world.ready({ signal }),
    runTask: (world, task, context) => runEvalTask(world, task, { ...context, pollMs, log }),
    tearDown: (world) => world.finish()
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = process.env
  const log = (line) => console.error(`${new Date().toISOString()} ${line}`)
  try {
    if (!env.SOFTMAX_EVAL_KEY) throw new Error('SOFTMAX_EVAL_KEY is required: the bearer key Softmax sends')
    const config = evalConfig(env)
    const host = createMinecraftEvalHost({ key: env.SOFTMAX_EVAL_KEY, env, log })
    const server = await host.listen(Number(env.EVAL_PORT || 8791), env.EVAL_BIND || '127.0.0.1')
    const { address, port } = server.address()
    log(`eval host listening on http://${address}:${port}; cogents are told to join ${config.publicAddress}`)
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        log(`${signal}: cancelling the eval`)
        host.close().finally(() => process.exit(0))
      })
    }
  } catch (error) {
    console.error(String(error?.message || error))
    process.exit(1)
  }
}
