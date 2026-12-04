// Incident detail panel (spec §7), in this fixed order:
//   What happened → Where (mini-map) → Who's affected → What the AI checked → Timeline → big action buttons
// plus the "Why this?" trace drawer. New answers that arrive after dispatch flash in ("New info"). SOS alerts reuse
// the SOS card (live location, evidence, follow). Owner: W6.
import clsx from 'clsx'
import {
  ArrowLeft, ArrowRight, ArrowUpRight, BadgeCheck, Building2, CircleAlert, CircleHelp, Clock, Copy, Hand, History,
  Hourglass, ImageIcon, Info, MapPin, MapPinOff, Navigation, Radio, ShieldCheck, Sparkles, ThumbsDown, ThumbsUp,
  TriangleAlert, Users, Wrench, X, type LucideIcon,
} from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { useReportAttributes } from '../../hooks/useReportAttributes'
import type { AttributeMap } from '../../lib/attributes'
import { USER_URGENCY_META } from '../../lib/attributes'
import { CATEGORY_META, URGENCY_META } from '../../lib/categories'
import type { ReportAttributeRow } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { fmtPk } from '../../lib/time'
import { AttrChips } from '../attributes'
import { DECLINE_REASONS, type DeclineReason } from '../alarm/rules'
import { FoodPanel } from '../food/FoodPanel'
import { WhyThisButton } from '../trace'
import { AiLabel, CategoryIcon } from '../ui'
import { AssignmentActions, LiveTimer, STATE_PILL, TimeAgo, cardState } from './AssignmentCard'
import { MiniMap } from './MiniMap'
import { SosCard } from './SosCard'
import type { AssignmentActionKind, DashAssignment } from './types'
import { isSos, type SosLive } from './useSosLive'
import { directionsUrl, formatDuration, formatKm } from './utils'

const LRI = String.fromCharCode(0x2066)
const PDI = String.fromCharCode(0x2069)
const iso = (s: string) => LRI + s + PDI

const REASON_ICON: Record<DeclineReason, LucideIcon> = {
  busy: Hourglass,
  too_far: MapPinOff,
  no_capability: Wrench,
  duplicate: Copy,
  other: CircleHelp,
}

export interface DetailPanelProps {
  a: DashAssignment
  live?: SosLive
  pending: boolean
  /** "New info" newer than this ISO time is highlighted (the moment the responder last looked) */
  seenAt: string | null
  showOrg: boolean
  following: boolean
  onAction: (a: DashAssignment, action: AssignmentActionKind, reason?: DeclineReason) => void
  onFollow: (a: DashAssignment) => void
  /** mobile: back to the list */
  onBack?: () => void
  /** desktop: close the incident */
  onClose?: () => void
}

function Section({ icon: Icon, title, children, aside }: { icon: LucideIcon; title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="border-b border-slate-100 px-4 py-4 last:border-b-0">
      <h3 className="mb-2 flex items-center gap-2 text-sm font-black tracking-wide text-slate-500 uppercase">
        <Icon className="size-4.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1">{title}</span>
        {aside}
      </h3>
      {children}
    </section>
  )
}

/** Latest row per key with is_new_info, newest first. */
function newInfoRows(rows: ReportAttributeRow[]): ReportAttributeRow[] {
  const byKey = new Map<string, ReportAttributeRow>()
  for (const r of rows) {
    const cur = byKey.get(r.key)
    if (!cur || r.created_at > cur.created_at) byKey.set(r.key, r)
  }
  return [...byKey.values()].sort((x, y) => y.created_at.localeCompare(x.created_at))
}

