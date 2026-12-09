import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Gateway, Links, classIn, httpServer, offlineUuid, ownerId, relayUrl } from './gateway.mjs'

const KEY = Buffer.alloc(32, 7)

test('offline UUIDs are the ones a server in offline mode gives', () => {
  assert.equal(offlineUuid('Notch'), 'b50ad385-829d-3141-a216-7e7d7539ba7f')
  assert.match(ownerId(KEY, 'Notch'), /^p_[0-9a-f]{64}$/)
  assert.notEqual(ownerId(KEY, 'Notch'), ownerId(KEY, 'notch'))
})

test('a player is an adult only when the adapter\'s record says so', () => {
  const classes = `${offlineUuid('Ada')}: adult\n'${offlineUuid('Bob')}': minor\n`
  assert.equal(classIn(classes, 'Ada'), 'adult')
  assert.equal(classIn(classes, 'Bob'), 'minor')
  assert.equal(classIn(classes, 'Eve'), 'minor')
  assert.equal(classIn('', 'Ada'), 'minor')
})

test('the relay address keeps the path the Softmax API is under', () => {
  assert.equal(relayUrl('https://softmax.com/api/observatory', 'ws_1'), 'wss://softmax.com/api/observatory/v2/workspaces/ws_1/aide/2/frontend')
  assert.equal(relayUrl('http://127.0.0.1:8787', 'ws_1'), 'ws://127.0.0.1:8787/v2/workspaces/ws_1/aide/2/frontend')
  assert.throws(() => relayUrl('http://softmax.example', 'ws_1'))
  assert.throws(() => relayUrl('https://softmax.com', '../x'))
})

test('a player name stays with the first account, and an account has one player', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'links-')), 'links.json')
  const links = new Links(file)
  links.put({ player: 'Ada', account: 'ada@x', workspace: 'ws_a', token: 't1' })
  assert.throws(() => links.put({ player: 'ada', account: 'eve@x', workspace: 'ws_e', token: 't2' }), { code: 'player_linked' })
  links.put({ player: 'Ada', account: 'ada@x', workspace: 'ws_a', token: 't3' })
  assert.equal(links.get('ADA').token, 't3')
  links.put({ player: 'Ada2', account: 'ada@x', workspace: 'ws_a', token: 't4' })
  assert.deepEqual(links.all().map((link) => link.player), ['Ada2'])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(new Links(file).get('Ada2').token, 't4')
  links.forgetToken('Ada2')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).links[0].token, null)
  assert.throws(() => links.put({ player: 'Ada2', account: 'eve@x', workspace: 'ws_e', token: 't5' }), { code: 'player_linked' })
})

/** Stands in for upstream's Connector: helpers appear and go as the test says. */
class FakeConnector extends EventEmitter {
  routes = new Map()
  acts = []
  start() {}
  stop() {}
  health() { return [{ ready: true }] }
  act(op, body) { this.acts.push([op, body]); return Promise.resolve('done') }
  appear(body, player) {
    this.routes.set(body, { capabilities: { ops: ['mc.goto'] } })
    this.emit('notification', { server: 's', message: { method: 'body.appeared', params: { body, data: { owner: { player: ownerId(KEY, player) } } } } })
  }
  gone(body) {
    this.routes.delete(body)
    this.emit('notification', { server: 's', message: { method: 'body.gone', params: { body } } })
  }
}

function fixture() {
  const connector = new FakeConnector(), links = new Links(null), bridges = []
  const gateway = new Gateway({
    connector, links, playerKey: KEY, log: () => {},
    bridge: (options) => {
      const bridge = Object.assign(new EventEmitter(), { ...options, started: false, heard: [], state: 'connecting', cogent() { return this.state }, start() { this.started = true; options.connector.on('notification', (e) => this.heard.push(e.message.params.body)); options.connector.start() }, stop() { this.started = false; options.connector.stop() } })
      bridges.push(bridge)
      return bridge
    },
  })
  gateway.start()
  return { connector, links, bridges, gateway }
}

test('a bridge runs for a linked player with a helper, and sees only that helper', async () => {
  const { connector, links, bridges, gateway } = fixture()
  connector.appear('h_ada', 'Ada')
  connector.appear('h_bob', 'Bob')
  assert.equal(bridges.length, 0)
  links.put({ player: 'Ada', account: 'ada@x', workspace: 'ws_a', token: 't1' })
  gateway.reconcile()
  assert.equal(bridges.length, 1)
  const [ada] = bridges
  assert.deepEqual([ada.workspace, ada.token, ada.started], ['ws_a', 't1', true])
  // Text for her is free only once the adapter's record says she is an adult.
  assert.equal(gateway.textContext('h_ada').policy.data_class, 'minor')
  gateway.classOf = (player) => (player === 'Ada' ? 'adult' : 'minor')
  assert.deepEqual(gateway.textContext('h_ada'), { owner: ownerId(KEY, 'Ada'), available: true, policy: { data_class: 'adult', mode: 'blocklist-moderation', owner_online: false, reply_allowed: true } })
  assert.equal(gateway.textContext('h_bob').policy.data_class, 'minor')
  assert.equal(gateway.textContext('h_nobody'), null)
  // Chat is pinned to her helper and to her.
  assert.deepEqual([ada.chatBody, ada.chatOwner], ['h_ada', ownerId(KEY, 'Ada')])
  await new Promise(setImmediate)
  assert.deepEqual(ada.heard, ['h_ada'])
  assert.deepEqual([...ada.connector.routes.keys()], ['h_ada'])
  await assert.rejects(ada.connector.act('mc.goto', 'h_bob', {}), { code: 'not_found' })
  assert.equal(await ada.connector.act('mc.goto', 'h_ada', {}), 'done')
  assert.deepEqual(connector.acts, [['mc.goto', 'h_ada']])
  connector.gone('h_ada')
  assert.equal(ada.started, false)
  // A new helper gets a new bridge, with chat pinned to it.
  connector.appear('h_ada2', 'Ada')
  assert.deepEqual([bridges.length, bridges[1].chatBody, bridges[1].started], [2, 'h_ada2', true])
})

