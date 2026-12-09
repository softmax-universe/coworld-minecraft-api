#!/usr/bin/env node
// The CraftMax gateway: lets each player's cogent drive that player's helper.
//
// The CraftMax adapter (the Paper plugin) takes one connection, which drives
// every helper on the server. This program holds that connection. For each
// player who has linked their Softmax account, it also connects to that
// player's cogent workspace over the Softmax relay, as an AIDE 2 app, and
// offers the cogent the player's own helper and no other.
//
// The connection to the adapter is softmax-universe/craftmax's Connector. The
// connection to each cogent is the AIDE SDK's client (@softmax-universe/aide),
// set up in cogent.mjs. What this file adds is one such connection per
// player, each seeing only that player's helpers, and the HTTP endpoint a
// player's game client links through.
//
// The player and their cogent also talk through here. What the player says to
// their helper in game chat (its name first, or a whisper to it) reaches the
// cogent as chat, and what the cogent says is whispered to the player by the
// helper. The game client has no connection to Softmax of its own.
//
// Linking: the client sends `PUT /v1/link` with a Softmax credential as an
// OAuth bearer token (RFC 6750) and the player's name. The credential is one
// the client had made for this gateway, which the player approved in their
// browser; it is not the client's own. It is checked with Softmax before
// anything is kept. See RUNBOOK.md.

import { EventEmitter } from 'node:events'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { CogentLink } from './cogent.mjs'

const PLAYER_NAME = /^[A-Za-z0-9_]{3,16}$/
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/
const refusal = (code) => Object.assign(new Error(code), { code })

