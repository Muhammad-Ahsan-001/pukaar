// POST /sos — Pukaar SOS suite (docs/CONTRACT-PUKAAR.md §4.1, §4.3, §8.5; owner W7). Request/response = src/lib/sos.ts.
// Actions (all idempotent):
//   start           create the session (Guardian Listening = trigger 'guardian', status 'monitoring')
//   panic           start + police routing in ONE call, no AI (hold / shake / triple-tap / Hamdard / shortcut) + tracking link
//   chunk           a ~10 s audio clip (already past the phone's local voice-activity gate): transcribe -> keyword pass ->
//                   AI threat check; a 'high' threat on a session that has not alerted sets pending_alert_at = now + 10 s
//                   (the 10 s silent cancel window). Never alerts police directly.
//   alert           client deadline reached (or "Send alert now"): escalate; uses the pending Guardian reason if any
//   cancel_pending  the user cancelled inside the 10 s window
//   location        live trail point (sos_sessions.last_location + sos_locations)
//   end             'safe' | 'cancelled'
//   evidence        signed audio URLs for the assigned police / command / admin
//   track_link      tokenised public tracking link (/track/<token>)
//   safe_to_talk    "Kya aap mehfooz tareeqay se baat kar sakte hain?" answer after dispatch: 'no' turns the session
//                   silent; once alerted, the answer is written as a live report attribute (dashboards flash "New
//                   info") and, for 'no', the assigned police are told not to call the phone
//   tick            promote every overdue pending Guardian alert (no session id)
// Any overdue pending alert is also promoted on the session's next chunk / location / alert call.
// Escalation creates a PRIVATE safety cluster + report (never on the public map), routes to police only (police.ts) with
// the judge-session demo broadcast, and logs an in-app 'sos_logged' row for the user (no push: SOS is silent).
// AI failures never reach the client: transcription failure = no speech; threat AI failure = keyword result.
import { transcribe } from '../_shared/ai.ts'
import { isQuotaError } from '../_shared/aiCore.ts'
import { DEMO_BROADCAST, GEO_BIAS } from '../_shared/config.ts'
import { isValidLatLng, parsePoint, pointWkt } from '../_shared/geocode.ts'
import { background, HttpError, json, readJson, serve } from '../_shared/http.ts'
import { notifyUsers } from '../_shared/notify.ts'
import { adminClient, requireUser, type SupabaseClient } from '../_shared/supabase.ts'
import {
  devanagariToUrdu,
  isThreatLevel,
  keywordReason,
  keywordThreat,
  maxThreat,
  threatCheck,
  type ThreatLevel,
  type ThreatResult,
} from '../_shared/threat.ts'
import { trace } from '../_shared/trace.ts'
import type { RoutedOrg } from '../_shared/types.ts'
import { kmText, routedFor, routePolice } from './police.ts'
import { ensureToken, recordPoint } from './track.ts'

// ---------------------------------------------------------------- types (mirror src/lib/sos.ts)

type SosTrigger = 'button' | 'hold' | 'volume' | 'shake' | 'shortcut' | 'triple_tap' | 'guardian' | 'hamdard'
type SosStatus = 'monitoring' | 'alerted' | 'safe' | 'cancelled' | 'resolved'
type LocationMode = 'islamabad' | 'my_location'

interface SosPendingAlert { alert_at: string; reason_en: string; reason_ur: string }

interface SosResponse {
  session_id: string
  status: SosStatus
  threat_level: ThreatLevel
  alerted: boolean
  silent?: boolean
  routed?: { org_name: string; org_type: string; distance_m: number }[]
  transcript?: string
  no_speech?: boolean
  reason_en?: string
  reason_ur?: string
  evidence?: { seq: number; url: string; transcript: string | null; threat_level: ThreatLevel; created_at: string }[]
  pending_alert?: SosPendingAlert | null
  track_url?: string | null
  token?: string
  expires_at?: string
  /** chunk: speech-to-text failed (AI down / out of credits): Guardian cannot hear words right now */
  ai_unavailable?: boolean
  ai_quota?: boolean
}

interface SessionRow {
  id: string
  user_id: string
  trigger: string
  status: SosStatus
  started_at: string | null
  ended_at: string | null
  alerted_at: string | null
  last_location: unknown
  last_location_at: string | null
  last_accuracy_m: number | null
  threat_level: string | null
  threat_reason: string | null
  transcript: string | null
  cluster_id: string | null
  // W7 columns (absent before the 20261204001700 migration)
  silent?: boolean | null
  disguise?: boolean | null
  pending_alert_at?: string | null
  pending_reason?: string | null
  pending_reason_ur?: string | null
  location_mode?: string | null
}

interface ChunkRow {
  seq: number
  audio_path: string
  transcript: string | null
  threat_level: string | null
  created_at: string
}

type Point = { lat: number; lng: number; accuracy_m?: number }

const LEGACY_COLS = 'id, user_id, trigger, status, started_at, ended_at, alerted_at, last_location, last_location_at, last_accuracy_m, ' +
  'threat_level, threat_reason, transcript, cluster_id'
const W7_COLS = 'silent, disguise, pending_alert_at, pending_reason, pending_reason_ur, location_mode'
const W7_KEYS = ['silent', 'disguise', 'pending_alert_at', 'pending_reason', 'pending_reason_ur', 'location_mode']
/** set once a select proves the W7 migration is not applied yet: the function keeps working with the old columns */
let legacySchema = false
const sessionCols = () => (legacySchema ? LEGACY_COLS : `${LEGACY_COLS}, ${W7_COLS}`)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TRIGGERS: SosTrigger[] = ['button', 'hold', 'volume', 'shake', 'shortcut', 'triple_tap', 'guardian', 'hamdard']
const LEGACY_TRIGGERS: SosTrigger[] = ['button', 'volume', 'shake', 'shortcut']
const ACTIVE: SosStatus[] = ['monitoring', 'alerted']
const MAX_AUDIO_BYTES = 10 * 1024 * 1024
const WINDOW_CHUNKS = 3
const MAX_TRANSCRIPT_CHARS = 20000
const EVIDENCE_TTL_S = 3600
/** Guardian: the silent cancel window between a 'high' threat and the automatic SOS */
const PENDING_S = 10
const STT_TIMEOUT_MS = 15000
const TICK_LIMIT = 10

const TRIGGER_LABEL: Record<SosTrigger, { en: string; ur: string }> = {
  button: { en: 'SOS button', ur: 'ایس او ایس بٹن' },
  hold: { en: 'SOS button (held 2 s)', ur: 'ایس او ایس بٹن (2 سیکنڈ دبایا)' },
  volume: { en: 'Volume buttons', ur: 'والیوم بٹن' },
  shake: { en: 'Phone shake', ur: 'فون ہلانا' },
  shortcut: { en: 'App shortcut', ur: 'ایپ شارٹ کٹ' },
  triple_tap: { en: 'Hidden triple-tap (disguise screen)', ur: 'خفیہ تین ٹیپ (چھپی اسکرین)' },
  guardian: { en: 'Guardian Listening', ur: 'گارڈین لسننگ' },
  hamdard: { en: 'Hamdard (voice assistant)', ur: 'ہمدرد (آواز معاون)' },
}

// ---------------------------------------------------------------- small helpers

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function asTrigger(v: unknown): SosTrigger {
  return TRIGGERS.includes(v as SosTrigger) ? (v as SosTrigger) : 'button'
}

/** The DB value: before the W7 migration only the four legacy triggers pass the check constraint. */
function dbTrigger(t: SosTrigger): SosTrigger {
  if (!legacySchema || LEGACY_TRIGGERS.includes(t)) return t
  return 'button'
}

function asMode(v: unknown): LocationMode | null {
  return v === 'islamabad' || v === 'my_location' ? v : null
}

