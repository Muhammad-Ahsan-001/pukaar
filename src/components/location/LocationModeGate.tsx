// First-load explainer → permission → > 40 km modal (docs/CONTRACT-PUKAAR.md §6.3, §11 W2; spec §5). Owner: W2.
// Shown once per device (the choice is remembered in localStorage + profiles.location_mode), only on citizen-facing
// routes and never over SOS, onboarding, dashboards or admin. Steps:
//   explain  "why we need your location" → [Share my location] / [Not now, use Islamabad]
//   locating one GPS fix (≤ 10 s)
//   far      > 40 km from Islamabad: the spec's modal → [Use my location] / [Stay in Islamabad]
//   denied / unavailable → Islamabad mode, one calm sentence, [OK]
// Within 40 km of Islamabad the real GPS is used (my_location) without another question. Permission already granted →
// no explainer (silent fix, then the far modal if needed); permission already blocked → Islamabad, silently.
import { LocateFixed, MapPin, MapPinned, Navigation } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useAuth } from '../../hooks/useAuth'
import { isFarFromIslamabad, useLocationModeFull } from '../../hooks/useLocationMode'
import { useI18n } from '../../lib/i18n'
import { Spinner } from '../ui'
import { VoiceGuide } from '../voice/VoiceGuide'

type Step = 'idle' | 'explain' | 'locating' | 'far' | 'denied' | 'unavailable' | 'done'

/** Citizen-facing app routes where the first-load question may appear (router paths, without /app). */
const APP_GATE_PATHS = new Set(['/login', '/home', '/map', '/report', '/hamdard', '/qatra', '/milgayi', '/me'])

function gateAllowedHere(pathname: string): boolean {
  const inApp = typeof window !== 'undefined' && /^\/app(\/|$)/.test(window.location.pathname)
  // website router (if the integrator mounts the gate there too): only the home page
  if (!inApp) return pathname === '/'
  return APP_GATE_PATHS.has(pathname)
}

