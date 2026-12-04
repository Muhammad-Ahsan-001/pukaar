// "Why this?" drawer: the agent timeline of an incident from agent_trace (docs/CONTRACT-PUKAAR.md §2.9, §5.7, §6.3).
// Owner: W6. Dashboards get the full view (reasons, latency, model, units considered); citizens get the compact
// version (public rows only, plain words). Everything here is AI-assessed except the code rules it names.
import clsx from 'clsx'
import {
  Camera, Check, ClipboardList, Cpu, Droplet, Ear, HeartHandshake, MessageCircleHeart, Pill, RadioTower, Send,
  ShieldCheck, Sparkles, Workflow, type LucideIcon,
} from 'lucide-react'
import { useMemo } from 'react'
import type { AgentTraceRow, TraceAgent, TraceStatus } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { fmtPk } from '../../lib/time'
import { useAgentTrace } from '../../hooks/useAgentTrace'
import { AiLabel, EmptyState, Sheet, Spinner } from '../ui'

const AGENT_ICON: Record<TraceAgent, LucideIcon> = {
  hamdard: MessageCircleHeart,
  orchestrator: Workflow,
  intake: ClipboardList,
  verification: ShieldCheck,
  dispatch: Send,
  vision: Camera,
  guardian: Ear,
  qatra: Droplet,
  milgayi: Pill,
  care_coordinator: HeartHandshake,
  command_advisor: RadioTower,
  system: Cpu,
}

const STATUS_DOT: Record<TraceStatus, string> = {
  ok: '#64748B',
  fallback: '#D97706',
  error: '#EA580C',
  skipped: '#CBD5E1',
  cached: '#0284C7',
}

const LRI = String.fromCharCode(0x2066)
const PDI = String.fromCharCode(0x2069)

interface Candidate {
  org_id?: string; name?: string; org_type?: string; distance_m?: number | null; eta_s?: number | null
  chosen?: boolean; why_en?: string | null; why_ur?: string | null
}

function candidatesOf(row: AgentTraceRow): Candidate[] {
  const c = (row.data as { candidates?: unknown } | null)?.candidates
  return Array.isArray(c) ? (c.filter((x) => x && typeof x === 'object') as Candidate[]).slice(0, 6) : []
}

function humanize(step: string): string {
  return step.replace(/_/g, ' ').replace(/^\w/, (m) => m.toUpperCase())
}

