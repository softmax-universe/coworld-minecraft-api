// Canonical eval artifact manifest builder and optional Traces OTLP summary publisher.
// Records SHA-256 digests and byte lengths for both original and retimed `.packets.txt`
// recordings alongside deterministic W3C Trace Context (`otelTraceId`) correlation fields.
import { createHash } from 'node:crypto'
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

/**
 * Optionally publish the eval artifact manifest summary to Softmax Traces (`POST /v1/traces`).
 * Strictly a no-op when `endpoint` is unset so offline and existing eval runs are unaffected.
 */
export async function publishManifestToTraces ({
  manifest,
  endpoint = null,
  token = null,
  fetcher = fetch,
  timeoutMs = 15_000,
  log = () => {}
}) {
  if (!endpoint) return { skipped: true, reason: 'unconfigured' }
  const normalized = endpoint.replace(/\/+$/, '')
  const url = normalized.endsWith('/v1/traces') ? normalized : `${normalized}/v1/traces`
  const headers = {
    'content-type': 'application/json',
    traceparent: `00-${manifest.otelTraceId}-${manifest.spanId}-01`
  }
  if (token) headers.authorization = `Bearer ${token}`

  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildOtlpTracePayload(manifest)),
      signal: AbortSignal.timeout(timeoutMs)
    })
    await response.arrayBuffer().catch(() => {})
    if (!response.ok) {
      log(`traces manifest publish returned HTTP ${response.status}`)
      return { skipped: false, ok: false, status: response.status }
    }
    log(`published eval manifest summary to traces (otelTraceId=${manifest.otelTraceId})`)
    return { skipped: false, ok: true, status: response.status }
  } catch (error) {
    const code = error?.cause?.code || error?.name || 'failed'
    log(`traces manifest publish failed: ${code}`)
    return { skipped: false, ok: false, error: code }
  }
}
