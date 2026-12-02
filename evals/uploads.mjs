// Sending the eval's files to the platform. EVAL_UPLOADS is a JSON object
// that maps a file name to a URL which accepts one HTTP PUT of that file's
// bytes. The URLs are secrets: nothing here prints one, or an error text
// that could hold one.
import { readFile } from 'node:fs/promises'
import { sleep } from './wait.mjs'

/** Read EVAL_UPLOADS. Throws when it is not an object of name to http(s) URL. */
export function parseUploads (text) {
  let uploads
  try {
    uploads = JSON.parse(text)
  } catch {
    throw new Error('EVAL_UPLOADS is not JSON')
  }
  if (!uploads || typeof uploads !== 'object' || Array.isArray(uploads)) throw new Error('EVAL_UPLOADS is not a JSON object')
  for (const [name, url] of Object.entries(uploads)) {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error(`EVAL_UPLOADS: the value for ${name} is not an http or https URL`)
  }
  return uploads
}

/**
 * The JSON text of a file. A chat line cut in the middle of an emoji leaves
 * half a character, which JSON can write but the platform's database
 * refuses; such a half becomes U+FFFD here.
 */
export function jsonText (value, space) {
  return JSON.stringify(value, (key, item) => typeof item === 'string' ? item.toWellFormed() : item, space)
}

/**
 * PUT one file, trying a few times.
 * @param giveUpAt a time (ms) after which no try is running or started
 * @returns {Promise<boolean>} true when the URL accepted it
 */
export async function putFile ({ name, url, body, tries = 4, timeoutMs = 120000, waitMs = 1000, giveUpAt = Infinity, log = () => {} }) {
  for (let attempt = 1; attempt <= tries; attempt++) {
    const left = giveUpAt - Date.now()
    if (left <= 0) {
      log(`upload of ${name}: no time is left for it`)
      return false
    }
    let failure
    try {
      const response = await fetch(url, { method: 'PUT', body, signal: AbortSignal.timeout(Math.min(timeoutMs, left)) })
      await response.arrayBuffer().catch(() => {})
      if (response.ok) {
        log(`uploaded ${name} (${body.length} bytes)`)
        return true
      }
      failure = `HTTP ${response.status}`
    } catch (error) {
      // Only a short code: the error's own text can name the URL.
      failure = error?.cause?.code || error?.name || 'failed'
    }
    log(`upload of ${name}, try ${attempt} of ${tries}: ${failure}`)
    if (attempt < tries) await sleep(waitMs * attempt)
  }
  return false
}

/**
 * Upload the files that exist, in the order given. Put results.json last.
 * @param files [{ name, path }], where a path of null means there is no such file
 * @param uploads the object parseUploads returned
 * @param othersBudgetMs the time the files other than results.json may take
 *   between them. results.json is the eval's result, and a large file that
 *   is retried must not use up the time the pod has left to send it.
 * @returns {Promise<string[]>} the names that were accepted
 */
export async function uploadFiles ({ files, uploads, log = () => {}, othersBudgetMs = Infinity, ...putOptions }) {
  const accepted = []
  const othersGiveUpAt = Date.now() + othersBudgetMs
  for (const { name, path } of files) {
    if (!path) {
      log(`${name} was not made, so it is not uploaded`)
      continue
    }
    if (!uploads[name]) {
      log(`EVAL_UPLOADS has no URL for ${name}, so it is not uploaded`)
      continue
    }
    let body
    try {
      body = await readFile(path)
    } catch {
      log(`${name} could not be read, so it is not uploaded`)
      continue
    }
    const giveUpAt = name === 'results.json' ? Infinity : othersGiveUpAt
    if (await putFile({ name, url: uploads[name], body, log, giveUpAt, ...putOptions })) accepted.push(name)
  }
  return accepted
}