/** New-info facts from the legacy cluster JSON (when report_attributes is not readable yet). */
function newInfoFromMap(map: AttributeMap | null | undefined): { key: string; label_en: string; label_ur: string; value_en: string; value_ur: string; at: string }[] {
  if (!map) return []
  const out: { key: string; label_en: string; label_ur: string; value_en: string; value_ur: string; at: string }[] = []
  for (const v of Object.values(map)) {
    const loose = v as unknown as { new_info?: boolean; at?: string | null }
    if (v && loose.new_info && loose.at) {
      out.push({ key: v.key, label_en: v.label_en, label_ur: v.label_ur, value_en: v.value_en, value_ur: v.value_ur, at: loose.at })
    }
  }
  return out.sort((x, y) => y.at.localeCompare(x.at))
}

/** Newest `at` (epoch ms) in the cluster JSON; `onlyNewInfo` = facts that arrived after dispatch. 0 when none. */
function newestAt(map: AttributeMap | null | undefined, onlyNewInfo: boolean): number {
  if (!map) return 0
  let max = 0
  for (const v of Object.values(map)) {
    const loose = v as unknown as { new_info?: boolean; at?: string | null } | null
    if (!loose?.at || (onlyNewInfo && !loose.new_info)) continue
    max = Math.max(max, Date.parse(loose.at) || 0)
  }
  return max
}

