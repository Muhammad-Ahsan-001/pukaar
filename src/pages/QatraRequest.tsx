// /app/qatra/:id — one blood request (docs/CONTRACT-PUKAAR.md §6.1; spec §4 "Qatra"). Owner: W8.
// The server decides who is looking (qatra `get` -> viewer.role):
//   donor (?as=donor)  "Can you donate?" Yes / No -> on the way (location shared while the page is open) -> arrived
//   requester          status, donors coming (labels + ETA only, never names / phones / live location), more donors, cancel
//   org / command      verify or confirm a Care Coordinator standby, donors on the map, confirm each donation
// Live: realtime + a 20 s poll; the server keeps batches moving on every read.
import clsx from 'clsx'
import {
  ArrowLeft, BadgeCheck, CircleCheck, CircleX, Droplet, Hand, Hospital, MapPin, Navigation, Phone, ShieldAlert, Siren, Users,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  CompatibleGroups, DonorStatusPill, FlagChips, GroupBadge, NeededBy, RequestStatusPill, RoseButton, StatusStepper, TraceList,
  useQatraLive,
} from '../components/qatra'
import { Button, Spinner } from '../components/ui'
import { useAuth } from '../hooks/useAuth'
import { getReportPointNow } from '../hooks/useLocationMode'
import { ApiError } from '../lib/api'
import { qatraApi, qatraErrorMessage, type QatraGetResult } from '../lib/api/qatra'
import { canDonate } from '../lib/blood'
import type { DonorResponseView } from '../lib/contract'
import { useI18n } from '../lib/i18n'
import { fmtPk } from '../lib/time'

const RequestMap = lazy(() => import('../components/qatra/RequestMap'))
const ACTIVE = new Set(['accepted', 'en_route', 'arrived'])

function osmLink(lat: number, lng: number): string {
  return `https://www.openstreetmap.org/?mlat=${lat.toFixed(5)}&mlon=${lng.toFixed(5)}#map=16/${lat.toFixed(5)}/${lng.toFixed(5)}`
}

function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={clsx('rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200', className)}>{children}</section>
}

function MapBox({ data }: { data: QatraGetResult }) {
  const r = data.request
  return (
    <Suspense fallback={<div className="flex h-56 items-center justify-center rounded-2xl bg-slate-100 text-slate-500"><Spinner /></div>}>
      <RequestMap lat={r.lat} lng={r.lng} hospital={r.hospital_name} donors={data.responses} />
    </Suspense>
  )
}

function DonorList({ rows, onConfirm, busyId }: { rows: DonorResponseView[]; onConfirm?: (d: DonorResponseView) => void; busyId?: string | null }) {
  const { t } = useI18n()
  const visible = rows.filter((d) => !['declined', 'released', 'cancelled'].includes(d.status) || rows.length <= 6)
  if (!visible.length) return <p className="text-base text-slate-600">{t('qatra.noDonorsYet')}</p>
  return (
    <ul className="flex flex-col gap-2">
      {visible.map((d) => (
        <li key={d.id} className={clsx('flex flex-wrap items-center gap-2 rounded-2xl p-2.5', d.status === 'arrived' ? 'bg-amber-50' : ACTIVE.has(d.status) ? 'bg-sky-50' : 'bg-slate-50')}>
          <Users className="size-4 text-slate-500" aria-hidden />
          <span dir="ltr" className="font-latin text-base font-bold text-ink">{d.donor_label}</span>
          <DonorStatusPill status={d.status} />
          {d.eta_min != null && d.status !== 'arrived' && <span className="text-sm text-slate-600">{t('qatra.etaMin', { n: d.eta_min })}</span>}
          {onConfirm && (ACTIVE.has(d.status) || d.status === 'notified') && (
            <>
              <span className="flex-1" />
              <RoseButton loading={busyId === d.id} onClick={() => onConfirm(d)}>
                <CircleCheck className="size-5" aria-hidden /> {t('qatra.confirmDonation')}
              </RoseButton>
            </>
          )}
        </li>
      ))}
    </ul>
  )
}

