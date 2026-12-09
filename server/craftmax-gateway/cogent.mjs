// One player's helper, offered to that player's cogent.
//
// The AIDE SDK (@softmax-universe/aide) holds the connection to the cogent's
// workspace: the credential, the registration, reconnecting, subscriptions
// and the chat. This file says what is registered with it. The names,
// descriptions and schemas of the helper's actions and readings are
// craftmax's own (`registration` in its connector/aide2.mjs); what each one
// does is a call on craftmax's Connector, which talks to the adapter in
// Paper. Nothing of craftmax's own relay client is used.
//
// Chat: what the player says to the helper in game chat is sent to the cogent
// as the person's message, and what the cogent says is whispered to the
// player by the helper.

import { EventEmitter } from 'node:events'

/** The adapter's events that are offered to the cogent as event sensors. */
const EVENTS = ['mc.heard', 'menu.chosen', 'villager.clicked', 'body.appeared', 'body.gone']
/** The refusals the SDK carries to the cogent by name; any other is `failed`. */
const KINDS = new Set(['not_found', 'invalid', 'failed', 'forbidden', 'busy', 'too_large'])
/**
 * A reply of the cogent's older than this is not whispered. When the
 * connection opens the SDK reads the conversation so far, and none of that
 * is news to the player.
 */
