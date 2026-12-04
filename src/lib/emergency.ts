// Emergency numbers + tel / SMS helpers (docs/CONTRACT-PUKAAR.md §6.3, §8.5). Owner: W7.
// Numbers come from src/config.ts (1122 Rescue, 15 Police, 16 Fire, 115 Edhi ambulance). No network needed.
// The SMS fallback goes to the trusted contact saved on this device (or opens the SMS app with no recipient).
import { config } from '../config'
import { EMERGENCY_DIAL, type EmergencyKey, type Lang } from './contract'
import { normalizePkPhone } from './phone'
import { fmtPk } from './time'

const KEYS: EmergencyKey[] = ['rescue', 'police', 'fire', 'ambulance']
const CONTACT_KEY = 'pukaar.sos.contact'

export const EMERGENCY_NUMBERS: { key: EmergencyKey; number: string; label_en: string; label_ur: string }[] = KEYS.map((key) => ({
  key,
  number: config.emergency[key],
  label_en: EMERGENCY_DIAL[key].label_en,
  label_ur: EMERGENCY_DIAL[key].label_ur,
}))

export function telHref(n: string): string {
  return `tel:${n.replace(/[^\d+]/g, '')}`
}

function isIos(): boolean {
  try { return /iPad|iPhone|iPod/.test(navigator.userAgent) } catch { return false }
}

/** SMS deep link with a prefilled body (Android `?body=`, iOS `&body=`). `to` may be empty (user picks a contact). */
export function smsHref(to: string, body: string): string {
  const num = to.replace(/[^\d+]/g, '')
  return `sms:${num}${isIos() ? '&' : '?'}body=${encodeURIComponent(body)}`
}

/** OpenStreetMap link for a point. */
export function osmLink(lat: number, lng: number): string {
  const a = lat.toFixed(5)
  const b = lng.toFixed(5)
  return `https://www.openstreetmap.org/?mlat=${a}&mlon=${b}#map=17/${a}/${b}`
}

/** SOS SMS text: OpenStreetMap link + PKT time (+ live tracking link when there is one). */
export function sosSmsBody(o: { lat: number; lng: number; trackUrl?: string | null; lang: Lang }): string {
  const map = osmLink(o.lat, o.lng)
  const at = fmtPk(new Date().toISOString(), o.lang, { date: true })
  const lines = o.lang === 'ur'
    ? ['ایمرجنسی! مجھے مدد چاہیے۔', `میری جگہ: ${map}`, `وقت: ${at} (پاکستان)`]
    : ['EMERGENCY! I need help.', `My location: ${map}`, `Time: ${at} PKT`]
  if (o.trackUrl) lines.push(o.lang === 'ur' ? `لائیو ٹریکنگ: ${o.trackUrl}` : `Live tracking: ${o.trackUrl}`)
  lines.push(o.lang === 'ur' ? 'پکار ایپ سے بھیجا گیا' : 'Sent from the Pukaar app')
  return lines.join('\n')
}

// ---------------------------------------------------------------- trusted contact (device only)

/** The saved trusted contact (+923XXXXXXXXX) or null. */
export function getTrustedContact(): string | null {
  try {
    const v = localStorage.getItem(CONTACT_KEY)
    return v && normalizePkPhone(v) ? v : null
  } catch {
    return null
  }
}

/** Save (normalised) or clear the trusted contact. Returns the stored value, or null when invalid / cleared. */
export function setTrustedContact(input: string | null): string | null {
  const v = input ? normalizePkPhone(input) : null
  try {
    if (v) localStorage.setItem(CONTACT_KEY, v)
    else localStorage.removeItem(CONTACT_KEY)
  } catch { /* storage unavailable */ }
  return v
}

/** sms: link for the SOS fallback, to the trusted contact (or blank). */
export function sosSmsHref(o: { lat: number; lng: number; trackUrl?: string | null; lang: Lang }): string {
  return smsHref(getTrustedContact() ?? '', sosSmsBody(o))
}

/** Try to open the SMS app with the SOS text. Browsers may block it without a fresh tap: always show a button too. */
export function openSosSms(o: { lat: number; lng: number; trackUrl?: string | null; lang: Lang }): boolean {
  try {
    window.location.href = sosSmsHref(o)
    return true
  } catch {
    return false
  }
}
