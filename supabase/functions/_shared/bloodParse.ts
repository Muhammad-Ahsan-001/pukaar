// Qatra request parsing (docs/CONTRACT-PUKAAR.md §8.1; spec §4 "Qatra"). Owner: W8.
// A pasted WhatsApp forward, a voice-note transcript or Hamdard's raw text becomes request fields:
//   1. code first (always, instant, no network): blood group, units, component, known twin-city hospitals,
//      Pakistani mobile number, "needed by" phrase;
//   2. AI (MODELS.extract, strict JSON) only for what code could not find; it never decides compatibility,
//      eligibility or fraud and never returns phone numbers (the phone is read by code only);
//   3. fraud flags (./blood.ts) and the list of missing fields.
// AI failure (quota, timeout, bad output) never fails a parse: the code result is returned with ai_status set.
import { structured } from './aiCore.ts'
import { fraudFlags, isBloodGroup, parseBloodGroup } from './blood.ts'
import type { BloodComponent, BloodGroup } from './contract.ts'
import { normalizePkPhone } from './phone.ts'
import { parseSafeFor, pkNow } from './time.ts'

export type AiParseStatus = 'ok' | 'skipped' | 'failed' | 'quota'

export interface ParsedBlood {
  blood_group: BloodGroup | null
  units: number | null
  component: BloodComponent | null
  hospital_name: string | null
  needed_by_text: string | null
  /** UTC ISO computed in Pakistan time from needed_by_text */
  needed_by: string | null
  /** E.164; read by code only, never by the AI */
  contact_phone: string | null
  fraud_flags: string[]
  missing: string[]
  /** fields the AI filled (shown as "AI-assessed") */
  ai_fields: string[]
  ai_status: AiParseStatus
  model: string | null
  ms: number
}

// ---------------------------------------------------------------- known hospitals (Islamabad / Rawalpindi)
// Canonical names + spoken / written aliases. Coordinates are approximate and used only when no registered org
// matches and Nominatim finds nothing (geocoding comes first).
export interface KnownHospital { name: string; aliases: string[]; lat: number | null; lng: number | null }

export const KNOWN_HOSPITALS: KnownHospital[] = [
  { name: 'PIMS Hospital, Islamabad', aliases: ['pims', 'p.i.m.s', 'pakistan institute of medical sciences', 'پمز'], lat: 33.7023, lng: 73.0525 },
  { name: 'Polyclinic Hospital, Islamabad', aliases: ['polyclinic', 'poly clinic', 'fgpc', 'federal government polyclinic', 'پولی کلینک'], lat: 33.7204, lng: 73.0847 },
  { name: 'Shifa International Hospital, Islamabad', aliases: ['shifa international', 'shifa hospital', 'shifa', 'شفا'], lat: 33.6752, lng: 73.0663 },
  { name: 'Holy Family Hospital, Rawalpindi', aliases: ['holy family', 'hfh', 'ہولی فیملی'], lat: 33.6409, lng: 73.0746 },
  { name: 'Benazir Bhutto Hospital, Rawalpindi', aliases: ['benazir bhutto hospital', 'benazir bhutto', 'bbh', 'rawalpindi general hospital', 'بینظیر بھٹو', 'بے نظیر بھٹو'], lat: 33.629, lng: 73.0706 },
  { name: 'CMH Rawalpindi', aliases: ['cmh', 'combined military hospital', 'سی ایم ایچ'], lat: 33.5878, lng: 73.051 },
  { name: 'Rawalpindi Institute of Cardiology', aliases: ['rawalpindi institute of cardiology', 'ric', 'آر آئی سی'], lat: 33.6213, lng: 73.0754 },
  { name: 'Maroof International Hospital, Islamabad', aliases: ['maroof international', 'maroof hospital', 'maroof', 'معروف'], lat: 33.696, lng: 73.0124 },
  { name: 'Kulsum International Hospital, Islamabad', aliases: ['kulsum', 'کلثوم'], lat: null, lng: null },
  { name: 'Ali Medical Centre, Islamabad', aliases: ['ali medical'], lat: null, lng: null },
  { name: 'Quaid-e-Azam International Hospital, Islamabad', aliases: ['quaid-e-azam international', 'qih', 'quaid e azam international'], lat: null, lng: null },
  { name: 'Fauji Foundation Hospital, Rawalpindi', aliases: ['fauji foundation', 'ffh', 'فوجی فاؤنڈیشن'], lat: null, lng: null },
]

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Known hospital mentioned in the text (aliases; Latin aliases need word boundaries). */
export function knownHospitalIn(text: string): KnownHospital | null {
  const t = ` ${String(text ?? '').toLowerCase()} `
  for (const h of KNOWN_HOSPITALS) {
    for (const a of h.aliases) {
      if (/[؀-ۿ]/.test(a)) {
        if (t.includes(a)) return h
      } else if (new RegExp(`(^|[^a-z0-9])${escapeRe(a)}([^a-z0-9]|$)`, 'i').test(t)) {
        return h
      }
    }
  }
  return null
}

