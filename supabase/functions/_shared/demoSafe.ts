// Demo-safe mode (spec §11; Phase 3 admin builder). OFF by default.
//
// When an admin turns on `app_config.demo_safe` and a scripted demo input reaches an AI task, structured() in
// aiCore.ts still calls OpenAI first; if OpenAI fails or takes longer than DEMO_SAFE_DEADLINE_MS (8 s, or the caller's
// own per-attempt timeout when that is shorter, so the cache lands before the caller gives up), the cached response
// below is returned instead and an agent_trace row with status 'cached' is written. Only the scripted inputs of the
// demo script (docs/SPEC-PUKAAR.md §14) are cached; everything else behaves exactly as without demo-safe mode.
// Safety-critical logic never depends on this: SOS dispatch, routing, blood rules and escalation are code.
//
// Exports
//   DEMO_SAFE_DEADLINE_MS                 8000
//   normaliseDemoText(s)                  lowercase, NFKC, Urdu digits -> ASCII, punctuation stripped, spaces collapsed
//   demoCacheFor(task, instructions, in)  { id, value } | null   (pure; no I/O)
//   isDemoSafeOn()                        reads app_config 'demo_safe' (15 s memo, 1.5 s budget, false on any error)
//   runDemoSafe(task, hit, live, o)       races live vs deadline and serves the cache (used by structured())
//   withDemoSafe(task, text, live, o)     same for AI calls that do not go through structured() (e.g. threat.ts)
//   cachedThreat(text)                    Guardian threat result for the scripted SOS phrases, or null

import type { InputContent } from './openai.ts'
import { adminClient } from './supabase.ts'
import { trace } from './trace.ts'
import type { AiMeta } from './types.ts'

export const DEMO_SAFE_DEADLINE_MS = 8000

const URDU_DIGITS: Record<string, string> = {
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
}

export function normaliseDemoText(s: string): string {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[۰-۹٠-٩]/g, (d) => URDU_DIGITS[d] ?? d)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The user's own words: intake wraps them as User message: """...""" */
function userText(input: string | InputContent[]): string {
  const raw = typeof input === 'string'
    ? input
    : input.filter((c): c is { type: 'input_text'; text: string } => c.type === 'input_text').map((c) => c.text).join(' ')
  const m = raw.match(/User message:\s*"""([\s\S]*?)"""/)
  return m ? m[1] : raw
}

function hasImage(input: string | InputContent[]): boolean {
  return Array.isArray(input) && input.some((c) => c.type === 'input_image')
}

const has = (t: string, ...words: string[]) => words.some((w) => t.includes(w))

// ---------------------------------------------------------------- scripted phrases
const isFoodOpener = (t: string) =>
  (has(t, 'shaadi hall', 'shadi hall', 'shaadi haal', 'shadi haal', 'wedding hall', 'شادی ہال', 'شادی حال') &&
    has(t, 'khana', 'khaana', 'kahana', 'food', 'کھانا')) ||
  t === 'shaadi hall mein khana bach gaya hai'
const isServings80 = (t: string) => /^(80|assi|assee|اسی)( (log|logon|logo|logon ka|logon ke liye|afraad|people|persons|لوگ|لوگوں|افراد).*)?$/.test(t)
const isSixHours = (t: string) => /^(6|chhe|che|chay|chhay|chha|چھ) ?(ghante|ghantay|ghanta|ghantey|ganta|gante|hours|hrs|گھنٹے|گھنٹہ)( tak.*)?$/.test(t)
const isAccident = (t: string) =>
  has(t, 'expressway', 'express way', 'ایکسپریس وے', 'ایکسپریس') && has(t, 'accident', 'hadsa', 'haadsa', 'ایکسیڈنٹ', 'حادثہ', 'takkar', 'ٹکر')
const isTwoVehicles = (t: string) => /^(2|do|دو)( (gaari|gari|gaariyan|gariyan|gaadiyan|gadiyan|gaariya|cars|vehicles|گاڑیاں|گاڑی).*)?$/.test(t)
const isAugmentin = (t: string) => has(t, 'augmentin', 'augmantin', 'agmentin', 'augmenten', 'آگمنٹن', 'اگمنٹن', 'آگمینٹن')

