// Canonical eval artifact manifest builder and optional Traces OTLP summary publisher.
// Records SHA-256 digests and byte lengths for both original and retimed `.packets.txt`
// recordings alongside deterministic W3C Trace Context (`otelTraceId`) correlation fields.
import { createHash } from 'node:crypto'
import { createServiceTokenProviderFromEnv } from '@softmax-universe/identity/service'
import { DEFAULT_MAX_GAP_MS, DEFAULT_TAIL_MS } from './recording.mjs'

export const EVAL_MANIFEST_SCHEMA_VERSION = '1.0.0'
export const DEFAULT_EVAL_APP_ID = 'coworld-minecraft-api'
export const EVAL_MANIFEST_FILE = 'eval-manifest.json'
export const ORIGINAL_PACKETS_FILE = 'pilot.original.packets.txt'
export const RETIMED_PACKETS_FILE = 'pilot.packets.txt'

const OTEL_TRACE_ID_PREFIX = 'softmax:otel-trace-id:v1:'
const ZERO_TRACE_ID = '00000000000000000000000000000000'
const FALLBACK_TRACE_ID = '00000000000000000000000000000001'
const SPAN_ID_RE = /^[0-9a-f]{16}$/i

function requireCanonicalId (value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (trimmed !== value) {
    throw new Error(`${name} must not have leading or trailing whitespace`)
  }
  return trimmed
}

/**
 * Derive a deterministic W3C 128-bit Trace ID (32 lowercase hex chars) matching
 * `@softmax-universe/traces-sdk/otel`: SHA-256("softmax:otel-trace-id:v1:<appId>:<traceId>").
 */
