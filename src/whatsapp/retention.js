import { readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { DISCARDED_RECORD_TYPES } from './key-store.js'

/**
 * WhatsApp's end-to-end encryption needs some state for every device a message is sent to.
 * The library keeps it as small files in the session folder, named `${type}-${id}.json`
 * (plus `.bak` / `.tmp` copies), and never deletes them: left alone, the folder would hold
 * the identifier of everyone who ever received a code.
 *
 * Every type listed here can be rebuilt on demand (the next message to that number simply
 * negotiates a fresh encryption session), so records that have not been touched for a while
 * are safe to delete. The account's own credentials and keys use other types and are never
 * touched.
 */
const RECIPIENT_RECORD_TYPES = ['session', 'identity-key', 'device-list', 'lid-mapping']

/**
 * The contact token WhatsApp hands out for each recipient. The library only expires these when the
 * account shows as online, which the gateway never does, so they are pruned here. They are kept for
 * at least four weeks, the lifetime WhatsApp itself gives them.
 */
const TOKEN_RECORD_TYPE = 'tctoken'
const TOKEN_MIN_AGE_MS = 28 * 24 * 60 * 60 * 1000
/** The library's list of every token it holds. It is rebuilt from the tokens that remain. */
const TOKEN_INDEX_FILE = 'tctoken-__index.json'

const recordType = (name, types) => types.find(type => name.startsWith(`${type}-`))

/**
 * Deletes per-recipient records that were last written more than `maxAgeMs` ago.
 * Per-message records, which the gateway no longer lets the library write (see key-store.js),
 * are deleted whatever their age: any that is found was left by an earlier version.
 *
 * @param {string} authDir the session folder
 * @param {object} options
 * @param {number} options.maxAgeMs
 * @param {string[]} [options.keep] identifiers of the gateway's own account (its number and its LID,
 *   digits only): records about its own devices are kept, the phone and the gateway rely on them.
 * @param {number} [options.now]
 * @returns {Promise<{ removed: number, failed: number }>} files deleted, and files that could not be
 */
export async function pruneRecipientData(authDir, { maxAgeMs, keep = [], now = Date.now() }) {
  const own = keep.filter(id => typeof id === 'string' && id.length >= 5)

  let names
  try {
    names = await readdir(authDir)
  } catch (err) {
    if (err.code === 'ENOENT') return { removed: 0, failed: 0 }
    throw err
  }

  // A record and its .bak / .tmp copies go together: a surviving backup would be read back as the record.
  const records = new Map()
  for (const name of names) {
    const base = name.replace(/\.(?:bak|tmp)$/, '')
    if (!base.endsWith('.json')) continue

    if (base === TOKEN_INDEX_FILE) continue
    const isMessageRecord = Boolean(recordType(base, DISCARDED_RECORD_TYPES))
    const isToken = base.startsWith(`${TOKEN_RECORD_TYPE}-`)
    if (!isMessageRecord && !isToken && !recordType(base, RECIPIENT_RECORD_TYPES)) continue
    if (!isMessageRecord && own.some(id => base.includes(id))) continue

    if (!records.has(base)) records.set(base, { files: [], always: isMessageRecord, token: isToken })
    records.get(base).files.push(name)
  }

  const cutoff = now - maxAgeMs
  const tokenCutoff = now - Math.max(maxAgeMs, TOKEN_MIN_AGE_MS)
  let removed = 0
  let failed = 0
  let tokensRemoved = false

  for (const { files, always, token } of records.values()) {
    if (!always) {
      let newest = 0
      for (const name of files) {
        const info = await stat(path.join(authDir, name)).catch(() => null)
        if (info) newest = Math.max(newest, info.mtimeMs)
      }
      // Nothing left to look at, or still in use.
      if (newest === 0 || newest > (token ? tokenCutoff : cutoff)) continue
      if (token) tokensRemoved = true
    }

    for (const name of files) {
      try {
        await unlink(path.join(authDir, name))
        removed += 1
      } catch (err) {
        // Already gone is fine; a file the library holds open right now waits for the next pass.
        if (err.code !== 'ENOENT') failed += 1
      }
    }
  }

  // The list would otherwise keep naming the recipients whose tokens were just deleted.
  if (tokensRemoved) {
    for (const name of names) {
      if (name.replace(/.(?:bak|tmp)$/, '') !== TOKEN_INDEX_FILE) continue
      await unlink(path.join(authDir, name)).then(() => { removed += 1 }, err => { if (err.code !== 'ENOENT') failed += 1 })
    }
  }

  return { removed, failed }
}
