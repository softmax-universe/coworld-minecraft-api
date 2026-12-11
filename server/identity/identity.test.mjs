// Comprehensive tests for Phase 4B Identity (/link RFC 8628), online-mode proxy/firewall
// validation, separate authenticated bot ingress (RS256 JWKS + Velocity modern forwarding),
// and AuthMe UUID migration with rollback.
// Run: node --test server/identity/identity.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createSign, generateKeyPairSync } from 'node:crypto'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  VELOCITY_FORWARDING_CHANNEL,
  createBotIngressGateway,
  decodeMcString,
  decodeVarInt,
  encodeHandshakePacket,
  encodeLoginPluginRequest,
  encodeLoginStartPacket,
  framePacket,
  parseHandshakeFrame,
  readFramedPacket,
  verifyVelocityModernForwarding
} from './bot-ingress.mjs'
import {
  createDeviceLinkManager,
  createIdentityLinkStore,
  createLinkBridgeServer
} from './device-link.mjs'
import {
  createJwksVerifier,
  deriveBotUuid,
  offlineMinecraftUuid
} from './jwks.mjs'
import {
  applyAuthMeMigration,
  planAuthMeMigration,
  resolveAuthMode
} from './migrate-authme.mjs'
import {
  renderOnlineProxyConfigs,
  validateProxyFirewallConfig
} from './proxy-firewall.mjs'

const SERVER_DIR = fileURLToPath(new URL('..', import.meta.url))

function generateRsaJwk (kid) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }
  return { kid, publicKey, privateKey, jwk }
}

function signRs256Jwt ({ privateKey, kid, payload, header = {} }) {
  const encodedHeader = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid, ...header })).toString('base64url')
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signer = createSign('RSA-SHA256')
  signer.update(`${encodedHeader}.${encodedPayload}`)
  const sig = signer.sign(privateKey).toString('base64url')
  return `${encodedHeader}.${encodedPayload}.${sig}`
}

