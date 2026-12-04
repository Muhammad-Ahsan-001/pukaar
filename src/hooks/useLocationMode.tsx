// Location modes: Islamabad demo pin vs my location (docs/CONTRACT-PUKAAR.md §6.3; spec §5). Owner: W2.
// - mode: localStorage 'pukaar.locmode' + profiles.location_mode (synced both ways once signed in; the device's latest
//   choice wins). null until the user (or LocationModeGate) picks one; null behaves like 'islamabad'.
// - islamabad: every report point is the draggable "Demo location" pin (default 33.6844, 73.0479, kept inside the
//   Islamabad/Rawalpindi box, remembered in 'pukaar.demopin') so routing reaches the Islamabad demo responders.
// - my_location: real GPS (watched while the page is visible); temporary demo responder units are ensured around the
//   user through the demo-responders Edge Function (cached in 'pukaar.demounits').
// Every report path (Hamdard, ReportSheet, SOS, Qatra, Mil Gayi) takes its point from useLocationMode() /
// getReportPointNow(), never from raw GPS.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { config } from '../config'
import { ensureDemoResponders } from '../lib/api/location'
import type { ClientContext, DemoRespondersResponse, Lang, LocationMode } from '../lib/contract'
import { supabase } from '../lib/supabase'
import { useAuth } from './useAuth'

export type ReportPoint = { lat: number; lng: number; source: 'demo_pin' | 'gps' | 'map'; accuracy_m: number | null; label: string | null }
export type GpsState = 'idle' | 'locating' | 'ok' | 'denied' | 'unavailable'
export type DemoUnit = DemoRespondersResponse['units'][number]
export type DemoUnitsState = 'idle' | 'loading' | 'ok' | 'error' | 'signed_out'
export type LocateResult = { fix: { lat: number; lng: number; accuracy_m: number } | null; error: 'denied' | 'unavailable' | 'timeout' | null }

export interface LocationModeState {
  mode: LocationMode | null
  ready: boolean
  /** where a report made now is placed */
  reportPoint: ReportPoint | null
  gps: { lat: number; lng: number; accuracy_m: number } | null
  /** default 33.6844, 73.0479, label "Demo location" */
  demoPin: { lat: number; lng: number }
  /** localStorage 'pukaar.locmode' + profiles.location_mode */
  setMode(m: LocationMode): Promise<void>
  setDemoPin(p: { lat: number; lng: number }): void
  refreshGps(): Promise<ReportPoint | null>
  clientContext(ui: Lang): ClientContext
  // ---- W2 additions (optional in the frozen interface; always present at runtime, see useLocationModeFull)
  gpsState?: GpsState
  /** km from the Islamabad centre (null until a GPS fix exists) */
  distanceKm?: number | null
  /** temporary / serving demo responder units around the user (my_location) */
  demoUnits?: DemoUnit[]
  demoUnitsState?: DemoUnitsState
  refreshDemoUnits?(): Promise<void>
  /** one-shot GPS fix (also updates `gps`); the explainer uses a longer timeout than refreshGps */
  locateOnce?(timeoutMs?: number): Promise<LocateResult>
}

export interface LocationModeFull extends LocationModeState {
  gpsState: GpsState
  distanceKm: number | null
  demoUnits: DemoUnit[]
  demoUnitsState: DemoUnitsState
  refreshDemoUnits(): Promise<void>
  locateOnce(timeoutMs?: number): Promise<LocateResult>
}

