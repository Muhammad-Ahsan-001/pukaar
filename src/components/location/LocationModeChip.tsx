// Location mode chip: switch Islamabad demo pin ↔ my location (docs/CONTRACT-PUKAAR.md §6.3; spec §5). Owner: W2.
// variant 'map': a pill on the map that also shows the state (locating / demo responders ready / location off) and
//                opens a sheet with the two choices.
// variant 'settings': a card for the Me page with the same choices inline.
import clsx from 'clsx'
import { ChevronDown, LocateFixed, MapPin, ShieldCheck, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocationModeFull } from '../../hooks/useLocationMode'
import { useI18n } from '../../lib/i18n'
import { Sheet, Spinner } from '../ui'
import { ModeOptions } from './ModeOptions'

export function LocationModeChip({ variant = 'map' }: { variant?: 'map' | 'settings' }) {
  return variant === 'settings' ? <SettingsCard /> : <MapChip />
}

function MapChip() {
  const { t } = useI18n()
  const { mode, gps, gpsState, demoUnits, demoUnitsState } = useLocationModeFull()
  const [open, setOpen] = useState(false)
  const mine = mode === 'my_location'

  let Icon = MapPin
  let label = t('location.chipIslamabad')
  let busy = false
  let warn = false
  let count: number | null = null
  if (mine) {
    Icon = LocateFixed
    label = t('location.chipMine')
    if (gpsState === 'denied' || (!gps && gpsState === 'unavailable')) {
      Icon = TriangleAlert
      label = t('location.chipNoGps')
      warn = true
    } else if (!gps || demoUnitsState === 'loading') {
      busy = true
    } else if (demoUnits.length) {
      count = demoUnits.length
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={`${t('location.chipAria')}: ${label}`}
        title={t('location.chipAria')}
        className={clsx(
          'pointer-events-auto inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full py-1 ps-2 pe-3 text-sm font-bold shadow-md ring-1 transition active:scale-95',
          warn ? 'bg-amber-50 text-amber-900 ring-amber-300' : 'bg-white/95 text-ink ring-brand-200',
        )}
      >
        <span
          aria-hidden
          className={clsx(
            'inline-flex size-7 shrink-0 items-center justify-center rounded-full',
            warn ? 'bg-amber-100' : mine ? 'bg-blue-50 text-blue-700' : 'bg-brand-100 text-brand-700',
          )}
        >
          {busy ? <Spinner className="size-4" /> : <Icon className="size-4" strokeWidth={2.6} />}
        </span>
        <span className="min-w-0 truncate">{label}</span>
        {count !== null && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-safe-soft px-1.5 text-xs text-green-900">
            <ShieldCheck className="size-3.5" aria-hidden />
            <span className="font-latin">{count}</span>
          </span>
        )}
        <ChevronDown className="size-4 shrink-0 text-muted" aria-hidden />
      </button>
      {/* portalled: the chip sits in a pointer-events-none, z-20 map overlay */}
      {open && createPortal(
        <Sheet open onClose={() => setOpen(false)} title={t('location.sheetTitle')}>
          {/* choosing Islamabad closes at once; my location stays open to show the GPS / demo responder status */}
          <ModeOptions onPicked={(m) => { if (m === 'islamabad') setOpen(false) }} />
        </Sheet>,
        document.body,
      )}
    </>
  )
}

function SettingsCard() {
  const { t } = useI18n()
  return (
    <section aria-label={t('location.settingsTitle')} className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <h2 className="flex items-center gap-2 text-base font-bold text-ink">
        <MapPin className="size-5 text-brand-700" aria-hidden />
        {t('location.settingsTitle')}
      </h2>
      <p className="mb-3 mt-0.5 text-sm text-muted">{t('location.settingsHint')}</p>
      <ModeOptions />
    </section>
  )
}