/** The donor's side: answer, travel, arrive. */
function DonorPanel({ data, onChanged }: { data: QatraGetResult; onChanged: () => void }) {
  const { t, lang } = useI18n()
  const r = data.request
  const mine = data.my_response
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [sharing, setSharing] = useState(false)
  const status = mine?.status ?? 'notified'
  const open = ['open', 'matching', 'donor_en_route'].includes(r.status) && r.units_fulfilled < r.units
  const travelling = status === 'accepted' || status === 'en_route'
  const eligible = data.donor ? data.donor.eligible : true
  const compatible = data.donor ? canDonate(data.donor.blood_group, r.blood_group) : true

  // share the donor's point while travelling and the page is open (demo pin in Islamabad mode, GPS in my-location mode)
  useEffect(() => {
    if (!travelling) return
    let stopped = false
    const send = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const p = await getReportPointNow()
        if (stopped) return
        await qatraApi.donorLocation(r.id, p.lat, p.lng)
        if (!stopped) setSharing(true)
      } catch { /* next tick */ }
    }
    void send()
    const iv = setInterval(() => { void send() }, 20_000)
    return () => { stopped = true; clearInterval(iv) }
  }, [travelling, r.id])

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setErr(null)
    try {
      await fn()
      onChanged()
    } catch (e) {
      setErr(qatraErrorMessage(e, lang) ?? t('qatra.actionFailed'))
    } finally {
      setBusy(null)
    }
  }

  if (status === 'donated') {
    return (
      <Card className="flex flex-col items-center gap-2 text-center">
        <span className="inline-flex size-16 items-center justify-center rounded-full bg-green-100 text-green-700"><CircleCheck className="size-9" aria-hidden /></span>
        <h2 className="text-xl font-bold text-ink">{t('qatra.donorThanks')}</h2>
        {data.donor?.next_eligible_at && <p className="text-base text-slate-600">{t('qatra.donorNextOn', { date: fmtPk(data.donor.next_eligible_at, lang, { date: true }).split(/[,،]/)[0] })}</p>}
      </Card>
    )
  }
  if (!open || status === 'released' || status === 'cancelled') {
    return (
      <Card className="flex flex-col items-center gap-2 text-center">
        <span className="inline-flex size-16 items-center justify-center rounded-full bg-green-100 text-green-700"><CircleCheck className="size-9" aria-hidden /></span>
        <h2 className="text-xl font-bold text-ink">{r.status === 'cancelled' ? t('qatra.donorCancelledTitle') : t('qatra.donorNotNeeded')}</h2>
        <p className="text-base text-slate-600">{t('qatra.donorNotNeededSub')}</p>
      </Card>
    )
  }

  if (travelling || status === 'arrived') {
    return (
      <Card className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-sky-100 text-sky-800"><Navigation className="size-6" aria-hidden /></span>
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-ink">{status === 'arrived' ? t('qatra.donorArrivedTitle') : t('qatra.donorComingTitle')}</h2>
            <p className="text-sm text-slate-600">{status === 'arrived' ? t('qatra.donorArrivedSub') : sharing ? t('qatra.sharingOn') : t('qatra.sharingStarting')}</p>
          </div>
        </div>
        <MapBox data={data} />
        <a href={osmLink(r.lat, r.lng)} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-white font-semibold text-ink ring-1 ring-slate-300">
          <MapPin className="size-5" aria-hidden /> {t('qatra.openMap')}
        </a>
        {status !== 'arrived' && (
          <RoseButton size="lg" icon={Hand} loading={busy === 'arrived'} onClick={() => { void act('arrived', () => qatraApi.arrived(r.id)) }}>
            {t('qatra.iArrived')}
          </RoseButton>
        )}
        <button type="button" disabled={busy !== null} onClick={() => { void act('decline', () => qatraApi.respond(r.id, 'decline')) }}
          className="inline-flex min-h-11 items-center justify-center gap-1.5 self-center rounded-full px-4 text-base font-semibold text-slate-600 disabled:opacity-50">
          <CircleX className="size-5" aria-hidden /> {t('qatra.cantCome')}
        </button>
        {err && <p role="alert" className="text-base font-semibold text-rose-800">{err}</p>}
      </Card>
    )
  }

  // notified / declined: ask
  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-xl font-bold text-ink">{status === 'declined' ? t('qatra.donorDeclinedTitle') : t('qatra.donorAsk')}</h2>
      {!eligible && (
        <p className="rounded-2xl bg-amber-50 p-3 text-base font-semibold text-amber-900">
          {t('qatra.notEligible', { date: data.donor?.next_eligible_at ? fmtPk(data.donor.next_eligible_at, lang, { date: true }).split(/[,،]/)[0] : '' })}
        </p>
      )}
      {eligible && !compatible && <p className="rounded-2xl bg-amber-50 p-3 text-base font-semibold text-amber-900">{t('qatra.incompatible')}</p>}
      {eligible && compatible && (
        <div className="grid grid-cols-1 gap-2 min-[380px]:grid-cols-2">
          <RoseButton size="lg" icon={CircleCheck} loading={busy === 'accept'} onClick={() => { void act('accept', () => qatraApi.respond(r.id, 'accept')) }}>
            {t('qatra.yesComing')}
          </RoseButton>
          {status !== 'declined' && (
            <Button size="lg" variant="secondary" icon={CircleX} disabled={busy !== null} onClick={() => { void act('decline', () => qatraApi.respond(r.id, 'decline')) }}>
              {t('qatra.notNow')}
            </Button>
          )}
        </div>
      )}
      <p className="text-sm text-slate-500">{t('qatra.donorPrivacyNote')}</p>
      {err && <p role="alert" className="text-base font-semibold text-rose-800">{err}</p>}
    </Card>
  )
}