async function startMockIdentityServer ({ keys, deviceHandler, tokenHandler, failJwks = false }) {
  const activeKeys = [...keys]
  let jwksFetches = 0
  let shouldFailJwks = failJwks
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const issuer = `http://127.0.0.1:${server.address().port}`
      const sendJson = (status, data) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(data))
      }

      if (request.method === 'GET' && request.url === '/.well-known/openid-configuration') {
        return sendJson(200, {
          issuer,
          jwks_uri: `${issuer}/jwks`,
          device_authorization_endpoint: `${issuer}/device/authorize`,
          token_endpoint: `${issuer}/token`
        })
      }
      if (request.method === 'GET' && request.url === '/jwks') {
        jwksFetches++
        if (shouldFailJwks) return sendJson(503, { error: 'unavailable' })
        return sendJson(200, { keys: activeKeys.map((entry) => entry.jwk) })
      }
      if (request.method === 'POST' && request.url === '/device/authorize' && deviceHandler) {
        const result = deviceHandler(new URLSearchParams(body), issuer)
        return sendJson(result.status ?? 200, result.body)
      }
      if (request.method === 'POST' && request.url === '/token' && tokenHandler) {
        const result = tokenHandler(new URLSearchParams(body), issuer)
        return sendJson(result.status ?? 200, result.body)
      }
      return sendJson(404, { error: 'not_found' })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const issuer = `http://127.0.0.1:${server.address().port}`
  return {
    issuer,
    addKey (key) { activeKeys.push(key) },
    setFailJwks (val) { shouldFailJwks = val },
    get jwksFetches () { return jwksFetches },
    async close () {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

test('/link RFC 8628 flow: pending -> slow_down (no 60s cap) -> verified RS256 link, private-only messages, zero token leaks', async (t) => {
  const key = generateRsaJwk('link-key-1')
  const deviceCodeSecret = 'dev_secret_never_logged_or_stored'
  const accessTokenSecret = 'atk_secret_never_logged_or_stored'
  const refreshTokenSecret = 'rtk_secret_never_logged_or_stored'
  let idTokenSecret = ''
  let pollAttempt = 0

  let seenDeviceResource = null
  const mock = await startMockIdentityServer({
    keys: [key],
    deviceHandler: (params, issuer) => {
      seenDeviceResource = params.get('resource')
      return {
        status: 200,
        body: {
          device_code: deviceCodeSecret,
          user_code: 'WXYZ-1234',
          verification_uri: `${issuer}/device`,
          verification_uri_complete: `${issuer}/device?user_code=WXYZ-1234`,
          expires_in: 600,
          interval: 60
        }
      }
    },
    tokenHandler: (params, issuer) => {
      assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code')
      assert.equal(params.get('device_code'), deviceCodeSecret)
      pollAttempt++
      if (pollAttempt === 1) return { status: 400, body: { error: 'authorization_pending' } }
      if (pollAttempt === 2) return { status: 400, body: { error: 'slow_down' } }
      const nowSec = Math.floor(Date.now() / 1000)
      idTokenSecret = signRs256Jwt({
        privateKey: key.privateKey,
        kid: key.kid,
        payload: {
          iss: issuer,
          aud: 'coworld-minecraft-api',
          sub: 'usr_alice_verified',
          iat: nowSec,
          exp: nowSec + 300
        }
      })
      return {
        status: 200,
        body: {
          access_token: accessTokenSecret,
          refresh_token: refreshTokenSecret,
          id_token: idTokenSecret,
          token_type: 'Bearer',
          expires_in: 300
        }
      }
    }
  })
  t.after(() => mock.close())

  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-link-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storePath = path.join(dir, 'identity-links.json')
  const store = createIdentityLinkStore(storePath)

  const sleepDurationsMs = []
  const logs = []
  const manager = createDeviceLinkManager({
    issuer: mock.issuer,
    clientId: 'coworld-minecraft-api',
    audience: 'coworld-minecraft-api',
    resource: 'https://softmax.com/api',
    store,
    sleepFn: async (ms) => { sleepDurationsMs.push(ms) },
    log: (line) => logs.push(line)
  })

  const playerUuid = '11111111-2222-4333-8444-555555555555'
  const privateMessages = []
  const command = await manager.handleLinkCommand({
    playerUuid,
    playerName: 'Alice',
    onlineModeVerified: true,
    args: [],
    sendPrivate: (uuid, line) => privateMessages.push({ uuid, line })
  })

  const outcome = await command.completion
  assert.equal(seenDeviceResource, 'https://softmax.com/api')
  assert.equal(outcome.status, 'linked')
  assert.equal(outcome.binding.mcUuid, playerUuid)
  assert.equal(outcome.binding.softmaxSub, 'usr_alice_verified')
  assert.equal(outcome.binding.verifiedOnlineMode, true)

  // RFC 8628 §3.5: server interval 60s honored; slow_down bumps +5s to 65s without downward cap.
  assert.deepEqual(sleepDurationsMs, [60000, 60000, 65000])

  // Every message was sent privately to Alice only, and included the verification code & URL.
  assert.ok(privateMessages.every((entry) => entry.uuid === playerUuid))
  assert.ok(privateMessages.some((entry) => entry.line.includes('WXYZ-1234')))
  assert.ok(privateMessages.some((entry) => entry.line.includes(`${mock.issuer}/device?user_code=WXYZ-1234`)))
  assert.ok(privateMessages.some((entry) => entry.line.includes('usr_alice_verified')))

  // File permissions must be 0600, and zero tokens/device codes may appear in store or logs.
  assert.equal(lstatSync(storePath).mode & 0o777, 0o600)
  const persisted = readFileSync(storePath, 'utf8')
  const combinedAudit = `${persisted}\n${logs.join('\n')}`
  for (const secret of [deviceCodeSecret, accessTokenSecret, refreshTokenSecret, idTokenSecret, 'WXYZ-1234']) {
    assert.ok(!combinedAudit.includes(secret), `secret must never be persisted or logged: ${secret.slice(0, 12)}`)
  }

  // Status and unlink commands operate privately.
  const statusMsgs = []
  await manager.handleLinkCommand({
    playerUuid,
    playerName: 'Alice',
    args: ['status'],
    sendPrivate: (uuid, line) => statusMsgs.push({ uuid, line })
  })
  assert.match(statusMsgs[0].line, /usr_alice_verified/)

  await manager.handleLinkCommand({
    playerUuid,
    playerName: 'Alice',
    args: ['unlink'],
    sendPrivate: () => {}
  })
  assert.equal(store.getByMcUuid(playerUuid), null)
})

test('/link rejects offline/bot UUIDs, handles cancellation race, denied/expired, and exposes bridge terminal outcomes', async (t) => {
  const key = generateRsaJwk('link-key-2')
  let nextTokenError = 'access_denied'
  const mock = await startMockIdentityServer({
    keys: [key],
    deviceHandler: (params, issuer) => {
      assert.equal(params.has('resource'), false)
      return {
        status: 200,
        body: {
          device_code: 'dc-err',
          user_code: 'ABCD-5678',
          verification_uri: `${issuer}/device`,
          expires_in: 60,
          interval: 1
        }
      }
    },
    tokenHandler: (_params, issuer) => {
      if (nextTokenError === 'success') {
        const nowSec = Math.floor(Date.now() / 1000)
        return {
          status: 200,
          body: {
            id_token: signRs256Jwt({
              privateKey: key.privateKey,
              kid: key.kid,
              payload: { iss: issuer, aud: 'coworld-minecraft-api', sub: 'usr_race', iat: nowSec, exp: nowSec + 300 }
            })
          }
        }
      }
      return { status: 400, body: { error: nextTokenError } }
    }
  })
  t.after(() => mock.close())

  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-link-err-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = createIdentityLinkStore(path.join(dir, 'links.json'))
  const manager = createDeviceLinkManager({
    issuer: mock.issuer,
    store,
    sleepFn: async () => {}
  })

  // Offline v3 UUID and bot v5 UUID are rejected even if onlineModeVerified=true.
  const offlineUuid = offlineMinecraftUuid('SpoofedPlayer')
  const botUuid = deriveBotUuid('svc_bot_1')
  for (const [badUuid, flag] of [[offlineUuid, false], [offlineUuid, true], [botUuid, true]]) {
    const msgs = []
    const rejected = await manager.handleLinkCommand({
      playerUuid: badUuid,
      playerName: 'Bad',
      onlineModeVerified: flag,
      args: [],
      sendPrivate: (_u, line) => msgs.push(line)
    })
    assert.equal(rejected.action, 'rejected')
  }

  // Cancellation before commit prevents stale flow from writing binding.
  const validUuid = '22222222-3333-4444-8555-666666666666'
  let releaseSleep
  const racingManager = createDeviceLinkManager({
    issuer: mock.issuer,
    store,
    sleepFn: () => new Promise((resolve) => { releaseSleep = resolve })
  })
  nextTokenError = 'success'
  const startedRace = await racingManager.startLink({ playerUuid: validUuid, playerName: 'Bob', onlineModeVerified: true })
  racingManager.cancelPending(validUuid)
  releaseSleep()
  assert.equal((await startedRace.pollPromise).status, 'cancelled')
  assert.equal(store.getByMcUuid(validUuid), null, 'cancelled flow must not commit binding')

  // access_denied & expired_token
  nextTokenError = 'access_denied'
  const denied = await manager.startLink({ playerUuid: validUuid, playerName: 'Bob', onlineModeVerified: true })
  assert.equal((await denied.pollPromise).status, 'denied')
  assert.equal(store.getByMcUuid(validUuid), null)

  nextTokenError = 'expired_token'
  const expired = await manager.startLink({ playerUuid: validUuid, playerName: 'Bob', onlineModeVerified: true })
  assert.equal((await expired.pollPromise).status, 'expired')
  assert.equal(store.getByMcUuid(validUuid), null)

  // Loopback bridge enforces auth and reports sanitized terminal outcome for Paper plugin delivery.
  assert.throws(() => createLinkBridgeServer({ manager, host: '0.0.0.0', bridgeToken: 'a-very-strong-bridge-token' }), /loopback/)
  const bridge = createLinkBridgeServer({ manager, host: '127.0.0.1', port: 0, bridgeToken: 'a-very-strong-bridge-token' })
  const info = await bridge.listen()
  t.after(() => bridge.close())
  const unauth = await fetch(`${info.url}/v1/device-link/status/${validUuid}`)
  assert.equal(unauth.status, 401)
  const authed = await fetch(`${info.url}/v1/device-link/status/${validUuid}`, {
    headers: { authorization: 'Bearer a-very-strong-bridge-token' }
  })
  assert.equal(authed.status, 200)
  const statusJson = await authed.json()
  assert.equal(statusJson.outcomeState, 'expired')
  assert.match(statusJson.outcomeMessage, /expired/)
})

test('online-mode proxy & firewall validation passes hardened configs and rejects bypass/offline/mismatched-secret flaws', () => {
  const strongSecret = 'f'.repeat(48)
  const rendered = renderOnlineProxyConfigs({ forwardingSecret: strongSecret })
  assert.deepEqual(validateProxyFirewallConfig({
    velocityToml: rendered.velocityToml,
    paperGlobalYml: rendered.paperGlobalYml,
    forwardingSecretFileContent: strongSecret,
    serverProperties: rendered.backendServerProperties,
    nftables: rendered.nftables
  }), { ok: true, errors: [] })

  // Actual repository nftables + proxy templates validate when secret is injected.
  const repoNft = readFileSync(path.join(SERVER_DIR, 'nftables-minecraft-api.nft'), 'utf8')
  const repoVelocity = readFileSync(path.join(SERVER_DIR, 'proxy', 'velocity.toml.template'), 'utf8')
  const repoPaperGlobal = readFileSync(path.join(SERVER_DIR, 'proxy', 'paper-global.yml.template'), 'utf8')
    .replaceAll('__VELOCITY_FORWARDING_SECRET__', strongSecret)
  assert.deepEqual(validateProxyFirewallConfig({
    velocityToml: repoVelocity,
    paperGlobalYml: repoPaperGlobal,
    forwardingSecretFileContent: strongSecret,
    serverProperties: rendered.backendServerProperties,
    nftables: repoNft
  }), { ok: true, errors: [] })

  // Reject disabled online-mode on Velocity proxy.
  const offlineVelocity = validateProxyFirewallConfig({
    velocityToml: rendered.velocityToml.replace('online-mode = true', 'online-mode = false'),
    paperGlobalYml: rendered.paperGlobalYml,
    serverProperties: rendered.backendServerProperties,
    nftables: rendered.nftables
  })
  assert.equal(offlineVelocity.ok, false)
  assert.ok(offlineVelocity.errors.some((e) => /online-mode = true/.test(e)))

  // Reject unrelated enabled:true outside proxies.velocity when velocity is disabled.
  const deceptiveYaml = `
unrelated:
  enabled: true
  online-mode: true
proxies:
  velocity:
    enabled: false
    online-mode: false
    secret: "${strongSecret}"
`
  const deceptive = validateProxyFirewallConfig({
    velocityToml: rendered.velocityToml,
    paperGlobalYml: deceptiveYaml,
    serverProperties: rendered.backendServerProperties,
    nftables: rendered.nftables
  })
  assert.equal(deceptive.ok, false)
  assert.ok(deceptive.errors.some((e) => /enabled must be true/.test(e)))

  // Reject mismatched forwarding.secret file.
  const mismatchedSecret = validateProxyFirewallConfig({
    velocityToml: rendered.velocityToml,
    paperGlobalYml: rendered.paperGlobalYml,
    forwardingSecretFileContent: 'g'.repeat(48),
    serverProperties: rendered.backendServerProperties,
    nftables: rendered.nftables
  })
  assert.equal(mismatchedSecret.ok, false)
  assert.ok(mismatchedSecret.errors.some((e) => /does not match/.test(e)))

  // Reject exposed Paper backend (0.0.0.0) and missing nftables backend port drop.
  const exposedBackend = validateProxyFirewallConfig({
    velocityToml: rendered.velocityToml,
    paperGlobalYml: rendered.paperGlobalYml,
    serverProperties: rendered.backendServerProperties.replace('server-ip=127.0.0.1', 'server-ip=0.0.0.0'),
    nftables: rendered.nftables.replace('25566, ', '')
  })
  assert.equal(exposedBackend.ok, false)
  assert.ok(exposedBackend.errors.some((e) => /loopback/.test(e)))
  assert.ok(exposedBackend.errors.some((e) => /25566/.test(e)))
})

test('separate authenticated bot ingress: JWKS RS256, Velocity forwarding enforcement, username/kind isolation, and throttling', async (t) => {
  const key1 = generateRsaJwk('bot-key-1')
  const key2 = generateRsaJwk('bot-key-2')
  const rogueKey = generateRsaJwk('bot-key-1')
  const mock = await startMockIdentityServer({ keys: [key1] })
  t.after(() => mock.close())

  const forwardingSecret = 's'.repeat(48)

  // Simulated Paper backend requiring Velocity Modern Forwarding (Login Plugin Request 0x04 -> Response 0x02).
  const backendObserved = []
  const backend = net.createServer((socket) => {
    let buf = Buffer.alloc(0)
    let state = 'handshake'
    let expectedMsgId = 77
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length > 0) {
        if (state === 'handshake') {
          const hs = parseHandshakeFrame(buf)
          if (!hs) return
          backendObserved.push({ phase: 'handshake', serverAddress: hs.serverAddress, nextState: hs.nextState })
          buf = hs.remaining
          state = 'login_start'
        } else if (state === 'login_start') {
          const pkt = readFramedPacket(buf)
          if (!pkt) return
          const nameField = decodeMcString(pkt.body, 0)
          const uuidHex = pkt.body.subarray(nameField.nextOffset, nameField.nextOffset + 16).toString('hex')
          backendObserved.push({ phase: 'login_start', username: nameField.value, uuidHex })
          buf = pkt.remaining
          state = 'velocity_response'
          socket.write(encodeLoginPluginRequest({ messageId: expectedMsgId, channel: VELOCITY_FORWARDING_CHANNEL }))
        } else if (state === 'velocity_response') {
          const pkt = readFramedPacket(buf)
          if (!pkt) return
          buf = pkt.remaining
          assert.equal(pkt.packetId, 0x02)
          const msgId = decodeVarInt(pkt.body, 0)
          assert.equal(msgId.value, expectedMsgId)
          const successful = pkt.body[msgId.nextOffset] === 1
          const fwdPayload = pkt.body.subarray(msgId.nextOffset + 1)
          const hmacOk = successful && verifyVelocityModernForwarding({ secret: forwardingSecret, payload: fwdPayload })
          backendObserved.push({ phase: 'velocity_response', hmacOk })
          state = 'play'
          // Send Login Success (0x02) with simple marker payload.
          socket.write(framePacket(0x02, Buffer.from('LOGIN_OK')))
        } else {
          return
        }
      }
    })
  })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => backend.close(resolve)))
  const backendPort = backend.address().port

  // Cannot share human online-mode port 25565, bind non-loopback backend, or omit forwardingSecret.
  assert.throws(() => createBotIngressGateway({ proxyPort: 25565, forwardingSecret }), /25565/)
  assert.throws(() => createBotIngressGateway({ backendHost: '0.0.0.0', forwardingSecret }), /loopback/)
  assert.throws(() => createBotIngressGateway({ proxyPort: 25570 }), /forwardingSecret/)

  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-bot-ingress-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const linkStore = createIdentityLinkStore(path.join(dir, 'links.json'))

  // Seed a linked human with the SAME Softmax subject to prove bot admission cannot erase human link.
  const humanUuid = '33333333-4444-4555-8666-777777777777'
  linkStore.upsert({ mcUuid: humanUuid, mcName: 'Alice', softmaxSub: 'shared_sub_1', kind: 'human', verifiedOnlineMode: true })

  const logs = []
  const verifier = createJwksVerifier({
    issuer: mock.issuer,
    audience: 'coworld-minecraft-api',
    requiredScopes: ['minecraft:bot:connect'],
    minRefreshIntervalMs: 0
  })

  const gateway = createBotIngressGateway({
    issuer: mock.issuer,
    jwksVerifier: verifier,
    controlHost: '127.0.0.1',
    controlPort: 0,
    proxyHost: '127.0.0.1',
    proxyPort: 0,
    backendHost: '127.0.0.1',
    backendPort,
    forwardingSecret,
    linkStore,
    log: (line) => logs.push(line)
  })
  const endpoints = await gateway.listen()
  t.after(() => gateway.close())

  const nowSec = Math.floor(Date.now() / 1000)
  const makeJwt = (overrides = {}, signing = key1, header = {}) => signRs256Jwt({
    privateKey: signing.privateKey,
    kid: signing.kid,
    header,
    payload: {
      iss: mock.issuer,
      aud: 'coworld-minecraft-api',
      sub: 'shared_sub_1',
      scope: 'minecraft:bot:connect',
      act: { sub: 'usr_owner_1' },
      cogent_id: 'cog_42',
      workspace_id: 'ws_42',
      iat: nowSec,
      exp: nowSec + 300,
      ...overrides
    }
  })

  // 1. Human-impersonating username (without reserved bot_ prefix) is rejected.
  const validToken = makeJwt()
  const badNameResp = await fetch(`${endpoints.controlUrl}/v1/bot/connect`, {
    method: 'POST',
    headers: { authorization: `Bearer ${validToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Alice' })
  })
  assert.equal(badNameResp.status, 400)

  // 2. Valid Cogent representation JWT with reserved bot_ username -> 200, no exported forwardingPayload,
  //    and existing human link for shared_sub_1 remains intact!
  const admitResp = await fetch(`${endpoints.controlUrl}/v1/bot/connect`, {
    method: 'POST',
    headers: { authorization: `Bearer ${validToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bot_alpha' })
  })
  assert.equal(admitResp.status, 200)
  const admission = await admitResp.json()
  assert.equal(admission.username, 'bot_alpha')
  assert.equal(admission.botUuid, deriveBotUuid('shared_sub_1'))
  assert.equal(admission.forwardingPayload, undefined, 'forwardingPayload must never be exported to clients')
  assert.equal(linkStore.getByMcUuid(humanUuid)?.softmaxSub, 'shared_sub_1', 'human binding must survive bot admission')

  // 3. Another subject cannot steal bot_alpha's username (409 Conflict).
  const otherSubToken = makeJwt({ sub: 'cogent:other_ws:bot' })
  const stealResp = await fetch(`${endpoints.controlUrl}/v1/bot/connect`, {
    method: 'POST',
    headers: { authorization: `Bearer ${otherSubToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bot_alpha' })
  })
  assert.equal(stealResp.status, 409)

  // 4. TCP login: even if the bot client sends a spoofed username/UUID in Login Start,
  //    the gateway overwrites Login Start with admitted identity AND completes Paper's
  //    Velocity Modern Forwarding HMAC challenge internally.
  const runBotTcpLogin = (serverAddress) => new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: endpoints.proxyPort }, () => {
      socket.write(encodeHandshakePacket({ protocolVersion: 775, serverAddress, serverPort: endpoints.proxyPort, nextState: 2 }))
      // Client attempts to spoof Alice's name & UUID in Login Start.
      socket.write(encodeLoginStartPacket({ username: 'Alice', uuid: humanUuid }))
    })
    const chunks = []
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      socket.end()
    })
    socket.on('close', () => resolve(Buffer.concat(chunks)))
    socket.on('error', () => resolve(Buffer.alloc(0)))
  })

  const loginResponse = await runBotTcpLogin(admission.handshakeAddress)
  const loginSuccessPkt = readFramedPacket(loginResponse)
  assert.equal(loginSuccessPkt.packetId, 0x02)
  assert.equal(loginSuccessPkt.body.toString('utf8'), 'LOGIN_OK')

  assert.equal(backendObserved[0].serverAddress, '127.0.0.1', 'ticket stripped before backend')
  assert.equal(backendObserved[1].username, 'bot_alpha', 'spoofed Login Start username overwritten with admitted bot name')
  assert.equal(backendObserved[1].uuidHex, admission.botUuid.replace(/-/g, ''), 'spoofed UUID overwritten with admitted botUuid')
  assert.equal(backendObserved[2].hmacOk, true, 'gateway answered Paper Velocity challenge with valid HMAC')

  // Replaying the same ticket is rejected before hitting backend.
  const replay = await runBotTcpLogin(admission.handshakeAddress)
  assert.equal(replay.length, 0)
  assert.equal(backendObserved.length, 3)

  // Key rotation works seamlessly.
  mock.addKey(key2)
  const rotatedJwt = makeJwt({ sub: 'svc:rotated' }, key2)
  const rotatedResp = await fetch(`${endpoints.controlUrl}/v1/bot/connect`, {
    method: 'POST',
    headers: { authorization: `Bearer ${rotatedJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({})
  })
  assert.equal(rotatedResp.status, 200)

  // Invalid JWT rejections.
  const rejectCases = [
    ['missing header', null, 401],
    ['bad signature', makeJwt({}, rogueKey), 401],
    ['wrong issuer', makeJwt({ iss: 'https://evil.example' }), 401],
    ['wrong audience', makeJwt({ aud: 'other-service' }), 401],
    ['expired token', makeJwt({ exp: nowSec - 120 }), 401],
    ['missing required scope', makeJwt({ scope: 'openid profile' }), 403],
    ['alg none attack', `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: mock.issuer, aud: 'coworld-minecraft-api', sub: 'evil', exp: nowSec + 300, scope: 'minecraft:bot:connect' })).toString('base64url')}.sig`, 401]
  ]
  for (const [label, token, expectedStatus] of rejectCases) {
    const headers = { 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    const resp = await fetch(`${endpoints.controlUrl}/v1/bot/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    })
    assert.equal(resp.status, expectedStatus, `${label} should return ${expectedStatus}`)
  }

  // JWKS failure refresh throttling: consecutive invalid calls during outage must not hammer /jwks.
  const failingMock = await startMockIdentityServer({ keys: [], failJwks: true })
  t.after(() => failingMock.close())
  const throttledVerifier = createJwksVerifier({
    issuer: failingMock.issuer,
    jwksUri: `${failingMock.issuer}/jwks`,
    minRefreshIntervalMs: 60_000
  })
  const dummyJwt = makeJwt({ iss: failingMock.issuer })
  await assert.rejects(() => throttledVerifier.verify(dummyJwt))
  await assert.rejects(() => throttledVerifier.verify(dummyJwt))
  await assert.rejects(() => throttledVerifier.verify(dummyJwt))
  assert.equal(failingMock.jwksFetches, 1, 'failed JWKS fetches must be throttled during cooldown')

  // No raw JWT leaked into logs.
  assert.ok(!logs.join('\n').includes(validToken))
})

test('AuthMe retirement gating, structural startup guard, SQLite collision check, and atomic migration with rollback', async (t) => {
  // Transition flag gating.
  const defaultMode = resolveAuthMode({})
  assert.equal(defaultMode.legacyAuthMeEnabled, true)
  assert.equal(defaultMode.authMode, 'legacy-authme')
  assert.match(defaultMode.deprecationWarning, /Phase 5B/)

  const retiredMode = resolveAuthMode({ MC_LEGACY_AUTHME: '0' })
  assert.equal(retiredMode.legacyAuthMeEnabled, false)
  assert.equal(retiredMode.authMode, 'online-proxy')
  assert.equal(retiredMode.deprecationWarning, null)

  assert.throws(() => resolveAuthMode({ MC_LEGACY_AUTHME: '1', MC_AUTH_MODE: 'online-proxy' }), /cannot be combined/)
  assert.throws(() => resolveAuthMode({ MC_LEGACY_AUTHME: '0', MC_AUTH_MODE: 'legacy-authme' }), /cannot be combined/)

  // Verify offlineMinecraftUuid matches Java's UUID.nameUUIDFromBytes("OfflinePlayer:Steve").
  assert.equal(offlineMinecraftUuid('Steve'), '5627dd98-e6be-3c21-b8a8-e92344183641')

  // Prepare temporary server directory with playerdata, advancements, stats, ops.json, and AgentBlocks placements.db.
  const serverDir = mkdtempSync(path.join(os.tmpdir(), 'mc-migrate-'))
  t.after(() => rmSync(serverDir, { recursive: true, force: true }))

  const aliceOffline = offlineMinecraftUuid('Alice')
  const aliceOnline = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const botOffline = offlineMinecraftUuid('bot_cogent')
  const botOnline = deriveBotUuid('svc_cogent_bot')

  mkdirSync(path.join(serverDir, 'world', 'playerdata'), { recursive: true })
  mkdirSync(path.join(serverDir, 'world', 'advancements'), { recursive: true })
  mkdirSync(path.join(serverDir, 'world', 'stats'), { recursive: true })
  mkdirSync(path.join(serverDir, 'plugins', 'AgentBlocks'), { recursive: true })

  writeFileSync(path.join(serverDir, 'world', 'playerdata', `${aliceOffline}.dat`), 'ALICE_NBT_DATA')
  writeFileSync(path.join(serverDir, 'world', 'advancements', `${aliceOffline}.json`), '{"adv":true}')
  writeFileSync(path.join(serverDir, 'world', 'stats', `${aliceOffline}.json`), '{"stats":1}')
  writeFileSync(path.join(serverDir, 'world', 'playerdata', `${botOffline}.dat`), 'BOT_NBT_DATA')
  writeFileSync(path.join(serverDir, 'ops.json'), JSON.stringify([{ uuid: aliceOffline, name: 'Alice', level: 4 }]))

  const dbPath = path.join(serverDir, 'plugins', 'AgentBlocks', 'placements.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE placements(world TEXT,x INT,y INT,z INT,cx INT,cz INT,player TEXT,uuid TEXT,is_agent INT,block TEXT,ts INT,PRIMARY KEY(world,x,y,z));
    CREATE TABLE agents(uuid TEXT PRIMARY KEY,name TEXT NOT NULL,ts INT NOT NULL);
  `)
  db.prepare('INSERT INTO agents VALUES(?,?,?)').run(botOffline, 'bot_cogent', 1700000000)
  db.prepare('INSERT INTO placements VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('world', 1, 64, 2, 0, 0, 'bot_cogent', botOffline, 1, 'minecraft:oak_planks', 1700000000)
  db.close()

  const mappings = [
    { username: 'Alice', kind: 'human', targetUuid: aliceOnline, softmaxSub: 'usr_alice' },
    { username: 'bot_cogent', kind: 'bot', softmaxSub: 'svc_cogent_bot' }
  ]

  // Dry run leaves disk untouched.
  const dry = await applyAuthMeMigration({ serverDir, mappings, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.movedFiles.length, 4)
  assert.equal(existsSync(path.join(serverDir, 'world', 'playerdata', `${aliceOffline}.dat`)), true)
  assert.equal(existsSync(path.join(serverDir, 'world', 'playerdata', `${aliceOnline}.dat`)), false)

  // Mapping chain collision (targetUuid == another entry's sourceUuid) is rejected.
  await assert.rejects(
    () => planAuthMeMigration({
      serverDir,
      mappings: [
        { username: 'Alice', kind: 'human', targetUuid: botOffline, softmaxSub: 'usr_1' },
        { username: 'bot_cogent', kind: 'bot', softmaxSub: 'svc_2' }
      ]
    }),
    /chain collision/
  )

  // SQLite target UUID collision is caught during preflight without mutating disk.
  const collisionDb = new DatabaseSync(dbPath)
  collisionDb.prepare('INSERT INTO agents VALUES(?,?,?)').run(botOnline, 'existing_target', 1700000000)
  collisionDb.close()
  const sqlConflictPlan = await planAuthMeMigration({ serverDir, mappings })
  assert.equal(sqlConflictPlan.ok, false)
  assert.ok(sqlConflictPlan.conflicts.some((c) => /AgentBlocks agents table/.test(c)))
  // Remove synthetic collision row so migration can proceed.
  const cleanDb = new DatabaseSync(dbPath)
  cleanDb.prepare('DELETE FROM agents WHERE uuid = ?').run(botOnline)
  cleanDb.close()

  // Apply migrates files, ops.json, SQLite placements.db, and writes 0600 identity bindings.
  const applied = await applyAuthMeMigration({ serverDir, mappings, dryRun: false })
  assert.equal(applied.dryRun, false)
  assert.equal(applied.movedFiles.length, 4)
  assert.equal(applied.identityBindingsWritten, 2)
  assert.equal(readFileSync(path.join(serverDir, 'world', 'playerdata', `${aliceOnline}.dat`), 'utf8'), 'ALICE_NBT_DATA')
  assert.equal(readFileSync(path.join(serverDir, 'world', 'playerdata', `${botOnline}.dat`), 'utf8'), 'BOT_NBT_DATA')
  assert.equal(existsSync(path.join(serverDir, 'world', 'playerdata', `${aliceOffline}.dat`)), false)

  const ops = JSON.parse(readFileSync(path.join(serverDir, 'ops.json'), 'utf8'))
  assert.equal(ops[0].uuid, aliceOnline)

  const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal(verifyDb.prepare('SELECT uuid FROM agents WHERE name = ?').get('bot_cogent').uuid, botOnline)
  assert.equal(verifyDb.prepare('SELECT uuid FROM placements WHERE player = ?').get('bot_cogent').uuid, botOnline)
  verifyDb.close()

  const store = createIdentityLinkStore(applied.identityStorePath)
  assert.equal(store.getByMcUuid(aliceOnline).softmaxSub, 'usr_alice')
  assert.equal(store.getByMcUuid(aliceOnline).migratedFromOfflineUuid, aliceOffline)
  assert.equal(store.getByMcUuid(botOnline).softmaxSub, 'svc_cogent_bot')
  assert.equal(lstatSync(applied.identityStorePath).mode & 0o777, 0o600)

  // Verify server/start.sh fail-closed startup guards.
  const guardDir = mkdtempSync(path.join(os.tmpdir(), 'mc-start-guard-'))
  t.after(() => rmSync(guardDir, { recursive: true, force: true }))
  mkdirSync(path.join(guardDir, 'plugins'), { recursive: true })
  mkdirSync(path.join(guardDir, 'identity'), { recursive: true })
  writeFileSync(path.join(guardDir, 'start.sh'), readFileSync(path.join(SERVER_DIR, 'start.sh')))
  chmodSync(path.join(guardDir, 'start.sh'), 0o755)
  writeFileSync(path.join(guardDir, 'identity', 'proxy-firewall.mjs'), readFileSync(path.join(SERVER_DIR, 'identity', 'proxy-firewall.mjs')))
  writeFileSync(path.join(guardDir, 'server.properties'), 'server-port=25566\nonline-mode=false\n')

  // Legacy mode without AuthMe.jar must fail closed.
  assert.throws(
    () => execFileSync('bash', [path.join(guardDir, 'start.sh')], {
      cwd: guardDir,
      env: { PATH: process.env.PATH, MC_LEGACY_AUTHME: '1', MC_AUTH_MODE: 'legacy-authme' },
      stdio: 'pipe'
    }),
    (error) => /without plugins\/AuthMe\.jar/.test(error.stderr.toString())
  )

  // Contradictory flags must fail closed.
  assert.throws(
    () => execFileSync('bash', [path.join(guardDir, 'start.sh')], {
      cwd: guardDir,
      env: { PATH: process.env.PATH, MC_LEGACY_AUTHME: '0', MC_AUTH_MODE: 'legacy-authme' },
      stdio: 'pipe'
    }),
    (error) => /Contradictory config/.test(error.stderr.toString())
  )

  // online-proxy with AuthMe.jar present must fail closed.
  writeFileSync(path.join(guardDir, 'plugins', 'AuthMe.jar'), 'stub')
  assert.throws(
    () => execFileSync('bash', [path.join(guardDir, 'start.sh')], {
      cwd: guardDir,
      env: { PATH: process.env.PATH, MC_LEGACY_AUTHME: '0', MC_AUTH_MODE: 'online-proxy' },
      stdio: 'pipe'
    }),
    (error) => /while legacy plugins\/AuthMe\.jar is installed/.test(error.stderr.toString())
  )

  // online-proxy without valid paper-global.yml/velocity.toml must fail closed via structural validator.
  rmSync(path.join(guardDir, 'plugins', 'AuthMe.jar'))
  assert.throws(
    () => execFileSync('bash', [path.join(guardDir, 'start.sh')], {
      cwd: guardDir,
      env: { PATH: process.env.PATH, MC_LEGACY_AUTHME: '0', MC_AUTH_MODE: 'online-proxy' },
      stdio: 'pipe'
    }),
    (error) => /Missing .*paper-global\.yml/.test(error.stderr.toString())
  )
})
