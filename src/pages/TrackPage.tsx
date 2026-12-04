// /track/:token — public live SOS tracking page: no sign-in, website router (docs/CONTRACT-PUKAAR.md §3.3, §6.1). Owner: W7.
// Reads public.track_session(token) as anon (status, times, last point + last 50 trail points while active, first-name
// initial — never a phone, user id or transcript) and refreshes every 10 s while the SOS is active. Times in PKT.
import clsx from 'clsx'
import L from 'leaflet'
import { Clock, MapPin, RefreshCw, ShieldCheck, Siren, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CircleMarker, Polyline, useMap } from 'react-leaflet'
import { useParams } from 'react-router-dom'
import { BaseMap, InvalidateOnResize } from '../components/leaflet/BaseMap'
import { EmergencyCallButtons } from '../components/sos/EmergencyCallButtons'
import { SOS_RED } from '../components/sos/meta'
import '../components/sos/sos.css'
import { Spinner, useTimeAgo } from '../components/ui'
import { osmLink } from '../lib/emergency'
import { useI18n } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import { fmtPk } from '../lib/time'

interface TrackPoint { lat: number; lng: number; accuracy_m: number | null; at: string }
interface TrackData {
  ok: true
  status: 'monitoring' | 'alerted' | 'safe' | 'cancelled' | 'resolved'
  active: boolean
  alerted: boolean
  started_at: string
  alerted_at: string | null
  ended_at: string | null
  initial: string | null
  silent: boolean
  demo: boolean
  last: TrackPoint | null
  trail: TrackPoint[]
  expires_at: string
  updated_at: string
}
type LoadState = 'loading' | 'ok' | 'not_found' | 'expired' | 'revoked' | 'error'

const REFRESH_MS = 10_000
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/

function FitTrail({ points }: { points: TrackPoint[] }) {
  const map = useMap()
  const fitted = useRef(false)
  const lastKey = useRef('')
  useEffect(() => {
    if (!points.length) return
    const last = points[points.length - 1]
    const key = `${last.lat.toFixed(5)},${last.lng.toFixed(5)}`
    if (!fitted.current) {
      fitted.current = true
      lastKey.current = key
      if (points.length === 1) map.setView([last.lat, last.lng], 16)
      else map.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng] as [number, number])), { padding: [32, 32], maxZoom: 17 })
      return
    }
    if (key !== lastKey.current) {
      lastKey.current = key
      map.panTo([last.lat, last.lng])
    }
  }, [points, map])
  return null
}