function asLevel(v: unknown): ThreatLevel {
  return isThreatLevel(v) ? v : 'none'
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function text(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function readPoint(b: Record<string, unknown>): Point | null {
  const lat = num(b.lat)
  const lng = num(b.lng)
  if (lat === undefined || lng === undefined || !isValidLatLng(lat, lng)) return null
  const acc = num(b.accuracy_m)
  return { lat, lng, accuracy_m: acc !== undefined && acc >= 0 ? Math.round(acc) : undefined }
}

function safeAudioPath(p: string): boolean {
  return p.length <= 400 && !p.startsWith('/') && !p.includes('..') && !p.includes('\\') && !/[\0\r\n]/.test(p)
}

function audioMime(path: string, blobType: string): string {
  if (blobType && /^(audio|video)\//.test(blobType)) return blobType.split(';')[0]
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    webm: 'audio/webm', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', mp4: 'audio/mp4',
    mp3: 'audio/mpeg', mpeg: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', flac: 'audio/flac', '3gp': 'audio/3gpp',
  }
  return map[ext] ?? 'audio/webm'
}

function isMissingColumn(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST204' || e.code === '42703' || /column .* does not exist|could not find the .* column/i.test(e.message ?? '')))
}

/** Drop W7-only keys while the W7 migration is not applied. */
function strip<T extends Record<string, unknown>>(patch: T): T {
  if (!legacySchema) return patch
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) if (!W7_KEYS.includes(k)) out[k] = v
  return out as T
}

/** Known STT hallucinations on silence / noise. */
const HALLUCINATION = [
  /thanks?\s*(you)?\s*for\s*watching/i,
  /\bsubscribe\b/i,
  /^\s*(?:شکریہ|thank\s*you|thanks)[.!۔\s]*$/i,
  /^\s*[[(]?\s*(?:music|موسیقی|silence|noise|inaudible|blank_audio|no speech)\s*[\])]?[.\s]*$/i,
  /^[\s♪♫.…,!?۔]*$/,
]

/** True when a chunk transcript has no usable speech (screaming markers / distress keywords always count). */
function isNoSpeech(t0: string): boolean {
  const t = (t0 ?? '').trim()
  if (!t) return true
  if (keywordThreat(t).level === 'high') return false
  if (HALLUCINATION.some((re) => re.test(t))) return true
  const words = t.replace(/[[(][^\])]*[\])]/g, ' ').split(/\s+/).filter((w) => /\p{L}/u.test(w))
  return words.length === 0
}

function toResponseRouted(r: RoutedOrg[]): NonNullable<SosResponse['routed']> {
  return r.map((o) => ({ org_name: o.org_name, org_type: o.org_type, distance_m: o.distance_m }))
}

function capTail(s: string, max: number): string {
  return s.length <= max ? s : s.slice(s.length - max)
}

function log(o: Record<string, unknown>): void {
  console.log(JSON.stringify({ fn: 'sos', ...o }))
}

// ---------------------------------------------------------------- session access

async function loadSession(admin: SupabaseClient, id: string): Promise<SessionRow | null> {
  let { data, error } = await admin.from('sos_sessions').select(sessionCols()).eq('id', id).maybeSingle()
  if (error && !legacySchema && isMissingColumn(error)) {
    console.warn('[sos] W7 columns missing (migration 20261204001700 not applied) — legacy mode')
    legacySchema = true
    ;({ data, error } = await admin.from('sos_sessions').select(sessionCols()).eq('id', id).maybeSingle())
  }
  if (error) throw new Error(`sos session lookup failed: ${error.message}`)
  return (data as unknown as SessionRow) ?? null
}

interface SessionExtras { silent?: boolean; disguise?: boolean; location_mode?: LocationMode | null }

/** Insert (idempotent on id) and return the caller's session; later calls may switch silent / disguise on. */
async function ensureSession(
  admin: SupabaseClient,
  userId: string,
  id: string,
  trigger: SosTrigger,
  p: Point | null,
  extras: SessionExtras = {},
): Promise<{ session: SessionRow; created: boolean }> {
  const existing = await loadSession(admin, id)
  if (existing) {
    if (existing.user_id !== userId) throw new HttpError(403, 'This SOS session belongs to someone else', 'forbidden')
    const patch: Record<string, unknown> = {}
    if (extras.silent && !existing.silent) patch.silent = true
    if (extras.disguise && !existing.disguise) patch.disguise = true
    if (extras.location_mode && !existing.location_mode) patch.location_mode = extras.location_mode
    const clean = strip(patch)
    if (Object.keys(clean).length) {
      const { error } = await admin.from('sos_sessions').update({ ...clean, updated_at: new Date().toISOString() }).eq('id', id)
      if (error) console.warn('[sos] session flags update failed', error.message)
      else {
        Object.assign(existing, clean)
        // turned silent after police were alerted: tell them not to call the phone
        if (clean.silent && existing.cluster_id) background(recordSafeToTalk(admin, existing, 'no'))
      }
    }
    return { session: existing, created: false }
  }
  const now = new Date().toISOString()
  const { data, error } = await admin.from('sos_sessions').insert(strip({
    id,
    user_id: userId,
    trigger: dbTrigger(trigger),
    status: 'monitoring',
    started_at: now,
    threat_level: 'none',
    silent: Boolean(extras.silent),
    disguise: Boolean(extras.disguise),
    location_mode: extras.location_mode ?? null,
    ...(p ? { last_location: pointWkt(p.lat, p.lng), last_location_at: now, last_accuracy_m: p.accuracy_m ?? null } : {}),
  })).select(sessionCols()).single()
  if (error) {
    if (error.code === '23505') {
      const again = await loadSession(admin, id)
      if (again && again.user_id === userId) return { session: again, created: false }
      throw new HttpError(403, 'This SOS session belongs to someone else', 'forbidden')
    }
    throw new Error(`sos session insert failed: ${error.message}`)
  }
  const s = data as unknown as SessionRow
  if (p) background(recordPoint(admin, id, p))
  return { session: s, created: true }
}

function pendingOf(s: SessionRow): SosPendingAlert | null {
  if (!s.pending_alert_at || s.alerted_at || !ACTIVE.includes(s.status)) return null
  return {
    alert_at: s.pending_alert_at,
    reason_en: s.pending_reason || 'A threat was heard nearby.',
    reason_ur: s.pending_reason_ur || 'آس پاس خطرہ سنائی دیا۔',
  }
}

function baseResponse(s: SessionRow, extra: Partial<SosResponse> = {}): SosResponse {
  return {
    session_id: s.id,
    status: s.status,
    threat_level: asLevel(s.threat_level),
    alerted: Boolean(s.alerted_at) || s.status === 'alerted',
    silent: Boolean(s.silent),
    pending_alert: pendingOf(s),
    ...extra,
  }
}

/** Latest point on the session + one trail row; once alerted, the private pin moves too (police map follows). */
async function updateLocation(admin: SupabaseClient, s: SessionRow, p: Point): Promise<void> {
  const now = new Date().toISOString()
  const wkt = pointWkt(p.lat, p.lng)
  const jobs: PromiseLike<{ error: { message: string } | null }>[] = [
    admin.from('sos_sessions')
      .update({ last_location: wkt, last_location_at: now, last_accuracy_m: p.accuracy_m ?? null, updated_at: now })
      .eq('id', s.id),
  ]
  if (s.cluster_id) {
    jobs.push(admin.from('clusters').update({ centroid: wkt, updated_at: now }).eq('id', s.cluster_id).eq('is_private', true))
    jobs.push(admin.from('reports').update({ location: wkt, updated_at: now }).eq('cluster_id', s.cluster_id).eq('is_private', true))
  }
  const [res] = await Promise.all([Promise.all(jobs), recordPoint(admin, s.id, p)])
  for (const r of res) if (r.error) console.warn('[sos] location update failed', r.error.message)
  s.last_location = wkt
  s.last_location_at = now
  s.last_accuracy_m = p.accuracy_m ?? null
}

/** Owners of every organisation assigned to the SOS cluster (the police teams to update). */
async function assignedOwners(admin: SupabaseClient, clusterId: string): Promise<string[]> {
  const { data: asg } = await admin.from('assignments').select('id, org_id, organizations(owner_id)').eq('cluster_id', clusterId)
  return ((asg ?? []) as unknown as { organizations: { owner_id: string } | { owner_id: string }[] | null }[])
    .flatMap((a) => Array.isArray(a.organizations) ? a.organizations : a.organizations ? [a.organizations] : [])
    .map((o) => o.owner_id)
    .filter(Boolean)
}

/**
 * "Can you talk safely?" answered after dispatch: a live report attribute on the private SOS report (dashboards flash
 * it as new info) and, for 'no', a "do NOT call this phone" fact + an update to the assigned police. Never throws.
 */
