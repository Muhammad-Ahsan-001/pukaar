// Command Centre insight sections (P2-command; spec §8): unacknowledged alerts with a live timer (from the realtime
// assignment feed), delayed responses, duplicates, resource shortages, conflict flags and active merges (undo).
import clsx from 'clsx'
import {
  AlertOctagon, Boxes, Combine, Hourglass, Siren, Timer, TriangleAlert, Undo2, type LucideIcon,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { ackTimeoutS } from '../alarm/rules'
import type { DashAssignment } from '../dashboard/types'
import { isSos } from '../dashboard/useSosLive'
import { WhyThisButton } from '../trace'
import { commandAction, type CommandInsights } from '../../lib/api/command'
import { CATEGORY_META } from '../../lib/categories'
import type { Category } from '../../lib/types'
import { useI18n } from '../../lib/i18n'

const LRI = String.fromCharCode(0x2066)
const PDI = String.fromCharCode(0x2069)

function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s >= 3600) return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

function Section({ id, icon: Icon, title, count, tone = 'plain', children, hint }: {
  id: string; icon: LucideIcon; title: string; count: number; tone?: 'plain' | 'warn' | 'danger'; children: ReactNode; hint?: string
}) {
  return (
    <section aria-labelledby={id} className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
      <h3 id={id} className="flex items-center gap-2 text-[15px] font-black text-ink">
        <Icon className={clsx('size-5', tone === 'danger' ? 'text-red-600' : tone === 'warn' ? 'text-amber-600' : 'text-slate-500')} aria-hidden />
        <span className="min-w-0 flex-1">{title}</span>
        <span className={clsx('font-latin rounded-full px-2 text-sm font-bold',
          count === 0 ? 'bg-slate-100 text-slate-500' : tone === 'danger' ? 'bg-red-50 text-red-700' : tone === 'warn' ? 'bg-amber-50 text-amber-800' : 'bg-slate-100 text-slate-700')}>{count}</span>
      </h3>
      {hint && <p className="mt-0.5 text-xs text-slate-500">{hint}</p>}
      <div className="mt-2">{children}</div>
    </section>
  )
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-slate-500">{children}</p>
}

