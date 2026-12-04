import clsx from 'clsx'
import type L from 'leaflet'
import { MapPinOff, RefreshCw, TriangleAlert } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { useLocation, useMatch, useNavigate, useSearchParams } from 'react-router-dom'
import { AppHeader } from '../components/layout/AppHeader'
import { ActionBar, LocateButton } from '../components/map/ActionBar'
import { CategoryFilter } from '../components/map/CategoryFilter'
import { CoachMark, coachSeen, markCoachSeen } from '../components/map/CoachMark'
import { LocationModeChip } from '../components/location'
import { DigestButton } from '../components/map/DigestButton'
import type { MapCanvasProps } from '../components/map/MapCanvas'
import { loadMapCanvas } from '../components/map/loadMapCanvas'
import '../components/map/map.css'
import { SosButton } from '../components/sos/SosButton'
import { Spinner } from '../components/ui'
import { VoiceGuide } from '../components/voice/VoiceGuide'
import { config } from '../config'
import { useClusters } from '../hooks/useClusters'
import type { GeoFix, GeoState } from '../hooks/useGeolocation'
import { useLocationModeFull } from '../hooks/useLocationMode'
import { api } from '../lib/api'
import { URGENCY_META } from '../lib/categories'
import { useI18n } from '../lib/i18n'
import { stopVoice } from '../lib/voice/player'
import type { Category, MapPin, ProcessReportResponse } from '../lib/types'

// Code-split so the page shell (SOS, mic, chips) paints first on a cheap phone:
// - the Leaflet canvas (leaflet + markercluster) starts downloading together with this chunk (App.tsx);
// - the report / pin / digest sheets load on demand and are prefetched when idle.
const loadReportSheet = () => import('../components/report/ReportSheet')
const ReportSheet = lazy(() => loadReportSheet().then((m) => ({ default: m.ReportSheet })))
const loadPinSheet = () => import('../components/map/PinSheet')
const PinSheet = lazy(() => loadPinSheet().then((m) => ({ default: m.PinSheet })))
const loadDigestSheet = () => import('../components/map/DigestSheet')
const DigestSheet = lazy(() => loadDigestSheet().then((m) => ({ default: m.DigestSheet })))
// a failed canvas chunk (flaky network) must not blank the page: show a retry card instead
// (a handled vite:preloadError resolves the import to undefined while main.tsx reloads the page)
const MapCanvas = lazy((): Promise<{ default: ComponentType<MapCanvasProps> }> => loadMapCanvas()
  .then((m) => ((m as typeof m | undefined) ?? { default: MapUnavailable }))
  .catch(() => ({ default: MapUnavailable })))

/** Shown where the map would be while its chunk downloads. */
function MapPlaceholder() {
  return (
    <div aria-hidden className="awaaz-map-placeholder absolute inset-0 z-0 flex items-center justify-center">
      <Spinner className="size-9 text-brand-700/60" />
    </div>
  )
}

/** The map chunk could not be fetched (offline before it was cached, or a stale deploy). */
function MapUnavailable() {
  const { t } = useI18n()
  return (
    <div className="awaaz-map-placeholder absolute inset-0 z-0 flex items-center justify-center px-6">
      <div role="alert" className="flex max-w-xs flex-col items-center gap-3 rounded-3xl bg-white/95 p-5 text-center shadow-lg">
        <MapPinOff className="size-10 text-slate-500" aria-hidden />
        <p className="text-base font-bold text-ink">{t('map.mapUnavailable')}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-brand-700 px-5 text-base font-semibold text-white active:scale-[0.98]"
        >
          <RefreshCw className="size-5" aria-hidden /> {t('common.retry')}
        </button>
      </div>
    </div>
  )
}

type ReportMode = 'voice' | 'photo' | 'text'
type LatLng = { lat: number; lng: number }

/** Cheap-phone heuristic: fewer cores / little RAM -> no pin pulse, fewer markers. */
const LOW_END = (() => {
  if (typeof navigator === 'undefined') return false
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  return (typeof mem === 'number' && mem <= 2) || (navigator.hardwareConcurrency || 8) <= 4
})()
const MAX_MARKERS = LOW_END ? 250 : 400
const FILTER_KEY = 'awaaz.map.filter'
const LOCATION_PUSH_EVERY_MS = 5 * 60 * 1000

