// Hamdard conversation engine: realtime / turn / text (docs/CONTRACT-PUKAAR.md §5.1–5.3, §6.3). Owner: W3.
//
// Mode choice (§5.1): realtime by default; turn when the network is 2G / Data Saver, low-data mode is on, the mint
// fails with anything except ai_quota, or WebRTC does not connect within 8 s; text when the user picks the keyboard,
// the mic is denied, or silent mode is on. A mid-session failure (channel closed, fatal error, two failed responses)
// switches to turn mode with the SAME conversation_id (the server keeps all state). ai_quota anywhere stops the AI
// modes and the page offers the direct report form + emergency call buttons.
//
// Safety net (§5.1): while the conversation has no report yet, every completed user transcript is appended to the
// server immediately, so the server's keyword rules can dispatch a critical report even before the model calls a tool.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError } from '../lib/api'
import { hamdard, mintRealtime } from '../lib/api/hamdard'
import { friendlyAiError, isAiQuota } from '../lib/aiErrors'
import { CATEGORY_META, MODULE_META } from '../lib/categories'
import type {
  ActionCard, ActionStatus, ClientAction, ConversationMode, ConversationTurn, HamdardTurnResponse, PlaybookKey,
  QuickReplyChip, SpokenLang, ToolName, ToolUi,
} from '../lib/contract'
import { isDisguised, onDisguiseChange } from '../lib/disguise'
import { RealtimeConnection, isMicDenied, openMic, type RealtimeHandlers, type RealtimeStatus } from '../lib/hamdard/realtime'
import {
  chipsForSlot, confirmChips, isToolName, nextSlotFromOutput, routeToolCall, sosDispatchSafe, stringField,
  type LocationConfirmUi, type LocationResult, type RoutedTool, type ToolRouterDeps,
} from '../lib/hamdard/toolRouter'
import { fetchStatus, sendTurn, speakLine, uploadTurnAudio, type TurnInput } from '../lib/hamdard/turnClient'
import { canUseRealtime, isWeakNetwork, preferredVoice, readLowData } from '../lib/hamdard/voices'
import { useI18n } from '../lib/i18n'
import { newClientId } from '../lib/media'
import { supabase } from '../lib/supabase'
import { buzz, playPrompt, playUrl, stopVoice } from '../lib/voice/player'
import { useAuth } from './useAuth'
import { useLocationMode } from './useLocationMode'
import { classifyTake, useRecorder } from './useRecorder'

export type HamdardStatus = 'connecting' | 'listening' | 'thinking' | 'speaking' | 'idle' | 'error'

/** Short transient hints the page shows under the controls. */
export type HamdardNotice =
  | 'micDenied' | 'micUnavailable' | 'weakNetwork' | 'fellBack' | 'noSpeech' | 'turnFailed' | 'uploadFailed' | 'offline'

export type { LocationResult } from '../lib/hamdard/toolRouter'

export interface HamdardSession {
  status: HamdardStatus
  mode: ConversationMode
  turns: ConversationTurn[]
  partial: { user: string; hamdard: string }
  ui: ToolUi[]
  quickReplies: QuickReplyChip[]
  silent: boolean
  start(): Promise<void>
  stop(): void
  sendText(t: string): void
  sendQuickReply(c: QuickReplyChip): void
  switchMode(m: ConversationMode): void
  // ---- additions (W3; optional for other callers)
  conversationId: string
  reportId: string | null
  clusterId: string | null
  stage: HamdardTurnResponse['stage'] | null
  error: { title: string; body: string; isQuota: boolean } | null
  notice: HamdardNotice | null
  /** mic level 0..1 while recording in turn mode (for the orb) */
  level: number
  started: boolean
  micMuted: boolean
  /** app-relative links Hamdard offered (ClientAction 'open'), e.g. '/qatra/<id>' */
  links: string[]
  /** realtime: mute / unmute the mic; turn: start listening, or send what was said */
  toggleMic(): void
  /** answer of the LocationConfirmCard for this call_id */
  resolveLocation(callId: string, r: LocationResult): void
  /** re-send the last turn that failed */
  retry(): void
  dismissNotice(): void
}

type Opts = { mode?: ConversationMode; categoryHint?: PlaybookKey | null; reportId?: string | null }

const ANNOUNCE: ReadonlySet<ActionStatus> = new Set<ActionStatus>(['acknowledged', 'en_route', 'on_scene', 'resolved', 'declined', 'escalated'])
// No `\b` here: JS word boundaries are ASCII-only, so `ہاں\b` never matches Urdu script. End = space, punctuation or end.
const YES_RE = /^\s*(haan|han|haa|ji|jee|g|yes|yeah|ok|okay|theek|thik|bilkul|sahi|durust|ہاں|ہان|جی|ٹھیک|بالکل|صحیح|درست)(?=$|[\s,.!?،۔؟])/i
const STATUS_POLL_MS = 20_000
const TURN_MAX_MS = 30_000
const END_SILENCE_MS = 1400
const NOTHING_SAID_MS = 8000

function nowIso(): string {
  return new Date().toISOString()
}

function scriptLang(text: string): SpokenLang | undefined {
  if (/[؀-ۿ]/.test(text)) return 'ur'
  return undefined
}

