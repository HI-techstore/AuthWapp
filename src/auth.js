import { createHash, timingSafeEqual } from 'node:crypto'

const digest = value => createHash('sha256').update(value).digest()

/**
 * API key authentication: `Authorization: Bearer <key>`.
 *
 * Keys are compared as SHA-256 digests in constant time, so the comparison
 * leaks neither the length of a key nor how many of its characters matched.
 * Several keys may be active at once, which allows rotating a key without
 * downtime.
 */
export function createAuthenticator(apiKeys) {
  const expected = apiKeys.map(digest)

  return function authenticate(headers) {
    const header = headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
    if (!match) return false

    const presented = digest(match[1])
    let authenticated = false
    // No early exit: every configured key is always compared.
    for (const hash of expected) {
      if (timingSafeEqual(hash, presented)) authenticated = true
    }
    return authenticated
  }
}
