export class PhoneError extends Error {}

/**
 * Normalizes a phone number to international format.
 *
 * Accepts "+1 555 123 4567", "0015551234567", "15551234567".
 * The gateway never guesses a country code: that is the calling app's job.
 *
 * @returns {{ digits: string, e164: string }}
 */
export function normalizePhone(input) {
  if (typeof input !== 'string' && typeof input !== 'number') {
    throw new PhoneError('A phone number is required.')
  }
  let value = String(input).trim().replace(/[\s().-]/g, '')
  if (value.startsWith('00')) value = `+${value.slice(2)}`
  if (!/^\+?[1-9]\d{7,14}$/.test(value)) {
    throw new PhoneError('Invalid phone number: use the international format, e.g. +15551234567.')
  }
  const digits = value.replace('+', '')
  return { digits, e164: `+${digits}` }
}

/** "+15551234567" -> "+155******67". Logs never contain a full number. */
export function maskPhone(value) {
  const digits = String(value).replace(/\D/g, '')
  if (digits.length < 7) return `+${'*'.repeat(digits.length)}`
  return `+${digits.slice(0, 3)}${'*'.repeat(digits.length - 5)}${digits.slice(-2)}`
}