async function recordSafeToTalk(admin: SupabaseClient, s: SessionRow, answer: 'yes' | 'no'): Promise<void> {
  try {
    const cid = s.cluster_id
    if (!cid) return
    const no = answer === 'no'
    const { data: rep } = await admin.from('reports').select('id')
      .eq('reporter_id', s.user_id).eq('client_id', `sos:${s.id}`).maybeSingle()
    let reportId = (rep as { id?: string } | null)?.id ?? null
    if (!reportId) {
      const { data: c } = await admin.from('clusters').select('primary_report_id').eq('id', cid).maybeSingle()
      reportId = (c as { primary_report_id?: string | null } | null)?.primary_report_id ?? null
    }
    const facts = [{
      key: 'safe_to_talk', label_en: 'Safe to talk', label_ur: 'بات کرنا محفوظ',
      value: no ? 'no' : 'yes', value_ur: no ? 'نہیں' : 'ہاں', icon: 'shield-alert', severity: no ? 'danger' : 'info',
    }]
    if (no) {
      facts.push({
        key: 'silent_sos', label_en: 'Silent SOS', label_ur: 'خاموش ایس او ایس',
        value: 'Do NOT call or ring this phone', value_ur: 'اس فون پر کال نہ کریں', icon: 'phone-off', severity: 'danger',
      })
    }
    let written = false
    if (reportId) {
      const { error } = await admin.from('report_attributes').insert(facts.map((f) => ({
        ...f, report_id: reportId, cluster_id: cid, source: 'agent_question', confidence: 1, is_new_info: true, created_by: s.user_id,
      })))
      if (error) console.warn('[sos] safe_to_talk attribute insert failed (legacy JSON used)', error.message)
      else written = true
    }
    if (!written) {
      // before the Pukaar foundation migration: merge into the legacy JSON maps directly
      const { data: c } = await admin.from('clusters').select('attributes').eq('id', cid).maybeSingle()
      const attrs: Record<string, unknown> = { ...((c as { attributes?: Record<string, unknown> } | null)?.attributes) }
      for (const f of facts) {
        attrs[f.key] = attr(f.key, f.label_en, f.label_ur, f.value, f.value_ur, f.icon, f.severity as 'info' | 'danger', 'user')
      }
      const now = new Date().toISOString()
      const res = await Promise.all([
        admin.from('clusters').update({ attributes: attrs, updated_at: now }).eq('id', cid).eq('is_private', true),
        reportId ? admin.from('reports').update({ attributes: attrs, updated_at: now }).eq('id', reportId) : Promise.resolve({ error: null }),
      ])
      for (const r of res) if (r.error) console.warn('[sos] safe_to_talk legacy attributes failed', r.error.message)
    }
    trace({
      agent: 'dispatch', step: 'safe_to_talk', sos_session_id: s.id, cluster_id: cid, report_id: reportId, public: true,
      output_summary: no ? 'the person cannot talk safely: silent SOS, police told not to call' : 'the person can talk safely',
      reason: 'Asked after dispatch ("Kya aap mehfooz tareeqay se baat kar sakte hain?"); the answer never delays the SOS.',
    })
    if (no) {
      const owners = await assignedOwners(admin, cid)
      if (owners.length) {
        await notifyUsers(owners, 'new_info', {
          title_en: 'SOS update: do NOT call the phone',
          title_ur: 'ایس او ایس اپ ڈیٹ: فون پر کال نہ کریں',
          body_en: 'The person cannot talk safely. Silent SOS: do not call or ring their phone. Follow the live location.',
          body_ur: 'صارف محفوظ طریقے سے بات نہیں کر سکتا۔ خاموش ایس او ایس: فون پر کال نہ کریں۔ براہ راست مقام دیکھیں۔',
        }, {
          cluster_id: cid,
          report_id: reportId,
          url: '/dashboard',
          data: { path: '/dashboard', sos_session_id: s.id, sos_event: 'cannot_talk', silent_sos: '1' },
        })
      }
    }
  } catch (e) {
    console.warn('[sos] recordSafeToTalk failed', errMsg(e))
  }
}

/** Judge session (§8.3): DEMO_BROADCAST on and (reporter is a demo account or the request carries a location mode). */
async function isJudgeSession(admin: SupabaseClient, userId: string, mode: string | null | undefined): Promise<boolean> {
  if (!DEMO_BROADCAST) return false
  if (mode) return true
  const { data } = await admin.from('profiles').select('is_demo').eq('id', userId).maybeSingle()
  return Boolean((data as { is_demo?: boolean } | null)?.is_demo)
}

// ---------------------------------------------------------------- escalation

interface EscalateInput {
  reason_en: string
  reason_ur: string
  phrases: string[]
  /** a person pressed / held / tapped / asked (no AI involved) */
  manual: boolean
  /** Guardian's automatic SOS after the 10 s window */
  auto?: boolean
  point: Point | null
  language?: string
  transcriptWindow?: string
  locationSource?: string | null
  /** only escalate while a pending Guardian alert still exists (lazy promotion must lose to a cancel) */
  requirePending?: boolean
}

function attr(
  key: string, label_en: string, label_ur: string, value_en: string, value_ur: string, icon: string,
  severity: 'info' | 'warn' | 'danger', source: 'user' | 'ai',
) {
  return { key, label_en, label_ur, value_en: value_en.slice(0, 120), value_ur: value_ur.slice(0, 120), icon, severity, source }
}

function quoteList(phrases: string[], max = 4): string {
  return phrases.slice(0, max).map((p) => `“${p}”`).join(', ')
}

function buildSummary(
  reason_en: string, reason_ur: string, phrases: string[], trig: { en: string; ur: string },
): { summary_en: string; summary_ur: string } {
  const quoted = quoteList(phrases, 3)
  return {
    summary_en: [reason_en.replace(/[.\s]+$/, '') + '.', quoted ? `Heard: ${quoted}.` : '', `Trigger: ${trig.en}.`]
      .filter(Boolean).join(' ').slice(0, 400),
    summary_ur: [reason_ur.replace(/[۔.\s]+$/, '') + '۔', quoted ? `سنا گیا: ${quoted}۔` : '', `ذریعہ: ${trig.ur}۔`]
      .filter(Boolean).join(' ').slice(0, 400),
  }
}

/** Manual triggers: a plain bilingual reason (no AI). Hamdard passes its own short reason. */
function manualReason(trigger: SosTrigger, reason: string): { en: string; ur: string } {
  if (trigger === 'hamdard') {
    return {
      en: `The user asked Hamdard for emergency help${reason ? `: ${reason}` : ''}.`.slice(0, 300),
      ur: `صارف نے ہمدرد سے ایمرجنسی مدد مانگی${reason ? `: ${reason}` : ''}۔`.slice(0, 300),
    }
  }
  const t = TRIGGER_LABEL[trigger]
  return { en: `The user sent an SOS (${t.en}).`, ur: `صارف نے ایس او ایس بھیجا (${t.ur})۔` }
}

/** Wait briefly for a concurrent escalation (that won the claim) to attach its cluster. */
async function waitForCluster(admin: SupabaseClient, id: string): Promise<SessionRow | null> {
  for (let i = 0; i < 8; i++) {
    const s = await loadSession(admin, id)
    if (!s || s.cluster_id || !s.alerted_at) return s
    await new Promise((r) => setTimeout(r, 500))
  }
  return await loadSession(admin, id)
}

/**
 * Escalate once: claim sos_sessions.alerted_at atomically, create the private cluster + report, route to police, log a
 * 'sos_logged' row for the user (in-app only). No AI anywhere on this path.
 */
