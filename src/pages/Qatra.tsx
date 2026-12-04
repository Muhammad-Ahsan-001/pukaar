// /app/qatra — Qatra blood requests (docs/CONTRACT-PUKAAR.md §6.1; spec §4 "Qatra"). Owner: W8.
// Two big choices for low-literacy users: "Khoon chahiye" (speak / paste a WhatsApp forward / form) and "Main khoon de
// sakta hoon" (donor card). Below: requests where someone asked YOU for blood (donor tasks), then my requests.
// ?mode=need | give opens a choice directly (Hamdard fallback, website links).
import clsx from 'clsx'
import { ArrowLeft, ChevronRight, Droplet, HandHeart, HeartHandshake, Hospital, ShieldCheck, Users } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { AppHeader } from '../components/layout/AppHeader'
import {
  DonorCard, DonorStatusPill, GroupBadge, NeededBy, RequestComposer, RequestStatusPill, useQatraLive,
} from '../components/qatra'
import { EmergencyCallButtons } from '../components/sos/EmergencyCallButtons'
import { Spinner, useTimeAgo } from '../components/ui'
import { useAuth } from '../hooks/useAuth'
import { qatraApi, type BloodRequestViewX, type DonorCardView, type DonorTask } from '../lib/api/qatra'
import { useI18n } from '../lib/i18n'

type View = 'home' | 'need' | 'give'

function BigChoice({ icon: Icon, title, sub, onClick, primary }: { icon: typeof Droplet; title: string; sub: string; onClick: () => void; primary?: boolean }) {
  return (
    <button type="button" onClick={onClick}
      className={clsx('flex min-h-[120px] flex-col items-start justify-between gap-2 rounded-3xl p-4 text-start shadow-sm transition active:scale-[0.98]',
        primary ? 'bg-rose-700 text-white shadow-rose-700/20' : 'bg-white text-ink ring-1 ring-slate-200')}>
      <span className={clsx('inline-flex size-12 items-center justify-center rounded-full', primary ? 'bg-white/20' : 'bg-rose-50 text-rose-700')} aria-hidden>
        <Icon className="size-7" />
      </span>
      <span>
        <span className="block text-xl font-bold leading-snug">{title}</span>
        <span className={clsx('block text-sm', primary ? 'text-rose-50' : 'text-slate-500')}>{sub}</span>
      </span>
    </button>
  )
}

function RequestRow({ r }: { r: BloodRequestViewX }) {
  const { t } = useI18n()
  const ago = useTimeAgo()
  return (
    <Link to={`/qatra/${r.id}`} className="flex items-center gap-3 rounded-2xl bg-white p-3 shadow-sm ring-1 ring-slate-200 active:bg-slate-50">
      <GroupBadge group={r.blood_group} size={48} />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-base font-bold text-ink">{t('qatra.unitsOf', { n: r.units_fulfilled, total: r.units })}</span>
          <RequestStatusPill status={r.status} />
        </span>
        <span className="block truncate text-sm text-slate-600">{r.hospital_name ?? t('qatra.noHospital')} · {ago(r.created_at)}</span>
      </span>
      <ChevronRight className="size-5 shrink-0 text-slate-400 rtl:rotate-180" aria-hidden />
    </Link>
  )
}

function TaskRow({ task }: { task: DonorTask }) {
  const { t } = useI18n()
  const r = task.request
  const needsAnswer = task.response.status === 'notified' && ['open', 'matching', 'donor_en_route'].includes(r.status)
  return (
    <Link to={`/qatra/${r.id}?as=donor`}
      className={clsx('flex items-center gap-3 rounded-2xl p-3 shadow-sm ring-1 active:scale-[0.99]', needsAnswer ? 'bg-rose-50 ring-rose-200' : 'bg-white ring-slate-200')}>
      <GroupBadge group={r.blood_group} size={48} muted={!needsAnswer} />
      <span className="min-w-0 flex-1">
        <span className="block text-base font-bold text-ink">{needsAnswer ? t('qatra.taskAsk') : r.hospital_name ?? t('qatra.noHospital')}</span>
        <span className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
          {needsAnswer ? <span className="truncate">{r.hospital_name ?? t('qatra.noHospital')}</span> : <DonorStatusPill status={task.response.status} />}
          {needsAnswer && <NeededBy iso={r.needed_by} className="text-sm" />}
        </span>
      </span>
      <ChevronRight className="size-5 shrink-0 text-slate-400 rtl:rotate-180" aria-hidden />
    </Link>
  )
}

