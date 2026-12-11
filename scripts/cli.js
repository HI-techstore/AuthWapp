#!/usr/bin/env node
// Small command-line client to drive a local gateway without writing any code.
//
//   npm run status                         state of the WhatsApp session
//   npm run otp:send +15551234567          sends a code to that number
//   npm run otp:verify +15551234567 123456 checks the code that was received
//   npm run session:restart                reconnects (new QR code if needed)
//   npm run session:logout                 unlinks the number and wipes the local session
import { existsSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig, ROOT_DIR } from '../src/config.js'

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

function baseUrl() {
  if (process.env.AUTHWAPP_URL) {
    const url = new URL(process.env.AUTHWAPP_URL)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !local) {
      console.error('AUTHWAPP_URL points at another machine over plain HTTP: the API key would travel in clear. Use https.')
      process.exit(1)
    }
    return process.env.AUTHWAPP_URL.replace(/\/+$/, '')
  }
  // A gateway listening on every interface is reached locally.
  let host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host === '::' ? '::1' : config.host
  if (host.includes(':')) host = `[${host}]`
  return `http://${host}:${config.port}`
}

async function call(method, route, payload) {
  const headers = { authorization: `Bearer ${config.apiKeys[0]}` }
  if (payload !== undefined) headers['content-type'] = 'application/json'

  let response
  try {
    response = await fetch(baseUrl() + route, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) })
  } catch (err) {
    console.error(`Gateway unreachable at ${baseUrl()}: is it running ("npm start")?\n(${err.cause?.code ?? err.message})`)
    process.exit(1)
  }
  const data = await response.json().catch(() => ({}))
  console.log(JSON.stringify(data, null, 2))
  if (response.status >= 400) process.exitCode = 1
}

const [command, ...args] = process.argv.slice(2)

switch (command) {
  case 'status':
    await call('GET', '/api/v1/session')
    break

  case 'send': {
    const [phone, purpose] = args
    if (!phone) {
      console.error('Usage: npm run otp:send <phone in international format> [purpose]\nExample: npm run otp:send +15551234567')
      process.exit(1)
    }
    await call('POST', '/api/v1/otp/send', { phone, purpose })
    break
  }

  case 'verify': {
    const [phone, code, purpose] = args
    if (!phone || !code) {
      console.error('Usage: npm run otp:verify <phone> <code> [purpose]\nExample: npm run otp:verify +15551234567 123456')
      process.exit(1)
    }
    await call('POST', '/api/v1/otp/verify', { phone, code, purpose })
    break
  }

  case 'restart':
    await call('POST', '/api/v1/session/restart', {})
    break

  case 'logout':
    await call('POST', '/api/v1/session/logout', {})
    break

  default:
    console.error('Commands: status | send <phone> [purpose] | verify <phone> <code> [purpose] | restart | logout')
    process.exit(1)
}
