// Small Qatra building blocks (owner W8): group badge, status pills and stepper, fraud flags, compatible groups,
// "needed by" with a live countdown, blood group picker, units stepper and the decision timeline.
// Rose = the Qatra module colour (CATEGORY/MODULE_META.blood); red stays for emergencies only.
import clsx from 'clsx'
import {
  BadgeCheck, CircleCheck, Clock, Droplet, Loader2, Minus, Plus, ShieldAlert, Sparkles, TriangleAlert, type LucideIcon,
} from 'lucide-react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { useCountdown } from '../../hooks/useCountdown'
import { BLOOD_GROUPS, compatibleDonorGroups, HOLD_FLAGS } from '../../lib/blood'
import type { AgentTraceRow, BloodGroup, BloodRequestView, DonorResponseView } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { fmtPk } from '../../lib/time'
import { AiLabel } from '../ui'

export const ROSE = { color: '#BE123C', soft: '#FFE4E6' }

export function GroupBadge({ group, size = 56, muted, className }: { group: BloodGroup | string; size?: number; muted?: boolean; className?: string }) {
  return (
    <span
      dir="ltr"
      className={clsx('font-latin inline-flex shrink-0 items-center justify-center rounded-full font-black leading-none', muted ? 'bg-rose-50 text-rose-700 ring-2 ring-rose-200' : 'bg-rose-700 text-white shadow-sm', className)}
      style={{ width: size, height: size, fontSize: Math.round(size * (String(group).length > 2 ? 0.32 : 0.38)) }}
      aria-label={String(group)}
    >
      {group}
    </span>
  )
}

const STATUS_STYLE: Record<BloodRequestView['status'], string> = {
  held: 'bg-amber-100 text-amber-900',
  open: 'bg-rose-50 text-rose-800',
  matching: 'bg-rose-50 text-rose-800',
  donor_en_route: 'bg-sky-100 text-sky-900',
  fulfilled: 'bg-green-100 text-green-800',
  cancelled: 'bg-slate-100 text-slate-600',
  expired: 'bg-slate-100 text-slate-600',
}

export function RequestStatusPill({ status, standby, className }: { status: BloodRequestView['status']; standby?: boolean; className?: string }) {
  const { t } = useI18n()
  const label = standby && status === 'held' ? t('qatra.status_standby') : t(`qatra.status_${status}`)
  return (
    <span className={clsx('inline-flex min-h-7 items-center gap-1 rounded-full px-2.5 text-sm font-bold', STATUS_STYLE[status] ?? STATUS_STYLE.open, className)}>
      {status === 'fulfilled' ? <CircleCheck className="size-4" aria-hidden /> : status === 'held' ? <ShieldAlert className="size-4" aria-hidden /> : null}
      {label}
    </span>
  )
}

const DSTATUS_STYLE: Record<DonorResponseView['status'], string> = {
  notified: 'bg-slate-100 text-slate-700',
  accepted: 'bg-sky-100 text-sky-900',
  en_route: 'bg-sky-100 text-sky-900',
  arrived: 'bg-amber-100 text-amber-900',
  donated: 'bg-green-100 text-green-800',
  declined: 'bg-slate-100 text-slate-500',
  released: 'bg-slate-100 text-slate-500',
  cancelled: 'bg-slate-100 text-slate-500',
}

export function DonorStatusPill({ status }: { status: DonorResponseView['status'] }) {
  const { t } = useI18n()
  return (
    <span className={clsx('inline-flex min-h-7 items-center rounded-full px-2.5 text-sm font-bold', DSTATUS_STYLE[status] ?? DSTATUS_STYLE.notified)}>
      {t(`qatra.dstatus_${status}`)}
    </span>
  )
}

