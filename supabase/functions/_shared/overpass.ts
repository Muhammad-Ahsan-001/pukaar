// Real nearby responder places from OpenStreetMap via the Overpass API (docs/CONTRACT-PUKAAR.md §4.2, owner W2).
// Best-effort only: a slow or failing Overpass never blocks demo units (plausible offsets are the main path).
// The query is sent for the ~1 km cell centre (lat/lng rounded to 2 decimals), never the exact GPS point, and the
// classified result is cached per cell in public.osm_poi_cache for 7 days (service role; RLS on, no policies).
import type { OrgType } from './contract.ts'
import { adminClient } from './supabase.ts'

/** The org types temporary demo units are made for (§3.3). */
export const DEMO_UNIT_TYPES = ['rescue_1122', 'fire', 'police', 'hospital', 'pharmacy', 'food_bank'] as const satisfies readonly OrgType[]
export type DemoUnitType = (typeof DEMO_UNIT_TYPES)[number]

export interface OsmPoi {
  type: DemoUnitType
  /** display name from OSM (English name first), or null when the place has no name */
  name: string | null
  lat: number
  lng: number
  /** 'node/123' | 'way/456' | 'relation/789' */
  ref: string
}

/** OVERPASS_URL (optional secret) first, then the public main instance and one mirror; a busy server (502/429/504
 *  answer or an HTML error page) moves on to the next one within the same time budget. */
const OVERPASS_URLS = [...new Set([
  (Deno.env.get('OVERPASS_URL') ?? '').trim(),
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
].filter(Boolean))]
const USER_AGENT = Deno.env.get('NOMINATIM_USER_AGENT')?.trim() || 'Pukaar-community-prototype/1.0'
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000
const MAX_ELEMENTS = 250

/** ~1.1 km cell key shared with demo_anchor_key: '<lat2>:<lng2>'. */
export function cellKey(lat: number, lng: number): string {
  return `${lat.toFixed(2)}:${lng.toFixed(2)}`
}

function cellCentre(lat: number, lng: number): { lat: number; lng: number } {
  return { lat: Math.round(lat * 100) / 100, lng: Math.round(lng * 100) / 100 }
}

function buildQuery(lat: number, lng: number, radiusM: number, timeoutS: number): string {
  const a = `(around:${Math.round(radiusM)},${lat.toFixed(4)},${lng.toFixed(4)})`
  return `[out:json][timeout:${timeoutS}];
(
  nwr["amenity"="police"]${a};
  nwr["amenity"="fire_station"]${a};
  nwr["amenity"="hospital"]${a};
  nwr["healthcare"="hospital"]${a};
  nwr["amenity"="pharmacy"]${a};
  nwr["emergency"="ambulance_station"]${a};
  nwr["name"~"1122|Rescue",i]${a};
  nwr["social_facility"="food_bank"]${a};
  nwr["amenity"="food_bank"]${a};
  nwr["name"~"Saylani|Dastarkhwan|Langar",i]${a};
);
out center tags ${MAX_ELEMENTS};`
}

interface OverpassElement {
  type: 'node' | 'way' | 'relation'
  id: number
  lat?: number
  lon?: number
  center?: { lat: number; lon: number }
  tags?: Record<string, string>
}

/** Map one OSM element to a demo unit type (most specific tag first). */
function classify(tags: Record<string, string>): DemoUnitType | null {
  const name = `${tags['name:en'] ?? ''} ${tags.name ?? ''}`
  const amenity = tags.amenity ?? ''
  if (tags.emergency === 'ambulance_station' || /\b1122\b|rescue\s*1122/i.test(name)) return 'rescue_1122'
  if (amenity === 'fire_station') return 'fire'
  if (amenity === 'police') return 'police'
  if (amenity === 'hospital' || tags.healthcare === 'hospital') return 'hospital'
  if (amenity === 'pharmacy' || tags.healthcare === 'pharmacy') return 'pharmacy'
  if (tags.social_facility === 'food_bank' || amenity === 'food_bank' || /saylani|dastarkhwan|langar/i.test(name)) {
    return 'food_bank'
  }
  if (/\brescue\b/i.test(name)) return 'rescue_1122'
  return null
}

function cleanName(tags: Record<string, string>): string | null {
  const raw = (tags['name:en'] || tags.name || tags.operator || '').replace(/\s+/g, ' ').trim()
  if (raw.length < 2) return null
  return raw.length > 120 ? raw.slice(0, 120).trim() : raw
}