export default function TrackPage() {
  const { token = '' } = useParams()
  const { t, lang } = useI18n()
  const ago = useTimeAgo()
  const [data, setData] = useState<TrackData | null>(null)
  const [state, setState] = useState<LoadState>(() => (TOKEN_RE.test(token) ? 'loading' : 'not_found'))
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async () => {
    if (!TOKEN_RE.test(token)) { setState('not_found'); return }
    setRefreshing(true)
    try {
      const { data: res, error } = await supabase.rpc('track_session', { p_token: token })
      if (error) { setState((s) => (s === 'ok' ? s : 'error')); return }
      const r = res as (TrackData | { ok: false; reason: string }) | null
      if (!r) { setState('not_found'); return }
      if (r.ok) { setData(r); setState('ok'); return }
      setState(r.reason === 'expired' ? 'expired' : r.reason === 'revoked' ? 'revoked' : 'not_found')
    } catch {
      setState((s) => (s === 'ok' ? s : 'error'))
    } finally {
      setRefreshing(false)
    }
  }, [token])

  useEffect(() => { void load() }, [load])

  // live refresh while the SOS is active and the page is visible
  const active = data?.active ?? false
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => { if (document.visibilityState === 'visible') void load() }, REFRESH_MS)
    const onVis = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', onVis)
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVis) }
  }, [active, load])

  const points = useMemo<TrackPoint[]>(() => {
    if (!data) return []
    const tr = Array.isArray(data.trail) ? data.trail.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)) : []
    if (data.last && (!tr.length || tr[tr.length - 1].at !== data.last.at)) tr.push(data.last)
    return tr
  }, [data])
  const last = points.length ? points[points.length - 1] : null

  useEffect(() => {
    document.title = `${t('sos.trackPageTitle')} — Pukaar`
  }, [t])

  return (
    <div className="sos-screen min-h-dvh bg-bg text-ink">
      <header className="sticky top-0 z-10 border-b border-line bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-2xl items-center gap-2 px-4 py-3">
          <span className="inline-flex size-10 items-center justify-center rounded-full text-white" style={{ background: SOS_RED }}><Siren className="size-5" aria-hidden /></span>
          <div className="min-w-0 flex-1">
            <p className="font-latin text-sm font-black tracking-wide text-brand-700">Pukaar</p>
            <h1 className="truncate text-lg font-black leading-tight">{t('sos.trackPageTitle')}</h1>
          </div>
          {state === 'ok' && (
            <button type="button" onClick={() => { void load() }} aria-label={t('sos.refresh')}
              className="inline-flex size-11 items-center justify-center rounded-full bg-white ring-1 ring-slate-200 active:bg-slate-100">
              <RefreshCw className={clsx('size-5', refreshing && 'animate-spin')} aria-hidden />
            </button>
          )}
        </div>
      </header>

      <main className="mx-auto flex max-w-2xl flex-col gap-4 px-4 py-4">
        {state === 'loading' ? (
          <div className="flex justify-center py-16 text-brand-700"><Spinner className="size-10" /></div>
        ) : state !== 'ok' || !data ? (
          <section className="flex flex-col items-center gap-3 rounded-3xl bg-white p-6 text-center shadow-card ring-1 ring-line" role="alert">
            <span className="inline-flex size-16 items-center justify-center rounded-full bg-amber-100 text-amber-700"><TriangleAlert className="size-8" aria-hidden /></span>
            <h2 className="text-xl font-black">
              {state === 'expired' ? t('sos.trackExpired') : state === 'revoked' ? t('sos.trackRevoked') : state === 'error' ? t('sos.trackError') : t('sos.trackNotFound')}
            </h2>
            <p className="text-base text-slate-600">{t('sos.trackCallHint')}</p>
            {state === 'error' && (
              <button type="button" onClick={() => { setState('loading'); void load() }}
                className="min-h-12 rounded-2xl bg-brand-700 px-5 font-bold text-white">{t('sos.retry')}</button>
            )}
          </section>
        ) : (
          <>
            <section
              className={clsx('rounded-3xl bg-white p-4 shadow-card ring-2', data.active ? 'ring-red-200' : 'ring-green-200')}
              role="status" aria-live="polite"
            >
              <div className="flex items-center gap-3">
                <span className={clsx('inline-flex size-12 shrink-0 items-center justify-center rounded-full text-white', data.active ? '' : 'bg-green-600')}
                  style={data.active ? { background: SOS_RED } : undefined}>
                  {data.active ? <Siren className="size-6" aria-hidden /> : <ShieldCheck className="size-6" aria-hidden />}
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className={clsx('text-xl font-black leading-tight', data.active ? 'text-red-700' : 'text-green-700')}>
                    {data.active ? (data.alerted ? t('sos.trackActiveAlerted') : t('sos.trackActive')) : data.status === 'resolved' ? t('sos.trackResolved') : t('sos.trackEnded')}
                  </h2>
                  <p className="text-sm text-slate-600">
                    {data.initial ? t('sos.trackPerson', { i: data.initial }) : t('sos.trackPersonAnon')}
                  </p>
                </div>
              </div>
              <dl className="mt-3 grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                <div className="flex items-center gap-2"><Clock className="size-4 text-slate-500" aria-hidden />
                  <dt className="text-slate-500">{t('sos.trackStarted')}</dt><dd className="font-semibold">{fmtPk(data.started_at, lang, { date: true })}</dd></div>
                {data.alerted_at && (
                  <div className="flex items-center gap-2"><Siren className="size-4 text-red-600" aria-hidden />
                    <dt className="text-slate-500">{t('sos.trackAlertedAt')}</dt><dd className="font-semibold">{fmtPk(data.alerted_at, lang)}</dd></div>
                )}
                {data.ended_at && !data.active && (
                  <div className="flex items-center gap-2"><ShieldCheck className="size-4 text-green-600" aria-hidden />
                    <dt className="text-slate-500">{t('sos.trackEndedAt')}</dt><dd className="font-semibold">{fmtPk(data.ended_at, lang)}</dd></div>
                )}
                {last && data.active && (
                  <div className="flex items-center gap-2"><MapPin className="size-4 text-slate-500" aria-hidden />
                    <dt className="text-slate-500">{t('sos.trackLastSeen')}</dt><dd className="font-semibold">{ago(last.at)}</dd></div>
                )}
              </dl>
              {data.demo && <p className="mt-2 rounded-2xl bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">{t('sos.trackDemo')}</p>}
              {data.silent && data.active && <p className="mt-2 rounded-2xl bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-800">{t('sos.trackSilent')}</p>}
            </section>

            {data.active && last ? (
              <section className="overflow-hidden rounded-3xl shadow-card ring-1 ring-line">
                <div className="h-[55vh] min-h-72">
                  <BaseMap center={{ lat: last.lat, lng: last.lng }} zoom={16} zoomControl>
                    <InvalidateOnResize />
                    <FitTrail points={points} />
                    {points.length > 1 && (
                      <Polyline positions={points.map((p) => [p.lat, p.lng] as [number, number])} pathOptions={{ color: SOS_RED, weight: 4, opacity: 0.7 }} />
                    )}
                    {points.slice(0, -1).map((p, i) => (
                      <CircleMarker key={`${i}-${p.at}`} center={[p.lat, p.lng]} radius={3} pathOptions={{ color: SOS_RED, weight: 1, fillOpacity: 0.5 }} />
                    ))}
                    <CircleMarker center={[last.lat, last.lng]} radius={11} pathOptions={{ color: '#fff', weight: 3, fillColor: SOS_RED, fillOpacity: 1 }} />
                  </BaseMap>
                </div>
                <a href={osmLink(last.lat, last.lng)} target="_blank" rel="noopener noreferrer"
                  className="flex min-h-12 items-center justify-center gap-2 bg-white text-sm font-bold text-brand-700">
                  <MapPin className="size-4" aria-hidden /> {t('sos.openOsm')}
                </a>
              </section>
            ) : data.active ? (
              <p className="rounded-3xl bg-white p-4 text-center text-base text-slate-600 shadow-card ring-1 ring-line">{t('sos.trackNoPoint')}</p>
            ) : (
              <p className="rounded-3xl bg-white p-4 text-center text-base text-slate-600 shadow-card ring-1 ring-line">{t('sos.trackStopped')}</p>
            )}
          </>
        )}

        <section className="space-y-2">
          <h2 className="text-base font-bold text-slate-700">{t('sos.trackCallTitle')}</h2>
          <EmergencyCallButtons />
        </section>
        <p className="pb-6 text-center text-xs text-slate-500">{t('sos.trackFooter')}</p>
      </main>
    </div>
  )
}
