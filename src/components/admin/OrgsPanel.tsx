// Organisation approvals (Phase 3): pending sign-ups -> approve (with capability tags) / reject (kept, with a note);
// approved -> revoke. Persisted in organizations.approved + org_reviews (admin_org_queue / admin_review_org).
// Falls back to the legacy org_directory + approve_organization path when the Phase-3 migration is not applied yet.
import clsx from 'clsx'
import { BadgeCheck, Building2, Check, Hourglass, Mail, MapPin, Phone, RotateCcw, Undo2, User, Wrench, X } from 'lucide-react'
import { lazy, Suspense, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { adminApi, adminP3, type AdminOrg, type OrgQueueRow } from '../../lib/adminApi'
import { CATEGORY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { maskPhone } from '../../lib/phone'
import { ORG_TYPE_META } from '../auth/meta'
import { Spinner, useTimeAgo } from '../ui'
import { useAdmin, useAsync } from './context'
import { Card, Empty, ErrorState, PanelHeader, Skeleton, SkeletonRows } from './parts'

const OrgMap = lazy(() => import('./OrgMap'))

const CAPABILITIES = ['als_ambulance', 'burn_unit', 'ladder_truck', 'blood_bank', 'icu', 'trauma', 'pharmacy_24h', 'cold_storage', 'food_transport']

type Decision = 'approve' | 'reject' | 'revoke'

async function loadQueue(): Promise<{ rows: OrgQueueRow[]; legacy: boolean; temp: number }> {
  try {
    const q = await adminP3.orgQueue()
    return { rows: q.rows, legacy: false, temp: q.temp_demo_units }
  } catch {
    const orgs = await adminApi.listOrgs()
    const owners = await adminApi.owners([...new Set(orgs.map((o) => o.owner_id).filter(Boolean))]).catch(() => ({} as Record<string, { display_name: string | null; phone: string | null }>))
    return {
      legacy: true, temp: 0,
      rows: orgs.map((o) => ({
        id: o.id, name: o.name, org_type: o.org_type, categories: o.categories ?? [], capabilities: [], radius_m: o.radius_m,
        approved: o.approved, is_demo: false, source: 'registered', available: true, created_at: o.created_at ?? new Date().toISOString(),
        lat: o.lat, lng: o.lng, owner_id: o.owner_id, owner_name: owners[o.owner_id]?.display_name ?? null, owner_email: null,
        phone_masked: maskPhone(o.phone || owners[o.owner_id]?.phone || null), review_decision: null, review_note: null, reviewed_at: null,
        pending: !o.approved,
      })),
    }
  }
}

function OrgCard({ o, selected, onSelect, busy, onDecide }: {
  o: OrgQueueRow; selected: boolean; onSelect: () => void; busy: boolean
  onDecide: (d: Decision, note: string | null, caps: string[] | null) => void
}) {
  const { t, lang } = useI18n()
  const ago = useTimeAgo()
  const m = ORG_TYPE_META[o.org_type]
  const Icon = m?.icon ?? Building2
  const [caps, setCaps] = useState<string[]>(o.capabilities ?? [])
  const [note, setNote] = useState('')
  const rejected = o.review_decision === 'rejected' && !o.approved
  const capsChanged = JSON.stringify([...caps].sort()) !== JSON.stringify([...(o.capabilities ?? [])].sort())
  const toggleCap = (c: string) => setCaps((cur) => (cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c]))
  const editable = o.pending || o.approved
  const btn = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-3 text-[15px] font-semibold transition disabled:opacity-50'
  return (
    <li>
      <div role="button" tabIndex={0} onClick={onSelect} onKeyDown={(e) => { if (e.key === 'Enter') onSelect() }}
        className={clsx('rounded-2xl p-4 transition', selected ? 'bg-brand-50/60 ring-2 ring-brand-500' : 'bg-white ring-1 ring-slate-200 hover:ring-slate-300')}>
        <div className="flex items-start gap-3">
          <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl text-white" style={{ background: m?.color ?? '#475569' }}><Icon className="size-5" /></span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span dir="auto" className="text-[16px] font-bold leading-snug text-slate-800">{o.name}</span>
              {o.is_demo && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] font-bold text-amber-800">{t('admin.demo')}</span>}
              {rejected && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">{t('admin.org_rejectedBadge')}</span>}
            </div>
            <div className="text-sm text-slate-500">
              {t(`auth.orgType_${o.org_type}`)}
              {o.radius_m ? <> · {t('admin.radiusKm', { n: Math.round(o.radius_m / 100) / 10 })}</> : null}
              {' · '}{ago(o.created_at)}
            </div>
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-600">
          <span className="inline-flex items-center gap-1"><User className="size-3.5" />{o.owner_name || t('admin.unknownOwner')}</span>
          {o.owner_email && <span dir="ltr" className="font-latin inline-flex items-center gap-1"><Mail className="size-3.5" />{o.owner_email}</span>}
          {o.phone_masked && <span dir="ltr" className="font-latin inline-flex items-center gap-1"><Phone className="size-3.5" />{o.phone_masked}</span>}
          <span className="font-latin inline-flex items-center gap-1 text-slate-500"><MapPin className="size-3.5" />{o.lat.toFixed(3)}, {o.lng.toFixed(3)}</span>
        </div>
        {o.categories?.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            <span className="me-1 text-xs font-semibold text-slate-400">{t('admin.handles')}</span>
            {o.categories.map((c) => {
              const cm = CATEGORY_META[c]
              const CI = cm?.icon
              return (
                <span key={c} className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: cm?.soft, color: cm?.color }}>
                  {CI && <CI className="size-3" />}{lang === 'ur' ? cm?.ur : cm?.en}
                </span>
              )
            })}
          </div>
        )}
        <div className="mt-2" onClick={(e) => e.stopPropagation()}>
          <div className="mb-1 flex items-center gap-1 text-xs font-semibold text-slate-400"><Wrench className="size-3.5" />{t('admin.org_capabilities')}</div>
          <div className="flex flex-wrap gap-1.5">
            {(editable ? CAPABILITIES : caps).map((c) => {
              const on = caps.includes(c)
              return (
                <button key={c} type="button" disabled={!editable || busy} onClick={() => toggleCap(c)} aria-pressed={on}
                  className={clsx('inline-flex min-h-8 items-center rounded-full px-2.5 text-xs font-semibold ring-1 transition',
                    on ? 'bg-brand-50 text-brand-900 ring-brand-300' : 'bg-white text-slate-500 ring-slate-200 hover:bg-slate-50')}>
                  {on && <Check className="me-1 size-3" />}{t(`admin.cap_${c}`)}
                </button>
              )
            })}
            {!editable && caps.length === 0 && <span className="text-xs text-slate-400">—</span>}
          </div>
        </div>
        {o.review_note && <p dir="auto" className="mt-2 text-sm text-slate-500">{t('admin.org_note')}: {o.review_note}</p>}
        <div className="mt-3 space-y-2" onClick={(e) => e.stopPropagation()}>
          {o.pending && (
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} dir="auto" placeholder={t('admin.org_notePh')}
              className="min-h-11 w-full rounded-xl border-0 bg-slate-50 px-3 text-[15px] text-slate-800 ring-1 ring-slate-200 placeholder:text-slate-400 focus:bg-white focus:ring-2 focus:ring-brand-500 focus:outline-none" />
          )}
          {o.pending ? (
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={busy} onClick={() => onDecide('approve', note || null, caps)} className={clsx(btn, 'bg-green-600 text-white hover:bg-green-700')}>
                {busy ? <Spinner className="size-4" /> : <Check className="size-4" />}{t('admin.approve')}
              </button>
              <button type="button" disabled={busy} onClick={() => onDecide('reject', note || null, null)} className={clsx(btn, 'bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50')}>
                {busy ? <Spinner className="size-4" /> : <X className="size-4" />}{t('admin.reject')}
              </button>
            </div>
          ) : o.approved ? (
            <div className={clsx('grid gap-2', capsChanged ? 'grid-cols-2' : 'grid-cols-1')}>
              {capsChanged && (
                <button type="button" disabled={busy} onClick={() => onDecide('approve', null, caps)} className={clsx(btn, 'bg-brand-700 text-white hover:bg-brand-900')}>
                  {busy ? <Spinner className="size-4" /> : <Check className="size-4" />}{t('admin.org_saveCaps')}
                </button>
              )}
              <button type="button" disabled={busy} onClick={() => onDecide('revoke', null, null)} className={clsx(btn, 'bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50')}>
                {busy ? <Spinner className="size-4" /> : <Undo2 className="size-4" />}{t('admin.revoke')}
              </button>
            </div>
          ) : (
            <button type="button" disabled={busy} onClick={() => onDecide('approve', null, caps)} className={clsx(btn, 'w-full bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50')}>
              {busy ? <Spinner className="size-4" /> : <RotateCcw className="size-4" />}{t('admin.org_reconsider')}
            </button>
          )}
        </div>
      </div>
    </li>
  )
}

