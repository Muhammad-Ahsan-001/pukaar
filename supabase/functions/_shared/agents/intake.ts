// Intake & Triage agent (docs/CONTRACT-PUKAAR.md §5.6). Owner: W4.
//   ruleIntake()  instant, no AI: keywords.ts (W5) + Hamdard rule triage (slots.ts) + the answer to the pending
//                 question. The orchestrator dispatches critical cases on this BEFORE any AI result arrives.
//   runIntake()   ruleIntake() || fast model (MODELS.fast, effort none, strict JSON): intent, category, urgency,
//                 language, slots, place, safe_to_talk, spam, confirms, one-line summary — then merged:
//                 pending answer > rules > AI for slots; AI > keywords > rules for the category of a new report.
// Quota / timeout / bad output never break a turn: the rule result is returned with ai.degraded set.
import { isQuotaError, structured } from '../aiCore.ts'
import {
  ATTRIBUTE_KEYS,
  type IntentKind,
  type Lang,
  PLAYBOOK_KEYS,
  type PlaybookKey,
  type SpokenLang,
  UNKNOWN_VALUE,
  type Urgency,
} from '../contract.ts'
import { maxUrgency } from '../dispatchRules.ts'
import { keywordCategory, type KeywordHit } from '../keywords.ts'
import { normalizeAttributeKey } from '../reportAttributes.ts'
import { pkNow } from '../time.ts'
import { trace } from '../trace.ts'
import { playbookKeys, questionFor } from '../hamdard/playbooks.ts'
import {
  type ConversationState,
  detectLang,
  isPlaybookKey,
  isUnknownAnswer,
  normalizeSlotValue,
  parseYesNo,
  ruleCategory,
  type RuleTriage,
  ruleTriage,
} from '../hamdard/slots.ts'

/** Pending marker used by the orchestrator while it waits for "Theek hai?". */
export const CONFIRM_PENDING = '__confirm'
export const CATEGORY_PENDING = '__category'

export interface IntakeInput {
  text: string
  state: ConversationState
  uiLanguage: Lang
  voice: boolean
  nowMs: number
  conversationId?: string | null
  reportId?: string | null
  /** false = rules only (e.g. after a quota error earlier in the conversation) */
  useAi?: boolean
  timeoutMs?: number
}

export interface IntakeSlot {
  key: string
  value: string
  value_ur?: string | null
  value_num?: number | null
  unit: string | null
  confidence: number
  origin: 'pending' | 'rule' | 'ai'
}

export interface IntakeResult {
  intent: IntentKind | null
  category: PlaybookKey | null
  categoryOrigin: 'ai' | 'keyword' | 'rule' | null
  urgency: Urgency | null
  language: SpokenLang
  slots: IntakeSlot[]
  place_text: string | null
  cleaned_place_query: string | null
  safe_to_talk: 'yes' | 'no' | null
  is_spam: boolean
  confirms: 'yes' | 'no' | null
  summary_en: string | null
  summary_ur: string | null
  ai: { ok: boolean; model: string | null; ms: number; degraded: 'quota' | 'timeout' | 'error' | null }
  keyword: KeywordHit | null
  rules: RuleTriage
}

// ===================================================================================================== rules

function pendingAnswer(text: string, pending: string | null, nowMs: number): IntakeSlot | null {
  if (!pending || pending.startsWith('__')) return null
  const v = normalizeSlotValue(pending, text, nowMs)
  if (!v) return null
  return {
    key: pending, value: v.value, value_ur: v.value_ur ?? null, value_num: v.value_num ?? null,
    unit: v.unit ?? ATTRIBUTE_KEYS[pending]?.unit ?? null, confidence: isUnknownAnswer(text) ? 1 : 0.9, origin: 'pending',
  }
}

/**
 * "I can't talk" in a safety / SOS conversation. Such a message answers "Kya aap mehfooz tareeqay se baat kar sakte
 * hain?" with no, whatever was asked last: "nahi, main baat nahi kar sakti" after "Kya kisi ke paas hathiyar hai?" must
 * not become weapon = no (live QA 2026-12-04: police saw "Weapon: no" and safe_to_talk stayed "yes").
 */
