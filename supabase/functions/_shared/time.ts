// Asia/Karachi time helpers (docs/CONTRACT-PUKAAR.md §9). Pure, no runtime imports, no Intl dependency.
// Server copy: supabase/functions/_shared/time.ts; client copy: src/lib/time.ts — keep the two files byte-identical.
// Rule: STORE UTC timestamptz, COMPUTE in Pakistan time with a fixed +05:00 offset (Pakistan has no DST), DISPLAY
// PKT with a live countdown. Never setHours()/getHours() on the server (Deno runs in UTC): all wall-clock maths
// below shifts epoch ms by +05:00 and reads the getUTC* fields.
import type { Lang } from './contract.ts'

export const PK_TZ = 'Asia/Karachi'
export const PK_OFFSET_MIN = 300
const PK_OFFSET_MS = PK_OFFSET_MIN * 60_000
const DAY_MS = 86_400_000

const DAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MONTHS_UR = ['جنوری', 'فروری', 'مارچ', 'اپریل', 'مئی', 'جون', 'جولائی', 'اگست', 'ستمبر', 'اکتوبر', 'نومبر', 'دسمبر']

interface PkParts { y: number; mo: number; d: number; h: number; mi: number; dow: number }

/** Pakistan wall-clock fields of an epoch ms. */
function pkParts(ms: number): PkParts {
  const t = new Date(ms + PK_OFFSET_MS)
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth(), d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes(), dow: t.getUTCDay() }
}

/** Epoch ms (UTC) of a Pakistan wall-clock time; day/hour overflow rolls over like Date.UTC. */
function pkWallToMs(y: number, mo: number, d: number, h: number, mi: number): number {
  return Date.UTC(y, mo, d, h, mi) - PK_OFFSET_MS
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/** Now in Pakistan: ISO (UTC) + a label for prompts, e.g. 'Fri 4 Dec, 21:00 PKT'. */
export function pkNow(ms: number = Date.now()): { iso: string; label: string } {
  const p = pkParts(ms)
  return { iso: new Date(ms).toISOString(), label: `${DAYS_EN[p.dow]} ${p.d} ${MONTHS_EN[p.mo]}, ${pad2(p.h)}:${pad2(p.mi)} PKT` }
}

// ---------------------------------------------------------------- tokenising (Urdu script, Roman Urdu, English)

/** Arabic-Indic (٠-٩) and Extended Arabic-Indic / Urdu (۰-۹) digits -> ASCII. */
function asciiDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
}

