// Separate authenticated Cogent/agent bot ingress gateway.
//
// Human players connect to the online-mode Minecraft proxy/server (port 25565).
// Cogent/agent bots authenticate with an identity.softmax.com RS256 JWT (service
// or representation token) to this separate ingress (default TCP 25570 + control
// API 25571), receive a short-lived single-use admission ticket bound to a
// deterministic bot UUID derived from verified `sub` and a reserved `bot_*` username,
// and connect through this gateway.
//
// On the TCP login path, the gateway itself:
// 1. Parses and consumes the single-use ticket from Handshake (0x00) and rewrites
//    serverAddress so the ticket never leaves the ingress.
// 2. Intercepts Login Start (0x00) and enforces the admitted bot username + botUuid
//    (a client cannot spoof another player's name or UUID).
// 3. Answers Paper's Velocity Modern Forwarding Login Plugin Request (0x04,
//    "velocity:player_info") directly inside the gateway using the private
//    forwardingSecret — the secret and signed forwarding payload never leave the gateway.
// 4. Enforces global, per-IP, and per-subject connection caps, upstream connect
//    deadlines, and symmetric peer teardown.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import {
  DEFAULT_IDENTITY_ISSUER,
  JwtVerificationError,
  createJwksVerifier,
  deriveBotUuid,
  normalizeUuid
} from './jwks.mjs'

export const DEFAULT_BOT_INGRESS_SCOPE = 'minecraft:bot:connect'
export const DEFAULT_BOT_INGRESS_AUDIENCE = 'coworld-minecraft-api'
export const HUMAN_INGRESS_PORT = 25565
export const BOT_TICKET_DOMAIN = '.bot.softmax.internal'
export const DEFAULT_BOT_USERNAME_PREFIX = 'bot_'
export const VELOCITY_FORWARDING_CHANNEL = 'velocity:player_info'

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
const MAX_HANDSHAKE_BYTES = 4096
const MAX_LOGIN_PACKET_BYTES = 8192
const MAX_CONTROL_BODY_BYTES = 16_384

export function validateBotUsername (name, { prefix = DEFAULT_BOT_USERNAME_PREFIX } = {}) {
  if (typeof name !== 'string' || !USERNAME_RE.test(name)) {
    throw new Error('bot username must be 3 to 16 characters of letters, digits, or underscores')
  }
  if (prefix && !name.toLowerCase().startsWith(prefix.toLowerCase())) {
    throw new Error(`bot username must start with reserved prefix "${prefix}" so bots cannot impersonate humans`)
  }
  return name
}

export function deriveBotUsername (sub, { prefix = DEFAULT_BOT_USERNAME_PREFIX } = {}) {
  const hashLen = Math.max(4, 16 - prefix.length)
  const hash = createHash('sha256').update(String(sub), 'utf8').digest('hex').slice(0, hashLen)
  return `${prefix}${hash}`
}

// ---- Minecraft VarInt & Login wire framing ----

export function encodeVarInt (value) {
  let num = value >>> 0
  const bytes = []
  do {
    let part = num & 0x7f
    num >>>= 7
    if (num !== 0) part |= 0x80
    bytes.push(part)
  } while (num !== 0)
  return Buffer.from(bytes)
}

export function decodeVarInt (buffer, offset = 0) {
  let result = 0
  let shift = 0
  let pos = offset
  while (pos < buffer.length) {
    const byte = buffer[pos++]
    result |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos }
    }
    shift += 7
    if (shift >= 35) throw new Error('VarInt exceeds 5 bytes')
  }
  return null
}

export function encodeMcString (text) {
  const bytes = Buffer.from(String(text), 'utf8')
  return Buffer.concat([encodeVarInt(bytes.length), bytes])
}

export function decodeMcString (buffer, offset) {
  const len = decodeVarInt(buffer, offset)
  if (!len) return null
  if (len.value < 0 || len.value > 1024) throw new Error('Minecraft string length out of range')
  const end = len.nextOffset + len.value
  if (end > buffer.length) return null
  return {
    value: buffer.subarray(len.nextOffset, end).toString('utf8'),
    nextOffset: end
  }
}

export function framePacket (packetId, body = Buffer.alloc(0)) {
  const payload = Buffer.concat([encodeVarInt(packetId), body])
  return Buffer.concat([encodeVarInt(payload.length), payload])
}

