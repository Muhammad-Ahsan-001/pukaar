// Building blocks of the light SOS screen. The disguise overlay alone is black (it hides the screen). Owner: W7.
import clsx from 'clsx'
import { Delete, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../lib/i18n'
import { DISGUISE_EXIT_HOLD_MS } from '../../lib/sos'
import { Spinner } from '../ui'
import { SAFE_HOLD_MS } from './sosClient'
import { useHold } from './useHold'

/** Pulsing "listening" ring; the inner disc breathes with the mic level (DOM style writes, no re-renders). */
export function ListeningRing({ color, icon: Icon, pulse, readLevel, size = 208 }: {
  color: string
  icon: LucideIcon
  pulse: boolean
  readLevel?: () => number
  size?: number
}) {
  const inner = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const el = inner.current
    if (!readLevel || !el) return
    let raf = 0
    let last = 0
    let smooth = 0
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      if (now - last < 90) return // ~11 fps is plenty
      last = now
      smooth = smooth * 0.55 + readLevel() * 0.45
      el.style.transform = `scale(${(1 + smooth * 0.22).toFixed(3)})`
    }
    raf = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(raf); el.style.transform = '' }
  }, [readLevel])

  return (
    <div className="relative shrink-0" style={{ width: size, height: size }} aria-hidden>
      {pulse && (
        <>
          <span className="sos-pulse absolute inset-0 rounded-full" style={{ background: color }} />
          <span className="sos-pulse sos-pulse-delay absolute inset-0 rounded-full" style={{ background: color }} />
        </>
      )}
      <span className="absolute inset-4 rounded-full opacity-25 transition-colors duration-500" style={{ background: color }} />
      <span
        ref={inner}
        className="absolute inset-9 flex items-center justify-center rounded-full text-white shadow-2xl ring-8 ring-white transition-[transform,background-color] duration-100"
        style={{ background: color }}
      >
        <Icon className="size-16" />
      </span>
    </div>
  )
}

/** mm:ss since `since` (own 1 s timer so the page does not re-render every second). */
export function Elapsed({ since, className }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  const s = Math.max(0, Math.floor((now - since) / 1000))
  const text = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  return <span dir="ltr" className={clsx('font-latin tabular-nums', className)}>{text}</span>
}

/** Whole seconds left until `until` (ticks 4x a second; never below 0). */
export function useSecondsLeft(until: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (until === null) return
    const id = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(id)
  }, [until])
  return until === null ? 0 : Math.max(0, Math.ceil((until - now) / 1000))
}

/** Big countdown disc: the number in the middle, a ring that empties over `total` seconds. */
export function CountdownDisc({ secondsLeft, total, color, size = 220 }: { secondsLeft: number; total: number; color: string; size?: number }) {
  const stroke = 14
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const frac = Math.max(0, Math.min(1, secondsLeft / total))
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }} role="timer" aria-live="assertive">
      <svg className="absolute inset-0 -rotate-90" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="#fff" stroke="#FEE2E2" strokeWidth={stroke} />
        <circle
          cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - frac)} style={{ transition: 'stroke-dashoffset 250ms linear' }}
        />
      </svg>
      <span className="font-latin absolute inset-0 flex items-center justify-center font-black tabular-nums" style={{ color, fontSize: Math.round(size * (secondsLeft >= 10 ? 0.36 : 0.44)), lineHeight: 1 }}>
        {secondsLeft}
      </span>
    </div>
  )
}

