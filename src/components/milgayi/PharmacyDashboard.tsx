// Mobile-first pharmacy view inside the responder dashboard (docs/CONTRACT-PUKAAR.md §6.2, §6.3, §8.6). Owner: W9.
// One card per medicine request broadcast to this pharmacy: one tap "Yes · Rs 850" (catalogue price prefilled, editable),
// "No", or "Other brand" (same-salt brands only, from the catalogue, or typed). Held reservations stay on top with a
// live 2-hour countdown and "Picked up". New broadcasts chime (chime('new'), W6 alarm module) from realtime on
// pharmacy_replies (RLS: own orgs) with a 20 s poll as the safety net. Requester initial only, never a phone.
import clsx from 'clsx'
import { ArrowLeftRight, Check, ChevronDown, ChevronUp, FileImage, PackageCheck, Pill, Volume2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useCountdown } from '../../hooks/useCountdown'
import {
  cancelReservation, markPickedUp, medicineAlternatives, pharmacyQueue, replyToRequest, type QueueItemX, type ReplyViewX,
  type ReservationViewX,
} from '../../lib/api/milgayi'
import { MODULE_META } from '../../lib/categories'
import type { CatalogItem } from '../../lib/contract'
import { loadNamespaces, useI18n } from '../../lib/i18n'
import { fmtPk } from '../../lib/time'
import type { Organization } from '../../lib/types'
import { chime, useAlarmUnlocked } from '../alarm'
import { AiLabel, Button, Spinner, useTimeAgo } from '../ui'
import { ACTIVE_STATUSES, errorKey, formLabel, iso, itemName, kmText, medicineTitle } from './shared'
import { supabase } from '../../lib/supabase'
import './milgayi.css'

const MED = MODULE_META.medicine
const POLL_MS = 20000
const PANEL_KEY = 'pukaar.milgayi.panel'

function readOpen(): boolean {
  try { return localStorage.getItem(PANEL_KEY) !== '0' } catch { return true }
}

function HeldBox({ resv, label, onPickup, onCancel, busy }: {
  resv: ReservationViewX; label: string; onPickup: () => void; onCancel: () => void; busy: string | null
}) {
  const { t, lang } = useI18n()
  const cd = useCountdown(resv.held_until)
  return (
    <div className="mt-3 rounded-2xl bg-safe-soft p-3 ring-1 ring-safe/40">
      <p className="flex items-center gap-2 text-base font-black text-green-900">
        <PackageCheck className="size-6 shrink-0" aria-hidden /> {t('milgayi.pReserved')}
      </p>
      <p className="mt-0.5 text-sm text-green-900">
        {t('milgayi.pReservedFor', { label: iso(label) })} · <bdi>{resv.org_name}</bdi>
        {resv.price_rs != null && <> · {t('milgayi.priceRs', { p: resv.price_rs })}</>}
      </p>
      <p className="text-sm text-green-900">
        {t('milgayi.heldUntil', { time: fmtPk(resv.held_until, lang) })}
        {!cd.expired && cd.label && <> · <span className="font-bold">{t('milgayi.heldLeft', { left: cd.label })}</span></>}
      </p>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <Button variant="success" onClick={onPickup} loading={busy === 'pickup'}>{t('milgayi.pPickedUp')}</Button>
        <Button variant="secondary" onClick={onCancel} disabled={busy !== null}>{t('milgayi.pCancelHold')}</Button>
      </div>
    </div>
  )
}

