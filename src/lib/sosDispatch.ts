// One-call SOS dispatch + the device's active-SOS store (docs/CONTRACT-PUKAAR.md §6.3, §8.5). Owner: W7.
// SAFETY-CRITICAL CODE, NO AI: triggerSosNow() -> sos {action:'panic'} (session start + police routing in one call) with
// the point from getReportPointNow() (the demo pin in Islamabad mode). Used by the SOS page (after the 5 s countdown),
// disguise triple-tap (silent), Guardian, and Hamdard's trigger_sos tool (W3), so it never needs the SOS page open.
// Offline / server unreachable -> the SMS fallback (OpenStreetMap link + PKT time) to the trusted contact, and the panic
// is retried in the background when the connection returns.
// The active session lives in a small store (localStorage 'pukaar.sos.active') so a re-mount, a reload or another page
// keeps showing it; while it is open the phone streams live trail points (sos {action:'location'}) and follows the
// session row in realtime (police resolve -> ended).
import { useSyncExternalStore } from 'react'
import { getReportPointNow, type ReportPoint } from '../hooks/useLocationMode'
import { api, ApiError } from './api'
import { sosExtra } from './api/sos'
import type { Lang, LocationMode, SosTriggerV2 } from './contract'
import { isDisguised } from './disguise'
import { openSosSms } from './emergency'
import { newClientId } from './media'
import { GUARDIAN_CANCEL_S, type SosResponse, type SosRouted, type SosStatus, type SosTrigger, type ThreatLevel } from './sos'
import { supabase } from './supabase'

export interface TriggerSosResult {
  session_id: string
  alerted: boolean
  routed: { org_name: string; org_type: string; distance_m: number }[]
  track_url: string | null
  offline: boolean
}

export type SosPhase = 'sending' | 'monitoring' | 'pending' | 'alerted' | 'offline' | 'ended'

export interface ActiveSos {
  id: string
  kind: 'panic' | 'guardian'
  trigger: SosTrigger
  silent: boolean
  disguise: boolean
  startedAt: number
  phase: SosPhase
  /** last server status */
  status: SosStatus | null
  alertedAt: number | null
  /** police alerted (null = not known yet, [] = nobody covers this spot) */
  routed: SosRouted[] | null
  trackUrl: string | null
  reason: { en: string; ur: string } | null
  /** Guardian heard a high threat: auto-SOS at `deadline` (device clock) unless cancelled */
  pending: { deadline: number; reason_en: string; reason_ur: string } | null
  threat: ThreatLevel
  point: { lat: number; lng: number; source: ReportPoint['source']; label: string | null; accuracy_m: number | null } | null
  locationMode: LocationMode | null
  /** Guardian: next audio chunk number (continues after a reload) */
  nextSeq: number
  clipsSent: number
  clipsSkipped: number
  /** "Kya aap mehfooz tareeqay se baat kar sakte hain?" answer */
  safeToTalk: 'yes' | 'no' | null
  /** why the last send failed (offline / server) */
  error: string | null
  /** Guardian: the server could not transcribe the last clip (AI down / out of credits) */
  aiDown?: 'quota' | 'down' | null
  endedStatus: SosStatus | null
  updatedAt: number
}

const STORE_KEY = 'pukaar.sos.active'
const MAX_AGE_MS = 6 * 3600_000
const ENDED_KEEP_MS = 10 * 60_000
const PANIC_RETRY_MS = [0, 1000, 2500]
/** per attempt: a cold Edge Function + police routing can take several seconds; a timeout here opens the SMS app */
const PANIC_TIMEOUT_MS = 12000
/** an anonymous sign-in already running elsewhere (RequireAuth on /sos) gets this long before SOS starts its own */
const AUTH_WAIT_MS = 2500
const BG_RETRY_MS = 8000
const BG_RETRY_FOR_MS = 15 * 60_000
const LOC_MIN_INTERVAL_MS = 15_000
const LOC_MIN_MOVE_M = 25
const LOC_MOVE_RATE_MS = 5000
const LOC_TICK_MS = 5000
const TRACK_FOR_MS = 3 * 3600_000
/** Islamabad mode: GPS movement is replayed on the demo pin (so the trail moves), capped at this distance */
const DEMO_OFFSET_MAX_M = 3000
const ENDED: SosStatus[] = ['safe', 'cancelled', 'resolved']
const RANK: Record<ThreatLevel, number> = { none: 0, possible: 1, high: 2 }

