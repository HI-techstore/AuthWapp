/**
 * The WhatsApp library keeps one "message-secret" record for every message it sends, receives
 * or syncs, with no age limit, so that a later reaction, poll vote or edit can be decrypted.
 * A gateway that only sends codes never needs them, and their names spell out who the account
 * talks to (on a number with a chat history, hundreds are written the moment it is linked).
 */
export const DISCARDED_RECORD_TYPES = ['message-secret']

const isDiscarded = type => DISCARDED_RECORD_TYPES.includes(type)
const nothing = async function* () {}

/**
 * Wraps the library's key store so that those records never reach the disk:
 * a write is dropped, and a lookup finds nothing. Everything else goes through untouched.
 */
export function withoutMessageRecords(store) {
  return {
    ...store,
    get: async (type, ids) => (isDiscarded(type) ? {} : store.get(type, ids)),
    set: async data => {
      const kept = Object.fromEntries(Object.entries(data).filter(([type]) => !isDiscarded(type)))
      if (Object.keys(kept).length > 0) await store.set(kept)
    },
    ...(store.list && { list: type => (isDiscarded(type) ? nothing() : store.list(type)) }),
    ...(store.listIds && { listIds: type => (isDiscarded(type) ? nothing() : store.listIds(type)) }),
  }
}
