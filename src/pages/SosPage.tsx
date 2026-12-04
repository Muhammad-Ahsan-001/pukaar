// /sos — Pukaar SOS suite (docs/CONTRACT-PUKAAR.md §6.1, §8.5; spec §4 SOS). Owner: W7.
// Renders even with no session (call buttons + SMS always work). Views, driven by the engine + active-SOS store (both
// survive re-mounts):
//   home       big hold-2s SOS button, Silent switch, Guardian Listening, Disguise, call buttons, SMS
//   countdown  ?trigger=hold|shake|shortcut|button -> full-screen 5 s countdown: Cancel, Silent, Send now
//   sending    police routing in flight (no AI on this path)
//   guardian   ?mode=guardian -> listening ring, VAD-gated 10 s clips, threat -> 10 s silent cancel window
//   alerted    police alerted (names, distance), "Can you talk safely?" Haan / Nahi, live tracking link, I'm safe
//   offline    no internet: SMS with the OpenStreetMap link + PKT time, retried automatically
//   ended      back
// Disguise mode (black screen, muted app, silent push) sits over every view: triple-tap = silent SOS, long-press 3 s +
// PIN = exit. Light theme everywhere else; red only for the emergency itself.
import clsx from 'clsx'
import {
  ArrowLeft, ArrowRight, BellOff, Copy, Ear, EyeOff, Info, KeyRound, Link2, MapPin, MessageSquareText, Mic, MicOff, RotateCcw,
  Send, Share2, ShieldCheck, Siren, Volume2, VolumeX, WifiOff, X,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  attachSosPage, cancelCountdown, cancelPendingAlert, finishSos, readMicLevel, retryMic, sendCountdownNow, setCountdownSilent,
  startCountdown, startListening, stopListening, useSosEngine,
} from '../components/sos/engine'
import { EmergencyCallButtons } from '../components/sos/EmergencyCallButtons'
import { parseTrigger, SOS_RED, SOS_RING, SOS_TRIGGER_ICON } from '../components/sos/meta'
import {
  CountdownDisc, DisguiseOverlay, Elapsed, HoldButton, ListeningRing, PinPad, useSecondsLeft,
} from '../components/sos/SosScreenParts'
import { vibrate } from '../components/sos/sosClient'
import { useHold } from '../components/sos/useHold'
import '../components/sos/sos.css'
import { AiLabel, Spinner } from '../components/ui'
import { useLocationMode } from '../hooks/useLocationMode'
import { hasDisguisePin, setDisguisePin, setDisguised, useDisguised, verifyDisguisePin } from '../lib/disguise'
import { sosSmsHref } from '../lib/emergency'
import { useI18n } from '../lib/i18n'
import { GUARDIAN_CANCEL_S, SOS_COUNTDOWN_S, SOS_HOLD_MS } from '../lib/sos'
import {
  clearEndedSos, ensureTrackLink, getActiveSos, isSosOpen, retryActivePanic, setSafeToTalk, triggerSosNow, useActiveSos,
  type ActiveSos,
} from '../lib/sosDispatch'
import { STATUS_META } from '../lib/status'
import { playSequence, stopVoice } from '../lib/voice/player'

const SILENT_KEY = 'pukaar.sos.silent'
/** sessions whose "alert sent" voice line already played (module-level: survives re-mounts) */
const announced = new Set<string>()

function readSilent(): boolean {
  try { return localStorage.getItem(SILENT_KEY) === '1' } catch { return false }
}
function writeSilent(on: boolean) {
  try { localStorage.setItem(SILENT_KEY, on ? '1' : '0') } catch { /* storage unavailable */ }
}

function requestFullscreen() {
  try {
    const el = document.documentElement as HTMLElement & { requestFullscreen?: (o?: FullscreenOptions) => Promise<void> }
    void el.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => undefined)
  } catch { /* unsupported */ }
}
function exitFullscreen() {
  try {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
  } catch { /* unsupported */ }
}

type View = 'home' | 'countdown' | 'sending' | 'guardian' | 'alerted' | 'offline' | 'ended'

function viewOf(s: ActiveSos | null, countdown: boolean): View {
  if (countdown) return 'countdown'
  if (!s) return 'home'
  if (s.phase === 'ended') return 'ended'
  if (s.phase === 'alerted') return 'alerted'
  if (s.kind === 'guardian' && !s.alertedAt && (s.phase === 'monitoring' || s.phase === 'pending' || (s.phase === 'sending' && s.status === null)
    || (s.phase === 'offline' && s.status === null))) return 'guardian'
  if (s.phase === 'offline') return 'offline'
  return 'sending'
}