export default function Qatra() {
  const { t } = useI18n()
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const initial = params.get('mode')
  const [view, setView] = useState<View>(initial === 'need' || initial === 'give' ? initial : 'home')
  const [requests, setRequests] = useState<BloodRequestViewX[]>([])
  const [tasks, setTasks] = useState<DonorTask[]>([])
  const [donor, setDonor] = useState<DonorCardView | null>(null)
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading')

  const load = useCallback(async () => {
    try {
      const r = await qatraApi.listMine()
      setRequests(r.requests)
      setTasks(r.donor_tasks)
      setDonor(r.donor)
      setState('ok')
    } catch {
      setState((s) => (s === 'ok' ? 'ok' : 'error'))
    }
  }, [])

  useEffect(() => { void load() }, [load])
  useQatraLive(() => { void load() }, { key: 'mine', userId: user?.id ?? null, pollMs: 30_000, enabled: view === 'home' })

  const go = (v: View) => {
    setView(v)
    const next = new URLSearchParams(params)
    if (v === 'home') next.delete('mode')
    else next.set('mode', v)
    setParams(next, { replace: true })
    window.scrollTo({ top: 0 })
  }

  const openTasks = tasks.filter((x) => ['notified', 'accepted', 'en_route', 'arrived'].includes(x.response.status) && !['fulfilled', 'cancelled', 'expired'].includes(x.request.status))
  const pastTasks = tasks.filter((x) => !openTasks.includes(x)).slice(0, 5)

  return (
    <div className="flex min-h-full flex-col bg-[var(--color-bg,#fbf8f3)]">
      <AppHeader />
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-5 px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-5">
        <header className="flex items-center gap-3">
          {view !== 'home' ? (
            <button type="button" onClick={() => go('home')} aria-label={t('qatra.back')} className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-slate-200">
              <ArrowLeft className="size-6 rtl:rotate-180" />
            </button>
          ) : (
            <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-rose-700 text-white" aria-hidden>
              <Droplet className="size-7" />
            </span>
          )}
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-ink">{t('qatra.title')}</h1>
            <p className="text-sm text-slate-600">{t('qatra.tagline')}</p>
          </div>
        </header>

        {view === 'need' && <RequestComposer />}

        {view === 'give' && (
          <div className="flex flex-col gap-3">
            <DonorCard compact />
            <section className="rounded-3xl bg-white p-4 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
              <h2 className="mb-1 flex items-center gap-2 text-base font-bold text-ink"><ShieldCheck className="size-5 text-green-700" aria-hidden />{t('qatra.rulesTitle')}</h2>
              <ul className="list-disc space-y-1 ps-5">
                <li>{t('qatra.rule90')}</li>
                <li>{t('qatra.ruleCompat')}</li>
                <li>{t('qatra.rulePrivacy')}</li>
              </ul>
            </section>
          </div>
        )}

        {view === 'home' && (
          <>
            <div className="grid grid-cols-2 gap-3">
              <BigChoice icon={Droplet} primary title={t('qatra.needBlood')} sub={t('qatra.needBloodSub')} onClick={() => go('need')} />
              <BigChoice icon={HeartHandshake} title={donor ? t('qatra.myDonorCard') : t('qatra.canGive')} sub={donor ? t('qatra.myDonorCardSub', { g: donor.blood_group }) : t('qatra.canGiveSub')} onClick={() => go('give')} />
            </div>

            {state === 'loading' && <div className="flex justify-center py-6 text-rose-700"><Spinner /></div>}
            {state === 'error' && (
              <p className="rounded-2xl bg-white p-4 text-base text-slate-600 shadow-sm ring-1 ring-slate-200">{t('qatra.listUnavailable')}</p>
            )}

            {openTasks.length > 0 && (
              <section aria-labelledby="qatra-tasks" className="flex flex-col gap-2">
                <h2 id="qatra-tasks" className="flex items-center gap-2 text-base font-bold text-rose-800"><HandHeart className="size-5" aria-hidden />{t('qatra.tasksTitle')}</h2>
                {openTasks.map((x) => <TaskRow key={x.response.id} task={x} />)}
              </section>
            )}

            {requests.length > 0 && (
              <section aria-labelledby="qatra-mine" className="flex flex-col gap-2">
                <h2 id="qatra-mine" className="text-base font-bold text-slate-700">{t('qatra.mineTitle')}</h2>
                {requests.map((r) => <RequestRow key={r.id} r={r} />)}
              </section>
            )}

            {pastTasks.length > 0 && (
              <section aria-labelledby="qatra-past" className="flex flex-col gap-2">
                <h2 id="qatra-past" className="text-base font-bold text-slate-700">{t('qatra.pastTasksTitle')}</h2>
                {pastTasks.map((x) => <TaskRow key={x.response.id} task={x} />)}
              </section>
            )}

            <section className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200" aria-labelledby="qatra-how">
              <h2 id="qatra-how" className="mb-3 text-base font-bold text-ink">{t('qatra.howTitle')}</h2>
              <ol className="flex flex-col gap-3">
                {([[Droplet, 'qatra.how1'], [Hospital, 'qatra.how2'], [Users, 'qatra.how3']] as const).map(([Icon, k], i) => (
                  <li key={k} className="flex items-start gap-3">
                    <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-700" aria-hidden><Icon className="size-5" /></span>
                    <span className="pt-1.5 text-base text-slate-700"><span className="font-latin font-bold">{i + 1}.</span> {t(k)}</span>
                  </li>
                ))}
              </ol>
            </section>

            <section aria-labelledby="qatra-calls">
              <h2 id="qatra-calls" className="mb-2 text-sm font-semibold text-slate-600">{t('qatra.emergencyCalls')}</h2>
              <EmergencyCallButtons compact keys={['rescue', 'ambulance']} />
            </section>
          </>
        )}
      </main>
    </div>
  )
}
