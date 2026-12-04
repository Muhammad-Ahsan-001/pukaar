// Mil Gayi medicine understanding (docs/CONTRACT-PUKAAR.md §4.2, §8.6). Owner: W9.
//   loadCatalog()            medicine_catalog rows (service role), cached per isolate for 10 min
//   matchCatalog(q, rows)    code-only fuzzy match (brand / alias / Urdu name / salt, strength + form aware)
//   bestMatch(...)           top match when it is confident enough (>= MATCH_THRESHOLD)
//   suggestCatalog(q, rows)  type-ahead list (confident matches, then prefix hits on brand / alias / salt)
//   sameSaltAlternatives()   rows with the SAME salt_key (never a different salt) — safety rule, code only
//   readPrescription(img)    vision: medicines on a prescription photo (AI; names only, no patient/doctor data)
//   extractMedicineText(t)   fast model: medicine name / strength / form / quantity from a free sentence (AI)
// Matching, alternatives and every rule are code; AI only turns photos / free speech into a medicine name.
import { structured } from './aiCore.ts'
import type { CatalogItem, MedicineForm } from './contract.ts'
import { adminClient } from './supabase.ts'
import { stripPhones } from './trace.ts'

export interface CatalogRow extends CatalogItem {
  salt_key: string
  aliases: string[]
  name_ur: string | null
  rx_required: boolean
}

export const MEDICINE_FORMS: MedicineForm[] = ['tablet', 'capsule', 'syrup', 'injection', 'inhaler', 'drops', 'cream', 'other']
export const MATCH_THRESHOLD = 0.7

export const ALTERNATIVES_DISCLAIMER = {
  en: 'Same salt, different brand. Confirm with your doctor or pharmacist before using it.',
  ur: 'ایک ہی سالٹ، دوسرا برانڈ۔ استعمال سے پہلے اپنے ڈاکٹر یا فارماسسٹ سے تصدیق کریں۔',
}

// ------------------------------------------------------------------------------------------- catalogue

const CATALOG_TTL_MS = 10 * 60 * 1000
let cache: { at: number; rows: CatalogRow[] } | null = null
let inflight: Promise<CatalogRow[]> | null = null

const CATALOG_COLS = 'id, brand, salt, strength, form, pack, typical_price_rs, salt_key, aliases, name_ur, rx_required'

/** All catalogue rows (service role), cached per isolate. An empty list when the table is missing (never throws). */
export async function loadCatalog(): Promise<CatalogRow[]> {
  if (cache && Date.now() - cache.at < CATALOG_TTL_MS) return cache.rows
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const { data, error } = await adminClient().from('medicine_catalog').select(CATALOG_COLS).limit(2000)
      if (error) throw new Error(error.message)
      const rows = ((data ?? []) as Record<string, unknown>[]).map(toCatalogRow)
      cache = { at: Date.now(), rows }
      return rows
    } catch (e) {
      console.warn('[medicine] catalogue load failed', e instanceof Error ? e.message : e)
      return cache?.rows ?? []
    } finally {
      inflight = null
    }
  })()
  return inflight
}

function toCatalogRow(r: Record<string, unknown>): CatalogRow {
  const form = MEDICINE_FORMS.includes(r.form as MedicineForm) ? (r.form as MedicineForm) : 'other'
  return {
    id: String(r.id),
    brand: String(r.brand ?? ''),
    salt: String(r.salt ?? ''),
    strength: typeof r.strength === 'string' ? r.strength : null,
    form,
    pack: typeof r.pack === 'string' ? r.pack : null,
    typical_price_rs: typeof r.typical_price_rs === 'number' ? r.typical_price_rs : null,
    salt_key: typeof r.salt_key === 'string' ? r.salt_key : saltKeyOf(String(r.salt ?? ''), typeof r.strength === 'string' ? r.strength : null),
    aliases: Array.isArray(r.aliases) ? (r.aliases as unknown[]).filter((a): a is string => typeof a === 'string') : [],
    name_ur: typeof r.name_ur === 'string' ? r.name_ur : null,
    rx_required: r.rx_required === true,
  }
}