export default function SosPage() {
  const { lang, dir } = useI18n()
  const nav = useNavigate()
  const [params] = useSearchParams()
  const active = useActiveSos()
  const eng = useSosEngine()
  const disguised = useDisguised()
  const [silentPref, setSilentPref] = useState(readSilent)
  const [pinStep, setPinStep] = useState<null | 'create' | { pin: string }>(null)
  const [hasPin, setHasPin] = useState(hasDisguisePin)

  useEffect(() => attachSosPage(), [])
  useEffect(() => { stopVoice() }, [])

  // ---- consume ?trigger= / ?mode=guardian once, then drop it from the URL (a reload must not send a second SOS)
  const consumed = useRef(false)
  useEffect(() => {
    if (consumed.current) return
    consumed.current = true
    const trig = params.get('trigger')
    const mode = params.get('mode')
    if (!trig && !mode) return
    const open = isSosOpen(getActiveSos())
    if (mode === 'guardian') {
      if (!open || getActiveSos()?.kind === 'guardian') void startListening({ silent: readSilent() })
    } else if (trig && !open) {
      startCountdown({ trigger: parseTrigger(trig), silent: readSilent(), lang })
    }
    nav('/sos', { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per page visit
  }, [])

  // ---- Guardian session after a reload: re-open the microphone
  useEffect(() => {
    const s = getActiveSos()
    if (s && s.kind === 'guardian' && (s.phase === 'monitoring' || s.phase === 'pending' || s.phase === 'alerted') && !eng.listening) {
      void startListening({ silent: s.silent })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, [])

  // ---- voice: "alert sent" + "can you talk safely?" once per session (never silent / disguised)
  useEffect(() => {
    if (!active || active.phase !== 'alerted' || announced.has(active.id)) return
    announced.add(active.id)
    if (Date.now() - (active.alertedAt ?? 0) > 60_000) return // an old alert re-opened later: no announcement
    vibrate([300, 120, 300])
    if (!active.silent && !disguised) void playSequence([{ id: 'sosSent', lang }, { id: 'safeToTalk', lang }])
  }, [active, disguised, lang])

  const view = viewOf(active, Boolean(eng.countdown))
  const BackIcon = dir === 'rtl' ? ArrowRight : ArrowLeft

  const goHome = () => {
    clearEndedSos()
    exitFullscreen()
    nav('/', { replace: true })
  }

  const toggleSilent = () => {
    const next = !silentPref
    setSilentPref(next)
    writeSilent(next)
    if (eng.countdown) setCountdownSilent(next)
    vibrate(20)
  }

  const disguise = () => {
    if (!hasPin) { setPinStep('create'); return }
    stopVoice()
    setDisguised(true)
    requestFullscreen()
  }

  if (disguised) {
    return (
      <DisguiseOverlay
        hasPin={hasPin}
        verify={verifyDisguisePin}
        onTripleTap={() => { void triggerSosNow({ trigger: 'triple_tap', silent: true }) }}
        onExit={() => { setDisguised(false); exitFullscreen() }}
      />
    )
  }

  return (
    <div className="sos-screen fixed inset-0 z-[80] overflow-y-auto bg-linear-to-b from-red-50 via-bg to-bg text-ink">
      <div className="mx-auto flex min-h-full max-w-md flex-col px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[max(0.75rem,env(safe-area-inset-top))]">
        {view === 'countdown' && eng.countdown ? (
          <CountdownView endsAt={eng.countdown.endsAt} silent={eng.countdown.silent} onToggleSilent={toggleSilent} />
        ) : (
          <>
            <TopBar
              active={active}
              view={view}
              onBack={view === 'home' || view === 'ended' ? goHome : undefined}
              onDisguise={view !== 'ended' ? disguise : undefined}
              backIcon={BackIcon}
            />
            {view === 'home' && (
              <HomeView silent={silentPref} onToggleSilent={toggleSilent} onDisguise={disguise} />
            )}
            {view === 'sending' && <SendingView />}
            {view === 'guardian' && active && <GuardianView s={active} mic={eng.mic} />}
            {view === 'alerted' && active && <AlertedView s={active} listening={eng.listening} onDisguise={disguise} />}
            {view === 'offline' && active && <OfflineView s={active} />}
            {view === 'ended' && active && <EndedView s={active} onBack={goHome} backIcon={BackIcon} />}
          </>
        )}
      </div>

      {pinStep && (
        <PinSheet
          step={pinStep}
          onClose={() => setPinStep(null)}
          onCreated={async (pin) => {
            await setDisguisePin(pin)
            setHasPin(true)
            setPinStep({ pin })
          }}
          onStart={() => {
            setPinStep(null)
            stopVoice()
            setDisguised(true)
            requestFullscreen()
          }}
        />
      )}
    </div>
  )
}

// ================================================================ top bar

function TopBar({ active, view, onBack, onDisguise, backIcon: BackIcon }: {
  active: ActiveSos | null
  view: View
  onBack?: () => void
  onDisguise?: () => void
  backIcon: typeof ArrowLeft
}) {
  const { t } = useI18n()
  const live = view !== 'home' && view !== 'ended' && active
  return (
    <header className="flex min-h-12 items-center gap-2">
      {onBack && (
        <button type="button" onClick={onBack} aria-label={t('sos.back')}
          className="inline-flex size-12 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-slate-200 active:bg-slate-100">
          <BackIcon className="size-6" />
        </button>
      )}
      <span className="font-latin inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-black text-white shadow-sm" style={{ background: SOS_RED }}>
        <Siren className="size-4" aria-hidden /> {t('sos.sos')}
      </span>
      {live && active?.kind === 'guardian' && view === 'guardian' && (
        <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-xs font-bold text-violet-700 shadow-sm ring-1 ring-violet-200">
          <Ear className="size-3.5" aria-hidden /> {t('sos.guardian')}
        </span>
      )}
      {live && active?.silent && (
        <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-xs font-bold text-slate-700 shadow-sm ring-1 ring-slate-200">
          <BellOff className="size-3.5" aria-hidden /> {t('sos.silentShort')}
        </span>
      )}
      {live && active && <Elapsed since={active.startedAt} className="ms-auto text-lg font-bold text-red-700" />}
      {onDisguise && (
        <button
          type="button" onClick={onDisguise} title={t('sos.disguiseHint')}
          className={clsx(
            'inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-4 font-bold text-slate-800 shadow-sm ring-1 ring-slate-200 active:bg-slate-100',
            !live && 'ms-auto',
          )}
        >
          <EyeOff className="size-5" aria-hidden /> {t('sos.disguise')}
        </button>
      )}
    </header>
  )
}

// ================================================================ home

function Switch({ on, onToggle, label }: { on: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button" role="switch" aria-checked={on} aria-label={label} onClick={onToggle}
      className={clsx('inline-flex h-10 w-16 shrink-0 items-center rounded-full p-1 transition', on ? 'justify-end bg-green-600' : 'justify-start bg-slate-300')}
    >
      <span className="size-8 rounded-full bg-white shadow" />
    </button>
  )
}

function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={clsx('rounded-3xl bg-white p-4 shadow-card ring-1 ring-line', className)}>{children}</section>
}

function BigHoldButton({ onDone }: { onDone: () => void }) {
  const { t } = useI18n()
  const { holding, hint, bind } = useHold(SOS_HOLD_MS, onDone)
  const size = 208
  const stroke = 12
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  return (
    <div className="flex flex-col items-center gap-3">
      <button
        type="button" {...bind} aria-label={t('sos.holdLabel')}
        className={clsx(
          'relative inline-flex select-none items-center justify-center rounded-full text-white shadow-2xl shadow-red-600/30 ring-8 ring-red-100 transition-transform',
          '[touch-action:none] [-webkit-touch-callout:none] [-webkit-user-select:none]',
          holding ? 'scale-95' : 'active:scale-95',
        )}
        style={{ width: size, height: size, background: SOS_RED }}
      >
        <svg className="pointer-events-none absolute inset-0 -rotate-90" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,0.25)" strokeWidth={stroke} />
          <circle
            cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#fff" strokeWidth={stroke} strokeLinecap="round"
            strokeDasharray={c} strokeDashoffset={holding ? 0 : c}
            style={{ transition: holding ? `stroke-dashoffset ${SOS_HOLD_MS}ms linear` : 'stroke-dashoffset 160ms ease-out' }}
          />
        </svg>
        <span className="pointer-events-none flex flex-col items-center gap-1" aria-hidden>
          <Siren className="size-16" />
          <span className="font-latin text-4xl font-black tracking-wide">SOS</span>
        </span>
      </button>
      <p className={clsx('text-center text-lg font-bold', holding || hint ? 'text-red-700' : 'text-slate-700')} role="status">
        {holding ? t('sos.keepHolding') : t('sos.holdTwo')}
      </p>
    </div>
  )
}

function HomeView({ silent, onToggleSilent, onDisguise }: { silent: boolean; onToggleSilent: () => void; onDisguise: () => void }) {
  const { t, lang } = useI18n()
  const loc = useLocationMode()
  const pt = loc.reportPoint ?? { lat: loc.demoPin.lat, lng: loc.demoPin.lng }
  return (
    <div className="flex flex-1 flex-col gap-4 py-4">
      <div className="pt-2 text-center">
        <h1 className="text-2xl font-black">{t('sos.homeTitle')}</h1>
        <p className="mt-1 text-base text-slate-600">{t('sos.homeSub')}</p>
      </div>

      <BigHoldButton onDone={() => startCountdown({ trigger: 'hold', silent, lang })} />

      <Card className="flex items-center gap-3">
        <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-700">
          {silent ? <VolumeX className="size-6" /> : <Volume2 className="size-6" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-bold">{t('sos.silentTitle')}</div>
          <div className="text-sm text-slate-600">{t('sos.silentBody')}</div>
        </div>
        <Switch on={silent} onToggle={onToggleSilent} label={t('sos.silentTitle')} />
      </Card>

      <EmergencyCallButtons />

      <button
        type="button" onClick={() => { void startListening({ silent }) }}
        className="flex min-h-20 w-full items-center gap-4 rounded-3xl bg-white p-4 text-start shadow-card ring-1 ring-violet-200 active:bg-violet-50"
      >
        <span className="inline-flex size-14 shrink-0 items-center justify-center rounded-2xl bg-violet-600 text-white"><Ear className="size-7" /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-lg font-black">{t('sos.guardianStart')}</span>
          <span className="block text-sm text-slate-600">{t('sos.guardianStartSub')}</span>
        </span>
      </button>

      <button
        type="button" onClick={onDisguise}
        className="flex min-h-20 w-full items-center gap-4 rounded-3xl bg-white p-4 text-start shadow-card ring-1 ring-line active:bg-slate-50"
      >
        <span className="inline-flex size-14 shrink-0 items-center justify-center rounded-2xl bg-slate-800 text-white"><EyeOff className="size-7" /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-lg font-black">{t('sos.disguiseTitle')}</span>
          <span className="block text-sm text-slate-600">{t('sos.disguiseBody')}</span>
        </span>
      </button>

      <a
        href={sosSmsHref({ lat: pt.lat, lng: pt.lng, lang })}
        className="flex min-h-14 w-full items-center justify-center gap-2 rounded-3xl bg-white font-bold text-slate-800 shadow-sm ring-1 ring-line active:bg-slate-50"
      >
        <MessageSquareText className="size-5" aria-hidden /> {t('sos.smsShare')}
      </a>

      <p className="flex items-start gap-2 text-xs leading-relaxed text-slate-500">
        <Info className="mt-0.5 size-4 shrink-0" aria-hidden /> <span>{t('sos.demoNote')}</span>
      </p>
    </div>
  )
}

// ================================================================ countdown

function CountdownView({ endsAt, silent, onToggleSilent }: { endsAt: number; silent: boolean; onToggleSilent: () => void }) {
  const { t } = useI18n()
  const left = useSecondsLeft(endsAt)
  return (
    <div className="flex flex-1 flex-col items-center justify-between gap-6 py-6 text-center" role="alertdialog" aria-labelledby="sos-cd-title">
      <div>
        <h1 id="sos-cd-title" className="text-3xl font-black text-red-700">{t('sos.countdownTitle')}</h1>
        <p className="mt-2 text-lg text-slate-700">{t('sos.countdownSub', { n: left })}</p>
      </div>
      <CountdownDisc secondsLeft={left} total={SOS_COUNTDOWN_S} color={SOS_RED} />
      <div className="w-full space-y-3">
        <button
          type="button" onClick={cancelCountdown} autoFocus
          className="flex min-h-20 w-full items-center justify-center gap-3 rounded-3xl bg-white text-2xl font-black text-slate-900 shadow-lg ring-2 ring-slate-300 active:bg-slate-100"
        >
          <X className="size-8" aria-hidden /> {t('sos.cancel')}
        </button>
        <button
          type="button" onClick={onToggleSilent} aria-pressed={silent}
          className={clsx(
            'flex min-h-14 w-full items-center justify-center gap-2 rounded-3xl font-bold shadow-sm ring-1',
            silent ? 'bg-slate-800 text-white ring-slate-800' : 'bg-white text-slate-800 ring-slate-200',
          )}
        >
          {silent ? <VolumeX className="size-5" aria-hidden /> : <Volume2 className="size-5" aria-hidden />}
          {silent ? t('sos.silentOn') : t('sos.silentOff')}
        </button>
        <button
          type="button" onClick={sendCountdownNow}
          className="flex min-h-14 w-full items-center justify-center gap-2 rounded-3xl font-bold text-white shadow-lg shadow-red-600/30"
          style={{ background: SOS_RED }}
        >
          <Send className="size-5" aria-hidden /> {t('sos.sendNow')}
        </button>
      </div>
    </div>
  )
}

// ================================================================ sending

function SendingView() {
  const { t } = useI18n()
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 py-6 text-center" role="status">
      <ListeningRing color={SOS_RING.alerted} icon={Siren} pulse />
      <h1 className="text-2xl font-black">{t('sos.sending')}</h1>
      <p className="max-w-xs text-base text-slate-600">{t('sos.sendingSub')}</p>
      <div className="w-full"><EmergencyCallButtons keys={['police', 'rescue']} /></div>
    </div>
  )
}

// ================================================================ guardian

function Chip({ icon: Icon, children, tone = 'plain' }: { icon: typeof MapPin; children: ReactNode; tone?: 'plain' | 'warn' }) {
  return (
    <span className={clsx(
      'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm',
      tone === 'warn' ? 'bg-amber-50 text-amber-800 ring-1 ring-amber-200' : 'bg-white text-slate-700 shadow-sm ring-1 ring-slate-200',
    )}>
      <Icon className="size-4 shrink-0" aria-hidden /> {children}
    </span>
  )
}

function LocationChip({ s }: { s: ActiveSos }) {
  const { t } = useI18n()
  if (!s.point) return <Chip icon={MapPin} tone="warn">{t('sos.locationWait')}</Chip>
  if (s.point.source === 'demo_pin') return <Chip icon={MapPin}>{t('sos.locationDemo')}</Chip>
  return <Chip icon={MapPin}>{s.point.accuracy_m != null ? t('sos.locationOn', { m: Math.round(s.point.accuracy_m) }) : t('sos.locationLive')}</Chip>
}

function GuardianView({ s, mic }: { s: ActiveSos; mic: string }) {
  const { t, pick } = useI18n()
  const pending = s.phase === 'pending' && s.pending
  const left = useSecondsLeft(pending ? s.pending!.deadline : null)
  const micOk = mic === 'recording'
  const micBad = mic === 'denied' || mic === 'unsupported' || mic === 'error'
  const starting = s.phase === 'sending' || mic === 'starting' || mic === 'idle'
  const ring = pending ? SOS_RING.alerted : s.threat === 'possible' ? SOS_RING.possible : SOS_RING.listening
  const title = pending ? t('sos.pendingTitle')
    : micBad ? t(mic === 'error' ? 'sos.micStopped' : 'sos.micOff')
    : starting && !micOk ? t('sos.starting')
    : s.threat === 'possible' ? t('sos.possible') : t('sos.listening')

  return (
    <div className="flex flex-1 flex-col gap-4 py-4">
      {pending ? (
        <section role="alertdialog" aria-labelledby="sos-pending" className="rounded-3xl bg-white p-5 text-center shadow-lg ring-4 ring-red-300">
          <h1 id="sos-pending" className="text-2xl font-black text-red-700">{t('sos.pendingTitle')}</h1>
          <p className="mt-1 text-base text-slate-700">{t('sos.pendingSub', { n: left })}</p>
          {(s.pending!.reason_en || s.pending!.reason_ur) && (
            <p className="mt-2 flex items-start justify-center gap-2 text-sm text-slate-600">
              <span>{pick(s.pending!.reason_en, s.pending!.reason_ur)}</span> <AiLabel className="shrink-0" />
            </p>
          )}
          <div className="my-4 flex justify-center"><CountdownDisc secondsLeft={left} total={GUARDIAN_CANCEL_S} color={SOS_RED} size={150} /></div>
          <button
            type="button" onClick={() => { void cancelPendingAlert() }}
            className="flex min-h-20 w-full items-center justify-center gap-3 rounded-3xl bg-green-600 text-xl font-black text-white shadow-lg active:bg-green-700"
          >
            <ShieldCheck className="size-7" aria-hidden /> {t('sos.pendingCancel')}
          </button>
          <button
            type="button" onClick={() => { void triggerSosNow({ trigger: 'guardian', silent: s.silent, reason: s.pending?.reason_en }) }}
            className="mt-3 min-h-12 w-full rounded-2xl font-bold text-red-700 ring-1 ring-red-200 active:bg-red-50"
          >
            {t('sos.sendNow')}
          </button>
        </section>
      ) : (
        <section className="flex flex-col items-center gap-3 pt-2 text-center" role="status">
          <ListeningRing color={ring} icon={micBad ? MicOff : Ear} pulse={micOk} readLevel={micOk ? readMicLevel : undefined} />
          <h1 className="text-2xl font-black">{title}</h1>
          {s.threat === 'possible' && <AiLabel />}
          {micOk && <p className="max-w-xs text-base text-slate-600">{t('sos.guardianSub')}</p>}
          {micBad && (
            <div className="max-w-xs space-y-3">
              <p className="text-sm text-slate-600">{t('sos.micOffBody')}</p>
              {mic !== 'unsupported' && (
                <button type="button" onClick={retryMic}
                  className="inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-5 font-bold text-slate-800 shadow-sm ring-1 ring-slate-200 active:bg-slate-100">
                  <Mic className="size-5" aria-hidden /> {t('sos.micRetry')}
                </button>
              )}
            </div>
          )}
        </section>
      )}

      <div className="flex flex-wrap justify-center gap-2">
        <LocationChip s={s} />
        {micOk && <Chip icon={Mic}>{t('sos.clips', { n: s.clipsSent, q: s.clipsSkipped })}</Chip>}
        {s.error && <Chip icon={WifiOff} tone="warn">{t('sos.weakNet')}</Chip>}
      </div>

      {s.aiDown && !pending && (
        <p role="status" className="flex items-start gap-2 rounded-2xl bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden /> <span>{t(s.aiDown === 'quota' ? 'sos.aiQuota' : 'sos.aiDown')}</span>
        </p>
      )}

      {!pending && (
        <button
          type="button" onClick={() => { void triggerSosNow({ trigger: 'button', silent: s.silent }) }}
          className="flex min-h-20 w-full items-center justify-center gap-4 rounded-3xl px-5 text-white shadow-xl shadow-red-600/30 ring-4 ring-red-100 active:scale-[0.98]"
          style={{ background: SOS_RED }}
        >
          <Siren className="size-9 shrink-0" aria-hidden />
          <span className="text-start">
            <span className="block text-2xl font-black">{t('sos.sendAlert')}</span>
            <span className="block text-sm font-semibold text-white/90">{t('sos.sendAlertSub')}</span>
          </span>
        </button>
      )}

      <EmergencyCallButtons compact />

      <HoldButton
        label={t('sos.stopListening')} sub={t('sos.holdToStop')} icon={MicOff}
        color={STATUS_META.verified.color} onDone={() => { void stopListening() }}
      />
    </div>
  )
}

// ================================================================ alerted

function AlertedView({ s, listening, onDisguise }: { s: ActiveSos; listening: boolean; onDisguise: () => void }) {
  const { t, pick, lang } = useI18n()
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [linkBusy, setLinkBusy] = useState(false)
  const routed = s.routed
  const none = routed !== null && routed.length === 0
  const TriggerIcon = SOS_TRIGGER_ICON[s.trigger] ?? Siren
  // the threat check's reason (AI-assessed) only when Guardian's threat led to the alert, not a manual "Send SOS now"
  const auto = s.kind === 'guardian' && s.threat === 'high' && s.reason

  const shareLink = async () => {
    setLinkBusy(true)
    const url = await ensureTrackLink()
    setLinkBusy(false)
    if (!url) return
    const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> }
    if (nav.share) {
      try { await nav.share({ title: t('sos.trackShareTitle'), text: t('sos.trackShareText'), url }); return } catch { /* cancelled */ }
    }
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2500) } catch { /* no clipboard */ }
  }

  return (
    <div className="flex flex-1 flex-col gap-4 py-4">
      <section className="rounded-3xl bg-white p-5 shadow-lg ring-2 ring-red-200" role="status">
        <div className="flex items-center gap-3">
          <span className="inline-flex size-14 shrink-0 items-center justify-center rounded-full text-white" style={{ background: SOS_RED }}>
            <ShieldCheck className="size-8" aria-hidden />
          </span>
          <div className="min-w-0">
            <h1 className="text-2xl font-black text-red-700">{none ? t('sos.savedNoPolice') : t('sos.alertedTitle')}</h1>
            <p className="text-base text-slate-700">{none ? t('sos.noPoliceNearby') : t('sos.alertedSub')}</p>
          </div>
        </div>
        {routed === null ? (
          <p className="mt-3 flex items-center gap-2 text-sm text-slate-600"><Spinner className="size-4" /> {t('sos.alertedWaiting')}</p>
        ) : routed.length > 0 && (
          <ul className="mt-3 space-y-2">
            {routed.slice(0, 4).map((r, i) => (
              <li key={`${r.org_name}-${i}`} className="flex items-center gap-2 rounded-2xl bg-red-50 px-3 py-2">
                <Siren className="size-5 shrink-0 text-red-700" aria-hidden />
                <span dir="auto" className="min-w-0 flex-1 truncate text-start font-bold">{r.org_name}</span>
                <span dir="ltr" className="font-latin shrink-0 text-sm text-slate-600 tabular-nums">
                  {r.distance_m < 1000 ? `${Math.round(r.distance_m)} m` : `${(r.distance_m / 1000).toFixed(1)} km`}
                </span>
              </li>
            ))}
          </ul>
        )}
        {auto && (
          <p className="mt-3 flex items-start gap-2 text-sm text-slate-700">
            <span className="min-w-0 flex-1">{pick(s.reason!.en, s.reason!.ur)}</span> <AiLabel className="shrink-0" />
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <LocationChip s={s} />
          <Chip icon={TriggerIcon}>{t(`sos.trigger_${s.trigger}`)}</Chip>
          {listening && <Chip icon={Mic}>{t('sos.recordingEvidence')}</Chip>}
        </div>
      </section>

      {s.safeToTalk === null ? (
        <Card className="text-center">
          <p className="text-xl font-black">{t('sos.safeToTalkQ')}</p>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <button type="button" onClick={() => setSafeToTalk('yes')}
              className="min-h-16 rounded-2xl bg-green-600 text-xl font-black text-white shadow active:bg-green-700">{t('sos.yes')}</button>
            <button type="button" onClick={() => { stopVoice(); setSafeToTalk('no') }}
              className="min-h-16 rounded-2xl bg-slate-800 text-xl font-black text-white shadow active:bg-slate-900">{t('sos.no')}</button>
          </div>
        </Card>
      ) : s.safeToTalk === 'no' ? (
        <Card className="flex items-start gap-3">
          <BellOff className="mt-0.5 size-6 shrink-0 text-slate-700" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-bold">{t('sos.silentModeOn')}</p>
            <p className="text-sm text-slate-600">{t('sos.silentModeBody')}</p>
            <button type="button" onClick={onDisguise}
              className="mt-2 inline-flex min-h-12 items-center gap-2 rounded-full bg-slate-800 px-4 font-bold text-white">
              <EyeOff className="size-5" aria-hidden /> {t('sos.disguise')}
            </button>
          </div>
        </Card>
      ) : null}

      <EmergencyCallButtons />

      {!listening && (
        <button type="button" onClick={() => { void startListening({ silent: s.silent }) }}
          className="flex min-h-14 w-full items-center justify-center gap-2 rounded-3xl bg-white font-bold text-slate-800 shadow-sm ring-1 ring-line active:bg-slate-50">
          <Mic className="size-5" aria-hidden /> {t('sos.recordEvidence')}
        </button>
      )}

      <Card>
        <div className="flex items-center gap-2">
          <Link2 className="size-5 text-slate-700" aria-hidden />
          <p className="font-bold">{t('sos.trackTitle')}</p>
        </div>
        <p className="mt-1 text-sm text-slate-600">{t('sos.trackBody')}</p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" onClick={() => { void shareLink() }} disabled={linkBusy}
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-brand-700 px-3 font-bold text-white disabled:opacity-60">
            {linkBusy ? <Spinner className="size-5" /> : copied ? <Copy className="size-5" aria-hidden /> : <Share2 className="size-5" aria-hidden />}
            {copied ? t('sos.copied') : t('sos.shareLink')}
          </button>
          {s.point && (
            <a href={sosSmsHref({ lat: s.point.lat, lng: s.point.lng, trackUrl: s.trackUrl, lang })}
              className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-white px-3 font-bold text-slate-800 ring-1 ring-slate-200 active:bg-slate-50">
              <MessageSquareText className="size-5" aria-hidden /> {t('sos.sms')}
            </a>
          )}
        </div>
      </Card>

      <HoldButton
        label={t('sos.imSafe')} sub={t('sos.imSafeHold')} icon={ShieldCheck} busy={busy}
        color={STATUS_META.verified.color} onDone={() => { setBusy(true); void finishSos().finally(() => setBusy(false)) }}
      />
    </div>
  )
}

// ================================================================ offline

function OfflineView({ s }: { s: ActiveSos }) {
  const { t, lang } = useI18n()
  const loc = useLocationMode()
  const [busy, setBusy] = useState(false)
  const pt = s.point ?? loc.reportPoint ?? { lat: loc.demoPin.lat, lng: loc.demoPin.lng }
  return (
    <div className="flex flex-1 flex-col gap-4 py-4">
      <section className="flex flex-col items-center gap-3 pt-4 text-center" role="alert">
        <span className="inline-flex size-20 items-center justify-center rounded-full bg-amber-100 text-amber-700"><WifiOff className="size-10" aria-hidden /></span>
        <h1 className="text-2xl font-black">{t('sos.offlineTitle')}</h1>
        <p className="max-w-xs text-base text-slate-600">{t('sos.offlineBody')}</p>
      </section>
      <a
        href={sosSmsHref({ lat: pt.lat, lng: pt.lng, trackUrl: s.trackUrl, lang })}
        className="flex min-h-20 w-full items-center justify-center gap-3 rounded-3xl text-xl font-black text-white shadow-xl shadow-red-600/30"
        style={{ background: SOS_RED }}
      >
        <MessageSquareText className="size-8" aria-hidden /> {t('sos.smsSend')}
      </a>
      <EmergencyCallButtons />
      <button
        type="button" disabled={busy}
        onClick={() => { setBusy(true); void (retryActivePanic() ?? Promise.resolve()).finally(() => setBusy(false)) }}
        className="flex min-h-14 w-full items-center justify-center gap-2 rounded-3xl bg-white font-bold text-slate-800 shadow-sm ring-1 ring-line disabled:opacity-60"
      >
        {busy ? <Spinner className="size-5" /> : <RotateCcw className="size-5" aria-hidden />} {t('sos.retry')}
      </button>
      <p className="text-center text-sm text-slate-500">{t('sos.offlineAuto')}</p>
      <HoldButton
        label={t('sos.imSafe')} sub={t('sos.imSafeHold')} icon={ShieldCheck}
        color={STATUS_META.verified.color} onDone={() => { void finishSos() }}
      />
    </div>
  )
}

// ================================================================ ended

function EndedView({ s, onBack, backIcon: BackIcon }: { s: ActiveSos; onBack: () => void; backIcon: typeof ArrowLeft }) {
  const { t } = useI18n()
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 py-6 text-center">
      <span className="inline-flex size-24 items-center justify-center rounded-full bg-green-100 text-green-700"><ShieldCheck className="size-12" aria-hidden /></span>
      <h1 className="text-2xl font-black">{s.endedStatus === 'resolved' ? t('sos.endedResolved') : t('sos.endedSafe')}</h1>
      <p className="max-w-xs text-base text-slate-600">{t('sos.endedBody')}</p>
      <button type="button" onClick={onBack}
        className="flex min-h-16 w-full items-center justify-center gap-3 rounded-3xl bg-white text-lg font-bold text-slate-800 shadow-md ring-1 ring-slate-200 active:bg-slate-100">
        <BackIcon className="size-6" aria-hidden /> {t('sos.back')}
      </button>
    </div>
  )
}