export function TraceDrawer(p: {
  clusterId?: string | null
  reportId?: string | null
  conversationId?: string | null
  open: boolean
  onClose(): void
  compact?: boolean
}) {
  const { t, lang } = useI18n()
  const compact = Boolean(p.compact)
  const { steps, loading } = useAgentTrace({
    clusterId: p.clusterId, reportId: p.reportId, conversationId: p.conversationId, publicOnly: compact, enabled: p.open,
  })

  const label = (key: string, fallback: string) => {
    const v = t(key)
    return v === key ? fallback : v
  }

  const summary = useMemo(() => {
    if (!steps.length) return null
    const first = Date.parse(steps[0].created_at)
    const last = Date.parse(steps[steps.length - 1].created_at)
    const ms = Number.isFinite(first) && Number.isFinite(last) ? Math.max(0, last - first) : 0
    return { first, ms }
  }, [steps])

  const rel = (iso: string): string => {
    if (!summary) return ''
    const d = Math.max(0, Date.parse(iso) - summary.first)
    if (d < 60_000) return t('trace.plusSeconds', { n: Math.round(d / 100) / 10 })
    return t('trace.plusMinutes', { n: Math.round(d / 60_000) })
  }

  const total = summary
    ? summary.ms < 60_000
      ? t('trace.plusSeconds', { n: Math.round(summary.ms / 100) / 10 }).replace('+', '')
      : t('trace.plusMinutes', { n: Math.round(summary.ms / 60_000) }).replace('+', '')
    : ''

  return (
    <Sheet
      open={p.open}
      onClose={p.onClose}
      title={(
        <span className="flex flex-wrap items-center gap-2">
          <Sparkles className="size-5 text-violet-700" aria-hidden />
          <span>{t('trace.title')}</span>
          <AiLabel />
        </span>
      )}
      className="md:w-[460px]"
    >
      <p className="text-[15px] text-slate-600">{compact ? t('trace.subtitleCompact') : t('trace.subtitle')}</p>
      {summary && (
        <p className="mt-1 text-sm font-semibold text-slate-500">
          {steps.length === 1 ? t('trace.stepsOne') : t('trace.stepsCount', { n: steps.length })}
          {summary.ms > 0 && <> · <span>{t('trace.tookTotal', { time: LRI + total + PDI })}</span></>}
        </p>
      )}

      {loading && !steps.length ? (
        <div className="flex flex-col items-center gap-2 p-8 text-violet-700">
          <Spinner className="size-8" />
          <span className="text-sm text-slate-500">{t('trace.loading')}</span>
        </div>
      ) : !steps.length ? (
        <EmptyState icon={Sparkles} title={t('trace.empty')}>
          <p className="text-sm">{t('trace.emptyBody')}</p>
        </EmptyState>
      ) : (
        <ol className="mt-4 space-y-0">
          {steps.map((s, i) => {
            const Icon = AGENT_ICON[s.agent] ?? Cpu
            const cands = candidatesOf(s)
            const shown = compact ? cands.filter((c) => c.chosen) : cands
            const isLast = i === steps.length - 1
            return (
              <li key={s.id} className="relative ps-9 pb-4">
                {!isLast && <span aria-hidden className="absolute start-[13px] top-7 bottom-0 w-px bg-slate-200" />}
                <span
                  aria-hidden
                  className="absolute start-0 top-0.5 inline-flex size-7 items-center justify-center rounded-full bg-white ring-2"
                  style={{ ['--tw-ring-color' as string]: STATUS_DOT[s.status] ?? STATUS_DOT.ok, color: STATUS_DOT[s.status] === STATUS_DOT.skipped ? '#64748B' : STATUS_DOT[s.status] }}
                >
                  <Icon className="size-4" />
                </span>
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-[15px] font-bold text-ink">{label(`trace.step_${s.step}`, humanize(s.step))}</span>
                  <span className="text-sm text-slate-500">{label(`trace.agent_${s.agent}`, humanize(s.agent))}</span>
                  <span className="font-latin ms-auto text-xs font-semibold text-slate-400">
                    {i === 0 ? LRI + fmtPk(s.created_at, lang) + PDI : rel(s.created_at)}
                  </span>
                </div>
                {s.output_summary && <p dir="auto" className="mt-0.5 text-[15px] leading-snug text-slate-800">{s.output_summary}</p>}
                {!compact && s.reason && <p dir="auto" className="mt-0.5 text-sm leading-snug text-slate-600">{s.reason}</p>}
                {!compact && (s.status !== 'ok' || s.latency_ms != null || s.model) && (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                    {s.status !== 'ok' && (
                      <span className="rounded-full px-2 py-0.5 font-bold text-white" style={{ background: s.status === 'skipped' ? '#94A3B8' : STATUS_DOT[s.status] }}>
                        {t(`trace.status_${s.status}`)}
                      </span>
                    )}
                    {s.latency_ms != null && (
                      <span className="font-latin rounded-full bg-slate-100 px-2 py-0.5 font-semibold text-slate-600">
                        {t('trace.latency', { ms: s.latency_ms })}
                      </span>
                    )}
                    {s.model && (
                      <span className="font-latin rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">{t('trace.model', { m: s.model })}</span>
                    )}
                  </div>
                )}
                {shown.length > 0 && (
                  <div className="mt-2 rounded-2xl border border-slate-200 bg-slate-50 p-2">
                    {!compact && <p className="mb-1 text-xs font-bold tracking-wide text-slate-500 uppercase">{t('trace.candidates')}</p>}
                    <ul className="space-y-1">
                      {shown.map((c, k) => {
                        const km = c.distance_m != null && Number.isFinite(c.distance_m) ? Math.round(c.distance_m / 100) / 10 : null
                        const eta = c.eta_s != null && Number.isFinite(c.eta_s) ? Math.max(1, Math.round(c.eta_s / 60)) : null
                        const why = lang === 'ur' ? c.why_ur || c.why_en : c.why_en || c.why_ur
                        return (
                          <li key={c.org_id ?? k} className={clsx('rounded-xl px-2 py-1.5', c.chosen ? 'bg-white ring-1 ring-green-200' : '')}>
                            <div className="flex flex-wrap items-center gap-x-2 text-sm">
                              {c.chosen && (
                                <span className="inline-flex items-center gap-0.5 rounded-full bg-green-100 px-1.5 text-xs font-bold text-green-800">
                                  <Check className="size-3" /> {t('trace.chosen')}
                                </span>
                              )}
                              <span dir="auto" className="min-w-0 font-semibold text-ink">{c.name ?? '—'}</span>
                              {km != null && <span className="font-latin text-slate-500">{t('trace.km', { n: km })}</span>}
                              {eta != null && <span className="font-latin text-slate-500">{t('trace.etaMin', { n: eta })}</span>}
                            </div>
                            {why && <p dir="auto" className="text-xs text-slate-600">{why}</p>}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}

      <p className="mt-2 flex items-start gap-2 rounded-2xl bg-slate-50 p-3 text-sm text-slate-600">
        <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden /> {t('trace.codeNote')}
      </p>
    </Sheet>
  )
}