const MODE_KEY = 'pukaar.locmode'
const PIN_KEY = 'pukaar.demopin'
const UNITS_KEY = 'pukaar.demounits'
const GPS_TIMEOUT_MS = 4000
/** a GPS fix younger than this is used as-is by getReportPointNow() */
const GPS_FRESH_MS = 2 * 60 * 1000
const UNITS_REFETCH_M = 3000
const UNITS_REFETCH_MS = 6 * 3600 * 1000
/** after a failed demo-responders call, wait this long before GPS updates may try again (manual retry is immediate) */
const UNITS_ERROR_BACKOFF_MS = 60 * 1000
/** one refetch after this long when units were placed at offsets (the server refines them from OSM meanwhile) */
const UNITS_REFINE_MS = 12000
const DEMO_LABEL = 'Demo location'
const ISLAMABAD = { lat: config.islamabad.lat, lng: config.islamabad.lng }
/** Islamabad / Rawalpindi box the demo pin stays inside (same as the server geocoder viewbox). */
const PIN_BOX = { minLat: 33.4, maxLat: 33.85, minLng: 72.8, maxLng: 73.4 }

type Fix = { lat: number; lng: number; accuracy_m: number }

/** Haversine distance in metres. */
export function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(s))
}

/** Is this point more than config.islamabad.farKm from the Islamabad centre? */
export function isFarFromIslamabad(p: { lat: number; lng: number }): boolean {
  return distanceMeters(p, ISLAMABAD) > config.islamabad.farKm * 1000
}

/** Keep the demo pin inside the Islamabad / Rawalpindi box. */
export function clampDemoPin(p: { lat: number; lng: number }): { lat: number; lng: number } {
  return {
    lat: Math.min(PIN_BOX.maxLat, Math.max(PIN_BOX.minLat, p.lat)),
    lng: Math.min(PIN_BOX.maxLng, Math.max(PIN_BOX.minLng, p.lng)),
  }
}

function readMode(): LocationMode | null {
  try {
    const v = localStorage.getItem(MODE_KEY)
    return v === 'islamabad' || v === 'my_location' ? v : null
  } catch {
    return null
  }
}

function readPin(): { lat: number; lng: number } {
  try {
    const raw = localStorage.getItem(PIN_KEY)
    if (raw) {
      const p = JSON.parse(raw) as { lat?: unknown; lng?: unknown }
      if (typeof p.lat === 'number' && typeof p.lng === 'number' && Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
        return clampDemoPin({ lat: p.lat, lng: p.lng })
      }
    }
  } catch { /* storage unavailable */ }
  return ISLAMABAD
}

interface UnitsCache { lat: number; lng: number; at: number; units: DemoUnit[] }

function readUnitsCache(): UnitsCache | null {
  try {
    const raw = localStorage.getItem(UNITS_KEY)
    if (!raw) return null
    const c = JSON.parse(raw) as UnitsCache
    if (!Array.isArray(c.units) || typeof c.lat !== 'number' || typeof c.lng !== 'number') return null
    const now = Date.now()
    return { ...c, units: c.units.filter((u) => !u.expires_at || new Date(u.expires_at).getTime() > now) }
  } catch {
    return null
  }
}

function writeUnitsCache(c: UnitsCache): void {
  try { localStorage.setItem(UNITS_KEY, JSON.stringify(c)) } catch { /* storage unavailable */ }
}

/** Latest provider state, so getReportPointNow() works outside React (SOS dispatch, Qatra, Mil Gayi). */
let snapshot: { mode: LocationMode | null; demoPin: { lat: number; lng: number }; gps: Fix | null; gpsAt: number } = {
  mode: readMode(),
  demoPin: readPin(),
  gps: null,
  gpsAt: 0,
}
/** set by the provider: a fix taken outside React (getReportPointNow) also updates the provider's state */
let externalFix: ((f: Fix) => void) | null = null

function demoPoint(pin: { lat: number; lng: number }): ReportPoint {
  return { lat: pin.lat, lng: pin.lng, source: 'demo_pin', accuracy_m: null, label: DEMO_LABEL }
}

function gpsPoint(f: Fix): ReportPoint {
  return { lat: f.lat, lng: f.lng, source: 'gps', accuracy_m: f.accuracy_m, label: null }
}

