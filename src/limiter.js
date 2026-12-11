const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Outbound send limits, kept in memory only.
 *
 * These caps are what stands between a bug in the calling app (or a leaked
 * API key) and a WhatsApp number spraying strangers with messages — the
 * fastest way to get that number banned.
 *
 * A limit set to 0 is disabled.
 */
export class SendLimiter {
  #sent = [] // timestamps of the sends of the last 24 h
  #perNumber = new Map() // number -> timestamps of the last hour

  constructor({ maxPerMinute = 20, maxPerDay = 500, resendCooldownSeconds = 60, maxPerNumberPerHour = 5, now = () => Date.now() } = {}) {
    this.maxPerMinute = maxPerMinute
    this.maxPerDay = maxPerDay
    this.cooldownMs = resendCooldownSeconds * 1000
    this.maxPerNumberPerHour = maxPerNumberPerHour
    this.now = now
  }

  /**
   * Checks AND reserves one send in a single step, so two concurrent requests
   * cannot both slip under a limit.
   *
   * On success the caller gets `release()`, to hand the slot back when the
   * message could not be sent after all.
   *
   * @returns {{ ok: true, release: () => void } | { ok: false, reason: string, retryAfter: number }}
   */
  take(number) {
    const time = this.now()
    this.#prune(time)

    if (this.maxPerDay > 0 && this.#sent.length >= this.maxPerDay) {
      return deny('daily_limit', this.#sent[0] + DAY - time)
    }

    if (this.maxPerMinute > 0) {
      const recent = this.#sent.filter(sentAt => sentAt > time - MINUTE)
      if (recent.length >= this.maxPerMinute) {
        return deny('minute_limit', recent[0] + MINUTE - time)
      }
    }

    const history = this.#perNumber.get(number) ?? []
    if (this.cooldownMs > 0 && history.length > 0) {
      const elapsed = time - history[history.length - 1]
      if (elapsed < this.cooldownMs) return deny('resend_cooldown', this.cooldownMs - elapsed)
    }
    if (this.maxPerNumberPerHour > 0 && history.length >= this.maxPerNumberPerHour) {
      return deny('number_hourly_limit', history[0] + HOUR - time)
    }

    this.#sent.push(time)
    history.push(time)
    this.#perNumber.set(number, history)

    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        removeOne(this.#sent, time)
        const current = this.#perNumber.get(number)
        if (current) {
          removeOne(current, time)
          if (current.length === 0) this.#perNumber.delete(number)
        }
      },
    }
  }

  stats() {
    const time = this.now()
    this.#prune(time)
    return {
      sent_last_minute: this.#sent.filter(sentAt => sentAt > time - MINUTE).length,
      sent_last_24h: this.#sent.length,
      max_per_minute: this.maxPerMinute,
      max_per_day: this.maxPerDay,
    }
  }

  #prune(time) {
    while (this.#sent.length > 0 && this.#sent[0] <= time - DAY) this.#sent.shift()
    for (const [number, history] of this.#perNumber) {
      while (history.length > 0 && history[0] <= time - HOUR) history.shift()
      if (history.length === 0) this.#perNumber.delete(number)
    }
  }
}

function deny(reason, waitMs) {
  return { ok: false, reason, retryAfter: Math.max(1, Math.ceil(waitMs / 1000)) }
}

function removeOne(list, value) {
  const index = list.lastIndexOf(value)
  if (index !== -1) list.splice(index, 1)
}
