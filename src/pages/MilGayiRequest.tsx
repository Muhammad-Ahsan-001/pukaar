// /app/milgayi/:id — one medicine request: live replies map, one-tap reserve (held 2 h), same-salt alternatives with
// the doctor / pharmacist caveat (docs/CONTRACT-PUKAAR.md §6.1, §8.6; spec §4). Owner: W9.
// Live: realtime on pharmacy_replies / medicine_requests + an 8 s poll. The 5 km search widens to 10 km after 3 min
// without an "available" reply (client timer here + the server on every read). Times in PKT with a live countdown.
import clsx from 'clsx'
import {
  ArrowLeft, CheckCircle2, MapPin, Navigation, PackageCheck, Pill, Radar, Search, ShieldAlert, Store, TriangleAlert, X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { chime } from '../components/alarm'
import { AppHeader } from '../components/layout/AppHeader'
import { ReplyMap } from '../components/milgayi/ReplyMap'
import { ACTIVE_STATUSES, errorKey, formLabel, iso, itemName, kmText, medicineTitle, mmss, osmDirections, REPLY_META, STATUS_KEY } from '../components/milgayi/shared'
import { useMedicineRequest } from '../components/milgayi/useMedicineRequest'
import '../components/milgayi/milgayi.css'
import { AiLabel, Button, EmptyState, Spinner, useTimeAgo } from '../components/ui'
import { useCountdown } from '../hooks/useCountdown'
import { useLocationMode } from '../hooks/useLocationMode'
import {
  cancelMedicineRequest, cancelReservation, createMedicineRequest, markPickedUp, medicineAlternatives, reserveReply,
  widenRequest, type AlternativesX, type BundleX, type CreateResultX, type ReplyViewX, type ReservationViewX,
} from '../lib/api/milgayi'
import { MODULE_META } from '../lib/categories'
import type { CatalogItem, MedicineForm } from '../lib/contract'
import { useI18n } from '../lib/i18n'
import { newClientId } from '../lib/media'
import { fmtPk } from '../lib/time'

const MED = MODULE_META.medicine

function HoldCard({ resv, from, onPickup, onCancel, busy }: {
  resv: ReservationViewX; from: { lat: number; lng: number }; onPickup: () => void; onCancel: () => void; busy: boolean
}) {
  const { t, lang } = useI18n()
  const cd = useCountdown(resv.held_until)
  const to = resv.org_lat != null && resv.org_lng != null ? { lat: resv.org_lat, lng: resv.org_lng } : null
  return (
    <section className="rounded-3xl bg-safe-soft p-4 ring-2 ring-safe/40" aria-live="polite">
      <div className="flex items-start gap-3">
        <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-safe text-white" aria-hidden>
          <PackageCheck className="size-7" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-lg font-black leading-snug text-green-900">{t('milgayi.heldAt', { org: iso(resv.org_name) })}</p>
          {resv.price_rs != null && <p className="text-base font-bold text-green-900">{t('milgayi.priceRs', { p: resv.price_rs })}</p>}
          <p className="mt-1 text-base text-green-900">
            {t('milgayi.heldUntil', { time: fmtPk(resv.held_until, lang) })}
            {!cd.expired && cd.label ? <> · <span className="font-bold">{t('milgayi.heldLeft', { left: cd.label })}</span></> : null}
          </p>
        </div>
      </div>
      <p className="mt-2 text-sm text-green-900/80">{t('milgayi.holdNote')}</p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        {to && (
          <a
            href={osmDirections(from, to)}
            target="_blank"
            rel="noopener noreferrer"
            className="col-span-2 inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-white px-4 font-semibold text-ink ring-1 ring-green-200"
          >
            <Navigation className="size-5" aria-hidden /> {t('milgayi.directions')}
          </a>
        )}
        <Button variant="success" onClick={onPickup} loading={busy}>{t('milgayi.pickedUp')}</Button>
        <Button variant="secondary" onClick={onCancel} disabled={busy}>{t('milgayi.cancelHold')}</Button>
      </div>
    </section>
  )
}

function ReplyRow({ r, fresh, canReserve, reserving, onReserve, onSearch, selected, onSelect }: {
  r: ReplyViewX; fresh: boolean; canReserve: boolean; reserving: boolean; onReserve: () => void
  onSearch: (i: CatalogItem) => void; selected: boolean; onSelect: () => void
}) {
  const { t } = useI18n()
  const meta = REPLY_META[r.status]
  const Icon = meta.icon
  return (
    <li
      className={clsx('rounded-2xl p-3 ring-1 transition', meta.bg, meta.ring, fresh && 'mg-fresh', selected && 'ring-2')}
      style={selected ? { boxShadow: `0 0 0 2px ${MED.color}` } : undefined}
    >
      <button type="button" onClick={onSelect} className="flex w-full items-center gap-3 text-start">
        <Icon className={clsx('size-7 shrink-0', meta.text)} aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 block break-words text-base font-bold text-ink"><bdi>{r.org_name}</bdi></span>
          <span className={clsx('block text-sm', meta.text)}>
            {t(meta.key)}
            {r.distance_m != null && <span className="text-slate-500"> · {t('milgayi.km', { d: kmText(r.distance_m) })}</span>}
          </span>
        </span>
        {r.status === 'available' && (
          <span className="shrink-0 text-end">
            <span className="block text-xl font-black text-green-700">
              {r.price_rs != null ? t('milgayi.priceRs', { p: r.price_rs }) : ''}
            </span>
            {r.price_rs == null && <span className="block text-xs text-slate-500">{t('milgayi.priceAtCounter')}</span>}
          </span>
        )}
      </button>
      {r.status === 'alternative' && (
        <div className="mt-2 rounded-xl bg-white p-2.5 ring-1 ring-amber-200">
          <p className="text-sm text-slate-600">{t('milgayi.altFromPharmacy')}</p>
          <p className="text-base font-bold text-ink">
            <bdi className="font-latin">{r.alternative ? itemName(r.alternative) : r.alt_text}</bdi>
            {r.price_rs != null && <span className="text-slate-600"> · {t('milgayi.priceRs', { p: r.price_rs })}</span>}
          </p>
          {r.alternative && r.alt_text && <p className="text-sm text-slate-600">{r.alt_text}</p>}
          <p className="mt-1 flex items-start gap-1.5 text-sm font-semibold text-amber-800">
            <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden /> {t('milgayi.disclaimer')}
          </p>
          {r.alternative && (
            <button type="button" onClick={() => onSearch(r.alternative as CatalogItem)} className="mt-2 inline-flex min-h-11 items-center gap-2 rounded-xl bg-amber-50 px-3 font-semibold text-amber-900 ring-1 ring-amber-200">
              <Search className="size-4" aria-hidden /> {t('milgayi.searchThis')}
            </button>
          )}
        </div>
      )}
      {r.status === 'available' && canReserve && (
        <Button variant="success" size="lg" className="mt-3 w-full" onClick={onReserve} loading={reserving}>
          {reserving ? t('milgayi.reserveBusy') : t('milgayi.reserve')}
        </Button>
      )}
    </li>
  )
}

export default function MilGayiRequest() {
  const { id } = useParams<{ id: string }>()
  const { t, lang } = useI18n()
  const navigate = useNavigate()
  const timeAgo = useTimeAgo()
  const loc = useLocation()
  const { mode } = useLocationMode()
  const created = (loc.state as { create?: CreateResultX } | null)?.create
  const initial = useMemo<BundleX | null>(
    () => (created && created.request.id === id ? { request: created.request, replies: [], reservation: null, other_medicines: created.other_medicines ?? [] } : null),
    [created, id],
  )
  const { bundle, setBundle, loading, error, live, refresh } = useMedicineRequest(id, initial)
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [alts, setAlts] = useState<AlternativesX | null>(null)
  const [altsLoading, setAltsLoading] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [fresh, setFresh] = useState<Set<string>>(new Set())
  const [now, setNow] = useState(() => Date.now())
  const seenAvailable = useRef<Set<string> | null>(null)
  const widenTried = useRef(false)

  const req = bundle?.request
  const replies = useMemo(() => bundle?.replies ?? [], [bundle])
  const resv = bundle?.reservation ?? null
  const held = resv?.status === 'held' ? resv : null
  const active = req ? ACTIVE_STATUSES.includes(req.status) : false
  const hasAvailable = replies.some((r) => r.status === 'available')
  const repliedCount = replies.filter((r) => r.status !== 'pending').length

  // a new "available" reply: soft chime + green pulse (not on first load)
  useEffect(() => {
    if (!bundle) return
    const ids = new Set(replies.filter((r) => r.status === 'available' || r.status === 'alternative').map((r) => r.id))
    if (seenAvailable.current === null) { seenAvailable.current = ids; return }
    const added = [...ids].filter((x) => !seenAvailable.current!.has(x))
    seenAvailable.current = ids
    if (!added.length) return
    chime('info')
    setFresh(new Set(added))
    const tm = setTimeout(() => setFresh(new Set()), 2500)
    return () => clearTimeout(tm)
  }, [bundle, replies])

  // 3-minute widen timer (the server widens on any later read too)
  const widenAt = req?.status === 'open' && req.widen_at ? Date.parse(req.widen_at) : null
  useEffect(() => {
    if (!widenAt) return
    const iv = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(iv)
  }, [widenAt])
  const widenLeft = widenAt ? widenAt - now : null
  useEffect(() => {
    if (!id || widenLeft == null || widenLeft > 0 || hasAvailable || widenTried.current) return
    widenTried.current = true
    widenRequest(id).then(setBundle).catch(() => { widenTried.current = false })
  }, [id, widenLeft, hasAvailable, setBundle])

  const act = useCallback(async (key: string, fn: () => Promise<BundleX>) => {
    setBusy(key)
    setActionError(null)
    try {
      setBundle(await fn())
    } catch (e) {
      setActionError(errorKey(e))
      // the request may have moved on (a hold expired, another reply was reserved): show the current state
      void refresh()
    } finally {
      setBusy(null)
    }
  }, [refresh, setBundle])

  const loadAlts = useCallback(async () => {
    if (!id) return
    setAltsLoading(true)
    try { setAlts(await medicineAlternatives(id)) } catch { setAlts({ items: [], disclaimer_en: '', disclaimer_ur: '' }) } finally { setAltsLoading(false) }
  }, [id])
  // nobody nearby has it: show the same-salt alternatives without being asked
  useEffect(() => {
    if (req?.status === 'no_stock' && req.matched && !alts && !altsLoading) void loadAlts()
  }, [req?.status, req?.matched, alts, altsLoading, loadAlts])

  const searchFor = useCallback(async (m: { name: string; strength: string | null; form: MedicineForm | null }) => {
    if (!req) return
    setBusy(`search:${m.name}`)
    setActionError(null)
    try {
      const res = await createMedicineRequest({
        source: 'text', client_id: newClientId(), medicine_name: m.name, strength: m.strength ?? undefined, form: m.form ?? undefined,
        lat: req.lat, lng: req.lng, location_mode: mode ?? 'islamabad', alternatives_ok: req.alternatives_ok,
      })
      navigate(`/milgayi/${res.request.id}`, { state: { create: res } })
    } catch (e) {
      setActionError(errorKey(e))
    } finally {
      setBusy(null)
    }
  }, [mode, navigate, req])

  if (!id) return null
  if (!req) {
    return (
      <div className="flex min-h-full flex-col bg-bg">
        <AppHeader />
        <main className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center gap-4 px-4 py-10">
          {loading && !error ? (
            <Spinner className="size-10 text-teal-600" />
          ) : (
            <EmptyState icon={Pill} title={t('milgayi.errLoad')}>
              <Link to="/milgayi" className="mt-2 inline-flex min-h-12 items-center rounded-2xl bg-white px-4 font-semibold text-ink ring-1 ring-slate-200">
                {t('milgayi.newSearch')}
              </Link>
            </EmptyState>
          )}
        </main>
      </div>
    )
  }

  const point = { lat: req.lat, lng: req.lng }
  const asked = replies.length
  const title = medicineTitle(req)
  const statusTone = req.status === 'reserved' || req.status === 'fulfilled' ? 'good' : req.status === 'no_stock' ? 'warn' : active ? 'live' : 'closed'

  return (
    <div className="flex min-h-full flex-col bg-bg">
      <AppHeader />
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-4 px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-3">
        <Link to="/milgayi" className="inline-flex min-h-11 items-center gap-1.5 self-start rounded-xl px-1 text-base font-semibold" style={{ color: MED.color }}>
          <ArrowLeft className="size-5 rtl:rotate-180" aria-hidden /> {t('milgayi.back')}
        </Link>

        {/* what was asked */}
        <section className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <div className="flex items-start gap-3">
            <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl" style={{ background: MED.soft, color: MED.color }} aria-hidden>
              <Pill className="size-7" />
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="font-latin text-2xl font-black leading-tight text-ink">{title}</h1>
              <p className="text-sm text-slate-600">
                {[formLabel(req.form, lang), req.quantity ? (req.quantity === 1 ? t('milgayi.packsOne') : t('milgayi.packsN', { n: req.quantity })) : null, timeAgo(req.created_at)].filter(Boolean).join(' · ')}
              </p>
            </div>
            {req.ai_read && <AiLabel className="shrink-0" />}
          </div>
          {req.matched && (
            <p className="mt-2 flex items-start gap-1.5 text-sm text-slate-600">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-safe" aria-hidden />
              <span>
                {t('milgayi.matched')}: <bdi className="font-latin font-semibold text-ink">{[req.matched.salt, req.matched.strength].filter(Boolean).join(' ')}</bdi>
                {req.matched.typical_price_rs != null && <> · {t('milgayi.typical', { p: req.matched.typical_price_rs })}</>}
              </span>
            </p>
          )}
          {req.heard && req.source === 'voice' && <p className="mt-1 text-sm text-slate-500">{t('milgayi.heard', { t: req.heard })}</p>}
        </section>

        {actionError && (
          <div role="alert" className="flex items-center gap-2 rounded-2xl bg-amber-50 p-3 text-amber-900 ring-1 ring-amber-200">
            <TriangleAlert className="size-5 shrink-0" aria-hidden />
            <p className="min-w-0 flex-1 text-base font-semibold">{t(actionError)}</p>
            <button type="button" aria-label={t('common.close')} onClick={() => setActionError(null)} className="inline-flex size-11 items-center justify-center rounded-full">
              <X className="size-5" />
            </button>
          </div>
        )}

        {/* status */}
        <section
          aria-live="polite"
          className={clsx(
            'rounded-3xl p-4 ring-1',
            statusTone === 'good' && 'bg-safe-soft ring-safe/40 text-green-900',
            statusTone === 'warn' && 'bg-amber-50 ring-amber-200 text-amber-900',
            statusTone === 'live' && 'bg-white ring-slate-200 text-ink shadow-sm',
            statusTone === 'closed' && 'bg-slate-100 ring-slate-200 text-slate-600',
          )}
        >
          <div className="flex items-center gap-3">
            {statusTone === 'live' && (
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full" style={{ background: MED.soft, color: MED.color }} aria-hidden>
                <Radar className="size-6" />
              </span>
            )}
            {statusTone === 'good' && <CheckCircle2 className="size-9 shrink-0 text-safe" aria-hidden />}
            {statusTone === 'warn' && <Store className="size-9 shrink-0" aria-hidden />}
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-lg font-bold">
                {t(STATUS_KEY[req.status])}
                {statusTone === 'live' && <span className="mg-searching" style={{ color: MED.color }} aria-hidden><span /><span /><span /></span>}
              </p>
              <p className="text-sm opacity-90">
                {asked === 1 ? t('milgayi.askedOne') : t('milgayi.asked', { n: asked })}
                {asked > 0 && ` · ${t('milgayi.replied', { n: repliedCount })}`}
                {` · ${t('milgayi.withinKm', { km: kmText(req.radius_m) })}`}
              </p>
            </div>
            {live && active && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-safe-soft px-2 py-0.5 text-xs font-bold text-green-800">
                <span className="size-2 rounded-full bg-safe" aria-hidden /> {t('milgayi.live')}
              </span>
            )}
          </div>
          {req.status === 'no_stock' && <p className="mt-2 text-base">{t('milgayi.notFoundBody')}</p>}
          {widenLeft != null && widenLeft > 0 && !hasAvailable && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
              <p className="min-w-0 flex-1 text-sm text-slate-600">{t('milgayi.widenIn', { t: mmss(widenLeft) })}</p>
              <button
                type="button"
                onClick={() => { void act('widen', () => widenRequest(id)) }}
                disabled={busy === 'widen'}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-xl px-3 text-sm font-semibold ring-1 disabled:opacity-50"
                style={{ color: MED.color, borderColor: MED.color }}
              >
                <Radar className="size-4" aria-hidden /> {t('milgayi.widenNow')}
              </button>
            </div>
          )}
        </section>

        {held && (
          <HoldCard
            resv={held}
            from={point}
            busy={busy === 'pickup' || busy === 'cancel_hold'}
            onPickup={() => { void act('pickup', () => markPickedUp(held.id)) }}
            onCancel={() => { if (window.confirm(t('milgayi.cancelHoldConfirm'))) void act('cancel_hold', () => cancelReservation(held.id)) }}
          />
        )}

        {/* live replies map */}
        <ReplyMap
          center={point}
          radiusM={req.radius_m}
          replies={replies}
          selectedId={selected}
          onSelect={setSelected}
          priceLabel={(p) => t('milgayi.priceRs', { p })}
        />
        <p className="-mt-2 flex items-center gap-1.5 text-xs text-slate-500">
          <MapPin className="size-3.5" aria-hidden /> {t('milgayi.you')} · {mode === 'my_location' ? t('milgayi.nearMe') : t('milgayi.nearDemo')}
        </p>

        {/* replies */}
        <section>
          {replies.length === 0 ? (
            <p className="rounded-2xl bg-white p-4 text-center text-base text-slate-500 ring-1 ring-slate-200">{active ? t('milgayi.noReplies') : t(STATUS_KEY[req.status])}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {replies.map((r) => (
                <ReplyRow
                  key={r.id}
                  r={r}
                  fresh={fresh.has(r.id)}
                  selected={selected === r.id}
                  onSelect={() => setSelected(r.id)}
                  canReserve={active && !held}
                  reserving={busy === `reserve:${r.id}`}
                  onReserve={() => { void act(`reserve:${r.id}`, () => reserveReply(id, r.id)) }}
                  onSearch={(i) => { void searchFor({ name: i.brand, strength: i.strength, form: i.form }) }}
                />
              ))}
            </ul>
          )}
        </section>

        {/* other medicines read from the same prescription */}
        {(bundle?.other_medicines?.length ?? 0) > 0 && (
          <section className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
            <h2 className="mb-2 flex items-center gap-2 text-base font-bold text-ink">{t('milgayi.alsoOnRx')} <AiLabel /></h2>
            <ul className="flex flex-col gap-2">
              {bundle!.other_medicines!.map((m, i) => (
                <li key={`${m.name}-${i}`} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 break-words text-base font-semibold text-ink">
                    <bdi className="font-latin">{m.matched ? itemName(m.matched) : [m.name, m.strength].filter(Boolean).join(' ')}</bdi>
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Search}
                    loading={busy === `search:${m.matched?.brand ?? m.name}`}
                    onClick={() => { void searchFor({ name: m.matched?.brand ?? m.name, strength: m.matched?.strength ?? m.strength, form: m.matched?.form ?? m.form }) }}
                  >
                    {t('milgayi.searchThis')}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* same-salt alternatives (code: same salt_key only) */}
        {req.matched && req.status !== 'fulfilled' && req.status !== 'cancelled' && (
          <section className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
            {!alts ? (
              <Button variant="secondary" className="w-full" onClick={() => { void loadAlts() }} loading={altsLoading}>
                {t('milgayi.altShow')}
              </Button>
            ) : (
              <>
                <h2 className="text-base font-bold text-ink">{t('milgayi.altTitle')}</h2>
                <p className="mt-2 flex items-start gap-2 rounded-xl bg-amber-50 p-2.5 text-sm font-semibold text-amber-900 ring-1 ring-amber-200">
                  <ShieldAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
                  {lang === 'ur' ? (alts.disclaimer_ur || t('milgayi.disclaimer')) : (alts.disclaimer_en || t('milgayi.disclaimer'))}
                </p>
                {alts.items.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-500">{t('milgayi.altNone')}</p>
                ) : (
                  <ul className="mt-2 flex flex-col gap-2">
                    {alts.items.map((a) => (
                      <li key={a.id} className="flex items-center gap-2 rounded-2xl bg-slate-50 p-2.5 ring-1 ring-slate-200">
                        <span className="min-w-0 flex-1">
                          <span className="block break-words text-base font-bold text-ink"><bdi className="font-latin">{itemName(a)}</bdi></span>
                          <span className="block break-words text-sm text-slate-500">
                            <bdi className="font-latin">{[a.salt, a.strength].filter(Boolean).join(' ')}</bdi>
                            {a.typical_price_rs != null && <> · ~{t('milgayi.priceRs', { p: a.typical_price_rs })}</>}
                          </span>
                        </span>
                        <Button size="sm" variant="secondary" icon={Search} loading={busy === `search:${a.brand}`} onClick={() => { void searchFor({ name: a.brand, strength: a.strength, form: a.form }) }}>
                          {t('milgayi.searchThis')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </section>
        )}

        <div className="flex flex-col items-center gap-2 pt-2">
          <Link to="/milgayi" className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-white px-5 font-semibold text-ink shadow-sm ring-1 ring-slate-200">
            <Search className="size-5" aria-hidden /> {t('milgayi.newSearch')}
          </Link>
          {active && req.is_mine && (
            <button
              type="button"
              onClick={() => { if (window.confirm(t('milgayi.cancelConfirm'))) void act('cancel', () => cancelMedicineRequest(id)) }}
              disabled={busy === 'cancel'}
              className="min-h-11 rounded-xl px-3 text-sm font-semibold text-slate-500 underline-offset-4 hover:underline disabled:opacity-50"
            >
              {t('milgayi.cancelRequest')}
            </button>
          )}
        </div>
      </main>
    </div>
  )
}
