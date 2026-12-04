// Temporary demo responder units around a point (my-location mode; docs/CONTRACT-PUKAAR.md §4.2, §3.3, §8.3; spec §5).
// Owner: W2. For each of rescue_1122, fire, police, hospital, pharmacy, food_bank that has no active unit serving the
// point, a temporary organisation is made (is_demo, expires in 24 h, owned by the seeded demo account of that type so
// its Quick Access dashboard rings):
//   1. at the real nearest OSM place of that type (Overpass, cached per cell) when it answers within ~3.5 s;
//   2. otherwise at a plausible 1-4 km offset (SQL ensure_offset_demo_units, instant) — and Overpass keeps going in
//      background(); when it answers, offset units nothing was routed to yet are moved to the real places.
// Never throws for Overpass problems; a missing W2 migration degrades to an empty answer.
import type { DemoRespondersResponse, OrgType } from './contract.ts'
import { background } from './http.ts'
import { cellKey, DEMO_UNIT_TYPES, distanceM, nearbyResponderPois, nearestPerType, type DemoUnitType, type OsmPoi } from './overpass.ts'
import { adminClient } from './supabase.ts'

/** How long the request waits for Overpass before using offsets (the rest of timeoutMs continues in background). */
const INLINE_OVERPASS_MS = 3500
/** Runaway guard shared with the SQL fallback: temporary units created per hour across all callers. */
const HOURLY_CAP = 200
/** A real place must be at most this far from the point (the unit's service radius is 15 km). */
const MAX_POI_DISTANCE_M = 12000

const GENERIC_NAME: Record<DemoUnitType, string> = {
  rescue_1122: 'Rescue 1122 Unit',
  fire: 'Fire Station',
  police: 'Police Station',
  hospital: 'Hospital',
  pharmacy: 'Pharmacy',
  food_bank: 'Food Bank',
}

interface NearRow {
  org_id: string
  name: string
  org_type: string
  lat: number
  lng: number
  source: string
  is_demo: boolean
  expires_at: string | null
  distance_m: number
}

/** Same box as SQL demo_point_allowed(): Pakistan, generously. */
export function demoPointAllowed(lat: number, lng: number): boolean {
  return lat >= 23.0 && lat <= 37.5 && lng >= 60.5 && lng <= 78.0
}

function isMissingRpc(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST202' || e.code === '42883' || /could not find the function/i.test(e.message ?? '')))
}

async function unitsNear(lat: number, lng: number): Promise<NearRow[] | null> {
  const { data, error } = await adminClient().rpc('demo_units_near', { p_lat: lat, p_lng: lng })
  if (error) {
    if (isMissingRpc(error)) console.error('[demoUnits] demo_units_near missing: apply 20261204001200_w2_location.sql')
    else console.error('[demoUnits] demo_units_near failed', error.code, error.message)
    return null
  }
  return ((data ?? []) as NearRow[]).filter((r) => (DEMO_UNIT_TYPES as readonly string[]).includes(r.org_type))
}

async function underHourlyCap(): Promise<boolean> {
  const since = new Date(Date.now() - 3600_000).toISOString()
  const { count, error } = await adminClient()
    .from('organizations')
    .select('id', { count: 'exact', head: true })
    .in('source', ['offset', 'overpass'])
    .gte('created_at', since)
  if (error) return true // the SQL fallback enforces the same cap
  return (count ?? 0) < HOURLY_CAP
}

/** Create (or upgrade offset units to) temporary units at the nearest real places of the given types. */
async function placeOsmUnits(lat: number, lng: number, pois: OsmPoi[], types: readonly DemoUnitType[]): Promise<number> {
  const point = { lat, lng }
  const near = nearestPerType(pois.filter((p) => distanceM(point, p) <= MAX_POI_DISTANCE_M), point)
  const cell = cellKey(lat, lng)
  let placed = 0
  await Promise.all(types.map(async (type) => {
    const poi = near.get(type)
    if (!poi) return
    const { data, error } = await adminClient().rpc('upsert_demo_unit', {
      p_org_type: type,
      p_name: `${poi.name ?? GENERIC_NAME[type]} (Demo)`,
      p_lat: poi.lat,
      p_lng: poi.lng,
      p_source: 'overpass',
      p_osm_ref: poi.ref,
      p_anchor_key: `${cell}:${type}`,
    })
    if (error) console.warn('[demoUnits] upsert_demo_unit failed', type, error.code, error.message)
    else if (data) placed++
  }))
  return placed
}

const sleep = (ms: number) => new Promise<'slow'>((r) => setTimeout(() => r('slow'), ms))

/**
 * Make sure every demo type has an active unit serving (lat, lng); returns the serving unit per type.
 * `source` is 'overpass' / 'offset' for temporary demo units and 'existing' for seeded or registered organisations.
 */
export async function ensureDemoUnits(
  lat: number,
  lng: number,
  o: { radiusM?: number; timeoutMs?: number } = {},
): Promise<DemoRespondersResponse> {
  const empty: DemoRespondersResponse = { created: 0, existing: 0, covered_types: [], units: [] }
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return empty

  const before = await unitsNear(lat, lng)
  if (!before) return empty
  const beforeIds = new Set(before.map((u) => u.org_id))
  const missing = DEMO_UNIT_TYPES.filter((t) => !before.some((u) => u.org_type === t))

  if (missing.length && demoPointAllowed(lat, lng) && (await underHourlyCap())) {
    const timeoutMs = Math.min(Math.max(o.timeoutMs ?? 8000, 1000), 20000)
    const overpass = nearbyResponderPois(lat, lng, { radiusM: o.radiusM, timeoutMs })
    const quick = await Promise.race([overpass, sleep(Math.min(INLINE_OVERPASS_MS, timeoutMs))])
    if (quick && quick !== 'slow') await placeOsmUnits(lat, lng, quick.pois, missing)

    // every type still uncovered: instant plausible offsets
    const { error } = await adminClient().rpc('ensure_offset_demo_units', { p_lat: lat, p_lng: lng })
    if (error) console.error('[demoUnits] ensure_offset_demo_units failed', error.code, error.message)

    if (quick === 'slow') {
      // Overpass is still working: refine the offset units in place when (if) it answers
      background(overpass.then((r) => (r ? placeOsmUnits(lat, lng, r.pois, missing) : 0)))
    }
  }

  const after = (await unitsNear(lat, lng)) ?? before
  const units: DemoRespondersResponse['units'] = after.map((u) => ({
    org_id: u.org_id,
    name: u.name,
    org_type: u.org_type as OrgType,
    lat: u.lat,
    lng: u.lng,
    source: u.is_demo && (u.source === 'overpass' || u.source === 'offset') ? u.source : 'existing',
    expires_at: u.is_demo ? u.expires_at : null,
  }))
  const created = after.filter((u) => !beforeIds.has(u.org_id)).length
  return {
    created,
    existing: after.length - created,
    covered_types: [...new Set(after.map((u) => u.org_type as OrgType))],
    units,
  }
}
