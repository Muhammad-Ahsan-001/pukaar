// Moderation queue (Phase 3): spam-flagged reports and Qatra blood requests held for fraud signals.
// Reports: approve (not spam, back on the map) / reject (stays hidden as spam) via admin_moderate_report.
// Blood: release to donors / reject via the qatra function's `verify` action (code notifies donors), then the decision
// is recorded with admin_record_decision.
import clsx from 'clsx'
import { Ban, Check, Droplet, FileWarning, Hospital, ShieldAlert, ShieldCheck, User } from 'lucide-react'
import { useState } from 'react'
import { adminP3, type ModBlood, type ModReport } from '../../lib/adminApi'
import { qatra } from '../../lib/api/qatra'
import { CATEGORY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { AiLabel, Spinner, useTimeAgo } from '../ui'
import { useAdmin, useAsync } from './context'
import { Card, Chip, Empty, ErrorState, PanelHeader, SkeletonRows } from './parts'

type Tab = 'all' | 'reports' | 'blood'

function errMsg(e: unknown): string {
  return (e as { message?: string })?.message ?? String(e)
}

function ActionButtons({ busy, onApprove, onReject, approveLabel, rejectLabel }: {
  busy: boolean; onApprove: () => void; onReject: () => void; approveLabel: string; rejectLabel: string
}) {
  return (
    <div className="mt-3 grid grid-cols-2 gap-2">
      <button type="button" disabled={busy} onClick={onApprove}
        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-green-600 px-3 text-[15px] font-semibold text-white hover:bg-green-700 disabled:opacity-50">
        {busy ? <Spinner className="size-4" /> : <Check className="size-4" />}{approveLabel}
      </button>
      <button type="button" disabled={busy} onClick={onReject}
        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-white px-3 text-[15px] font-semibold text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 disabled:opacity-50">
        {busy ? <Spinner className="size-4" /> : <Ban className="size-4" />}{rejectLabel}
      </button>
    </div>
  )
}

function ReportItem({ r, busy, act }: { r: ModReport; busy: boolean; act: (d: 'approve' | 'reject') => void }) {
  const { t, lang } = useI18n()
  const ago = useTimeAgo()
  const m = CATEGORY_META[r.category] ?? CATEGORY_META.other
  const Icon = m.icon
  const title = (lang === 'ur' ? r.title_ur : r.title_en) || r.title_en || t('admin.mod_untitled')
  const byAdmin = r.spam_reason === 'admin'
  return (
    <li className="rounded-2xl bg-white p-4 ring-1 ring-slate-200">
      <div className="flex items-start gap-3">
        <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl" style={{ background: m.soft, color: m.color }}><Icon className="size-5" /></span>
        <div className="min-w-0 flex-1">
          <div dir="auto" className="text-[16px] font-bold leading-snug text-slate-800">{title}</div>
          <div className="text-sm text-slate-500">{lang === 'ur' ? m.ur : m.en} · {ago(r.created_at)}{r.address_text ? <> · <span dir="auto">{r.address_text}</span></> : null}</div>
        </div>
      </div>
      {r.text_preview && <p dir="auto" className="mt-2 line-clamp-3 text-[15px] leading-relaxed text-slate-700">{r.text_preview}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-800 ring-1 ring-amber-200">
          <FileWarning className="size-3.5" />{byAdmin ? t('admin.mod_flaggedAdmin') : t('admin.mod_flaggedAuto')}
        </span>
        {!byAdmin && r.spam_reason && <span dir="auto" className="text-xs text-slate-600">{r.spam_reason}</span>}
        {!byAdmin && <AiLabel />}
      </div>
      {r.ai_reason && <p dir="auto" className="mt-1 text-sm text-slate-500">{r.ai_reason}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-600">
        <span className="inline-flex items-center gap-1"><User className="size-3.5" />{r.reporter_name || t('admin.unnamed')}</span>
        {r.reporter_trust !== null && <span>{t('admin.mod_trust', { n: Math.round((r.reporter_trust ?? 0) * 100) })}</span>}
        {r.reporter_phone_masked && <span dir="ltr" className="font-latin">{r.reporter_phone_masked}</span>}
        {r.reporter_spam_count > 1 && <span className="font-semibold text-amber-700">{t('admin.nSpam', { n: r.reporter_spam_count })}</span>}
        {r.is_demo && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] font-bold text-amber-800">{t('admin.demo')}</span>}
      </div>
      <ActionButtons busy={busy} onApprove={() => act('approve')} onReject={() => act('reject')}
        approveLabel={t('admin.mod_approveReport')} rejectLabel={t('admin.mod_rejectReport')} />
    </li>
  )
}

function BloodItem({ b, busy, act }: { b: ModBlood; busy: boolean; act: (d: 'release' | 'reject') => void }) {
  const { t } = useI18n()
  const ago = useTimeAgo()
  return (
    <li className="rounded-2xl bg-white p-4 ring-1 ring-slate-200">
      <div className="flex items-start gap-3">
        <span className="font-latin inline-flex h-11 min-w-11 shrink-0 items-center justify-center rounded-xl bg-rose-50 px-2 text-[17px] font-black text-rose-700 ring-1 ring-rose-200">{b.blood_group}</span>
        <div className="min-w-0 flex-1">
          <div className="text-[16px] font-bold leading-snug text-slate-800">
            {t('admin.mod_bloodTitle', { g: b.blood_group, n: b.units })}
            {b.duplicate_count > 1 && <span className="ms-2 text-sm font-semibold text-slate-500">{t('admin.mod_forwards', { n: b.duplicate_count })}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-sm text-slate-500">
            <span className="inline-flex items-center gap-1"><Hospital className="size-3.5" />{b.hospital_name ? <span dir="auto">{b.hospital_name}</span> : <span className="font-semibold text-amber-700">{t('admin.mod_noHospital')}</span>}</span>
            <span>· {ago(b.created_at)}</span>
          </div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {b.fraud_flags.map((f) => (
          <span key={f} className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-800 ring-1 ring-amber-200">
            <ShieldAlert className="size-3.5" />{t(`admin.flag_${f}`) === `admin.flag_${f}` ? f : t(`admin.flag_${f}`)}
          </span>
        ))}
      </div>
      {b.held_reason && <p dir="auto" className="mt-1 text-sm text-slate-600">{b.held_reason}</p>}
      {b.text_preview && <p dir="auto" className="mt-2 line-clamp-3 rounded-xl bg-slate-50 p-2.5 text-[15px] leading-relaxed text-slate-700 ring-1 ring-slate-200/70">{b.text_preview}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-600">
        <span className="inline-flex items-center gap-1"><User className="size-3.5" />{b.requester_name || t('admin.unnamed')}</span>
        {b.contact_masked && <span dir="ltr" className="font-latin">{b.contact_masked}</span>}
        {b.is_demo && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] font-bold text-amber-800">{t('admin.demo')}</span>}
      </div>
      <ActionButtons busy={busy} onApprove={() => act('release')} onReject={() => act('reject')}
        approveLabel={t('admin.mod_release')} rejectLabel={t('admin.mod_rejectBlood')} />
      <p className="mt-2 text-xs text-slate-500">{t('admin.mod_releaseHint')}</p>
    </li>
  )
}

export default function ModerationPanel() {
  const { t } = useI18n()
  const { version, toast, refresh, setP3 } = useAdmin()
  const [tab, setTab] = useState<Tab>('all')
  const [busy, setBusy] = useState<string | null>(null)
  const { data, setData, error, loading, reload } = useAsync(() => adminP3.moderation(), [version])
  const reports = data?.reports ?? []
  const blood = data?.blood ?? []

  const dropOne = (kind: 'reports' | 'blood', id: string) => {
    setData((d) => d && { ...d, [kind]: (d[kind] as { id: string }[]).filter((x) => x.id !== id) } as typeof d)
    setP3((p) => (p ? { ...p, moderation: Math.max(0, p.moderation - 1) } : p))
  }

  const actReport = async (r: ModReport, d: 'approve' | 'reject') => {
    setBusy(r.id)
    try {
      await adminP3.moderateReport(r.id, d)
      dropOne('reports', r.id)
      toast(t(d === 'approve' ? 'admin.mod_approvedToast' : 'admin.mod_rejectedToast'))
      refresh()
    } catch (e) {
      toast(`${t('admin.saveFailed')}: ${/demo_admin_readonly/.test(errMsg(e)) ? t('admin.demoReadonly') : errMsg(e)}`, 'error')
    } finally { setBusy(null) }
  }

  const actBlood = async (b: ModBlood, d: 'release' | 'reject') => {
    setBusy(b.id)
    try {
      await qatra({ action: 'verify', request_id: b.id, approve: d === 'release', note: d === 'release' ? 'Released by admin' : 'Rejected by admin' })
      await adminP3.recordDecision('blood', b.id, d).catch(() => { /* audit only */ })
      dropOne('blood', b.id)
      toast(t(d === 'release' ? 'admin.mod_releasedToast' : 'admin.mod_bloodRejectedToast', { g: b.blood_group }))
      refresh()
    } catch (e) {
      toast(`${t('admin.saveFailed')}: ${errMsg(e)}`, 'error')
    } finally { setBusy(null) }
  }

  const showReports = tab !== 'blood'
  const showBlood = tab !== 'reports'
  return (
    <div>
      <PanelHeader title={t('admin.mod_title')} icon={ShieldAlert} sub={data ? t('admin.mod_sub', { r: reports.length, b: blood.length }) : undefined} />
      <div className="adm-scroll -mx-3 mb-3 flex gap-1.5 overflow-x-auto px-3 pb-1 sm:mx-0 sm:px-0">
        <Chip active={tab === 'all'} onClick={() => setTab('all')} count={reports.length + blood.length}>{t('admin.map_all')}</Chip>
        <Chip active={tab === 'reports'} icon={FileWarning} onClick={() => setTab('reports')} count={reports.length}>{t('admin.mod_reports')}</Chip>
        <Chip active={tab === 'blood'} icon={Droplet} onClick={() => setTab('blood')} count={blood.length}>{t('admin.mod_blood')}</Chip>
      </div>
      {error && !data ? <Card><ErrorState error={error} onRetry={reload} /></Card> : (
        <div className={clsx('grid gap-4', showReports && showBlood && 'lg:grid-cols-2')}>
          {showReports && (
            <Card title={t('admin.mod_reports')} icon={FileWarning} sub={t('admin.mod_reportsSub')}>
              {loading ? <SkeletonRows rows={3} /> : reports.length === 0 ? <Empty icon={ShieldCheck} title={t('admin.mod_reportsEmpty')} /> : (
                <ul className="space-y-3">
                  {reports.map((r) => <ReportItem key={r.id} r={r} busy={busy === r.id} act={(d) => { void actReport(r, d) }} />)}
                </ul>
              )}
            </Card>
          )}
          {showBlood && (
            <Card title={t('admin.mod_blood')} icon={Droplet} sub={t('admin.mod_bloodSub')}>
              {loading ? <SkeletonRows rows={3} /> : blood.length === 0 ? <Empty icon={ShieldCheck} title={t('admin.mod_bloodEmpty')} /> : (
                <ul className="space-y-3">
                  {blood.map((b) => <BloodItem key={b.id} b={b} busy={busy === b.id} act={(d) => { void actBlood(b, d) }} />)}
                </ul>
              )}
            </Card>
          )}
        </div>
      )}
    </div>
  )
}
