// Each process has one Paper helper on stdin/stdout and one authorized workspace.
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { connectAide, AideError } from './sdk/index.js'

const [workspace, body, credentialFile] = process.argv.slice(2)
const relay = new URL(process.env.CRAFTMAX_RELAY_ORIGIN || 'wss://softmax-api.softmax.com')
if (relay.protocol !== 'wss:' && !(relay.protocol === 'ws:' && relay.hostname === '127.0.0.1')) {
  throw new Error('The workspace relay requires TLS outside loopback.')
}
const lifetime = new AbortController()
const aide = connectAide({
  prepareUrl: () => `${relay.origin}/v2/workspaces/${workspace}/aide/2/frontend`,
  credential: async () => (await readFile(credentialFile, 'utf8')).trim(),
  app: { id: 'craftmax', name: 'Minecraft helper', kind: 'minecraft', version: '0.1' },
  guide: 'Your body is the owner’s Paper Allay. Subscribe to mc_state for its position. Pull mc_query for inventory. Use mc_goto for a nearby position or mc_stop. Use chat for owner replies.',
  signal: lifetime.signal
})
const write = message => process.stdout.write(JSON.stringify(message) + '\n')
const pending = new Map()
let sequence = 0
let state = { bodies: [] }
let observed = false
const stateSensor = aide.sensor({
  name: 'mc_state', description: 'Current position of your helper in block coordinates.',
  subscribe: { reports: 'state', minIntervalMs: 250, read: () => {
    if (!observed) { console.error('[CraftMax] mc_state subscription read', body); observed = true }
    return state
  } }
})

const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) })
function register (name, description, argsSchema, validate, pull = false) {
  const args = object({ body: { const: body, type: 'string' }, deadline_s: { type: 'integer', minimum: 1, maximum: 60 }, args: argsSchema })
  async function run (p) {
    if (p?.body !== body) throw new AideError('forbidden', 'This workspace controls only its own helper.')
    if (Object.keys(p).length !== 3 || !Number.isInteger(p.deadline_s) || p.deadline_s < 1 || p.deadline_s > 60 ||
        !p.args || typeof p.args !== 'object' || Array.isArray(p.args) || !validate(p.args)) throw new AideError('invalid', 'Invalid helper arguments.')
    if (pending.size >= 8) throw new AideError('busy', 'Helper has outstanding requests.')
    const id = String(++sequence)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new AideError('failed', 'No Paper receipt before deadline.')) }, (p.deadline_s + 1) * 1000)
      pending.set(id, result => { clearTimeout(timer); resolve({ source: 'adapter', id, result }) })
      write({ id, op: name, args: p.args, expires: Date.now() + 1000 * p.deadline_s })
    })
  }
  if (pull) aide.sensor({ name, description, pull: { args, read: run } })
  else aide.actuator({ name, description, args, run })
}
register('mc_query', 'Read the stack held by the helper.', object({ what: { const: 'inventory', type: 'string' } }),
  a => Object.keys(a).length === 1 && a.what === 'inventory', true)
register('mc_stop', 'Stop the current movement.', object({}), a => !Object.keys(a).length)
const point = object({ x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } })
register('mc_goto', 'Move within eight blocks of the owner. Wait for arrival.', point,
  a => Object.keys(a).length === 3 && ['x', 'y', 'z'].every(k => Number.isSafeInteger(a[k])))

let sending = false
let firstChatAt = Infinity
aide.chat.onMessage(m => {
  if (m.role === 'cogent' && Date.parse(m.at) >= firstChatAt) write({ op: 'reply', text: m.text.slice(0, 300) })
})
aide.onConnection(c => {
  if (c.error) write({ op: 'notice', text: 'Workspace connection: ' + c.error.kind })
})
for await (const line of createInterface({ input: process.stdin })) {
  const event = JSON.parse(line)
  if (event.type === 'state') {
    state = { bodies: [{ body, data: event.data }] }
    stateSensor.changed()
  } else if (event.type === 'chat') {
    if (sending) { write({ op: 'notice', text: 'Your previous message is still being delivered.' }); continue }
    sending = true
    firstChatAt = Math.min(firstChatAt, Date.now())
    aide.chat.send(event.text, { body }).catch(() => write({ op: 'notice', text: 'Workspace chat delivery failed.' })).finally(() => { sending = false })
  } else if (event.type === 'result') {
    if (pending.has(event.id)) console.error('[CraftMax] Paper receipt', body, event.id, event.result.status, event.result.code)
    pending.get(event.id)?.(event.result)
    pending.delete(event.id)
  }
}
lifetime.abort()
