// People & roles (Phase 3): search, role change, trust, disable / enable. Phones are masked in the list; the full
// number is shown only in the admin detail drawer (admin_user_detail, audited). Falls back to the legacy
// admin_list_users RPC (masked on the client) when the Phase-3 migration is not applied yet.
import clsx from 'clsx'
import { Ban, CircleCheck, Ghost, Mail, MapPin, Phone, ShieldCheck, Siren, UserCheck, UserSearch, Users, UserX } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../../hooks/useAuth'
import { adminApi, adminP3, type PersonDetail, type PersonRow } from '../../lib/adminApi'
import { CATEGORY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { maskPhone } from '../../lib/phone'
import type { Role } from '../../lib/types'
import { ROLE_META } from '../auth/meta'
import { Spinner, useTimeAgo } from '../ui'
import { fmtDateTime, useAdmin, useAsync } from './context'
import { Avatar, Block, Card, Chip, Drawer, Empty, ErrorState, Pager, PanelHeader, Select, SkeletonRows } from './parts'

const ROLES: Role[] = ['citizen', 'ngo', 'responder', 'command', 'admin']
const LIMIT = 30

function errMsg(e: unknown): string {
  return (e as { message?: string })?.message ?? String(e)
}

async function loadPeople(o: { search: string; role: string; offset: number }): Promise<{ total: number; rows: PersonRow[]; legacy: boolean }> {
  try {
    const r = await adminP3.people({ search: o.search, role: o.role, limit: LIMIT, offset: o.offset })
    return { ...r, legacy: false }
  } catch {
    const role = o.role === 'disabled' ? 'all' : o.role
    const r = await adminApi.listUsers({ search: o.search, role, limit: LIMIT, offset: o.offset })
    return {
      total: r.total, legacy: true,
      rows: r.rows.map((u) => ({
        id: u.id, role: u.role, display_name: u.display_name, phone_masked: maskPhone(u.phone || u.auth_phone), language: u.language,
        trust_score: u.trust_score, is_demo: u.is_demo, home_area: u.home_area, onboarded_at: u.onboarded_at, created_at: u.created_at,
        email: u.email, last_sign_in_at: u.last_sign_in_at, is_anonymous: u.is_anonymous, disabled: false, disabled_reason: null,
        report_count: u.report_count, spam_count: u.spam_count, org_count: u.org_count,
      })),
    }
  }
}

function TrustSlider({ u, onSaved }: { u: PersonRow; onSaved: (v: number) => void }) {
  const { t } = useI18n()
  const { toast } = useAdmin()
  const [v, setV] = useState(u.trust_score)
  const saved = useRef(u.trust_score)
  useEffect(() => { setV(u.trust_score); saved.current = u.trust_score }, [u.trust_score])
  useEffect(() => {
    if (Math.abs(v - saved.current) < 0.001) return
    const h = setTimeout(() => {
      adminApi.setTrust(u.id, v).then(
        (r) => {
          saved.current = r.trust_score
          onSaved(r.trust_score)
          toast(t('admin.trustToast', { name: u.display_name || u.email || '', n: Math.round(r.trust_score * 100) }))
        },
        (e: unknown) => { setV(saved.current); toast(`${t('admin.saveFailed')}: ${errMsg(e)}`, 'error') },
      )
    }, 650)
    return () => clearTimeout(h)
  }, [v, u.id, u.display_name, u.email, onSaved, toast, t])
  const pct = Math.round(v * 100)
  const fill = v >= 0.7 ? '#15803D' : v >= 0.4 ? '#B45309' : '#B91C1C'
  return (
    <div className="flex items-center gap-2.5" onClick={(e) => e.stopPropagation()}>
      <input type="range" min={0} max={1} step={0.05} value={v} onChange={(e) => setV(Number(e.target.value))}
        aria-label={t('admin.trustLabel', { name: u.display_name || u.email || '' })}
        className="adm-range w-24 sm:w-28" style={{ ['--fill' as string]: fill, ['--p' as string]: `${pct}%` }} />
      <span className="font-latin w-9 text-xs font-bold tabular-nums" style={{ color: fill }}>{pct}%</span>
    </div>
  )
}

function PersonDrawer({ id, onClose, onChanged, legacy }: { id: string | null; onClose: () => void; onChanged: (p: Partial<PersonRow> & { id: string }) => void; legacy: boolean }) {
  const { t, lang } = useI18n()
  const { toast, setP3 } = useAdmin()
  const { session } = useAuth()
  const ago = useTimeAgo()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const { data: p, setData, error, loading, reload } = useAsync<PersonDetail | null>(() => (id && !legacy ? adminP3.person(id) : Promise.resolve(null)), [id, legacy])
  useEffect(() => { setReason('') }, [id])
  const isMe = id === session?.user.id
  const toggle = async () => {
    if (!p) return
    setBusy(true)
    try {
      const r = await adminP3.setDisabled(p.id, !p.disabled, reason || null)
      setData({ ...p, disabled: r.disabled, disabled_reason: reason || null, disabled_at: new Date().toISOString() })
      onChanged({ id: p.id, disabled: r.disabled, disabled_reason: reason || null })
      setP3((s) => (s ? { ...s, disabled_users: Math.max(0, s.disabled_users + (r.disabled ? 1 : -1)) } : s))
      toast(t(r.disabled ? 'admin.usr_disabledToast' : 'admin.usr_enabledToast', { name: p.display_name || p.email || '' }))
    } catch (e) {
      const m = errMsg(e)
      toast(/demo_locked/.test(m) ? t('admin.usr_demoLocked') : /cannot_change_self/.test(m) ? t('admin.cantSelf') : /demo_admin_readonly/.test(m) ? t('admin.demoReadonly') : `${t('admin.saveFailed')}: ${m}`, 'error')
    } finally { setBusy(false) }
  }
  const m = p ? ROLE_META[p.role] : null
  return (
    <Drawer open={!!id} onClose={onClose} header={p ? (
      <div className="flex items-center gap-3">
        <Avatar name={p.display_name} color={m?.color} soft={m?.soft} icon={m?.icon} size={44} />
        <div className="min-w-0">
          <div className="truncate text-lg font-bold text-slate-800">{p.display_name || t('admin.unnamed')}</div>
          <div className="text-sm text-slate-500">{t(`auth.role_${p.role}`)}{p.is_demo ? ` · ${t('admin.demo')}` : ''}</div>
        </div>
      </div>
    ) : <div className="text-lg font-bold text-slate-800">{t('admin.usr_detail')}</div>}>
      {legacy ? <p className="text-[15px] text-slate-600">{t('admin.p3_missing')}</p>
        : loading ? <SkeletonRows rows={4} /> : error || !p ? <ErrorState error={error} onRetry={reload} compact /> : (
        <div className="text-[15px]">
          {p.disabled && (
            <div className="mb-4 flex items-start gap-2 rounded-xl bg-slate-100 p-3 text-slate-700 ring-1 ring-slate-200">
              <UserX className="mt-0.5 size-5 shrink-0" />
              <div>
                <div className="font-bold">{t('admin.usr_isDisabled')}</div>
                {p.disabled_reason && <div dir="auto" className="text-sm">{p.disabled_reason}</div>}
                {p.disabled_at && <div className="text-xs text-slate-500">{fmtDateTime(p.disabled_at)}</div>}
              </div>
            </div>
          )}
          <Block title={t('admin.usr_contact')} icon={Phone}>
            <ul className="space-y-2">
              <li className="flex items-center gap-2">
                <Phone className="size-4 text-slate-400" />
                {p.phone ? <a href={`tel:${p.phone}`} dir="ltr" className="font-latin font-semibold text-brand-700 underline">{p.phone}</a> : <span className="text-slate-400">—</span>}
                <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-800 ring-1 ring-amber-200">{t('admin.usr_fullPhone')}</span>
              </li>
              <li className="flex items-center gap-2"><Mail className="size-4 text-slate-400" />{p.email ? <span dir="ltr" className="font-latin">{p.email}</span> : <span className="text-slate-400">—</span>}</li>
              {p.home_area && <li className="flex items-center gap-2"><MapPin className="size-4 text-slate-400" /><span dir="auto">{p.home_area}</span></li>}
            </ul>
          </Block>
          <Block title={t('admin.usr_activity')} icon={Siren}>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-slate-50 p-2 ring-1 ring-slate-200/70"><div className="font-latin text-xl font-black text-slate-800">{p.reports.length}</div><div className="text-xs text-slate-500">{t('admin.usr_recentReports')}</div></div>
              <div className="rounded-xl bg-slate-50 p-2 ring-1 ring-slate-200/70"><div className="font-latin text-xl font-black text-slate-800">{p.conversations}</div><div className="text-xs text-slate-500">{t('admin.usr_conversations')}</div></div>
              <div className="rounded-xl bg-slate-50 p-2 ring-1 ring-slate-200/70"><div className="font-latin text-xl font-black text-slate-800">{p.orgs.length}</div><div className="text-xs text-slate-500">{t('admin.usr_orgs')}</div></div>
            </div>
            <div className="mt-2 text-sm text-slate-500">
              {t('admin.usr_joined', { t: fmtDateTime(p.created_at) })} · {t('admin.col_lastSeen')}: {p.last_sign_in_at ? ago(p.last_sign_in_at) : t('admin.never')}
            </div>
          </Block>
          {p.orgs.length > 0 && (
            <Block title={t('admin.usr_orgs')}>
              <ul className="space-y-1.5">
                {p.orgs.map((o) => (
                  <li key={o.id} className="flex items-center gap-2">
                    {o.approved ? <ShieldCheck className="size-4 text-green-600" /> : <Ban className="size-4 text-slate-400" />}
                    <span dir="auto" className="font-semibold text-slate-800">{o.name}</span>
                    <span className="text-sm text-slate-500">{t(`auth.orgType_${o.org_type}`)}</span>
                  </li>
                ))}
              </ul>
            </Block>
          )}
          {p.reports.length > 0 && (
            <Block title={t('admin.usr_recentReports')}>
              <ul className="space-y-1.5">
                {p.reports.map((r) => {
                  const cm = CATEGORY_META[r.category] ?? CATEGORY_META.other
                  return (
                    <li key={r.id} className="flex items-center gap-2">
                      <span className="size-2.5 shrink-0 rounded-sm" style={{ background: cm.color }} />
                      <span dir="auto" className={clsx('min-w-0 flex-1 truncate', r.is_spam ? 'text-slate-400 line-through' : 'text-slate-800')}>
                        {(lang === 'ur' ? r.title_ur : r.title_en) || r.title_en || (lang === 'ur' ? cm.ur : cm.en)}
                      </span>
                      <span className="shrink-0 text-xs text-slate-500">{ago(r.created_at)}</span>
                    </li>
                  )
                })}
              </ul>
            </Block>
          )}
          <Block title={t('admin.usr_access')} icon={p.disabled ? UserCheck : UserX}>
            {isMe ? <p className="text-sm text-slate-500">{t('admin.cantSelf')}</p> : p.is_demo ? <p className="text-sm text-slate-500">{t('admin.usr_demoLocked')}</p> : (
              <div className="space-y-2">
                {!p.disabled && (
                  <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} dir="auto" placeholder={t('admin.usr_reasonPh')}
                    className="min-h-11 w-full rounded-xl border-0 bg-slate-50 px-3 text-[15px] ring-1 ring-slate-200 placeholder:text-slate-400 focus:bg-white focus:ring-2 focus:ring-brand-500 focus:outline-none" />
                )}
                <button type="button" disabled={busy} onClick={() => { void toggle() }}
                  className={clsx('inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl text-[15px] font-semibold disabled:opacity-50',
                    p.disabled ? 'bg-green-600 text-white hover:bg-green-700' : 'bg-white text-slate-800 ring-1 ring-slate-300 hover:bg-slate-50')}>
                  {busy ? <Spinner className="size-4" /> : p.disabled ? <UserCheck className="size-4" /> : <UserX className="size-4" />}
                  {t(p.disabled ? 'admin.usr_enable' : 'admin.usr_disable')}
                </button>
                <p className="text-xs text-slate-500">{t('admin.usr_disableHint')}</p>
              </div>
            )}
          </Block>
        </div>
      )}
    </Drawer>
  )
}

