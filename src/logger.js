const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z')

/** Minimal levelled logger, no dependency. */
export function createLogger(level = 'info', sink = console) {
  const threshold = LEVELS[level] ?? LEVELS.info
  const write = (name, message) => {
    if (LEVELS[name] < threshold) return
    const line = `${stamp()} ${name.toUpperCase().padEnd(5)} ${message}`
    if (name === 'error' || name === 'warn') sink.error(line)
    else sink.log(line)
  }
  return {
    level,
    debug: message => write('debug', message),
    info: message => write('info', message),
    warn: message => write('warn', message),
    error: message => write('error', message),
  }
}

function safeStringify(value) {
  try {
    const text = JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return item.toString()
      if (item instanceof Uint8Array) return `<${item.length} bytes>`
      if (item && item.type === 'Buffer' && Array.isArray(item.data)) return `<${item.data.length} bytes>`
      if (item instanceof Error) return { message: item.message }
      return item
    })
    return text.length > 600 ? `${text.slice(0, 600)}…` : text
  } catch {
    return '[unserializable]'
  }
}

/**
 * Adapts our logger to the pino-style interface Baileys expects.
 *
 * The objects Baileys attaches to its log lines can carry recipient
 * identifiers, so they are NOT copied to the output unless LOG_LEVEL=debug.
 */
export function baileysLogger(logger, level = 'warn') {
  const threshold = LEVELS[level] ?? LEVELS.warn
  const verbose = threshold <= LEVELS.debug

  const emit = (name, first, second) => {
    if (LEVELS[name] < threshold) return
    const text = typeof first === 'string' ? first : (second ?? '')
    let detail = ''
    if (first && typeof first === 'object') {
      if (verbose) {
        detail = safeStringify(first)
      } else {
        const error = first.err ?? first.error
        if (error && typeof error.message === 'string') detail = error.message
      }
    }
    const line = `[baileys] ${text}${detail ? ` (${detail})` : ''}`
    logger[name](level === 'debug' ? line : line.replace(/d{7,}/g, digits => `${digits.slice(0, 3)}***`))
  }

  const adapter = {
    level,
    child: () => adapter,
    trace: () => {},
    debug: (first, second) => emit('debug', first, second),
    info: (first, second) => emit('info', first, second),
    warn: (first, second) => emit('warn', first, second),
    error: (first, second) => emit('error', first, second),
  }
  return adapter
}
