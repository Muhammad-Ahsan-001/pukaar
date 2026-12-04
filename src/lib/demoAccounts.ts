// Judge Quick Access tiles (docs/CONTRACT-PUKAAR.md §8.3). Owner: W1.
// No password ships in the bundle: one tap calls the demo-login Edge Function, which returns a magic-link token_hash
// for the seeded account (or a fresh per-device judge citizen). Server list: supabase/functions/_shared/demoSeed.ts.
import type { DemoKey, OrgType, Role } from './contract'

export interface QuickTile {
  key: DemoKey
  role: Role
  /** org type for the icon / colour (null = role icon) */
  orgType: OrgType | null
  /** app-router home after sign-in (the server answer wins) */
  home: string
  label_en: string
  label_ur: string
  /** one short line: what the judge will see */
  hint_en: string
  hint_ur: string
}

/** Exactly the 9 tiles of §8.3, citizen first, then emergency services, then modules, then command. */
export const QUICK_TILES: QuickTile[] = [
  { key: 'citizen', role: 'citizen', orgType: null, home: '/home',
    label_en: 'Citizen', label_ur: 'شہری', hint_en: 'Report, SOS, Hamdard', hint_ur: 'رپورٹ، SOS، ہمدرد' },
  { key: 'rescue1122', role: 'responder', orgType: 'rescue_1122', home: '/dashboard',
    label_en: 'Rescue 1122', label_ur: 'ریسکیو 1122', hint_en: 'Accidents, fire, floods', hint_ur: 'حادثے، آگ، سیلاب' },
  { key: 'fire', role: 'responder', orgType: 'fire', home: '/dashboard',
    label_en: 'Fire Brigade', label_ur: 'فائر بریگیڈ', hint_en: 'Fire alarms', hint_ur: 'آگ کے الرٹ' },
  { key: 'police', role: 'responder', orgType: 'police', home: '/dashboard',
    label_en: 'Police', label_ur: 'پولیس', hint_en: 'SOS and safety', hint_ur: 'SOS اور حفاظت' },
  { key: 'hospital', role: 'responder', orgType: 'hospital', home: '/dashboard',
    label_en: 'Hospital', label_ur: 'ہسپتال', hint_en: 'Patients, blood requests', hint_ur: 'مریض، خون کی درخواستیں' },
  { key: 'bloodbank', role: 'responder', orgType: 'blood_bank', home: '/dashboard',
    label_en: 'Blood Bank', label_ur: 'بلڈ بینک', hint_en: 'Qatra donors', hint_ur: 'قطرہ ڈونرز' },
  { key: 'pharmacy', role: 'responder', orgType: 'pharmacy', home: '/dashboard',
    label_en: 'Pharmacy', label_ur: 'فارمیسی', hint_en: 'Mil Gayi medicine', hint_ur: 'مل گئی — دوائیں' },
  { key: 'ngo', role: 'ngo', orgType: 'food_bank', home: '/dashboard',
    label_en: 'NGO (Food)', label_ur: 'فلاحی تنظیم (کھانا)', hint_en: 'Food rescue', hint_ur: 'بچا ہوا کھانا' },
  { key: 'command', role: 'command', orgType: null, home: '/command',
    label_en: 'Command Centre', label_ur: 'کمانڈ سینٹر', hint_en: 'All incidents, escalations', hint_ur: 'تمام واقعات، ایسکلیشن' },
]

const DEVICE_KEY = 'pukaar.device'
let memDevice: string | null = null

/** Random id for this device (localStorage 'pukaar.device'): each device gets its own judge citizen. */
export function deviceId(): string {
  try {
    const v = localStorage.getItem(DEVICE_KEY)
    if (v && /^[A-Za-z0-9_-]{8,128}$/.test(v)) return v
  } catch { /* storage unavailable */ }
  if (!memDevice) {
    let id: string
    try {
      id = crypto.randomUUID().replace(/-/g, '')
    } catch {
      id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
    }
    memDevice = id.slice(0, 32)
  }
  try { localStorage.setItem(DEVICE_KEY, memDevice) } catch { /* storage unavailable */ }
  return memDevice
}

const DEMO_PHONE_KEY = 'pukaar.demoPhone'

/**
 * A demo mobile number that is stable on this device but different per device (so judges do not all share one
 * account through the same number), e.g. "0300 7xxxxxx". Same device + same number = same account.
 */
export function demoPhoneForDevice(): string {
  try {
    const v = localStorage.getItem(DEMO_PHONE_KEY)
    if (v && /^03\d{9}$/.test(v)) return v
  } catch { /* storage unavailable */ }
  let rest = ''
  try {
    const b = crypto.getRandomValues(new Uint8Array(7))
    rest = Array.from(b, (x) => String(x % 10)).join('')
  } catch {
    rest = String(Math.floor(1_000_000 + Math.random() * 8_999_999))
  }
  const phone = `0300${rest.slice(0, 7)}`
  try { localStorage.setItem(DEMO_PHONE_KEY, phone) } catch { /* storage unavailable */ }
  return phone
}