export function readFramedPacket (buffer, maxBytes = MAX_LOGIN_PACKET_BYTES) {
  const frameLen = decodeVarInt(buffer, 0)
  if (!frameLen) return null
  if (frameLen.value <= 0 || frameLen.value > maxBytes) {
    throw new Error('packet length out of bounds')
  }
  const frameEnd = frameLen.nextOffset + frameLen.value
  if (buffer.length < frameEnd) return null
  const packet = buffer.subarray(frameLen.nextOffset, frameEnd)
  const packetId = decodeVarInt(packet, 0)
  if (!packetId) throw new Error('truncated packet id')
  return {
    packetId: packetId.value,
    body: packet.subarray(packetId.nextOffset),
    raw: buffer.subarray(0, frameEnd),
    remaining: buffer.subarray(frameEnd)
  }
}

export function encodeHandshakePacket ({ protocolVersion = 775, serverAddress, serverPort = 25565, nextState = 2 }) {
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(serverPort & 0xffff, 0)
  return framePacket(0x00, Buffer.concat([
    encodeVarInt(protocolVersion),
    encodeMcString(serverAddress),
    portBuf,
    encodeVarInt(nextState)
  ]))
}

export function encodeLoginStartPacket ({ username, uuid }) {
  return framePacket(0x00, Buffer.concat([
    encodeMcString(username),
    uuidToBytes(uuid)
  ]))
}

export function encodeLoginPluginRequest ({ messageId, channel = VELOCITY_FORWARDING_CHANNEL, data = Buffer.alloc(0) }) {
  return framePacket(0x04, Buffer.concat([
    encodeVarInt(messageId),
    encodeMcString(channel),
    data
  ]))
}

export function encodeLoginPluginResponse ({ messageId, successful, data = Buffer.alloc(0) }) {
  return framePacket(0x02, Buffer.concat([
    encodeVarInt(messageId),
    Buffer.from([successful ? 1 : 0]),
    ...(successful ? [data] : [])
  ]))
}

export function parseLoginPluginRequestBody (body) {
  const messageId = decodeVarInt(body, 0)
  if (!messageId) throw new Error('truncated messageId in Login Plugin Request')
  const channel = decodeMcString(body, messageId.nextOffset)
  if (!channel) throw new Error('truncated channel in Login Plugin Request')
  return {
    messageId: messageId.value,
    channel: channel.value,
    data: body.subarray(channel.nextOffset)
  }
}

/**
 * Parse the leading Minecraft Handshake packet from a TCP buffer.
 * Returns null if more bytes are needed; throws on malformed framing.
 */
export function parseHandshakeFrame (buffer) {
  const framed = readFramedPacket(buffer, MAX_HANDSHAKE_BYTES)
  if (!framed) return null
  if (framed.packetId !== 0x00) {
    throw new Error('first packet must be Minecraft Handshake (0x00)')
  }
  const packet = framed.body
  const protocolVersion = decodeVarInt(packet, 0)
  if (!protocolVersion) throw new Error('truncated protocolVersion in handshake')
  const serverAddress = decodeMcString(packet, protocolVersion.nextOffset)
  if (!serverAddress) throw new Error('truncated serverAddress in handshake')
  if (serverAddress.nextOffset + 2 > packet.length) throw new Error('truncated serverPort in handshake')
  const serverPort = packet.readUInt16BE(serverAddress.nextOffset)
  const nextState = decodeVarInt(packet, serverAddress.nextOffset + 2)
  if (!nextState) throw new Error('truncated nextState in handshake')

  return {
    protocolVersion: protocolVersion.value,
    serverAddress: serverAddress.value,
    serverPort,
    nextState: nextState.value,
    remaining: framed.remaining
  }
}

// ---- Velocity Modern Forwarding v1 HMAC-SHA256 signing & verification ----

function uuidToBytes (uuid) {
  const hex = normalizeUuid(uuid).replace(/-/g, '')
  return Buffer.from(hex, 'hex')
}

export function signVelocityModernForwarding ({ secret, remoteAddress, uuid, username, properties = [] }) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Velocity forwarding secret must be at least 32 characters')
  }
  const propBuffers = []
  for (const prop of properties) {
    const hasSig = typeof prop.signature === 'string' && prop.signature.length > 0
    propBuffers.push(
      encodeMcString(prop.name),
      encodeMcString(prop.value),
      Buffer.from([hasSig ? 1 : 0]),
      ...(hasSig ? [encodeMcString(prop.signature)] : [])
    )
  }
  const body = Buffer.concat([
    encodeVarInt(1),
    encodeMcString(remoteAddress),
    uuidToBytes(uuid),
    encodeMcString(username),
    encodeVarInt(properties.length),
    ...propBuffers
  ])
  const hmac = createHmac('sha256', Buffer.from(secret, 'utf8')).update(body).digest()
  return Buffer.concat([hmac, body])
}