export default function UsersPanel() {
  const { t } = useI18n()
  const { search, version, toast, overview, p3 } = useAdmin()
  const { session } = useAuth()
  const ago = useTimeAgo()
  const [role, setRole] = useState<string>('all')
  const [offset, setOffset] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  useEffect(() => { setOffset(0) }, [search, role])

  const { data, setData, error, loading, reload } = useAsync(() => loadPeople({ search, role, offset }), [search, role, offset, version])
  const rows = data?.rows ?? []
  const me = session?.user.id

  const patch = (id: string, p: Partial<PersonRow>) => setData((d) => d && { ...d, rows: d.rows.map((u) => (u.id === id ? { ...u, ...p } : u)) })
  const changeRole = async (u: PersonRow, r: Role) => {
    setBusy(u.id)
    try {
      await adminApi.setRole(u.id, r)
      patch(u.id, { role: r })
      toast(t('admin.roleToast', { name: u.display_name || u.email || '', role: t(`auth.role_${r}`) }))
    } catch (e) {
      const msg = errMsg(e)
      toast(/cannot_change_self/.test(msg) ? t('admin.cantSelf') : `${t('admin.saveFailed')}: ${msg}`, 'error')
    } finally { setBusy(null) }
  }

  const name = (u: PersonRow) => u.display_name || (u.is_anonymous ? t('admin.anonymous') : t('admin.unnamed'))
  const contact = (u: PersonRow) => u.email || u.phone_masked || u.id.slice(0, 8)
  const roleSelect = (u: PersonRow) => {
    const m = ROLE_META[u.role]
    return (
      <Select aria-label={t('admin.roleLabel', { name: name(u) })} value={u.role} disabled={u.id === me || busy === u.id}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => { void changeRole(u, e.target.value as Role) }} className="!min-h-10 text-sm" style={{ color: m?.color }}
        title={u.id === me ? t('admin.cantSelf') : undefined}>
        {ROLES.map((r) => <option key={r} value={r}>{t(`auth.role_${r}`)}</option>)}
      </Select>
    )
  }
  const badges = (u: PersonRow) => (
    <>
      {u.id === me && <span className="rounded-full bg-brand-100 px-1.5 py-0.5 text-[10px] font-bold text-brand-900">{t('admin.you')}</span>}
      {u.is_demo && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">{t('admin.demo')}</span>}
      {u.disabled && <span className="rounded-full bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">{t('admin.usr_disabledBadge')}</span>}
      {u.is_anonymous && <Ghost className="size-3.5 text-slate-400" aria-label={t('admin.anonymous')} />}
    </>
  )

  return (
    <div>
      <PanelHeader title={t('admin.usr_title')} icon={Users} sub={data ? t('admin.usr_sub', { n: data.total }) : undefined} />
      <div className="adm-scroll -mx-3 mb-3 flex gap-1.5 overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
        <Chip active={role === 'all'} onClick={() => setRole('all')} count={overview?.users.total}>{t('admin.map_all')}</Chip>
        {ROLES.map((r) => (
          <Chip key={r} active={role === r} icon={ROLE_META[r]?.icon} color={ROLE_META[r]?.color} onClick={() => setRole(r)} count={overview?.users.by_role[r]}>
            {t(`auth.role_${r}`)}
          </Chip>
        ))}
        <Chip active={role === 'anonymous'} icon={Ghost} onClick={() => setRole('anonymous')} count={overview?.users.anonymous}>{t('admin.anonymous')}</Chip>
        {!data?.legacy && <Chip active={role === 'disabled'} icon={UserX} onClick={() => setRole('disabled')} count={p3?.disabled_users}>{t('admin.usr_disabledFilter')}</Chip>}
      </div>

      <Card bodyClass="p-0" className="overflow-hidden">
        {loading ? <div className="p-4"><SkeletonRows rows={8} /></div> : error ? <ErrorState error={error} onRetry={reload} /> :
          rows.length === 0 ? <Empty icon={UserSearch} title={t('admin.usr_empty')} /> : (
            <>
              <ul className="divide-y divide-slate-100">
                {rows.map((u) => {
                  const m = ROLE_META[u.role]
                  return (
                    <li key={u.id}>
                      <div role="button" tabIndex={0} onClick={() => setOpen(u.id)} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(u.id) }}
                        className={clsx('cursor-pointer px-4 py-3 transition hover:bg-brand-50/40', u.disabled && 'opacity-70')}>
                        <div className="flex items-center gap-3">
                          <Avatar name={u.display_name} color={m?.color} soft={m?.soft} icon={m?.icon} size={42} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-[15px] font-semibold text-slate-800"><span className="truncate">{name(u)}</span>{badges(u)}</div>
                            <div dir="ltr" className="font-latin truncate text-start text-sm text-slate-500">{contact(u)}</div>
                          </div>
                          <div className="hidden md:block"><TrustSlider u={u} onSaved={(v) => patch(u.id, { trust_score: v })} /></div>
                          <div className="hidden w-40 text-sm text-slate-600 lg:block">
                            <span className="font-latin font-bold tabular-nums text-slate-800">{u.report_count}</span> {t('admin.col_reports')}
                            {u.spam_count > 0 && <span className="ms-1.5 text-xs font-semibold text-amber-700">{t('admin.nSpam', { n: u.spam_count })}</span>}
                            {u.home_area && <div dir="auto" className="truncate text-xs text-slate-500"><MapPin className="me-0.5 inline size-3" />{u.home_area}</div>}
                          </div>
                          <div className="hidden w-28 text-sm text-slate-500 xl:block">{u.last_sign_in_at ? ago(u.last_sign_in_at) : t('admin.never')}</div>
                          {roleSelect(u)}
                        </div>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 ps-[54px] md:hidden">
                          <TrustSlider u={u} onSaved={(v) => patch(u.id, { trust_score: v })} />
                          <span className="text-sm text-slate-500">{t('admin.nReports', { n: u.report_count })} · {u.last_sign_in_at ? ago(u.last_sign_in_at) : t('admin.never')}</span>
                        </div>
                        {u.onboarded_at && <span className="sr-only"><CircleCheck />{t('admin.onboarded')}</span>}
                      </div>
                    </li>
                  )
                })}
              </ul>
              <Pager offset={offset} limit={LIMIT} total={data?.total ?? 0} onChange={setOffset} />
            </>
          )}
      </Card>
      <PersonDrawer id={open} legacy={!!data?.legacy} onClose={() => setOpen(null)} onChanged={(p) => patch(p.id, p)} />
    </div>
  )
}
