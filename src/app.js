import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createAuthenticator } from './auth.js'
import { ROOT_DIR } from './config.js'
import { SendLimiter } from './limiter.js'
import { createLogger } from './logger.js'
import { OtpStore } from './otp-store.js'
import { createServer } from './server.js'
import { WhatsAppClient } from './whatsapp/client.js'
import { InboundStore } from './inbound.js'
import { createCloudApi } from './whatsapp/cloud.js'
import { DisabledClient } from './whatsapp/disabled.js'
import { DryRunClient } from './whatsapp/dry-run.js'

function readVersion() {
  try {
    return JSON.parse(readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version
  } catch {
    return '0.0.0'
  }
}

/**
 * Wires the gateway together: WhatsApp session + HTTP API.
 * `whatsapp` and `log` can be injected (the tests do).
 */
export function createApp(config, { log = createLogger(config.logLevel), whatsapp, cloudApi } = {}) {
  const client =
    whatsapp ??
    (!config.linkedDevice
      ? new DisabledClient()
      : config.dryRun
      ? new DryRunClient({ log })
      : new WhatsAppClient({
          authDir: config.authDir,
          qrFile: config.qrFile,
          log,
          baileysLogLevel: config.logLevel === 'debug' ? 'debug' : 'warn',
          pairingPhone: config.pairingPhone,
          sendTimeoutMs: config.sendTimeoutMs,
          minSendGapMs: config.minSendGapMs,
          recipientRetentionMs: config.recipientRetentionMs,
        }))

  const limiter = new SendLimiter({
    maxPerMinute: config.maxPerMinute,
    maxPerDay: config.maxPerDay,
    resendCooldownSeconds: config.resendCooldownSeconds,
    maxPerNumberPerHour: config.maxPerNumberPerHour,
  })
  const otpStore = new OtpStore({
    length: config.otpLength,
    ttlSeconds: config.otpTtlSeconds,
    maxAttempts: config.otpMaxAttempts,
  })
  // The official mode runs beside the linked device, or alone with LINKED_DEVICE=false.
  const inbound = config.cloud.enabled ? new InboundStore({ ttlSeconds: config.inboundTtlSeconds }) : null
  const cloud = config.cloud.enabled ? cloudApi ?? createCloudApi({ ...config.cloud, log }) : null

  const server = createServer({
    config,
    inbound,
    cloud,
    authenticate: createAuthenticator(config.apiKeys),
    limiter,
    otpStore,
    whatsapp: client,
    log,
    version: readVersion(),
  })

  return {
    server,
    whatsapp: client,
    log,

    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => {
          server.off('error', reject)
          resolve()
        })
      })
      await client.start()
    },

    async stop() {
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      })
      await client.stop()
    },
  }
}