export function LocationModeGate() {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const { loading: authLoading, role } = useAuth()
  const { mode, setMode, locateOnce, distanceKm } = useLocationModeFull()
  const [step, setStep] = useState<Step>('idle')
  const started = useRef(false)

  const allowedRoute = gateAllowedHere(pathname)
  // responders, NGOs, command and admin work from dashboards: their device's mode is irrelevant
  const citizenLike = !role || role === 'citizen'
  const eligible = allowedRoute && !authLoading && citizenLike

  const runLocate = useCallback(async (silent: boolean) => {
    setStep('locating')
    const r = await locateOnce(10_000)
    if (r.fix) {
      if (isFarFromIslamabad(r.fix)) { setStep('far'); return }
      await setMode('my_location')
      setStep('done')
      return
    }
    await setMode('islamabad')
    setStep(silent ? 'done' : r.error === 'denied' ? 'denied' : 'unavailable')
  }, [locateOnce, setMode])

  // start once, when no mode has been chosen on this device / account yet
  useEffect(() => {
    if (!eligible || mode || started.current) return
    started.current = true
    let cancelled = false
    let resolved = false
    const query = typeof navigator !== 'undefined' && navigator.permissions?.query
      ? navigator.permissions.query({ name: 'geolocation' as PermissionName }).then((s) => s.state, () => 'prompt' as const)
      : Promise.resolve('prompt' as const)
    void query.then((state) => {
      resolved = true
      if (cancelled) { started.current = false; return }
      if (state === 'granted') void runLocate(true)
      else if (state === 'denied') { void setMode('islamabad'); setStep('done') }
      else setStep('explain')
    })
    // left the route before the permission check answered: start again next time
    return () => { cancelled = true; if (!resolved) started.current = false }
  }, [eligible, mode, runLocate, setMode])

  // a mode arrived from elsewhere (profile of a signed-in account, the map chip): close the explainer
  useEffect(() => {
    if (mode && step === 'explain') setStep('done')
  }, [mode, step])

  const stay = useCallback(() => { void setMode('islamabad'); setStep('done') }, [setMode])
  const useMine = useCallback(() => { void setMode('my_location'); setStep('done') }, [setMode])

  const open = step === 'explain' || step === 'locating' || step === 'far' || step === 'denied' || step === 'unavailable'
  useEffect(() => {
    if (!open || !allowedRoute) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (step === 'explain' || step === 'far') stay()
      else if (step === 'denied' || step === 'unavailable') setStep('done')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, allowedRoute, step, stay])

  if (!open || !allowedRoute) return null

  const titleId = 'pk-locgate-title'
  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div aria-hidden className="absolute inset-0 bg-ink/40" />
      {/* small phones / large font: the far modal in Urdu is ~500 px tall, so let it scroll instead of hiding the buttons */}
      <div className="relative z-10 max-h-[100dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-3xl bg-card p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-3xl">
        {step === 'explain' && (
          <>
            <Hero icon={MapPin} />
            <div className="mt-3 flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <h2 id={titleId} className="text-xl font-bold leading-normal text-ink">{t('location.whyTitle')}</h2>
                <p className="mt-1 text-base leading-loose text-muted">{t('location.whyBody')}</p>
              </div>
              <VoiceGuide prompt="locationWhy" size={48} label={false} />
            </div>
            <div className="mt-5 flex flex-col gap-3">
              <BigButton primary icon={LocateFixed} onClick={() => void runLocate(false)} autoFocus>{t('location.whyAllow')}</BigButton>
              <BigButton icon={MapPinned} onClick={stay}>{t('location.whyLater')}</BigButton>
            </div>
          </>
        )}

        {step === 'locating' && (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <Spinner className="size-10 text-brand-700" />
            <p id={titleId} className="text-lg font-bold text-ink">{t('location.locating')}</p>
          </div>
        )}

        {step === 'far' && (
          <>
            <Hero icon={Navigation} />
            <div className="mt-3 flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <h2 id={titleId} className="text-xl font-bold leading-normal text-ink">{t('location.farTitle')}</h2>
                {distanceKm !== null && (
                  <p className="text-sm font-semibold text-brand-700">{t('location.farDistance', { km: Math.round(distanceKm) })}</p>
                )}
              </div>
              <VoiceGuide prompt="farFromIslamabad" autoPlay size={48} label={false} />
            </div>
            <p className="mt-2 text-base leading-loose text-ink">{t('location.farBody')}</p>
            {/* the spec's exact sentence, in Roman Urdu, for readers who read Urdu in Latin script */}
            <p lang="ur-Latn" dir="ltr" className="font-latin mt-2 rounded-2xl bg-brand-50 px-3 py-2 text-sm text-brand-900">
              {t('location.farRoman')}
            </p>
            <div className="mt-5 flex flex-col gap-3">
              {/* spec order; Islamabad (the default with live activity) is the filled, safe choice */}
              <BigButton icon={LocateFixed} onClick={useMine} sub="Use my location">{t('location.farUseMine')}</BigButton>
              <BigButton primary icon={MapPinned} onClick={stay} sub="Stay in Islamabad" autoFocus>{t('location.farStay')}</BigButton>
            </div>
          </>
        )}

        {(step === 'denied' || step === 'unavailable') && (
          <>
            <Hero icon={MapPinned} />
            <h2 id={titleId} className="mt-3 text-xl font-bold leading-normal text-ink">{t('location.deniedTitle')}</h2>
            <p className="mt-1 text-base leading-loose text-muted">{t(step === 'denied' ? 'location.deniedBody' : 'location.unavailableBody')}</p>
            <div className="mt-5">
              <BigButton primary onClick={() => setStep('done')} autoFocus>{t('location.ok')}</BigButton>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function Hero({ icon: Icon }: { icon: typeof MapPin }) {
  return (
    <div className="flex justify-center">
      <span className="inline-flex size-16 items-center justify-center rounded-full bg-brand-100 text-brand-700 ring-8 ring-brand-50">
        <Icon className="size-8" strokeWidth={2.4} aria-hidden />
      </span>
    </div>
  )
}

function BigButton({ primary, icon: Icon, onClick, children, sub, autoFocus }: {
  primary?: boolean
  icon?: typeof MapPin
  onClick: () => void
  children: string
  /** small English line under an Urdu label (the spec's button text) */
  sub?: string
  autoFocus?: boolean
}) {
  const { lang } = useI18n()
  return (
    <button
      type="button"
      onClick={onClick}
      autoFocus={autoFocus}
      className={
        primary
          ? 'flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand-700 px-4 text-lg font-bold text-white shadow-md transition active:scale-[0.98]'
          : 'flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl border-2 border-line bg-white px-4 text-lg font-bold text-ink transition active:scale-[0.98]'
      }
    >
      {Icon && <Icon className="size-6 shrink-0" strokeWidth={2.4} aria-hidden />}
      <span className="flex flex-col items-center leading-tight">
        <span>{children}</span>
        {sub && lang === 'ur' && <span className="font-latin text-xs font-semibold opacity-80">{sub}</span>}
      </span>
    </button>
  )
}
