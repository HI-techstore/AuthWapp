import { GatewayError } from '../errors.js'

const HINT = 'LINKED_DEVICE=false: this gateway does not send codes itself. Verify numbers with POST /api/v1/inbound/start.'

/**
 * Stands in for the linked WhatsApp device when it is turned off (LINKED_DEVICE=false),
 * so that only the official inbound mode runs. Same interface as WhatsAppClient.
 */
export class DisabledClient {
  get state() {
    return 'disabled'
  }

  isReady() {
    return false
  }

  async waitUntilReady() {
    return false
  }

  getStatus() {
    return { state: 'disabled', connected: false, number: null, hint: HINT }
  }

  async sendText() {
    throw new GatewayError('not_connected', HINT, { status: 503 })
  }

  async start() {}
  async stop() {}
  async restart() {}
  async logout() {}
}