async function escalate(
  admin: SupabaseClient,
  s: SessionRow,
  input: EscalateInput,
  allowFrom: SosStatus[],
): Promise<{ session: SessionRow; routed: RoutedOrg[] }> {
  if (s.alerted_at || s.cluster_id) {
    const cur = s.cluster_id ? s : (await waitForCluster(admin, s.id)) ?? s
    return { session: cur, routed: cur.cluster_id ? await routedFor(cur.cluster_id) : [] }
  }
  const t0 = performance.now()
  const now = new Date().toISOString()
  let claimQ = admin.from('sos_sessions')
    .update({ status: 'alerted', alerted_at: now, ended_at: null, updated_at: now })
    .eq('id', s.id).is('alerted_at', null).in('status', allowFrom)
  if (input.requirePending && !legacySchema) claimQ = claimQ.not('pending_alert_at', 'is', null)
  const { data: claimed, error: claimErr } = await claimQ.select(sessionCols()).maybeSingle()
  if (claimErr) throw new Error(`sos claim failed: ${claimErr.message}`)
  if (!claimed) {
    const cur = (await waitForCluster(admin, s.id)) ?? s
    return { session: cur, routed: cur.cluster_id ? await routedFor(cur.cluster_id) : [] }
  }
  const release = async () => {
    const { error } = await admin.from('sos_sessions')
      .update({ status: s.status, alerted_at: null, ended_at: s.ended_at, updated_at: new Date().toISOString() })
      .eq('id', s.id).eq('alerted_at', now).is('cluster_id', null)
    if (error) console.error('[sos] claim release failed', error.message)
  }

  // ---- location: this request, else the session's last point, else the Islamabad centre (flagged)
  const last = parsePoint(s.last_location)
  const loc: Point | null = input.point ??
    (last ? { lat: last.lat, lng: last.lng, accuracy_m: s.last_accuracy_m != null ? Math.round(s.last_accuracy_m) : undefined } : null)
  const where = loc ?? { lat: GEO_BIAS.lat, lng: GEO_BIAS.lng }
  const wkt = pointWkt(where.lat, where.lng)
  const trigger = asTrigger(s.trigger)
  const trig = TRIGGER_LABEL[trigger]
  const phrases = input.phrases.slice(0, 6)
  const quoted = quoteList(phrases, 3)
  const silent = Boolean(s.silent)
  const mode = asMode(s.location_mode)
  const demo = await isJudgeSession(admin, s.user_id, mode)

  const attributes: Record<string, ReturnType<typeof attr>> = {
    threat_phrases: attr(
      'threat_phrases', 'Words heard', 'سنے گئے الفاظ',
      phrases.length ? quoteList(phrases) : input.manual ? 'Manual SOS — no words needed' : 'Threat detected in audio',
      phrases.length ? quoteList(phrases) : input.manual ? 'دستی ایس او ایس — الفاظ ضروری نہیں' : 'آڈیو میں خطرہ محسوس ہوا',
      'shield-alert', 'danger', input.manual && !phrases.length ? 'user' : 'ai',
    ),
    trigger: attr('trigger', 'Triggered by', 'کیسے شروع ہوا', trig.en, trig.ur, 'siren', 'warn', 'user'),
    live_location: attr(
      'live_location', 'Live location', 'موجودہ مقام',
      loc
        ? `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}${loc.accuracy_m !== undefined ? ` (±${loc.accuracy_m} m)` : ''}${mode === 'islamabad' ? ' · demo location' : ' · live'}`
        : 'Not shared yet — approximate city centre',
      loc
        ? `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}${loc.accuracy_m !== undefined ? ` (±${loc.accuracy_m} میٹر)` : ''}${mode === 'islamabad' ? ' · ڈیمو مقام' : ' · براہ راست'}`
        : 'ابھی شیئر نہیں ہوا — اندازاً شہر کا مرکز',
      'map-pin', loc ? 'info' : 'warn', 'user',
    ),
  }
  if (silent) {
    attributes.silent_sos = attr(
      'silent_sos', 'Silent SOS', 'خاموش ایس او ایس', 'Do NOT call or ring this phone', 'اس فون پر کال نہ کریں',
      'phone-off', 'danger', 'user',
    )
  }
  const title_en = input.auto ? 'SOS — threat heard by Guardian' : 'SOS — person needs help'
  const title_ur = input.auto ? 'ایس او ایس — گارڈین نے خطرہ سنا' : 'ایس او ایس — کسی کو مدد چاہیے'
  const { summary_en, summary_ur } = buildSummary(input.reason_en, input.reason_ur, phrases, trig)

  let clusterId: string | null = null
  let reportId: string | null = null
  let createdCluster = false
  try {
    const clientId = `sos:${s.id}`
    // a previous attempt may have created the report already (e.g. claim released after a later failure)
    const { data: prior } = await admin.from('reports').select('id, cluster_id')
      .eq('reporter_id', s.user_id).eq('client_id', clientId).maybeSingle()
    if (prior && (prior as { cluster_id: string | null }).cluster_id) {
      reportId = (prior as { id: string }).id
      clusterId = (prior as { cluster_id: string }).cluster_id
    } else {
      const { data: c, error: cErr } = await admin.from('clusters').insert({
        category: 'safety',
        urgency: 'critical',
        centroid: wkt,
        status: 'unconfirmed',
        confidence: 0,
        ai_reason: input.reason_en,
        title_en,
        title_ur,
        summary_en,
        summary_ur,
        is_private: true,
        sos_session_id: s.id,
        attributes,
        user_urgency: 'emergency',
        last_report_at: now,
      }).select('id').single()
      if (cErr) throw new Error(`sos cluster insert failed: ${cErr.message}`)
      clusterId = (c as { id: string }).id
      createdCluster = true

      const { data: r, error: rErr } = await admin.from('reports').insert({
        reporter_id: s.user_id,
        client_id: clientId,
        cluster_id: clusterId,
        category: 'safety',
        urgency: 'critical',
        title_en,
        title_ur,
        summary_en,
        summary_ur,
        canonical_en: 'sos possible threat to a person',
        transcript: input.transcriptWindow ? capTail(input.transcriptWindow, 4000) : null,
        language: input.language ?? null,
        input_modes: input.transcriptWindow ? ['voice'] : [],
        location: wkt,
        location_source: loc ? (input.locationSource === 'demo_pin' || input.locationSource === 'map' ? input.locationSource : 'gps') : 'fallback',
        status: 'unconfirmed',
        confidence: 0,
        ai_reason: input.reason_en,
        is_spam: false,
        is_private: true,
        attributes,
        user_urgency: 'emergency',
        extraction: {
          sos: {
            session_id: s.id, trigger, manual: input.manual, auto: Boolean(input.auto), silent, phrases,
            reason_en: input.reason_en, reason_ur: input.reason_ur,
          },
        },
        ai_provider: 'openai',
      }).select('id').single()
      if (rErr) throw new Error(`sos report insert failed: ${rErr.message}`)
      reportId = (r as { id: string }).id

      const { error: pErr } = await admin.from('clusters').update({ primary_report_id: reportId }).eq('id', clusterId)
      if (pErr) console.warn('[sos] primary_report_id update failed', pErr.message)
      const { error: rcErr } = await admin.rpc('recompute_cluster', { p_cluster_id: clusterId })
      if (rcErr) console.warn('[sos] recompute_cluster failed', rcErr.message)
      // Pukaar columns (F0): best effort, so a missing column never blocks the SOS
      const [rPatch, cPatch] = await Promise.all([
        admin.from('reports').update({ channel: 'sos', is_demo: demo, location_mode: mode, dispatched_first_at: now }).eq('id', reportId),
        admin.from('clusters').update({ is_demo: demo, dispatched_first: true }).eq('id', clusterId),
      ])
      if (rPatch.error) console.warn('[sos] report Pukaar columns not set', rPatch.error.message)
      if (cPatch.error) console.warn('[sos] cluster Pukaar columns not set', cPatch.error.message)
    }

    const { data: upd, error: uErr } = await admin.from('sos_sessions')
      .update(strip({ cluster_id: clusterId, pending_alert_at: null, updated_at: new Date().toISOString() }))
      .eq('id', s.id).select(sessionCols()).single()
    if (uErr) throw new Error(`sos session cluster link failed: ${uErr.message}`)
    s = upd as unknown as SessionRow
  } catch (e) {
    console.error('[sos] escalation persist failed:', errMsg(e))
    if (createdCluster && clusterId) {
      if (reportId) await admin.from('reports').delete().eq('id', reportId)
      await admin.from('clusters').delete().eq('id', clusterId)
    }
    await release()
    throw e
  }
  const cid = clusterId as string

  if (input.auto) {
    trace({
      agent: 'guardian', step: 'auto_sos', sos_session_id: s.id, cluster_id: cid, report_id: reportId,
      output_summary: `automatic SOS after the ${PENDING_S} s cancel window${quoted ? `; heard ${quoted}` : ''}`,
      reason: input.reason_en, public: true,
    })
  }
  trace({
    agent: 'dispatch', step: 'dispatch_first', sos_session_id: s.id, cluster_id: cid, report_id: reportId,
    input_summary: `SOS via ${trig.en}${silent ? ' (silent)' : ''}${loc ? '' : '; no location yet'}`,
    output_summary: 'private safety alert created; police routing now (no AI on this path)',
    reason: input.manual ? 'A person asked for help: SOS dispatches at once.' : input.reason_en, public: true,
  })

  // ---- police only (+ judge-session demo police)
  const routed = await routePolice({
    clusterId: cid,
    reportId,
    sessionId: s.id,
    lat: where.lat,
    lng: where.lng,
    demo,
    locationMode: mode,
    silent,
    msg: {
      title_en: silent ? 'URGENT SILENT SOS — do not call the phone' : 'URGENT SOS — someone may be in danger',
      title_ur: silent ? 'فوری خاموش ایس او ایس — فون پر کال نہ کریں' : 'فوری ایس او ایس — کسی کی جان کو خطرہ ہو سکتا ہے',
      body_en: `${input.reason_en.replace(/[.\s]+$/, '')}.${quoted ? ` Heard: ${quoted}.` : ''} Live location on your dashboard — respond now.`,
      body_ur: `${input.reason_ur.replace(/[۔.\s]+$/, '')}۔${quoted ? ` سنا گیا: ${quoted}۔` : ''} براہ راست مقام ڈیش بورڈ پر ہے — فوراً پہنچیں۔`,
    },
  })

  // ---- the user's own log entry (in-app only: a push could make a sound on the person's phone)
  const names = routed.map((o) => o.org_name).filter(Boolean).slice(0, 2).join(', ')
  const nearest = routed[0] ? kmText(routed[0].distance_m) : null
  background(notifyUsers([s.user_id], 'sos_logged', routed.length
    ? {
      title_en: 'SOS sent to police',
      title_ur: 'ایس او ایس پولیس کو بھیج دیا گیا',
      body_en: `Police alerted with your location${names ? `: ${names}` : ''}${nearest?.en ? ` (${nearest.en})` : ''}. This alert is saved in your app.`,
      body_ur: `آپ کے مقام کے ساتھ پولیس کو اطلاع دے دی گئی${names ? `: ${names}` : ''}${nearest?.ur ? ` (${nearest.ur})` : ''}۔ یہ الرٹ آپ کی ایپ میں محفوظ ہے۔`,
    }
    : {
      title_en: 'SOS saved — call 15',
      title_ur: 'ایس او ایس محفوظ — 15 پر کال کریں',
      body_en: 'No police team covers this spot in the app yet. Call 15 (Police) if you can.',
      body_ur: 'ایپ میں اس جگہ کے لیے ابھی کوئی پولیس ٹیم نہیں۔ اگر ممکن ہو تو 15 پر کال کریں۔',
    }, {
    cluster_id: cid,
    report_id: reportId,
    url: '/me',
    push: false,
    data: { sos_session_id: s.id, routed: routed.length, org_names: names || null, path: '/sos' },
  }))

  log({ action: 'escalate', session_id: s.id, cluster_id: cid, manual: input.manual, auto: Boolean(input.auto), routed: routed.length,
    demo, silent, has_location: Boolean(loc), ms: Math.round(performance.now() - t0) })
  return { session: s, routed }
}

