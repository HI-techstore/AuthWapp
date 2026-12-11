import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createAuthenticator } from '../src/auth.js'
import { ConfigError, isLoopback, loadConfig } from '../src/config.js'
import { SendLimiter } from '../src/limiter.js'
import { OtpStore } from '../src/otp-store.js'
import { maskPhone, normalizePhone, PhoneError } from '../src/phone.js'
import { renderOtpMessage, resolveLocale } from '../src/templates.js'
import { describeNewChatQuota } from '../src/whatsapp/client.js'
import { withoutMessageRecords } from '../src/whatsapp/key-store.js'
import { pruneRecipientData } from '../src/whatsapp/retention.js'

const KEY = 'k'.repeat(40)

test('phone: normalizes common international spellings', () => {
  assert.deepEqual(normalizePhone('+33 6 12 34 56 78'), { digits: '33612345678', e164: '+33612345678' })
  assert.equal(normalizePhone('0033612345678').e164, '+33612345678')
  assert.equal(normalizePhone('33612345678').e164, '+33612345678')
  assert.equal(normalizePhone('+1 (555) 123-4567').e164, '+15551234567')
  assert.equal(normalizePhone(15551234567).e164, '+15551234567')
})

test('phone: rejects local, malformed or missing numbers', () => {
  for (const bad of ['0612345678', '+0612345678', '12345', '+1555123456789012', 'abc', '', '+33 6 12 34 56 7x', null, undefined, {}]) {
    assert.throws(() => normalizePhone(bad), PhoneError, `should reject ${JSON.stringify(bad)}`)
  }
})

test('phone: masking never shows the full number', () => {
  assert.equal(maskPhone('33612345678'), '+336******78')
  assert.equal(maskPhone('+15551234567'), '+155******67')
  assert.equal(maskPhone('12345'), '+*****')
})

test('auth: accepts only a configured key sent as a Bearer token', () => {
  const authenticate = createAuthenticator([KEY, 'z'.repeat(40)])
  assert.equal(authenticate({ authorization: `Bearer ${KEY}` }), true)
  assert.equal(authenticate({ authorization: `bearer ${'z'.repeat(40)}` }), true)
  assert.equal(authenticate({ authorization: `Bearer ${KEY}x` }), false)
  assert.equal(authenticate({ authorization: `Bearer ${KEY.slice(0, -1)}` }), false)
  assert.equal(authenticate({ authorization: KEY }), false)
  assert.equal(authenticate({ authorization: `Basic ${KEY}` }), false)
  assert.equal(authenticate({ authorization: 'Bearer ' }), false)
  assert.equal(authenticate({}), false)
  assert.equal(authenticate({ authorization: [`Bearer ${KEY}`] }), false)
})

test('templates: code first, optional app name, no link', () => {
  const en = renderOtpMessage({ code: '123456', ttlSeconds: 300, locale: 'en', appName: 'Acme' })
  assert.ok(en.startsWith('*123456* is your Acme verification code.'))
  assert.match(en, /expires in 5 minutes/)
  assert.doesNotMatch(en, /https?:/)

  const fr = renderOtpMessage({ code: '0042', ttlSeconds: 60, locale: 'fr-FR' })
  assert.ok(fr.startsWith('*0042* est votre code de vérification.'))
  assert.match(fr, /expire dans 1 minute\./)

  // The announced duration is rounded down, never up.
  assert.match(renderOtpMessage({ code: '1234', ttlSeconds: 119, locale: 'en' }), /expires in 1 minute\./)
})

test('templates: unknown locales fall back', () => {
  assert.equal(resolveLocale('FR_ca', 'en'), 'fr')
  assert.equal(resolveLocale('de', 'fr'), 'fr')
  assert.equal(resolveLocale(undefined, 'en'), 'en')
  assert.equal(resolveLocale(42, 'nope'), 'en')
  assert.equal(resolveLocale('__proto__', 'en'), 'en')
})

test('otp store: a correct code works exactly once', () => {
  const store = new OtpStore()
  const code = store.generateCode()
  assert.match(code, /^\d{6}$/)
  assert.deepEqual(store.issue('33612345678', 'login', code), { expiresIn: 300 })
  assert.deepEqual(store.verify('33612345678', 'login', code), { verified: true })
  assert.deepEqual(store.verify('33612345678', 'login', code), { verified: false, reason: 'code_expired' })
  assert.equal(store.size, 0)
})

test('otp store: a code is bound to its phone and purpose', () => {
  const store = new OtpStore()
  store.issue('33612345678', 'login', '111111')
  assert.equal(store.verify('33612345678', 'payment', '111111').reason, 'code_expired')
  assert.equal(store.verify('33699999999', 'login', '111111').reason, 'code_expired')
  assert.equal(store.verify('33612345678', 'login', '111111').verified, true)
})

