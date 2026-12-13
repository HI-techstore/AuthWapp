import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { createApp } from '../src/app.js'
import { ConfigError, loadConfig } from '../src/config.js'
import { InboundStore } from '../src/inbound.js'

const KEY = 'test-key-'.padEnd(40, 'x')
const APP_SECRET = 'meta-app-secret-for-tests'
const VERIFY_TOKEN = 'verify-token-for-tests'
const PHONE_NUMBER_ID = '1234567890'
const silentLog = { level: 'silent', debug() {}, info() {}, warn() {}, error() {} }

const CLOUD = {
  WHATSAPP_BUSINESS_NUMBER: '+15550001111',
  META_VERIFY_TOKEN: VERIFY_TOKEN,
  META_APP_SECRET: APP_SECRET,
  META_PHONE_NUMBER_ID: PHONE_NUMBER_ID,
  META_ACCESS_TOKEN: 'meta-access-token-for-tests',
}

/** Stands in for Meta's Graph API: records the confirmation messages. */
function fakeCloudApi() {
  return {
    canReply: true,
    replies: [],
    async reply(to, text) {
      this.replies.push({ to, text })
      return true
    },
  }
}

/** A webhook call as Meta sends it, for one text message. */
function webhookBody(from, text, phoneNumberId = PHONE_NUMBER_ID) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      id: 'WABA',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: '15550001111', phone_number_id: phoneNumberId },
          contacts: [{ wa_id: from, profile: { name: 'Someone' } }],
          messages: [{ from, id: 'wamid.TEST', timestamp: '1700000000', type: 'text', text: { body: text } }],
        },
      }],
    }],
  })
}

