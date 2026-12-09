#!/usr/bin/env node
// A tiny stand-in for the platform's storage, for manual runs: it accepts
// PUT /<name>, keeps each body as a file, and prints the EVAL_UPLOADS value
// to give the eval.
//
//   node evals/dev/receiver.mjs [directory] [port]
//
// Default: ./eval-files and port 8765. From inside the eval image, the host's
// name is host.docker.internal: set RECEIVER_HOST to that.
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const dir = path.resolve(process.argv[2] || 'eval-files')
const port = Number(process.argv[3] || 8765)
const host = process.env.RECEIVER_HOST || '127.0.0.1'
const NAMES = [
  'pilot.packets.txt', 'events.json',
  // The recordings that start at a task: one for each task after a suite's first.
  'pilot.walk-to-marker.packets.txt', 'pilot.gather-logs.packets.txt', 'pilot.craft-table.packets.txt', 'pilot.build-house.packets.txt',
  'results.json'
]

mkdirSync(dir, { recursive: true })
http.createServer((request, response) => {
  const name = path.basename(request.url)
  if (request.method !== 'PUT' || !NAMES.includes(name)) return response.writeHead(404).end()
  const chunks = []
  request.on('data', (chunk) => chunks.push(chunk))
  request.on('end', () => {
    const body = Buffer.concat(chunks)
    writeFileSync(path.join(dir, name), body)
    console.error(`received ${name} (${body.length} bytes) -> ${path.join(dir, name)}`)
    response.writeHead(200).end()
  })
}).listen(port, () => {
  console.error(`keeping files in ${dir}. Give the eval:`)
  console.log(`EVAL_UPLOADS='${JSON.stringify(Object.fromEntries(NAMES.map((name) => [name, `http://${host}:${port}/${name}`])))}'`)
})