/** Fraud / caution flags; hold flags in amber with the "held until verified" meaning. */
export function FlagChips({ flags, className }: { flags: string[]; className?: string }) {
  const { t } = useI18n()
  if (!flags.length) return null
  return (
    <div className={clsx('flex flex-wrap gap-1.5', className)}>
      {flags.map((f) => {
        const hold = (HOLD_FLAGS as string[]).includes(f)
        return (
          <span key={f} className={clsx('inline-flex min-h-7 items-center gap-1 rounded-full px-2.5 text-sm font-semibold', hold ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-700')}>
            <TriangleAlert className="size-3.5" aria-hidden /> {t(`qatra.flag_${f}`)}
          </span>
        )
      })}
    </div>
  )
}

export function CompatibleGroups({ group, className }: { group: BloodGroup; className?: string }) {
  const { t } = useI18n()
  return (
    <div className={clsx('flex flex-wrap items-center gap-1.5', className)}>
      <span className="text-sm text-slate-600">{t('qatra.canReceiveFrom')}</span>
      {compatibleDonorGroups(group).map((g) => (
        <span key={g} dir="ltr" className="font-latin inline-flex min-h-7 items-center rounded-full bg-rose-50 px-2 text-sm font-bold text-rose-800 ring-1 ring-rose-100">{g}</span>
      ))}
    </div>
  )
}

/** "Needed by 9:00 PM · 2h 10m left" (Pakistan time, live). */
export function NeededBy({ iso, className }: { iso: string | null | undefined; className?: string }) {
  const { t, lang } = useI18n()
  const cd = useCountdown(iso ?? null)
  if (!iso) return <span className={clsx('text-slate-500', className)}>{t('qatra.neededNoTime')}</span>
  const sameDay = Math.abs(Date.parse(iso) - Date.now()) < 20 * 3600_000
  return (
    <span className={clsx('inline-flex flex-wrap items-center gap-x-2', className)}>
      <span className="font-semibold">{fmtPk(iso, lang, { date: !sameDay })}</span>
      {cd.expired
        ? <span className="text-sm font-semibold text-slate-500">{t('qatra.timePassed')}</span>
        : <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 text-sm font-bold text-rose-800"><Clock className="size-3.5" aria-hidden />{t('qatra.timeLeft', { t: cd.label })}</span>}
    </span>
  )
}

const STEP_ORDER: Record<BloodRequestView['status'], number> = {
  held: 1, open: 1, matching: 2, donor_en_route: 3, fulfilled: 4, cancelled: 0, expired: 0,
}

/** Request → donors asked → donor coming → done. */
export function StatusStepper({ status }: { status: BloodRequestView['status'] }) {
  const { t } = useI18n()
  const reached = STEP_ORDER[status] ?? 1
  const steps = ['qatra.step1', 'qatra.step2', 'qatra.step3', 'qatra.step4']
  return (
    <ol className="grid grid-cols-4 gap-1" aria-label={t('qatra.progress')}>
      {steps.map((k, i) => {
        const done = i < reached
        const current = i === reached - 1 && status !== 'fulfilled'
        return (
          <li key={k} className="flex flex-col items-center gap-1 text-center">
            <span className={clsx('h-2 w-full rounded-full', done ? (status === 'fulfilled' ? 'bg-green-500' : 'bg-rose-600') : 'bg-slate-200', current && 'animate-pulse motion-reduce:animate-none')} />
            <span className={clsx('text-xs leading-tight', done ? 'font-bold text-ink' : 'text-slate-500')}>{t(k)}</span>
          </li>
        )
      })}
    </ol>
  )
}

/** 8 large buttons (4 x 2). */
export function BloodGroupPicker({ value, onChange, invalid }: { value: BloodGroup | null | undefined; onChange: (g: BloodGroup) => void; invalid?: boolean }) {
  const { t } = useI18n()
  return (
    <div role="radiogroup" aria-label={t('qatra.fieldGroup')} className={clsx('grid grid-cols-4 gap-2 rounded-2xl', invalid && 'ring-2 ring-amber-400 ring-offset-2')}>
      {BLOOD_GROUPS.map((g) => (
        <button
          key={g}
          type="button"
          role="radio"
          aria-checked={value === g}
          onClick={() => onChange(g)}
          dir="ltr"
          className={clsx(
            'font-latin min-h-14 rounded-2xl text-xl font-black transition active:scale-95',
            value === g ? 'bg-rose-700 text-white shadow-md' : 'bg-white text-rose-800 ring-1 ring-rose-200 hover:bg-rose-50',
          )}
        >
          {g}
        </button>
      ))}
    </div>
  )
}

export function UnitsStepper({ value, onChange, min = 1, max = 20 }: { value: number; onChange: (n: number) => void; min?: number; max?: number }) {
  const { t } = useI18n()
  return (
    <div className="flex items-center gap-3">
      <button type="button" aria-label={t('qatra.less')} disabled={value <= min} onClick={() => onChange(Math.max(min, value - 1))}
        className="inline-flex size-14 items-center justify-center rounded-2xl bg-white text-ink ring-1 ring-slate-300 active:scale-95 disabled:opacity-40">
        <Minus className="size-6" />
      </button>
      <span className="min-w-20 text-center">
        <span className="font-latin block text-3xl font-black text-ink">{value}</span>
        <span className="block text-sm text-slate-600">{t('qatra.unitsWord')}</span>
      </span>
      <button type="button" aria-label={t('qatra.more')} disabled={value >= max} onClick={() => onChange(Math.min(max, value + 1))}
        className="inline-flex size-14 items-center justify-center rounded-2xl bg-white text-ink ring-1 ring-slate-300 active:scale-95 disabled:opacity-40">
        <Plus className="size-6" />
      </button>
    </div>
  )
}

const STEP_ICON: Record<string, LucideIcon> = {
  parse: Sparkles, verify: BadgeCheck, hospital_confirm: BadgeCheck, fulfilled: CircleCheck, donated: Droplet,
  hold: ShieldAlert, fraud_flag: TriangleAlert, suggest_standby: Droplet,
}

/** "What happened" — the request's agent_trace rows (citizens get the public ones). */
export function TraceList({ rows }: { rows: AgentTraceRow[] }) {
  const { t, lang } = useI18n()
  if (!rows.length) return null
  return (
    <ol className="flex flex-col gap-2">
      {rows.map((r) => {
        const Icon = STEP_ICON[r.step] ?? Clock
        const label = t(`qatra.trace_${r.step}`)
        const known = label !== `qatra.trace_${r.step}`
        const ai = r.step === 'parse' && /AI-assessed/i.test(r.reason ?? '')
        return (
          <li key={r.id} className="flex gap-2.5">
            <span className={clsx('mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full',
              r.status === 'error' ? 'bg-amber-100 text-amber-800' : r.agent === 'care_coordinator' ? 'bg-violet-100 text-violet-800' : 'bg-rose-50 text-rose-700')}>
              <Icon className="size-4" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-semibold text-ink">{known ? label : r.step.replace(/_/g, ' ')}</span>
                <span className="text-xs text-slate-500">{fmtPk(r.created_at, lang)}</span>
                {r.agent === 'care_coordinator' && <span className="rounded-full bg-violet-50 px-2 text-xs font-semibold text-violet-700">{t('qatra.careCoordinator')}</span>}
                {ai && <AiLabel />}
              </div>
              {r.output_summary && <p dir="auto" className="text-sm text-slate-600">{r.output_summary}</p>}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/** A labelled form row. */
export function Field({ label, hint, children, required }: { label: string; hint?: string; children: ReactNode; required?: boolean }) {
  return (
    <div className="flex flex-col gap-2">
      <div>
        <div className="text-base font-bold text-ink">{label}{required && <span className="text-rose-700"> *</span>}</div>
        {hint && <div className="text-sm text-slate-500">{hint}</div>}
      </div>
      {children}
    </div>
  )
}

/** Primary Qatra action (rose = module colour), same shape as the shared Button. */
export function RoseButton({ icon: Icon, loading, size = 'md', className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: LucideIcon; loading?: boolean; size?: 'md' | 'lg'
}) {
  return (
    <button
      type="button"
      className={clsx(
        'inline-flex items-center justify-center gap-2 rounded-2xl bg-rose-700 font-semibold text-white transition hover:bg-rose-800 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50',
        size === 'lg' ? 'min-h-14 px-6 text-lg' : 'min-h-12 px-4 text-base',
        className,
      )}
      disabled={loading || rest.disabled}
      {...rest}
    >
      {loading ? <Loader2 className="size-5 animate-spin" aria-hidden /> : Icon ? <Icon className="size-5" aria-hidden /> : null}
      {children}
    </button>
  )
}