/** After a fast (keyword) escalation, replace the private pin's reason/summary with the AI's clearer one. */
async function refineEscalation(admin: SupabaseClient, s: SessionRow, check: ThreatResult): Promise<void> {
  if (!s.cluster_id || !check.meta || check.threat_level === 'none' || !check.reason_en) return
  const { summary_en, summary_ur } = buildSummary(check.reason_en, check.reason_ur, check.phrases.slice(0, 6),
    TRIGGER_LABEL[asTrigger(s.trigger)])
  const patch = { ai_reason: check.reason_en, summary_en, summary_ur, updated_at: new Date().toISOString() }
  const res = await Promise.all([
    admin.from('clusters').update(patch).eq('id', s.cluster_id).eq('is_private', true),
    admin.from('reports').update(patch).eq('cluster_id', s.cluster_id).eq('is_private', true),
  ])
  for (const r of res) if (r.error) console.warn('[sos] refine escalation failed', r.error.message)
}

// ---------------------------------------------------------------- Guardian pending window

function traceThreat(s: SessionRow, check: ThreatResult, chars: number): void {
  trace({
    agent: 'guardian', step: 'threat_check', sos_session_id: s.id, cluster_id: s.cluster_id,
    input_summary: `last ~30 s transcript (${chars} chars)`,
    output_summary: `${check.threat_level}${check.phrases.length ? `: ${quoteList(check.phrases, 3)}` : ''} (${check.source})`,
    reason: check.reason_en || null,
    latency_ms: check.meta?.ms ?? null,
    model: check.meta?.model ?? null,
    status: check.ai_error ? 'fallback' : 'ok',
  })
}

/** Start the 10 s silent cancel window once (atomic); returns the fresh session. */
async function setPending(admin: SupabaseClient, s: SessionRow, reasonEn: string, reasonUr: string, phrases: string[]): Promise<SessionRow> {
  if (legacySchema || s.alerted_at || s.pending_alert_at || s.status !== 'monitoring') return s
  const alertAt = new Date(Date.now() + PENDING_S * 1000).toISOString()
  const { data, error } = await admin.from('sos_sessions').update({
    pending_alert_at: alertAt,
    pending_reason: reasonEn.slice(0, 300) || null,
    pending_reason_ur: reasonUr.slice(0, 300) || null,
    threat_level: 'high',
    threat_reason: reasonEn.slice(0, 300) || null,
    updated_at: new Date().toISOString(),
  }).eq('id', s.id).is('alerted_at', null).is('pending_alert_at', null).eq('status', 'monitoring')
    .select(sessionCols()).maybeSingle()
  if (error) {
    console.error('[sos] pending alert update failed', error.message)
    return s
  }
  if (!data) return (await loadSession(admin, s.id)) ?? s
  trace({
    agent: 'guardian', step: 'pending_alert', sos_session_id: s.id,
    output_summary: `auto-SOS in ${PENDING_S} s unless cancelled${phrases.length ? `; heard ${quoteList(phrases, 3)}` : ''}`,
    reason: reasonEn, public: true,
  })
  return data as unknown as SessionRow
}

/** A pending Guardian alert whose deadline passed: escalate now (the phone may have died). */
async function promoteIfOverdue(admin: SupabaseClient, s: SessionRow): Promise<{ session: SessionRow; routed: RoutedOrg[] | null }> {
  if (!s.pending_alert_at || s.alerted_at || s.status !== 'monitoring') return { session: s, routed: null }
  if (Date.parse(s.pending_alert_at) > Date.now()) return { session: s, routed: null }
  const words = (s.transcript ?? '').split('\n').filter(Boolean).slice(-WINDOW_CHUNKS).join('\n')
  try {
    const res = await escalate(admin, s, {
      reason_en: s.pending_reason || 'Guardian heard a threat and nobody cancelled.',
      reason_ur: s.pending_reason_ur || 'گارڈین نے خطرہ سنا اور کسی نے منسوخ نہیں کیا۔',
      phrases: words ? keywordThreat(words).phrases : [],
      manual: false,
      auto: true,
      point: null,
      transcriptWindow: words || undefined,
      requirePending: true,
    }, ['monitoring'])
    return { session: res.session, routed: res.routed }
  } catch (e) {
    console.error('[sos] overdue promotion failed (retried on the next call):', errMsg(e))
    return { session: s, routed: null }
  }
}

// ---------------------------------------------------------------- actions

async function actionStart(admin: SupabaseClient, userId: string, id: string, b: Record<string, unknown>): Promise<SosResponse> {
  const p = readPoint(b)
  const { session, created } = await ensureSession(admin, userId, id, asTrigger(b.trigger), p, {
    silent: b.silent === true, disguise: b.disguise === true, location_mode: asMode(b.location_mode),
  })
  if (!created && p && ACTIVE.includes(session.status)) await updateLocation(admin, session, p)
  log({ action: 'start', session_id: id, created, trigger: session.trigger, has_location: Boolean(p) })
  const routed = session.cluster_id ? toResponseRouted(await routedFor(session.cluster_id)) : undefined
  return baseResponse(session, routed ? { routed } : {})
}

