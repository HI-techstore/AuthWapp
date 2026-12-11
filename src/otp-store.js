import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

/**
 * Pending one-time passwords, kept in memory only.
 *
 * Nothing is written to disk: a restart simply invalidates the codes still
 * waiting (they live a few minutes anyway). Codes are not even held in clear
 * in memory — only an HMAC keyed with a random per-process secret.
 *
 * One code is active per (phone, purpose): asking for a new one replaces the
 * previous one, and a code issued for "login" cannot confirm a "payment".
 */
export class OtpStore {
  #pending = new Map() // "purpose:digits" -> { hash, expiresAt, attempts }
  #secret = randomBytes(32)
  #issuedSinceSweep = 0

  constructor({ length = 6, ttlSeconds = 300, maxAttempts = 5, maxEntries = 100_000, now = () => Date.now() } = {}) {
    this.length = length
    this.ttlSeconds = ttlSeconds
    this.maxAttempts = maxAttempts
    this.maxEntries = maxEntries
    this.now = now
  }

  get size() {
    return this.#pending.size
  }

  /** A numeric code drawn from the system CSPRNG, leading zeros included. */
  generateCode() {
    let code = ''
    for (let index = 0; index < this.length; index += 1) code += randomInt(0, 10)
    return code
  }

  /** Registers `code` as the only valid code for this phone and purpose. */
  issue(digits, purpose, code) {
    const time = this.now()
    this.#issuedSinceSweep += 1
    if (this.#issuedSinceSweep >= 500 || this.#pending.size >= this.maxEntries) this.#sweep(time)

    const key = keyOf(digits, purpose)
    this.#pending.delete(key) // re-insert, so the Map stays ordered by issue time
    this.#pending.set(key, { hash: this.#hash(key, code), expiresAt: time + this.ttlSeconds * 1000, attempts: 0 })
    return { expiresIn: this.ttlSeconds }
  }

  /**
   * Checks a code. A correct code is consumed: it works exactly once.
   * After `maxAttempts` wrong guesses the code is destroyed.
   *
   * @returns {{ verified: true } | { verified: false, reason: 'code_expired' | 'invalid_code' | 'too_many_attempts', remainingAttempts?: number }}
   */
  verify(digits, purpose, code) {
    const key = keyOf(digits, purpose)
    const entry = this.#pending.get(key)

    // Never requested, already used, or expired: indistinguishable on purpose.
    if (!entry || entry.expiresAt <= this.now()) {
      this.#pending.delete(key)
      return { verified: false, reason: 'code_expired' }
    }

    if (timingSafeEqual(entry.hash, this.#hash(key, String(code)))) {
      this.#pending.delete(key)
      return { verified: true }
    }

    entry.attempts += 1
    if (entry.attempts >= this.maxAttempts) {
      this.#pending.delete(key)
      return { verified: false, reason: 'too_many_attempts', remainingAttempts: 0 }
    }
    return { verified: false, reason: 'invalid_code', remainingAttempts: this.maxAttempts - entry.attempts }
  }

  #hash(key, code) {
    return createHmac('sha256', this.#secret).update(`${key}\n${code}`).digest()
  }

  #sweep(time) {
    this.#issuedSinceSweep = 0
    for (const [key, entry] of this.#pending) {
      if (entry.expiresAt <= time) this.#pending.delete(key)
    }
    // Still full of live codes: drop the oldest ones rather than grow without bound.
    while (this.#pending.size >= this.maxEntries) {
      this.#pending.delete(this.#pending.keys().next().value)
    }
  }
}

function keyOf(digits, purpose) {
  return `${purpose}:${digits}`
}
