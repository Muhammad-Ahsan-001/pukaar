// Action transparency cards ("Rescue 1122 — alerted, 7 min away") (docs/CONTRACT-PUKAAR.md §2.7, §5.8). Owner: W3.
// Mounted by HamdardPage and by ResultCard (W5, compact). Few colours: brand for "moving", green for done, amber for
// "unconfirmed / passed on", slate for waiting; red is reserved for emergencies (the SOS card, not these).
import clsx from 'clsx'
import { CircleAlert, CloudOff, Droplet, Pill, Radio } from 'lucide-react'
import { orgMeta } from '../report/orgMeta'
import { CATEGORY_META } from '../../lib/categories'
import type { ActionCard, ActionKind, ActionStatus } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { useTimeAgo } from '../ui'
import './hamdard.css'

const STATUS_STYLE: Record<ActionStatus, string> = {
  pending: 'bg-slate-100 text-slate-700',
  alerted: 'bg-brand-50 text-brand-700',
  acknowledged: 'bg-brand-100 text-brand-900',
  en_route: 'bg-brand-600 text-white',
  on_scene: 'bg-green-600 text-white',
  resolved: 'bg-green-100 text-green-800',
  declined: 'bg-slate-100 text-slate-600',
  escalated: 'bg-amber-100 text-amber-800',
}

const KIND_ICON: Partial<Record<ActionKind, typeof Radio>> = {
  donors_standby: Droplet,
  hospital_informed: Droplet,
  pharmacies_notified: Pill,
  queued_offline: CloudOff,
  no_responder: CircleAlert,
  unconfirmed: CircleAlert,
}

/** "Rescue 1122 — alerted, 7 min away" → "Rescue 1122": the live status is shown as a pill instead. */
function orgPart(title: string): string {
  return title.split(/\s+[—–]\s+/)[0] || title
}

function iconFor(card: ActionCard) {
  if (card.org_type) return orgMeta(card.org_type)
  const Icon = KIND_ICON[card.kind] ?? Radio
  return { icon: Icon, color: card.kind === 'no_responder' ? CATEGORY_META.hazard.color : CATEGORY_META.other.color }
}

export function ActionCards({ cards, compact }: { cards: ActionCard[]; compact?: boolean }) {
  const { t, pick } = useI18n()
  const ago = useTimeAgo()
  if (!cards.length) return null
  return (
    <ul className={clsx('flex flex-col', compact ? 'gap-1.5' : 'gap-2')} aria-label={t('hamdard.whoIsComing')}>
      {cards.map((c) => {
        const m = iconFor(c)
        const Icon = m.icon
        const title = orgPart(pick(c.title_en, c.title_ur))
        const detail = pick(c.detail_en, c.detail_ur)
        const status = STATUS_STYLE[c.status] ? c.status : 'pending'
        return (
          <li
            key={c.id}
            className={clsx(
              'hd-pop flex items-center gap-3 rounded-2xl bg-white ring-1 ring-slate-200',
              compact ? 'min-h-12 px-3 py-1.5' : 'min-h-16 px-3 py-2.5 shadow-sm',
            )}
          >
            <span
              className={clsx('inline-flex shrink-0 items-center justify-center rounded-full text-white', compact ? 'size-9' : 'size-11')}
              style={{ background: m.color }}
              aria-hidden
            >
              <Icon className={compact ? 'size-4' : 'size-5'} />
            </span>
            <div className="min-w-0 flex-1">
              <div className={clsx('truncate font-semibold text-ink', compact ? 'text-sm' : 'text-base')} dir="auto">{title}</div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-slate-600">
                {typeof c.eta_min === 'number' && c.eta_min >= 0 && c.status !== 'resolved' && c.status !== 'on_scene' && (
                  <span className="font-semibold text-slate-700">{t('hamdard.actEta', { n: Math.max(1, Math.round(c.eta_min)) })}</span>
                )}
                {detail && !(typeof c.eta_min === 'number') && <span className="truncate" dir="auto">{detail}</span>}
                {!compact && c.updated_at && <span className="text-slate-400">{ago(c.updated_at)}</span>}
              </div>
              {(c.unconfirmed || c.is_demo) && (
                <div className="mt-0.5 flex flex-wrap gap-1">
                  {c.unconfirmed && (
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">{t('hamdard.actUnconfirmed')}</span>
                  )}
                  {c.is_demo && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">{t('hamdard.actDemo')}</span>}
                </div>
              )}
            </div>
            <span className={clsx('shrink-0 rounded-full px-2.5 py-1 text-xs font-bold', STATUS_STYLE[status])}>
              {t(`hamdard.act_${status}`)}
            </span>
          </li>
        )
      })}
    </ul>
  )
}
