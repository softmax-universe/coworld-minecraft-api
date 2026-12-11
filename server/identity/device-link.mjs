// RFC 8628 Device Authorization Grant (/link) for binding verified online-mode
// Minecraft player UUIDs to Softmax identity.softmax.com subjects (sub).
//
// Security invariants:
// - Verification codes and URLs are delivered ONLY to the requesting player privately.
// - Raw device_code, access_token, id_token, and refresh_token values are never logged or persisted.
// - Only verified online-mode (Mojang v4) UUIDs may be linked via /link.
// - Human and bot bindings are strictly isolated so bot admission can never erase a human link.
// - Cancelled/superseded flows check a per-UUID generation token before committing to storage.
// - The local HTTP bridge for the Paper plugin binds strictly to loopback with a bearer token.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {
  DEFAULT_IDENTITY_ISSUER,
  createJwksVerifier,
  discoverOidcConfig,
  normalizeIssuer,
  normalizeUuid,
  uuidVersion
} from './jwks.mjs'

export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
const VALID_KINDS = new Set(['human', 'bot'])

const defaultSleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve()
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  const onAbort = () => {
    clearTimeout(timer)
    resolve()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
})

function isAllowedVerificationUri (rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return true
  return false
}

function buildVerificationUriComplete (verificationUri, verificationUriComplete, userCode) {
  if (verificationUriComplete && isAllowedVerificationUri(verificationUriComplete)) {
    return verificationUriComplete
  }
  const url = new URL(verificationUri)
  url.searchParams.set('user_code', userCode)
  return url.toString()
}

