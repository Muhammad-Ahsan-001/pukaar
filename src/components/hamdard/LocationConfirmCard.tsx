// confirm_location card: mini-map, draggable pin, "Haan, yahi jagah" / "Pin move karein" (docs/CONTRACT-PUKAAR.md
// §2.6, §5.3). Owner: W3. Hamdard waits for the answer; after 60 s without a tap the card reports a timeout and the
// server keeps its best guess. gps_conflict (spoken place > 500 m from GPS) offers both places. The Leaflet chunk
// loads only when a card is shown, so the conversation page stays light on cheap phones.
import clsx from 'clsx'
import { Check, LocateFixed, MapPin, Move } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { ToolUi } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { Spinner } from '../ui'
import './hamdard.css'

const LocationPicker = lazy(() => import('../leaflet/LocationPicker').then((m) => ({ default: m.LocationPicker })))

const TIMEOUT_S = 60

type Req = Extract<ToolUi, { type: 'location_confirm' }>
type Result = { confirmed: boolean; lat: number; lng: number; label: string; moved: boolean; timeout: boolean }

export function LocationConfirmCard({ req, onResult }: { req: Req; onResult(r: Result): void }) {
  const { t } = useI18n()
  const [choice, setChoice] = useState<'main' | 'alt'>('main')
  const base = choice === 'alt' && req.alt ? req.alt : { lat: req.lat, lng: req.lng, label: req.label }
  const [point, setPoint] = useState({ lat: req.lat, lng: req.lng })
  const [moved, setMoved] = useState(false)
  const [moving, setMoving] = useState(req.reason === 'no_location')
  const [left, setLeft] = useState(TIMEOUT_S)
  const done = useRef(false)
  const onResultRef = useRef(onResult)
  onResultRef.current = onResult

  const finish = useCallback((r: Result) => {
    if (done.current) return
    done.current = true
    onResultRef.current(r)
  }, [])

  // a new request (new call_id) starts fresh
  useEffect(() => {
    done.current = false
    setChoice('main')
    setPoint({ lat: req.lat, lng: req.lng })
    setMoved(false)
    setMoving(req.reason === 'no_location')
    setLeft(TIMEOUT_S)
  }, [req.call_id, req.lat, req.lng, req.reason])

  useEffect(() => {
    const id = window.setInterval(() => setLeft((s) => s - 1), 1000)
    return () => window.clearInterval(id)
  }, [req.call_id])

  useEffect(() => {
    if (left > 0) return
    finish({ confirmed: false, lat: req.lat, lng: req.lng, label: req.label, moved: false, timeout: true })
  }, [left, finish, req.lat, req.lng, req.label])

  const onMove = useCallback((p: { lat: number; lng: number }) => {
    setPoint(p)
    setMoved(true)
    setMoving(true)
    setLeft(TIMEOUT_S) // the user is busy with the pin: keep waiting
  }, [])

  const pickOption = (c: 'main' | 'alt') => {
    setChoice(c)
    const p = c === 'alt' && req.alt ? req.alt : req
    setPoint({ lat: p.lat, lng: p.lng })
    setMoved(false)
    setLeft(TIMEOUT_S)
  }

  const confirm = () => {
    const changed = moved || choice === 'alt'
    finish({
      confirmed: true,
      lat: point.lat,
      lng: point.lng,
      label: moved ? t('hamdard.locPinned') : (base.label || t('hamdard.locPinned')),
      moved: changed,
      timeout: false,
    })
  }

  const label = moved ? t('hamdard.locPinned') : (base.label || t('hamdard.locPinned'))
  const titleId = `loc-title-${req.call_id}`

  return (
    <section
      role="group"
      aria-labelledby={titleId}
      className="hd-pop overflow-hidden rounded-3xl bg-white shadow-lg ring-2 ring-brand-500"
    >
      <div className="flex items-start gap-3 px-4 pb-2 pt-3">
        <span className="mt-0.5 inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-700" aria-hidden>
          <MapPin className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="text-lg font-bold text-ink">{t(`hamdard.locTitle_${req.reason}`)}</h3>
          <p className="truncate text-base font-semibold text-brand-700" dir="auto">{label}</p>
        </div>
      </div>

      {req.reason === 'gps_conflict' && req.alt && (
        <div className="grid grid-cols-2 gap-2 px-4 pb-2" role="radiogroup">
          {(['main', 'alt'] as const).map((c) => {
            const o = c === 'alt' && req.alt ? req.alt : req
            const on = choice === c
            const Icon = c === 'alt' ? LocateFixed : MapPin
            return (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => pickOption(c)}
                className={clsx(
                  'flex min-h-14 flex-col items-start rounded-2xl px-3 py-2 text-start ring-2 transition',
                  on ? 'bg-brand-50 ring-brand-500' : 'bg-white ring-slate-200',
                )}
              >
                <span className="flex items-center gap-1.5 text-sm font-semibold text-slate-600">
                  <Icon className="size-4" aria-hidden /> {c === 'alt' ? t('hamdard.locMyGps') : t('hamdard.locSpoken')}
                </span>
                <span className="line-clamp-2 text-sm font-bold text-ink" dir="auto">{o.label || t('hamdard.locPinned')}</span>
              </button>
            )
          })}
        </div>
      )}

      <div className="px-3">
        <Suspense
          fallback={(
            <div className="flex items-center justify-center gap-2 rounded-2xl bg-slate-100 text-slate-500" style={{ height: moving ? 260 : 170 }}>
              <Spinner className="size-5" /> {t('hamdard.locMapLoading')}
            </div>
          )}
        >
          <LocationPicker value={point} onChange={onMove} height={moving ? 260 : 170} zoom={16} />
        </Suspense>
        {moving && <p className="mt-2 text-sm font-semibold text-slate-600">{t('hamdard.locMoveHint')}</p>}
      </div>

      <div className="flex flex-col gap-2 p-3">
        <button
          type="button"
          onClick={confirm}
          className="inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl bg-brand-700 px-4 text-lg font-bold text-white shadow-md transition active:scale-[0.98]"
        >
          <Check className="size-6" aria-hidden />
          {moved ? t('hamdard.locUseMoved') : choice === 'alt' ? t('hamdard.locUseThis') : t('hamdard.locYes')}
        </button>
        {!moving && (
          <button
            type="button"
            onClick={() => { setMoving(true); setLeft(TIMEOUT_S) }}
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-white px-4 text-base font-semibold text-ink ring-1 ring-slate-200 active:bg-slate-50"
          >
            <Move className="size-5" aria-hidden /> {t('hamdard.locMove')}
          </button>
        )}
        <div className="flex items-center justify-between gap-2 px-1 text-sm text-slate-500">
          <span>{t('hamdard.locWaiting')}</span>
          <span className="font-latin tabular-nums">{t('hamdard.locSeconds', { n: Math.max(0, left) })}</span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-slate-100" aria-hidden>
          <div className="h-full rounded-full bg-brand-500 transition-[width] duration-1000 ease-linear" style={{ width: `${(Math.max(0, left) / TIMEOUT_S) * 100}%` }} />
        </div>
      </div>
    </section>
  )
}