test('otp store: wrong guesses are counted, then the code is destroyed', () => {
  const store = new OtpStore({ maxAttempts: 3 })
  store.issue('33612345678', 'login', '111111')
  assert.deepEqual(store.verify('33612345678', 'login', '000000'), { verified: false, reason: 'invalid_code', remainingAttempts: 2 })
  assert.deepEqual(store.verify('33612345678', 'login', '000001'), { verified: false, reason: 'invalid_code', remainingAttempts: 1 })
  assert.deepEqual(store.verify('33612345678', 'login', '000002'), { verified: false, reason: 'too_many_attempts', remainingAttempts: 0 })
  // Even the right code is useless now.
  assert.equal(store.verify('33612345678', 'login', '111111').reason, 'code_expired')
})

test('otp store: codes expire, and a new code replaces the previous one', () => {
  let time = 1_000_000
  const store = new OtpStore({ ttlSeconds: 60, now: () => time })
  store.issue('33612345678', 'login', '111111')
  store.issue('33612345678', 'login', '222222')
  assert.equal(store.verify('33612345678', 'login', '111111').reason, 'invalid_code')
  time += 59_000
  assert.equal(store.verify('33612345678', 'login', '222222').verified, true)

  store.issue('33612345678', 'login', '333333')
  time += 60_000
  assert.equal(store.verify('33612345678', 'login', '333333').reason, 'code_expired')
})

test('otp store: generated codes have the configured length and stay numeric', () => {
  const store = new OtpStore({ length: 8 })
  const codes = new Set()
  for (let index = 0; index < 200; index += 1) {
    const code = store.generateCode()
    assert.match(code, /^\d{8}$/)
    codes.add(code)
  }
  assert.ok(codes.size > 190, 'codes should not repeat')
})

test('otp store: memory stays bounded', () => {
  const store = new OtpStore({ maxEntries: 50 })
  for (let index = 0; index < 500; index += 1) store.issue(`3361234${String(index).padStart(4, '0')}`, 'login', '111111')
  assert.ok(store.size <= 50, `size is ${store.size}`)
})

test('limiter: resend cooldown and hourly cap per number', () => {
  let time = 10_000_000
  const limiter = new SendLimiter({ maxPerMinute: 0, maxPerDay: 0, resendCooldownSeconds: 60, maxPerNumberPerHour: 3, now: () => time })

  assert.equal(limiter.take('A').ok, true)
  assert.deepEqual(limiter.take('A'), { ok: false, reason: 'resend_cooldown', retryAfter: 60 })
  assert.equal(limiter.take('B').ok, true, 'another number is not affected')

  time += 61_000
  assert.equal(limiter.take('A').ok, true)
  time += 61_000
  assert.equal(limiter.take('A').ok, true)
  time += 61_000
  const denied = limiter.take('A')
  assert.equal(denied.reason, 'number_hourly_limit')
  assert.ok(denied.retryAfter > 3000 && denied.retryAfter <= 3600)

  time += 3_600_000
  assert.equal(limiter.take('A').ok, true, 'the window slides')
})

test('limiter: global caps per minute and per day', () => {
  let time = 10_000_000
  const limiter = new SendLimiter({ maxPerMinute: 2, maxPerDay: 3, resendCooldownSeconds: 0, maxPerNumberPerHour: 0, now: () => time })
  assert.equal(limiter.take('A').ok, true)
  assert.equal(limiter.take('B').ok, true)
  assert.equal(limiter.take('C').reason, 'minute_limit')
  time += 61_000
  assert.equal(limiter.take('C').ok, true)
  time += 61_000
  assert.equal(limiter.take('D').reason, 'daily_limit')
  assert.deepEqual(limiter.stats(), { sent_last_minute: 0, sent_last_24h: 3, max_per_minute: 2, max_per_day: 3 })
  time += 24 * 3_600_000
  assert.equal(limiter.take('D').ok, true)
})

test('limiter: a released slot is handed back in full', () => {
  let time = 10_000_000
  const limiter = new SendLimiter({ maxPerMinute: 1, maxPerDay: 1, resendCooldownSeconds: 60, maxPerNumberPerHour: 1, now: () => time })
  const slot = limiter.take('A')
  assert.equal(slot.ok, true)
  slot.release()
  slot.release() // releasing twice must not hand back two slots
  assert.equal(limiter.stats().sent_last_24h, 0)
  assert.equal(limiter.take('A').ok, true)
  assert.equal(limiter.take('B').ok, false)
})

