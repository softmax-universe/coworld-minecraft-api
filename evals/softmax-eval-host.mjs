// The eval host: Softmax asks it for an eval of a cogent and gives it the cogent's credential; the host sets a clean
// instance up, connects the cogent as it would a player's, runs the suite, and sends the results and files back.
// A Coworld supplies its suites and five callbacks; this file is all of the protocol.
// See Softmax's spec 0162 (docs/specs/0162-coworld-cogent-evals.md in softmax-universe/softmax). Nothing here is
// Minecraft's, and nothing is needed beyond Node: this is the file to move to the Softmax SDK when a second Coworld needs it.
import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http from 'node:http'

const EVAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/
const LIVE = new Set(['setting_up', 'running'])
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_BODY_BYTES = 64 * 1024

class Refusal extends Error {
  constructor(status, code, message, headers) {
    super(message)
    this.status = status
    this.code = code
    this.headers = headers
  }
}

const iso = (ms) => new Date(ms).toISOString()
const messageOf = (error) => String(error?.message ?? error ?? 'unknown error').slice(0, 500)

function checkSuites(suites) {
  if (!Array.isArray(suites) || !suites.length) throw new TypeError('createEvalHost: suites must be a non-empty array')
  const ids = new Set()
  for (const suite of suites) {
    if (typeof suite?.id !== 'string' || !suite.id || ids.has(suite.id)) throw new TypeError('createEvalHost: each suite needs its own id')
    ids.add(suite.id)
    if (!Array.isArray(suite.tasks) || !suite.tasks.length) throw new TypeError(`createEvalHost: suite ${suite.id} has no tasks`)
    const taskIds = new Set()
    for (const task of suite.tasks) {
      if (typeof task?.id !== 'string' || !task.id || taskIds.has(task.id)) throw new TypeError(`createEvalHost: suite ${suite.id}: each task needs its own id`)
      taskIds.add(task.id)
      if (!(task.timeoutSeconds > 0)) throw new TypeError(`createEvalHost: task ${task.id} needs timeoutSeconds`)
    }
  }
}

function cleanMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object') return undefined
  const kept = Object.entries(metrics).filter(([, value]) => typeof value === 'number' && Number.isFinite(value))
  return kept.length ? Object.fromEntries(kept) : undefined
}

/**
 * @param {object} options see ../types/index.d.mts
 */
