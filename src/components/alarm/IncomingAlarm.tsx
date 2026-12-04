// Full-screen incoming-emergency alarm: looping siren, vibration, Acknowledge / Can't take, escalation countdown
// (docs/CONTRACT-PUKAAR.md §6.3, spec §7). Owner: W6. Light screen, red only for emergencies; never shown while the
// device is disguised. Strings live in the startup `alerts` namespace so any page can ring it.
import clsx from 'clsx'
import {
  ArrowLeft, BellOff, BellRing, Check, CircleHelp, Copy, Eye, Hand, Hourglass, MapPinOff, Siren, TriangleAlert, Wrench,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { categoryMeta, EMERGENCY_CATEGORIES, URGENCY_META } from '../../lib/categories'
import type { PlaybookKey, Urgency } from '../../lib/contract'
import { isDisguised, onDisguiseChange } from '../../lib/disguise'
import { useI18n } from '../../lib/i18n'
import { stopVibration, useAudioUnlocked, useSoundEnabled, vibrate } from './audio'
import { DECLINE_REASONS, type DeclineReason } from './rules'
import { startSiren } from './siren'
import './alarm.css'

const LRI = String.fromCharCode(0x2066)
const PDI = String.fromCharCode(0x2069)

const REASON_ICON: Record<DeclineReason, LucideIcon> = {
  busy: Hourglass,
  too_far: MapPinOff,
  no_capability: Wrench,
  duplicate: Copy,
  other: CircleHelp,
}

function useDisguised(): boolean {
  return useSyncExternalStore(onDisguiseChange, isDisguised, () => false)
}

/** Re-render every second while `on`. */
function useSecondTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [on])
  return now
}

function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

export interface IncomingAlarmProps {
  open: boolean
  title: string
  body: string
  urgency: Urgency
  category?: PlaybookKey | null
  onAck(): void
  onDecline?(): void
  // ---- optional W6 additions (contract §0.2: optional fields only) ----
  /** "Can't take" opens a reason picker and calls this with the reason (falls back to onDecline) */
  onDeclineReason?(reason: DeclineReason): void
  /** small "View details" link: closes the alarm screen without acting */
  onView?(): void
  /** when the unit was alerted (live "1:12 ago" timer + escalation countdown) */
  alertedAt?: string | null
  /** seconds until the server escalates to the next unit (ackTimeoutS) */
  escalateAfterS?: number | null
  /** the server already alerted the next unit */
  escalated?: boolean
  /** dispatch-first: routed before AI checks */
  unconfirmed?: boolean
  /** SOS (women's safety / Guardian): siren icon + SOS wording */
  sos?: boolean
  /** more alarms waiting behind this one */
  more?: number
  /** an action is in flight */
  pending?: boolean
  /** extra content under the body (attribute chips, distance) */
  details?: ReactNode
}