/** Full-width press-and-hold button (fill grows from the start side). Used for "I'm safe" / "Stop". */
export function HoldButton({ label, sub, icon: Icon, color, onDone, busy, disabled, ms = SAFE_HOLD_MS }: {
  label: string
  sub: string
  icon: LucideIcon
  color: string
  onDone: () => void
  busy?: boolean
  disabled?: boolean
  ms?: number
}) {
  const { t } = useI18n()
  const { holding, hint, bind } = useHold(ms, onDone, { disabled: disabled || busy })
  return (
    <button
      type="button"
      {...bind}
      disabled={disabled}
      aria-label={`${label}. ${sub}`}
      className={clsx(
        'relative flex min-h-16 w-full select-none items-center justify-center overflow-hidden rounded-3xl border-2 bg-white px-5 py-3 shadow-sm transition-colors',
        '[touch-action:none] [-webkit-touch-callout:none] [-webkit-user-select:none] disabled:opacity-60',
      )}
      style={{ borderColor: color, color: holding ? '#fff' : color }}
    >
      <span
        aria-hidden
        className="absolute inset-0 origin-left rtl:origin-right"
        style={{
          background: color,
          transform: holding ? 'scaleX(1)' : 'scaleX(0)',
          transition: holding ? `transform ${ms}ms linear` : 'transform 160ms ease-out',
        }}
      />
      <span className="relative flex items-center gap-3 text-start">
        {busy ? <Spinner className="size-7" /> : <Icon className="size-7 shrink-0" />}
        <span>
          <span className="block text-lg font-black">{label}</span>
          <span className={clsx('block text-sm font-semibold', holding ? 'text-white/85' : 'text-slate-600')}>{holding || hint ? t('sos.keepHolding') : sub}</span>
        </span>
      </span>
    </button>
  )
}

/**
 * 4-digit PIN pad with big keys. `dark` is the disguise exit pad (dim grey on black, so it does not light up the
 * room). `onComplete` returns false for a wrong PIN (the dots shake and clear).
 */
export function PinPad({ title, sub, dark = false, onComplete, onCancel }: {
  title: string
  sub?: string
  dark?: boolean
  onComplete: (pin: string) => boolean | Promise<boolean>
  onCancel?: () => void
}) {
  const { t } = useI18n()
  const [pin, setPin] = useState('')
  const [wrong, setWrong] = useState(false)
  const [busy, setBusy] = useState(false)

  const press = (d: string) => {
    if (busy || pin.length >= 4) return
    const next = pin + d
    setWrong(false)
    setPin(next)
    if (next.length === 4) {
      setBusy(true)
      void Promise.resolve(onComplete(next)).then((ok) => {
        setBusy(false)
        if (!ok) { setWrong(true); setPin('') }
      })
    }
  }
  const back = () => { if (!busy) setPin((p) => p.slice(0, -1)) }

  const key = dark
    ? 'bg-neutral-900 text-neutral-500 active:bg-neutral-800'
    : 'bg-white text-ink shadow-sm ring-1 ring-slate-200 active:bg-slate-100'
  return (
    <div className={clsx('flex w-full max-w-xs flex-col items-center gap-4', dark ? 'text-neutral-500' : 'text-ink')}>
      <div className="text-center">
        <p className={clsx('text-lg font-bold', dark ? 'text-neutral-500' : 'text-ink')}>{title}</p>
        {sub && <p className={clsx('mt-1 text-sm', dark ? 'text-neutral-600' : 'text-slate-600')}>{sub}</p>}
      </div>
      <div dir="ltr" className={clsx('flex gap-4', wrong && 'animate-[sos-shake_0.35s]')} aria-live="polite" aria-label={t('sos.pinDigits', { n: pin.length })}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className={clsx('size-4 rounded-full border-2', dark ? 'border-neutral-600' : 'border-slate-400', i < pin.length && (dark ? 'bg-neutral-500' : 'bg-ink'))} />
        ))}
      </div>
      {wrong && <p role="alert" className={clsx('text-sm font-semibold', dark ? 'text-neutral-500' : 'text-red-700')}>{t('sos.pinWrong')}</p>}
      <div dir="ltr" className="grid w-full grid-cols-3 gap-3">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" onClick={() => press(d)} className={clsx('font-latin h-16 rounded-2xl text-2xl font-bold', key)}>{d}</button>
        ))}
        {onCancel ? (
          <button type="button" onClick={onCancel} className={clsx('h-16 rounded-2xl text-sm font-bold', key)}>{t('sos.cancel')}</button>
        ) : <span />}
        <button type="button" onClick={() => press('0')} className={clsx('font-latin h-16 rounded-2xl text-2xl font-bold', key)}>0</button>
        <button type="button" onClick={back} aria-label={t('sos.pinBack')} className={clsx('flex h-16 items-center justify-center rounded-2xl', key)}>
          <Delete className="size-6" />
        </button>
      </div>
    </div>
  )
}

