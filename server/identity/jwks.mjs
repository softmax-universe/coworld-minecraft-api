// RS256 JWT + JWKS verification and deterministic UUID helpers for Softmax Identity.
// Zero external dependencies: uses Node.js built-in node:crypto and fetch.
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'

export const DEFAULT_IDENTITY_ISSUER = 'https://identity.softmax.com'
export const BOT_UUID_NAMESPACE = 'softmax:minecraft-bot:v1:'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class JwtVerificationError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'JwtVerificationError'
    this.code = code
  }
}

export function normalizeIssuer (issuer) {
  if (typeof issuer !== 'string' || !issuer.trim()) {
    throw new JwtVerificationError('invalid_issuer_config', 'issuer must be a non-empty URL')
  }
  return issuer.trim().replace(/\/+$/, '')
}

export function isValidUuid (value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

export function normalizeUuid (value) {
  if (!isValidUuid(value)) throw new Error(`invalid UUID: ${String(value)}`)
  return value.toLowerCase()
}

export function uuidVersion (value) {
  const normalized = normalizeUuid(value)
  return parseInt(normalized[14], 16)
}

function bytesToUuid (bytes) {
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Compute Minecraft's offline-mode UUIDv3 for a username.
 * Matches java.util.UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(UTF_8)).
 */
export function offlineMinecraftUuid (username) {
  if (typeof username !== 'string' || !username) throw new Error('username must be a non-empty string')
  const digest = createHash('md5').update(`OfflinePlayer:${username}`, 'utf8').digest()
  digest[6] = (digest[6] & 0x0f) | 0x30
  digest[8] = (digest[8] & 0x3f) | 0x80
  return bytesToUuid(digest)
}

/**
 * Derive a deterministic, namespace-isolated UUIDv5-shaped identifier for a Softmax bot subject.
 * Uses version 5 and RFC 4122 variant bits so it cannot collide with Mojang v4 or offline v3 UUIDs.
 */
export function deriveBotUuid (sub) {
  if (typeof sub !== 'string' || !sub.trim()) throw new Error('sub must be a non-empty string')
  const digest = createHash('sha256').update(`${BOT_UUID_NAMESPACE}${sub.trim()}`, 'utf8').digest().subarray(0, 16)
  digest[6] = (digest[6] & 0x0f) | 0x50
  digest[8] = (digest[8] & 0x3f) | 0x80
  return bytesToUuid(digest)
}

function decodeBase64UrlJson (segment, label) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new JwtVerificationError('malformed_jwt', `JWT ${label} is not valid base64url`)
  }
  try {
    const parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new JwtVerificationError('malformed_jwt', `JWT ${label} must be a JSON object`)
    }
    return parsed
  } catch (error) {
    if (error instanceof JwtVerificationError) throw error
    throw new JwtVerificationError('malformed_jwt', `JWT ${label} is not valid JSON`)
  }
}

export function extractScopes (payload) {
  const scopes = new Set()
  if (typeof payload.scope === 'string') {
    for (const part of payload.scope.split(/\s+/)) {
      if (part) scopes.add(part)
    }
  }
  if (Array.isArray(payload.scp)) {
    for (const part of payload.scp) {
      if (typeof part === 'string' && part.trim()) scopes.add(part.trim())
    }
  }
  return scopes
}

function audienceMatches (audClaim, expectedAudiences) {
  if (!expectedAudiences.length) return true
  const actual = Array.isArray(audClaim) ? audClaim : (typeof audClaim === 'string' ? [audClaim] : [])
  return expectedAudiences.some((expected) => actual.includes(expected))
}

/**
 * Fetch OIDC discovery metadata from `${issuer}/.well-known/openid-configuration`.
 */
export async function discoverOidcConfig (issuer, { fetcher = fetch, timeoutMs = 10_000 } = {}) {
  const normalized = normalizeIssuer(issuer)
  const url = `${normalized}/.well-known/openid-configuration`
  const response = await fetcher(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!response.ok) {
    throw new JwtVerificationError('discovery_failed', `OIDC discovery failed with HTTP ${response.status}`)
  }
  const metadata = await response.json()
  if (!metadata || typeof metadata !== 'object') {
    throw new JwtVerificationError('discovery_failed', 'OIDC discovery returned invalid JSON')
  }
  if (metadata.issuer && normalizeIssuer(metadata.issuer) !== normalized) {
    throw new JwtVerificationError('issuer_mismatch', 'OIDC discovery issuer does not match configured issuer')
  }
  return {
    issuer: normalized,
    jwksUri: metadata.jwks_uri || `${normalized}/jwks`,
    deviceAuthorizationEndpoint: metadata.device_authorization_endpoint || `${normalized}/device/authorize`,
    tokenEndpoint: metadata.token_endpoint || `${normalized}/token`
  }
}