/** Merge new ToolUi items into the current list: one attributes card, one action-card list, one card per request. */
export function mergeUi(prev: ToolUi[], incoming: ToolUi[]): ToolUi[] {
  const next = prev.slice()
  for (const item of incoming) {
    switch (item.type) {
      case 'attributes': {
        const i = next.findIndex((x) => x.type === 'attributes')
        if (i < 0) { next.push(item); break }
        const cur = next[i] as Extract<ToolUi, { type: 'attributes' }>
        const byKey = new Map(cur.attributes.map((a) => [a.key, a]))
        for (const a of item.attributes) byKey.set(a.key, a)
        next[i] = { type: 'attributes', report_id: item.report_id ?? cur.report_id, attributes: [...byKey.values()] }
        break
      }
      case 'action_cards': {
        const i = next.findIndex((x) => x.type === 'action_cards')
        if (i < 0) { next.push(item); break }
        const cur = next[i] as Extract<ToolUi, { type: 'action_cards' }>
        const byId = new Map(cur.cards.map((c) => [c.id, c]))
        for (const c of item.cards) byId.set(c.id, { ...byId.get(c.id), ...c })
        next[i] = { type: 'action_cards', report_id: item.report_id ?? cur.report_id, cluster_id: item.cluster_id ?? cur.cluster_id, cards: [...byId.values()] }
        break
      }
      case 'location_confirm': {
        const i = next.findIndex((x) => x.type === 'location_confirm' && x.call_id === item.call_id)
        if (i < 0) next.push(item)
        else next[i] = item
        break
      }
      case 'confirm_summary':
      case 'sos_started': {
        const i = next.findIndex((x) => x.type === item.type)
        if (i < 0) next.push(item)
        else next[i] = item
        break
      }
      case 'blood_request':
      case 'medicine_request': {
        const i = next.findIndex((x) => x.type === item.type && x.request_id === item.request_id)
        if (i < 0) next.push(item)
        else next[i] = item
        break
      }
      case 'emergency_calls': {
        const i = next.findIndex((x) => x.type === 'emergency_calls')
        if (i < 0) { next.push(item); break }
        const cur = next[i] as Extract<ToolUi, { type: 'emergency_calls' }>
        next[i] = { type: 'emergency_calls', numbers: [...new Set([...cur.numbers, ...item.numbers])] }
        break
      }
      case 'silent_mode':
        break
    }
  }
  return next
}