export function verifyVelocityModernForwarding ({ secret, payload }) {
  if (typeof secret !== 'string' || secret.length < 32) return false
  if (!Buffer.isBuffer(payload) || payload.length <= 32) return false
  const receivedHmac = payload.subarray(0, 32)
  const body = payload.subarray(32)
  const expectedHmac = createHmac('sha256', Buffer.from(secret, 'utf8')).update(body).digest()
  return timingSafeEqual(receivedHmac, expectedHmac)
}

function readJsonBody (request, maxBytes = MAX_CONTROL_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    request.on('error', reject)
  })
}

function extractBearerToken (authHeader) {
  if (typeof authHeader !== 'string') return null
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
  return match ? match[1] : null
}

export function extractTicketFromServerAddress (serverAddress) {
  if (typeof serverAddress !== 'string') return null
  const trimmed = serverAddress.trim().toLowerCase()
  if (!trimmed.endsWith(BOT_TICKET_DOMAIN)) return null
  const ticket = trimmed.slice(0, -BOT_TICKET_DOMAIN.length)
  if (!/^[a-f0-9]{48,128}$/.test(ticket)) return null
  return ticket
}

function incrementCount (map, key) {
  const next = (map.get(key) ?? 0) + 1
  map.set(key, next)
  return next
}

function decrementCount (map, key) {
  const prev = map.get(key) ?? 0
  if (prev <= 1) map.delete(key)
  else map.set(key, prev - 1)
}

/**
 * Create the separate authenticated Cogent/agent Bot Ingress Gateway.
 */