function locate(timeoutMs: number): Promise<LocateResult> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return Promise.resolve({ fix: null, error: 'unavailable' })
  return new Promise((resolve) => {
    let settled = false
    const finish = (r: LocateResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r) } }
    const timer = setTimeout(() => finish({ fix: null, error: 'timeout' }), timeoutMs)
    try {
      navigator.geolocation.getCurrentPosition(
        (p) => finish({ fix: { lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy) }, error: null }),
        (e) => finish({ fix: null, error: e.code === e.PERMISSION_DENIED ? 'denied' : e.code === e.TIMEOUT ? 'timeout' : 'unavailable' }),
        { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 30_000 },
      )
    } catch {
      finish({ fix: null, error: 'unavailable' })
    }
  })
}

/** The point a report made right now uses. Never waits more than 4 s for GPS; falls back to the demo pin. */
export async function getReportPointNow(): Promise<ReportPoint> {
  if (snapshot.mode !== 'my_location') return demoPoint(snapshot.demoPin)
  if (snapshot.gps && Date.now() - snapshot.gpsAt < GPS_FRESH_MS) return gpsPoint(snapshot.gps)
  const r = await locate(GPS_TIMEOUT_MS)
  if (r.fix) {
    snapshot = { ...snapshot, gps: r.fix, gpsAt: Date.now() }
    externalFix?.(r.fix)
    return gpsPoint(r.fix)
  }
  return snapshot.gps ? gpsPoint(snapshot.gps) : demoPoint(snapshot.demoPin)
}

const Ctx = createContext<LocationModeFull | null>(null)

