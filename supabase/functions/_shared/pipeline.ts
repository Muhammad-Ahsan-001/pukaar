// Reporting pipeline (docs/CONTRACT-PUKAAR.md §10). Used by process-report (W5) and hamdard / hamdard-tools (W4).
//
//   dispatchFirst(i)    <= 1 s, NO AI: attach_candidate() or a new cluster, insert the report, alert units now
//                       (dispatch agent). Idempotent on (userId, clientId). SOS / fire / accident / critical never wait.
//   createReport(i)     every non-conversation input path. Media in parallel (transcribe 15 s cap ∥ photo download),
//                       instant keywords (+ dispatch-first on a tile hint or keyword hit before any AI result), then the
//                       fast classifier (6 s) ∥ photo vision → insert → dispatch when routable → respond (pin < 5 s);
//                       embedding, duplicate check, verification and late facts run in enrichReport() in background().
//                       Never fails because of AI: keyword / hint fallback, ai_degraded = quota | timeout | error.
//   enrichReport(id)    background: transcript retry, full extraction, embedding, duplicate merge / flag,
//                       verification score + routing when verified, facts -> report_attributes. Never throws.
// Time rule (§9): base for relative durations = clampCapturedAt(captured_at) (offline replay), PKT clock maths.
import { classifyPhoto, detectNoSpeech, embed, extractReport, type ExtractionPlus, type PhotoClass, transcribe } from './ai.ts'
import { isQuotaError } from './aiCore.ts'
import { FOOD_DEFAULT_SAFE_HOURS, DEMO_BROADCAST } from './config.ts'
import {
  ATTRIBUTE_KEYS,
  type ActionCard,
  type AttributeInput,
  type AttributeSource,
  type AttrView,
  type Category,
  CATEGORY_KEYS,
  type Lang,
  type LocationMode,
  type LocationSource,
  MAX_FOLLOWUP_QUESTIONS,
  PLAYBOOKS,
  type ReportChannel,
  type ReportStatus,
  type SlotSpec,
  UNKNOWN_VALUE,
  type Urgency,
} from './contract.ts'
import { actionCardsFor, dispatchCluster } from './agents/dispatch.ts'
import { scoreCluster, verifyReport } from './agents/verification.ts'
import { isDispatchFirst, normAnswer, urgencyFloor } from './dispatchRules.ts'
import { type GeocodeResult, geocodeReport, isValidLatLng, parsePoint, pointWkt } from './geocode.ts'
import { background, HttpError } from './http.ts'
import { keywordCategory } from './keywords.ts'
import { categoryLabel } from './notify.ts'
import { writeAttributes } from './reportAttributes.ts'
import { escalateCluster, listRouted } from './route.ts'
import { adminClient } from './supabase.ts'
import { clampCapturedAt, parseSafeFor } from './time.ts'
import { stripPhones, trace } from './trace.ts'
import type { ProcessReportResponse, RoutedOrg } from './types.ts'

export interface CreateReportInput {
  userId: string; clientId: string; channel: ReportChannel; uiLanguage: Lang
  text?: string | null; transcript?: string | null; audioPath?: string | null; imagePaths?: string[]
  lat?: number | null; lng?: number | null; accuracyM?: number | null; locationSource?: LocationSource | null
  locationMode?: LocationMode | null; addressText?: string | null
  categoryHint?: Category | null; urgencyHint?: Urgency | null; userUrgency?: 'emergency' | 'urgent' | 'can_wait' | null
  attributes?: AttributeInput[]; conversationId?: string | null; capturedAt?: string | null
  /** finalise a dispatch-first report instead of inserting */
  existingReportId?: string | null
  isDemo?: boolean
  /** extra report_media rows (e.g. every voice turn of a legacy intake conversation) */
  extraAudioPaths?: string[]
}

export interface DispatchFirstInput {
  userId: string; clientId: string; channel: ReportChannel; uiLanguage: Lang
  category: Category; urgency: Urgency; lat: number; lng: number; locationSource: LocationSource; locationMode: LocationMode | null
  summaryUr?: string | null; summaryEn?: string | null; attributes?: AttributeInput[]; conversationId?: string | null; isDemo: boolean
}

export interface DispatchFirstResult { reportId: string; clusterId: string; attached: boolean; actions: ActionCard[]; ms: number }

type AiDegraded = 'quota' | 'timeout' | 'error'

const TRANSCRIBE_TIMEOUT_MS = 15_000
const CLASSIFY_TIMEOUT_MS = 6_000
// photo on the report path: the fast model (classifyPhoto fast, ~2-3 s); a miss is retried in the background with
// the full vision model (enrichReport 1b), so the pin stays < 5 s (QA 2026-12-04: vision model took 6.7 s on the edge)
const VISION_TIMEOUT_MS = 4_500
// overall wall-clock caps on the report path (withFallback may try a second model after the first times out; that
// second try belongs to the background, not to the pin). enrichReport() retries whatever missed its cap.
const TRANSCRIBE_DEADLINE_MS = 20_000
const CLASSIFY_DEADLINE_MS = 6_500
const VISION_DEADLINE_MS = 5_000
const ATTACH_RADIUS_M = 150
const ATTACH_HOURS = 6
const MERGE_SIMILARITY = 0.85
const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_AUDIO_BYTES = 24 * 1024 * 1024

/** Spam / not-a-report: kind, never accusing (contract §2.2 "spam rejected politely"). */
export const REJECTED_MESSAGE = {
  message_en: 'Thank you. This does not look like a report of a local problem, so it was not put on the map. ' +
    'If something is wrong, please tell us again in a few words: what happened and where.',
  message_ur: 'شکریہ۔ یہ کسی مقامی مسئلے کی رپورٹ نہیں لگتی، اس لیے اسے نقشے پر نہیں لگایا گیا۔ ' +
    'اگر کوئی مسئلہ ہے تو چند لفظوں میں دوبارہ بتائیں: کیا ہوا اور کہاں۔',
}
export const NO_SPEECH_MESSAGE = {
  message_en: 'We could not hear anything in the voice note. Please press the mic and speak again, or type it, or send a photo.',
  message_ur: 'آواز میں کچھ سنائی نہیں دیا۔ براہ کرم مائیک دبا کر دوبارہ بولیں، یا لکھ کر بتائیں، یا تصویر بھیجیں۔',
}
export const TOO_SHORT_MESSAGE = {
  message_en: 'We heard only a word or two. Please say a little more: what is the problem, and where is it?',
  message_ur: 'ہمیں صرف ایک دو لفظ سنائی دیے۔ براہ کرم تھوڑا اور بتائیں: مسئلہ کیا ہے اور کہاں ہے؟',
}

// ------------------------------------------------------------------------------------------- small helpers

const URG_RANK: Record<Urgency, number> = { low: 0, medium: 1, high: 2, critical: 3 }
const maxU = (a: Urgency, b: Urgency | null | undefined): Urgency => (b && URG_RANK[b] > URG_RANK[a] ? b : a)
const USER_URGENCY_FLOOR: Record<string, Urgency> = { emergency: 'high', urgent: 'medium', can_wait: 'low' }
const isCategory = (c: unknown): c is Category => typeof c === 'string' && (CATEGORY_KEYS as string[]).includes(c)
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const words = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().split(' ').slice(0, n).join(' ')

function degradedOf(e: unknown): AiDegraded {
  if (isQuotaError(e)) return 'quota'
  return /timeout|timed out|abort/i.test(errMsg(e)) ? 'timeout' : 'error'
}
function worse(a: AiDegraded | null, b: AiDegraded | null): AiDegraded | null {
  const rank = { error: 1, timeout: 2, quota: 3 } as const
  if (!a) return b
  if (!b) return a
  return rank[b] > rank[a] ? b : a
}

/** Resolve with `p`, or null after `ms` (p keeps running; its late rejection is handled by the race). */
function deadline<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => { onTimeout?.(); resolve(null) }, ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** Facts where the instant keyword wins over the AI (over-triage is the safe side): the rest prefer the AI. */
const SAFETY_FACT_KEYS = new Set(['conscious', 'breathing', 'heavy_bleeding', 'people_trapped', 'people_stranded', 'weapon', 'happening_now', 'safe_to_talk', 'injured_count'])

/** A spoken duration / clock time worth reading from the whole transcript (never bare 'kal raat', 'do din'). */
const EXPLICIT_TIME = /(?:\d|aadh|adh|dedh|dhai)\S*\s*(?:ghant|gant|hour|hr|min|گھنٹ|منٹ)|\d{1,2}\s*(?:baje|bajay|bje|am|pm|بجے)|\d{1,2}:\d{2}/i
const SAFE_CUE = /(?<![a-z])(?:tak|theek|thik|safe|fresh|good for|kharab|kharaab|until|till)(?![a-z])|تک|ٹھیک|خراب/i

function inputModesFor(channel: ReportChannel): string[] {
  if (channel === 'photo') return ['photo']
  if (channel === 'photo_voice') return ['photo', 'voice']
  if (channel === 'text' || channel === 'hamdard_text') return ['text']
  return ['voice']
}

function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)))
  return btoa(s)
}

function audioMime(path: string, blobType: string): string {
  if (blobType && /^(audio|video)\//.test(blobType)) return blobType.split(';')[0]
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    webm: 'audio/webm', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', mp4: 'audio/mp4',
    mp3: 'audio/mpeg', mpeg: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', '3gp': 'audio/3gpp',
  }
  return map[ext] ?? 'audio/webm'
}

/** latest value per key (later wins) as a plain map for the code rules (isDispatchFirst / urgencyFloor). */
function attrMap(list: AttributeInput[]): Record<string, string> {
  const m: Record<string, string> = {}
  for (const a of list) if (a?.key && a.value) m[a.key] = String(a.value)
  return m
}

