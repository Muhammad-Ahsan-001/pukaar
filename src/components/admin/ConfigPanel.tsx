// Config editor + demo-safe switch (Phase 3). Values live in public.app_config (admin write via RPC, server read).
// Placeholders are the built-in defaults from supabase/functions/_shared/config.ts, dispatchRules.ts, blood.ts and
// milgayiCore.ts; an empty field means "use the default".
import clsx from 'clsx'
import { RotateCcw, Route, Save, ShieldCheck, SlidersHorizontal } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { adminP3, type AppConfigRow } from '../../lib/adminApi'
import { CATEGORY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import type { Category, OrgType } from '../../lib/types'
import { ORG_TYPE_META } from '../auth/meta'
import { Spinner, useTimeAgo } from '../ui'
import { useAdmin, useAsync } from './context'
import { Card, ErrorState, PanelHeader, SkeletonRows, Switch } from './parts'

type Field = { key: string; def: number; unit?: 'm' | 'h' | 's' | 'min' | 'days' | '%' | ''; min: number; max: number; step: number; safety?: boolean }

const GROUPS: { id: string; fields: Field[] }[] = [
  {
    id: 'verify',
    fields: [
      { key: 'dup_radius_m', def: 300, unit: 'm', min: 50, max: 5000, step: 50 },
      { key: 'dup_window_hours', def: 6, unit: 'h', min: 1, max: 72, step: 1 },
      { key: 'dup_sim_threshold', def: 0.85, unit: '', min: 0.5, max: 0.99, step: 0.01 },
      { key: 'verify_threshold', def: 0.7, unit: '', min: 0.3, max: 0.99, step: 0.05 },
    ],
  },
  {
    id: 'alerts',
    fields: [
      { key: 'nearby_radius_m', def: 1000, unit: 'm', min: 100, max: 10000, step: 100 },
      { key: 'route_max_orgs', def: 3, unit: '', min: 1, max: 10, step: 1 },
      { key: 'escalation_critical_s', def: 60, unit: 's', min: 15, max: 900, step: 15, safety: true },
      { key: 'escalation_high_s', def: 60, unit: 's', min: 15, max: 900, step: 15, safety: true },
      { key: 'escalation_medium_s', def: 300, unit: 's', min: 30, max: 3600, step: 30 },
      { key: 'escalation_low_s', def: 600, unit: 's', min: 60, max: 7200, step: 60 },
      { key: 'escalation_max_level', def: 3, unit: '', min: 1, max: 6, step: 1 },
    ],
  },
  {
    id: 'blood',
    fields: [
      { key: 'donor_batch_size', def: 5, unit: '', min: 1, max: 50, step: 1 },
      { key: 'donation_interval_days', def: 90, unit: 'days', min: 56, max: 365, step: 1, safety: true },
    ],
  },
  {
    id: 'medicine',
    fields: [
      { key: 'pharmacy_radius_m', def: 5000, unit: 'm', min: 500, max: 20000, step: 500 },
      { key: 'pharmacy_wide_radius_m', def: 10000, unit: 'm', min: 1000, max: 50000, step: 500 },
      { key: 'pharmacy_widen_after_s', def: 180, unit: 's', min: 30, max: 3600, step: 30 },
      { key: 'reservation_hold_min', def: 120, unit: 'min', min: 15, max: 720, step: 15 },
    ],
  },
  {
    id: 'food',
    fields: [{ key: 'food_default_safe_hours', def: 4, unit: 'h', min: 1, max: 24, step: 1 }],
  },
]

const ROUTING_DEFAULT: Record<Category, OrgType[]> = {
  fire: ['fire', 'rescue_1122'],
  accident: ['rescue_1122', 'police', 'hospital'],
  health: ['rescue_1122', 'hospital', 'health_ngo'],
  safety: ['police'],
  flood: ['rescue_1122', 'water', 'shelter'],
  water: ['water'],
  food: ['food_bank', 'shelter', 'health_ngo'],
  hazard: ['rescue_1122', 'fire', 'police'],
  other: [],
}
const ORG_TYPES: OrgType[] = ['rescue_1122', 'fire', 'police', 'hospital', 'water', 'shelter', 'food_bank', 'health_ngo', 'blood_bank', 'pharmacy']
const ROUTE_CATS: Category[] = ['fire', 'accident', 'health', 'safety', 'flood', 'water', 'food', 'hazard']

function errMsg(e: unknown): string {
  const m = (e as { message?: string })?.message ?? String(e)
  return m
}

function DemoSafeCard() {
  const { t } = useI18n()
  const { p3, setP3, toast } = useAdmin()
  const [busy, setBusy] = useState(false)
  const on = !!p3?.demo_safe
  const flip = async (v: boolean) => {
    setBusy(true)
    try {
      await adminP3.setDemoSafe(v)
      setP3((prev) => (prev ? { ...prev, demo_safe: v } : { demo_safe: v, moderation: 0, pending_orgs: 0, disabled_users: 0 }))
      toast(t(v ? 'admin.ds_onToast' : 'admin.ds_offToast'))
    } catch (e) {
      toast(`${t('admin.saveFailed')}: ${errMsg(e)}`, 'error')
    } finally { setBusy(false) }
  }
  const inputs = ['ds_in_food', 'ds_in_accident', 'ds_in_medicine', 'ds_in_rx', 'ds_in_sos']
  return (
    <Card className={clsx(on && 'ring-2 ring-amber-300')}>
      <div className="flex items-start gap-3">
        <span className={clsx('inline-flex size-11 shrink-0 items-center justify-center rounded-2xl ring-1',
          on ? 'bg-amber-50 text-amber-700 ring-amber-200' : 'bg-slate-50 text-slate-500 ring-slate-200')}>
          <ShieldCheck className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[17px] font-bold text-slate-800">{t('admin.ds_title')}</h2>
            <span className={clsx('rounded-full px-2.5 py-0.5 text-xs font-bold', on ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-600')}>
              {t(on ? 'admin.ds_on' : 'admin.ds_off')}
            </span>
          </div>
          <p className="mt-1 text-[15px] leading-relaxed text-slate-600">{t('admin.ds_body')}</p>
        </div>
        <div className="flex items-center gap-2 pt-1">
          {busy && <Spinner className="size-4 text-slate-400" />}
          <Switch checked={on} onChange={(v) => { void flip(v) }} label={t('admin.ds_title')} disabled={busy || !p3} />
        </div>
      </div>
      <div className="mt-3 rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200/70">
        <div className="mb-1.5 text-xs font-bold uppercase tracking-wide text-slate-500">{t('admin.ds_inputs')}</div>
        <ul className="space-y-1 text-[15px] text-slate-700">
          {inputs.map((k) => <li key={k} dir="auto" className="flex gap-2"><span className="text-slate-400">•</span>{t(`admin.${k}`)}</li>)}
        </ul>
      </div>
      <p className="mt-2 text-sm text-slate-500">{t('admin.ds_adminOnly')}</p>
      {!p3 && <p className="mt-1 text-sm text-amber-700">{t('admin.p3_missing')}</p>}
    </Card>
  )
}

function NumberRow({ f, row, onSaved }: { f: Field; row?: AppConfigRow; onSaved: () => void }) {
  const { t } = useI18n()
  const { toast } = useAdmin()
  const ago = useTimeAgo()
  const current = typeof row?.value === 'number' ? row.value : null
  const [val, setVal] = useState(current === null ? '' : String(current))
  const [busy, setBusy] = useState(false)
  useEffect(() => { setVal(current === null ? '' : String(current)) }, [current])
  const num = val.trim() === '' ? null : Number(val)
  const invalid = num !== null && (!Number.isFinite(num) || num < f.min || num > f.max)
  const dirty = num !== current
  const save = async (v: number | null) => {
    setBusy(true)
    try {
      await adminP3.setConfig(f.key, v)
      toast(t(v === null ? 'admin.cfg_resetToast' : 'admin.cfg_savedToast', { key: t(`admin.cfg_k_${f.key}`) }))
      onSaved()
    } catch (e) {
      toast(`${t('admin.saveFailed')}: ${/demo_admin_readonly/.test(errMsg(e)) ? t('admin.demoReadonly') : errMsg(e)}`, 'error')
    } finally { setBusy(false) }
  }
  const unit = f.unit ? t(`admin.unit_${f.unit === '%' ? 'pct' : f.unit}`) : ''
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <div className="text-[15px] font-semibold text-slate-800">{t(`admin.cfg_k_${f.key}`)}</div>
        <div className="text-sm text-slate-500">
          {t('admin.cfg_default', { v: `${f.def}${unit ? ` ${unit}` : ''}` })}
          {row && <> · {t('admin.cfg_edited', { who: row.updated_by_name || t('admin.unknownOwner'), t: ago(row.updated_at) })}</>}
          {f.safety && <span className="ms-1 font-semibold text-amber-700">· {t('admin.cfg_safety')}</span>}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <label className="relative">
          <span className="sr-only">{t(`admin.cfg_k_${f.key}`)}</span>
          <input type="number" inputMode="decimal" dir="ltr" value={val} min={f.min} max={f.max} step={f.step}
            placeholder={String(f.def)} onChange={(e) => setVal(e.target.value)}
            className={clsx('font-latin min-h-11 w-32 rounded-xl border-0 bg-white pe-12 ps-3 text-[15px] tabular-nums text-slate-800 ring-1 focus:ring-2 focus:outline-none',
              invalid ? 'ring-red-300 focus:ring-red-400' : 'ring-slate-200 focus:ring-brand-500')} />
          {unit && <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">{unit}</span>}
        </label>
        <button type="button" disabled={!dirty || invalid || busy} onClick={() => { void save(num) }}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-brand-700 px-3 text-sm font-semibold text-white disabled:opacity-40">
          {busy ? <Spinner className="size-4" /> : <Save className="size-4" />}{t('admin.save')}
        </button>
        {row && (
          <button type="button" disabled={busy} onClick={() => { void save(null) }} title={t('admin.cfg_reset')} aria-label={t('admin.cfg_reset')}
            className="inline-flex size-11 items-center justify-center rounded-xl text-slate-500 ring-1 ring-slate-200 hover:bg-slate-50">
            <RotateCcw className="size-4" />
          </button>
        )}
      </div>
      {invalid && <div className="text-xs text-red-600 sm:hidden">{t('admin.cfg_range', { min: f.min, max: f.max })}</div>}
    </li>
  )
}

function RoutingCard({ row, onSaved }: { row?: AppConfigRow; onSaved: () => void }) {
  const { t, lang } = useI18n()
  const { toast } = useAdmin()
  const initial = useMemo<Record<Category, OrgType[]>>(() => {
    const v = row?.value as Partial<Record<Category, OrgType[]>> | undefined
    return { ...ROUTING_DEFAULT, ...(v && typeof v === 'object' ? v : {}) }
  }, [row])
  const [table, setTable] = useState(initial)
  const [busy, setBusy] = useState(false)
  useEffect(() => { setTable(initial) }, [initial])
  const dirty = JSON.stringify(table) !== JSON.stringify(initial)
  const toggle = (c: Category, o: OrgType) => setTable((tb) => {
    const cur = tb[c] ?? []
    return { ...tb, [c]: cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o].slice(0, 5) }
  })
  const save = async (v: Record<Category, OrgType[]> | null) => {
    setBusy(true)
    try {
      await adminP3.setConfig('routing_table', v)
      toast(t(v ? 'admin.cfg_savedToast' : 'admin.cfg_resetToast', { key: t('admin.cfg_routing') }))
      onSaved()
    } catch (e) {
      toast(`${t('admin.saveFailed')}: ${/demo_admin_readonly/.test(errMsg(e)) ? t('admin.demoReadonly') : errMsg(e)}`, 'error')
    } finally { setBusy(false) }
  }
  return (
    <Card title={t('admin.cfg_routing')} icon={Route} sub={t('admin.cfg_routingSub')}
      action={row ? (
        <button type="button" disabled={busy} onClick={() => { void save(null) }} className="inline-flex min-h-9 items-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">
          <RotateCcw className="size-4" />{t('admin.cfg_reset')}
        </button>
      ) : undefined}>
      <ul className="divide-y divide-slate-100">
        {ROUTE_CATS.map((c) => {
          const m = CATEGORY_META[c]
          const Icon = m.icon
          const order = table[c] ?? []
          return (
            <li key={c} className="py-3">
              <div className="mb-2 flex items-center gap-2 text-[15px] font-semibold text-slate-800">
                <span className="inline-flex size-7 items-center justify-center rounded-lg" style={{ background: m.soft, color: m.color }}><Icon className="size-4" /></span>
                {lang === 'ur' ? m.ur : m.en}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {ORG_TYPES.map((o) => {
                  const idx = order.indexOf(o)
                  const OI = ORG_TYPE_META[o]?.icon
                  return (
                    <button key={o} type="button" onClick={() => toggle(c, o)} aria-pressed={idx >= 0}
                      className={clsx('inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-sm font-semibold ring-1 transition',
                        idx >= 0 ? 'bg-brand-50 text-brand-900 ring-brand-300' : 'bg-white text-slate-500 ring-slate-200 hover:bg-slate-50')}>
                      {idx >= 0 && <span className="font-latin inline-flex size-5 items-center justify-center rounded-full bg-brand-700 text-[11px] font-bold text-white">{idx + 1}</span>}
                      {OI && <OI className="size-3.5" />}
                      {t(`auth.orgType_${o}`)}
                    </button>
                  )
                })}
              </div>
            </li>
          )
        })}
      </ul>
      <div className="flex justify-end pt-2">
        <button type="button" disabled={!dirty || busy} onClick={() => { void save(table) }}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-brand-700 px-4 text-sm font-semibold text-white disabled:opacity-40">
          {busy ? <Spinner className="size-4" /> : <Save className="size-4" />}{t('admin.save')}
        </button>
      </div>
    </Card>
  )
}

export default function ConfigPanel() {
  const { t } = useI18n()
  const { data, error, loading, reload } = useAsync(() => adminP3.getConfig(), [])
  const byKey = useMemo(() => Object.fromEntries((data ?? []).map((r) => [r.key, r])) as Record<string, AppConfigRow>, [data])
  return (
    <div className="space-y-4">
      <PanelHeader title={t('admin.cfg_title')} icon={SlidersHorizontal} sub={t('admin.cfg_sub')} />
      <DemoSafeCard />
      {error && !data ? <Card><ErrorState error={error} onRetry={reload} /></Card> : (
        <div className="grid gap-4 xl:grid-cols-2">
          {GROUPS.map((g) => (
            <Card key={g.id} title={t(`admin.cfg_g_${g.id}`)}>
              {loading ? <SkeletonRows rows={3} /> : (
                <ul className="divide-y divide-slate-100">
                  {g.fields.map((f) => <NumberRow key={f.key} f={f} row={byKey[f.key]} onSaved={reload} />)}
                </ul>
              )}
            </Card>
          ))}
          <div className="xl:col-span-2"><RoutingCard row={byKey.routing_table} onSaved={reload} /></div>
        </div>
      )}
      <p className="text-sm text-slate-500">{t('admin.cfg_edgeNote')}</p>
    </div>
  )
}