test('config: sensible defaults', () => {
  const config = loadConfig({ AUTHWAPP_API_KEY: KEY })
  assert.deepEqual(config.apiKeys, [KEY])
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.port, 3000)
  assert.equal(config.otpLength, 6)
  assert.equal(config.otpTtlSeconds, 300)
  assert.equal(config.otpMaxAttempts, 5)
  assert.equal(config.resendCooldownSeconds, 60)
  assert.equal(config.defaultLocale, 'en')
  assert.equal(config.dryRun, false)
  assert.equal(config.appName, '')
  assert.ok(Object.isFrozen(config))
})

test('config: several keys, overrides and pairing phone', () => {
  const config = loadConfig({
    AUTHWAPP_API_KEY: ` ${KEY} , ${'z'.repeat(32)} `,
    PORT: '8080',
    HOST: '0.0.0.0',
    DRY_RUN: 'true',
    OTP_LOCALE: 'FR',
    APP_NAME: '  My   Shop ',
    PAIRING_PHONE: '+33 6 12 34 56 78',
  })
  assert.deepEqual(config.apiKeys, [KEY, 'z'.repeat(32)])
  assert.equal(config.port, 8080)
  assert.equal(config.dryRun, true)
  assert.equal(config.defaultLocale, 'fr')
  assert.equal(config.appName, 'My Shop')
  assert.equal(config.pairingPhone, '33612345678')
})

test('config: every problem is reported at once', () => {
  assert.throws(
    () => loadConfig({ AUTHWAPP_API_KEY: 'short', PORT: '99999', DRY_RUN: 'maybe', OTP_LOCALE: 'xx', LOG_LEVEL: 'loud', PAIRING_PHONE: '0612' }),
    err => {
      assert.ok(err instanceof ConfigError)
      for (const name of ['AUTHWAPP_API_KEY', 'PORT', 'DRY_RUN', 'OTP_LOCALE', 'LOG_LEVEL', 'PAIRING_PHONE']) {
        assert.match(err.message, new RegExp(name), `${name} should be reported`)
      }
      return true
    },
  )
  assert.throws(() => loadConfig({}), /AUTHWAPP_API_KEY is missing/)
})

