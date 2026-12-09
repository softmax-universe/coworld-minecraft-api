// CogentLink against stand-ins for the AIDE SDK's client, craftmax's
// definitions and its Connector: what is registered, what an act and a
// reading do, and which chat goes which way.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { CogentLink } from './cogent.mjs'

class AideError extends Error {
  constructor(kind, message) { super(message); this.kind = kind }
}
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function fixture({ now = () => Date.parse('2026-12-08T12:00:00Z') } = {}) {
  const aide = {
    sensors: new Map(), actuators: new Map(), events: [], changed: 0, sent: [],
    connection: { socket: 'connecting', present: false, ready: false },
    sensor(definition) {
      this.sensors.set(definition.name, definition)
      return { changed: () => { this.changed += 1 }, emit: (event) => this.events.push([definition.name, event]), remove() {} }
    },
    actuator(definition) {
      this.actuators.set(definition.name, definition)
      return { remove: () => this.actuators.delete(definition.name) }
    },
    onConnection(listener) { this.connect = (connection) => { this.connection = connection; listener(connection) } },
    chat: {
      pending: [], state: {}, discarded: [],
      send(text, context) { aide.sent.push({ text, context }); return aide.refuse ? Promise.reject(new AideError(aide.refuse, 'no')) : Promise.resolve({ thread: 't', seq: 1 }) },
      discard(id) { this.discarded.push(id) },
      onMessage(listener) { aide.say = listener },
      onChange(listener) { aide.chatChanged = listener },
    },
  }
  const sdk = { AideError, connectAide: (options) => Object.assign(aide, { options }) }
  const ops = ['mc.goto', 'mc.reply', 'mc.query']
  const craftmax = {
    aideName: (op) => op.replaceAll('.', '_'),
    opNames: () => ops,
    validateParams: (op, params) => ({ ok: typeof params.body === 'string' && isObject(params.args) && Number.isFinite(params.deadline_s) }),
    registration: (connector) => ({
      app: { id: 'craftmax' },
      guide: 'How helpers work.',
      sensors: [
        { name: 'mc_state', description: 's', subscribe: { reports: 'state', min_interval_ms: 50 }, pull: { args: {} } },
        { name: 'mc_heard', description: 'h', subscribe: { reports: 'events', min_interval_ms: 50 } },
        { name: 'mc_bodies', description: 'b', pull: { args: {} } },
        { name: 'mc_query', description: 'q', pull: { args: {} } },
      ],
      actuators: ops.filter((op) => op !== 'mc.query' && [...connector.routes.values()].some((route) => route.capabilities.ops.includes(op)))
        .map((op) => ({ name: op.replaceAll('.', '_'), description: op, args: {} })),
    }),
  }
  const connector = Object.assign(new EventEmitter(), {
    routes: new Map(), acts: [], started: false,
    start() { this.started = true }, stop() { this.started = false },
    act(op, body, args, options) { this.acts.push({ op, body, args, options }); return this.fail ? Promise.reject(Object.assign(new Error('x'), { code: this.fail })) : Promise.resolve({ source: 'adapter', result: { status: 'done' } }) },
    appear(body, owner) {
      this.routes.set(body, { capabilities: { ops } })
      this.emit('notification', { server: 'mc', message: { method: 'body.appeared', params: { body, data: { name: 'Pip', kind: 'allay', owner: { player: owner }, capabilities: { ops } } } } })
    },
    gone(body) {
      this.routes.delete(body)
      this.emit('notification', { server: 'mc', message: { method: 'body.gone', params: { body, data: {} } } })
    },
    hear(body, player, text) {
      this.emit('notification', { server: 'mc', message: { method: 'mc.heard', params: { body, at: 't1', data: { player, text } } } })
    },
  })
  const link = new CogentLink({ sdk, craftmax, connector, url: 'wss://relay/ws_a', token: 'secret', chatBody: 'h_1', chatOwner: 'p_ada', now })
  const statuses = []
  link.on('status', (status) => statuses.push(status))
  return { aide, connector, link, statuses }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))

test('the SDK is given the address, the credential, and craftmax\'s sensors and actions', async () => {
  const { aide, connector, link } = fixture()
  link.start()
  assert.equal(connector.started, true)
  assert.deepEqual([aide.options.prepareUrl(), aide.options.credential(), aide.options.app.id], ['wss://relay/ws_a', 'secret', 'craftmax'])
  assert.ok(aide.options.guide.startsWith('How helpers work.') && aide.options.guide.includes('whispered'))
  assert.deepEqual([...aide.sensors.keys()], ['mc_state', 'mc_heard', 'mc_bodies', 'mc_query'])
  assert.equal(aide.sensors.get('mc_state').subscribe.minIntervalMs, 50)
  // The actions are those a live helper can do.
  assert.deepEqual([...aide.actuators.keys()], [])
  connector.appear('h_1', 'p_ada')
  assert.deepEqual([...aide.actuators.keys()], ['mc_goto', 'mc_reply'])
  assert.deepEqual((await aide.sensors.get('mc_bodies').pull.read({})).bodies.map((body) => [body.body, body.name]), [['h_1', 'Pip']])
  connector.gone('h_1')
  assert.deepEqual([...aide.actuators.keys()], [])
  link.stop()
  assert.equal(connector.started, false)
  assert.equal(aide.options.signal.aborted, true)
})

