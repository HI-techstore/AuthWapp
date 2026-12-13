import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/**
 * The official WhatsApp Business Platform (Cloud API, hosted by Meta).
 *
 * AuthWapp uses it in one direction only: receiving the visitor's message through the
 * webhook, then optionally answering it. A reply sent within 24 hours of the visitor's
 * own message is a free-form "service" message: check Meta's current pricing for your
 * country before relying on it being free.
 */

/** True when the X-Hub-Signature-256 header proves Meta sent these exact bytes. */
export function validSignature(rawBody, header, appSecret) {
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false
  const given = Buffer.from(header.slice('sha256='.length), 'hex')
  const expected = createHmac('sha256', appSecret).update(rawBody).digest()
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** Compares two secrets without leaking, through timing, how much of them matched. */
export function sameSecret(given, expected) {
  if (typeof given !== 'string') return false
  const digest = value => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(given), digest(expected))
}

/**
 * Sends the confirmation message back to the visitor. Without a phone number id and an
 * access token, nothing is sent: the visitor simply sees the result on the website.
 */
export function createCloudApi({ phoneNumberId, accessToken, graphVersion, log, fetchImpl = globalThis.fetch }) {
  const canReply = Boolean(phoneNumberId && accessToken)

  return {
    canReply,

    async reply(toDigits, text) {
      if (!canReply) return false
      const url = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(phoneNumberId)}/messages`
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: toDigits,
            type: 'text',
            text: { body: text, preview_url: false },
          }),
          signal: AbortSignal.timeout(10_000),
        })
        if (!response.ok) {
          // The body may repeat the recipient: only the status is logged.
          log.warn(`The WhatsApp Cloud API refused the confirmation message (HTTP ${response.status}).`)
          return false
        }
        return true
      } catch (err) {
        log.warn(`Could not reach the WhatsApp Cloud API: ${err?.name === 'TimeoutError' ? 'timed out' : err?.message ?? err}`)
        return false
      }
    },
  }
}