function parse(elements: OverpassElement[]): OsmPoi[] {
  const out: OsmPoi[] = []
  const seen = new Set<string>()
  for (const el of elements) {
    const lat = el.lat ?? el.center?.lat
    const lng = el.lon ?? el.center?.lon
    if (typeof lat !== 'number' || typeof lng !== 'number' || !el.tags) continue
    const type = classify(el.tags)
    if (!type) continue
    const ref = `${el.type}/${el.id}`
    if (seen.has(ref)) continue
    seen.add(ref)
    out.push({ type, name: cleanName(el.tags), lat, lng, ref })
  }
  return out
}

async function readCache(key: string): Promise<OsmPoi[] | null> {
  try {
    const { data, error } = await adminClient()
      .from('osm_poi_cache')
      .select('payload, fetched_at')
      .eq('cell_key', key)
      .maybeSingle()
    if (error || !data) return null
    const age = Date.now() - new Date(data.fetched_at as string).getTime()
    if (!(age >= 0 && age < CACHE_TTL_MS)) return null
    const pois = (data.payload as { pois?: OsmPoi[] } | null)?.pois
    return Array.isArray(pois) ? pois : null
  } catch {
    return null
  }
}

async function writeCache(key: string, pois: OsmPoi[]): Promise<void> {
  try {
    await adminClient()
      .from('osm_poi_cache')
      .upsert({ cell_key: key, payload: { pois }, fetched_at: new Date().toISOString() }, { onConflict: 'cell_key' })
  } catch (e) {
    console.warn('[overpass] cache write failed', e instanceof Error ? e.message : e)
  }
}

/**
 * Responder-type places within radiusM of the point's cell (cached 7 days). Returns null when Overpass failed or
 * timed out (nothing cached in that case), [] when it answered with no matching places. Never throws.
 */
export async function nearbyResponderPois(
  lat: number,
  lng: number,
  o: { radiusM?: number; timeoutMs?: number } = {},
): Promise<{ pois: OsmPoi[]; cached: boolean } | null> {
  const radiusM = Math.min(Math.max(o.radiusM ?? 8000, 1000), 15000)
  const timeoutMs = Math.min(Math.max(o.timeoutMs ?? 8000, 1000), 20000)
  const c = cellCentre(lat, lng)
  const key = `${cellKey(c.lat, c.lng)}:r${Math.round(radiusM / 1000)}`

  const hit = await readCache(key)
  if (hit) return { pois: hit, cached: true }

  const deadline = Date.now() + timeoutMs
  // + 800 m so the cell rounding never drops a place right next to the user
  const body = new URLSearchParams({ data: buildQuery(c.lat, c.lng, radiusM + 800, Math.max(1, Math.floor(timeoutMs / 1000))) }).toString()
  for (const url of OVERPASS_URLS) {
    const left = deadline - Date.now()
    if (left < 800) break
    const elements = await fetchElements(url, body, left)
    if (!elements) continue
    const pois = parse(elements)
    await writeCache(key, pois)
    return { pois, cached: false }
  }
  return null
}

/** One Overpass endpoint; null on HTTP error, timeout, HTML error page or a runtime-error remark. */
async function fetchElements(url: string, body: string, timeoutMs: number): Promise<OverpassElement[] | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const host = (() => { try { return new URL(url).host } catch { return 'overpass' } })()
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT, Accept: 'application/json' },
      body,
      signal: ctrl.signal,
    })
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) {
      console.warn('[overpass]', host, 'HTTP', res.status)
      await res.body?.cancel().catch(() => undefined)
      return null
    }
    const data = (await res.json()) as { elements?: OverpassElement[]; remark?: string }
    if (data.remark && /runtime error|timed out|out of memory/i.test(data.remark)) {
      console.warn('[overpass]', host, 'remark', data.remark.slice(0, 160))
      return null
    }
    return Array.isArray(data.elements) ? data.elements : []
  } catch (e) {
    console.warn('[overpass]', host, 'failed', e instanceof Error ? e.name : e)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Haversine distance in metres. */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(s))
}

/** Nearest place per type (named places preferred when within 1.5x the nearest unnamed one). */
export function nearestPerType(pois: OsmPoi[], from: { lat: number; lng: number }): Map<DemoUnitType, OsmPoi> {
  const best = new Map<DemoUnitType, { poi: OsmPoi; score: number }>()
  for (const p of pois) {
    const d = distanceM(from, p)
    const score = p.name ? d : d * 1.5
    const cur = best.get(p.type)
    if (!cur || score < cur.score) best.set(p.type, { poi: p, score })
  }
  return new Map([...best].map(([t, v]) => [t, v.poi]))
}