export function InsightsPanel({ items, insights, error, now, onShow, onChanged }: {
  items: DashAssignment[]
  insights: CommandInsights | null
  error: boolean
  now: number
  onShow: (clusterId: string) => void
  onChanged: () => void
}) {
  const { t, pick, lang } = useI18n()
  const [undoing, setUndoing] = useState<string | null>(null)
  const cat = (c: string) => { const m = CATEGORY_META[c as Category] ?? CATEGORY_META.other; return lang === 'ur' ? m.ur : m.en }

  // unacknowledged alerts (live, realtime): alerted, no ack, not declined, incident open
  const waiting = items
    .filter((a) => a.status === 'alerted' && !a.acknowledged_at && !a.declined_at && a.cluster_status !== 'resolved')
    .sort((x, y) => Date.parse(x.alerted_at) - Date.parse(y.alerted_at))

  const delayed = insights?.delayed.filter((d) => d.kind === 'no_start') ?? []
  const lowCapacity = insights?.capacity.filter((c) => c.live_incidents > c.free) ?? []
  const shortageCount = (insights?.uncovered.length ?? 0) + lowCapacity.length + (insights?.supply.length ?? 0)

  const undo = async (mergeId: string) => {
    setUndoing(mergeId)
    try { await commandAction({ action: 'unmerge', merge_id: mergeId }); onChanged() } catch { /* the list refreshes anyway */ }
    setUndoing(null)
  }

  return (
    <div className="grid gap-3 @2xl:grid-cols-2">
      <Section id="ins-unacked" icon={Hourglass} title={t('command.sec_unacked')} count={waiting.length} tone={waiting.length ? 'warn' : 'plain'}>
        {waiting.length === 0 ? <Empty>{t('command.sec_unackedEmpty')}</Empty> : (
          <ul className="space-y-1.5">
            {waiting.slice(0, 8).map((a) => {
              const age = now - Date.parse(a.alerted_at)
              const late = age >= ackTimeoutS(a.category, a.urgency) * 1000
              return (
                <li key={a.assignment_id}>
                  <button type="button" onClick={() => onShow(a.cluster_id)}
                    className={clsx('flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-start hover:bg-slate-50', late && 'bg-orange-50 ring-1 ring-orange-200')}>
                    {isSos(a) ? <Siren className="size-4 shrink-0 text-red-600" /> : <span className="size-2.5 shrink-0 rounded-full" style={{ background: CATEGORY_META[a.category]?.color }} />}
                    <span dir="auto" className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{a.org_name}</span>
                    <span className="hidden min-w-0 truncate text-xs text-slate-500 sm:inline">{isSos(a) ? 'SOS' : cat(a.category)}</span>
                    <span role="timer" aria-live="off" className={clsx('font-latin shrink-0 rounded-full px-2 py-0.5 text-xs font-extrabold', late ? 'bg-orange-600 text-white' : 'bg-slate-100 text-slate-700')}>
                      {LRI}{mmss(age)}{PDI}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <Section id="ins-delayed" icon={Timer} title={t('command.sec_delayed')} count={delayed.length} tone={delayed.length ? 'warn' : 'plain'} hint={t('command.sec_delayedHint')}>
        {delayed.length === 0 ? <Empty>{t('command.sec_delayedEmpty')}</Empty> : (
          <ul className="space-y-1.5">
            {delayed.slice(0, 6).map((d) => (
              <li key={d.assignment_id} className="flex items-center gap-2">
                <button type="button" onClick={() => onShow(d.cluster_id)} className="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-2 py-1.5 text-start hover:bg-slate-50">
                  <span dir="auto" className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{d.org_name}</span>
                  <span className="font-latin shrink-0 text-xs font-bold text-amber-800">{LRI}{t('command.notStarted', { min: Math.floor((now - Date.parse(d.acknowledged_at ?? d.alerted_at)) / 60000) })}{PDI}</span>
                </button>
                <WhyThisButton clusterId={d.cluster_id} size="sm" />
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section id="ins-dups" icon={Combine} title={t('command.sec_dups')} count={insights?.duplicates.length ?? 0} hint={t('command.sec_dupsHint')}>
        {!insights?.duplicates.length ? <Empty>{error ? t('command.insightsError') : t('command.sec_dupsEmpty')}</Empty> : (
          <ul className="space-y-1.5">
            {insights.duplicates.slice(0, 6).map((d) => (
              <li key={`${d.a_id}${d.b_id}`}>
                <button type="button" onClick={() => onShow(d.keep_id)} className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-start hover:bg-slate-50">
                  <span className="size-2.5 shrink-0 rounded-full" style={{ background: CATEGORY_META[d.category as Category]?.color }} />
                  <span dir="auto" className="min-w-0 flex-1 truncate text-sm text-ink">
                    {pick(d.a_title_en, d.a_title_ur) || cat(d.category)} <span className="text-slate-400">↔</span> {pick(d.b_title_en, d.b_title_ur) || cat(d.category)}
                  </span>
                  <span className="font-latin shrink-0 text-xs font-bold text-slate-600">{LRI}{d.distance_m} m{PDI}</span>
                  {d.flagged_by_verification && <span className="shrink-0 rounded-full bg-violet-50 px-1.5 text-[11px] font-bold text-violet-800 ring-1 ring-violet-200">{t('command.flaggedAi')}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        {insights && insights.merged.length > 0 && (
          <div className="mt-2 border-t border-slate-100 pt-2">
            <p className="text-xs font-bold text-slate-500">{t('command.mergedTitle')}</p>
            <ul className="mt-1 space-y-1">
              {insights.merged.slice(0, 5).map((m) => (
                <li key={m.id} className="flex items-center gap-2 text-sm">
                  <span dir="auto" className="min-w-0 flex-1 truncate text-slate-700">
                    {pick(m.from_title_en, m.from_title_ur) || cat(m.category)} → {pick(m.into_title_en, m.into_title_ur) || cat(m.category)}
                  </span>
                  <button type="button" disabled={undoing === m.id} onClick={() => { void undo(m.id) }}
                    className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-bold text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-50">
                    <Undo2 className="size-3.5" /> {t('command.undo')}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      <Section id="ins-short" icon={Boxes} title={t('command.sec_short')} count={shortageCount} tone={insights?.uncovered.length ? 'danger' : shortageCount ? 'warn' : 'plain'}>
        {!insights ? <Empty>{error ? t('command.insightsError') : '…'}</Empty> : (
          <div className="space-y-2">
            {insights.uncovered.length > 0 && (
              <ul className="space-y-1">
                {insights.uncovered.slice(0, 5).map((u) => (
                  <li key={u.cluster_id}>
                    <button type="button" onClick={() => onShow(u.cluster_id)} className="flex w-full items-center gap-2 rounded-xl bg-red-50 px-2 py-1.5 text-start ring-1 ring-red-200">
                      <AlertOctagon className="size-4 shrink-0 text-red-600" />
                      <span dir="auto" className="min-w-0 flex-1 truncate text-sm font-semibold text-red-900">{pick(u.title_en, u.title_ur) || cat(u.category)}</span>
                      <span className="shrink-0 text-xs font-bold text-red-800">{t('command.noUnitOnIt')}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="grid grid-cols-2 gap-1.5 @md:grid-cols-4">
              {insights.capacity.map((c) => {
                const short = c.live_incidents > c.free
                return (
                  <div key={c.org_type} className={clsx('rounded-xl px-2 py-1.5 ring-1', short ? 'bg-amber-50 ring-amber-200' : 'bg-slate-50 ring-slate-200')}>
                    <p className="truncate text-xs font-bold text-slate-600">{t(`command.ot_${c.org_type}`)}</p>
                    <p className="font-latin text-lg leading-tight font-black text-ink">{c.free}<span className="text-xs font-semibold text-slate-500">/{c.on_shift}</span></p>
                    <p className="text-[11px] text-slate-500">{t('command.capLine', { n: c.live_incidents })}</p>
                  </div>
                )
              })}
            </div>
            {insights.supply.length > 0 && (
              <ul className="space-y-1">
                {insights.supply.map((s, i) => (
                  <li key={`${s.kind}${i}`} className="flex items-center gap-2 text-sm">
                    <TriangleAlert className="size-4 shrink-0 text-amber-600" />
                    <span className="min-w-0 flex-1 truncate">{s.kind === 'blood' ? t('command.supplyBlood', { label: s.label }) : t('command.supplyMedicine', { label: s.label })}</span>
                    <span className="font-latin text-xs font-bold text-slate-600">×{s.count}</span>
                  </li>
                ))}
              </ul>
            )}
            {insights.uncovered.length === 0 && insights.supply.length === 0 && lowCapacity.length === 0 && <Empty>{t('command.sec_shortEmpty')}</Empty>}
          </div>
        )}
      </Section>

      <Section id="ins-conf" icon={TriangleAlert} title={t('command.sec_conf')} count={insights?.conflicts.length ?? 0} tone={insights?.conflicts.length ? 'warn' : 'plain'}
        hint={insights?.conflicts_source === 'command_flags' ? t('command.confSourceCoord') : t('command.confSourceComputed')}>
        {!insights?.conflicts.length ? <Empty>{error ? t('command.insightsError') : t('command.sec_confEmpty')}</Empty> : (
          <ul className="space-y-1.5">
            {insights.conflicts.slice(0, 8).map((f, i) => (
              <li key={`${f.kind}${i}`} className="flex items-center gap-2">
                <button type="button" disabled={!f.cluster_id} onClick={() => f.cluster_id && onShow(f.cluster_id)} className="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-2 py-1.5 text-start hover:bg-slate-50">
                  <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-900 ring-1 ring-amber-200">{t(`command.flag_${f.kind}`) === `command.flag_${f.kind}` ? f.kind.replace(/_/g, ' ') : t(`command.flag_${f.kind}`)}</span>
                  <span dir="auto" className="min-w-0 flex-1 truncate text-sm text-slate-700">{f.org_name ?? ''}</span>
                </button>
                {f.cluster_id && <WhyThisButton clusterId={f.cluster_id} size="sm" />}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}