/** Merge attribute lists: the first list wins per key (pass the most trusted source first). */
function mergeAttrs(...lists: AttributeInput[][]): AttributeInput[] {
  const seen = new Set<string>()
  const out: AttributeInput[] = []
  for (const list of lists) {
    for (const a of list) {
      const key = String(a?.key ?? '').trim()
      const value = String(a?.value ?? '').trim()
      if (!key || !value || seen.has(key)) continue
      seen.add(key)
      out.push({ ...a, key, value: stripPhones(value).slice(0, 200) })
    }
  }
  return out
}

function fromMap(m: Record<string, string>, source: AttributeSource, confidence: number): AttributeInput[] {
  return Object.entries(m).map(([key, value]) => ({ key, value, source, confidence, unit: ATTRIBUTE_KEYS[key]?.unit ?? null }))
}

/** Is the caller a judge session (§8.3): DEMO_BROADCAST on and (demo profile or a location mode was sent)? */
export async function judgeSession(userId: string, locationMode: LocationMode | null | undefined): Promise<boolean> {
  if (!DEMO_BROADCAST) return false
  if (locationMode) return true
  try {
    const { data } = await adminClient().from('profiles').select('is_demo').eq('id', userId).maybeSingle()
    return Boolean((data as { is_demo?: boolean } | null)?.is_demo)
  } catch {
    return false
  }
}

// ------------------------------------------------------------------------------------------- follow-up preview

const Q = (ur: string, en: string, roman: string) => ({ question_ur: ur, question_en: en, question_roman: roman })
const YES_NO = [
  { value: 'yes', label_en: 'Yes', label_ur: 'ہاں', icon: 'check' },
  { value: 'no', label_en: 'No', label_ur: 'نہیں', icon: 'x' },
  { value: UNKNOWN_VALUE, label_en: "Don't know", label_ur: 'پتا نہیں', icon: 'help' },
]
const FOLLOWUP_QUESTIONS: Record<string, ReturnType<typeof Q> & { chips?: { value: string; label_en: string; label_ur: string; icon?: string }[] }> = {
  food_type: Q('کون سا کھانا ہے؟', 'What food is it?', 'Kaun sa khana hai?'),
  servings: {
    ...Q('کتنے لوگوں کا ہوگا؟', 'How many people will it feed?', 'Kitne logon ka hoga?'),
    chips: ['10', '25', '50', '100'].map((v) => ({ value: v, label_en: v, label_ur: v })),
  },
  safe_for: {
    ...Q('یہ کب تک ٹھیک رہے گا؟', 'How long will it stay fresh?', 'Kab tak theek rahega?'),
    chips: [
      { value: '2 ghante', label_en: '2 hours', label_ur: '2 گھنٹے' },
      { value: '4 ghante', label_en: '4 hours', label_ur: '4 گھنٹے' },
      { value: '6 ghante', label_en: '6 hours', label_ur: '6 گھنٹے' },
      { value: 'raat 10 baje tak', label_en: 'Until 10 pm', label_ur: 'رات 10 بجے تک' },
    ],
  },
  people_trapped: { ...Q('کیا کوئی اندر پھنسا ہوا ہے؟', 'Is anyone trapped inside?', 'Kya koi andar phansa hua hai?'), chips: YES_NO },
  spreading: { ...Q('کیا آگ پھیل رہی ہے؟', 'Is the fire spreading?', 'Kya aag phail rahi hai?'), chips: YES_NO },
  injured_count: {
    ...Q('کتنے لوگ زخمی ہیں؟', 'How many people are hurt?', 'Kitne log zakhmi hain?'),
    chips: ['1', '2', '3', '5'].map((v) => ({ value: v, label_en: v, label_ur: v })),
  },
  conscious: { ...Q('کیا وہ ہوش میں ہیں؟', 'Are they conscious?', 'Kya woh hosh mein hain?'), chips: YES_NO },
  heavy_bleeding: { ...Q('کیا بہت خون بہہ رہا ہے؟', 'Is there heavy bleeding?', 'Kya bohat khoon beh raha hai?'), chips: YES_NO },
  hazard_type: Q('کس قسم کا خطرہ ہے؟', 'What kind of danger is it?', 'Kis qisam ka khatra hai?'),
  happening_now: { ...Q('کیا یہ ابھی ہو رہا ہے؟', 'Is it happening right now?', 'Kya yeh abhi ho raha hai?'), chips: YES_NO },
  safe_to_talk: { ...Q('کیا آپ محفوظ طریقے سے بات کر سکتے ہیں؟', 'Can you talk safely?', 'Kya aap mehfooz tareeqay se baat kar sakte hain?'), chips: YES_NO },
  issue_type: Q('پانی کا کیا مسئلہ ہے؟', 'What is the water problem?', 'Pani ka kya masla hai?'),
  what_happening: Q('کیا ہوا ہے؟', 'What is happening?', 'Kya hua hai?'),
  people_affected: {
    ...Q('کتنے لوگ متاثر ہیں؟', 'How many people are affected?', 'Kitne log mutasir hain?'),
    chips: ['1', '2', '5', '10'].map((v) => ({ value: v, label_en: v, label_ur: v })),
  },
  water_depth: Q('پانی کتنا گہرا ہے؟', 'How deep is the water?', 'Pani kitna gehra hai?'),
  // critical extras, asked after dispatch (§5.4), each answer is "New info" on the responder dashboard
  vehicles_count: {
    ...Q('کتنی گاڑیاں ہیں؟', 'How many vehicles are involved?', 'Kitni gaariyan hain?'),
    chips: ['1', '2', '3', '4'].map((v) => ({ value: v, label_en: v, label_ur: v })),
  },
  road_blocked: { ...Q('کیا راستہ بند ہے؟', 'Is the road blocked?', 'Kya rasta band hai?'), chips: YES_NO },
  gas_cylinders: { ...Q('کیا قریب گیس سلنڈر ہیں؟', 'Are there gas cylinders nearby?', 'Kya qareeb gas cylinder hain?'), chips: YES_NO },
  building_type: Q('یہ کس قسم کی عمارت ہے؟', 'What kind of building is it?', 'Yeh kis qisam ki imarat hai?'),
  floor: Q('آگ کس منزل پر ہے؟', 'Which floor is the fire on?', 'Aag kis manzil par hai?'),
  weapon: { ...Q('کیا ان کے پاس ہتھیار ہے؟', 'Do they have a weapon?', 'Kya un ke paas hathyar hai?'), chips: YES_NO },
  suspect_present: { ...Q('کیا وہ شخص ابھی وہیں ہے؟', 'Is the person still there?', 'Kya woh shakhs abhi wahin hai?'), chips: YES_NO },
  breathing: { ...Q('کیا وہ سانس لے رہے ہیں؟', 'Are they breathing?', 'Kya woh saans le rahe hain?'), chips: YES_NO },
  water_rising: { ...Q('کیا پانی بڑھ رہا ہے؟', 'Is the water rising?', 'Kya pani barh raha hai?'), chips: YES_NO },
  people_stranded: { ...Q('کیا کوئی پانی میں پھنسا ہے؟', 'Is anyone stranded in the water?', 'Kya koi pani mein phansa hai?'), chips: YES_NO },
}

/**
 * Missing required slots, in playbook order, at most 3 (§5.4). 'location' is never asked when a point is known;
 * food: pickup_window is never asked (pickup_until = safe_until), food_type only when nothing was described.
 */
export function missingSlots(category: Category, known: Record<string, string>, o: { hasPoint: boolean; described: boolean; critical?: boolean }): SlotSpec[] {
  const pb = PLAYBOOKS[category]
  if (!pb) return []
  const out: SlotSpec[] = []
  // critical (dispatched first): after the required slots, keep asking the playbook extras (§5.4)
  const keys = o.critical ? [...pb.required, ...pb.extras] : pb.required
  for (const key of keys) {
    if (known[key] !== undefined && known[key] !== '') continue
    if (key === 'location' && o.hasPoint) continue
    if (category === 'food' && key === 'pickup_window') continue
    if (category === 'food' && key === 'food_type' && o.described) continue
    const q = FOLLOWUP_QUESTIONS[key]
    if (!q) continue
    const spec = ATTRIBUTE_KEYS[key]
    out.push({
      key,
      label_en: spec?.label_en ?? key,
      label_ur: spec?.label_ur ?? key,
      required: pb.required.includes(key),
      question_ur: q.question_ur,
      question_en: q.question_en,
      question_roman: q.question_roman,
      quick_replies: (q.chips ?? []).map((c) => ({ key, ...c })),
    })
    if (out.length >= MAX_FOLLOWUP_QUESTIONS) break
  }
  return out
}

// ------------------------------------------------------------------------------------------- DB helpers

const REPORT_COLS = 'id, reporter_id, client_id, cluster_id, category, urgency, status, confidence, ai_reason, title_en, title_ur, ' +
  'summary_en, summary_ur, canonical_en, transcript, language, is_spam, spam_reason, ai_provider, food_servings, food_type, safe_until, ' +
  'extraction, photo_check, location, location_hints, address_text, created_at, captured_at, channel, location_mode, is_demo, ' +
  'dispatched_first_at, enrichment_status, ai_degraded, conversation_id, embedding_model'

