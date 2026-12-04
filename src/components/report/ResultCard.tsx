import clsx from 'clsx'
import { BellRing, ChevronDown, Clock, Ear, Layers, Loader2, MapPin, MapPinPlus, Plus, ShieldAlert, Users, Utensils, Volume2, VolumeX } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useReportAttributes } from '../../hooks/useReportAttributes'
import { friendlyAiError } from '../../lib/aiErrors'
import { api } from '../../lib/api'
import type { AttributeMap } from '../../lib/attributes'
import { hamdard } from '../../lib/api/hamdard'
import type { ActionCard, AttrView, Category, ReportStatus, ReportStatusView, Urgency } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { supabase } from '../../lib/supabase'
import type { ProcessReportResponse } from '../../lib/types'
import { AttrChips, SafeCountdown } from '../attributes'
import { ActionCards } from '../hamdard'
import { EmergencyCallButtons } from '../sos/EmergencyCallButtons'
import { WhyThisButton } from '../trace'
import { AiLabel, CategoryIcon, StatusBadge, UrgencyBadge } from '../ui'
import { FollowupPanel } from './FollowupPanel'
import { orgMeta } from './orgMeta'

interface Live {
  title_en: string; title_ur: string; summary_en: string; summary_ur: string; category: Category; urgency: Urgency
  status: ReportStatus; confidence: number; ai_reason: string | null; enrichment: 'pending' | 'done' | 'failed'
  food_type: string | null; food_servings: number | null; safe_until: string | null
}

/** While background enrichment runs (pending), re-read the report + pin every 3 s (max ~45 s) so titles, status and
 *  confidence settle on screen without a reload. Own report: RLS allows the select. */
function useEnriched(res: ProcessReportResponse): Live {
  const [live, setLive] = useState<Live>(() => ({
    title_en: res.title_en, title_ur: res.title_ur, summary_en: res.summary_en, summary_ur: res.summary_ur,
    category: res.category, urgency: res.urgency, status: res.status, confidence: res.confidence, ai_reason: res.ai_reason,
    enrichment: res.enrichment ?? 'done', food_type: res.food?.food_type ?? null, food_servings: res.food?.servings ?? null,
    safe_until: res.food?.safe_until ?? null,
  }))
  useEffect(() => {
    if ((res.enrichment ?? 'done') !== 'pending' || !res.report_id) return
    let alive = true
    let n = 0
    const tick = async () => {
      n++
      try {
        const [{ data: r }, { data: c }] = await Promise.all([
          supabase.from('reports').select('title_en, title_ur, summary_en, summary_ur, category, urgency, enrichment_status, food_type, food_servings, safe_until')
            .eq('id', res.report_id).maybeSingle(),
          res.cluster_id
            ? supabase.from('clusters').select('status, confidence, ai_reason, safe_until, food_servings').eq('id', res.cluster_id).maybeSingle()
            : Promise.resolve({ data: null }),
        ])
        if (!alive || !r) return
        const rr = r as Record<string, unknown>
        const cc = (c ?? {}) as Record<string, unknown>
        setLive((p) => ({
          ...p,
          title_en: (rr.title_en as string) || p.title_en, title_ur: (rr.title_ur as string) || p.title_ur,
          summary_en: (rr.summary_en as string) || p.summary_en, summary_ur: (rr.summary_ur as string) || p.summary_ur,
          category: (rr.category as Category) || p.category, urgency: (rr.urgency as Urgency) || p.urgency,
          enrichment: (rr.enrichment_status as Live['enrichment']) || p.enrichment,
          status: (cc.status as ReportStatus) || p.status,
          confidence: typeof cc.confidence === 'number' ? cc.confidence : p.confidence,
          ai_reason: (cc.ai_reason as string | null) ?? p.ai_reason,
          food_type: (rr.food_type as string | null) ?? p.food_type,
          food_servings: (cc.food_servings as number | null) ?? (rr.food_servings as number | null) ?? p.food_servings,
          safe_until: (cc.safe_until as string | null) ?? (rr.safe_until as string | null) ?? p.safe_until,
        }))
        if (rr.enrichment_status !== 'pending') return
      } catch { /* paused project: keep what we have */ }
      if (alive && n < 15) timer = setTimeout(() => { void tick() }, 3000)
    }
    let timer = setTimeout(() => { void tick() }, 2500)
    return () => { alive = false; clearTimeout(timer) }
  }, [res.report_id, res.cluster_id, res.enrichment])
  return live
}

