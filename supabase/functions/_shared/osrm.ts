// Road ETA from the OSRM public demo server (spec §8 smart dispatch; P2-coord). Not AI: plain routing maths.
//   roadEta(from, to)            one pair (OSRM `route`)
//   etaMatrix(sources, dests)    many pairs in as few requests as possible (OSRM `table`)
//   etasTo(origins, dest)        units -> incident (the dispatch case)
// Politeness: at most 1 request per second per instance (queued, max 2 waiting, else fallback), 3 s timeout, a
// 60 s circuit breaker after a failure. Cache: in-memory (6 h) + DB table public.osrm_cache (7 days, service role,
// keyed by points rounded to ~100 m). Every miss falls back to straight line x 1.4 at 30 km/h
// (dispatchRules.straightLineEtaS), labelled eta_source 'straight_line'. Never throws.
import { STRAIGHT_LINE_FACTOR, straightLineEtaS } from './dispatchRules.ts'
import { distanceM, type GeoPoint } from './geocode.ts'
import { background } from './http.ts'
import { adminClient } from './supabase.ts'

export type EtaSource = 'osrm' | 'straight_line'

export interface RoadEta {
  eta_s: number
  distance_m: number
  source: EtaSource
  cached: boolean
}

const OSRM_BASE = (Deno.env.get('OSRM_BASE_URL') ?? 'https://router.project-osrm.org').replace(/\/+$/, '')
const TIMEOUT_MS = 3000
const MIN_GAP_MS = 1000
const MAX_WAITING = 2
const MEM_TTL_MS = 6 * 3600_000
const DB_TTL_MS = 7 * 86_400_000
const BREAKER_MS = 60_000
/** Coordinates per table request (the demo server accepts ~100; stay well below). */
const MAX_COORDS = 60
const MEM_MAX = 5000
const UA = 'Pukaar/1.0 (community emergency coordination demo)'

const mem = new Map<string, { eta_s: number; distance_m: number; at: number }>()
let lastCallAt = 0
let waiting = 0
let queue: Promise<void> = Promise.resolve()
let breakerUntil = 0

function valid(p: GeoPoint | null | undefined): p is GeoPoint {
  return Boolean(p) && Number.isFinite(p!.lat) && Number.isFinite(p!.lng) && Math.abs(p!.lat) <= 90 && Math.abs(p!.lng) <= 180 &&
    !(p!.lat === 0 && p!.lng === 0)
}

/** Cache key: both ends rounded to 3 decimals (~110 m). */
export function cacheKey(from: GeoPoint, to: GeoPoint): string {
  return `${from.lat.toFixed(3)},${from.lng.toFixed(3)}>${to.lat.toFixed(3)},${to.lng.toFixed(3)}`
}

/** Straight line x 1.4 at 30 km/h (the Phase 1 estimate). */
export function fallbackEta(from: GeoPoint, to: GeoPoint): RoadEta {
  const d = valid(from) && valid(to) ? distanceM(from, to) : 0
  return { eta_s: straightLineEtaS(d), distance_m: Math.round(d * STRAIGHT_LINE_FACTOR), source: 'straight_line', cached: false }
}

function memGet(key: string): RoadEta | null {
  const hit = mem.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > MEM_TTL_MS) {
    mem.delete(key)
    return null
  }
  return { eta_s: hit.eta_s, distance_m: hit.distance_m, source: 'osrm', cached: true }
}

function memSet(key: string, eta_s: number, distance_m: number): void {
  if (mem.size >= MEM_MAX) {
    const first = mem.keys().next().value
    if (first) mem.delete(first)
  }
  mem.set(key, { eta_s, distance_m, at: Date.now() })
}

async function dbGet(keys: string[]): Promise<Map<string, RoadEta>> {
  const out = new Map<string, RoadEta>()
  if (!keys.length) return out
  try {
    const since = new Date(Date.now() - DB_TTL_MS).toISOString()
    const { data, error } = await adminClient().from('osrm_cache').select('cache_key, duration_s, distance_m')
      .in('cache_key', keys.slice(0, 200)).gte('fetched_at', since)
    if (error) return out
    for (const r of (data ?? []) as { cache_key: string; duration_s: number; distance_m: number }[]) {
      out.set(r.cache_key, { eta_s: r.duration_s, distance_m: r.distance_m, source: 'osrm', cached: true })
      memSet(r.cache_key, r.duration_s, r.distance_m)
    }
  } catch { /* cache is best effort */ }
  return out
}

function dbPut(rows: { cache_key: string; duration_s: number; distance_m: number }[]): void {
  if (!rows.length) return
  background((async () => {
    try {
      const now = new Date().toISOString()
      await adminClient().from('osrm_cache').upsert(rows.slice(0, 500).map((r) => ({ ...r, fetched_at: now })), { onConflict: 'cache_key' })
    } catch { /* best effort */ }
  })())
}

/** Wait for this instance's 1 request/second slot. false = too many already waiting (use the fallback). */
async function slot(): Promise<boolean> {
  if (Date.now() < breakerUntil) return false
  if (waiting >= MAX_WAITING) return false
  waiting += 1
  const mine = queue.then(async () => {
    const wait = lastCallAt + MIN_GAP_MS - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    lastCallAt = Date.now()
  })
  queue = mine.catch(() => {})
  try {
    await mine
    return true
  } finally {
    waiting -= 1
  }
}

