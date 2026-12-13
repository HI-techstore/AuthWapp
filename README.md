<p align="center">
  <img src="docs/assets/authwapp-banner.jpg" alt="AuthWapp, WhatsApp OTP Gateway" width="460">
</p>

# AuthWapp

**Self-hosted WhatsApp OTP gateway.** Verify your users' phone numbers through WhatsApp, from
any backend, with two HTTP calls. No per-message fees, no third party holding your users' phone
numbers. Two modes, which can run side by side:

| | Linked device | Official mode |
|---|---|---|
| How it works | AuthWapp sends the code from your own WhatsApp number | The user sends a code to your WhatsApp Business number, and Meta's webhook confirms it |
| Runs on | An unofficial WhatsApp Web library | Meta's official WhatsApp Business Platform |
| Cost | Free | Free: your business never starts the conversation ([check Meta's pricing](https://developers.facebook.com/docs/whatsapp/pricing)) |
| Ban risk | Yes: against WhatsApp's terms | None from unofficial access |
| You need | A spare WhatsApp number | A Meta app, a business number, a public HTTPS address |

Linked-device mode:

```bash
curl -X POST http://127.0.0.1:3000/api/v1/otp/send \
  -H "Authorization: Bearer $AUTHWAPP_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "phone": "+15551234567", "purpose": "login" }'
```

Official mode: see [Official mode](#official-mode-whatsapp-business-platform).

> [!WARNING]
> The linked-device mode talks to WhatsApp through [Baileys](https://github.com/WhiskeySockets/Baileys), an
> unofficial WhatsApp Web library. This is not the WhatsApp Business API and it is against
> WhatsApp's Terms of Service: the number you link can be restricted or banned at any time.
> Read [Keeping your number alive](#keeping-your-number-alive) before relying on it, or use the
> [official mode](#official-mode-whatsapp-business-platform), which runs on Meta's WhatsApp
> Business Platform and stays free. AuthWapp is not affiliated with, endorsed by or connected to WhatsApp or Meta.

## Contents

- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [API](#api)
- [Examples](#examples)
- [Configuration](#configuration)
- [The WhatsApp session](#the-whatsapp-session)
- [Security](#security)
- [Privacy: what is stored, and where](#privacy-what-is-stored-and-where)
- [Keeping your number alive](#keeping-your-number-alive)
- [Official mode (WhatsApp Business Platform)](#official-mode-whatsapp-business-platform)
- [Docker](#docker)
- [Running it in production](#running-it-in-production)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## How it works

```
 Your backend                     AuthWapp (your server)                 WhatsApp
 ────────────                     ──────────────────────                 ────────
 POST /api/v1/otp/send    ─────▶  generates a code
   { phone, purpose }             sends it from your linked number ────▶ user's phone
                          ◀─────  { ok: true, expires_in: 300 }

 POST /api/v1/otp/verify  ─────▶  checks the code (expiry, attempts)
   { phone, code, purpose }
                          ◀─────  { ok: true, verified: true }
```

In the official mode, the direction is reversed:

```
 Your backend                     AuthWapp (your server)                 WhatsApp
 ────────────                     ──────────────────────                 ────────
 POST /api/v1/inbound/start ───▶  creates a code (AW-7K3F9Q)
                          ◀─────  { id, code, whatsapp_url }
 shows the code and a link  ────────────────────────────────────────▶ user sends it
                                  webhook from Meta, signed  ◀──────── to your number
 POST /api/v1/inbound/status ──▶  { verified: true, phone: "+33612345678" }
```

The gateway generates, delivers and checks the code itself. Your application never sees it and
has no table to add, no code to hash, no expiry to track.

- **Verification rules built in**: expiry, limited attempts, single use, codes tied to a number
  *and* a purpose (a `login` code cannot confirm a `payment`).
- **Sending limits built in**: resend cooldown, hourly cap per number, global caps per minute
  and per day, so a bug or a leaked key cannot turn your number into a spam cannon.
- **Honest delivery status**: a send succeeds only once WhatsApp's server has accepted the
  message. Numbers without WhatsApp are reported as such.
- **Small and auditable**: plain Node.js, no framework, two direct dependencies
  (the WhatsApp library and a QR code renderer).

## Quick start

You need [Node.js](https://nodejs.org) 20.12 or newer and a phone with WhatsApp
(a dedicated number is strongly recommended).

```bash
git clone https://github.com/HI-techstore/AuthWapp.git
cd AuthWapp
npm install
npm run setup   # creates .env and generates your API key
npm start
```

A QR code appears in the terminal. On the phone, open **WhatsApp > Linked devices > Link a
device** and scan it. Once the log says `Connected to WhatsApp`, try it from a second terminal:

```bash
npm run otp:send +15551234567            # your own number, in international format
npm run otp:verify +15551234567 123456   # the code you received
```

That is all. The session is saved in `data/`, so the next start reconnects without a QR code.

### Try it without WhatsApp

Set `DRY_RUN=true` in `.env`: nothing is sent, the message is printed in the gateway's terminal
instead. The whole API behaves normally, which is handy to build your integration first.

## API

- Base URL: `http://127.0.0.1:3000` by default.
- Every route except `/health` needs `Authorization: Bearer <API key>`.
- Bodies and answers are JSON. Answers always carry `"ok": true` or `"ok": false`.

### `POST /api/v1/otp/send`

| Field     | Required | Description |
|-----------|----------|-------------|
| `phone`   | yes      | International number: `+15551234567`, `0015551234567` or `15551234567`. Spaces, dots, dashes and parentheses are ignored. |
| `purpose` | no       | What the code is for: `login`, `signup`, `payment`... 1 to 32 letters, digits, `-` or `_`. Defaults to `default`. |
| `locale`  | no       | Language of the message: `en` or `fr`. Defaults to `OTP_LOCALE`. |

```json
{
  "ok": true,
  "phone": "+15551234567",
  "purpose": "login",
  "expires_in": 300,
  "resend_in": 60,
  "message_id": "3EB0A1B2C3D4E5F6"
}
```

The user receives:

> **123456** is your Acme verification code.
>
> It expires in 5 minutes. Do not share it with anyone.

Asking again for the same number and purpose replaces the previous code. The wording is fixed
on purpose: callers cannot send free text or links through the gateway.

### `POST /api/v1/otp/verify`

| Field     | Required | Description |
|-----------|----------|-------------|
| `phone`   | yes      | The number the code was sent to. |
| `code`    | yes      | What the user typed. Send it as a string, so leading zeros survive. |
| `purpose` | no       | Must match the one used to send. |

```json
{ "ok": true, "verified": true, "phone": "+15551234567", "purpose": "login" }
```

A wrong code is an HTTP **422**, never a 200, so a caller that only looks at the status cannot
take a failure for a pass:

```json
{
  "ok": false,
  "error": "invalid_code",
  "message": "Incorrect code.",
  "verified": false,
  "remaining_attempts": 4
}
```

A correct code works once. After `OTP_MAX_ATTEMPTS` wrong guesses the code is destroyed and a
new one has to be requested.

### `GET /api/v1/session`

State of the gateway and of its WhatsApp session.

```json
{
  "ok": true,
  "state": "connected",
  "connected": true,
  "since": "2026-01-15T09:30:00.000Z",
  "number": "+15550001111",
  "last_error": null,
  "restriction": null,
  "new_chat_quota": null,
  "hint": null,
  "dry_run": false,
  "version": "0.1.0",
  "uptime_seconds": 86400,
  "pending_codes": 3,
  "limits": { "sent_last_minute": 1, "sent_last_24h": 42, "max_per_minute": 20, "max_per_day": 500 }
}
```

`restriction` and `new_chat_quota` report what WhatsApp says about the account, when it says
anything: watch them, they are the early signs of trouble.

### `POST /api/v1/session/restart` and `POST /api/v1/session/logout`

`restart` reconnects, and offers a new QR code if the number is not linked. `logout` unlinks the
device, wipes the local session and starts linking again. Both answer `{ "ok": true, "state": "..." }`.

### `GET /health`

No API key needed. `200 { "ok": true, "state": "connected" }` when codes can be sent, `503`
otherwise. Made for uptime monitors.

### Errors

```json
{ "ok": false, "error": "rate_limited", "message": "A code was just sent to this number.", "limit": "resend_cooldown", "retry_after": 42 }
```

`error` is stable and meant for your code; `message` is for humans and may change.

| HTTP | `error` | Meaning |
|------|---------|---------|
| 400  | `invalid_json`, `invalid_request` | Malformed body, invalid `purpose`, missing `code`. |
| 401  | `unauthorized` | Missing or wrong API key. |
| 404, 405, 413 | `not_found`, `method_not_allowed`, `payload_too_large` | |
| 422  | `invalid_phone` | Not a valid international number. |
| 422  | `not_on_whatsapp` | The number has no WhatsApp account. |
| 422  | `invalid_code`, `code_expired`, `too_many_attempts` | Verification failed (`verified: false`). `code_expired` also covers codes already used or never requested. |
| 429  | `rate_limited` | `limit` says which one: `resend_cooldown`, `number_hourly_limit`, `minute_limit` or `daily_limit`. `retry_after` (and the `Retry-After` header) give the wait in seconds. |
| 502  | `lookup_failed`, `send_failed`, `rejected`, `connection_lost` | WhatsApp refused the message, or the connection dropped while sending. |
| 503  | `not_connected` | The gateway is not connected to WhatsApp. `state` and `message` say why. |
| 503  | `account_restricted` | WhatsApp currently prevents this account from messaging new contacts. |
| 504  | `send_timeout` | WhatsApp did not acknowledge the message in time. |
| 500  | `internal_error` | A bug. Please open an issue. |

When a send fails, no code is left valid. The attempt still counts against the limits, because
the message may have left before the failure was noticed; only `not_connected` and
`lookup_failed`, which come before anything is sent, do not count.

## Examples

### Laravel

A ready-made integration (client class, controller, routes, demo page, artisan command) lives
in [`integrations/laravel`](integrations/laravel). Without it, the two calls look like this
(read the URL and the key through a config file, not `env()`, or they vanish once the
configuration is cached):

```php
use Illuminate\Support\Facades\Http;

$authwapp = Http::baseUrl(config('authwapp.url'))
    ->withToken(config('authwapp.key'))
    ->acceptJson();

// 1. Send
$authwapp->post('/api/v1/otp/send', ['phone' => $phone, 'purpose' => 'login'])->throw();

// 2. Verify
$verified = $authwapp->post('/api/v1/otp/verify', [
    'phone' => $phone,
    'code' => (string) $request->input('code'),
    'purpose' => 'login',
])->json('verified') === true;
```

### Node.js

```js
const api = 'http://127.0.0.1:3000/api/v1'
const headers = {
  Authorization: `Bearer ${process.env.AUTHWAPP_API_KEY}`,
  'Content-Type': 'application/json',
}

const sent = await fetch(`${api}/otp/send`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ phone: '+15551234567', purpose: 'login' }),
})
if (!sent.ok) throw new Error((await sent.json()).error)

const check = await fetch(`${api}/otp/verify`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ phone: '+15551234567', code: '123456', purpose: 'login' }),
})
const verified = check.ok && (await check.json()).verified === true
```

### Python

```python
import os
import requests

API = "http://127.0.0.1:3000/api/v1"
HEADERS = {"Authorization": f"Bearer {os.environ['AUTHWAPP_API_KEY']}"}

sent = requests.post(f"{API}/otp/send", headers=HEADERS, timeout=25,
                     json={"phone": "+15551234567", "purpose": "login"})
sent.raise_for_status()

check = requests.post(f"{API}/otp/verify", headers=HEADERS, timeout=10,
                      json={"phone": "+15551234567", "code": "123456", "purpose": "login"})
verified = check.status_code == 200 and check.json().get("verified") is True
```

### cURL

```bash
curl -X POST http://127.0.0.1:3000/api/v1/otp/verify \
  -H "Authorization: Bearer $AUTHWAPP_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "phone": "+15551234567", "code": "123456", "purpose": "login" }'
```

## Configuration

Everything is set in `.env` (see [`.env.example`](.env.example)). Environment variables win
over the file.

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTHWAPP_API_KEY` | *(required)* | At least 32 characters; `npm run setup` generates one. Several comma-separated keys can be active at once, to rotate a key without downtime. |
| `HOST` | `127.0.0.1` | Listening address. The default is reachable from the same machine only. |
| `PORT` | `3000` | |
| `APP_NAME` | *(empty)* | Shown in the message: "123456 is your **Acme** verification code." |
| `OTP_LOCALE` | `en` | Default message language: `en` or `fr`. |
| `OTP_LENGTH` | `6` | Digits in a code (4 to 10). |
| `OTP_TTL_SECONDS` | `300` | How long a code stays valid. |
| `OTP_MAX_ATTEMPTS` | `5` | Wrong guesses allowed before the code is destroyed. |
| `OTP_RESEND_COOLDOWN_SECONDS` | `60` | Minimum delay between two codes to the same number. `0` disables it. |
| `OTP_MAX_PER_NUMBER_PER_HOUR` | `5` | Codes one number may receive per hour. `0` disables it. |
| `MAX_PER_MINUTE` | `20` | Global cap. `0` disables it. |
| `MAX_PER_DAY` | `500` | Global cap. `0` disables it. |
| `RECIPIENT_RETENTION_HOURS` | `168` | Encryption records of a recipient are deleted once unused for this long ([details](#privacy-what-is-stored-and-where)). `0` keeps them forever. |
| `PAIRING_PHONE` | *(empty)* | The gateway's WhatsApp number. When set, linking uses an 8-character code typed on the phone instead of a QR code. |
| `DRY_RUN` | `false` | `true`: print messages instead of sending them. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `DATA_DIR` | `data` | Where the WhatsApp session is stored. |
| `SEND_TIMEOUT_MS` | `15000` | How long to wait for WhatsApp's acknowledgement. |
| `MIN_SEND_GAP_MS` | `1000` | Minimum pause between two messages (a random extra is added), so the number never sends in bursts. |
| `LINKED_DEVICE` | `true` | `false`: link no WhatsApp device, run the [official mode](#official-mode-whatsapp-business-platform) only. |
| `WHATSAPP_BUSINESS_NUMBER`, `META_VERIFY_TOKEN`, `META_APP_SECRET` | *(empty)* | Turn the official mode on; all three together. |
| `META_PHONE_NUMBER_ID`, `META_ACCESS_TOKEN` | *(empty)* | Optional, both or neither: answer "your number is verified" on WhatsApp. |
| `INBOUND_TTL_SECONDS` | `600` | How long a visitor has to send the code (official mode). |
| `META_GRAPH_VERSION` | `v23.0` | Graph API version used for the answer. |

## The WhatsApp session

The gateway is a *linked device* of your WhatsApp account, like WhatsApp Web. You link it
once, and that number becomes the sender of every code. The people who receive a code never
scan or install anything: they get an ordinary WhatsApp message from your number.

**Linking.** By default a QR code is printed in the terminal and saved as `data/qr.png`.
It is renewed for about eight minutes; after that run `npm run session:restart` to get new ones.
If you cannot display a QR code (a remote server, a log viewer that mangles it), set
`PAIRING_PHONE` to the number of the account: the gateway then prints an 8-character code to
type on the phone under *Linked devices > Link a device > Link with phone number instead*.

**States** reported by `GET /api/v1/session` and `npm run status`:

| State | Meaning |
|-------|---------|
| `linking` | Waiting for you to scan the QR code or type the pairing code. |
| `link_expired` | Nobody linked in time. Run `npm run session:restart`. |
| `connecting`, `reconnecting` | Connection in progress; reconnection is automatic, with backoff. |
| `connected` | Ready to send. |
| `replaced` | Another process uses the same session. Stop it, then restart. |
| `banned` | WhatsApp refuses the account (403). Check WhatsApp on the phone. |
| `error` | WhatsApp refuses the connection, usually because the library is outdated. See the logs. |

**Day to day.** `npm run status` shows the state, `npm run session:restart` reconnects,
`npm run session:logout` unlinks the device and wipes the local session. On the phone, the
gateway is listed under *Linked devices* as a Chrome browser on Mac OS (the library's default
identity): removing it there unlinks the gateway. WhatsApp itself logs linked devices out when
the phone stays offline for about two weeks: keep the phone alive.

## Security

- **The API key is a password.** Keep it in `.env`, never in a repository, never in a browser
  or a mobile app. Call the gateway from your backend only.
- **Keep the gateway private.** It listens on `127.0.0.1` by default. If your application runs
  on another machine, put the gateway behind a reverse proxy with HTTPS and restrict who can
  reach it (firewall, private network, IP allowlist). It speaks plain HTTP on purpose and sends
  no CORS headers. Behind a proxy, forward `/api/` only, or `/health` tells anyone whether
  your codes are going out.
- **The limits are per number as written.** The gateway cannot see your visitors: limit requests
  per visitor in your own application, and treat a code as proof of a phone number, not as the
  only barrier in front of an account. With the defaults a number gets at most 25 guesses per hour.
- **Protect `data/`.** Whoever copies that folder can act as a linked device of your WhatsApp
  account: read its incoming messages and send from it. Restrict its permissions, keep it out
  of backups you do not control, and unlink the device from the phone if it ever leaks.
- **Link the number yourself, right away.** Whoever scans the QR code (or types the pairing
  code) first becomes the sender, and the sender's phone shows every code that is sent. Keep the
  terminal, the logs and `data/qr.png` to yourself while linking.
- **Rate-limit your own form.** A public page that sends WhatsApp messages to any number is
  what spammers look for. The gateway's caps are the last line of defence, not the first: add
  throttling and, for anonymous visitors, a CAPTCHA in your application.
- **Rotate keys without downtime.** Put both keys in `AUTHWAPP_API_KEY=new,old`, switch your
  application to the new one, then remove the old one.
- Keys are compared in constant time. Codes are generated with the operating system's CSPRNG.

## Privacy: what is stored, and where

No third party is involved: the gateway talks to WhatsApp and to nothing else. WhatsApp receives
the message, and before it a lookup of the number, including for numbers that turn out not to
have an account.

| What | Where | For how long |
|------|-------|--------------|
| Verification codes | Memory only, as a keyed hash | Until used, expired, or the gateway restarts |
| Sent messages (the library's resend cache) | Memory only | 5 minutes |
| Recipient numbers (rate limits, lookup cache) | Memory only | A few hours |
| Your WhatsApp session keys | `data/auth` | Until you log out |
| Encryption records of recipients | `data/auth` | `RECIPIENT_RETENTION_HOURS` after they were last written |
| Contact tokens of recipients | `data/auth` | Four weeks (longer if `RECIPIENT_RETENTION_HOURS` is longer) |
| Logs | Wherever you send stdout | Numbers are masked (`+155******67`), codes never appear |

Two things are worth knowing:

- WhatsApp's end-to-end encryption needs a session per recipient device, and the library
  stores it on disk under a name that contains the recipient's identifier. That is why AuthWapp
  deletes those records after `RECIPIENT_RETENTION_HOURS`. The library would also keep one
  record per message, forever: AuthWapp never lets those reach the disk. One other record per
  recipient, the contact token WhatsApp hands out, is deleted after four weeks. Records are
  pruned while the gateway is connected, about once an hour.
- When a device is linked, WhatsApp pushes it a short initial sync of the account (recent
  chats, contact identifiers). The library needs part of it to work reliably. AuthWapp registers
  no handler for it, or for incoming messages: the gateway reads, logs and stores none of it.
  The library itself keeps the identifier mappings it finds there (which number goes with which
  WhatsApp identifier, for the account's contacts) in `data/auth`, where they follow the
  retention rule above. On a number with a chat history that is several hundred small files;
  with a dedicated number there is nothing to sync in the first place.

In `DRY_RUN` mode the full message, code included, is printed in the logs. It is a development
mode: do not leave it on.

## Keeping your number alive

AuthWapp automates a normal WhatsApp account. WhatsApp does not allow that, and it limits
accounts that message many people who never wrote to them first, which is exactly what sending
codes looks like. Nobody outside WhatsApp knows the exact thresholds. What helps:

- **Use a dedicated number**, not your personal one, and not a number your business cannot
  afford to lose.
- **Prefer an account with some history** over a SIM activated the same day.
- **Stay low-volume and predictable.** The defaults (20 per minute, 500 per day, one message
  per second at most) are ceilings, not targets. A new number should start far below them.
- **Only message people who just asked for a code.** Never reuse the number for marketing.
- **Keep the phone connected**, and open WhatsApp on it regularly.
- **Watch `restriction` and `new_chat_quota`** in `GET /api/v1/session`, and the
  `account_restricted` error.
- **Have a fallback** (email, SMS) for the day the number is restricted. For anything critical,
  the official WhatsApp Business Platform is the supported route.

## Official mode (WhatsApp Business Platform)

The linked-device mode is free but unofficial. AuthWapp has a second mode that runs on Meta's
official [WhatsApp Business Platform](https://developers.facebook.com/docs/whatsapp/cloud-api)
and stays free for you, because it reverses the direction of the message: the visitor sends the
code to you.

1. Your site calls `POST /api/v1/inbound/start` and shows the code it returns, with a button
   to `whatsapp_url`.
2. The visitor taps it: WhatsApp opens on a ready-made message containing the code, and they
   press send.
3. Meta forwards the message to the gateway's webhook. WhatsApp itself vouches for the sender's
   number, so that number is verified. If you set it up, the gateway answers "your number is
   verified" in the chat.
4. Your site polls `POST /api/v1/inbound/status` until it says `verified`, with the number.

Your business never starts a conversation, so it sends no paid template message. Receiving
messages is free, and so is a reply within 24 hours of the visitor's message under Meta's
pricing at the time of writing: check the [current pricing](https://developers.facebook.com/docs/whatsapp/pricing)
for your countries before relying on it.

Both modes can run side by side. `LINKED_DEVICE=false` runs the official mode alone: nothing
is linked, and the unofficial library is never used.

### Setting it up

1. On [developers.facebook.com](https://developers.facebook.com), create an app of type
   Business and add the WhatsApp product. Add a phone number that is **not** used in the
   WhatsApp app (a number cannot be in both).
2. Fill in `.env`:
   ```env
   WHATSAPP_BUSINESS_NUMBER=+15551234567   # the number visitors will write to
   META_VERIFY_TOKEN=                      # a random string of your choice, 16+ characters
   META_APP_SECRET=                        # App settings > Basic > App secret
   # Optional, for the "your number is verified" answer:
   META_PHONE_NUMBER_ID=                   # WhatsApp > API Setup
   META_ACCESS_TOKEN=                      # a permanent token of a system user
   ```
3. Make `https://your-domain/webhooks/whatsapp` reach the gateway. Forward **this path only**
   from the internet; `/api/` stays reachable from your application alone.
4. In the Meta app, under WhatsApp > Configuration, set that URL as the callback URL, the
   value of `META_VERIFY_TOKEN` as the verify token, and subscribe to the `messages` field.

### API

`POST /api/v1/inbound/start` with `{ "purpose": "signup", "phone": "+33612345678", "locale": "fr" }`
(all optional) answers:

```json
{
  "ok": true,
  "id": "4f1c0b7e9a2d4c6f8e1a3b5c7d9e0f12",
  "code": "AW-7K3F9Q",
  "text": "Hello Acme, here is my verification code: AW-7K3F9Q",
  "whatsapp_url": "https://wa.me/15551234567?text=Hello%20Acme%2C%20here%20is%20my%20verification%20code%3A%20AW-7K3F9Q",
  "business_number": "+15551234567",
  "purpose": "signup",
  "expires_in": 600
}
```

Keep `id` on your server (in the session); show `code` and a link to `whatsapp_url`.
`POST /api/v1/inbound/status` with `{ "id": "..." }` then answers `{ "status": "pending" }`
until the message arrives, `{ "status": "verified", "verified": true, "phone": "+33612345678",
"purpose": "signup" }` once, then HTTP 422 `code_expired`.

### Good to know

- **Pass `phone` when you already know the number** (sign-in, changing a number). Otherwise
  someone could start a verification, show the code to another person and get them to send
  it: the first one's session would then hold the second one's number. With `phone`, only a
  message from that number counts. Codes expire after `INBOUND_TTL_SECONDS` (10 minutes).
- In a few countries (Brazil, Mexico, Argentina) WhatsApp writes a number differently from
  the way people type it. The number returned is WhatsApp's.
- A number that sends 10 codes matching nothing within an hour is ignored for the rest of
  that hour, so codes cannot be guessed by trying them one after another.
- Pending verifications live in memory: a restart drops them.
- Meta's terms and the WhatsApp Business policy apply to your business account.

## Docker

```bash
cp .env.example .env        # then set AUTHWAPP_API_KEY, for instance with: openssl rand -hex 32
docker compose up -d --build
docker compose logs -f authwapp   # scan the QR code printed here
```

The session lives in the `authwapp-data` volume, and the API is published on
`127.0.0.1:3000` only. If the QR code does not render in your log viewer, set `PAIRING_PHONE`
in `.env`, or copy the image out of the project folder:
`docker compose cp authwapp:/app/data/qr.png /tmp/qr.png`

If your application runs in Docker too, put both on the same Compose network, call
`http://authwapp:3000` and remove the `ports:` entry. Never publish the port on every
interface: ports published by Docker are not filtered by `ufw` or `firewalld`.

The command-line tools work inside the container:

```bash
docker compose exec authwapp node scripts/cli.js status
```

## Running it in production

The gateway is a long-running process: it needs a machine that stays on (a VPS is enough).
It does not run on shared PHP hosting. It can sit on a different server than your application,
as long as the link between them is private or goes through HTTPS.

Use a process manager so it restarts after a crash or a reboot. With systemd:

```ini
# /etc/systemd/system/authwapp.service
[Unit]
Description=AuthWapp gateway
After=network-online.target
Wants=network-online.target

[Service]
User=authwapp
WorkingDirectory=/opt/authwapp
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
```

Create the `authwapp` user for this service alone. Let it read the installation but write only
to its data folder, so that a bug cannot rewrite the code:

```bash
chown -R root:authwapp /opt/authwapp && chmod -R g-w,o-rwx /opt/authwapp
chown -R authwapp: /opt/authwapp/data && chmod 700 /opt/authwapp/data
```

Run **one** instance per WhatsApp number. Two processes on the same `data/` folder kick each
other out (`replaced`). Codes and counters live in memory, so a restart invalidates pending
codes: users simply ask for a new one.

**Updating.** WhatsApp changes its protocol from time to time, and an outdated library stops
connecting (`error` state). Baileys is pinned to an exact version on purpose; to update it,
check the [release notes](https://github.com/WhiskeySockets/Baileys/releases), then
`npm install baileys@<version> --save-exact` and run `npm test`. Install it from the `baileys`
package only: look-alike packages on npm have shipped malware.

## Troubleshooting

| Symptom | What to do |
|---------|------------|
| `Invalid configuration` at start | The message lists every problem. Usually a missing `.env`: run `npm run setup`. |
| `Port 3000 is already in use` | Another gateway (or program) is running. Change `PORT` or stop it. |
| The QR code is unreadable in the terminal | Open `data/qr.png`, or use `PAIRING_PHONE`. |
| `link_expired` | Nobody linked in time: `npm run session:restart`. |
| `[baileys] stream errored out` or `app-state sync key is missing` right after linking | Nothing to do. WhatsApp restarts the connection once when a device is linked, and the phone hands over some keys a moment later. |
| `401 unauthorized` from your app | The key your app sends is not the gateway's `AUTHWAPP_API_KEY`. |
| `not_connected` | `npm run status` and read `hint`. |
| Stuck in `reconnecting` | Check the server's network. If `last_error` keeps repeating, `npm run session:logout` and link again. |
| `not_on_whatsapp` for a number that has WhatsApp | Check the country code. The gateway accepts international numbers only. |
| `account_restricted`, or state `banned` | WhatsApp is limiting the account. See [Keeping your number alive](#keeping-your-number-alive). |

`LOG_LEVEL=debug` also prints what the WhatsApp library reports, recipients' identifiers included:
use it to diagnose a problem, not as a permanent setting.

## Development

```bash
npm test      # unit tests and API tests (no WhatsApp connection needed)
npm run dev   # restarts on file changes
```

```
src/
  index.js               entry point: configuration, start-up, shutdown
  app.js                 wires the pieces together
  server.js              HTTP API
  config.js              environment variables
  auth.js                API key check
  otp-store.js           pending codes: expiry, attempts, single use
  limiter.js             sending limits
  templates.js           message texts (en, fr)
  phone.js               phone number normalisation and masking
  errors.js, logger.js   error type and log output
  whatsapp/client.js     WhatsApp session: linking, reconnection, sending
  whatsapp/key-store.js  keeps the library's per-message records off the disk
  whatsapp/retention.js  deletes stale per-recipient records
  whatsapp/dry-run.js    stand-in used by DRY_RUN
scripts/                 setup and command-line client
integrations/laravel/    drop-in Laravel integration
docs/                    website: landing page and documentation
test/                    unit and API tests
```

Adding a language is one entry in [`src/templates.js`](src/templates.js). Issues and pull
requests are welcome.

## License

[MIT](LICENSE). Provided as is, without warranty: you are responsible for how you use it and
for complying with WhatsApp's terms and with the law that applies to you.

WhatsApp is a trademark of WhatsApp LLC. This project is independent and is not affiliated
with, endorsed by or connected to WhatsApp or Meta.
