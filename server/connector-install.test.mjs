// Real release integration test; needs Node >=24, bash, curl, sha256sum, npm,
// and network access to the pinned GitHub release and its npm dependencies.
// Run: node --test server/connector-install.test.mjs (under five minutes).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith('CRAFTMAX_') && key !== 'SOFTMAX_API' && key !== 'NODE_OPTIONS' && key !== 'NODE_PATH'))

function start(command, args, { cwd, env = cleanEnv, signal, timeout = 20_000 } = {}) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const capture = (chunk) => { output = (output + chunk).slice(-128_000) }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  const kill = (name = 'SIGKILL') => {
    if (child.pid) {
      try { process.kill(-child.pid, name) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
  }
  const abort = () => kill()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(kill, timeout)
  let finished = false
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, killedBy) => resolve({ code, killedBy, output }))
  }).finally(() => {
    finished = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  })
  return {
    done,
    get output() { return output },
    get finished() { return finished },
    async stop() {
      if (finished) return
      kill('SIGTERM')
      const force = setTimeout(kill, 2000)
      try { await done } finally { clearTimeout(force) }
    },
  }
}

async function run(command, args, options) {
  const result = await start(command, args, options).done
  assert.equal(result.code, 0, `${command} ${args.join(' ')} failed (${result.killedBy ?? result.code}):\n${result.output}`)
  return result.output
}

