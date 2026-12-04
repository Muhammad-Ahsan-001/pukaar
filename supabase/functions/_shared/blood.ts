// Qatra blood rules (docs/CONTRACT-PUKAAR.md §8.1). SAFETY-CRITICAL: code, never AI. AI may extract fields from a
// WhatsApp forward; compatibility, eligibility, fraud flags and dedupe are decided here.
// Server copy: supabase/functions/_shared/blood.ts (canonical); client copy: src/lib/blood.ts (byte-identical);
// SQL mirror: blood_compatible() in the W8 migration.
import type { BloodGroup } from './contract.ts'

export const BLOOD_GROUPS: BloodGroup[] = ['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+']

/** recipient -> acceptable donor groups (exactly the spec table) */
export const COMPATIBLE_DONORS: Record<BloodGroup, BloodGroup[]> = {
  'O-': ['O-'],
  'O+': ['O+', 'O-'],
  'A-': ['A-', 'O-'],
  'A+': ['A+', 'A-', 'O+', 'O-'],
  'B-': ['B-', 'O-'],
  'B+': ['B+', 'B-', 'O+', 'O-'],
  'AB-': ['AB-', 'A-', 'B-', 'O-'],
  'AB+': ['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+'],
}

/** Minimum days between whole-blood donations (configurable per call: isEligible(..., intervalDays)). */
export const DONATION_INTERVAL_DAYS = 90
/** Donors are notified nearest-first in batches of this size. */
export const DONOR_BATCH_SIZE = 5

const DAY_MS = 86_400_000
const PK_OFFSET_MS = 5 * 3_600_000

export function isBloodGroup(v: unknown): v is BloodGroup {
  return typeof v === 'string' && (BLOOD_GROUPS as string[]).includes(v)
}

/** Can a donor of group `donor` give to a recipient of group `recipient`? */
export function canDonate(donor: BloodGroup, recipient: BloodGroup): boolean {
  const ok = COMPATIBLE_DONORS[recipient]
  return Array.isArray(ok) && ok.includes(donor)
}

/** Donor groups a recipient can receive from (copy; the table is never mutated). */
export function compatibleDonorGroups(recipient: BloodGroup): BloodGroup[] {
  return [...(COMPATIBLE_DONORS[recipient] ?? [])]
}

/** Pakistan calendar day number (days since epoch, PKT) of an ISO date / timestamp. */
function pkDayNumber(ms: number): number {
  return Math.floor((ms + PK_OFFSET_MS) / DAY_MS)
}

function parseDonationDate(v: string): number | null {
  const s = v.trim()
  // 'YYYY-MM-DD' (date column) = that Pakistan calendar day
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (d) return Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3])) - PK_OFFSET_MS
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : null
}

/**
 * Donor eligibility: the last donation was at least `intervalDays` (default 90) Pakistan calendar days ago.
 * No recorded donation = eligible. `nextEligibleAt` = ISO of Pakistan midnight of the first eligible day.
 * 89 days -> not eligible; 90 days -> eligible.
 */
export function isEligible(
  lastDonationAt: string | null,
  nowMs: number = Date.now(),
  intervalDays: number = DONATION_INTERVAL_DAYS,
): { eligible: boolean; nextEligibleAt: string | null } {
  if (!lastDonationAt) return { eligible: true, nextEligibleAt: null }
  const last = parseDonationDate(lastDonationAt)
  if (last === null) return { eligible: true, nextEligibleAt: null }
  const firstEligibleDay = pkDayNumber(last) + Math.max(0, Math.floor(intervalDays))
  const nextEligibleMs = firstEligibleDay * DAY_MS - PK_OFFSET_MS
  const eligible = pkDayNumber(nowMs) >= firstEligibleDay
  return { eligible, nextEligibleAt: eligible ? null : new Date(nextEligibleMs).toISOString() }
}

export type FraudFlag = 'money_request' | 'no_hospital' | 'phone_only' | 'urgency_pressure' | 'duplicate_forward'

/** Flags that hold a request until a hospital / blood bank verifies it. */
export const HOLD_FLAGS: FraudFlag[] = ['money_request', 'no_hospital']