interface ReportRow {
  id: string; reporter_id: string; client_id: string; cluster_id: string | null; category: Category; urgency: Urgency
  status: ReportStatus; confidence: number; ai_reason: string | null; title_en: string | null; title_ur: string | null
  summary_en: string | null; summary_ur: string | null; canonical_en: string | null; transcript: string | null
  language: string | null; is_spam: boolean; spam_reason: string | null; ai_provider: string | null
  food_servings: number | null; food_type: string | null; safe_until: string | null
  extraction: Record<string, unknown> | null; photo_check: Record<string, unknown> | null; location: unknown
  location_hints: string[] | null; address_text: string | null; created_at: string; captured_at: string | null
  channel: string | null; location_mode: string | null; is_demo: boolean; dispatched_first_at: string | null
  enrichment_status: 'pending' | 'done' | 'failed'; ai_degraded: AiDegraded | null; conversation_id: string | null
  embedding_model: string | null
}

async function findByClient(userId: string, clientId: string): Promise<ReportRow | null> {
  const { data, error } = await adminClient().from('reports').select(REPORT_COLS)
    .eq('reporter_id', userId).eq('client_id', clientId).maybeSingle()
  if (error) throw new Error(`idempotency lookup failed: ${error.message}`)
  return (data as unknown as ReportRow) ?? null
}

async function loadReport(id: string): Promise<ReportRow | null> {
  const { data, error } = await adminClient().from('reports').select(REPORT_COLS).eq('id', id).maybeSingle()
  if (error) throw new Error(`report lookup failed: ${error.message}`)
  return (data as unknown as ReportRow) ?? null
}

/**
 * attach_candidate() (W5 migration); null when the RPC is missing or nothing is near.
 * Judge sessions (§8.3): every judge reports from the same Islamabad demo pin / confirmed demo spots, so proximity is
 * no evidence of "the same incident" there, and joining a cluster whose units were already alerted would swallow the
 * judge's alarm (dispatchCluster never re-alerts an org). For demo reports a candidate that already has assignments is
 * skipped: the report gets its own pin and alarm, and enrichReport() flags clusters.possible_duplicate_of by embedding.
 */
async function attachCandidate(category: Category, lat: number, lng: number, o: { demo?: boolean } = {}): Promise<string | null> {
  try {
    const { data, error } = await adminClient().rpc('attach_candidate', {
      p_category: category, p_lat: lat, p_lng: lng, p_radius_m: ATTACH_RADIUS_M, p_hours: ATTACH_HOURS,
    })
    if (error) {
      if (error.code !== 'PGRST202') console.warn('[pipeline] attach_candidate failed', error.message)
      return null
    }
    const id = typeof data === 'string' ? data : null
    if (id && o.demo) {
      const { count, error: cErr } = await adminClient().from('assignments').select('id', { count: 'exact', head: true }).eq('cluster_id', id)
      if (cErr || (count ?? 0) > 0) return null
    }
    return id
  } catch (e) {
    console.warn('[pipeline] attach_candidate threw', errMsg(e))
    return null
  }
}

async function recompute(clusterId: string): Promise<void> {
  const { error } = await adminClient().rpc('recompute_cluster', { p_cluster_id: clusterId })
  if (error) console.warn('[pipeline] recompute_cluster failed', error.message)
}

async function currentAttrs(reportId: string): Promise<AttrView[]> {
  try {
    const { data, error } = await adminClient().from('report_attributes_current').select('*').eq('report_id', reportId)
    if (error) return []
    return ((data ?? []) as AttrView[]).map((a) => ({
      key: a.key, label_en: a.label_en, label_ur: a.label_ur, value: a.value, value_ur: a.value_ur ?? null,
      value_num: a.value_num == null ? null : Number(a.value_num), value_ts: a.value_ts ?? null, unit: a.unit ?? null,
      source: a.source, confidence: Number(a.confidence ?? 1), icon: a.icon ?? 'info', severity: a.severity ?? 'info',
      is_new_info: Boolean(a.is_new_info), created_at: a.created_at ?? null,
    }))
  } catch {
    return []
  }
}

async function safeWriteAttributes(reportId: string, attrs: AttributeInput[], createdBy: string | null, baseTime: string | null, newInfo = false): Promise<void> {
  if (!attrs.length) return
  try {
    await writeAttributes(reportId, attrs, { createdBy, baseTime, ...(newInfo ? { newInfo: true } : {}) })
  } catch (e) {
    console.warn('[pipeline] writeAttributes failed', errMsg(e))
  }
}

const publicRouted = (o: RoutedOrg) => ({ org_name: o.org_name, org_type: o.org_type, distance_m: o.distance_m })

/** The response for a stored report (idempotent replay and the normal path share it). */
async function resultFor(r: ReportRow, extra: {
  t0: number; routed?: RoutedOrg[]; actions?: ActionCard[]; transcript?: string; hasPoint?: boolean
  location?: { lat: number; lng: number; source: string; label?: string }
}): Promise<ProcessReportResponse & { location?: { lat: number; lng: number; source: string; label?: string } }> {
  const ex = r.extraction as { _pipeline?: { similarity?: number | null; described?: boolean } } | null
  const base: ProcessReportResponse = {
    report_id: r.id,
    cluster_id: r.cluster_id,
    is_duplicate: false,
    similarity: ex?._pipeline?.similarity ?? null,
    status: r.status,
    confidence: r.confidence ?? 0,
    category: r.category,
    urgency: r.urgency,
    title_en: r.title_en ?? '',
    title_ur: r.title_ur ?? '',
    summary_en: r.summary_en ?? '',
    summary_ur: r.summary_ur ?? '',
    ai_reason: r.ai_reason,
    routed: [],
    ai_provider: 'openai',
    transcript: extra.transcript ?? r.transcript ?? undefined,
    food: r.category === 'food' && r.safe_until
      ? { servings: r.food_servings ?? 0, safe_until: r.safe_until, food_type: r.food_type ?? '' }
      : null,
    actions: [],
    attributes: [],
    followup: { needed: false, missing_slots: [] },
    dispatched_first: Boolean(r.dispatched_first_at),
    enrichment: r.enrichment_status,
    ai_degraded: r.ai_degraded,
    pipeline_ms: Date.now() - extra.t0,
  }
  if (r.is_spam || !r.cluster_id) {
    return { ...base, cluster_id: null, rejected: { reason: r.spam_reason ?? 'not a local issue', ...REJECTED_MESSAGE } }
  }
  const [cl, routed, actions, attributes] = await Promise.all([
    adminClient().from('clusters').select('status, confidence, ai_reason, primary_report_id').eq('id', r.cluster_id).maybeSingle()
      .then((x) => x.data as { status: ReportStatus; confidence: number; ai_reason: string | null; primary_report_id: string | null } | null),
    extra.routed ? Promise.resolve(extra.routed) : listRouted(r.cluster_id).catch(() => [] as RoutedOrg[]),
    extra.actions ? Promise.resolve(extra.actions) : actionCardsFor(r.cluster_id),
    currentAttrs(r.id),
  ])
  const known: Record<string, string> = {}
  for (const a of attributes) known[a.key] = a.value
  const missing = missingSlots(r.category, known, {
    hasPoint: extra.hasPoint ?? true,
    described: ex?._pipeline?.described ?? Boolean(r.transcript || r.title_en),
    critical: Boolean(r.dispatched_first_at),
  })
  return {
    ...base,
    is_duplicate: Boolean(cl?.primary_report_id && cl.primary_report_id !== r.id),
    status: cl?.status ?? base.status,
    confidence: cl?.confidence ?? base.confidence,
    ai_reason: cl?.ai_reason ?? base.ai_reason,
    routed: routed.map(publicRouted),
    actions,
    attributes,
    followup: { needed: missing.length > 0, missing_slots: missing },
    ...(extra.location ? { location: extra.location } : {}),
  }
}

// ------------------------------------------------------------------------------------------- dispatchFirst

function placeholderTitles(category: Category, sumEn: string | null | undefined, sumUr: string | null | undefined, attrs: Record<string, string>) {
  const label = categoryLabel(category)
  const n = Number(attrs.injured_count ?? attrs.people_affected ?? '')
  const extraEn = Number.isFinite(n) && n > 0 ? ` — ${n} hurt` : attrs.people_trapped === 'yes' ? ' — people trapped' : ''
  const extraUr = Number.isFinite(n) && n > 0 ? ` — ${n} زخمی` : attrs.people_trapped === 'yes' ? ' — لوگ پھنسے ہیں' : ''
  const en = sumEn ? stripPhones(words(sumEn, 8)) : `${label.en} reported${extraEn}`
  const ur = sumUr ? stripPhones(words(sumUr, 8)) : `${label.ur} کی اطلاع${extraUr}`
  return {
    title_en: en, title_ur: ur,
    summary_en: sumEn ? stripPhones(sumEn).slice(0, 300) : `${label.en} reported. Routed early, details are being checked.`,
    summary_ur: sumUr ? stripPhones(sumUr).slice(0, 300) : `${label.ur} کی اطلاع ملی ہے۔ فوری طور پر متعلقہ اداروں کو بھیجی گئی، تفصیل کی جانچ جاری ہے۔`,
  }
}