function tokens(text: string): string[] {
  return asciiDigits(String(text ?? ''))
    .toLowerCase()
    .replace(/(\d)(\p{L})/gu, '$1 $2')
    .replace(/(\p{L})(\d)/gu, '$1 $2')
    .replace(/[،,؛;!?؟"'`()۔]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ''))   // sentence dots; 'p.m.' -> 'p.m', '1.5' kept
    .filter(Boolean)
}

/** Own-key lookup (never matches Object.prototype names such as 'constructor'). */
function has(o: Record<string, unknown>, k: string | undefined): k is string {
  return k !== undefined && Object.prototype.hasOwnProperty.call(o, k)
}

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, ek: 1, aik: 1, 'ایک': 1,
  two: 2, do: 2, 'دو': 2,
  three: 3, teen: 3, tin: 3, 'تین': 3,
  four: 4, char: 4, chaar: 4, 'چار': 4,
  five: 5, panch: 5, paanch: 5, 'پانچ': 5,
  six: 6, chhe: 6, chay: 6, chhay: 6, che: 6, cheh: 6, 'چھ': 6, 'چھے': 6,
  seven: 7, saat: 7, sat: 7, 'سات': 7,
  eight: 8, aath: 8, aat: 8, 'آٹھ': 8,
  nine: 9, nau: 9, 'نو': 9,
  ten: 10, das: 10, dus: 10, 'دس': 10,
  eleven: 11, gyarah: 11, giyara: 11, 'گیارہ': 11,
  twelve: 12, barah: 12, bara: 12, 'بارہ': 12,
}
/** Whole fractional numbers: aadha = 0.5, dedh = 1.5, dhai = 2.5 */
const FRACTION_WORDS: Record<string, number> = {
  half: 0.5, aadha: 0.5, adha: 0.5, aadhe: 0.5, adhe: 0.5, aadhi: 0.5, 'آدھا': 0.5, 'آدھے': 0.5, 'آدھی': 0.5,
  dedh: 1.5, derh: 1.5, dairh: 1.5, 'ڈیڑھ': 1.5,
  dhai: 2.5, dhaai: 2.5, dhaee: 2.5, 'ڈھائی': 2.5,
}
/** Modifiers of the NEXT number: saadhe 3 = 3.5, sawa 3 = 3.25, paune 3 = 2.75 */
const MODIFIER_WORDS: Record<string, number> = {
  sadhe: 0.5, saadhe: 0.5, sarhe: 0.5, 'ساڑھے': 0.5,
  sawa: 0.25, 'سوا': 0.25,
  paune: -0.25, pone: -0.25, 'پونے': -0.25,
}
const RANGE_WORDS = new Set(['-', '–', 'to', 'se', 'ya', 'or', 'سے', 'یا'])

const HOUR_UNITS = new Set(['h', 'hr', 'hrs', 'hour', 'hours', 'ghanta', 'ghante', 'ghantay', 'ghantey', 'ghanton', 'gante', 'ganta', 'گھنٹہ', 'گھنٹے', 'گھنٹا', 'گھنٹوں'])
const MINUTE_UNITS = new Set(['min', 'mins', 'minute', 'minutes', 'minat', 'minut', 'mint', 'منٹ'])
const DAY_UNITS = new Set(['day', 'days', 'din', 'dino', 'دن'])
const CLOCK_WORDS = new Set(['baje', 'bajay', 'bajey', 'bje', 'baj', 'oclock', 'بجے'])
const AM_WORDS = new Set(['am', 'a.m'])
const PM_WORDS = new Set(['pm', 'p.m'])

type DayPart = 'morning' | 'afternoon' | 'evening' | 'night' | 'midnight'
const DAYPART_WORDS: Record<string, DayPart> = {
  subah: 'morning', subha: 'morning', subh: 'morning', sobah: 'morning', morning: 'morning', 'صبح': 'morning',
  dopahar: 'afternoon', dopehar: 'afternoon', dopher: 'afternoon', dupahar: 'afternoon', afternoon: 'afternoon', noon: 'afternoon', 'دوپہر': 'afternoon',
  shaam: 'evening', sham: 'evening', evening: 'evening', 'شام': 'evening',
  raat: 'night', rat: 'night', night: 'night', tonight: 'night', 'رات': 'night',
  midnight: 'midnight',
}
/** Default clock time when only a part of the day is said ('subah tak' = 07:00 ...). */
const DAYPART_DEFAULT: Record<DayPart, number> = { morning: 7, afternoon: 13, evening: 18, night: 22, midnight: 0 }

/** Plain number token ('6', '1.5', '2-3' -> lower bound 2). */
function numberToken(t: string): number | null {
  const m = /^(\d+(?:\.\d+)?)(?:[-–](\d+(?:\.\d+)?))?$/.exec(t)
  return m ? Number(m[1]) : null
}

/**
 * Read a number starting at tokens[i]: digits, number words, fraction words, 'saadhe/sawa/paune N', and ranges
 * ('2-3', '2 se 3' -> 2). Returns the value and the index after it, or null.
 */
function readNumber(ts: string[], i: number): { value: number; next: number } | null {
  let j = i
  let mod = 0
  if (has(MODIFIER_WORDS, ts[j])) {
    mod = MODIFIER_WORDS[ts[j]]
    j++
  }
  const t = ts[j]
  if (t === undefined) return null
  let v: number | null = numberToken(t)
  if (v === null && has(FRACTION_WORDS, t) && mod === 0) v = FRACTION_WORDS[t]
  if (v === null && has(NUMBER_WORDS, t)) v = NUMBER_WORDS[t]
  if (v === null) return null
  j++
  // range: '2 se 3' / '2 - 3' / '2 or 3' -> keep the lower bound, skip the upper one
  if (RANGE_WORDS.has(ts[j] ?? '') && ts[j + 1] !== undefined && (numberToken(ts[j + 1]) !== null || has(NUMBER_WORDS, ts[j + 1]))) {
    j += 2
  }
  return { value: v + mod, next: j }
}

// ---------------------------------------------------------------- durations

/**
 * Relative duration in minutes: '6 ghante', '6 hours', '۶ گھنٹے', 'aadha ghanta', 'dedh ghanta', '2-3 ghante'
 * (lower bound), '90 min', '2 ghante 30 minute', 'ek din', 'an hour'. Null when no duration is said.
 */
export function parseDuration(text: string): { minutes: number } | null {
  const ts = tokens(text)
  let total = 0
  let found = false
  for (let i = 0; i < ts.length; i++) {
    const n = readNumber(ts, i)
    if (!n) continue
    // skip filler between number and unit: 'half an hour', '6 se zyada ghante' is not supported on purpose
    let k = n.next
    if (ts[k] === 'an' || ts[k] === 'a') k++
    const unit = ts[k]
    if (unit === undefined) continue
    let per = 0
    if (HOUR_UNITS.has(unit)) per = 60
    else if (MINUTE_UNITS.has(unit)) per = 1
    else if (DAY_UNITS.has(unit)) per = 1440
    if (!per) continue
    total += n.value * per
    found = true
    i = k
  }
  if (!found || !(total > 0)) return null
  return { minutes: Math.round(total) }
}

// ---------------------------------------------------------------- clock times

interface ClockSpec { hour: number | null; minute: number; ampm: 'am' | 'pm' | null; daypart: DayPart | null; dayOffset: number; explicit: boolean }

function readClock(text: string): ClockSpec | null {
  const ts = tokens(text)
  const spec: ClockSpec = { hour: null, minute: 0, ampm: null, daypart: null, dayOffset: 0, explicit: false }
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]
    if (t === 'kal' || t === 'tomorrow' || t === 'کل') spec.dayOffset = Math.max(spec.dayOffset, 1)
    else if (t === 'parson' || t === 'parsoon' || t === 'پرسوں') spec.dayOffset = 2
    if ((t === 'aadhi' || t === 'adhi' || t === 'آدھی') && has(DAYPART_WORDS, ts[i + 1]) && DAYPART_WORDS[ts[i + 1]] === 'night') {
      spec.daypart = 'midnight'
      i++
      continue
    }
    if (has(DAYPART_WORDS, t) && spec.daypart === null) spec.daypart = DAYPART_WORDS[t]
    if (AM_WORDS.has(t)) spec.ampm = 'am'
    if (PM_WORDS.has(t)) spec.ampm = 'pm'
    if (spec.hour !== null) continue
    // 'HH:MM' (optionally followed by am/pm)
    const hm = /^(\d{1,2}):(\d{2})$/.exec(t)
    if (hm && Number(hm[1]) <= 24 && Number(hm[2]) < 60) {
      spec.hour = Number(hm[1]) % 24
      spec.minute = Number(hm[2])
      spec.explicit = true
      continue
    }
    // '<number> baje' / '<number> am|pm' / '<number> o clock'
    const n = readNumber(ts, i)
    if (!n) continue
    const after = ts[n.next] ?? ''
    const after2 = ts[n.next + 1] ?? ''
    const isClock = CLOCK_WORDS.has(after) || AM_WORDS.has(after) || PM_WORDS.has(after) || (after === 'o' && after2 === 'clock')
    if (!isClock || n.value < 0 || n.value >= 25) continue
    spec.hour = Math.floor(n.value) % 24
    spec.minute = Math.round((n.value - Math.floor(n.value)) * 60) % 60
    spec.explicit = true
    i = n.next - 1
  }
  if (spec.hour === null && spec.daypart === null) return null
  return spec
}