async function actionPanic(admin: SupabaseClient, userId: string, id: string, b: Record<string, unknown>): Promise<SosResponse> {
  const t0 = performance.now()
  const p = readPoint(b)
  const trigger = asTrigger(b.trigger)
  const mode = asMode(b.location_mode)
  const started = await ensureSession(admin, userId, id, trigger, p, { silent: b.silent === true, location_mode: mode })
  let s = started.session
  if (s.status === 'resolved') {
    return baseResponse(s, s.cluster_id ? { routed: toResponseRouted(await routedFor(s.cluster_id)) } : {})
  }
  const reason = text(b.reason, 200)
  const transcript = devanagariToUrdu(text(b.transcript, 4000))
  const kw = transcript ? keywordThreat(transcript) : null
  // Guardian handing over its own alert (pending window / retry path): keep the bilingual threat reason
  const pend = trigger === 'guardian' ? pendingOf(s) : null
  const r = pend ? { en: pend.reason_en, ur: pend.reason_ur }
    : trigger === 'guardian' && reason ? { en: reason, ur: reason }
    : manualReason(trigger, reason)
  // a new session already holds the point (and its first trail row); an existing one (Guardian -> SOS) moves to it
  const [, tok] = await Promise.all([
    p && !started.created ? updateLocation(admin, s, p) : Promise.resolve(),
    ensureToken(admin, id, userId),
  ])
  let res: { session: SessionRow; routed: RoutedOrg[] }
  try {
    res = await escalate(admin, s, {
      reason_en: r.en,
      reason_ur: r.ur,
      phrases: kw?.phrases ?? [],
      manual: trigger !== 'guardian',
      auto: trigger === 'guardian',
      point: p,
      transcriptWindow: transcript || undefined,
      locationSource: text(b.location_source, 20) || null,
    }, ['monitoring', 'safe', 'cancelled'])
  } catch (e) {
    throw new HttpError(502, `Could not send the SOS, retrying may help: ${errMsg(e)}`, 'escalation_failed')
  }
  s = res.session
  log({ action: 'panic', session_id: id, trigger, routed: res.routed.length, ms: Math.round(performance.now() - t0) })
  return baseResponse(s, {
    routed: toResponseRouted(res.routed),
    reason_en: r.en,
    reason_ur: r.ur,
    track_url: tok?.url ?? null,
    ...(tok ? { token: tok.token, expires_at: tok.expires_at } : {}),
  })
}

async function actionChunk(
  admin: SupabaseClient, userId: string, id: string, b: Record<string, unknown>,
): Promise<SosResponse> {
  const t0 = performance.now()
  const seq = b.seq
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || seq > 100000) {
    throw new HttpError(400, 'seq must be a non-negative integer', 'bad_request')
  }
  const audioPath = typeof b.audio_path === 'string' ? b.audio_path.trim() : ''
  if (!audioPath || !safeAudioPath(audioPath)) throw new HttpError(400, 'Invalid audio_path', 'bad_request')
  if (!audioPath.startsWith(`${userId}/sos/${id}/`)) {
    throw new HttpError(403, 'audio_path must be inside <uid>/sos/<session_id>/', 'forbidden')
  }
  const p = readPoint(b)
  let { session: s } = await ensureSession(admin, userId, id, 'guardian', p)

  // ---- local voice-activity gate: clips the phone did not upload (quiet) are only counted
  const skipped = num(b.vad_skipped)
  if (skipped && skipped > 0) {
    trace({
      agent: 'guardian', step: 'vad_skip', sos_session_id: id, status: 'skipped',
      output_summary: `${Math.round(skipped)} quiet clip(s) not uploaded (phone's voice check: under 15 % speech)`,
      data: { skipped: Math.round(skipped) },
    })
  }

  // ---- an overdue pending alert is promoted first
  let routed: RoutedOrg[] | null = null
  {
    const pr = await promoteIfOverdue(admin, s)
    s = pr.session
    routed = pr.routed
  }

  // ---- replay: (session, seq) already processed
  const { data: existing } = await admin.from('sos_chunks').select('seq, audio_path, transcript, threat_level, created_at')
    .eq('session_id', id).eq('seq', seq).maybeSingle()
  if (existing && (existing as ChunkRow).transcript !== null) {
    const row = existing as ChunkRow
    const rr = s.cluster_id ? toResponseRouted(await routedFor(s.cluster_id)) : undefined
    return baseResponse(s, { transcript: row.transcript ?? '', no_speech: !row.transcript, ...(rr ? { routed: rr } : {}) })
  }

  // ---- late chunk after the session ended: keep the audio reference for evidence, skip AI
  if (!ACTIVE.includes(s.status)) {
    if (!existing) {
      const { error } = await admin.from('sos_chunks')
        .upsert({ session_id: id, seq, audio_path: audioPath }, { onConflict: 'session_id,seq', ignoreDuplicates: true })
      if (error) console.warn('[sos] late chunk insert failed', error.message)
    }
    return baseResponse(s, { no_speech: true })
  }

  // ---- location (parallel) + audio → transcript
  const locP = p ? updateLocation(admin, s, p) : Promise.resolve()
  const sttP = (async () => {
    try {
      const { data: blob, error } = await admin.storage.from('report-audio').download(audioPath)
      if (error || !blob) throw new Error(`audio download failed: ${error?.message ?? 'no data'}`)
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (!bytes.byteLength) return { text: '', language: '' }
      if (bytes.byteLength > MAX_AUDIO_BYTES) throw new Error('audio chunk too large')
      const r = await transcribe(bytes, audioMime(audioPath, blob.type), 'ur', { timeoutMs: STT_TIMEOUT_MS })
      return { text: r.text, language: r.language }
    } catch (e) {
      console.warn('[sos] chunk transcription failed:', errMsg(e))
      return { text: '', language: '', failed: true, quota: isQuotaError(e) }
    }
  })()
  const [, stt] = await Promise.all([locP, sttP]) as [unknown, { text: string; language: string; failed?: boolean; quota?: boolean }]
  const sttMs = Math.round(performance.now() - t0)
  // the STT often writes Urdu speech in Devanagari: police read (and the keyword rules expect) Urdu script
  const said = devanagariToUrdu(stt.text.trim())
  const noSpeech = isNoSpeech(said)

  // ---- persist the chunk (upsert keeps it idempotent)
  const { error: chErr } = await admin.from('sos_chunks').upsert({
    session_id: id, seq, audio_path: audioPath, transcript: noSpeech ? '' : said, threat_level: 'none',
  }, { onConflict: 'session_id,seq' })
  if (chErr) console.error('[sos] chunk upsert failed', chErr.message)

  // ---- window = last few chunks with speech; full transcript rebuilt from chunks (robust to out-of-order uploads)
  const { data: rows } = await admin.from('sos_chunks').select('seq, transcript, threat_level')
    .eq('session_id', id).order('seq', { ascending: true })
  const all = (rows ?? []) as { seq: number; transcript: string | null; threat_level: string | null }[]
  const spoken = all.filter((r) => r.transcript?.trim())
  // words the user already cancelled must not re-open the window: a 'high' chunk on a session that is no longer
  // 'high' (cancel_pending sets 'possible') closes the window at that chunk; only newer speech is checked
  const cutoff = !s.alerted_at && asLevel(s.threat_level) !== 'high'
    ? all.reduce((m, r) => (r.seq < seq && r.threat_level === 'high' && r.seq > m ? r.seq : m), -1)
    : -1
  const windowText = spoken.filter((r) => r.seq <= seq && r.seq > cutoff).slice(-WINDOW_CHUNKS)
    .map((r) => r.transcript!.trim()).join('\n')
  const fullTranscript = capTail(spoken.map((r) => r.transcript!.trim()).join('\n'), MAX_TRANSCRIPT_CHARS)

  // ---- threat check. Already alerted: keyword pass only (evidence). Keyword 'high' on a monitoring session opens the
  //      10 s window at once (the AI only refines the reason in the background); otherwise the AI decides.
  let check: ThreatResult | null = null
  const lang = stt.language || undefined
  if (!noSpeech && windowText) {
    if (s.alerted_at) {
      check = await threatCheck(windowText, lang, { skipAi: true })
    } else {
      const kw = keywordThreat(windowText)
      if (kw.level === 'high' && s.status === 'monitoring') {
        const kr = keywordReason(kw.phrases)
        check = { threat_level: 'high', phrases: kw.phrases, reason_en: kr.en, reason_ur: kr.ur, source: 'keyword', keyword_hits: kw.hits, meta: null }
        s = await setPending(admin, s, kr.en, kr.ur, kw.phrases)
        const snapshot = s
        background(threatCheck(windowText, lang).then(async (ai) => {
          traceThreat(snapshot, ai, windowText.length)
          if (ai.meta && ai.reason_en && ai.threat_level !== 'none') {
            const cur = await loadSession(admin, id)
            if (cur?.cluster_id) await refineEscalation(admin, cur, ai)
            else if (cur?.pending_alert_at && !legacySchema) {
              await admin.from('sos_sessions').update({
                pending_reason: ai.reason_en.slice(0, 300), pending_reason_ur: ai.reason_ur.slice(0, 300), threat_reason: ai.reason_en.slice(0, 300),
              }).eq('id', id).is('alerted_at', null)
            }
          }
        }))
      } else {
        check = await threatCheck(windowText, lang)
        traceThreat(s, check, windowText.length)
        if (check.threat_level === 'high' && s.status === 'monitoring') {
          s = await setPending(admin, s, check.reason_en || 'A threat was heard nearby.', check.reason_ur || 'آس پاس خطرہ سنائی دیا۔', check.phrases)
        }
      }
    }
  }
  const chunkLevel: ThreatLevel = check?.threat_level ?? 'none'
  const sessionLevel = maxThreat(asLevel(s.threat_level), chunkLevel)
  const now = new Date().toISOString()
  const writes: PromiseLike<{ error: { message: string } | null }>[] = [
    admin.from('sos_sessions').update({
      transcript: fullTranscript || null,
      threat_level: sessionLevel,
      ...(check && chunkLevel !== 'none' && check.reason_en && !s.threat_reason ? { threat_reason: check.reason_en } : {}),
      updated_at: now,
    }).eq('id', id),
  ]
  if (chunkLevel !== 'none') {
    writes.push(admin.from('sos_chunks').update({ threat_level: chunkLevel }).eq('session_id', id).eq('seq', seq))
  }
  for (const r of await Promise.all(writes)) if (r.error) console.warn('[sos] chunk bookkeeping failed', r.error.message)
  s = { ...s, transcript: fullTranscript || null, threat_level: sessionLevel }

  if (!routed && s.cluster_id) routed = await routedFor(s.cluster_id)
  log({
    action: 'chunk', session_id: id, seq, no_speech: noSpeech, stt_failed: Boolean(stt.failed),
    level: chunkLevel, session_level: sessionLevel, source: check?.source ?? null, ai_model: check?.meta?.model ?? null,
    ai_error: Boolean(check?.ai_error), alerted: Boolean(s.alerted_at), pending: Boolean(s.pending_alert_at),
    stt_ms: sttMs, ms: Math.round(performance.now() - t0),
  })
  return baseResponse(s, {
    transcript: noSpeech ? '' : said,
    no_speech: noSpeech,
    ...(stt.failed ? { ai_unavailable: true, ...(stt.quota ? { ai_quota: true } : {}) } : {}),
    ...(check && chunkLevel !== 'none' ? { reason_en: check.reason_en, reason_ur: check.reason_ur } : {}),
    ...(routed ? { routed: toResponseRouted(routed) } : {}),
  })
}

