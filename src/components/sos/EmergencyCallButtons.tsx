// Big call buttons: 1122 / 15 / 16 / 115 (docs/CONTRACT-PUKAAR.md §6.3, §8.5). Owner: W7.
// Plain tel: links from src/config.ts: no session, no network, no AI needed. Red = emergency only.
import clsx from 'clsx'
import { Ambulance, Flame, LifeBuoy, Phone, Shield, type LucideIcon } from 'lucide-react'
import type { EmergencyKey } from '../../lib/contract'
import { EMERGENCY_NUMBERS, telHref } from '../../lib/emergency'
import { useI18n } from '../../lib/i18n'

const ICON: Record<EmergencyKey, LucideIcon> = { rescue: LifeBuoy, police: Shield, fire: Flame, ambulance: Ambulance }

export function EmergencyCallButtons({ compact = false, keys }: { compact?: boolean; keys?: EmergencyKey[] }) {
  const { t, pick } = useI18n()
  const list = keys ? EMERGENCY_NUMBERS.filter((n) => keys.includes(n.key)) : EMERGENCY_NUMBERS
  return (
    <div className={clsx('grid gap-2', compact ? (list.length >= 4 ? 'grid-cols-4' : 'grid-cols-2') : 'grid-cols-2')}>
      {list.map((n) => {
        const Icon = ICON[n.key] ?? Phone
        const label = pick(n.label_en, n.label_ur).replace(/\s*\d+$/, '')
        return (
          <a
            key={n.key}
            href={telHref(n.number)}
            aria-label={t('sos.callAria', { name: label, n: n.number })}
            className={clsx(
              'flex select-none items-center rounded-2xl border-2 border-red-200 bg-white text-red-700 shadow-sm transition active:scale-[0.98] active:bg-red-50',
              compact ? 'min-h-14 flex-col justify-center gap-0.5 px-1 py-1.5' : 'min-h-16 gap-3 px-3 py-2',
            )}
          >
            <span className={clsx('inline-flex shrink-0 items-center justify-center rounded-full bg-red-600 text-white', compact ? 'size-7' : 'size-11')}>
              <Icon className={compact ? 'size-4' : 'size-6'} aria-hidden />
            </span>
            {compact ? (
              <span className="font-latin text-base font-black leading-tight tabular-nums">{n.number}</span>
            ) : (
              <span className="min-w-0 text-start">
                <span className="font-latin block text-2xl font-black leading-tight tabular-nums">{n.number}</span>
                <span className="block text-sm font-semibold text-slate-700">{label}</span>
              </span>
            )}
          </a>
        )
      })}
    </div>
  )
}