export function deriveOtelTraceId (appId, traceId) {
  const canonicalAppId = requireCanonicalId(appId, 'appId')
  const canonicalTraceId = requireCanonicalId(traceId, 'traceId')
  const hex = createHash('sha256')
    .update(`${OTEL_TRACE_ID_PREFIX}${canonicalAppId}:${canonicalTraceId}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
  return hex === ZERO_TRACE_ID ? FALLBACK_TRACE_ID : hex
}

/**
 * Derive a deterministic W3C 64-bit Span ID (16 lowercase hex chars) when none is supplied.
 */
export function deriveSpanId (appId, traceId, label = 'eval') {
  const canonicalAppId = requireCanonicalId(appId, 'appId')
  const canonicalTraceId = requireCanonicalId(traceId, 'traceId')
  const hex = createHash('sha256')
    .update(`softmax:otel-span-id:v1:${canonicalAppId}:${canonicalTraceId}:${label}`, 'utf8')
    .digest('hex')
    .slice(0, 16)
  return hex === '0000000000000000' ? '0000000000000001' : hex
}

/**
 * Compute SHA-256 hex digest and exact UTF-8 byte count for string or Buffer content.
 */
export function digestContent (content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length
  }
}

/**
 * Build the canonical `eval-manifest.json` object for one eval run.
 * Canonicalizes `appId` and `traceId` before both storing and hashing so
 * `deriveOtelTraceId(manifest.appId, manifest.traceId) === manifest.otelTraceId` always holds.
 */
export function buildEvalManifest ({
  appId = DEFAULT_EVAL_APP_ID,
  evalId,
  suite,
  traceId = null,
  spanId = null,
  startedAt,
  endedAt,
  pilotName = 'Pilot',
  cogent = null,
  workspaceId = null,
  cogentIdentitySub = null,
  originalPackets = null,
  retimedPackets = null,
  retiming = {},
  taskReplays = [],
  artifacts = []
}) {
  const resolvedAppId = String(appId || DEFAULT_EVAL_APP_ID).trim() || DEFAULT_EVAL_APP_ID
  const resolvedEvalId = String(evalId || 'unnamed').trim() || 'unnamed'
  const resolvedTraceId = String(traceId || resolvedEvalId).trim() || resolvedEvalId
  const otelTraceId = deriveOtelTraceId(resolvedAppId, resolvedTraceId)
  const resolvedSpanId = (typeof spanId === 'string' && SPAN_ID_RE.test(spanId))
    ? spanId.toLowerCase()
    : deriveSpanId(resolvedAppId, resolvedTraceId, 'eval')

  const formatPacketEntry = (entry, defaultPath) => {
    if (!entry) return null
    const digest = typeof entry.sha256 === 'string' && typeof entry.bytes === 'number'
      ? { sha256: entry.sha256, bytes: entry.bytes }
      : digestContent(entry.content ?? '')
    return {
      path: entry.path || defaultPath,
      sha256: digest.sha256,
      bytes: digest.bytes
    }
  }

  return {
    schemaVersion: EVAL_MANIFEST_SCHEMA_VERSION,
    appId: resolvedAppId,
    evalId: resolvedEvalId,
    suite: String(suite || 'tutorial'),
    traceId: resolvedTraceId,
    otelTraceId,
    spanId: resolvedSpanId,
    startedAt: typeof startedAt === 'number' ? new Date(startedAt).toISOString() : String(startedAt),
    endedAt: typeof endedAt === 'number' ? new Date(endedAt).toISOString() : String(endedAt),
    participants: {
      pilot: {
        username: pilotName,
        role: 'pilot'
      },
      cogent: {
        username: cogent ?? null,
        role: 'cogent',
        workspaceId: workspaceId ?? null,
        identitySub: cogentIdentitySub ?? null
      }
    },
    retiming: {
      applied: Boolean(retiming.applied),
      maxGapMs: retiming.maxGapMs ?? DEFAULT_MAX_GAP_MS,
      tailMs: retiming.tailMs ?? DEFAULT_TAIL_MS,
      deduplicatePositions: retiming.deduplicatePositions ?? true,
      keepFirstUpdateTimeOnly: retiming.keepFirstUpdateTimeOnly ?? true
    },
    originalPackets: formatPacketEntry(originalPackets, ORIGINAL_PACKETS_FILE),
    retimedPackets: formatPacketEntry(retimedPackets, RETIMED_PACKETS_FILE),
    taskReplays: taskReplays.map((replay) => {
      const digest = typeof replay.sha256 === 'string' && typeof replay.bytes === 'number'
        ? { sha256: replay.sha256, bytes: replay.bytes }
        : digestContent(replay.content ?? '')
      return {
        taskId: replay.taskId,
        path: replay.path,
        sha256: digest.sha256,
        bytes: digest.bytes,
        tailMs: replay.tailMs ?? DEFAULT_TAIL_MS
      }
    }),
    artifacts: artifacts.map((artifact) => ({
      name: artifact.name,
      path: artifact.path,
      sha256: artifact.sha256,
      bytes: artifact.bytes
    }))
  }
}

function toNanoString (isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs)
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0
  return `${BigInt(safeMs) * 1_000_000n}`
}

function otlpStringAttr (key, value) {
  return { key, value: { stringValue: String(value) } }
}

function otlpIntAttr (key, value) {
  return { key, value: { intValue: String(Math.trunc(value)) } }
}

function otlpBoolAttr (key, value) {
  return { key, value: { boolValue: Boolean(value) } }
}

/**
 * Build an OTLP/HTTP JSON trace payload (`POST /v1/traces`) summarizing the eval manifest.
 */
export function buildOtlpTracePayload (manifest) {
  const attributes = [
    otlpStringAttr('softmax.app_id', manifest.appId),
    otlpStringAttr('softmax.trace_id', manifest.traceId),
    otlpStringAttr('softmax.eval.id', manifest.evalId),
    otlpStringAttr('softmax.eval.suite', manifest.suite),
    otlpStringAttr('softmax.eval.manifest_schema_version', manifest.schemaVersion),
    otlpBoolAttr('softmax.packets.retiming.applied', manifest.retiming.applied),
    otlpIntAttr('softmax.packets.retiming.max_gap_ms', manifest.retiming.maxGapMs)
  ]
  if (manifest.participants?.cogent?.username) {
    attributes.push(otlpStringAttr('softmax.cogent.username', manifest.participants.cogent.username))
  }
  if (manifest.participants?.cogent?.workspaceId) {
    attributes.push(otlpStringAttr('softmax.cogent.workspace_id', manifest.participants.cogent.workspaceId))
  }
  if (manifest.participants?.cogent?.identitySub) {
    attributes.push(otlpStringAttr('softmax.cogent.identity_sub', manifest.participants.cogent.identitySub))
  }
  if (manifest.originalPackets) {
    attributes.push(
      otlpStringAttr('softmax.packets.original.path', manifest.originalPackets.path),
      otlpStringAttr('softmax.packets.original.sha256', manifest.originalPackets.sha256),
      otlpIntAttr('softmax.packets.original.bytes', manifest.originalPackets.bytes)
    )
  }
  if (manifest.retimedPackets) {
    attributes.push(
      otlpStringAttr('softmax.packets.retimed.path', manifest.retimedPackets.path),
      otlpStringAttr('softmax.packets.retimed.sha256', manifest.retimedPackets.sha256),
      otlpIntAttr('softmax.packets.retimed.bytes', manifest.retimedPackets.bytes)
    )
  }

  return {
    resourceSpans: [{
      resource: {
        attributes: [
          otlpStringAttr('service.name', manifest.appId),
          otlpStringAttr('softmax.app_id', manifest.appId)
        ]
      },
      scopeSpans: [{
        scope: { name: 'coworld-minecraft-api-evals', version: manifest.schemaVersion },
        spans: [{
          traceId: manifest.otelTraceId,
          spanId: manifest.spanId,
          name: `eval.${manifest.suite}`,
          kind: 1,
          startTimeUnixNano: toNanoString(manifest.startedAt),
          endTimeUnixNano: toNanoString(manifest.endedAt),
          attributes
        }]
      }]
    }]
  }
}

const DEFAULT_TRACES_SCOPES = Object.freeze(['traces:ingest'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function trimmedEnv (env, key) {
  const raw = env?.[key]
  if (typeof raw !== 'string') return ''
  return raw.trim()
}

function isLoopbackHost (hostname) {
  const lower = hostname.toLowerCase()
  return LOOPBACK_HOSTS.has(lower) || lower.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(lower)
}

function validateTracesBaseUrl (raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('TRACES_BASE_URL must be a valid HTTP(S) URL')
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('TRACES_BASE_URL must be a clean HTTP(S) URL without credentials, query, or hash')
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('TRACES_BASE_URL must use HTTPS outside loopback')
  }
  return parsed.toString().replace(/\/+$/, '')
}

function noRedirectFetch (fetcher, input, init) {
  if (input instanceof Request) {
    return fetcher(new Request(input, { ...init, redirect: 'manual' }))
  }
  return fetcher(input, { ...init, redirect: 'manual' })
}

function raceWithSignal (promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

const JWK_PRIVATE_FIELDS = Object.freeze(['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'])

/** Collect traces secret strings from env so logs and serialized JSON artifacts redact them even on config errors. */
export function collectTracesSecrets (env = process.env) {
  const secrets = new Set()
  const addWithJsonForm = (value) => {
    if (typeof value !== 'string' || value.length === 0) return
    secrets.add(value)
    const jsonEscaped = JSON.stringify(value).slice(1, -1)
    if (jsonEscaped.length > 0) secrets.add(jsonEscaped)
  }

  addWithJsonForm(trimmedEnv(env, 'TRACES_INGEST_TOKEN'))

  const rawPem = typeof env?.TRACES_SERVICE_PRIVATE_KEY_PEM === 'string' ? env.TRACES_SERVICE_PRIVATE_KEY_PEM : ''
  const trimmedPem = rawPem.trim()
  if (trimmedPem) {
    const normalizedPem = trimmedPem
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .trim()
    addWithJsonForm(rawPem)
    addWithJsonForm(trimmedPem)
    addWithJsonForm(normalizedPem)
    addWithJsonForm(normalizedPem.replace(/\n/g, '\\n'))
    addWithJsonForm(normalizedPem.replace(/\n/g, '\\r\\n'))
  }

  const jwkRaw = trimmedEnv(env, 'TRACES_SERVICE_PRIVATE_JWK')
  if (jwkRaw) {
    addWithJsonForm(jwkRaw)
    try {
      const parsed = JSON.parse(jwkRaw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        addWithJsonForm(JSON.stringify(parsed))
        for (const field of JWK_PRIVATE_FIELDS) {
          addWithJsonForm(parsed[field])
        }
        if (Array.isArray(parsed.oth)) {
          for (const prime of parsed.oth) {
            if (!prime || typeof prime !== 'object') continue
            for (const field of ['r', 'd', 't']) addWithJsonForm(prime[field])
          }
        }
      }
    } catch {
      // Invalid JWK JSON is rejected by createServiceTokenProviderFromEnv.
    }
  }

  return [...secrets].sort((a, b) => b.length - a.length)
}

/**
 * Resolve optional Softmax Traces OTLP publishing configuration from canonical environment variables.
 * - Clean no-op (`enabled: false`) when `TRACES_BASE_URL` and all `TRACES_SERVICE_*` vars are absent.
 * - Fails closed on legacy `TRACES_INGEST_TOKEN` or partial/invalid `TRACES_BASE_URL` / `TRACES_SERVICE_*` config.
 */
export function resolveTracesConfig (env = process.env, { fetcher } = {}) {
  if (trimmedEnv(env, 'TRACES_INGEST_TOKEN')) {
    throw new Error('TRACES_INGEST_TOKEN is no longer supported; configure IDENTITY_ISSUER and TRACES_SERVICE_* service-JWT authentication')
  }

  const baseUrlRaw = trimmedEnv(env, 'TRACES_BASE_URL')
  const baseUrl = baseUrlRaw ? validateTracesBaseUrl(baseUrlRaw) : null
  const defaultResource = baseUrl ? new URL(baseUrl).origin : undefined
  const tokenFetch = fetcher ? (request) => noRedirectFetch(fetcher, request) : undefined

  const tokenProvider = createServiceTokenProviderFromEnv({
    prefix: 'TRACES_SERVICE',
    env,
    ...(defaultResource ? { defaultResource } : {}),
    defaultScopes: DEFAULT_TRACES_SCOPES,
    ...(tokenFetch ? { fetch: tokenFetch } : {})
  })

  if (tokenProvider) {
    if (!baseUrl) {
      throw new Error('TRACES_BASE_URL is required when TRACES_SERVICE_* authentication is configured')
    }
    return { enabled: true, mode: 'service_jwt', baseUrl, tokenProvider }
  }

  if (baseUrl) {
    throw new Error('TRACES_SERVICE_* credentials are required when TRACES_BASE_URL is configured')
  }

  return { enabled: false, mode: 'disabled', baseUrl: null, tokenProvider: null }
}

/**
 * Optionally publish the eval artifact manifest summary to Softmax Traces (`POST /v1/traces`)
 * using RS256/EdDSA service-JWT authentication with single-401 forced refresh.
 * Strictly a no-op when unconfigured so offline and existing eval runs are unaffected.
 */
export async function publishManifestToTraces ({
  manifest,
  baseUrl = null,
  tokenProvider = null,
  fetcher = fetch,
  timeoutMs = 15_000,
  onToken = () => {},
  log = () => {}
}) {
  if (!baseUrl && !tokenProvider) return { skipped: true, reason: 'unconfigured' }
  if (!baseUrl || !tokenProvider) {
    throw new Error('both baseUrl and tokenProvider are required to publish traces')
  }

  const normalized = baseUrl.replace(/\/+$/, '')
  const url = normalized.endsWith('/v1/traces') ? normalized : `${normalized}/v1/traces`
  const body = JSON.stringify(buildOtlpTracePayload(manifest))
  const signal = AbortSignal.timeout(timeoutMs)

  const postOnce = async (forceRefresh) => {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    const accessToken = await raceWithSignal(Promise.resolve().then(() => tokenProvider({ forceRefresh })), signal)
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (typeof accessToken !== 'string' || !accessToken.trim()) {
      throw new Error('service token provider returned an empty access token')
    }
    onToken(accessToken)
    const response = await noRedirectFetch(fetcher, url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        traceparent: `00-${manifest.otelTraceId}-${manifest.spanId}-01`
      },
      body,
      signal
    })
    await response.arrayBuffer().catch(() => {})
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    return response
  }

  try {
    let response = await postOnce(false)
    if (response.status === 401 && !signal.aborted) {
      response = await postOnce(true)
    }
    if (!response.ok) {
      log(`traces manifest publish returned HTTP ${response.status}`)
      return { skipped: false, ok: false, status: response.status }
    }
    log(`published eval manifest summary to traces (otelTraceId=${manifest.otelTraceId})`)
    return { skipped: false, ok: true, status: response.status }
  } catch (error) {
    const code = error?.reason || error?.cause?.code || error?.name || 'failed'
    log(`traces manifest publish failed: ${code}`)
    return { skipped: false, ok: false, error: code }
  }
}