const THREAT_WORDS = [
  'bachao', 'bachaao', 'bachaoo', 'chhod do', 'chod do', 'chor do mujhe', 'chhodo mujhe', 'maar dunga', 'maar doonga', 'mar dunga',
  'jaan se maar', 'maar dalunga', 'paise nikalo', 'paisay nikalo', 'mobile do', 'help me', 'leave me', 'madad karo', 'koi bachao',
  'بچاؤ', 'بچاو', 'چھوڑ دو', 'مار دوں گا', 'جان سے مار', 'مدد کرو', 'پیسے نکالو',
]
const threatHits = (t: string) => THREAT_WORDS.filter((w) => t.includes(w))

// ---------------------------------------------------------------- cached responses (shapes = the task's strict schema)
type Intake = {
  intent: string; category: string | null; urgency: string; language: string
  slots: { key: string; value: string; unit: string | null; confidence: number }[]
  place_text: string | null; cleaned_place_query: string | null; safe_to_talk: string | null
  is_spam: boolean; confirms: string | null; summary_en: string; summary_ur: string
}

function intake(p: Partial<Intake> & Pick<Intake, 'intent' | 'category' | 'urgency' | 'slots' | 'summary_en' | 'summary_ur'>): Intake {
  return {
    language: 'roman', place_text: null, cleaned_place_query: null, safe_to_talk: null, is_spam: false, confirms: null, ...p,
  }
}

interface Entry {
  id: string
  task: string
  match: (text: string, ctx: string, input: string | InputContent[]) => boolean
  value: unknown
}

