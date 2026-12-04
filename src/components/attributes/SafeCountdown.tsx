// Live "safe for 5h 40m · until 03:00" chip (docs/CONTRACT-PUKAAR.md §6.3, §9). Owner: W5.
// Epoch maths only (device timezone never matters); the clock is shown in Pakistan time with fmtPk.
import clsx from 'clsx'
import { Hourglass } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { fmtCountdown, fmtPk } from '../../lib/time'
import { FOOD_TONE, foodTone, isolateLtr, useTicker } from '../food/time'

export function SafeCountdown(p: { until: string; compact?: boolean }) {
  const { t, lang } = useI18n()
  const now = useTicker(15_000, Boolean(p.until))
  const end = Date.parse(p.until)
  if (!Number.isFinite(end)) return null
  const left = end - now
  const tone = FOOD_TONE[foodTone(left)]
  const clock = isolateLtr(fmtPk(p.until, lang))
  const text = left > 0
    ? (p.compact ? fmtCountdown(left, lang) : t('report.safeFor', { left: fmtCountdown(left, lang), time: clock }))
    : t('report.expiredAt', { time: clock })
  return (
    <span
      role="timer"
      className={clsx('inline-flex items-center gap-1.5 rounded-full font-semibold', p.compact ? 'px-2 py-0.5 text-xs' : 'px-3 py-1.5 text-sm')}
      style={{ background: tone.soft, color: tone.color }}
      title={t('report.safeUntil', { time: clock })}
    >
      <Hourglass className={p.compact ? 'size-3.5' : 'size-4'} />
      <span dir="auto">{text}</span>
    </span>
  )
}
