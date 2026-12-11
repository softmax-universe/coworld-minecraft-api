#!/usr/bin/env node
// Daemon entrypoint running the loopback `/link` RFC 8628 bridge and the separate
// authenticated Cogent/agent Bot Ingress Gateway alongside Paper + Velocity.
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_BOT_INGRESS_AUDIENCE,
  DEFAULT_BOT_INGRESS_SCOPE,
  createBotIngressGateway
} from './bot-ingress.mjs'
import {
  createDeviceLinkManager,
  createIdentityLinkStore,
  createLinkBridgeServer
} from './device-link.mjs'
import { DEFAULT_IDENTITY_ISSUER } from './jwks.mjs'
import { isStrongForwardingSecret } from './proxy-firewall.mjs'

function ensureSecretFile (filePath, bytes = 32) {
  if (existsSync(filePath)) {
    const value = readFileSync(filePath, 'utf8').trim()
    if (value.length >= 16) return value
  }
  mkdirSync(path.dirname(filePath), { recursive: true })
  const generated = randomBytes(bytes).toString('base64url')
  writeFileSync(filePath, `${generated}\n`, { mode: 0o600 })
  chmodSync(filePath, 0o600)
  return generated
}

async function main () {
  const env = process.env
  const issuer = env.SOFTMAX_IDENTITY_ISSUER || DEFAULT_IDENTITY_ISSUER
  const jwksUri = env.SOFTMAX_IDENTITY_JWKS_URI || null
  const clientId = env.SOFTMAX_IDENTITY_CLIENT_ID || 'coworld-minecraft-api'
  const audience = env.SOFTMAX_IDENTITY_AUDIENCE || DEFAULT_BOT_INGRESS_AUDIENCE
  const resource = env.SOFTMAX_IDENTITY_RESOURCE?.trim() || null
  const botScopes = (env.SOFTMAX_BOT_REQUIRED_SCOPES || DEFAULT_BOT_INGRESS_SCOPE)
    .split(/[\s,]+/)
    .filter(Boolean)

  const stateDir = env.MC_IDENTITY_STATE_DIR || '/opt/minecraft-api/identity'
  const storePath = env.MC_IDENTITY_LINKS_PATH || path.join(stateDir, 'identity-links.json')
  const bridgeTokenPath = env.MC_LINK_BRIDGE_TOKEN_FILE || path.join(stateDir, 'bridge.token')
  const forwardingSecretPath = env.MC_VELOCITY_FORWARDING_SECRET_FILE || '/opt/minecraft-api/proxy/forwarding.secret'
  if (!existsSync(forwardingSecretPath)) {
    throw new Error(`Velocity forwarding secret file not found at ${forwardingSecretPath}`)
  }
  const forwardingSecret = readFileSync(forwardingSecretPath, 'utf8').trim()
  if (!isStrongForwardingSecret(forwardingSecret)) {
    throw new Error(`Velocity forwarding secret at ${forwardingSecretPath} must be >= 32 non-placeholder characters`)
  }

  const log = (message) => console.error(`${new Date().toISOString()} [mc-identity] ${message}`)
  const store = createIdentityLinkStore(storePath)
  const bridgeToken = ensureSecretFile(bridgeTokenPath)

  const linkManager = createDeviceLinkManager({
    issuer,
    jwksUri,
    clientId,
    audience,
    resource,
    store,
    log
  })
  const linkBridge = createLinkBridgeServer({
    manager: linkManager,
    host: '127.0.0.1',
    port: Number(env.MC_LINK_BRIDGE_PORT || 25682),
    bridgeToken
  })

  const botIngress = createBotIngressGateway({
    issuer,
    jwksUri,
    audience,
    requiredScopes: botScopes,
    controlHost: env.MC_BOT_CONTROL_HOST || '127.0.0.1',
    controlPort: Number(env.MC_BOT_CONTROL_PORT || 25571),
    proxyHost: env.MC_BOT_INGRESS_HOST || '0.0.0.0',
    proxyPort: Number(env.MC_BOT_INGRESS_PORT || 25570),
    backendHost: '127.0.0.1',
    backendPort: Number(env.MC_BACKEND_PORT || 25566),
    forwardingSecret,
    linkStore: store,
    log
  })

  const bridgeInfo = await linkBridge.listen()
  const botInfo = await botIngress.listen()
  log(`link bridge listening on ${bridgeInfo.url}; bot ingress control=${botInfo.controlUrl} proxy=${botInfo.proxyHost}:${botInfo.proxyPort}`)

  const shutdown = async (signal) => {
    log(`received ${signal}, shutting down`)
    await Promise.allSettled([linkBridge.close(), botIngress.close()])
    process.exit(0)
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch((error) => {
  console.error(`[mc-identity] fatal: ${error?.message || error}`)
  process.exit(1)
})