test('a credential Softmax refuses is forgotten, and the name stays taken', () => {
  const { connector, links, bridges, gateway } = fixture()
  links.put({ player: 'Ada', account: 'ada@x', workspace: 'ws_a', token: 't1' })
  connector.appear('h_ada', 'Ada')
  // Until the cogent answers, it is not known to be there.
  assert.deepEqual(gateway.playerStatus('Ada'), { linked: true, helper: true, cogent: 'connecting', undelivered: 0 })
  bridges[0].state = 'paused'
  assert.equal(gateway.playerStatus('ada').cogent, 'paused')
  bridges[0].state = 'ready'
  assert.equal(gateway.playerStatus('Ada').cogent, 'ready')
  // What she said to her helper and the cogent did not take is counted.
  bridges[0].emit('status', { state: 'chat-not-delivered', code: 'inference_unavailable' })
  assert.deepEqual(gateway.playerStatus('Ada'), { linked: true, helper: true, cogent: 'ready', undelivered: 1, undelivered_code: 'inference_unavailable' })
  bridges[0].emit('status', { state: 'refused' })
  assert.equal(bridges[0].started, false)
  assert.equal(links.get('Ada').token, null)
  // The client sees it is to link again.
  assert.deepEqual(gateway.playerStatus('Ada'), { linked: false, helper: true })
  gateway.reconcile()
  assert.equal(bridges.length, 1)
})

test('linking takes a bearer token that Softmax vouches for', async (t) => {
  const { connector, links, gateway } = fixture()
  const account = async (token) => {
    if (token !== 'good' && token !== 'other') throw Object.assign(new Error('invalid_token'), { code: 'invalid_token' })
    return token === 'good' ? { account: 'ada@x', workspace: 'ws_a' } : { account: 'eve@x', workspace: 'ws_e' }
  }
  const server = httpServer({ gateway, links, account, holdMs: 500 }).listen(0, '127.0.0.1')
  t.after(() => server.close())
  await new Promise((resolve) => server.once('listening', resolve))
  const call = async (method, token, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/link`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body && JSON.stringify(body) })
    return [response.status, await response.json()]
  }
  const status = async (player) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/link/status`, { method: 'POST', body: JSON.stringify({ player }) })
    const { version, ...body } = await response.json()
    return [response.status, body]
  }
  // A client that says which answer it has is answered when that changes.
  const wait = async (known) => {
    const started = Date.now()
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/link/status`, { method: 'POST', body: JSON.stringify({ player: 'Zoe', known }) })
    return { ...(await response.json()), ms: Date.now() - started }
  }
  const first = await wait()
  assert.deepEqual([first.linked, first.helper, typeof first.version], [false, false, 'string'])
  const held = wait(first.version)
  setTimeout(() => connector.appear('h_zoe', 'Zoe'), 100)
  const pushed = await held
  assert.deepEqual([pushed.helper, pushed.version !== first.version, pushed.ms >= 90 && pushed.ms < 400], [true, true, true])
  // With no change it is answered the same, once the hold is over.
  const same = await wait(pushed.version)
  assert.deepEqual([same.version, same.ms >= 450], [pushed.version, true])
  assert.deepEqual(await status('Ada'), [200, { linked: false, helper: false }])
  assert.deepEqual(await status('not a name'), [400, { error: 'invalid_request' }])
  assert.deepEqual(await call('PUT', null, { player: 'Ada' }), [401, { error: 'invalid_token' }])
  assert.deepEqual(await call('PUT', 'bad', { player: 'Ada' }), [401, { error: 'invalid_token' }])
  assert.deepEqual(await call('PUT', 'good', { player: 'no spaces' }), [400, { error: 'invalid_request' }])
  assert.deepEqual(await call('PUT', 'good', { player: 'Ada' }), [200, { linked: true, player: 'Ada', workspace: 'ws_a', helper: false }])
  assert.deepEqual(await call('PUT', 'other', { player: 'Ada' }), [409, { error: 'player_linked' }])
  assert.deepEqual(await status('Ada'), [200, { linked: true, helper: false }])
  assert.deepEqual(await call('DELETE', 'good'), [200, { linked: false }])
  assert.equal(links.all().length, 0)
})