/** The UUID a server in offline mode gives a player of this name. */
export function offlineUuid(name) {
  const hash = createHash('md5').update(`OfflinePlayer:${name}`).digest()
  hash[6] = (hash[6] & 0x0f) | 0x30
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The name the adapter gives a helper's owner on its connection. It never
 * sends a player's name or UUID: it sends this, made with the key in its
 * `player-key` file.
 */
export function ownerId(playerKey, name) {
  return 'p_' + createHmac('sha256', playerKey).update(offlineUuid(name)).digest('hex')
}

/**
 * The class a player's text is filtered as: `minor` when an operator has said
 * so in the adapter's record, and otherwise `adult`. `classes` is the text of
 * its `classes.yml`, which maps a player's UUID to their class.
 */
export function classIn(classes, name) {
  const line = new RegExp(`^['"]?${offlineUuid(name)}['"]?:\\s*['"]?minor['"]?\\s*$`, 'm')
  return line.test(classes) ? 'minor' : 'adult'
}

/** `wss://<api>/v2/workspaces/<id>/aide/2/frontend`, as aide-sdk builds it. */
export function relayUrl(api, workspaceId) {
  if (!WORKSPACE_ID.test(workspaceId)) throw new Error('invalid workspace id')
  const url = new URL(api)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('the Softmax API must be https')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v2/workspaces/${workspaceId}/aide/2/frontend`
  return url.href
}

/**
 * Who has linked which player. One link per player and one per account. A
 * player's name stays with the first account that linked it.
 */
export class Links {
  constructor(file) {
    this.file = file
    this.byPlayer = new Map()
    if (!file) return
    try {
      for (const link of JSON.parse(readFileSync(file, 'utf8')).links) this.byPlayer.set(link.player.toLowerCase(), link)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  all() { return [...this.byPlayer.values()] }
  get(player) { return this.byPlayer.get(player.toLowerCase()) }
  /** Adds or renews a link. Throws `player_linked` when another account holds the name. */
  put({ player, account, workspace, token }) {
    const held = this.get(player)
    if (held && held.account !== account) throw refusal('player_linked')
    for (const [key, link] of this.byPlayer) if (link.account === account) this.byPlayer.delete(key)
    const link = { player, account, workspace, token, linked_at: new Date().toISOString() }
    this.byPlayer.set(player.toLowerCase(), link)
    this.save()
    return link
  }
  /** Keeps the name with its account but forgets a credential Softmax refused. */
  forgetToken(player) {
    const link = this.get(player)
    if (!link?.token) return
    link.token = null
    this.save()
  }
  removeAccount(account) {
    let removed = 0
    for (const [key, link] of this.byPlayer) if (link.account === account) { this.byPlayer.delete(key); removed++ }
    if (removed) this.save()
    return removed
  }
  save() {
    if (!this.file) return
    // The file holds credentials: only this user may read it, and a crash
    // part way through a write leaves the old file whole.
    const next = `${this.file}.new`
    writeFileSync(next, JSON.stringify({ links: this.all() }, null, 2), { mode: 0o600 })
    chmodSync(next, 0o600)
    renameSync(next, this.file)
  }
}

/**
 * What one player's bridge sees in place of the Connector: that player's
 * helpers and nothing else. The bridge believes it owns the connection, so
 * its `start` and `stop` here only say whether it is listening; `start`
 * tells it again about each helper, as a fresh connection would.
 */
class OwnerView extends EventEmitter {
  constructor(hub, owner) {
    super()
    Object.assign(this, { hub, owner, listening: false })
  }
  get routes() {
    return new Map([...this.hub.connector.routes].filter(([body]) => this.hub.owners.get(body) === this.owner))
  }
  act(op, body, args, options) {
    if (this.hub.owners.get(body) !== this.owner) return Promise.reject(refusal('not_found'))
    return this.hub.connector.act(op, body, args, options)
  }
  start() {
    if (this.listening) return
    this.listening = true
    queueMicrotask(() => {
      for (const [body, seen] of this.hub.seen) {
        if (!this.listening || this.hub.owners.get(body) !== this.owner) continue
        this.emit('notification', seen.appeared)
        if (seen.state) this.emit('notification', seen.state)
      }
    })
  }
  stop() { this.listening = false }
}

/** The adapter connection, and a bridge for each linked player with a helper. */
export class Gateway {
  /**
   * `connector` is upstream's Connector on the adapter; `bridge` makes a
   * CogentLink (cogent.mjs) from `{ connector, workspace, token, chatBody,
   * chatOwner }`.
   */
  constructor({ connector, bridge, links, playerKey, classOf = () => 'adult', log = console.log }) {
    Object.assign(this, { connector, makeBridge: bridge, links, playerKey, classOf, log })
    // Says `change` whenever what playerStatus() answers may have changed.
    this.changes = new EventEmitter().setMaxListeners(0)
    this.owners = new Map() // body -> owner id
    this.seen = new Map() // body -> { appeared, state }: the latest of each
    this.views = new Map() // owner id -> OwnerView
    this.bridges = new Map() // player (lower case) -> { bridge, view, token, workspace }
    connector.on('notification', (event) => this.#notification(event))
    connector.on('status', (status) => {
      this.#prune()
      for (const view of this.views.values()) if (view.listening) view.emit('status', status)
      this.reconcile()
    })
  }
  start() {
    this.connector.start()
    this.reconcile()
  }
  stop() {
    for (const player of [...this.bridges.keys()]) this.#stopBridge(player)
    this.connector.stop()
  }
  #prune() {
    for (const body of [...this.owners.keys()]) {
      if (!this.connector.routes.has(body)) { this.owners.delete(body); this.seen.delete(body) }
    }
  }
  #notification(event) {
    const { method, params } = event.message
    const body = params?.body
    if (method === 'body.appeared') {
      this.owners.set(body, params.data.owner.player)
      this.seen.set(body, { appeared: event, state: null })
    }
    const owner = this.owners.get(body)
    if (method === 'mc.state' && this.seen.has(body)) this.seen.get(body).state = event
    if (method === 'body.gone') { this.owners.delete(body); this.seen.delete(body) }
    if (method === 'body.appeared' || method === 'body.gone') this.reconcile()
    const view = this.views.get(owner)
    if (view?.listening) view.emit('notification', event)
  }
  /** The helper of this owner that the adapter has now, if any. */
  #helper(owner) {
    for (const [body, held] of this.owners) if (held === owner && this.connector.routes.has(body)) return body
    return null
  }
  /** Runs a bridge for each linked player who has a helper, and no other. */
  reconcile() {
    queueMicrotask(() => this.changes.emit('change'))
    const wanted = new Map()
    for (const link of this.links.all()) {
      const owner = ownerId(this.playerKey, link.player)
      const body = this.#helper(owner)
      if (link.token && body) wanted.set(link.player.toLowerCase(), { link, owner, body })
    }
    for (const [player, running] of this.bridges) {
      const want = wanted.get(player)
      // A bridge carries chat for one helper, fixed when it starts.
      if (!want || want.link.token !== running.token || want.link.workspace !== running.workspace || want.body !== running.body) this.#stopBridge(player)
    }
    for (const [player, { link, owner, body }] of wanted) if (!this.bridges.has(player)) this.#startBridge(player, link, owner, body)
  }
  #startBridge(player, link, owner, body) {
    const view = new OwnerView(this, owner)
    // Chat is pinned to this helper and its owner: the bridge passes on only
    // what that player says to that helper, and replies only through it.
    const bridge = this.makeBridge({ connector: view, workspace: link.workspace, token: link.token, chatBody: body, chatOwner: owner })
    bridge.on('status', (status) => {
      this.log(`${link.player}: ${status.state}`)
      queueMicrotask(() => this.changes.emit('change'))
      // Something the player said to their helper did not reach their cogent.
      const running = this.bridges.get(player)
      if (status.state === 'chat-not-delivered' && running?.bridge === bridge) {
        running.undelivered += 1
        running.undeliveredCode = typeof status.code === 'string' ? status.code : null
      }
      // Softmax refused the credential. Trying again cannot help; the player's
      // client sends a fresh one the next time they join.
      if (status.state === 'refused' && this.bridges.get(player)?.bridge === bridge) {
        this.#stopBridge(player)
        this.links.forgetToken(link.player)
      }
    })
    // How a reply to the player ended, never what it said.
    bridge.on('chat-result', (outcome) => this.log(`${link.player}: reply to the player: ${outcome?.source} ${outcome?.result?.status} ${outcome?.result?.code}`))
    this.views.set(owner, view)
    this.bridges.set(player, { bridge, view, owner, body, token: link.token, workspace: link.workspace, undelivered: 0, undeliveredCode: null })
    this.log(`${link.player}: connecting their helper to workspace ${link.workspace}`)
    bridge.start()
  }
  #stopBridge(player) {
    const running = this.bridges.get(player)
    if (!running) return
    this.bridges.delete(player)
    if (this.views.get(running.owner) === running.view) this.views.delete(running.owner)
    running.bridge.stop()
    this.log(`${player}: disconnected from their workspace`)
  }
  /**
   * `adult` or `minor`, for the linked player with this owner id: `minor` only
   * when the record says so. An owner with no link is a minor.
   */
  playerClass(owner) {
    const link = this.links.all().find((link) => ownerId(this.playerKey, link.player) === owner)
    return link && this.classOf(link.player) !== 'minor' ? 'adult' : 'minor'
  }
  /**
   * What upstream's Connector asks before it lets text through to a player
   * (`textSafety.context`): whose helper this is and which rules apply. Free
   * text is for every linked player except one an operator has marked a minor
   * (`helper class <name> minor`); the filter holds a minor to its few fixed
   * sentences, whatever `mode` says here. The class is read from the adapter's own record each
   * time, so a change takes effect at once.
   */
  textContext(body) {
    const seen = this.seen.get(body)
    const owner = seen?.state?.message.params.data.owner ?? seen?.appeared.message.params.data.owner
    if (!seen || !owner) return null
    return {
      owner: this.owners.get(body),
      available: true,
      policy: {
        data_class: this.playerClass(this.owners.get(body)),
        mode: 'blocklist-moderation',
        owner_online: owner.online === true,
        reply_allowed: true,
      },
    }
  }
  /**
   * What a player's client shows them, asked for with no credential: whether
   * they are linked and have a helper, and, once the helper is connected to
   * their workspace, whether their cogent is there.
   *
   * `cogent` is how the AIDE SDK has the cogent: `ready` when it has the
   * helper, `starting`, `paused` or `gone` as Softmax says of the workspace,
   * `away` when the cogent is not connected to Softmax, and otherwise
   * `connecting`. `undelivered` counts what the player said that the cogent
   * did not take, or took and failed on, since the connection began, with
   * the last one's code.
   */
  playerStatus(player) {
    const status = { linked: Boolean(this.links.get(player)?.token), helper: this.#helper(ownerId(this.playerKey, player)) !== null }
    const running = this.bridges.get(player.toLowerCase())
    if (!running) return status
    return {
      ...status,
      cogent: running.bridge.cogent(),
      undelivered: running.undelivered,
      ...(running.undeliveredCode ? { undelivered_code: running.undeliveredCode } : {}),
    }
  }
  status() {
    return { adapter_connected: this.connector.health().some((server) => server.ready), helpers: this.owners.size, links: this.links.all().length, connected: this.bridges.size }
  }
}

/** Asks Softmax whose credential this is and which workspace is theirs. */
export async function softmaxAccount(api, token, fetcher = fetch) {
  const get = async (route) => {
    // Softmax not answering at all is the same to the caller as its answering badly.
    const response = await fetcher(`${api.replace(/\/$/, '')}${route}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => { throw refusal('softmax_unavailable') })
    if (response.status === 401 || response.status === 403) throw refusal('invalid_token')
    if (!response.ok) throw refusal('softmax_unavailable')
    return response.json()
  }
  const account = await get('/whoami')
  if (account?.subject_type === 'anonymous' || typeof account?.user_email !== 'string' || !account.user_email) throw refusal('invalid_token')
  const workspace = await get('/v2/hermes')
  if (typeof workspace?.provisioning_id !== 'string' || !WORKSPACE_ID.test(workspace.provisioning_id)) throw refusal('no_workspace')
  return { account: account.user_email, workspace: workspace.provisioning_id }
}

