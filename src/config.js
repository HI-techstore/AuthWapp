import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizePhone } from './phone.js'
import { SUPPORTED_LOCALES } from './templates.js'

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export class ConfigError extends Error {}

const TRUE = new Set(['1', 'true', 'yes', 'on'])
const FALSE = new Set(['0', 'false', 'no', 'off'])
const LOG_LEVELS = ['debug', 'info', 'warn', 'error']
const MIN_API_KEY_LENGTH = 32

/**
 * Reads and validates the configuration (environment variables, see .env.example).
 * Every problem is reported at once rather than one per restart.
 */
export function loadConfig(env = process.env) {
  const errors = []

  const text = (name, fallback = '') => {
    const value = env[name]
    return value === undefined || value.trim() === '' ? fallback : value.trim()
  }
  const integer = (name, fallback, min, max) => {
    const raw = text(name)
    if (raw === '') return fallback
    const value = Number(raw)
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push(`${name} must be an integer between ${min} and ${max} (got "${raw}").`)
      return fallback
    }
    return value
  }
  const boolean = (name, fallback) => {
    const raw = text(name).toLowerCase()
    if (raw === '') return fallback
    if (TRUE.has(raw)) return true
    if (FALSE.has(raw)) return false
    errors.push(`${name} must be true or false (got "${raw}").`)
    return fallback
  }

  // Several comma-separated keys may be active at once (key rotation without downtime).
  const apiKeys = text('AUTHWAPP_API_KEY')
    .split(',')
    .map(key => key.trim())
    .filter(Boolean)
  if (apiKeys.length === 0) {
    errors.push('AUTHWAPP_API_KEY is missing. Run "npm run setup" to generate one.')
  } else if (apiKeys.some(key => key.length < MIN_API_KEY_LENGTH)) {
    errors.push(`AUTHWAPP_API_KEY is too short: each key needs at least ${MIN_API_KEY_LENGTH} characters. Run "npm run setup" to generate one.`)
  }

  const logLevel = text('LOG_LEVEL', 'info').toLowerCase()
  if (!LOG_LEVELS.includes(logLevel)) {
    errors.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${logLevel}").`)
  }

  const defaultLocale = text('OTP_LOCALE', 'en').toLowerCase()
  if (!SUPPORTED_LOCALES.includes(defaultLocale)) {
    errors.push(`OTP_LOCALE must be one of ${SUPPORTED_LOCALES.join(', ')} (got "${defaultLocale}").`)
  }

  let pairingPhone = ''
  if (text('PAIRING_PHONE') !== '') {
    try {
      pairingPhone = normalizePhone(text('PAIRING_PHONE')).digits
    } catch {
      errors.push('PAIRING_PHONE must be the WhatsApp number of the gateway in international format, e.g. +15551234567.')
    }
  }

  const dataDir = path.resolve(ROOT_DIR, text('DATA_DIR', 'data'))

  // Official mode: verification by a message the visitor sends to a WhatsApp Business number.
  let businessNumber = ''
  if (text('WHATSAPP_BUSINESS_NUMBER') !== '') {
    try {
      businessNumber = normalizePhone(text('WHATSAPP_BUSINESS_NUMBER')).digits
    } catch {
      errors.push('WHATSAPP_BUSINESS_NUMBER must be your WhatsApp Business number in international format, e.g. +15551234567.')
    }
  }
  const cloud = {
    businessNumber,
    verifyToken: text('META_VERIFY_TOKEN'),
    appSecret: text('META_APP_SECRET'),
    phoneNumberId: text('META_PHONE_NUMBER_ID'),
    accessToken: text('META_ACCESS_TOKEN'),
    graphVersion: text('META_GRAPH_VERSION', 'v23.0'),
  }
  cloud.enabled = Boolean(cloud.businessNumber && cloud.verifyToken && cloud.appSecret)
  const cloudStarted = text('WHATSAPP_BUSINESS_NUMBER') !== '' || cloud.verifyToken !== '' || cloud.appSecret !== ''
  if (cloudStarted && !cloud.enabled) {
    errors.push('The official mode needs WHATSAPP_BUSINESS_NUMBER, META_VERIFY_TOKEN and META_APP_SECRET together.')
  }
  if (cloud.verifyToken !== '' && cloud.verifyToken.length < 16) {
    errors.push('META_VERIFY_TOKEN is too short: use at least 16 random characters.')
  }
  if (Boolean(cloud.phoneNumberId) !== Boolean(cloud.accessToken)) {
    errors.push('META_PHONE_NUMBER_ID and META_ACCESS_TOKEN go together: set both to send a confirmation, or neither.')
  }
  if (!/^v\d{1,3}\.\d{1,2}$/.test(cloud.graphVersion)) {
    errors.push(`META_GRAPH_VERSION must look like v23.0 (got "${cloud.graphVersion}").`)
  }

  const linkedDevice = boolean('LINKED_DEVICE', true)
  if (!linkedDevice && !cloud.enabled) {
    errors.push('LINKED_DEVICE=false leaves the gateway with nothing to do: set up the official mode (WHATSAPP_BUSINESS_NUMBER, META_*) as well.')
  }

  const config = {
    apiKeys,
    host: text('HOST', '127.0.0.1'),
    port: integer('PORT', 3000, 1, 65535),
    dataDir,
    authDir: path.join(dataDir, 'auth'),
    qrFile: path.join(dataDir, 'qr.png'),
    appName: text('APP_NAME').replace(/\s+/g, ' ').slice(0, 40),
    defaultLocale,
    otpLength: integer('OTP_LENGTH', 6, 4, 10),
    otpTtlSeconds: integer('OTP_TTL_SECONDS', 300, 30, 3600),
    otpMaxAttempts: integer('OTP_MAX_ATTEMPTS', 5, 1, 20),
    resendCooldownSeconds: integer('OTP_RESEND_COOLDOWN_SECONDS', 60, 0, 3600),
    maxPerNumberPerHour: integer('OTP_MAX_PER_NUMBER_PER_HOUR', 5, 0, 1000),
    maxPerMinute: integer('MAX_PER_MINUTE', 20, 0, 1000),
    maxPerDay: integer('MAX_PER_DAY', 500, 0, 100000),
    dryRun: boolean('DRY_RUN', false),
    pairingPhone,
    logLevel,
    sendTimeoutMs: integer('SEND_TIMEOUT_MS', 15000, 2000, 60000),
    minSendGapMs: integer('MIN_SEND_GAP_MS', 1000, 0, 60000),
    recipientRetentionMs: integer('RECIPIENT_RETENTION_HOURS', 168, 0, 8760) * 60 * 60 * 1000,
    linkedDevice,
    cloud: Object.freeze(cloud),
    inboundTtlSeconds: integer('INBOUND_TTL_SECONDS', 600, 60, 3600),
  }

  if (errors.length > 0) {
    throw new ConfigError(errors.join('\n'))
  }
  return Object.freeze(config)
}

/** True when the listening address can only be reached from the machine itself. */
export function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host.startsWith('127.')
}