// ---------------------------------------------------------------- store

let state: ActiveSos | null = readStored()
const listeners = new Set<() => void>()

function readStored(): ActiveSos | null {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return null
    const s = JSON.parse(raw) as ActiveSos
    if (!s || typeof s.id !== 'string' || typeof s.startedAt !== 'number') return null
    const age = Date.now() - s.startedAt
    if (age > MAX_AGE_MS) return null
    if (s.phase === 'ended' && Date.now() - (s.updatedAt || 0) > ENDED_KEEP_MS) return null
    // a pending Guardian window keeps its deadline across a reload; one that passed meanwhile fires at once (the SOS
    // engine calls `alert`, exactly what the server's overdue promotion would do on the next call)
    if (s.phase === 'pending' && !s.pending) return { ...s, phase: 'monitoring' }
    return { ...s, phase: s.phase === 'sending' ? 'offline' : s.phase }
  } catch {
    return null
  }
}

function persist() {
  try {
    if (state) localStorage.setItem(STORE_KEY, JSON.stringify(state))
    else localStorage.removeItem(STORE_KEY)
  } catch { /* storage unavailable: in-memory only */ }
}

function emit() {
  persist()
  for (const l of Array.from(listeners)) { try { l() } catch { /* listener */ } }
}

export function getActiveSos(): ActiveSos | null {
  return state
}

export function subscribeSos(cb: () => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

/** React hook: the device's active (or just-ended) SOS. */
export function useActiveSos(): ActiveSos | null {
  return useSyncExternalStore(subscribeSos, getActiveSos, () => null)
}

export function setActiveSos(s: ActiveSos | null): void {
  state = s
  emit()
}

/** Merge a patch into the active session (no-op when `id` does not match). */
export function patchActiveSos(id: string, patch: Partial<ActiveSos> | ((s: ActiveSos) => Partial<ActiveSos>)): void {
  if (!state || state.id !== id) return
  const p = typeof patch === 'function' ? patch(state) : patch
  state = { ...state, ...p, updatedAt: Date.now() }
  emit()
}

/** Is there an SOS that is still open on this device? */
export function isSosOpen(s: ActiveSos | null = state): s is ActiveSos {
  return Boolean(s && s.phase !== 'ended')
}

export function newActiveSos(o: {
  id?: string; kind: ActiveSos['kind']; trigger: SosTrigger; silent: boolean; disguise?: boolean
  point?: ActiveSos['point']; locationMode?: LocationMode | null; phase?: SosPhase
}): ActiveSos {
  const now = Date.now()
  return {
    id: o.id ?? newClientId(), kind: o.kind, trigger: o.trigger, silent: o.silent, disguise: Boolean(o.disguise),
    startedAt: now, phase: o.phase ?? 'sending', status: null, alertedAt: null, routed: null, trackUrl: null, reason: null,
    pending: null, threat: 'none', point: o.point ?? null, locationMode: o.locationMode ?? null, nextSeq: 0, clipsSent: 0,
    clipsSkipped: 0, safeToTalk: null, error: null, endedStatus: null, updatedAt: now,
  }
}

/** Merge an Edge Function answer (or a realtime row) into the store. */
export function applySosResponse(id: string, res: Partial<SosResponse> | null | undefined): void {
  if (!res || !state || state.id !== id) return
  // ended on this phone ("I'm safe"): a late answer to an earlier call (location, chunk) must not re-open it
  if (state.phase === 'ended') return
  patchActiveSos(id, (s) => {
    const p: Partial<ActiveSos> = {}
    if (res.status) p.status = res.status
    if (res.no_speech !== undefined) p.aiDown = res.ai_unavailable ? (res.ai_quota ? 'quota' : 'down') : null
    if (res.threat_level && RANK[res.threat_level] !== undefined && RANK[res.threat_level] > RANK[s.threat]) p.threat = res.threat_level
    if (res.reason_en || res.reason_ur) p.reason = { en: res.reason_en ?? res.reason_ur ?? '', ur: res.reason_ur ?? res.reason_en ?? '' }
    if (Array.isArray(res.routed) && (res.routed.length || s.routed === null || res.alerted)) p.routed = res.routed
    if (res.track_url) p.trackUrl = res.track_url
    if (res.silent) p.silent = true
    const alerted = res.alerted || res.status === 'alerted'
    if (alerted) {
      p.phase = 'alerted'
      p.pending = null
      p.alertedAt = s.alertedAt ?? Date.now()
      p.error = null
    } else if (res.pending_alert && s.phase !== 'alerted') {
      p.phase = 'pending'
      // device clock: the server and the phone may disagree by minutes
      p.pending = s.pending ?? { deadline: Date.now() + GUARDIAN_CANCEL_S * 1000, reason_en: res.pending_alert.reason_en, reason_ur: res.pending_alert.reason_ur }
    } else if (res.pending_alert === null && s.phase === 'pending') {
      p.phase = 'monitoring'
      p.pending = null
    } else if (res.status === 'monitoring' && (s.phase === 'sending' || s.phase === 'offline')) {
      p.phase = 'monitoring'
      p.error = null
    }
    if (res.status && ENDED.includes(res.status) && s.phase !== 'ended') {
      p.phase = 'ended'
      p.pending = null
      p.endedStatus = res.status
    }
    return p
  })
  syncWatchers()
}

// ---------------------------------------------------------------- helpers

function currentLang(): Lang {
  try { return localStorage.getItem('awaaz.lang') === 'en' ? 'en' : 'ur' } catch { return 'ur' }
}

function readLocationMode(point: ReportPoint | null): LocationMode | null {
  try {
    const v = localStorage.getItem('pukaar.locmode')
    if (v === 'islamabad' || v === 'my_location') return v
  } catch { /* storage unavailable */ }
  return point ? (point.source === 'demo_pin' ? 'islamabad' : 'my_location') : null
}

/** 4xx a retry cannot fix (validation / forbidden). Network failures, 5xx and 429 are retryable. */
export function isPermanentSosError(e: unknown): boolean {
  return e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function distM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(s))
}