const STATUS = { invalid_request: 400, invalid_token: 401, no_workspace: 409, player_linked: 409, softmax_unavailable: 502 }

/** The HTTP endpoint a player's game client links through. */
export function httpServer({ gateway, links, account, holdMs = 25_000 }) {
  const send = (response, status, body, headers = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers })
    response.end(JSON.stringify(body))
  }
  const read = (request) => new Promise((resolve, reject) => {
    let text = ''
    request.on('data', (chunk) => {
      text += chunk
      if (text.length > 4096) { reject(refusal('invalid_request')); request.destroy() }
    })
    request.on('end', () => { try { resolve(text ? JSON.parse(text) : {}) } catch { reject(refusal('invalid_request')) } })
    request.on('error', reject)
  })
  return createServer(async (request, response) => {
    try {
      const route = new URL(request.url, 'http://gateway').pathname
      if (request.method === 'GET' && route === '/healthz') return send(response, 200, gateway.status())
      if (request.method === 'POST' && route === '/v1/link/status') {
        // The answer carries a `version`. A client that sends the version it
        // has as `known` is answered when the status is no longer that one,
        // or after `holdMs` with the same: a push, over plain HTTP.
        const { player, known } = await read(request)
        if (typeof player !== 'string' || !PLAYER_NAME.test(player)) throw refusal('invalid_request')
        const now = () => {
          const status = gateway.playerStatus(player)
          return { ...status, version: createHash('sha256').update(JSON.stringify(status)).digest('hex').slice(0, 16) }
        }
        if (now().version !== known) return send(response, 200, now())
        return await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer)
            gateway.changes.off('change', changed)
            response.off('close', done)
            if (!response.destroyed) send(response, 200, now())
            resolve()
          }
          const changed = () => { if (now().version !== known) done() }
          const timer = setTimeout(done, holdMs)
          gateway.changes.on('change', changed)
          response.on('close', done)
        })
      }
      if (route !== '/v1/link' || !['PUT', 'DELETE'].includes(request.method)) return send(response, 404, { error: 'not_found' })
      const bearer = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? '')
      if (!bearer) return send(response, 401, { error: 'invalid_token' }, { 'www-authenticate': 'Bearer' })
      const token = bearer[1]
      if (request.method === 'DELETE') {
        const who = await account(token)
        links.removeAccount(who.account)
        gateway.reconcile()
        return send(response, 200, { linked: false })
      }
      const { player } = await read(request)
      if (typeof player !== 'string' || !PLAYER_NAME.test(player)) throw refusal('invalid_request')
      const who = await account(token)
      const link = links.put({ player, account: who.account, workspace: who.workspace, token })
      gateway.reconcile()
      return send(response, 200, { linked: true, player: link.player, workspace: link.workspace, helper: gateway.bridges.has(player.toLowerCase()) })
    } catch (error) {
      const status = STATUS[error.code]
      if (!status) console.error(error)
      const headers = error.code === 'invalid_token' ? { 'www-authenticate': 'Bearer error="invalid_token"' } : {}
      send(response, status ?? 500, { error: status ? error.code : 'failed' }, headers)
    }
  })
}

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const env = (name, fallback) => process.env[name] || fallback
  const upstream = env('CRAFTMAX_UPSTREAM', path.join(here, 'upstream'))
  const adapterDir = env('CRAFTMAX_ADAPTER_DIR', path.join(here, '..', 'plugins', 'CraftmaxAdapter'))
  const api = env('SOFTMAX_API', 'https://softmax.com/api/observatory')
  const { Connector } = await import(pathToFileURL(path.join(upstream, 'connector', 'index.mjs')))
  // The connection to each cogent is the AIDE SDK's. From craftmax's own
  // relay code only the list of what a helper offers is used.
  const { registration, aideName } = await import(pathToFileURL(path.join(upstream, 'connector', 'aide2.mjs')))
  const { opNames, validateParams } = await import(pathToFileURL(path.join(upstream, 'driver', 'src', 'schema.mjs')))
  const sdk = await import('@softmax-universe/aide')
  const craftmax = { registration, aideName, opNames, validateParams }

  let gateway
  const connector = new Connector({
    // Text for a player (a cogent's chat reply) goes through upstream's filter,
    // which keeps a ledger of what it has refused in this folder.
    textSafety: { root: env('CRAFTMAX_TEXT_LEDGER', path.join(here, 'text-ledger')), context: (body) => gateway.textContext(body) },
    servers: [{
      id: env('CRAFTMAX_SERVER_NAME', 'minecraft-api'),
      url: env('CRAFTMAX_ADAPTER_URL', 'ws://127.0.0.1:25680'),
      token: readFileSync(path.join(adapterDir, 'adapter.token'), 'utf8').split('\n')[0].trim(),
    }],
  })
  const links = new Links(env('CRAFTMAX_LINKS', path.join(here, 'links.json')))
  gateway = new Gateway({
    connector,
    links,
    playerKey: readFileSync(path.join(adapterDir, 'player-key')),
    classOf: (player) => {
      try { return classIn(readFileSync(path.join(adapterDir, 'classes.yml'), 'utf8'), player) } catch { return 'adult' }
    },
    bridge: ({ connector, workspace, token, chatBody, chatOwner }) =>
      new CogentLink({ sdk, craftmax, connector, url: relayUrl(api, workspace), token, chatBody, chatOwner }),
  })
  gateway.start()

  const [host, port] = env('CRAFTMAX_LISTEN', '0.0.0.0:25681').split(':')
  const server = httpServer({ gateway, links, account: (token) => softmaxAccount(api, token) })
  server.listen(Number(port), host, () => console.log(`Linking on http://${host}:${port}; Softmax API ${api}`))
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); gateway.stop(); process.exit(0) })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