const ENTRIES: Entry[] = [
  // ---- food rescue
  {
    id: 'food_opener', task: 'hamdard_intake', match: (t) => isFoodOpener(t),
    value: intake({
      intent: 'report', category: 'food', urgency: 'low',
      slots: [
        { key: 'food_type', value: 'cooked food (wedding leftovers)', unit: null, confidence: 0.9 },
        { key: 'venue', value: 'shaadi hall', unit: null, confidence: 0.85 },
      ],
      summary_en: 'Leftover food from a wedding hall to share',
      summary_ur: 'شادی ہال میں بچا ہوا کھانا تقسیم کے لیے',
    }),
  },
  {
    id: 'food_servings_80', task: 'hamdard_intake', match: (t, ctx) => isServings80(t) && ctx.includes('category=food'),
    value: intake({
      intent: 'report', category: 'food', urgency: 'low',
      slots: [{ key: 'servings', value: '80', unit: 'persons', confidence: 0.95 }],
      summary_en: 'Leftover wedding food for about 80 people',
      summary_ur: 'شادی کا بچا ہوا کھانا، تقریباً 80 افراد کے لیے',
    }),
  },
  {
    id: 'food_safe_6h', task: 'hamdard_intake', match: (t, ctx) => isSixHours(t) && ctx.includes('category=food'),
    value: intake({
      intent: 'report', category: 'food', urgency: 'low',
      slots: [{ key: 'safe_for', value: '6 ghante', unit: null, confidence: 0.95 }],
      summary_en: 'Leftover wedding food for about 80 people, safe for 6 hours',
      summary_ur: 'شادی کا بچا ہوا کھانا، 80 افراد کے لیے، 6 گھنٹے تک ٹھیک',
    }),
  },
  // ---- accident (critical: dispatch never waits for this; the cache only enriches)
  {
    id: 'accident_expressway', task: 'hamdard_intake', match: (t) => isAccident(t),
    value: intake({
      intent: 'report', category: 'accident', urgency: 'critical',
      slots: [
        { key: 'injured_count', value: '2', unit: 'persons', confidence: 0.9 },
        { key: 'conscious', value: 'no', unit: null, confidence: 0.9 },
        { key: 'heavy_bleeding', value: 'yes', unit: null, confidence: 0.9 },
      ],
      place_text: 'Expressway', cleaned_place_query: 'Islamabad Expressway, Islamabad',
      summary_en: 'Road accident on the Expressway: 2 people unconscious, heavy bleeding',
      summary_ur: 'ایکسپریس وے پر حادثہ: دو افراد بے ہوش، خون بہہ رہا ہے',
    }),
  },
  {
    id: 'accident_vehicles_2', task: 'hamdard_intake', match: (t, ctx) => isTwoVehicles(t) && ctx.includes('category=accident'),
    value: intake({
      intent: 'report', category: 'accident', urgency: 'critical',
      slots: [{ key: 'vehicles_count', value: '2', unit: null, confidence: 0.9 }],
      summary_en: 'Road accident on the Expressway: 2 vehicles, 2 people unconscious, heavy bleeding',
      summary_ur: 'ایکسپریس وے پر حادثہ: دو گاڑیاں، دو افراد بے ہوش، خون بہہ رہا ہے',
    }),
  },
  // ---- medicine (Mil Gayi)
  {
    id: 'medicine_augmentin_intake', task: 'hamdard_intake', match: (t) => isAugmentin(t),
    value: intake({
      intent: 'medicine', category: 'medicine', urgency: 'medium',
      slots: [
        { key: 'medicine_name', value: 'Augmentin', unit: null, confidence: 0.95 },
        { key: 'strength', value: '625 mg', unit: null, confidence: 0.85 },
      ],
      summary_en: 'Looking for Augmentin 625 mg', summary_ur: 'آگمنٹن 625 ملی گرام کی تلاش',
    }),
  },
  {
    id: 'medicine_augmentin_text', task: 'milgayi_text', match: (t) => isAugmentin(t),
    value: { is_medicine_request: true, medicine_name: 'Augmentin', strength: '625 mg', form: 'tablet', quantity: 1, alternatives_ok: null },
  },
  {
    // the demo prescription photo; any prescription photo while demo-safe is on and OpenAI is down
    id: 'prescription_demo', task: 'milgayi_prescription', match: (_t, _c, input) => hasImage(input),
    value: { is_prescription: true, medicines: [{ name: 'Augmentin', strength: '625 mg', form: 'tablet', quantity: 1, legible: true }] },
  },
  // ---- SOS threat phrases (typed / transcribed into Hamdard)
  {
    id: 'sos_threat', task: 'hamdard_intake', match: (t) => threatHits(t).length > 0,
    value: intake({
      intent: 'sos', category: 'sos', urgency: 'critical', slots: [{ key: 'happening_now', value: 'yes', unit: null, confidence: 0.85 }],
      summary_en: 'Person in danger calling for help', summary_ur: 'خطرے میں شخص مدد کے لیے پکار رہا ہے',
    }),
  },
]

/** Cached response for a scripted demo input, or null. Pure: no I/O, cheap enough to run before every AI call. */
export function demoCacheFor(task: string, instructions: string, input: string | InputContent[]): { id: string; value: unknown } | null {
  const text = normaliseDemoText(userText(input)).slice(0, 400)
  if (!text && !hasImage(input)) return null
  const ctx = instructions ?? ''
  for (const e of ENTRIES) {
    if (e.task !== task) continue
    try {
      if (e.match(text, ctx, input)) return { id: e.id, value: structuredClone(e.value) }
    } catch { /* a matcher never breaks an AI call */ }
  }
  return null
}

/** Guardian threat result for the scripted SOS phrases (shape of threat.ts THREAT_SCHEMA), or null. */
export function cachedThreat(text: string): { threat_level: 'high'; phrases: string[]; reason_en: string; reason_ur: string } | null {
  const hits = threatHits(normaliseDemoText(text))
  if (!hits.length) return null
  return {
    threat_level: 'high',
    phrases: hits.slice(0, 5),
    reason_en: `Distress / threat phrases heard: ${hits.slice(0, 3).join(', ')}.`,
    reason_ur: `خطرے یا مدد کی پکار کے الفاظ سنے گئے: ${hits.slice(0, 3).join('، ')}`,
  }
}