export function IncomingAlarm(p: IncomingAlarmProps) {
  const { t, dir } = useI18n()
  const disguised = useDisguised()
  const visible = p.open && !disguised
  const sound = useSoundEnabled()
  const unlocked = useAudioUnlocked()
  const [muted, setMuted] = useState(false)
  const [picking, setPicking] = useState(false)
  const ackRef = useRef<HTMLButtonElement>(null)
  const now = useSecondTick(visible)

  // a new alarm (different title / time) starts loud again with the main buttons
  const identity = `${p.title}|${p.alertedAt ?? ''}`
  const [lastIdentity, setLastIdentity] = useState(identity)
  if (identity !== lastIdentity) {
    setLastIdentity(identity)
    setMuted(false)
    setPicking(false)
  }

  // looping siren + vibration while visible (restarts once the browser unlocks audio)
  useEffect(() => {
    if (!visible || muted || !sound) return
    const stop = startSiren()
    vibrate([700, 200, 700, 200, 700])
    const id = window.setInterval(() => vibrate([700, 200, 700]), 2600)
    return () => {
      stop()
      window.clearInterval(id)
      stopVibration()
    }
  }, [visible, muted, sound, unlocked, identity])

  useEffect(() => {
    if (!visible) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const focus = window.setTimeout(() => ackRef.current?.focus(), 50)
    return () => {
      document.body.style.overflow = prev
      window.clearTimeout(focus)
    }
  }, [visible])

  if (!visible) return null

  const meta = categoryMeta(p.sos ? 'sos' : p.category ?? 'other')
  const Icon = p.sos ? Siren : meta.icon
  const emergency = p.sos || p.urgency === 'critical' || EMERGENCY_CATEGORIES.has((p.category ?? 'other') as PlaybookKey)
  const band = emergency ? '#DC2626' : meta.color
  const urg = URGENCY_META[p.urgency] ?? URGENCY_META.medium
  const alertedMs = p.alertedAt ? Date.parse(p.alertedAt) : NaN
  const elapsed = Number.isFinite(alertedMs) ? Math.max(0, now - alertedMs) : null
  const limitMs = p.escalateAfterS ? p.escalateAfterS * 1000 : null
  const leftMs = elapsed != null && limitMs != null ? limitMs - elapsed : null
  const progress = leftMs != null && limitMs ? Math.max(0, Math.min(1, leftMs / limitMs)) : null
  const decline = () => {
    if (p.onDeclineReason) setPicking(true)
    else p.onDecline?.()
  }
  const canDecline = Boolean(p.onDeclineReason || p.onDecline)

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="pukaar-alarm-title"
      aria-describedby="pukaar-alarm-body"
      dir={dir}
      className="fixed inset-0 z-[70] flex flex-col overflow-hidden bg-[#FBF8F3]"
    >
      {/* band: what kind of alert */}
      <div className="relative px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-5 text-white" style={{ background: band }}>
        <div className="flex items-center gap-3">
          <span className="relative inline-flex size-16 shrink-0 items-center justify-center rounded-full bg-white" style={{ color: band }}>
            <span aria-hidden className="pukaar-alarm-ring absolute inset-0 rounded-full bg-white/70" />
            <Icon className="relative size-9" strokeWidth={2.4} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-black tracking-wide uppercase opacity-95">
              {p.sos ? t('alerts.alarm_sosLabel') : emergency ? t('alerts.alarm_emergencyLabel') : t('alerts.alarm_newLabel')}
            </p>
            <p className="text-lg font-bold">{p.sos ? t('alerts.alarm_sosSub') : (dir === 'rtl' ? meta.ur : meta.en)}</p>
          </div>
          <button
            type="button"
            onClick={() => setMuted((m) => !m)}
            aria-pressed={muted}
            aria-label={muted ? t('alerts.alarm_unmute') : t('alerts.alarm_mute')}
            title={muted ? t('alerts.alarm_unmute') : t('alerts.alarm_mute')}
            className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-white/20 text-white ring-1 ring-white/40"
          >
            {muted || !sound ? <BellOff className="size-6" /> : <BellRing className="size-6" />}
          </button>
        </div>
        {(p.more ?? 0) > 0 && (
          <span className="absolute end-4 -bottom-3 rounded-full bg-white px-3 py-1 text-sm font-black shadow" style={{ color: band }}>
            {t('alerts.alarm_more', { n: p.more ?? 0 })}
          </span>
        )}
      </div>

      {/* what happened */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-5 pb-4">
        <div className="mx-auto flex max-w-xl flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full px-3 py-1 text-sm font-bold text-white" style={{ background: urg.color }}>
              {dir === 'rtl' ? urg.ur : urg.en}
            </span>
            {p.unconfirmed && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-3 py-1 text-sm font-bold text-amber-900">
                <TriangleAlert className="size-4" /> {t('alerts.alarm_unconfirmed')}
              </span>
            )}
            {elapsed != null && (
              <span className="font-latin ms-auto text-base font-bold text-slate-600" role="timer" aria-live="off">
                {t('alerts.alarm_since', { time: LRI + mmss(elapsed) + PDI })}
              </span>
            )}
          </div>
          <h2 id="pukaar-alarm-title" dir="auto" className="text-2xl leading-snug font-black text-ink sm:text-3xl">{p.title}</h2>
          {p.body && <p id="pukaar-alarm-body" dir="auto" className="text-lg leading-relaxed text-slate-700">{p.body}</p>}
          {p.details}

          {leftMs != null && !picking && (
            <div className={clsx('rounded-2xl border p-3', leftMs > 0 && !p.escalated ? 'border-amber-200 bg-amber-50' : 'border-slate-200 bg-white')}>
              <p className="text-base font-bold text-ink">
                {leftMs > 0 && !p.escalated
                  ? t('alerts.alarm_escalatesIn', { time: LRI + mmss(leftMs) + PDI })
                  : p.escalated ? t('alerts.alarm_escalated') : t('alerts.alarm_escalating')}
              </p>
              {progress != null && leftMs > 0 && !p.escalated && (
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-amber-100" aria-hidden>
                  <div className="h-full rounded-full bg-amber-500 transition-[width] duration-1000 ease-linear motion-reduce:transition-none"
                    style={{ width: `${Math.round(progress * 100)}%` }} />
                </div>
              )}
            </div>
          )}
          {!sound && <p className="rounded-xl bg-slate-100 p-2 text-sm font-semibold text-slate-700">{t('alerts.alarm_soundOff')}</p>}
          {sound && !unlocked && <p className="rounded-xl bg-slate-100 p-2 text-sm font-semibold text-slate-700">{t('alerts.alarm_tapForSound')}</p>}
        </div>
      </div>

      {/* actions */}
      <div className="border-t border-slate-200 bg-white px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto flex max-w-xl flex-col gap-2">
          {picking ? (
            <>
              <p className="text-center text-lg font-bold text-ink">{t('alerts.alarm_whyDecline')}</p>
              <div className="grid grid-cols-2 gap-2">
                {DECLINE_REASONS.map((r) => {
                  const RIcon = REASON_ICON[r]
                  return (
                    <button
                      key={r}
                      type="button"
                      disabled={p.pending}
                      onClick={() => { setPicking(false); p.onDeclineReason?.(r) }}
                      className={clsx(
                        'inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl border-2 border-slate-200 bg-white px-3 text-base font-bold text-ink active:scale-[0.98] disabled:opacity-60',
                        r === 'other' && 'col-span-2',
                      )}
                    >
                      <RIcon className="size-5 shrink-0" /> {t(`alerts.decline_${r}`)}
                    </button>
                  )
                })}
              </div>
              <button type="button" onClick={() => setPicking(false)}
                className="inline-flex min-h-12 items-center justify-center gap-2 text-base font-bold text-slate-600">
                <ArrowLeft className="size-5 rtl:rotate-180" /> {t('alerts.alarm_back')}
              </button>
            </>
          ) : (
            <>
              <button
                ref={ackRef}
                type="button"
                disabled={p.pending}
                onClick={p.onAck}
                className="inline-flex min-h-16 items-center justify-center gap-3 rounded-2xl bg-green-600 px-4 text-xl font-black text-white shadow-md active:scale-[0.98] disabled:opacity-60"
              >
                <Check className="size-7" strokeWidth={3} /> {t('alerts.alarm_ack')}
              </button>
              <div className="flex gap-2">
                {canDecline && (
                  <button
                    type="button"
                    disabled={p.pending}
                    onClick={decline}
                    className="inline-flex min-h-14 flex-1 items-center justify-center gap-2 rounded-2xl border-2 border-slate-300 bg-white px-3 text-lg font-bold text-ink active:scale-[0.98] disabled:opacity-60"
                  >
                    <Hand className="size-6" /> {t('alerts.alarm_decline')}
                  </button>
                )}
                {p.onView && (
                  <button
                    type="button"
                    onClick={p.onView}
                    className="inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl px-4 text-base font-bold text-slate-600 hover:bg-slate-50"
                  >
                    <Eye className="size-5" /> {t('alerts.alarm_view')}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
