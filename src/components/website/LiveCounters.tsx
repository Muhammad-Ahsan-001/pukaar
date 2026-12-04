import clsx from 'clsx'
import { Building2, CalendarClock, CheckCheck, MapPin, Megaphone, type LucideIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useI18n } from '../../lib/i18n'
import { prefersReducedMotion, type LandingPin } from '../landing/shared'
import { useSiteCounters, type SiteCounters } from './useSiteCounters'

/** Animates 0 → value once (≤ 900 ms), then follows later updates directly. */
function useCount(value: number): number {
  const [n, setN] = useState(0)
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (done || prefersReducedMotion() || value === 0) {
      setN(value)
      setDone(true)
      return
    }
    let raf = 0
    let start = 0
    const tick = (now: number) => {
      start ||= now
      const p = Math.min(1, (now - start) / 900)
      setN(Math.round(value * (1 - (1 - p) ** 3)))
      if (p < 1) raf = requestAnimationFrame(tick)
      else setDone(true)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [value, done])
  return n
}

function Counter({ icon: Icon, value, label, tone }: { icon: LucideIcon; value: number; label: string; tone: string }) {
  const { lang } = useI18n()
  const n = useCount(value)
  return (
    <li className="flex min-w-0 items-center gap-3 rounded-2xl bg-white/90 p-3 shadow-card ring-1 ring-line backdrop-blur sm:flex-col sm:items-start sm:gap-2 sm:p-4">
      <span className={clsx('inline-flex size-10 shrink-0 items-center justify-center rounded-xl', tone)} aria-hidden>
        <Icon className="size-5" />
      </span>
      <span className="min-w-0">
        <span className="font-latin block text-2xl font-black leading-none tracking-tight text-ink tabular-nums sm:text-3xl">
          {n.toLocaleString(lang === 'ur' ? 'en-PK' : 'en-GB')}
        </span>
        <span className="mt-1 block truncate text-sm font-semibold text-muted">{label}</span>
      </span>
    </li>
  )
}

const ITEMS: { key: keyof SiteCounters; icon: LucideIcon; label: string; tone: string }[] = [
  { key: 'active_pins', icon: MapPin, label: 'website.counterActive', tone: 'bg-brand-100 text-brand-700' },
  { key: 'reports_total', icon: Megaphone, label: 'website.counterReports', tone: 'bg-amber-100 text-amber-700' },
  { key: 'resolved_total', icon: CheckCheck, label: 'website.counterResolved', tone: 'bg-safe-soft text-safe' },
  { key: 'responders', icon: Building2, label: 'website.counterResponders', tone: 'bg-indigo-50 text-indigo-600' },
  { key: 'today', icon: CalendarClock, label: 'website.counterToday', tone: 'bg-sky-50 text-sky-700' },
]

/** Hero live counters (site_counters RPC, fallback from map pins). Never shows a fake zero for unknown numbers. */
export function LiveCounters({ pins }: { pins: LandingPin[] | null }) {
  const { t } = useI18n()
  const { counters, source } = useSiteCounters(pins)
  const items = counters ? ITEMS.filter((i) => counters[i.key] !== null) : []

  return (
    <section aria-label={t('website.countersTitle')} className="w-full">
      <p className="mb-2 flex items-center gap-2 text-sm font-bold text-ink/80">
        <span className="lp-live-dot" aria-hidden />
        {t('website.countersTitle')}
      </p>
      {source === 'loading' ? (
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="h-[4.25rem] animate-pulse rounded-2xl bg-white/70 ring-1 ring-line sm:h-28" />
          ))}
        </ul>
      ) : items.length === 0 ? (
        <p className="rounded-2xl bg-white/80 px-4 py-3 text-sm text-muted ring-1 ring-line">{t('website.countersNone')}</p>
      ) : (
        <ul className={clsx('grid grid-cols-2 gap-2 sm:gap-3 [&>li:last-child:nth-child(odd)]:col-span-2 sm:[&>li:last-child:nth-child(odd)]:col-span-1', items.length >= 5 ? 'sm:grid-cols-5' : items.length === 4 ? 'sm:grid-cols-4' : 'sm:grid-cols-3')}>
          {items.map((i) => (
            <Counter key={i.key} icon={i.icon} value={counters?.[i.key] ?? 0} label={t(i.label)} tone={i.tone} />
          ))}
        </ul>
      )}
    </section>
  )
}
