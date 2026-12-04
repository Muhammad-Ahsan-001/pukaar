// Quick-reply chips under Hamdard's question ("Haan" / "Nahi" / "80" / "6 ghante" / "Pata nahi") (§2.3). Owner: W3.
// Big pills (≥ 48 px) so a first-time user can answer with one tap instead of typing.
import clsx from 'clsx'
import { Check, CircleHelp, X } from 'lucide-react'
import type { QuickReplyChip } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'

const ICONS = { check: Check, x: X, help: CircleHelp } as const

export function QuickReplyChips({ chips, onPick, disabled, className }: {
  chips: QuickReplyChip[]
  onPick(c: QuickReplyChip): void
  disabled?: boolean
  className?: string
}) {
  const { pick } = useI18n()
  if (!chips.length) return null
  return (
    <div className={clsx('flex flex-wrap gap-2', className)} role="group">
      {chips.map((c) => {
        const Icon = c.icon && c.icon in ICONS ? ICONS[c.icon as keyof typeof ICONS] : null
        const unknown = c.value === 'unknown'
        return (
          <button
            key={`${c.key}:${c.value}`}
            type="button"
            disabled={disabled}
            onClick={() => onPick(c)}
            className={clsx(
              'hd-pop inline-flex min-h-12 items-center gap-1.5 rounded-full px-4 text-base font-semibold shadow-sm transition active:scale-[0.97] disabled:opacity-50',
              unknown ? 'bg-white text-slate-600 ring-1 ring-slate-200' : 'bg-white text-brand-700 ring-2 ring-brand-100 hover:bg-brand-50',
            )}
          >
            {Icon && <Icon className="size-5" aria-hidden />}
            <span dir="auto">{pick(c.label_en, c.label_ur)}</span>
          </button>
        )
      })}
    </div>
  )
}