export default function OrgsPanel() {
  const { t } = useI18n()
  const { version, toast, refresh, setP3 } = useAdmin()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [showRejected, setShowRejected] = useState(false)
  const { data, error, loading, reload } = useAsync(loadQueue, [version])

  const rows = data?.rows ?? []
  const pending = useMemo(() => rows.filter((o) => o.pending), [rows])
  const approved = useMemo(() => rows.filter((o) => o.approved), [rows])
  const rejected = useMemo(() => rows.filter((o) => !o.approved && !o.pending), [rows])
  const shown = useMemo<AdminOrg[]>(() => [...pending, ...approved].map((o) => ({
    id: o.id, name: o.name, org_type: o.org_type, categories: o.categories, lat: o.lat, lng: o.lng, radius_m: o.radius_m,
    approved: o.approved, owner_id: o.owner_id, phone: null, created_at: o.created_at,
  })), [pending, approved])

  async function decide(o: OrgQueueRow, d: Decision, note: string | null, caps: string[] | null) {
    setBusyId(o.id)
    try {
      if (data?.legacy) {
        if (d === 'reject') throw new Error(t('admin.p3_missing'))
        await api.approveOrganization(o.id, d === 'approve')
      } else {
        await adminP3.reviewOrg(o.id, d, note, caps)
      }
      if (o.pending) setP3((p) => (p ? { ...p, pending_orgs: Math.max(0, p.pending_orgs - 1) } : p))
      toast(t(d === 'approve' ? (o.approved ? 'admin.org_capsToast' : 'admin.org_approvedToast') : d === 'reject' ? 'admin.org_rejectedToast' : 'admin.org_revokedToast', { name: o.name }))
      refresh()
      reload()
    } catch (e) {
      const msg = (e as Error).message
      toast(`${t('admin.saveFailed')}: ${/demo_admin_readonly/.test(msg) ? t('admin.demoReadonly') : msg}`, 'error')
    } finally { setBusyId(null) }
  }

  const list = (items: OrgQueueRow[]) => (
    <ul className="space-y-3">
      {items.map((o) => (
        <OrgCard key={`${o.id}:${o.approved}:${o.review_decision}:${(o.capabilities ?? []).join(',')}`} o={o} selected={selected === o.id}
          onSelect={() => setSelected(o.id)} busy={busyId === o.id} onDecide={(d, n, c) => { void decide(o, d, n, c) }} />
      ))}
    </ul>
  )

  return (
    <div>
      <PanelHeader title={t('admin.org_title')} icon={Building2} sub={data ? t('admin.org_sub', { a: approved.length, p: pending.length }) : undefined} />
      {error && !data ? <Card><ErrorState error={error} onRetry={reload} /></Card> : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="order-2 space-y-4 lg:order-1">
            <Card title={t('admin.org_pending')} icon={Hourglass} sub={t('admin.org_pendingSub')}
              action={pending.length ? <span className="font-latin rounded-full bg-amber-400 px-2.5 py-0.5 text-sm font-bold text-amber-950">{pending.length}</span> : null}>
              {loading ? <SkeletonRows rows={2} /> : pending.length === 0 ? <Empty icon={BadgeCheck} title={t('admin.org_noPending')} /> : list(pending)}
            </Card>
            <Card title={t('admin.org_approved')} icon={BadgeCheck}
              sub={data?.temp ? t('admin.org_tempUnits', { n: data.temp }) : undefined}
              action={<span className="font-latin rounded-full bg-slate-100 px-2.5 py-0.5 text-sm font-bold text-slate-600">{approved.length}</span>}>
              {loading ? <SkeletonRows rows={4} /> : approved.length === 0 ? <Empty icon={Building2} title={t('admin.org_noApproved')} /> : list(approved)}
            </Card>
            {rejected.length > 0 && (
              <Card title={t('admin.org_rejected')} icon={X}
                action={<button type="button" onClick={() => setShowRejected((v) => !v)} className="min-h-9 rounded-xl px-3 text-sm font-semibold text-brand-700 hover:bg-brand-50">
                  {showRejected ? t('admin.hide') : t('admin.showN', { n: rejected.length })}
                </button>}>
                {showRejected ? list(rejected) : <p className="text-sm text-slate-500">{t('admin.org_rejectedHint')}</p>}
              </Card>
            )}
          </div>
          <div className="order-1 lg:order-2">
            <div className="lg:sticky lg:top-20">
              <Card title={t('admin.serviceArea')} icon={MapPin} sub={t('admin.org_mapHint')} bodyClass="p-2 pt-1">
                <div className="relative h-[260px] overflow-hidden rounded-xl bg-slate-100 sm:h-[360px] lg:h-[calc(100dvh-14rem)]">
                  {loading ? <Skeleton className="absolute inset-0 rounded-none" /> : (
                    <Suspense fallback={<Skeleton className="absolute inset-0 rounded-none" />}>
                      <OrgMap orgs={shown} selected={selected} onSelect={setSelected} />
                    </Suspense>
                  )}
                </div>
              </Card>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
