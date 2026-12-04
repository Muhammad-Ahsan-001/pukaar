// Hamdard slot logic (docs/CONTRACT-PUKAAR.md §5.4, §5.6). Owner: W4. PURE: no I/O, no AI, so it is unit-testable
// and works even when OpenAI is down (quota) — the demo flows come out of these rules, the AI only adds coverage.
//   - ConversationState (conversations.state) + helpers to read / change it
//   - deterministic parsing of answers: numbers (digits + Urdu / Roman / English words), yes / no / "pata nahi",
//     durations ("6 ghante"), blood groups, and multi-slot extraction from one utterance ("2 log behosh, khoon ...")
//   - rule triage (category / urgency) as a safety net under keywords.ts (W5) and the Intake agent
//   - next step: ask (<= 3 questions, one at a time, missing required slots in order; critical: then extras),
//     confirm once (non-critical), submit, or done
//   - confirm-once summary in Urdu / Roman Urdu / English
import {
  ATTRIBUTE_KEYS,
  type AttributeInput,
  type Category,
  type ClientContext,
  type ConversationMode,
  type IntentKind,
  type Lang,
  type LocationConfirmReason,
  type LocationSource,
  MAX_FOLLOWUP_QUESTIONS,
  PLAYBOOK_KEYS,
  type PlaybookKey,
  type SpokenLang,
  UNKNOWN_VALUE,
  type Urgency,
} from '../contract.ts'
import { isDispatchFirst, maxUrgency, normAnswer, urgencyFloor } from '../dispatchRules.ts'
import { parseClockTime, parseDuration } from '../time.ts'
import { CATEGORY_SPOKEN, CRITICAL_EXTRAS, requiredSlots } from './playbooks.ts'

// =====================================================================================================================
// State
// =====================================================================================================================

export type Stage = 'collecting' | 'confirming' | 'submitted' | 'dispatched' | 'done'
export type CategorySource = 'tile' | 'text' | 'ai' | 'model' | 'report'

export interface StateLocation { lat: number; lng: number; label: string | null; source: LocationSource }

/** conversations.state (contract fields first; the rest are W4 additions). */
export interface ConversationState {
  intent: IntentKind | null
  category: PlaybookKey | null
  urgency: Urgency | null
  language: SpokenLang
  slots: Record<string, AttributeInput>
  asked: string[]
  location: StateLocation | null
  report_id: string | null
  cluster_id: string | null
  dispatched: boolean
  silent: boolean
  stage: Stage
  // ---- W4 additions
  v: 1
  /** optimistic-concurrency revision (conversation.ts) */
  rev: number
  category_source: CategorySource | null
  user_urgency: 'emergency' | 'urgent' | 'can_wait' | null
  /** ISO time each slot was answered (base time for derived times) */
  slot_at: Record<string, string>
  /** slot key of the question Hamdard just asked (the next answer fills it) */
  pending: string | null
  location_confirmed: boolean
  /** confirm_location card waiting for the client's result */
  location_card: { call_id: string; reason: LocationConfirmReason; lat: number; lng: number; label: string } | null
  /** GPS point when it conflicts with the spoken place (my_location mode, > 500 m) */
  gps_alt: { lat: number; lng: number; label: string } | null
  confirm_count: number
  awaiting_change: boolean
  /** key -> value already written to report_attributes */
  written: Record<string, string>
  first_text: string | null
  summary_en: string | null
  summary_ur: string | null
  place_text: string | null
  dispatched_at: string | null
  sos_session_id: string | null
  sos_call_id: string | null
  blood_request_id: string | null
  medicine_request_id: string | null
  context: ClientContext | null
  ui_language: Lang
  mode: ConversationMode
  turns: number
  /** a dispatch-first attempt is running / ran (stops double dispatch from concurrent tool calls) */
  dispatch_attempted_at: string | null
}

export function newState(o: { uiLanguage: Lang; mode: ConversationMode; context?: ClientContext | null; categoryHint?: PlaybookKey | null }): ConversationState {
  return {
    intent: null,
    category: o.categoryHint ?? null,
    urgency: null,
    language: o.uiLanguage === 'en' ? 'en' : 'ur',
    slots: {},
    asked: [],
    location: null,
    report_id: null,
    cluster_id: null,
    dispatched: false,
    silent: false,
    stage: 'collecting',
    v: 1,
    rev: 0,
    category_source: o.categoryHint ? 'tile' : null,
    user_urgency: null,
    slot_at: {},
    pending: null,
    location_confirmed: false,
    location_card: null,
    gps_alt: null,
    confirm_count: 0,
    awaiting_change: false,
    written: {},
    first_text: null,
    summary_en: null,
    summary_ur: null,
    place_text: null,
    dispatched_at: null,
    sos_session_id: null,
    sos_call_id: null,
    blood_request_id: null,
    medicine_request_id: null,
    context: o.context ?? null,
    ui_language: o.uiLanguage,
    mode: o.mode,
    turns: 0,
    dispatch_attempted_at: null,
  }
}

/** Read a stored state defensively (older / partial rows, hand-edited JSON). */
export function coerceState(raw: unknown, fallback: { uiLanguage: Lang; mode: ConversationMode }): ConversationState {
  const base = newState(fallback)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const r = raw as Partial<ConversationState>
  const s: ConversationState = { ...base, ...r } as ConversationState
  s.slots = r.slots && typeof r.slots === 'object' ? r.slots : {}
  s.slot_at = r.slot_at && typeof r.slot_at === 'object' ? r.slot_at : {}
  s.written = r.written && typeof r.written === 'object' ? r.written : {}
  s.asked = Array.isArray(r.asked) ? r.asked.filter((k) => typeof k === 'string') : []
  s.rev = typeof r.rev === 'number' && Number.isFinite(r.rev) ? r.rev : 0
  s.category = r.category && (PLAYBOOK_KEYS as string[]).includes(r.category) ? r.category : base.category
  return s
}

export function isCategory(v: unknown): v is Category {
  return typeof v === 'string' && ['hazard', 'fire', 'flood', 'water', 'food', 'health', 'safety', 'accident', 'other'].includes(v)
}

export function isPlaybookKey(v: unknown): v is PlaybookKey {
  return typeof v === 'string' && (PLAYBOOK_KEYS as string[]).includes(v)
}

/** key -> value of every known slot (for isDispatchFirst / urgencyFloor). */
export function slotValues(s: ConversationState): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, a] of Object.entries(s.slots)) if (a && typeof a.value === 'string') out[k] = a.value
  return out
}

export function isKnown(s: ConversationState, key: string): boolean {
  const v = s.slots[key]?.value
  return typeof v === 'string' && v.trim().length > 0
}

/** Report point for this conversation: confirmed / geocoded location, else the client's report point. */
export function currentPoint(s: ConversationState, ctx: ClientContext | null): StateLocation | null {
  if (s.location && validLatLng(s.location.lat, s.location.lng)) return s.location
  const c = ctx ?? s.context
  if (c && validLatLng(c.lat, c.lng)) {
    return { lat: c.lat as number, lng: c.lng as number, label: null, source: c.location_source ?? (c.location_mode === 'islamabad' ? 'demo_pin' : 'gps') }
  }
  return null
}

export function validLatLng(lat: unknown, lng: unknown): boolean {
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0)
}