async function osrmGet(path: string): Promise<Record<string, unknown> | null> {
  if (!(await slot())) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${OSRM_BASE}${path}`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal })
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) breakerUntil = Date.now() + BREAKER_MS
      await res.body?.cancel()
      return null
    }
    const body = await res.json() as Record<string, unknown>
    return body?.code === 'Ok' ? body : null
  } catch (e) {
    breakerUntil = Date.now() + BREAKER_MS
    console.warn('[osrm] request failed, using straight-line ETAs for 60 s', e instanceof Error ? e.message : String(e))
    return null
  } finally {
    clearTimeout(timer)
  }
}

const coord = (p: GeoPoint) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`

/** Road ETA for one pair (OSRM route). Never throws. */
export async function roadEta(from: GeoPoint, to: GeoPoint): Promise<RoadEta> {
  if (!valid(from) || !valid(to)) return fallbackEta(from, to)
  const key = cacheKey(from, to)
  const m = memGet(key)
  if (m) return m
  const d = (await dbGet([key])).get(key)
  if (d) return d
  const body = await osrmGet(`/route/v1/driving/${coord(from)};${coord(to)}?overview=false&alternatives=false&steps=false`)
  const route = Array.isArray(body?.routes) ? (body!.routes as { duration?: number; distance?: number }[])[0] : null
  if (route && Number.isFinite(route.duration) && Number.isFinite(route.distance)) {
    const eta_s = Math.round(route.duration as number)
    const distance_m = Math.round(route.distance as number)
    memSet(key, eta_s, distance_m)
    dbPut([{ cache_key: key, duration_s: eta_s, distance_m }])
    return { eta_s, distance_m, source: 'osrm', cached: false }
  }
  return fallbackEta(from, to)
}

/**
 * Road ETAs for every source x destination pair: memory cache -> DB cache -> OSRM table (chunked, polite) ->
 * straight-line fallback. result[i][j] = sources[i] -> destinations[j]. Never throws.
 */
export async function etaMatrix(sources: GeoPoint[], destinations: GeoPoint[]): Promise<RoadEta[][]> {
  const out: (RoadEta | null)[][] = sources.map((s) => destinations.map((d) => (valid(s) && valid(d) ? memGet(cacheKey(s, d)) : fallbackEta(s, d))))
  const missingKeys: string[] = []
  sources.forEach((s, i) => destinations.forEach((d, j) => { if (!out[i][j]) missingKeys.push(cacheKey(s, d)) }))
  if (missingKeys.length) {
    const fromDb = await dbGet([...new Set(missingKeys)])
    sources.forEach((s, i) => destinations.forEach((d, j) => {
      if (!out[i][j]) out[i][j] = fromDb.get(cacheKey(s, d)) ?? null
    }))
  }
  // sources that still miss at least one destination -> OSRM table, in chunks
  const dests = destinations.filter(valid)
  const needRows = sources.map((_, i) => i).filter((i) => out[i].some((x) => !x))
  if (needRows.length && dests.length && dests.length < MAX_COORDS) {
    const per = Math.max(1, MAX_COORDS - dests.length)
    const fresh: { cache_key: string; duration_s: number; distance_m: number }[] = []
    for (let k = 0; k < needRows.length; k += per) {
      const rows = needRows.slice(k, k + per)
      const pts = [...rows.map((i) => sources[i]), ...dests]
      const srcIdx = rows.map((_, n) => n).join(';')
      const dstIdx = dests.map((_, n) => rows.length + n).join(';')
      const body = await osrmGet(`/table/v1/driving/${pts.map(coord).join(';')}?sources=${srcIdx}&destinations=${dstIdx}&annotations=duration,distance`)
      if (!body) break
      const dur = body.durations as (number | null)[][] | undefined
      const dist = body.distances as (number | null)[][] | undefined
      rows.forEach((i, n) => {
        dests.forEach((d, m) => {
          const t = dur?.[n]?.[m]
          if (t == null || !Number.isFinite(t)) return
          const dm = dist?.[n]?.[m]
          const eta_s = Math.round(t)
          const distance_m = Math.round(dm != null && Number.isFinite(dm) ? dm : distanceM(sources[i], d) * STRAIGHT_LINE_FACTOR)
          const key = cacheKey(sources[i], d)
          memSet(key, eta_s, distance_m)
          fresh.push({ cache_key: key, duration_s: eta_s, distance_m })
          const j = destinations.indexOf(d)
          if (j >= 0 && !out[i][j]) out[i][j] = { eta_s, distance_m, source: 'osrm', cached: false }
        })
      })
    }
    dbPut(fresh)
  }
  return out.map((row, i) => row.map((x, j) => x ?? fallbackEta(sources[i], destinations[j])))
}

/** Road ETAs from each origin to one destination (units -> incident). Never throws. */
export async function etasTo(origins: GeoPoint[], dest: GeoPoint): Promise<RoadEta[]> {
  if (!origins.length) return []
  const m = await etaMatrix(origins, [dest])
  return m.map((row) => row[0])
}

/** "7 min" / "7 منٹ" for an ETA in seconds (at least 1 minute). */
export function etaMinutes(etaS: number | null | undefined): number | null {
  return etaS == null || !Number.isFinite(etaS) ? null : Math.max(1, Math.round(etaS / 60))
}
