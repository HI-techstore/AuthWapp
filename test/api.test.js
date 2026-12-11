import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { createApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { GatewayError } from '../src/errors.js'

const KEY = 'test-key-'.padEnd(40, 'x')
const silentLog = { level: 'silent', debug() {}, info() {}, warn() {}, error() {} }

/** In-memory stand-in for the WhatsApp session, recording what would have been sent. */
function fakeWhatsApp() {
  return {
    state: 'connected',
    sent: [],
    failWith: null,
    isReady() {
      return this.state === 'connected'
    },
    async waitUntilReady() {
      return this.isReady()
    },
    getStatus() {
      return { state: this.state, connected: this.isReady(), number: '+10000000000', hint: this.isReady() ? null : 'Scan the QR code.' }
    },
    async sendText(digits, text) {
      if (this.failWith) throw this.failWith
      this.sent.push({ digits, text })
      return { id: `MSG${this.sent.length}` }
    },
    async start() {},
    async stop() {},
    async restart() {
      this.state = 'connected'
    },
    async logout() {
      this.state = 'linking'
    },
  }
}

const codeIn = text => /^\*(\d+)\*/.exec(text)[1]

describe('HTTP API', () => {
  let app
  let whatsapp
  let base

  const start = async (overrides = {}) => {
    whatsapp = fakeWhatsApp()
    const config = loadConfig({ AUTHWAPP_API_KEY: KEY, OTP_RESEND_COOLDOWN_SECONDS: '0', APP_NAME: 'Acme', ...overrides })
    // Port 0: the operating system picks a free port.
    app = createApp({ ...config, port: 0 }, { log: silentLog, whatsapp })
    await app.start()
    base = `http://127.0.0.1:${app.server.address().port}`
  }

  const call = async (method, route, { body, key = KEY, raw } = {}) => {
    const headers = {}
    if (key) headers.authorization = `Bearer ${key}`
    if (body !== undefined || raw !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(base + route, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) })
    return { status: response.status, headers: response.headers, json: await response.json() }
  }

  before(() => start())
  after(() => app.stop())
  beforeEach(() => {
    whatsapp.state = 'connected'
    whatsapp.failWith = null
    whatsapp.sent.length = 0
  })

  test('health is public and reflects the WhatsApp connection', async () => {
    const up = await call('GET', '/health', { key: null })
    assert.equal(up.status, 200)
    assert.deepEqual(up.json, { ok: true, state: 'connected' })

    whatsapp.state = 'linking'
    const down = await call('GET', '/health', { key: null })
    assert.equal(down.status, 503)
    assert.equal(down.json.error, 'not_connected')
    assert.equal(down.json.state, 'linking')
  })

  test('every other route needs a valid API key', async () => {
    for (const [method, route] of [
      ['GET', '/api/v1/session'],
      ['POST', '/api/v1/otp/send'],
      ['POST', '/api/v1/otp/verify'],
      ['POST', '/api/v1/session/restart'],
      ['POST', '/api/v1/session/logout'],
    ]) {
      for (const key of [null, 'wrong-key-'.padEnd(40, 'x'), KEY.slice(0, -1)]) {
        const response = await call(method, route, { key, body: method === 'POST' ? { phone: '+33612345678' } : undefined })
        assert.equal(response.status, 401, `${method} ${route} with key ${key}`)
        assert.equal(response.json.error, 'unauthorized')
      }
    }
    assert.equal(whatsapp.sent.length, 0)
  })

  test('send then verify: the full flow', async () => {
    const sent = await call('POST', '/api/v1/otp/send', { body: { phone: '+33 6 12 34 56 78', purpose: 'login' } })
    assert.equal(sent.status, 200)
    assert.deepEqual(sent.json, { ok: true, phone: '+33612345678', purpose: 'login', expires_in: 300, resend_in: 0, message_id: 'MSG1' })

    assert.equal(whatsapp.sent.length, 1)
    assert.equal(whatsapp.sent[0].digits, '33612345678')
    assert.match(whatsapp.sent[0].text, /^\*\d{6}\* is your Acme verification code\./)
    // The code travels over WhatsApp only: the API never returns it.
    const code = codeIn(whatsapp.sent[0].text)
    assert.ok(!JSON.stringify(sent.json).includes(code))

    const wrong = await call('POST', '/api/v1/otp/verify', { body: { phone: '+33612345678', code: code === '000000' ? '000001' : '000000', purpose: 'login' } })
    assert.equal(wrong.status, 422)
    assert.deepEqual(wrong.json, { ok: false, error: 'invalid_code', message: 'Incorrect code.', verified: false, remaining_attempts: 4 })

    const otherPurpose = await call('POST', '/api/v1/otp/verify', { body: { phone: '+33612345678', code, purpose: 'payment' } })
    assert.equal(otherPurpose.status, 422)
    assert.equal(otherPurpose.json.error, 'code_expired')

    // Spaces typed or pasted by the user are tolerated, and the phone may be spelled differently.
    const right = await call('POST', '/api/v1/otp/verify', { body: { phone: '0033612345678', code: `${code.slice(0, 3)} ${code.slice(3)}`, purpose: 'LOGIN' } })
    assert.equal(right.status, 200)
    assert.deepEqual(right.json, { ok: true, verified: true, phone: '+33612345678', purpose: 'login' })

    const again = await call('POST', '/api/v1/otp/verify', { body: { phone: '+33612345678', code, purpose: 'login' } })
    assert.equal(again.status, 422)
    assert.equal(again.json.error, 'code_expired')
    assert.equal(again.json.verified, false)
  })

  test('too many wrong guesses destroy the code', async () => {
    await call('POST', '/api/v1/otp/send', { body: { phone: '+33611111111' } })
    const code = codeIn(whatsapp.sent[0].text)
    const wrong = code === '999999' ? '999998' : '999999'
    const outcomes = []
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await call('POST', '/api/v1/otp/verify', { body: { phone: '+33611111111', code: wrong } })
      outcomes.push([response.status, response.json.error, response.json.remaining_attempts])
    }
    assert.deepEqual(outcomes, [
      [422, 'invalid_code', 4],
      [422, 'invalid_code', 3],
      [422, 'invalid_code', 2],
      [422, 'invalid_code', 1],
      [422, 'too_many_attempts', 0],
    ])
    const late = await call('POST', '/api/v1/otp/verify', { body: { phone: '+33611111111', code } })
    assert.equal(late.json.error, 'code_expired')
  })

  test('the message language follows the request', async () => {
    await call('POST', '/api/v1/otp/send', { body: { phone: '+33622222222', locale: 'fr_FR' } })
    assert.match(whatsapp.sent[0].text, /est votre code de vérification Acme\./)
  })

  test('invalid input is rejected before anything is sent', async () => {
    const cases = [
      [{ phone: '0612345678' }, 422, 'invalid_phone'],
      [{}, 422, 'invalid_phone'],
      [{ phone: '+33612345678', purpose: 'not a slug!' }, 400, 'invalid_request'],
      [{ phone: '+33612345678', purpose: 'x'.repeat(33) }, 400, 'invalid_request'],
    ]
    for (const [body, status, error] of cases) {
      const response = await call('POST', '/api/v1/otp/send', { body })
      assert.equal(response.status, status, JSON.stringify(body))
      assert.equal(response.json.error, error)
    }
    assert.equal(whatsapp.sent.length, 0)

    const noCode = await call('POST', '/api/v1/otp/verify', { body: { phone: '+33612345678' } })
    assert.equal(noCode.status, 400)
    assert.equal(noCode.json.error, 'invalid_request')

    const notJson = await call('POST', '/api/v1/otp/send', { raw: '{nope' })
    assert.equal(notJson.status, 400)
    assert.equal(notJson.json.error, 'invalid_json')

    const notObject = await call('POST', '/api/v1/otp/send', { raw: '["+33612345678"]' })
    assert.equal(notObject.status, 400)

    const tooBig = await call('POST', '/api/v1/otp/send', { raw: JSON.stringify({ phone: '+33612345678', pad: 'x'.repeat(20_000) }) })
    assert.equal(tooBig.status, 413)
    assert.equal(tooBig.json.error, 'payload_too_large')

    const unknown = await call('GET', '/api/v1/nope')
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.error, 'not_found')

    const wrongMethod = await call('GET', '/api/v1/otp/send')
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.json.error, 'method_not_allowed')
    assert.equal(wrongMethod.headers.get('allow'), 'POST')
  })

  test('when WhatsApp is not connected, nothing is consumed and the caller is told why', async () => {
    whatsapp.state = 'linking'
    const response = await call('POST', '/api/v1/otp/send', { body: { phone: '+33633333333' } })
    assert.equal(response.status, 503)
    assert.equal(response.json.error, 'not_connected')
    assert.equal(response.json.state, 'linking')
    assert.equal(response.json.message, 'Scan the QR code.')

    whatsapp.state = 'connected'
    assert.equal((await call('POST', '/api/v1/otp/send', { body: { phone: '+33633333333' } })).status, 200)
  })

  test('a send that fails after the message may have left still counts against the limits', async () => {
    await app.stop()
    await start({ OTP_RESEND_COOLDOWN_SECONDS: '60' })

    whatsapp.failWith = new GatewayError('send_timeout', 'WhatsApp did not confirm the message in time.', { status: 504 })
    const failed = await call('POST', '/api/v1/otp/send', { body: { phone: '+33655555555' } })
    assert.equal(failed.status, 504)

    whatsapp.failWith = null
    const retried = await call('POST', '/api/v1/otp/send', { body: { phone: '+33655555555' } })
    assert.equal(retried.status, 429)
    assert.equal(retried.json.limit, 'resend_cooldown')
    assert.equal(whatsapp.sent.length, 0)
  })

  test('a send that fails before anything is sent leaves no valid code and can be retried at once', async () => {
    await app.stop()
    await start({ OTP_RESEND_COOLDOWN_SECONDS: '60' })

    whatsapp.failWith = new GatewayError('not_connected', 'The gateway is not connected to WhatsApp.', { status: 503 })
    const failed = await call('POST', '/api/v1/otp/send', { body: { phone: '+33644444444' } })
    assert.equal(failed.status, 503)
    assert.equal(failed.json.error, 'not_connected')

    // The cooldown slot was handed back: the retry goes through immediately.
    whatsapp.failWith = null
    const retried = await call('POST', '/api/v1/otp/send', { body: { phone: '+33644444444' } })
    assert.equal(retried.status, 200)
    assert.equal(retried.json.resend_in, 60)

    // A second request inside the cooldown is refused, with the delay to wait.
    const tooSoon = await call('POST', '/api/v1/otp/send', { body: { phone: '+33644444444' } })
    assert.equal(tooSoon.status, 429)
    assert.equal(tooSoon.json.error, 'rate_limited')
    assert.equal(tooSoon.json.limit, 'resend_cooldown')
    assert.ok(tooSoon.json.retry_after > 0 && tooSoon.json.retry_after <= 60)
    assert.equal(tooSoon.headers.get('retry-after'), String(tooSoon.json.retry_after))
    assert.equal(whatsapp.sent.length, 1)
  })

  test('a number without WhatsApp keeps its slot, so numbers cannot be probed in bulk', async () => {
    await app.stop()
    await start({ OTP_RESEND_COOLDOWN_SECONDS: '60' })

    whatsapp.failWith = new GatewayError('not_on_whatsapp', 'This number does not have a WhatsApp account.', { status: 422 })
    const first = await call('POST', '/api/v1/otp/send', { body: { phone: '+33655555555' } })
    assert.equal(first.status, 422)
    assert.equal(first.json.error, 'not_on_whatsapp')

    const second = await call('POST', '/api/v1/otp/send', { body: { phone: '+33655555555' } })
    assert.equal(second.status, 429)
  })

  test('global caps protect the WhatsApp number', async () => {
    await app.stop()
    await start({ MAX_PER_MINUTE: '2' })
    assert.equal((await call('POST', '/api/v1/otp/send', { body: { phone: '+33600000001' } })).status, 200)
    assert.equal((await call('POST', '/api/v1/otp/send', { body: { phone: '+33600000002' } })).status, 200)
    const capped = await call('POST', '/api/v1/otp/send', { body: { phone: '+33600000003' } })
    assert.equal(capped.status, 429)
    assert.equal(capped.json.limit, 'minute_limit')
    assert.equal(whatsapp.sent.length, 2)
  })

  test('session endpoints report and control the WhatsApp session', async () => {
    const session = await call('GET', '/api/v1/session')
    assert.equal(session.status, 200)
    assert.equal(session.json.state, 'connected')
    assert.equal(session.json.connected, true)
    assert.equal(session.json.dry_run, false)
    assert.equal(typeof session.json.version, 'string')
    assert.equal(typeof session.json.pending_codes, 'number')
    assert.equal(session.json.limits.max_per_day, 500)
    // The API key must never be echoed back.
    assert.ok(!JSON.stringify(session.json).includes(KEY))

    const loggedOut = await call('POST', '/api/v1/session/logout', { body: {} })
    assert.deepEqual(loggedOut.json, { ok: true, state: 'linking' })
    const restarted = await call('POST', '/api/v1/session/restart')
    assert.deepEqual(restarted.json, { ok: true, state: 'connected' })
    // PHP clients encode an empty body as "[]".
    const phpStyle = await call('POST', '/api/v1/session/restart', { raw: '[]' })
    assert.deepEqual(phpStyle.json, { ok: true, state: 'connected' })
  })
})