function constantTimeBearerMatch (headerValue, expectedToken) {
  if (typeof headerValue !== 'string' || !expectedToken) return false
  const prefix = 'Bearer '
  if (!headerValue.startsWith(prefix)) return false
  const provided = Buffer.from(headerValue.slice(prefix.length), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (provided.length !== expected.length) return false
  return timingSafeEqual(provided, expected)
}

/**
 * Atomic JSON store for verified Minecraft UUID <-> Softmax Identity sub bindings.
 * Separates human and bot bindings (prohibiting cross-kind replacement) and enforces
 * persistent bot username ownership. Stores zero OAuth tokens; file mode is 0600.
 */
export function createIdentityLinkStore (filePath) {
  const load = () => {
    if (!existsSync(filePath)) return { schemaVersion: '1.0.0', bindings: [] }
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    const bindings = Array.isArray(raw?.bindings) ? raw.bindings : []
    return { schemaVersion: '1.0.0', bindings }
  }

  const save = (state) => {
    const dir = path.dirname(filePath)
    mkdirSync(dir, { recursive: true })
    const tmp = path.join(dir, `.${path.basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`)
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, filePath)
  }

  const checkUpsertConflict = (state, { mcUuid, mcName, softmaxSub, kind = 'human', allowRebind = false }) => {
    const normalizedUuid = normalizeUuid(mcUuid)
    if (!VALID_KINDS.has(kind)) return `invalid binding kind "${kind}"`
    if (typeof softmaxSub !== 'string' || !softmaxSub.trim()) return 'softmaxSub must be a non-empty string'
    const trimmedSub = softmaxSub.trim()

    const existingByUuid = state.bindings.find((entry) => entry.mcUuid === normalizedUuid)
    if (existingByUuid) {
      if (existingByUuid.kind !== kind) {
        return `Minecraft UUID ${normalizedUuid} belongs to a ${existingByUuid.kind} binding and cannot be replaced by ${kind}`
      }
      if (existingByUuid.softmaxSub !== trimmedSub && !allowRebind) {
        return 'Minecraft UUID is already linked to a different Softmax account; unlink first'
      }
    }

    // Subject uniqueness is scoped per kind so a bot token sharing a human's subject
    // can never silently overwrite or delete the human's verified link.
    const existingBySubSameKind = state.bindings.find((entry) => entry.kind === kind && entry.softmaxSub === trimmedSub)
    if (existingBySubSameKind && existingBySubSameKind.mcUuid !== normalizedUuid && !allowRebind) {
      return `Softmax account is already linked to a different ${kind} Minecraft UUID; unlink first`
    }

    // Enforce unique persistent username ownership across all bindings for bots.
    if (mcName) {
      const lowered = String(mcName).toLowerCase()
      const existingByName = state.bindings.find((entry) =>
        entry.mcName && entry.mcName.toLowerCase() === lowered && entry.mcUuid !== normalizedUuid
      )
      if (existingByName && (kind === 'bot' || existingByName.kind === 'bot')) {
        return `Username "${mcName}" is already owned by another account`
      }
    }

    return null
  }

  return {
    filePath,
    list () {
      return load().bindings
    },
    getByMcUuid (mcUuid) {
      const normalized = normalizeUuid(mcUuid)
      return load().bindings.find((entry) => entry.mcUuid === normalized) ?? null
    },
    getBySoftmaxSub (softmaxSub, kind = null) {
      return load().bindings.find((entry) =>
        entry.softmaxSub === softmaxSub && (kind === null || entry.kind === kind)
      ) ?? null
    },
    getByMcName (mcName) {
      const lowered = String(mcName || '').toLowerCase()
      return load().bindings.find((entry) => entry.mcName && entry.mcName.toLowerCase() === lowered) ?? null
    },
    checkConflict (candidate) {
      return checkUpsertConflict(load(), candidate)
    },
    upsert ({
      mcUuid,
      mcName,
      softmaxSub,
      issuer = DEFAULT_IDENTITY_ISSUER,
      kind = 'human',
      verifiedOnlineMode = true,
      migratedFromOfflineUuid = null,
      allowRebind = false,
      linkedAt = new Date().toISOString()
    }) {
      const normalizedUuid = normalizeUuid(mcUuid)
      const state = load()
      const conflict = checkUpsertConflict(state, { mcUuid: normalizedUuid, mcName, softmaxSub, kind, allowRebind })
      if (conflict) throw new Error(conflict)
      const trimmedSub = softmaxSub.trim()

      const record = {
        mcUuid: normalizedUuid,
        mcName: String(mcName || ''),
        softmaxSub: trimmedSub,
        issuer: normalizeIssuer(issuer),
        kind,
        verifiedOnlineMode: Boolean(verifiedOnlineMode),
        ...(migratedFromOfflineUuid ? { migratedFromOfflineUuid: normalizeUuid(migratedFromOfflineUuid) } : {}),
        linkedAt
      }
      state.bindings = state.bindings.filter((entry) =>
        entry.mcUuid !== normalizedUuid && !(entry.kind === kind && entry.softmaxSub === trimmedSub)
      )
      state.bindings.push(record)
      state.bindings.sort((a, b) => a.mcUuid.localeCompare(b.mcUuid))
      save(state)
      return record
    },
    unlinkByMcUuid (mcUuid) {
      const normalized = normalizeUuid(mcUuid)
      const state = load()
      const before = state.bindings.length
      state.bindings = state.bindings.filter((entry) => entry.mcUuid !== normalized)
      if (state.bindings.length === before) return false
      save(state)
      return true
    }
  }
}

/**
 * Create the RFC 8628 Device Authorization Grant manager for `/link`.
 */