/** Candidate 24 h hours for a spoken hour + qualifiers, most likely first. */
function hourCandidates(s: ClockSpec): number[] {
  if (s.hour === null) return [DAYPART_DEFAULT[s.daypart ?? 'morning']]
  const h = s.hour
  if (s.ampm === 'am') return [h === 12 ? 0 : h % 12]
  if (s.ampm === 'pm') return [h < 12 ? h + 12 : h]
  if (h > 12 || h === 0) return [h]
  switch (s.daypart) {
    case 'morning': return [h === 12 ? 12 : h]
    case 'afternoon': return [h <= 5 ? h + 12 : h]
    case 'evening': return [h < 12 ? h + 12 : h]
    case 'night': return [h === 12 ? 0 : h <= 4 ? h : h + 12]
    case 'midnight': return [0]
    default: return [h === 12 ? 12 : h, h === 12 ? 0 : h + 12]   // ambiguous '10 baje': next of 10:00 / 22:00
  }
}

/**
 * Absolute clock time said in Pakistan time -> next occurrence after `baseMs`, as a UTC ISO string.
 * 'raat 10 baje tak', '10 pm', '22:00', 'subah tak' (07:00), 'dopahar' (13:00), 'shaam tak' (18:00), 'kal subah'.
 */
export function parseClockTime(text: string, baseMs: number): string | null {
  const s = readClock(text)
  if (!s) return null
  const p = pkParts(baseMs)
  let best: number | null = null
  for (const h of hourCandidates(s)) {
    let c = pkWallToMs(p.y, p.mo, p.d + s.dayOffset, h, s.minute)
    if (s.dayOffset === 0 && c <= baseMs) c += DAY_MS
    if (best === null || c < best) best = c
  }
  return best === null ? null : new Date(best).toISOString()
}