let authInflight: Promise<boolean> | null = null
/** the wait for someone else's sign-in happens once per page load (retries must not add it again) */
let authWaited = false

async function hasSession(): Promise<boolean> {
  try {
    const { data } = await supabase.auth.getSession()
    return Boolean(data.session)
  } catch {
    return false
  }
}

/**
 * Make sure there is an auth session (SOS works for anonymous users). False when none can be had. Concurrent callers
 * share one attempt, and an anonymous sign-in already started by the page guard is awaited first: two anonymous users
 * would split one SOS session between two owners (the second one's calls are refused).
 */
export function ensureSosAuth(): Promise<boolean> {
  authInflight ??= (async () => {
    if (await hasSession()) return true
    if (!offlineNow() && !authWaited) {
      authWaited = true
      const until = Date.now() + AUTH_WAIT_MS
      while (Date.now() < until) {
        await sleep(250)
        if (await hasSession()) return true
      }
    }
    try {
      const { error } = await supabase.auth.signInAnonymously({ options: { data: { role: 'citizen' } } })
      return !error || (await hasSession())
    } catch {
      return hasSession()
    }
  })().finally(() => { authInflight = null })
  return authInflight
}

function toPoint(p: ReportPoint | null): ActiveSos['point'] {
  return p ? { lat: p.lat, lng: p.lng, source: p.source, label: p.label, accuracy_m: p.accuracy_m } : null
}

// ---------------------------------------------------------------- panic

interface PanicArgs { id: string; trigger: SosTriggerV2; silent: boolean; reason?: string; transcript?: string }

let inflight: { id: string; p: Promise<TriggerSosResult> } | null = null
let bgRetry: { id: string; until: number; timer: ReturnType<typeof setTimeout> | null } | null = null