const STALE_REPLY_MS = 2 * 60_000
const CHAT_GUIDE = ' Chat: the person is this helper\'s owner. What they say to the helper in Minecraft chat arrives as their chat message, with the helper\'s body ID in its context. What you say in chat is whispered to them in the game by the helper, if they are online, after the server\'s text filter. Keep replies short.'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export class CogentLink extends EventEmitter {
  /**
   * @param sdk       `{ connectAide, AideError }` from @softmax-universe/aide
   * @param craftmax  `{ registration, aideName, opNames, validateParams }` from craftmax
   * @param connector the helper's actions and events: craftmax's Connector, or
   *                  a view of it that shows one owner's helpers
   * @param url       the workspace's socket address
   * @param token     the Softmax credential to connect with
   * @param chatBody, chatOwner  the helper, and its owner's ID, that chat is for
   */
  constructor({ sdk, craftmax, connector, url, token, chatBody, chatOwner, now = Date.now }) {
    super()
    Object.assign(this, { sdk, craftmax, connector, url, token, chatBody, chatOwner, now })
    this.states = new Map() // body -> its last mc.state
    this.bodies = new Map() // body -> what mc_bodies lists for it
    this.owners = new Map() // body -> its owner's ID
    this.sensors = new Map() // sensor name -> the SDK's handle
    this.actuators = new Map() // actuator name -> the SDK's handle
    this.replies = Promise.resolve()
    this.onNotification = (event) => this.#event(event)
    this.onStatus = () => { this.#prune(); this.#syncActuators() }
  }

  start() {
    if (this.aide) return
    const { registration } = this.craftmax
    const offered = registration(this.connector)
    this.abort = new AbortController()
    this.aide = this.sdk.connectAide({
      prepareUrl: () => this.url,
      credential: () => this.token,
      app: offered.app,
      guide: offered.guide + CHAT_GUIDE,
      signal: this.abort.signal,
      onError: (error) => this.emit('status', { state: 'error', code: error?.kind ?? 'failed' }),
    })
    for (const sensor of offered.sensors) this.sensors.set(sensor.name, this.aide.sensor(this.#sensor(sensor)))
    this.#syncActuators()

    let last
    this.aide.onConnection((connection) => {
      if (!this.aide) return
      // The relay does not take the credential. Trying again cannot help.
      if (connection.error?.kind === 'unauthorized') return this.emit('status', { state: 'refused' })
      const state = this.cogent()
      if (state !== last) this.emit('status', { state: (last = state) })
    })
    this.aide.chat.onMessage((message) => this.#reply(message))
    // A turn of the cogent's that ended in failure: what the player said was
    // taken and then not answered.
    let failed
    this.aide.chat.onChange(() => {
      const error = this.aide.chat.state.error
      if (error && error !== failed) this.emit('status', { state: 'chat-not-delivered', code: error.code })
      failed = error
    })

    this.connector.on('notification', this.onNotification)
    this.connector.on('status', this.onStatus)
    this.connector.start()
  }

  stop() {
    if (!this.aide) return
    const { abort } = this
    this.aide = null
    abort.abort()
    this.connector.off('notification', this.onNotification)
    this.connector.off('status', this.onStatus)
    this.connector.stop()
  }

  /**
   * How the cogent is, as the SDK has it: `ready` (it has the helper and
   * hears chat), `starting`, `paused` or `gone` (what Softmax said of the
   * workspace), `away` (connected to Softmax, and the cogent is not), or
   * `connecting`.
   */
  cogent() {
    const connection = this.aide?.connection
    if (!connection) return 'connecting'
    if (connection.ready) return 'ready'
    if (connection.workspace) return connection.workspace
    if (connection.socket === 'bound' && !connection.present) return 'away'
    return 'connecting'
  }

  /** craftmax's description of a sensor, as the SDK takes one. */
  #sensor({ name, description, value, subscribe, pull }) {
    const sensor = { name, description, ...(value && { value }) }
    if (subscribe?.reports === 'state') sensor.subscribe = { reports: 'state', minIntervalMs: subscribe.min_interval_ms, read: () => ({ bodies: [...this.states.values()] }) }
    else if (subscribe) sensor.subscribe = { reports: 'events', minIntervalMs: subscribe.min_interval_ms, buffer: 64 }
    if (pull) sensor.pull = { ...(pull.args && { args: pull.args }), read: (args) => this.#pull(name, args) }
    return sensor
  }

  /** The actuators are the actions some live helper can do, so they change as helpers come and go. */
  #syncActuators() {
    if (!this.aide) return
    const { registration, aideName, opNames } = this.craftmax
    const wanted = new Map(registration(this.connector).actuators.map((actuator) => [actuator.name, actuator]))
    for (const [name, handle] of this.actuators) if (!wanted.has(name)) { handle.remove(); this.actuators.delete(name) }
    for (const [name, { description, args }] of wanted) {
      if (this.actuators.has(name)) continue
      const op = opNames().find((op) => aideName(op) === name)
      this.actuators.set(name, this.aide.actuator({ name, description, args, run: (given) => this.#act(op, given, true) }))
    }
  }

  #refuse(code) {
    return new this.sdk.AideError(KINDS.has(code) ? code : 'failed', String(code ?? 'failed'))
  }

  async #pull(sensor, args = {}) {
    if (!isObject(args)) throw this.#refuse('invalid')
    if (sensor === 'mc_bodies') {
      if (Object.keys(args).length) throw this.#refuse('invalid')
      return { bodies: [...this.bodies.values()] }
    }
    if (sensor === 'mc_state') {
      if (Object.keys(args).some((key) => key !== 'body')) throw this.#refuse('invalid')
      if (args.body === undefined) return { bodies: [...this.states.values()] }
      if (typeof args.body !== 'string') throw this.#refuse('invalid')
      const state = this.states.get(args.body)
      return { bodies: state ? [state] : [] }
    }
    if (sensor === 'mc_query') return this.#act('mc.query', args, false)
    throw this.#refuse('not_found')
  }

  /**
   * Runs one of craftmax's actions on a helper. The arguments are craftmax's
   * envelope, `{ body, deadline_s, args }`; an act may also give the action's
   * own arguments beside `body`. They are checked against craftmax's schema
   * before anything is sent.
   */
  async #act(op, envelope, flat) {
    if (!isObject(envelope)) throw this.#refuse('invalid')
    const { wait_for: waitFor = 'completed', ...action } = envelope
    if (!['started', 'completed'].includes(waitFor) || (op !== 'mc.follow' && envelope.wait_for !== undefined)) throw this.#refuse('invalid')
    let params = action
    if (flat) {
      const { body, deadline_s: deadline = 30, ...rest } = action
      params = Object.hasOwn(action, 'args') ? { ...action, deadline_s: deadline } : { body, deadline_s: deadline, args: rest }
    }
    if (!this.craftmax.validateParams(op, params).ok) throw this.#refuse('invalid')
    if (waitFor === 'started' && params.deadline_s < params.args.seconds) throw this.#refuse('invalid')
    if (!this.connector.routes.get(params.body)?.capabilities.ops.includes(op)) throw this.#refuse('not_found')
    try {
      if (waitFor !== 'started') return await this.connector.act(op, params.body, params.args, { deadline_s: params.deadline_s })
      let started
      const confirmation = new Promise((resolve) => { started = resolve })
      const ended = this.connector.act(op, params.body, params.args, { deadline_s: params.deadline_s, onStarted: started })
      return await Promise.race([confirmation, ended])
    } catch (error) {
      throw this.#refuse(error?.code)
    }
  }

  #prune() {
    let changed = false
    for (const body of this.states.keys()) if (!this.connector.routes.has(body)) { this.states.delete(body); changed = true }
    for (const held of [this.owners, this.bodies]) for (const body of held.keys()) if (!this.connector.routes.has(body)) held.delete(body)
    if (changed) this.sensors.get('mc_state')?.changed()
  }

  #event({ server, message }) {
    const { method, params } = message
    if (method === 'body.appeared') {
      this.states.delete(params.body)
      this.owners.set(params.body, params.data.owner.player)
      this.bodies.set(params.body, {
        server,
        body: params.body,
        name: params.data.name,
        kind: params.data.kind,
        owner: structuredClone(params.data.owner),
        capabilities: structuredClone(params.data.capabilities),
      })
    }
    if (method === 'body.appeared' || method === 'body.gone') { this.#prune(); this.#syncActuators() }
    if (method === 'mc.state') {
      this.states.set(params.body, { server, ...structuredClone(params) })
      this.sensors.get('mc_state')?.changed()
    }
    if (EVENTS.includes(method)) this.sensors.get(this.craftmax.aideName(method))?.emit({ server, ...params })
    if (method === 'mc.heard') this.#heard(server, params)
  }

  /** What the owner said to the helper goes to their cogent as their message. */
  #heard(server, params) {
    if (params.body !== this.chatBody || params.data.player !== this.chatOwner || this.owners.get(params.body) !== this.chatOwner) return
    const { chat } = this.aide
    // The SDK sends it again while the workspace starts, which also wakes one
    // that sleeps. What it gives up on is dropped: an old request is not
    // carried out later.
    chat.send(params.data.text, { body: params.body, server, at: params.at }).catch((error) => {
      for (const pending of chat.pending) if (pending.error) chat.discard(pending.id)
      this.emit('status', { state: 'chat-not-delivered', code: error?.kind ?? 'failed' })
    })
  }

  /** What the cogent says is whispered to the owner by the helper, one reply at a time. */
  #reply(message) {
    if (message.role !== 'cogent' || typeof message.text !== 'string' || !message.text) return
    if (!(this.now() - Date.parse(message.at) <= STALE_REPLY_MS)) return
    this.replies = this.replies.then(async () => {
      if (!this.aide || this.owners.get(this.chatBody) !== this.chatOwner) return
      // The connector checks the text against the server's filter and rules.
      const outcome = await this.connector.act('mc.reply', this.chatBody, { text: message.text }).catch((error) => ({ source: 'gateway', result: { status: 'failed', code: error?.code ?? 'failed' } }))
      this.emit('chat-result', outcome)
    })
  }
}