/** Mirror of the SQL generated column medicine_catalog.salt_key. */
export function saltKeyOf(salt: string, strength: string | null): string {
  return `${salt.trim().replace(/\s+/g, ' ').toLowerCase()}|${(strength ?? '').replace(/\s+/g, '').toLowerCase()}`
}

/** The public CatalogItem shape (contract §4.3). */
export function toItem(r: CatalogRow): CatalogItem {
  return { id: r.id, brand: r.brand, salt: r.salt, strength: r.strength, form: r.form, pack: r.pack, typical_price_rs: r.typical_price_rs }
}

/** Same salt_key, different row — the only alternatives Mil Gayi ever suggests (§8.6). */
export function sameSaltAlternatives(item: CatalogRow, rows: CatalogRow[]): CatalogRow[] {
  return rows
    .filter((r) => r.id !== item.id && r.salt_key === item.salt_key)
    .sort((a, b) => (a.typical_price_rs ?? 1e9) - (b.typical_price_rs ?? 1e9))
}

// ------------------------------------------------------------------------------------------- text helpers

const URDU_DIGITS: Record<string, string> = {
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
}

/** Lowercase, Urdu/Arabic digits -> ASCII, "625 mg" -> "625mg", punctuation -> spaces (keeps . / % + -). */
export function normalizeText(s: string): string {
  return s
    .replace(/[۰-۹٠-٩]/g, (d) => URDU_DIGITS[d] ?? d)
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '') // Urdu diacritics
    .replace(/(\d)\s+(mg|g|gm|ml|mcg|iu|%)(?![a-z])/g, '$1$2')
    .replace(/(\d)\s*(?:ملی گرام|ملیگرام)/g, '$1mg')
    .replace(/[^\p{L}\p{N}./%+\-\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** `needle` occurs in `hay` as whole word(s) (letters/digits never touch it on either side). Both normalised. */
function hasWord(hay: string, needle: string): boolean {
  if (!needle || needle.length < 2) return false
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(needle)}(?![\\p{L}\\p{N}])`, 'u').test(hay)
}

const FORM_WORDS: [MedicineForm, RegExp][] = [
  ['syrup', /(syrup|sirap|sirup|suspension|susp|sharbat|shurbat|شربت|سیرپ|سیرپ|سسپنشن)/u],
  ['capsule', /(capsule|capsul|caps?\b|kapsool|کیپسول|کیپسل)/u],
  ['injection', /(injection|inj\b|teeka|tika|teekay|ٹیکہ|ٹیکا|انجکشن|انجیکشن|vial)/u],
  ['inhaler', /(inhaler|inhailer|puffer|pump|انہیلر|پمپ)/u],
  ['drops', /(drops?|qatray|qatre|قطرے|ڈراپس)/u],
  ['cream', /(cream|ointment|gel|marham|malham|کریم|مرہم|ٹیوب)/u],
  ['tablet', /(tablets?|tab\b|tabs\b|goli|goliyan|golian|گولی|گولیاں|ٹیبلٹ)/u],
]

/** Form named in the text ("goli" -> tablet, "sharbat" -> syrup, ...). */
export function detectForm(text: string): MedicineForm | null {
  const t = normalizeText(text)
  for (const [form, re] of FORM_WORDS) if (re.test(t)) return form
  return null
}

/** First strength in the text, e.g. "625mg", "1g", "120mg/5ml", "100iu/ml" (normalised, no spaces). */
export function parseStrength(text: string): string | null {
  const t = normalizeText(text)
  const m = /(\d+(?:\.\d+)?)(mcg|mg|gm|g|ml|iu|%)(?:\/(\d+(?:\.\d+)?)?(ml|g|dose))?/.exec(t)
  if (!m) return null
  const unit = m[2] === 'gm' ? 'g' : m[2]
  return `${m[1]}${unit}${m[4] ? `/${m[3] ?? ''}${m[4]}` : ''}`
}

/** Bare numbers in the text (to match "augmentin 625" without a unit). */
function bareNumbers(text: string): string[] {
  return [...normalizeText(text).matchAll(/(?<![\d.])(\d{2,4}(?:\.\d+)?)(?![\d.])/g)].map((m) => m[1])
}

const QTY_WORDS: Record<string, number> = {
  ek: 1, aik: 1, one: 1, 'ایک': 1, do: 2, two: 2, 'دو': 2, teen: 3, three: 3, 'تین': 3, char: 4, chaar: 4, four: 4, 'چار': 4,
  panch: 5, paanch: 5, five: 5, 'پانچ': 5,
}

/** Packs asked for: "2 patte", "do dabbe", "3 packs", "2 پتے". null when not said. */
export function parseQuantity(text: string): number | null {
  const t = normalizeText(text)
  const unit = '(?:patt?e|patta|pattay|packs?|pack|dabb?e|dabba|dabbay|boxes|box|strips?|bottles?|botal|botlen|پتے|پتہ|ڈبے|ڈبہ|بوتل|بوتلیں|پیک)'
  const num = new RegExp(`(?<![\\p{L}\\p{N}])(\\d{1,2})\\s*${unit}`, 'u').exec(t)
  if (num) {
    const n = Number(num[1])
    return n >= 1 && n <= 100 ? n : null
  }
  const word = new RegExp(`(?<![\\p{L}\\p{N}])(${Object.keys(QTY_WORDS).join('|')})\\s+${unit}`, 'u').exec(t)
  return word ? QTY_WORDS[word[1]] ?? null : null
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

function similarity(a: string, b: string): number {
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length, 1)
}

// ------------------------------------------------------------------------------------------- matching

export type MatchMethod = 'exact' | 'alias' | 'fuzzy' | 'salt'
export interface MatchResult { item: CatalogRow; score: number; method: MatchMethod; matched_on: string }

const GENERIC_RE = /\s*\(generic\)\s*$/i

/**
 * Score every catalogue row against free text (a name, a sentence, a transcript). Whole-word brand / alias / Urdu-name
 * hits score highest, then the salt name, then a typo-tolerant match on single words (Latin, >= 4 letters).
 * Strength and form in the text adjust the score so "augmentin 1g" and "augmentin syrup" pick the right pack.
 */
export function matchCatalog(
  query: string,
  rows: CatalogRow[],
  o: { strength?: string | null; form?: MedicineForm | null; limit?: number } = {},
): MatchResult[] {
  const q = normalizeText(query)
  if (!q) return []
  const qStrength = o.strength ? parseStrength(o.strength) ?? normalizeText(o.strength).replace(/\s+/g, '') : parseStrength(q)
  const qNumbers = new Set([...bareNumbers(q), ...(o.strength ? bareNumbers(o.strength) : [])])
  const qForm = o.form ?? detectForm(q)
  const qTokens = q.split(' ').filter((w) => w.length >= 4 && /^[a-z]+$/.test(w))
  const out: MatchResult[] = []

  for (const item of rows) {
    let best: { score: number; method: MatchMethod; on: string } | null = null
    const consider = (score: number, method: MatchMethod, on: string) => {
      if (!best || score > best.score) best = { score, method, on }
    }
    const brand = normalizeText(item.brand.replace(GENERIC_RE, ''))
    const names = [
      { s: brand, exact: true },
      ...item.aliases.map((a) => ({ s: normalizeText(a), exact: false })),
      ...(item.name_ur ? [{ s: normalizeText(item.name_ur), exact: false }] : []),
    ]
    for (const n of names) {
      if (n.s.length < 3) continue
      if (hasWord(q, n.s)) {
        const words = n.s.split(' ').length
        consider((n.exact ? 0.92 : 0.9) + 0.02 * Math.min(words - 1, 3), n.exact ? 'exact' : 'alias', n.s)
      }
    }
    const salt = normalizeText(item.salt)
    if (salt.length >= 4 && hasWord(q, salt)) consider(item.brand.match(GENERIC_RE) ? 0.88 : 0.76, 'salt', salt)
    if (!best && qTokens.length) {
      for (const n of names) {
        if (n.s.includes(' ') || n.s.length < 4 || !/^[a-z]+$/.test(n.s)) continue
        for (const tok of qTokens) {
          const sim = similarity(tok, n.s)
          if (sim >= 0.75) consider(0.4 + 0.45 * sim, 'fuzzy', n.s)
        }
      }
    }
    if (!best) continue
    const found = best as { score: number; method: MatchMethod; on: string }
    let score = found.score
    const itemStrength = item.strength ? item.strength.replace(/\s+/g, '').toLowerCase() : ''
    const itemNum = /\d+(?:\.\d+)?/.exec(itemStrength)?.[0] ?? null
    const brandNums = bareNumbers(item.brand)
    if (qStrength) {
      if (itemStrength && (itemStrength === qStrength || itemStrength.startsWith(qStrength))) score += 0.08
      else if (itemNum && qStrength.startsWith(itemNum)) score += 0.05
      else if (itemStrength) score -= 0.1
    } else if (qNumbers.size) {
      if ((itemNum && qNumbers.has(itemNum)) || brandNums.some((n) => qNumbers.has(n))) score += 0.06
      else if (itemNum) score -= 0.04
    }
    if (qForm) {
      if (qForm === item.form) score += 0.05
      else if (!(qForm === 'tablet' && item.form === 'capsule') && !(qForm === 'capsule' && item.form === 'tablet')) score -= 0.08
    }
    out.push({ item, score: Math.max(0, Math.min(1, score)), method: found.method, matched_on: found.on })
  }
  // ties: a named brand beats a generic, then the cheaper default pack (shorter brand name = the plain product)
  out.sort((a, b) =>
    b.score - a.score ||
    Number(GENERIC_RE.test(a.item.brand)) - Number(GENERIC_RE.test(b.item.brand)) ||
    a.item.brand.length - b.item.brand.length)
  return out.slice(0, o.limit ?? 8)
}

/** The top match when confident (>= MATCH_THRESHOLD), else null. */
export function bestMatch(
  query: string | null | undefined,
  rows: CatalogRow[],
  o: { strength?: string | null; form?: MedicineForm | null } = {},
): MatchResult | null {
  if (!query?.trim() || !rows.length) return null
  const top = matchCatalog(query, rows, { ...o, limit: 1 })[0]
  return top && top.score >= MATCH_THRESHOLD ? top : null
}

/**
 * Type-ahead suggestions for the text box: confident matches first, then brands / aliases / salts that start with what
 * was typed so far ("augm" -> Augmentin 625). Code only; at most `limit` distinct rows.
 */
export function suggestCatalog(query: string, rows: CatalogRow[], limit = 8): CatalogRow[] {
  const q = normalizeText(query)
  if (q.length < 2 || !rows.length) return []
  const out: CatalogRow[] = []
  const seen = new Set<string>()
  const add = (r: CatalogRow) => {
    if (out.length < limit && !seen.has(r.id)) { seen.add(r.id); out.push(r) }
  }
  for (const m of matchCatalog(q, rows, { limit })) if (m.score >= 0.55) add(m.item)
  const prefix: { r: CatalogRow; rank: number }[] = []
  const last = q.split(' ').pop() ?? q
  for (const r of rows) {
    if (seen.has(r.id)) continue
    const names = [normalizeText(r.brand.replace(GENERIC_RE, '')), ...r.aliases.map(normalizeText), ...(r.name_ur ? [normalizeText(r.name_ur)] : [])]
    const salt = normalizeText(r.salt)
    let rank = 0
    if (names.some((n) => n.startsWith(q))) rank = 3
    else if (q.length >= 3 && names.some((n) => n.split(' ').some((w) => w.startsWith(last)))) rank = 2
    else if (q.length >= 3 && (salt.startsWith(q) || salt.split(' ').some((w) => w.startsWith(last)))) rank = 1
    if (rank) prefix.push({ r, rank })
  }
  // ties: named brands before generics, then the commonly asked pack (more spellings on file), then the shorter name
  prefix.sort((a, b) =>
    b.rank - a.rank ||
    Number(GENERIC_RE.test(a.r.brand)) - Number(GENERIC_RE.test(b.r.brand)) ||
    b.r.aliases.length - a.r.aliases.length ||
    a.r.brand.length - b.r.brand.length)
  for (const p of prefix) add(p.r)
  return out
}

/** Unique plain brand names for AI prompts (helps the model spell Pakistani brands the way packs print them). */
export function brandHints(rows: CatalogRow[], max = 120): string {
  const seen = new Set<string>()
  for (const r of rows) {
    const b = r.brand.replace(GENERIC_RE, '').replace(/\s+(\d.*|syrup|suspension|cream|ointment|inhaler|ds syrup|mr)$/i, '').trim()
    if (b) seen.add(b)
    if (seen.size >= max) break
  }
  return [...seen].join(', ')
}

// ------------------------------------------------------------------------------------------- AI: prescription + free text

export interface ExtractedMedicine {
  name: string
  strength: string | null
  form: MedicineForm | null
  quantity: number | null
  legible: boolean
}

export interface PrescriptionReading { is_prescription: boolean; medicines: ExtractedMedicine[]; model: string; ms: number }

const FORM_ENUM = ['tablet', 'capsule', 'syrup', 'injection', 'inhaler', 'drops', 'cream', 'other', null]

const PRESCRIPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_prescription', 'medicines'],
  properties: {
    is_prescription: { type: 'boolean', description: 'true when the photo shows a prescription, a medicine pack or a medicine list' },
    medicines: {
      type: 'array',
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'strength', 'form', 'quantity', 'legible'],
        properties: {
          name: { type: 'string', description: 'brand or generic name in Latin script as printed on Pakistani packs, e.g. "Augmentin"' },
          strength: { type: ['string', 'null'], description: 'e.g. "625 mg", "120 mg/5 ml"; null if not written' },
          form: { type: ['string', 'null'], enum: FORM_ENUM },
          quantity: { type: ['integer', 'null'], description: 'packs / strips / bottles to buy if written, else null' },
          legible: { type: 'boolean', description: 'false when the handwriting is too unclear to be sure of the name' },
        },
      },
    },
  },
} as const

function cleanName(s: unknown): string {
  return stripPhones(String(s ?? '')).replace(/\s+/g, ' ').trim().slice(0, 120)
}

function cleanForm(v: unknown): MedicineForm | null {
  return MEDICINE_FORMS.includes(v as MedicineForm) ? (v as MedicineForm) : null
}

function cleanQty(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100 ? v : null
}

/** Vision: the medicines on a prescription photo (data: URL or https URL). Names only — never patient data. */
export async function readPrescription(imageUrl: string, rows: CatalogRow[], o: { timeoutMs?: number } = {}): Promise<PrescriptionReading> {
  const instructions = [
    'You read photos of Pakistani doctor prescriptions (handwritten or printed), medicine packs or medicine lists.',
    'List the medicines to buy, in the order written, at most 6. Use the Latin-script brand or generic name as printed on',
    'Pakistani packs. Common brands include: ' + brandHints(rows) + '.',
    'Doctors abbreviate: "Tab" = tablet, "Cap" = capsule, "Syp"/"Susp" = syrup, "Inj" = injection. "1+0+1" or "BD" are',
    'doses, not quantities. Never guess an unclear name: set legible=false. Never copy the patient name, doctor name,',
    'phone numbers, CNIC or addresses. If the photo is not about medicines, set is_prescription=false and medicines=[].',
  ].join(' ')
  const { value, meta } = await structured<{ is_prescription: boolean; medicines: unknown[] }>({
    task: 'milgayi_prescription',
    role: 'vision',
    instructions,
    input: [
      { type: 'input_text', text: 'Read the medicines on this photo.' },
      { type: 'input_image', image_url: imageUrl, detail: 'auto' },
    ],
    schemaName: 'prescription_reading',
    schema: PRESCRIPTION_SCHEMA as unknown as Record<string, unknown>,
    timeoutMs: o.timeoutMs ?? 20000,
    maxOutputTokens: 1200,
    validate: (v) => {
      const o2 = v as { is_prescription?: unknown; medicines?: unknown }
      if (typeof o2.is_prescription !== 'boolean' || !Array.isArray(o2.medicines)) throw new Error('bad prescription shape')
      return o2 as { is_prescription: boolean; medicines: unknown[] }
    },
  })
  const medicines: ExtractedMedicine[] = value.medicines.slice(0, 6).map((m) => {
    const r = (m ?? {}) as Record<string, unknown>
    return {
      name: cleanName(r.name),
      strength: typeof r.strength === 'string' && r.strength.trim() ? cleanName(r.strength).slice(0, 40) : null,
      form: cleanForm(r.form),
      quantity: cleanQty(r.quantity),
      legible: r.legible !== false,
    }
  }).filter((m) => m.name.length >= 2)
  return { is_prescription: value.is_prescription, medicines, model: meta.model, ms: meta.ms }
}

export interface TextExtraction {
  is_medicine_request: boolean
  medicine_name: string | null
  strength: string | null
  form: MedicineForm | null
  quantity: number | null
  alternatives_ok: boolean | null
  model: string
  ms: number
}

const TEXT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_medicine_request', 'medicine_name', 'strength', 'form', 'quantity', 'alternatives_ok'],
  properties: {
    is_medicine_request: { type: 'boolean' },
    medicine_name: { type: ['string', 'null'], description: 'Latin-script brand or generic name, e.g. "Panadol"; null if no medicine is named' },
    strength: { type: ['string', 'null'] },
    form: { type: ['string', 'null'], enum: FORM_ENUM },
    quantity: { type: ['integer', 'null'], description: 'packs / strips / bottles' },
    alternatives_ok: { type: ['boolean', 'null'], description: 'true if the user accepts another brand of the same medicine, false if they refuse, null if not said' },
  },
} as const

/** Fast model: the medicine named in a free Urdu / Roman-Urdu / English sentence (Urdu-script brands transliterated). */
export async function extractMedicineText(text: string, rows: CatalogRow[], o: { timeoutMs?: number } = {}): Promise<TextExtraction> {
  const instructions = [
    'A person in Pakistan asks for a medicine in Urdu script, Roman Urdu or English (often a voice transcript).',
    'Extract the medicine they want. Transliterate Urdu-script brand names to the Latin spelling printed on Pakistani',
    'packs (آگمنٹن -> Augmentin, پیناڈول -> Panadol, بروفین -> Brufen). Known brands: ' + brandHints(rows) + '.',
    '"goli" = tablet, "sharbat"/"syrup" = syrup, "teeka" = injection, "patta"/"dabba" = one pack.',
    'Never invent a medicine: if they only describe symptoms ("bukhar ki dawa"), set medicine_name null.',
    'Never output phone numbers or personal details.',
  ].join(' ')
  const { value, meta } = await structured<Record<string, unknown>>({
    task: 'milgayi_text',
    role: 'fast',
    instructions,
    input: text.slice(0, 1500),
    schemaName: 'medicine_request',
    schema: TEXT_SCHEMA as unknown as Record<string, unknown>,
    timeoutMs: o.timeoutMs ?? 8000,
    maxOutputTokens: 400,
  })
  const name = typeof value.medicine_name === 'string' ? cleanName(value.medicine_name) : ''
  return {
    is_medicine_request: value.is_medicine_request === true,
    medicine_name: name.length >= 2 ? name : null,
    strength: typeof value.strength === 'string' && value.strength.trim() ? cleanName(value.strength).slice(0, 40) : null,
    form: cleanForm(value.form),
    quantity: cleanQty(value.quantity),
    alternatives_ok: typeof value.alternatives_ok === 'boolean' ? value.alternatives_ok : null,
    model: meta.model,
    ms: meta.ms,
  }
}
