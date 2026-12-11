import { existsSync } from 'node:fs'
import path from 'node:path'
import { createApp } from './app.js'
import { ConfigError, isLoopback, loadConfig, ROOT_DIR } from './config.js'

// The .env file is optional; variables already present in the environment win.
const envFile = path.join(ROOT_DIR, '.env')
if (existsSync(envFile)) process.loadEnvFile(envFile)

let config
try {
  config = loadConfig()
} catch (err) {
  if (!(err instanceof ConfigError)) throw err
  console.error(`Invalid configuration:\n${err.message}`)
  process.exit(1)
}

const app = createApp(config)
const { log } = app

// An unexpected error inside the WhatsApp library must not take the gateway down silently.
process.on('unhandledRejection', reason => {
  log.error(`Unhandled promise rejection: ${reason?.stack ?? reason}`)
})
process.on('uncaughtException', err => {
  log.error(`Fatal error: ${err?.stack ?? err}`)
  process.exit(1)
})

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log.info(`Shutting down (${signal})…`)
  const force = setTimeout(() => process.exit(1), 8000)
  force.unref()
  try {
    await app.stop()
  } finally {
    process.exit(0)
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))

try {
  await app.start()
} catch (err) {
  if (err?.code === 'EADDRINUSE') {
    log.error(`Port ${config.port} is already in use: is another gateway running? Change PORT in .env or stop the other program.`)
  } else {
    log.error(`Could not start: ${err?.stack ?? err}`)
  }
  process.exit(1)
}

log.info(`AuthWapp gateway listening on http://${config.host}:${config.port}`)
for (const warning of weakSettings(config)) log.warn(warning)
if (!isLoopback(config.host)) {
  log.warn(`Listening on ${config.host}, so reachable beyond this machine: put the gateway behind HTTPS and a firewall (see README).`)
}

/** Settings the configuration accepts but that make codes easier to guess or the number easier to abuse. */
function weakSettings({ otpLength, otpMaxAttempts, maxPerNumberPerHour, resendCooldownSeconds, maxPerDay, maxPerMinute }) {
  const warnings = []
  if (otpLength < 6) warnings.push(`OTP_LENGTH=${otpLength}: codes shorter than 6 digits are easy to guess. Use 6 or more.`)
  if (otpMaxAttempts > 10) warnings.push(`OTP_MAX_ATTEMPTS=${otpMaxAttempts}: that many guesses per code weakens verification. 5 is a sound value.`)
  if (maxPerNumberPerHour === 0) warnings.push('OTP_MAX_PER_NUMBER_PER_HOUR=0: nothing limits how many codes, and so how many guesses, one number gets.')
  if (resendCooldownSeconds === 0) warnings.push('OTP_RESEND_COOLDOWN_SECONDS=0: a number can be sent codes back to back.')
  if (maxPerDay === 0 || maxPerMinute === 0) warnings.push('A global sending cap is disabled (MAX_PER_MINUTE or MAX_PER_DAY is 0): a bug or a leaked key could flood people from your number.')
  return warnings
}