export function createDeviceLinkManager ({
  issuer = DEFAULT_IDENTITY_ISSUER,
  clientId = 'coworld-minecraft-api',
  audience = null,
  resource = null,
  scope = 'openid profile',
  store,
  jwksVerifier = null,
  deviceAuthorizationEndpoint = null,
  tokenEndpoint = null,
  jwksUri = null,
  fetcher = fetch,
  sleepFn = defaultSleep,
  now = () => Date.now(),
  log = () => {},
  timeoutMs = 15_000,
  minIntervalSeconds = 1,
  maxExpiresInSeconds = 1800
} = {}) {
  if (!store) throw new Error('store is required')
  const normalizedIssuer = normalizeIssuer(issuer)
  const verifier = jwksVerifier ?? createJwksVerifier({
    issuer: normalizedIssuer,
    jwksUri,
    audience: audience ?? clientId,
    fetcher,
    now,
    timeoutMs
  })

  let endpoints = (deviceAuthorizationEndpoint && tokenEndpoint)
    ? { deviceAuthorizationEndpoint, tokenEndpoint }
    : null
  const pendingByUuid = new Map()
  const generationByUuid = new Map()
  const lastOutcomeByUuid = new Map()

  function bumpGeneration (normalizedUuid) {
    const next = (generationByUuid.get(normalizedUuid) ?? 0) + 1
    generationByUuid.set(normalizedUuid, next)
    return next
  }

  async function resolveEndpoints () {
    if (endpoints) return endpoints
    try {
      const discovered = await discoverOidcConfig(normalizedIssuer, { fetcher, timeoutMs })
      endpoints = {
        deviceAuthorizationEndpoint: deviceAuthorizationEndpoint || discovered.deviceAuthorizationEndpoint,
        tokenEndpoint: tokenEndpoint || discovered.tokenEndpoint
      }
    } catch {
      endpoints = {
        deviceAuthorizationEndpoint: deviceAuthorizationEndpoint || `${normalizedIssuer}/device/authorize`,
        tokenEndpoint: tokenEndpoint || `${normalizedIssuer}/token`
      }
    }
    return endpoints
  }

  function cancelPending (mcUuid) {
    const normalized = normalizeUuid(mcUuid)
    bumpGeneration(normalized)
    const active = pendingByUuid.get(normalized)
    if (!active) return false
    active.controller.abort()
    pendingByUuid.delete(normalized)
    return true
  }

  function recordOutcome (normalizedUuid, state, message) {
    lastOutcomeByUuid.set(normalizedUuid, {
      state,
      message,
      updatedAt: new Date(now()).toISOString()
    })
  }

  /**
   * Start an RFC 8628 Device Code authorization flow for a verified online-mode player.
   */
  async function startLink ({ playerUuid, playerName, onlineModeVerified = true }) {
    if (!onlineModeVerified) {
      throw new Error('Cannot run /link for an unverified offline-mode player; online-mode proxy is required')
    }
    const normalizedUuid = normalizeUuid(playerUuid)
    if (uuidVersion(normalizedUuid) !== 4) {
      throw new Error('Cannot run /link for a non-Mojang (offline or bot) UUID; verified online-mode v4 UUID is required')
    }

    // Reserve a new generation BEFORE the first await so concurrent /link or /link unlink
    // calls invalidate stale in-flight requests cleanly.
    const existing = pendingByUuid.get(normalizedUuid)
    if (existing) {
      existing.controller.abort()
      pendingByUuid.delete(normalizedUuid)
    }
    const myGeneration = bumpGeneration(normalizedUuid)
    const controller = new AbortController()
    const placeholder = { playerUuid: normalizedUuid, generation: myGeneration, controller }
    pendingByUuid.set(normalizedUuid, placeholder)
    lastOutcomeByUuid.delete(normalizedUuid)

    let authData
    let tokUrl
    try {
      const resolved = await resolveEndpoints()
      tokUrl = resolved.tokenEndpoint
      if (generationByUuid.get(normalizedUuid) !== myGeneration || controller.signal.aborted) {
        throw new Error('Link request was superseded or cancelled')
      }
      const body = new URLSearchParams({ client_id: clientId, scope })
      if (typeof resource === 'string' && resource.trim()) {
        body.set('resource', resource.trim())
      }
      const response = await fetcher(resolved.deviceAuthorizationEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json'
        },
        body: body.toString(),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
      })
      if (!response.ok) {
        throw new Error(`Device authorization failed with HTTP ${response.status}`)
      }
      authData = await response.json()
    } catch (error) {
      if (pendingByUuid.get(normalizedUuid) === placeholder) pendingByUuid.delete(normalizedUuid)
      throw error
    }

    if (generationByUuid.get(normalizedUuid) !== myGeneration || controller.signal.aborted) {
      if (pendingByUuid.get(normalizedUuid) === placeholder) pendingByUuid.delete(normalizedUuid)
      throw new Error('Link request was superseded or cancelled')
    }

    const deviceCode = typeof authData?.device_code === 'string' ? authData.device_code.trim() : ''
    const userCode = typeof authData?.user_code === 'string' ? authData.user_code.trim() : ''
    const verificationUri = typeof authData?.verification_uri === 'string' ? authData.verification_uri.trim() : ''
    if (!deviceCode || !userCode || !verificationUri || !isAllowedVerificationUri(verificationUri)) {
      if (pendingByUuid.get(normalizedUuid) === placeholder) pendingByUuid.delete(normalizedUuid)
      throw new Error('Device authorization server returned an invalid RFC 8628 response')
    }

    const rawExpires = Number(authData.expires_in)
    const expiresInSeconds = Number.isFinite(rawExpires) && rawExpires > 0
      ? Math.min(rawExpires, maxExpiresInSeconds)
      : 600
    // Honor the server's minimum interval (RFC 8628 §3.2) with NO downward cap.
    const rawInterval = Number(authData.interval)
    let intervalSeconds = Number.isFinite(rawInterval) && rawInterval > 0
      ? Math.max(minIntervalSeconds, rawInterval)
      : Math.max(minIntervalSeconds, 5)
    let consecutiveTransportFailures = 0

    const verificationUriComplete = buildVerificationUriComplete(
      verificationUri,
      typeof authData.verification_uri_complete === 'string' ? authData.verification_uri_complete.trim() : '',
      userCode
    )
    const expiresAtMs = now() + expiresInSeconds * 1000

    const pending = {
      playerUuid: normalizedUuid,
      playerName: String(playerName || ''),
      userCode,
      verificationUri,
      verificationUriComplete,
      expiresAt: new Date(expiresAtMs).toISOString(),
      generation: myGeneration,
      controller
    }
    pendingByUuid.set(normalizedUuid, pending)

    log(`started device link for player ${normalizedUuid} (expires ${pending.expiresAt})`)

    const privateMessage = {
      visibility: 'private',
      recipientUuid: normalizedUuid,
      lines: [
        `[Softmax Link] Open ${verificationUriComplete} in your browser to link your Softmax account.`,
        `[Softmax Link] Or visit ${verificationUri} and enter code: ${userCode} (do not share this code in public chat).`
      ]
    }

    const isStillCurrent = () =>
      !controller.signal.aborted && generationByUuid.get(normalizedUuid) === myGeneration

    const pollPromise = (async () => {
      try {
        while (isStillCurrent()) {
          if (now() >= expiresAtMs) {
            const msg = '[Softmax Link] Your link code expired. Run /link to request a new code.'
            recordOutcome(normalizedUuid, 'expired', msg)
            return {
              status: 'expired',
              privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
            }
          }

          const backoffMultiplier = consecutiveTransportFailures > 0
            ? Math.min(2 ** consecutiveTransportFailures, 8)
            : 1
          const waitMs = intervalSeconds * 1000 * backoffMultiplier
          await sleepFn(waitMs, controller.signal)
          if (!isStillCurrent()) {
            return { status: 'cancelled' }
          }
          if (now() >= expiresAtMs) {
            const msg = '[Softmax Link] Your link code expired. Run /link to request a new code.'
            recordOutcome(normalizedUuid, 'expired', msg)
            return {
              status: 'expired',
              privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
            }
          }

          const tokenBody = new URLSearchParams({
            grant_type: DEVICE_CODE_GRANT_TYPE,
            device_code: deviceCode,
            client_id: clientId
          })
          let tokenResponse
          try {
            tokenResponse = await fetcher(tokUrl, {
              method: 'POST',
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'application/json'
              },
              body: tokenBody.toString(),
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
            })
            consecutiveTransportFailures = 0
          } catch {
            if (!isStillCurrent()) return { status: 'cancelled' }
            consecutiveTransportFailures++
            continue
          }

          const payload = await tokenResponse.json().catch(() => ({}))
          if (!isStillCurrent()) return { status: 'cancelled' }

          if (tokenResponse.ok) {
            const candidateJwt = typeof payload.id_token === 'string' && payload.id_token
              ? payload.id_token
              : (typeof payload.access_token === 'string' ? payload.access_token : '')
            if (!candidateJwt) {
              const msg = '[Softmax Link] Sign-in succeeded but returned no verifiable identity token.'
              recordOutcome(normalizedUuid, 'error', msg)
              return {
                status: 'error',
                error: 'missing_identity_jwt',
                privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
              }
            }
            const verified = await verifier.verify(candidateJwt)
            // Re-check cancellation/generation immediately before committing to storage.
            if (!isStillCurrent()) return { status: 'cancelled' }
            const binding = store.upsert({
              mcUuid: normalizedUuid,
              mcName: playerName,
              softmaxSub: verified.sub,
              issuer: normalizedIssuer,
              kind: 'human',
              verifiedOnlineMode: true,
              linkedAt: new Date(now()).toISOString()
            })
            log(`linked verified Minecraft UUID ${normalizedUuid} to Softmax subject ${verified.sub}`)
            const msg = `[Softmax Link] Linked your Minecraft account to Softmax identity (${verified.sub}).`
            recordOutcome(normalizedUuid, 'linked', msg)
            return {
              status: 'linked',
              binding,
              privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
            }
          }

          const errCode = typeof payload?.error === 'string' ? payload.error : ''
          if (errCode === 'authorization_pending') continue
          if (errCode === 'slow_down') {
            // RFC 8628 §3.5: increase interval by at least 5 seconds with no downward clamp.
            intervalSeconds += 5
            continue
          }
          if (errCode === 'access_denied') {
            const msg = '[Softmax Link] Account linking was denied. Run /link again if you want to retry.'
            recordOutcome(normalizedUuid, 'denied', msg)
            return {
              status: 'denied',
              privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
            }
          }
          if (errCode === 'expired_token') {
            const msg = '[Softmax Link] Your link code expired. Run /link to request a new code.'
            recordOutcome(normalizedUuid, 'expired', msg)
            return {
              status: 'expired',
              privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
            }
          }

          const msg = '[Softmax Link] Account linking failed. Please try /link again later.'
          recordOutcome(normalizedUuid, 'error', msg)
          return {
            status: 'error',
            error: errCode || `http_${tokenResponse.status}`,
            privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
          }
        }
        return { status: 'cancelled' }
      } catch (error) {
        if (!isStillCurrent()) return { status: 'cancelled' }
        const reason = error?.code || 'verification_failed'
        log(`device link failed for ${normalizedUuid}: ${reason}`)
        const msg = '[Softmax Link] Could not verify your Softmax identity. Please try /link again.'
        recordOutcome(normalizedUuid, 'error', msg)
        return {
          status: 'error',
          error: reason,
          privateMessage: { visibility: 'private', recipientUuid: normalizedUuid, lines: [msg] }
        }
      } finally {
        if (pendingByUuid.get(normalizedUuid) === pending) pendingByUuid.delete(normalizedUuid)
      }
    })()

    return {
      userCode,
      verificationUri,
      verificationUriComplete,
      expiresAt: pending.expiresAt,
      intervalSeconds,
      privateMessage,
      pollPromise,
      cancel: () => cancelPending(normalizedUuid)
    }
  }

  /**
   * Dispatch a player's `/link [status|unlink]` command.
   * Accepts ONLY a private sender callback (`sendPrivate(uuid, line)`) so verification
   * codes can never be leaked to global chat.
   */
  async function handleLinkCommand ({
    playerUuid,
    playerName,
    onlineModeVerified = true,
    args = [],
    sendPrivate
  }) {
    if (typeof sendPrivate !== 'function') throw new Error('sendPrivate callback is required')
    const normalizedUuid = normalizeUuid(playerUuid)
    const subcommand = String(args[0] || 'start').toLowerCase()

    if (subcommand === 'status') {
      const binding = store.getByMcUuid(normalizedUuid)
      if (binding) {
        sendPrivate(normalizedUuid, `[Softmax Link] Linked to Softmax subject ${binding.softmaxSub} (since ${binding.linkedAt}).`)
      } else if (pendingByUuid.has(normalizedUuid)) {
        sendPrivate(normalizedUuid, '[Softmax Link] A link request is currently waiting for browser approval.')
      } else {
        sendPrivate(normalizedUuid, '[Softmax Link] Not linked. Run /link to connect your Softmax account.')
      }
      return { action: 'status', binding }
    }

    if (subcommand === 'unlink') {
      cancelPending(normalizedUuid)
      lastOutcomeByUuid.delete(normalizedUuid)
      const removed = store.unlinkByMcUuid(normalizedUuid)
      sendPrivate(
        normalizedUuid,
        removed
          ? '[Softmax Link] Unlinked your Softmax account.'
          : '[Softmax Link] Your Minecraft account is not currently linked.'
      )
      return { action: 'unlink', removed }
    }

    if (subcommand !== 'start') {
      sendPrivate(normalizedUuid, '[Softmax Link] Usage: /link [status|unlink]')
      return { action: 'usage' }
    }

    if (!onlineModeVerified || uuidVersion(normalizedUuid) !== 4) {
      sendPrivate(normalizedUuid, '[Softmax Link] /link requires an online-mode verified Minecraft account.')
      return { action: 'rejected', reason: 'offline_mode_unverified' }
    }

    const started = await startLink({ playerUuid: normalizedUuid, playerName, onlineModeVerified })
    for (const line of started.privateMessage.lines) sendPrivate(normalizedUuid, line)

    const completion = started.pollPromise.then((outcome) => {
      if (outcome?.privateMessage?.lines) {
        for (const line of outcome.privateMessage.lines) sendPrivate(normalizedUuid, line)
      }
      return outcome
    })
    return { action: 'start', ...started, completion }
  }

  return {
    startLink,
    handleLinkCommand,
    cancelPending,
    getStatus: (mcUuid) => {
      const normalized = normalizeUuid(mcUuid)
      return {
        binding: store.getByMcUuid(normalized),
        pending: pendingByUuid.has(normalized),
        lastOutcome: lastOutcomeByUuid.get(normalized) ?? null
      }
    },
    close () {
      for (const uuid of [...pendingByUuid.keys()]) cancelPending(uuid)
    }
  }
}