export function LocationModeProvider({ children }: { children: ReactNode }) {
  const { session, profile } = useAuth()
  const uid = session?.user.id ?? null
  const [mode, setModeState] = useState<LocationMode | null>(() => snapshot.mode)
  const [demoPin, setDemoPinState] = useState(() => snapshot.demoPin)
  const [gps, setGps] = useState<Fix | null>(null)
  const [gpsState, setGpsState] = useState<GpsState>('idle')
  const cached = useRef<UnitsCache | null>(readUnitsCache())
  const [demoUnits, setDemoUnits] = useState<DemoUnit[]>(() => cached.current?.units ?? [])
  const [demoUnitsState, setDemoUnitsState] = useState<DemoUnitsState>(() => (cached.current?.units.length ? 'ok' : 'idle'))

  // ---- GPS
  const acceptFix = useCallback((f: Fix) => {
    snapshot = { ...snapshot, gps: f, gpsAt: Date.now() }
    setGps((prev) => {
      // fewer re-renders on cheap phones: ignore jitter below 10 m unless accuracy clearly improved
      if (prev && distanceMeters(prev, f) < 10 && f.accuracy_m >= prev.accuracy_m - 15) return prev
      return f
    })
    setGpsState('ok')
  }, [])

  useEffect(() => {
    externalFix = acceptFix
    return () => { if (externalFix === acceptFix) externalFix = null }
  }, [acceptFix])

  const locateOnce = useCallback(async (timeoutMs = GPS_TIMEOUT_MS): Promise<LocateResult> => {
    setGpsState((s) => (s === 'ok' ? s : 'locating'))
    const r = await locate(timeoutMs)
    if (r.fix) acceptFix(r.fix)
    else setGpsState((s) => (r.error === 'denied' ? 'denied' : s === 'ok' ? s : 'unavailable'))
    return r
  }, [acceptFix])

  // my_location: watch GPS while the page is visible (battery-friendly on cheap phones)
  useEffect(() => {
    if (mode !== 'my_location' || typeof navigator === 'undefined' || !navigator.geolocation) return
    let id: number | null = null
    const start = () => {
      if (id !== null) return
      try {
        id = navigator.geolocation.watchPosition(
          (p) => acceptFix({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy) }),
          (e) => {
            if (e.code === e.PERMISSION_DENIED) setGpsState('denied')
            else setGpsState((s) => (s === 'ok' ? s : 'unavailable'))
          },
          { enableHighAccuracy: true, maximumAge: 30_000, timeout: 30_000 },
        )
      } catch { setGpsState('unavailable') }
    }
    const stop = () => {
      if (id !== null) { navigator.geolocation.clearWatch(id); id = null }
    }
    const onVisibility = () => (document.visibilityState === 'visible' ? start() : stop())
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => { document.removeEventListener('visibilitychange', onVisibility); stop() }
  }, [mode, acceptFix])

  // ---- mode (+ profiles.location_mode)
  const synced = useRef<string>('')
  const writeProfileMode = useCallback((userId: string, m: LocationMode) => {
    const key = `${userId}:${m}`
    if (synced.current === key) return
    synced.current = key
    void supabase.from('profiles').update({ location_mode: m }).eq('id', userId)
      .then(({ error }) => { if (error) synced.current = '' }, () => { synced.current = '' })
  }, [])

  const applyMode = useCallback((m: LocationMode) => {
    setModeState(m)
    snapshot = { ...snapshot, mode: m }
    try { localStorage.setItem(MODE_KEY, m) } catch { /* storage unavailable */ }
  }, [])

  const setMode = useCallback(async (m: LocationMode) => {
    // ask for the fix right away: inside the tap, so the browser's permission prompt is allowed
    if (m === 'my_location' && !snapshot.gps) void locateOnce(10_000)
    applyMode(m)
    if (uid) writeProfileMode(uid, m)
  }, [applyMode, locateOnce, uid, writeProfileMode])

  const profileId = profile?.id ?? null
  const profileMode = profile?.location_mode ?? null
  useEffect(() => {
    if (!uid || profileId !== uid) return
    if (!mode && (profileMode === 'islamabad' || profileMode === 'my_location')) {
      synced.current = `${uid}:${profileMode}`
      applyMode(profileMode)
    } else if (mode && profileMode !== mode) {
      writeProfileMode(uid, mode)
    } else if (mode) {
      synced.current = `${uid}:${mode}`
    }
  }, [uid, profileId, profileMode, mode, applyMode, writeProfileMode])

  // ---- demo pin
  const setDemoPin = useCallback((p: { lat: number; lng: number }) => {
    const c = clampDemoPin(p)
    setDemoPinState(c)
    snapshot = { ...snapshot, demoPin: c }
    try { localStorage.setItem(PIN_KEY, JSON.stringify(c)) } catch { /* storage unavailable */ }
  }, [])

  const refreshGps = useCallback(async (): Promise<ReportPoint | null> => {
    const r = await locateOnce(GPS_TIMEOUT_MS)
    return r.fix ? gpsPoint(r.fix) : null
  }, [locateOnce])

  // ---- demo responder units (my_location)
  const lastFetch = useRef<{ lat: number; lng: number; at: number } | null>(
    cached.current ? { lat: cached.current.lat, lng: cached.current.lng, at: cached.current.at } : null,
  )
  const inFlight = useRef(false)
  const lastError = useRef(0)
  const refineTimer = useRef<number | null>(null)
  useEffect(() => () => { if (refineTimer.current !== null) window.clearTimeout(refineTimer.current) }, [])

  const fetchUnits = useCallback(async (p: { lat: number; lng: number }, refine: boolean) => {
    if (inFlight.current) return
    inFlight.current = true
    if (!refine) setDemoUnitsState('loading')
    try {
      const res = await ensureDemoResponders({ lat: p.lat, lng: p.lng })
      const units = Array.isArray(res?.units) ? res.units : []
      lastFetch.current = { lat: p.lat, lng: p.lng, at: Date.now() }
      lastError.current = 0
      writeUnitsCache({ lat: p.lat, lng: p.lng, at: Date.now(), units })
      setDemoUnits(units)
      setDemoUnitsState('ok')
      if (!refine && units.some((u) => u.source === 'offset')) {
        if (refineTimer.current !== null) window.clearTimeout(refineTimer.current)
        refineTimer.current = window.setTimeout(() => { void fetchUnitsRef.current(p, true) }, UNITS_REFINE_MS)
      }
    } catch {
      if (!refine) {
        lastError.current = Date.now()
        setDemoUnitsState('error')
      }
    } finally {
      inFlight.current = false
    }
  }, [])
  const fetchUnitsRef = useRef(fetchUnits)
  useEffect(() => { fetchUnitsRef.current = fetchUnits }, [fetchUnits])

  useEffect(() => {
    if (mode !== 'my_location' || !gps) return
    if (!uid) { setDemoUnitsState((s) => (s === 'ok' ? s : 'signed_out')); return }
    // one answer per area: a successful fetch near here (even an empty one, e.g. outside Pakistan) is kept for hours,
    // and a failed one (429 / server down) is not retried on every GPS update, only after a pause or a manual retry
    const last = lastFetch.current
    if (last && distanceMeters(last, gps) < UNITS_REFETCH_M && Date.now() - last.at < UNITS_REFETCH_MS) {
      setDemoUnitsState((s) => (s === 'idle' || s === 'signed_out' ? 'ok' : s))
      return
    }
    if (Date.now() - lastError.current < UNITS_ERROR_BACKOFF_MS) return
    void fetchUnits(gps, false)
  }, [mode, gps, uid, fetchUnits])

  const refreshDemoUnits = useCallback(async () => {
    const p = snapshot.gps ?? (await locateOnce(GPS_TIMEOUT_MS)).fix
    if (!p || !uid) return
    lastError.current = 0
    await fetchUnits(p, false)
  }, [fetchUnits, locateOnce, uid])

  // ---- derived
  // my_location before the first fix: null (not the Islamabad pin), so report paths call getReportPointNow(), which
  // waits up to 4 s for GPS; the demo pin is the fallback only once GPS is blocked or unavailable.
  const gpsFailed = gpsState === 'denied' || gpsState === 'unavailable'
  const reportPoint = useMemo<ReportPoint | null>(() => {
    if (mode === 'my_location') return gps ? gpsPoint(gps) : gpsFailed ? demoPoint(demoPin) : null
    return demoPoint(demoPin)
  }, [mode, gps, gpsFailed, demoPin])

  const distanceKm = useMemo(() => (gps ? Math.round(distanceMeters(gps, ISLAMABAD) / 100) / 10 : null), [gps])

  const clientContext = useCallback((ui: Lang): ClientContext => {
    const mine = mode === 'my_location'
    return {
      lat: reportPoint?.lat ?? null,
      lng: reportPoint?.lng ?? null,
      accuracy_m: reportPoint?.accuracy_m ?? null,
      location_source: reportPoint ? reportPoint.source : null,
      location_mode: mode ?? 'islamabad',
      // raw GPS is only meaningful in my_location (the server's GPS-vs-spoken-place check)
      gps_lat: mine && gps ? gps.lat : null,
      gps_lng: mine && gps ? gps.lng : null,
      ui_language: ui,
    }
  }, [reportPoint, mode, gps])

  const value = useMemo<LocationModeFull>(() => ({
    mode, ready: true, reportPoint, gps, demoPin, setMode, setDemoPin, refreshGps, clientContext,
    gpsState, distanceKm, demoUnits, demoUnitsState, refreshDemoUnits, locateOnce,
  }), [mode, reportPoint, gps, demoPin, setMode, setDemoPin, refreshGps, clientContext,
    gpsState, distanceKm, demoUnits, demoUnitsState, refreshDemoUnits, locateOnce])

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useLocationMode(): LocationModeState {
  return useLocationModeFull()
}

/** Same state with the W2 additions typed as required (W2 components). */
export function useLocationModeFull(): LocationModeFull {
  const v = useContext(Ctx)
  if (!v) throw new Error('useLocationMode must be used inside <LocationModeProvider>')
  return v
}
