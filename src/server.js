import http from 'node:http'
import { GatewayError } from './errors.js'
import { inboundLocale, renderInboundConfirmation, renderInboundRequest } from './inbound.js'
import { maskPhone, normalizePhone, PhoneError } from './phone.js'
import { sameSecret, validSignature } from './whatsapp/cloud.js'
import { renderOtpMessage } from './templates.js'

const MAX_BODY_BYTES = 16 * 1024
// Meta may batch several events in one webhook call.
const MAX_WEBHOOK_BYTES = 256 * 1024
/** A handler returning { [TEXT]: string } answers in plain text instead of JSON. */
const TEXT = Symbol('text')
const DEFAULT_PURPOSE = 'default'

const LIMIT_MESSAGES = {
  daily_limit: 'The gateway reached its daily sending cap.',
  minute_limit: 'Too many codes sent in the last minute.',
  resend_cooldown: 'A code was just sent to this number.',
  number_hourly_limit: 'Too many codes sent to this number in the last hour.',
}

const VERIFY_MESSAGES = {
  code_expired: 'No active code for this number: it expired, was already used, or was never requested.',
  invalid_code: 'Incorrect code.',
  too_many_attempts: 'Too many incorrect attempts: request a new code.',
}

/**
 * The gateway's HTTP API. Every route needs `Authorization: Bearer <API key>`,
 * except /health.
 *
 *   GET  /health                    minimal state, for monitoring
 *   POST /api/v1/otp/send           { phone, purpose?, locale? }
 *   POST /api/v1/otp/verify         { phone, code, purpose? }
 *   GET  /api/v1/session            detailed state of the WhatsApp session
 *   POST /api/v1/session/restart    reconnects / starts linking again
 *   POST /api/v1/session/logout     unlinks the number and wipes the local session
 *
 * Official mode, when WHATSAPP_BUSINESS_NUMBER and META_* are set:
 *
 *   POST /api/v1/inbound/start      { purpose?, phone?, locale? }  code + WhatsApp link to show
 *   POST /api/v1/inbound/status     { id }  pending, verified (once) or expired
 *   GET  /webhooks/whatsapp         Meta's subscription check (public, needs META_VERIFY_TOKEN)
 *   POST /webhooks/whatsapp         messages forwarded by Meta (public, signed with META_APP_SECRET)
 */
/** Send failures raised before the message is handed to WhatsApp. */
const NOTHING_SENT = new Set(['not_connected', 'lookup_failed'])