/** Live action cards: the submit response is a snapshot, but units are alerted later too (background food routing,
 *  verification) and statuses move (alerted → acknowledged → en route). hamdard {action:'status'} (no AI) every 15 s
 *  for ~5 min while the card is open; any failure keeps the last list. */
function useLiveActions(res: ProcessReportResponse, enrichment: Live['enrichment']): ActionCard[] {
  const [cards, setCards] = useState<ActionCard[]>(res.actions ?? [])
  const settled = enrichment !== 'pending'
  useEffect(() => {
    if (!res.report_id || !res.cluster_id) return
    let alive = true
    let n = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      n++
      try {
        const r = await hamdard({ action: 'status', report_id: res.report_id })
        if (alive && r && typeof r === 'object' && 'actions' in r && Array.isArray((r as ReportStatusView).actions)) {
          setCards((r as ReportStatusView).actions)
        }
      } catch { /* Hamdard unavailable / paused: keep the snapshot */ }
      if (alive && n < 20) timer = setTimeout(() => { void tick() }, 15_000)
    }
    // first refresh once enrichment settled (background routing has run), else after 15 s
    timer = setTimeout(() => { void tick() }, settled ? 1500 : 15_000)
    return () => { alive = false; clearTimeout(timer) }
  }, [res.report_id, res.cluster_id, settled])
  return cards
}