/** Normalised hospital name for matching ('PIMS Hospital (Demo)' -> 'pims'). */
export function normHospitalName(s: string | null | undefined): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/\(demo\)|\bdemo\b/g, ' ')
    .replace(/\b(the|hospital|hosp|hospt|medical|complex|centre|center|international|islamabad|rawalpindi|pindi|isb|rwp|ward|emergency)\b/g, ' ')
    .replace(/ہسپتال|اسپتال|ہاسپٹل/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

// ---------------------------------------------------------------- code parsers

function asciiDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  ek: 1, aik: 1, do: 2, teen: 3, tin: 3, char: 4, chaar: 4, panch: 5, paanch: 5, chay: 6, chhe: 6, che: 6,
  'ایک': 1, 'دو': 2, 'تین': 3, 'چار': 4, 'پانچ': 5, 'چھ': 6,
}
const UNIT_WORDS = '(?:units?|bottles?|bottals?|botals?|bootals?|bags?|pints?|packs?|mega\\s*units?|بوتلیں|بوتل|بیگز|بیگ|یونٹس|یونٹ|پنٹ|تھیلے|تھیلی)'

/** Number of units / bottles / bags (1..20), or null. */
export function parseUnits(text: string): number | null {
  const t = asciiDigits(String(text ?? '').toLowerCase())
  const num = new RegExp(`(\\d{1,2})\\s*(?:x\\s*)?${UNIT_WORDS}`, 'i').exec(t)
  if (num) {
    const n = Number(num[1])
    if (n >= 1 && n <= 20) return n
  }
  const words = Object.keys(NUMBER_WORDS).map(escapeRe).join('|')
  const w = new RegExp(`(?:^|[^\\p{L}])(${words})\\s+${UNIT_WORDS}`, 'iu').exec(t)
  if (w) return NUMBER_WORDS[w[1].toLowerCase()] ?? null
  const x = /(?:^|\s)(?:x|×)\s*(\d{1,2})(?:\s|$)/i.exec(t)
  if (x) {
    const n = Number(x[1])
    if (n >= 1 && n <= 20) return n
  }
  return null
}

/** Blood component, or null (= whole blood unless said otherwise). */
export function parseComponent(text: string): BloodComponent | null {
  const t = String(text ?? '').toLowerCase()
  if (/platelet|mega\s*unit|\bplt\b|پلیٹ\s*لیٹ|پلیٹلیٹ|میگا/.test(t)) return 'platelets'
  if (/plasma|\bffp\b|پلازما/.test(t)) return 'plasma'
  if (/packed\s*(red\s*)?cells?|\bprbc\b|\bpcv\b|red\s*cells?|پیکڈ\s*سیل/.test(t)) return 'packed_cells'
  if (/whole\s*blood|فل\s*بلڈ/.test(t)) return 'whole_blood'
  return null
}

const PHONE_RUN = /(?:\+|00)?\d[\d\s.\-()]{8,16}\d/g

/** First valid Pakistani mobile number in the text (E.164), or null. Code only. */
export function parsePhone(text: string): string | null {
  const t = asciiDigits(String(text ?? ''))
  for (const m of t.match(PHONE_RUN) ?? []) {
    const p = normalizePkPhone(m)
    if (p) return p
  }
  return null
}

/** Remove phone-like runs before text goes to the AI. */
export function withoutPhones(text: string): string {
  return asciiDigits(String(text ?? '')).replace(PHONE_RUN, (m) => (m.replace(/\D/g, '').length >= 10 ? '[phone]' : m))
}