/**
 * Create a local RS256 JWT verifier backed by Softmax Identity's JWKS endpoint.
 * Throttles both successful refreshes and failed fetch attempts to prevent JWKS DoS.
 * Never includes the raw JWT in thrown errors.
 */
export function createJwksVerifier ({
  issuer = DEFAULT_IDENTITY_ISSUER,
  jwksUri = null,
  audience = null,
  requiredScopes = [],
  clockSkewSeconds = 30,
  cacheTtlMs = 300_000,
  minRefreshIntervalMs = 5_000,
  timeoutMs = 10_000,
  fetcher = fetch,
  now = () => Date.now()
} = {}) {
  const expectedIssuer = normalizeIssuer(issuer)
  const expectedAudiences = audience == null
    ? []
    : (Array.isArray(audience) ? audience.filter(Boolean) : [audience])
  const requiredScopeList = [...requiredScopes]

  let resolvedJwksUri = jwksUri
  let cachedKeys = null
  let cacheExpiresAt = 0
  let lastAttemptAt = -Infinity
  let lastFailureError = null
  let inFlightFetch = null

  async function resolveUri () {
    if (resolvedJwksUri) return resolvedJwksUri
    try {
      const discovered = await discoverOidcConfig(expectedIssuer, { fetcher, timeoutMs })
      resolvedJwksUri = discovered.jwksUri
    } catch {
      // Fallback to Softmax Identity's live JWKS path when discovery is not served.
      resolvedJwksUri = `${expectedIssuer}/jwks`
    }
    return resolvedJwksUri
  }

  async function loadJwks (forceRefresh = false) {
    const currentMs = now()
    if (!forceRefresh && cachedKeys && currentMs < cacheExpiresAt) return cachedKeys
    if (inFlightFetch) return inFlightFetch

    // Throttle repeated refresh attempts independently of whether a prior fetch succeeded.
    if (minRefreshIntervalMs > 0 && currentMs - lastAttemptAt < minRefreshIntervalMs) {
      if (cachedKeys) return cachedKeys
      throw lastFailureError ?? new JwtVerificationError('jwks_throttled', 'JWKS refresh is in cooldown after a recent failure')
    }

    lastAttemptAt = currentMs
    inFlightFetch = (async () => {
      try {
        const uri = await resolveUri()
        const response = await fetcher(uri, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs)
        })
        if (!response.ok) {
          throw new JwtVerificationError('jwks_fetch_failed', `JWKS fetch failed with HTTP ${response.status}`)
        }
        const body = await response.json()
        if (!body || !Array.isArray(body.keys)) {
          throw new JwtVerificationError('jwks_invalid', 'JWKS response missing keys array')
        }

        const byKid = new Map()
        const allSigningKeys = []
        for (const jwk of body.keys) {
          if (!jwk || jwk.kty !== 'RSA') continue
          if (jwk.use && jwk.use !== 'sig') continue
          if (jwk.alg && jwk.alg !== 'RS256') continue
          let keyObject
          try {
            keyObject = createPublicKey({ key: jwk, format: 'jwk' })
          } catch {
            continue
          }
          const entry = { kid: typeof jwk.kid === 'string' ? jwk.kid : null, keyObject }
          allSigningKeys.push(entry)
          if (entry.kid) byKid.set(entry.kid, entry)
        }

        const loaded = { byKid, allSigningKeys }
        cachedKeys = loaded
        lastFailureError = null
        cacheExpiresAt = now() + cacheTtlMs
        return loaded
      } catch (error) {
        const wrapped = error instanceof JwtVerificationError
          ? error
          : new JwtVerificationError('jwks_fetch_failed', 'JWKS fetch failed')
        lastFailureError = wrapped
        throw wrapped
      }
    })()

    try {
      return await inFlightFetch
    } finally {
      inFlightFetch = null
    }
  }

  async function selectKey (kid) {
    const jwks = await loadJwks(false)
    if (kid) {
      const hit = jwks.byKid.get(kid)
      if (hit) return hit.keyObject
      const refreshed = await loadJwks(true)
      const retryHit = refreshed.byKid.get(kid)
      if (retryHit) return retryHit.keyObject
      throw new JwtVerificationError('unknown_kid', 'JWT signing key id was not found in JWKS')
    }
    if (jwks.allSigningKeys.length === 1 && !jwks.allSigningKeys[0].kid) {
      return jwks.allSigningKeys[0].keyObject
    }
    throw new JwtVerificationError('missing_kid', 'JWT header must specify a signing key id (kid)')
  }

  /**
   * Verify a compact RS256 JWT and validate standard Softmax Identity claims.
   */
  async function verify (token, overrides = {}) {
    if (typeof token !== 'string' || !token.trim()) {
      throw new JwtVerificationError('missing_token', 'bearer token is required')
    }
    const segments = token.trim().split('.')
    if (segments.length !== 3 || segments.some((segment) => !segment)) {
      throw new JwtVerificationError('malformed_jwt', 'JWT must have three dot-separated segments')
    }

    const [encodedHeader, encodedPayload, encodedSignature] = segments
    const header = decodeBase64UrlJson(encodedHeader, 'header')
    const payload = decodeBase64UrlJson(encodedPayload, 'payload')

    if (header.alg !== 'RS256') {
      throw new JwtVerificationError('unsupported_alg', `JWT alg "${String(header.alg ?? '')}" is not allowed; expected RS256`)
    }
    if (header.crit) {
      throw new JwtVerificationError('unsupported_crit', 'JWT critical header extensions are not supported')
    }

    const keyObject = await selectKey(typeof header.kid === 'string' ? header.kid : null)
    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii')
    if (!/^[A-Za-z0-9_-]+$/.test(encodedSignature)) {
      throw new JwtVerificationError('malformed_jwt', 'JWT signature is not valid base64url')
    }
    const signature = Buffer.from(encodedSignature, 'base64url')
    const validSignature = cryptoVerify('RSA-SHA256', signingInput, keyObject, signature)
    if (!validSignature) {
      throw new JwtVerificationError('invalid_signature', 'JWT RS256 signature verification failed')
    }

    const nowSec = Math.floor(now() / 1000)
    if (typeof payload.iss !== 'string' || normalizeIssuer(payload.iss) !== expectedIssuer) {
      throw new JwtVerificationError('invalid_issuer', 'JWT issuer does not match expected Softmax Identity issuer')
    }

    const audTargets = overrides.audience !== undefined
      ? (Array.isArray(overrides.audience) ? overrides.audience.filter(Boolean) : (overrides.audience ? [overrides.audience] : []))
      : expectedAudiences
    if (!audienceMatches(payload.aud, audTargets)) {
      throw new JwtVerificationError('invalid_audience', 'JWT audience is not accepted by this service')
    }

    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      throw new JwtVerificationError('missing_exp', 'JWT must include a numeric exp claim')
    }
    if (nowSec - clockSkewSeconds >= payload.exp) {
      throw new JwtVerificationError('token_expired', 'JWT has expired')
    }
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
        throw new JwtVerificationError('invalid_nbf', 'JWT nbf claim must be numeric')
      }
      if (nowSec + clockSkewSeconds < payload.nbf) {
        throw new JwtVerificationError('token_not_yet_valid', 'JWT is not yet valid (nbf)')
      }
    }
    if (payload.iat !== undefined) {
      if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
        throw new JwtVerificationError('invalid_iat', 'JWT iat claim must be numeric')
      }
      if (payload.iat > nowSec + clockSkewSeconds) {
        throw new JwtVerificationError('invalid_iat', 'JWT iat claim is in the future')
      }
    }

    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
      throw new JwtVerificationError('missing_sub', 'JWT must include a non-empty sub claim')
    }

    const scopes = extractScopes(payload)
    const scopesToCheck = overrides.requiredScopes ?? requiredScopeList
    const missingScopes = scopesToCheck.filter((scope) => !scopes.has(scope))
    if (missingScopes.length > 0) {
      throw new JwtVerificationError('insufficient_scope', `JWT is missing required scope(s): ${missingScopes.join(', ')}`)
    }

    return {
      header,
      payload,
      sub: payload.sub.trim(),
      scopes: [...scopes],
      tokenType: typeof payload.token_type === 'string'
        ? payload.token_type
        : (payload.act ? 'representation' : 'service'),
      representedSub: typeof payload.act?.sub === 'string'
        ? payload.act.sub
        : (typeof payload.represented_sub === 'string' ? payload.represented_sub : null),
      cogentId: typeof payload.cogent_id === 'string' ? payload.cogent_id : null,
      workspaceId: typeof payload.workspace_id === 'string' ? payload.workspace_id : null
    }
  }

  return {
    verify,
    clearCache: () => {
      cachedKeys = null
      cacheExpiresAt = 0
      lastAttemptAt = -Infinity
      lastFailureError = null
    }
  }
}