/** Success screen after process-report: what was understood, where it went, who was alerted, what Hamdard still asks. */
export function ResultCard({ res, attributes, onSeeMap, onNew }: {
  res: ProcessReportResponse
  /** legacy: details gathered before submit (the live report_attributes rows win) */
  attributes?: AttributeMap | null
  onSeeMap: () => void
  onNew: () => void
}) {
  const { t, pick, lang } = useI18n()
  const [count, setCount] = useState<number | null>(null)
  const live = useEnriched(res)
  const rows = useReportAttributes({ reportId: res.report_id || null })
  const chips: AttrView[] | AttributeMap | null = rows.current.length
    ? rows.current
    : Array.isArray(res.attributes) && res.attributes.length ? res.attributes : (res.attributes as AttributeMap | undefined) ?? attributes ?? null
  const title = pick(live.title_en, live.title_ur)
  const summary = pick(live.summary_en, live.summary_ur)
  const safeTs = rows.current.find((r) => r.key === 'safe_until' && r.value_ts)?.value_ts ?? live.safe_until
  const servings = Number(rows.current.find((r) => r.key === 'servings')?.value ?? '') || live.food_servings
  const quota = res.ai_degraded === 'quota'
  const urgent = live.urgency === 'high' || live.urgency === 'critical'
  const degradedVoice = Boolean(res.ai_degraded) && live.category === 'other'

  // the response says "duplicate" but not how many reports the pin has now: read it from map_pins
  useEffect(() => {
    if (!res.is_duplicate || !res.cluster_id) return
    let alive = true
    void Promise.resolve(supabase.from('map_pins').select('report_count').eq('id', res.cluster_id).maybeSingle())
      .then(({ data }) => { if (alive && data) setCount((data as { report_count: number }).report_count) })
      .catch(() => undefined)
    return () => { alive = false }
  }, [res.is_duplicate, res.cluster_id])

  const fmtDistance = (m: number) => (m >= 1000 ? t('common.km', { n: (m / 1000).toFixed(1) }) : t('common.m', { n: Math.round(m) }))
  const actions = useLiveActions(res, live.enrichment)

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 text-green-700">
        <span className="inline-flex size-7 items-center justify-center rounded-full bg-green-600 text-white">
          <MapPin className="size-4" />
        </span>
        <span className="text-base font-bold">{t('report.resultTitle')}</span>
        {typeof res.pipeline_ms === 'number' && res.pipeline_ms > 0 && (
          <span className="font-latin ms-auto text-xs text-slate-400" dir="ltr">{(res.pipeline_ms / 1000).toFixed(1)} s</span>
        )}
      </div>

      {(quota || degradedVoice) && (
        <div role="status" className="flex flex-col gap-2 rounded-2xl bg-amber-50 p-3 text-amber-950 ring-1 ring-amber-200">
          <p className="flex items-start gap-2 font-bold"><ShieldAlert className="mt-0.5 size-5 shrink-0" /> {quota ? friendlyAiError(res, lang).title : t('report.degradedTitle')}</p>
          <p className="text-sm">{quota ? friendlyAiError(res, lang).body : t('report.degradedBody')}</p>
          <EmergencyCallButtons compact />
        </div>
      )}

      {res.dispatched_first && live.status === 'unconfirmed' && (
        <div className="flex items-center gap-2 rounded-2xl bg-red-50 px-3 py-2 text-sm font-bold text-red-800 ring-1 ring-red-200">
          <BellRing className="size-5 shrink-0" /> {t('report.routedEarly')}
        </div>
      )}

      <div className="rounded-3xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-start gap-3">
          <CategoryIcon category={live.category} size={56} />
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex flex-wrap items-center gap-1.5">
              <AiLabel />
              <UrgencyBadge urgency={live.urgency} />
            </div>
            <h3 className="text-lg font-bold leading-snug" dir="auto">{title}</h3>
          </div>
          <ListenButton text={summary || title} />
        </div>
        {summary && <p className="mt-2 text-slate-700" dir="auto">{summary}</p>}
        <AttrChips attributes={chips} className="mt-3" />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <StatusBadge status={live.status} />
          <span className="font-latin text-xs text-slate-500" dir="ltr">{t('common.confidence', { n: Math.round(live.confidence * 100) })}</span>
          {live.enrichment === 'pending' && (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-500">
              <Loader2 className="size-3.5 animate-spin" /> {t('report.stillChecking')}
            </span>
          )}
        </div>
        {live.ai_reason && <p className="mt-1 text-sm text-slate-500" dir="auto">{live.ai_reason}</p>}
      </div>

      {res.report_id && (res.followup?.needed
        ? <FollowupPanel reportId={res.report_id} initial={res.followup.missing_slots} />
        // went in as 'other' (AI missed its cap) and the background re-check found the category: ask its slots now
        : res.category === 'other' && live.category !== 'other' && live.enrichment !== 'pending'
          ? <FollowupPanel key={`probe-${live.category}`} reportId={res.report_id} initial={[]} probe />
          : null)}

      <div className={clsx('flex min-h-12 items-center gap-3 rounded-2xl px-3 py-2', res.is_duplicate ? 'bg-violet-50 text-violet-900' : 'bg-brand-50 text-brand-900')}>
        {res.is_duplicate ? <Layers className="size-6 shrink-0" /> : <MapPinPlus className="size-6 shrink-0" />}
        <span className="font-semibold">
          {res.is_duplicate ? (count ? t('report.joined', { n: count }) : t('report.joinedNoCount')) : t('report.newPin')}
        </span>
        {res.is_duplicate && <Users className="ms-auto size-5 shrink-0 opacity-60" />}
      </div>

      {live.category === 'food' && (live.food_type || servings || safeTs) && (
        <div className="flex flex-col gap-2 rounded-2xl bg-green-50 px-3 py-2.5 text-green-900">
          {live.food_type && (
            <div className="flex items-center gap-2 font-semibold"><Utensils className="size-5 shrink-0" /><span dir="auto">{live.food_type}</span></div>
          )}
          {servings ? <div className="flex items-center gap-2 text-sm"><Users className="size-4 shrink-0" /> {t('report.foodServings', { n: servings })}</div> : null}
          {safeTs && <SafeCountdown until={safeTs} />}
        </div>
      )}

      {/* action transparency (W3) + "Why this?" (W6), §6.2 */}
      {actions.length > 0 && <ActionCards cards={actions} compact />}
      <WhyThisButton reportId={res.report_id} clusterId={res.cluster_id} compact />

      {actions.length === 0 && res.routed.length > 0 ? (
        // red only for emergencies: food / routine routing uses the brand tone
        <div className={clsx('rounded-2xl p-3', urgent ? 'bg-red-50' : 'bg-brand-50')}>
          <div className={clsx('mb-2 flex items-center gap-2 text-sm font-bold', urgent ? 'text-red-800' : 'text-brand-900')}>
            <BellRing className="size-5" /> {t('report.alertedTitle')}
          </div>
          <ul className="flex flex-col gap-1.5">
            {res.routed.map((o) => {
              const m = orgMeta(o.org_type)
              const Icon = m.icon
              return (
                <li key={`${o.org_type}-${o.org_name}`} className="flex min-h-12 items-center gap-3 rounded-xl bg-white px-3 py-1.5">
                  <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-white" style={{ background: m.color }}>
                    <Icon className="size-5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold" dir="auto">{t('report.alerted', { name: o.org_name })}</span>
                    <span className="block text-xs text-slate-500">{t(`report.org_${o.org_type}`)}</span>
                  </span>
                  {Number.isFinite(o.distance_m) && (
                    <span className="font-latin shrink-0 text-xs text-slate-500">{fmtDistance(o.distance_m)}</span>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      ) : actions.length === 0 && live.status !== 'verified' && (
        <div className="flex min-h-12 items-center gap-3 rounded-2xl bg-slate-50 px-3 py-2 text-sm text-slate-600">
          <Clock className="size-5 shrink-0" /> {t('report.noneAlerted')}
        </div>
      )}

      {res.transcript && (
        <details className="group rounded-2xl bg-slate-50 px-3">
          <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 font-semibold text-slate-700 [&::-webkit-details-marker]:hidden">
            <Ear className="size-5" /> {t('report.whatWeHeard')}
            <ChevronDown className="ms-auto size-5 transition group-open:rotate-180" />
          </summary>
          <p className="pb-3 text-slate-700" dir="auto">“{res.transcript}”</p>
        </details>
      )}

      <div className="flex flex-col gap-2 pt-1">
        <button
          type="button"
          onClick={onSeeMap}
          className="inline-flex min-h-16 items-center justify-center gap-3 rounded-2xl bg-brand-700 px-6 text-xl font-bold text-white shadow-lg active:scale-[0.98]"
        >
          <MapPin className="size-7" /> {t('report.seeOnMap')}
        </button>
        <button
          type="button"
          onClick={onNew}
          className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl px-4 font-semibold text-brand-700 hover:bg-brand-50"
        >
          <Plus className="size-5" /> {t('report.newReport')}
        </button>
      </div>
    </div>
  )
}

/** Reads the AI summary aloud (tts Edge Function) — for users who cannot read. */
function ListenButton({ text }: { text: string }) {
  const { t, lang } = useI18n()
  const [state, setState] = useState<'idle' | 'loading' | 'playing' | 'failed'>('idle')
  const audio = useRef<HTMLAudioElement | null>(null)
  const urlRef = useRef<string | null>(null)

  useEffect(() => () => { audio.current?.pause() }, [])
  useEffect(() => { urlRef.current = null }, [text, lang])

  const play = async () => {
    if (state === 'playing') { audio.current?.pause(); setState('idle'); return }
    if (!text) return
    // create the element inside the tap so mobile browsers allow playback after the await
    const a = audio.current ?? new Audio()
    audio.current = a
    a.onended = () => setState('idle')
    a.onpause = () => setState((s) => (s === 'playing' ? 'idle' : s))
    try {
      if (!urlRef.current) {
        setState('loading')
        urlRef.current = (await api.tts(text, lang)).url
      }
      a.src = urlRef.current
      await a.play()
      setState('playing')
    } catch {
      setState('failed')
    }
  }

  const Icon = state === 'loading' ? Loader2 : state === 'failed' ? VolumeX : Volume2
  const label = state === 'failed' ? t('report.listenFailed') : t('common.listen')
  return (
    <button
      type="button"
      onClick={() => { void play() }}
      aria-label={label}
      title={label}
      className={clsx(
        'inline-flex size-12 shrink-0 items-center justify-center rounded-full shadow-sm active:scale-95',
        state === 'playing' ? 'bg-brand-700 text-white' : state === 'failed' ? 'bg-slate-100 text-slate-400' : 'bg-brand-50 text-brand-700',
      )}
    >
      <Icon className={clsx('size-6', state === 'loading' && 'animate-spin', state === 'playing' && 'animate-pulse')} />
    </button>
  )
}
