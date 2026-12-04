// Hamdard orchestrator for turn / text mode and the follow-up after a direct report (docs/CONTRACT-PUKAAR.md §5.6).
// Owner: W4. Per turn:
//   1. conversation (idempotent on id) + client tool results (location card / SOS done on the phone)
//   2. voice -> transcribe (15 s cap, no-speech guard; no AI call on silence)
//   3. instant rules (keywords + slot patterns) -> dispatch-first NOW when critical + point   ┐ in parallel
//      Intake & Triage agent (fast model, strict JSON)                                       ┘
//   4. merge -> geocode a spoken place -> facts to report_attributes ("New info" after dispatch)
//   5. slot logic (code): next question (<= 3) | confirm once with the location card | submit | done
//   6. free-form replies only for small talk (conversation model, <= 2 sentences)
//   7. turn mode -> TTS; persist state + transcript; trace every step
// Also: append (Realtime transcript + the keyword safety net), end, status.
import { escalateOverdue } from '../agents/dispatch.ts'
import { CATEGORY_PENDING, CONFIRM_PENDING, type IntakeResult, ruleIntake, runIntake } from '../agents/intake.ts'
import { detectNoSpeech, transcribe } from '../ai.ts'
import { isQuotaError, structured } from '../aiCore.ts'
import {
  type AttributeSource,
  type ClientAction,
  type ClientContext,
  type ConversationTurn,
  type HamdardAppendRequest,
  type HamdardEndRequest,
  type HamdardFollowupRequest,
  type HamdardTurnRequest,
  type HamdardTurnResponse,
  type Lang,
  type LocationSource,
  type PlaybookKey,
  type QuickReplyChip,
  type ReportStatusView,
  type SpokenLang,
  type ToolUi,
} from '../contract.ts'
import { parsePoint } from '../geocode.ts'
import { background, HttpError } from '../http.ts'
import { currentAttributes } from '../reportAttributes.ts'
import { adminClient } from '../supabase.ts'
import { trace } from '../trace.ts'
import { ttsUrlSafe } from '../ttsCache.ts'
import { appendTurns, ensureConversation, loadConversation, profileFor, saveState, turn } from './conversation.ts'
import {
  actionsSay,
  applySlots,
  ask,
  attributeViews,
  type Engine,
  engineFor,
  flushAnswers,
  hasPoint,
  join,
  locatePlace,
  locationCard,
  maybeDispatch,
  missingSpecs,
  pushUi,
  SAY,
  spokenPlace,
  submitModule,
  submitReport,
  type Tri,
} from './executeTool.ts'
import { conversationInstructions } from './persona.ts'
import { ASK_CATEGORY, CATEGORY_CHIPS, CONFIRM_CHIPS, quickRepliesFor } from './playbooks.ts'
import { latestReportId, movePoint, reportStatusView } from './reports.ts'
import {
  confirmQuestion,
  type ConversationState,
  describe,
  isCategory,
  isCritical,
  isGenericPlace,
  isKnown,
  isPlaybookKey,
  markAsked,
  nextStep,
  normalizeSlotValue,
  parseYesNo,
  pick,
  validLatLng,
} from './slots.ts'

const TRANSCRIBE_TIMEOUT_MS = 15_000
const MAX_AUDIO_BYTES = 24 * 1024 * 1024
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// ===================================================================================================== validation

const LOCATION_SOURCES: LocationSource[] = ['gps', 'demo_pin', 'map', 'geocoded', 'confirmed', 'fallback']

export function cleanContext(raw: unknown, uiLanguage: Lang): ClientContext {
  const c = (raw ?? {}) as Partial<ClientContext>
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const lat = n(c.lat)
  const lng = n(c.lng)
  const ok = lat != null && lng != null && validLatLng(lat, lng)
  const glat = n(c.gps_lat)
  const glng = n(c.gps_lng)
  const gok = glat != null && glng != null && validLatLng(glat, glng)
  return {
    lat: ok ? lat : null,
    lng: ok ? lng : null,
    accuracy_m: n(c.accuracy_m),
    location_source: LOCATION_SOURCES.includes(c.location_source as LocationSource) ? c.location_source as LocationSource : null,
    location_mode: c.location_mode === 'my_location' ? 'my_location' : 'islamabad',
    gps_lat: gok ? glat : null,
    gps_lng: gok ? glng : null,
    ui_language: c.ui_language === 'en' ? 'en' : uiLanguage,
  }
}

function ownAudioPath(raw: unknown, userId: string): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const p = raw.trim().replace(/^\/+/, '')
  if (!p.startsWith(`${userId}/`) || p.includes('..') || p.length > 300) throw new HttpError(400, 'audio_path must be in your own folder', 'bad_request')
  return p
}

