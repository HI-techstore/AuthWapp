import { EventEmitter } from 'node:events'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import makeWASocket, {
  DisconnectReason,
  generateMessageIDV2,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from 'baileys'
import QRCode from 'qrcode'
import { GatewayError } from '../errors.js'
import { baileysLogger } from '../logger.js'
import { maskPhone } from '../phone.js'
import { withoutMessageRecords } from './key-store.js'
import { pruneRecipientData } from './retention.js'

/** How many batches of QR codes are shown before linking is abandoned (almost 3 minutes each). */
const MAX_LINK_ROUNDS = 3
/** How many times in a row a session may be wiped automatically before giving up. */
const MAX_AUTO_RESETS = 3
const ACCOUNT_INFO_TTL_MS = 15 * 60_000
const JID_CACHE_TTL_MS = 6 * 60 * 60_000
const JID_NEGATIVE_TTL_MS = 60_000
const JID_CACHE_MAX = 5000
/** Sent by WhatsApp when the account is no longer allowed to start new chats. */
const ACK_ERROR_RESTRICTED = '463'
/** WhatsApp rejects the client version: the library has to be updated. */
const STATUS_CLIENT_OUTDATED = 405
/** Old per-recipient records are looked for shortly after start-up, then every hour. */
const RETENTION_FIRST_PASS_MS = 5 * 60_000
const RETENTION_INTERVAL_MS = 60 * 60_000

const HINTS = {
  linking: 'Waiting to be linked: scan the QR code shown in the gateway terminal (or the data/qr.png file).',
  link_expired: 'Nobody linked the number in time. Start linking again with "npm run session:restart".',
  connecting: 'Connecting to WhatsApp.',
  reconnecting: 'WhatsApp connection lost, reconnecting automatically.',
  banned: 'WhatsApp refuses this account (403): the number is probably banned. Check the WhatsApp app on the phone.',
  replaced: 'Another instance is using the same session. Stop it, then run "npm run session:restart".',
  error: 'Blocking error on the WhatsApp side: see the gateway logs.',
  stopped: 'The gateway is stopped.',
}
const HINT_PAIRING_CODE = 'Waiting to be linked: type the pairing code shown in the gateway terminal into WhatsApp on the phone.'

const backoffDelay = attempt =>
  Math.min(30_000, 1000 * 2 ** Math.min(Math.max(attempt - 1, 0), 5)) + Math.floor(Math.random() * 250)

/**
 * The gateway's WhatsApp session (a linked device, like WhatsApp Web).
 *
 * Deliberately minimal:
 *   - registers NO handler for incoming messages or chat history: nothing received is read, logged or stored;
 *   - keeps only the session files on disk (data/auth), without the library's per-message records,
 *     and deletes what it holds about a recipient once it has been unused for a while;
 *   - sends plain text, to one number at a time.
 */
export class WhatsAppClient {
  #sock = null
  #generation = 0 // bumped for every new socket: events from an older socket are ignored
  #state = 'stopped'
  #stateSince = Date.now()
  #running = false
  #lifecycle = Promise.resolve() // start, stop, restart and resets run strictly one after the other
  #lastError = null
  #link = null // the connection currently waiting to be linked: { qr, pairingRequested, pairingShown }
  #linkRounds = 0
  #pairingFailed = false
  #autoResets = 0
  #ackWaiters = new Map() // message id -> { resolve, reject }
  #sendQueue = Promise.resolve()
  #lastSendAt = 0
  #jidCache = new Map() // number -> { jid | null, expiresAt }
  #account = { restriction: null, newChatQuota: null, fetchedAt: 0, refreshing: false }
  #retentionTimer = null
  #events = new EventEmitter().setMaxListeners(0) // one listener per request waiting for a reconnection

  /**
   * @param {object} options
   * @param {string} options.authDir folder holding the session files
   * @param {string} options.qrFile where the QR code image is written while linking
   * @param {{ debug: Function, info: Function, warn: Function, error: Function }} options.log
   * @param {string} [options.pairingPhone] digits only; link with a pairing code instead of a QR code
   * @param {number} [options.recipientRetentionMs] encryption records of a recipient are deleted once
   *   unused for this long; 0 keeps them forever
   * @param {number} [options.qrTimeoutMs] lifetime of each QR code; leave unset for WhatsApp's own timing
   *   (60 s for the first one, then 20 s). Only useful to speed up tests of the linking flow.
   */
  constructor({
    authDir,
    qrFile,
    log,
    baileysLogLevel = 'warn',
    pairingPhone = '',
    sendTimeoutMs = 15_000,
    minSendGapMs = 1000,
    recipientRetentionMs = 0,
    qrTimeoutMs,
  }) {
    this.authDir = authDir
    this.qrFile = qrFile
    this.log = log
    this.baileysLogLevel = baileysLogLevel
    this.pairingPhone = pairingPhone
    this.sendTimeoutMs = sendTimeoutMs
    this.minSendGapMs = minSendGapMs
    this.recipientRetentionMs = recipientRetentionMs
    this.qrTimeoutMs = qrTimeoutMs
  }

  get state() {
    return this.#state
  }

  isReady() {
    return this.#state === 'connected'
  }

  start() {
    return this.#exclusive(async () => {
      this.#running = true
      this.#linkRounds = 0
      this.#autoResets = 0
      await this.#closeSocket(notConnected('The WhatsApp session is restarting.'))
      try {
        await this.#openSocket()
      } catch (err) {
        this.#setState('stopped')
        throw err
      }
      this.#scheduleRetention(RETENTION_FIRST_PASS_MS)
    })
  }

  stop() {
    this.#running = false // seen at once by whatever is in progress
    return this.#exclusive(async () => {
      this.#running = false
      clearTimeout(this.#retentionTimer)
      this.#retentionTimer = null
      await this.#closeSocket(notConnected('The gateway is shutting down.'))
      this.#setState('stopped')
    })
  }

  /** Closes the connection and opens it again (the saved session is kept). */
  restart() {
    return this.start()
  }

  /** Unlinks the device and wipes the local session: a new link (QR or pairing code) is offered afterwards. */
  async logout() {
    const sock = this.#sock
    this.log.info('Unlinking this device and wiping the local WhatsApp session.')
    if (sock && this.isReady()) {
      try {
        await sock.logout() // asks WhatsApp to remove this linked device
      } catch (err) {
        this.log.warn(
          `Could not tell WhatsApp about the unlink (${errorText(err)}). ` +
            'Remove the device by hand on the phone: WhatsApp > Linked devices.',
        )
      }
    }
    await this.#resetSession(sock)
  }

  /** Briefly waits for a reconnection in progress, so a short network blip does not fail a request. */
  async waitUntilReady(timeoutMs = 4000) {
    if (this.isReady()) return true
    if (this.#state !== 'connecting' && this.#state !== 'reconnecting') return false
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer)
        this.#events.off('state', onState)
        resolve(this.isReady())
      }
      const onState = state => {
        if (state !== 'connecting' && state !== 'reconnecting') finish()
      }
      const timer = setTimeout(finish, timeoutMs)
      this.#events.on('state', onState)
    })
  }

  getStatus() {
    const sock = this.#sock
    if (sock && this.isReady() && Date.now() - this.#account.fetchedAt > ACCOUNT_INFO_TTL_MS) {
      void this.#refreshAccountInfo(sock)
    }
    return {
      state: this.#state,
      connected: this.isReady(),
      since: new Date(this.#stateSince).toISOString(),
      number: isPaired(sock) ? ownNumber(sock) : null,
      last_error: this.#lastError,
      restriction: this.#account.restriction,
      new_chat_quota: this.#account.newChatQuota,
      hint: this.#hint(),
    }
  }

  /**
   * Sends a text to a number (digits only, international format).
   * Resolves only once the WhatsApp server has ACCEPTED the message.
   *
   * @returns {Promise<{ id: string }>}
   * @throws {GatewayError} not_connected, not_on_whatsapp, account_restricted, rejected, lookup_failed, send_failed, send_timeout, connection_lost
   */
  async sendText(digits, text) {
    const sock = this.#sock
    if (!sock || !this.isReady()) throw notConnected(this.#hint())

    const job = { cancelled: false, messageId: null }
    const work = this.#deliver(sock, digits, text, job)
    work.catch(() => {}) // if the timeout wins, the late failure must not go unhandled

    let timer
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        job.cancelled = true
        reject(new GatewayError('send_timeout', 'WhatsApp did not confirm the message in time.', { status: 504 }))
      }, this.sendTimeoutMs)
    })

    try {
      return await Promise.race([work, timeout])
    } finally {
      clearTimeout(timer)
      if (job.messageId) this.#ackWaiters.delete(job.messageId)
    }
  }

  async #deliver(sock, digits, text, job) {
    const jid = await this.#resolveJid(sock, digits)

    const messageId = generateMessageIDV2(sock.user?.id)
    job.messageId = messageId
    // The server ack can arrive before sendMessage() returns, so subscribe first.
    const acked = new Promise((resolve, reject) => this.#ackWaiters.set(messageId, { resolve, reject }))
    acked.catch(() => {})

    try {
      await this.#enqueueSend(job, () => {
        if (sock !== this.#sock || !this.isReady()) throw notConnected(this.#hint())
        return sock.sendMessage(jid, { text }, { messageId })
      })
    } catch (err) {
      this.#ackWaiters.delete(messageId)
      if (err instanceof GatewayError) throw err
      this.log.warn(`WhatsApp send failed: ${errorText(err)}`)
      throw new GatewayError('send_failed', 'WhatsApp could not send the message.', { status: 502 })
    }

    await acked
    return { id: messageId }
  }

  /** One send at a time, spaced by MIN_SEND_GAP_MS (plus jitter): no bursts from the number. */
  #enqueueSend(job, task) {
    // A send that timed out while waiting is dropped without taking its turn: it was already reported
    // as failed, and a backlog of dead requests must not delay the live ones behind it.
    const dropIfCancelled = () => {
      if (job.cancelled) throw new GatewayError('send_timeout', 'Send cancelled: timed out.', { status: 504 })
    }
    const run = this.#sendQueue.then(async () => {
      dropIfCancelled()
      const gap = this.minSendGapMs + Math.floor(Math.random() * this.minSendGapMs * 0.5)
      const wait = this.#lastSendAt + gap - Date.now()
      if (wait > 0) await sleep(wait)
      dropIfCancelled()
      this.#lastSendAt = Date.now()
      // The queue moves on after the send timeout even if the library is still waiting on WhatsApp.
      let timer
      const overdue = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new GatewayError('send_timeout', 'WhatsApp did not take the message in time.', { status: 504 })), this.sendTimeoutMs)
      })
      const sending = Promise.resolve().then(task)
      sending.catch(() => {})
      return Promise.race([sending, overdue]).finally(() => clearTimeout(timer))
    })
    this.#sendQueue = run.catch(() => {})
    return run
  }

  /** Checks the number is on WhatsApp and gets its exact id (some countries use a special format). */
  async #resolveJid(sock, digits) {
    const cached = this.#jidCache.get(digits)
    if (cached && cached.expiresAt > Date.now()) {
      if (cached.jid) return cached.jid
      throw notOnWhatsApp()
    }

    let results
    try {
      results = await sock.onWhatsApp(digits)
    } catch (err) {
      this.log.warn(`WhatsApp number lookup failed: ${errorText(err)}`)
      throw new GatewayError('lookup_failed', 'Could not check the number with WhatsApp.', { status: 502 })
    }
    const match = results?.find(entry => entry.exists && entry.jid)

    if (this.#jidCache.size >= JID_CACHE_MAX) {
      this.#jidCache.delete(this.#jidCache.keys().next().value)
    }
    if (!match) {
      this.#jidCache.set(digits, { jid: null, expiresAt: Date.now() + JID_NEGATIVE_TTL_MS })
      throw notOnWhatsApp()
    }
    this.#jidCache.set(digits, { jid: match.jid, expiresAt: Date.now() + JID_CACHE_TTL_MS })
    return match.jid
  }

  /** Runs lifecycle operations (start, stop, restart, reset) strictly one after the other. */
  #exclusive(task) {
    const run = this.#lifecycle.then(task)
    this.#lifecycle = run.catch(() => {})
    return run
  }

  /** Opens a new socket. Only called from inside #exclusive, once the previous socket is closed. */
  async #openSocket() {
    const generation = ++this.#generation
    await mkdir(this.authDir, { recursive: true, mode: 0o700 })
    await chmod(this.authDir, 0o700).catch(() => {}) // no effect on Windows
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir)
    if (!this.#running) return // stop() was called meanwhile

    const waLog = baileysLogger(this.log, this.baileysLogLevel)
    const current = () => generation === this.#generation
    const sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(withoutMessageRecords(state.keys), waLog) },
      logger: waLog,
      // The socket reconnects by itself, following the policy below.
      autoConnect: false,
      reconnect: context => this.#reconnectPolicy(generation, sock, context),
      // The phone keeps receiving its notifications as usual.
      markOnlineOnConnect: false,
      // Do not ask the phone for the full chat history. The short initial sync WhatsApp pushes to every
      // linked device is left to the library: it needs it to learn contact identifiers (LID <-> number),
      // and turning it off makes sessions unstable. The gateway itself never reads or stores it.
      syncFullHistory: false,
      // Groups, statuses and channels are none of its business.
      shouldIgnoreJid: jid => Boolean(isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)),
      generateHighQualityLinkPreview: false,
      // The library keeps recent messages in memory to answer a recipient's retry request.
      // A few minutes is enough for that, and a code should not outlive its use.
      recentMessageCache: { ttlMs: 5 * 60_000 },
      ...(this.qrTimeoutMs ? { qrTimeout: this.qrTimeoutMs } : {}),
    })

    this.#sock = sock
    this.#link = null
    this.#pairingFailed = false

    sock.ev.on('creds.update', () => {
      if (!current()) return
      saveCreds().catch(err => this.log.error(`Could not save the WhatsApp session to disk: ${errorText(err)}`))
    })
    sock.ev.on('connection.update', update => {
      if (current()) this.#onConnectionUpdate(sock, update)
    })
    // Server acknowledgement of every message we send (accepted or rejected).
    sock.ws.on('CB:ack,class:message', node => {
      if (current()) this.#onMessageAck(node)
    })

    this.#setState(isPaired(sock) ? 'connecting' : 'linking')
    // The outcome is reported through "connection.update" and the reconnect policy.
    sock.connect().catch(() => {})
  }

  /** Detaches and destroys the current socket, if any. Its events are ignored from now on. */
  async #closeSocket(pendingSendError) {
    const sock = this.#sock
    this.#sock = null
    this.#link = null
    this.#generation += 1
    this.#failPendingAcks(pendingSendError)
    if (sock) await sock.destroy().catch(() => {})
    await this.#removeQrFile()
  }

  #onConnectionUpdate(sock, update) {
    if (update.reachoutTimeLock) this.#noteRestriction(update.reachoutTimeLock)
    if (update.isNewLogin) this.log.info('Linked successfully, opening the session…')

    if (update.qr) {
      // WhatsApp is offering to link: the session it was given is acceptable.
      this.#autoResets = 0
      // One "link" per connection; WhatsApp renews the QR code several times inside it.
      this.#link ??= { qr: null, pairingRequested: false, pairingShown: false }
      this.#link.qr = update.qr
      void this.#promptLink(sock, this.#link)
    }

    if (update.connection === 'open') {
      this.#link = null
      this.#linkRounds = 0
      this.#autoResets = 0
      this.#lastError = null
      void this.#removeQrFile()
      this.#setState('connected')
      const number = ownNumber(sock)
      this.log.info(`Connected to WhatsApp (${number ? maskPhone(number) : 'unknown number'}). Ready to send codes.`)
      void this.#refreshAccountInfo(sock)
    } else if (update.connection === 'close') {
      // Whatever was offered to link on this connection is dead now.
      this.#link = null
      void this.#removeQrFile()
      // Sends still waiting for their ack will never know whether they went out.
      this.#failPendingAcks(new GatewayError('connection_lost', 'WhatsApp connection lost while sending.', { status: 502 }))
    }
  }

  /** Tells the operator how to link the number: a pairing code when PAIRING_PHONE is set, a QR code otherwise. */
  async #promptLink(sock, link) {
    // False once this connection has closed or the socket was replaced: what we were about to show is dead.
    const live = () => sock === this.#sock && link === this.#link

    if (this.pairingPhone && !this.#pairingFailed) {
      if (link.pairingRequested) return // one pairing code per connection; it stays valid while QR codes rotate
      link.pairingRequested = true
      this.log.info(`Asking WhatsApp for a pairing code for ${maskPhone(this.pairingPhone)}…`)
      try {
        const code = await sock.requestPairingCode(this.pairingPhone)
        if (!live()) return
        link.pairingShown = true
        this.log.info(
          `WhatsApp pairing code: ${code.slice(0, 4)}-${code.slice(4)}\n` +
            '  On the phone: WhatsApp > Linked devices > Link a device >\n' +
            '  "Link with phone number instead", then type this code.',
        )
        return
      } catch (err) {
        // The connection dropped while waiting for the answer: the next connection asks again.
        if (!live() || sock.status !== 'connecting') return
        this.#pairingFailed = true
        this.log.warn(
          `WhatsApp did not accept the pairing-code request (${errorText(err)}). ` +
            'Check PAIRING_PHONE (the number of the WhatsApp account, with its country code). Falling back to the QR code.',
        )
      }
    }

    const qr = link.qr
    try {
      const terminal = await QRCode.toString(qr, { type: 'terminal', small: true })
      if (!live() || link.qr !== qr) return
      await mkdir(path.dirname(this.qrFile), { recursive: true })
      await writeFile(this.qrFile, await QRCode.toBuffer(qr, { width: 420, margin: 2 }), { mode: 0o600 })
      await chmod(this.qrFile, 0o600).catch(() => {}) // an image left by an earlier run keeps its old mode otherwise
      if (!live()) {
        if (!this.#link) await this.#removeQrFile()
        return
      }
      this.log.info(
        'Link the WhatsApp number. On the phone: WhatsApp > Linked devices > Link a device,\n' +
          `then scan this QR code (it is renewed every 20 to 60 seconds):\n\n${terminal}\n` +
          `  QR code unreadable in this terminal? Open the image: ${this.qrFile}`,
      )
    } catch (err) {
      this.log.error(`Could not render the QR code: ${errorText(err)}`)
    }
  }

  /**
   * Called by Baileys every time the connection closes without us asking.
   * Returns the delay (ms) before the next attempt, or false to stay disconnected.
   */
  #reconnectPolicy(generation, sock, { statusCode, initiatedBy, attempt, error }) {
    if (generation !== this.#generation || !this.#running) return false

    this.#lastError = {
      code: statusCode ?? null,
      message: errorText(error, 'connection closed'),
      at: new Date().toISOString(),
    }

    // 515: the normal restart WhatsApp asks for right after linking.
    if (statusCode === DisconnectReason.restartRequired) {
      this.#lastError = null
      this.#setState('connecting')
      // The library reports it as "stream errored out": say that nothing is wrong.
      this.log.info('WhatsApp asked for a reconnection, as it does right after linking. Reconnecting…')
      return 0
    }

    if (statusCode === DisconnectReason.loggedOut) {
      this.#autoResets += 1
      if (this.#autoResets > MAX_AUTO_RESETS) {
        this.#setState('error')
        this.log.error('WhatsApp keeps refusing a brand-new session (401). Giving up: update the library, then run "npm run session:restart".')
        return false
      }
      this.log.warn('WhatsApp session closed (device removed from the phone, or unlink requested). It has to be linked again.')
      this.#setState('linking')
      setImmediate(() => void this.#resetSession(sock))
      return false
    }
    if (statusCode === DisconnectReason.forbidden) {
      this.#setState('banned')
      this.log.error(HINTS.banned)
      return false
    }
    if (statusCode === DisconnectReason.connectionReplaced) {
      this.#setState('replaced')
      this.log.error(HINTS.replaced)
      return false
    }
    if (statusCode === STATUS_CLIENT_OUTDATED || statusCode === DisconnectReason.multideviceMismatch) {
      this.#setState('error')
      this.log.error(`WhatsApp refuses the connection (code ${statusCode}). The Baileys library is probably outdated: update it (see README).`)
      return false
    }

    if (!isPaired(sock)) {
      // Not linked yet: either the QR codes ran out, or the network dropped while waiting.
      const qrExpired = initiatedBy === 'local' && statusCode === DisconnectReason.timedOut
      if (qrExpired) this.#linkRounds += 1
      const giveUp = this.#linkRounds >= MAX_LINK_ROUNDS
      // A pairing code that was requested but never confirmed leaves unusable credentials behind: start clean.
      const staleCreds = Boolean(sock.authState.creds.me)

      if (giveUp) {
        this.#setState('link_expired')
        this.log.warn(HINTS.link_expired)
        if (staleCreds) setImmediate(() => void this.#resetSession(sock, { reopen: false }))
        return false
      }
      this.#setState('linking')
      if (staleCreds) {
        setImmediate(() => void this.#resetSession(sock, { keepLinkRounds: true }))
        return false
      }
      return qrExpired ? 500 : backoffDelay(attempt)
    }

    const delay = backoffDelay(attempt)
    this.#setState('reconnecting')
    this.log.warn(`WhatsApp connection lost (${this.#lastError.message}). Retrying in ${Math.max(1, Math.round(delay / 1000))} s.`)
    return delay
  }

  /**
   * Wipes the local session and, unless told otherwise, starts linking again.
   * `expected` is the socket the caller was looking at: if a restart or a stop replaced it meanwhile, nothing is done.
   */
  #resetSession(expected, { reopen = true, keepLinkRounds = false } = {}) {
    return this.#exclusive(async () => {
      if (expected !== this.#sock) return
      try {
        await this.#closeSocket(notConnected('The WhatsApp session was reset.'))
        await sleep(200) // lets the last writes of the old session finish
        await rm(this.authDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        this.#jidCache.clear()
        this.#account = { restriction: null, newChatQuota: null, fetchedAt: 0, refreshing: false }
        if (!keepLinkRounds) this.#linkRounds = 0
        if (reopen && this.#running) await this.#openSocket()
      } catch (err) {
        this.#setState('error')
        this.log.error(`Could not reset the session: ${errorText(err)}`)
      }
    })
  }

  #onMessageAck(node) {
    const id = node?.attrs?.id
    const waiter = id ? this.#ackWaiters.get(id) : undefined
    if (!waiter) return
    this.#ackWaiters.delete(id)

    const error = node.attrs.error
    if (!error) {
      waiter.resolve()
      return
    }
    if (error === ACK_ERROR_RESTRICTED) {
      this.#account.restriction = { active: true, type: 'NEW_CHATS_BLOCKED', ends_at: null, detected_at: new Date().toISOString() }
      this.log.error('WhatsApp rejected the message (463): this account cannot message new contacts for now.')
      waiter.reject(new GatewayError('account_restricted', 'WhatsApp is restricting this account: it cannot message new contacts for now.', { status: 503 }))
      return
    }
    waiter.reject(new GatewayError('rejected', `WhatsApp rejected the message (code ${error}).`, { status: 502 }))
  }

  #failPendingAcks(error) {
    for (const waiter of this.#ackWaiters.values()) waiter.reject(error)
    this.#ackWaiters.clear()
  }

  #noteRestriction(lock) {
    this.#account.restriction = lock?.isActive
      ? {
          active: true,
          type: lock.enforcementType ?? 'DEFAULT',
          ends_at: lock.timeEnforcementEnds instanceof Date ? lock.timeEnforcementEnds.toISOString() : null,
          detected_at: new Date().toISOString(),
        }
      : null
  }

  /** Account restrictions and new-chat quota (informational, exposed by the session endpoint). */
  async #refreshAccountInfo(sock) {
    if (this.#account.refreshing) return
    this.#account.refreshing = true
    try {
      const [lock, quota] = await Promise.allSettled([sock.fetchAccountReachoutTimelock(), sock.fetchNewChatMessageCap()])
      if (sock !== this.#sock) return
      if (lock.status === 'fulfilled') this.#noteRestriction(lock.value)
      if (quota.status === 'fulfilled') this.#account.newChatQuota = describeNewChatQuota(quota.value)
      this.#account.fetchedAt = Date.now()
    } finally {
      this.#account.refreshing = false
    }
  }

  #scheduleRetention(delayMs) {
    clearTimeout(this.#retentionTimer)
    this.#retentionTimer = null
    if (!this.#running || !(this.recipientRetentionMs > 0)) return
    this.#retentionTimer = setTimeout(() => {
      void this.#applyRetention().finally(() => this.#scheduleRetention(RETENTION_INTERVAL_MS))
    }, delayMs)
    this.#retentionTimer.unref() // never keeps the process alive on its own
  }

  /** Deletes the encryption records of recipients that have not been messaged for a while. */
  async #applyRetention() {
    const sock = this.#sock
    // Only while linked and connected: that is when the account's own identifiers are known for sure.
    if (!sock || !this.isReady()) return
    const { id, lid } = sock.authState.creds.me ?? {}
    const keep = [id, lid].filter(value => typeof value === 'string').map(value => value.split('@')[0].split(':')[0])
    try {
      const { removed, failed } = await pruneRecipientData(this.authDir, { maxAgeMs: this.recipientRetentionMs, keep })
      if (removed > 0 || failed > 0) {
        this.log.info(`Retention: deleted ${removed} stale record(s) from the session folder${failed > 0 ? `, ${failed} could not be deleted yet` : ''}.`)
      }
    } catch (err) {
      this.log.warn(`Retention: could not clean the session folder (${errorText(err)}).`)
    }
  }

  #removeQrFile() {
    return rm(this.qrFile, { force: true }).catch(() => {})
  }

  #hint() {
    if (this.#state === 'linking' && this.#link?.pairingShown) return HINT_PAIRING_CODE
    return HINTS[this.#state] ?? null
  }

  #setState(state) {
    if (state === this.#state) return
    this.#state = state
    this.#stateSince = Date.now()
    this.#events.emit('state', state)
  }
}

