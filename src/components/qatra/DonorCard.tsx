// Blood donor card on /me (docs/CONTRACT-PUKAAR.md §6.2, §6.3). Owner: W8.
// Register / update blood group, last donation and availability. Eligibility (90 days, Pakistan calendar days) is the
// same code the server matches with (src/lib/blood.ts = _shared/blood.ts). The location saved is the report point
// (demo pin in Islamabad mode, GPS in my-location mode), never shown to anyone else.
import clsx from 'clsx'
import { CalendarDays, ChevronRight, Droplet, HeartHandshake, PenLine } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../../hooks/useAuth'
import { getReportPointNow } from '../../hooks/useLocationMode'
import { qatraApi, qatraErrorMessage } from '../../lib/api/qatra'
import { isEligible } from '../../lib/blood'
import type { BloodGroup } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { supabase } from '../../lib/supabase'
import { fmtPk, pkDateKey } from '../../lib/time'
import { Button, Spinner } from '../ui'
import { BloodGroupPicker, Field, GroupBadge, RoseButton } from './parts'
import { useQatraStrings } from './useQatraLive'

interface DonorRow { blood_group: BloodGroup; last_donation_at: string | null; available: boolean }
type LastChoice = 'never' | 'over90' | 'date'

function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}
      className={clsx('relative inline-flex h-9 w-16 shrink-0 items-center rounded-full transition disabled:opacity-50', on ? 'bg-green-600' : 'bg-slate-300')}>
      <span className={clsx('inline-block size-7 rounded-full bg-white shadow transition-transform', on ? 'translate-x-8 rtl:-translate-x-8' : 'translate-x-1 rtl:-translate-x-1')} />
    </button>
  )
}