/** <= 1 s, no AI; idempotent on (userId, clientId). */
export async function dispatchFirst(i: DispatchFirstInput): Promise<DispatchFirstResult> {
  const t0 = Date.now()
  const admin = adminClient()
  if (!isValidLatLng(i.lat, i.lng)) throw new HttpError(400, 'dispatchFirst needs a valid point', 'bad_request')
  const prior = await findByClient(i.userId, i.clientId)
  if (prior?.cluster_id) {
    return { reportId: prior.id, clusterId: prior.cluster_id, attached: false, actions: await actionCardsFor(prior.cluster_id), ms: Date.now() - t0 }
  }
  const attrs = mergeAttrs(i.attributes ?? [])
  const am = attrMap(attrs)
  const category: Category = isCategory(i.category) ? i.category : 'other'
  const urgency = maxU(maxU(i.urgency ?? 'high', urgencyFloor(category, am)), 'high')
  const titles = placeholderTitles(category, i.summaryEn, i.summaryUr, am)
  const nowIso = new Date().toISOString()

  let clusterId = await attachCandidate(category, i.lat, i.lng, { demo: i.isDemo })
  const attached = Boolean(clusterId)
  let createdCluster = false
  if (!clusterId) {
    const { data, error } = await admin.from('clusters').insert({
      category, urgency, centroid: pointWkt(i.lat, i.lng), status: 'unconfirmed', confidence: 0,
      ...titles, last_report_at: nowIso, dispatched_first: true, is_demo: i.isDemo,
    }).select('id').single()
    if (error) throw new Error(`cluster insert failed: ${error.message}`)
    clusterId = (data as { id: string }).id
    createdCluster = true
  }
  const cid = clusterId as string
  const { data: rep, error: repErr } = await admin.from('reports').insert({
    reporter_id: i.userId, client_id: i.clientId, cluster_id: cid, category, urgency, ...titles,
    canonical_en: null, transcript: i.summaryUr || i.summaryEn || null, language: i.uiLanguage,
    input_modes: inputModesFor(i.channel),
    location: pointWkt(i.lat, i.lng), location_source: i.locationSource, status: 'unconfirmed', confidence: 0, is_spam: false,
    channel: i.channel, conversation_id: i.conversationId ?? null, location_mode: i.locationMode ?? null, is_demo: i.isDemo,
    dispatched_first_at: nowIso, enrichment_status: 'pending', ai_provider: 'none',
    extraction: { _pipeline: { dispatch_first: true, awaiting_content: true, described: Boolean(i.summaryEn || i.summaryUr) } },
  }).select('id').single()
  if (repErr) {
    if (createdCluster) await admin.from('clusters').delete().eq('id', cid)
    if (repErr.code === '23505') {
      const again = await findByClient(i.userId, i.clientId)
      if (again?.cluster_id) return { reportId: again.id, clusterId: again.cluster_id, attached: false, actions: await actionCardsFor(again.cluster_id), ms: Date.now() - t0 }
    }
    throw new Error(`report insert failed: ${repErr.message}`)
  }
  const reportId = (rep as { id: string }).id
  await Promise.all([
    createdCluster
      ? admin.from('clusters').update({ primary_report_id: reportId }).eq('id', cid).then(() => undefined)
      : admin.from('clusters').update({ last_report_at: nowIso, dispatched_first: true }).eq('id', cid).eq('status', 'unconfirmed').then(() => undefined),
    safeWriteAttributes(reportId, attrs, i.userId, null),
  ])
  await recompute(cid)
  const d = await dispatchCluster(cid, {
    reason: 'dispatch_first', demo: i.isDemo, reportId, lat: i.lat, lng: i.lng, locationMode: i.locationMode,
  })
  if (d.routed.length) {
    background(Promise.resolve(admin.from('clusters').update({ first_alerted_at: new Date().toISOString() }).eq('id', cid).is('first_alerted_at', null)))
  }
  const ms = Date.now() - t0
  trace({
    agent: 'dispatch', step: 'dispatch_first', report_id: reportId, cluster_id: cid, conversation_id: i.conversationId ?? null,
    input_summary: `${category} / ${urgency} at ${i.lat.toFixed(4)},${i.lng.toFixed(4)} (${i.locationSource})`,
    output_summary: d.noResponder ? 'no responder in range' : `alerted ${d.routed.map((r) => r.org_name).join(', ')}`,
    reason: 'Critical signal (category + location): routed before any AI check. Unconfirmed.',
    latency_ms: ms, status: d.noResponder ? 'skipped' : 'ok', public: true,
    data: { attached, channel: i.channel },
  })
  return { reportId, clusterId: cid, attached, actions: d.actions, ms }
}

// ------------------------------------------------------------------------------------------- createReport

interface Media { transcript: string; transcribeFailed: AiDegraded | null; images: { path: string; url: string }[]; transcribeModel: string | null }

async function loadMedia(i: CreateReportInput): Promise<Media> {
  const admin = adminClient()
  const audioP: Promise<{ text: string; model: string | null; failed: AiDegraded | null }> = (async () => {
    if (i.transcript?.trim()) return { text: i.transcript.trim(), model: null, failed: null }
    if (!i.audioPath) return { text: '', model: null, failed: null }
    const t = Date.now()
    try {
      const { data: blob, error } = await admin.storage.from('report-audio').download(i.audioPath)
      if (error || !blob) throw new Error(`audio download failed: ${error?.message ?? 'no data'}`)
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (!bytes.byteLength) throw new Error('audio file is empty')
      if (bytes.byteLength > MAX_AUDIO_BYTES) throw new Error('audio file too large')
      const r = await deadline(
        transcribe(bytes, audioMime(i.audioPath, blob.type), i.uiLanguage === 'en' ? 'auto' : 'ur', { timeoutMs: TRANSCRIBE_TIMEOUT_MS }),
        TRANSCRIBE_DEADLINE_MS,
      )
      if (!r) throw new Error(`transcription timeout after ${TRANSCRIBE_DEADLINE_MS} ms (retried in the background)`)
      return { text: r.text.trim(), model: r.meta.model, failed: null }
    } catch (e) {
      console.error('[pipeline] transcribe failed', errMsg(e))
      trace({ agent: 'intake', step: 'classify', input_summary: 'voice note', output_summary: `transcription failed: ${errMsg(e)}`, latency_ms: Date.now() - t, status: 'error' })
      return { text: '', model: null, failed: degradedOf(e) }
    }
  })()
  const [a, images] = await Promise.all([audioP, loadImages(i.imagePaths ?? [])])
  return { transcript: a.text, transcribeFailed: a.failed, images, transcribeModel: a.model }
}

/** Photos from the public report-images bucket as data: URLs for vision (max 3; failures are skipped). */
async function loadImages(paths: string[]): Promise<{ path: string; url: string }[]> {
  const admin = adminClient()
  const xs = await Promise.all(paths.slice(0, 3).map(async (path) => {
    try {
      const { data: blob, error } = await admin.storage.from('report-images').download(path)
      if (error || !blob) throw new Error(error?.message ?? 'no data')
      if (blob.size > MAX_IMAGE_BYTES) throw new Error('image too large')
      const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg'
      return { path, url: `data:${mime};base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}` }
    } catch (e) {
      console.warn('[pipeline] image download failed', path, errMsg(e))
      return null
    }
  }))
  return xs.filter((x): x is { path: string; url: string } => x !== null)
}

function hasNewContent(i: CreateReportInput): boolean {
  return Boolean(i.text?.trim() || i.transcript?.trim() || i.audioPath || i.imagePaths?.length || i.attributes?.length)
}

