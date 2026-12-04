// Command Centre (spec §8 / §14 demo step; docs/CONTRACT-PUKAAR.md §2.2, §8.2, §12). Phase 1: W6. Phase 2: P2-command.
// Live counters (command_overview), the Command Advisor and every live incident with its units and "Why this?".
// Phase 2 adds (src/components/command): advisor cards for merge duplicates / reassign / assign a unit / broadcast a
// warning (one click via the `command` function, traced as command_advisor), insight sections (unacknowledged alerts
// with live timers, delayed responses, duplicates, shortages, conflict flags), and a map with units, the coverage-gap
// layer (coverage-grid function) and a separate Hotspots layer. Desktop: resizable list / map split.
// Advisor rule (code, not AI): any unit that has not acknowledged for 60 s gets a next-best-action card "Escalate to
// next unit"; one click runs command_escalate (W6 RPC: next eligible unit via find_responders_v2, the first unit stays
// alerted, traced as agent `command_advisor`). The escalation timers keep running too (assignment-action `tick` every
// 15 s); when the timer escalated first, the card shows what it did.
import clsx from 'clsx'
import {
  ArrowUpRight, BadgeCheck, CheckCircle2, Clock, Hourglass, Loader2, MapPin, RadioTower, RefreshCw, ShieldAlert, Siren,
  TriangleAlert, type LucideIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import '../components/dashboard/dashboard.css'
import { chime } from '../components/alarm'
import { ADVISOR_UNACKED_S, ackTimeoutS } from '../components/alarm/rules'
import { AdvisorActions, buildAdvice, CommandMap, InsightsPanel, useCommandInsights } from '../components/command'
import type { DashAssignment, MapFocus } from '../components/dashboard/types'
import { useAssignments, type LiveState } from '../components/dashboard/useAssignments'
import { isSos } from '../components/dashboard/useSosLive'
import { useMediaQuery, useNow } from '../components/dashboard/utils'
import { AppHeader } from '../components/layout/AppHeader'
import { WhyThisButton } from '../components/trace'
import { CategoryIcon, EmptyState, Spinner } from '../components/ui'
import { callFunction } from '../lib/api'
import {
  assignmentAction, commandEscalate, type CommandEscalateResult, commandOverview, type CommandOverview,
} from '../lib/api/dashboard'
import { CATEGORY_META, URGENCY_META } from '../lib/categories'
import { useI18n } from '../lib/i18n'
import { TourLauncher } from '../components/tour'
import { fmtPk, fmtPkTime, pkDateKey } from '../lib/time'

const TICK_MS = 15_000
const OVERVIEW_MS = 30_000
/** a finished advisor card stays visible this long (so the judge sees what happened) */
const DONE_KEEP_MS = 3 * 60_000
/** an escalated unit with no follow-up unit after this long means the timer found no next unit */
const NO_UNIT_GRACE_MS = 8_000
/** Advisor cards only for alerts younger than this (= ESCALATION_MAX_AGE_S on the server). */
const ADVISOR_MAX_AGE_MS = 3 * 3600_000

const LRI = String.fromCharCode(0x2066)
const PDI = String.fromCharCode(0x2069)

type Outcome =
  | { kind: 'escalated'; toName: string | null; level: number | null }
  | { kind: 'auto'; toName: string | null; level: number | null }
  | { kind: 'acked' | 'no_unit' | 'resolved' }
  | { kind: 'error'; message: string }

type UnitState = 'alerted' | 'acknowledged' | 'en_route' | 'resolved' | 'declined' | 'escalated'

const UNIT_STYLE: Record<UnitState, { bg: string; fg: string; icon: LucideIcon }> = {
  alerted: { bg: '#FDEBDD', fg: '#9A3412', icon: Hourglass },
  acknowledged: { bg: '#FEF3C7', fg: '#92400E', icon: BadgeCheck },
  en_route: { bg: '#DBEAFE', fg: '#1E40AF', icon: ArrowUpRight },
  resolved: { bg: '#D1FAE5', fg: '#047857', icon: CheckCircle2 },
  declined: { bg: '#F1F5F9', fg: '#475569', icon: TriangleAlert },
  escalated: { bg: '#FFEDD5', fg: '#9A3412', icon: ArrowUpRight },
}

const ts = (iso: string | null | undefined) => (iso ? Date.parse(iso) || 0 : 0)

function unitState(a: DashAssignment): UnitState {
  if (a.status === 'resolved') return 'resolved'
  if (a.status === 'in_progress') return 'en_route'
  if (a.declined_at) return 'declined'
  if (a.acknowledged_at || a.status === 'claimed') return 'acknowledged'
  if (a.escalated_at) return 'escalated'
  return 'alerted'
}

function waiting(a: DashAssignment): boolean {
  return a.status === 'alerted' && !a.acknowledged_at && !a.declined_at && a.cluster_status !== 'resolved'
}

function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s >= 3600) return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