function readJsonBody (request, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    request.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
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

/**
 * Loopback-only HTTP bridge used by the Paper `SoftmaxLink` plugin to drive `/link`.
 * Exposes sanitized terminal outcomes on GET /v1/device-link/status/:uuid so the
 * plugin delivers private completion/failure notices to the player.
 */
export function createLinkBridgeServer ({
  manager,
  host = '127.0.0.1',
  port = 25682,
  bridgeToken
}) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Link bridge must bind to loopback only; refused host "${host}"`)
  }
  if (typeof bridgeToken !== 'string' || bridgeToken.length < 16) {
    throw new Error('bridgeToken must be at least 16 characters')
  }

  const server = http.createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }

    if (request.method === 'GET' && request.url === '/healthz') {
      return send(200, { ok: true })
    }

    if (!constantTimeBearerMatch(request.headers.authorization, bridgeToken)) {
      response.setHeader('www-authenticate', 'Bearer')
      return send(401, { error: 'unauthorized' })
    }

    try {
      const url = new URL(request.url || '/', `http://${host}`)
      if (request.method === 'POST' && url.pathname === '/v1/device-link/start') {
        const body = await readJsonBody(request)
        const started = await manager.startLink({
          playerUuid: body.playerUuid,
          playerName: body.playerName,
          onlineModeVerified: body.onlineModeVerified === true
        })
        // Background poll writes its sanitized terminal outcome to manager.getStatus().
        started.pollPromise.catch(() => {})
        return send(200, {
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          expiresAt: started.expiresAt,
          intervalSeconds: started.intervalSeconds,
          privateLines: started.privateMessage.lines
        })
      }

      const statusMatch = /^\/v1\/device-link\/status\/([0-9a-f-]+)$/i.exec(url.pathname)
      if (request.method === 'GET' && statusMatch) {
        const status = manager.getStatus(statusMatch[1])
        return send(200, {
          binding: status.binding,
          pending: status.pending,
          outcomeState: status.lastOutcome?.state ?? null,
          outcomeMessage: status.lastOutcome?.message ?? null
        })
      }

      const deleteMatch = /^\/v1\/device-link\/([0-9a-f-]+)$/i.exec(url.pathname)
      if (request.method === 'DELETE' && deleteMatch) {
        const cancelledPending = manager.cancelPending(deleteMatch[1])
        const outcome = await manager.handleLinkCommand({
          playerUuid: deleteMatch[1],
          args: ['unlink'],
          sendPrivate: () => {}
        })
        return send(200, { cancelledPending, unlinked: outcome.removed })
      }

      return send(404, { error: 'not_found' })
    } catch (error) {
      return send(400, { error: error?.message || 'bad_request' })
    }
  })

  return {
    server,
    async listen () {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, resolve)
      })
      const address = server.address()
      return { host, port: address.port, url: `http://${host}:${address.port}` }
    },
    async close () {
      manager.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
