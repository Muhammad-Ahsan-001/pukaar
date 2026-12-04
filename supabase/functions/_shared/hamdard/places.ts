// Place names for the Hamdard location card ("I-8 Markaz?", docs/CONTRACT-PUKAAR.md §5.4) and spoken-place fallbacks.
// Nominatim is often unreachable from the Edge runtime (live QA 2026-12-04: geocode_cache stayed empty, every
// uncached lookup "not found"), so the card said "Demo location". Order here:
//   1. offline table of well-known Islamabad points (markaz, landmarks, the default demo pin) — instant, no network
//   2. Nominatim reverseGeocode() ∥ Photon (komoot, OpenStreetMap data, no Google) — first useful answer, capped
//   3. nearest sector centre within ~0.9 km (offline)
// Photon answers are written into geocode_cache under reverseGeocode()'s own key, so every worker reuses them.
import { distanceM, type GeoPoint, isValidLatLng, reverseGeocode } from '../geocode.ts'
import { adminClient } from '../supabase.ts'

const USER_AGENT = Deno.env.get('NOMINATIM_USER_AGENT')?.trim() || 'Pukaar-community-prototype/1.0'
const PHOTON = 'https://photon.komoot.io'
/** Islamabad / Rawalpindi box for Photon (minLon,minLat,maxLon,maxLat). */
const TWIN_CITIES_BBOX = '72.80,33.40,73.40,33.85'

/** Points checked on OpenStreetMap (Nominatim / Photon, 2026-12-04). r = radius in metres where the name applies. */
const PLACES: { name: string; lat: number; lng: number; r: number }[] = [
  { name: 'I-8 Markaz', lat: 33.6679, lng: 73.0745, r: 650 },
  { name: 'F-8 Markaz', lat: 33.7115, lng: 73.0396, r: 500 },
  { name: 'F-10 Markaz', lat: 33.6959, lng: 73.0125, r: 500 },
  { name: 'F-11 Markaz', lat: 33.6845, lng: 72.9887, r: 500 },
  { name: 'G-8 Markaz', lat: 33.6976, lng: 73.0496, r: 450 },
  { name: 'G-9 Markaz', lat: 33.6893, lng: 73.0325, r: 450 },
  { name: 'G-10 Markaz', lat: 33.6751, lng: 73.016, r: 450 },
  { name: 'G-11 Markaz', lat: 33.6688, lng: 72.9989, r: 450 },
  { name: 'G-13 Markaz', lat: 33.6523, lng: 72.9661, r: 450 },
  { name: 'G-15 Markaz', lat: 33.6326, lng: 72.9231, r: 450 },
  { name: 'I-10 Markaz', lat: 33.6477, lng: 73.039, r: 450 },
  { name: 'I-14 Markaz', lat: 33.6118, lng: 72.9676, r: 450 },
  { name: 'D-12 Markaz', lat: 33.7016, lng: 72.9482, r: 450 },
  { name: 'E-11 Markaz', lat: 33.6948, lng: 72.9701, r: 450 },
  { name: 'Jinnah Super, F-7 Markaz', lat: 33.7205, lng: 73.0563, r: 400 },
  { name: 'Faisal Masjid', lat: 33.7295, lng: 73.0372, r: 450 },
  { name: 'Blue Area', lat: 33.7118, lng: 73.063, r: 600 },
  { name: 'Zero Point', lat: 33.6936, lng: 73.0649, r: 350 },
  { name: 'PIMS Hospital', lat: 33.7023, lng: 73.0525, r: 350 },
  { name: 'Serena Hotel', lat: 33.7153, lng: 73.1018, r: 250 },
  // the default demo pin (map centre 33.6844, 73.0479) sits on Agha Shahi Avenue in G-9/4
  { name: 'G-9/4', lat: 33.6844, lng: 73.0479, r: 350 },
]

/** Sector centres (OpenStreetMap place nodes). Used only within SECTOR_RADIUS_M. */
const SECTORS: [string, number, number][] = [
  ['E-7', 33.7253, 73.0454], ['E-8', 33.7219, 73.0349], ['E-9', 33.7155, 73.0201], ['E-11', 33.6951, 72.9724],
  ['F-5', 33.7322, 73.0888], ['F-6', 33.7286, 73.0735], ['F-7', 33.7204, 73.0561], ['F-8', 33.7115, 73.0396],
  ['F-10', 33.6918, 73.0067], ['F-11', 33.6844, 72.9895], ['G-5', 33.7208, 73.0983], ['G-6', 33.7154, 73.0856],
  ['G-7', 33.7066, 73.069], ['G-8', 33.6967, 73.0509], ['G-9', 33.6914, 73.0307], ['G-10', 33.6777, 73.0187],
  ['G-11', 33.6687, 72.9987], ['G-12', 33.6595, 72.981], ['G-13', 33.6515, 72.9621], ['G-14', 33.6419, 72.9475],
  ['G-15', 33.6326, 72.923], ['H-8', 33.6803, 73.062], ['H-9', 33.6728, 73.0444], ['H-10', 33.6625, 73.0255],
  ['H-11', 33.6544, 73.0092], ['H-12', 33.6437, 72.992], ['H-13', 33.6367, 72.9755], ['I-8', 33.6689, 73.073],
  ['I-9', 33.6575, 73.0556], ['I-10', 33.6482, 73.0369], ['I-11', 33.6407, 73.0207], ['I-12', 33.6283, 73.0029],
  ['I-14', 33.6116, 72.9674], ['I-16', 33.5936, 72.9329], ['D-12', 33.7018, 72.9486],
]
const SECTOR_RADIUS_M = 900