const CANT_TALK_RE = /\b(baat|bat)\s*(nahi|nahin|nai)\s*(kar|kr)\s*(sakti|sakta|sakte|skti|skta)\b|\b(bol|bool)\s*(nahi|nahin|nai)\s*(sakti|sakta|sakte|skti|skta)\b|\b(can'?t|cannot|can\s+not)\s+(talk|speak)\b|\bnot\s+safe\s+to\s+(talk|speak)\b|بات\s*نہیں\s*کر\s*سک|بول\s*نہیں\s*سک/i

export function saysCantTalk(text: string): boolean {
  return CANT_TALK_RE.test(String(text ?? ''))
}

/** Instant intake: keywords + rule triage + the pending answer. No AI, < 5 ms. */
export function ruleIntake(text: string, state: ConversationState, nowMs: number, voice: boolean): IntakeResult {
  const kw = (() => {
    try {
      return keywordCategory(text)
    } catch {
      return null
    }
  })()
  const known = state.category
  // module requests (blood / medicine) only come from the rules; keywords.ts never returns them, and a word like
  // "goli" in "O+ 2 units chahiye, goli lagi hai" must not turn a blood request into a safety report
  const found = ruleCategory(text)
  const moduleCat = found === 'blood' || found === 'medicine' ? found : null
  const rules = ruleTriage(text, known ?? moduleCat ?? kw?.category ?? null, nowMs)
  let category: PlaybookKey | null = known
  let categoryOrigin: IntakeResult['categoryOrigin'] = null
  if (!known) {
    if (moduleCat) {
      category = moduleCat
      categoryOrigin = 'rule'
    } else if (kw?.category) {
      category = kw.category
      categoryOrigin = 'keyword'
    } else if (rules.category) {
      category = rules.category
      categoryOrigin = 'rule'
    }
  }
  const slots: IntakeSlot[] = []
  const cantTalk = saysCantTalk(text) && (category === 'safety' || category === 'sos' || state.pending === 'safe_to_talk')
  let pend = pendingAnswer(text, state.pending, nowMs)
  if (cantTalk && pend && pend.key !== 'safe_to_talk') pend = null
  if (pend) slots.push(pend)
  if (cantTalk && !slots.some((x) => x.key === 'safe_to_talk')) {
    slots.push({ key: 'safe_to_talk', value: 'no', unit: null, confidence: 1, origin: 'rule' })
  }
  for (const s of rules.slots) {
    if (slots.some((x) => x.key === s.key)) continue
    slots.push({ key: s.key, value: s.value, value_ur: s.value_ur ?? null, value_num: s.value_num ?? null, unit: s.unit ?? ATTRIBUTE_KEYS[s.key]?.unit ?? null, confidence: s.confidence, origin: 'rule' })
  }
  // keywords.ts attrs (heavy_bleeding yes, conscious no, ...) when the rules did not catch them
  // (not for module requests / food: "O+ chahiye, goli lagi hai" is a blood request, not a crime with a weapon)
  const kwAttrsApply = !(category === 'blood' || category === 'medicine' || category === 'food')
  for (const [k, v] of Object.entries(kwAttrsApply ? kw?.attrs ?? {} : {})) {
    // "woh bol nahi sakta, behosh hai" in a health report is about the patient, not the caller: no silent mode
    if (k === 'safe_to_talk' && !(category === 'safety' || category === 'sos')) continue
    if (!slots.some((x) => x.key === k) && ATTRIBUTE_KEYS[k]) slots.push({ key: k, value: v, unit: ATTRIBUTE_KEYS[k]?.unit ?? null, confidence: 0.8, origin: 'rule' })
  }
  let urgency: Urgency | null = rules.urgency
  if (kw?.urgency) urgency = urgency ? maxUrgency(urgency, kw.urgency) : kw.urgency
  const yn = state.pending === CONFIRM_PENDING ? parseYesNo(text) : null
  const sttRaw = slots.find((s) => s.key === 'safe_to_talk')?.value
  let intent: IntentKind | null = rules.intent ?? (category ? (category === 'blood' ? 'blood' : category === 'medicine' ? 'medicine' : category === 'sos' ? 'sos' : 'report') : null)
  if (/\b(status|kahan\s*tak|kya\s*hua\s*meri\s*report|update)\b|رپورٹ\s*کا\s*کیا\s*ہوا/i.test(text) && state.report_id) intent = 'status'
  return {
    intent,
    category,
    categoryOrigin,
    urgency,
    language: detectLang(text, state.language, voice),
    slots,
    place_text: rules.place_text,
    cleaned_place_query: null,
    safe_to_talk: sttRaw === 'yes' || sttRaw === 'no' ? sttRaw : null,
    is_spam: false,
    confirms: yn === 'yes' || yn === 'no' ? yn : null,
    summary_en: null,
    summary_ur: null,
    ai: { ok: false, model: null, ms: 0, degraded: null },
    keyword: kw,
    rules,
  }
}

// ===================================================================================================== AI

interface AiOut {
  intent: IntentKind
  category: PlaybookKey | null
  urgency: Urgency
  language: SpokenLang
  slots: { key: string; value: string; unit: string | null; confidence: number }[]
  place_text: string | null
  cleaned_place_query: string | null
  safe_to_talk: 'yes' | 'no' | null
  is_spam: boolean
  confirms: 'yes' | 'no' | null
  summary_en: string
  summary_ur: string
}

const INTENTS: IntentKind[] = ['report', 'sos', 'blood', 'medicine', 'status', 'smalltalk', 'unclear']
const URGENCIES: Urgency[] = ['low', 'medium', 'high', 'critical']

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'category', 'urgency', 'language', 'slots', 'place_text', 'cleaned_place_query', 'safe_to_talk', 'is_spam', 'confirms', 'summary_en', 'summary_ur'],
  properties: {
    intent: { type: 'string', enum: INTENTS },
    category: { type: ['string', 'null'], enum: [...PLAYBOOK_KEYS, null] },
    urgency: { type: 'string', enum: URGENCIES },
    language: { type: 'string', enum: ['ur', 'en', 'roman'] },
    slots: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'value', 'unit', 'confidence'],
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          unit: { type: ['string', 'null'] },
          confidence: { type: 'number' },
        },
      },
    },
    place_text: { type: ['string', 'null'] },
    cleaned_place_query: { type: ['string', 'null'] },
    safe_to_talk: { type: ['string', 'null'], enum: ['yes', 'no', null] },
    is_spam: { type: 'boolean' },
    confirms: { type: ['string', 'null'], enum: ['yes', 'no', null] },
    summary_en: { type: 'string' },
    summary_ur: { type: 'string' },
  },
}

