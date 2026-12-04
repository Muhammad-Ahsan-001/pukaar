// Hospital / blood bank Qatra panel on the dashboard (docs/CONTRACT-PUKAAR.md §6.2, §6.3; spec §7 "hospital & blood
// bank" variant). Owner: W8. One calm band above the incident list:
//   - Care Coordinator O- standby suggestions after a severe accident -> "Confirm standby" (then donors' phones buzz)
//   - held requests (money asked / no hospital) -> Verify / Reject, with the original text (phones redacted)
//   - donors on the way / arrived -> "Donated" (confirm donation) -> fulfilled -> everyone else told
// Chimes (W6 chime('new')) on a new request, a verified request and a donor arrival. Live via realtime + a 15 s poll.
import clsx from 'clsx'
import {
  BadgeCheck, ChevronDown, ChevronRight, CircleCheck, CircleX, Droplet, RefreshCw, Siren, Users, X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../../hooks/useAuth'
import { qatraApi, qatraErrorMessage, type HospitalQueueItem } from '../../lib/api/qatra'
import type { DonorResponseView } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import type { Organization } from '../../lib/types'
import { chime } from '../alarm'
import { Spinner } from '../ui'
import { DonorStatusPill, FlagChips, GroupBadge, NeededBy, RequestStatusPill, RoseButton } from './parts'
import { useQatraLive, useQatraStrings } from './useQatraLive'

const OPEN_KEY = 'pukaar.qatra.panel'
const ACTIVE = new Set(['accepted', 'en_route', 'arrived'])

function readOpen(): boolean {
  try { return localStorage.getItem(OPEN_KEY) !== '0' } catch { return true }
}

function rank(r: HospitalQueueItem): number {
  if (r.status === 'held' && r.is_standby) return 0
  if (r.arrived_count > 0) return 1
  if (r.status === 'held') return 2
  if (r.status === 'donor_en_route') return 3
  if (r.status === 'open' || r.status === 'matching') return 4
  return 9
}

function RequestCard({ r, donors, onDone }: { r: HospitalQueueItem; donors: DonorResponseView[]; onDone: (msg?: string) => void }) {
  const { t, lang } = useI18n()
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const act = async (key: string, fn: () => Promise<unknown>, okMsg?: string) => {
    setBusy(key); setErr(null)
    try {
      await fn()
      onDone(okMsg)
    } catch (e) {
      setErr(qatraErrorMessage(e, lang) ?? t('qatra.actionFailed'))
    } finally {
      setBusy(null)
    }
  }
  const active = donors.filter((d) => ACTIVE.has(d.status))
  const standby = Boolean(r.is_standby)
  const final = ['fulfilled', 'cancelled', 'expired'].includes(r.status)
  return (
    <article className={clsx('flex flex-col gap-3 rounded-2xl bg-white p-3 shadow-sm ring-1',
      standby && r.status === 'held' ? 'ring-2 ring-violet-300' : r.status === 'held' ? 'ring-amber-300' : 'ring-slate-200', final && 'opacity-70')}>
      {standby && r.status === 'held' && (
        <div className="flex items-start gap-2 rounded-xl bg-violet-50 p-2 text-violet-900">
          <Siren className="mt-0.5 size-5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <div className="text-base font-bold">{t('qatra.ccTitle')}</div>
            <div className="text-sm">{t('qatra.ccBody', { units: r.units })}</div>
          </div>
        </div>
      )}
      <div className="flex items-start gap-3">
        <GroupBadge group={r.blood_group} size={52} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-lg font-bold text-ink">{t('qatra.unitsOf', { n: r.units_fulfilled, total: r.units })}</span>
            <RequestStatusPill status={r.status} standby={standby} />
            {r.duplicate_count > 1 && <span className="rounded-full bg-slate-100 px-2 text-xs font-semibold text-slate-700">{t('qatra.copies', { n: r.duplicate_count })}</span>}
            {r.is_demo && <span className="rounded-full bg-slate-100 px-2 text-xs font-semibold text-slate-600">{t('qatra.demo')}</span>}
          </div>
          <div className="truncate text-sm text-slate-600">{r.hospital_name ?? t('qatra.noHospital')}{r.component !== 'whole_blood' ? ` · ${t(`qatra.comp_${r.component}`)}` : ''}</div>
          <NeededBy iso={r.needed_by} className="text-sm" />
        </div>
        <Link to={`/qatra/${r.id}`} aria-label={t('qatra.openDetail')} className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-700">
          <ChevronRight className="size-5 rtl:rotate-180" />
        </Link>
      </div>

      {r.status === 'held' && !standby && (
        <div className="flex flex-col gap-2 rounded-xl bg-amber-50 p-2">
          <div className="text-sm font-bold text-amber-900">{t('qatra.heldWhy')}</div>
          <FlagChips flags={r.fraud_flags} />
          {r.raw_text_masked && <p dir="auto" className="line-clamp-4 whitespace-pre-line text-sm text-slate-700">{r.raw_text_masked}</p>}
        </div>
      )}

      {active.length > 0 && (
        <ul className="flex flex-col gap-2">
          {active.map((d) => (
            <li key={d.id} className={clsx('flex flex-wrap items-center gap-2 rounded-xl p-2', d.status === 'arrived' ? 'bg-amber-50' : 'bg-sky-50')}>
              <Users className="size-4 text-slate-600" aria-hidden />
              <span dir="ltr" className="font-latin text-sm font-bold text-ink">{d.donor_label}</span>
              <DonorStatusPill status={d.status} />
              {d.eta_min != null && d.status !== 'arrived' && <span className="text-sm text-slate-600">{t('qatra.etaMin', { n: d.eta_min })}</span>}
              <span className="flex-1" />
              <RoseButton loading={busy === `don:${d.id}`} onClick={() => { void act(`don:${d.id}`, () => qatraApi.confirmDonation(r.id, d.id), t('qatra.donationConfirmed')) }}>
                <CircleCheck className="size-5" aria-hidden /> {t('qatra.confirmDonation')}
              </RoseButton>
            </li>
          ))}
        </ul>
      )}

      {!final && (
        <div className="flex flex-wrap items-center gap-2">
          {r.status === 'held' && (
            <>
              <RoseButton icon={standby ? Droplet : BadgeCheck} loading={busy === 'approve'} className="flex-1"
                onClick={() => { void act('approve', () => qatraApi.verify(r.id, true), standby ? t('qatra.standbyConfirmed') : t('qatra.verified')) }}>
                {standby ? t('qatra.confirmStandby') : t('qatra.verify')}
              </RoseButton>
              <button type="button" disabled={busy !== null}
                onClick={() => { void act('reject', () => qatraApi.verify(r.id, false)) }}
                className="inline-flex min-h-12 items-center justify-center gap-1.5 rounded-2xl bg-white px-4 font-semibold text-slate-700 ring-1 ring-slate-300 disabled:opacity-50">
                <CircleX className="size-5" aria-hidden /> {standby ? t('qatra.notNeeded') : t('qatra.reject')}
              </button>
            </>
          )}
          {r.status !== 'held' && active.length === 0 && (
            <>
              <span className="text-sm text-slate-600">{t('qatra.donorsAsked', { n: r.notified_count })}</span>
              <span className="flex-1" />
              <button type="button" disabled={busy !== null} onClick={() => { void act('more', () => qatraApi.nextBatch(r.id), t('qatra.moreAsked')) }}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-2xl bg-white px-3 text-sm font-semibold text-rose-800 ring-1 ring-rose-200 disabled:opacity-50">
                {busy === 'more' ? <Spinner className="size-4" /> : <Users className="size-4" aria-hidden />} {t('qatra.askMore')}
              </button>
            </>
          )}
        </div>
      )}
      {err && <p role="alert" className="text-sm font-semibold text-rose-800">{err}</p>}
    </article>
  )
}

export function QatraHospitalPanel(p: { orgs: Organization[] }) {
  useQatraStrings()
  const { t } = useI18n()
  const { user } = useAuth()
  const approved = p.orgs.some((o) => o.approved !== false)
  const [open, setOpen] = useState(readOpen)
  const [items, setItems] = useState<HospitalQueueItem[]>([])
  const [responses, setResponses] = useState<DonorResponseView[]>([])
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading')
  const [toast, setToast] = useState<string | null>(null)
  const known = useRef<{ ids: Set<string>; open: Set<string>; arrived: Set<string> } | null>(null)
  const inFlight = useRef(false)

  const refresh = useCallback(async () => {
    if (!approved || inFlight.current) return
    inFlight.current = true
    try {
      const res = await qatraApi.hospitalQueue()
      const ids = new Set(res.requests.map((r) => r.id))
      const opened = new Set(res.requests.filter((r) => r.status !== 'held').map((r) => r.id))
      const arrived = new Set(res.responses.filter((d) => d.status === 'arrived').map((d) => d.id))
      const prev = known.current
      if (prev) {
        const fresh = [...ids].some((id) => !prev.ids.has(id))
        const verified = [...opened].some((id) => prev.ids.has(id) && !prev.open.has(id))
        const came = [...arrived].some((id) => !prev.arrived.has(id))
        if (fresh || verified || came) chime('new')
      }
      known.current = { ids, open: opened, arrived }
      setItems(res.requests)
      setResponses(res.responses)
      setState('ok')
    } catch {
      setState((s) => (s === 'ok' ? 'ok' : 'error'))
    } finally {
      inFlight.current = false
    }
  }, [approved])

  useEffect(() => { void refresh() }, [refresh])
  useQatraLive(() => { void refresh() }, { key: 'hospital', userId: user?.id ?? null, pollMs: 15_000, enabled: approved })

  const sorted = useMemo(() => [...items].sort((a, b) => rank(a) - rank(b) || Date.parse(b.updated_at) - Date.parse(a.updated_at)), [items])
  const byReq = useMemo(() => {
    const m = new Map<string, DonorResponseView[]>()
    for (const d of responses) m.set(d.request_id, [...(m.get(d.request_id) ?? []), d])
    return m
  }, [responses])
  const counts = useMemo(() => ({
    verify: items.filter((r) => r.status === 'held').length,
    coming: items.reduce((n, r) => n + r.accepted_count + r.en_route_count, 0),
    arrived: items.reduce((n, r) => n + r.arrived_count, 0),
    active: items.filter((r) => !['fulfilled', 'cancelled', 'expired'].includes(r.status)).length,
  }), [items])

  const toggle = () => {
    const next = !open
    setOpen(next)
    try { localStorage.setItem(OPEN_KEY, next ? '1' : '0') } catch { /* storage unavailable */ }
  }

  const onDone = (msg?: string) => {
    if (msg) { setToast(msg); setTimeout(() => setToast(null), 3500) }
    void refresh()
  }

  if (!approved) return null

  return (
    <section className="border-b border-rose-100 bg-rose-50/60" aria-labelledby="qatra-panel">
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={toggle} aria-expanded={open}
          className="flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-2xl text-start">
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-rose-700 text-white" aria-hidden>
            <Droplet className="size-5" />
          </span>
          <span className="min-w-0">
            <span id="qatra-panel" className="block text-base font-bold text-ink">{t('qatra.panelTitle')}</span>
            <span className="block truncate text-sm text-slate-600">
              {state === 'loading' ? t('qatra.loading') : counts.active ? t('qatra.panelSummary', { n: counts.active }) : t('qatra.panelEmpty')}
            </span>
          </span>
          <span className="flex flex-wrap items-center gap-1.5 ps-1">
            {counts.verify > 0 && <span className="rounded-full bg-amber-500 px-2 py-0.5 text-xs font-bold text-white">{t('qatra.badgeVerify', { n: counts.verify })}</span>}
            {counts.coming > 0 && <span className="rounded-full bg-sky-600 px-2 py-0.5 text-xs font-bold text-white">{t('qatra.badgeComing', { n: counts.coming })}</span>}
            {counts.arrived > 0 && <span className="rounded-full bg-amber-700 px-2 py-0.5 text-xs font-bold text-white">{t('qatra.badgeArrived', { n: counts.arrived })}</span>}
          </span>
          <ChevronDown className={clsx('ms-auto size-5 shrink-0 text-slate-500 transition-transform', open && 'rotate-180')} aria-hidden />
        </button>
        <button type="button" onClick={() => { void refresh() }} aria-label={t('qatra.refresh')} className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white text-slate-600 ring-1 ring-slate-200">
          <RefreshCw className="size-5" />
        </button>
      </div>
      {toast && (
        <div role="status" className="mx-3 mb-2 flex items-center gap-2 rounded-xl bg-green-50 px-3 py-2 text-sm font-semibold text-green-800">
          <CircleCheck className="size-4" aria-hidden /> <span className="flex-1">{toast}</span>
          <button type="button" aria-label={t('qatra.close')} onClick={() => setToast(null)}><X className="size-4" /></button>
        </div>
      )}
      {open && (
        <div className="max-h-[46dvh] overflow-y-auto px-3 pb-3">
          {state === 'loading' && <div className="flex justify-center py-4 text-rose-700"><Spinner /></div>}
          {state === 'error' && <p className="rounded-xl bg-white p-3 text-sm text-slate-600">{t('qatra.queueUnavailable')}</p>}
          {state === 'ok' && sorted.length === 0 && <p className="rounded-xl bg-white p-3 text-sm text-slate-600">{t('qatra.queueEmpty')}</p>}
          <div className="grid gap-2 lg:grid-cols-2">
            {sorted.map((r) => <RequestCard key={r.id} r={r} donors={byReq.get(r.id) ?? []} onDone={onDone} />)}
          </div>
        </div>
      )}
    </section>
  )
}