export default function QatraRequest() {
  const { id = '' } = useParams()
  const { t, lang } = useI18n()
  const { user } = useAuth()
  const nav = useNavigate()
  const loc = useLocation()
  const created = (loc.state as { created?: boolean; merged?: boolean; donors?: number } | null) ?? null
  const [data, setData] = useState<QatraGetResult | null>(null)
  const [state, setState] = useState<'loading' | 'ok' | 'notfound' | 'error'>('loading')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [confirmCancel, setConfirmCancel] = useState(false)

  const load = useCallback(async () => {
    if (!id) return
    try {
      const d = await qatraApi.get(id)
      setData(d)
      setState('ok')
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 403 || e.status === 400)) setState('notfound')
      else setState((s) => (s === 'ok' ? 'ok' : 'error'))
    }
  }, [id])

  useEffect(() => { void load() }, [load])
  useQatraLive(() => { void load() }, { key: `req-${id}`, requestId: id, userId: user?.id ?? null, pollMs: 20_000, enabled: Boolean(id) })

  const act = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key); setErr(null); setMsg(null)
    try {
      await fn()
      if (ok) setMsg(ok)
      await load()
    } catch (e) {
      setErr(qatraErrorMessage(e, lang) ?? t('qatra.actionFailed'))
    } finally {
      setBusy(null)
    }
  }

  const back = data?.viewer.role === 'org' || data?.viewer.role === 'command' ? '/dashboard' : '/qatra'

  return (
    <div className="flex min-h-full flex-col bg-[var(--color-bg,#fbf8f3)]">
      <header className="sticky top-0 z-20 flex items-center gap-2 border-b border-line bg-white/95 px-3 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] backdrop-blur">
        <button type="button" onClick={() => nav(back)} aria-label={t('qatra.back')} className="inline-flex size-11 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-slate-200">
          <ArrowLeft className="size-5 rtl:rotate-180" />
        </button>
        <h1 className="flex items-center gap-2 text-lg font-bold text-ink"><Droplet className="size-5 text-rose-700" aria-hidden />{t('qatra.requestTitle')}</h1>
      </header>
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-4 px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-4">
        {state === 'loading' && <div className="flex justify-center py-16 text-rose-700"><Spinner className="size-10" /></div>}
        {state === 'notfound' && (
          <Card className="flex flex-col items-center gap-3 text-center">
            <h2 className="text-lg font-bold text-ink">{t('qatra.notFound')}</h2>
            <p className="text-base text-slate-600">{t('qatra.notFoundSub')}</p>
            <Link to="/qatra" className="inline-flex min-h-12 items-center rounded-2xl bg-rose-700 px-5 font-semibold text-white">{t('qatra.openQatra')}</Link>
          </Card>
        )}
        {state === 'error' && (
          <Card className="flex flex-col items-center gap-3 text-center">
            <p className="text-base text-slate-600">{t('qatra.loadFailed')}</p>
            <Button onClick={() => { setState('loading'); void load() }}>{t('qatra.retry')}</Button>
          </Card>
        )}
        {state === 'ok' && data && <RequestBody data={data} created={created} busy={busy} err={err} msg={msg} act={act}
          confirmCancel={confirmCancel} setConfirmCancel={setConfirmCancel} reload={() => { void load() }} />}
      </main>
    </div>
  )
}