const sign = (body, secret = APP_SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

describe('official mode: verification by inbound message', () => {
  let app
  let cloud
  let base

  const start = async (overrides = {}) => {
    cloud = fakeCloudApi()
    const config = loadConfig({ AUTHWAPP_API_KEY: KEY, APP_NAME: 'Acme', ...CLOUD, ...overrides })
    const whatsapp = { state: 'connected', isReady: () => true, waitUntilReady: async () => true, getStatus: () => ({ state: 'connected' }), start: async () => {}, stop: async () => {} }
    app = createApp({ ...config, port: 0 }, { log: silentLog, whatsapp, cloudApi: cloud })
    await app.start()
    base = `http://127.0.0.1:${app.server.address().port}`
  }

  const call = async (method, route, body) => {
    const response = await fetch(base + route, {
      method,
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, json: await response.json() }
  }

  const webhook = (body, signature = sign(body)) =>
    fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body })

  /** Lets the confirmation, sent after the webhook answer, go out. */
  const settle = () => new Promise(resolve => setImmediate(resolve))

  before(() => start())
  after(() => app.stop())
  beforeEach(() => {
    cloud.replies.length = 0
  })

  test('start returns a code and a WhatsApp link that carries it', async () => {
    const started = await call('POST', '/api/v1/inbound/start', { purpose: 'signup', locale: 'fr' })
    assert.equal(started.status, 200)
    assert.match(started.json.id, /^[0-9a-f]{32}$/)
    assert.match(started.json.code, /^AW-[A-HJ-NP-Z2-9]{6}$/)
    assert.ok(started.json.text.includes(started.json.code))
    assert.ok(started.json.text.startsWith('Bonjour Acme'))
    assert.equal(started.json.whatsapp_url, `https://wa.me/15550001111?text=${encodeURIComponent(started.json.text)}`)
    assert.equal(started.json.business_number, '+15550001111')
    assert.equal(started.json.expires_in, 600)

    const pending = await call('POST', '/api/v1/inbound/status', { id: started.json.id })
    assert.equal(pending.status, 200)
    assert.equal(pending.json.status, 'pending')
    assert.equal(pending.json.verified, false)
  })

  test('the message from the visitor verifies their number, once', async () => {
    const { json: started } = await call('POST', '/api/v1/inbound/start', { purpose: 'signup' })

    // Typed by hand, in lower case, with a space: still recognised.
    const response = await webhook(webhookBody('33612345678', `hello, my code is ${started.code.toLowerCase().replace('-', ' ')}`))
    assert.equal(response.status, 200)
    await settle()

    const verified = await call('POST', '/api/v1/inbound/status', { id: started.id })
    assert.equal(verified.status, 200)
    assert.equal(verified.json.verified, true)
    assert.equal(verified.json.phone, '+33612345678')
    assert.equal(verified.json.purpose, 'signup')

    assert.equal(cloud.replies.length, 1)
    assert.equal(cloud.replies[0].to, '33612345678')
    assert.match(cloud.replies[0].text, /verified/)

    // The result is handed out once.
    const again = await call('POST', '/api/v1/inbound/status', { id: started.id })
    assert.equal(again.status, 422)
    assert.equal(again.json.error, 'code_expired')
    assert.equal(again.json.verified, false)

    // A second message with the same code changes nothing.
    await webhook(webhookBody('33699999999', started.code))
    await settle()
    assert.equal(cloud.replies.length, 1)
  })

  test('with an expected number, a message from another number does not count', async () => {
    const { json: started } = await call('POST', '/api/v1/inbound/start', { phone: '+33 6 11 11 11 11' })

    await webhook(webhookBody('33622222222', started.code))
    await settle()
    assert.equal((await call('POST', '/api/v1/inbound/status', { id: started.id })).json.status, 'pending')
    assert.equal(cloud.replies.length, 0)

    await webhook(webhookBody('33611111111', started.code))
    await settle()
    const verified = await call('POST', '/api/v1/inbound/status', { id: started.id })
    assert.equal(verified.json.phone, '+33611111111')
  })

  test('a webhook call without a valid signature is refused and changes nothing', async () => {
    const { json: started } = await call('POST', '/api/v1/inbound/start', {})
    const body = webhookBody('33612345678', started.code)

    assert.equal((await webhook(body, 'sha256=00')).status, 401)
    assert.equal((await webhook(body, sign(body, 'not-the-app-secret'))).status, 401)
    assert.equal((await webhook(body, '')).status, 401)
    // A signature for other bytes does not cover these.
    assert.equal((await webhook(body, sign(`${body} `))).status, 401)

    assert.equal((await call('POST', '/api/v1/inbound/status', { id: started.id })).json.status, 'pending')
  })

  test('messages for another number of the same Meta app are ignored', async () => {
    const { json: started } = await call('POST', '/api/v1/inbound/start', {})
    await webhook(webhookBody('33612345678', started.code, '999999'))
    await settle()
    assert.equal((await call('POST', '/api/v1/inbound/status', { id: started.id })).json.status, 'pending')
  })

  test('unrelated or malformed events are acknowledged and ignored', async () => {
    for (const body of ['not json', '{}', JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id: 'x' }] } }] }] }), webhookBody('33612345678', 'no code in here')]) {
      assert.equal((await webhook(body)).status, 200)
    }
    assert.equal(cloud.replies.length, 0)
  })

  test("Meta's subscription check needs the verify token", async () => {
    const ok = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=12345`)
    assert.equal(ok.status, 200)
    assert.equal(await ok.text(), '12345')
    assert.match(ok.headers.get('content-type'), /^text\/plain/)

    const wrong = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=12345`)
    assert.equal(wrong.status, 403)
  })

  test('the API routes of the official mode need the API key, the webhook does not', async () => {
    const response = await fetch(`${base}/api/v1/inbound/start`, { method: 'POST' })
    assert.equal(response.status, 401)
    assert.equal((await call('POST', '/api/v1/inbound/status', { id: 'nope' })).status, 400)
  })

  test('the linked-device routes keep working beside it', async () => {
    const session = await call('GET', '/api/v1/session')
    assert.equal(session.status, 200)
    assert.deepEqual(session.json.inbound, { pending: session.json.inbound.pending, confirmation_message: true })
  })
})