export function useHamdardSession(o: Opts): HamdardSession {
  const { lang, t, pick } = useI18n()
  const loc = useLocationMode()
  const { user, profile } = useAuth()
  // the 30 s cap (noisy place, the end-of-speech detector never fires) still sends what was said
  const rec = useRecorder({ maxMs: TURN_MAX_MS, onAutoStop: (r) => { void impl.current.onAutoStop(r) } })

  const [mode, setModeState] = useState<ConversationMode>(o.mode ?? 'realtime')
  const [status, setStatusState] = useState<HamdardStatus>('idle')
  const [turns, setTurns] = useState<ConversationTurn[]>([])
  const [partial, setPartial] = useState({ user: '', hamdard: '' })
  const [ui, setUi] = useState<ToolUi[]>([])
  const [quickReplies, setQuickReplies] = useState<QuickReplyChip[]>([])
  const [silent, setSilentState] = useState(false)
  const [error, setError] = useState<HamdardSession['error']>(null)
  const [notice, setNotice] = useState<HamdardNotice | null>(null)
  const [reportId, setReportId] = useState<string | null>(o.reportId ?? null)
  const [clusterId, setClusterId] = useState<string | null>(null)
  const [stage, setStage] = useState<HamdardTurnResponse['stage'] | null>(null)
  const [started, setStarted] = useState(false)
  const [micMuted, setMicMuted] = useState(false)
  const [links, setLinks] = useState<string[]>([])

  // ---- mirrors for async code (always the newest value)
  const convId = useRef(newClientId())
  const modeRef = useRef(mode)
  const statusRef = useRef(status)
  const silentRef = useRef(false)
  const reportIdRef = useRef<string | null>(o.reportId ?? null)
  const clusterIdRef = useRef<string | null>(null)
  const followupRef = useRef<string | null>(o.reportId ?? null)
  const categoryRef = useRef<PlaybookKey | null>(o.categoryHint ?? null)
  const langRef = useRef(lang)
  const tRef = useRef(t)
  const ctxRef = useRef(loc.clientContext)
  const gpsRef = useRef<{ lat: number; lng: number } | null>(loc.gps ? { lat: loc.gps.lat, lng: loc.gps.lng } : null)
  const voiceRef = useRef(preferredVoice(profile?.hamdard_voice))
  langRef.current = lang
  tRef.current = t
  ctxRef.current = loc.clientContext
  gpsRef.current = loc.gps ? { lat: loc.gps.lat, lng: loc.gps.lng } : null
  voiceRef.current = preferredVoice(profile?.hamdard_voice)

  const gen = useRef(0)
  const conn = useRef<RealtimeConnection | null>(null)
  const pendingTools = useRef<Promise<RoutedTool>[]>([])
  const toolChain = useRef<Promise<unknown>>(Promise.resolve())
  const toolsRunning = useRef(0)
  const rtStatus = useRef<RealtimeStatus>('idle')
  const failures = useRef(0)
  const appendQueue = useRef<ConversationTurn[]>([])
  const interacted = useRef(false)
  const ended = useRef(false)
  const startedRef = useRef(false)
  const locResolvers = useRef(new Map<string, (r: LocationResult) => void>())
  const pendingLoc = useRef(new Map<string, LocationConfirmUi>())
  /** turn/text: cards opened with the confirm-once summary (closed locally when the server already submitted) */
  const confirmCards = useRef(new Set<string>())
  /** client SOS requests already run in this conversation (the same call_id never starts twice) */
  const sosCalls = useRef(new Set<string>())
  const cardStatus = useRef(new Map<string, ActionStatus>())
  const audioN = useRef(0)
  const busy = useRef(false)
  const finishing = useRef(false)
  const wantListen = useRef(false)
  const lastInput = useRef<TurnInput | null>(null)
  /** the first Hamdard line was shown (or the follow-up question requested) for this conversation */
  const greeted = useRef(false)
  const voicedRef = useRef(0)
  const recStateRef = useRef(rec.state)
  voicedRef.current = rec.voicedMs
  recStateRef.current = rec.state

  // ------------------------------------------------------------------------------------------- implementation
  // Recreated every render so every call sees the newest closures; anything read after an await comes from a ref.
  const impl = useRef(null as unknown as ReturnType<typeof makeImpl>)
  function makeImpl() {
    const setStatus = (s: HamdardStatus) => { statusRef.current = s; setStatusState(s) }
    const setMode = (m: ConversationMode) => { modeRef.current = m; setModeState(m) }
    const context = () => ctxRef.current(langRef.current)

    const upsertTurn = (turn: ConversationTurn) => setTurns((prev) => {
      const i = prev.findIndex((x) => x.id === turn.id)
      if (i < 0) return [...prev, turn]
      const next = prev.slice()
      next[i] = { ...prev[i], ...turn, at: prev[i].at }
      return next
    })
    const removeTurn = (id: string) => setTurns((prev) => prev.filter((x) => x.id !== id))
    const addTurn = (role: ConversationTurn['role'], text: string, extra?: Partial<ConversationTurn>): ConversationTurn => {
      const turn: ConversationTurn = { id: newClientId(), role, text, at: nowIso(), ...extra }
      upsertTurn(turn)
      return turn
    }

    const greetingText = () => {
      const c = categoryRef.current
      if (!c) return tRef.current('hamdard.greet')
      const meta = c in CATEGORY_META ? CATEGORY_META[c as keyof typeof CATEGORY_META]
        : c === 'blood' ? MODULE_META.blood : c === 'medicine' ? MODULE_META.medicine : MODULE_META.sos
      return tRef.current('hamdard.greetCategory', { category: pick(meta.en, meta.ur) })
    }

    // ---------------------------------------------------------------- server transcript (realtime only)
    const flushAppend = () => {
      const batch = appendQueue.current.splice(0)
      if (!batch.length) return
      const conversation = convId.current
      void hamdard({ action: 'append', conversation_id: conversation, turns: batch }).then((res) => {
        // the server's keyword safety net may have dispatched a critical report from these words (§5.1)
        const r = res as { report_id?: unknown; dispatched?: unknown } | null
        if (conversation !== convId.current || !r || typeof r.report_id !== 'string' || !r.report_id) return
        impl.current.noteReport(r.report_id)
        if (r.dispatched === true) setStage('dispatched')
      }, () => {
        // keep them for the next flush (bounded): the safety net still sees the user's words later
        appendQueue.current = [...batch, ...appendQueue.current].slice(-30)
      })
    }
    const completeTurn = (turn: ConversationTurn) => {
      interacted.current = true
      if (modeRef.current !== 'realtime') return // turn / text: the server stores the transcript itself
      appendQueue.current.push(turn)
      if (turn.role === 'user' && !reportIdRef.current) flushAppend() // §5.1 safety net: immediately
      else if (appendQueue.current.length >= 5) flushAppend()
    }

    // ---------------------------------------------------------------- shared state helpers
    const noteReport = (rid: string | null | undefined, cid?: string | null) => {
      if (rid && rid !== reportIdRef.current) {
        reportIdRef.current = rid
        setReportId(rid)
        flushAppend()
      }
      if (cid && cid !== clusterIdRef.current) {
        clusterIdRef.current = cid
        setClusterId(cid)
      }
    }

    const noteCards = (cards: ActionCard[], announce: boolean) => {
      for (const c of cards) {
        if (!c || typeof c.id !== 'string') continue
        const prev = cardStatus.current.get(c.id)
        cardStatus.current.set(c.id, c.status)
        if (announce && prev && prev !== c.status && ANNOUNCE.has(c.status)) announceCard(c)
      }
    }

    const statusLine = (c: ActionCard) => {
      const title = langRef.current === 'ur' ? (c.title_ur || c.title_en) : (c.title_en || c.title_ur)
      const org = title.split(/\s+[—–-]\s+/)[0] || title
      return tRef.current(`hamdard.say_${c.status}`, { org })
    }

    /** §2.7: status changes are spoken aloud ("Rescue 1122 raste mein hai"). */
    const announceCard = (c: ActionCard) => {
      const line = statusLine(c)
      if (!isDisguised()) buzz([30, 60, 30])
      const rc = conn.current
      if (modeRef.current === 'realtime' && rc?.isOpen) {
        const detail = c.detail_en ? `, ${c.detail_en}` : ''
        rc.sendSystemText(`Status update for the user: ${c.title_en}${detail}. Tell them briefly in their language.`)
        return
      }
      addTurn('hamdard', line)
      if (modeRef.current === 'turn' && !silentRef.current && !isDisguised() && statusRef.current !== 'listening') {
        void speakLine(line, langRef.current)
      }
    }

    const applySilent = (on: boolean) => {
      if (silentRef.current === on) return
      silentRef.current = on
      setSilentState(on)
      stopVoice()
      conn.current?.setSilent(on)
      if (on && modeRef.current === 'turn') {
        wantListen.current = false
        rec.reset()
        setMode('text')
        setStatus('idle')
      }
    }

    const applyUi = (items: ToolUi[]) => {
      if (!items.length) return
      for (const it of items) {
        if (it.type === 'silent_mode') applySilent(it.on)
        else if (it.type === 'action_cards') { noteReport(it.report_id, it.cluster_id); noteCards(it.cards, false) }
        else if (it.type === 'attributes') noteReport(it.report_id)
      }
      setUi((prev) => mergeUi(prev, items))
    }

    const removeUi = (type: ToolUi['type']) => setUi((prev) => prev.filter((u) => u.type !== type))

    const closeConn = () => {
      const c = conn.current
      conn.current = null
      pendingTools.current = []
      toolChain.current = Promise.resolve()
      toolsRunning.current = 0
      c?.close()
    }

    const quotaStop = (e: unknown) => {
      gen.current++
      wantListen.current = false
      closeConn()
      rec.reset()
      stopVoice()
      setError(friendlyAiError(e, langRef.current))
      setQuickReplies([])
      setStatus('error')
    }

    const quotaError = () => new ApiError('ai_quota', 503, 'ai_quota')

    // ---------------------------------------------------------------- location card
    const askLocation = (req: LocationConfirmUi): Promise<LocationResult> => new Promise<LocationResult>((resolve) => {
      const existing = locResolvers.current.get(req.call_id)
      if (existing) existing({ confirmed: false, lat: req.lat, lng: req.lng, label: req.label, moved: false, timeout: true })
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (r: LocationResult) => {
        if (timer) clearTimeout(timer)
        if (locResolvers.current.get(req.call_id) !== finish) return
        locResolvers.current.delete(req.call_id)
        pendingLoc.current.delete(req.call_id)
        confirmCards.current.delete(req.call_id)
        setUi((prev) => prev.filter((u) => !(u.type === 'location_confirm' && u.call_id === req.call_id)))
        resolve(r)
      }
      // the card has its own 60 s timeout; this is only a safety net if it never rendered
      timer = setTimeout(() => finish({ confirmed: false, lat: req.lat, lng: req.lng, label: req.label, moved: false, timeout: true }), 75_000)
      locResolvers.current.set(req.call_id, finish)
      pendingLoc.current.set(req.call_id, req)
      setQuickReplies([])
      wantListen.current = false
      if (modeRef.current === 'turn' && recStateRef.current === 'recording') rec.reset()
      setUi((prev) => mergeUi(prev, [req]))
      if (!isDisguised()) buzz(20)
    })

    /** Close a card without answering it (the server already moved on); afterLocation sends nothing for it. */
    const dismissLocation = (callId: string) => {
      const req = pendingLoc.current.get(callId)
      const fn = locResolvers.current.get(callId)
      confirmCards.current.delete(callId)
      if (fn) fn({ confirmed: false, lat: req?.lat ?? 0, lng: req?.lng ?? 0, label: req?.label ?? '', moved: false, timeout: false, dismissed: true })
    }

    /**
     * "Haan" said (or typed) while exactly one "Is this the right place?" card is open confirms it. A "which place?"
     * (gps_conflict) or "put the pin" (no_location) card needs a tap: "haan" does not answer those.
     */
    const answerLocationByWords = (text: string): boolean => {
      if (pendingLoc.current.size !== 1 || text.trim().split(/\s+/).length > 5 || !YES_RE.test(text)) return false
      const [req] = Array.from(pendingLoc.current.values())
      if (req.reason !== 'confirm_geocode') return false
      const fn = locResolvers.current.get(req.call_id)
      if (!fn) return false
      fn({ confirmed: true, lat: req.lat, lng: req.lng, label: req.label, moved: false, timeout: false })
      return true
    }

    // ---------------------------------------------------------------- realtime
    const refreshRtStatus = () => {
      if (modeRef.current !== 'realtime' || !conn.current) return
      const s = rtStatus.current
      setStatus(s === 'idle' && toolsRunning.current > 0 ? 'thinking' : s)
    }

    const routerDeps: ToolRouterDeps = {
      conversationId: () => convId.current,
      context: () => impl.current.context(),
      askLocation: (req) => impl.current.askLocation(req),
      onUi: (items) => impl.current.applyUi(items),
      onSilent: (on) => impl.current.applySilent(on),
      gpsPoint: () => gpsRef.current,
      gpsLabel: () => tRef.current('hamdard.locMyGps'),
    }

    const applyToolResult = (r: RoutedTool) => {
      if (r.quota) { quotaStop(quotaError()); return }
      const out = r.output
      noteReport(stringField(out, 'report_id'), stringField(out, 'cluster_id'))
      // realtime location cards come only from the confirm_location call itself (with a resolver)
      applyUi(r.ui.filter((u) => u.type !== 'location_confirm'))
      if (r.name === 'start_report' && out.dispatched === true) setStage('dispatched')
      if (r.name === 'submit_report' && r.ok) {
        setStage('submitted')
        setQuickReplies([])
        removeUi('confirm_summary')
      } else if (r.ui.some((u) => u.type === 'confirm_summary')) {
        setQuickReplies(confirmChips())
      } else if (r.name === 'start_report' || r.name === 'set_attribute') {
        const next = nextSlotFromOutput(out)
        setQuickReplies(next ? chipsForSlot(next) : [])
      }
      if (isToolName(r.name) && r.name !== 'set_attribute') {
        const turn: ConversationTurn = { id: `tool-${r.call_id}`, role: 'tool', text: r.name, at: nowIso(), tool: { name: r.name as ToolName, call_id: r.call_id, ok: r.ok } }
        upsertTurn(turn)
        completeTurn(turn)
      }
    }

    const fallbackToTurn = (reason: string, autoListen: boolean) => {
      const hadSession = Boolean(conn.current)
      closeConn()
      setPartial({ user: '', hamdard: '' })
      if (hadSession || interacted.current) {
        appendQueue.current.push({ id: newClientId(), role: 'system', text: `mode_fallback realtime->turn: ${reason}`, at: nowIso() })
        flushAppend()
        // §4.3 HamdardEndRequest reason 'fallback': the server keeps the conversation open, sets mode 'turn' and traces
        // orchestrator.mode_fallback (the same conversation_id continues turn by turn)
        void hamdard({ action: 'end', conversation_id: convId.current, reason: 'fallback' }).catch(() => undefined)
      }
      setNotice(reason === 'weak_network' ? 'weakNetwork' : navigator.onLine === false ? 'offline' : 'fellBack')
      if (silentRef.current) { setMode('text'); setStatus('idle'); return }
      setMode('turn')
      setStatus('idle')
      if (autoListen) void startTurn()
    }

    const startRealtime = async () => {
      const my = ++gen.current
      setMode('realtime')
      setStatus('connecting')
      if (!canUseRealtime()) { fallbackToTurn('no_webrtc', true); return }
      if (isWeakNetwork() || readLowData()) { fallbackToTurn('weak_network', true); return }
      const micP = openMic()
      const mintP = mintRealtime({
        conversation_id: convId.current, ui_language: langRef.current, voice: voiceRef.current, context: context(),
        category_hint: categoryRef.current, resume_report_id: reportIdRef.current,
      })
      micP.catch(() => undefined)
      mintP.catch(() => undefined)
      let stream: MediaStream
      try {
        stream = await micP
      } catch (e) {
        if (my !== gen.current) return
        setNotice(isMicDenied(e) ? 'micDenied' : 'micUnavailable')
        enterText()
        return
      }
      const release = () => stream.getTracks().forEach((tr) => tr.stop())
      if (my !== gen.current) { release(); return }
      let mint: Awaited<typeof mintP>
      try {
        mint = await mintP
      } catch (e) {
        release()
        if (my !== gen.current) return
        if (isAiQuota(e)) { quotaStop(e); return }
        fallbackToTurn('mint_failed', true)
        return
      }
      if (my !== gen.current) { release(); return }
      if (mint.conversation_id) convId.current = mint.conversation_id
      // contract: the secret's `value` string; tolerate the raw {value} object too
      const rawSecret = mint.client_secret as unknown
      const secret = typeof rawSecret === 'string' ? rawSecret
        : rawSecret && typeof rawSecret === 'object' && typeof (rawSecret as { value?: unknown }).value === 'string' ? (rawSecret as { value: string }).value : ''
      if (!secret) { release(); fallbackToTurn('mint_failed', true); return }
      try {
        const c = await RealtimeConnection.connect({
          secret,
          callsUrl: mint.calls_url || 'https://api.openai.com/v1/realtime/calls',
          stream,
          handlers,
          timeoutMs: 8000,
          muted: isDisguised(),
        })
        if (my !== gen.current) { c.close(); return }
        conn.current = c
        greeted.current = true // Hamdard greets in the live session; a later fallback must not greet again
        failures.current = 0
        rtStatus.current = 'idle'
        setMicMuted(false)
        setStatus('idle')
        if (silentRef.current) c.setSilent(true)
        c.requestResponse() // Hamdard greets first
      } catch {
        if (my !== gen.current) return
        fallbackToTurn('connect_failed', true)
      }
    }

    // ---------------------------------------------------------------- turn / text
    const handleTurnError = (e: unknown, input: TurnInput) => {
      if (isAiQuota(e)) { quotaStop(e); return }
      lastInput.current = input
      setNotice(navigator.onLine === false ? 'offline' : 'turnFailed')
      setStatus('idle')
    }

    const runTurn = async (input: TurnInput) => {
      const my = gen.current
      busy.current = true
      interacted.current = true
      wantListen.current = false
      setStatus('thinking')
      setQuickReplies([])
      const followup = followupRef.current
      let r: HamdardTurnResponse
      try {
        r = await sendTurn({
          ...input,
          conversationId: convId.current,
          mode: modeRef.current === 'turn' ? 'turn' : 'text',
          lang: langRef.current,
          context: context(),
          categoryHint: categoryRef.current,
          followupReportId: followup,
        })
      } catch (e) {
        busy.current = false
        if (my !== gen.current) return
        handleTurnError(e, input)
        return
      }
      busy.current = false
      if (my !== gen.current) return
      lastInput.current = null
      await applyTurnResponse(r, input, my, Boolean(followup) && !input.clientToolResults?.length)
    }

    const afterLocation = (req: LocationConfirmUi, res: LocationResult) => {
      if (res.dismissed || !startedRef.current || (modeRef.current === 'realtime' && conn.current)) return
      const k = res.timeout ? null : res.moved ? 'hamdard.saidMoved' : res.confirmed ? 'hamdard.saidYesHere' : 'hamdard.saidNo'
      // the bubble is local only: sending these UI-language words would make the server re-detect the user's language
      // (an English UI flips an Urdu conversation to English) and run the Intake model for nothing
      if (k) addTurn('user', tRef.current(k))
      const output = { confirmed: res.confirmed, lat: res.lat, lng: res.lng, label: res.label, moved: res.moved, timeout: res.timeout }
      void runTurn({ clientToolResults: [{ call_id: req.call_id, name: 'confirm_location', output }] })
    }

    const runClientSos = async (a: Extract<ClientAction, { type: 'trigger_sos' }>) => {
      if (sosCalls.current.has(a.call_id)) return
      sosCalls.current.add(a.call_id)
      applyUi([{ type: 'emergency_calls', numbers: ['police', 'rescue'] }])
      if (a.silent) applySilent(true)
      // SOS is code, never AI (W7 triggerSosNow escalates an open session on this device instead of duplicating it,
      // and starts a fresh one after the last ended — so a later "bachao" is never swallowed here)
      const res = await sosDispatchSafe({ silent: a.silent, reason: a.reason })
      if (res.ui) applyUi([res.ui])
      void runTurn({ clientToolResults: [{ call_id: a.call_id, name: 'trigger_sos', output: res.output }] })
    }

    const handleClientActions = (actions: ClientAction[], uiLocs: LocationConfirmUi[], stage: HamdardTurnResponse['stage']): boolean => {
      let waiting = false
      const asked = new Set<string>()
      for (const a of actions) {
        if (a.type === 'confirm_location') {
          const req: LocationConfirmUi = { type: 'location_confirm', call_id: a.call_id, lat: a.lat, lng: a.lng, label: a.label, reason: a.reason, alt: a.alt }
          asked.add(a.call_id)
          waiting = true
          if (stage === 'confirming') confirmCards.current.add(a.call_id)
          void askLocation(req).then((res) => impl.current.afterLocation(req, res))
        } else if (a.type === 'trigger_sos') {
          waiting = true
          void runClientSos(a)
        } else if (a.type === 'silent_mode') {
          applySilent(a.on)
        } else if (a.type === 'open' && typeof a.path === 'string' && a.path.startsWith('/')) {
          setLinks((prev) => (prev.includes(a.path) ? prev : [...prev, a.path]))
        }
      }
      for (const req of uiLocs) {
        if (asked.has(req.call_id) || locResolvers.current.has(req.call_id)) continue
        waiting = true
        void askLocation(req).then((res) => impl.current.afterLocation(req, res))
      }
      return waiting
    }

    const applyTurnResponse = async (r: HamdardTurnResponse, input: TurnInput, my: number, wasFollowup: boolean) => {
      if (r.conversation_id) convId.current = r.conversation_id
      if (r.no_speech) { setNotice('noSpeech'); setStatus('idle'); return }
      if (input.audioPath && r.transcript) addTurn('user', r.transcript, { lang: scriptLang(r.transcript), audio_path: input.audioPath })
      if (r.reply.text) addTurn('hamdard', r.reply.text, { lang: r.reply.lang })
      noteReport(r.report_id, r.cluster_id)
      setStage(r.stage)
      if (r.silent) applySilent(true)
      const uiLocs = r.ui.filter((u): u is LocationConfirmUi => u.type === 'location_confirm')
      // §12 demo: "80 servings" + "safe until 03:00" show while Hamdard is still asking, not only after the submit
      // (the server sends the facts of each turn as draft_attributes; a submitted report also sends an attributes card)
      const drafts: ToolUi[] = r.draft_attributes.length && !r.ui.some((u) => u.type === 'attributes')
        ? [{ type: 'attributes', report_id: r.report_id, attributes: r.draft_attributes }] : []
      applyUi([...drafts, ...r.ui.filter((u) => u.type !== 'location_confirm')])
      const movedOn = r.stage === 'submitted' || r.stage === 'dispatched' || r.stage === 'done'
      if (movedOn) removeUi('confirm_summary')
      // The user answered the confirm-once card by voice / typing instead of tapping it ("haan" → the server already
      // submitted; "nahi, 100 log" → it is collecting again): that card is spent. A new one comes with a new call_id.
      if (movedOn || input.audioPath || input.text) {
        const fresh = new Set(r.client_actions.filter((a) => a.type === 'confirm_location').map((a) => a.call_id))
        for (const id of Array.from(confirmCards.current)) if (!fresh.has(id)) dismissLocation(id)
      }
      // server chips first; otherwise chips for the slot this reply actually asks (never for a slot it did not ask)
      const askedSlot = r.missing_slots.find((sp) => [sp.question_ur, sp.question_en, sp.question_roman]
        .some((q) => q && r.reply.text.includes(q.trim())))
      const slotChips = askedSlot ? (askedSlot.quick_replies?.length ? askedSlot.quick_replies : chipsForSlot(askedSlot.key)) : []
      setQuickReplies(r.quick_replies.length ? r.quick_replies : r.stage === 'confirming' ? confirmChips() : slotChips)
      const waiting = handleClientActions(r.client_actions, uiLocs, r.stage)
      const speak = modeRef.current === 'turn' && !silentRef.current && !isDisguised()
      if (speak && r.reply_audio_url) {
        setStatus('speaking')
        await playUrl(r.reply_audio_url, 'hamdard-reply')
        if (my !== gen.current) return
      } else if (speak && wasFollowup && r.reply.text) {
        // a follow-up opened without audio comes back without TTS: speak its question anyway
        setStatus('speaking')
        const en = r.reply.lang === 'en'
        await speakLine(en ? (r.reply.text_en || r.reply.text) : (r.reply.text_ur || r.reply.text), en ? 'en' : 'ur')
        if (my !== gen.current) return
      }
      if (!busy.current) setStatus('idle')
      // hands-free: Hamdard asked something → listen again (not while a card waits for a tap). Critical reports keep
      // asking after dispatch (stage 'dispatched', e.g. "Kitni gaariyan hain?"), so a question also counts.
      const asked = r.stage === 'collecting' || r.stage === 'confirming' || Boolean(askedSlot) || r.quick_replies.length > 0
        || /[?؟]\s*$/.test(r.reply.text)
      if (modeRef.current === 'turn' && !waiting && !silentRef.current && pendingLoc.current.size === 0 && asked) void impl.current.listen()
    }

    const listen = async () => {
      if (modeRef.current !== 'turn' || busy.current || silentRef.current) return
      if (recStateRef.current === 'recording') return
      stopVoice()
      setNotice(null)
      finishing.current = false
      wantListen.current = true
      await rec.start()
    }

    const finishListening = async () => {
      if (finishing.current) return
      finishing.current = true
      wantListen.current = false
      const my = gen.current
      const take = await rec.finish()
      finishing.current = false
      await sendTake(take, my)
    }

    /** The recorder hit its 30 s cap by itself: send what it has, exactly like a normal end of speech. */
    const onAutoStop = async (take: Awaited<ReturnType<typeof rec.finish>>) => {
      if (finishing.current || !wantListen.current) return
      wantListen.current = false
      await sendTake(take, gen.current)
    }

    const sendTake = async (take: Awaited<ReturnType<typeof rec.finish>>, my: number) => {
      if (my !== gen.current || modeRef.current !== 'turn') return
      if (!take) { setNotice('noSpeech'); setStatus('idle'); return }
      if (classifyTake(take, { minVoicedMs: 250 }) === 'silent') { setNotice('noSpeech'); setStatus('idle'); return }
      setStatus('thinking')
      let path: string
      try {
        path = await uploadTurnAudio(take.blob, take.mime, convId.current, ++audioN.current)
      } catch {
        if (my !== gen.current) return
        setNotice(navigator.onLine === false ? 'offline' : 'uploadFailed')
        setStatus('idle')
        return
      }
      if (my !== gen.current) return
      await runTurn({ audioPath: path })
    }

    const startTurn = async () => {
      const my = ++gen.current
      setMode('turn')
      if (!greeted.current && followupRef.current) { greeted.current = true; await runTurn({}); return }
      if (!greeted.current) {
        greeted.current = true
        const text = greetingText()
        addTurn('hamdard', text)
        if (!silentRef.current && !isDisguised()) {
          setStatus('speaking')
          if (categoryRef.current) await speakLine(text, langRef.current)
          else await playPrompt('hamdardHello', langRef.current)
        }
      }
      if (my !== gen.current || modeRef.current !== 'turn') return
      setStatus('idle')
      void impl.current.listen()
    }

    const enterText = () => {
      wantListen.current = false
      closeConn()
      rec.reset()
      stopVoice()
      setMode('text')
      setStatus('idle')
      if (!greeted.current) {
        greeted.current = true
        if (followupRef.current) void runTurn({})
        else addTurn('hamdard', greetingText())
      }
    }

    // ---------------------------------------------------------------- public actions
    const resetForNewConversation = () => {
      convId.current = newClientId()
      reportIdRef.current = null
      clusterIdRef.current = null
      followupRef.current = null
      cardStatus.current.clear()
      confirmCards.current.clear()
      sosCalls.current.clear()
      appendQueue.current = []
      setReportId(null)
      setClusterId(null)
      setStage(null)
      setTurns([])
      setUi([])
      setLinks([])
      setQuickReplies([])
      greeted.current = false
      ended.current = false
    }

    const start = async () => {
      if (ended.current) resetForNewConversation()
      startedRef.current = true
      setStarted(true)
      setError(null)
      setNotice(null)
      if (loc.mode === 'my_location' && !loc.gps) void loc.refreshGps()
      if (typeof navigator !== 'undefined' && navigator.onLine === false) setNotice('offline')
      if (modeRef.current === 'text') { gen.current++; enterText(); return }
      if (modeRef.current === 'turn') { await startTurn(); return }
      await startRealtime()
    }

    const stop = () => {
      gen.current++
      wantListen.current = false
      closeConn()
      rec.reset()
      stopVoice()
      for (const [id, fn] of Array.from(locResolvers.current.entries())) {
        const req = pendingLoc.current.get(id)
        fn({ confirmed: false, lat: req?.lat ?? 0, lng: req?.lng ?? 0, label: req?.label ?? '', moved: false, timeout: true })
      }
      flushAppend()
      if (interacted.current) {
        void hamdard({ action: 'end', conversation_id: convId.current, reason: reportIdRef.current ? 'submitted' : 'user' }).catch(() => undefined)
        ended.current = true
      }
      interacted.current = false
      startedRef.current = false
      setStarted(false)
      setPartial({ user: '', hamdard: '' })
      setQuickReplies([])
      if (statusRef.current !== 'error') setStatus('idle')
    }

    const sendText = (text: string) => {
      const tx = text.trim()
      if (!tx) return
      setNotice(null)
      const rc = conn.current
      if (modeRef.current === 'realtime' && rc?.isOpen) {
        const turn = addTurn('user', tx, { lang: scriptLang(tx) })
        completeTurn(turn)
        setQuickReplies([])
        // a typed "haan" answers the open location card; the tool output then lets Hamdard continue
        if (answerLocationByWords(tx)) return
        rc.sendUserText(tx)
        return
      }
      if (statusRef.current === 'error') return
      if (modeRef.current === 'turn') { wantListen.current = false; rec.reset(); stopVoice() }
      if (!startedRef.current) { startedRef.current = true; setStarted(true) }
      // a typed "haan" while the location card is open answers the card (sent with its client_tool_results)
      if (answerLocationByWords(tx)) return
      addTurn('user', tx, { lang: scriptLang(tx) })
      void runTurn({ text: tx })
    }

    const sendQuickReply = (c: QuickReplyChip) => {
      const label = langRef.current === 'ur' ? (c.label_ur || c.label_en) : (c.label_en || c.label_ur)
      setNotice(null)
      setQuickReplies([])
      const rc = conn.current
      if (modeRef.current === 'realtime' && rc?.isOpen) {
        const turn = addTurn('user', label)
        completeTurn(turn)
        rc.sendUserText(label)
        return
      }
      if (statusRef.current === 'error') return
      if (modeRef.current === 'turn') { wantListen.current = false; rec.reset(); stopVoice() }
      addTurn('user', label)
      // only the chip goes to the server: the label is in the UI language and would make the server re-detect the
      // user's language (and run the Intake model) for a value it already understands
      void runTurn({ quickReply: { key: c.key, value: c.value } })
    }

    const switchMode = (m: ConversationMode) => {
      if (m === modeRef.current && (m !== 'realtime' || conn.current)) return
      setNotice(null)
      if (modeRef.current === 'realtime' && conn.current) {
        closeConn()
        appendQueue.current.push({ id: newClientId(), role: 'system', text: `mode_switch realtime->${m}`, at: nowIso() })
        flushAppend()
      }
      wantListen.current = false
      rec.reset()
      stopVoice()
      setPartial({ user: '', hamdard: '' })
      if (m === 'text') { gen.current++; setMode('text'); setStatus('idle'); if (!greeted.current) enterText(); return }
      if (silentRef.current) applySilent(false) // the user chose to talk again
      startedRef.current = true
      setStarted(true)
      if (m === 'turn') {
        gen.current++
        setMode('turn')
        setStatus('idle')
        if (!greeted.current) void startTurn()
        else void listen()
        return
      }
      void startRealtime()
    }

    const toggleMic = () => {
      const rc = conn.current
      if (modeRef.current === 'realtime') {
        if (!rc) { void startRealtime(); return }
        const on = !rc.micEnabled
        rc.setMicEnabled(on)
        setMicMuted(!on)
        return
      }
      if (modeRef.current === 'text') { switchMode(readLowData() || isWeakNetwork() ? 'turn' : 'realtime'); return }
      if (recStateRef.current === 'recording') { void finishListening(); return }
      if (statusRef.current === 'speaking') stopVoice()
      if (!startedRef.current) { void start(); return }
      void listen()
    }

    const resolveLocation = (callId: string, r: LocationResult) => {
      const fn = locResolvers.current.get(callId)
      if (fn) { fn(r); return }
      // a card without a waiting caller (should not happen): just close it
      setUi((prev) => prev.filter((u) => !(u.type === 'location_confirm' && u.call_id === callId)))
    }

    const retry = () => {
      const input = lastInput.current
      if (!input) return
      setNotice(null)
      void runTurn(input)
    }

    // realtime callbacks
    const onRtStatus = (s: RealtimeStatus) => { rtStatus.current = s; refreshRtStatus() }
    const onUserItem = (id: string) => upsertTurn({ id, role: 'user', text: '', at: nowIso() })
    const onUserTranscript = (id: string, text: string, done: boolean) => {
      if (!done) {
        setPartial((p) => ({ ...p, user: text }))
        upsertTurn({ id, role: 'user', text, at: nowIso() })
        return
      }
      setPartial((p) => ({ ...p, user: '' }))
      if (!text) { removeTurn(id); return }
      const turn: ConversationTurn = { id, role: 'user', text, lang: scriptLang(text), at: nowIso() }
      upsertTurn(turn)
      completeTurn(turn)
      setQuickReplies([])
      answerLocationByWords(text)
    }
    const onAssistantTranscript = (id: string, text: string, done: boolean) => {
      setPartial((p) => ({ ...p, hamdard: done ? '' : text }))
      if (!text) return
      const turn: ConversationTurn = { id, role: 'hamdard', text, at: nowIso() }
      upsertTurn(turn)
      if (done) completeTurn(turn)
    }
    const onFunctionCall = (c: { call_id: string; name: string; arguments: string }) => {
      interacted.current = true
      toolsRunning.current++
      refreshRtStatus()
      // One tool at a time: the server loads and saves the whole conversation state per call, so two parallel calls
      // from one response (set_attribute servings + safe_for) would overwrite each other's slots. SOS never waits.
      const run = () => routeToolCall(c, routerDeps)
      const routed = c.name === 'trigger_sos' ? run() : toolChain.current.then(run, run)
      if (c.name !== 'trigger_sos') toolChain.current = routed
      const p = routed
        .then((r) => { impl.current.applyToolResult(r); return r })
        .finally(() => { toolsRunning.current = Math.max(0, toolsRunning.current - 1); impl.current.refreshRtStatus() })
      pendingTools.current.push(p)
    }
    const onResponseDone = (r: { status: string; quota: boolean }) => {
      if (r.quota) { quotaStop(quotaError()); return }
      if (r.status === 'failed') {
        failures.current++
        if (failures.current >= 2) { fallbackToTurn('response_failed', false); return }
      } else if (r.status === 'completed') {
        failures.current = 0
      }
      const batch = pendingTools.current.splice(0)
      if (!batch.length) return
      const c = conn.current
      void Promise.all(batch).then((results) => {
        if (!c || conn.current !== c) return
        for (const res of results) c.sendFunctionOutput(res.call_id, res.output)
        c.requestResponse()
      })
    }
    const onRtError = (e: { fatal: boolean; quota: boolean }) => {
      if (e.quota) { quotaStop(quotaError()); return }
      if (e.fatal) fallbackToTurn('realtime_error', false)
    }
    const onRtClosed = (reason: string) => {
      if (!conn.current) return
      fallbackToTurn(reason, false)
    }

    return {
      context, askLocation, applyUi, applySilent, applyToolResult, refreshRtStatus, afterLocation, noteCards, noteReport,
      finishListening, onAutoStop, listen, enterText, start, stop, sendText, sendQuickReply, switchMode, toggleMic, resolveLocation, retry,
      onRtStatus, onUserItem, onUserTranscript, onAssistantTranscript, onFunctionCall, onResponseDone, onRtError, onRtClosed,
      setStatus,
    }
  }
  impl.current = makeImpl()

  // stable handler object for the WebRTC connection (calls through to the newest implementation)
  const handlers = useMemo<RealtimeHandlers>(() => ({
    onStatus: (s) => impl.current.onRtStatus(s),
    onUserItem: (id) => impl.current.onUserItem(id),
    onUserTranscript: (id, text, done) => impl.current.onUserTranscript(id, text, done),
    onAssistantTranscript: (id, text, done) => impl.current.onAssistantTranscript(id, text, done),
    onFunctionCall: (c) => impl.current.onFunctionCall(c),
    onResponseDone: (r) => impl.current.onResponseDone(r),
    onError: (e) => impl.current.onRtError(e),
    onClosed: (reason) => impl.current.onRtClosed(reason),
  }), [])

  // ---- turn mode: recorder state → status; simple end-of-speech detection (hands-free answers)
  useEffect(() => {
    if (modeRef.current !== 'turn' || (!wantListen.current && rec.state !== 'recording')) return
    if (rec.state === 'recording') impl.current.setStatus('listening')
    else if (rec.state === 'denied') { wantListen.current = false; setNotice('micDenied'); impl.current.enterText() }
    else if (rec.state === 'unsupported' || rec.state === 'error') { wantListen.current = false; setNotice('micUnavailable'); impl.current.enterText() }
  }, [rec.state])

  useEffect(() => {
    if (rec.state !== 'recording' || modeRef.current !== 'turn') return
    const startedAt = performance.now()
    let lastVoiced = 0
    let lastChange = startedAt
    const id = window.setInterval(() => {
      const now = performance.now()
      const v = voicedRef.current
      if (v > lastVoiced + 30) { lastVoiced = v; lastChange = now }
      const spoke = lastVoiced >= 400
      if ((spoke && now - lastChange > END_SILENCE_MS) || (!spoke && now - startedAt > NOTHING_SAID_MS)) {
        window.clearInterval(id)
        void impl.current.finishListening()
      }
    }, 200)
    return () => window.clearInterval(id)
  }, [rec.state])

  // ---- disguise mode mutes every in-app sound (§6.3)
  useEffect(() => onDisguiseChange((on) => {
    conn.current?.setOutputMuted(on)
    if (on) stopVoice()
  }), [])

  // ---- status of the report: poll + own status_change notifications (§2.7). `hamdard {action:'status'}` also runs
  // the escalation timers on the server (§8.2), so no separate assignment-action tick is needed here.
  useEffect(() => {
    if (!reportId) return
    let alive = true
    const poll = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const v = await fetchStatus(reportId)
        if (!alive || !v) return
        impl.current.noteReport(v.report_id, v.cluster_id)
        if (v.actions.length) {
          impl.current.noteCards(v.actions, true)
          setUi((prev) => mergeUi(prev, [{ type: 'action_cards', report_id: v.report_id, cluster_id: v.cluster_id, cards: v.actions }]))
        }
        if (v.attributes.length) setUi((prev) => mergeUi(prev, [{ type: 'attributes', report_id: v.report_id, attributes: v.attributes }]))
      } catch { /* keep the last known cards */ }
    }
    const first = window.setTimeout(() => { void poll() }, 5000)
    const id = window.setInterval(() => { void poll() }, STATUS_POLL_MS)
    return () => { alive = false; window.clearTimeout(first); window.clearInterval(id) }
  }, [reportId])

  const uid = user?.id ?? null
  useEffect(() => {
    if (!uid || !reportId) return
    const ch = supabase
      .channel(`hamdard-${uid}-${Math.random().toString(36).slice(2, 8)}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${uid}` }, (payload) => {
        const n = payload.new as { type?: string; report_id?: string | null; cluster_id?: string | null; data?: Record<string, unknown> | null }
        if (n?.type !== 'status_change') return
        const card = n.data?.action_card as ActionCard | undefined
        const rid = reportIdRef.current
        const cid = clusterIdRef.current
        const mine = (rid && (n.report_id === rid || n.data?.report_id === rid)) || (cid && (n.cluster_id === cid || n.data?.cluster_id === cid))
        if (!mine || !card || typeof card.id !== 'string') return
        impl.current.noteCards([card], true)
        setUi((prev) => mergeUi(prev, [{ type: 'action_cards', report_id: rid, cluster_id: cid, cards: [card] }]))
      })
      .subscribe()
    return () => { void supabase.removeChannel(ch) }
  }, [uid, reportId])

  // ---- leaving the page hangs up (ends the conversation if anything was said)
  useEffect(() => () => impl.current.stop(), [])

  // ---- stable public API
  const start = useCallback(() => impl.current.start(), [])
  const stop = useCallback(() => impl.current.stop(), [])
  const sendText = useCallback((tx: string) => impl.current.sendText(tx), [])
  const sendQuickReply = useCallback((c: QuickReplyChip) => impl.current.sendQuickReply(c), [])
  const switchMode = useCallback((m: ConversationMode) => impl.current.switchMode(m), [])
  const toggleMic = useCallback(() => impl.current.toggleMic(), [])
  const resolveLocation = useCallback((id: string, r: LocationResult) => impl.current.resolveLocation(id, r), [])
  const retry = useCallback(() => impl.current.retry(), [])
  const dismissNotice = useCallback(() => setNotice(null), [])

  const level = mode === 'turn' && rec.state === 'recording' ? rec.level : 0

  return useMemo<HamdardSession>(() => ({
    status, mode, turns, partial, ui, quickReplies, silent, start, stop, sendText, sendQuickReply, switchMode,
    conversationId: convId.current, reportId, clusterId, stage, error, notice, level, started, micMuted, links,
    toggleMic, resolveLocation, retry, dismissNotice,
  }), [status, mode, turns, partial, ui, quickReplies, silent, start, stop, sendText, sendQuickReply, switchMode,
    reportId, clusterId, stage, error, notice, level, started, micMuted, links, toggleMic, resolveLocation, retry, dismissNotice])
}
