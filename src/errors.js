/**
 * An error the API reports to the caller: a stable machine-readable code,
 * a human-readable message and the HTTP status to answer with.
 */
export class GatewayError extends Error {
  /**
   * @param {string} code machine-readable code, e.g. "rate_limited"
   * @param {string} message
   * @param {object} [options]
   * @param {number} [options.status] HTTP status
   * @param {number} [options.retryAfter] seconds before the caller may try again
   * @param {object} [options.extra] extra fields merged into the JSON answer
   * @param {object} [options.headers] extra HTTP response headers
   */
  constructor(code, message, { status = 500, retryAfter, extra, headers } = {}) {
    super(message)
    this.name = 'GatewayError'
    this.code = code
    this.status = status
    this.retryAfter = retryAfter
    this.extra = extra
    this.headers = headers
  }
}