/** Linked = WhatsApp has signed this device's identity (a pairing code merely requested is not enough). */
function isPaired(sock) {
  const creds = sock?.authState?.creds
  return Boolean(creds?.account && creds?.me?.id)
}

function ownNumber(sock) {
  const id = sock?.user?.id
  if (typeof id !== 'string') return null
  const digits = id.split('@')[0].split(':')[0]
  return /^\d+$/.test(digits) ? `+${digits}` : null
}

/** Baileys sometimes rejects with something that is not an Error (a close code, nothing at all). */
function errorText(err, fallback = 'no details given') {
  if (err instanceof Error && err.message) return err.message
  return typeof err === 'string' && err ? err : fallback
}

/**
 * What WhatsApp says about the number of new chats the account may still start, or null
 * when it applies no cap (the usual answer: status "NONE", no quota, placeholder dates).
 */
export function describeNewChatQuota(info) {
  if (!info || typeof info !== 'object') return null
  const total = toNumber(info.total_quota)
  const status = typeof info.capping_status === 'string' ? info.capping_status : 'NONE'
  if (status === 'NONE' && !(total > 0)) return null
  return { total, used: toNumber(info.used_quota), status, cycle_ends_at: toIsoDate(info.cycle_end_timestamp) }
}

function toNumber(value) {
  const number = Number(value)
  return value !== undefined && value !== null && Number.isFinite(number) ? number : null
}

/** WhatsApp sends timestamps in seconds, sometimes in milliseconds; 0 or 1 stands for "none". */
function toIsoDate(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 1e9) return null
  const date = new Date(number > 1e11 ? number : number * 1000)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function notConnected(hint) {
  return new GatewayError('not_connected', hint ?? 'The gateway is not connected to WhatsApp.', { status: 503 })
}

function notOnWhatsApp() {
  return new GatewayError('not_on_whatsapp', 'This number does not have a WhatsApp account.', { status: 422 })
}
