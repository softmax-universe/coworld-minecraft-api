#!/usr/bin/env node
// Online-mode Velocity proxy + Paper backend + nftables firewall config generator & validator.
//
// Enforces the Phase 4B security boundary:
// 1. Human-facing Minecraft ingress ALWAYS runs with online-mode = true.
// 2. Velocity forwards verified player identities using modern forwarding (HMAC-SHA256).
// 3. Paper backend binds strictly to loopback (127.0.0.1) on a dedicated internal port.
// 4. nftables drops non-loopback traffic to the Paper backend port, RCON, and loopback bridges.
// 5. CLI `--validate-server-dir <dir>` can be invoked directly by server/start.sh to fail closed.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PLACEHOLDER_SECRETS = new Set([
  '',
  'changeme',
  'replace-me',
  '__velocity_forwarding_secret__',
  'secret'
])

export function isStrongForwardingSecret (secret) {
  if (typeof secret !== 'string') return false
  const trimmed = secret.trim()
  if (trimmed.length < 32) return false
  if (PLACEHOLDER_SECRETS.has(trimmed.toLowerCase())) return false
  if (trimmed.includes('__') || /\s/.test(trimmed)) return false
  return true
}

function parseProperties (text) {
  const map = new Map()
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    map.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
  }
  return map
}

function extractVelocityPort (velocityToml) {
  const match = /^\s*bind\s*=\s*"[^"]*:(\d+)"/m.exec(velocityToml)
  return match ? Number(match[1]) : null
}

/**
 * Structurally parse `proxies.velocity.{enabled,online-mode,secret}` from Paper's paper-global.yml.
 * Never matches unrelated `enabled:` or `online-mode:` keys outside `proxies.velocity`.
 */