describe('official mode: configuration', () => {
  const base = { AUTHWAPP_API_KEY: KEY }

  test('it is off unless configured, and its routes do not exist', async () => {
    const config = loadConfig(base)
    assert.equal(config.cloud.enabled, false)
    assert.equal(config.linkedDevice, true)

    const app = createApp({ ...config, port: 0 }, { log: silentLog, whatsapp: { isReady: () => true, start: async () => {}, stop: async () => {} } })
    await app.start()
    try {
      const response = await fetch(`http://127.0.0.1:${app.server.address().port}/webhooks/whatsapp`, { method: 'POST' })
      assert.equal(response.status, 404)
    } finally {
      await app.stop()
    }
  })

  test('a partial setup is refused, with every problem at once', () => {
    assert.throws(() => loadConfig({ ...base, WHATSAPP_BUSINESS_NUMBER: '+15550001111' }), ConfigError)
    assert.throws(() => loadConfig({ ...base, ...CLOUD, META_VERIFY_TOKEN: 'short' }), /at least 16/)
    assert.throws(() => loadConfig({ ...base, ...CLOUD, META_ACCESS_TOKEN: '' }), /go together/)
    assert.throws(() => loadConfig({ ...base, ...CLOUD, META_GRAPH_VERSION: '23' }), /v23\.0/)
    assert.throws(() => loadConfig({ ...base, LINKED_DEVICE: 'false' }), /nothing to do/)
    // The confirmation message is optional.
    assert.equal(loadConfig({ ...base, ...CLOUD, META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '' }).cloud.enabled, true)
  })

  test('with LINKED_DEVICE=false nothing is linked, sending is refused and /health stays up', async () => {
    const config = loadConfig({ ...base, ...CLOUD, LINKED_DEVICE: 'false' })
    const app = createApp({ ...config, port: 0 }, { log: silentLog, cloudApi: fakeCloudApi() })
    await app.start()
    const url = `http://127.0.0.1:${app.server.address().port}`
    try {
      const health = await fetch(`${url}/health`)
      assert.equal(health.status, 200)
      assert.equal((await health.json()).state, 'inbound_only')

      const send = await fetch(`${url}/api/v1/otp/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '+33612345678' }),
      })
      assert.equal(send.status, 503)
      assert.match((await send.json()).message, /inbound/)
    } finally {
      await app.stop()
    }
  })
})

describe('InboundStore', () => {
  test('a challenge expires, and an expired one cannot be completed', () => {
    let now = 0
    const store = new InboundStore({ ttlSeconds: 60, now: () => now })
    const { id, token } = store.create({ purpose: 'default', locale: 'en' })

    now = 61_000
    assert.equal(store.matchMessage('33612345678', token).verified, false)
    assert.equal(store.status(id).status, 'expired')
    assert.equal(store.size, 0)
  })

  test('a sender who keeps sending wrong codes is ignored for an hour, even with a right one', () => {
    let now = 0
    const store = new InboundStore({ ttlSeconds: 7200, now: () => now })
    const { id, token } = store.create({ purpose: 'default', locale: 'en' })

    // Messages without any code do not count: people may write to the business number.
    for (let i = 0; i < 20; i += 1) assert.equal(store.matchMessage('33611111111', 'hello').reason, 'no_code')
    for (let i = 0; i < 10; i += 1) assert.equal(store.matchMessage('33611111111', 'AW-ZZZZZZ').reason, 'unknown_code')

    assert.equal(store.matchMessage('33611111111', token).reason, 'too_many_wrong_codes')
    assert.equal(store.status(id).status, 'pending')
    // Other senders are not affected.
    assert.equal(store.matchMessage('33622222222', 'AW-ZZZZZZ').reason, 'unknown_code')

    now = 60 * 60 * 1000 + 1
    assert.equal(store.matchMessage('33611111111', token).verified, true)
  })

  test('it holds a bounded number of challenges', () => {
    let now = 0
    const store = new InboundStore({ ttlSeconds: 60, maxEntries: 2, now: () => now })
    assert.ok(store.create({ purpose: 'a', locale: 'en' }))
    assert.ok(store.create({ purpose: 'b', locale: 'en' }))
    assert.equal(store.create({ purpose: 'c', locale: 'en' }), null)

    // Expired ones make room again.
    now = 61_000
    assert.ok(store.create({ purpose: 'd', locale: 'en' }))
  })
})