/**
 * How long something stays good: a relative duration ('6 ghante' -> base + 6 h) or an absolute clock time
 * ('raat 10 baje tak' -> next 22:00 PKT). `baseMs` = min(now, captured_at) (see clampCapturedAt).
 */
export function parseSafeFor(text: string, baseMs: number): { iso: string; kind: 'relative' | 'absolute' } | null {
  if (!text || !Number.isFinite(baseMs)) return null
  const clock = readClock(text)
  const dur = parseDuration(text)
  const abs = clock ? parseClockTime(text, baseMs) : null
  if (abs && (clock?.explicit || !dur)) return { iso: abs, kind: 'absolute' }
  if (dur) return { iso: new Date(baseMs + dur.minutes * 60_000).toISOString(), kind: 'relative' }
  if (abs) return { iso: abs, kind: 'absolute' }
  return null
}

// ---------------------------------------------------------------- display

function urDayPart(h: number): string {
  if (h >= 4 && h < 12) return 'صبح'
  if (h >= 12 && h < 16) return 'دوپہر'
  if (h >= 16 && h < 19) return 'شام'
  return 'رات'
}

/** Pakistan time for people: en '3:00 AM' / 'Sat 5 Dec, 3:00 AM'; ur 'رات 3:00' / '5 دسمبر، رات 3:00'. */
export function fmtPk(iso: string, lang: Lang, o: { date?: boolean } = {}): string {
  const ms = parseMs(iso)
  if (ms === null) return ''
  const p = pkParts(ms)
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12
  if (lang === 'ur') {
    const time = `${urDayPart(p.h)} ${h12}:${pad2(p.mi)}`
    return o.date ? `${p.d} ${MONTHS_UR[p.mo]}، ${time}` : time
  }
  const time = `${h12}:${pad2(p.mi)} ${p.h < 12 ? 'AM' : 'PM'}`
  return o.date ? `${DAYS_EN[p.dow]} ${p.d} ${MONTHS_EN[p.mo]}, ${time}` : time
}

/** 24 h Pakistan clock label, e.g. '03:00' (derived attribute values). */
export function fmtPkTime(iso: string): string {
  const ms = parseMs(iso)
  if (ms === null) return ''
  const p = pkParts(ms)
  return `${pad2(p.h)}:${pad2(p.mi)}`
}

/** 'YYYY-MM-DD' of the Pakistan calendar day. */
export function pkDateKey(ms: number = Date.now()): string {
  const p = pkParts(ms)
  return `${p.y}-${pad2(p.mo + 1)}-${pad2(p.d)}`
}

/** Base time for relative durations: the client capture time, clamped to [now - 24 h, now]. */
export function clampCapturedAt(capturedAt: string | null | undefined, nowMs: number): number {
  const t = parseMs(capturedAt)
  if (t === null) return nowMs
  return Math.max(nowMs - DAY_MS, Math.min(t, nowMs))
}

/** Milliseconds until `iso` (negative when past), null when missing / invalid. */
export function msLeft(iso: string | null | undefined, nowMs: number = Date.now()): number | null {
  const t = parseMs(iso)
  return t === null ? null : t - nowMs
}

/** Countdown label: '5h 40m' / '5 گھنٹے 40 منٹ'; '1d 3h'; '<1m'; '0m' when past. */
export function fmtCountdown(ms: number | null | undefined, lang: Lang): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return ''
  const totalMin = Math.max(0, Math.floor(ms / 60_000))
  const d = Math.floor(totalMin / 1440)
  const h = Math.floor((totalMin % 1440) / 60)
  const m = totalMin % 60
  if (lang === 'ur') {
    if (d > 0) return `${d} دن ${h} گھنٹے`
    if (h > 0) return `${h} گھنٹے ${m} منٹ`
    if (totalMin > 0) return `${m} منٹ`
    return ms > 0 ? '1 منٹ سے کم' : '0 منٹ'
  }
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  if (totalMin > 0) return `${m}m`
  return ms > 0 ? '<1m' : '0m'
}