function parseMode(v: string | null): ReportMode {
  return v === 'photo' || v === 'text' || v === 'voice' ? v : 'voice'
}

function readFilter(): ReadonlySet<Category> {
  try {
    const raw = sessionStorage.getItem(FILTER_KEY)
    if (raw) return new Set(JSON.parse(raw) as Category[])
  } catch { /* storage unavailable */ }
  return new Set()
}

/** Higher = more important to keep when the marker cap is hit. */
function priority(p: MapPin): number {
  const rank = URGENCY_META[p.urgency]?.rank ?? 1
  const active = p.status === 'resolved' ? 0 : p.status === 'disputed' ? 1 : 2
  return active * 10 + rank
}

/** Pan so the pin sits in the part of the map that the pin sheet doesn't cover. */
function panToPin(map: L.Map, p: LatLng, dir: 'rtl' | 'ltr') {
  const targetZoom = Math.max(map.getZoom(), 15) // >= 15: marker clustering is off, the pin is visible
  const mobile = window.innerWidth < 768
  // mobile: bottom sheet -> pin in the upper part; desktop: side panel on the inline-end side (440px)
  const dx = mobile ? 0 : dir === 'rtl' ? -220 : 220
  const dy = mobile ? Math.round(window.innerHeight * 0.22) : 0
  const pt = map.project([p.lat, p.lng], targetZoom).add([dx, dy])
  map.flyTo(map.unproject(pt, targetZoom), targetZoom, { duration: 0.6 })
}

