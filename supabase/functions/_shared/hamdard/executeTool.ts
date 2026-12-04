// Hamdard tool executor (docs/CONTRACT-PUKAAR.md §5.3) + the engine primitives shared with the turn / text
// orchestrator. Owner: W4. Realtime tool calls arrive through hamdard-tools; turn / text mode calls the same
// primitives from orchestrator.ts, so both paths fill slots, dispatch, geocode and submit identically.
// One report per conversation: client id 'conv:<conversation_id>' for every report path.
import { actionCardsFor, escalateOverdue } from '../agents/dispatch.ts'
import { CONFIRM_PENDING } from '../agents/intake.ts'
import {
  type ActionCard,
  type ApiErrorBody,
  ATTRIBUTE_KEYS,
  type AttributeInput,
  type AttributeSource,
  type AttrView,
  BLOOD_GROUP_KEYS,
  type BloodGroup,
  type Category,
  type ClientContext,
  type LocationConfirmReason,
  type MedicineForm,
  type PlaybookKey,
  type ReportChannel,
  type SlotSpec,
  type SpokenLang,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolUi,
  UNKNOWN_VALUE,
} from '../contract.ts'
import { GPS_CONFLICT_M, maxUrgency } from '../dispatchRules.ts'
import { distanceM, geocodeCandidates } from '../geocode.ts'
import { background, HttpError } from '../http.ts'
import { createMedicineRequest } from '../milgayiCore.ts'
import { createBloodRequest } from '../qatraCore.ts'
import { currentAttributes, normalizeAttributeKey, previewAttributes } from '../reportAttributes.ts'
import { fmtPk } from '../time.ts'
import { trace } from '../trace.ts'
import { type Conversation, isJudgeSession, loadConversation, type ProfileInfo, profileFor, saveState } from './conversation.ts'
import { photonSearch, placeLabel } from './places.ts'
import { ORG_TYPE_SPOKEN, questionFor, slotSpec } from './playbooks.ts'
import { createReportSafe, dispatchFirstSafe, latestReportId, movePoint, reportStatusView, writeAnswers } from './reports.ts'
import {
  confirmQuestion,
  type ConversationState,
  currentPoint,
  describe,
  effectiveUrgency,
  extractRuleSlots,
  isCategory,
  isCritical,
  isGenericPlace,
  isKnown,
  isPlaybookKey,
  markAsked,
  markWritten,
  missingExtras,
  missingRequired,
  nextStep,
  normalizeSlotValue,
  pick,
  questionsLeft,
  setSlot,
  unwrittenSlots,
  validLatLng,
} from './slots.ts'

export type Tri = { ur: string; en: string; roman: string }

/** Working context of one request (realtime tool call or one turn). */
export interface Engine {
  userId: string
  conv: Conversation
  /** mutable working copy; persisted with saveState() at the end */
  state: ConversationState
  ctx: ClientContext
  profile: ProfileInfo
  isDemo: boolean
  channel: ReportChannel
  nowMs: number
  ui: ToolUi[]
  /** set when this request dispatched the report */
  dispatchedNow: boolean
}

export function engineFor(o: { userId: string; conv: Conversation; ctx: ClientContext | null; profile: ProfileInfo; channel: ReportChannel }): Engine {
  const state = structuredClone(o.conv.state) as ConversationState
  const ctx = o.ctx ?? state.context ?? {
    lat: null, lng: null, accuracy_m: null, location_source: null, location_mode: 'islamabad', gps_lat: null, gps_lng: null, ui_language: state.ui_language,
  }
  state.context = ctx
  return {
    userId: o.userId,
    conv: o.conv,
    state,
    ctx,
    profile: o.profile,
    isDemo: isJudgeSession(o.profile, ctx.location_mode),
    channel: o.channel,
    nowMs: Date.now(),
    ui: [],
    dispatchedNow: false,
  }
}

export const clientIdFor = (conversationId: string) => `conv:${conversationId}`

// ===================================================================================================== phrases