function QueueCard({ item, onChanged, fresh }: { item: QueueItemX; onChanged: () => void; fresh: boolean }) {
  const { t, lang } = useI18n()
  const timeAgo = useTimeAgo()
  const replies = useMemo(() => item.my_replies?.length ? item.my_replies : item.my_reply ? [item.my_reply] : [], [item])
  const [orgId, setOrgId] = useState(item.my_reply?.org_id ?? replies[0]?.org_id ?? '')
  const reply: ReplyViewX | null = replies.find((r) => r.org_id === orgId) ?? item.my_reply
  const typical = item.matched?.typical_price_rs ?? null
  const [editing, setEditing] = useState(!reply || reply.status === 'pending')
  const [panel, setPanel] = useState<'none' | 'price' | 'alt'>('none')
  const [price, setPrice] = useState(String(reply?.price_rs ?? typical ?? ''))
  const [alts, setAlts] = useState<CatalogItem[] | null>(null)
  const [altPick, setAltPick] = useState<CatalogItem | null>(null)
  const [altText, setAltText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const closed = !ACTIVE_STATUSES.includes(item.status) && item.status !== 'reserved'
  const held = item.reservation?.status === 'held' ? item.reservation : null

  useEffect(() => { if (reply && reply.status !== 'pending') setEditing(false) }, [reply])

  const send = async (status: 'available' | 'unavailable' | 'alternative', extra: { price_rs?: number; alt_catalog_id?: string; alt_text?: string } = {}) => {
    if (!orgId) return
    setBusy(status)
    setErr(null)
    try {
      await replyToRequest({ request_id: item.id, org_id: orgId, status, ...extra })
      setPanel('none')
      setEditing(false)
      onChanged()
    } catch (e) {
      setErr(errorKey(e))
      onChanged() // the request may have closed or been reserved meanwhile: show the current state
    } finally {
      setBusy(null)
    }
  }
  const priceNum = (() => { const n = Math.round(Number(price)); return Number.isFinite(n) && n >= 1 ? n : undefined })()

  const openAlt = async () => {
    setPanel('alt')
    if (alts) return
    try { setAlts((await medicineAlternatives(item.id)).items) } catch { setAlts([]) }
  }

  const holdAction = async (key: 'pickup' | 'cancel', fn: () => Promise<unknown>) => {
    setBusy(key)
    setErr(null)
    try { await fn(); onChanged() } catch (e) { setErr(errorKey(e)) } finally { setBusy(null) }
  }

  const replied = reply && reply.status !== 'pending'
  return (
    <li
      className={clsx(
        'rounded-3xl bg-white p-3 shadow-sm ring-1 ring-slate-200',
        !replied && !closed && 'border-s-4',
        closed && 'opacity-70',
        fresh && 'mg-fresh',
      )}
      style={!replied && !closed ? { borderInlineStartColor: MED.color } : undefined}
    >
      {/* what is asked */}
      <div className="flex items-start gap-3">
        <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-2xl" style={{ background: MED.soft, color: MED.color }} aria-hidden>
          <Pill className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="break-words text-xl font-black leading-tight text-ink"><bdi className="font-latin">{medicineTitle(item)}</bdi></p>
          <p className="text-sm text-slate-600">
            {[
              formLabel(item.form, lang),
              item.quantity ? (item.quantity === 1 ? t('milgayi.packsOne') : t('milgayi.packsN', { n: item.quantity })) : null,
              item.matched ? [item.matched.salt, item.matched.strength].filter(Boolean).join(' ') : null,
            ].filter(Boolean).join(' · ')}
          </p>
          <p className="mt-0.5 text-sm text-slate-500">
            {t('milgayi.pPatient', { label: iso(item.requester_label) })} · {t('milgayi.km', { d: kmText(item.distance_m) })} · {timeAgo(item.created_at)}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {item.has_prescription && (
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
                <FileImage className="size-3.5" aria-hidden /> {t('milgayi.pRx')}
              </span>
            )}
            <span className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
              {item.alternatives_ok ? t('milgayi.pAltOk') : t('milgayi.pNoAlt')}
            </span>
            {item.ai_read && <AiLabel />}
            {closed && <span className="inline-flex items-center rounded-full bg-slate-200 px-2 py-0.5 text-xs font-bold text-slate-700">{t('milgayi.pClosed')}</span>}
          </div>
        </div>
      </div>

      {/* reply as (one owner, several pharmacies) */}
      {replies.length > 1 && !closed && (
        <label className="mt-2 flex items-center gap-2 text-sm text-slate-600">
          <span className="shrink-0">{t('milgayi.pReplyAs')}</span>
          <select
            value={orgId}
            onChange={(e) => setOrgId(e.target.value)}
            className="min-h-11 min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-2 text-sm font-semibold text-ink"
          >
            {replies.map((r) => (
              <option key={r.org_id} value={r.org_id}>{r.org_name} · {t('milgayi.km', { d: kmText(r.distance_m) })}</option>
            ))}
          </select>
        </label>
      )}

      {held && (
        <HeldBox
          resv={held}
          label={item.requester_label}
          busy={busy}
          onPickup={() => { void holdAction('pickup', () => markPickedUp(held.id)) }}
          onCancel={() => { void holdAction('cancel', () => cancelReservation(held.id)) }}
        />
      )}

      {/* reply */}
      {!closed && !held && (
        replied && !editing ? (
          <div className="mt-3 flex items-center gap-2 rounded-2xl bg-slate-50 p-2.5 ring-1 ring-slate-200">
            {reply!.status === 'available' ? <Check className="size-5 shrink-0 text-safe" aria-hidden /> : reply!.status === 'alternative' ? <ArrowLeftRight className="size-5 shrink-0 text-amber-700" aria-hidden /> : <X className="size-5 shrink-0 text-slate-400" aria-hidden />}
            <p className="min-w-0 flex-1 text-sm font-semibold text-ink">
              {reply!.status === 'available'
                ? t('milgayi.pSaidHave', { price: reply!.price_rs != null ? ` · ${t('milgayi.priceRs', { p: reply!.price_rs })}` : '' })
                : reply!.status === 'alternative'
                  ? t('milgayi.pSaidAlt', { alt: iso(reply!.alternative ? itemName(reply!.alternative) : reply!.alt_text) })
                  : t('milgayi.pSaidNo')}
            </p>
            <button type="button" onClick={() => { setEditing(true); setPanel('none') }} className="min-h-11 shrink-0 rounded-xl bg-white px-3 text-sm font-semibold text-ink ring-1 ring-slate-300">
              {t('milgayi.pChange')}
            </button>
          </div>
        ) : (
          <div className="mt-3">
            {panel === 'none' && (
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="success"
                  size="lg"
                  className="col-span-2"
                  icon={Check}
                  loading={busy === 'available'}
                  onClick={() => { if (priceNum != null) void send('available', { price_rs: priceNum }); else setPanel('price') }}
                >
                  {priceNum != null ? t('milgayi.pHavePrice', { p: priceNum }) : t('milgayi.pHave')}
                </Button>
                <Button variant="secondary" size="lg" icon={X} loading={busy === 'unavailable'} onClick={() => { void send('unavailable') }}>
                  {t('milgayi.pNo')}
                </Button>
                <Button variant="secondary" size="lg" icon={ArrowLeftRight} onClick={() => { void openAlt() }}>
                  {t('milgayi.pAlt')}
                </Button>
                <button type="button" onClick={() => setPanel('price')} className="col-span-2 min-h-11 rounded-xl text-sm font-semibold underline-offset-4 hover:underline" style={{ color: MED.color }}>
                  {t('milgayi.pPrice')}: {priceNum != null ? t('milgayi.priceRs', { p: priceNum }) : '—'} ✎
                </button>
              </div>
            )}

            {panel === 'price' && (
              <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (priceNum != null) void send('available', { price_rs: priceNum }) }}>
                <label className="min-w-0 flex-1">
                  <span className="mb-1 block text-sm font-semibold text-slate-600">{t('milgayi.pPriceLabel')}</span>
                  <input
                    autoFocus
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={price}
                    onChange={(e) => setPrice(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                    className="font-latin min-h-14 w-full rounded-2xl border border-slate-300 bg-white px-4 text-2xl font-bold text-ink"
                  />
                </label>
                <Button type="submit" variant="success" size="lg" icon={Check} disabled={priceNum == null} loading={busy === 'available'}>{t('milgayi.pSend')}</Button>
                <Button type="button" variant="ghost" onClick={() => setPanel('none')}>{t('milgayi.pCancel')}</Button>
              </form>
            )}

            {panel === 'alt' && (
              <div className="rounded-2xl bg-amber-50 p-3 ring-1 ring-amber-200">
                <p className="mb-2 text-sm font-semibold text-amber-900">{t('milgayi.pAltPick')}</p>
                {alts === null ? (
                  <Spinner className="size-5 text-amber-700" />
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {alts.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => { setAltPick(a); setAltText(''); if (a.typical_price_rs != null) setPrice(String(a.typical_price_rs)) }}
                        className={clsx('font-latin min-h-11 rounded-xl px-3 text-sm font-bold ring-1', altPick?.id === a.id ? 'bg-amber-600 text-white ring-amber-600' : 'bg-white text-ink ring-amber-300')}
                      >
                        {a.brand}
                      </button>
                    ))}
                  </div>
                )}
                <label className="mt-2 block">
                  <span className="mb-1 block text-sm text-amber-900">{t('milgayi.pAltOther')}</span>
                  <input
                    value={altText}
                    onChange={(e) => { setAltText(e.target.value.slice(0, 120)); if (e.target.value) setAltPick(null) }}
                    className="min-h-12 w-full rounded-xl border border-amber-300 bg-white px-3 text-base text-ink"
                  />
                </label>
                <label className="mt-2 block">
                  <span className="mb-1 block text-sm text-amber-900">{t('milgayi.pPriceLabel')}</span>
                  <input
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={price}
                    onChange={(e) => setPrice(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                    className="font-latin min-h-12 w-full rounded-xl border border-amber-300 bg-white px-3 text-lg font-bold text-ink"
                  />
                </label>
                <div className="mt-3 flex gap-2">
                  <Button
                    className="flex-1"
                    icon={Check}
                    disabled={!altPick && !altText.trim()}
                    loading={busy === 'alternative'}
                    onClick={() => { void send('alternative', { alt_catalog_id: altPick?.id, alt_text: altPick ? undefined : altText.trim(), price_rs: priceNum }) }}
                  >
                    {t('milgayi.pSend')}
                  </Button>
                  <Button variant="ghost" onClick={() => setPanel('none')}>{t('milgayi.pCancel')}</Button>
                </div>
              </div>
            )}
          </div>
        )
      )}
      {err && <p role="alert" className="mt-2 text-sm font-semibold text-amber-800">{t(err)}</p>}
    </li>
  )
}

