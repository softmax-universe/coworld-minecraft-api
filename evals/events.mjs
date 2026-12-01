// The event log of one eval: what was said and by whom, each task's start
// and result, and what each check read from the world. It is written as
// <eval id>.events.json and sent to Softmax with the results.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const MAX_EVENTS = 50000

export function createEventLog ({ evalId, names, now = Date.now }) {
  const log = { evalId, startedAt: new Date(now()).toISOString(), endedAt: null, names, eventsCut: false, events: [] }
  return {
    data: log,
    /** Add one event. `kind` is chat, whisper, server, invite, ready, task, check, result or note. */
    add (kind, fields = {}) {
      if (log.events.length >= MAX_EVENTS) {
        log.eventsCut = true
        return
      }
      log.events.push({ at: new Date(now()).toISOString(), kind, ...fields })
    },
    write (file) {
      log.endedAt = new Date(now()).toISOString()
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(log, null, 1))
      return file
    }
  }
}