/** A hung request must not hold an SOS: give up on this attempt (the server call is idempotent, so a retry is safe). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

const offlineNow = () => typeof navigator !== 'undefined' && navigator.onLine === false

async function sendPanic(a: PanicArgs, attempts: number[]): Promise<SosResponse | null> {
  const s = state && state.id === a.id ? state : null
  const pt = s?.point ?? null
  let permanent = false
  for (const wait of attempts) {
    if (offlineNow()) return null // no network at all: straight to the SMS fallback
    if (wait) await sleep(wait)
    if (!(await withTimeout(ensureSosAuth(), PANIC_TIMEOUT_MS).catch(() => false))) continue
    try {
      return await withTimeout(api.sos({
        action: 'panic', session_id: a.id, trigger: a.trigger, silent: a.silent,
        ...(pt ? { lat: pt.lat, lng: pt.lng, ...(pt.accuracy_m != null ? { accuracy_m: Math.round(pt.accuracy_m) } : {}) } : {}),
        ...(a.reason ? { reason: a.reason.slice(0, 200) } : {}),
        ...(a.transcript ? { transcript: a.transcript.slice(0, 4000) } : {}),
        ...(s?.locationMode ? { location_mode: s.locationMode } : {}),
        ...(pt ? { location_source: pt.source } : {}),
      }), PANIC_TIMEOUT_MS)
    } catch (e) {
      if (isPermanentSosError(e)) { permanent = true; break }
    }
  }
  if (permanent) patchActiveSos(a.id, { error: 'server' })
  return null
}

function scheduleBackgroundRetry(a: PanicArgs) {
  if (bgRetry?.id === a.id) return
  if (bgRetry?.timer) clearTimeout(bgRetry.timer)
  bgRetry = { id: a.id, until: Date.now() + BG_RETRY_FOR_MS, timer: null }
  const run = async () => {
    if (!bgRetry || bgRetry.id !== a.id) return
    bgRetry.timer = null
    const s = state
    if (!s || s.id !== a.id || s.phase === 'alerted' || s.phase === 'ended') { bgRetry = null; return }
    const res = await sendPanic(a, [0])
    if (res) {
      bgRetry = null
      applySosResponse(a.id, res)
      patchActiveSos(a.id, (cur) => (cur.phase === 'offline' ? { phase: 'alerted', alertedAt: Date.now() } : {}))
      return
    }
    if (bgRetry && Date.now() < bgRetry.until) bgRetry.timer = setTimeout(() => { void run() }, BG_RETRY_MS)
    else bgRetry = null
  }
  const onOnline = () => { if (bgRetry?.id === a.id) { if (bgRetry.timer) clearTimeout(bgRetry.timer); void run() } }
  if (typeof window !== 'undefined') window.addEventListener('online', onOnline, { once: true })
  bgRetry.timer = setTimeout(() => { void run() }, BG_RETRY_MS)
}

/** Retry the panic now (the offline screen's "Try again"). */
export function retryActivePanic(): Promise<TriggerSosResult> | null {
  const s = state
  if (!s || s.phase !== 'offline') return null
  return triggerSosNow({ trigger: s.trigger, silent: s.silent, reason: s.reason?.en })
}

/**
 * Start (or escalate) an SOS now: police routing on the server, no AI. Never throws: when the server cannot be
 * reached the SMS fallback opens (unless silent / disguised) and `offline: true` comes back.
 */
export function triggerSosNow(o: { trigger: SosTriggerV2; silent: boolean; reason?: string; transcript?: string }): Promise<TriggerSosResult> {
  const cur = state
  // an open Guardian / SOS session on this device is escalated, never duplicated
  const reuse = cur && (cur.phase === 'monitoring' || cur.phase === 'pending' || cur.phase === 'sending' || cur.phase === 'offline' || cur.phase === 'alerted') ? cur : null
  if (inflight && reuse && inflight.id === reuse.id) return inflight.p
  const id = reuse?.id ?? newClientId()
  const p = (async (): Promise<TriggerSosResult> => {
    const silent = o.silent || Boolean(reuse?.silent) || isDisguised()
    if (reuse) {
      patchActiveSos(id, (s) => ({ silent, phase: s.phase === 'alerted' ? 'alerted' : 'sending', error: null }))
    } else {
      setActiveSos(newActiveSos({ id, kind: 'panic', trigger: o.trigger, silent, disguise: isDisguised() }))
    }
    // point: Islamabad mode = demo pin (instant); my_location = GPS (never waits more than 4 s)
    let point: ReportPoint | null = null
    if (!state?.point) {
      try { point = await getReportPointNow() } catch { point = null }
      patchActiveSos(id, { point: toPoint(point), locationMode: readLocationMode(point) })
    }
    const args: PanicArgs = { id, trigger: o.trigger, silent, reason: o.reason, transcript: o.transcript }
    const res = await sendPanic(args, PANIC_RETRY_MS)
    if (res) {
      applySosResponse(id, res)
      patchActiveSos(id, (s) => ({
        phase: s.phase === 'ended' ? 'ended' : 'alerted',
        alertedAt: s.alertedAt ?? Date.now(),
        routed: s.routed ?? res.routed ?? [],
        error: null,
      }))
      return { session_id: id, alerted: true, routed: res.routed ?? [], track_url: res.track_url ?? null, offline: false }
    }
    // ---- offline / unreachable: SMS fallback + keep trying in the background
    patchActiveSos(id, (s) => ({ phase: s.phase === 'alerted' ? 'alerted' : 'offline', error: s.error ?? 'offline' }))
    const s = state
    if (s && s.phase === 'offline' && !silent && !isDisguised() && s.point) {
      openSosSms({ lat: s.point.lat, lng: s.point.lng, trackUrl: s.trackUrl, lang: currentLang() })
    }
    scheduleBackgroundRetry(args)
    return { session_id: id, alerted: state?.phase === 'alerted', routed: state?.routed ?? [], track_url: state?.trackUrl ?? null, offline: true }
  })().finally(() => { if (inflight?.id === id) inflight = null })
  inflight = { id, p }
  return p
}

