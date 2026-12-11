#!/usr/bin/env node
// Stands in for Softmax in front of a local AIDE harness (softmax-universe/aide-harness,
// `npm start`, whose relay listens on 127.0.0.1:8787 and takes any credential).
// The gateway asks Softmax two things before it links a player: whose the
// credential is, and which workspace is theirs. The harness's relay answers
// neither, so this does, and passes every WebSocket on to the relay untouched.
//
//   node dev/local-softmax.mjs [port] [relay host:port] [workspace id]
//
// Then run the helper suite with SOFTMAX_API_URL=http://127.0.0.1:<port> and any COGENT_CREDENTIAL.
import { createServer } from 'node:http'
import { connect } from 'node:net'

const port = Number(process.argv[2] ?? 8786)
const [relayHost, relayPort] = (process.argv[3] ?? '127.0.0.1:8787').split(':')
const workspace = process.argv[4] ?? 'ws_local'

const answers = {
  '/whoami': { subject_type: 'user', user_email: 'local@example.test' },
  '/v2/hermes': { provisioning_id: workspace, status: 'ready' }
}
const server = createServer((request, response) => {
  const answer = request.method === 'GET' && answers[new URL(request.url, 'http://local').pathname]
  response.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' })
  response.end(JSON.stringify(answer || { error: 'not_found' }))
})
server.on('upgrade', (request, socket, head) => {
  const relay = connect(Number(relayPort), relayHost, () => {
    const headers = Object.entries(request.headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')
    relay.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`)
    relay.write(head)
    socket.pipe(relay).pipe(socket)
  })
  for (const end of [socket, relay]) end.on('error', () => { socket.destroy(); relay.destroy() })
})
server.listen(port, '127.0.0.1', () => console.log(`Softmax stand-in on http://127.0.0.1:${port}, relay ${relayHost}:${relayPort}, workspace ${workspace}`))
