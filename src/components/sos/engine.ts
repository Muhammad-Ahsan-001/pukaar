// SOS page engine (docs/CONTRACT-PUKAAR.md §8.5). Owner: W7. Plain JS singletons, so a React re-mount of /sos (auth
// guard swaps, StrictMode) never restarts a countdown or the microphone.
//   countdown  hold 2 s / shake / app shortcut -> full-screen 5 s countdown (Cancel, Silent, Send now) -> triggerSosNow()
//   guardian   Guardian Listening: ~10 s chunks, local voice-activity gate (src/lib/vad.ts: quiet clips are never
//              uploaded), sos {action:'chunk'} -> server threat check; a 'high' threat opens the 10 s silent cancel
//              window (pending_alert) -> at the deadline the phone calls sos {action:'alert'} (the server also promotes an
//              overdue window on the next chunk / location / tick call). After an alert, recording continues as
//              evidence for the assigned police (the server only runs a keyword pass on alerted sessions).
import { useSyncExternalStore } from 'react'
import { getReportPointNow } from '../../hooks/useLocationMode'
import { SosRecorder, type SosChunk, type SosMicState } from '../../hooks/useSosRecorder'
import { api } from '../../lib/api'
import { sosExtra } from '../../lib/api/sos'
import type { Lang } from '../../lib/contract'
import { isDisguised, setDisguised } from '../../lib/disguise'
import { SOS_COUNTDOWN_S, type SosTrigger } from '../../lib/sos'
import {
  applySosResponse, endActiveSos, ensureSosAuth, getActiveSos, isPermanentSosError, newActiveSos, patchActiveSos, setActiveSos,
  subscribeSos, triggerSosNow,
} from '../../lib/sosDispatch'
import { supabase } from '../../lib/supabase'
import { shouldUpload } from '../../lib/vad'
import { playPrompt, stopVoice } from '../../lib/voice/player'
import { sleep, sosChunkPath, uploadSosChunk, vibrate } from './sosClient'

// ---------------------------------------------------------------- engine state (for React)

export interface Countdown { trigger: SosTrigger; silent: boolean; startedAt: number; endsAt: number }

interface EngineState {
  countdown: Countdown | null
  mic: SosMicState
  /** a recorder is attached to the active session */
  listening: boolean
}

let es: EngineState = { countdown: null, mic: 'idle', listening: false }
const listeners = new Set<() => void>()