/** Is this conversation's report critical (dispatch-first)? */
export function isCritical(s: ConversationState): boolean {
  if (s.dispatched) return true
  if (!s.category || s.category === 'blood' || s.category === 'medicine') return false
  return isDispatchFirst({ category: s.category, urgency: s.urgency, userUrgency: s.user_urgency, attrs: slotValues(s) }).dispatchFirst
}

/** Effective urgency of the report: stated / AI urgency raised to the code floor (§8.2). */
export function effectiveUrgency(s: ConversationState): Urgency {
  const base: Urgency = s.urgency ?? (s.category === 'food' ? 'low' : 'medium')
  if (!isCategory(s.category)) return base
  let u = maxUrgency(base, urgencyFloor(s.category, slotValues(s)))
  if (s.user_urgency === 'emergency') u = maxUrgency(u, 'critical')
  return u
}

// =====================================================================================================================
// Parsing (Urdu script, Roman Urdu, English)
// =====================================================================================================================

/** Urdu / Arabic-Indic digits -> ASCII, lowercase, collapse spaces. */
export function normText(text: string): string {
  return String(text ?? '')
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
    .toLowerCase()
    .replace(/[“”"'`’]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const ARABIC_SCRIPT = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/

export function hasUrduScript(s: string): boolean {
  return ARABIC_SCRIPT.test(s)
}

const UNKNOWN_RE = /(pata\s*nahi?n?|pta\s*nahi?n?|nahi?n?\s*pata|maloom\s*nahi?n?|malum\s*nahi?n?|nahi?n?\s*maloom|don'?t\s*know|do\s*not\s*know|not\s*sure|no\s*idea|unknown|kuch\s*nahi?n?\s*pata|معلوم\s*نہیں|پتا\s*نہیں|پتہ\s*نہیں|نہیں\s*پتا|نہیں\s*پتہ|نہیں\s*معلوم|علم\s*نہیں)/i

export function isUnknownAnswer(text: string): boolean {
  return UNKNOWN_RE.test(normText(text))
}

const YES_RE = /^(yes|yeah|yep|yup|haan|han|haa|ha|hn|ji|jee|ji\s*haan|jee\s*haan|ji\s*han|bilkul|zaroor|sahi|theek\s*hai|thik\s*hai|ok|okay|correct|right|ہاں|ہا|جی|جی\s*ہاں|بالکل|ضرور|ٹھیک\s*ہے|درست|صحیح)\b/i
const NO_RE = /^(no|nope|nah|nahi|nahin|nai|na|bilkul\s*nahi|koi\s*nahi|koi\s*nahin|none|nobody|no\s*one|نہیں|نہ|نا|کوئی\s*نہیں|بالکل\s*نہیں)\b/i
const NO_ANYWHERE_RE = /\b(koi\s*nahi?n?|koi\s*bhi\s*nahi?n?|no\s*one|nobody|none)\b|کوئی\s*نہیں/i

/** 'yes' | 'no' | 'unknown' | null for a short answer. "pata nahi" is unknown, never "no". */
export function parseYesNo(text: string): 'yes' | 'no' | 'unknown' | null {
  const t = normText(text).replace(/[.!?؟۔،,]+/g, ' ').trim()
  if (!t) return null
  if (isUnknownAnswer(t)) return 'unknown'
  const exact = normAnswer(t)
  if (exact === 'yes' || exact === 'no' || exact === 'unknown') return exact
  if (NO_ANYWHERE_RE.test(t)) return 'no'
  if (YES_RE.test(t)) return 'yes'
  if (NO_RE.test(t)) return 'no'
  // "... nahi hai" / "... nahi hain" at the end of a short answer
  if (t.split(' ').length <= 6 && /\b(nahi|nahin|nai)\s*(hai|hain|he|ha)?$|نہیں\s*(ہے|ہیں)?$/.test(t)) return 'no'
  if (t.split(' ').length <= 6 && /\b(hai|hain|raha|rahi|rahe)$|(ہے|ہیں|رہا|رہی|رہے)$/.test(t)) return 'yes'
  return null
}

const NUMBER_WORDS: Record<string, number> = {
  ek: 1, aik: 1, one: 1, 'ایک': 1, do: 2, two: 2, 'دو': 2, teen: 3, tin: 3, three: 3, 'تین': 3,
  char: 4, chaar: 4, four: 4, 'چار': 4, panch: 5, paanch: 5, five: 5, 'پانچ': 5,
  chhe: 6, chay: 6, che: 6, chhay: 6, six: 6, 'چھ': 6, 'چھے': 6, saat: 7, seven: 7, 'سات': 7,
  aath: 8, aat: 8, eight: 8, 'آٹھ': 8, nau: 9, nine: 9, 'نو': 9, das: 10, dus: 10, ten: 10, 'دس': 10,
  gyarah: 11, eleven: 11, 'گیارہ': 11, barah: 12, bara: 12, twelve: 12, 'بارہ': 12, pandrah: 15, fifteen: 15, 'پندرہ': 15,
  bees: 20, twenty: 20, 'بیس': 20, pachees: 25, 'پچیس': 25, tees: 30, thirty: 30, 'تیس': 30,
  chalees: 40, chalis: 40, forty: 40, 'چالیس': 40, pachas: 50, pachaas: 50, fifty: 50, 'پچاس': 50,
  saath: 60, sixty: 60, 'ساٹھ': 60, sattar: 70, seventy: 70, 'ستر': 70, assi: 80, assee: 80, eighty: 80, 'اسی': 80, 'اسّی': 80,
  nabbe: 90, nawway: 90, ninety: 90, 'نوے': 90, sau: 100, hundred: 100, 'سو': 100,
}
const MULTIPLIERS: Record<string, number> = { sau: 100, hundred: 100, 'سو': 100, hazar: 1000, hazaar: 1000, thousand: 1000, 'ہزار': 1000 }
const FRACTION_PREFIX: Record<string, number> = { dedh: 1.5, derh: 1.5, 'ڈیڑھ': 1.5, dhai: 2.5, dhaai: 2.5, 'ڈھائی': 2.5 }

/**
 * A count from a short answer: '80', '80-100' (lower bound), 'assi', 'do sau', 'dedh sau', 'taqreeban 50 log', '۸۰'.
 * Words are only read when there are no digits (so 'do' = 2 only in an answer to a "how many" question).
 */
export function parseCount(text: string): number | null {
  const t = normText(text)
  const digits = /(\d+(?:\.\d+)?)/.exec(t)
  if (digits) {
    const n = Number(digits[1])
    return Number.isFinite(n) && n >= 0 && n < 1_000_000 ? Math.round(n) : null
  }
  const toks = t.replace(/[.,!?؟۔،]+/g, ' ').split(/\s+/).filter(Boolean)
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i]
    if (FRACTION_PREFIX[tk] !== undefined && MULTIPLIERS[toks[i + 1] ?? ''] !== undefined) {
      return Math.round(FRACTION_PREFIX[tk] * MULTIPLIERS[toks[i + 1]])
    }
    if (NUMBER_WORDS[tk] !== undefined) {
      let n = NUMBER_WORDS[tk]
      const next = toks[i + 1] ?? ''
      if (MULTIPLIERS[next] !== undefined && n < 100) n *= MULTIPLIERS[next]
      return n
    }
  }
  return null
}

/** Roman / Urdu / English label of a duration in minutes: 360 -> '6 ghante' / '6 گھنٹے' / '6 hours'. */
export function durationLabel(minutes: number): { roman: string; ur: string; en: string } {
  const m = Math.max(1, Math.round(minutes))
  if (m % 1440 === 0) {
    const d = m / 1440
    return { roman: `${d} din`, ur: `${d} دن`, en: `${d} day${d === 1 ? '' : 's'}` }
  }
  const h = Math.floor(m / 60)
  const mm = m % 60
  if (h === 0) return { roman: `${mm} minute`, ur: `${mm} منٹ`, en: `${mm} minutes` }
  const hr = { roman: h === 1 ? '1 ghanta' : `${h} ghante`, ur: h === 1 ? '1 گھنٹہ' : `${h} گھنٹے`, en: h === 1 ? '1 hour' : `${h} hours` }
  if (!mm) return hr
  return { roman: `${hr.roman} ${mm} minute`, ur: `${hr.ur} ${mm} منٹ`, en: `${hr.en} ${mm} minutes` }
}

const BLOOD_RE = /\b(ab|a|b|o)\s*(\+|-|positive|negative|pos|neg|positve|negitive)(?![a-z0-9])|(اے بی|اے|بی|او)\s*(پازیٹو|نیگیٹو|مثبت|منفی)/i

export function parseBloodGroupText(text: string): string | null {
  const t = normText(text).replace(/\bo\s*ve\b/, 'o-')
  const m = BLOOD_RE.exec(t)
  if (!m) return null
  if (m[1]) {
    const g = m[1].toUpperCase()
    const sign = /^(\+|pos)/i.test(m[2]) ? '+' : '-'
    return `${g}${sign}`
  }
  const map: Record<string, string> = { 'اے بی': 'AB', 'اے': 'A', 'بی': 'B', 'او': 'O' }
  const g = map[m[3]] ?? null
  if (!g) return null
  return `${g}${/پازیٹو|مثبت/.test(m[4]) ? '+' : '-'}`
}

const YES_UR = 'ہاں'
const NO_UR = 'نہیں'
const UNKNOWN_UR = 'معلوم نہیں'

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/**
 * Turn a raw answer into a slot value of the right kind. `null` = could not read it (callers then store the raw text
 * for text slots, or 'unknown' with low confidence for typed slots, so a question is never repeated).
 */
export function normalizeSlotValue(key: string, raw: string, baseMs: number): Omit<AttributeInput, 'key' | 'source'> | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const spec = ATTRIBUTE_KEYS[key]
  const kind = spec?.kind ?? 'text'
  if (isUnknownAnswer(text) || normAnswer(text) === 'unknown') return { value: UNKNOWN_VALUE, value_ur: UNKNOWN_UR, value_num: null }
  switch (kind) {
    case 'number': {
      const n = parseCount(text)
      if (n !== null) return { value: String(n), value_num: n, unit: spec?.unit ?? null }
      const yn = parseYesNo(text)
      if (yn === 'yes') return { value: 'yes', value_ur: YES_UR, value_num: null }
      if (yn === 'no') return { value: key === 'vehicles_count' || key === 'houses_flooded' ? '0' : 'no', value_ur: NO_UR, value_num: 0 }
      return null
    }
    case 'yesno': {
      const yn = parseYesNo(text)
      if (yn === 'yes') return { value: 'yes', value_ur: YES_UR }
      if (yn === 'no') return { value: 'no', value_ur: NO_UR }
      if (yn === 'unknown') return { value: UNKNOWN_VALUE, value_ur: UNKNOWN_UR }
      return null
    }
    case 'duration': {
      const d = parseDuration(text)
      if (d) {
        const l = durationLabel(d.minutes)
        return { value: l.roman, value_ur: l.ur }
      }
      if (parseClockTime(text, baseMs)) return { value: clip(text, 60), value_ur: hasUrduScript(text) ? clip(text, 60) : null }
      return null
    }
    case 'clock': {
      if (parseClockTime(text, baseMs) || parseDuration(text)) return { value: clip(text, 60), value_ur: hasUrduScript(text) ? clip(text, 60) : null }
      return null
    }
    case 'blood_group': {
      const g = parseBloodGroupText(text)
      return g ? { value: g } : null
    }
    case 'location':
      return { value: clip(text, 120) }
    default: {
      const v = clip(text, 80)
      return hasUrduScript(v) ? { value: v, value_ur: v } : { value: v }
    }
  }
}

// =====================================================================================================================
// Rule triage + multi-slot extraction (safety net under keywords.ts and the Intake agent)
// =====================================================================================================================

export interface RuleSlot { key: string; value: string; value_ur?: string | null; value_num?: number | null; unit?: string | null; confidence: number }
export interface RuleTriage {
  intent: IntentKind | null
  category: PlaybookKey | null
  urgency: Urgency | null
  slots: RuleSlot[]
  matched: string[]
  place_text: string | null
}

const CATEGORY_RULES: { cat: PlaybookKey; re: RegExp }[] = [
  { cat: 'blood', re: /(khoon|blood)\s*(ki\s*)?(zaroorat|chahiye|chahye|darkar|required|needed|donor)|blood\s*group|\b(ab|a|b|o)\s*(\+|-|positive|negative)\s*(blood|khoon|chahiye)|خون\s*(کی\s*)?(ضرورت|چاہیے|درکار)|بلڈ\s*گروپ|ڈونر/i },
  // no bare 'گولی' / 'goli' here: it also means a bullet ('goli lagi' is a shooting, not a medicine search)
  { cat: 'medicine', re: /\b(dawa|dawai|dawaai|medicine|medicines|tablet|tablets|syrup|injection|capsule|nuskha|prescription|panadol|augmentin|insulin|lantus|vaccine|anti.?venom|antivenom|epipen|epinephrine|inhaler|ventolin|nitroglycerin|brufen|disprin|flagyl|ponstan|calpol|nebuli[sz]er)\b|دوا|دوائی|نسخہ|انجکشن|ٹیکہ|انسولین|ویکسین|شربت|سیرپ|کیپسول/i },
  { cat: 'accident', re: /\b(accident|aksident|eksident|hadsa|haadsa|hadisa|takkar|takar|tukkar|collision|crash|crashed|ulat\s*gay|overturn)\b|حادثہ|حادثے|ٹکر|ایکسیڈنٹ/i },
  { cat: 'fire', re: /\b(aag|ag\s+lag|fire|burning|jal\s*rah|jal\s*gay|dhuan|dhuwan|smoke|shola)\b|آگ|دھواں|جل\s*رہ/i },
  { cat: 'flood', re: /\b(selab|sailab|flood|flooding|pani\s*bhar|pani\s*bhar\s*gaya|doob|doob\s*gay|baarish\s*ka\s*pani)\b|سیلاب|پانی\s*بھر|ڈوب/i },
  { cat: 'food', re: /\b(khana|khaana|biryani|biriyani|pulao|deg|degain|degen|qorma|korma|salan|roti|food|leftover|lunch\s*box|meals?|plates|dawat|shaadi|walima|mehndi)\b|کھانا|بریانی|دیگ|پلاؤ|قورمہ|سالن|ولیمہ|شادی/i },
  { cat: 'safety', re: /\b(chor|chori|daku|dacoit|robbery|loot|mugging|snatch|harass|harassment|tang\s*kar|peecha|picha|stalk|ched|chhed|bachao|bachaao|help\s*me|attack|maar\s*rah|fight|larai|jhagra|goli|firing|kidnap|aghwa)\b|چور|ڈاکو|ہراس|بچاؤ|پیچھا|لڑائی|فائرنگ|اغوا/i },
  { cat: 'health', re: /\b(behosh|be\s*hosh|unconscious|bimar|beemar|sick|heart\s*attack|dil\s*ka\s*dora|dil\s*ka\s*daura|saans|breath|ulti|bukhar|fever|dengue|zehar|poison|delivery|dard|ambulance|chakkar|gir\s*gay|seizure|daura)\b|بے\s*ہوش|بیمار|دل\s*کا\s*دورہ|سانس|بخار|ایمبولینس/i },
  { cat: 'water', re: /\b(pani|paani|water|pipe|supply|tanker|nalka|gutter\s*ka\s*pani|ganda\s*pani|leak)\b|پانی|پائپ|ٹینکر/i },
  { cat: 'hazard', re: /\b(gutter|manhole|man\s*hole|dhakkan|khula\s*nala|taar|wire|bijli\s*ki\s*taar|darakht|tree\s*fell|gadha|khadda|pothole|sarak\s*toot|road\s*broken|short\s*circuit|current|karant)\b|گٹر|مین\s*ہول|تار|درخت|گڑھا/i },
]

const MED_NEED_RE = /\b(chahiye|chahiyen|chahye|chaheye|zaroorat|zarurat|darkar|need|needed|needs|required|require|requirement|urgent|urgently|looking|dhoond\w*|talash|mil\s*nahi|nahi?n?\s*mil|available|stock|buy|khareed\w*)\b|ضرورت|چاہیے|چاہئے|درکار|نہیں\s*مل|دستیاب|تلاش|خرید/i
const ACUTE_RE = /\b(gasping|can'?t\s*breathe|cannot\s*breathe|not\s*breathing|breathless|saans\s*(nahi?n?|ruk|phool|band|nahi?n?\s*aa)|behosh|be\s*hosh|unconscious|heart\s*attack|dil\s*ka\s*daura|dil\s*ka\s*dora|seizure|fits|bleeding|khoon\s*beh|lips\s*turning|turning\s*blue)\b|سانس\s*(نہیں|رک|بند|پھول)|بے\s*ہوش|دل\s*کا\s*دورہ|خون\s*بہ/i
const BLOOD_NEED_RE =/\b(chahiye|chahiyen|chahye|chaheye|zaroorat|zarurat|darkar|required|needed|need|urgent|urgently|donor|donors|units?|bags?|bottles?|botal|botlein|pints?)\b|ضرورت|چاہیے|چاہئے|درکار|ڈونر|بیگ|بوتل/i

/** Category from free text by keywords (null when nothing clear). Order = priority. */
export function ruleCategory(text: string): PlaybookKey | null {
  const t = normText(text)
  if (!t) return null
  // a blood group with a need / units word is a blood request even when the sentence also says "khoon beh raha"
  if (parseBloodGroupText(t) && BLOOD_NEED_RE.test(t)) return 'blood'
  for (const r of CATEGORY_RULES) if (r.re.test(t)) {
    // "inhaler khatam, saans nahi aa rahi" is a health emergency, not a pharmacy search: medicine needs a "need"
    // word and no acute symptom
    if (r.cat === 'medicine' && (ACUTE_RE.test(t) || !MED_NEED_RE.test(t))) continue
    // "khoon beh raha" is bleeding (accident / health), not a blood request
    if (r.cat === 'blood' && /beh\s*rah|bah\s*rah|nikal\s*rah|بہہ|بہ\s*رہا/.test(t)) continue
    // "pani" inside a flood / fire sentence is not a water-supply report
    return r.cat
  }
  return null
}

const COUNT = '(\\d+|ek|aik|do|teen|tin|char|chaar|panch|paanch|one|two|three|four|five|ایک|دو|تین|چار|پانچ)'
const PEOPLE = '(?:\\s*(?:log|logon|loag|afraad|afrad|admi|aadmi|bande|banday|bandy|persons?|people|men|women|bachay|bache|افراد|لوگ|آدمی|بندے|بچے))?'
const FOOD_WORDS: [RegExp, string, string][] = [
  [/biryani|biriyani|بریانی/, 'biryani', 'بریانی'],
  [/pulao|pulav|پلاؤ/, 'pulao', 'پلاؤ'],
  [/qorma|korma|قورمہ/, 'qorma', 'قورمہ'],
  [/salan|curry|سالن/, 'curry', 'سالن'],
  [/\broti|naan|chapati|روٹی|نان/, 'bread', 'روٹی'],
  [/chawal|\brice|چاول/, 'rice', 'چاول'],
  [/\bdaal|\bdal\b|دال/, 'daal', 'دال'],
  [/halwa|kheer|meetha|zarda|sweet|حلوہ|کھیر|زردہ|میٹھا/, 'sweets', 'میٹھا'],
  [/sandwich/, 'sandwiches', 'سینڈوچ'],
  [/lunch\s*box/, 'lunch boxes', 'لنچ باکس'],
]

function countOf(s: string): number | null {
  return parseCount(s)
}

/**
 * Pull every slot a single utterance clearly states, e.g. "Expressway pe accident, 2 log behosh, khoon beh raha hai"
 * -> injured_count 2, conscious no, heavy_bleeding yes. Conservative: only patterns that are hard to misread.
 */
export function extractRuleSlots(text: string, category: PlaybookKey | null, baseMs: number): RuleSlot[] {
  const t = normText(text)
  if (!t) return []
  const out: RuleSlot[] = []
  const put = (key: string, value: string, extra: Partial<RuleSlot> = {}) => {
    if (!out.some((o) => o.key === key)) out.push({ key, value, confidence: 0.85, ...extra })
  }
  const cat = category
  const medical = cat === 'accident' || cat === 'health' || cat === 'fire' || cat === null

  // ---- injured / unconscious counts
  const hurt = new RegExp(`${COUNT}${PEOPLE}\\s*(?:bhi\\s*)?(zakhmi|zakhmee|injured|hurt|ghayal|behosh|be\\s*hosh|beyhosh|unconscious|زخمی|بے\\s*ہوش|بےہوش)`, 'i').exec(t)
  if (hurt && medical) {
    const n = countOf(hurt[1])
    if (n !== null) {
      if (cat === 'health') put('people_affected', String(n), { value_num: n, unit: 'persons' })
      else put('injured_count', String(n), { value_num: n, unit: 'persons' })
    }
  }
  if (/\b(behosh|be\s*hosh|beyhosh|bayhosh|unconscious|not\s*conscious|hosh\s*mein\s*nahi?n?)\b|بے\s*ہوش|بےہوش|ہوش\s*میں\s*نہیں/.test(t) && medical) {
    put('conscious', 'no', { value_ur: NO_UR })
  } else if (/\b(hosh\s*mein\s*(hai|hain|he)|conscious)\b|ہوش\s*میں\s*(ہے|ہیں)/.test(t) && medical) {
    put('conscious', 'yes', { value_ur: YES_UR })
  }
  if (/\b(khoon|khun|blood)\s*(bohat\s*|bahut\s*|zyada\s*)?(beh|bah|behe|nikal|ja|reh)\s*(raha|rahi|rahe|gaya|gya)|bleeding|خون\s*(بہہ|بہ|نکل|جا)/.test(t) && medical) {
    put('heavy_bleeding', 'yes', { value_ur: YES_UR })
  }
  if (/\b(saans\s*nahi?n?|saans\s*nahi?n?\s*le|not\s*breathing|saans\s*band)\b|سانس\s*نہیں|سانس\s*بند/.test(t) && medical) {
    put('breathing', 'no', { value_ur: NO_UR })
  }

  // ---- accident
  const veh = new RegExp(`${COUNT}\\s*(gaari|gaariyan|gariyan|gaarian|gadiyan|gadi|gaariyon|cars?|vehicles?|motorcycles?|bikes?|truck|trucks|گاڑی|گاڑیاں|گاڑیوں)`, 'i').exec(t)
  if (veh && (cat === 'accident' || cat === null)) {
    const n = countOf(veh[1])
    if (n !== null) put('vehicles_count', String(n), { value_num: n })
  }
  if (/\b(rasta|raasta|road|sarak|sadak)\s*(bhi\s*)?(band|block|blocked)|road\s*blocked|traffic\s*jam|راستہ\s*بند|سڑک\s*بند/.test(t)) {
    put('road_blocked', 'yes', { value_ur: YES_UR })
  }

  // ---- fire / flood: trapped / stranded
  const trapped = new RegExp(`${COUNT}${PEOPLE}\\s*(?:andar\\s*)?(phans|phas|trapped|پھنس)`, 'i').exec(t)
  const trappedKey = cat === 'flood' ? 'people_stranded' : 'people_trapped'
  if (trapped && (cat === 'fire' || cat === 'flood' || cat === null)) {
    const n = countOf(trapped[1])
    if (n !== null) put(trappedKey, String(n), { value_num: n, unit: 'persons' })
  } else if (/\b(phans|phas)(a|e|i|ay)\s*(hua|hue|huey|hui|hain|hai|gaye|gay)|\btrapped\b|stranded|پھنس/.test(t) && (cat === 'fire' || cat === 'flood')) {
    put(trappedKey, 'yes', { value_ur: YES_UR })
  }
  if (/\b(phail|phel|pheil)\s*(rahi|raha|gayi)|spreading|پھیل\s*(رہی|گئی)/.test(t) && (cat === 'fire' || cat === null)) put('spreading', 'yes', { value_ur: YES_UR })
  if (/\b(cylinder|silinder|cylinders)\b|سلنڈر/.test(t) && (cat === 'fire' || cat === null)) put('gas_cylinders', 'yes', { value_ur: YES_UR })
  if (/\b(water\s*rising|pani\s*barh\s*raha|pani\s*badh\s*raha)\b|پانی\s*بڑھ/.test(t) && cat === 'flood') put('water_rising', 'yes', { value_ur: YES_UR })

  // ---- safety
  if (cat === 'safety') {
    if (/\b(pistol|pistaul|bandook|banduq|gun|knife|chaku|chaqu|chhuri|churi|weapon|hathiyar|asla)\b|ہتھیار|پستول|بندوق|چاقو|چھری|اسلحہ/.test(t)) put('weapon', 'yes', { value_ur: YES_UR })
    if (/\b(abhi|right\s*now|happening\s*now|is\s*waqt|isi\s*waqt)\b|ابھی|اس\s*وقت/.test(t)) put('happening_now', 'yes', { value_ur: YES_UR })
    if (/\b(kal|yesterday|pehle|last\s*week|guzishta)\b|کل|پہلے/.test(t) && !out.some((o) => o.key === 'happening_now')) put('happening_now', 'no', { value_ur: NO_UR, confidence: 0.6 })
  }

  // ---- food
  if (cat === 'food') {
    const serv = new RegExp(`(\\d+(?:\\s*[-–]\\s*\\d+)?)\\s*(?:se\\s*\\d+\\s*)?(log|logon|logo|logoon|afraad|afrad|persons?|people|bandon|bando|admi|aadmi|guests?|mehman|mehmanon|plates?|boxes|packets|dabbe|servings?|لوگ|لوگوں|افراد|بندوں|مہمان)`, 'i').exec(t)
    if (serv) {
      const n = parseCount(serv[1])
      if (n !== null && n > 0) put('servings', String(n), { value_num: n, unit: 'persons' })
    } else {
      const wordServ = /\b(bees|tees|chalees|pachas|pachaas|saath|sattar|assi|sau|do\s*sau|dedh\s*sau)\s*(log|logon|afraad|admi|bandon)\b/.exec(t)
      if (wordServ) {
        const n = parseCount(wordServ[1])
        if (n) put('servings', String(n), { value_num: n, unit: 'persons' })
      }
    }
    for (const [re, en, ur] of FOOD_WORDS) {
      if (re.test(t)) {
        put('food_type', en, { value_ur: ur, confidence: 0.8 })
        break
      }
    }
    if (!out.some((o) => o.key === 'food_type') && /\b(khana|khaana|food|meals?)\b|کھانا/.test(t)) {
      put('food_type', 'cooked food', { value_ur: 'پکا ہوا کھانا', confidence: 0.7 })
    }
    // "6 ghante tak theek rahega" / "raat 10 baje tak" -> safe_for (needs a 'stays good' marker or 'tak')
    if (/\b(tak|theek|thik|fresh|safe|kharab|chalega|chalay|rahega|rahe\s*ga|good|until|till)\b|تک|ٹھیک|خراب|چلے/.test(t)) {
      const d = parseDuration(t)
      if (d && !/\b(pehle|ago|pahle)\b|پہلے/.test(t)) {
        const l = durationLabel(d.minutes)
        put('safe_for', l.roman, { value_ur: l.ur })
      } else if (parseClockTime(t, baseMs) && /\b(tak|until|till)\b|تک/.test(t)) {
        const m = /([^,.۔]*?\b(?:tak|until|till)\b|[^,.۔]*?تک)/.exec(t)
        put('safe_for', clip(m?.[1] ?? t, 50))
      }
    }
    if (/\b(utha\s*lein|utha\s*len|pick\s*up|pickup|le\s*jayen|le\s*jaein)\b|اٹھا\s*لیں|لے\s*جائیں/.test(t) && parseClockTime(t, baseMs)) {
      put('pickup_window', clip(t, 60))
    }
  }

  // ---- water
  if (cat === 'water') {
    if (/\b(pani\s*(band|nahi?n?\s*aa)|no\s*water|supply\s*band|supply\s*nahi)\b|پانی\s*(بند|نہیں\s*آ)/.test(t)) put('issue_type', 'no supply', { value_ur: 'پانی بند' })
    else if (/\b(ganda|gandla|gadla|dirty|badbu|kala\s*pani)\b|گندا|بدبو/.test(t)) put('issue_type', 'dirty water', { value_ur: 'گندا پانی' })
    else if (/\b(pipe\s*(phat|phut|toot|burst|leak)|leak|leakage)\b|پائپ\s*(پھٹ|ٹوٹ)/.test(t)) put('issue_type', 'burst pipe', { value_ur: 'پائپ پھٹا' })
    const hh = /(\d+)\s*(ghar|gharon|houses|homes|families|گھر|گھروں)/.exec(t)
    if (hh) put('households_affected', hh[1], { value_num: Number(hh[1]), unit: 'households' })
    const since = /((\d+|do|teen|char|ek)\s*(din|dino|hafte|days?|weeks?)\s*(se)?|kal\s*se|subah\s*se|parson\s*se)|(\d+\s*دن\s*سے|کل\s*سے|صبح\s*سے)/.exec(t)
    if (since) put('since_when', clip(since[0], 30))
  }

  // ---- hazard
  if (cat === 'hazard') {
    if (/\b(gutter|manhole|man\s*hole|dhakkan|nala)\b|گٹر|مین\s*ہول|ڈھکن/.test(t)) put('hazard_type', 'open manhole', { value_ur: 'کھلا گٹر' })
    else if (/\b(taar|wire|bijli|current|karant|short\s*circuit)\b|تار|بجلی|کرنٹ/.test(t)) put('hazard_type', 'live wire', { value_ur: 'بجلی کی تار' })
    else if (/\b(darakht|tree)\b|درخت/.test(t)) put('hazard_type', 'fallen tree', { value_ur: 'گرا ہوا درخت' })
    else if (/\b(gadha|khadda|pothole|sarak\s*toot|road\s*broken)\b|گڑھا|سڑک\s*ٹوٹ/.test(t)) put('hazard_type', 'broken road', { value_ur: 'ٹوٹی سڑک' })
    if (/\b(bachay|bache|bachon|children|kids|school)\b|بچے|بچوں|سکول/.test(t)) put('risk_children', 'yes', { value_ur: YES_UR, confidence: 0.7 })
  }

  // ---- health: what happened = the sentence itself
  if (cat === 'health' && t.split(' ').length >= 3) {
    put('what_happening', clip(text, 80), { value_ur: hasUrduScript(text) ? clip(text, 80) : null, confidence: 0.7 })
    const ppl = new RegExp(`${COUNT}${PEOPLE}\\s*(bimar|beemar|sick|mutasir|affected|بیمار|متاثر)`, 'i').exec(t)
    if (ppl) {
      const n = countOf(ppl[1])
      if (n !== null) put('people_affected', String(n), { value_num: n, unit: 'persons' })
    }
  }

  // ---- blood
  if (cat === 'blood' || cat === null) {
    const g = parseBloodGroupText(t)
    if (g && (cat === 'blood' || /khoon|blood|خون|بلڈ/.test(t))) put('blood_group', g)
    const u = /(\d+|ek|do|teen|char|one|two|three|ایک|دو|تین|چار)\s*(bottle|bottles|botal|botlein|bags?|units?|pints?|بوتل|بوتلیں|بیگ|بیگز|یونٹ)/i.exec(t)
    if (u && (cat === 'blood' || /khoon|blood|خون/.test(t))) {
      const n = countOf(u[1])
      if (n) put('units', String(n), { value_num: n, unit: 'units' })
    }
    const hosp = /\b(pims|polyclinic|poly\s*clinic|shifa|holy\s*family|benazir|bbh|cmh|kulsoom|maroof|ali\s*medical|quaid.e.azam|aims|nori|federal\s*government)\b/.exec(t)
    if (hosp && cat === 'blood') put('hospital', hosp[1].toUpperCase() === 'PIMS' ? 'PIMS' : hosp[1].replace(/\b\w/g, (c) => c.toUpperCase()))
  }

  return out
}

const GENERIC_PLACE_WORDS = new Set(['ghar', 'gali', 'mohalla', 'mohalle', 'ilaqe', 'ilaaqe', 'ilaqa', 'hall', 'shaadi', 'yahan',
  'wahan', 'road', 'sarak', 'raste', 'rasta', 'school', 'office', 'dukaan', 'room', 'kamre', 'kamra', 'building', 'market', 'bazar',
  'bazaar', 'house', 'home', 'street', 'area', 'city', 'shehar', 'hamare', 'mere', 'meri', 'hamari', 'apne', 'apni'])

const GENERIC_PLACE_EXTRA = new Set(['wedding', 'marriage', 'marquee', 'banquet', 'function', 'shadi', 'hal', 'the', 'a', 'an', 'our',
  'my', 'at', 'in', 'on', 'near', 'nearby', 'here', 'there', 'this', 'that', 'place', 'jagah', 'islamabad', 'rawalpindi', 'pindi',
  'pakistan', 'isb', 'rwp', 'ke', 'k', 'kay', 'paas', 'pass', 'qareeb', 'samne', 'peeche', 'andar', 'bahar', 'mein', 'main', 'me',
  'par', 'pe', 'pr', 'se', 'tak', 'wala', 'wali', 'wale', 'hamara', 'mera', 'apna', 'apne', 'apni', 'ka', 'ki',
  // a bare street / house number names nothing without its area ("gali number 5" exists in every sector)
  'number', 'no', 'num', 'nambar', 'nmbr', 'block', 'street', 'lane', 'plot', 'flat', 'makan', 'apartment', 'mohalle', 'gali'])
const GENERIC_PLACE_UR = new Set(['شادی', 'ہال', 'گھر', 'گلی', 'محلہ', 'محلے', 'یہاں', 'وہاں', 'سڑک', 'بازار', 'مارکیٹ', 'دکان', 'سکول',
  'دفتر', 'علاقہ', 'علاقے', 'نمبر', 'بلاک', 'مکان', 'ہمارے', 'میرے', 'ہماری', 'میری', 'ہمارا', 'میرا', 'اپنے', 'اپنی', 'کے', 'کی', 'کا', 'پاس', 'قریب', 'سامنے',
  'میں', 'پر', 'پہ', 'سے', 'تک', 'والا', 'والی', 'والے', 'اسلام', 'آباد', 'اسلام آباد', 'راولپنڈی', 'پنڈی', 'جگہ'])

/**
 * True when a "place" names nothing a map can find: "shaadi hall", "mere ghar ke paas", "gali mein", "یہاں".
 * Such words keep the current report point (demo pin / GPS) instead of geocoding to a random hall somewhere.
 * A sector code (I-8, G-9/4) or any proper name ("Murree Road", "Faisal Masjid") is specific.
 */
export function isGenericPlace(text: string | null | undefined): boolean {
  const raw = String(text ?? '').trim()
  if (!raw) return true
  if (/\b[D-Id-i]\s*-?\s*\d{1,2}\b|(آئی|جی|ایف|ایچ|ای|ڈی)\s*-?\s*[0-9۰-۹]{1,2}/.test(raw)) return false
  const toks = normText(raw).replace(/[.,!?؟۔،:;()\-/]+/g, ' ').split(/\s+/).filter(Boolean)
  if (!toks.length) return true
  return toks.every((w) => GENERIC_PLACE_WORDS.has(w) || GENERIC_PLACE_EXTRA.has(w) || GENERIC_PLACE_UR.has(w) || ROMAN_MARKERS.has(w) || /^\d+$/.test(w))
}

/** Place mentioned in the utterance: "... Faisal Masjid gate 2 ke paas" -> "Faisal Masjid gate 2". Very conservative. */
export function rulePlaceText(text: string): string | null {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const sector = /\b([D-I])\s*-\s*(\d{1,2})(?:\s*\/\s*(\d))?(\s*markaz)?\b|\b([D-I])(\d{1,2})(\s*markaz)\b/i.exec(raw)
  if (sector) {
    const letter = (sector[1] ?? sector[5]).toUpperCase()
    const num = sector[2] ?? sector[6]
    const markaz = sector[4] ?? sector[7]
    return `${letter}-${num}${sector[3] ? '/' + sector[3] : ''}${markaz ? ' Markaz' : ''}`
  }
  const roman = /([A-Za-z0-9][A-Za-z0-9\-/ ]{1,40}?)\s+(ke\s+paas|ke\s+pass|k\s+paas|ke\s+qareeb|ke\s+samne|ke\s+samnay|ke\s+peeche|mein|par|pe|pr)\b/i.exec(raw)
  if (roman) {
    const cand = roman[1].trim()
    // a proper noun (typed or transcribed with capitals), not a filler subject ("shaadi hall mein", "mere ghar mein")
    if (!/[A-Z]/.test(cand)) return null
    if (cand.split(/\s+/).length > 5) return null
    const toks = cand.toLowerCase().split(/\s+/)
    if (toks.every((w) => ROMAN_MARKERS.has(w) || GENERIC_PLACE_WORDS.has(w))) return null
    if (/^(accident|aag|khana|pani|log|ek|do|teen|main|mera|meri|hamara|hamari|is|us)\b/i.test(cand)) return null
    return cand
  }
  return null
}

const LIFE_RISK_RE = /\b(trapped|pinned|stuck\s+under|buried|drowning|collapsed|landslid\w*|not\s+breathing|dab\s*gay\w*|dab\s*gai|phans\s*gay\w*|phas\s*gay\w*|doob\s*rah\w*|saans\s*nahi?n?|behosh|be\s*hosh|chhat\s*gir|chat\s*gir|imarat\s*gir|building\s*gir)\b|دب\s*گئے|پھنس\s*گئے|ڈوب\s*رہے|چھت\s*گر|عمارت\s*گر|سانس\s*نہیں|بے\s*ہوش/i

/** Rule triage of one utterance: category, urgency, slots, place. Instant, no AI. */
export function ruleTriage(text: string, known: PlaybookKey | null, baseMs: number): RuleTriage {
  const found = ruleCategory(text)
  const category = known ?? found
  const slots = extractRuleSlots(text, category, baseMs)
  const attrs: Record<string, string> = {}
  for (const s of slots) attrs[s.key] = s.value
  let urgency: Urgency | null = null
  if (isCategory(category)) {
    urgency = urgencyFloor(category, attrs)
    if (category === 'food') urgency = 'low'
    else if (urgency === 'low') urgency = 'medium'
    // life at risk right now (trapped, pinned under rubble, drowning, collapse) -> critical (dispatch-first, no AI wait)
    if (category !== 'food' && LIFE_RISK_RE.test(normText(text))) urgency = 'critical'
  }
  let intent: IntentKind | null = null
  if (category === 'blood') intent = 'blood'
  else if (category === 'medicine') intent = 'medicine'
  else if (category) intent = 'report'
  return { intent, category, urgency, slots, matched: found ? [found] : [], place_text: rulePlaceText(text) }
}

// =====================================================================================================================
// Language
// =====================================================================================================================

const ROMAN_MARKERS = new Set(('hai hain ho nahi nahin nai kya kia mein main mai ka ki ke ko se aur raha rahi rahe gaya gayi gai hua hui ' +
  'log logon khana pani aag bhai ji haan han theek thik kitne kitni kab yahan wahan abhi madad bachao ghante ghanta baje tak jaldi ' +
  'kar karo karein karen batayein hoga hogi wala wali woh yeh ye mera meri mere hamara hamari koi kuch bohat bahut zyada ' +
  'gaariyan gaari zakhmi behosh khoon beh phansa phail chahiye dawa dawai shukriya acha accha').split(' '))
const ENGLISH_MARKERS = new Set(('the is are was were there have has had a an of in on at to for from with and or but this that it ' +
  'people person hours hour food fire accident please help near my i we you he she they someone injured bleeding how what ' +
  'where when can could would will need needed stay fresh trapped spreading blocked road car cars yes no').split(' '))

/**
 * Language of one utterance. Urdu script -> 'ur'. Roman Urdu -> 'roman'. English only for a clear English sentence
 * (>= 3 words, mostly English markers); single borrowed words ("accident", "ambulance") never switch. Voice: roman = ur.
 */
export function detectLang(text: string, prev: SpokenLang, voice: boolean): SpokenLang {
  const raw = String(text ?? '')
  if (!raw.trim()) return prev
  const urduChars = (raw.match(/[؀-ۿ]/g) ?? []).length
  const latinChars = (raw.match(/[A-Za-z]/g) ?? []).length
  if (urduChars > 0 && urduChars >= latinChars * 0.5) return 'ur'
  const words = normText(raw).replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean)
  if (!words.length) return prev
  let roman = 0
  let english = 0
  for (const w of words) {
    if (ROMAN_MARKERS.has(w)) roman++
    if (ENGLISH_MARKERS.has(w)) english++
  }
  let lang: SpokenLang = prev
  if (roman >= 1 && roman >= english * 0.6) lang = 'roman'
  else if (words.length >= 3 && english >= 2 && english > roman) lang = 'en'
  else if (roman >= 1) lang = 'roman'
  if (voice && lang === 'roman') return 'ur'
  return lang
}

/** Pick the text of a trilingual message for a spoken language. */
export function pick(m: { ur: string; en: string; roman: string }, lang: SpokenLang): string {
  return lang === 'en' ? m.en : lang === 'roman' ? m.roman : m.ur
}

// =====================================================================================================================
// Next step (code, not AI)
// =====================================================================================================================

export type NextStep =
  | { kind: 'ask_category' }
  | { kind: 'ask'; key: string; critical: boolean }
  | { kind: 'confirm' }
  | { kind: 'submit' }
  | { kind: 'module_submit'; module: 'blood' | 'medicine' }
  | { kind: 'done' }

/**
 * Required slots still missing, in playbook order, applying the §5.4 rules:
 * location is never asked when a point is known; food never asks pickup_window (pickup_until defaults to
 * safe_until) and asks food_type only when the category came from a tile with no description.
 */
export function missingRequired(s: ConversationState, hasPoint: boolean): string[] {
  const cat = s.category
  if (!cat) return []
  return requiredSlots(cat).filter((k) => {
    if (isKnown(s, k)) return false
    if (k === 'location') return !hasPoint
    if (cat === 'food' && k === 'pickup_window') return false
    if (cat === 'food' && k === 'food_type') return s.category_source === 'tile' && !s.first_text
    return true
  })
}

/** Critical extras still missing (asked after dispatch, in order). */
export function missingExtras(s: ConversationState): string[] {
  const cat = s.category
  if (!cat) return []
  return (CRITICAL_EXTRAS[cat] ?? []).filter((k) => !isKnown(s, k))
}

/** Questions still allowed (<= 3 per report). */
export function questionsLeft(s: ConversationState): number {
  return Math.max(0, MAX_FOLLOWUP_QUESTIONS - s.asked.length)
}

export function nextStep(s: ConversationState, hasPoint: boolean): NextStep {
  const cat = s.category
  if (!cat) return { kind: 'ask_category' }
  const left = questionsLeft(s)
  const notAsked = (k: string) => !s.asked.includes(k)

  if (cat === 'sos') {
    if (s.dispatched && !isKnown(s, 'safe_to_talk') && notAsked('safe_to_talk')) return { kind: 'ask', key: 'safe_to_talk', critical: true }
    return { kind: 'done' }
  }

  if (cat === 'blood' || cat === 'medicine') {
    const created = cat === 'blood' ? s.blood_request_id : s.medicine_request_id
    if (created) return { kind: 'done' }
    const miss = missingRequired(s, true).filter(notAsked)
    if (miss.length && left > 0) return { kind: 'ask', key: miss[0], critical: false }
    return { kind: 'module_submit', module: cat }
  }

  const critical = isCritical(s)
  const candidates = missingRequired(s, hasPoint).filter(notAsked)
  if (critical) candidates.push(...missingExtras(s).filter(notAsked).filter((k) => !candidates.includes(k)))
  if (candidates.length && left > 0) return { kind: 'ask', key: candidates[0], critical }

  if (critical) return s.report_id ? { kind: 'done' } : { kind: 'submit' }
  if (s.stage === 'submitted' || s.stage === 'done') return { kind: 'done' }
  return { kind: 'confirm' }
}

/** Record that a question was asked (counts toward the 3-question cap; never re-asked). */
export function markAsked(s: ConversationState, key: string): void {
  if (!s.asked.includes(key)) s.asked.push(key)
  s.pending = key
}

/** Store a slot value (overwrite allowed only for the pending key or a stronger source). */
export function setSlot(s: ConversationState, a: AttributeInput, atIso: string, o: { overwrite?: boolean } = {}): boolean {
  const key = a.key
  if (!key) return false
  const cur = s.slots[key]
  if (cur && !o.overwrite) {
    // never replace a real answer with 'unknown'; replace 'unknown' with a real answer
    if (cur.value !== UNKNOWN_VALUE) return false
    if (a.value === UNKNOWN_VALUE) return false
  }
  if (cur && cur.value === a.value) return false
  s.slots[key] = a
  s.slot_at[key] = atIso
  if (key === 'safe_to_talk' && a.value === 'no') s.silent = true
  if (key === 'safe_to_talk' && a.value === 'yes') s.silent = false
  return true
}

/** Slots set but not yet written to report_attributes. */
export function unwrittenSlots(s: ConversationState): AttributeInput[] {
  return Object.values(s.slots).filter((a) => a && a.key !== 'location' && s.written[a.key] !== a.value)
}

export function markWritten(s: ConversationState, attrs: AttributeInput[]): void {
  for (const a of attrs) s.written[a.key] = a.value
}

// =====================================================================================================================
// Spoken summaries
// =====================================================================================================================

function valueIn(a: AttributeInput | undefined, lang: SpokenLang): string {
  if (!a) return ''
  const v = a.value
  if (v === 'yes') return lang === 'en' ? 'yes' : lang === 'roman' ? 'haan' : YES_UR
  if (v === 'no') return lang === 'en' ? 'no' : lang === 'roman' ? 'nahi' : NO_UR
  if (v === UNKNOWN_VALUE) return lang === 'en' ? 'not known' : lang === 'roman' ? 'maloom nahi' : UNKNOWN_UR
  if (lang === 'ur' && a.value_ur) return a.value_ur
  if (lang !== 'ur' && a.value && hasUrduScript(a.value) && !a.value_ur) return a.value
  return v
}

function durationIn(a: AttributeInput | undefined, lang: SpokenLang): string | null {
  if (!a || a.value === UNKNOWN_VALUE) return null
  const d = parseDuration(a.value) ?? (a.value_ur ? parseDuration(a.value_ur) : null)
  if (d) {
    const l = durationLabel(d.minutes)
    return lang === 'en' ? l.en : lang === 'roman' ? l.roman : l.ur
  }
  return valueIn(a, lang)
}

/** One-line description of the report, used in the confirm-once question and as the draft summary. */
export function describe(s: ConversationState, place: string | null): { ur: string; en: string; roman: string } {
  const cat = s.category ?? 'other'
  const sl = s.slots
  if (cat === 'food') {
    const n = sl.servings && sl.servings.value !== UNKNOWN_VALUE ? sl.servings.value : null
    const d = { ur: durationIn(sl.safe_for, 'ur'), en: durationIn(sl.safe_for, 'en'), roman: durationIn(sl.safe_for, 'roman') }
    const ur = [n ? `${n} لوگوں کا کھانا` : 'بچا ہوا کھانا', d.ur ? `${d.ur} تک ٹھیک` : '', place ?? ''].filter(Boolean).join('، ')
    const en = [n ? `food for ${n} people` : 'surplus food', d.en ? `fresh for ${d.en}` : '', place ? `at ${place}` : ''].filter(Boolean).join(', ')
    const roman = [n ? `${n} logon ka khana` : 'bacha hua khana', d.roman ? `${d.roman} tak theek` : '', place ?? ''].filter(Boolean).join(', ')
    return { ur, en, roman }
  }
  const label = CATEGORY_SPOKEN[cat] ?? CATEGORY_SPOKEN.other
  const facts = Object.values(sl)
    .filter((a) => a && a.key !== 'location' && a.value !== UNKNOWN_VALUE && ATTRIBUTE_KEYS[a.key])
    .slice(0, 3)
  const f = (lang: SpokenLang) => facts.map((a) => {
    const spec = ATTRIBUTE_KEYS[a.key]
    const lab = lang === 'ur' ? spec.label_ur : spec.label_en
    return `${lang === 'en' ? lab.toLowerCase() : lab} ${valueIn(a, lang)}`.trim()
  })
  const ur = [label.ur, ...f('ur'), place ?? ''].filter(Boolean).join('، ')
  const en = [label.en, ...f('en'), place ? `at ${place}` : ''].filter(Boolean).join(', ')
  const roman = [label.roman, ...f('roman'), place ?? ''].filter(Boolean).join(', ')
  return { ur, en, roman }
}

/** "To main yeh report kar raha hoon: ... Theek hai?" (§2.4 confirm once). */
export function confirmQuestion(s: ConversationState, place: string | null): { ur: string; en: string; roman: string } {
  const d = describe(s, place)
  return {
    ur: `تو میں یہ رپورٹ کر رہا ہوں: ${d.ur}۔ ٹھیک ہے؟`,
    en: `So I am reporting: ${d.en}. Is that right?`,
    roman: `To main yeh report kar raha hoon: ${d.roman}. Theek hai?`,
  }
}

/** English / Urdu title for a report made from the conversation (used when the pipeline needs a draft title). */
export function draftTitle(s: ConversationState): { en: string; ur: string } {
  const cat = s.category ?? 'other'
  const label = CATEGORY_SPOKEN[cat] ?? CATEGORY_SPOKEN.other
  if (cat === 'food') {
    const n = s.slots.servings?.value
    const ft = s.slots.food_type?.value
    return {
      en: `Surplus food${ft && ft !== UNKNOWN_VALUE ? `: ${ft}` : ''}${n && n !== UNKNOWN_VALUE ? `, ${n} servings` : ''}`,
      ur: `اضافی کھانا${n && n !== UNKNOWN_VALUE ? `، ${n} افراد کے لیے` : ''}`,
    }
  }
  const en = label.en.charAt(0).toUpperCase() + label.en.slice(1)
  return { en, ur: label.ur }
}
