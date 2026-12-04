// Analytics (Phase 3): incidents by category per Pakistan day, median response times, medicine shortages
// (Mil Gayi no-stock), blood demand by group (Qatra), Hamdard conversations. Plain SVG / CSS charts, no new deps.
import clsx from 'clsx'
import { ChartColumn, Droplet, MessagesSquare, Pill, Timer, TriangleAlert } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { adminP3, type Analytics } from '../../lib/adminApi'
import { CATEGORY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import type { Category } from '../../lib/types'
import { useAdmin, useAsync, ltr } from './context'
import { AnimatedNumber, Card, Chip, Empty, ErrorState, PanelHeader, Skeleton } from './parts'

const RANGES = [7, 14, 30] as const
const CAT_ORDER: Category[] = ['fire', 'accident', 'health', 'safety', 'flood', 'water', 'food', 'hazard', 'other']

/** YYYY-MM-DD of an instant in Asia/Karachi. */
function pkDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
}
function dayLabel(key: string): string {
  const [, m, d] = key.split('-').map(Number)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${d} ${months[(m || 1) - 1]}`
}

function useDur() {
  const { t } = useI18n()
  return (s: number | null | undefined): string => {
    if (s === null || s === undefined || !Number.isFinite(s)) return '—'
    if (s < 90) return t('admin.an_sec', { n: Math.round(s) })
    const m = Math.round(s / 60)
    if (m < 60) return t('admin.min', { n: m })
    return t('admin.hmin', { h: Math.floor(m / 60), m: m % 60 })
  }
}

function Kpi({ icon: Icon, label, value, sub, tone = 'brand' }: {
  icon: typeof Timer; label: string; value: ReactNode; sub?: string; tone?: 'brand' | 'rose' | 'violet' | 'green'
}) {
  const tones = {
    brand: 'bg-brand-50 text-brand-700 ring-brand-100',
    rose: 'bg-rose-50 text-rose-700 ring-rose-100',
    violet: 'bg-violet-50 text-violet-700 ring-violet-100',
    green: 'bg-green-50 text-green-700 ring-green-100',
  }
  return (
    <div className="rounded-2xl bg-white p-4 shadow-[0_1px_2px_rgb(15_23_42/0.04)] ring-1 ring-slate-200/70">
      <div className="flex items-center gap-2">
        <span className={clsx('inline-flex size-9 items-center justify-center rounded-xl ring-1', tones[tone])}><Icon className="size-[18px]" /></span>
        <span className="text-sm font-semibold text-slate-600">{label}</span>
      </div>
      <div className="mt-2 text-[26px] font-black leading-none tracking-tight text-slate-800">{value}</div>
      {sub && <div className="mt-1 text-sm text-slate-500">{sub}</div>}
    </div>
  )
}

function StackedDays({ a }: { a: Analytics }) {
  const { t, lang } = useI18n()
  const [hover, setHover] = useState<string | null>(null)
  const days = useMemo(() => {
    const out: string[] = []
    const end = Date.now()
    for (let i = a.days - 1; i >= 0; i--) out.push(pkDay(end - i * 86_400_000))
    return out
  }, [a.days])
  const byDay = useMemo(() => {
    const m = new Map<string, Partial<Record<Category, number>>>()
    for (const r of a.incidents_by_day) {
      const d = m.get(r.day) ?? {}
      d[r.category] = (d[r.category] ?? 0) + r.n
      m.set(r.day, d)
    }
    return m
  }, [a.incidents_by_day])
  const cats = CAT_ORDER.filter((c) => (a.incidents_by_category[c] ?? 0) > 0)
  const totals = days.map((d) => Object.values(byDay.get(d) ?? {}).reduce((s, n) => s + (n ?? 0), 0))
  const max = Math.max(1, ...totals)
  const W = 640, H = 200, padB = 22, padT = 8
  const bw = W / days.length
  const step = days.length > 14 ? 5 : days.length > 7 ? 2 : 1
  if (!cats.length) return <Empty icon={ChartColumn} title={t('admin.an_noReports')} />
  const hv = hover ? byDay.get(hover) : null
  return (
    <div>
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-[220px] w-full" role="img" aria-label="incidents per day" preserveAspectRatio="none">
          {[0.25, 0.5, 0.75, 1].map((f) => (
            <line key={f} x1={0} x2={W} y1={padT + (H - padB - padT) * (1 - f)} y2={padT + (H - padB - padT) * (1 - f)} stroke="#eef2f6" strokeWidth={1} />
          ))}
          {days.map((d, i) => {
            const seg = byDay.get(d) ?? {}
            let y = H - padB
            return (
              <g key={d} onMouseEnter={() => setHover(d)} onMouseLeave={() => setHover(null)} onClick={() => setHover(d)}>
                <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
                {cats.map((c) => {
                  const n = seg[c] ?? 0
                  if (!n) return null
                  const h = ((H - padB - padT) * n) / max
                  y -= h
                  return <rect key={c} x={i * bw + bw * 0.18} y={y} width={bw * 0.64} height={Math.max(1, h - 1)} rx={2} fill={CATEGORY_META[c].color} opacity={hover && hover !== d ? 0.45 : 0.9} />
                })}
                {i % step === 0 && (
                  <text x={i * bw + bw / 2} y={H - 6} textAnchor="middle" fontSize={11} fill="#64748b">{dayLabel(d)}</text>
                )}
              </g>
            )
          })}
        </svg>
        <div className="font-latin pointer-events-none absolute start-1 top-0 text-[11px] text-slate-400">{max}</div>
      </div>
      <div className="mt-2 min-h-6 text-sm text-slate-600" aria-live="polite">
        {hover && hv ? (
          <span className="font-latin">{ltr(dayLabel(hover))}: {cats.filter((c) => hv[c]).map((c) => `${lang === 'ur' ? CATEGORY_META[c].ur : CATEGORY_META[c].en} ${hv[c]}`).join(' · ')}</span>
        ) : null}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1.5">
        {cats.map((c) => (
          <span key={c} className="inline-flex items-center gap-1.5 text-sm text-slate-700">
            <span className="size-2.5 rounded-sm" style={{ background: CATEGORY_META[c].color }} />
            {lang === 'ur' ? CATEGORY_META[c].ur : CATEGORY_META[c].en}
            <span className="font-latin font-bold tabular-nums">{a.incidents_by_category[c]}</span>
          </span>
        ))}
      </div>
    </div>
  )
}

function HBar({ label, value, max, color, right, sub }: { label: ReactNode; value: number; max: number; color: string; right: ReactNode; sub?: ReactNode }) {
  const pct = max > 0 ? Math.max(2, (value / max) * 100) : 0
  return (
    <li>
      <div className="mb-1 flex items-baseline justify-between gap-3 text-[15px]">
        <span className="min-w-0 truncate font-semibold text-slate-800">{label}</span>
        <span className="font-latin shrink-0 text-sm font-bold tabular-nums text-slate-700">{right}</span>
      </div>
      <div className="relative h-2.5 overflow-hidden rounded-full bg-slate-100">
        <div className="absolute inset-y-0 start-0 rounded-full" style={{ width: `${pct}%`, background: color }} />
      </div>
      {sub && <div className="mt-0.5 text-xs text-slate-500">{sub}</div>}
    </li>
  )
}

export default function AnalyticsPanel() {
  const { t, lang } = useI18n()
  const { version } = useAdmin()
  const dur = useDur()
  const [days, setDays] = useState<number>(14)
  const { data: a, error, loading, reload } = useAsync(() => adminP3.analytics(days), [days, version])

  const totalIncidents = a ? Object.values(a.incidents_by_category).reduce((s, n) => s + (n ?? 0), 0) : 0
  const resp = a?.response
  const respMax = Math.max(1, resp?.median_ack_s ?? 0, resp?.median_start_s ?? 0, resp?.median_resolve_s ?? 0)
  const bloodMax = Math.max(1, ...(a?.blood.by_group ?? []).map((g) => g.units))
  const medMax = Math.max(1, ...(a?.medicine.top_shortages ?? []).map((m) => m.n))
  const convMax = Math.max(1, ...(a?.conversations.by_day ?? []).map((d) => d.n))

  return (
    <div className="space-y-4">
      <PanelHeader title={t('admin.an_title')} icon={ChartColumn} sub={t('admin.an_sub')}
        actions={RANGES.map((r) => <Chip key={r} active={days === r} onClick={() => setDays(r)}>{t('admin.an_days', { n: r })}</Chip>)} />
      {error && !a ? <Card><ErrorState error={error} onRetry={reload} /></Card> : loading || !a ? (
        <div className="space-y-4" aria-busy="true">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-28 rounded-2xl" />)}</div>
          <Skeleton className="h-72 rounded-2xl" />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi icon={TriangleAlert} label={t('admin.an_incidents')} value={<AnimatedNumber value={totalIncidents} />} sub={t('admin.an_days', { n: a.days })} />
            <Kpi icon={Timer} label={t('admin.an_medianAck')} value={<span className="font-latin">{dur(resp?.median_ack_s)}</span>}
              sub={t('admin.an_ofIncidents', { n: resp?.acked ?? 0, total: resp?.incidents ?? 0 })} tone="green" />
            <Kpi icon={MessagesSquare} label={t('admin.an_conversations')} value={<AnimatedNumber value={a.conversations.total} />}
              sub={t('admin.an_convSub', { n: a.conversations.submitted })} tone="violet" />
            <Kpi icon={Droplet} label={t('admin.an_bloodReq')} value={<AnimatedNumber value={a.blood.requests ?? 0} />}
              sub={a.blood.available ? t('admin.an_bloodSub', { held: a.blood.held ?? 0, done: a.blood.fulfilled ?? 0 }) : t('admin.an_moduleOff')} tone="rose" />
          </div>

          <Card title={t('admin.an_byDay')} icon={ChartColumn} sub={t('admin.an_byDaySub')}>
            <StackedDays a={a} />
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card title={t('admin.an_response')} icon={Timer} sub={t('admin.an_responseSub')}>
              {!resp?.incidents ? <Empty icon={Timer} title={t('admin.an_noResponse')} /> : (
                <>
                  <ul className="space-y-3">
                    <HBar label={t('admin.an_toAck')} value={resp.median_ack_s ?? 0} max={respMax} color="#0F766E" right={dur(resp.median_ack_s)} />
                    <HBar label={t('admin.an_toStart')} value={resp.median_start_s ?? 0} max={respMax} color="#D9622B" right={dur(resp.median_start_s)} />
                    <HBar label={t('admin.an_toResolve')} value={resp.median_resolve_s ?? 0} max={respMax} color="#16A34A" right={dur(resp.median_resolve_s)} />
                  </ul>
                  {a.response_by_category.length > 0 && (
                    <ul className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
                      {a.response_by_category.map((r) => {
                        const m = CATEGORY_META[r.category] ?? CATEGORY_META.other
                        return (
                          <li key={r.category} className="flex items-center gap-2 py-2 text-[15px]">
                            <span className="size-2.5 shrink-0 rounded-sm" style={{ background: m.color }} />
                            <span className="min-w-0 flex-1 truncate text-slate-700">{lang === 'ur' ? m.ur : m.en} <span className="font-latin text-slate-400">({r.n})</span></span>
                            <span className="font-latin text-sm tabular-nums text-slate-600">{t('admin.an_ackShort')} {dur(r.median_ack_s)}</span>
                            <span className="font-latin text-sm tabular-nums text-slate-600">· {t('admin.an_resolveShort')} {dur(r.median_resolve_s)}</span>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </>
              )}
            </Card>

            <Card title={t('admin.an_blood')} icon={Droplet} sub={t('admin.an_bloodByGroup')}>
              {!a.blood.available ? <Empty icon={Droplet} title={t('admin.an_moduleOff')} /> : !(a.blood.by_group ?? []).length ? <Empty icon={Droplet} title={t('admin.an_noBlood')} /> : (
                <ul className="space-y-3">
                  {(a.blood.by_group ?? []).map((g) => (
                    <HBar key={g.group} label={<span className="font-latin">{g.group}</span>} value={g.units} max={bloodMax} color="#E11D48"
                      right={t('admin.an_units', { n: g.units })} sub={t('admin.an_bloodRow', { r: g.requests, f: g.fulfilled_units })} />
                  ))}
                </ul>
              )}
            </Card>

            <Card title={t('admin.an_medicine')} icon={Pill} sub={a.medicine.available ? t('admin.an_medicineSub', { n: a.medicine.no_stock ?? 0, total: a.medicine.requests ?? 0 }) : undefined}>
              {!a.medicine.available ? <Empty icon={Pill} title={t('admin.an_moduleOff')} /> : !(a.medicine.top_shortages ?? []).length ? <Empty icon={Pill} title={t('admin.an_noShortage')} /> : (
                <ul className="space-y-3">
                  {(a.medicine.top_shortages ?? []).map((m) => (
                    <HBar key={m.name} label={<span className="font-latin">{m.name}</span>} value={m.n} max={medMax} color="#7C3AED" right={t('admin.an_times', { n: m.n })} />
                  ))}
                </ul>
              )}
            </Card>

            <Card title={t('admin.an_hamdard')} icon={MessagesSquare} sub={t('admin.an_hamdardSub', { n: a.conversations.all_time })}>
              {!a.conversations.total ? <Empty icon={MessagesSquare} title={t('admin.an_noConv')} /> : (
                <>
                  <div className="flex h-28 items-end gap-1">
                    {a.conversations.by_day.map((d) => (
                      <div key={d.day} className="group relative flex-1" title={`${dayLabel(d.day)}: ${d.n}`}>
                        <div className="rounded-t-md bg-violet-500/80" style={{ height: `${Math.max(4, (d.n / convMax) * 100)}px` }} />
                      </div>
                    ))}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {Object.entries(a.conversations.by_mode).map(([mode, n]) => (
                      <span key={mode} className="inline-flex items-center gap-1.5 rounded-full bg-violet-50 px-2.5 py-1 text-sm font-semibold text-violet-800 ring-1 ring-violet-100">
                        {t(`admin.an_mode_${mode}`) === `admin.an_mode_${mode}` ? mode : t(`admin.an_mode_${mode}`)}
                        <span className="font-latin tabular-nums">{n}</span>
                      </span>
                    ))}
                  </div>
                </>
              )}
            </Card>
          </div>
          <p className="text-sm text-slate-500">{t('admin.an_footnote')}</p>
        </>
      )}
    </div>
  )
}
