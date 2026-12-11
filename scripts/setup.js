#!/usr/bin/env node
// Creates .env from .env.example and generates the API key.
// Leaves everything untouched when a key is already in place.
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { ROOT_DIR } from '../src/config.js'

const envFile = path.join(ROOT_DIR, '.env')
const exampleFile = path.join(ROOT_DIR, '.env.example')
const KEY_LINE = /^AUTHWAPP_API_KEY=.*$/m

const existing = existsSync(envFile) ? readFileSync(envFile, 'utf8') : null

if (existing !== null && /^AUTHWAPP_API_KEY=\S{32,}\s*$/m.test(existing)) {
  console.log('.env already holds an API key: nothing to do.')
  console.log('Your application must use the same value as AUTHWAPP_API_KEY.')
  process.exit(0)
}

const apiKey = randomBytes(32).toString('hex')
const base = existing ?? readFileSync(exampleFile, 'utf8')
const content = KEY_LINE.test(base) ? base.replace(KEY_LINE, `AUTHWAPP_API_KEY=${apiKey}`) : `AUTHWAPP_API_KEY=${apiKey}\n${base}`
writeFileSync(envFile, content, { mode: 0o600 })
chmodSync(envFile, 0o600) // the mode above only applies to a new file; no effect on Windows

const port = /^PORT=(\d+)\s*$/m.exec(content)?.[1] ?? '3000'

console.log(`.env ${existing === null ? 'created' : 'updated'}: ${envFile}

A new API key was written to it (AUTHWAPP_API_KEY). It is not printed here on purpose:
open the file to copy it into the application that will call the gateway, together with

AUTHWAPP_URL=http://127.0.0.1:${port}

Next: "npm start", then scan the QR code with the phone that owns the WhatsApp number.`)