export function DetailPanel(p: DetailPanelProps) {
  const { a } = p
  const { t, pick, lang, dir } = useI18n()
  const [picking, setPicking] = useState(false)
  const [lastId, setLastId] = useState(a.assignment_id)
  if (lastId !== a.assignment_id) {
    setLastId(a.assignment_id)
    setPicking(false)
  }

  const sos = isSos(a)
  const { current, newInfo } = useReportAttributes({ clusterId: a.cluster_id })
  const cat = CATEGORY_META[a.category] ?? CATEGORY_META.other
  const urg = URGENCY_META[a.urgency] ?? URGENCY_META.medium
  const state = cardState(a)
  const pill = STATE_PILL[state]
  const title = pick(a.title_en, a.title_ur) || (lang === 'ur' ? cat.ur : cat.en)
  const summary = pick(a.summary_en, a.summary_ur)
  const isFood = a.category === 'food' || a.food_servings != null || a.safe_until != null
  const km = formatKm(a.distance_m, t)
  const eta = a.eta_s != null && a.eta_s > 0 ? Math.max(1, Math.round(a.eta_s / 60)) : null
  const confidence = Number.isFinite(a.confidence) ? Math.round(Math.max(0, Math.min(1, a.confidence)) * 100) : null
  const userUrg = a.user_urgency ? USER_URGENCY_META[a.user_urgency] : null
  const unitWhy = pick(a.reason_en, a.reason_ur)

  // facts: live report_attributes when readable, else the cluster JSON the trigger keeps in step. The JSON also wins
  // when it holds a newer fact than the live rows: the dashboard refetches it on every cluster update, so it stays
  // current even when this panel's realtime subscription could not attach (e.g. a quick re-open of the same incident).
  const jsonNewest = useMemo(() => newestAt(a.attributes, false), [a.attributes])
  const jsonNewestInfo = useMemo(() => newestAt(a.attributes, true), [a.attributes])
  const rowsNewest = useMemo(() => current.reduce((m, r) => Math.max(m, Date.parse(r.created_at) || 0), 0), [current])
  const rowsNewestInfo = useMemo(() => newInfo.reduce((m, r) => Math.max(m, Date.parse(r.created_at) || 0), 0), [newInfo])
  const facts = current.length && rowsNewest >= jsonNewest ? current : (a.attributes ?? current)
  const fresh = useMemo(() => {
    if (newInfo.length && rowsNewestInfo >= jsonNewestInfo) {
      return newInfoRows(newInfo).map((r) => ({
        key: r.key, label: lang === 'ur' ? r.label_ur || r.label_en : r.label_en || r.label_ur,
        value: lang === 'ur' ? r.value_ur || r.value : r.value || r.value_ur || '', at: r.created_at,
      }))
    }
    return newInfoFromMap(a.attributes).map((r) => ({
      key: r.key, label: lang === 'ur' ? r.label_ur || r.label_en : r.label_en || r.label_ur,
      value: lang === 'ur' ? r.value_ur || r.value_en : r.value_en || r.value_ur, at: r.at,
    }))
  }, [newInfo, a.attributes, lang, rowsNewestInfo, jsonNewestInfo])

  const act = (x: DashAssignment, action: AssignmentActionKind) => {
    if (action === 'decline') { setPicking(true); return }
    p.onAction(x, action)
  }

  // ---- timeline (Pakistan clock, oldest first)
  const timeline = useMemo(() => {
    const ev: { at: string; icon: LucideIcon; text: string; tone?: 'ok' | 'warn' | 'info' }[] = []
    if (a.cluster_created_at && a.cluster_created_at < a.alerted_at) {
      ev.push({ at: a.cluster_created_at, icon: Radio, text: t('dashboard.tl_reported', { n: a.report_count ?? 1 }) })
    }
    ev.push({
      at: a.alerted_at, icon: CircleAlert,
      text: (a.escalation_level ?? 0) > 0 ? t('dashboard.tl_alertedEscalated', { n: a.escalation_level })
        : a.via_demo_broadcast ? t('dashboard.tl_alertedDemo') : t('dashboard.tl_alerted'),
    })
    if (a.acknowledged_at) ev.push({ at: a.acknowledged_at, icon: BadgeCheck, text: t('dashboard.tl_acknowledged'), tone: 'ok' })
    else if (a.claimed_at) ev.push({ at: a.claimed_at, icon: BadgeCheck, text: t('dashboard.tl_acknowledged'), tone: 'ok' })
    if (a.in_progress_at) ev.push({ at: a.in_progress_at, icon: ArrowRight, text: t('dashboard.tl_started'), tone: 'ok' })
    if (a.escalated_at) ev.push({ at: a.escalated_at, icon: ArrowUpRight, text: t('dashboard.tl_escalated'), tone: 'warn' })
    if (a.declined_at) {
      ev.push({
        at: a.declined_at, icon: Hand, tone: 'warn',
        text: t('dashboard.tl_declined', { reason: t(`alerts.decline_${a.decline_reason ?? 'other'}`) }),
      })
    }
    for (const f of fresh) ev.push({ at: f.at, icon: Sparkles, text: t('dashboard.tl_newInfo', { label: f.label, value: f.value }), tone: 'info' })
    if (a.resolved_at) ev.push({ at: a.resolved_at, icon: ShieldCheck, text: t('dashboard.tl_resolved'), tone: 'ok' })
    return ev.sort((x, y) => x.at.localeCompare(y.at))
  }, [a, fresh, t])

  const header = (
    <div className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
      {p.onBack && (
        <button type="button" onClick={p.onBack} aria-label={t('dashboard.backToList')}
          className="inline-flex size-12 shrink-0 items-center justify-center rounded-full hover:bg-slate-100">
          <ArrowLeft className="size-6 rtl:rotate-180" />
        </button>
      )}
      <span className="min-w-0 flex-1 truncate text-base font-extrabold text-ink">{t('dashboard.detailTitle')}</span>
      <WhyThisButton clusterId={a.cluster_id} reportId={a.report_id ?? null} size="sm" />
      {p.onClose && (
        <button type="button" onClick={p.onClose} aria-label={t('common.close')} title={t('common.close')}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-slate-500 hover:bg-slate-100">
          <X className="size-5" />
        </button>
      )}
    </div>
  )

  const reasonPicker = (
    <div className="flex flex-col gap-2 p-3">
      <p className="text-center text-base font-bold text-ink">{t('alerts.alarm_whyDecline')}</p>
      <div className="grid grid-cols-2 gap-2">
        {DECLINE_REASONS.map((r) => {
          const RIcon = REASON_ICON[r]
          return (
            <button
              key={r}
              type="button"
              disabled={p.pending}
              onClick={() => { setPicking(false); p.onAction(a, 'decline', r) }}
              className={clsx(
                'inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl border-2 border-slate-200 bg-white px-3 text-[15px] font-bold text-ink active:scale-[0.98] disabled:opacity-60',
                r === 'other' && 'col-span-2',
              )}
            >
              <RIcon className="size-5 shrink-0" /> {t(`alerts.decline_${r}`)}
            </button>
          )
        })}
      </div>
      <button type="button" onClick={() => setPicking(false)}
        className="inline-flex min-h-11 items-center justify-center gap-2 text-[15px] font-bold text-slate-600">
        <ArrowLeft className="size-5 rtl:rotate-180" /> {t('alerts.alarm_back')}
      </button>
    </div>
  )

  if (sos) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-white" dir={dir}>
        {header}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-slate-50 p-3">
          <SosCard
            a={a}
            live={p.live}
            selected
            pending={p.pending}
            following={p.following}
            showOrg={p.showOrg}
            onSelect={() => undefined}
            onAction={act}
            onFollow={p.onFollow}
          />
          {picking && <div className="mt-3 rounded-2xl border border-slate-200 bg-white">{reasonPicker}</div>}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-white" dir={dir}>
      {header}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {/* 1. What happened */}
        <Section icon={Info} title={t('dashboard.d_what')}>
          <div className="flex items-start gap-3">
            <CategoryIcon category={a.category} size={48} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-base font-bold text-ink">{lang === 'ur' ? cat.ur : cat.en}</span>
                <span className="rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: urg.color }}>
                  {lang === 'ur' ? urg.ur : urg.en}
                </span>
                <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: pill.bg, color: pill.fg }}>{t(pill.key)}</span>
                <LiveTimer a={a} className="ms-auto" />
              </div>
              <p dir="auto" className="mt-1 text-lg leading-snug font-bold text-ink">{title}</p>
            </div>
          </div>
          {summary && summary !== title && <p dir="auto" className="mt-2 text-[15px] leading-relaxed text-slate-700">{summary}</p>}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {userUrg && (
              <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-sm font-bold" style={{ background: userUrg.soft, color: userUrg.color }}>
                <userUrg.icon className="size-4" /> {t('dashboard.reporterSays', { u: lang === 'ur' ? userUrg.ur : userUrg.en })}
              </span>
            )}
            {(a.title_en || a.title_ur || a.summary_en || a.summary_ur) && <AiLabel className="self-center" />}
            {a.dispatched_first && a.cluster_status === 'unconfirmed' && state !== 'resolved' && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-sm font-bold text-amber-900 ring-1 ring-amber-200">
                <TriangleAlert className="size-4" /> {t('dashboard.unconfirmedEarly')}
              </span>
            )}
            {(a.escalation_level ?? 0) > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-sm font-bold text-slate-700">
                <ArrowUpRight className="size-4" /> {t('dashboard.escalatedLevel', { n: a.escalation_level })}
              </span>
            )}
            {a.escalated_at && !a.acknowledged_at && state === 'new' && (
              <span className="inline-flex items-center gap-1 rounded-full bg-orange-50 px-2.5 py-1 text-sm font-bold text-orange-800 ring-1 ring-orange-200">
                <ArrowUpRight className="size-4" /> {t('dashboard.escalatedAway')}
              </span>
            )}
          </div>
          {fresh.length > 0 && (
            <div className="mt-3 rounded-2xl border border-brand-200 bg-brand-50 p-3" aria-live="polite">
              <p className="mb-1 flex items-center gap-1.5 text-sm font-black text-brand-800">
                <Sparkles className="size-4" /> {t('dashboard.newInfo')}
              </p>
              <ul className="space-y-1">
                {fresh.slice(0, 5).map((f) => {
                  const hot = !p.seenAt || f.at > p.seenAt
                  return (
                    <li key={f.key} className={clsx('flex flex-wrap items-baseline gap-x-2 rounded-xl px-2 py-1', hot && 'bg-white ring-2 ring-brand-400 motion-safe:animate-pulse')}>
                      <span dir="auto" className="text-[15px] font-bold text-ink">{f.label}: {f.value}</span>
                      <TimeAgo iso={f.at} className="text-xs text-slate-500" />
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          {a.photo_url && (
            <a href={a.photo_url} target="_blank" rel="noopener noreferrer" className="mt-3 block overflow-hidden rounded-2xl border border-slate-200">
              <img src={a.photo_url} alt={t('dashboard.photoAlt')} loading="lazy" className="max-h-56 w-full object-cover" />
              <span className="flex items-center gap-1 bg-slate-50 px-2 py-1 text-xs text-slate-500"><ImageIcon className="size-3.5" /> {t('dashboard.openPhoto')}</span>
            </a>
          )}
        </Section>

        {/* 2. Where */}
        <Section
          icon={MapPin}
          title={t('dashboard.d_where')}
          aside={(
            <a href={directionsUrl(a.lat, a.lng)} target="_blank" rel="noopener noreferrer"
              className="inline-flex min-h-9 items-center gap-1 rounded-full bg-brand-50 px-3 text-xs font-bold tracking-normal text-brand-800 normal-case hover:bg-brand-100">
              <Navigation className="size-4" /> {t('dashboard.directions')}
            </a>
          )}
        >
          <p dir="auto" className="text-[15px] font-semibold text-ink">{a.address_text || t('dashboard.placeUnknown')}</p>
          <p className="mt-0.5 flex flex-wrap gap-x-2 text-sm text-slate-500">
            {km && <span className="font-latin">{t('dashboard.awayFromYou', { km })}</span>}
            {eta && <span className="font-latin">· {t('dashboard.etaMin', { n: eta })}</span>}
            <span className="font-latin">· {a.lat.toFixed(4)}, {a.lng.toFixed(4)}</span>
          </p>
          <MiniMap
            lat={a.lat}
            lng={a.lng}
            category={a.category}
            urgency={a.urgency}
            status={a.cluster_status}
            label={title}
            className="mt-2 h-44 overflow-hidden rounded-2xl border border-slate-200"
          />
        </Section>

        {/* 3. Who's affected */}
        <Section icon={Users} title={t('dashboard.d_who')}>
          {isFood && (
            <FoodPanel
              servings={a.food_servings}
              foodType={a.food_type}
              safeUntil={a.safe_until}
              createdAt={a.cluster_created_at ?? a.alerted_at}
              className="mb-3"
            />
          )}
          <AttrChips attributes={facts} highlightNewSince={p.seenAt} />
          {!facts || (Array.isArray(facts) ? facts.length === 0 : Object.keys(facts).length === 0) ? (
            !isFood && <p className="text-[15px] text-slate-500">{t('dashboard.noFacts')}</p>
          ) : null}
          <p className="mt-2 flex flex-wrap gap-x-3 text-sm text-slate-500">
            <span>{t('dashboard.reportsCount', { n: a.report_count ?? 1 })}</span>
            {(a.reporter_count ?? 0) > 1 && <span>{t('dashboard.reportersCount', { n: a.reporter_count ?? 0 })}</span>}
          </p>
        </Section>

        {/* 4. What the AI checked */}
        <Section icon={ShieldCheck} title={t('dashboard.d_ai')} aside={<AiLabel />}>
          {confidence != null && (
            <div className="mb-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[15px] font-bold text-ink">{t('dashboard.confidence')}</span>
                <span className="font-latin text-lg font-black text-ink">{confidence}%</span>
              </div>
              <div className="mt-1 h-2 overflow-hidden rounded-full bg-slate-100" aria-hidden>
                <div className="h-full rounded-full bg-brand-600" style={{ width: `${confidence}%` }} />
              </div>
            </div>
          )}
          {a.ai_reason && <p dir="auto" className="text-[15px] leading-relaxed text-slate-700">{a.ai_reason}</p>}
          {((a.confirm_count ?? 0) > 0 || (a.dispute_count ?? 0) > 0) && (
            <p className="mt-2 flex gap-3 text-sm font-semibold text-slate-600">
              <span className="inline-flex items-center gap-1"><ThumbsUp className="size-4 text-green-700" /> {t('dashboard.confirms', { n: a.confirm_count ?? 0 })}</span>
              <span className="inline-flex items-center gap-1"><ThumbsDown className="size-4 text-slate-500" /> {t('dashboard.disputes', { n: a.dispute_count ?? 0 })}</span>
            </p>
          )}
          {unitWhy && (
            <div className="mt-3 rounded-2xl bg-slate-50 p-3">
              <p className="mb-0.5 flex items-center gap-1.5 text-sm font-bold text-slate-600">
                <Building2 className="size-4" /> {t('dashboard.whyYourUnit', { org: a.org_name })}
              </p>
              <p dir="auto" className="text-[15px] text-slate-800">{unitWhy}</p>
            </div>
          )}
          <div className="mt-3">
            <WhyThisButton clusterId={a.cluster_id} reportId={a.report_id ?? null} />
          </div>
        </Section>

        {/* 5. Timeline */}
        <Section icon={History} title={t('dashboard.d_timeline')}>
          <ol className="space-y-0">
            {timeline.map((e, i) => (
              <li key={`${e.at}-${i}`} className="relative flex gap-3 ps-0 pb-3 last:pb-0">
                {i < timeline.length - 1 && <span aria-hidden className="absolute start-[15px] top-8 bottom-0 w-px bg-slate-200" />}
                <span
                  className={clsx(
                    'relative inline-flex size-8 shrink-0 items-center justify-center rounded-full ring-2',
                    e.tone === 'ok' ? 'bg-green-50 text-green-700 ring-green-200'
                      : e.tone === 'warn' ? 'bg-orange-50 text-orange-700 ring-orange-200'
                        : e.tone === 'info' ? 'bg-brand-50 text-brand-700 ring-brand-200' : 'bg-white text-slate-600 ring-slate-200',
                  )}
                >
                  <e.icon className="size-4" aria-hidden />
                </span>
                <div className="min-w-0 flex-1 pt-1">
                  <p dir="auto" className="text-[15px] leading-snug text-ink">{e.text}</p>
                  <p className="font-latin text-xs text-slate-500">
                    {iso(fmtPk(e.at, lang))}
                    {i > 0 && <> · +{formatDuration(Date.parse(e.at) - Date.parse(timeline[0].at), t)}</>}
                  </p>
                </div>
              </li>
            ))}
          </ol>
          {p.showOrg && (
            <p className="mt-2 flex items-center gap-1 text-sm text-slate-500"><Building2 className="size-4" /> {a.org_name}</p>
          )}
          {a.claimed_org_name && a.claimed_org_id && a.claimed_org_id !== a.org_id && state !== 'resolved' && (
            <p className="mt-2 rounded-xl bg-amber-50 px-2 py-1 text-sm font-semibold text-amber-800">
              {t('dashboard.claimedByOther', { org: a.claimed_org_name })}
            </p>
          )}
        </Section>
        <p className="flex items-center gap-1.5 px-4 pb-4 text-xs text-slate-400">
          <Clock className="size-3.5" /> {t('dashboard.timesPk')}
        </p>
      </div>

      {/* 6. Big action buttons (always visible) */}
      <div className="border-t border-slate-200 bg-white pb-[env(safe-area-inset-bottom)] shadow-[0_-4px_16px_rgb(0_0_0/0.04)]">
        {picking ? reasonPicker : <AssignmentActions a={a} pending={p.pending} onAction={act} />}
      </div>
    </div>
  )
}