type WakeSentinel = { release: () => Promise<void> }
type WakeLockApi = { request: (type: 'screen') => Promise<WakeSentinel> }

/**
 * Disguise: an all-black screen over everything (Guardian keeps recording underneath, sounds are muted app-wide).
 *  - three quick taps anywhere = SILENT SOS (no sound, no vibration; a tiny dim dot confirms it)
 *  - long-press 3 s anywhere -> PIN pad -> correct PIN exits (no PIN saved: the long-press alone exits)
 *  - the back button cannot leave it (history entry re-pushed)
 */
export function DisguiseOverlay({ hasPin, onTripleTap, onExit, verify }: {
  hasPin: boolean
  onTripleTap: () => void
  onExit: () => void
  verify: (pin: string) => Promise<boolean>
}) {
  const { t } = useI18n()
  const taps = useRef<number[]>([])
  const down = useRef<{ at: number; x: number; y: number } | null>(null)
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const padTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [pad, setPad] = useState(false)
  const [dot, setDot] = useState(false)

  // the back button must not reveal the app
  useEffect(() => {
    try { window.history.pushState(window.history.state, '', window.location.href) } catch { /* ignore */ }
    const onPop = () => { try { window.history.pushState(window.history.state, '', window.location.href) } catch { /* ignore */ } }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // keep the page alive (recording, timers) while the screen looks off
  useEffect(() => {
    const wl = (navigator as unknown as { wakeLock?: WakeLockApi }).wakeLock
    let sentinel: WakeSentinel | null = null
    let on = true
    const acquire = () => {
      if (!wl || sentinel || document.visibilityState !== 'visible') return
      void wl.request('screen').then((s) => { if (on) sentinel = s; else void s.release().catch(() => undefined) }).catch(() => undefined)
    }
    acquire()
    const onVis = () => { if (document.visibilityState === 'visible') { sentinel = null; acquire() } }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      on = false
      document.removeEventListener('visibilitychange', onVis)
      if (sentinel) void sentinel.release().catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') openPad() }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (holdTimer.current) clearTimeout(holdTimer.current)
      if (padTimer.current) clearTimeout(padTimer.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openPad reads refs / stable props only
  }, [])

  function openPad() {
    if (!hasPin) { onExit(); return }
    setPad(true)
    if (padTimer.current) clearTimeout(padTimer.current)
    padTimer.current = setTimeout(() => setPad(false), 25_000) // an unattended pad goes dark again
  }

  const clearHold = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current)
    holdTimer.current = null
  }

  return (
    <div
      className="fixed inset-0 z-[200] flex cursor-none select-none flex-col items-center justify-center bg-black px-6 [touch-action:manipulation] [-webkit-touch-callout:none]"
      onPointerDown={(e) => {
        if (pad) return
        down.current = { at: performance.now(), x: e.clientX, y: e.clientY }
        clearHold()
        holdTimer.current = setTimeout(() => { holdTimer.current = null; down.current = null; openPad() }, DISGUISE_EXIT_HOLD_MS)
      }}
      onPointerMove={(e) => {
        const d = down.current
        if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 24) { clearHold(); down.current = null }
      }}
      onPointerUp={() => {
        const d = down.current
        clearHold()
        down.current = null
        if (pad || !d || performance.now() - d.at > 400) return
        const now = performance.now()
        const recent = taps.current.filter((x) => now - x < 1200)
        recent.push(now)
        taps.current = recent
        if (recent.length >= 3) {
          taps.current = []
          onTripleTap()
          setDot(true)
          setTimeout(() => setDot(false), 2500)
        }
      }}
      onPointerCancel={() => { clearHold(); down.current = null }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {pad ? (
        <PinPad
          dark
          title={t('sos.pinEnter')}
          onComplete={async (pin) => {
            const ok = await verify(pin)
            if (ok) onExit()
            return ok
          }}
          onCancel={() => setPad(false)}
        />
      ) : (
        <p className="sos-fade-out absolute bottom-16 px-6 text-center text-sm text-white/30">{t('sos.disguiseHint')}</p>
      )}
      {dot && <span className="absolute bottom-3 end-3 size-1.5 rounded-full bg-neutral-800" aria-hidden />}
    </div>
  )
}
