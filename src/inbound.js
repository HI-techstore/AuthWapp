import { randomBytes, randomInt } from 'node:crypto'

/**
 * Verification by inbound message, for the official WhatsApp Business Platform.
 *
 * Instead of sending a code, the gateway hands the application a short code to show
 * the visitor, with a link that opens WhatsApp on a message containing it. When the
 * visitor sends that message to the business number, Meta forwards it to the gateway,
 * and WhatsApp itself vouches for the sender's number: nothing has to be typed back.
 *
 * Challenges live in memory only, like the codes of the linked-device mode.
 */

// No 0/O or 1/I: the code is read on a screen and may be typed by hand.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const TOKEN_LENGTH = 6
const PREFIX = 'AW-'

/** Finds a challenge code in a message, however it was typed ("aw-7k3f9q", "AW 7K3F9Q"). */
const TOKEN_IN_TEXT = /\bAW[-\s]?([A-HJ-NP-Z2-9]{6})\b/i

const MESSAGES = {
  en: {
    request: ({ app, token }) => `Hello${app ? ` ${app}` : ''}, here is my verification code: ${token}`,
    verified: ({ app }) => `Your number is verified.${app ? ` You can go back to ${app}.` : ''}`,
  },
  fr: {
    request: ({ app, token }) => `Bonjour${app ? ` ${app}` : ''}, voici mon code de vérification : ${token}`,
    verified: ({ app }) => `Votre numéro est vérifié.${app ? ` Vous pouvez retourner sur ${app}.` : ''}`,
  },
}

export class InboundStore {
  #byId = new Map()
  #byToken = new Map()

  /**
   * @param {object} options
   * @param {number} options.ttlSeconds how long the visitor has to send the message
   * @param {number} [options.maxEntries] challenges kept at most, all states together
   * @param {() => number} [options.now]
   */
  constructor({ ttlSeconds, maxEntries = 10_000, now = () => Date.now() }) {
    this.ttlMs = ttlSeconds * 1000
    this.maxEntries = maxEntries
    this.now = now
  }

  get size() {
    return this.#byId.size
  }

  /**
   * @param {object} options
   * @param {string} options.purpose
   * @param {string|null} [options.expectedDigits] when set, only a message from this number completes it
   * @param {string} options.locale
   * @returns {{ id: string, token: string, expiresIn: number } | null} null when the store is full
   */
  create({ purpose, expectedDigits = null, locale }) {
    if (this.#byId.size >= this.maxEntries) this.#sweep()
    if (this.#byId.size >= this.maxEntries) return null

    let token
    do {
      token = PREFIX + Array.from({ length: TOKEN_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
    } while (this.#byToken.has(token))

    // The id is what the application keeps (in its session) to ask for the result.
    const id = randomBytes(16).toString('hex')
    const challenge = { id, token, purpose, expectedDigits, locale, phone: null, expiresAt: this.now() + this.ttlMs }
    this.#byId.set(id, challenge)
    this.#byToken.set(token, challenge)
    return { id, token, expiresIn: Math.round(this.ttlMs / 1000) }
  }

  /**
   * Called for each text message received on the business number.
   * @returns {{ verified: true, challenge: object } | { verified: false, reason: string }}
   */
  matchMessage(fromDigits, text) {
    const found = TOKEN_IN_TEXT.exec(text)
    if (!found) return { verified: false, reason: 'no_code' }

    const challenge = this.#byToken.get(PREFIX + found[1].toUpperCase())
    if (!challenge || challenge.expiresAt <= this.now()) return { verified: false, reason: 'unknown_code' }
    if (challenge.phone) return { verified: false, reason: 'already_verified' }
    // The application said which number it expects: a message from any other one changes nothing,
    // so a code shown to someone else cannot be completed from a stranger's phone.
    if (challenge.expectedDigits && challenge.expectedDigits !== fromDigits) return { verified: false, reason: 'wrong_number' }

    challenge.phone = fromDigits
    return { verified: true, challenge }
  }

  /**
   * The result for the application. A verified result is handed out once, then forgotten.
   * @returns {{ status: 'pending' | 'verified' | 'expired', phone?: string, purpose?: string }}
   */
  status(id) {
    const challenge = typeof id === 'string' ? this.#byId.get(id) : undefined
    if (!challenge) return { status: 'expired' }

    if (challenge.phone) {
      this.#remove(challenge)
      return { status: 'verified', phone: challenge.phone, purpose: challenge.purpose }
    }
    if (challenge.expiresAt <= this.now()) {
      this.#remove(challenge)
      return { status: 'expired' }
    }
    return { status: 'pending', purpose: challenge.purpose }
  }

  #remove(challenge) {
    this.#byId.delete(challenge.id)
    this.#byToken.delete(challenge.token)
  }

  #sweep() {
    const now = this.now()
    for (const challenge of this.#byId.values()) {
      // A verified result is kept until its time is up, so a slow application can still collect it.
      if (challenge.expiresAt <= now) this.#remove(challenge)
    }
  }
}

/** "fr_FR", "FR" -> "fr"; anything else -> the fallback, or English. */
export function inboundLocale(locale, fallback = 'en') {
  const short = typeof locale === 'string' ? locale.toLowerCase().split(/[-_]/)[0] : ''
  if (Object.hasOwn(MESSAGES, short)) return short
  return Object.hasOwn(MESSAGES, fallback) ? fallback : 'en'
}

export function renderInboundRequest({ token, locale, appName = '' }) {
  return MESSAGES[locale].request({ token, app: appName })
}

export function renderInboundConfirmation({ locale, appName = '' }) {
  return MESSAGES[locale].verified({ app: appName })
}