function audioMime(path: string, blobType: string): string {
  if (blobType && blobType !== 'application/octet-stream') return blobType
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return ({ webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac' } as Record<string, string>)[ext] ?? 'audio/webm'
}

async function transcribeTurn(path: string, uiLanguage: Lang, conversationId: string): Promise<{ text: string; model: string | null }> {
  const t0 = Date.now()
  const { data: blob, error } = await adminClient().storage.from('report-audio').download(path)
  if (error || !blob) throw new HttpError(404, 'Voice note not found. Please record again.', 'not_found')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (!bytes.byteLength) return { text: '', model: null }
  if (bytes.byteLength > MAX_AUDIO_BYTES) throw new HttpError(413, 'Voice note too long', 'bad_request')
  const r = await transcribe(bytes, audioMime(path, blob.type), uiLanguage === 'en' ? 'auto' : 'ur', { timeoutMs: TRANSCRIBE_TIMEOUT_MS })
  trace({
    agent: 'hamdard', step: 'transcribe', conversation_id: conversationId, model: r.meta.model, latency_ms: Date.now() - t0,
    output_summary: r.text.slice(0, 200), status: r.meta.fallback ? 'fallback' : 'ok',
  })
  return { text: r.text.trim(), model: r.meta.model }
}

// ===================================================================================================== free-form replies

const CONVERSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text_ur', 'text_roman', 'text_en'],
  properties: { text_ur: { type: 'string' }, text_roman: { type: 'string' }, text_en: { type: 'string' } },
}

async function converse(e: Engine, text: string): Promise<Tri | null> {
  const t0 = Date.now()
  try {
    const r = await structured<{ text_ur: string; text_roman: string; text_en: string }>({
      task: 'hamdard_converse',
      role: 'conversation',
      instructions: conversationInstructions({ nowMs: e.nowMs, locationMode: e.ctx.location_mode }),
      input: `User (${e.state.language}): """${text.slice(0, 800)}"""`,
      schemaName: 'hamdard_reply',
      schema: CONVERSE_SCHEMA,
      timeoutMs: 7000,
      maxOutputTokens: 600,
      validate: (v) => {
        const o = v as { text_ur?: unknown; text_roman?: unknown; text_en?: unknown }
        if (typeof o.text_ur !== 'string' || !o.text_ur.trim()) throw new Error('empty reply')
        return { text_ur: o.text_ur.trim(), text_roman: String(o.text_roman ?? '').trim() || o.text_ur.trim(), text_en: String(o.text_en ?? '').trim() || o.text_ur.trim() }
      },
    })
    trace({ agent: 'hamdard', step: 'reply', conversation_id: e.conv.row.id, model: r.meta.model, latency_ms: Date.now() - t0, output_summary: r.value.text_en.slice(0, 200) })
    return { ur: r.value.text_ur, en: r.value.text_en, roman: r.value.text_roman }
  } catch (err) {
    console.warn('[hamdard] converse failed', errMsg(err))
    return null
  }
}

// ===================================================================================================== turn engine

interface TurnOptions {
  followup: boolean
  text: string
  voice: boolean
  quickReply: { key: string; value: string } | null
  clientResults: HamdardTurnRequest['client_tool_results']
  transcript?: string
  noSpeech?: boolean
}

interface TurnResult {
  reply: Tri
  quickReplies: QuickReplyChip[]
  clientActions: ClientAction[]
}

function replyLang(e: Engine, voice: boolean): SpokenLang {
  const l = e.state.language
  return voice && l === 'roman' ? 'ur' : l
}

function yesNo(v: string): 'yes' | 'no' | null {
  const t = v.trim().toLowerCase()
  return t === 'yes' ? 'yes' : t === 'no' ? 'no' : null
}

/** The core of one turn (shared by turn, text and follow-up). Mutates e.state / e.ui. */
async function runEngineTurn(e: Engine, o: TurnOptions): Promise<TurnResult> {
  const s = e.state
  const clientActions: ClientAction[] = []
  let confirmedByUser = false
  let skipSummary = false
  let lead: Tri | null = null
  const wasSilent = s.silent
  const results = o.clientResults ?? []
  // a location card that simply timed out (nobody tapped it) is not a new user turn: stay quiet, keep the state
  const timeoutOnly = !o.text.trim() && !o.quickReply && results.length > 0 &&
    results.every((r) => r.name === 'confirm_location' && (r.output as Record<string, unknown> | undefined)?.timeout === true)

  // ---- 1. results of client-only steps from the previous turn
  for (const r of results) {
    const out = (r.output ?? {}) as Record<string, unknown>
    if (r.name === 'confirm_location') {
      const lat = typeof out.lat === 'number' ? out.lat : null
      const lng = typeof out.lng === 'number' ? out.lng : null
      const confirmed = out.confirmed === true && lat != null && lng != null && validLatLng(lat, lng)
      if (confirmed) {
        s.location = { lat: lat as number, lng: lng as number, label: typeof out.label === 'string' ? out.label : s.location?.label ?? null, source: 'confirmed' }
        s.location_confirmed = true
        s.gps_alt = null
        if (s.report_id) await movePoint(s.report_id, { lat: lat as number, lng: lng as number, label: s.location.label, source: 'confirmed' })
        if (s.pending === CONFIRM_PENDING || s.stage === 'confirming') {
          confirmedByUser = true
          skipSummary = out.moved === true
        } else {
          lead = join(lead, SAY.placeUpdated)
        }
      }
      s.location_card = null
      trace({
        agent: 'intake', step: 'confirm', conversation_id: e.conv.row.id, report_id: s.report_id,
        output_summary: confirmed ? `location confirmed${out.moved ? ' (pin moved)' : ''}` : out.timeout ? 'card timed out' : 'location not confirmed',
      })
    } else if (r.name === 'trigger_sos') {
      const sid = typeof out.session_id === 'string' ? out.session_id : null
      if (sid) {
        s.sos_session_id = sid
        s.dispatched = true
        s.dispatched_at = s.dispatched_at ?? new Date().toISOString()
        s.stage = 'dispatched'
        pushUi(e, { type: 'sos_started', session_id: sid, track_url: typeof out.track_url === 'string' ? out.track_url : null })
        lead = out.alerted === false ? SAY.sos : SAY.sosSent
      } else {
        lead = SAY.sosFailed
      }
      pushUi(e, { type: 'emergency_calls', numbers: ['police', 'rescue'] })
    }
  }
  if (timeoutOnly) {
    return { reply: { ur: '', en: '', roman: '' }, quickReplies: s.stage === 'confirming' ? CONFIRM_CHIPS : [], clientActions }
  }
  // a critical report that had no point yet is dispatched as soon as the user drops / confirms the pin on the card
  if (s.location_confirmed && !s.report_id) await maybeDispatch(e, 'location card')

  // ---- 2. a tapped quick reply
  let intake: IntakeResult | null = null
  if (o.quickReply) {
    const { key, value } = o.quickReply
    if (key === 'category' && isPlaybookKey(value)) {
      if (!s.report_id) {
        s.category = value
        s.category_source = 'tile'
        s.intent = value === 'blood' ? 'blood' : value === 'medicine' ? 'medicine' : value === 'sos' ? 'sos' : 'report'
      }
      if (s.pending === CATEGORY_PENDING) s.pending = null
    } else if (key === 'confirm') {
      if (yesNo(value) === 'yes') confirmedByUser = true
      else if (yesNo(value) === 'no') {
        s.awaiting_change = true
        s.stage = 'collecting'
        s.pending = null
      }
    } else {
      const v = normalizeSlotValue(key, value, e.nowMs) ?? { value }
      applySlots(e, [{ key, value: v.value, value_ur: v.value_ur ?? null, value_num: v.value_num ?? null, unit: v.unit ?? null, confidence: 1 }], o.voice ? 'voice' : 'text', { overwriteKeys: [key] })
      if (s.pending === key) s.pending = null
    }
  }

  // ---- 3. words: instant rules (+ dispatch-first) in parallel with the Intake agent
  const text = o.text.trim()
  if (text) {
    const firstDescription = !s.first_text && (!s.pending || s.pending === CATEGORY_PENDING)
    const rules = ruleIntake(text, s, e.nowMs, o.voice)
    s.language = rules.language
    if (!s.category && rules.category && !s.report_id) {
      s.category = rules.category
      s.category_source = 'text'
      s.intent = rules.intent ?? 'report'
    }
    if (firstDescription && (rules.category || s.category)) s.first_text = text.slice(0, 500)
    // correcting the summary ("nahi, 100 log" / after "No, change it"): what is said now replaces the old value
    const correcting = s.awaiting_change || s.pending === CONFIRM_PENDING
    const src: AttributeSource = o.voice ? 'voice' : 'text'
    const changed = applySlots(e, rules.slots, src, {
      overwriteKeys: correcting ? rules.slots.filter((x) => x.confidence >= 0.8).map((x) => x.key) : s.pending && !s.pending.startsWith('__') ? [s.pending] : [],
    })
    if (rules.urgency) s.urgency = s.urgency ?? rules.urgency
    const snapshot = structuredClone(s) as ConversationState
    // a plain "haan" to the summary / location card needs no model call (saves seconds before the submit)
    const confirmOnly = s.pending === CONFIRM_PENDING && (confirmedByUser || rules.confirms === 'yes') && !rules.slots.length &&
      text.split(/\s+/).length <= 6
    const aiP = runIntake({
      text, state: snapshot, uiLanguage: e.ctx.ui_language, voice: o.voice, nowMs: e.nowMs, conversationId: e.conv.row.id, reportId: s.report_id,
      useAi: !confirmOnly,
    }, rules)
    // critical: alert responders on the first sufficient signal, never waiting for the AI
    const dispatchedEarly = await maybeDispatch(e, rules.keyword ? `keywords: ${rules.keyword.matched.join(', ')}` : 'rules')
    intake = await aiP
    void dispatchedEarly

    if (intake.is_spam && !s.category && !s.report_id) {
      trace({ agent: 'intake', step: 'classify', conversation_id: e.conv.row.id, output_summary: 'not a report (spam / off-topic)', reason: 'rejected politely', public: false })
      return { reply: SAY.spam, quickReplies: CATEGORY_CHIPS, clientActions }
    }
    // category from the AI when the rules had none (or a clear switch before anything was asked)
    if (intake.category && intake.category !== s.category && !s.report_id && (!s.category || s.asked.length === 0)) {
      if (!s.category || intake.categoryOrigin === 'ai') {
        s.category = intake.category
        s.category_source = s.category_source === 'tile' ? 'tile' : 'ai'
        if (!s.first_text && firstDescription) s.first_text = text.slice(0, 500)
      }
    }
    if (intake.intent) s.intent = intake.intent
    if (intake.urgency) s.urgency = s.urgency ? (['low', 'medium', 'high', 'critical'].indexOf(intake.urgency) > ['low', 'medium', 'high', 'critical'].indexOf(s.urgency) ? intake.urgency : s.urgency) : intake.urgency
    if (intake.summary_en) s.summary_en = intake.summary_en
    if (intake.summary_ur) s.summary_ur = intake.summary_ur
    const pendingKey = s.pending && !s.pending.startsWith('__') ? s.pending : null
    const aiSlots = intake.slots.filter((x) => x.origin === 'ai')
    changed.push(...applySlots(e, aiSlots, src, {
      overwriteKeys: correcting ? aiSlots.filter((x) => x.confidence >= 0.6).map((x) => x.key) : pendingKey ? [pendingKey] : [],
    }))
    // an answer we could not read still counts (never ask the same question twice): keep the words
    if (pendingKey && !isKnown(s, pendingKey) && !intake.slots.length) {
      applySlots(e, [{ key: pendingKey, value: text.slice(0, 60), confidence: 0.4 }], src, { overwriteKeys: [pendingKey] })
    }
    if (intake.safe_to_talk === 'no') {
      s.silent = true
      // an earlier "haan" must not stay on the responder's card once the user says they cannot talk
      if (s.slots.safe_to_talk?.value !== 'no') applySlots(e, [{ key: 'safe_to_talk', value: 'no', confidence: 1 }], src, { overwriteKeys: ['safe_to_talk'] })
    }
    if (s.pending === CATEGORY_PENDING && s.category) s.pending = null

    // ---- 4. a spoken place: geocode (critical: the dispatched report moves to it at once)
    // generic words ("shaadi hall", "mere ghar ke paas") keep the current point: never geocode them to a random hall
    const said = intake.place_text && !isGenericPlace(intake.place_text) ? intake.place_text : null
    const place = said ? (intake.cleaned_place_query && !isGenericPlace(intake.cleaned_place_query) ? intake.cleaned_place_query : said) : null
    let placeMoved = false
    if (place && !s.location_confirmed && (said ?? place) !== s.place_text) {
      const r = await locatePlace(e, said ?? place, place)
      if (r.found && r.conflict) lead = join(lead, SAY.conflict)
      placeMoved = r.found
    }

    // ---- confirm-once answer / correction
    const changedNow = changed.length > 0 || placeMoved
    if (s.pending === CONFIRM_PENDING && intake.confirms === 'yes' && !changedNow) {
      confirmedByUser = true
    } else if (s.pending === CONFIRM_PENDING && (intake.confirms === 'no' || changedNow)) {
      // "nahi, 100 log" corrects at once: confirm again with the new summary; a bare "nahi" asks what to change
      s.stage = 'collecting'
      s.pending = null
      s.awaiting_change = !changedNow
      confirmedByUser = confirmedByUser && !changedNow
    } else if (s.awaiting_change && (changedNow || intake.slots.length > 0)) {
      s.awaiting_change = false
    }
    await maybeDispatch(e, 'intake')
  }

  // safe_to_talk = no (spoken, typed or a chip) -> text only for the rest of the session
  if (s.silent && !wasSilent) {
    pushUi(e, { type: 'silent_mode', on: true })
    lead = join(lead, SAY.silent)
  }

  // facts -> report_attributes (live "New info" after dispatch)
  await flushAnswers(e)
  if (e.dispatchedNow) {
    const cards = (e.ui.find((u) => u.type === 'action_cards') as Extract<ToolUi, { type: 'action_cards' }> | undefined)?.cards ?? []
    lead = join(lead, SAY.understood, actionsSay(cards, { critical: true }))
  }

  // ---- 5. intents that leave the report flow
  if ((s.intent === 'sos' || s.category === 'sos') && !s.sos_session_id && !(o.clientResults ?? []).some((r) => r.name === 'trigger_sos')) {
    const callId = `sos_${crypto.randomUUID().slice(0, 8)}`
    s.sos_call_id = callId
    clientActions.push({ type: 'trigger_sos', call_id: callId, silent: s.silent, reason: (s.summary_en ?? text ?? 'Hamdard SOS').slice(0, 200) })
    pushUi(e, { type: 'emergency_calls', numbers: ['police', 'rescue'] })
    s.stage = 'dispatched'
    return { reply: join(lead, SAY.sos), quickReplies: [], clientActions }
  }
  if (s.intent === 'status' && !o.followup) {
    const id = s.report_id ?? await latestReportId(e.userId)
    if (id) {
      const v = await reportStatusView(id, e.userId).catch(() => null)
      background(escalateOverdue().then(() => undefined))
      if (v) {
        pushUi(e, { type: 'action_cards', report_id: v.report_id, cluster_id: v.cluster_id, cards: v.actions })
        s.intent = s.category ? 'report' : null
        return { reply: { ur: v.last_update_ur, en: v.last_update_en, roman: v.last_update_en }, quickReplies: [], clientActions }
      }
    }
  }
  if (!s.category && text && intake && (intake.intent === 'smalltalk' || intake.intent === 'unclear' || !intake.intent)) {
    const free = intake.ai.ok ? await converse(e, text) : null
    s.pending = CATEGORY_PENDING
    return { reply: join(lead, free ?? ASK_CATEGORY), quickReplies: CATEGORY_CHIPS, clientActions }
  }

  // ---- 6. slot logic (code)
  // a spoken "haan" / "nahi" while the refinement card (critical, outside the confirm stage) is open
  if (text && s.location_card && s.pending !== CONFIRM_PENDING && s.stage !== 'confirming' && !intake?.slots.length) {
    const yn = parseYesNo(text)
    if (yn === 'yes') {
      const c = s.location_card
      s.location = { lat: c.lat, lng: c.lng, label: c.label, source: 'confirmed' }
      s.location_confirmed = true
      s.location_card = null
      if (s.report_id) await movePoint(s.report_id, { lat: c.lat, lng: c.lng, label: c.label, source: 'confirmed' })
      return { reply: join(lead, SAY.placeUpdated), quickReplies: [], clientActions }
    }
    if (yn === 'no') return { reply: join(lead, SAY.movePin), quickReplies: [], clientActions }
  }
  if (s.awaiting_change && !confirmedByUser) {
    return { reply: join(lead, SAY.change), quickReplies: [], clientActions }
  }
  const point = hasPoint(e)
  const step = nextStep(s, point)

  if (confirmedByUser && isCategory(s.category) && !o.followup && (!s.report_id || s.stage === 'confirming' || !isCritical(s))) {
    if (!point) {
      markAsked(s, 'location')
      return { reply: join(lead, ask(e, 'location')), quickReplies: [], clientActions }
    }
    const r = await submitReport(e, {})
    s.pending = null
    s.awaiting_change = false
    // the "haan" answered the summary and the card together: the place is confirmed, no card is waiting any more
    if (s.location_card) {
      s.location_confirmed = true
      s.location_card = null
    }
    if (!r.ok) {
      pushUi(e, { type: 'emergency_calls', numbers: ['rescue', 'police'] })
      return { reply: join(lead, SAY.reportFailed), quickReplies: [], clientActions }
    }
    void skipSummary
    pushUi(e, { type: 'attributes', report_id: r.reportId, attributes: await attributeViews(e) })
    return { reply: join(lead, r.pending ? SAY.submitting : join(SAY.submitted, actionsSay(r.cards, { critical: isCritical(s) }))), quickReplies: [], clientActions }
  }

  switch (step.kind) {
    case 'ask_category': {
      s.pending = CATEGORY_PENDING
      return { reply: join(lead, s.turns === 0 && !text ? SAY.greet : ASK_CATEGORY), quickReplies: CATEGORY_CHIPS, clientActions }
    }
    case 'ask': {
      markAsked(s, step.key)
      s.stage = s.report_id ? (s.dispatched ? 'dispatched' : 'submitted') : 'collecting'
      const critical = isCritical(s)
      // a short warm acknowledgement before the very first question of a calm (non-critical) report
      const warm = !lead && !critical && !o.followup && s.asked.length === 1 && text
        ? (s.category === 'food' ? SAY.thanksFood : SAY.thanksCalm) : null
      const intro = !lead && critical && !s.report_id && step.key === 'location' ? SAY.alerting : warm
      // critical with no point yet: nothing could be sent, so the call buttons stay in reach while we ask where
      if (critical && !s.report_id && step.key === 'location') pushUi(e, { type: 'emergency_calls', numbers: s.category === 'safety' ? ['police', 'rescue'] : ['rescue', 'police'] })
      return { reply: join(lead, intro, ask(e, step.key)), quickReplies: quickRepliesFor(step.key), clientActions }
    }
    case 'confirm': {
      if (o.followup) {
        s.stage = 'done'
        s.pending = null
        return { reply: join(lead, SAY.thanksInfo), quickReplies: [], clientActions }
      }
      // a card from the first confirm may still be open on the phone (e.g. "nahi, 100 log" was said instead of a tap):
      // keep it when the point did not change, so two cards never wait at once; only the summary is said again
      const prev = s.location_card
      const card = await locationCard(e, prev?.call_id ?? `loc_${crypto.randomUUID().slice(0, 8)}`)
      const samePoint = Boolean(prev && Math.abs(prev.lat - card.lat) < 1e-6 && Math.abs(prev.lng - card.lng) < 1e-6)
      const callId = prev && !samePoint ? `loc_${crypto.randomUUID().slice(0, 8)}` : card.call_id
      s.location_card = { call_id: callId, reason: card.reason, lat: card.lat, lng: card.lng, label: card.label }
      s.pending = CONFIRM_PENDING
      s.stage = 'confirming'
      s.confirm_count += 1
      if (!samePoint) clientActions.push({ type: 'confirm_location', call_id: callId, lat: card.lat, lng: card.lng, label: card.label, reason: card.reason, alt: card.alt })
      const place = spokenPlace(card.label)
      const d = describe(s, place)
      pushUi(e, { type: 'confirm_summary', category: (s.category ?? 'other') as PlaybookKey, summary_ur: d.ur, summary_en: d.en })
      const q = card.reason === 'no_location' ? join(SAY.pinPlease, SAY.confirmAgain)
        : card.reason === 'gps_conflict' ? join(SAY.conflict, confirmQuestion(s, place))
        : s.confirm_count > 1 ? join(confirmQuestion(s, place)) : confirmQuestion(s, place)
      trace({
        agent: 'intake', step: 'ask', conversation_id: e.conv.row.id, output_summary: `confirm once: ${d.en}`,
        reason: 'Non-critical: required details done (or 3 questions asked); one confirmation with the location card.',
      })
      return { reply: join(lead, q), quickReplies: CONFIRM_CHIPS, clientActions }
    }
    case 'module_submit': {
      const r = await submitModule(e, step.module)
      if (!r.ok) clientActions.push({ type: 'open', path: step.module === 'blood' ? '/qatra' : '/milgayi' })
      else clientActions.push({ type: 'open', path: step.module === 'blood' ? `/qatra/${String(r.output.request_id)}` : `/milgayi/${String(r.output.request_id)}` })
      return { reply: join(lead, r.say), quickReplies: [], clientActions }
    }
    case 'submit': {
      // critical without a report (e.g. the dispatch failed): submit now
      if (!s.report_id && isCategory(s.category) && point && !o.followup) {
        const r = await submitReport(e, {})
        if (r.ok) return { reply: join(lead, r.pending ? SAY.submitting : actionsSay(r.cards, { critical: true })), quickReplies: [], clientActions }
        pushUi(e, { type: 'emergency_calls', numbers: ['rescue', 'police'] })
        return { reply: join(lead, SAY.reportFailed), quickReplies: [], clientActions }
      }
      if (!s.report_id && !o.followup) {
        // no point at all (no GPS / demo pin, nothing findable said): never claim help was alerted. Ask for the pin on
        // the card (the card result dispatches at once) and keep the call buttons in reach.
        pushUi(e, { type: 'emergency_calls', numbers: s.category === 'safety' ? ['police', 'rescue'] : ['rescue', 'police'] })
        if (!s.location_card) {
          const callId = `loc_${crypto.randomUUID().slice(0, 8)}`
          const card = await locationCard(e, callId)
          s.location_card = { call_id: callId, reason: card.reason, lat: card.lat, lng: card.lng, label: card.label }
          clientActions.push({ type: 'confirm_location', call_id: callId, lat: card.lat, lng: card.lng, label: card.label, reason: card.reason, alt: card.alt })
        }
        return { reply: join(lead, SAY.needPlace, SAY.pinPlease), quickReplies: [], clientActions }
      }
      return { reply: join(lead, SAY.doneCritical), quickReplies: [], clientActions }
    }
    case 'done':
    default: {
      s.pending = null
      // a calm report that was routed (food to NGOs, a pothole) is "dispatched" too, but it never gets the emergency
      // wording ("Mehfooz rahein") or the call buttons (live QA 2026-12-04: photo-only food follow-up said both)
      const calmRouted = s.dispatched && !s.sos_session_id && (s.category === 'food' || !isCritical({ ...s, dispatched: false }))
      if (calmRouted) {
        s.stage = o.followup ? 'done' : 'dispatched'
        return { reply: join(lead, SAY.thanksInfo), quickReplies: [], clientActions }
      }
      if (s.dispatched || isCritical(s)) {
        s.stage = 'dispatched'
        // a spoken place moved the dispatched report to a best guess: the card refines it now (once)
        if (!o.followup && s.report_id && s.location?.source === 'geocoded' && !s.location_confirmed && !s.location_card) {
          const callId = `loc_${crypto.randomUUID().slice(0, 8)}`
          const card = await locationCard(e, callId)
          if (card.reason !== 'no_location') {
            s.location_card = { call_id: callId, reason: card.reason, lat: card.lat, lng: card.lng, label: card.label }
            clientActions.push({ type: 'confirm_location', call_id: callId, lat: card.lat, lng: card.lng, label: card.label, reason: card.reason, alt: card.alt })
            return { reply: join(lead ?? (o.quickReply || text ? SAY.thanksInfo : null), SAY.doneCritical, SAY.refinePlace), quickReplies: [], clientActions }
          }
        }
        if (!lead) {
          const cards = s.cluster_id ? (await reportStatusView(s.report_id ?? '', e.userId).catch(() => null))?.actions ?? [] : []
          if (cards.length) pushUi(e, { type: 'action_cards', report_id: s.report_id, cluster_id: s.cluster_id, cards })
          pushUi(e, { type: 'emergency_calls', numbers: s.category === 'safety' || s.category === 'sos' ? ['police', 'rescue'] : ['rescue', 'ambulance'] })
          return { reply: o.quickReply || text ? join(SAY.thanksInfo, SAY.doneCritical) : SAY.doneCritical, quickReplies: [], clientActions }
        }
        return { reply: lead, quickReplies: [], clientActions }
      }
      s.stage = s.report_id ? 'done' : s.stage
      return { reply: join(lead, SAY.thanksInfo), quickReplies: [], clientActions }
    }
  }
}

// ===================================================================================================== public handlers

async function respond(e: Engine, t: TurnResult, o: { voice: boolean; mode: 'turn' | 'text'; transcript?: string; noSpeech?: boolean; t0: number; userText: string }): Promise<HamdardTurnResponse> {
  const s = e.state
  const lang = replyLang(e, o.voice)
  const text = pick(t.reply, lang)
  let audio: string | undefined
  if (o.mode === 'turn' && !s.silent && text) audio = await ttsUrlSafe(lang === 'en' ? t.reply.en : t.reply.ur, lang === 'en' ? 'en' : 'ur')
  const res: HamdardTurnResponse = {
    conversation_id: e.conv.row.id,
    ...(o.transcript !== undefined ? { transcript: o.transcript } : {}),
    ...(o.noSpeech ? { no_speech: true } : {}),
    reply: { text, lang, text_ur: t.reply.ur, text_en: t.reply.en },
    ...(audio ? { reply_audio_url: audio } : {}),
    quick_replies: t.quickReplies,
    intent: s.intent ?? (s.category ? 'report' : 'unclear'),
    category: s.category,
    questions_asked: Math.min(3, s.asked.length),
    missing_slots: missingSpecs(e),
    draft_attributes: await attributeViews(e),
    stage: s.stage,
    ui: e.ui,
    client_actions: t.clientActions,
    report_id: s.report_id,
    cluster_id: s.cluster_id,
    silent: s.silent,
  }
  s.turns += 1
  const patch: Record<string, unknown> = { mode: o.mode }
  if (s.report_id && (s.stage === 'submitted' || s.stage === 'dispatched' || s.stage === 'done')) patch.status = 'submitted'
  await saveState(e.conv, s, patch)
  const turns: ConversationTurn[] = []
  if (o.userText) turns.push(turn('user', o.userText, { lang: s.language }))
  if (text) turns.push(turn('hamdard', text, { lang }))
  background(appendTurns(e.conv.row.id, turns))
  trace({
    agent: 'orchestrator', step: 'turn', conversation_id: e.conv.row.id, report_id: s.report_id, cluster_id: s.cluster_id,
    input_summary: o.userText.slice(0, 200) || (o.noSpeech ? '(no speech)' : '(no words)'),
    output_summary: `${s.stage}${s.pending ? ` · asked ${s.pending}` : ''}: ${pick(t.reply, 'en').slice(0, 200)}`,
    reason: `category ${s.category ?? '-'}, ${s.asked.length}/3 questions${s.dispatched ? ', dispatched' : ''}`,
    latency_ms: Date.now() - o.t0,
  })
  return res
}

/** hamdard {action:'turn'} (turn + text modes). */
export async function handleTurn(userId: string, req: HamdardTurnRequest): Promise<HamdardTurnResponse> {
  const t0 = Date.now()
  const uiLanguage: Lang = req.ui_language === 'en' ? 'en' : 'ur'
  const mode: 'turn' | 'text' = req.mode === 'text' ? 'text' : 'turn'
  const ctx = cleanContext(req.context, uiLanguage)
  const audioPath = ownAudioPath(req.audio_path, userId)
  const hint = isPlaybookKey(req.category_hint) ? req.category_hint : null
  const conv = await ensureConversation({ id: req.conversation_id, userId, mode, uiLanguage, context: ctx, categoryHint: hint })
  if (conv.row.mode === 'realtime' && mode !== 'text') {
    trace({ agent: 'orchestrator', step: 'mode_fallback', conversation_id: conv.row.id, output_summary: `realtime -> ${mode}`, reason: 'client switched mode (weak network or Realtime error)' })
  }
  const profile = await profileFor(userId)
  const e = engineFor({ userId, conv, ctx, profile, channel: mode === 'text' ? 'hamdard_text' : 'hamdard_turn' })
  e.state.mode = mode
  e.state.ui_language = uiLanguage
  if (hint && !e.state.category && !e.state.report_id) {
    e.state.category = hint
    e.state.category_source = 'tile'
  }

  // tile hint + voice: dispatch-first before transcription finishes (critical tiles only)
  if (audioPath && hint) await maybeDispatch(e, 'tile hint')

  let text = typeof req.text === 'string' ? req.text.replace(/\s+/g, ' ').trim().slice(0, 1500) : ''
  let transcript: string | undefined
  let noSpeech = false
  const voice = mode === 'turn' && Boolean(audioPath)
  if (audioPath) {
    try {
      const r = await transcribeTurn(audioPath, uiLanguage, conv.row.id)
      const check = detectNoSpeech(r.text, { minWords: 1 })
      transcript = r.text
      if (check.no_speech) noSpeech = true
      else text = [text, r.text].filter(Boolean).join(' ')
    } catch (err) {
      if (isQuotaError(err) && !e.state.report_id) throw err
      console.warn('[hamdard] transcription failed', errMsg(err))
      noSpeech = true
    }
  }
  const qr = req.quick_reply && typeof req.quick_reply.key === 'string' && typeof req.quick_reply.value === 'string'
    ? { key: req.quick_reply.key.slice(0, 40), value: req.quick_reply.value.slice(0, 120) } : null

  if (noSpeech && !text && !qr && !(req.client_tool_results ?? []).length) {
    const pend = e.state.pending && !e.state.pending.startsWith('__') ? e.state.pending : null
    return await respond(e, { reply: SAY.noSpeech, quickReplies: pend ? quickRepliesFor(pend) : e.state.category ? [] : CATEGORY_CHIPS, clientActions: [] }, { voice, mode, transcript: transcript ?? '', noSpeech: true, t0, userText: '' })
  }
  const t = await runEngineTurn(e, { followup: false, text, voice, quickReply: qr, clientResults: req.client_tool_results ?? [] })
  const userText = text || (qr ? qr.value : '')
  return await respond(e, t, { voice, mode, transcript, t0, userText })
}

/** hamdard {action:'followup'}: ask the missing slots of a report made without Hamdard (<= 3, no confirmation). */
export async function handleFollowup(userId: string, req: HamdardFollowupRequest): Promise<HamdardTurnResponse> {
  const t0 = Date.now()
  if (typeof req.report_id !== 'string' || !UUID_RE.test(req.report_id)) throw new HttpError(400, 'report_id must be a uuid', 'bad_request')
  const uiLanguage: Lang = req.ui_language === 'en' ? 'en' : 'ur'
  const ctx = cleanContext(req.context, uiLanguage)
  const admin = adminClient()
  const { data: rep, error } = await admin.from('reports')
    .select('id, reporter_id, cluster_id, category, urgency, transcript, summary_en, summary_ur, location, location_source, address_text, dispatched_first_at')
    .eq('id', req.report_id).maybeSingle()
  if (error) throw new Error(`report lookup failed: ${error.message}`)
  if (!rep) throw new HttpError(404, 'Report not found', 'not_found')
  const r = rep as {
    id: string; reporter_id: string; cluster_id: string | null; category: string; urgency: string; transcript: string | null
    summary_en: string | null; summary_ur: string | null; location: unknown; location_source: string | null; address_text: string | null; dispatched_first_at: string | null
  }
  if (r.reporter_id !== userId) throw new HttpError(403, 'Not your report', 'forbidden')
  const audioPath = ownAudioPath(req.audio_path, userId)
  const mode: 'turn' | 'text' = audioPath ? 'turn' : 'text'
  const conv = await ensureConversation({ id: req.conversation_id ?? null, userId, mode, uiLanguage, context: ctx, reportId: r.id })
  const profile = await profileFor(userId)
  const e = engineFor({ userId, conv, ctx, profile, channel: mode === 'text' ? 'hamdard_text' : 'hamdard_turn' })
  const s = e.state
  if (conv.created || !s.category) {
    // seed the state from the report so only truly missing slots are asked
    s.report_id = r.id
    s.cluster_id = r.cluster_id
    s.category = isPlaybookKey(r.category) ? r.category : 'other'
    s.category_source = 'report'
    s.urgency = (['low', 'medium', 'high', 'critical'] as const).find((u) => u === r.urgency) ?? null
    s.first_text = (r.transcript || r.summary_en || r.summary_ur || '').slice(0, 500) || 'report'
    s.summary_en = r.summary_en
    s.summary_ur = r.summary_ur
    const p = parsePoint(r.location)
    if (p) s.location = { lat: p.lat, lng: p.lng, label: r.address_text, source: (LOCATION_SOURCES.includes(r.location_source as LocationSource) ? r.location_source : 'gps') as LocationSource }
    for (const a of await currentAttributes(r.id)) {
      s.slots[a.key] = { key: a.key, value: a.value, value_ur: a.value_ur, value_num: a.value_num, unit: a.unit, source: a.source, confidence: a.confidence }
      s.written[a.key] = a.value
    }
    let dispatched = Boolean(r.dispatched_first_at)
    if (!dispatched && r.cluster_id) {
      const { count } = await admin.from('assignments').select('id', { count: 'exact', head: true }).eq('cluster_id', r.cluster_id)
      dispatched = (count ?? 0) > 0
    }
    s.dispatched = dispatched
    s.stage = dispatched ? 'dispatched' : 'submitted'
    if (conv.created) background(Promise.resolve(admin.from('conversations').update({ report_id: r.id }).eq('id', conv.row.id)))
  }
  let text = typeof req.text === 'string' ? req.text.replace(/\s+/g, ' ').trim().slice(0, 1500) : ''
  let transcript: string | undefined
  let noSpeech = false
  if (audioPath) {
    try {
      const tr = await transcribeTurn(audioPath, uiLanguage, conv.row.id)
      transcript = tr.text
      if (detectNoSpeech(tr.text, { minWords: 1 }).no_speech) noSpeech = true
      else text = [text, tr.text].filter(Boolean).join(' ')
    } catch (err) {
      console.warn('[hamdard] followup transcription failed', errMsg(err))
      noSpeech = true
    }
  }
  const qr = req.quick_reply && typeof req.quick_reply.key === 'string' && typeof req.quick_reply.value === 'string'
    ? { key: req.quick_reply.key.slice(0, 40), value: req.quick_reply.value.slice(0, 120) } : null
  if (noSpeech && !text && !qr) {
    const pend = s.pending && !s.pending.startsWith('__') ? s.pending : null
    return await respond(e, { reply: SAY.noSpeech, quickReplies: pend ? quickRepliesFor(pend) : [], clientActions: [] }, { voice: mode === 'turn', mode, transcript: transcript ?? '', noSpeech: true, t0, userText: '' })
  }
  const t = await runEngineTurn(e, { followup: true, text, voice: mode === 'turn', quickReply: qr, clientResults: [] })
  return await respond(e, t, { voice: mode === 'turn', mode, transcript, t0, userText: text || (qr ? qr.value : '') })
}

/**
 * hamdard {action:'append'}: store Realtime transcript turns. Safety net (code, no AI): while the conversation has no
 * report, each new user turn runs keywords + dispatch rules and dispatches a critical report itself when the context has
 * a point — a critical report never waits for the Realtime model to choose a tool.
 */
export async function handleAppend(userId: string, req: HamdardAppendRequest): Promise<{ ok: true; appended: number; dispatched: boolean; report_id: string | null }> {
  const conv = await loadConversation(req.conversation_id, userId)
  const turns = Array.isArray(req.turns) ? req.turns : []
  const appended = await appendTurns(conv.row.id, turns)
  const s0 = conv.state
  const userTexts = turns.filter((t) => t && t.role === 'user' && typeof t.text === 'string' && t.text.trim()).map((t) => t.text.trim())
  if (s0.report_id || !userTexts.length) return { ok: true, appended, dispatched: false, report_id: s0.report_id }
  const profile = await profileFor(userId)
  const e = engineFor({ userId, conv, ctx: s0.context, profile, channel: 'hamdard_realtime' })
  const s = e.state
  for (const text of userTexts) {
    const rules = ruleIntake(text, s, e.nowMs, true)
    if (!s.category && rules.category && rules.category !== 'blood' && rules.category !== 'medicine') {
      s.category = rules.category
      s.category_source = 'text'
      s.intent = 'report'
    }
    if (!s.first_text && s.category) s.first_text = text.slice(0, 500)
    applySlots(e, rules.slots, 'voice')
    if (rules.urgency) s.urgency = s.urgency ?? rules.urgency
  }
  const dispatched = await maybeDispatch(e, 'realtime safety net')
  if (dispatched) {
    trace({
      agent: 'system', step: 'keyword_fallback', conversation_id: conv.row.id, report_id: s.report_id, cluster_id: s.cluster_id, status: 'fallback',
      input_summary: userTexts.join(' / ').slice(0, 300), output_summary: `dispatched ${s.category} from the live transcript`,
      reason: 'Safety net: keywords + dispatch rules on the Realtime transcript, before the model called a tool.',
    })
  }
  if (JSON.stringify(s) !== JSON.stringify(s0)) await saveState(conv, s)
  return { ok: true, appended, dispatched, report_id: s.report_id }
}

/** hamdard {action:'end'}. */
export async function handleEnd(userId: string, req: HamdardEndRequest): Promise<{ ok: true }> {
  const conv = await loadConversation(req.conversation_id, userId)
  const reason = req.reason
  const patch: Record<string, unknown> = {}
  if (reason === 'fallback') {
    patch.mode = 'turn'
    trace({ agent: 'orchestrator', step: 'mode_fallback', conversation_id: conv.row.id, output_summary: 'realtime -> turn', reason: 'Realtime failed or the network is weak; the same conversation continues turn by turn.' })
  } else {
    patch.status = reason === 'submitted' || conv.state.report_id ? 'submitted' : 'ended'
    patch.ended_at = new Date().toISOString()
  }
  const { error } = await adminClient().from('conversations').update(patch).eq('id', conv.row.id)
  if (error) console.warn('[hamdard] end update failed', error.message)
  return { ok: true }
}

/** hamdard {action:'status'}: ReportStatusView for the reporter; also runs the escalation tick. */
export async function handleStatus(userId: string, reportId: string): Promise<ReportStatusView> {
  if (typeof reportId !== 'string' || !UUID_RE.test(reportId)) throw new HttpError(400, 'report_id must be a uuid', 'bad_request')
  background(escalateOverdue().then(() => undefined))
  return await reportStatusView(reportId, userId)
}