export default function MapPage() {
  const { t, dir } = useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const pinMatch = useMatch('/pin/:id')
  const [params] = useSearchParams()
  const selectedId = pinMatch?.params.id ?? null
  const isReport = location.pathname === '/report'
  // once opened, the report sheet stays mounted (toggled via `open`) so an unsent draft survives closing it
  const [reportMounted, setReportMounted] = useState(isReport)
  useEffect(() => { if (isReport) setReportMounted(true) }, [isReport])
  const reportMode = parseMode(params.get('mode'))

  // ---- data ----
  const [filter, setFilter] = useState<ReadonlySet<Category>>(readFilter)
  const filterList = useMemo(() => [...filter], [filter])
  const { pins, allPins, byId, loading, error, refresh, refreshPin, highlighted, live } = useClusters(filterList)

  useEffect(() => {
    try { sessionStorage.setItem(FILTER_KEY, JSON.stringify(filterList)) } catch { /* ignore */ }
  }, [filterList])

  const counts = useMemo(() => {
    const c: Partial<Record<Category, number>> = {}
    for (const p of allPins) c[p.category] = (c[p.category] ?? 0) + 1
    return c
  }, [allPins])

  const toggleCategory = useCallback((c: Category) => {
    setFilter((prev) => {
      const s = new Set(prev)
      if (s.has(c)) s.delete(c)
      else s.add(c)
      return s
    })
  }, [])
  const clearFilter = useCallback(() => setFilter(new Set()), [])

  // ---- map ----
  const [gmap, setGmap] = useState<L.Map | null>(null)
  const [view, setView] = useState<{ center: LatLng }>({ center: config.defaultCenter })
  const onMoveEnd = useCallback((c: LatLng) => { setView({ center: c }) }, [])

  // stable select handler so memoised markers don't re-render
  const navRef = useRef(navigate)
  useEffect(() => { navRef.current = navigate }, [navigate])
  const onSelect = useCallback((id: string) => { navRef.current('/pin/' + id) }, [])

  const visiblePins = useMemo(() => {
    let list = pins
    if (list.length > MAX_MARKERS) list = [...list].sort((a, c) => priority(c) - priority(a)).slice(0, MAX_MARKERS)
    if (selectedId && !list.some((p) => p.id === selectedId)) {
      const s = byId.get(selectedId)
      if (s) list = [...list, s]
    }
    return list
  }, [pins, selectedId, byId])

  const selectedPin = selectedId ? byId.get(selectedId) ?? null : null

  // pan to the pin once per selection (also handles deep links once pins + map are ready)
  const pannedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!selectedId) { pannedFor.current = null; return }
    if (!gmap || !selectedPin || pannedFor.current === selectedId) return
    pannedFor.current = selectedId
    panToPin(gmap, selectedPin, dir)
  }, [gmap, selectedId, selectedPin, dir])

  // ---- location (docs/CONTRACT-PUKAAR.md §6.3): Islamabad demo pin or my real location, never raw GPS here ----
  const loc = useLocationModeFull()
  const { mode, gps, gpsState, demoPin, locateOnce } = loc
  const inMine = mode === 'my_location'
  const gpsLat = gps?.lat
  const gpsLng = gps?.lng
  const gpsAcc = gps?.accuracy_m
  /** blue "you are here" dot: real GPS in my-location mode only */
  const gpsFix = useMemo<GeoFix | null>(
    () => (inMine && gpsLat !== undefined && gpsLng !== undefined
      ? { lat: gpsLat, lng: gpsLng, accuracy: gpsAcc ?? 0, at: Date.now() }
      : null),
    [inMine, gpsLat, gpsLng, gpsAcc],
  )
  /** "near me" for distances, digest and the report fallback: the demo pin in Islamabad mode */
  const userPos = useMemo<LatLng | null>(
    () => (inMine ? (gpsLat !== undefined && gpsLng !== undefined ? { lat: gpsLat, lng: gpsLng } : null) : { lat: demoPin.lat, lng: demoPin.lng }),
    [inMine, gpsLat, gpsLng, demoPin.lat, demoPin.lng],
  )
  const nearFix = useMemo<GeoFix | null>(
    () => gpsFix ?? (inMine ? null : { lat: demoPin.lat, lng: demoPin.lng, accuracy: 0, at: 0 }),
    [gpsFix, inMine, demoPin.lat, demoPin.lng],
  )

  const lastPushed = useRef(0)
  // feeds "nearby" alerts with the real position (my-location mode only); failures are harmless
  useEffect(() => {
    if (!inMine || gpsLat === undefined || gpsLng === undefined) return
    if (Date.now() - lastPushed.current < LOCATION_PUSH_EVERY_MS) return
    lastPushed.current = Date.now()
    api.updateMyLocation(gpsLat, gpsLng).catch(() => { lastPushed.current = 0 })
  }, [inMine, gpsLat, gpsLng])

  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<number | null>(null)
  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 4000)
  }, [])
  useEffect(() => () => { if (toastTimer.current !== null) window.clearTimeout(toastTimer.current) }, [])

  const locateState: GeoState = inMine ? gpsState : 'idle'
  const onLocate = useCallback(async () => {
    if (!inMine) {
      // Islamabad mode: back to the demo report pin
      gmap?.flyTo([demoPin.lat, demoPin.lng], Math.max(gmap.getZoom(), 15), { duration: 0.6 })
      return
    }
    const r = await locateOnce(8000)
    if (r.fix) {
      gmap?.flyTo([r.fix.lat, r.fix.lng], Math.max(gmap.getZoom(), 15), { duration: 0.6 })
      return
    }
    showToast(r.error === 'denied' ? t('map.locationDenied') : t('map.locationUnavailable'))
  }, [inMine, gmap, demoPin.lat, demoPin.lng, locateOnce, showToast, t])
  const locateForDigest = useCallback(async (): Promise<GeoFix | null> => {
    if (!inMine) return { lat: demoPin.lat, lng: demoPin.lng, accuracy: 0, at: Date.now() }
    const r = await locateOnce(8000)
    return r.fix ? { lat: r.fix.lat, lng: r.fix.lng, accuracy: r.fix.accuracy_m, at: Date.now() } : null
  }, [inMine, demoPin.lat, demoPin.lng, locateOnce])

  // follow the mode: my location → fly to the first fix (demo units 1-4 km around stay in view);
  // switching back to Islamabad → fly to the demo pin. Never while a pin or the report sheet is open.
  const flownFor = useRef<string>('')
  useEffect(() => {
    if (!gmap || selectedId || isReport) return
    const key = inMine ? (gpsLat !== undefined && gpsLng !== undefined ? 'mine' : '') : 'isb'
    if (!key || flownFor.current === key) return
    const first = flownFor.current === ''
    flownFor.current = key
    if (key === 'mine' && gpsLat !== undefined && gpsLng !== undefined) {
      gmap.flyTo([gpsLat, gpsLng], Math.max(gmap.getZoom(), 13), { duration: 0.6 })
    } else if (key === 'isb' && !first) {
      gmap.flyTo([demoPin.lat, demoPin.lng], 13, { duration: 0.6 })
    }
  }, [gmap, selectedId, isReport, inMine, gpsLat, gpsLng, demoPin.lat, demoPin.lng])

  // ---- report flow ----
  useEffect(() => {
    const id = window.setTimeout(() => {
      void loadReportSheet().catch(() => {})
      void loadPinSheet().catch(() => {})
      void loadDigestSheet().catch(() => {})
    }, 2500)
    return () => window.clearTimeout(id)
  }, [])
  const goVoice = useCallback(() => { navRef.current('/report?mode=voice') }, [])
  const goPhoto = useCallback(() => { navRef.current('/report?mode=photo') }, [])
  const goText = useCallback(() => { navRef.current('/report?mode=text') }, [])
  const closeToMap = useCallback(() => { navRef.current('/map') }, [])
  const onReportDone = useCallback((res: ProcessReportResponse) => {
    if (res.cluster_id) {
      refreshPin(res.cluster_id)
      navRef.current('/pin/' + res.cluster_id)
    } else {
      navRef.current('/map')
    }
  }, [refreshPin])

  // ---- first-run coach mark on the mic (after onboarding: location.state.firstRun; otherwise once per device) ----
  const firstRun = Boolean((location.state as { firstRun?: boolean } | null)?.firstRun)
  const [coach, setCoach] = useState(() => firstRun || !coachSeen())
  const dismissCoach = useCallback(() => {
    markCoachSeen()
    setCoach(false)
    // drop the one-shot router state so a reload does not show the coach mark again
    if ((window.history.state as { usr?: { firstRun?: boolean } } | null)?.usr?.firstRun) {
      navRef.current((window.location.pathname.replace(/^\/app(?=\/|$)/, '') || '/') + window.location.search, { replace: true, state: null })
    }
  }, [])
  const showCoach = coach && !isReport && !selectedId

  const showEmpty = !loading && !error && pins.length === 0 && !isReport && !selectedId && !showCoach

  // ---- NEARBY_DIGEST_HOOK: "what's happening near me?" AI area digest (read aloud) ----
  const [digestOpen, setDigestOpen] = useState(false)
  const digestCenter = userPos ?? view.center
  const openDigest = useCallback(() => { setDigestOpen(true) }, [])
  const closeDigest = useCallback(() => { setDigestOpen(false) }, [])
  const digestPickCategory = useCallback((c: Category) => { setFilter(new Set([c])); setDigestOpen(false) }, [])
  const digestOpenPin = useCallback((id: string) => { setDigestOpen(false); navRef.current('/pin/' + id) }, [])
  const digestReport = useCallback(() => { setDigestOpen(false); navRef.current('/report?mode=voice') }, [])
  const showDigestButton = !isReport && !selectedId

  return (
    <div className={clsx('awaaz-map-page relative h-dvh w-full overflow-hidden bg-slate-200', LOW_END && 'awaaz-lite')}>
      {/* ---------- map (Leaflet + OpenStreetMap, no key) ---------- */}
      <Suspense fallback={<MapPlaceholder />}>
        <MapCanvas
          pins={visiblePins}
          selectedId={selectedId}
          highlighted={highlighted}
          lowEnd={LOW_END}
          fix={gpsFix}
          youAreHere={t('map.youAreHere')}
          onSelect={onSelect}
          onMoveEnd={onMoveEnd}
          onMap={setGmap}
        />
      </Suspense>

      {/* ---------- top: header + filter chips; SOS (start) · status · voice help (end) ---------- */}
      <AppHeader floating />
      <div className="pointer-events-none absolute inset-x-0 top-[calc(env(safe-area-inset-top)_+_3.75rem)] z-20">
        <div className="pointer-events-auto">
          <CategoryFilter
            selected={filter}
            onToggle={toggleCategory}
            onAll={clearFilter}
            counts={counts}
            total={allPins.length}
          />
        </div>
        <div className="mt-2 flex items-start gap-2 px-3">
          {/* women's safety SOS: press-and-hold, deliberately far away from the report mic at the bottom.
              SOS is silent: touching it stops any voice guide that is playing. */}
          <span data-awaaz-sos="" className="pointer-events-auto inline-flex" onPointerDownCapture={stopVoice}>
            <SosButton size={60} className="[&>[role=status]]:start-0" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col items-center gap-2 pt-1.5">
            {/* where reports go: Islamabad demo pin ↔ my location (W2); also shows GPS / demo responder state */}
            <LocationModeChip variant="map" />
            {error && (
              <div role="alert" className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-full bg-white py-1 ps-3 pe-1 text-sm font-semibold text-red-700 shadow">
                <TriangleAlert className="size-5 shrink-0" />
                <span className="min-w-0 truncate">{t('map.loadError')}</span>
                <button
                  type="button"
                  onClick={() => void refresh()}
                  aria-label={t('common.retry')}
                  title={t('common.retry')}
                  className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-red-50"
                >
                  <RefreshCw className="size-5" />
                </button>
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-col items-center gap-3">
            {/* "what is this screen?" — speaks mapIntro in the user's language */}
            <span data-awaaz-coach-keep="" className="pointer-events-auto mt-1.5 inline-flex">
              <VoiceGuide prompt="mapIntro" size={48} label={false} />
            </span>
            {/* NEARBY_DIGEST_HOOK button: top end side — away from SOS (start), the chips, locate and the mic (bottom) */}
            {showDigestButton && (
              <DigestButton onOpen={openDigest} pins={allPins} center={digestCenter} className="pointer-events-auto" />
            )}
          </div>
        </div>
      </div>

      {/* ---------- bottom: live chip, locate, hints, action bar ---------- */}
      {!showCoach && (
        <div className="pointer-events-none absolute inset-x-0 bottom-[calc(max(1.75rem,env(safe-area-inset-bottom)_+_0.75rem)_+_8.25rem)] z-20 flex items-end justify-between gap-2 px-3">
          <span
            className="pointer-events-auto inline-flex min-h-9 items-center gap-1.5 rounded-full bg-white/95 px-3 text-xs font-bold text-ink shadow-sm"
            title={live ? t('map.live') : undefined}
          >
            <span
              aria-hidden
              className={clsx('size-2.5 rounded-full', live ? 'bg-green-500' : 'bg-slate-400', highlighted.size > 0 && 'awaaz-live-dot')}
            />
            {live && <span>{t('map.live')}</span>}
            <span className="font-latin text-slate-500">· {t('map.pinsCount', { n: pins.length })}</span>
          </span>
          <LocateButton state={locateState} demo={!inMine} onLocate={() => void onLocate()} className="pointer-events-auto" />
        </div>
      )}

      {(showEmpty || toast) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-[calc(max(1.75rem,env(safe-area-inset-bottom)_+_0.75rem)_+_12.75rem)] z-20 flex justify-center px-4">
          <div role="status" aria-live="polite" className="max-w-sm rounded-2xl bg-white/95 px-4 py-2.5 text-center text-sm font-semibold text-ink shadow-lg ring-1 ring-brand-100 backdrop-blur">
            {toast ?? (allPins.length === 0 ? t('map.emptyHint') : t('map.noMatch'))}
          </div>
        </div>
      )}

      {/* NEARBY_DIGEST_HOOK — "what's happening near me": AI digest sheet (button is in the top-end column) */}
      {digestOpen && showDigestButton && (
        <Suspense fallback={null}>
          <DigestSheet
            onClose={closeDigest}
            pins={allPins}
            userFix={nearFix}
            locate={locateForDigest}
            mapCenter={view.center}
            onPickCategory={digestPickCategory}
            onOpenPin={digestOpenPin}
            onReport={digestReport}
          />
        </Suspense>
      )}

      <ActionBar
        onVoice={goVoice}
        onPhoto={goPhoto}
        onText={goText}
        micOverlay={showCoach ? <CoachMark onDismiss={dismissCoach} autoPlay={firstRun} /> : null}
      />

      {/* ---------- sheets ---------- */}
      {(isReport || reportMounted) && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30">
              <Spinner className="size-10 text-white" />
            </div>
          }
        >
          <ReportSheet
            open={isReport}
            mode={reportMode}
            onClose={closeToMap}
            mapCenter={loc.reportPoint ?? view.center}
            onDone={onReportDone}
          />
        </Suspense>
      )}
      {selectedId && (
        <Suspense fallback={null}>
          <PinSheet clusterId={selectedId} pin={selectedPin} onClose={closeToMap} userLocation={userPos} directionsFrom={gpsFix} />
        </Suspense>
      )}
    </div>
  )
}