export function extractPaperVelocityBlock (paperGlobalYml) {
  const lines = String(paperGlobalYml || '').split('\n')
  let inProxies = false
  let proxiesIndent = -1
  let inVelocity = false
  let velocityIndent = -1
  const fields = {}

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue
    const indent = rawLine.match(/^(\s*)/)[1].length
    const trimmed = rawLine.trim()

    if (!inProxies) {
      if (/^proxies:\s*$/.test(trimmed)) {
        inProxies = true
        proxiesIndent = indent
      }
      continue
    }

    if (indent <= proxiesIndent) {
      inProxies = false
      inVelocity = false
      continue
    }

    if (!inVelocity) {
      if (/^velocity:\s*$/.test(trimmed)) {
        inVelocity = true
        velocityIndent = indent
      }
      continue
    }

    if (indent <= velocityIndent) {
      inVelocity = false
      continue
    }

    const match = /^([a-zA-Z0-9_-]+):\s*(.*?)\s*$/.exec(trimmed)
    if (match) {
      fields[match[1]] = match[2].replace(/^['"]|['"]$/g, '')
    }
  }
  return Object.keys(fields).length > 0 ? fields : null
}

function nftDropsNonLoopbackPort (nftables, port) {
  const escaped = String(port)
  const singlePort = new RegExp(`iifname\\s*!=\\s*"lo"\\s+tcp\\s+dport\\s+${escaped}\\s+drop`)
  if (singlePort.test(nftables)) return true
  const setPort = new RegExp(`iifname\\s*!=\\s*"lo"\\s+tcp\\s+dport\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}\\s+drop`)
  return setPort.test(nftables)
}

/**
 * Render hardened online-mode Velocity + Paper backend + nftables configs.
 */
export function renderOnlineProxyConfigs ({
  forwardingSecret,
  humanPort = 25565,
  backendPort = 25566,
  botIngressPort = 25570,
  rconPort = 25575,
  craftmaxAdapterPort = 25680,
  craftmaxGatewayPort = 25681,
  identityLinkBridgePort = 25682
}) {
  if (!isStrongForwardingSecret(forwardingSecret)) {
    throw new Error('forwardingSecret must be at least 32 non-whitespace characters and not a placeholder')
  }
  if (humanPort === backendPort) {
    throw new Error('humanPort and backendPort must be distinct')
  }
  if (botIngressPort === humanPort || botIngressPort === backendPort) {
    throw new Error('botIngressPort must be distinct from humanPort and backendPort')
  }

  const velocityToml = [
    '# Velocity online-mode proxy for human players (Phase 4B).',
    'config-version = "2.7"',
    `bind = "0.0.0.0:${humanPort}"`,
    'motd = "Softmax minecraft-api | Online Mode | Run /link to connect Softmax Identity"',
    'show-max-players = 32',
    'online-mode = true',
    'force-key-authentication = true',
    'prevent-client-proxy-connections = false',
    'player-info-forwarding-mode = "modern"',
    'forwarding-secret-file = "forwarding.secret"',
    '',
    '[servers]',
    `main = "127.0.0.1:${backendPort}"`,
    'try = ["main"]',
    ''
  ].join('\n')

  const paperGlobalYml = [
    '# Paper backend configuration behind the online-mode Velocity proxy.',
    'proxies:',
    '  velocity:',
    '    enabled: true',
    '    online-mode: true',
    `    secret: "${forwardingSecret}"`,
    ''
  ].join('\n')

  const backendServerProperties = [
    'server-ip=127.0.0.1',
    `server-port=${backendPort}`,
    '# Paper requires online-mode=false ONLY when isolated on loopback behind Velocity modern forwarding.',
    'online-mode=false',
    'enforce-secure-profile=true',
    'enable-rcon=true',
    `rcon.port=${rconPort}`,
    ''
  ].join('\n')

  const nftables = [
    'table inet minecraft_api',
    'delete table inet minecraft_api',
    'table inet minecraft_api {',
    '  chain input {',
    '    type filter hook input priority 0; policy accept;',
    `    iifname != "lo" tcp dport { ${backendPort}, ${rconPort}, ${craftmaxAdapterPort}, ${identityLinkBridgePort} } drop`,
    `    iifname != { "lo", "tailscale0" } tcp dport ${craftmaxGatewayPort} drop`,
    '  }',
    '  chain prerouting {',
    '    type nat hook prerouting priority dstnat; policy accept;',
    `    iifname != "tailscale0" tcp dport 443 redirect to :${botIngressPort}`,
    '  }',
    '}',
    ''
  ].join('\n')

  return { velocityToml, paperGlobalYml, backendServerProperties, nftables }
}

/**
 * Validate online-mode proxy, Paper backend, forwarding secret match, and nftables firewall configuration.
 * Fails closed on any misconfiguration that could allow direct backend bypass or offline spoofing.
 */
export function validateProxyFirewallConfig ({
  velocityToml = null,
  paperGlobalYml = null,
  forwardingSecretFileContent = null,
  serverProperties,
  nftables = null,
  rconPort = 25575,
  craftmaxAdapterPort = 25680,
  identityLinkBridgePort = 25682
}) {
  const errors = []
  const props = parseProperties(serverProperties)
  const backendPort = Number(props.get('server-port') || 25565)
  const serverIp = props.get('server-ip') || ''
  const paperOnlineMode = props.get('online-mode')
  const enforceSecureProfile = props.get('enforce-secure-profile')

  if (nftables !== null) {
    if (!nftDropsNonLoopbackPort(nftables, rconPort)) {
      errors.push(`nftables must drop non-loopback traffic to RCON port ${rconPort}`)
    }
    if (!nftDropsNonLoopbackPort(nftables, craftmaxAdapterPort)) {
      errors.push(`nftables must drop non-loopback traffic to CraftMax adapter port ${craftmaxAdapterPort}`)
    }
    if (!nftDropsNonLoopbackPort(nftables, identityLinkBridgePort)) {
      errors.push(`nftables must drop non-loopback traffic to Identity link bridge port ${identityLinkBridgePort}`)
    }
  }

  if (velocityToml !== null) {
    if (!/^\s*online-mode\s*=\s*true\b/m.test(velocityToml)) {
      errors.push('Velocity proxy must enforce online-mode = true for human ingress')
    }
    if (!/^\s*player-info-forwarding-mode\s*=\s*"modern"/m.test(velocityToml)) {
      errors.push('Velocity proxy must use player-info-forwarding-mode = "modern"')
    }
    const velocityPort = extractVelocityPort(velocityToml)
    if (!velocityPort) {
      errors.push('Velocity proxy bind port could not be parsed')
    } else if (velocityPort === backendPort) {
      errors.push(`Paper backend port (${backendPort}) must differ from Velocity proxy port (${velocityPort})`)
    }

    if (serverIp !== '127.0.0.1' && serverIp !== '::1') {
      errors.push(`Paper backend server-ip must be loopback (127.0.0.1 or ::1); got "${serverIp || '(unset/wildcard)'}"`)
    }
    if (nftables !== null && !nftDropsNonLoopbackPort(nftables, backendPort)) {
      errors.push(`nftables must drop non-loopback traffic to Paper backend port ${backendPort} to prevent direct proxy bypass`)
    }

    const velocityBlock = extractPaperVelocityBlock(paperGlobalYml)
    if (!velocityBlock) {
      errors.push('paper-global.yml must configure proxies.velocity')
    } else {
      if (velocityBlock.enabled !== 'true') {
        errors.push('paper-global.yml proxies.velocity.enabled must be true')
      }
      if (velocityBlock['online-mode'] !== 'true') {
        errors.push('paper-global.yml proxies.velocity.online-mode must be true')
      }
      if (!isStrongForwardingSecret(velocityBlock.secret)) {
        errors.push('paper-global.yml proxies.velocity.secret must be a strong >=32-char secret')
      } else if (forwardingSecretFileContent !== null && velocityBlock.secret !== forwardingSecretFileContent.trim()) {
        errors.push('paper-global.yml proxies.velocity.secret does not match Velocity forwarding.secret')
      }
    }
  } else {
    // Standalone Paper (no Velocity proxy): Paper itself must run in online-mode=true.
    if (paperOnlineMode !== 'true') {
      errors.push('Standalone Paper server without Velocity proxy must set online-mode=true')
    }
    if (enforceSecureProfile !== 'true') {
      errors.push('Standalone Paper server must set enforce-secure-profile=true')
    }
  }

  return { ok: errors.length === 0, errors }
}

// ---- CLI entrypoint for startup verification (used by server/start.sh) ----
function runCli () {
  const args = process.argv.slice(2)
  const flag = (name) => {
    const idx = args.indexOf(name)
    return idx >= 0 ? args[idx + 1] : null
  }
  const serverDir = flag('--validate-server-dir')
  const mode = flag('--mode') || 'online-proxy'
  if (!serverDir) {
    console.error('Usage: proxy-firewall.mjs --validate-server-dir <dir> --mode <online-proxy|online>')
    process.exit(1)
  }

  const propsPath = path.join(serverDir, 'server.properties')
  if (!existsSync(propsPath)) {
    console.error(`Missing ${propsPath}`)
    process.exit(1)
  }
  const serverProperties = readFileSync(propsPath, 'utf8')
  const nftPath = flag('--nftables') || (existsSync('/etc/nftables/minecraft-api.nft') ? '/etc/nftables/minecraft-api.nft' : null)
  const nftables = nftPath && existsSync(nftPath) ? readFileSync(nftPath, 'utf8') : null

  if (mode === 'online') {
    const result = validateProxyFirewallConfig({ serverProperties, nftables })
    if (!result.ok) {
      for (const err of result.errors) console.error(`ERROR: ${err}`)
      process.exit(1)
    }
    process.exit(0)
  }

  const paperGlobalPath = path.join(serverDir, 'config', 'paper-global.yml')
  const velocityTomlPath = flag('--velocity-toml') || path.join(serverDir, 'proxy', 'velocity.toml')
  const secretPath = flag('--forwarding-secret') || path.join(serverDir, 'proxy', 'forwarding.secret')

  if (!existsSync(paperGlobalPath)) {
    console.error(`ERROR: Missing ${paperGlobalPath} in online-proxy mode`)
    process.exit(1)
  }
  if (!existsSync(velocityTomlPath)) {
    console.error(`ERROR: Missing ${velocityTomlPath} in online-proxy mode`)
    process.exit(1)
  }

  const result = validateProxyFirewallConfig({
    velocityToml: readFileSync(velocityTomlPath, 'utf8'),
    paperGlobalYml: readFileSync(paperGlobalPath, 'utf8'),
    forwardingSecretFileContent: existsSync(secretPath) ? readFileSync(secretPath, 'utf8') : null,
    serverProperties,
    nftables
  })
  if (!result.ok) {
    for (const err of result.errors) console.error(`ERROR: ${err}`)
    process.exit(1)
  }
  process.exit(0)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