async function actionAlert(admin: SupabaseClient, userId: string, id: string, b: Record<string, unknown>): Promise<SosResponse> {
  const p = readPoint(b)
  let { session: s } = await ensureSession(admin, userId, id, 'button', p)
  if (s.status === 'resolved') {
    return baseResponse(s, s.cluster_id ? { routed: toResponseRouted(await routedFor(s.cluster_id)) } : {})
  }
  if (p) await updateLocation(admin, s, p)
  const windowText = (s.transcript ?? '').split('\n').filter(Boolean).slice(-WINDOW_CHUNKS).join('\n')
  const kw = windowText ? keywordThreat(windowText) : null
  const pending = pendingOf(s)
  const manual = manualReason(asTrigger(s.trigger), text(b.reason, 200))
  const reason = pending ? { en: pending.reason_en, ur: pending.reason_ur } : manual
  // Guardian's automatic alert also gets the live tracking link (the alerted screen's SMS button carries it); never throws
  const tokP = ensureToken(admin, id, userId)
  let res: { session: SessionRow; routed: RoutedOrg[] }
  try {
    res = await escalate(admin, s, {
      reason_en: reason.en,
      reason_ur: reason.ur,
      phrases: kw?.phrases ?? [],
      manual: !pending,
      auto: Boolean(pending),
      point: p,
      transcriptWindow: windowText || undefined,
    }, ['monitoring', 'safe', 'cancelled'])
  } catch (e) {
    throw new HttpError(502, `Could not send the alert, retrying may help: ${errMsg(e)}`, 'escalation_failed')
  }
  s = res.session
  const tok = await tokP
  return baseResponse(s, {
    routed: toResponseRouted(res.routed), reason_en: reason.en, reason_ur: reason.ur,
    track_url: tok?.url ?? null,
    ...(tok ? { token: tok.token, expires_at: tok.expires_at } : {}),
  })
}

async function actionCancelPending(admin: SupabaseClient, userId: string, id: string): Promise<SosResponse> {
  const s = await loadSession(admin, id)
  if (!s) throw new HttpError(404, 'SOS session not found', 'not_found')
  if (s.user_id !== userId) throw new HttpError(403, 'This SOS session belongs to someone else', 'forbidden')
  if (s.alerted_at || !s.pending_alert_at || legacySchema) return baseResponse(s)
  const { data, error } = await admin.from('sos_sessions')
    .update({ pending_alert_at: null, pending_reason: null, pending_reason_ur: null, threat_level: 'possible', updated_at: new Date().toISOString() })
    .eq('id', id).is('alerted_at', null).select(sessionCols()).maybeSingle()
  if (error) throw new Error(`sos cancel failed: ${error.message}`)
  const cur = (data as unknown as SessionRow | null) ?? (await loadSession(admin, id)) ?? s
  if (!cur.alerted_at) {
    trace({
      agent: 'guardian', step: 'cancelled', sos_session_id: id, public: true,
      output_summary: 'the user cancelled the automatic SOS inside the 10 s window', reason: s.pending_reason ?? null,
    })
  }
  log({ action: 'cancel_pending', session_id: id, too_late: Boolean(cur.alerted_at) })
  return baseResponse(cur, cur.cluster_id ? { routed: toResponseRouted(await routedFor(cur.cluster_id)) } : {})
}

async function actionLocation(admin: SupabaseClient, userId: string, id: string, b: Record<string, unknown>): Promise<SosResponse> {
  const p = readPoint(b)
  if (!p) throw new HttpError(400, 'lat and lng are required', 'bad_request')
  let { session: s } = await ensureSession(admin, userId, id, 'button', p)
  if (ACTIVE.includes(s.status)) await updateLocation(admin, s, p)
  const pr = await promoteIfOverdue(admin, s)
  s = pr.session
  return baseResponse(s, pr.routed ? { routed: toResponseRouted(pr.routed) } : {})
}

async function actionEnd(admin: SupabaseClient, userId: string, id: string, b: Record<string, unknown>): Promise<SosResponse> {
  const outcome = b.outcome
  if (outcome !== 'safe' && outcome !== 'cancelled') throw new HttpError(400, "outcome must be 'safe' or 'cancelled'", 'bad_request')
  const s = await loadSession(admin, id)
  if (!s) throw new HttpError(404, 'SOS session not found', 'not_found')
  if (s.user_id !== userId) throw new HttpError(403, 'This SOS session belongs to someone else', 'forbidden')
  if (!ACTIVE.includes(s.status)) return baseResponse(s)

  const now = new Date().toISOString()
  const { data: upd, error } = await admin.from('sos_sessions')
    .update(strip({ status: outcome, ended_at: now, updated_at: now, pending_alert_at: null }))
    .eq('id', id).in('status', ACTIVE).select(sessionCols()).maybeSingle()
  if (error) throw new Error(`sos end failed: ${error.message}`)
  if (!upd) return baseResponse((await loadSession(admin, id)) ?? s)
  const ended = upd as unknown as SessionRow
  if (s.pending_alert_at && !s.alerted_at) {
    trace({ agent: 'guardian', step: 'cancelled', sos_session_id: id, public: true, output_summary: 'Guardian stopped by the user during the cancel window' })
  }

  if (s.alerted_at && s.cluster_id) {
    const cid = s.cluster_id
    const { data: c } = await admin.from('clusters').select('attributes').eq('id', cid).maybeSingle()
    const attrs: Record<string, unknown> = { ...((c as { attributes?: Record<string, unknown> } | null)?.attributes) }
    attrs.user_status = attr(
      'user_status', 'User status', 'صارف کی حالت',
      outcome === 'safe' ? 'Marked themselves safe' : 'Cancelled the SOS',
      outcome === 'safe' ? 'خود کو محفوظ بتایا' : 'ایس او ایس منسوخ کیا',
      'info', 'info', 'user',
    )
    const { error: aErr } = await admin.from('clusters').update({ attributes: attrs, updated_at: now }).eq('id', cid)
    if (aErr) console.warn('[sos] cluster user_status update failed', aErr.message)

    const owners = await assignedOwners(admin, cid)
    if (owners.length) {
      await notifyUsers(owners, 'status_change', outcome === 'safe'
        ? {
          title_en: 'SOS update: the person marked themselves safe',
          title_ur: 'ایس او ایس اپ ڈیٹ: صارف نے خود کو محفوظ بتایا',
          body_en: 'The person who sent the SOS says they are safe now. Please check and resolve the alert.',
          body_ur: 'ایس او ایس بھیجنے والے نے بتایا کہ وہ اب محفوظ ہیں۔ براہ کرم تصدیق کر کے الرٹ مکمل کریں۔',
        }
        : {
          title_en: 'SOS update: the person cancelled the alert',
          title_ur: 'ایس او ایس اپ ڈیٹ: صارف نے الرٹ منسوخ کیا',
          body_en: 'The person who sent the SOS cancelled it. Please check and resolve the alert.',
          body_ur: 'ایس او ایس بھیجنے والے نے اسے منسوخ کر دیا۔ براہ کرم تصدیق کر کے الرٹ مکمل کریں۔',
        }, {
        cluster_id: cid,
        url: '/dashboard',
        data: { path: '/dashboard', sos_session_id: id, sos_event: outcome === 'safe' ? 'user_safe' : 'user_cancelled' },
      })
    }
  }
  log({ action: 'end', session_id: id, outcome, was_alerted: Boolean(s.alerted_at) })
  return baseResponse(ended)
}