export function PharmacyDashboard(p: { orgs: Organization[] }) {
  const { t } = useI18n()
  const orgIds = useMemo(() => p.orgs.map((o) => o.id).sort(), [p.orgs])
  const key = orgIds.join(',')
  const [queue, setQueue] = useState<QueueItemX[] | null>(null)
  const [error, setError] = useState(false)
  const [open, setOpen] = useState(readOpen)
  const [showReplied, setShowReplied] = useState(false)
  const [fresh, setFresh] = useState<Set<string>>(new Set())
  const unlocked = useAlarmUnlocked()
  const seenReplies = useRef<Set<string> | null>(null)
  const seenHolds = useRef<Set<string> | null>(null)
  const inflight = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // the dashboard page preloads this namespace; load it here too in case the panel is mounted elsewhere
  useEffect(() => { void loadNamespaces('milgayi').catch(() => undefined) }, [])

  const load = useCallback(async () => {
    if (!key || inflight.current) return
    inflight.current = true
    try {
      const q = await pharmacyQueue(key.split(','))
      setQueue(q)
      setError(false)
      // chime on each new broadcast (reply row) and on each new hold; not on the first load
      const replyIds = new Set(q.flatMap((i) => (i.my_replies ?? (i.my_reply ? [i.my_reply] : [])).map((r) => r.id)))
      const holdIds = new Set(q.filter((i) => i.reservation?.status === 'held').map((i) => i.reservation!.id))
      if (seenReplies.current && seenHolds.current) {
        const newReq = q.filter((i) => (i.my_replies ?? []).some((r) => !seenReplies.current!.has(r.id))).map((i) => i.id)
        const newHold = [...holdIds].some((h) => !seenHolds.current!.has(h))
        if (newReq.length) chime('new')
        else if (newHold) chime('info')
        if (newReq.length || newHold) setFresh(new Set([...newReq, ...q.filter((i) => i.reservation && holdIds.has(i.reservation.id) && !seenHolds.current!.has(i.reservation.id)).map((i) => i.id)]))
      }
      seenReplies.current = replyIds
      seenHolds.current = holdIds
    } catch {
      setError(true)
    } finally {
      inflight.current = false
    }
  }, [key])

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => { void load() }, 300)
  }, [load])

  useEffect(() => {
    seenReplies.current = null
    seenHolds.current = null
    void load()
  }, [load])

  useEffect(() => {
    if (!key) return
    const filter = `org_id=in.(${key})`
    const channel = supabase
      .channel(`milgayi-pharmacy-${key.slice(0, 80)}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'pharmacy_replies', filter }, schedule)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'pharmacy_replies', filter }, schedule)
      .subscribe()
    const iv = setInterval(() => { if (document.visibilityState === 'visible') void load() }, POLL_MS)
    const onVis = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      if (timer.current) clearTimeout(timer.current)
      clearInterval(iv)
      document.removeEventListener('visibilitychange', onVis)
      void supabase.removeChannel(channel)
    }
  }, [key, load, schedule])

  useEffect(() => {
    if (!fresh.size) return
    const tm = setTimeout(() => setFresh(new Set()), 2500)
    return () => clearTimeout(tm)
  }, [fresh])

  const toggle = () => {
    const next = !open
    setOpen(next)
    try { localStorage.setItem(PANEL_KEY, next ? '1' : '0') } catch { /* storage unavailable */ }
  }

  const items = queue ?? []
  const holds = items.filter((i) => i.reservation?.status === 'held')
  const waiting = items.filter((i) => !holds.includes(i) && i.my_reply?.status === 'pending' && ACTIVE_STATUSES.includes(i.status))
  const others = items.filter((i) => !holds.includes(i) && !waiting.includes(i))

  return (
    <section className="border-b border-slate-200 bg-bg" aria-label={t('milgayi.pTitle')}>
      <button type="button" onClick={toggle} aria-expanded={open} className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-start">
        <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-2xl" style={{ background: MED.soft, color: MED.color }} aria-hidden>
          <Pill className="size-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-base font-black text-ink">{t('milgayi.pTitle')}</span>
          <span className="block truncate text-sm text-slate-500">{t('milgayi.pSub')}</span>
        </span>
        {waiting.length > 0 && (
          <span className="shrink-0 rounded-full px-2.5 py-1 text-sm font-bold text-white" style={{ background: MED.color }}>
            {t('milgayi.pWaiting', { n: waiting.length })}
          </span>
        )}
        {open ? <ChevronUp className="size-5 shrink-0 text-slate-500" aria-hidden /> : <ChevronDown className="size-5 shrink-0 text-slate-500" aria-hidden />}
      </button>

      {open && (
        <div className="max-h-[70dvh] overflow-y-auto px-3 pb-3">
          {queue === null && !error && <div className="flex justify-center py-6"><Spinner className="size-7 text-teal-600" /></div>}
          {error && queue === null && (
            <div className="flex items-center justify-between gap-2 rounded-2xl bg-white p-3 text-sm text-slate-600 ring-1 ring-slate-200">
              <span>{t('milgayi.pLoadError')}</span>
              <Button size="sm" variant="secondary" onClick={() => { void load() }}>{t('milgayi.retry')}</Button>
            </div>
          )}
          {queue !== null && items.length === 0 && (
            <p className="rounded-2xl bg-white p-4 text-center text-base text-slate-500 ring-1 ring-slate-200">{t('milgayi.pEmpty')}</p>
          )}
          {(holds.length > 0 || waiting.length > 0) && (
            <ul className="grid gap-3 lg:grid-cols-2">
              {[...holds, ...waiting].map((i) => <QueueCard key={i.id} item={i} onChanged={() => { void load() }} fresh={fresh.has(i.id)} />)}
            </ul>
          )}
          {others.length > 0 && (
            <div className="mt-3">
              <button type="button" onClick={() => setShowReplied((v) => !v)} className="flex min-h-11 items-center gap-1.5 text-sm font-bold text-slate-600">
                {showReplied ? <ChevronUp className="size-4" aria-hidden /> : <ChevronDown className="size-4" aria-hidden />}
                {t('milgayi.pRepliedTitle')} ({others.length})
              </button>
              {showReplied && (
                <ul className="mt-2 grid gap-3 lg:grid-cols-2">
                  {others.slice(0, 20).map((i) => <QueueCard key={i.id} item={i} onChanged={() => { void load() }} fresh={false} />)}
                </ul>
              )}
            </div>
          )}
          {/* below the cards: the first tap unlocks audio and removes this line, so nothing above it moves */}
          {!unlocked && (
            <p className="mt-3 flex items-center gap-2 rounded-xl bg-white px-3 py-2 text-sm text-slate-600 ring-1 ring-slate-200">
              <Volume2 className="size-4 shrink-0" aria-hidden /> {t('milgayi.pSoundHint')}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
