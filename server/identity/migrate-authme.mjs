#!/usr/bin/env node
// Deterministic offline-UUID -> online-UUID + identity.softmax.com sub migration tool
// for retiring legacy AuthMe with zero player UUID or world-state loss.
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createIdentityLinkStore } from './device-link.mjs'
import {
  DEFAULT_IDENTITY_ISSUER,
  deriveBotUuid,
  isValidUuid,
  normalizeUuid,
  offlineMinecraftUuid
} from './jwks.mjs'

const FALSY_FLAGS = new Set(['0', 'false', 'no', 'off'])
const TRUTHY_FLAGS = new Set(['1', 'true', 'yes', 'on'])
const VALID_AUTH_MODES = new Set(['legacy-authme', 'online-proxy', 'online'])

const PLAYER_LIST_FILES = ['ops.json', 'whitelist.json', 'banned-players.json', 'usercache.json']

/**
 * Resolve the Phase 4B AuthMe transition flag and effective auth mode.
 * Defaults to legacy-authme enabled so existing deployments do not break silently
 * before UUID migration is executed.
 */
export function resolveAuthMode (env = process.env) {
  const rawLegacy = env.MC_LEGACY_AUTHME
  let legacyAuthMeEnabled = true
  if (rawLegacy !== undefined && rawLegacy !== '') {
    const normalized = String(rawLegacy).trim().toLowerCase()
    if (FALSY_FLAGS.has(normalized)) legacyAuthMeEnabled = false
    else if (TRUTHY_FLAGS.has(normalized)) legacyAuthMeEnabled = true
    else throw new Error(`Invalid MC_LEGACY_AUTHME value "${rawLegacy}": expected 0/1/true/false`)
  }

  const rawMode = env.MC_AUTH_MODE ? String(env.MC_AUTH_MODE).trim().toLowerCase() : ''
  const authMode = rawMode || (legacyAuthMeEnabled ? 'legacy-authme' : 'online-proxy')
  if (!VALID_AUTH_MODES.has(authMode)) {
    throw new Error(`Invalid MC_AUTH_MODE "${authMode}": expected legacy-authme, online-proxy, or online`)
  }
  if (authMode !== 'legacy-authme' && legacyAuthMeEnabled) {
    throw new Error(`MC_AUTH_MODE=${authMode} cannot be combined with MC_LEGACY_AUTHME=1`)
  }
  if (authMode === 'legacy-authme' && !legacyAuthMeEnabled) {
    throw new Error('MC_AUTH_MODE=legacy-authme cannot be combined with MC_LEGACY_AUTHME=0')
  }

  return {
    legacyAuthMeEnabled,
    authMode,
    deprecationWarning: legacyAuthMeEnabled
      ? 'Legacy AuthMe mode is enabled (MC_LEGACY_AUTHME=1) and scheduled for deletion in Phase 5B. Run server/identity/migrate-authme.mjs and set MC_LEGACY_AUTHME=0.'
      : null
  }
}

function sha256File (filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeJsonAtomic (filePath, value) {
  const tmp = `${filePath}.migrate.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, filePath)
}

function normalizeMappings (mappings) {
  if (!Array.isArray(mappings)) throw new Error('mappings must be an array')
  const seenUsers = new Set()
  const seenSources = new Set()
  const seenTargets = new Set()
  const seenSubsByKind = new Set()
  const normalized = []

  for (const entry of mappings) {
    if (!entry || typeof entry !== 'object') throw new Error('each mapping entry must be an object')
    const username = typeof entry.username === 'string' ? entry.username.trim() : ''
    if (!username) throw new Error('mapping entry is missing username')
    const userKey = username.toLowerCase()
    if (seenUsers.has(userKey)) throw new Error(`duplicate username in migration mappings: ${username}`)
    seenUsers.add(userKey)

    const kind = entry.kind === 'bot' ? 'bot' : 'human'
    const softmaxSub = typeof entry.softmaxSub === 'string' ? entry.softmaxSub.trim() : ''
    if (!softmaxSub) throw new Error(`mapping for "${username}" is missing softmaxSub`)
    const subKey = `${kind}:${softmaxSub}`
    if (seenSubsByKind.has(subKey)) throw new Error(`duplicate softmaxSub in migration mappings for kind ${kind}: ${softmaxSub}`)
    seenSubsByKind.add(subKey)

    const sourceUuid = entry.sourceUuid
      ? normalizeUuid(entry.sourceUuid)
      : offlineMinecraftUuid(username)
    let targetUuid
    if (entry.targetUuid) {
      if (!isValidUuid(entry.targetUuid)) throw new Error(`invalid targetUuid for "${username}": ${entry.targetUuid}`)
      targetUuid = normalizeUuid(entry.targetUuid)
    } else if (kind === 'bot') {
      targetUuid = deriveBotUuid(softmaxSub)
    } else {
      throw new Error(`human mapping for "${username}" requires an explicit Mojang online-mode targetUuid`)
    }

    if (seenSources.has(sourceUuid)) throw new Error(`duplicate sourceUuid ${sourceUuid} for "${username}"`)
    if (seenTargets.has(targetUuid)) throw new Error(`targetUuid collision detected: ${targetUuid} (for "${username}")`)
    seenSources.add(sourceUuid)
    seenTargets.add(targetUuid)

    normalized.push({ username, kind, softmaxSub, sourceUuid, targetUuid })
  }

  // Reject source <-> target chains (where one user's targetUuid equals another user's sourceUuid).
  for (const entry of normalized) {
    if (entry.sourceUuid !== entry.targetUuid && seenSources.has(entry.targetUuid)) {
      throw new Error(`mapping chain collision detected: targetUuid ${entry.targetUuid} for "${entry.username}" is another entry's sourceUuid`)
    }
  }

  return normalized
}