/** Exact well-known point (markaz / landmark / default demo pin) near p, e.g. "I-8 Markaz, Islamabad". */
export function knownPlaceLabel(p: GeoPoint): string | null {
  let best: { name: string; d: number } | null = null
  for (const k of PLACES) {
    const d = distanceM(p, k)
    if (d <= k.r && (!best || d < best.d)) best = { name: k.name, d }
  }
  return best ? `${best.name}, Islamabad` : null
}

/** Nearest sector centre within ~0.9 km, e.g. "G-9, Islamabad". */
export function sectorLabel(p: GeoPoint): string | null {
  let best: { name: string; d: number } | null = null
  for (const [name, lat, lng] of SECTORS) {
    const d = distanceM(p, { lat, lng })
    if (d <= SECTOR_RADIUS_M && (!best || d < best.d)) best = { name, d }
  }
  return best ? `${best.name}, Islamabad` : null
}

interface PhotonProps {
  name?: string; osm_key?: string; osm_value?: string; district?: string; locality?: string; street?: string; city?: string; county?: string
}
interface PhotonFeature { properties?: PhotonProps; geometry?: { coordinates?: [number, number] } }

const SECTOR_CODE = /^[D-I]-\d{1,2}(\/\d)?$/i

function cityName(pr: PhotonProps): string | null {
  const c = pr.city || pr.county || null
  if (!c) return null
  return /rawalpindi/i.test(c) ? 'Rawalpindi' : /islamabad|blue area|^zone\s+[ivx\d]+$/i.test(c.trim()) ? 'Islamabad' : c
}

/**
 * Short label from Photon properties. Reverse: the sub-sector / sector reads best ("G-6/2, Islamabad"), then a named
 * landmark, then the area. Search: the matched place's own name (a road gives way to its sector).
 */
function photonLabel(pr: PhotonProps | undefined, mode: 'reverse' | 'search'): string | null {
  if (!pr) return null
  const road = pr.osm_key === 'highway' || pr.osm_key === 'railway' || pr.osm_value === 'busway'
  const sector = [pr.locality, pr.district].find((v) => v && SECTOR_CODE.test(v.trim())) ?? null
  const landmark = pr.name && !road && ['amenity', 'tourism', 'healthcare', 'historic', 'shop', 'office', 'building', 'place'].includes(pr.osm_key ?? '')
    ? pr.name : null
  const first = mode === 'reverse'
    ? sector || landmark || pr.district || pr.locality || pr.street || pr.name || null
    : (!road && pr.name) || sector || pr.district || pr.locality || pr.name || pr.street || null
  const parts: string[] = []
  for (const v of [first, cityName(pr)]) {
    const t = (v ?? '').trim()
    if (t && !parts.some((x) => x.toLowerCase() === t.toLowerCase())) parts.push(t)
  }
  return parts.join(', ') || null
}

async function photonFetch(url: URL, timeoutMs: number): Promise<PhotonFeature[]> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) {
      console.warn('[places] photon http', res.status)
      await res.body?.cancel()
      return []
    }
    const j = await res.json() as { features?: PhotonFeature[] }
    return Array.isArray(j.features) ? j.features : []
  } catch (e) {
    console.warn('[places] photon failed', e instanceof Error ? e.message : e)
    return []
  }
}

/** Photon reverse geocode (OpenStreetMap). Never throws; null when unknown. */
export async function photonReverse(p: GeoPoint, timeoutMs = 2000): Promise<string | null> {
  const url = new URL(`${PHOTON}/reverse`)
  url.searchParams.set('lat', String(p.lat))
  url.searchParams.set('lon', String(p.lng))
  url.searchParams.set('lang', 'en')
  url.searchParams.set('limit', '1')
  const f = (await photonFetch(url, timeoutMs))[0]
  return photonLabel(f?.properties, 'reverse')
}

/** Another city named in the query: never "find" it inside the twin-cities box. */
const OTHER_CITY = /\b(karachi|lahore|peshawar|quetta|multan|faisalabad|sialkot|hyderabad|gujranwala|murree|abbottabad|daska|sukkur)\b|کراچی|لاہور|پشاور|کوئٹہ|ملتان|فیصل\s*آباد|سیالکوٹ|مری/i
const GENERIC_TOKENS = new Set(['islamabad', 'rawalpindi', 'pindi', 'pakistan', 'near', 'road', 'street', 'the', 'sector', 'block', 'main', 'chowk', 'gate', 'paas', 'markaz', 'market', 'flyover'])
const SECTOR_IN_TEXT = /\b([d-i])\s*-?\s*(\d{1,2})\b/i

