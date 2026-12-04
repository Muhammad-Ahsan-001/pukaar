// Incident card for the responder queue (spec §7): three calm lines + chips.
//   1. category icon + name, urgency, status pill, live timer
//   2. one plain sentence (what happened)
//   3. place, distance, "3 min ago"
// then attribute chips ("2 trapped", "80 servings", "safe 5h 40m"). The card only selects; actions live in the
// detail panel (and on the full-screen alarm). Owner: W6.
import clsx from 'clsx'
import {
  ArrowUpRight, Check, CheckCheck, Clock, Hand, Loader2, MapPin, Navigation, Play, Siren, Sparkles, TriangleAlert,
  type LucideIcon,
} from 'lucide-react'
import { memo, useMemo } from 'react'
import type { AttributeMap } from '../../lib/attributes'
import { CATEGORY_META, URGENCY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { AttrChips } from '../attributes'
import { ackTimeoutS } from '../alarm/rules'
import { FoodLine } from '../food/FoodPanel'
import { CategoryIcon, useTimeAgo } from '../ui'
import type { AssignmentActionKind, DashAssignment } from './types'
import { directionsUrl, formatDuration, formatKm, useNow } from './utils'

const LRI = String.fromCharCode(0x2066)
const PDI = String.fromCharCode(0x2069)

/** "5 min ago", re-rendered by a shared 30 s ticker. */
export function TimeAgo({ iso, className }: { iso: string | null | undefined; className?: string }) {
  useNow(30_000)
  const ago = useTimeAgo()
  return <span className={className}>{ago(iso)}</span>
}

export type CardState = 'new' | 'acknowledged' | 'in_progress' | 'resolved' | 'declined'

export function cardState(a: DashAssignment): CardState {
  if (a.status === 'resolved') return 'resolved'
  if (a.declined_at && a.status === 'alerted') return 'declined'
  if (a.status === 'in_progress') return 'in_progress'
  if (a.status === 'claimed' || a.acknowledged_at) return 'acknowledged'
  return 'new'
}

/** Status pill palette: calm, one meaning per colour (red stays with urgency). */
export const STATE_PILL: Record<CardState, { bg: string; fg: string; key: string }> = {
  new: { bg: '#FDEBDD', fg: '#9A3412', key: 'dashboard.state_new' },
  acknowledged: { bg: '#FEF3C7', fg: '#92400E', key: 'dashboard.state_acknowledged' },
  in_progress: { bg: '#DBEAFE', fg: '#1E40AF', key: 'dashboard.state_in_progress' },
  resolved: { bg: '#D1FAE5', fg: '#047857', key: 'dashboard.state_resolved' },
  declined: { bg: '#F1F5F9', fg: '#475569', key: 'dashboard.state_declined' },
}

/** Keys the food line already shows (servings pill + safe-until countdown). */
const FOOD_KEYS = new Set(['servings', 'food_type', 'safe_for', 'safe_until', 'pickup_until'])

/** Live "02:14" since the alert (mm:ss for the first hour); amber once past the acknowledgement timeout. */
export function LiveTimer({ a, className }: { a: DashAssignment; className?: string }) {
  const { t } = useI18n()
  const state = cardState(a)
  const running = state !== 'resolved' && state !== 'declined'
  const now = useNow(1000, running)
  if (!running) {
    if (state === 'resolved' && a.resolved_at) {
      const took = formatDuration(Date.parse(a.resolved_at) - Date.parse(a.alerted_at), t)
      return <span className={clsx('font-latin text-sm font-semibold text-emerald-700', className)}>{LRI}{took}{PDI}</span>
    }
    return null
  }
  const ms = Math.max(0, now - Date.parse(a.alerted_at))
  const s = Math.floor(ms / 1000)
  const label = ms < 3600_000 ? `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : formatDuration(ms, t)
  const late = state === 'new' && s >= ackTimeoutS(a.category, a.urgency)
  return (
    <span
      role="timer"
      aria-live="off"
      className={clsx('font-latin inline-flex items-center gap-1 text-sm font-bold tabular-nums', late ? 'text-orange-700' : 'text-slate-600', className)}
    >
      <Clock className="size-4" aria-hidden />{LRI}{label}{PDI}
    </span>
  )
}

export interface AssignmentCardProps {
  a: DashAssignment
  selected?: boolean
  highlighted?: boolean
  /** a new fact arrived after dispatch ("New info") */
  newInfo?: boolean
  pending?: boolean
  /** show which organisation the alert went to (admin / multi-org view) */
  showOrg?: boolean
  onSelect: (a: DashAssignment) => void
  /** kept for the SOS card / older callers; the queue card itself only selects */
  onAction?: (a: DashAssignment, action: AssignmentActionKind) => void
}

function AssignmentCardImpl({ a, selected, highlighted, newInfo, showOrg, onSelect }: AssignmentCardProps) {
  const { t, pick, lang } = useI18n()
  const cat = CATEGORY_META[a.category] ?? CATEGORY_META.other
  const urg = URGENCY_META[a.urgency] ?? URGENCY_META.medium
  const state = cardState(a)
  const pill = STATE_PILL[state]
  const sos = Boolean(a.sos_session_id || a.is_private)
  const sentence = pick(a.title_en, a.title_ur) || pick(a.summary_en, a.summary_ur) || (lang === 'ur' ? cat.ur : cat.en)
  const km = formatKm(a.distance_m, t)
  const isFood = a.category === 'food' || a.food_servings != null || a.safe_until != null
  const place = a.address_text || null

  const chips = useMemo<AttributeMap | null>(() => {
    if (!a.attributes) return null
    if (!isFood && !sos) return a.attributes
    return Object.fromEntries(Object.entries(a.attributes).filter(([k]) => !(isFood && FOOD_KEYS.has(k)) && k !== 'live_location'))
  }, [a.attributes, isFood, sos])

  return (
    <article
      id={`dash-card-${a.assignment_id}`}
      className={clsx(
        'awaaz-dash-card overflow-hidden rounded-2xl border border-s-[6px] bg-white shadow-sm transition-shadow',
        selected ? 'border-slate-300 ring-2 ring-brand-600' : 'border-slate-200',
        highlighted && 'awaaz-dash-new',
        (state === 'resolved' || state === 'declined') && 'opacity-80',
      )}
      style={{ borderInlineStartColor: sos ? '#DC2626' : urg.color }}
    >
      <button
        type="button"
        onClick={() => onSelect(a)}
        aria-pressed={selected}
        className="flex w-full flex-col gap-1.5 p-3 text-start hover:bg-slate-50/70"
      >
        {/* line 1: what kind, how urgent, how long */}
        <span className="flex w-full min-w-0 items-center gap-2">
          {sos ? (
            <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-red-600 text-white">
              <Siren className="size-5" strokeWidth={2.4} />
            </span>
          ) : (
            <CategoryIcon category={a.category} size={36} />
          )}
          <span className="min-w-0 flex-1 truncate text-[15px] font-bold text-ink">
            {sos ? t('dashboard.sosLabel') : (lang === 'ur' ? cat.ur : cat.en)}
          </span>
          <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: urg.color }}>
            {lang === 'ur' ? urg.ur : urg.en}
          </span>
          <LiveTimer a={a} className="shrink-0" />
        </span>

        {/* line 2: one plain sentence */}
        <span dir="auto" className={clsx('block text-[15px] leading-snug text-slate-800', selected ? 'line-clamp-3' : 'line-clamp-2')}>
          {sentence}
        </span>

        {/* line 3: place · distance · time */}
        <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-slate-500">
          <span className="inline-flex min-w-0 max-w-full items-center gap-1">
            <MapPin className="size-4 shrink-0" aria-hidden />
            <span dir="auto" className="truncate">{place ?? (showOrg ? a.org_name : t('dashboard.placeUnknown'))}</span>
          </span>
          {km && <span className="font-latin shrink-0">· {km}</span>}
          <span className="shrink-0">· <TimeAgo iso={a.alerted_at} /></span>
          {showOrg && place && <span className="min-w-0 truncate">· {a.org_name}</span>}
        </span>

        {isFood && (
          <FoodLine servings={a.food_servings} foodType={a.food_type} safeUntil={a.safe_until} showCountdown={state !== 'resolved'} />
        )}

        {/* then: status pill, what changed, facts */}
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: pill.bg, color: pill.fg }}>
            {t(pill.key)}
          </span>
          {newInfo && (
            <span className="awaaz-dash-blink inline-flex items-center gap-1 rounded-full bg-brand-600 px-2 py-0.5 text-xs font-black text-white">
              <Sparkles className="size-3.5" /> {t('dashboard.newInfo')}
            </span>
          )}
          {a.dispatched_first && a.cluster_status === 'unconfirmed' && state !== 'resolved' && (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-900 ring-1 ring-amber-200">
              <TriangleAlert className="size-3.5" /> {t('dashboard.unconfirmedShort')}
            </span>
          )}
          {(a.escalation_level ?? 0) > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-700">
              <ArrowUpRight className="size-3.5" /> {t('dashboard.escalatedLevel', { n: a.escalation_level })}
            </span>
          )}
        </span>
        <AttrChips attributes={chips} compact max={4} />
      </button>
    </article>
  )
}

/** One queue card. Memoised — re-renders only when its row or flags change. */
export const AssignmentCard = memo(AssignmentCardImpl)

const NEXT: Partial<Record<CardState, { action: AssignmentActionKind; icon: LucideIcon; key: string; bg: string }>> = {
  acknowledged: { action: 'start', icon: Play, key: 'dashboard.start', bg: '#1D4ED8' },
  in_progress: { action: 'resolve', icon: CheckCheck, key: 'dashboard.resolve', bg: '#047857' },
}

/**
 * Big action buttons: Acknowledge + Can't take (new) → Start work → Mark resolved, plus OSM directions.
 * `onAction(a, 'decline')` opens the reason picker on the page.
 */
export function AssignmentActions({ a, pending, onAction, to }: {
  a: DashAssignment
  pending?: boolean
  onAction: (a: DashAssignment, action: AssignmentActionKind) => void
  /** directions target (SOS: the live location) — defaults to the incident point */
  to?: { lat: number; lng: number } | null
}) {
  const { t } = useI18n()
  const state = cardState(a)
  const next = NEXT[state]
  const resolvedIn = state === 'resolved' && a.resolved_at
    ? formatDuration(Date.parse(a.resolved_at) - Date.parse(a.alerted_at), t)
    : null
  const dir = (
    <a
      href={directionsUrl(to?.lat ?? a.lat, to?.lng ?? a.lng)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t('dashboard.directions')}
      title={t('dashboard.directions')}
      className="inline-flex size-14 shrink-0 items-center justify-center rounded-2xl border border-slate-200 bg-white text-brand-700 hover:bg-slate-50"
    >
      <Navigation className="size-6" />
    </a>
  )
  if (state === 'new') {
    return (
      <div className="flex flex-col gap-2 p-3 pt-2">
        <div className="flex items-stretch gap-2">
          <button
            type="button"
            disabled={pending}
            onClick={() => onAction(a, 'ack')}
            className="inline-flex min-h-14 flex-1 items-center justify-center gap-2 rounded-2xl bg-green-600 px-4 text-lg font-black text-white shadow-sm transition active:scale-[0.98] disabled:opacity-60"
          >
            {pending ? <Loader2 className="size-6 animate-spin" /> : <Check className="size-6" strokeWidth={3} />}
            {t('dashboard.ack')}
          </button>
          {dir}
        </div>
        <button
          type="button"
          disabled={pending}
          onClick={() => onAction(a, 'decline')}
          className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl border-2 border-slate-200 bg-white px-4 text-base font-bold text-slate-700 active:scale-[0.98] disabled:opacity-60"
        >
          <Hand className="size-5" /> {t('dashboard.decline')}
        </button>
      </div>
    )
  }
  return (
    <div className="flex items-stretch gap-2 p-3 pt-2">
      {next ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => onAction(a, next.action)}
          className="inline-flex min-h-14 flex-1 items-center justify-center gap-2 rounded-2xl px-4 text-lg font-bold text-white shadow-sm transition active:scale-[0.98] disabled:opacity-60"
          style={{ background: next.bg }}
        >
          {pending ? <Loader2 className="size-6 animate-spin" /> : <next.icon className="size-6" />}
          {t(next.key)}
        </button>
      ) : (
        <div
          className="inline-flex min-h-14 flex-1 items-center gap-2 rounded-2xl px-3 font-bold"
          style={{ background: STATE_PILL[state].bg, color: STATE_PILL[state].fg }}
        >
          <CheckCheck className="size-6 shrink-0" />
          <span className="min-w-0">
            {state === 'declined'
              ? t('dashboard.declinedLabel')
              : resolvedIn ? t('dashboard.resolvedIn', { time: resolvedIn }) : t('dashboard.resolvedLabel')}
            {a.resolved_at && <TimeAgo iso={a.resolved_at} className="block text-xs font-medium opacity-80" />}
          </span>
        </div>
      )}
      {dir}
    </div>
  )
}