export function createServer({ config, authenticate, limiter, otpStore, whatsapp, inbound = null, cloud = null, log, version = '0.0.0' }) {
  const startedAt = Date.now()
  const rejected = { count: 0, lastLogAt: 0 }
  const badWebhooks = { count: 0, lastLogAt: 0 }

  const routes = new Map([
    ['GET /health', { public: true, handler: health }],
    ['POST /api/v1/otp/send', { handler: sendOtp }],
    ['POST /api/v1/otp/verify', { handler: verifyOtp }],
    ['GET /api/v1/session', { handler: session }],
    ['POST /api/v1/session/restart', { handler: restartSession }],
    ['POST /api/v1/session/logout', { handler: logoutSession }],
  ])
  if (inbound) {
    routes.set('POST /api/v1/inbound/start', { handler: startInbound })
    routes.set('POST /api/v1/inbound/status', { handler: inboundStatus })
    routes.set('GET /webhooks/whatsapp', { public: true, handler: confirmWebhook })
    routes.set('POST /webhooks/whatsapp', { public: true, raw: true, maxBody: MAX_WEBHOOK_BYTES, handler: receiveWebhook })
  }

  function health() {
    // Without the linked device there is no connection to watch: the webhook works as long as the process runs.
    if (!config.linkedDevice) return { state: 'inbound_only' }
    if (!whatsapp.isReady()) {
      throw new GatewayError('not_connected', 'The gateway is not connected to WhatsApp.', { status: 503, extra: { state: whatsapp.state } })
    }
    return { state: whatsapp.state }
  }

  function session() {
    return {
      ...whatsapp.getStatus(),
      dry_run: config.dryRun,
      version,
      uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
      pending_codes: otpStore.size,
      limits: limiter.stats(),
      inbound: inbound ? { pending: inbound.size, confirmation_message: cloud.canReply } : null,
    }
  }

  function startInbound(payload) {
    const purpose = parsePurpose(payload.purpose)
    const expected = payload.phone === undefined || payload.phone === null || payload.phone === '' ? null : parsePhone(payload.phone)
    const locale = inboundLocale(payload.locale, config.defaultLocale)

    const created = inbound.create({ purpose, expectedDigits: expected?.digits ?? null, locale })
    if (!created) {
      throw new GatewayError('rate_limited', 'Too many verifications in progress. Try again in a few minutes.', { status: 429, retryAfter: 60, extra: { limit: 'inbound_capacity' } })
    }

    const text = renderInboundRequest({ token: created.token, locale, appName: config.appName })
    return {
      id: created.id,
      code: created.token,
      text,
      whatsapp_url: `https://wa.me/${config.cloud.businessNumber}?text=${encodeURIComponent(text)}`,
      business_number: `+${config.cloud.businessNumber}`,
      purpose,
      expires_in: created.expiresIn,
    }
  }

  function inboundStatus(payload) {
    if (typeof payload.id !== 'string' || !/^[0-9a-f]{32}$/.test(payload.id)) {
      throw new GatewayError('invalid_request', 'id is required: the one returned by /api/v1/inbound/start.', { status: 400 })
    }
    const result = inbound.status(payload.id)
    if (result.status === 'verified') {
      log.info(`Number verified by inbound message: ${maskPhone(result.phone)} ("${result.purpose}").`)
      return { status: 'verified', verified: true, phone: `+${result.phone}`, purpose: result.purpose }
    }
    if (result.status === 'pending') return { status: 'pending', verified: false, purpose: result.purpose }
    // Same rule as /otp/verify: anything but a pass is an error status.
    throw new GatewayError('code_expired', 'This verification expired, was already collected, or never existed.', { status: 422, extra: { status: 'expired', verified: false } })
  }

  function confirmWebhook(_payload, { query }) {
    if (query.get('hub.mode') === 'subscribe' && sameSecret(query.get('hub.verify_token'), config.cloud.verifyToken)) {
      log.info('Meta confirmed the webhook subscription.')
      return { [TEXT]: String(query.get('hub.challenge') ?? '').slice(0, 200) }
    }
    throw new GatewayError('forbidden', 'Webhook verification failed.', { status: 403 })
  }

  function receiveWebhook(_payload, { raw, req }) {
    // Anyone can reach this URL: only a body signed with the app secret is read.
    if (!validSignature(raw, req.headers['x-hub-signature-256'], config.cloud.appSecret)) {
      noteRejected(req, '/webhooks/whatsapp', badWebhooks, 'Unsigned or badly signed webhook call')
      throw new GatewayError('unauthorized', 'Invalid signature.', { status: 401 })
    }

    let body
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {
      return {}
    }

    for (const entry of asArray(body?.entry)) {
      for (const change of asArray(entry?.changes)) {
        const value = change?.value
        // With several numbers on the same Meta app, only this gateway's number is handled.
        if (config.cloud.phoneNumberId && value?.metadata?.phone_number_id !== config.cloud.phoneNumberId) continue
        for (const message of asArray(value?.messages)) {
          if (message?.type !== 'text') continue
          const from = String(message.from ?? '')
          if (!/^[1-9]\d{7,14}$/.test(from)) continue

          const result = inbound.matchMessage(from, String(message.text?.body ?? '').slice(0, 1000))
          if (!result.verified) {
            if (result.reason === 'wrong_number') log.warn(`A verification code was sent from ${maskPhone(from)}, which is not the number it was issued for.`)
            if (result.reason === 'too_many_wrong_codes') log.warn(`Ignoring codes from ${maskPhone(from)}: too many that matched nothing in the last hour.`)
            continue
          }
          log.info(`Verification message received from ${maskPhone(from)} ("${result.challenge.purpose}").`)
          // Answered after Meta got its 200: a slow reply must not make Meta resend the event.
          const confirmation = renderInboundConfirmation({ locale: result.challenge.locale, appName: config.appName })
          setImmediate(() => cloud.reply(from, confirmation))
        }
      }
    }
    return {}
  }

  async function sendOtp(payload) {
    const phone = parsePhone(payload.phone)
    const purpose = parsePurpose(payload.purpose)

    // Do not spend a number's quota on a message that cannot go out.
    if (!(await whatsapp.waitUntilReady())) {
      const { hint } = whatsapp.getStatus()
      throw new GatewayError('not_connected', hint ?? 'The gateway is not connected to WhatsApp.', { status: 503, extra: { state: whatsapp.state } })
    }

    const slot = limiter.take(phone.digits)
    if (!slot.ok) {
      throw new GatewayError('rate_limited', LIMIT_MESSAGES[slot.reason], { status: 429, retryAfter: slot.retryAfter, extra: { limit: slot.reason } })
    }

    const code = otpStore.generateCode()
    const text = renderOtpMessage({
      code,
      ttlSeconds: config.otpTtlSeconds,
      locale: payload.locale,
      fallbackLocale: config.defaultLocale,
      appName: config.appName,
    })

    let sent
    try {
      sent = await whatsapp.sendText(phone.digits, text)
    } catch (err) {
      // The slot is handed back only when the failure is known to come before anything was sent.
      // A timeout, a lost connection or a rejection may follow a message that did leave: counting it
      // keeps retries from flooding a number, or a restricted account, past the limits.
      if (err instanceof GatewayError && NOTHING_SENT.has(err.code)) slot.release()
      throw err
    }

    // Registered only once WhatsApp accepted the message: a failed send never leaves a valid code behind.
    const { expiresIn } = otpStore.issue(phone.digits, purpose, code)
    // Neither the code nor the full number is ever written to the logs.
    log.info(`Code sent to ${maskPhone(phone.digits)} for "${purpose}" (message ${sent.id}).`)

    return {
      phone: phone.e164,
      purpose,
      expires_in: expiresIn,
      resend_in: config.resendCooldownSeconds,
      message_id: sent.id,
    }
  }

  function verifyOtp(payload) {
    const phone = parsePhone(payload.phone)
    const purpose = parsePurpose(payload.purpose)

    // Users paste codes as "123 456": spaces are not part of the code.
    const code = typeof payload.code === 'string' || typeof payload.code === 'number' ? String(payload.code).replace(/\s+/g, '') : ''
    if (code === '') {
      throw new GatewayError('invalid_request', 'code is required (send it as a string to keep leading zeros).', { status: 400 })
    }

    // Anything else, however malformed, is simply a wrong guess and counts as one.
    const result = otpStore.verify(phone.digits, purpose, code.slice(0, 32))
    if (!result.verified) {
      // A wrong code is an error status on purpose: a caller that only checks
      // for HTTP success can never mistake a failed verification for a pass.
      const extra = { verified: false }
      if (result.remainingAttempts !== undefined) extra.remaining_attempts = result.remainingAttempts
      throw new GatewayError(result.reason, VERIFY_MESSAGES[result.reason], { status: 422, extra })
    }

    log.info(`Code verified for ${maskPhone(phone.digits)} ("${purpose}").`)
    return { verified: true, phone: phone.e164, purpose }
  }

  async function restartSession() {
    await whatsapp.restart()
    return { state: whatsapp.state }
  }

  async function logoutSession() {
    await whatsapp.logout()
    return { state: whatsapp.state }
  }

  async function handle(req, res) {
    const pathname = (req.url ?? '/').split('?')[0]
    const route = routes.get(`${req.method} ${pathname}`)
    if (!route) {
      const allowed = ['GET', 'POST'].filter(method => routes.has(`${method} ${pathname}`))
      if (allowed.length > 0) {
        throw new GatewayError('method_not_allowed', `Use ${allowed.join(' or ')} on this route.`, { status: 405, headers: { Allow: allowed.join(', ') } })
      }
      throw new GatewayError('not_found', 'Unknown route.', { status: 404 })
    }

    if (!route.public && !authenticate(req.headers)) {
      noteRejected(req, pathname)
      throw new GatewayError('unauthorized', 'Missing or invalid API key. Send it as "Authorization: Bearer <key>".', { status: 401 })
    }

    const rawBody = await readBody(req, route.maxBody)
    const query = new URL(req.url ?? '/', 'http://gateway').searchParams
    let payload = {}
    if (route.raw) {
      // Checked against its signature before anything else: the handler parses it itself.
    } else if (req.method === 'POST' && rawBody.length > 0) {
      try {
        payload = JSON.parse(rawBody.toString('utf8'))
      } catch {
        throw new GatewayError('invalid_json', 'The request body is not valid JSON.', { status: 400 })
      }
      // PHP encodes an empty array as "[]": accept it as an empty object.
      if (Array.isArray(payload) && payload.length === 0) payload = {}
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new GatewayError('invalid_json', 'The request body must be a JSON object.', { status: 400 })
      }
    }

    const result = await route.handler(payload, { raw: rawBody, req, query })
    if (result?.[TEXT] !== undefined) respondText(res, 200, result[TEXT])
    else respond(res, 200, { ok: true, ...result })
  }

  /** Rejections are logged, but at most once every 10 s: a flood of requests must not drown the logs. */
  function noteRejected(req, pathname, counter = rejected, what = 'Unauthorized request') {
    counter.count += 1
    const now = Date.now()
    if (now - counter.lastLogAt < 10_000) return
    log.warn(`${what} on ${req.method} ${pathname} from ${req.socket.remoteAddress} — ${counter.count} rejected since the last warning.`)
    counter.count = 0
    counter.lastLogAt = now
  }

  function fail(req, res, err) {
    const headers = {}
    // Answering before the request was fully received (unknown route, bad key): drop the rest and do not reuse the connection.
    if (!req.complete) {
      headers.Connection = 'close'
      req.resume()
    }
    if (err instanceof GatewayError) {
      Object.assign(headers, err.headers)
      const body = { ok: false, error: err.code, message: err.message, ...err.extra }
      if (err.retryAfter) {
        body.retry_after = err.retryAfter
        headers['Retry-After'] = String(err.retryAfter)
      }
      respond(res, err.status, body, headers)
    } else {
      log.error(`Internal error: ${err?.stack ?? err}`)
      respond(res, 500, { ok: false, error: 'internal_error', message: 'Internal gateway error.' }, headers)
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => fail(req, res, err))
  })
  // A connection that lingers must not tie the server up.
  server.headersTimeout = 10_000
  server.requestTimeout = 30_000
  server.keepAliveTimeout = 5_000
  return server
}

function parsePhone(value) {
  try {
    return normalizePhone(value)
  } catch (err) {
    if (err instanceof PhoneError) throw new GatewayError('invalid_phone', err.message, { status: 422 })
    throw err
  }
}

/** A short label such as "login" or "signup"; a code issued for one purpose is useless for another. */
function parsePurpose(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_PURPOSE
  const purpose = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(purpose)) {
    throw new GatewayError('invalid_request', 'purpose must be 1 to 32 characters: letters, digits, "-" or "_".', { status: 400 })
  }
  return purpose
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', chunk => {
      if (tooLarge) return
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) reject(new GatewayError('payload_too_large', 'Request body too large.', { status: 413 }))
      else resolve(Buffer.concat(chunks))
    })
    req.on('error', reject)
  })
}

function respond(res, statusCode, body, headers) {
  if (res.headersSent || res.writableEnded) return
  const json = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  res.end(json)
}

function respondText(res, statusCode, text) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(text)
}