/** Idempotent on (userId, clientId). */
export async function createReport(i: CreateReportInput): Promise<ProcessReportResponse> {
  const t0 = Date.now()
  const admin = adminClient()
  const point = isValidLatLng(i.lat, i.lng) ? { lat: i.lat as number, lng: i.lng as number } : null

  // ---- 0. idempotency: replay the stored result, or finalise a dispatch-first report with the new content
  const prior = i.existingReportId ? await loadReport(i.existingReportId) : await findByClient(i.userId, i.clientId)
  if (prior && prior.reporter_id !== i.userId) throw new HttpError(403, 'Not your report', 'forbidden')
  const awaiting = Boolean((prior?.extraction as { _pipeline?: { awaiting_content?: boolean } } | null)?._pipeline?.awaiting_content)
  const finalise = Boolean(prior?.cluster_id && (awaiting || i.existingReportId) && hasNewContent(i))
  if (prior && !finalise) return await resultFor(prior, { t0, hasPoint: true })
  const isDemo = i.isDemo ?? await judgeSession(i.userId, i.locationMode)
  const clientAttrs = mergeAttrs(i.attributes ?? [])
  let degraded: AiDegraded | null = null
  let dispatched: DispatchFirstResult | null = prior?.cluster_id && finalise
    ? { reportId: prior.id, clusterId: prior.cluster_id, attached: false, actions: [], ms: 0 }
    : null
  const steps: Record<string, number> = {}

  const tryDispatchFirst = async (category: Category, urgency: Urgency, attrs: AttributeInput[], why: string) => {
    if (dispatched || !point) return
    const df = isDispatchFirst({ category, urgency, userUrgency: i.userUrgency ?? null, attrs: attrMap(attrs) })
    if (!df.dispatchFirst) return
    try {
      dispatched = await dispatchFirst({
        userId: i.userId, clientId: i.clientId, channel: i.channel, uiLanguage: i.uiLanguage, category, urgency,
        lat: point.lat, lng: point.lng, locationSource: i.locationSource ?? 'gps', locationMode: i.locationMode ?? null,
        summaryEn: null, summaryUr: null, attributes: attrs, conversationId: i.conversationId ?? null, isDemo,
      })
      steps.dispatch_first = Date.now() - t0
      console.log(`[pipeline] ${i.clientId} dispatch-first (${why}: ${df.reason}) in ${dispatched.ms}ms`)
    } catch (e) {
      console.error('[pipeline] dispatchFirst failed (continuing with the normal path)', errMsg(e))
    }
  }

  // ---- 1. tile hint / typed keywords: dispatch-first BEFORE transcription finishes
  const hintCategory = isCategory(i.categoryHint) && i.categoryHint !== 'other' ? i.categoryHint : null
  const kwTyped = keywordCategory(i.text ?? '')
  const typedSource: AttributeSource = 'text'
  const earlyAttrs = mergeAttrs(clientAttrs, kwTyped ? fromMap(kwTyped.attrs, typedSource, 0.8) : [])
  const mediaP = loadMedia(i)
  // the tile's own urgency only borrows the keyword urgency when the words name the same category
  const hintUrgency = (k: typeof kwTyped) => maxU(i.urgencyHint ?? 'medium', k && k.category === hintCategory ? k.urgency : null)
  if (hintCategory) await tryDispatchFirst(hintCategory, hintUrgency(kwTyped), earlyAttrs, 'hint')
  // words that say fire / accident / bleeding win over a non-critical tile (over-triage is the safe side)
  if (kwTyped) await tryDispatchFirst(kwTyped.category, maxU(kwTyped.urgency, i.urgencyHint), earlyAttrs, 'keyword')

  // ---- 2. media (transcript ∥ photos)
  const media = await mediaP
  steps.media = Date.now() - t0
  if (media.transcribeFailed) degraded = worse(degraded, media.transcribeFailed)
  const typed = (i.text ?? '').trim()
  const voiceRaw = media.transcript
  const speech = detectNoSpeech(voiceRaw, { minWords: typed || media.images.length ? 1 : 2 })
  const voice = speech.no_speech ? '' : voiceRaw.replace(/\s+/g, ' ').trim()
  const allWords = [typed, voice].filter(Boolean).join('\n')
  const kw = voice ? keywordCategory(allWords) : kwTyped
  const voiceSource: AttributeSource = voice ? 'voice' : typedSource
  if (kw && !dispatched) {
    const kwAttrs = mergeAttrs(clientAttrs, fromMap(kw.attrs, voiceSource, 0.8))
    if (hintCategory) await tryDispatchFirst(hintCategory, hintUrgency(kw), kwAttrs, 'hint+keyword')
    await tryDispatchFirst(kw.category, maxU(kw.urgency, i.urgencyHint), kwAttrs, 'keyword')
  }

  // silence: never create a report from nothing (unless something was already dispatched, or transcription failed).
  // A category tile with a point and no media ("Send help now") is a sufficient signal on its own: if dispatchFirst()
  // failed above it is still stored and routed by the normal path below (a 400 here would make the offline queue drop
  // an emergency as a "permanent" error).
  const tileOnly = Boolean(hintCategory && point && !i.audioPath && !i.transcript?.trim() && !i.imagePaths?.length)
  if (!allWords && !media.images.length && !dispatched && !media.transcribeFailed && !clientAttrs.length && !tileOnly) {
    if (i.audioPath || i.transcript) {
      const tooShort = speech.reason === 'too_short'
      return {
        report_id: '', cluster_id: null, is_duplicate: false, similarity: null, status: 'unconfirmed', confidence: 0,
        category: 'other', urgency: 'low', title_en: '', title_ur: '', summary_en: '', summary_ur: '', ai_reason: null,
        routed: [], ai_provider: 'openai', transcript: tooShort ? voiceRaw : undefined, food: null,
        rejected: { reason: 'no_speech', ...(tooShort ? TOO_SHORT_MESSAGE : NO_SPEECH_MESSAGE) },
        actions: [], attributes: [], followup: { needed: false, missing_slots: [] }, dispatched_first: false,
        enrichment: 'done', ai_degraded: null, pipeline_ms: Date.now() - t0,
      }
    }
    if (i.imagePaths?.length) throw new HttpError(422, 'The photos could not be read. Please send them again.', 'media_unavailable')
    throw new HttpError(400, 'Send a voice note, a photo or some text', 'empty_report')
  }

  // ---- 3. fast classify (words) ∥ photo vision
  const extractP: Promise<{ x: ExtractionPlus; model: string } | null> = allWords
    ? deadline(extractReport({
      text: typed || undefined, transcript: voice || undefined, uiLanguage: i.uiLanguage, addressText: i.addressText ?? undefined,
      categoryHint: hintCategory ?? (kw?.category) ?? undefined, timeoutMs: CLASSIFY_TIMEOUT_MS, effort: 'none',
    }).then((r) => ({ x: r.data, model: r.meta.model })).catch((e) => {
      degraded = worse(degraded, degradedOf(e))
      console.error('[pipeline] fast classify failed', errMsg(e))
      return null
    }), CLASSIFY_DEADLINE_MS, () => {
      degraded = worse(degraded, 'timeout')
      console.warn(`[pipeline] fast classify missed its ${CLASSIFY_DEADLINE_MS} ms cap (keyword / hint now, full extraction in the background)`)
    })
    : Promise.resolve(null)
  const visionP: Promise<{ p: PhotoClass; model: string; ms: number } | null> = media.images.length
    ? (() => {
      const tv = Date.now()
      return deadline(classifyPhoto(media.images.map((m) => ({ url: m.url })), { text: allWords || undefined, categoryHint: hintCategory ?? undefined }, { timeoutMs: VISION_TIMEOUT_MS, fast: true })
        .then((r) => ({ p: r.value, model: r.meta.model, ms: Date.now() - tv })).catch((e) => {
          degraded = worse(degraded, degradedOf(e))
          console.error('[pipeline] classifyPhoto failed', errMsg(e))
          return null
        }), VISION_DEADLINE_MS, () => {
        degraded = worse(degraded, 'timeout')
        console.warn(`[pipeline] classifyPhoto missed its ${VISION_DEADLINE_MS} ms cap (retried in the background)`)
      })
    })()
    : Promise.resolve(null)
  const [ext, vis] = await Promise.all([extractP, visionP])
  steps.classify = Date.now() - t0
  const x = ext?.x ?? null
  const photo = vis?.p ?? null
  if (degraded === 'quota') trace({ agent: 'system', step: 'quota', input_summary: i.channel, output_summary: 'AI quota exhausted: keyword / hint fallback', status: 'fallback' })

  // ---- 4. decide (code): category, urgency, spam, facts
  const df = dispatched as DispatchFirstResult | null
  let category: Category = x && x.category !== 'other' ? x.category
    : photo && photo.relevant && photo.category !== 'other' ? photo.category
    : hintCategory ?? kw?.category ?? x?.category ?? photo?.category ?? 'other'
  if (hintCategory && x && x.category === 'other') category = hintCategory
  if (df) category = (prior?.category ?? (await loadReport(df.reportId))?.category ?? category) as Category

  const photoOnlyIrrelevant = !allWords && photo && !photo.relevant && !hintCategory
  // the fast classifier never saw the photo (it runs in parallel with vision): "yeh dekhein" + a photo of a fire is a report
  const isSpam = !df && ((x?.is_spam === true && !kw && !hintCategory && !photo?.relevant) || Boolean(photoOnlyIrrelevant))

  const factSource: AttributeSource = voice ? 'voice' : 'text'
  const photoFacts: AttributeInput[] = photo?.food && category === 'food'
    ? [
      { key: 'food_type', value: photo.food.food_type, source: 'photo', confidence: 0.7 },
      ...(photo.food.servings_estimate ? [{ key: 'servings', value: String(photo.food.servings_estimate), unit: 'persons', source: 'photo' as const, confidence: 0.6 }] : []),
      ...(photo.food.packaging ? [{ key: 'packaging', value: photo.food.packaging, source: 'photo' as const, confidence: 0.6 }] : []),
    ]
    : []
  // precedence: what the client sent > keyword safety facts (over-triage is safe) > AI facts (understands negation,
  // "subah tak" vs "raat 10 baje walima") > other keyword facts > photo estimates
  const kwFacts = kw ? fromMap(kw.attrs, factSource, 0.85) : []
  const attrs = isSpam ? [] : mergeAttrs(
    clientAttrs,
    kwFacts.filter((a) => SAFETY_FACT_KEYS.has(a.key)),
    (x?.facts ?? []).map((f) => ({ key: f.key, value: f.value, unit: f.unit, source: factSource, confidence: 0.8 })),
    kwFacts,
    photoFacts,
  )
  const am = attrMap(attrs)
  let urgency: Urgency = x?.urgency ?? (photo?.relevant ? photo.severity : null) ?? kw?.urgency ?? i.urgencyHint ?? 'medium'
  urgency = maxU(urgency, kw?.category === category ? kw.urgency : null)
  if (photo?.relevant && photo.category === category) urgency = maxU(urgency, photo.severity)
  urgency = maxU(urgency, urgencyFloor(category, am))
  if (i.userUrgency) urgency = maxU(urgency, USER_URGENCY_FLOOR[i.userUrgency])
  if (category === 'food' && urgency === 'critical') urgency = 'high'

  // titles: AI (words) > vision > placeholder from words / category
  const label = categoryLabel(category)
  const fallbackEn = allWords && !/[؀-ۿ]/.test(allWords) ? stripPhones(words(allWords, 8)) : `${label.en} reported`
  const fallbackUr = allWords && /[؀-ۿ]/.test(allWords) ? stripPhones(words(allWords, 8)) : `${label.ur} کی اطلاع`
  const title_en = x?.title_en || photo?.title_en || (photo ? `${label.en} (photo)` : fallbackEn)
  const title_ur = x?.title_ur || photo?.title_ur || (photo ? `${label.ur} (تصویر)` : fallbackUr)
  const summary_en = x?.summary_en || photo?.summary_en || photo?.notes ||
    (media.transcribeFailed && !allWords ? 'Voice report received; the recording is still being processed.' : stripPhones(allWords).slice(0, 300) || title_en)
  const summary_ur = x?.summary_ur || photo?.summary_ur ||
    (media.transcribeFailed && !allWords ? 'آواز کی رپورٹ موصول ہوئی؛ ریکارڈنگ پر ابھی کام جاری ہے۔' : title_ur)

  // ---- 5. food: servings (stated > photo > AI) and safe_until (stated > AI safe_hours > default), base = captured_at
  const baseMs = clampCapturedAt(i.capturedAt, Date.now())
  let foodServings: number | null = null
  let foodType: string | null = null
  let safeUntil: string | null = null
  let safeSource: string | null = null
  if (category === 'food' && !isSpam) {
    const n = Number(String(am.servings ?? '').replace(/[^\d.]/g, ''))
    foodServings = Number.isFinite(n) && n > 0 ? Math.round(n) : photo?.food?.servings_estimate ?? (x?.food?.servings_estimate || null)
    foodType = am.food_type && am.food_type !== UNKNOWN_VALUE ? am.food_type : x?.food?.food_type ?? photo?.food?.food_type ?? null
    const stated = am.safe_for && normAnswer(am.safe_for) !== 'unknown' ? parseSafeFor(am.safe_for, baseMs) : null
    // whole words only for an explicit "N ghante / N baje ... tak / theek" (never 'kal raat', 'do din se')
    const fromWords = !stated && allWords && EXPLICIT_TIME.test(allWords) && SAFE_CUE.test(allWords) ? parseSafeFor(allWords, baseMs) : null
    if (stated || fromWords) {
      safeUntil = (stated ?? fromWords)!.iso
      safeSource = stated ? 'stated' : 'transcript'
    } else if (x?.food?.safe_hours) {
      safeUntil = new Date(baseMs + x.food.safe_hours * 3_600_000).toISOString()
      safeSource = 'extraction'
    } else {
      safeUntil = new Date(baseMs + FOOD_DEFAULT_SAFE_HOURS * 3_600_000).toISOString()
      safeSource = 'default'
    }
  }

  // ---- 6. location: the report point (demo pin / GPS / map), else geocode what was said
  let geocoded: GeocodeResult | null = null
  let loc: { lat: number; lng: number; source: string; label?: string } | null = point ? { ...point, source: i.locationSource ?? 'gps' } : null
  if (!loc && !df) {
    geocoded = await geocodeReport(i.addressText ?? '', x?.location_hints ?? []).catch(() => null)
    if (geocoded) loc = { lat: geocoded.lat, lng: geocoded.lng, source: 'geocoded', label: geocoded.label }
  }
  if (!loc && !df && !isSpam) {
    throw new HttpError(422, 'Where is this? Please pick the place on the map.', 'needs_location', {
      needs_location: { hints: x?.location_hints ?? [] }, transcript: voice || undefined, category, urgency, title_en, title_ur, summary_en, summary_ur,
    })
  }
  const p = loc ?? { lat: 33.6844, lng: 73.0479, source: 'fallback' }

  const inputModes = [...new Set([
    ...(voice || i.audioPath ? ['voice'] : []), ...(media.images.length ? ['photo'] : []), ...(typed ? ['text'] : []),
  ])]
  const pipelineMeta = {
    channel: i.channel, dispatch_first: Boolean(df), keyword: kw ? { category: kw.category, matched: kw.matched } : null,
    extract_model: ext?.model ?? null, extract_fallback: !x, vision_model: vis?.model ?? null, transcribe_model: media.transcribeModel,
    transcribe_failed: Boolean(media.transcribeFailed), described: Boolean(allWords), food_safe_until_source: safeSource,
    food_servings_source: category === 'food' ? (am.servings ? (photoFacts.some((f) => f.key === 'servings' && f.value === am.servings) ? 'photo' : 'stated') : x?.food ? 'ai' : null) : null,
    geocode: geocoded ? { label: geocoded.label, source: geocoded.source } : null, accuracy_m: i.accuracyM ?? null,
    steps_ms: steps, photo_notes: photo?.notes ?? null, vision_titles: Boolean(photo?.title_en && photo?.title_ur),
    // photos were sent but vision missed its cap / failed: enrichReport() retries it with the full budget
    vision_failed: Boolean(i.imagePaths?.length) && !photo,
  }
  const extraction = { ...x, category, urgency, ...(x ? {} : { title_en, title_ur, summary_en, summary_ur }), _pipeline: pipelineMeta }
  const reportCols = {
    category, urgency, title_en, title_ur, summary_en, summary_ur,
    canonical_en: x?.canonical_en ?? null,
    transcript: [typed, voice].filter(Boolean).join('\n') || null,
    language: x?.language ?? (/[؀-ۿ]/.test(allWords) ? 'ur' : i.uiLanguage),
    input_modes: inputModes,
    location_hints: x?.location_hints ?? [],
    address_text: i.addressText || geocoded?.label || null,
    photo_check: photo ? { matches_claim: photo.relevant, severity: photo.severity, notes: photo.notes, food_type: photo.food?.food_type ?? null, servings_estimate: photo.food?.servings_estimate ?? null, category: photo.category } : null,
    extraction,
    ai_provider: x || photo ? 'openai' : 'none',
    food_servings: foodServings, food_type: foodType, safe_until: safeUntil,
    captured_at: i.capturedAt ? new Date(baseMs).toISOString() : null,
    channel: i.channel, conversation_id: i.conversationId ?? null, location_mode: i.locationMode ?? null, is_demo: isDemo,
    enrichment_status: isSpam ? 'done' : 'pending', ai_degraded: degraded,
    ...(i.userUrgency ? { user_urgency: i.userUrgency } : {}),
  }

  // ---- 7a. spam: stored without a cluster, polite message
  if (isSpam) {
    const { data: ins, error } = await admin.from('reports').insert({
      reporter_id: i.userId, client_id: i.clientId, cluster_id: null, ...reportCols,
      location: pointWkt(p.lat, p.lng), location_source: loc ? p.source : 'fallback', status: 'unconfirmed', confidence: 0,
      is_spam: true, spam_reason: x?.spam_reason ?? (photoOnlyIrrelevant ? 'photo shows no local problem' : 'not a local issue'),
    }).select('id').single()
    if (error) {
      if (error.code === '23505') {
        const again = await findByClient(i.userId, i.clientId)
        if (again) return await resultFor(again, { t0 })
      }
      throw new Error(`spam report insert failed: ${error.message}`)
    }
    const rid = (ins as { id: string }).id
    await insertMedia(rid, i, media)
    trace({ agent: 'intake', step: 'classify', report_id: rid, input_summary: i.channel, output_summary: 'not a local problem (kept off the map)', reason: x?.spam_reason ?? photo?.notes ?? null, model: ext?.model ?? vis?.model ?? null, latency_ms: Date.now() - t0, public: true })
    const row = await loadReport(rid)
    return row ? await resultFor(row, { t0, transcript: voice || undefined }) : Promise.reject(new Error('report vanished'))
  }

  // ---- 7b. persist: finalise the dispatch-first row, or attach / create a cluster and insert
  let reportId: string
  let clusterId: string
  let routed: RoutedOrg[] | undefined
  let actions: ActionCard[] | undefined
  const nowIso = new Date().toISOString()
  if (df) {
    reportId = df.reportId
    clusterId = df.clusterId
    const { category: _c, ...keep } = reportCols   // never change the category a unit was alerted for
    void _c
    const { error } = await admin.from('reports').update({ ...keep, urgency: maxU(urgency, prior?.urgency ?? 'high') }).eq('id', reportId)
    if (error) console.warn('[pipeline] finalise dispatch-first report failed', error.message)
    const { data: cl } = await admin.from('clusters').select('primary_report_id').eq('id', clusterId).maybeSingle()
    if ((cl as { primary_report_id?: string } | null)?.primary_report_id === reportId) {
      await admin.from('clusters').update({ title_en, title_ur, summary_en, summary_ur, ...(foodServings ? { food_servings: foodServings } : {}) }).eq('id', clusterId)
    }
    actions = df.actions.length ? df.actions : undefined
  } else {
    // 'other' only because the AI missed its cap: keep it on its own pin, so enrichReport() can re-categorise the
    // cluster and dispatch it without dragging somebody else's incident along
    const unsure = category === 'other' && Boolean(degraded)
    const attachTo = unsure ? null : await attachCandidate(category, p.lat, p.lng, { demo: isDemo })
    let created = false
    if (attachTo) clusterId = attachTo
    else {
      const { data: c, error } = await admin.from('clusters').insert({
        category, urgency, centroid: pointWkt(p.lat, p.lng), status: 'unconfirmed', confidence: 0, title_en, title_ur, summary_en, summary_ur,
        photo_path: media.images[0]?.path ?? null, food_servings: foodServings, food_type: foodType, safe_until: safeUntil,
        last_report_at: nowIso, is_demo: isDemo,
        ...(i.userUrgency ? { user_urgency: i.userUrgency } : {}),
      }).select('id').single()
      if (error) throw new Error(`cluster insert failed: ${error.message}`)
      clusterId = (c as { id: string }).id
      created = true
    }
    const { data: rep, error: repErr } = await admin.from('reports').insert({
      reporter_id: i.userId, client_id: i.clientId, cluster_id: clusterId, ...reportCols,
      location: pointWkt(p.lat, p.lng), location_source: p.source, status: 'unconfirmed', confidence: 0, is_spam: false,
    }).select('id').single()
    if (repErr) {
      if (created) await admin.from('clusters').delete().eq('id', clusterId)
      if (repErr.code === '23505') {
        const again = await findByClient(i.userId, i.clientId)
        if (again) return await resultFor(again, { t0 })
      }
      throw new Error(`report insert failed: ${repErr.message}`)
    }
    reportId = (rep as { id: string }).id
    await admin.from('clusters').update(created ? { primary_report_id: reportId } : { last_report_at: nowIso }).eq('id', clusterId)
  }
  steps.insert = Date.now() - t0

  // ---- 8. media rows + facts (report_attributes; the trigger mirrors them into the map pin), then aggregates
  const already = new Set(df ? (await currentAttrs(reportId)).map((a) => a.key) : [])
  await Promise.all([
    insertMedia(reportId, i, media),
    safeWriteAttributes(reportId, attrs.filter((a) => !already.has(a.key)), i.userId, i.capturedAt ? new Date(baseMs).toISOString() : null),
  ])
  await recompute(clusterId)

  // ---- 9. dispatch when routable now (dispatch-first already did): food -> NGOs; high / critical -> early, unconfirmed
  if (!df) {
    const rule = isDispatchFirst({ category, urgency, userUrgency: i.userUrgency ?? null, attrs: am })
    const early = rule.dispatchFirst || urgency === 'high' || urgency === 'critical'
    if (category === 'food' || early) {
      if (early && category !== 'food') {
        await admin.from('clusters').update({ dispatched_first: true }).eq('id', clusterId).eq('status', 'unconfirmed')
        await admin.from('reports').update({ dispatched_first_at: nowIso }).eq('id', reportId)
      }
      const d = await dispatchCluster(clusterId, {
        reason: category === 'food' ? 'food' : 'dispatch_first', demo: isDemo, reportId, lat: p.lat, lng: p.lng, locationMode: i.locationMode ?? null,
      })
      routed = d.routed
      actions = d.actions
      if (d.routed.length) background(Promise.resolve(admin.from('clusters').update({ first_alerted_at: nowIso }).eq('id', clusterId).is('first_alerted_at', null)))
    }
    steps.dispatch = Date.now() - t0
  }

  // ---- 10. traces (public: what the citizen's "Why this?" shows)
  if (x) trace({ agent: 'intake', step: 'classify', report_id: reportId, cluster_id: clusterId, input_summary: `${i.channel}: ${words(allWords, 20)}`, output_summary: `${category} / ${urgency}: ${title_en}`, reason: x.confidence_notes, model: ext?.model ?? null, latency_ms: steps.classify, public: true })
  else if (kw) trace({ agent: 'system', step: 'keyword_fallback', report_id: reportId, cluster_id: clusterId, input_summary: kw.matched.join(', '), output_summary: `${kw.category} / ${kw.urgency}`, reason: degraded ? `AI ${degraded}` : 'no AI result', status: 'fallback' })
  if (photo) trace({ agent: 'vision', step: 'classify_photo', report_id: reportId, cluster_id: clusterId, input_summary: `${media.images.length} photo(s)${allWords ? ' + words' : ''}`, output_summary: `${photo.category}${photo.food ? `, ${photo.food.food_type}, ~${photo.food.servings_estimate ?? '?'} servings` : ''}`, reason: photo.notes, model: vis?.model ?? null, latency_ms: vis?.ms ?? null, public: true })

  const row = await loadReport(reportId)
  if (!row) throw new Error('report vanished after insert')
  const res = await resultFor(row, { t0, routed, actions, transcript: voice || undefined, hasPoint: Boolean(loc), location: loc ?? undefined })

  // ---- 11. background enrichment (embedding, duplicates, verification, late facts)
  background(enrichReport(reportId, { transcript: voice || null, imagePaths: media.images.length ? media.images.map((m) => m.path) : (i.imagePaths ?? []) }))
  console.log(JSON.stringify({ fn: 'pipeline.createReport', client_id: i.clientId, report_id: reportId, cluster_id: clusterId, category, urgency, dispatch_first: Boolean(df), routed: res.routed.length, degraded, steps_ms: steps, total_ms: Date.now() - t0 }))
  return res
}