/** Hospital named in free text: a known alias, else "<Words> Hospital" / "<words> ہسپتال". */
export function parseHospital(text: string): string | null {
  const known = knownHospitalIn(text)
  if (known) return known.name
  const t = String(text ?? '')
  const en = /((?:[A-Z][\w.'&-]*\s+){0,4}[A-Z][\w.'&-]*)\s+(Hospital|Medical\s+Complex|Medical\s+Cent(?:er|re)|Medical\s+Institute|Clinic|Blood\s+Bank|Trust)\b/.exec(t)
  if (en) return `${en[1]} ${en[2]}`.replace(/\s+/g, ' ').trim().slice(0, 120)
  const lower = /\b(?:at|in|hospital:?)\s+((?:[a-z][\w.'-]*\s+){0,3}(?:hospital|medical complex|medical center|medical centre|clinic))\b/i.exec(t)
  if (lower) return lower[1].replace(/\s+/g, ' ').trim().slice(0, 120)
  const ur = /((?:[؀-ۿ]+\s+){1,3})(?:ہسپتال|اسپتال|ہاسپٹل)/.exec(t)
  if (ur) return `${ur[1].trim()} ہسپتال`.slice(0, 120)
  return null
}

const NEEDED_PATTERNS: RegExp[] = [
  /\b(?:within|in|agle|next)\s+\d{1,2}\s*(?:hours?|hrs?|ghante|ghanton|gante)\b/i,
  /\d{1,2}\s*(?:ghante|ghanton|gante)\s*(?:mein|me|tak|ke\s*andar)/i,
  /\b(?:aaj|aj)\s+(?:raat|rat|shaam|sham|dopahar|subah)\b/i,
  /\b(?:kal|tomorrow)\s+(?:subah|morning|dopahar|afternoon|shaam|evening|raat|night)\b/i,
  /\b(?:by\s+)?(?:tonight|this\s+evening|tomorrow\s+morning|tomorrow)\b/i,
  /\b(?:raat|subah|shaam|dopahar)\s+\d{1,2}\s*baje(?:\s*tak)?\b/i,
  /\b\d{1,2}\s*(?:am|pm)\b/i,
  /(?:آج\s*رات|کل\s*صبح|آج\s*شام|\d{1,2}\s*گھنٹ[ےوں]+)/,
  /\b(?:urgent|urgently|emergency|asap|foran|fori|fauran|abhi|jaldi|immediately|critical)\b/i,
  /(?:فوری|فوراً|ابھی|جلدی|ایمرجنسی)/,
]
const URGENT_RE = /^(?:urgent|urgently|emergency|asap|foran|fori|fauran|abhi|jaldi|immediately|critical|فوری|فوراً|ابھی|جلدی|ایمرجنسی)$/i

/** The "needed by" phrase as said, or null. */
export function parseNeededByText(text: string): string | null {
  const t = String(text ?? '')
  for (const re of NEEDED_PATTERNS) {
    const m = re.exec(t)
    if (m) return m[0].trim().slice(0, 60)
  }
  return null
}

/** UTC ISO of a "needed by" phrase computed in Pakistan time; urgent words = now + 2 h; null when unclear. */
export function neededByIso(text: string | null | undefined, nowMs: number = Date.now()): string | null {
  const t = String(text ?? '').trim()
  if (!t) return null
  if (URGENT_RE.test(t)) return new Date(nowMs + 2 * 3600_000).toISOString()
  const en = t.toLowerCase()
    .replace(/\btonight\b|\bthis evening\b/g, 'raat 10 baje tak')
    .replace(/\btomorrow morning\b/g, 'subah tak')
    .replace(/\bkal subah\b/g, 'subah tak')
    .replace(/\baa?j raat\b/g, 'raat 10 baje tak')
    .replace(/آج\s*رات/g, 'raat 10 baje tak')
    .replace(/کل\s*صبح/g, 'subah tak')
    .replace(/\b(within|in|agle|next)\s+(\d{1,2})\s*(hours?|hrs?)\b/g, '$2 hours')
  const r = parseSafeFor(en, nowMs)
  if (r) {
    const ms = Date.parse(r.iso)
    // a "needed by" more than 3 days out is not a real deadline
    if (Number.isFinite(ms) && ms > nowMs && ms - nowMs <= 3 * 86_400_000) return r.iso
  }
  if (/\btomorrow\b|\bkal\b/.test(en)) return new Date(nowMs + 24 * 3600_000).toISOString()
  if (/\b(urgent|emergency|foran|fori|abhi|jaldi|asap)\b|فوری|ابھی|جلدی/.test(en)) return new Date(nowMs + 2 * 3600_000).toISOString()
  return null
}

/** Everything code can read (no AI). */
export function parseBloodCode(rawText: string): Omit<ParsedBlood, 'fraud_flags' | 'missing' | 'ai_fields' | 'ai_status' | 'model' | 'ms'> {
  const text = String(rawText ?? '')
  const needed_by_text = parseNeededByText(text)
  return {
    blood_group: parseBloodGroup(text),
    units: parseUnits(text),
    component: parseComponent(text),
    hospital_name: parseHospital(text),
    needed_by_text,
    needed_by: neededByIso(needed_by_text),
    contact_phone: parsePhone(text),
  }
}

// ---------------------------------------------------------------- AI extraction (only for what code missed)

const AI_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['blood_group', 'units', 'component', 'hospital_name', 'needed_by_text', 'is_blood_request'],
  properties: {
    blood_group: { type: 'string', enum: ['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+', 'unknown'] },
    units: { type: ['integer', 'null'] },
    component: { type: ['string', 'null'], enum: ['whole_blood', 'packed_cells', 'platelets', 'plasma', null] },
    hospital_name: { type: ['string', 'null'] },
    needed_by_text: { type: ['string', 'null'] },
    is_blood_request: { type: 'boolean' },
  },
} as const

interface AiOut {
  blood_group: string
  units: number | null
  component: BloodComponent | null
  hospital_name: string | null
  needed_by_text: string | null
  is_blood_request: boolean
}

const AI_INSTRUCTIONS = `You read Pakistani blood-donation requests (pasted WhatsApp forwards, voice-note transcripts, Urdu script,
Roman Urdu or English) and return the request fields as JSON.
Rules:
- blood_group: only if the text states it ("B+ve", "O negative", "اے بی پازیٹو"); otherwise "unknown". Never guess.
- units: the number of bottles / bags / units / pints asked for (integer 1-20), else null.
- component: platelets ("mega unit", "platelets"), plasma, packed_cells ("packed cells", "PRBC"), whole_blood, else null.
- hospital_name: the hospital or blood bank as written, in Latin script when the text has it (e.g. "PIMS Hospital
  Islamabad", "Holy Family Hospital Rawalpindi"); include the city when written. Null when none is named.
- needed_by_text: the deadline phrase exactly as written ("aaj raat", "within 3 hours", "kal subah"), else null.
- is_blood_request: false when the text is not asking for blood at all.
- Never output phone numbers, bank or account details, names of patients or CNIC numbers.`

const AI_TIMEOUT_MS = 8000

/**
 * Full parse: code first, then AI for missing fields (when `useAi` and the text is long enough), then fraud flags and
 * missing fields. Never throws.
 */
export async function parseBloodRequest(rawText: string, o: { useAi?: boolean; nowMs?: number } = {}): Promise<ParsedBlood> {
  const t0 = Date.now()
  const nowMs = o.nowMs ?? Date.now()
  const text = String(rawText ?? '').slice(0, 4000)
  const code = parseBloodCode(text)
  const out: ParsedBlood = { ...code, fraud_flags: [], missing: [], ai_fields: [], ai_status: 'skipped', model: null, ms: 0 }
  if (code.needed_by_text) out.needed_by = neededByIso(code.needed_by_text, nowMs)

  const needsAi = !code.blood_group || !code.hospital_name || !code.units || !code.needed_by_text
  const words = text.split(/\s+/).filter(Boolean).length
  if (o.useAi !== false && needsAi && words >= 3) {
    try {
      const { value, meta } = await structured<AiOut>({
        task: 'qatra_parse',
        role: 'extract',
        instructions: `${AI_INSTRUCTIONS}\nCurrent time in Pakistan: ${pkNow(nowMs).label}.`,
        input: withoutPhones(text),
        schemaName: 'blood_request',
        schema: AI_SCHEMA as unknown as Record<string, unknown>,
        timeoutMs: AI_TIMEOUT_MS,
        maxOutputTokens: 400,
      })
      out.ai_status = 'ok'
      out.model = meta.model
      if (!out.blood_group && isBloodGroup(value.blood_group)) {
        out.blood_group = value.blood_group
        out.ai_fields.push('blood_group')
      }
      if (!out.units && Number.isInteger(value.units) && (value.units as number) >= 1 && (value.units as number) <= 20) {
        out.units = value.units
        out.ai_fields.push('units')
      }
      if (!out.component && value.component) {
        out.component = value.component
        out.ai_fields.push('component')
      }
      const hosp = typeof value.hospital_name === 'string' ? withoutPhones(value.hospital_name).replace(/\[phone\]/g, '').trim() : ''
      if (!out.hospital_name && hosp.length >= 3) {
        out.hospital_name = (knownHospitalIn(hosp)?.name ?? hosp).slice(0, 120)
        out.ai_fields.push('hospital_name')
      }
      if (!out.needed_by_text && value.needed_by_text) {
        out.needed_by_text = value.needed_by_text.slice(0, 60)
        out.needed_by = neededByIso(out.needed_by_text, nowMs)
        out.ai_fields.push('needed_by')
      }
    } catch (e) {
      const quota = (e as { code?: string })?.code === 'ai_quota'
      out.ai_status = quota ? 'quota' : 'failed'
      console.warn('[qatra] AI parse failed', e instanceof Error ? e.message : e)
    }
  }

  out.fraud_flags = fraudFlags({ rawText: text, hospital: out.hospital_name })
  if (!out.blood_group) out.missing.push('blood_group')
  if (!out.units) out.missing.push('units')
  if (!out.hospital_name) out.missing.push('hospital')
  if (!out.needed_by) out.missing.push('needed_by')
  out.ms = Date.now() - t0
  return out
}
