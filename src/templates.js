/**
 * OTP message texts.
 *
 * The text is built HERE, never by the caller: the gateway can only say
 * "here is your code". Even someone holding an API key cannot make your
 * WhatsApp number send a link or free text.
 *
 * To add a language, add an entry below. Keep the code at the very start of
 * the message (it then shows in the notification preview) and do not add links.
 */
const TEMPLATES = {
  en: ({ code, app, minutes }) =>
    `*${code}* is your ${app ? `${app} ` : ''}verification code.\n\n` +
    `It expires in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}. Do not share it with anyone.`,
  fr: ({ code, app, minutes }) =>
    `*${code}* est votre code de vérification${app ? ` ${app}` : ''}.\n\n` +
    `Il expire dans ${minutes} ${minutes > 1 ? 'minutes' : 'minute'}. Ne le communiquez à personne.`,
}

export const SUPPORTED_LOCALES = Object.keys(TEMPLATES)

/** "fr_FR", "fr-CA", "FR" -> "fr"; unknown language -> the fallback. */
export function resolveLocale(locale, fallback = 'en') {
  const short = typeof locale === 'string' ? locale.toLowerCase().split(/[-_]/)[0] : ''
  if (Object.hasOwn(TEMPLATES, short)) return short
  return Object.hasOwn(TEMPLATES, fallback) ? fallback : 'en'
}

export function renderOtpMessage({ code, ttlSeconds, locale, fallbackLocale = 'en', appName = '' }) {
  const template = TEMPLATES[resolveLocale(locale, fallbackLocale)]
  // Rounded down: never promise more time than the code really has.
  const minutes = Math.max(1, Math.floor(ttlSeconds / 60))
  return template({ code, minutes, app: appName })
}