function candidatePlayerFiles (serverDir, sourceUuid, targetUuid) {
  const pairs = [
    ['world/playerdata', `${sourceUuid}.dat`, `${targetUuid}.dat`],
    ['world/playerdata', `${sourceUuid}.dat_old`, `${targetUuid}.dat_old`],
    ['world/advancements', `${sourceUuid}.json`, `${targetUuid}.json`],
    ['world/stats', `${sourceUuid}.json`, `${targetUuid}.json`]
  ]
  const found = []
  for (const [relDir, srcName, dstName] of pairs) {
    const src = path.join(serverDir, relDir, srcName)
    const dst = path.join(serverDir, relDir, dstName)
    if (existsSync(src)) {
      found.push({
        relativeDir: relDir,
        from: src,
        to: dst,
        unchanged: src === dst
      })
    }
  }
  return found
}

/**
 * Inspect a server directory, SQLite AgentBlocks DB, and identity store to produce
 * a validated migration plan before mutating any file on disk.
 */
export async function planAuthMeMigration ({
  serverDir,
  mappings,
  identityStorePath = null,
  allowOverwrite = false
}) {
  const entries = normalizeMappings(mappings)
  const fileMoves = []
  const conflicts = []
  const jsonUpdates = []

  for (const entry of entries) {
    for (const move of candidatePlayerFiles(serverDir, entry.sourceUuid, entry.targetUuid)) {
      if (!move.unchanged && existsSync(move.to) && !allowOverwrite) {
        conflicts.push(`target file already exists (refusing to overwrite without allowOverwrite): ${move.to}`)
      }
      fileMoves.push({ ...move, username: entry.username, sourceUuid: entry.sourceUuid, targetUuid: entry.targetUuid })
    }
  }

  const bySource = new Map(entries.map((entry) => [entry.sourceUuid, entry]))
  for (const filename of PLAYER_LIST_FILES) {
    const filePath = path.join(serverDir, filename)
    if (!existsSync(filePath)) continue
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!Array.isArray(parsed)) continue
    let matches = 0
    for (const item of parsed) {
      if (item && typeof item.uuid === 'string' && bySource.has(item.uuid.toLowerCase())) {
        matches++
      }
    }
    if (matches > 0) jsonUpdates.push({ file: filename, path: filePath, matchingRecords: matches })
  }

  // Preflight SQLite AgentBlocks DB for both matching rows AND target UUID collisions.
  const dbPath = path.join(serverDir, 'plugins', 'AgentBlocks', 'placements.db')
  let agentBlocks = { present: false, agentRows: 0, placementRows: 0 }
  if (existsSync(dbPath)) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const countAgent = db.prepare('SELECT count(*) AS c FROM agents WHERE lower(uuid) = ?')
      const countPlace = db.prepare('SELECT count(*) AS c FROM placements WHERE lower(uuid) = ?')
      let agentRows = 0
      let placementRows = 0
      for (const entry of entries) {
        const srcAgents = Number(countAgent.get(entry.sourceUuid)?.c ?? 0)
        const srcPlaces = Number(countPlace.get(entry.sourceUuid)?.c ?? 0)
        agentRows += srcAgents
        placementRows += srcPlaces

        if (entry.sourceUuid !== entry.targetUuid && !allowOverwrite) {
          const existingTargetAgents = Number(countAgent.get(entry.targetUuid)?.c ?? 0)
          if (existingTargetAgents > 0 && srcAgents > 0) {
            conflicts.push(`AgentBlocks agents table already has a row for targetUuid ${entry.targetUuid} (username "${entry.username}")`)
          }
        }
      }
      agentBlocks = { present: true, path: dbPath, agentRows, placementRows }
    } finally {
      db.close()
    }
  }

  // Preflight identity link store conflicts BEFORE touching any file or SQLite DB.
  const storeFile = identityStorePath || path.join(serverDir, 'identity', 'identity-links.json')
  if (existsSync(storeFile)) {
    const store = createIdentityLinkStore(storeFile)
    for (const entry of entries) {
      const conflict = store.checkConflict({
        mcUuid: entry.targetUuid,
        mcName: entry.username,
        softmaxSub: entry.softmaxSub,
        kind: entry.kind,
        allowRebind: allowOverwrite
      })
      if (conflict) {
        conflicts.push(`identity store conflict for "${entry.username}": ${conflict}`)
      }
    }
  }

  return {
    serverDir,
    identityStorePath: storeFile,
    entries,
    fileMoves,
    jsonUpdates,
    agentBlocks,
    conflicts,
    ok: conflicts.length === 0
  }
}

