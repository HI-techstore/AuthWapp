import { randomBytes } from 'node:crypto'
import { maskPhone } from '../phone.js'

/**
 * Stand-in WhatsApp client for development (DRY_RUN=true).
 *
 * Nothing reaches WhatsApp: the message is printed in the gateway terminal,
 * so an app can be built and tested without a linked number.
 * Same interface as WhatsAppClient.
 */
export class DryRunClient {
  #startedAt = Date.now()
  #started = false

  constructor({ log }) {
    this.log = log
  }

  get state() {
    return this.#started ? 'connected' : 'stopped'
  }

  isReady() {
    return this.#started
  }

  async start() {
    this.#started = true
    this.#startedAt = Date.now()
    this.log.warn('DRY_RUN mode: no message is sent to WhatsApp, codes are printed here instead.')
  }

  async stop() {
    this.#started = false
  }

  async restart() {
    this.#started = true
  }

  async logout() {}

  async waitUntilReady() {
    return this.#started
  }

  getStatus() {
    return {
      state: this.state,
      connected: this.#started,
      since: new Date(this.#startedAt).toISOString(),
      number: null,
      last_error: null,
      restriction: null,
      new_chat_quota: null,
      hint: 'DRY_RUN mode: no message is really sent.',
    }
  }

  async sendText(digits, text) {
    const id = `DRYRUN-${randomBytes(6).toString('hex').toUpperCase()}`
    this.log.info(`[DRY_RUN] Message for ${maskPhone(digits)}:\n${text.replace(/^/gm, '    | ')}`)
    return { id }
  }
}