const MONEY = /(paise|paisay|paisa|pese|rupees?|\brs\.?\s*\d|\bpkr\b|easy\s*paisa|easypaisa|jazz\s*cash|jazzcash|bank\s*(account|transfer)|account\s*(no|number|#)|\biban\b|send\s+money|transfer\s+money|fee\b|charges|payment|donate\s+money|پیسے|روپے|ایزی\s*پیسہ|جاز\s*کیش|اکاؤنٹ|رقم)/i
const PRESSURE = /(share\s+(karein|karo|kar\s*dein|this|please)|forward\s+(karein|karo|to\s+all)|aage\s+(bhejein|bhejo|share)|zyada\s+se\s+zyada|max(imum)?\s+share|شیئر\s+کریں|آگے\s+بھیجیں|زیادہ\s+سے\s+زیادہ)/i
const FORWARDED = /(forwarded(\s+many\s+times)?|fwd:|فارورڈ)/i
const PHONE = /(\+?92|0)\s*3\d{2}[\s-]?\d{7}|\+?\d[\d\s-]{9,}\d/g

/** Deterministic fraud signals in a blood request text. money_request or no_hospital => status 'held'. */
export function fraudFlags(i: { rawText: string; hospital: string | null }): FraudFlag[] {
  const text = String(i.rawText ?? '')
  const flags: FraudFlag[] = []
  if (MONEY.test(text)) flags.push('money_request')
  if (!i.hospital || !i.hospital.trim()) flags.push('no_hospital')
  const withoutPhones = text.replace(PHONE, ' ')
  const hasPhone = withoutPhones.length !== text.length
  const words = withoutPhones.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  if (hasPhone && words < 5) flags.push('phone_only')
  if (PRESSURE.test(text)) flags.push('urgency_pressure')
  if (FORWARDED.test(text)) flags.push('duplicate_forward')
  return flags
}

/** True when any hold-triggering flag is present. */
export function shouldHold(flags: readonly string[]): boolean {
  return flags.some((f) => (HOLD_FLAGS as string[]).includes(f))
}

function normHospital(h: string | null): string {
  return (h ?? '')
    .toLowerCase()
    .replace(/\b(the|hospital|hosp|hospt|medical|complex|centre|center)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

function phoneTail(p: string | null): string {
  const d = (p ?? '').replace(/\D/g, '')
  return d.slice(-10)
}

/** FNV-1a 32-bit, hex. */
function fnv1a(s: string, seed = 0x811c9dc5): string {
  let h = seed >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** Stable key for merging duplicate forwards of the same request (same group + hospital + phone). */
export function dedupeHash(i: { bloodGroup: BloodGroup; hospital: string | null; phone: string | null }): string {
  const key = `${i.bloodGroup}|${normHospital(i.hospital)}|${phoneTail(i.phone)}`
  return `bh1_${fnv1a(key)}${fnv1a(key, 0x01000193)}`
}

/**
 * Blood group from free text: 'O+', 'o positive', 'B-ve', 'AB neg', 'اے بی پازیٹو', 'او نیگیٹو'. Null when unclear.
 */
export function parseBloodGroup(text: string): BloodGroup | null {
  const t = String(text ?? '').toLowerCase()
    .replace(/اے\s*بی/g, 'ab').replace(/بی/g, 'b').replace(/اے/g, 'a').replace(/او/g, 'o')
    .replace(/پازیٹو|پوزیٹو|مثبت/g, '+').replace(/نیگیٹو|نیگٹیو|منفی/g, '-')
  const m = /\b(ab|a|b|o)\s*(\+|-|positive|negative|pos|neg|\+ve|-ve|plus|minus)(?![a-z])/i.exec(t.replace(/\s*ve\b/g, 've'))
  if (!m) return null
  const sign = /^(\+|positive|pos|\+ve|plus)$/.test(m[2]) ? '+' : '-'
  const g = `${m[1].toUpperCase()}${sign}`
  return isBloodGroup(g) ? g : null
}