/**
 * Execute (or dry-run) offline-UUID -> online-UUID + identity.softmax.com sub migration
 * with full preflight validation and automatic rollback across all stores on error.
 */
export async function applyAuthMeMigration ({
  serverDir,
  mappings,
  identityStorePath = null,
  issuer = DEFAULT_IDENTITY_ISSUER,
  dryRun = true,
  allowOverwrite = false,
  backupDir = null
}) {
  const plan = await planAuthMeMigration({ serverDir, mappings, identityStorePath, allowOverwrite })
  if (!plan.ok) {
    throw new Error(`Migration aborted due to conflicts:\n- ${plan.conflicts.join('\n- ')}`)
  }

  const report = {
    schemaVersion: '1.0.0',
    dryRun: Boolean(dryRun),
    serverDir,
    migratedAt: new Date().toISOString(),
    users: plan.entries,
    movedFiles: [],
    updatedJsonFiles: [],
    agentBlocks: { ...plan.agentBlocks, updatedAgents: 0, updatedPlacements: 0 },
    identityBindingsWritten: 0
  }

  if (dryRun) {
    report.movedFiles = plan.fileMoves.map((move) => ({
      from: path.relative(serverDir, move.from),
      to: path.relative(serverDir, move.to),
      unchanged: move.unchanged
    }))
    report.updatedJsonFiles = plan.jsonUpdates.map((item) => ({
      file: item.file,
      matchingRecords: item.matchingRecords
    }))
    return report
  }

  const backupRoot = backupDir || path.join(serverDir, `.authme-migration-backup-${Date.now()}`)
  const rollbackSteps = []

  const backupFile = (src) => {
    const rel = path.relative(serverDir, src)
    const safeRel = rel.startsWith('..') ? path.join('_external', path.basename(src)) : rel
    const dst = path.join(backupRoot, safeRel)
    mkdirSync(path.dirname(dst), { recursive: true })
    copyFileSync(src, dst)
    return dst
  }

  const rollbackAll = () => {
    for (let i = rollbackSteps.length - 1; i >= 0; i--) {
      try {
        rollbackSteps[i]()
      } catch {
        // Best-effort restore for every step; backupRoot remains preserved on disk.
      }
    }
  }

  try {
    for (const move of plan.fileMoves) {
      const sha256 = sha256File(move.from)
      if (!move.unchanged) {
        const srcBackup = backupFile(move.from)
        const dstExisted = existsSync(move.to)
        const dstBackup = dstExisted ? backupFile(move.to) : null
        renameSync(move.from, move.to)
        rollbackSteps.push(() => {
          copyFileSync(srcBackup, move.from)
          if (dstExisted && dstBackup) copyFileSync(dstBackup, move.to)
          else if (existsSync(move.to)) rmSync(move.to, { force: true })
        })
      }
      report.movedFiles.push({
        from: path.relative(serverDir, move.from),
        to: path.relative(serverDir, move.to),
        sha256,
        unchanged: move.unchanged
      })
    }

    const bySource = new Map(plan.entries.map((entry) => [entry.sourceUuid, entry]))
    for (const update of plan.jsonUpdates) {
      const jsonBackup = backupFile(update.path)
      const parsed = JSON.parse(readFileSync(update.path, 'utf8'))
      let updatedCount = 0
      for (const item of parsed) {
        if (!item || typeof item.uuid !== 'string') continue
        const match = bySource.get(item.uuid.toLowerCase())
        if (match) {
          item.uuid = match.targetUuid
          updatedCount++
        }
      }
      writeJsonAtomic(update.path, parsed)
      rollbackSteps.push(() => copyFileSync(jsonBackup, update.path))
      report.updatedJsonFiles.push({ file: update.file, updatedRecords: updatedCount })
    }

    if (plan.agentBlocks.present) {
      const dbBackup = backupFile(plan.agentBlocks.path)
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(plan.agentBlocks.path)
      try {
        db.exec('BEGIN IMMEDIATE')
        const updateAgents = allowOverwrite
          ? db.prepare('UPDATE OR REPLACE agents SET uuid = ? WHERE lower(uuid) = ?')
          : db.prepare('UPDATE agents SET uuid = ? WHERE lower(uuid) = ?')
        const updatePlacements = db.prepare('UPDATE placements SET uuid = ? WHERE lower(uuid) = ?')
        for (const entry of plan.entries) {
          if (entry.sourceUuid === entry.targetUuid) continue
          report.agentBlocks.updatedAgents += Number(updateAgents.run(entry.targetUuid, entry.sourceUuid).changes ?? 0)
          report.agentBlocks.updatedPlacements += Number(updatePlacements.run(entry.targetUuid, entry.sourceUuid).changes ?? 0)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        db.close()
      }
      rollbackSteps.push(() => copyFileSync(dbBackup, plan.agentBlocks.path))
    }

    const storeFile = plan.identityStorePath
    const storeExisted = existsSync(storeFile)
    const storeBackup = storeExisted ? backupFile(storeFile) : null
    rollbackSteps.push(() => {
      if (storeExisted && storeBackup) copyFileSync(storeBackup, storeFile)
      else if (existsSync(storeFile)) rmSync(storeFile, { force: true })
    })

    const store = createIdentityLinkStore(storeFile)
    for (const entry of plan.entries) {
      store.upsert({
        mcUuid: entry.targetUuid,
        mcName: entry.username,
        softmaxSub: entry.softmaxSub,
        issuer,
        kind: entry.kind,
        verifiedOnlineMode: entry.kind === 'human',
        migratedFromOfflineUuid: entry.sourceUuid,
        allowRebind: allowOverwrite
      })
      report.identityBindingsWritten++
    }

    report.backupDir = backupRoot
    report.identityStorePath = storeFile
    return report
  } catch (error) {
    rollbackAll()
    throw error
  }
}

// ---- CLI entrypoint ----
async function main () {
  const args = process.argv.slice(2)
  const flag = (name) => {
    const idx = args.indexOf(name)
    return idx >= 0 ? args[idx + 1] : null
  }
  const serverDir = flag('--server-dir')
  const mappingFile = flag('--map')
  const apply = args.includes('--apply')
  const allowOverwrite = args.includes('--allow-overwrite')
  const storePath = flag('--store')
  const issuer = flag('--issuer') || DEFAULT_IDENTITY_ISSUER

  if (!serverDir || !mappingFile || args.includes('--help')) {
    console.error('Usage: migrate-authme.mjs --server-dir <dir> --map <mappings.json> [--apply] [--allow-overwrite] [--store <path>] [--issuer <url>]')
    process.exit(args.includes('--help') ? 0 : 1)
  }

  const mappings = JSON.parse(readFileSync(mappingFile, 'utf8'))
  const report = await applyAuthMeMigration({
    serverDir: path.resolve(serverDir),
    mappings,
    identityStorePath: storePath ? path.resolve(storePath) : null,
    issuer,
    dryRun: !apply,
    allowOverwrite
  })
  console.log(JSON.stringify(report, null, 2))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`migrate-authme failed: ${error?.message || error}`)
    process.exit(1)
  })
}