export function DonorCard({ compact }: { compact?: boolean } = {}) {
  useQatraStrings()
  const { t, lang } = useI18n()
  const { user } = useAuth()
  const uid = user?.id ?? null
  const [row, setRow] = useState<DonorRow | null>(null)
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState(false)
  const [group, setGroup] = useState<BloodGroup | null>(null)
  const [last, setLast] = useState<LastChoice>('never')
  const [lastDate, setLastDate] = useState('')
  const [available, setAvailable] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const load = useCallback(async () => {
    if (!uid) { setLoading(false); return }
    const { data, error: e } = await supabase.from('blood_donors').select('blood_group, last_donation_at, available').eq('user_id', uid).maybeSingle()
    if (!e) setRow((data as DonorRow | null) ?? null)
    setLoading(false)
  }, [uid])

  useEffect(() => { void load() }, [load])

  const startEdit = () => {
    setGroup(row?.blood_group ?? null)
    setLast(row?.last_donation_at ? 'date' : 'never')
    setLastDate(row?.last_donation_at ?? '')
    setAvailable(row?.available ?? true)
    setError(null)
    setEditing(true)
  }

  const save = async (o?: { availableOnly?: boolean; available?: boolean }) => {
    const g = o?.availableOnly ? row?.blood_group ?? null : group
    if (!g) { setError(t('qatra.needGroup')); return }
    setBusy(true); setError(null)
    try {
      const p = await getReportPointNow()
      const lastValue = o?.availableOnly ? undefined : last === 'date' && lastDate ? lastDate : null
      const d = await qatraApi.registerDonor({
        blood_group: g,
        last_donation_at: lastValue,
        available: o?.available ?? available,
        lat: p.lat,
        lng: p.lng,
      })
      setRow({ blood_group: d.blood_group, last_donation_at: d.last_donation_at ?? null, available: d.available })
      setEditing(false)
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } catch (e) {
      setError(qatraErrorMessage(e, lang) ?? t('qatra.donorSaveFailed'))
    } finally {
      setBusy(false)
    }
  }

  if (!uid) return null

  const shell = 'rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200'
  if (loading) return <section className={clsx(shell, 'flex justify-center text-rose-700')}><Spinner /></section>

  if (editing) {
    const today = pkDateKey()
    return (
      <section className={clsx(shell, 'flex flex-col gap-4')} aria-labelledby="donor-edit">
        <h2 id="donor-edit" className="flex items-center gap-2 text-lg font-bold text-ink">
          <Droplet className="size-5 text-rose-700" aria-hidden /> {row ? t('qatra.donorEdit') : t('qatra.donorBecome')}
        </h2>
        <Field label={t('qatra.donorGroupQ')} hint={t('qatra.donorGroupHint')} required>
          <BloodGroupPicker value={group} onChange={setGroup} />
        </Field>
        <Field label={t('qatra.donorLastQ')} hint={t('qatra.donorLastHint')}>
          <div className="flex flex-wrap gap-2">
            {([['never', t('qatra.lastNever')], ['over90', t('qatra.lastOver90')], ['date', t('qatra.lastDate')]] as [LastChoice, string][]).map(([k, label]) => (
              <button key={k} type="button" aria-pressed={last === k} onClick={() => setLast(k)}
                className={clsx('min-h-11 rounded-full px-4 text-base font-semibold', last === k ? 'bg-rose-700 text-white' : 'bg-white text-ink ring-1 ring-slate-300')}>
                {label}
              </button>
            ))}
          </div>
          {last === 'date' && (
            <label className="flex items-center gap-2">
              <CalendarDays className="size-5 text-slate-500" aria-hidden />
              <input type="date" max={today} value={lastDate} onChange={(e) => setLastDate(e.target.value)}
                className="font-latin min-h-12 flex-1 rounded-2xl border border-slate-300 bg-white px-3 text-base" />
            </label>
          )}
        </Field>
        <div className="flex items-center justify-between gap-3 rounded-2xl bg-slate-50 p-3">
          <span className="text-base font-semibold text-ink">{t('qatra.donorAvailable')}</span>
          <Toggle on={available} onChange={setAvailable} label={t('qatra.donorAvailable')} />
        </div>
        <p className="text-sm text-slate-500">{t('qatra.donorPrivacy')}</p>
        {error && <p role="alert" className="text-base font-semibold text-rose-800">{error}</p>}
        <div className="grid grid-cols-2 gap-2">
          <Button variant="secondary" onClick={() => setEditing(false)}>{t('qatra.cancel')}</Button>
          <RoseButton loading={busy} onClick={() => { void save() }}>{t('qatra.save')}</RoseButton>
        </div>
      </section>
    )
  }

  if (!row) {
    return (
      <section className={clsx(shell, 'flex items-center gap-3')}>
        <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-700" aria-hidden>
          <HeartHandshake className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-base font-bold text-ink">{t('qatra.donorBecome')}</div>
          <div className="text-sm text-slate-600">{t('qatra.donorBecomeSub')}</div>
        </div>
        <RoseButton onClick={startEdit} className="shrink-0">{t('qatra.donorStart')}</RoseButton>
      </section>
    )
  }

  const e = isEligible(row.last_donation_at)
  return (
    <section className={clsx(shell, 'flex flex-col gap-3')} aria-labelledby="donor-card">
      <div className="flex items-center gap-3">
        <GroupBadge group={row.blood_group} size={56} />
        <div className="min-w-0 flex-1">
          <h2 id="donor-card" className="text-base font-bold text-ink">{t('qatra.donorTitle')}</h2>
          {e.eligible
            ? <p className="text-sm font-semibold text-green-700">{t('qatra.donorEligible')}</p>
            : <p className="text-sm font-semibold text-amber-800">{t('qatra.donorNextOn', { date: e.nextEligibleAt ? fmtPk(e.nextEligibleAt, lang, { date: true }).split(/[,،]/)[0] : '' })}</p>}
          {saved && <p role="status" className="text-sm font-semibold text-green-700">{t('qatra.saved')}</p>}
        </div>
        <button type="button" onClick={startEdit} aria-label={t('qatra.donorEdit')} className="inline-flex size-11 items-center justify-center rounded-full bg-slate-100 text-slate-700">
          <PenLine className="size-5" />
        </button>
      </div>
      <div className="flex items-center justify-between gap-3 rounded-2xl bg-slate-50 p-3">
        <span className="text-base font-semibold text-ink">{t('qatra.donorAvailable')}</span>
        <Toggle on={row.available} disabled={busy} onChange={(v) => { void save({ availableOnly: true, available: v }) }} label={t('qatra.donorAvailable')} />
      </div>
      {error && <p role="alert" className="text-base font-semibold text-rose-800">{error}</p>}
      {!compact && (
        <Link to="/qatra" className="inline-flex min-h-11 items-center justify-between gap-2 rounded-2xl px-1 font-semibold text-rose-800">
          {t('qatra.openQatra')} <ChevronRight className="size-5 rtl:rotate-180" aria-hidden />
        </Link>
      )}
    </section>
  )
}