function tokens(t: string): string[] {
  return t.toLowerCase().replace(/[^a-z0-9؀-ۿ/\-\s]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !GENERIC_TOKENS.has(w))
}

/** Photon forward search, biased to a point and bounded to the twin cities in Islamabad mode. Never throws. */
export async function photonSearch(query: string, o: { bias?: GeoPoint; bounded?: boolean; timeoutMs?: number } = {}): Promise<{ lat: number; lng: number; label: string }[]> {
  const q = query.trim()
  if (!q) return []
  if (o.bounded !== false && OTHER_CITY.test(q)) return []
  const want = tokens(q.replace(SECTOR_IN_TEXT, ' '))
  const sec = SECTOR_IN_TEXT.exec(q)
  const wantSector = sec ? `${sec[1].toLowerCase()}-${sec[2]}` : null
  const url = new URL(`${PHOTON}/api/`)
  url.searchParams.set('q', q)
  url.searchParams.set('limit', '3')
  url.searchParams.set('lang', 'en')
  if (o.bias) {
    url.searchParams.set('lat', String(o.bias.lat))
    url.searchParams.set('lon', String(o.bias.lng))
  }
  if (o.bounded !== false) url.searchParams.set('bbox', TWIN_CITIES_BBOX)
  const out: { lat: number; lng: number; label: string }[] = []
  for (const f of await photonFetch(url, o.timeoutMs ?? 2500)) {
    const c = f.geometry?.coordinates
    const pr = f.properties ?? {}
    const label = photonLabel(pr, 'search')
    if (!c || !label || !isValidLatLng(c[1], c[0])) continue
    if (o.bias && distanceM({ lat: c[1], lng: c[0] }, o.bias) > 60_000) continue
    // Photon is fuzzy ("Rawal Dam chowk" -> a colony on Rawal Road): keep a hit only when its own name carries at least
    // half of the words said, and the same sector when one was said ("Meezan Bank F-10" never lands in F-8)
    const have = tokens(pr.name ?? '')
    const hits = want.filter((w) => have.some((h) => h === w || (w.length >= 4 && (h.startsWith(w) || w.startsWith(h))))).length
    if (want.length && hits < Math.ceil(want.length / 2)) continue
    if (wantSector) {
      const where = [pr.name, pr.district, pr.locality, pr.street].filter(Boolean).join(' ').toLowerCase().replace(/\s*-\s*/g, '-')
      if (!new RegExp(`(^|[^a-z0-9])${wantSector}($|[^0-9])`).test(where)) continue
    }
    out.push({ lat: c[1], lng: c[0], label })
  }
  return out
}

const mem = new Map<string, { at: number; label: string }>()
const MEM_TTL_MS = 24 * 3600_000

function settleWithin<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([p.catch(() => fallback), new Promise<T>((r) => { timer = setTimeout(() => r(fallback), ms) })]).finally(() => clearTimeout(timer))
}

/**
 * Short place name for a report point ("I-8 Markaz, Islamabad", "G-9/4, Islamabad"), or null. Known points answer
 * instantly; otherwise Nominatim and Photon race within `timeoutMs` (default 2.5 s); then the nearest sector.
 */
export async function placeLabel(p: GeoPoint | null | undefined, o: { timeoutMs?: number } = {}): Promise<string | null> {
  if (!p || !isValidLatLng(p.lat, p.lng)) return null
  const known = knownPlaceLabel(p)
  if (known) return known
  const cell = `${p.lat.toFixed(3)},${p.lng.toFixed(3)}`
  const m = mem.get(cell)
  if (m && Date.now() - m.at < MEM_TTL_MS) return m.label
  const ms = Math.max(300, o.timeoutMs ?? 2500)
  const nomP = settleWithin(reverseGeocode(p, { lang: 'en' }).then((r) => r?.label ?? null), ms, null)
  const photonP = settleWithin(photonReverse(p, ms), ms, null)
  // Nominatim wins when it answers; Photon fills in when Nominatim is blocked / slow
  const [nom, ph] = await Promise.all([nomP, photonP])
  const label = nom ?? ph ?? sectorLabel(p)
  if (label) mem.set(cell, { at: Date.now(), label })
  if (!nom && ph) {
    // same key as geocode.ts reverseGeocode(), so later lookups (any worker) hit the cache instead of Nominatim
    try {
      adminClient().from('geocode_cache')
        .upsert({ query_norm: `rev:${cell}:en`, bias_key: 'rev', lat: p.lat, lng: p.lng, label: ph }, { onConflict: 'query_norm,bias_key' })
        .then(({ error }) => { if (error) console.warn('[places] cache write failed', error.message) }, () => {})
    } catch (e) {
      console.warn('[places] cache write skipped', e instanceof Error ? e.message : e)
    }
  }
  return label
}