function RequestBody({ data, created, busy, err, msg, act, confirmCancel, setConfirmCancel, reload }: {
  data: QatraGetResult
  created: { created?: boolean; merged?: boolean; donors?: number } | null
  busy: string | null
  err: string | null
  msg: string | null
  act: (key: string, fn: () => Promise<unknown>, ok?: string) => Promise<void>
  confirmCancel: boolean
  setConfirmCancel: (v: boolean) => void
  reload: () => void
}) {
  const { t } = useI18n()
  const r = data.request
  const v = data.viewer
  const isOrg = v.role === 'org' || v.role === 'command'
  const isDonor = v.role === 'donor'
  const standby = Boolean(r.is_standby)
  const final = ['fulfilled', 'cancelled', 'expired'].includes(r.status)

  return (
    <>
      {created?.created && v.is_requester && (
        <div role="status" className={clsx('flex items-start gap-2 rounded-2xl p-3 text-base font-semibold', r.status === 'held' ? 'bg-amber-50 text-amber-900' : 'bg-green-50 text-green-800')}>
          {r.status === 'held' ? <ShieldAlert className="mt-0.5 size-5 shrink-0" aria-hidden /> : <CircleCheck className="mt-0.5 size-5 shrink-0" aria-hidden />}
          <span>
            {created.merged ? t('qatra.createdMerged') : r.status === 'held' ? t('qatra.createdHeld') : (created.donors ?? 0) > 0 ? t('qatra.createdSent', { n: created.donors ?? 0 }) : t('qatra.createdNoDonors')}
          </span>
        </div>
      )}

      {standby && isOrg && r.status === 'held' && (
        <div className="flex items-start gap-2 rounded-2xl bg-violet-50 p-3 text-violet-900">
          <Siren className="mt-0.5 size-5 shrink-0" aria-hidden />
          <div>
            <div className="text-base font-bold">{t('qatra.ccTitle')}</div>
            <div className="text-sm">{t('qatra.ccBody', { units: r.units })}</div>
          </div>
        </div>
      )}

      {/* summary */}
      <Card className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <GroupBadge group={r.blood_group} size={72} />
          <div className="min-w-0 flex-1">
            <div className="text-2xl font-black text-ink">{t('qatra.unitsOf', { n: r.units_fulfilled, total: r.units })}</div>
            <div className="flex flex-wrap items-center gap-2">
              <RequestStatusPill status={r.status} standby={standby} />
              {r.component !== 'whole_blood' && <span className="text-sm font-semibold text-slate-600">{t(`qatra.comp_${r.component}`)}</span>}
              {r.is_demo && <span className="rounded-full bg-slate-100 px-2 text-xs font-semibold text-slate-600">{t('qatra.demo')}</span>}
            </div>
          </div>
        </div>
        <div className="flex items-start gap-2 text-base text-ink">
          <Hospital className="mt-0.5 size-5 shrink-0 text-slate-500" aria-hidden />
          <span>{r.hospital_name ?? t('qatra.noHospital')}</span>
        </div>
        <div className="flex items-start gap-2 text-base text-ink">
          <Droplet className="mt-0.5 size-5 shrink-0 text-slate-500" aria-hidden />
          <NeededBy iso={r.needed_by} />
        </div>
        {r.contact_phone_masked && !isDonor && (
          <div className="flex items-center gap-2 text-base text-ink">
            <Phone className="size-5 shrink-0 text-slate-500" aria-hidden />
            <span dir="ltr" className="font-latin">{r.contact_phone_masked}</span>
          </div>
        )}
        <CompatibleGroups group={r.blood_group} />
        {!isDonor && r.fraud_flags.length > 0 && <FlagChips flags={r.fraud_flags} />}
        {r.duplicate_count > 1 && !isDonor && <p className="text-sm text-slate-600">{t('qatra.mergedCopies', { n: r.duplicate_count })}</p>}
        {!final ? <StatusStepper status={r.status} /> : r.status !== 'fulfilled' && (
          <p className="rounded-2xl bg-slate-100 p-3 text-base font-semibold text-slate-700">{t(r.status === 'expired' ? 'qatra.expiredNote' : 'qatra.cancelledNote')}</p>
        )}
      </Card>

      {msg && <p role="status" className="rounded-2xl bg-green-50 p-3 text-base font-semibold text-green-800">{msg}</p>}
      {err && <p role="alert" className="rounded-2xl bg-rose-50 p-3 text-base font-semibold text-rose-900">{err}</p>}

      {isDonor && <DonorPanel data={data} onChanged={reload} />}

      {/* held: requester waits, hospital decides */}
      {r.status === 'held' && !isOrg && !isDonor && (
        <Card className="flex items-start gap-3 bg-amber-50 ring-amber-200">
          <ShieldAlert className="mt-0.5 size-6 shrink-0 text-amber-700" aria-hidden />
          <div>
            <h2 className="text-base font-bold text-amber-900">{t('qatra.heldTitle')}</h2>
            <p className="text-sm text-amber-900">{t('qatra.heldSub')}</p>
          </div>
        </Card>
      )}
      {r.status === 'held' && v.can_verify && (
        <Card className="flex flex-col gap-3">
          <h2 className="text-lg font-bold text-ink">{standby ? t('qatra.confirmStandbyQ') : t('qatra.verifyQ')}</h2>
          {!standby && r.raw_text_masked && <p dir="auto" className="whitespace-pre-line rounded-2xl bg-slate-50 p-3 text-base text-slate-700">{r.raw_text_masked}</p>}
          <div className="grid grid-cols-1 gap-2 min-[380px]:grid-cols-2">
            <RoseButton size="lg" icon={standby ? Droplet : BadgeCheck} loading={busy === 'approve'}
              onClick={() => { void act('approve', () => qatraApi.verify(r.id, true), standby ? t('qatra.standbyConfirmed') : t('qatra.verified')) }}>
              {standby ? t('qatra.confirmStandby') : t('qatra.verify')}
            </RoseButton>
            <Button size="lg" variant="secondary" icon={CircleX} disabled={busy !== null} onClick={() => { void act('reject', () => qatraApi.verify(r.id, false)) }}>
              {standby ? t('qatra.notNeeded') : t('qatra.reject')}
            </Button>
          </div>
        </Card>
      )}

      {/* donors: hospital sees the map + confirms; requester sees who is coming */}
      {!isDonor && r.status !== 'held' && (
        <Card className="flex flex-col gap-3">
          <h2 className="flex items-center gap-2 text-lg font-bold text-ink"><Users className="size-5 text-rose-700" aria-hidden />{t('qatra.donorsTitle')}</h2>
          {isOrg && <MapBox data={data} />}
          <DonorList rows={data.responses} busyId={busy?.startsWith('don:') ? busy.slice(4) : null}
            onConfirm={isOrg && v.can_confirm ? (d) => { void act(`don:${d.id}`, () => qatraApi.confirmDonation(r.id, d.id), t('qatra.donationConfirmed')) } : undefined} />
          {v.can_notify && (
            <Button variant="secondary" icon={Users} loading={busy === 'more'} onClick={() => { void act('more', () => qatraApi.nextBatch(r.id), t('qatra.moreAsked')) }}>
              {t('qatra.askMore')}
            </Button>
          )}
        </Card>
      )}

      {!isDonor && data.trace.length > 0 && (
        <Card className="flex flex-col gap-3">
          <h2 className="text-lg font-bold text-ink">{t('qatra.whatHappened')}</h2>
          <TraceList rows={data.trace} />
        </Card>
      )}

      {v.can_cancel && v.is_requester && (
        <div className="flex flex-col items-center gap-2">
          {!confirmCancel ? (
            <button type="button" onClick={() => setConfirmCancel(true)} className="min-h-11 rounded-full px-4 text-base font-semibold text-slate-600">
              {t('qatra.cancelRequest')}
            </button>
          ) : (
            <div className="flex flex-wrap items-center justify-center gap-2 rounded-2xl bg-white p-3 ring-1 ring-slate-200">
              <span className="text-base font-semibold text-ink">{t('qatra.cancelSure')}</span>
              <Button variant="secondary" size="sm" onClick={() => setConfirmCancel(false)}>{t('qatra.no')}</Button>
              <Button variant="primary" size="sm" loading={busy === 'cancel'} onClick={() => { void act('cancel', () => qatraApi.cancel(r.id)).then(() => setConfirmCancel(false)) }}>{t('qatra.yesCancel')}</Button>
            </div>
          )}
        </div>
      )}
    </>
  )
}