async function insertMedia(reportId: string, i: CreateReportInput, media: Media): Promise<void> {
  const audio = [...new Set([...(i.audioPath ? [i.audioPath] : []), ...(i.extraAudioPaths ?? [])])]
  const rows = [
    ...audio.map((p) => ({ report_id: reportId, type: 'audio', storage_path: p, bucket: 'report-audio' })),
    ...media.images.map((m) => ({ report_id: reportId, type: 'image', storage_path: m.path, bucket: 'report-images' })),
  ]
  if (!rows.length) return
  const { error } = await adminClient().from('report_media').insert(rows)
  if (error) console.warn('[pipeline] media insert failed', error.message)
}

// ------------------------------------------------------------------------------------------- enrichReport

/** enrichReport() step 2b: 'other' -> the category the background AI found (report + its own pin + food fields + facts). */
async function recategorise(r: ReportRow, next: Category, o: {
  x: ExtractionPlus | null; photo: PhotoClass | null; transcript: string; retitled: boolean
}): Promise<void> {
  const admin = adminClient()
  const t = Date.now()
  const known = await currentAttrs(r.id)
  const am: Record<string, string> = {}
  for (const a of known) am[a.key] = a.value
  let urgency: Urgency = r.urgency
  if (o.x && o.x.category === next) urgency = maxU(urgency, o.x.urgency)
  if (o.photo?.relevant && o.photo.category === next) urgency = maxU(urgency, o.photo.severity)
  urgency = maxU(urgency, urgencyFloor(next, am))
  if (next === 'food' && urgency === 'critical') urgency = 'high'

  const patch: Record<string, unknown> = { category: next, urgency }
  // titles: the extraction already retitled, else vision's headline (never leave "Other reported" on a food pin)
  if (!o.retitled && o.photo?.title_en && o.photo.title_ur) {
    Object.assign(patch, {
      title_en: o.photo.title_en, title_ur: o.photo.title_ur,
      summary_en: o.photo.summary_en ?? o.photo.notes, summary_ur: o.photo.summary_ur ?? o.photo.title_ur,
    })
  }
  const facts: AttributeInput[] = []
  if (next === 'food') {
    const n = Number(String(am.servings ?? '').replace(/[^\d.]/g, ''))
    const servings = Number.isFinite(n) && n > 0 ? Math.round(n) : o.photo?.food?.servings_estimate ?? (o.x?.food?.servings_estimate || null)
    const foodType = am.food_type && am.food_type !== UNKNOWN_VALUE ? am.food_type : o.x?.food?.food_type ?? o.photo?.food?.food_type ?? null
    // a stated safe_for already derived safe_until (writeAttributes mirrored it); else stated words > AI hours > default
    const hasSafe = known.some((a) => a.key === 'safe_until' && a.value_ts)
    if (!hasSafe) {
      const baseMs = clampCapturedAt(r.captured_at ?? r.created_at, Date.now())
      const fromWords = o.transcript && EXPLICIT_TIME.test(o.transcript) && SAFE_CUE.test(o.transcript) ? parseSafeFor(o.transcript, baseMs) : null
      patch.safe_until = fromWords?.iso
        ?? new Date(baseMs + (o.x?.food?.safe_hours || FOOD_DEFAULT_SAFE_HOURS) * 3_600_000).toISOString()
    }
    if (servings) patch.food_servings = servings
    if (foodType) patch.food_type = foodType.slice(0, 80)
    if (o.photo?.food) {
      if (!am.food_type) facts.push({ key: 'food_type', value: o.photo.food.food_type, source: 'photo', confidence: 0.7 })
      if (!am.servings && o.photo.food.servings_estimate) facts.push({ key: 'servings', value: String(o.photo.food.servings_estimate), unit: 'persons', source: 'photo', confidence: 0.6 })
      if (!am.packaging && o.photo.food.packaging) facts.push({ key: 'packaging', value: o.photo.food.packaging, source: 'photo', confidence: 0.6 })
    }
  }
  const { error } = await admin.from('reports').update(patch).eq('id', r.id)
  if (error) throw new Error(`report re-categorise failed: ${error.message}`)

  const clusterId = r.cluster_id as string
  const [{ data: cl }, { count: asg }] = await Promise.all([
    admin.from('clusters').select('category, report_count').eq('id', clusterId).maybeSingle(),
    admin.from('assignments').select('id', { count: 'exact', head: true }).eq('cluster_id', clusterId),
  ])
  const c = cl as { category?: string; report_count?: number } | null
  if (c?.category === 'other' && (c.report_count ?? 1) <= 1 && !asg) {
    const { category: _c, urgency: _u, ...rest } = patch
    void _c
    void _u
    await admin.from('clusters').update({ category: next, urgency, ...rest }).eq('id', clusterId).eq('category', 'other')
  }
  await safeWriteAttributes(r.id, facts, null, r.captured_at)
  await recompute(clusterId)
  trace({
    agent: 'intake', step: 'classify', report_id: r.id, cluster_id: clusterId,
    input_summary: `${r.channel ?? 'report'}: background re-check`, output_summary: `other -> ${next} / ${urgency}`,
    reason: o.x?.confidence_notes ?? o.photo?.notes ?? null, latency_ms: Date.now() - t, public: true,
  })
}