async function exists(file) {
  try { await lstat(file); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

// Include content, permissions and symlink destinations, not timestamps: a
// rejected install must not touch *any* installed dependency or runtime state.
async function snapshot(root) {
  const result = []
  async function visit(relative) {
    const file = path.join(root, relative)
    const info = await lstat(file)
    const mode = info.mode & 0o777
    if (info.isSymbolicLink()) result.push([relative, mode, 'link', await readlink(file)])
    else if (info.isDirectory()) {
      result.push([relative, mode, 'dir'])
      for (const name of (await readdir(file)).sort()) await visit(path.join(relative, name))
    } else {
      result.push([relative, mode, createHash('sha256').update(await readFile(file)).digest('hex')])
    }
  }
  await visit('')
  return result
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

async function close(server) {
  server.closeAllConnections()
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}

test('pinned released connector: install, upgrade, checksum guard and real wrapper', { timeout: 300_000 }, async (t) => {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'connector-install-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = path.join(root, 'server with spaces')
  const runtime = path.join(server, 'craftmax-gateway')
  const packageDir = path.join(runtime, 'node_modules', 'craftmax-connector')
  const versions = await readFile(path.join(here, 'versions.env'), 'utf8')
  const url = /^CRAFTMAX_CONNECTOR_URL=(.+)$/m.exec(versions)?.[1]
  const checksum = /^CRAFTMAX_CONNECTOR_SHA256=(.+)$/m.exec(versions)?.[1]
  assert.match(url ?? '', /^https:\/\/github\.com\/softmax-universe\/craftmax\/releases\/download\/.+\.tgz$/)
  assert.match(checksum ?? '', /^[a-f0-9]{64}$/)
  const install = (script = path.join(here, 'install-connector.sh'), env = cleanEnv) =>
    run('bash', [script, server], { env, signal: t.signal, timeout: 110_000 })

  await t.test('downloads and installs the pinned real release; imports do not start it', async () => {
    const output = await install()
    assert.match(output, /connector\.tgz['"]?: OK/)
    const pkg = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, 'craftmax-connector')
    assert.ok(url.endsWith(`/craftmax-connector-${pkg.version}.tgz`), 'installed version must match the pinned release URL')
    assert.equal(pkg.bin['craftmax-gateway'], './connector/gateway/gateway.mjs')
    assert.ok(await exists(path.join(runtime, 'node_modules', '.bin', 'craftmax-gateway')))
    assert.equal(await readFile(path.join(runtime, 'run-connector.sh'), 'utf8'), await readFile(path.join(here, 'run-connector.sh'), 'utf8'))
    const imported = await run(process.execPath, ['--input-type=module', '-e', `
      await import('craftmax-connector');
      const gateway = await import('craftmax-connector/gateway');
      await import('craftmax-connector/cogent');
      if (typeof gateway.Links !== 'function') throw new Error('missing gateway export');
      console.log('imported-without-startup');
    `], {
      cwd: runtime,
      env: { ...cleanEnv, CRAFTMAX_ADAPTER_DIR: path.join(root, 'absent-adapter'), CRAFTMAX_LINKS: path.join(root, 'must-not-be-created.json') },
      signal: t.signal,
      timeout: 10_000,
    })
    assert.equal(imported.trim(), 'imported-without-startup')
    assert.equal(await exists(path.join(root, 'must-not-be-created.json')), false)
    assert.equal(await exists(path.join(runtime, 'links.json')), false)
  })

  const linksFile = path.join(runtime, 'links.json')
  const ledger = path.join(runtime, 'text-ledger', 'nested', 'refusals.jsonl')
  const links = `${JSON.stringify({ links: [{ player: 'ExistingPlayer', account: 'existing@example.test', workspace: 'existing-workspace', token: 'existing-test-token' }] }, null, 2)}\n`
  const ledgerText = '{"reason":"preserve-this-existing-ledger"}\n'
  await writeFile(linksFile, links, { mode: 0o600 })
  await chmod(linksFile, 0o600)
  await mkdir(path.dirname(ledger), { recursive: true })
  await writeFile(ledger, ledgerText, { mode: 0o600 })
  const stateSnapshot = () => Promise.all([snapshot(linksFile), snapshot(path.join(runtime, 'text-ledger'))])
  const originalState = await stateSnapshot()

  await t.test('successful reinstall replaces dependencies while preserving private links and ledger', async () => {
    const stale = path.join(runtime, 'node_modules', 'old-install-sentinel')
    await writeFile(stale, 'must disappear during upgrade')
    await install()
    assert.equal(await exists(stale), false, 'upgrade must replace the installed dependency tree')
    assert.deepEqual(await stateSnapshot(), originalState)
    assert.equal((await lstat(linksFile)).mode & 0o777, 0o600)
    assert.ok(await exists(path.join(runtime, 'node_modules', '.bin', 'craftmax-gateway')))
  })

  for (const [name, badChecksum] of [
    ['malformed checksum', 'not-a-sha256'],
    ['mismatched checksum', `${checksum[0] === '0' ? '1' : '0'}${checksum.slice(1)}`],
  ]) {
    await t.test(`${name} fails before npm and leaves installed package and state unchanged`, async () => {
      const fixture = path.join(root, name)
      const bin = path.join(fixture, 'bin')
      await mkdir(bin, { recursive: true })
      for (const script of ['install-connector.sh', 'run-connector.sh']) await copyFile(path.join(here, script), path.join(fixture, script))
      await writeFile(path.join(fixture, 'versions.env'), versions.replace(/^CRAFTMAX_CONNECTOR_SHA256=.+$/m, `CRAFTMAX_CONNECTOR_SHA256=${badChecksum}`))
      const marker = path.join(fixture, 'npm-was-run')
      await writeFile(path.join(bin, 'npm'), '#!/usr/bin/env bash\nprintf "npm invoked\\n" >> "$NPM_TEST_MARKER"\nexit 99\n', { mode: 0o755 })
      const before = await snapshot(runtime)
      const result = await start('bash', [path.join(fixture, 'install-connector.sh'), server], {
        env: { ...cleanEnv, PATH: `${bin}${path.delimiter}${cleanEnv.PATH}`, NPM_TEST_MARKER: marker },
        signal: t.signal,
        timeout: 30_000,
      }).done
      assert.notEqual(result.code, 0, result.output)
      assert.equal(result.killedBy, null, `checksum rejection must not be a timeout:\n${result.output}`)
      assert.match(result.output, /sha256|checksum|formatted/i)
      assert.equal(await exists(marker), false, 'npm must never run before checksum validation')
      assert.deepEqual(await snapshot(runtime), before)
      assert.deepEqual((await readdir(server)).filter((file) => file.startsWith('.connector-install.')), [], 'failed staging directories must be cleaned')
    })
  }

  await t.test('installed wrapper serves health and refuses a bad bearer without storing a link', async () => {
    const adapter = path.join(server, 'plugins', 'CraftmaxAdapter')
    await mkdir(adapter, { recursive: true })
    await writeFile(path.join(adapter, 'adapter.token'), 'dummy-test-adapter-token\n', { mode: 0o600 })
    await writeFile(path.join(adapter, 'player-key'), Buffer.alloc(32, 7), { mode: 0o600 })
    await writeFile(path.join(adapter, 'classes.yml'), 'default: adult\n')
    const requests = []
    const softmax = createServer((request, response) => {
      requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization })
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end('{"error":"invalid_token"}')
    })
    const apiPort = await listen(softmax)
    t.after(() => close(softmax))
    // Reserve an ephemeral loopback port, then hand it to the real gateway.
    const reservation = createServer()
    const port = await listen(reservation)
    await close(reservation)
    const before = await stateSnapshot()
    const child = start('bash', [path.join(runtime, 'run-connector.sh')], {
      cwd: root,
      env: { ...cleanEnv, CRAFTMAX_LISTEN: `127.0.0.1:${port}`, CRAFTMAX_ADAPTER_URL: `ws://127.0.0.1:${apiPort}`, SOFTMAX_API: `http://127.0.0.1:${apiPort}` },
      signal: t.signal,
      timeout: 25_000,
    })
    t.after(() => child.stop())
    const base = `http://127.0.0.1:${port}`
    let health
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      assert.equal(child.finished, false, `wrapper exited before health was available:\n${child.output}`)
      try { health = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(500) }) } catch {}
      if (health?.ok) break
      await sleep(100, undefined, { signal: t.signal })
    }
    assert.equal(health?.status, 200, `health did not become accessible:\n${child.output}`)
    const initialHealth = await health.json()
    assert.equal(initialHealth.links, 1, 'wrapper must read the existing runtime links rather than package-local state')
    assert.equal(initialHealth.adapter_connected, false, 'no real adapter server is required for gateway HTTP health')
    const response = await fetch(`${base}/v1/link`, {
      method: 'PUT',
      headers: { authorization: 'Bearer deliberately-invalid-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ player: 'TestPlayer' }),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: 'invalid_token' })
    assert.match(response.headers.get('www-authenticate') ?? '', /Bearer/)
    assert.deepEqual(requests.filter((request) => request.url === '/whoami'), [
      { method: 'GET', url: '/whoami', authorization: 'Bearer deliberately-invalid-test-token' },
    ])
    assert.equal(requests.some((request) => request.url === '/v2/hermes'), false, 'a refused token must not proceed to workspace lookup')
    const afterHealth = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2000) })
    assert.equal(afterHealth.status, 200)
    assert.equal((await afterHealth.json()).links, 1)
    await child.stop()
    assert.deepEqual(await stateSnapshot(), before, 'invalid credentials must not change links or the ledger')
    assert.equal(await readFile(linksFile, 'utf8'), links)
    assert.equal((await lstat(linksFile)).mode & 0o777, 0o600)
    assert.equal(await exists(path.join(packageDir, 'connector', 'gateway', 'links.json')), false)
  })
})