function keyList(category: PlaybookKey | null): string {
  const keys = category
    ? playbookKeys(category)
    : ['food_type', 'servings', 'safe_for', 'pickup_window', 'people_trapped', 'spreading', 'injured_count', 'conscious', 'heavy_bleeding',
      'vehicles_count', 'road_blocked', 'hazard_type', 'happening_now', 'safe_to_talk', 'weapon', 'issue_type', 'households_affected',
      'what_happening', 'people_affected', 'breathing', 'water_depth', 'people_stranded', 'blood_group', 'units', 'hospital', 'needed_by',
      'medicine_name', 'strength', 'quantity']
  return keys.filter((k) => k !== 'location').map((k) => {
    const s = ATTRIBUTE_KEYS[k]
    return `${k} (${s?.label_en ?? k}${s?.kind === 'yesno' ? ', yes/no' : s?.kind === 'number' ? ', number' : s?.kind === 'duration' ? ', duration as said' : ''})`
  }).join('; ')
}

function instructions(i: IntakeInput): string {
  const s = i.state
  const pend = s.pending && !s.pending.startsWith('__') ? `${s.pending} — Hamdard just asked: "${questionFor(s.pending, s.category).roman}"` : s.pending === CONFIRM_PENDING ? 'confirm — Hamdard just asked "Theek hai?" about the report summary' : 'none'
  const known = Object.values(s.slots).map((a) => `${a.key}=${a.value}`).join(', ') || 'none'
  return `You are the Intake & Triage agent of Pukaar, an emergency and community app in Pakistan (Islamabad / Rawalpindi).
Read ONE user message (Urdu script, Roman Urdu or English, often mixed; it may be a speech transcript with errors) and return strict JSON.

Conversation so far: category=${s.category ?? 'unknown'}; pending question=${pend}; known facts: ${known}.

- intent: report (an incident or problem, or surplus food to give away), sos (the user is personally in danger right now and needs help for themselves), blood (needs blood / donors), medicine (looking for a medicine), status (asks about an earlier report), smalltalk (greeting, thanks, question about the app), unclear (cannot tell).
- category: fire | accident | health | safety (crime, harassment, violence) | flood | water (supply, dirty water, burst pipe) | food (surplus food to share) | hazard (open manhole, live wire, fallen tree, broken road) | other | blood | medicine | sos | null.
  Keep the known category unless the message clearly describes a different incident.
- urgency: critical when life is at risk now (trapped, unconscious, heavy bleeding, not breathing, crime in progress with a weapon); high for fire, road accidents with injuries, crime happening now; medium for most problems; low for surplus food and minor issues.
- language: ur (Urdu script), roman (Roman Urdu in Latin letters), en (full English sentences). Single English words inside Urdu are still Urdu.
- slots: EVERY fact in the message. Use these keys when they fit: ${keyList(s.category)}. Any other useful fact: a new snake_case key.
  Numbers as digits ("assi" -> "80", "do" -> "2"); yes/no as "yes"/"no"; "pata nahi" / "معلوم نہیں" -> "unknown"; durations and times as said ("6 ghante", "raat 10 baje tak").
  If the message answers the pending question, include that key. "khana" with no detail -> food_type "cooked food". Never put phone numbers, CNICs or private names in slots.
- place_text: a SPECIFIC place a map can find, as said (landmark, sector like I-8 / G-9/4, road, market, hospital, mosque), or null.
  Generic words are NOT places: "shaadi hall", "ghar", "mere ghar ke paas", "gali", "mohalla", "yahan", "road", "market" alone -> null.
  cleaned_place_query: the same place in Latin script for a map search, without "ke paas", "gate 2", "near", plus the city (e.g. "Faisal Mosque, Islamabad", "I-8 Markaz, Islamabad"), or null.
- safe_to_talk: "no" if the user cannot talk safely (whispering, attacker nearby, "baat nahi kar sakti"), "yes" if they say they are safe, else null.
- is_spam: true only for abuse, jokes, ads or obviously fake / test messages. A short real answer ("80", "haan", "pata nahi") is NOT spam.
- confirms: only when the pending question is the summary confirmation: "yes" for agreement (haan, ji, theek hai, bhej do), "no" for disagreement or a correction; else null.
- summary_en / summary_ur: one short line (<= 15 words) describing the whole incident so far (summary_ur in Urdu script). No phone numbers.
Current time in Pakistan: ${pkNow(i.nowMs).label}.`
}

