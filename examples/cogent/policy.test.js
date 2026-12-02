// policy.js must never choose a server by itself:  node --test examples/cogent/policy.test.js
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const test = require('node:test')

// A host under .invalid never resolves, and the timeout ends a run that did not exit by itself.
const run = (env) => spawnSync('node', [path.join(__dirname, 'policy.js')], {
  encoding: 'utf8',
  timeout: 10000,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }
})

test('with no server address it exits at once and says which address to use', () => {
  for (const env of [{}, { MC_HOST: 'eval.invalid' }, { MC_PORT: '443' }, { MC_HOST: 'eval.invalid', MC_PORT: 'https' }]) {
    const result = run(env)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /^No server address\. Write the host and port your user or their client's guide gave you into MC_HOST and MC_PORT/)
    assert.match(result.stderr, /join only that server/)
    assert.match(result.stderr, /shared live server, its address from a Softmax-hosted workspace is 52\.4\.250\.125 and port 443/)
  }
})

test('with an address it gets past that check', () => {
  // No Mineflayer in this directory, so loading it is what fails: the address was accepted.
  const result = run({ MC_HOST: 'eval.invalid', MC_PORT: '443', POLICY_MODULES: __dirname })
  assert.doesNotMatch(result.stderr, /No server address/)
  assert.match(result.stderr, /Cannot find module 'mineflayer'/)
})