function setEs(p: Partial<EngineState>) {
  es = { ...es, ...p }
  for (const l of Array.from(listeners)) { try { l() } catch { /* listener */ } }
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function useSosEngine(): EngineState {
  return useSyncExternalStore(subscribe, () => es, () => es)
}

// ---------------------------------------------------------------- countdown

let cdTimer: ReturnType<typeof setTimeout> | null = null
let cdTick: ReturnType<typeof setInterval> | null = null

function clearCountdownTimers() {
  if (cdTimer) clearTimeout(cdTimer)
  if (cdTick) clearInterval(cdTick)
  cdTimer = null
  cdTick = null
}

function fireCountdown() {
  const c = es.countdown
  clearCountdownTimers()
  if (!c) return
  setEs({ countdown: null })
  void triggerSosNow({ trigger: c.trigger, silent: c.silent })
}

/** Start the 5 s countdown (no-op while an SOS is already being sent / alerted). */
export function startCountdown(o: { trigger: SosTrigger; silent: boolean; lang: Lang }): void {
  const s = getActiveSos()
  if (s && (s.phase === 'alerted' || s.phase === 'sending')) return
  if (es.countdown) return
  const now = Date.now()
  setEs({ countdown: { trigger: o.trigger, silent: o.silent, startedAt: now, endsAt: now + SOS_COUNTDOWN_S * 1000 } })
  clearCountdownTimers()
  cdTimer = setTimeout(fireCountdown, SOS_COUNTDOWN_S * 1000)
  cdTick = setInterval(() => {
    if (es.countdown && !es.countdown.silent && !isDisguised()) vibrate(60)
  }, 1000)
  if (!o.silent && !isDisguised()) {
    vibrate(80)
    void playPrompt('sosCountdown', o.lang)
  }
}

export function cancelCountdown(): void {
  clearCountdownTimers()
  if (es.countdown) {
    setEs({ countdown: null })
    stopVoice()
  }
}

/** "Send now": skip the rest of the countdown. */
export function sendCountdownNow(): void {
  if (!es.countdown) return
  stopVoice()
  fireCountdown()
}

export function setCountdownSilent(on: boolean): void {
  if (!es.countdown) return
  setEs({ countdown: { ...es.countdown, silent: on } })
  if (on) stopVoice()
}

// ---------------------------------------------------------------- guardian / evidence recording

interface Guardian {
  id: string
  rec: SosRecorder
  queue: Promise<void>
  waiting: { seq: number; path: string; tries: number }[]
  vadSkipped: number
  started: boolean
  startInflight: Promise<boolean> | null
  unsubMic: () => void
}

let g: Guardian | null = null
let alertTimer: { id: string; t: ReturnType<typeof setTimeout> } | null = null
let alertBusy = false
const START_RETRY_MS = [0, 1500, 4000]
const CHUNK_MAX_TRIES = 3

/** Create the server session for Guardian once (idempotent on the server). */
function ensureGuardianStarted(cur: Guardian): Promise<boolean> {
  if (cur.started) return Promise.resolve(true)
  if (cur.startInflight) return cur.startInflight
  const p = (async () => {
    for (const wait of START_RETRY_MS) {
      if (wait) await sleep(wait)
      const s = getActiveSos()
      if (!s || s.id !== cur.id || s.phase === 'ended') return false
      if (!(await ensureSosAuth())) continue
      try {
        const res = await api.sos({
          action: 'start', session_id: s.id, trigger: s.trigger, silent: s.silent, disguise: s.disguise || isDisguised(),
          ...(s.locationMode ? { location_mode: s.locationMode } : {}),
          ...(s.point ? { lat: s.point.lat, lng: s.point.lng, ...(s.point.accuracy_m != null ? { accuracy_m: Math.round(s.point.accuracy_m) } : {}) } : {}),
        })
        cur.started = true
        applySosResponse(s.id, res)
        patchActiveSos(s.id, { error: null })
        return true
      } catch (e) {
        if (isPermanentSosError(e)) break
      }
    }
    const s = getActiveSos()
    if (s && s.id === cur.id) patchActiveSos(s.id, { error: 'offline' })
    return false
  })().finally(() => { cur.startInflight = null })
  cur.startInflight = p
  return p
}

/** Register uploaded chunks in order; stops at the first failure (retried with the next chunk). */
async function flushChunks(cur: Guardian) {
  if (!cur.waiting.length) return
  if (!(await ensureGuardianStarted(cur))) return
  while (cur.waiting.length) {
    const c = cur.waiting[0]
    const s = getActiveSos()
    if (!s || s.id !== cur.id) return
    const skipped = cur.vadSkipped
    try {
      const res = await api.sos({
        action: 'chunk', session_id: cur.id, seq: c.seq, audio_path: c.path,
        ...(skipped ? { vad_skipped: skipped } : {}),
      })
      cur.waiting.shift()
      cur.vadSkipped -= skipped
      applySosResponse(cur.id, res)
      patchActiveSos(cur.id, (st) => ({ clipsSent: st.clipsSent + 1, error: null }))
    } catch (e) {
      c.tries += 1
      const permanent = isPermanentSosError(e)
      if (permanent || c.tries >= CHUNK_MAX_TRIES) cur.waiting.shift()
      if (!permanent) patchActiveSos(cur.id, { error: 'offline' })
      return
    }
  }
}

function onChunk(cur: Guardian, chunk: SosChunk) {
  patchActiveSos(cur.id, { nextSeq: cur.rec.nextSeq })
  // local voice-activity gate: quiet clips never leave the phone
  if (!shouldUpload(chunk.vad)) {
    cur.vadSkipped += 1
    patchActiveSos(cur.id, (st) => ({ clipsSkipped: st.clipsSkipped + 1 }))
    return
  }
  cur.queue = cur.queue.then(async () => {
    const s = getActiveSos()
    if (!s || s.id !== cur.id || s.phase === 'ended') return
    const { data } = await supabase.auth.getSession()
    const uid = data.session?.user.id
    if (!uid) { await ensureGuardianStarted(cur); return }
    const path = sosChunkPath(uid, cur.id, chunk.seq, chunk.mime)
    if (await uploadSosChunk(path, chunk.blob, chunk.mime)) cur.waiting.push({ seq: chunk.seq, path, tries: 0 })
    else patchActiveSos(cur.id, { error: 'offline' })
    await flushChunks(cur)
  }).catch(() => undefined)
}

function attachRecorder(id: string, seqStart: number): Guardian {
  const holder: { g: Guardian | null } = { g: null }
  const rec = new SosRecorder({ onChunk: (c) => { if (holder.g) onChunk(holder.g, c) }, seqStart })
  const unsubMic = rec.subscribe(() => setEs({ mic: rec.state }))
  const cur: Guardian = { id, rec, queue: Promise.resolve(), waiting: [], vadSkipped: 0, started: false, startInflight: null, unsubMic }
  holder.g = cur
  g = cur
  setEs({ listening: true, mic: rec.state })
  void rec.start()
  return cur
}

/**
 * Start Guardian Listening (new session, trigger 'guardian'), or attach the microphone to the open SOS session as
 * evidence. Resolves once the session start was attempted.
 */
export async function startListening(o: { silent: boolean; disguise?: boolean }): Promise<void> {
  const open = getActiveSos()
  if (g && open && g.id === open.id && open.phase !== 'ended') {
    if (es.mic !== 'recording' && es.mic !== 'starting') void g.rec.start()
    return
  }
  stopRecorderOnly()
  if (open && open.phase !== 'ended') {
    // evidence for an open SOS (or a Guardian session resumed after a reload)
    const cur = attachRecorder(open.id, open.nextSeq)
    cur.started = open.phase !== 'sending' && open.phase !== 'offline'
    if (!cur.started) void ensureGuardianStarted(cur)
    return
  }
  const s = newActiveSos({ kind: 'guardian', trigger: 'guardian', silent: o.silent, disguise: o.disguise, phase: 'sending' })
  setActiveSos(s)
  const cur = attachRecorder(s.id, 0)
  try {
    const p = await getReportPointNow()
    patchActiveSos(s.id, {
      point: { lat: p.lat, lng: p.lng, source: p.source, label: p.label, accuracy_m: p.accuracy_m },
      locationMode: readMode(p.source),
    })
  } catch { /* no point yet: the server uses the trail / city centre */ }
  await ensureGuardianStarted(cur)
}

function readMode(source: string): 'islamabad' | 'my_location' {
  try {
    const v = localStorage.getItem('pukaar.locmode')
    if (v === 'islamabad' || v === 'my_location') return v
  } catch { /* storage unavailable */ }
  return source === 'demo_pin' ? 'islamabad' : 'my_location'
}

/** Re-open the microphone after "mic off" / an error. */
export function retryMic(): void {
  if (g) void g.rec.start()
}

/** Current input level 0..1 (for the listening ring). */
export function readMicLevel(): number {
  return g ? g.rec.readLevel() : 0
}

function stopRecorderOnly(flush = false) {
  const cur = g
  g = null
  if (!cur) return
  cur.unsubMic()
  void cur.rec.stop({ flush })
  setEs({ listening: false, mic: 'stopped' })
}

/**
 * Stop Guardian. A session that never alerted ends ('cancelled' when stopped within 15 s, else 'safe'); an alerted
 * one stays open for police and only the microphone stops.
 */
export async function stopListening(): Promise<void> {
  const s = getActiveSos()
  const alerted = Boolean(s && (s.phase === 'alerted' || s.alertedAt))
  stopRecorderOnly(alerted)
  if (s && !alerted && s.phase !== 'ended') await endActiveSos(Date.now() - s.startedAt < 15_000 ? 'cancelled' : 'safe')
}

/** "I'm safe": stop everything and end the session. */
export async function finishSos(): Promise<void> {
  cancelCountdown()
  const s = getActiveSos()
  const alerted = Boolean(s && (s.phase === 'alerted' || s.alertedAt))
  stopRecorderOnly(alerted)
  if (s && s.phase !== 'ended') await endActiveSos(alerted || Date.now() - s.startedAt >= 15_000 ? 'safe' : 'cancelled')
}

/** The user cancelled inside the 10 s window. */
export async function cancelPendingAlert(): Promise<void> {
  const s = getActiveSos()
  if (!s || s.phase !== 'pending') return
  if (alertTimer?.id === s.id) { clearTimeout(alertTimer.t); alertTimer = null }
  patchActiveSos(s.id, { phase: 'monitoring', pending: null, threat: 'possible' })
  for (let i = 0; i < 3; i++) {
    try {
      const res = await sosExtra({ action: 'cancel_pending', session_id: s.id })
      applySosResponse(s.id, res)
      return
    } catch (e) {
      if (isPermanentSosError(e)) return
      await sleep(1000 * (i + 1))
    }
  }
}

/**
 * Deadline of the silent window reached: alert police (the server uses the pending Guardian reason). After a few
 * failed tries (or with no network) it hands over to triggerSosNow, which keeps retrying in the background and opens
 * the SMS fallback unless the SOS is silent / disguised.
 */
async function fireGuardianAlert(id: string) {
  if (alertBusy) return
  alertBusy = true
  try {
    for (let i = 0; i < 3; i++) {
      const s = getActiveSos()
      if (!s || s.id !== id || s.phase !== 'pending') return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break
      try {
        const res = await api.sos({
          action: 'alert', session_id: id,
          ...(s.point ? { lat: s.point.lat, lng: s.point.lng } : {}),
        })
        applySosResponse(id, res)
        return
      } catch (e) {
        if (isPermanentSosError(e)) return
        await sleep(1500 * (i + 1))
      }
    }
    const s = getActiveSos()
    if (s && s.id === id && s.phase === 'pending') {
      void triggerSosNow({ trigger: 'guardian', silent: s.silent, reason: s.pending?.reason_en })
    }
  } finally {
    alertBusy = false
  }
}

// keep the deadline timer and the recorder in step with the store (also once at load: a window persisted by a reload)
function syncEngine() {
  const s = getActiveSos()
  if (s && s.phase === 'pending' && s.pending) {
    if (!alertTimer || alertTimer.id !== s.id) {
      const wait = Math.max(0, s.pending.deadline - Date.now())
      alertTimer = { id: s.id, t: setTimeout(() => { alertTimer = null; void fireGuardianAlert(s.id) }, wait) }
    }
  } else if (alertTimer && (!s || s.id !== alertTimer.id || s.phase !== 'pending')) {
    clearTimeout(alertTimer.t)
    alertTimer = null
  }
  if (g && (!s || s.id !== g.id || s.phase === 'ended')) stopRecorderOnly(false)
}
subscribeSos(syncEngine)
syncEngine()

// ---------------------------------------------------------------- page attachment

let pages = 0
let detachTimer: ReturnType<typeof setTimeout> | null = null

/**
 * The SOS page registers itself while mounted. Leaving the page for good (no re-mount within 1.5 s) stops a Guardian
 * session that has not alerted, and cancels a running countdown. An alerted session stays open (trail keeps streaming).
 */
export function attachSosPage(): () => void {
  pages += 1
  if (detachTimer) { clearTimeout(detachTimer); detachTimer = null }
  return () => {
    pages -= 1
    if (pages > 0) return
    detachTimer = setTimeout(() => {
      detachTimer = null
      if (pages > 0) return
      cancelCountdown()
      setDisguised(false)
      const s = getActiveSos()
      if (g && s && s.kind === 'guardian' && s.phase !== 'alerted' && !s.alertedAt) void stopListening()
      else stopRecorderOnly(true)
    }, 1500)
  }
}