// ---------------------------------------------------------------- end / flags

/** End the open session ("I'm safe" / cancelled). Resolves after the server call (retried; never throws). */
export async function endActiveSos(outcome: 'safe' | 'cancelled'): Promise<void> {
  const s = state
  if (!s) return
  const id = s.id
  patchActiveSos(id, { phase: 'ended', pending: null, endedStatus: outcome })
  if (bgRetry?.id === id) { if (bgRetry.timer) clearTimeout(bgRetry.timer); bgRetry = null }
  syncWatchers()
  // the server may know the session even when this phone never saw the answer: always tell it (404 = nothing to end)
  for (let i = 0; i < 3; i++) {
    try {
      await api.sos({ action: 'end', session_id: id, outcome })
      return
    } catch (e) {
      if (isPermanentSosError(e)) return
      await sleep(1500 * (i + 1))
    }
  }
}

/** Forget an ended session (the SOS page's "Back"). */
export function clearEndedSos(): void {
  if (state && state.phase === 'ended') setActiveSos(null)
}

/**
 * "Can you talk safely?" — No turns the session silent. The answer goes to the server (retried, never throws), which
 * shows it live on the police dashboard and, for No, tells the police not to call this phone.
 */
export function setSafeToTalk(v: 'yes' | 'no'): void {
  const s = state
  if (!s) return
  const id = s.id
  patchActiveSos(id, { safeToTalk: v, ...(v === 'no' ? { silent: true } : {}) })
  void (async () => {
    for (let i = 0; i < 3; i++) {
      try {
        const res = await api.sos({ action: 'safe_to_talk', session_id: id, answer: v })
        applySosResponse(id, res)
        return
      } catch (e) {
        if (e instanceof ApiError && e.status === 400 && v === 'no') {
          // an older sos function without this action: at least set the silent flag
          await api.sos({ action: 'start', session_id: id, trigger: s.trigger, silent: true }).catch(() => undefined)
          return
        }
        if (isPermanentSosError(e)) return
        await sleep(1500 * (i + 1))
      }
    }
  })()
}

