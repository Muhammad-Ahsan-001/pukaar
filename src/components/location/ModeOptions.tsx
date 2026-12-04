// The two location-mode choices as big radio cards + a one-line status (owner W2). Used by the map chip's sheet and
// the Me page settings card.
import clsx from 'clsx'
import { Check, LocateFixed, MapPin, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react'
import { useAuth } from '../../hooks/useAuth'
import { useLocationModeFull } from '../../hooks/useLocationMode'
import { useI18n } from '../../lib/i18n'
import type { LocationMode } from '../../lib/contract'
import { Spinner } from '../ui'

export function ModeOptions({ onPicked }: { onPicked?: (m: LocationMode) => void }) {
  const { t } = useI18n()
  const { mode, setMode } = useLocationModeFull()
  const current: LocationMode = mode ?? 'islamabad'

  const pick = (m: LocationMode) => {
    void setMode(m)
    onPicked?.(m)
  }

  const options: { m: LocationMode; icon: typeof MapPin; title: string; body: string }[] = [
    { m: 'islamabad', icon: MapPin, title: t('location.optIslamabadTitle'), body: t('location.optIslamabadBody') },
    { m: 'my_location', icon: LocateFixed, title: t('location.optMineTitle'), body: t('location.optMineBody') },
  ]

  return (
    <div role="radiogroup" aria-label={t('location.sheetTitle')} className="flex flex-col gap-3">
      {options.map(({ m, icon: Icon, title, body }) => {
        const on = current === m
        return (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => pick(m)}
            className={clsx(
              'flex min-h-20 w-full items-center gap-3 rounded-2xl border-2 p-3 text-start transition active:scale-[0.99]',
              on ? 'border-brand-600 bg-brand-50' : 'border-line bg-card hover:bg-brand-50/40',
            )}
          >
            <span
              className={clsx(
                'inline-flex size-12 shrink-0 items-center justify-center rounded-full',
                on ? 'bg-brand-600 text-white' : 'bg-brand-100 text-brand-700',
              )}
            >
              <Icon className="size-6" strokeWidth={2.4} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-base font-bold leading-normal text-ink">{title}</span>
              <span className="block text-sm leading-relaxed text-muted">{body}</span>
            </span>
            <span
              aria-hidden
              className={clsx(
                'inline-flex size-7 shrink-0 items-center justify-center rounded-full border-2',
                on ? 'border-brand-600 bg-brand-600 text-white' : 'border-slate-300 bg-white',
              )}
            >
              {on && <Check className="size-4" strokeWidth={3} />}
            </span>
          </button>
        )
      })}
      <ModeStatus />
    </div>
  )
}

/** One calm line under the choices: GPS / demo responder state in my-location mode. */
export function ModeStatus() {
  const { t } = useI18n()
  const { session } = useAuth()
  const { mode, gpsState, gps, demoUnits, demoUnitsState, refreshDemoUnits } = useLocationModeFull()
  if (mode !== 'my_location') return null

  let icon = <Spinner className="size-5 text-brand-700" />
  let text = t('location.gpsWaiting')
  let tone = 'bg-brand-50 text-brand-800'
  let retry = false
  if (gpsState === 'denied') {
    icon = <TriangleAlert className="size-5 shrink-0" />
    text = t('location.gpsDenied')
    tone = 'bg-amber-50 text-amber-900'
  } else if (!gps) {
    if (gpsState === 'unavailable') {
      icon = <TriangleAlert className="size-5 shrink-0" />
      text = t('map.locationUnavailable')
      tone = 'bg-amber-50 text-amber-900'
    }
  } else if (!session) {
    icon = <ShieldCheck className="size-5 shrink-0" />
    text = t('location.unitsSignIn')
  } else if (demoUnitsState === 'error') {
    icon = <TriangleAlert className="size-5 shrink-0" />
    text = t('location.unitsError')
    tone = 'bg-amber-50 text-amber-900'
    retry = true
  } else if (demoUnitsState === 'ok' && demoUnits.length) {
    icon = <ShieldCheck className="size-5 shrink-0" />
    text = t('location.unitsReady', { n: demoUnits.length })
    tone = 'bg-safe-soft text-green-900'
  } else if (demoUnitsState === 'ok') {
    // answered with no unit (outside Pakistan, or the demo accounts are missing): reports still ring the demo teams
    icon = <ShieldCheck className="size-5 shrink-0" />
    text = t('location.unitsNone')
    retry = true
  } else {
    // loading, or about to load (GPS just arrived)
    text = t('location.unitsLoading')
  }

  return (
    <div role="status" aria-live="polite" className={clsx('flex items-center gap-2 rounded-2xl px-3 py-2.5 text-sm font-semibold', tone)}>
      {icon}
      <span className="min-w-0 flex-1">{text}</span>
      {retry && (
        <button
          type="button"
          onClick={() => void refreshDemoUnits()}
          aria-label={t('location.unitsRetry')}
          title={t('location.unitsRetry')}
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-white text-amber-900 shadow-sm"
        >
          <RefreshCw className="size-5" />
        </button>
      )}
    </div>
  )
}