async function actionEvidence(admin: SupabaseClient, userId: string, id: string): Promise<SosResponse> {
  const s = await loadSession(admin, id)
  if (!s) throw new HttpError(404, 'SOS session not found', 'not_found')

  // ---- access: admin / command, or the owner of an org with an assignment on the session's cluster
  const { data: prof } = await admin.from('profiles').select('role').eq('id', userId).maybeSingle()
  const role = (prof as { role?: string } | null)?.role
  let allowed = role === 'admin' || role === 'command'
  if (!allowed && s.cluster_id) {
    const { data: orgs } = await admin.from('organizations').select('id').eq('owner_id', userId)
    const orgIds = ((orgs ?? []) as { id: string }[]).map((o) => o.id)
    if (orgIds.length) {
      const { data: asg } = await admin.from('assignments').select('id').eq('cluster_id', s.cluster_id).in('org_id', orgIds).limit(1)
      allowed = Boolean(asg?.length)
    }
  }
  if (!allowed) throw new HttpError(403, 'Only the assigned police team, Command or an admin can open SOS evidence', 'forbidden')

  const { data: rows, error } = await admin.from('sos_chunks').select('seq, audio_path, transcript, threat_level, created_at')
    .eq('session_id', id).order('seq', { ascending: true })
  if (error) throw new Error(`sos chunks lookup failed: ${error.message}`)
  const chunks = (rows ?? []) as ChunkRow[]
  const urls = new Map<string, string>()
  if (chunks.length) {
    const { data: signed, error: sErr } = await admin.storage.from('report-audio')
      .createSignedUrls(chunks.map((c) => c.audio_path), EVIDENCE_TTL_S)
    if (sErr) console.error('[sos] createSignedUrls failed', sErr.message)
    for (const x of signed ?? []) if (x.path && x.signedUrl && !x.error) urls.set(x.path, x.signedUrl)
  }
  log({ action: 'evidence', session_id: id, chunks: chunks.length, signed: urls.size })
  return baseResponse(s, {
    transcript: s.transcript ?? '',
    evidence: chunks.filter((c) => urls.has(c.audio_path)).map((c) => ({
      seq: c.seq,
      url: urls.get(c.audio_path)!,
      transcript: c.transcript || null,
      threat_level: asLevel(c.threat_level),
      created_at: c.created_at,
    })),
    ...(s.threat_reason ? { reason_en: s.threat_reason } : {}),
  })
}

async function actionTrackLink(admin: SupabaseClient, userId: string, id: string): Promise<SosResponse> {
  const s = await loadSession(admin, id)
  if (!s) throw new HttpError(404, 'SOS session not found', 'not_found')
  if (s.user_id !== userId) throw new HttpError(403, 'This SOS session belongs to someone else', 'forbidden')
  const tok = await ensureToken(admin, id, userId)
  return baseResponse(s, { track_url: tok?.url ?? null, ...(tok ? { token: tok.token, expires_at: tok.expires_at } : {}) })
}

/** "Can you talk safely?" — 'no' makes the session silent; once alerted the answer reaches the police dashboard. */
async function actionSafeToTalk(admin: SupabaseClient, userId: string, id: string, b: Record<string, unknown>): Promise<SosResponse> {
  const answer = b.answer
  if (answer !== 'yes' && answer !== 'no') throw new HttpError(400, "answer must be 'yes' or 'no'", 'bad_request')
  let s = await loadSession(admin, id)
  if (!s) throw new HttpError(404, 'SOS session not found', 'not_found')
  if (s.user_id !== userId) throw new HttpError(403, 'This SOS session belongs to someone else', 'forbidden')
  if (answer === 'no' && !s.silent && !legacySchema) {
    const { data, error } = await admin.from('sos_sessions').update({ silent: true, updated_at: new Date().toISOString() })
      .eq('id', id).select(sessionCols()).maybeSingle()
    if (error) console.warn('[sos] silent flag update failed', error.message)
    else if (data) s = data as unknown as SessionRow
  }
  if (s.cluster_id && ACTIVE.includes(s.status)) await recordSafeToTalk(admin, s, answer)
  log({ action: 'safe_to_talk', session_id: id, answer, alerted: Boolean(s.alerted_at) })
  return baseResponse(s, s.cluster_id ? { routed: toResponseRouted(await routedFor(s.cluster_id)) } : {})
}

/** Promote every overdue pending Guardian alert (any signed-in caller may run it; idempotent). */
async function actionTick(admin: SupabaseClient): Promise<{ ok: true; promoted: number }> {
  if (legacySchema) return { ok: true, promoted: 0 }
  const { data, error } = await admin.from('sos_sessions').select(sessionCols())
    .lte('pending_alert_at', new Date().toISOString()).is('alerted_at', null).eq('status', 'monitoring')
    .order('pending_alert_at', { ascending: true }).limit(TICK_LIMIT)
  if (error) {
    if (isMissingColumn(error)) legacySchema = true
    else console.warn('[sos] tick lookup failed', error.message)
    return { ok: true, promoted: 0 }
  }
  let promoted = 0
  for (const s of (data ?? []) as unknown as SessionRow[]) {
    const r = await promoteIfOverdue(admin, s)
    if (r.routed) promoted++
  }
  if (promoted) log({ action: 'tick', promoted })
  return { ok: true, promoted }
}

// ---------------------------------------------------------------- handler

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const user = await requireUser(req)
  const body = await readJson<Record<string, unknown>>(req)
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Body must be a JSON object', 'bad_request')
  const action = body.action
  const admin = adminClient()
  if (action === 'tick') return json(await actionTick(admin))

  const id = typeof body.session_id === 'string' ? body.session_id.trim().toLowerCase() : ''
  if (!UUID.test(id)) throw new HttpError(400, 'session_id must be a uuid', 'bad_request')

  switch (action) {
    case 'start':
      return json(await actionStart(admin, user.id, id, body))
    case 'panic':
      return json(await actionPanic(admin, user.id, id, body))
    case 'chunk':
      return json(await actionChunk(admin, user.id, id, body))
    case 'alert':
      return json(await actionAlert(admin, user.id, id, body))
    case 'cancel_pending':
      return json(await actionCancelPending(admin, user.id, id))
    case 'location':
      return json(await actionLocation(admin, user.id, id, body))
    case 'end':
      return json(await actionEnd(admin, user.id, id, body))
    case 'evidence':
      return json(await actionEvidence(admin, user.id, id))
    case 'track_link':
      return json(await actionTrackLink(admin, user.id, id))
    case 'safe_to_talk':
      return json(await actionSafeToTalk(admin, user.id, id, body))
    default:
      throw new HttpError(400, 'action must be one of start | panic | chunk | alert | cancel_pending | location | end | evidence | track_link | safe_to_talk | tick', 'bad_request')
  }
})