// ================================================================ PIN setup (light sheet)

function PinSheet({ step, onClose, onCreated, onStart }: {
  step: 'create' | { pin: string }
  onClose: () => void
  onCreated: (pin: string) => Promise<void>
  onStart: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center bg-black/40 sm:items-center" role="dialog" aria-modal aria-labelledby="sos-pin-title">
      <div className="w-full max-w-md rounded-t-3xl bg-bg p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-3xl">
        <div className="mb-3 flex items-center gap-2">
          <KeyRound className="size-6 text-slate-700" aria-hidden />
          <h2 id="sos-pin-title" className="flex-1 text-lg font-black">{t('sos.pinTitle')}</h2>
          <button type="button" onClick={onClose} aria-label={t('sos.close')} className="inline-flex size-11 items-center justify-center rounded-full active:bg-slate-200">
            <X className="size-6" />
          </button>
        </div>
        {step === 'create' ? (
          <div className="flex justify-center">
            <PinPad title={t('sos.pinCreate')} sub={t('sos.pinCreateSub')} onComplete={async (pin) => { await onCreated(pin); return true }} />
          </div>
        ) : (
          <div className="space-y-4 text-center">
            <p className="text-base text-slate-700">{t('sos.pinRemember')}</p>
            <p dir="ltr" className="font-latin text-5xl font-black tracking-[0.4em] tabular-nums">{step.pin}</p>
            <p className="text-sm text-slate-600">{t('sos.pinHowExit')}</p>
            <button type="button" onClick={onStart}
              className="flex min-h-16 w-full items-center justify-center gap-2 rounded-3xl bg-slate-800 text-lg font-black text-white">
              <EyeOff className="size-6" aria-hidden /> {t('sos.disguiseGo')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