export const SAY = {
  greet: { ur: 'السلام علیکم، میں ہمدرد ہوں۔ بتائیں، کیا ہوا ہے؟', en: 'Assalam o alaikum, I am Hamdard. Please tell me, what has happened?', roman: 'Assalam o alaikum, main Hamdard hoon. Batayein, kya hua hai?' },
  understood: { ur: 'میں سمجھ گیا۔', en: 'I understand.', roman: 'Main samajh gaya.' },
  thanksFood: { ur: 'شکریہ، یہ بہت اچھی بات ہے۔', en: 'Thank you, that is very kind.', roman: 'Shukriya, yeh bohat achi baat hai.' },
  thanksCalm: { ur: 'شکریہ، میں سمجھ گیا۔', en: 'Thank you, I understand.', roman: 'Shukriya, main samajh gaya.' },
  alerting: { ur: 'میں ابھی مدد کے لیے اطلاع دے رہا ہوں۔', en: 'I am alerting help right now.', roman: 'Main abhi madad ke liye ittila de raha hoon.' },
  needPlace: { ur: 'یہ کہاں ہوا؟ جگہ بتائیں تاکہ مدد بھیجی جا سکے۔', en: 'Where is it? Tell me the place so help can be sent.', roman: 'Yeh kahan hua? Jagah batayein taake madad bheji ja sake.' },
  submitted: { ur: 'شکریہ۔ رپورٹ بھیج دی گئی ہے۔', en: 'Thank you. Your report has been sent.', roman: 'Shukriya. Report bhej di gayi hai.' },
  submitting: { ur: 'شکریہ۔ رپورٹ بھیجی جا رہی ہے، ابھی بتاتا ہوں۔', en: 'Thank you. Sending your report now; I will update you.', roman: 'Shukriya. Report bheji ja rahi hai, abhi batata hoon.' },
  onMap: { ur: 'رپورٹ نقشے پر لگ گئی ہے۔ تصدیق ہوتے ہی متعلقہ ادارے کو بتایا جائے گا۔', en: 'Your report is on the map. The right team is told as soon as it is confirmed.', roman: 'Report naqshe par lag gayi hai. Tasdeeq hote hi mutalliqa idaray ko bataya jayega.' },
  doneCritical: { ur: 'مدد کو اطلاع دے دی گئی ہے۔ میں آپ کے ساتھ ہوں۔ محفوظ رہیں۔', en: 'Help has been alerted. I am with you. Please stay safe.', roman: 'Madad ko ittila de di gayi hai. Main aap ke saath hoon. Mehfooz rahein.' },
  thanksInfo: { ur: 'شکریہ، یہ معلومات شامل کر دی ہیں۔', en: 'Thank you, I have added this information.', roman: 'Shukriya, yeh maloomat shamil kar di hain.' },
  change: { ur: 'ٹھیک ہے۔ بتائیں، کیا بدلنا ہے؟', en: 'All right. What should I change?', roman: 'Theek hai. Batayein, kya badalna hai?' },
  confirmAgain: { ur: 'کیا میں یہ رپورٹ بھیج دوں؟', en: 'Shall I send this report?', roman: 'Kya main yeh report bhej doon?' },
  spam: { ur: 'معاف کیجیے، یہ بات سمجھ نہیں آئی۔ اگر کوئی مسئلہ ہے تو بتائیں۔', en: 'Sorry, I did not understand that. If there is a problem, please tell me.', roman: 'Maaf kijiye, yeh baat samajh nahi aayi. Agar koi masla hai to batayein.' },
  noSpeech: { ur: 'معاف کیجیے، آواز صاف نہیں آئی۔ دوبارہ بتا دیں؟', en: 'Sorry, I could not hear that clearly. Could you say it again?', roman: 'Maaf kijiye, baat saaf sunai nahi di. Dobara bata dein?' },
  silent: { ur: 'ٹھیک ہے۔ اب میں صرف لکھ کر بات کروں گا۔', en: 'Okay. From now on I will only write.', roman: 'Theek hai. Ab main sirf likh kar baat karunga.' },
  conflict: { ur: 'آپ کا جی پی ایس اور بتائی ہوئی جگہ الگ ہیں۔ صحیح جگہ کون سی ہے؟', en: 'Your GPS and the place you named are far apart. Which one is right?', roman: 'Aap ka GPS aur batayi hui jagah alag hain. Sahi jagah kaunsi hai?' },
  pinPlease: { ur: 'نقشے پر جگہ لگا دیں۔', en: 'Please put the pin on the map.', roman: 'Naqshe par jagah laga dein.' },
  sos: { ur: 'میں ابھی پولیس کو اطلاع دے رہا ہوں۔', en: 'I am alerting the police right now.', roman: 'Main abhi police ko ittila de raha hoon.' },
  sosSent: { ur: 'پولیس کو آپ کی جگہ کے ساتھ اطلاع دے دی گئی ہے۔', en: 'The police have been alerted with your location.', roman: 'Police ko aap ki jagah ke saath ittila de di gayi hai.' },
  sosFailed: { ur: 'ایس او ایس نہیں جا سکا۔ فوراً 15 یا 1122 پر کال کریں۔', en: 'The SOS could not be sent. Please call 15 or 1122 now.', roman: 'SOS nahi ja saka. Foran 15 ya 1122 par call karein.' },
  moduleDown: { ur: 'یہ سہولت ابھی یہاں سے نہیں چل رہی۔ میں صفحہ کھول رہا ہوں۔', en: 'This service is not working from here right now. I am opening its page.', roman: 'Yeh sahoolat abhi yahan se nahi chal rahi. Main page khol raha hoon.' },
  refinePlace: { ur: 'نقشے پر جگہ دیکھ لیں، کیا یہی جگہ ہے؟', en: 'Please check the place on the map. Is this right?', roman: 'Naqshe par jagah dekh lein, kya yahi jagah hai?' },
  movePin: { ur: 'ٹھیک ہے، نقشے پر پن صحیح جگہ پر لے جائیں۔', en: 'All right, please move the pin to the right place on the map.', roman: 'Theek hai, naqshe par pin sahi jagah par le jayein.' },
  placeUpdated: { ur: 'شکریہ، جگہ درست کر دی گئی ہے۔', en: 'Thank you, the location is updated.', roman: 'Shukriya, jagah durust kar di gayi hai.' },
  reportFailed: { ur: 'معاف کیجیے، رپورٹ ابھی نہیں جا سکی۔ ایمرجنسی ہو تو 1122 پر کال کریں۔', en: 'Sorry, the report could not be sent right now. In an emergency call 1122.', roman: 'Maaf kijiye, report abhi nahi ja saki. Emergency ho to 1122 par call karein.' },
} satisfies Record<string, Tri>

export function join(...parts: (Tri | null | undefined)[]): Tri {
  const ps = parts.filter((p): p is Tri => Boolean(p))
  return { ur: ps.map((p) => p.ur).join(' '), en: ps.map((p) => p.en).join(' '), roman: ps.map((p) => p.roman).join(' ') }
}

function capitalize(t: string): string {
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t
}