/** Ask the server for (or re-read) the public tracking link. */
export async function ensureTrackLink(): Promise<string | null> {
  const s = state
  if (!s) return null
  if (s.trackUrl) return s.trackUrl
  try {
    const res = await sosExtra({ action: 'track_link', session_id: s.id })
    if (res.track_url) patchActiveSos(s.id, { trackUrl: res.track_url })
    return res.track_url ?? null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- live trail + realtime

interface Tracker {
  id: string
  watchId: number | null
  tick: ReturnType<typeof setInterval> | null
  until: number
  fix: { lat: number; lng: number; accuracy: number; at: number } | null
  anchor: { lat: number; lng: number } | null
  last: { lat: number; lng: number; at: number; fixAt: number } | null
  busy: boolean
}

let tracker: Tracker | null = null
let watched: { id: string; unsub: () => void } | null = null

/** The point to report for a GPS fix: Islamabad mode replays the movement on the demo pin. */
function mapFix(s: ActiveSos, t: Tracker, f: { lat: number; lng: number }): { lat: number; lng: number } {
  if (s.point?.source !== 'demo_pin') return { lat: f.lat, lng: f.lng }
  if (!t.anchor) t.anchor = { lat: f.lat, lng: f.lng }
  const dLat = f.lat - t.anchor.lat
  const dLng = f.lng - t.anchor.lng
  const p = { lat: s.point.lat + dLat, lng: s.point.lng + dLng }
  return distM(p, s.point) > DEMO_OFFSET_MAX_M ? { lat: s.point.lat, lng: s.point.lng } : p
}

async function maybeSendLocation() {
  const t = tracker
  const s = state
  if (!t || !s || s.id !== t.id || !t.fix || t.busy) return
  if (s.phase === 'sending' || s.phase === 'offline' || s.phase === 'ended') return
  if (Date.now() > t.until) { stopTracking(); return }
  const pt = mapFix(s, t, t.fix)
  const last = t.last
  if (last) {
    if (t.fix.at === last.fixAt) return
    const since = Date.now() - last.at
    const moved = distM(last, pt)
    if (!(since >= LOC_MIN_INTERVAL_MS || (moved >= LOC_MIN_MOVE_M && since >= LOC_MOVE_RATE_MS))) return
  }
  t.busy = true
  try {
    const res = await api.sos({ action: 'location', session_id: t.id, lat: pt.lat, lng: pt.lng, accuracy_m: Math.round(t.fix.accuracy) })
    t.last = { ...pt, at: Date.now(), fixAt: t.fix.at }
    applySosResponse(t.id, res)
  } catch { /* the next fix / tick retries */ } finally {
    t.busy = false
  }
}

function startTracking(id: string) {
  if (tracker?.id === id) return
  stopTracking()
  const t: Tracker = { id, watchId: null, tick: null, until: Date.now() + TRACK_FOR_MS, fix: null, anchor: null, last: null, busy: false }
  tracker = t
  if (typeof navigator !== 'undefined' && navigator.geolocation) {
    try {
      t.watchId = navigator.geolocation.watchPosition(
        (p) => {
          t.fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: Date.now() }
          void maybeSendLocation()
        },
        () => { /* denied / unavailable: the session keeps its first point */ },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 },
      )
    } catch { t.watchId = null }
  }
  t.tick = setInterval(() => { void maybeSendLocation() }, LOC_TICK_MS)
}

function stopTracking() {
  const t = tracker
  tracker = null
  if (!t) return
  if (t.watchId !== null) { try { navigator.geolocation.clearWatch(t.watchId) } catch { /* ignore */ } }
  if (t.tick) clearInterval(t.tick)
}

function watchSession(id: string) {
  if (watched?.id === id) return
  unwatchSession()
  const ch = supabase
    .channel(`sos-active-${id}-${Math.random().toString(36).slice(2, 8)}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sos_sessions', filter: `id=eq.${id}` }, (payload) => {
      const row = payload.new as { status?: SosStatus; threat_level?: ThreatLevel; alerted_at?: string | null; threat_reason?: string | null }
      applySosResponse(id, {
        status: row.status, threat_level: row.threat_level, alerted: Boolean(row.alerted_at),
        ...(row.threat_reason && !state?.reason ? { reason_en: row.threat_reason } : {}),
      })
    })
    .subscribe((status) => {
      if (status !== 'SUBSCRIBED') return
      // changes made while this phone was away (police resolved it, Guardian promoted by the server): read once
      void (async () => {
        try {
          const { data } = await supabase.from('sos_sessions').select('status, threat_level, alerted_at').eq('id', id).maybeSingle()
          const row = data as { status?: SosStatus; threat_level?: ThreatLevel; alerted_at?: string | null } | null
          if (row && watched?.id === id) {
            applySosResponse(id, { status: row.status, threat_level: row.threat_level, alerted: Boolean(row.alerted_at) })
          }
        } catch { /* offline: realtime / the next call catches up */ }
      })()
    })
  watched = { id, unsub: () => { void supabase.removeChannel(ch) } }
}

function unwatchSession() {
  const w = watched
  watched = null
  w?.unsub()
}

/** Start / stop the trail streamer and the realtime watch to match the store. */
function syncWatchers() {
  const s = state
  const live = s && (s.phase === 'monitoring' || s.phase === 'pending' || s.phase === 'alerted')
  if (s && live) {
    startTracking(s.id)
    watchSession(s.id)
  } else {
    stopTracking()
    unwatchSession()
  }
}

let resumed = false
/** After a reload: resume the trail + realtime for an open session, and retry an unsent panic. Idempotent. */
export function resumeActiveSos(): void {
  if (resumed) return
  resumed = true
  const s = state
  if (!s) return
  if (s.phase === 'offline' && s.kind === 'panic') {
    scheduleBackgroundRetry({ id: s.id, trigger: s.trigger, silent: s.silent, reason: s.reason?.en })
  }
  syncWatchers()
}