function validate(raw: unknown): AiOut {
  const o = raw as Partial<AiOut>
  if (!o || typeof o !== 'object') throw new Error('intake: not an object')
  const intent = INTENTS.includes(o.intent as IntentKind) ? o.intent as IntentKind : 'unclear'
  const category = isPlaybookKey(o.category) ? o.category : null
  const urgency = URGENCIES.includes(o.urgency as Urgency) ? o.urgency as Urgency : 'medium'
  const language: SpokenLang = o.language === 'en' || o.language === 'roman' ? o.language : 'ur'
  const slots = Array.isArray(o.slots) ? o.slots.filter((x) => x && typeof x.key === 'string' && typeof x.value === 'string').slice(0, 20) : []
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null)
  return {
    intent, category, urgency, language, slots: slots.map((x) => ({ key: x.key, value: x.value, unit: typeof x.unit === 'string' ? x.unit : null, confidence: Number.isFinite(x.confidence) ? Math.min(1, Math.max(0, Number(x.confidence))) : 0.7 })),
    place_text: str(o.place_text), cleaned_place_query: str(o.cleaned_place_query),
    safe_to_talk: o.safe_to_talk === 'yes' || o.safe_to_talk === 'no' ? o.safe_to_talk : null,
    is_spam: o.is_spam === true, confirms: o.confirms === 'yes' || o.confirms === 'no' ? o.confirms : null,
    summary_en: str(o.summary_en) ?? '', summary_ur: str(o.summary_ur) ?? '',
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`intake timed out after ${ms} ms`), { timeout: true })), ms)
  })
  return Promise.race([p, t]).finally(() => clearTimeout(timer))
}