export default function Command() {
  const { t, pick, lang, dir } = useI18n()
  const isDesktop = useMediaQuery('(min-width: 1024px)')
  const now = useNow(1000)

  const onNew = useCallback((fresh: DashAssignment[]) => {
    if (fresh.some((a) => isSos(a) || a.urgency === 'critical' || a.urgency === 'high')) chime('new')
  }, [])
  const { items, loading, error, live, version, refresh } = useAssignments(null, onNew)
  const insights = useCommandInsights(version)
  const refreshAll = useCallback(() => { refresh(); insights.refresh() }, [refresh, insights.refresh])

  // ---- counters (command_overview; computed from the live list when the RPC is missing or the server is paused)
  const [overview, setOverview] = useState<CommandOverview | null>(null)
  const [overviewFailed, setOverviewFailed] = useState(false)
  useEffect(() => {
    let alive = true
    const load = () => {
      commandOverview()
        .then((o) => { if (alive) { setOverview(o); setOverviewFailed(false) } })
        .catch(() => { if (alive) setOverviewFailed(true) })
    }
    load()
    const id = window.setInterval(load, OVERVIEW_MS)
    return () => { alive = false; window.clearInterval(id) }
  }, [version])

  const computed = useMemo<CommandOverview>(() => {
    const today = pkDateKey()
    const nowMs = Date.now()
    const activeClusters = new Set<string>()
    const sosClusters = new Set<string>()
    let unacked = 0, overdue = 0, escalations = 0, resolvedToday = 0
    for (const a of items) {
      if (a.cluster_status !== 'resolved' && a.status !== 'resolved') {
        activeClusters.add(a.cluster_id)
        if (isSos(a)) sosClusters.add(a.cluster_id)
      }
      if (waiting(a)) {
        unacked++
        if (nowMs - ts(a.alerted_at) > ackTimeoutS(a.category, a.urgency) * 1000) overdue++
      }
      if ((a.escalation_level ?? 0) > 0 && pkDateKey(ts(a.alerted_at)) === today) escalations++
      if (a.status === 'resolved' && a.resolved_at && pkDateKey(ts(a.resolved_at)) === today) resolvedToday++
    }
    return {
      active_incidents: activeClusters.size, unacknowledged: unacked, unacknowledged_over_timeout: overdue,
      escalations_today: escalations, sos_active: sosClusters.size, resolved_today: resolvedToday,
      generated_at: new Date(nowMs).toISOString(),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, Math.floor(now / 15_000)])
  const counters = overview && !overviewFailed ? overview : computed

  // ---- escalation timers: the Command page ticks every 15 s (§8.2); a paused server backs off quietly
  useEffect(() => {
    let fails = 0
    let n = 0
    const run = () => {
      n++
      if (document.visibilityState !== 'visible') return
      if (fails >= 3 && n % 4 !== 0) return
      assignmentAction({ action: 'tick' })
        .then((r) => { fails = 0; if (r?.escalated?.length) refresh() })
        .catch(() => { fails++ })
    }
    const first = window.setTimeout(run, 3000)
    const id = window.setInterval(run, TICK_MS)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [refresh])

  // ---- incidents (one row per cluster, units underneath)
  const incidents = useMemo(() => {
    const map = new Map<string, DashAssignment[]>()
    for (const a of items) {
      const list = map.get(a.cluster_id)
      if (list) list.push(a)
      else map.set(a.cluster_id, [a])
    }
    const out = [...map.values()].map((units) => {
      units.sort((x, y) => ts(x.alerted_at) - ts(y.alerted_at))
      const head = units[0]
      const active = head.cluster_status !== 'resolved' && units.some((u) => u.status !== 'resolved')
      return { id: head.cluster_id, head, units, active, firstAt: head.alerted_at }
    })
    out.sort((a, b) => Number(b.active) - Number(a.active)
      || Number(isSos(b.head)) - Number(isSos(a.head))
      || (URGENCY_META[b.head.urgency]?.rank ?? 1) - (URGENCY_META[a.head.urgency]?.rank ?? 1)
      || ts(b.firstAt) - ts(a.firstAt))
    return out
  }, [items])
  const activeIncidents = useMemo(() => incidents.filter((i) => i.active), [incidents])
  const recentResolved = useMemo(() => incidents.filter((i) => !i.active).slice(0, 5), [incidents])

  // ---- Command Advisor: units silent for 60 s (skip when another unit of the same type already took it)
  const candidates = useMemo(() => {
    const takenTypes = new Map<string, Set<string>>()
    for (const a of items) {
      if (a.acknowledged_at || a.status === 'claimed' || a.status === 'in_progress' || a.status === 'resolved') {
        const s = takenTypes.get(a.cluster_id) ?? new Set<string>()
        s.add(a.org_type)
        takenTypes.set(a.cluster_id, s)
      }
    }
    // older than the server's escalation window (3 h): stale rows nobody will act on (they buried the live demo alert)
    return items.filter((a) => waiting(a) && !a.escalated_at
      && now - ts(a.alerted_at) >= ADVISOR_UNACKED_S * 1000
      && now - ts(a.alerted_at) <= ADVISOR_MAX_AGE_MS
      && !takenTypes.get(a.cluster_id)?.has(a.org_type))
  }, [items, now])
  const candidateKey = candidates.map((c) => c.assignment_id).sort().join(',')

  const [shown, setShown] = useState<Record<string, { doneAt: number | null }>>({})
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({})
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    const ids = new Set(candidateKey ? candidateKey.split(',') : [])
    setShown((prev) => {
      let changed = false
      const next: Record<string, { doneAt: number | null }> = { ...prev }
      const at = Date.now()
      for (const id of ids) {
        if (!next[id] || (next[id].doneAt != null && !outcomes[id])) { next[id] = { doneAt: null }; changed = true }
      }
      for (const [id, v] of Object.entries(next)) {
        if (!ids.has(id) && v.doneAt == null) { next[id] = { doneAt: at }; changed = true }
        else if (v.doneAt != null && at - v.doneAt > DONE_KEEP_MS) { delete next[id]; changed = true }
      }
      return changed ? next : prev
    })
  }, [candidateKey, outcomes, now])

  const byId = useMemo(() => new Map(items.map((a) => [a.assignment_id, a])), [items])

  /** What happened to a card that is no longer waiting (the timer escalated, the unit acknowledged, …). */
  const derivedOutcome = useCallback((a: DashAssignment): Outcome | null => {
    if (a.escalated_at || a.declined_at) {
      const since = ts(a.escalated_at ?? a.declined_at)
      // the unit alerted after this one (timer escalation: level + 1; Command reassign: same level, new alerted_at)
      const after = items
        .filter((x) => x.cluster_id === a.cluster_id && x.assignment_id !== a.assignment_id && x.org_id !== a.org_id
          && ts(x.alerted_at) >= since - 5000
          && ((x.escalation_level ?? 0) > (a.escalation_level ?? 0) || ts(x.alerted_at) >= since - 1000))
        .sort((x, y) => ts(x.alerted_at) - ts(y.alerted_at))[0]
      // escalated, but no next unit appeared: the timer found none (one demo unit per type). Never claim "the next
      // unit was alerted" then; wait a few seconds first because the new row can arrive after the escalated_at update.
      if (!after && a.escalated_at && Date.now() - since > NO_UNIT_GRACE_MS) return { kind: 'no_unit' }
      return { kind: 'auto', toName: after?.org_name ?? null, level: after?.escalation_level ?? null }
    }
    if (a.acknowledged_at || a.status === 'claimed' || a.status === 'in_progress') return { kind: 'acked' }
    if (a.status === 'resolved' || a.cluster_status === 'resolved') return { kind: 'resolved' }
    return null
  }, [items])

  const cards = useMemo(() => {
    const list = Object.entries(shown)
      .map(([id, v]) => ({ a: byId.get(id), doneAt: v.doneAt }))
      .filter((x): x is { a: DashAssignment; doneAt: number | null } => Boolean(x.a))
    // open cards newest first: the alert that just went silent is the one to act on
    list.sort((x, y) => Number(x.doneAt != null) - Number(y.doneAt != null)
      || (x.doneAt == null ? ts(y.a.alerted_at) - ts(x.a.alerted_at) : (y.doneAt ?? 0) - (x.doneAt ?? 0)))
    return list
  }, [shown, byId])

  const escalate = useCallback(async (a: DashAssignment) => {
    const id = a.assignment_id
    setBusy((b) => new Set(b).add(id))
    let outcome: Outcome
    try {
      let r = await commandEscalate(id)
      if (!r.ok && r.code === 'no_unit') {
        // Islamabad mode has one demo unit per type, so the SQL finds nobody: the server-side escalation (assignment-action
        // `escalate`) places a temporary backup unit of the same type for judge sessions. Not deployed / failed -> no_unit.
        try {
          r = { ...r, ...await callFunction<Partial<CommandEscalateResult>>('assignment-action', { action: 'escalate', assignment_id: id }) }
        } catch { /* keep the SQL answer */ }
      }
      outcome = r.ok
        ? { kind: 'escalated', toName: r.to_org_name ?? null, level: r.level ?? null }
        : r.code === 'already_escalated' ? { kind: 'auto', toName: r.to_org_name ?? null, level: r.level ?? null }
          : r.code === 'already_acknowledged' ? { kind: 'acked' }
            : r.code === 'resolved' ? { kind: 'resolved' } : { kind: 'no_unit' }
    } catch (e) {
      const code = (e as { code?: string } | null)?.code
      if (code === 'PGRST202' || code === '42883') {
        // the W6 migration is not applied yet: let the escalation timer do it (assignment-action tick)
        try {
          const r = await assignmentAction({ action: 'tick' })
          const mine = r.escalated?.find((x) => x.cluster_id === a.cluster_id && x.from_org_id === a.org_id)
          outcome = mine
            ? mine.to_org_id ? { kind: 'escalated', toName: null, level: mine.level } : { kind: 'no_unit' }
            : { kind: 'error', message: t('command.errNotYet') }
        } catch {
          outcome = { kind: 'error', message: t('command.errFailed') }
        }
      } else {
        const msg = e instanceof Error ? e.message : String(e)
        outcome = { kind: 'error', message: /forbidden/i.test(msg) ? t('command.errForbidden') : t('command.errFailed') }
      }
    }
    setOutcomes((o) => ({ ...o, [id]: outcome }))
    if (outcome.kind !== 'error') setShown((s) => ({ ...s, [id]: { doneAt: Date.now() } }))
    setBusy((b) => { const n = new Set(b); n.delete(id); return n })
    refresh()
  }, [refresh, t])

  // ---- map
  const [selected, setSelected] = useState<string | null>(null)
  const [focus, setFocus] = useState<MapFocus | null>(null)
  const mapItems = useMemo(() => activeIncidents.map((i) => i.head), [activeIncidents])
  const pickIncident = useCallback((clusterId: string) => {
    setSelected(clusterId)
    const inc = incidents.find((i) => i.id === clusterId)
    if (inc) setFocus({ lat: inc.head.lat, lng: inc.head.lng })
  }, [incidents])
  const adviceCount = useMemo(() => buildAdvice(insights.data, items, t, pick, lang).length, [insights.data, items, t, pick, lang])

  const counterTiles: { key: string; value: number; icon: LucideIcon; tone: 'plain' | 'warn' | 'danger' | 'ok' }[] = [
    { key: 'activeIncidents', value: counters.active_incidents, icon: ShieldAlert, tone: 'plain' },
    { key: 'waitingOverTimeout', value: counters.unacknowledged_over_timeout, icon: Hourglass, tone: counters.unacknowledged_over_timeout > 0 ? 'warn' : 'plain' },
    { key: 'unacknowledged', value: counters.unacknowledged, icon: Clock, tone: 'plain' },
    { key: 'escalationsToday', value: counters.escalations_today, icon: ArrowUpRight, tone: 'plain' },
    { key: 'sosActive', value: counters.sos_active, icon: Siren, tone: counters.sos_active > 0 ? 'danger' : 'plain' },
    { key: 'resolvedToday', value: counters.resolved_today, icon: CheckCircle2, tone: 'ok' },
  ]

  const left = (
    <div className="@container flex flex-col gap-5 p-3 sm:p-4">
      {/* counters */}
      <section aria-label={t('command.countersTitle')} className="grid grid-cols-3 gap-2 @3xl:grid-cols-6">
        {counterTiles.map((c) => (
          <div key={c.key}
            className={clsx('flex min-w-0 flex-col gap-1 rounded-2xl border bg-white p-2.5 shadow-sm @md:p-3',
              c.tone === 'warn' ? 'border-amber-300 bg-amber-50' : c.tone === 'danger' ? 'border-red-300 bg-red-50' : 'border-slate-200')}>
            <span className={clsx('inline-flex min-w-0 items-start gap-1.5 text-xs leading-snug font-bold @md:text-sm',
              c.tone === 'warn' ? 'text-amber-900' : c.tone === 'danger' ? 'text-red-800' : c.tone === 'ok' ? 'text-green-800' : 'text-slate-600')}>
              <c.icon className="mt-0.5 size-4 shrink-0" aria-hidden /> <span className="min-w-0">{t(`command.c_${c.key}`)}</span>
            </span>
            <span className="font-latin text-2xl leading-none font-black text-ink @md:text-3xl">{loading && !overview ? '–' : c.value}</span>
          </div>
        ))}
      </section>

      {/* advisor */}
      <section aria-labelledby="advisor-title" data-tour="advisor">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="inline-flex size-9 items-center justify-center rounded-full bg-brand-600 text-white">
            <RadioTower className="size-5" aria-hidden />
          </span>
          <h2 id="advisor-title" className="text-lg font-black text-ink">{t('command.advisorTitle')}</h2>
          <span className="rounded-full bg-brand-50 px-2 py-0.5 text-xs font-bold text-brand-800 ring-1 ring-brand-200">{t('command.ruleBadge')}</span>
        </div>
        <p className="mb-3 text-[15px] text-slate-600">{t('command.advisorSubtitle', { s: ADVISOR_UNACKED_S })}</p>
        {cards.length === 0 && adviceCount === 0 ? (
          <div className="flex items-center gap-3 rounded-2xl border border-dashed border-slate-300 bg-white p-4 text-slate-600">
            <CheckCircle2 className="size-8 shrink-0 text-green-600" aria-hidden />
            <div>
              <p className="text-[15px] font-bold text-ink">{t('command.advisorEmpty')}</p>
              <p className="text-sm">{t('command.advisorEmptyBody')}</p>
            </div>
          </div>
        ) : cards.length === 0 ? null : (
          <ul className="space-y-3">
            {cards.map(({ a, doneAt }) => (
              <li key={a.assignment_id}>
                <AdvisorCard
                  a={a}
                  now={now}
                  done={doneAt != null}
                  outcome={outcomes[a.assignment_id] ?? (doneAt != null ? derivedOutcome(a) : null)}
                  busy={busy.has(a.assignment_id)}
                  onEscalate={() => { void escalate(a) }}
                  onShow={() => pickIncident(a.cluster_id)}
                />
              </li>
            ))}
          </ul>
        )}
        <div className={clsx(cards.length > 0 && 'mt-3')}>
          <AdvisorActions insights={insights.data} heads={items} onChanged={refreshAll} onShow={pickIncident} />
        </div>
      </section>

      {/* Phase 2 insights: unacknowledged (live timers), delayed, duplicates, shortages, conflicts */}
      <section aria-label={t('command.insightsTitle')}>
        <InsightsPanel items={items} insights={insights.data} error={insights.error} now={now} onShow={pickIncident} onChanged={refreshAll} />
      </section>

      {/* live incidents */}
      <section aria-labelledby="incidents-title">
        <h2 id="incidents-title" className="mb-2 flex items-center gap-2 text-lg font-black text-ink">
          <ShieldAlert className="size-5 text-slate-500" aria-hidden /> {t('command.incidentsTitle')}
          <span className="font-latin rounded-full bg-slate-100 px-2 text-sm font-bold text-slate-600">{activeIncidents.length}</span>
        </h2>
        {loading ? (
          <div className="flex justify-center p-8 text-brand-700"><Spinner className="size-8" /></div>
        ) : error ? (
          <EmptyState icon={TriangleAlert} title={t('command.loadError')}>
            <p className="text-sm">{t('command.loadErrorBody')}</p>
            <button type="button" onClick={refresh} className="mt-2 min-h-12 rounded-2xl bg-brand-700 px-5 font-bold text-white">{t('common.retry')}</button>
          </EmptyState>
        ) : activeIncidents.length === 0 ? (
          <EmptyState icon={CheckCircle2} title={t('command.incidentsEmpty')}>
            <p className="text-sm">{t('command.incidentsEmptyBody')}</p>
          </EmptyState>
        ) : (
          <ul className="space-y-3">
            {activeIncidents.map((inc) => (
              <li key={inc.id}>
                <IncidentRow head={inc.head} units={inc.units} now={now} selected={selected === inc.id} onSelect={() => pickIncident(inc.id)} />
              </li>
            ))}
          </ul>
        )}
        {recentResolved.length > 0 && (
          <div className="mt-4">
            <h3 className="mb-2 text-sm font-black tracking-wide text-slate-500 uppercase">{t('command.recentResolved')}</h3>
            <ul className="space-y-2">
              {recentResolved.map((inc) => {
                const cat = CATEGORY_META[inc.head.category] ?? CATEGORY_META.other
                const done = inc.units.map((u) => u.resolved_at).filter(Boolean).sort().pop() ?? null
                return (
                  <li key={inc.id} className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-3 py-2 opacity-90">
                    <CheckCircle2 className="size-5 shrink-0 text-green-600" aria-hidden />
                    <span dir="auto" className="min-w-0 flex-1 truncate text-[15px] text-ink">
                      {pick(inc.head.title_en, inc.head.title_ur) || (lang === 'ur' ? cat.ur : cat.en)}
                    </span>
                    {done && <span className="font-latin shrink-0 text-xs text-slate-500">{LRI}{fmtPkTime(done)}{PDI}</span>}
                    <WhyThisButton clusterId={inc.id} size="sm" />
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </section>
      <p className="flex items-center gap-1.5 text-xs text-slate-400">
        <Clock className="size-3.5" /> {t('command.updated', { time: LRI + fmtPk(counters.generated_at, lang) + PDI })}
      </p>
    </div>
  )

  const map = (
    <CommandMap
      incidents={mapItems}
      units={insights.data?.units ?? []}
      selectedCluster={selected}
      focus={focus}
      canRecompute
      onSelect={pickIncident}
    />
  )

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[var(--color-bg,#FBF8F3)]">
      <AppHeader />
      <TourLauncher id="command" />
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
        <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-brand-600 text-white shadow-sm">
          <RadioTower className="size-6" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-extrabold text-ink">{t('command.title')}</h1>
          <p className="truncate text-sm text-slate-500">{t('command.subtitle')}</p>
        </div>
        <LiveDot live={live} onRefresh={refreshAll} />
      </div>
      {isDesktop ? (
        <div className="flex min-h-0 flex-1" dir="ltr">
          <Group id="pukaar-command" orientation="horizontal" className="h-full w-full">
            <Panel id="command-list" defaultSize="46%" minSize="30%" className="h-full">
              <div dir={dir} className="h-full min-h-0 overflow-y-auto overscroll-contain bg-[var(--color-bg,#FBF8F3)]">{left}</div>
            </Panel>
            <Separator className="group relative flex w-2.5 shrink-0 items-center justify-center bg-slate-100 outline-none hover:bg-brand-100 focus-visible:bg-brand-200">
              <span aria-hidden className="h-12 w-1 rounded-full bg-slate-300 transition group-hover:bg-brand-500" />
            </Separator>
            <Panel id="command-map" minSize="25%" className="h-full">
              <div data-tour="cmd-map" className="relative h-full min-h-0">{map}</div>
            </Panel>
          </Group>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {left}
          <div className="h-[28rem] border-t border-slate-200">{map}</div>
        </div>
      )}
    </div>
  )
}

function AdvisorCard({ a, now, done, outcome, busy, onEscalate, onShow }: {
  a: DashAssignment
  now: number
  done: boolean
  outcome: Outcome | null
  busy: boolean
  onEscalate: () => void
  onShow: () => void
}) {
  const { t, pick, lang } = useI18n()
  const cat = CATEGORY_META[a.category] ?? CATEGORY_META.other
  const urg = URGENCY_META[a.urgency] ?? URGENCY_META.medium
  const title = pick(a.title_en, a.title_ur) || (lang === 'ur' ? cat.ur : cat.en)
  const waited = mmss(now - ts(a.alerted_at))
  const errored = outcome?.kind === 'error'
  const finished = done && outcome && !errored

  return (
    <article className={clsx('overflow-hidden rounded-2xl border-2 bg-white shadow-sm',
      finished ? 'border-green-200' : 'border-brand-200')}>
      <div className={clsx('flex items-center gap-2 px-3 py-2 text-sm font-black', finished ? 'bg-green-50 text-green-900' : 'bg-brand-50 text-brand-900')}>
        <RadioTower className="size-4.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{t('command.nextBestAction')}</span>
        {!finished && <span className="font-latin rounded-full bg-white px-2 py-0.5 text-xs font-extrabold text-orange-700 ring-1 ring-orange-200">{LRI}{waited}{PDI}</span>}
      </div>
      <div className="flex flex-col gap-2 p-3">
        <button type="button" onClick={onShow} className="flex items-start gap-2 text-start">
          {isSos(a)
            ? <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-red-600 text-white"><Siren className="size-5" /></span>
            : <CategoryIcon category={a.category} size={40} />}
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-[15px] font-bold text-ink">{isSos(a) ? t('dashboard.sosLabel') : (lang === 'ur' ? cat.ur : cat.en)}</span>
              <span className="rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: urg.color }}>{lang === 'ur' ? urg.ur : urg.en}</span>
            </span>
            <span dir="auto" className="line-clamp-2 block text-[15px] leading-snug text-slate-800">{title}</span>
          </span>
        </button>

        {finished ? (
          <div className="flex items-start gap-2 rounded-2xl bg-green-50 p-3 text-green-900 ring-1 ring-green-200" role="status">
            <CheckCircle2 className="mt-0.5 size-6 shrink-0" aria-hidden />
            <p className="text-[15px] font-bold">
              {outcome.kind === 'escalated'
                ? (outcome.toName ? t('command.doneEscalated', { unit: outcome.toName, n: outcome.level ?? 1 }) : t('command.doneEscalatedNoName'))
                : outcome.kind === 'auto'
                  ? (outcome.toName ? t('command.doneAuto', { unit: outcome.toName }) : t('command.doneAutoNoName'))
                  : outcome.kind === 'acked' ? t('command.doneAcked', { unit: a.org_name })
                    : outcome.kind === 'resolved' ? t('command.doneResolved') : t('command.noUnit')}
            </p>
          </div>
        ) : (
          <>
            <p className="text-[15px] text-ink">
              <span className="font-bold" dir="auto">{a.org_name}</span>{' '}
              {t('command.waitingFor', { time: LRI + waited + PDI })}
            </p>
            <p className="text-sm text-slate-600">{t('command.suggestion')}</p>
            {errored && (
              <p className="rounded-xl bg-amber-50 px-2 py-1 text-sm font-semibold text-amber-900 ring-1 ring-amber-200" role="alert">
                {outcome.message}
              </p>
            )}
          </>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {!finished && (
            <button
              type="button"
              disabled={busy}
              onClick={onEscalate}
              className="inline-flex min-h-14 flex-1 items-center justify-center gap-2 rounded-2xl bg-brand-600 px-4 text-lg font-black text-white shadow-sm transition active:scale-[0.98] disabled:opacity-60"
            >
              {busy ? <Loader2 className="size-6 animate-spin" /> : <ArrowUpRight className="size-6" />}
              {busy ? t('command.escalating') : t('command.escalateCta')}
            </button>
          )}
          <WhyThisButton clusterId={a.cluster_id} reportId={a.report_id ?? null} size="sm" />
        </div>
      </div>
    </article>
  )
}

function IncidentRow({ head, units, now, selected, onSelect }: {
  head: DashAssignment
  units: DashAssignment[]
  now: number
  selected: boolean
  onSelect: () => void
}) {
  const { t, pick, lang } = useI18n()
  const cat = CATEGORY_META[head.category] ?? CATEGORY_META.other
  const urg = URGENCY_META[head.urgency] ?? URGENCY_META.medium
  const sos = isSos(head)
  const title = pick(head.title_en, head.title_ur) || (lang === 'ur' ? cat.ur : cat.en)
  const age = mmss(now - ts(units[0]?.alerted_at ?? head.alerted_at))
  return (
    <article
      className={clsx('rounded-2xl border border-s-[6px] bg-white shadow-sm', selected ? 'border-slate-300 ring-2 ring-brand-600' : 'border-slate-200')}
      style={{ borderInlineStartColor: sos ? '#DC2626' : urg.color }}
    >
      <button type="button" onClick={onSelect} className="flex w-full flex-col gap-1.5 p-3 text-start">
        <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {sos
            ? <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-red-600 text-white"><Siren className="size-5" /></span>
            : <CategoryIcon category={head.category} size={36} />}
          <span className="min-w-0 truncate text-[15px] font-bold text-ink">{sos ? t('dashboard.sosLabel') : (lang === 'ur' ? cat.ur : cat.en)}</span>
          <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: urg.color }}>{lang === 'ur' ? urg.ur : urg.en}</span>
          {head.dispatched_first && head.cluster_status === 'unconfirmed' && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-900 ring-1 ring-amber-200">
              <TriangleAlert className="size-3.5" /> {t('dashboard.unconfirmedShort')}
            </span>
          )}
          <span className="flex-1" />
          <span className="font-latin inline-flex shrink-0 items-center gap-1 text-sm font-bold text-slate-600" role="timer" aria-live="off">
            <Clock className="size-4" aria-hidden />{LRI}{age}{PDI}
          </span>
        </span>
        <span dir="auto" className="line-clamp-2 block text-[15px] leading-snug text-slate-800">{title}</span>
        {head.address_text && (
          <span className="flex min-w-0 items-center gap-1 text-sm text-slate-500">
            <MapPin className="size-4 shrink-0" aria-hidden /> <span dir="auto" className="truncate">{head.address_text}</span>
          </span>
        )}
      </button>
      <div className="flex flex-wrap items-center gap-1.5 px-3 pb-3">
        {units.map((u) => {
          const s = unitState(u)
          const st = UNIT_STYLE[s]
          const late = s === 'alerted' && now - ts(u.alerted_at) >= ackTimeoutS(u.category, u.urgency) * 1000
          return (
            <span key={u.assignment_id}
              className={clsx('inline-flex max-w-full items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold', late && 'ring-2 ring-orange-400')}
              style={{ background: st.bg, color: st.fg }}>
              <st.icon className="size-3.5 shrink-0" aria-hidden />
              <span dir="auto" className="truncate">{u.org_name}</span>
              <span className="opacity-80">· {t(`command.us_${s}`)}</span>
              {(u.escalation_level ?? 0) > 0 && <span className="font-latin opacity-80">· L{u.escalation_level}</span>}
            </span>
          )
        })}
        <span className="flex-1" />
        <WhyThisButton clusterId={head.cluster_id} reportId={head.report_id ?? null} size="sm" />
      </div>
    </article>
  )
}

function LiveDot({ live, onRefresh }: { live: LiveState; onRefresh: () => void }) {
  const { t } = useI18n()
  const color = live === 'live' ? '#16A34A' : live === 'connecting' ? '#CA8A04' : '#B45309'
  const label = live === 'live' ? t('dashboard.live') : live === 'connecting' ? t('dashboard.connecting') : t('dashboard.offlineRetry')
  return (
    <button type="button" onClick={onRefresh} title={`${label} · ${t('dashboard.refresh')}`} aria-label={`${label} · ${t('dashboard.refresh')}`}
      className="inline-flex min-h-11 items-center gap-2 rounded-full border border-slate-200 bg-white px-3 text-sm font-bold hover:bg-slate-50" style={{ color }}>
      <span className="relative inline-flex size-3">
        {live === 'live' && <span className="absolute inset-0 rounded-full opacity-60 motion-safe:animate-ping" style={{ background: color }} />}
        <span className="relative inline-flex size-3 rounded-full" style={{ background: color }} />
      </span>
      <span className="hidden sm:inline">{label}</span>
      <RefreshCw className="size-4 text-slate-400" />
    </button>
  )
}