/** Background enrichment (bilingual extraction, embedding, duplicate check, verification, attributes). Never throws. */
export async function enrichReport(reportId: string, o: { transcript?: string | null; imagePaths?: string[] } = {}): Promise<void> {
  const admin = adminClient()
  const t0 = Date.now()
  let degraded: AiDegraded | null = null
  try {
    const r = await loadReport(reportId)
    if (!r || r.is_spam || !r.cluster_id) return
    const meta = ((r.extraction ?? {}) as { _pipeline?: Record<string, unknown> })._pipeline ?? {}
    const point = parsePoint(r.location)
    let transcript = (o.transcript ?? '').trim() || (r.transcript ?? '').trim()

    // 1. transcript retry (the report path gave transcription 15 s; here it gets the full budget)
    if (!transcript && meta.transcribe_failed) {
      const { data: m } = await admin.from('report_media').select('storage_path').eq('report_id', reportId).eq('type', 'audio').limit(1).maybeSingle()
      const path = (m as { storage_path?: string } | null)?.storage_path
      if (path) {
        try {
          const { data: blob } = await admin.storage.from('report-audio').download(path)
          if (blob) {
            const t = await transcribe(new Uint8Array(await blob.arrayBuffer()), audioMime(path, blob.type), 'ur')
            transcript = t.text.trim()
            if (transcript) await admin.from('reports').update({ transcript }).eq('id', reportId)
          }
        } catch (e) {
          degraded = worse(degraded, degradedOf(e))
        }
      }
    }

    // 1b. photo retry: vision missed its cap (or failed) on the report path. A photo-only food report must still become
    // food with its servings estimate (AUDIT food-photo bug), so it gets the full vision budget here.
    let photo: PhotoClass | null = null
    let photoNotes = typeof meta.photo_notes === 'string' ? meta.photo_notes : undefined
    if (!photoNotes && meta.vision_failed) {
      try {
        const { data: ms } = await admin.from('report_media').select('storage_path').eq('report_id', reportId).eq('type', 'image').limit(3)
        const stored = new Set(((ms ?? []) as { storage_path: string }[]).map((m) => m.storage_path))
        const paths = [...new Set([...stored, ...(o.imagePaths ?? [])])].slice(0, 3)
        const imgs = paths.length ? await loadImages(paths) : []
        if (imgs.length) {
          const missing = imgs.filter((m) => !stored.has(m.path))
          if (missing.length) {
            await admin.from('report_media').insert(missing.map((m) => ({ report_id: reportId, type: 'image', storage_path: m.path, bucket: 'report-images' })))
          }
          const t = Date.now()
          const v = await classifyPhoto(imgs.map((m) => ({ url: m.url })), {
            text: transcript || undefined, categoryHint: r.category !== 'other' ? r.category : undefined,
          })
          photo = v.value
          photoNotes = photo.notes
          await admin.from('reports').update({
            photo_check: { matches_claim: photo.relevant, severity: photo.severity, notes: photo.notes, food_type: photo.food?.food_type ?? null, servings_estimate: photo.food?.servings_estimate ?? null, category: photo.category },
          }).eq('id', reportId)
          trace({ agent: 'vision', step: 'classify_photo', report_id: reportId, cluster_id: r.cluster_id, input_summary: `${imgs.length} photo(s), background retry`, output_summary: `${photo.category}${photo.food ? `, ${photo.food.food_type}, ~${photo.food.servings_estimate ?? '?'} servings` : ''}`, reason: photo.notes, model: v.meta.model, latency_ms: Date.now() - t, public: true })
        }
      } catch (e) {
        degraded = worse(degraded, degradedOf(e))
        console.warn('[pipeline] background vision failed', errMsg(e))
      }
    }

    // 2. full extraction when the fast path fell back or had no canonical key (photo-only)
    let x: ExtractionPlus | null = null
    let retitled = false
    if (!r.canonical_en || meta.extract_fallback) {
      if (transcript || photoNotes) {
        try {
          const t = Date.now()
          const ex = await extractReport({
            transcript: transcript || undefined, photoNotes, uiLanguage: r.language === 'en' ? 'en' : 'ur',
            addressText: r.address_text ?? undefined, categoryHint: r.category !== 'other' ? r.category : photo?.relevant && photo.category !== 'other' ? photo.category : undefined,
          })
          x = ex.data
          const patch: Record<string, unknown> = { canonical_en: x.canonical_en, location_hints: x.location_hints, language: x.language }
          const retitle = Boolean(meta.extract_fallback) && !meta.vision_titles && !x.is_spam
          if (retitle) {
            Object.assign(patch, { title_en: x.title_en, title_ur: x.title_ur, summary_en: x.summary_en, summary_ur: x.summary_ur })
            retitled = true
          }
          await admin.from('reports').update(patch).eq('id', reportId)
          if (retitle) {
            const { data: cl } = await admin.from('clusters').select('primary_report_id').eq('id', r.cluster_id).maybeSingle()
            if ((cl as { primary_report_id?: string } | null)?.primary_report_id === reportId) {
              await admin.from('clusters').update({ title_en: x.title_en, title_ur: x.title_ur, summary_en: x.summary_en, summary_ur: x.summary_ur }).eq('id', r.cluster_id)
            }
          }
          trace({ agent: 'intake', step: 'extract_slots', report_id: reportId, cluster_id: r.cluster_id, output_summary: `${x.category}: ${x.title_en}`, reason: x.confidence_notes, model: ex.meta.model, latency_ms: Date.now() - t })
          // late facts (only keys not known yet)
          const known = new Set((await currentAttrs(reportId)).map((a) => a.key))
          const fresh = x.facts.filter((f) => !known.has(f.key)).map((f) => ({ key: f.key, value: f.value, unit: f.unit, source: (transcript ? 'voice' : 'photo') as AttributeSource, confidence: 0.75 }))
          await safeWriteAttributes(reportId, fresh, null, r.captured_at)
        } catch (e) {
          degraded = worse(degraded, degradedOf(e))
        }
      }
    }

    // 2b. re-categorise a report that went in as 'other' only because the AI missed its cap (never one a unit was
    // alerted for). The report's OWN pin follows (still 'other', one report, nobody alerted), so the map shows the right
    // category and step 4 can route it (food -> NGOs, high / critical -> responders).
    let category: Category = r.category
    if (r.category === 'other' && !r.dispatched_first_at) {
      const fromX = x && !x.is_spam && x.category !== 'other' ? x.category : null
      const fromPhoto = photo && photo.relevant && photo.category !== 'other' ? photo.category : null
      const next = fromX ?? fromPhoto
      if (next) {
        try {
          category = next
          await recategorise(r, next, { x, photo, transcript, retitled })
        } catch (e) {
          console.warn('[pipeline] re-categorise failed', errMsg(e))
        }
      }
    }

    // 3. embedding + duplicate check (verification agent: same category, 300 m, 6 h, >= 0.85 / gray zone)
    const canonical = x?.canonical_en ?? r.canonical_en ?? r.summary_en ?? r.title_en ?? ''
    let embedding: { vector: number[]; model: string } | null = null
    if (canonical) {
      try {
        const e = await embed(canonical)
        embedding = { vector: e.vector, model: e.model }
        await admin.from('reports').update({ embedding: `[${e.vector.join(',')}]`, embedding_model: e.model }).eq('id', reportId)
      } catch (e) {
        degraded = worse(degraded, degradedOf(e))
      }
    }
    let clusterId = r.cluster_id
    if (point) {
      try {
        const t = Date.now()
        const v = await verifyReport({
          reportId, category, lat: point.lat, lng: point.lng, canonicalEn: canonical,
          embedding: embedding?.vector ?? null, embeddingModel: embedding?.model ?? null, createdAt: r.created_at, excludeClusterId: clusterId,
        })
        if (v.attachTo && v.attachTo !== clusterId) {
          const [{ count: asg }, { data: cl }] = await Promise.all([
            admin.from('assignments').select('id', { count: 'exact', head: true }).eq('cluster_id', clusterId),
            admin.from('clusters').select('report_count, dispatched_first').eq('id', clusterId).maybeSingle(),
          ])
          const c = cl as { report_count?: number; dispatched_first?: boolean } | null
          const canMerge = (v.similarity ?? 0) >= MERGE_SIMILARITY && !asg && (c?.report_count ?? 1) <= 1 && !c?.dispatched_first && !r.dispatched_first_at
          if (canMerge) {
            const old = clusterId
            await admin.from('reports').update({ cluster_id: v.attachTo }).eq('id', reportId)
            clusterId = v.attachTo
            await recompute(clusterId)
            await admin.from('clusters').delete().eq('id', old).eq('report_count', 1)
            trace({ agent: 'verification', step: 'cluster_attach', report_id: reportId, cluster_id: clusterId, output_summary: `joined an existing pin (similarity ${v.similarity?.toFixed(2)})`, reason: v.reasonEn, latency_ms: Date.now() - t, public: true })
          } else {
            await admin.from('clusters').update({ possible_duplicate_of: v.attachTo }).eq('id', clusterId)
            trace({ agent: 'verification', step: 'possible_duplicate', report_id: reportId, cluster_id: clusterId, output_summary: `may be the same as cluster ${v.attachTo}`, reason: v.reasonEn, latency_ms: Date.now() - t })
          }
        } else {
          trace({ agent: 'verification', step: 'cluster_new', report_id: reportId, cluster_id: clusterId, output_summary: 'new incident (no matching report nearby)', reason: v.reasonEn, latency_ms: Date.now() - t, public: true })
        }
      } catch (e) {
        console.warn('[pipeline] duplicate check failed', errMsg(e))
      }
    }

    // 4. verification score, then route when it became verified (or nearby / reporter updates)
    try {
      const t = Date.now()
      const v = await scoreCluster(clusterId)
      trace({ agent: 'verification', step: 'score', report_id: reportId, cluster_id: clusterId, output_summary: `${v.status}, confidence ${Math.round((v.confidence ?? 0) * 100)}%`, reason: v.reason ?? null, latency_ms: Date.now() - t })
      await escalateCluster(clusterId, v, { excludeReporterIds: [r.reporter_id] })
    } catch (e) {
      degraded = worse(degraded, degradedOf(e))
      console.warn('[pipeline] verification failed', errMsg(e))
    }

    await admin.from('reports').update({
      enrichment_status: 'done',
      ...(degraded && !r.ai_degraded ? { ai_degraded: degraded } : {}),
    }).eq('id', reportId)
    console.log(JSON.stringify({ fn: 'pipeline.enrichReport', report_id: reportId, cluster_id: clusterId, degraded, ms: Date.now() - t0 }))
  } catch (e) {
    console.error('[pipeline] enrichReport failed', reportId, errMsg(e))
    try {
      await admin.from('reports').update({ enrichment_status: 'failed', ...(degraded ? { ai_degraded: degraded } : {}) }).eq('id', reportId)
    } catch { /* never throws */ }
  }
}