function listJoin(items: string[], and: string, comma: string): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(comma)} ${and} ${items[items.length - 1]}`
}

/** "Rescue 1122 aur police ko ittila de di gayi hai, qareeb tareen taqreeban 7 minute door." from action cards. */
export function actionsSay(cards: ActionCard[], o: { critical: boolean }): Tri {
  const live = cards.filter((c) => c.status !== 'declined' && c.status !== 'resolved')
  if (!live.length) {
    return o.critical
      ? { ur: 'ابھی اس علاقے میں کوئی یونٹ نہیں ملا۔ فوری مدد کے لیے 1122 پر کال کریں۔', en: 'No unit covers this area yet. For urgent help, call 1122.', roman: 'Abhi is ilaqe mein koi unit nahi mila. Foran madad ke liye 1122 par call karein.' }
      : SAY.onMap
  }
  const types: { ur: string; en: string; roman: string }[] = []
  for (const c of live) {
    const t = ORG_TYPE_SPOKEN[c.org_type ?? ''] ?? { ur: c.title_ur.split(' — ')[0], en: c.title_en.split(' — ')[0], roman: c.title_en.split(' — ')[0] }
    if (!types.some((x) => x.en === t.en)) types.push(t)
    if (types.length >= 3) break
  }
  const etas = live.map((c) => c.eta_min).filter((x): x is number => typeof x === 'number')
  const eta = etas.length ? Math.min(...etas) : null
  const onWay = live.some((c) => c.status === 'en_route')
  const ur = `${listJoin(types.map((t) => t.ur), 'اور', '، ')} کو اطلاع دے دی گئی ہے${eta ? `، قریب ترین تقریباً ${eta} منٹ کی دوری پر` : ''}۔${onWay ? ' مدد راستے میں ہے۔' : ''}`
  const en = `I have alerted ${listJoin(types.map((t) => t.en), 'and', ', ')}${eta ? `; the nearest is about ${eta} minutes away` : ''}.${onWay ? ' Help is on the way.' : ''}`
  const roman = `${listJoin(types.map((t) => t.roman), 'aur', ', ')} ko ittila de di gayi hai${eta ? `, qareeb tareen taqreeban ${eta} minute door` : ''}.${onWay ? ' Madad raste mein hai.' : ''}`
  return { ur, en, roman: capitalize(roman) }
}

// ===================================================================================================== state helpers

export function hasPoint(e: Engine): boolean {
  return currentPoint(e.state, e.ctx) !== null
}

/** Draft / current attribute chips for the UI. */
export async function attributeViews(e: Engine): Promise<AttrView[]> {
  if (e.state.report_id) {
    const cur = await currentAttributes(e.state.report_id)
    if (cur.length) return cur
  }
  const base = Object.values(e.state.slot_at).length ? Math.min(...Object.values(e.state.slot_at).map((t) => Date.parse(t)).filter(Number.isFinite), e.nowMs) : e.nowMs
  return previewAttributes(Object.values(e.state.slots), Number.isFinite(base) ? base : e.nowMs)
}

export function pushUi(e: Engine, u: ToolUi): void {
  // one card of each kind per response (latest wins), except emergency calls which are idempotent anyway
  const i = e.ui.findIndex((x) => x.type === u.type)
  if (i >= 0) e.ui[i] = u
  else e.ui.push(u)
}

/** Anything slot-shaped: intake slots, rule slots, attribute inputs. */
export interface SlotLike {
  key: string; value: string; value_ur?: string | null; value_num?: number | null; unit?: string | null
  confidence?: number | null; label_en?: string | null; label_ur?: string | null
}

/** Apply intake / tool slots to the state. Returns the keys that changed. */
export function applySlots(e: Engine, slots: SlotLike[], source: AttributeSource, o: { overwriteKeys?: string[] } = {}): string[] {
  const at = new Date(e.nowMs).toISOString()
  const changed: string[] = []
  for (const s of slots) {
    const key = normalizeAttributeKey(s.key)
    if (!key || key === 'location') continue
    const fromQuestion = e.state.asked.includes(key) || e.state.pending === key
    const a: AttributeInput = {
      key,
      value: s.value,
      source: fromQuestion ? 'agent_question' : source,
      unit: s.unit ?? ATTRIBUTE_KEYS[key]?.unit ?? null,
      value_ur: s.value_ur ?? null,
      value_num: s.value_num ?? null,
      confidence: typeof s.confidence === 'number' ? s.confidence : null,
      label_en: s.label_en ?? null,
      label_ur: s.label_ur ?? null,
    }
    if (setSlot(e.state, a, at, { overwrite: (o.overwriteKeys ?? []).includes(key) })) changed.push(key)
    if (key === e.state.pending && isKnown(e.state, key)) e.state.pending = null
  }
  return changed
}

/** Persist facts not yet in report_attributes (live "New info" after dispatch). */
export async function flushAnswers(e: Engine): Promise<AttrView[]> {
  if (!e.state.report_id) return []
  const attrs = unwrittenSlots(e.state)
  if (!attrs.length) return []
  const baseTimes = attrs.map((a) => Date.parse(e.state.slot_at[a.key] ?? '')).filter(Number.isFinite)
  const views = await writeAnswers(e.state.report_id, attrs, {
    newInfo: e.state.dispatched, userId: e.userId, clusterId: e.state.cluster_id,
    baseTime: baseTimes.length ? new Date(Math.min(...baseTimes)).toISOString() : null, conversationId: e.conv.row.id,
  })
  markWritten(e.state, attrs)
  return views
}

/**
 * Dispatch-first when the report is critical and a point is known (§8.2): before any AI, idempotent on the conversation's
 * client id. Returns true when this call dispatched.
 */
export async function maybeDispatch(e: Engine, why: string): Promise<boolean> {
  const s = e.state
  if (s.report_id || !isCategory(s.category) || s.category === 'other') return false
  if (!isCritical(s)) return false
  const p = currentPoint(s, e.ctx)
  if (!p) return false
  s.dispatch_attempted_at = new Date().toISOString()
  const attrs = Object.values(s.slots).filter((a) => a.key !== 'location')
  const urgency = maxUrgency(effectiveUrgency(s), 'high')
  const d = await dispatchFirstSafe({
    userId: e.userId, clientId: clientIdFor(e.conv.row.id), channel: e.channel, uiLanguage: e.ctx.ui_language ?? s.ui_language,
    category: s.category, urgency, lat: p.lat, lng: p.lng, locationSource: p.source, locationMode: e.ctx.location_mode ?? null,
    summaryUr: s.summary_ur, summaryEn: s.summary_en ?? s.first_text, attributes: attrs, conversationId: e.conv.row.id, isDemo: e.isDemo,
  })
  if (!d) {
    // both the pipeline and the direct insert failed (database down): the call buttons need no server
    pushUi(e, { type: 'emergency_calls', numbers: s.category === 'safety' ? ['police', 'rescue'] : ['rescue', 'police'] })
    return false
  }
  s.report_id = d.reportId
  s.cluster_id = d.clusterId
  s.dispatched = true
  s.dispatched_at = new Date().toISOString()
  s.stage = 'dispatched'
  s.urgency = urgency
  markWritten(s, attrs)
  e.dispatchedNow = true
  pushUi(e, { type: 'action_cards', report_id: d.reportId, cluster_id: d.clusterId, cards: d.actions })
  if (!d.actions.length) pushUi(e, { type: 'emergency_calls', numbers: ['rescue', 'police'] })
  trace({
    agent: 'orchestrator', step: 'route_intent', conversation_id: e.conv.row.id, report_id: d.reportId, cluster_id: d.clusterId, public: true,
    input_summary: `${s.category} (${why})`, output_summary: `dispatched first: ${d.actions.map((a) => a.title_en).join(', ') || 'no unit in range'}`,
    reason: 'Critical: category + location are enough; responders alerted before any AI check (Unconfirmed).', latency_ms: d.ms,
  })
  return true
}

/** Geocode a spoken place around the report point; updates state.location (and the report point when critical). */
export async function locatePlace(e: Engine, placeText: string, cleanedQuery: string | null): Promise<{
  found: boolean; lat: number | null; lng: number | null; label: string | null; distance_from_gps_m: number | null; conflict: boolean
  candidates: { label: string; lat: number; lng: number }[]
}> {
  const s = e.state
  const t0 = Date.now()
  const query = (cleanedQuery && cleanedQuery.trim()) || placeText
  const gps = validLatLng(e.ctx.gps_lat, e.ctx.gps_lng) ? { lat: e.ctx.gps_lat as number, lng: e.ctx.gps_lng as number } : null
  const bias = e.ctx.location_mode === 'my_location' ? (gps ?? (validLatLng(e.ctx.lat, e.ctx.lng) ? { lat: e.ctx.lat as number, lng: e.ctx.lng as number } : undefined)) : undefined
  // Nominatim is often unreachable from the Edge runtime: Photon (OpenStreetMap) runs alongside as the second source
  const pin = validLatLng(e.ctx.lat, e.ctx.lng) ? { lat: e.ctx.lat as number, lng: e.ctx.lng as number } : { lat: 33.6844, lng: 73.0479 }
  const photonP = photonSearch(query, { bias: bias ?? pin, bounded: e.ctx.location_mode !== 'my_location', timeoutMs: 2500 })
  let { best, candidates } = await geocodeCandidates(query, { bias, lang: 'en' })
  if (!best) {
    const ph = await photonP
    if (ph.length) {
      candidates = ph.map((c) => ({ ...c, source: 'nominatim' as const, query }))
      best = candidates[0]
    }
  }
  s.place_text = placeText
  const out = {
    found: Boolean(best), lat: best?.lat ?? null, lng: best?.lng ?? null, label: best?.label ?? null,
    distance_from_gps_m: best && gps ? Math.round(distanceM(best, gps)) : null, conflict: false,
    candidates: candidates.slice(0, 3).map((c) => ({ label: c.label, lat: c.lat, lng: c.lng })),
  }
  if (best) {
    out.conflict = e.ctx.location_mode === 'my_location' && out.distance_from_gps_m != null && out.distance_from_gps_m > GPS_CONFLICT_M
    if (!s.location_confirmed) {
      s.location = { lat: best.lat, lng: best.lng, label: best.label, source: 'geocoded' }
      s.gps_alt = out.conflict && gps ? { lat: gps.lat, lng: gps.lng, label: 'GPS' } : null
      // critical: move the dispatched report to the best guess at once; the card refines it afterwards. Not when it
      // contradicts the live GPS (my_location, > 500 m): then the user picks on the card first.
      if (s.report_id && s.dispatched && !out.conflict) background(movePoint(s.report_id, { lat: best.lat, lng: best.lng, label: best.label, source: 'geocoded' }))
    }
  }
  trace({
    agent: 'intake', step: 'locate', conversation_id: e.conv.row.id, report_id: s.report_id, cluster_id: s.cluster_id,
    input_summary: `"${placeText}" -> "${query}"`, output_summary: best ? `${best.label} (${best.source})${out.conflict ? `, ${out.distance_from_gps_m} m from GPS` : ''}` : 'not found',
    reason: e.ctx.location_mode === 'my_location' ? 'searched around GPS' : 'searched in the Islamabad / Rawalpindi viewbox', latency_ms: Date.now() - t0,
    status: best ? (best.source === 'cache' ? 'cached' : 'ok') : 'skipped',
  })
  return out
}

/** Card for the report point (reverse-geocoded label), reason confirm_geocode / gps_conflict / no_location. */
export async function locationCard(e: Engine, callId: string, o: { timeoutMs?: number } = {}): Promise<{ call_id: string; lat: number; lng: number; label: string; reason: LocationConfirmReason; alt: { lat: number; lng: number; label: string } | null }> {
  const s = e.state
  const p = currentPoint(s, e.ctx)
  // labels stay Latin (place names); the Urdu UI shows them as-is
  if (!p) {
    const c = { lat: 33.6844, lng: 73.0479 }
    return { call_id: callId, lat: c.lat, lng: c.lng, label: 'Islamabad', reason: 'no_location', alt: null }
  }
  let label = p.label
  if (!label || p.source === 'demo_pin' || p.source === 'gps') {
    // known Islamabad points answer instantly ("I-8 Markaz, Islamabad"); else Nominatim ∥ Photon, then the sector
    const r = await placeLabel(p, { timeoutMs: o.timeoutMs ?? 2500 })
    label = r ?? (e.ctx.location_mode === 'islamabad' ? 'Demo location, Islamabad' : 'Your location')
  }
  const reason: LocationConfirmReason = s.gps_alt ? 'gps_conflict' : 'confirm_geocode'
  return { call_id: callId, lat: p.lat, lng: p.lng, label, reason, alt: s.gps_alt }
}

/**
 * Short place name for speech: the first part of the label ("Faisal Masjid", "I-8 Markaz"), except a road name, which
 * gives way to the sector when there is one ("Agha Shahi Avenue, G-9/4, Islamabad" -> "G-9/4").
 */
export function spokenPlace(label: string | null | undefined): string | null {
  if (!label) return null
  const parts = label.split(',').map((p) => p.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean)
  const first = parts[0] ?? ''
  const sector = parts.find((p) => /^[D-I]-\d{1,2}(\/\d)?(\s+markaz)?$/i.test(p) || /\bmarkaz\b/i.test(p))
  if (sector && /\b(avenue|road|street|highway|boulevard|lane|chowk|link)\b/i.test(first)) return sector
  return first.length > 2 ? first : label
}

/** The question for a slot in the conversation language. */
export function ask(e: Engine, key: string): Tri {
  return questionFor(key, e.state.category)
}

/**
 * The next question for Realtime outputs: re-offer the pending question while it is unanswered (one at a time),
 * otherwise advance the slot logic and count it as asked.
 */
export function offerQuestion(e: Engine): { key: string; text: Tri } | null {
  const s = e.state
  if (s.pending && !s.pending.startsWith('__') && !isKnown(s, s.pending)) return { key: s.pending, text: ask(e, s.pending) }
  const step = nextStep(s, hasPoint(e))
  if (step.kind !== 'ask') return null
  markAsked(s, step.key)
  return { key: step.key, text: ask(e, step.key) }
}

export function missingSpecs(e: Engine): SlotSpec[] {
  const s = e.state
  const keys = missingRequired(s, hasPoint(e)).filter((k) => !s.asked.includes(k) || !isKnown(s, k))
  const extras = isCritical(s) ? missingExtras(s) : []
  return [...keys.map((k) => slotSpec(k, s.category, true)), ...extras.filter((k) => !keys.includes(k)).map((k) => slotSpec(k, s.category, false))]
}

/** Submit / finalise the conversation's report through the pipeline (createReportSafe). */
export async function submitReport(e: Engine, o: { summaryUr?: string | null; summaryEn?: string | null; text?: string | null }): Promise<{
  ok: boolean; pending: boolean; reportId: string | null; clusterId: string | null; cards: ActionCard[]; status: string; isDuplicate: boolean
}> {
  const s = e.state
  if (!isCategory(s.category)) return { ok: false, pending: false, reportId: null, clusterId: null, cards: [], status: 'none', isDuplicate: false }
  const p = currentPoint(s, e.ctx)
  if (o.summaryUr) s.summary_ur = o.summaryUr.slice(0, 300)
  if (o.summaryEn) s.summary_en = o.summaryEn.slice(0, 300)
  const attrs = unwrittenSlots(s)
  const baseTimes = attrs.map((a) => Date.parse(s.slot_at[a.key] ?? '')).filter(Number.isFinite)
  const words = [s.first_text, o.text, s.summary_en].filter(Boolean).join('\n').slice(0, 2000)
  const r = await createReportSafe({
    userId: e.userId, clientId: clientIdFor(e.conv.row.id), channel: e.channel, uiLanguage: e.ctx.ui_language ?? s.ui_language,
    text: words || describe(s, null).en, transcript: null, lat: p?.lat ?? null, lng: p?.lng ?? null, accuracyM: e.ctx.accuracy_m,
    locationSource: p?.source ?? null, locationMode: e.ctx.location_mode ?? null, addressText: p?.label ?? s.place_text ?? null,
    categoryHint: s.category, urgencyHint: effectiveUrgency(s), userUrgency: s.user_urgency, attributes: attrs,
    conversationId: e.conv.row.id, capturedAt: baseTimes.length ? new Date(Math.min(...baseTimes)).toISOString() : null,
    existingReportId: s.report_id, isDemo: e.isDemo, category: s.category, urgency: effectiveUrgency(s),
    summaryEn: s.summary_en, summaryUr: s.summary_ur,
  })
  if (r === 'pending') {
    s.stage = 'submitted'
    markWritten(s, attrs)
    return { ok: true, pending: true, reportId: s.report_id, clusterId: s.cluster_id, cards: [], status: 'unconfirmed', isDuplicate: false }
  }
  if (!r) return { ok: false, pending: false, reportId: s.report_id, clusterId: s.cluster_id, cards: [], status: 'none', isDuplicate: false }
  s.report_id = r.report_id
  s.cluster_id = r.cluster_id
  markWritten(s, attrs)
  const cards = r.actions ?? []
  if (r.dispatched_first || cards.length) s.dispatched = s.dispatched || Boolean(r.dispatched_first)
  s.stage = s.dispatched ? 'dispatched' : 'submitted'
  pushUi(e, { type: 'action_cards', report_id: r.report_id, cluster_id: r.cluster_id, cards })
  trace({
    agent: 'intake', step: 'confirm', conversation_id: e.conv.row.id, report_id: r.report_id, cluster_id: r.cluster_id, public: true,
    input_summary: describe(s, spokenPlace(p?.label)).en, output_summary: `submitted: ${r.category} / ${r.urgency}${r.is_duplicate ? ' (joined an existing pin)' : ''}`,
    reason: isCritical(s) ? 'Critical report finalised after dispatch.' : 'User confirmed the summary once.',
  })
  return { ok: true, pending: false, reportId: r.report_id, clusterId: r.cluster_id, cards, status: r.status, isDuplicate: r.is_duplicate }
}

/** Qatra / Mil Gayi from Hamdard. */
export async function submitModule(e: Engine, module: 'blood' | 'medicine', raw: Record<string, unknown> = {}): Promise<{ ok: boolean; output: Record<string, unknown>; say: Tri; error?: ApiErrorBody }> {
  const s = e.state
  const p = currentPoint(s, e.ctx)
  const v = (k: string) => {
    const x = raw[k] ?? s.slots[k]?.value
    return typeof x === 'string' && x !== UNKNOWN_VALUE && x.trim() ? x.trim() : null
  }
  const num = (k: string) => {
    const x = raw[k] ?? s.slots[k]?.value_num ?? s.slots[k]?.value
    const n = typeof x === 'number' ? x : Number(String(x ?? '').replace(/[^\d.]/g, ''))
    return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
  }
  try {
    if (module === 'blood') {
      const g = v('blood_group')
      const res = await createBloodRequest(e.userId, {
        source: 'hamdard', client_id: `${clientIdFor(e.conv.row.id)}:blood`,
        raw_text: [typeof raw.raw_text === 'string' ? raw.raw_text : null, s.first_text].filter(Boolean).join('\n').slice(0, 2000) || undefined,
        blood_group: g && (BLOOD_GROUP_KEYS as string[]).includes(g) ? g as BloodGroup : undefined,
        units: num('units'), hospital_name: v('hospital') ?? undefined, needed_by_text: v('needed_by') ?? undefined,
        component: (['whole_blood', 'packed_cells', 'platelets', 'plasma'] as const).find((c) => c === (raw.component ?? s.slots.component?.value)),
        lat: p?.lat, lng: p?.lng, conversation_id: e.conv.row.id,
      })
      s.blood_request_id = res.request.id
      s.stage = 'submitted'
      pushUi(e, { type: 'blood_request', request_id: res.request.id, status: res.request.status })
      if (res.actions?.length) pushUi(e, { type: 'action_cards', report_id: null, cluster_id: null, cards: res.actions })
      const say: Tri = res.held
        ? { ur: 'خون کی درخواست بن گئی ہے۔ ہسپتال کی تصدیق کے بعد ڈونرز کو بھیجی جائے گی۔', en: 'Your blood request is created. It goes to donors once the hospital verifies it.', roman: 'Khoon ki darkhwast ban gayi hai. Hospital ki tasdeeq ke baad donors ko bheji jayegi.' }
        : { ur: `خون کی درخواست بن گئی ہے۔ ${res.donors_notified} ڈونرز کو اطلاع دی گئی ہے۔`, en: `Your blood request is created. ${res.donors_notified} donors have been notified.`, roman: `Khoon ki darkhwast ban gayi hai. ${res.donors_notified} donors ko ittila di gayi hai.` }
      return {
        ok: true, say,
        output: {
          request_id: res.request.id, status: res.request.status, held: res.held, fraud_flags: res.fraud_flags, missing: res.missing,
          compatible_donor_groups: res.compatible_donor_groups, donors_notified: res.donors_notified,
        },
      }
    }
    const name = v('medicine_name')
    if (!name) return { ok: false, output: { missing: ['medicine_name'] }, say: { ur: ask(e, 'medicine_name').ur, en: ask(e, 'medicine_name').en, roman: ask(e, 'medicine_name').roman } }
    const form = (['tablet', 'capsule', 'syrup', 'injection', 'inhaler', 'drops', 'cream', 'other'] as const).find((f) => f === (raw.form ?? s.slots.form?.value)) as MedicineForm | undefined
    const altRaw = raw.alternatives_ok ?? s.slots.alternatives_ok?.value
    const res = await createMedicineRequest(e.userId, {
      source: 'hamdard', client_id: `${clientIdFor(e.conv.row.id)}:med`, medicine_name: name, strength: v('strength') ?? undefined,
      quantity: num('quantity'), form, alternatives_ok: altRaw === true || altRaw === 'yes' ? true : altRaw === false || altRaw === 'no' ? false : undefined,
      raw_text: s.first_text ?? undefined, lat: p?.lat, lng: p?.lng, conversation_id: e.conv.row.id,
    })
    s.medicine_request_id = res.request.id
    s.stage = 'submitted'
    pushUi(e, { type: 'medicine_request', request_id: res.request.id })
    if (res.actions?.length) pushUi(e, { type: 'action_cards', report_id: null, cluster_id: null, cards: res.actions })
    return {
      ok: true,
      say: { ur: `${res.pharmacies_notified} قریبی فارمیسیوں سے پوچھ لیا ہے۔ جواب آتے ہی بتاؤں گا۔`, en: `I have asked ${res.pharmacies_notified} nearby pharmacies. I will tell you as soon as they reply.`, roman: `${res.pharmacies_notified} qareebi pharmacies se pooch liya hai. Jawab aate hi bataunga.` },
      output: {
        request_id: res.request.id,
        matched: res.matched ? { brand: res.matched.brand, salt: res.matched.salt, strength: res.matched.strength } : null,
        pharmacies_notified: res.pharmacies_notified, radius_km: Math.round(res.radius_m / 100) / 10,
      },
    }
  } catch (err) {
    console.warn(`[hamdard] ${module} request failed`, err instanceof Error ? err.message : err)
    const code = err instanceof HttpError ? err.code ?? 'internal' : 'internal'
    return {
      ok: false, say: SAY.moduleDown,
      output: { fallback_path: module === 'blood' ? '/qatra' : '/milgayi' },
      error: { error: err instanceof Error ? err.message : String(err), code },
    }
  }
}

// ===================================================================================================== tool executor

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function sayOut(t: Tri, lang: SpokenLang): string {
  return pick(t, lang)
}

interface ConfirmBlock {
  lat: number; lng: number; label: string; reason: LocationConfirmReason; summary: string; say: string
}

/**
 * Draft / current chips + next question block shared by several tool outputs. When a non-critical report has every
 * required slot (or 3 questions were asked), the block also carries the confirm-once step (§5.4): the exact point and
 * reverse-geocoded label for confirm_location plus the summary to say. The Realtime model never knows the report
 * point's coordinates by itself, so without this it would call confirm_location with guessed numbers.
 */
async function slotOutputs(e: Engine): Promise<{
  missing_slots: { key: string; question: string }[]; next_question: string | null; next_key: string | null; questions_left: number
  confirm: ConfirmBlock | null
}> {
  const s = e.state
  const q = offerQuestion(e)
  const lang = s.language
  let confirm: ConfirmBlock | null = null
  if (!q && !s.report_id && isCategory(s.category) && nextStep(s, hasPoint(e)).kind === 'confirm') {
    const callId = s.location_card?.call_id ?? `loc_${crypto.randomUUID().slice(0, 8)}`
    const card = await locationCard(e, callId, { timeoutMs: 1200 })
    const place = card.reason === 'no_location' ? null : spokenPlace(card.label)
    const d = describe(s, place)
    const ask = card.reason === 'no_location' ? join(SAY.pinPlease, SAY.confirmAgain)
      : card.reason === 'gps_conflict' ? join(SAY.conflict, confirmQuestion(s, place)) : confirmQuestion(s, place)
    if (s.pending !== CONFIRM_PENDING) s.confirm_count += 1
    s.location_card = { call_id: callId, reason: card.reason, lat: card.lat, lng: card.lng, label: card.label }
    s.pending = CONFIRM_PENDING
    s.stage = 'confirming'
    pushUi(e, { type: 'confirm_summary', category: s.category as PlaybookKey, summary_ur: d.ur, summary_en: d.en })
    confirm = { lat: card.lat, lng: card.lng, label: card.label, reason: card.reason, summary: pick(d, lang), say: pick(ask, lang) }
  }
  return {
    missing_slots: missingSpecs(e).map((sp) => ({ key: sp.key, question: lang === 'en' ? sp.question_en : lang === 'roman' ? sp.question_roman : sp.question_ur })),
    next_question: q ? pick(q.text, lang) : null,
    next_key: q?.key ?? null,
    questions_left: questionsLeft(s),
    confirm,
  }
}

/** Tool-output fields for the confirm-once step (only when slotOutputs produced one). */
function confirmOutput(c: ConfirmBlock | null): Record<string, unknown> {
  if (!c) return {}
  return {
    confirm_location: { lat: c.lat, lng: c.lng, label: c.label, reason: c.reason },
    summary: c.summary,
    next: 'All details are in. Call confirm_location with exactly these lat, lng, label and reason, and say the summary question ' +
      '(the "say" text). On "haan" / "Haan, yahi jagah" call submit_report with confirmed_by_user true.',
  }
}

/** Execute one Realtime tool call for the caller (conversation must be theirs). Never throws for tool-level failures. */
export async function executeTool(req: ToolCallRequest, userId: string): Promise<ToolCallResponse> {
  const conv = await loadConversation(req.conversation_id, userId, req.context?.ui_language ?? 'ur')
  const profile = await profileFor(userId)
  const e = engineFor({ userId, conv, ctx: req.context ?? null, profile, channel: 'hamdard_realtime' })
  const s = e.state
  const args = req.arguments ?? {}
  let ok = true
  let output: Record<string, unknown> = {}
  let error: ApiErrorBody | undefined
  const t0 = Date.now()

  switch (req.name) {
    case 'start_report': {
      const cat = str(args.category)
      const summary = str(args.summary)?.slice(0, 300) ?? null
      const lang = args.language === 'en' || args.language === 'roman' || args.language === 'ur' ? args.language : null
      if (lang) s.language = lang
      if (summary && !s.first_text) s.first_text = summary
      if (summary && lang !== 'en' && !s.summary_ur) s.summary_ur = summary
      if (summary && lang === 'en' && !s.summary_en) s.summary_en = summary
      if (cat === 'blood' || cat === 'medicine' || cat === 'sos') {
        s.intent = cat
        if (!s.report_id) s.category = cat
        output = { use_tool: cat === 'blood' ? 'request_blood' : cat === 'medicine' ? 'find_medicine' : 'trigger_sos', draft_id: conv.row.id }
        break
      }
      if (isPlaybookKey(cat) && (!s.category || (!s.report_id && s.asked.length === 0))) {
        s.category = cat
        s.category_source = s.category_source ?? 'model'
      }
      s.intent = 'report'
      const u = str(args.urgency_hint)
      if (u === 'low' || u === 'medium' || u === 'high' || u === 'critical') s.urgency = s.urgency ? maxUrgency(s.urgency, u) : u
      if (summary) applySlots(e, extractRuleSlots(summary, s.category, e.nowMs), 'voice')
      if (s.category === 'food' && !s.slots.food_type && summary) {
        applySlots(e, [{ key: 'food_type', value: 'cooked food', value_ur: 'پکا ہوا کھانا', unit: null, confidence: 0.6 }], 'voice')
      }
      await maybeDispatch(e, 'start_report')
      // the transcript safety net (hamdard append) may have dispatched a moment earlier: report what it did
      if (!e.dispatchedNow && s.dispatched && s.cluster_id) {
        const cards = await actionCardsFor(s.cluster_id)
        pushUi(e, { type: 'action_cards', report_id: s.report_id, cluster_id: s.cluster_id, cards })
      }
      await flushAnswers(e)
      const so = await slotOutputs(e)
      const critical = isCritical(s)
      const cardsNow = (e.ui.find((u) => u.type === 'action_cards') as Extract<ToolUi, { type: 'action_cards' }> | undefined)?.cards ?? []
      const say = s.dispatched && s.report_id
        ? join(SAY.understood, actionsSay(cardsNow, { critical: true }))
        : critical && !hasPoint(e) ? join(SAY.alerting, SAY.needPlace) : critical ? SAY.alerting : null
      output = {
        draft_id: conv.row.id, category: s.category, critical, dispatched: s.dispatched, report_id: s.report_id,
        actions: cardsNow.map((c) => ({ title: pick({ ur: c.title_ur, en: c.title_en, roman: c.title_en }, s.language), status: c.status, eta_min: c.eta_min })),
        missing_slots: so.missing_slots, next_question: so.next_question, next_key: so.next_key, questions_left: so.questions_left,
        say: say ? sayOut(say, s.language) : so.confirm?.say ?? null,
        ...confirmOutput(so.confirm),
      }
      pushUi(e, { type: 'attributes', report_id: s.report_id, attributes: await attributeViews(e) })
      break
    }

    case 'set_attribute': {
      const key = normalizeAttributeKey(String(args.key ?? ''))
      const raw = str(args.value)
      if (!key || !raw) {
        ok = false
        error = { error: 'key and value are required', code: 'bad_request' }
        output = { saved: false }
        break
      }
      const norm = normalizeSlotValue(key, raw, e.nowMs)
      const input: AttributeInput = {
        key, value: norm?.value ?? raw.slice(0, 120), source: 'voice', unit: str(args.unit) ?? norm?.unit ?? ATTRIBUTE_KEYS[key]?.unit ?? null,
        label_en: str(args.label_en), label_ur: str(args.label_ur), value_ur: norm?.value_ur ?? null, value_num: norm?.value_num ?? null,
        confidence: num(args.confidence),
      }
      applySlots(e, [input], 'voice', { overwriteKeys: [key] })
      if (key === 'safe_to_talk') pushUi(e, { type: 'silent_mode', on: s.silent })
      const wasDispatched = s.dispatched
      const dispatched = await maybeDispatch(e, `set_attribute ${key}`)
      const views = await flushAnswers(e)
      const derivedView = previewAttributes([input], e.nowMs).find((v) => v.value_ts)
      const so = await slotOutputs(e)
      output = {
        saved: true, key, display: `${input.value}${input.unit && /^\d+$/.test(input.value) ? ` ${input.unit}` : ''}`,
        derived: derivedView?.value_ts ? {
          key: derivedView.key, value_ts: derivedView.value_ts, display_pk: fmtPk(derivedView.value_ts, s.language === 'en' ? 'en' : 'ur'),
          countdown_min: Math.max(0, Math.round((Date.parse(derivedView.value_ts) - Date.now()) / 60000)),
        } : null,
        missing_slots: so.missing_slots, next_question: so.next_question, next_key: so.next_key, questions_left: so.questions_left,
        new_info_sent: wasDispatched && views.length > 0, dispatched: s.dispatched,
        say: dispatched ? sayOut(actionsSay((e.ui.find((u) => u.type === 'action_cards') as Extract<ToolUi, { type: 'action_cards' }> | undefined)?.cards ?? [], { critical: true }), s.language) : so.confirm?.say ?? null,
        ...confirmOutput(so.confirm),
      }
      pushUi(e, { type: 'attributes', report_id: s.report_id, attributes: await attributeViews(e) })
      break
    }

    case 'geocode_place': {
      const placeText = str(args.place_text) ?? str(args.cleaned_query) ?? ''
      if (!placeText) {
        ok = false
        output = { found: false }
        break
      }
      if (isGenericPlace(placeText) && isGenericPlace(str(args.cleaned_query))) {
        // "shaadi hall", "mere ghar ke paas": nothing a map can find; the current report point stays
        const p = currentPoint(s, e.ctx)
        output = {
          found: false, generic: true, lat: p?.lat ?? null, lng: p?.lng ?? null, label: p?.label ?? null, distance_from_gps_m: null, conflict: false, candidates: [],
          next: p ? 'not a findable place name: keep the current report point (confirm_location shows it before submitting)' : 'ask for a nearby landmark, road or sector (e.g. I-8 Markaz)',
        }
        break
      }
      const r = await locatePlace(e, placeText, str(args.cleaned_query))
      // critical with no point until now: dispatch at the best guess at once; the card refines it afterwards
      const dispatchedHere = r.found && !r.conflict ? await maybeDispatch(e, 'geocode_place') : false
      if (dispatchedHere) await flushAnswers(e)
      output = {
        ...r, dispatched: s.dispatched, report_id: s.report_id,
        next: r.found ? (r.conflict ? 'call confirm_location with reason gps_conflict' : 'call confirm_location') : 'ask the user for a nearby landmark',
        ...(dispatchedHere ? { say: sayOut(join(SAY.understood, actionsSay((e.ui.find((u) => u.type === 'action_cards') as Extract<ToolUi, { type: 'action_cards' }> | undefined)?.cards ?? [], { critical: true })), s.language) } : {}),
      }
      break
    }

    case 'confirm_location': {
      const cr = (req.client_result ?? null) as { confirmed?: boolean; lat?: number; lng?: number; label?: string; moved?: boolean; timeout?: boolean } | null
      if (!cr) {
        const lat = num(args.lat)
        const lng = num(args.lng)
        const card = lat != null && lng != null && validLatLng(lat, lng)
          ? { call_id: req.call_id, lat, lng, label: str(args.label) ?? 'Location', reason: (['confirm_geocode', 'gps_conflict', 'no_location'].includes(String(args.reason)) ? args.reason : 'confirm_geocode') as LocationConfirmReason, alt: s.gps_alt }
          : await locationCard(e, req.call_id)
        pushUi(e, { type: 'location_confirm', ...card })
        output = { confirmed: false, pending: true }
        break
      }
      const lat = num(cr.lat) ?? num(args.lat)
      const lng = num(cr.lng) ?? num(args.lng)
      const confirmed = Boolean(cr.confirmed) && lat != null && lng != null && validLatLng(lat, lng)
      if (confirmed) {
        const label = str(cr.label) ?? str(args.label) ?? s.location?.label ?? null
        const prev = currentPoint(s, e.ctx)
        s.location = { lat: lat as number, lng: lng as number, label, source: 'confirmed' }
        s.location_confirmed = true
        s.gps_alt = null
        if (s.report_id && (cr.moved || !prev || distanceM(prev, { lat: lat as number, lng: lng as number }) > 30)) {
          await movePoint(s.report_id, { lat: lat as number, lng: lng as number, label, source: 'confirmed' })
        }
      }
      s.location_card = null
      // a critical report that had no point yet is dispatched as soon as the user drops / confirms the pin
      if (confirmed && !s.report_id && await maybeDispatch(e, 'confirm_location')) await flushAnswers(e)
      trace({
        agent: 'intake', step: 'confirm', conversation_id: conv.row.id, report_id: s.report_id, cluster_id: s.cluster_id,
        input_summary: `location card (${str(args.reason) ?? 'confirm_geocode'})`, output_summary: confirmed ? `confirmed${cr.moved ? ' (pin moved)' : ''}: ${s.location?.label ?? ''}` : cr.timeout ? 'no answer (timeout)' : 'not confirmed',
      })
      output = {
        confirmed, lat, lng, label: s.location?.label ?? str(args.label), moved: Boolean(cr.moved), timeout: Boolean(cr.timeout),
        dispatched: s.dispatched, report_id: s.report_id,
        next: confirmed && !isCritical(s) && !s.report_id ? 'the user confirmed the place and the summary: call submit_report with confirmed_by_user true' : null,
        ...(e.dispatchedNow ? { say: sayOut(join(SAY.understood, actionsSay((e.ui.find((u) => u.type === 'action_cards') as Extract<ToolUi, { type: 'action_cards' }> | undefined)?.cards ?? [], { critical: true })), s.language) } : {}),
      }
      break
    }

    case 'submit_report': {
      const critical = isCritical(s)
      const confirmedByUser = args.confirmed_by_user === true || s.location_confirmed
      if (!critical && !confirmedByUser && !s.report_id) {
        ok = false
        const card = await locationCard(e, req.call_id)
        const place = card.reason === 'no_location' ? null : spokenPlace(card.label)
        const q = confirmQuestion(s, place)
        error = { error: 'Confirm the summary with the user first', code: 'needs_confirmation' }
        output = {
          needs_confirmation: true, say: sayOut(q, s.language),
          next: 'call confirm_location with this location and say the summary; on "haan" call submit_report with confirmed_by_user true',
          location: { lat: card.lat, lng: card.lng, label: card.label, reason: card.reason },
        }
        const d = describe(s, place)
        pushUi(e, { type: 'confirm_summary', category: (s.category ?? 'other') as PlaybookKey, summary_ur: d.ur, summary_en: d.en })
        break
      }
      if (!isCategory(s.category)) {
        ok = false
        error = { error: 'start_report first', code: 'bad_request' }
        output = { submitted: false, next: 'call start_report with the category' }
        break
      }
      if (!hasPoint(e)) {
        ok = false
        const card = await locationCard(e, req.call_id)
        output = { submitted: false, next: 'ask where it is, or call confirm_location with reason no_location', card }
        break
      }
      const r = await submitReport(e, { summaryUr: str(args.summary_ur), summaryEn: str(args.summary_en) })
      if (!r.ok) {
        ok = false
        error = { error: 'Report could not be submitted', code: 'internal' }
        output = { submitted: false, say: sayOut(SAY.reportFailed, s.language) }
        pushUi(e, { type: 'emergency_calls', numbers: ['rescue', 'police'] })
        break
      }
      const say = r.pending ? SAY.submitting : join(SAY.submitted, actionsSay(r.cards, { critical }))
      output = {
        report_id: r.reportId, cluster_id: r.clusterId, status: r.status, is_duplicate: r.isDuplicate,
        actions: r.cards.map((c) => ({ title: pick({ ur: c.title_ur, en: c.title_en, roman: c.title_en }, s.language), status: c.status, eta_min: c.eta_min })),
        say_ur: say.ur, say_en: say.en, say: sayOut(say, s.language),
      }
      pushUi(e, { type: 'attributes', report_id: r.reportId, attributes: await attributeViews(e) })
      break
    }

    case 'trigger_sos': {
      const cr = (req.client_result ?? null) as { session_id?: string; alerted?: boolean; track_url?: string | null; offline?: boolean } | null
      const silent = args.silent === true
      s.intent = 'sos'
      if (!s.report_id) s.category = 'sos'
      s.silent = s.silent || silent
      if (cr?.session_id) {
        s.sos_session_id = cr.session_id
        s.dispatched = true
        s.dispatched_at = s.dispatched_at ?? new Date().toISOString()
        pushUi(e, { type: 'sos_started', session_id: cr.session_id, track_url: cr.track_url ?? null })
      }
      pushUi(e, { type: 'emergency_calls', numbers: ['police', 'rescue'] })
      if (silent) pushUi(e, { type: 'silent_mode', on: true })
      const asked = !isKnown(s, 'safe_to_talk') && !s.asked.includes('safe_to_talk')
      if (asked && cr?.session_id) markAsked(s, 'safe_to_talk')
      trace({
        agent: 'orchestrator', step: 'route_intent', conversation_id: conv.row.id, sos_session_id: cr?.session_id ?? null, public: true,
        input_summary: `SOS requested in conversation${str(args.reason) ? `: ${str(args.reason)}` : ''}`,
        output_summary: cr?.session_id ? `SOS started${cr.alerted ? ', police alerted' : ''}${cr.offline ? ' (offline SMS)' : ''}` : 'SOS not started',
        reason: 'SOS dispatch is code (no AI): started on the phone, police routed by the sos function.',
      })
      ok = Boolean(cr?.session_id)
      output = {
        sos_started: Boolean(cr?.session_id), session_id: cr?.session_id ?? null, police_alerted: Boolean(cr?.alerted), offline: Boolean(cr?.offline),
        ask_safe_to_talk: true, next_question: cr?.session_id ? pick(questionFor('safe_to_talk', 'sos'), s.language) : null,
        say: sayOut(cr?.session_id ? (cr.alerted ? SAY.sosSent : SAY.sos) : SAY.sosFailed, s.language),
      }
      if (!ok) error = { error: 'SOS was not started on the device', code: 'bad_request' }
      break
    }

    case 'request_blood': {
      s.intent = 'blood'
      if (!s.report_id) s.category = 'blood'
      const g = str(args.blood_group)
      const slots: AttributeInput[] = []
      if (g && g !== 'unknown') slots.push({ key: 'blood_group', value: g, source: 'voice' })
      if (num(args.units)) slots.push({ key: 'units', value: String(num(args.units)), source: 'voice', value_num: num(args.units) })
      if (str(args.hospital)) slots.push({ key: 'hospital', value: str(args.hospital)!, source: 'voice' })
      if (str(args.needed_by_text)) slots.push({ key: 'needed_by', value: str(args.needed_by_text)!, source: 'voice' })
      if (str(args.component)) slots.push({ key: 'component', value: str(args.component)!, source: 'voice' })
      applySlots(e, slots, 'voice', { overwriteKeys: slots.map((x) => x.key) })
      if (!s.first_text && str(args.raw_text)) s.first_text = str(args.raw_text)
      const r = await submitModule(e, 'blood', { raw_text: args.raw_text, component: args.component })
      ok = r.ok
      error = r.error
      output = { ...r.output, say: sayOut(r.say, s.language) }
      break
    }

    case 'find_medicine': {
      s.intent = 'medicine'
      if (!s.report_id) s.category = 'medicine'
      const slots: AttributeInput[] = []
      if (str(args.medicine_name)) slots.push({ key: 'medicine_name', value: str(args.medicine_name)!, source: 'voice' })
      if (str(args.strength)) slots.push({ key: 'strength', value: str(args.strength)!, source: 'voice' })
      if (num(args.quantity)) slots.push({ key: 'quantity', value: String(num(args.quantity)), source: 'voice', value_num: num(args.quantity) })
      if (str(args.form)) slots.push({ key: 'form', value: str(args.form)!, source: 'voice' })
      if (typeof args.alternatives_ok === 'boolean') slots.push({ key: 'alternatives_ok', value: args.alternatives_ok ? 'yes' : 'no', source: 'voice' })
      applySlots(e, slots, 'voice', { overwriteKeys: slots.map((x) => x.key) })
      const r = await submitModule(e, 'medicine', { form: args.form, alternatives_ok: args.alternatives_ok })
      ok = r.ok
      error = r.error
      output = { ...r.output, say: sayOut(r.say, s.language) }
      break
    }

    case 'get_report_status': {
      const asked = str(args.report_id)
      const id = (asked && /^[0-9a-f-]{36}$/i.test(asked) ? asked : null) ?? s.report_id ?? await latestReportId(userId)
      background(escalateOverdue().then(() => undefined))
      if (!id) {
        output = { status: 'none', actions: [], last_update: pick({ ur: 'ابھی آپ کی کوئی رپورٹ نہیں ہے۔', en: 'You have no report yet.', roman: 'Abhi aap ki koi report nahi hai.' }, s.language) }
        break
      }
      try {
        const v = await reportStatusView(id, userId)
        output = {
          report_id: v.report_id, status: v.status,
          actions: v.actions.map((c) => ({ title: pick({ ur: c.title_ur, en: c.title_en, roman: c.title_en }, s.language), status: c.status, eta_min: c.eta_min })),
          last_update: s.language === 'en' ? v.last_update_en : v.last_update_ur,
        }
        pushUi(e, { type: 'action_cards', report_id: v.report_id, cluster_id: v.cluster_id, cards: v.actions })
      } catch (err) {
        ok = false
        error = { error: err instanceof Error ? err.message : String(err), code: err instanceof HttpError ? err.code ?? 'internal' : 'internal' }
        output = { status: 'unknown' }
      }
      break
    }

    default: {
      ok = false
      error = { error: `Unknown tool ${String(req.name)}`, code: 'bad_request' }
      output = {}
    }
  }

  s.turns += 1
  const stored = await saveState(conv, s, s.stage === 'submitted' || s.stage === 'dispatched' ? { status: 'active' } : {})
  void stored
  console.log(JSON.stringify({ fn: 'hamdard-tools', tool: req.name, conversation_id: conv.row.id, ok, report_id: s.report_id, ms: Date.now() - t0 }))
  return { call_id: req.call_id, ok, output, ui: e.ui, ...(error ? { error } : {}) }
}

/** Category of a state as a Category for the pipeline (blood / medicine / sos are modules). */
export function asCategory(c: PlaybookKey | null): Category | null {
  return isCategory(c) ? c : null
}