// ---------------------------------------------------------------- flag
let memo: { on: boolean; at: number } | null = null
const MEMO_MS = 15_000

/** app_config 'demo_safe' (jsonb true/false). Never throws; false when unreadable. Memoised 15 s per isolate. */
export async function isDemoSafeOn(): Promise<boolean> {
  if (memo && Date.now() - memo.at < MEMO_MS) return memo.on
  let on = false
  try {
    const q = adminClient().from('app_config').select('value').eq('key', 'demo_safe').maybeSingle()
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), 1500))
    const res = await Promise.race([q, timeout]) as { data: { value: unknown } | null; error: unknown } | null
    if (res && !res.error && res.data) on = res.data.value === true || res.data.value === 'true'
  } catch { on = false }
  memo = { on, at: Date.now() }
  return on
}

function errText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 160)
}

/**
 * Run `live`; when demo-safe is on, serve the cached hit if live fails or is slower than the deadline.
 * When demo-safe is off, this is exactly `live()` (errors propagate unchanged).
 */
export async function runDemoSafe<T>(
  task: string,
  hit: { id: string; value: unknown },
  live: () => Promise<{ value: T; meta: AiMeta }>,
  o: { timeoutMs?: number; validate?: (v: unknown) => T } = {},
): Promise<{ value: T; meta: AiMeta }> {
  if (!(await isDemoSafeOn())) return await live()
  const t0 = Date.now()
  const deadline = Math.max(1500, Math.min(DEMO_SAFE_DEADLINE_MS, o.timeoutMs ?? DEMO_SAFE_DEADLINE_MS))
  const p = live()
  p.catch(() => { /* handled below; never an unhandled rejection after the cache wins */ })
  let timer: ReturnType<typeof setTimeout> | undefined
  const slow = new Promise<{ kind: 'slow' }>((r) => { timer = setTimeout(() => r({ kind: 'slow' }), deadline) })
  const first = await Promise.race([
    p.then((v) => ({ kind: 'ok' as const, v }), (e: unknown) => ({ kind: 'error' as const, e })),
    slow,
  ]).finally(() => clearTimeout(timer))
  if (first.kind === 'ok') return first.v
  const why = first.kind === 'slow' ? `took longer than ${Math.round(deadline / 1000)} s` : `failed (${errText(first.e)})`
  const value = (o.validate ? o.validate(hit.value) : hit.value) as T
  const ms = Date.now() - t0
  trace({
    agent: 'system', step: 'demo_safe_cache', status: 'cached', model: 'demo-cache', latency_ms: ms,
    input_summary: `${task}: scripted demo input "${hit.id}"`,
    output_summary: JSON.stringify(hit.value).slice(0, 400),
    reason: `Demo-safe mode: OpenAI ${why}; served the cached response for this scripted demo input.`,
  })
  console.warn(`[demo-safe] ${task}: OpenAI ${why} -> cached "${hit.id}"`)
  return { value, meta: { provider: 'openai', model: 'demo-cache', fallback: true, ms } as AiMeta }
}

/** For AI calls outside structured(): pass the user's text and the cached value; same rules as runDemoSafe. */
export async function withDemoSafe<T>(
  task: string,
  cached: T | null,
  live: () => Promise<T>,
  o: { timeoutMs?: number; id?: string } = {},
): Promise<{ value: T; cached: boolean }> {
  if (cached == null) return { value: await live(), cached: false }
  let usedCache = false
  const r = await runDemoSafe<T>(task, { id: o.id ?? task, value: cached }, async () => {
    const t0 = Date.now()
    const value = await live()
    return { value, meta: { provider: 'openai', model: 'live', fallback: false, ms: Date.now() - t0 } as AiMeta }
  }, { timeoutMs: o.timeoutMs })
  usedCache = r.meta.model === 'demo-cache'
  return { value: r.value, cached: usedCache }
}