test('retention: only stale records about other people are deleted', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'authwapp-retention-'))
  const HOUR = 3_600_000
  const now = Date.now()
  const write = async (name, ageHours) => {
    await writeFile(path.join(dir, name), '{}')
    const when = new Date(now - ageHours * HOUR)
    await utimes(path.join(dir, name), when, when)
  }

  try {
    // The gateway's own account: number 15550001111, LID 999000111222333.
    await write('creds.json', 500)
    await write('pre-key-12.json', 500)
    await write('app-state-sync-key-AAAAAA.json', 500)
    await write('app-state-sync-version-regular.json', 500)
    await write('tctoken-33612345678@s.whatsapp.net.json', 500)
    await write('sender-key-123-456@g.us--33612345678.0.json', 500)
    await write('session-15550001111.0.json', 500)
    await write('session-999000111222333_1.0.json', 500)
    await write('lid-mapping-15550001111.json', 500)
    await write('lid-mapping-999000111222333_reverse.json', 500)
    await write('device-list-15550001111.json', 500)

    // A recipient last messaged 30 days ago: everything about them goes, backups included.
    await write('session-33612345678.0.json', 720)
    await write('session-33612345678.0.json.bak', 721)
    await write('session-111222333444555_1.0.json', 720)
    await write('identity-key-33612345678.0.json', 720)
    await write('device-list-33612345678.json', 720)
    await write('lid-mapping-33612345678.json', 720)
    await write('lid-mapping-111222333444555_reverse.json', 720)
    await write('message-secret-33612345678@s.whatsapp.net_15550001111@s.whatsapp.net_3EB0AAAA.json', 720)

    // A recipient messaged an hour ago: kept, even the old backup of a record still in use.
    await write('session-4915112345678.0.json', 1)
    await write('session-4915112345678.0.json.bak', 400)
    await write('device-list-4915112345678.json', 1)
    // Except the per-message record: the gateway no longer writes any, so a leftover goes whatever its age.
    await write('message-secret-4915112345678@s.whatsapp.net_15550001111@s.whatsapp.net_3EB0BBBB.json', 1)

    const result = await pruneRecipientData(dir, { maxAgeMs: 168 * HOUR, keep: ['15550001111', '999000111222333', ''], now })
    assert.deepEqual(result, { removed: 9, failed: 0 })

    assert.deepEqual((await readdir(dir)).sort(), [
      'app-state-sync-key-AAAAAA.json',
      'app-state-sync-version-regular.json',
      'creds.json',
      'device-list-15550001111.json',
      'device-list-4915112345678.json',
      'lid-mapping-15550001111.json',
      'lid-mapping-999000111222333_reverse.json',
      'pre-key-12.json',
      'sender-key-123-456@g.us--33612345678.0.json',
      'session-15550001111.0.json',
      'session-4915112345678.0.json',
      'session-4915112345678.0.json.bak',
      'session-999000111222333_1.0.json',
      'tctoken-33612345678@s.whatsapp.net.json',
    ])

    // Contact tokens are kept four weeks, then go, together with the library's list of them.
    await write('tctoken-33698765432@s.whatsapp.net.json', 700)
    await write('tctoken-__index.json', 1)
    assert.deepEqual(await pruneRecipientData(dir, { maxAgeMs: 168 * HOUR, keep: ['15550001111', '999000111222333'], now }), { removed: 2, failed: 0 })

    // Running it again changes nothing, and a missing folder is not an error.
    assert.deepEqual(await pruneRecipientData(dir, { maxAgeMs: 168 * HOUR, keep: ['15550001111', '999000111222333'], now }), { removed: 0, failed: 0 })
    assert.deepEqual(await pruneRecipientData(path.join(dir, 'nope'), { maxAgeMs: HOUR }), { removed: 0, failed: 0 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('key store: per-message records never reach the disk', async () => {
  const written = []
  const disk = {
    get: async (type, ids) => Object.fromEntries(ids.map(id => [id, `${type}:${id}`])),
    set: async data => void written.push(data),
    clear: async () => 'cleared',
    listIds: async function* (type) {
      yield `${type}-1`
    },
  }
  const store = withoutMessageRecords(disk)

  await store.set({ 'message-secret': { a: { secret: 1 } } })
  assert.deepEqual(written, [], 'a write holding only message records is dropped entirely')

  await store.set({ 'message-secret': { a: { secret: 1 }, b: null }, session: { 'x.0': { s: 1 } }, 'pre-key': { 7: null } })
  assert.deepEqual(written, [{ session: { 'x.0': { s: 1 } }, 'pre-key': { 7: null } }])

  assert.deepEqual(await store.get('message-secret', ['a', 'b']), {})
  assert.deepEqual(await store.get('session', ['x.0']), { 'x.0': 'session:x.0' })

  const ids = async type => {
    const found = []
    for await (const id of store.listIds(type)) found.push(id)
    return found
  }
  assert.deepEqual(await ids('message-secret'), [])
  assert.deepEqual(await ids('session'), ['session-1'])
  assert.equal(await store.clear(), 'cleared')
  assert.equal(store.list, undefined, 'nothing is added to a store that cannot list')
})

test('account: the new-chat quota is reported only when WhatsApp applies one', () => {
  // What WhatsApp answers for an account without a cap (seen on a real account).
  assert.equal(describeNewChatQuota({ total_quota: 0, used_quota: 0, capping_status: 'NONE', cycle_end_timestamp: '1' }), null)
  assert.equal(describeNewChatQuota({}), null)
  assert.equal(describeNewChatQuota(undefined), null)
  assert.equal(describeNewChatQuota('nope'), null)

  assert.deepEqual(describeNewChatQuota({ total_quota: 50, used_quota: '48', capping_status: 'FIRST_WARNING', cycle_end_timestamp: '1800000000' }), {
    total: 50,
    used: 48,
    status: 'FIRST_WARNING',
    cycle_ends_at: '2027-01-15T08:00:00.000Z',
  })
  // Milliseconds are accepted too, and a placeholder date is not turned into 1970.
  assert.equal(describeNewChatQuota({ total_quota: 10, cycle_end_timestamp: 1800000000000 }).cycle_ends_at, '2027-01-15T08:00:00.000Z')
  assert.deepEqual(describeNewChatQuota({ capping_status: 'CAPPED', cycle_end_timestamp: 0 }), { total: null, used: null, status: 'CAPPED', cycle_ends_at: null })
})

test('config: recipient retention is given in hours', () => {
  assert.equal(loadConfig({ AUTHWAPP_API_KEY: KEY }).recipientRetentionMs, 168 * 3_600_000)
  assert.equal(loadConfig({ AUTHWAPP_API_KEY: KEY, RECIPIENT_RETENTION_HOURS: '0' }).recipientRetentionMs, 0)
  assert.equal(loadConfig({ AUTHWAPP_API_KEY: KEY, RECIPIENT_RETENTION_HOURS: '24' }).recipientRetentionMs, 24 * 3_600_000)
  assert.throws(() => loadConfig({ AUTHWAPP_API_KEY: KEY, RECIPIENT_RETENTION_HOURS: '-1' }), /RECIPIENT_RETENTION_HOURS/)
})

test('config: loopback detection', () => {
  assert.equal(isLoopback('127.0.0.1'), true)
  assert.equal(isLoopback('localhost'), true)
  assert.equal(isLoopback('::1'), true)
  assert.equal(isLoopback('0.0.0.0'), false)
  assert.equal(isLoopback('192.168.1.10'), false)
})