/** Full intake: rules, then the fast model, merged. Never throws. */
export async function runIntake(i: IntakeInput, rules?: IntakeResult): Promise<IntakeResult> {
  const base = rules ?? ruleIntake(i.text, i.state, i.nowMs, i.voice)
  if (i.useAi === false || !i.text.trim()) return base
  const t0 = Date.now()
  let ai: AiOut | null = null
  let model: string | null = null
  let degraded: IntakeResult['ai']['degraded'] = null
  try {
    const r = await withTimeout(structured<AiOut>({
      task: 'hamdard_intake',
      role: 'fast',
      instructions: instructions(i),
      input: `User message: """${i.text.slice(0, 1500)}"""`,
      schemaName: 'hamdard_intake',
      schema: SCHEMA,
      timeoutMs: Math.min(6000, i.timeoutMs ?? 6000),
      validate,
      maxOutputTokens: 1200,
    }), i.timeoutMs ?? 7000)
    ai = r.value
    model = r.meta.model
  } catch (e) {
    degraded = isQuotaError(e) ? 'quota' : (e as { timeout?: boolean })?.timeout ? 'timeout' : 'error'
    console.warn('[intake] AI unavailable, rules only:', e instanceof Error ? e.message : e)
  }
  const ms = Date.now() - t0
  if (!ai) {
    trace({
      agent: 'system', step: degraded === 'quota' ? 'quota' : 'keyword_fallback', conversation_id: i.conversationId ?? null,
      report_id: i.reportId ?? null, status: 'fallback', latency_ms: ms,
      input_summary: i.text.slice(0, 200), output_summary: `rules: ${base.category ?? 'no category'}; ${base.slots.map((s) => `${s.key}=${s.value}`).join(', ')}`,
      reason: `Intake AI ${degraded ?? 'unavailable'}; continued with keyword rules.`,
    })
    return { ...base, ai: { ok: false, model: null, ms, degraded } }
  }

  // ---- merge
  const out: IntakeResult = { ...base, ai: { ok: true, model, ms, degraded: null } }
  // language stays rule-based (deterministic: one clear English sentence switches, borrowed words never do)
  out.language = base.language
  out.intent = ai.intent === 'unclear' && base.intent ? base.intent : ai.intent
  if (!i.state.category) {
    if (ai.category && ai.category !== 'other') {
      out.category = ai.category
      out.categoryOrigin = 'ai'
    } else if (!out.category && ai.category) {
      out.category = ai.category
      out.categoryOrigin = 'ai'
    }
  } else if (ai.category && ai.category !== i.state.category && !i.state.report_id && i.state.asked.length === 0 &&
    (base.rules.category === ai.category || ['blood', 'medicine', 'sos'].includes(ai.category))) {
    out.category = ai.category
    out.categoryOrigin = 'ai'
  }
  if (ai.intent === 'sos' && !i.state.category) {
    out.category = 'sos'
    out.categoryOrigin = 'ai'
  }
  out.urgency = base.urgency ? maxUrgency(base.urgency, ai.urgency) : ai.urgency
  const slots = [...base.slots]
  // "nahi, main baat nahi kar sakti": the "nahi" belongs to talking, not to the question asked last
  const cantTalkRule = base.slots.some((x) => x.key === 'safe_to_talk' && x.value === 'no' && x.origin === 'rule' && x.confidence >= 1)
  for (const s of ai.slots) {
    const key = normalizeAttributeKey(s.key)
    if (!key || key === 'location' || slots.some((x) => x.key === key)) continue
    if (cantTalkRule && key === i.state.pending && key !== 'safe_to_talk') continue
    if (s.value.trim().toLowerCase() === UNKNOWN_VALUE && key !== i.state.pending) continue // don't invent unknowns
    const v = normalizeSlotValue(key, s.value, i.nowMs)
    if (!v) continue
    slots.push({ key, value: v.value, value_ur: v.value_ur ?? null, value_num: v.value_num ?? null, unit: v.unit ?? s.unit ?? ATTRIBUTE_KEYS[key]?.unit ?? null, confidence: s.confidence, origin: 'ai' })
  }
  out.slots = slots
  out.place_text = ai.place_text ?? base.place_text
  out.cleaned_place_query = ai.cleaned_place_query
  out.safe_to_talk = base.safe_to_talk ?? ai.safe_to_talk
  out.is_spam = ai.is_spam && !slots.length && !base.category
  out.confirms = base.confirms ?? ai.confirms
  out.summary_en = ai.summary_en || null
  out.summary_ur = ai.summary_ur || null

  trace({
    agent: 'intake', step: 'classify', conversation_id: i.conversationId ?? null, report_id: i.reportId ?? null, public: true,
    input_summary: i.text.slice(0, 200), output_summary: `${out.intent} / ${out.category ?? 'unknown'} / ${out.urgency ?? '-'}${out.summary_en ? `: ${out.summary_en}` : ''}`,
    reason: base.keyword ? `keywords: ${base.keyword.matched.join(', ')}` : null, model, latency_ms: ms,
  })
  if (slots.length) {
    trace({
      agent: 'intake', step: 'extract_slots', conversation_id: i.conversationId ?? null, report_id: i.reportId ?? null,
      output_summary: slots.map((s) => `${s.key}=${s.value}`).join(', '),
      reason: `pending: ${i.state.pending ?? 'none'}; origins: ${[...new Set(slots.map((s) => s.origin))].join('/')}`,
      model, latency_ms: ms,
    })
  }
  return out
}