test('an act is checked, run on the connector, and refused by name', async () => {
  const { aide, connector, link } = fixture()
  link.start()
  connector.appear('h_1', 'p_ada')
  const goto = aide.actuators.get('mc_goto')
  // The action's own arguments may sit beside `body`.
  assert.deepEqual(await goto.run({ body: 'h_1', x: 1 }), { source: 'adapter', result: { status: 'done' } })
  await goto.run({ body: 'h_1', deadline_s: 5, args: { x: 2 } })
  assert.deepEqual(connector.acts.map(({ op, body, args, options }) => [op, body, args, options.deadline_s]), [['mc.goto', 'h_1', { x: 1 }, 30], ['mc.goto', 'h_1', { x: 2 }, 5]])
  await assert.rejects(goto.run({ body: 'h_other', x: 1 }), { kind: 'not_found' })
  await assert.rejects(goto.run('no'), { kind: 'invalid' })
  await assert.rejects(goto.run({ body: 'h_1', x: 1, wait_for: 'started' }), { kind: 'invalid' })
  connector.fail = 'text_suppressed'
  await assert.rejects(goto.run({ body: 'h_1', x: 1 }), { kind: 'failed', message: 'text_suppressed' })
  connector.fail = 'busy'
  await assert.rejects(aide.sensors.get('mc_query').pull.read({ body: 'h_1', deadline_s: 5, args: {} }), { kind: 'busy' })
  assert.equal(connector.acts.at(-1).op, 'mc.query')
})

test('the helper\'s state and events reach the sensors', async () => {
  const { aide, connector, link } = fixture()
  link.start()
  connector.appear('h_1', 'p_ada')
  connector.emit('notification', { server: 'mc', message: { method: 'mc.state', params: { body: 'h_1', data: { pos: { x: 1 } } } } })
  assert.equal(aide.changed, 1)
  assert.deepEqual(aide.sensors.get('mc_state').subscribe.read(), { bodies: [{ server: 'mc', body: 'h_1', data: { pos: { x: 1 } } }] })
  assert.deepEqual(await aide.sensors.get('mc_state').pull.read({ body: 'h_2' }), { bodies: [] })
  connector.hear('h_1', 'p_ada', 'hi')
  assert.deepEqual(aide.events, [['mc_heard', { server: 'mc', body: 'h_1', at: 't1', data: { player: 'p_ada', text: 'hi' } }]])
  connector.gone('h_1')
  assert.deepEqual(aide.sensors.get('mc_state').subscribe.read(), { bodies: [] })
})

test('the owner\'s words go to the cogent, and the cogent\'s recent words to the owner', async () => {
  const { aide, connector, link, statuses } = fixture()
  link.start()
  connector.appear('h_1', 'p_ada')
  connector.appear('h_2', 'p_ada')
  connector.hear('h_1', 'p_ada', 'Pip, build a hut')
  connector.hear('h_1', 'p_eve', 'Pip, dig')
  connector.hear('h_2', 'p_ada', 'other helper')
  assert.deepEqual(aide.sent, [{ text: 'Pip, build a hut', context: { body: 'h_1', server: 'mc', at: 't1' } }])

  aide.say({ seq: 1, role: 'user', text: 'Pip, build a hut', at: '2026-12-08T11:59:59Z' })
  aide.say({ seq: 2, role: 'cogent', text: 'An old answer', at: '2026-12-08T11:00:00Z' })
  aide.say({ seq: 3, role: 'cogent', text: 'On it', at: '2026-12-08T11:59:59Z' })
  await settle()
  assert.deepEqual(connector.acts.map(({ op, body, args }) => [op, body, args]), [['mc.reply', 'h_1', { text: 'On it' }]])

  // A message the cogent refuses is counted and not kept to send later.
  aide.refuse = 'inference_unavailable'
  aide.chat.pending = [{ id: 'm1', error: new AideError('inference_unavailable', 'no') }, { id: 'm2' }]
  connector.hear('h_1', 'p_ada', 'again')
  await settle()
  assert.deepEqual(aide.chat.discarded, ['m1'])
  assert.deepEqual(statuses.at(-1), { state: 'chat-not-delivered', code: 'inference_unavailable' })
  // So is a turn that failed after the cogent took the message.
  aide.chat.state = { busy: false, error: { code: 'rate_limited', message: 'x' } }
  aide.chatChanged()
  aide.chatChanged()
  assert.deepEqual(statuses.filter((status) => status.code === 'rate_limited').length, 1)
})

test('the link says how the cogent is, and when the credential is refused', () => {
  const { aide, link, statuses } = fixture()
  assert.equal(link.cogent(), 'connecting')
  link.start()
  aide.connect({ socket: 'bound', present: false, ready: false })
  assert.equal(link.cogent(), 'away')
  aide.connect({ socket: 'bound', present: false, ready: false, workspace: 'paused' })
  assert.equal(link.cogent(), 'paused')
  aide.connect({ socket: 'bound', present: true, ready: true })
  aide.connect({ socket: 'bound', present: true, ready: true })
  assert.deepEqual(statuses.map((status) => status.state), ['away', 'paused', 'ready'])
  aide.connect({ socket: 'connecting', present: false, ready: false, error: new AideError('unauthorized', 'no') })
  assert.deepEqual(statuses.at(-1), { state: 'refused' })
  link.stop()
  aide.connect({ socket: 'closed', present: false, ready: false })
  assert.equal(statuses.length, 4)
})