export function createEvalHost(options) {
  const {
    key,
    suites,
    setUp,
    connect,
    ready,
    runTask,
    tearDown = async () => {},
    readyTimeoutSeconds = 600,
    abortGraceSeconds = 5,
    basePath = '',
    reportAttempts = 3,
    fetchFn = fetch,
    now = Date.now,
    log = () => {},
  } = options ?? {}
  if (typeof key !== 'string' || key.length < 16) throw new TypeError('createEvalHost: key must be a string of at least 16 characters')
  checkSuites(suites)
  for (const [name, fn] of Object.entries({ setUp, connect, ready, runTask, tearDown })) {
    if (typeof fn !== 'function') throw new TypeError(`createEvalHost: ${name} must be a function`)
  }
  const base = basePath.replace(/\/+$/, '')
  const wanted = Buffer.from(`Bearer ${key}`)
  // The one eval this host knows: the live one, or the last one until the next is asked for.
  let current = null
  let server = null

  const record = (e) => ({
    id: e.id,
    suite: e.suite.id,
    status: e.status,
    deadline: iso(e.deadline),
    workspace_id: e.workspaceId ?? null,
    connected_at: e.connectedAt ? iso(e.connectedAt) : null,
    cogent_ready_at: e.cogentReadyAt ? iso(e.cogentReadyAt) : null,
    error: e.error ? { message: e.error } : null,
    results: e.results.map((r) => ({ ...r })),
    files: e.files.map((f) => f.name),
    reported_at: e.reportedAt ? iso(e.reportedAt) : null,
    report_error: e.reportError ?? null,
  })

  // What tearDown hands back to be sent with the results: `{ files: [{ name, path }] }`.
  const filesOf = (torn) => (Array.isArray(torn?.files) ? torn.files.filter((f) => FILE_NAME.test(f?.name ?? '') && typeof f.path === 'string') : [])

  async function put(e, url, body, contentType) {
    let last = null
    for (let attempt = 0; attempt < reportAttempts; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000 * attempt))
      try {
        const response = await fetchFn(url, { method: 'PUT', headers: { authorization: `Bearer ${e.report.token}`, 'content-type': contentType }, body })
        if (response.ok) return
        last = new Error(`${response.status} from ${new URL(url).pathname}`)
        if (response.status < 500) break
      } catch (error) {
        last = error
      }
    }
    throw last
  }

  // Sends the ended eval to Softmax: each file, then the record. The record arriving is what tells Softmax it is over.
  // A cancelled eval is not sent: Softmax cancelled it.
  async function sendReport(e) {
    if (!e.report || e.status === 'cancelled') return
    const base = e.report.url.replace(/\/+$/, '')
    try {
      const sent = []
      for (const file of e.files) {
        try {
          await put(e, `${base}/files/${encodeURIComponent(file.name)}`, await readFile(file.path), 'application/octet-stream')
          sent.push(file)
        } catch (error) {
          log(`eval ${e.id}: file ${file.name} not sent: ${messageOf(error)}`) // a file is never worth the results
        }
      }
      e.files = sent
      await put(e, base, JSON.stringify(record(e)), 'application/json')
      e.reportedAt = now()
    } catch (error) {
      e.reportError = messageOf(error)
      log(`eval ${e.id}: results not sent: ${e.reportError}`)
    }
  }

  // One abortable step: resolves with the callback's outcome, or with `{ ended }` when `limitMs` passes or the eval's
  // own signal fires. After aborting it waits a short grace for the callback to return, then moves on regardless.
  async function step(e, limitMs, call) {
    const control = new AbortController()
    const onEvalAbort = () => control.abort(e.control.signal.reason)
    if (e.control.signal.aborted) onEvalAbort()
    else e.control.signal.addEventListener('abort', onEvalAbort, { once: true })
    let timer = null
    let arm = () => {}
    const ended = new Promise((resolve) => {
      arm = (ms) => {
        clearTimeout(timer)
        if (ms !== null) timer = setTimeout(() => { control.abort('limit'); resolve({ ended: 'limit' }) }, Math.max(0, ms))
      }
      const onAbort = () => resolve({ ended: control.signal.reason === 'limit' ? 'limit' : 'eval' })
      if (control.signal.aborted) onAbort()
      else control.signal.addEventListener('abort', onAbort, { once: true })
    })
    arm(limitMs)
    const work = Promise.resolve()
      .then(() => call(control.signal, arm))
      .then((value) => ({ value }), (error) => ({ error }))
    const outcome = await Promise.race([work, ended])
    clearTimeout(timer)
    e.control.signal.removeEventListener('abort', onEvalAbort)
    if ('ended' in outcome) await Promise.race([work, new Promise((resolve) => setTimeout(resolve, abortGraceSeconds * 1000))])
    return outcome
  }

  // Ends an eval once. A second caller (a DELETE that arrives while the world is still being torn down, or `close`)
  // waits for that same teardown, so "deleted" always means the world is gone.
  async function finish(e, status, error) {
    if (!LIVE.has(e.status)) return e.teardown
    const at = iso(now())
    for (const result of e.results) {
      if (result.status === 'running') Object.assign(result, { status: 'timeout', ended_at: at })
      else if (result.status === 'pending') result.status = 'skipped'
    }
    e.status = status
    e.error = error ?? null
    clearTimeout(e.deadlineTimer)
    if (!e.control.signal.aborted) e.control.abort(status)
    if (e.world !== undefined && !e.tornDown) {
      e.tornDown = true
      e.teardown = Promise.resolve()
        .then(() => tearDown(e.world))
        .then((torn) => { e.files = filesOf(torn) }, (err) => log(`eval ${e.id}: tearDown failed: ${messageOf(err)}`))
        .then(() => sendReport(e))
      await e.teardown
    } else if (!e.teardown) {
      e.teardown = sendReport(e)
      await e.teardown
    }
  }

  async function setUpEval(e, cogent) {
    // Not a `step`: setUp is awaited to its end even after the eval is cancelled or past its deadline, so that a world
    // which arrives late is still torn down. setUp should stop early when its signal fires.
    let world
    try {
      world = (await setUp({ evalId: e.id, suite: e.suite, deadline: new Date(e.deadline), signal: e.control.signal })) ?? null
    } catch (error) {
      return finish(e, 'failed', `setUp: ${messageOf(error)}`)
    }
    if (e.status !== 'setting_up') {
      e.teardown = Promise.resolve().then(() => tearDown(world)).catch((err) => log(`eval ${e.id}: tearDown failed: ${messageOf(err)}`))
      await e.teardown
      return
    }
    e.world = world
    await runEval(e, cogent)
  }

  async function runTaskOnce(e, task, result) {
    result.status = 'running'
    result.started_at = iso(now())
    let marked = false
    const outcome = await step(e, task.timeoutSeconds * 1000, (signal, arm) =>
      runTask(e.world, task, {
        signal,
        started: () => {
          if (marked || signal.aborted) return
          marked = true
          result.started_at = iso(now())
          arm(task.timeoutSeconds * 1000)
        },
        // What the check sees so far. It shows in the record while the task runs, and stays if the task times out.
        report: (progress) => {
          if (result.status !== 'running') return
          if (typeof progress?.detail === 'string' && progress.detail) result.detail = progress.detail.slice(0, 500)
          const metrics = cleanMetrics(progress?.metrics)
          if (metrics) result.metrics = metrics
        },
      }),
    )
    if (result.status !== 'running') return // the eval ended under it, and finish() has written the result
    result.ended_at = iso(now())
    if ('ended' in outcome) result.status = 'timeout'
    else if ('error' in outcome) Object.assign(result, { status: 'error', detail: messageOf(outcome.error) })
    else {
      const verdict = outcome.value
      if (verdict?.status !== 'passed' && verdict?.status !== 'failed') {
        Object.assign(result, { status: 'error', detail: 'runTask returned neither passed nor failed' })
        return
      }
      result.status = verdict.status
      if (typeof verdict.detail === 'string' && verdict.detail) result.detail = verdict.detail.slice(0, 500)
      const metrics = cleanMetrics(verdict.metrics)
      if (metrics) result.metrics = metrics
    }
  }

  async function runEval(e, cogent) {
    // The Coworld connects to the cogent as it does to a player's: whether its workspace was already up is Softmax's affair.
    const attached = await step(e, null, (signal) => connect(e.world, cogent, { signal }))
    if (e.status !== 'setting_up') return
    if ('error' in attached) return finish(e, 'failed', `connect: ${messageOf(attached.error)}`)
    e.connectedAt = now()
    if (typeof attached.value?.workspaceId === 'string') e.workspaceId = attached.value.workspaceId

    const answered = await step(e, readyTimeoutSeconds * 1000, (signal) => ready(e.world, { signal }))
    if (e.status !== 'setting_up') return
    if ('error' in answered) return finish(e, 'failed', `ready: ${messageOf(answered.error)}`)
    // No answer in time is the cogent's result: the suite never starts and every task is skipped.
    if ('ended' in answered) return finish(e, 'finished')
    e.cogentReadyAt = now()
    e.status = 'running'

    for (const [index, task] of e.suite.tasks.entries()) {
      if (e.status !== 'running') return
      await runTaskOnce(e, task, e.results[index])
    }
    await finish(e, 'finished')
  }

  function setUpRequest(id, body) {
    if (!EVAL_ID.test(id)) throw new Refusal(400, 'invalid_request', 'the eval ID must be 8 to 64 letters, digits, - or _')
    const suiteId = body.suite ?? (suites.length === 1 ? suites[0].id : null)
    const suite = suites.find((s) => s.id === suiteId)
    if (!suite) throw new Refusal(400, 'invalid_request', suiteId ? `no suite named ${suiteId}` : 'name a suite: this Coworld has several')
    const deadline = typeof body.deadline === 'string' ? Date.parse(body.deadline) : NaN
    if (!Number.isFinite(deadline)) throw new Refusal(400, 'invalid_request', 'deadline must be an ISO 8601 time')
    const credential = body.cogent?.credential
    if (typeof credential !== 'string' || !credential) throw new Refusal(400, 'invalid_request', 'cogent.credential is required')
    let report = null
    if (body.report !== undefined) {
      const { url, token } = body.report ?? {}
      if (typeof url !== 'string' || !/^https?:\/\//.test(url) || typeof token !== 'string' || !token) throw new Refusal(400, 'invalid_request', 'report needs an http(s) url and a token')
      report = { url, token }
    }
    const known = current?.id === id ? current : null
    if (known) {
      if (known.suite.id !== suite.id || known.deadline !== deadline) throw new Refusal(409, 'conflict', 'this eval ID was set up with a different suite or deadline')
      return { status: 200, e: known }
    }
    if (deadline <= now()) throw new Refusal(400, 'invalid_request', 'the deadline has already passed')
    if (current && LIVE.has(current.status)) throw new Refusal(409, 'busy', 'this Coworld is running another eval')
    const e = {
      id,
      suite,
      deadline,
      status: 'setting_up',
      error: null,
      world: undefined,
      tornDown: false,
      teardown: undefined,
      report,
      files: [],
      reportedAt: null,
      reportError: null,
      workspaceId: null,
      connectedAt: null,
      cogentReadyAt: null,
      control: new AbortController(),
      results: suite.tasks.map((task) => ({ task_id: task.id, status: 'pending' })),
    }
    e.deadlineTimer = setTimeout(() => {
      const waiting = e.status === 'setting_up'
      finish(e, waiting ? 'failed' : 'finished', waiting ? 'the deadline passed before the suite started' : null)
    }, deadline - now())
    e.deadlineTimer.unref?.()
    current = e
    // The credential goes to `connect` and nowhere else: it is not kept on the eval and never appears in its record.
    setUpEval(e, { credential }).catch((err) => finish(e, 'failed', messageOf(err)))
    return { status: 201, e }
  }

  async function route(method, path, readBody) {
    if (path === '/' || path === '') {
      if (method !== 'GET') throw new Refusal(405, 'method_not_allowed', 'only GET here')
      return {
        status: 200,
        body: { suites: suites.map((s) => ({ id: s.id, title: s.title ?? s.id, tasks: s.tasks.map((t) => ({ id: t.id, title: t.title ?? t.id })) })) },
      }
    }
    const parts = path.split('/').filter(Boolean)
    let id
    try {
      id = decodeURIComponent(parts[0])
    } catch {
      throw new Refusal(400, 'invalid_request', 'the eval ID is not valid')
    }
    if (parts.length === 1) {
      if (method === 'PUT') {
        const { status, e } = setUpRequest(id, await readBody())
        return { status, body: record(e) }
      }
      const e = current?.id === id ? current : null
      if (!e) throw new Refusal(404, 'not_found', 'no such eval')
      if (method === 'GET') return { status: 200, body: record(e) }
      if (method === 'DELETE') {
        await finish(e, 'cancelled')
        return { status: 200, body: record(e) }
      }
      throw new Refusal(405, 'method_not_allowed', 'GET, PUT or DELETE here')
    }
    throw new Refusal(404, 'not_found', 'no such route')
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          reject(new Refusal(413, 'invalid_request', 'the body is too large'))
          req.destroy()
        } else chunks.push(chunk)
      })
      req.on('error', reject)
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        if (!text) return resolve({})
        try {
          const value = JSON.parse(text)
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
          resolve(value)
        } catch {
          reject(new Refusal(400, 'invalid_request', 'the body must be a JSON object'))
        }
      })
    })
  }

  /** A `node:http` request listener. Answers `false` without touching the response when the path is not under `basePath`. */
  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://eval.invalid')
    if (base && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return false
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers })
      res.end(JSON.stringify(body))
    }
    try {
      const given = Buffer.from(String(req.headers.authorization ?? ''))
      if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new Refusal(401, 'unauthorized', 'a valid bearer key is required')
      const answer = await route(req.method ?? 'GET', url.pathname.slice(base.length), () => readJson(req))
      send(answer.status, answer.body)
    } catch (err) {
      if (err instanceof Refusal) send(err.status, { error: { code: err.code, message: err.message } }, err.headers)
      else {
        log(`eval host: ${messageOf(err)}`)
        send(500, { error: { code: 'internal', message: 'the eval host failed' } })
      }
    }
    return true
  }

  /** Serves the routes on a port of its own. Resolves with the `http.Server` once it is listening. */
  function listen(port = 0, hostname = '127.0.0.1') {
    server = http.createServer((req, res) => {
      handle(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'not_found', message: 'no such route' } }))
        }
      })
    })
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, hostname, () => resolve(server))
    })
  }

  /** Cancels every live eval (tearing each down) and stops the server `listen` started. */
  async function close() {
    if (current) await finish(current, 'cancelled')
    if (server) await new Promise((resolve) => server.close(resolve))
    server = null
  }

  return { handle, listen, close, get: (id) => (current?.id === id ? record(current) : null) }
}