export function createBotIngressGateway ({
  issuer = DEFAULT_IDENTITY_ISSUER,
  jwksUri = null,
  jwksVerifier = null,
  audience = DEFAULT_BOT_INGRESS_AUDIENCE,
  requiredScopes = [DEFAULT_BOT_INGRESS_SCOPE],
  botUsernamePrefix = DEFAULT_BOT_USERNAME_PREFIX,
  controlHost = '127.0.0.1',
  controlPort = 25571,
  proxyHost = '127.0.0.1',
  proxyPort = 25570,
  backendHost = '127.0.0.1',
  backendPort = 25566,
  forwardingSecret,
  ticketTtlMs = 30_000,
  handshakeTimeoutMs = 5_000,
  upstreamConnectTimeoutMs = 5_000,
  maxPendingTickets = 512,
  maxActiveConnections = 128,
  maxConnectionsPerIp = 16,
  maxConnectionsPerSubject = 8,
  linkStore = null,
  now = () => Date.now(),
  log = () => {}
} = {}) {
  if (!LOOPBACK_HOSTS.has(backendHost)) {
    throw new Error(`Bot ingress backendHost must be loopback; refused "${backendHost}"`)
  }
  if (proxyPort === HUMAN_INGRESS_PORT) {
    throw new Error(`Bot ingress proxyPort must be separate from human online-mode port ${HUMAN_INGRESS_PORT}`)
  }
  if (typeof forwardingSecret !== 'string' || forwardingSecret.length < 32) {
    throw new Error('forwardingSecret (>= 32 characters) is required so bot ingress enforces Velocity modern forwarding')
  }

  const verifier = jwksVerifier ?? createJwksVerifier({
    issuer,
    jwksUri,
    audience,
    requiredScopes,
    now
  })

  const tickets = new Map()
  const usernameOwners = new Map()
  const activeClientSockets = new Set()
  const activeUpstreamSockets = new Set()
  const connectionsByIp = new Map()
  const connectionsBySubject = new Map()

  function pruneExpiredTickets () {
    const current = now()
    for (const [ticket, entry] of tickets) {
      if (entry.expiresAtMs <= current) tickets.delete(ticket)
    }
  }

  function claimBotUsername (username, sub, botUuid) {
    const lowered = username.toLowerCase()
    if (linkStore) {
      const existing = linkStore.getByMcName(username)
      if (existing && (existing.kind !== 'bot' || existing.mcUuid !== botUuid || existing.softmaxSub !== sub)) {
        throw new JwtVerificationError('username_owned', `bot username "${username}" is already owned by another account`)
      }
    }
    const inMemOwner = usernameOwners.get(lowered)
    if (inMemOwner && inMemOwner !== sub) {
      throw new JwtVerificationError('username_owned', `bot username "${username}" is already owned by another subject`)
    }
    usernameOwners.set(lowered, sub)
  }

  async function admitBot ({ bearerToken, username = null, remoteAddress = '127.0.0.1' }) {
    const verified = await verifier.verify(bearerToken, { audience, requiredScopes })
    const resolvedUsername = username
      ? validateBotUsername(username, { prefix: botUsernamePrefix })
      : deriveBotUsername(verified.sub, { prefix: botUsernamePrefix })
    const botUuid = deriveBotUuid(verified.sub)

    claimBotUsername(resolvedUsername, verified.sub, botUuid)

    pruneExpiredTickets()
    if (tickets.size >= maxPendingTickets) {
      throw new JwtVerificationError('too_many_pending_tickets', 'bot ingress admission queue is full')
    }

    if (linkStore) {
      linkStore.upsert({
        mcUuid: botUuid,
        mcName: resolvedUsername,
        softmaxSub: verified.sub,
        issuer,
        kind: 'bot',
        verifiedOnlineMode: false,
        allowRebind: false,
        linkedAt: new Date(now()).toISOString()
      })
    }

    const ticket = randomBytes(32).toString('hex')
    const expiresAtMs = now() + ticketTtlMs
    const entry = {
      ticket,
      sub: verified.sub,
      tokenType: verified.tokenType,
      representedSub: verified.representedSub,
      cogentId: verified.cogentId,
      workspaceId: verified.workspaceId,
      botUuid,
      username: resolvedUsername,
      remoteAddress,
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString()
    }
    tickets.set(ticket, entry)

    log(`admitted bot subject=${verified.sub} uuid=${botUuid} username=${resolvedUsername} tokenType=${verified.tokenType}`)

    // Keep Velocity forwarding attestations strictly internal to the gateway; never export them.
    return {
      ticket,
      handshakeAddress: `${ticket}${BOT_TICKET_DOMAIN}`,
      botUuid,
      username: resolvedUsername,
      sub: verified.sub,
      tokenType: verified.tokenType,
      representedSub: verified.representedSub,
      cogentId: verified.cogentId,
      workspaceId: verified.workspaceId,
      expiresAt: entry.expiresAt
    }
  }

  function consumeTicket (ticket) {
    if (!ticket) return null
    const entry = tickets.get(ticket)
    if (!entry) return null
    tickets.delete(ticket)
    if (now() >= entry.expiresAtMs) return null
    return entry
  }

  const controlServer = http.createServer(async (request, response) => {
    const send = (status, body, headers = {}) => {
      response.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        ...headers
      })
      response.end(JSON.stringify(body))
    }

    if (request.method === 'GET' && request.url === '/healthz') {
      pruneExpiredTickets()
      return send(200, {
        ok: true,
        mode: 'bot-ingress',
        pendingTickets: tickets.size,
        activeConnections: activeClientSockets.size
      })
    }

    if (request.method === 'POST' && request.url === '/v1/bot/connect') {
      const token = extractBearerToken(request.headers.authorization)
      if (!token) {
        return send(401, { error: 'missing_token' }, { 'www-authenticate': 'Bearer' })
      }
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return send(400, { error: error.message })
      }

      try {
        const admission = await admitBot({
          bearerToken: token,
          username: body?.username ?? null,
          remoteAddress: request.socket.remoteAddress || '127.0.0.1'
        })
        const resolvedProxyPort = proxyServer.address()?.port ?? proxyPort
        return send(200, {
          ...admission,
          proxyPort: resolvedProxyPort
        })
      } catch (error) {
        if (error instanceof JwtVerificationError) {
          if (error.code === 'insufficient_scope') {
            return send(403, { error: error.code, message: error.message })
          }
          if (error.code === 'username_owned') {
            return send(409, { error: error.code, message: error.message })
          }
          if (error.code === 'too_many_pending_tickets') {
            return send(429, { error: error.code, message: error.message })
          }
          return send(401, { error: error.code, message: error.message }, { 'www-authenticate': 'Bearer' })
        }
        return send(400, { error: 'bad_request', message: error?.message || 'invalid request' })
      }
    }

    return send(404, { error: 'not_found' })
  })

  const proxyServer = net.createServer((clientSocket) => {
    const clientIp = clientSocket.remoteAddress || 'unknown'
    if (activeClientSockets.size >= maxActiveConnections || (connectionsByIp.get(clientIp) ?? 0) >= maxConnectionsPerIp) {
      log(`bot ingress rejected TCP connection from ${clientIp}: connection_limit_exceeded`)
      clientSocket.destroy()
      return
    }

    activeClientSockets.add(clientSocket)
    incrementCount(connectionsByIp, clientIp)

    let admittedSub = null
    let upstream = null
    let closed = false

    const cleanup = () => {
      if (closed) return
      closed = true
      clearTimeout(loginTimer)
      activeClientSockets.delete(clientSocket)
      decrementCount(connectionsByIp, clientIp)
      if (admittedSub) {
        decrementCount(connectionsBySubject, admittedSub)
        admittedSub = null
      }
      if (upstream) {
        activeUpstreamSockets.delete(upstream)
        if (!upstream.destroyed) upstream.destroy()
      }
      if (!clientSocket.destroyed) clientSocket.destroy()
    }

    // Timeout covers the entire login + Velocity forwarding phase.
    const loginTimer = setTimeout(() => {
      log(`bot ingress closed TCP connection from ${clientIp}: login_timeout`)
      cleanup()
    }, handshakeTimeoutMs)

    clientSocket.once('close', cleanup)
    clientSocket.on('error', cleanup)

    let clientBuf = Buffer.alloc(0)
    let handshakeFrame = null
    let admitted = null

    const startUpstreamLogin = (trailingClientBytes) => {
      const cleanHandshake = encodeHandshakePacket({
        protocolVersion: handshakeFrame.protocolVersion,
        serverAddress: backendHost,
        serverPort: backendPort,
        nextState: 2
      })
      // Always rewrite Login Start to enforce the JWT-admitted username & deterministic botUuid.
      const enforcedLoginStart = encodeLoginStartPacket({
        username: admitted.username,
        uuid: admitted.botUuid
      })

      upstream = net.connect({ host: backendHost, port: backendPort })
      activeUpstreamSockets.add(upstream)
      upstream.setTimeout(upstreamConnectTimeoutMs)

      const onUpstreamConnectTimeout = () => {
        log(`bot ingress upstream connect timeout for subject=${admitted.sub}`)
        cleanup()
      }
      upstream.once('timeout', onUpstreamConnectTimeout)
      upstream.once('close', cleanup)
      upstream.on('error', cleanup)

      let serverBuf = Buffer.alloc(0)
      let passthrough = false

      const enterPassthrough = (initialServerBytes) => {
        passthrough = true
        clearTimeout(loginTimer)
        upstream.setTimeout(0)
        upstream.off('timeout', onUpstreamConnectTimeout)
        upstream.off('data', onUpstreamLoginData)
        clientSocket.off('data', onClientLoginData)
        if (initialServerBytes.length > 0) clientSocket.write(initialServerBytes)
        if (trailingClientBytes.length > 0) upstream.write(trailingClientBytes)
        clientSocket.pipe(upstream)
        upstream.pipe(clientSocket)
      }

      const onUpstreamLoginData = (chunk) => {
        if (passthrough || closed) return
        serverBuf = Buffer.concat([serverBuf, chunk])
        if (serverBuf.length > MAX_LOGIN_PACKET_BYTES * 2) {
          log(`bot ingress closed connection for subject=${admitted.sub}: server_login_frame_too_large`)
          cleanup()
          return
        }

        while (!passthrough && !closed) {
          let packet
          try {
            packet = readFramedPacket(serverBuf, MAX_LOGIN_PACKET_BYTES)
          } catch (error) {
            log(`bot ingress protocol error from backend: ${error.message}`)
            cleanup()
            return
          }
          if (!packet) break
          serverBuf = packet.remaining

          // Handle Paper's Velocity Modern Forwarding challenge (Login Plugin Request 0x04)
          // strictly inside the gateway without ever exposing forwardingSecret to the bot.
          if (packet.packetId === 0x04) {
            let pluginReq
            try {
              pluginReq = parseLoginPluginRequestBody(packet.body)
            } catch (error) {
              log(`bot ingress invalid login plugin request: ${error.message}`)
              cleanup()
              return
            }
            if (pluginReq.channel === VELOCITY_FORWARDING_CHANNEL) {
              const signed = signVelocityModernForwarding({
                secret: forwardingSecret,
                remoteAddress: clientIp === 'unknown' ? '127.0.0.1' : clientIp,
                uuid: admitted.botUuid,
                username: admitted.username
              })
              upstream.write(encodeLoginPluginResponse({
                messageId: pluginReq.messageId,
                successful: true,
                data: signed
              }))
              continue
            }
            // Decline unknown login plugin channels cleanly.
            upstream.write(encodeLoginPluginResponse({ messageId: pluginReq.messageId, successful: false }))
            continue
          }

          // Any other backend login response (Login Success 0x02, Set Compression 0x03,
          // Disconnect 0x00) finishes gateway login mediation and enters bidirectional relay.
          enterPassthrough(Buffer.concat([packet.raw, serverBuf]))
          return
        }
      }

      upstream.on('data', onUpstreamLoginData)
      upstream.once('connect', () => {
        upstream.setTimeout(0)
        upstream.off('timeout', onUpstreamConnectTimeout)
        upstream.write(cleanHandshake)
        upstream.write(enforcedLoginStart)
      })
    }

    const onClientLoginData = (chunk) => {
      if (closed || upstream) return
      clientBuf = Buffer.concat([clientBuf, chunk])
      if (clientBuf.length > MAX_HANDSHAKE_BYTES + MAX_LOGIN_PACKET_BYTES) {
        log(`bot ingress rejected TCP connection from ${clientIp}: login_buffer_too_large`)
        cleanup()
        return
      }

      if (!handshakeFrame) {
        try {
          handshakeFrame = parseHandshakeFrame(clientBuf)
        } catch (error) {
          log(`bot ingress rejected TCP connection from ${clientIp}: ${error.message}`)
          cleanup()
          return
        }
        if (!handshakeFrame) return
        if (handshakeFrame.nextState !== 2) {
          log(`bot ingress rejected non-login handshake (nextState=${handshakeFrame.nextState})`)
          cleanup()
          return
        }
        const ticket = extractTicketFromServerAddress(handshakeFrame.serverAddress)
        admitted = consumeTicket(ticket)
        if (!admitted) {
          log(`bot ingress rejected TCP connection from ${clientIp}: invalid_or_expired_ticket`)
          cleanup()
          return
        }
        if ((connectionsBySubject.get(admitted.sub) ?? 0) >= maxConnectionsPerSubject) {
          log(`bot ingress rejected subject=${admitted.sub}: subject_connection_limit_exceeded`)
          cleanup()
          return
        }
        admittedSub = admitted.sub
        incrementCount(connectionsBySubject, admittedSub)
        clientBuf = handshakeFrame.remaining
      }

      // Wait for the client's Login Start (0x00) packet so we can replace it with the
      // gateway-enforced identity (admitted.username + admitted.botUuid).
      let loginStart
      try {
        loginStart = readFramedPacket(clientBuf, MAX_LOGIN_PACKET_BYTES)
      } catch (error) {
        log(`bot ingress rejected invalid Login Start from ${clientIp}: ${error.message}`)
        cleanup()
        return
      }
      if (!loginStart) return
      if (loginStart.packetId !== 0x00) {
        log(`bot ingress expected Login Start (0x00), got 0x${loginStart.packetId.toString(16)}`)
        cleanup()
        return
      }

      startUpstreamLogin(loginStart.remaining)
    }

    clientSocket.on('data', onClientLoginData)
  })

  return {
    admitBot,
    consumeTicket,
    controlServer,
    proxyServer,
    async listen () {
      await new Promise((resolve, reject) => {
        controlServer.once('error', reject)
        controlServer.listen(controlPort, controlHost, resolve)
      })
      try {
        await new Promise((resolve, reject) => {
          proxyServer.once('error', reject)
          proxyServer.listen(proxyPort, proxyHost, resolve)
        })
      } catch (error) {
        controlServer.close()
        throw error
      }
      return {
        controlUrl: `http://${controlHost}:${controlServer.address().port}`,
        controlPort: controlServer.address().port,
        proxyHost,
        proxyPort: proxyServer.address().port
      }
    },
    async close () {
      for (const socket of activeClientSockets) socket.destroy()
      for (const socket of activeUpstreamSockets) socket.destroy()
      activeClientSockets.clear()
      activeUpstreamSockets.clear()
      connectionsByIp.clear()
      connectionsBySubject.clear()
      controlServer.closeAllConnections()
      await Promise.all([
        new Promise((resolve) => controlServer.close(resolve)),
        new Promise((resolve) => proxyServer.close(resolve))
      ])
    }
  }
}
