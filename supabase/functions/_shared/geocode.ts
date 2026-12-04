// Geocoding + small geo helpers for the report pipeline and Hamdard (docs/CONTRACT-PUKAAR.md §2.6, §4.2). Owner: W4.
// geocode(): OpenStreetMap Nominatim only (no Google APIs), biased to a viewbox around the report point or, with no
// bias, to Islamabad / Rawalpindi; answers far from the bias are rejected. Spoken place names are normalised first
// (normalizePlaceQuery: "Faisal Masjid gate 2 ke paas" -> "Faisal Mosque, Islamabad"; sector codes "i8" -> "I-8").
// reverseGeocode(): short label ("I-8 Markaz, Islamabad") for the Hamdard location card, cached per ~100 m cell.
// Results are cached in memory (per worker) and in public.geocode_cache (W4 migration; a missing table is ignored).
import { ISLAMABAD } from './config.ts'
// Photon fallback (places.ts imports this module too: the cycle is safe, neither side uses the other at load time)
import { photonSearch } from './hamdard/places.ts'
import { adminClient } from './supabase.ts'

export interface GeoPoint { lat: number; lng: number }
export interface GeocodeResult extends GeoPoint { label: string; source: 'nominatim' | 'cache'; query: string }
export interface GeocodeOptions {
  /** bias point (demo pin / GPS); default Islamabad with its fixed viewbox */
  bias?: GeoPoint
  /** true = only results inside the viewbox */
  bounded?: boolean
  /** label language */
  lang?: 'en' | 'ur'
}

/** Reject geocoder answers further than this from the twin-cities centre (bounded=0 can return Lahore). */
const MAX_DISTANCE_FROM_BIAS_M = 60_000
const REQUEST_TIMEOUT_MS = 6000
/** Viewbox half-size around a custom bias point (degrees, ~28 km north-south). */
const BIAS_BOX_DEG = 0.25
const CACHE_TTL_MS = 24 * 3600_000
const MISS_TTL_MS = 10 * 60_000
const CACHE_MAX = 500
/** Generic client name (Nominatim policy wants an identifying UA; never a person's details). */
const USER_AGENT = Deno.env.get('NOMINATIM_USER_AGENT')?.trim() || 'Pukaar-community-prototype/1.0'

// ---------------------------------------------------------------------------------------------
// Geo helpers
// ---------------------------------------------------------------------------------------------

/** EWKT literal accepted by PostGIS geography columns through PostgREST. */
export function pointWkt(lat: number, lng: number): string {
  return `SRID=4326;POINT(${lng} ${lat})`
}

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0)
}

/** Great-circle distance in metres. */
export function distanceM(a: GeoPoint, b: GeoPoint): number {
  const R = 6371008.8
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)))
}

/**
 * Parse a PostGIS point as PostgREST returns it: hex (E)WKB string (default), GeoJSON object/string,
 * or (E)WKT text. Returns null when it cannot be parsed.
 */
export function parsePoint(value: unknown): GeoPoint | null {
  if (value == null) return null
  if (typeof value === 'object') {
    const coords = (value as { coordinates?: unknown }).coordinates
    if (Array.isArray(coords) && coords.length >= 2 && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      return { lng: coords[0], lat: coords[1] }
    }
    return null
  }
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (s.startsWith('{')) {
    try {
      return parsePoint(JSON.parse(s))
    } catch {
      return null
    }
  }
  const wkt = /POINT\s*\(\s*(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s*\)/i.exec(s)
  if (wkt) return { lng: Number(wkt[1]), lat: Number(wkt[2]) }
  if (/^[0-9a-fA-F]+$/.test(s) && s.length >= 42) return parseWkbPoint(s)
  return null
}

function parseWkbPoint(hex: string): GeoPoint | null {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16)
  const view = new DataView(bytes.buffer)
  const little = view.getUint8(0) === 1
  const type = view.getUint32(1, little)
  const hasSrid = (type & 0x20000000) !== 0
  if ((type & 0xff) !== 1) return null // not a Point
  const offset = 5 + (hasSrid ? 4 : 0)
  if (bytes.length < offset + 16) return null
  const lng = view.getFloat64(offset, little)
  const lat = view.getFloat64(offset + 8, little)
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null
}

// ---------------------------------------------------------------------------------------------
// Geocoding
// ---------------------------------------------------------------------------------------------

const ISLAMABAD_CENTRE: GeoPoint = { lat: ISLAMABAD.lat, lng: ISLAMABAD.lng }

function round2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2)
}

/** Cache partition for a bias: 'isb' for the Islamabad default, else the bias rounded to ~1 km. */
function biasKey(bias: GeoPoint | undefined, bounded: boolean, lang: string): string {
  return `${bias ? `${round2(bias.lat)}:${round2(bias.lng)}` : 'isb'}|${bounded ? 'b' : 'u'}|${lang}`
}

function viewboxFor(bias: GeoPoint | undefined): string {
  if (!bias) return ISLAMABAD.viewbox
  // Nominatim viewbox = minLng,maxLat,maxLng,minLat (any two opposite corners)
  return [bias.lng - BIAS_BOX_DEG, bias.lat + BIAS_BOX_DEG, bias.lng + BIAS_BOX_DEG, bias.lat - BIAS_BOX_DEG]
    .map((v) => v.toFixed(4)).join(',')
}

/** Lowercase, collapse spaces, drop punctuation that does not change the place. */
export function normalizeGeoQuery(q: string): string {
  return q.toLowerCase().replace(/[\u060C\u061B\u06D4"'`“”‘’!?؟.;]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

function nearBias(p: GeoPoint, bias: GeoPoint | undefined): boolean {
  return distanceM(p, bias ?? ISLAMABAD_CENTRE) <= MAX_DISTANCE_FROM_BIAS_M
}

// ---- cache: memory (per worker) + optional DB table public.geocode_cache (W4 migration)
const memCache = new Map<string, { at: number; hit: GeocodeResult | null }>()
let dbCacheDisabled = false

function memGet(key: string): GeocodeResult | null | undefined {
  const e = memCache.get(key)
  if (!e) return undefined
  if (Date.now() - e.at > (e.hit ? CACHE_TTL_MS : MISS_TTL_MS)) {
    memCache.delete(key)
    return undefined
  }
  return e.hit
}

function memSet(key: string, hit: GeocodeResult | null): void {
  if (memCache.size >= CACHE_MAX) {
    const oldest = memCache.keys().next().value
    if (oldest !== undefined) memCache.delete(oldest)
  }
  memCache.set(key, { at: Date.now(), hit })
}

function isMissingTable(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST205' || e.code === '42P01' || /does not exist|could not find the table/i.test(e.message ?? '')))
}

async function dbGet(queryNorm: string, bk: string): Promise<GeocodeResult | null> {
  if (dbCacheDisabled) return null
  try {
    const { data, error } = await adminClient().from('geocode_cache').select('lat, lng, label')
      .eq('query_norm', queryNorm).eq('bias_key', bk).maybeSingle()
    if (error) {
      if (isMissingTable(error)) dbCacheDisabled = true
      return null
    }
    const row = data as { lat: number; lng: number; label: string | null } | null
    if (!row || !isValidLatLng(row.lat, row.lng)) return null
    return { lat: row.lat, lng: row.lng, label: row.label ?? queryNorm, source: 'cache', query: queryNorm }
  } catch {
    return null
  }
}

async function dbPut(queryNorm: string, bk: string, r: GeocodeResult): Promise<void> {
  if (dbCacheDisabled) return
  try {
    const { error } = await adminClient().from('geocode_cache')
      .upsert({ query_norm: queryNorm, bias_key: bk, lat: r.lat, lng: r.lng, label: r.label }, { onConflict: 'query_norm,bias_key' })
    if (error && isMissingTable(error)) dbCacheDisabled = true
  } catch { /* best effort */ }
}

// Nominatim usage policy: max 1 request per second per client (shared by search and reverse).
let lastNominatimAt = 0

async function nominatimSlot(): Promise<void> {
  const wait = lastNominatimAt + 1050 - Date.now()
  lastNominatimAt = Math.max(Date.now(), lastNominatimAt + 1050)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
}

/** Up to 3 Nominatim hits near the bias, best first. */
async function nominatimSearch(query: string, o: GeocodeOptions): Promise<GeocodeResult[]> {
  await nominatimSlot()
  const url = new URL('https://nominatim.openstreetmap.org/search')
  url.searchParams.set('format', 'json')
  url.searchParams.set('limit', '3')
  url.searchParams.set('countrycodes', 'pk')
  url.searchParams.set('viewbox', viewboxFor(o.bias))
  url.searchParams.set('bounded', o.bounded ? '1' : '0')
  url.searchParams.set('q', query)
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': o.lang === 'ur' ? 'ur,en' : 'en' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) {
    console.warn('[geocode] nominatim http', res.status)
    await res.body?.cancel()
    return []
  }
  const rows = await res.json() as { lat: string; lon: string; display_name: string }[]
  const out: GeocodeResult[] = []
  for (const r of rows ?? []) {
    const p = { lat: Number(r.lat), lng: Number(r.lon) }
    if (isValidLatLng(p.lat, p.lng) && nearBias(p, o.bias)) out.push({ ...p, label: shortLabel(r.display_name), source: 'nominatim', query })
  }
  return out
}

const candCache = new Map<string, GeocodeResult[]>()

/**
 * Geocode one free-text query (English or Urdu). Cached; never throws.
 * Default bias = Islamabad / Rawalpindi viewbox; pass `bias` (demo pin / GPS) to search around another point.
 * Spoken forms are normalised first (aliases, sector codes, "ke paas" / "gate 2" stripped).
 */
export async function geocode(query: string, o: GeocodeOptions = {}): Promise<GeocodeResult | null> {
  return (await geocodeCandidates(query, o)).best
}

/** Like geocode() but also returns the other candidates (Hamdard geocode_place output). Never throws. */
export async function geocodeCandidates(query: string, o: GeocodeOptions = {}): Promise<{ best: GeocodeResult | null; candidates: GeocodeResult[] }> {
  const raw = String(query ?? '').trim()
  if (!raw) return { best: null, candidates: [] }
  const norm = normalizePlaceQuery(raw)
  const q = norm.query || raw
  const qn = normalizeGeoQuery(q)
  if (!qn) return { best: null, candidates: [] }
  const bias = o.bias && isValidLatLng(o.bias.lat, o.bias.lng) ? o.bias : undefined
  const opts: GeocodeOptions = { ...o, bias }
  const bk = biasKey(bias, Boolean(o.bounded), o.lang ?? 'en')
  const key = `${bk}|${qn}`
  // a known landmark keeps its familiar name ("Faisal Masjid, Islamabad") instead of a long mixed-script address
  const named = (r: GeocodeResult): GeocodeResult => (norm.alias ? { ...r, label: norm.label } : r)
  const mem = memGet(key)
  if (mem !== undefined) {
    const list = candCache.get(key) ?? (mem ? [mem] : [])
    return { best: mem ? named({ ...mem, source: 'cache' }) : null, candidates: list.map((c) => ({ ...c, source: 'cache' as const })) }
  }
  try {
    const cached = await dbGet(qn, bk)
    if (cached) {
      memSet(key, cached)
      return { best: named(cached), candidates: [named(cached)] }
    }
    // Nominatim is often unreachable from the Edge runtime (live QA 2026-12-04: geocode_cache stayed empty): a network
    // error / timeout skips the second Nominatim try, and Photon (OpenStreetMap data, no Google) is the last source
    let nominatimDown = false
    const down = (e: unknown): GeocodeResult[] => {
      nominatimDown = true
      console.warn('[geocode] nominatim failed', e instanceof Error ? e.message : e)
      return []
    }
    let list = await nominatimSearch(q, opts).catch(down)
    if (!list.length && !nominatimDown && norm.query && norm.query !== raw) list = await nominatimSearch(withCityDefault(stripFiller(raw)), opts).catch(down)
    if (!list.length && norm.fallback) {
      const fb: GeocodeResult = { ...norm.fallback, source: 'cache', query: q }
      list = [fb]
    }
    if (!list.length) {
      const ph = await photonSearch(q, { bias: bias ?? ISLAMABAD_CENTRE, bounded: !bias, timeoutMs: 2500 })
      list = ph.map((r) => ({ ...r, source: 'nominatim' as const, query: q }))
    }
    if (norm.alias && list[0]) list = [named(list[0]), ...list.slice(1)]
    const hit = list[0] ?? null
    memSet(key, hit)
    if (list.length) candCache.set(key, list)
    if (hit && hit.source === 'nominatim') await dbPut(qn, bk, hit)
    return { best: hit, candidates: list }
  } catch (e) {
    console.warn('[geocode] failed for query', q, e instanceof Error ? e.message : e)
    if (norm.fallback) return { best: { ...norm.fallback, source: 'cache', query: q }, candidates: [] }
    return { best: null, candidates: [] }
  }
}

// ---------------------------------------------------------------------------------------------
// Place-name normalisation (spoken Urdu / Roman Urdu / English -> a query Nominatim understands)
// ---------------------------------------------------------------------------------------------

/**
 * Landmark aliases -> canonical query. `approx` is a last-resort point used only when Nominatim is unreachable
 * (labelled as the landmark; the location card lets the user correct it).
 */
const PLACE_ALIASES: { re: RegExp; query: string; label: string; approx?: GeoPoint }[] = [
  { re: /faisal\s*(masjid|mosque|masjed)|shah\s*faisal|فیصل\s*مسجد/i, query: 'Faisal Mosque, Islamabad', label: 'Faisal Masjid, Islamabad', approx: { lat: 33.7295, lng: 73.0372 } },
  { re: /\bpims\b|pakistan\s*institute\s*of\s*medical|پمز|پِمز/i, query: 'Pakistan Institute of Medical Sciences, Islamabad', label: 'PIMS Hospital, Islamabad', approx: { lat: 33.7023, lng: 73.0525 } },
  { re: /poly\s*clinic|پولی\s*کلینک/i, query: 'Federal Government Polyclinic Hospital, Islamabad', label: 'Polyclinic Hospital, Islamabad' },
  { re: /\bshifa\b|شفا/i, query: 'Shifa International Hospital, Islamabad', label: 'Shifa International Hospital' },
  { re: /holy\s*family|ہولی\s*فیملی/i, query: 'Holy Family Hospital, Rawalpindi', label: 'Holy Family Hospital, Rawalpindi' },
  { re: /benazir\s*bhutto\s*hospital|\bbbh\b/i, query: 'Benazir Bhutto Hospital, Rawalpindi', label: 'Benazir Bhutto Hospital, Rawalpindi' },
  { re: /blue\s*area|بلیو\s*ایریا|بلو\s*ایریا/i, query: 'Blue Area, Islamabad', label: 'Blue Area, Islamabad', approx: { lat: 33.7118, lng: 73.063 } },
  { re: /zero\s*point|زیرو\s*پوائنٹ/i, query: 'Zero Point Interchange, Islamabad', label: 'Zero Point, Islamabad', approx: { lat: 33.6936, lng: 73.0649 } },
  { re: /faiz\s*abad|faizabad|فیض\s*آباد/i, query: 'Faizabad Interchange, Islamabad', label: 'Faizabad, Islamabad', approx: { lat: 33.6628, lng: 73.0842 } },
  { re: /centaurus|سینٹورس/i, query: 'The Centaurus, Islamabad', label: 'Centaurus Mall, Islamabad', approx: { lat: 33.7077, lng: 73.0503 } },
  { re: /jinnah\s*super|جناح\s*سپر/i, query: 'Jinnah Super Market, F-7 Markaz, Islamabad', label: 'Jinnah Super, F-7 Markaz', approx: { lat: 33.7212, lng: 73.0558 } },
  { re: /\bsuper\s*market\b|سپر\s*مارکیٹ/i, query: 'Super Market, F-6 Markaz, Islamabad', label: 'Super Market, F-6 Markaz', approx: { lat: 33.7296, lng: 73.0763 } },
  { re: /aabpara|abpara|آبپارہ/i, query: 'Aabpara Market, Islamabad', label: 'Aabpara Market, Islamabad' },
  { re: /daman\s*e?\s*koh|دامن\s*کوہ/i, query: 'Daman-e-Koh, Islamabad', label: 'Daman-e-Koh, Islamabad' },
  { re: /f\s*-?\s*9\s*park|fatima\s*jinnah\s*park/i, query: 'Fatima Jinnah Park, Islamabad', label: 'F-9 Park, Islamabad' },
  { re: /lake\s*view\s*park|rawal\s*lake/i, query: 'Lake View Park, Islamabad', label: 'Lake View Park, Islamabad' },
  { re: /\bsaddar\b|صدر/i, query: 'Saddar, Rawalpindi', label: 'Saddar, Rawalpindi' },
  { re: /raja\s*bazaa?r|راجہ\s*بازار/i, query: 'Raja Bazar, Rawalpindi', label: 'Raja Bazar, Rawalpindi' },
  { re: /committee\s*chowk|کمیٹی\s*چوک/i, query: 'Committee Chowk, Rawalpindi', label: 'Committee Chowk, Rawalpindi' },
  { re: /chandni\s*chowk|چاندنی\s*چوک/i, query: 'Chandni Chowk, Rawalpindi', label: 'Chandni Chowk, Rawalpindi' },
  { re: /murree\s*road|مری\s*روڈ/i, query: 'Murree Road, Rawalpindi', label: 'Murree Road, Rawalpindi' },
  { re: /\bexpress\s*way\b|ایکسپریس\s*وے/i, query: 'Islamabad Expressway', label: 'Islamabad Expressway' },
  { re: /kashmir\s*highway|srinagar\s*highway|کشمیر\s*ہائی\s*وے|سری\s*نگر\s*ہائی\s*وے/i, query: 'Srinagar Highway, Islamabad', label: 'Srinagar Highway, Islamabad' },
  { re: /jinnah\s*avenue|جناح\s*ایونیو/i, query: 'Jinnah Avenue, Islamabad', label: 'Jinnah Avenue, Islamabad' },
  { re: /7th\s*avenue|seventh\s*avenue/i, query: '7th Avenue, Islamabad', label: '7th Avenue, Islamabad' },
  { re: /pak\s*secretariat|سیکرٹریٹ/i, query: 'Pak Secretariat, Islamabad', label: 'Pak Secretariat, Islamabad' },
  { re: /\bairport\b|ایئر\s*پورٹ/i, query: 'Islamabad International Airport', label: 'Islamabad Airport' },
  { re: /\bcomsats\b|کامسیٹس/i, query: 'COMSATS University Islamabad', label: 'COMSATS University' },
  { re: /\bnust\b|نسٹ/i, query: 'NUST H-12 Islamabad', label: 'NUST, H-12' },
  { re: /quaid\s*-?\s*e?\s*-?\s*azam\s*university|\bqau\b/i, query: 'Quaid-i-Azam University, Islamabad', label: 'Quaid-i-Azam University' },
  { re: /\bserena\b|سرینا/i, query: 'Serena Hotel, Islamabad', label: 'Serena Hotel, Islamabad' },
  { re: /giga\s*mall|گیگا\s*مال/i, query: 'Giga Mall, Islamabad', label: 'Giga Mall, DHA Phase 2' },
  { re: /bahria\s*town|بحریہ\s*ٹاؤن/i, query: 'Bahria Town, Rawalpindi', label: 'Bahria Town' },
  { re: /pir\s*wadhai|پیر\s*ودھائی/i, query: 'Pir Wadhai, Rawalpindi', label: 'Pir Wadhai, Rawalpindi' },
]

/** Islamabad sector reference points (approximate markaz), used only when Nominatim is unreachable. */
const SECTOR_APPROX: Record<string, GeoPoint> = {
  'I-8': { lat: 33.6679, lng: 73.0745 },
  'F-7': { lat: 33.7212, lng: 73.0558 },
  'F-6': { lat: 33.7296, lng: 73.0763 },
  'G-9': { lat: 33.6896, lng: 73.0303 },
}

const FILLER_RE = new RegExp([
  '\\b(?:ke|k|kay)\\s+(?:paas|pass|qareeb|kareeb|samne|samnay|saamne|peeche|peechay|taraf|andar|bahar)\\b',
  '\\b(?:wala|wali|walay|wale)\\b',
  '\\b(?:gate|get)\\s*(?:no\\.?|number|#)?\\s*\\d+\\b',
  '\\b(?:near|opposite|behind|next to|in front of|outside|beside|close to|around)\\b',
  '\\b(?:mein|main|me|par|pe|pr|se|tak)\\s*$',
  'کے\\s+(?:پاس|قریب|سامنے|پیچھے|اندر|باہر)', 'گیٹ\\s*(?:نمبر)?\\s*\\d*', '\\s(?:میں|پر|پہ)\\s*$',
].join('|'), 'gi')

function stripFiller(q: string): string {
  return q.replace(FILLER_RE, ' ').replace(/[,،]\s*[,،]/g, ',').replace(/\s+/g, ' ').replace(/^[\s,،-]+|[\s,،-]+$/g, '').trim()
}

function withCityDefault(q: string): string {
  if (!q) return q
  if (/(islamabad|rawalpindi|pindi|اسلام آباد|راولپنڈی|پنڈی|pakistan)/i.test(q)) return q
  return `${q}, ${/(saddar|raja bazar|committee chowk|murree road|chandni chowk|satellite town|pir wadhai)/i.test(q) ? 'Rawalpindi' : 'Islamabad'}`
}

/** "i8", "I 8", "i-8 markaz", "I-8/3", "آئی 8" -> canonical sector text, or null. */
export function sectorCode(text: string): { code: string; sub: string | null; markaz: boolean } | null {
  const t = String(text ?? '')
  const latin = /\b([D-Id-i])\s*-?\s*(\d{1,2})(?:\s*\/\s*(\d))?(\s*markaz|\s*market)?\b/.exec(t)
  if (latin && Number(latin[2]) >= 5 && Number(latin[2]) <= 18) {
    return { code: `${latin[1].toUpperCase()}-${latin[2]}`, sub: latin[3] ?? null, markaz: Boolean(latin[4]) }
  }
  const urduLetters: Record<string, string> = { 'آئی': 'I', 'جی': 'G', 'ایف': 'F', 'ایچ': 'H', 'ای': 'E', 'ڈی': 'D' }
  const urdu = /(آئی|جی|ایف|ایچ|ای|ڈی)\s*-?\s*([0-9۰-۹]{1,2})(\s*مرکز)?/.exec(t)
  if (urdu) {
    const n = urdu[2].replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
    return { code: `${urduLetters[urdu[1]]}-${n}`, sub: null, markaz: Boolean(urdu[3]) }
  }
  return null
}

export interface NormalizedPlace {
  /** query to send to Nominatim (Latin canonical name when an alias matched) */
  query: string
  /** short human label */
  label: string
  alias: boolean
  sector: string | null
  /** approximate point used only when Nominatim is unreachable */
  fallback: { lat: number; lng: number; label: string } | null
}

/** Normalise a spoken place for geocoding (aliases, sector codes, filler words). Pure. */
export function normalizePlaceQuery(text: string): NormalizedPlace {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  for (const a of PLACE_ALIASES) {
    if (a.re.test(raw)) {
      return { query: a.query, label: a.label, alias: true, sector: null, fallback: a.approx ? { ...a.approx, label: a.label } : null }
    }
  }
  const sec = sectorCode(raw)
  // a sector alone ("I-8 Markaz ke paas", "G-9/4") -> canonical sector query; a full address keeps its detail
  const rest = sec ? stripFiller(raw.replace(/\b[D-Id-i]\s*-?\s*\d{1,2}(?:\s*\/\s*\d)?(\s*markaz|\s*market)?\b|(آئی|جی|ایف|ایچ|ای|ڈی)\s*-?\s*[0-9۰-۹]{1,2}(\s*مرکز)?/g, ' '))
    .replace(/\b(islamabad|isb|sector)\b|اسلام آباد|سیکٹر/gi, ' ').replace(/[\s,،]+/g, ' ').trim() : ''
  if (sec && rest.split(' ').filter(Boolean).length <= 2) {
    const code = `${sec.code}${sec.sub ? '/' + sec.sub : ''}`
    const label = `${code}${sec.markaz ? ' Markaz' : ''}, Islamabad`
    const approx = SECTOR_APPROX[sec.code]
    return { query: `${sec.markaz ? `${sec.code} Markaz` : code}, Islamabad`, label, alias: false, sector: sec.code, fallback: approx ? { ...approx, label } : null }
  }
  const cleaned = stripFiller(raw)
  return { query: withCityDefault(cleaned || raw), label: cleaned || raw, alias: false, sector: null, fallback: null }
}

/** "Faisal Mosque, Shah Faisal Avenue, E-8, Islamabad, Islamabad Capital Territory, 44000, Pakistan" -> 3 useful parts. */
export function shortLabel(displayName: string): string {
  const parts = String(displayName ?? '').split(',').map((p) => p.trim()).filter(Boolean)
    .filter((p) => !/^\d{4,6}$/.test(p) && !/^(pakistan|پاکستان|islamabad capital territory|punjab|پنجاب|اسلام آباد وفاقی دارالحکومت)$/i.test(p))
  const out: string[] = []
  for (const p of parts) {
    if (!out.some((o) => o.toLowerCase() === p.toLowerCase())) out.push(p)
    if (out.length >= 3) break
  }
  return out.join(', ') || String(displayName ?? '').slice(0, 80)
}

// ---------------------------------------------------------------------------------------------
// Reverse geocoding (location card label)
// ---------------------------------------------------------------------------------------------

const revMem = new Map<string, { at: number; label: string | null }>()
const REV_TTL_MS = 7 * 24 * 3600_000

interface NominatimReverse {
  name?: string
  category?: string
  type?: string
  display_name?: string
  address?: Record<string, string>
}

function reverseLabel(r: NominatimReverse): string | null {
  const a = r.address ?? {}
  // a named place (mosque, market, hospital) first; on a road the sector / area reads better than the road name
  const named = r.name && ['amenity', 'shop', 'tourism', 'leisure', 'building', 'office', 'healthcare', 'place', 'historic'].includes(r.category ?? '')
    ? r.name : null
  const area = a.neighbourhood || a.quarter || a.suburb || a.residential || a.city_district || a.hamlet || a.village || null
  const road = a.road || null
  const city = a.city || a.town || a.municipality || a.county || null
  const parts: string[] = []
  const push = (p: string | null | undefined) => {
    const v = (p ?? '').trim()
    if (v && !parts.some((x) => x.toLowerCase() === v.toLowerCase())) parts.push(v)
  }
  push(named ?? (area ? null : road))
  push(area)
  push(city)
  if (!parts.length && r.display_name) return shortLabel(r.display_name)
  return parts.slice(0, 3).join(', ') || null
}

/**
 * Short label for a point, e.g. "I-8 Markaz, Islamabad" (Nominatim /reverse). Cached per ~100 m cell in memory and in
 * geocode_cache (bias_key 'rev'). Never throws; null when unknown.
 */
export async function reverseGeocode(p: GeoPoint, o: { lang?: 'en' | 'ur' } = {}): Promise<{ label: string; source: 'nominatim' | 'cache' } | null> {
  if (!p || !isValidLatLng(p.lat, p.lng)) return null
  const lang = o.lang === 'ur' ? 'ur' : 'en'
  const cell = `rev:${p.lat.toFixed(3)},${p.lng.toFixed(3)}:${lang}`
  const m = revMem.get(cell)
  if (m && Date.now() - m.at < REV_TTL_MS) return m.label ? { label: m.label, source: 'cache' } : null
  try {
    if (!dbCacheDisabled) {
      const { data, error } = await adminClient().from('geocode_cache').select('label').eq('query_norm', cell).eq('bias_key', 'rev').maybeSingle()
      if (error && isMissingTable(error)) dbCacheDisabled = true
      const label = (data as { label?: string | null } | null)?.label
      if (label) {
        revMem.set(cell, { at: Date.now(), label })
        return { label, source: 'cache' }
      }
    }
    await nominatimSlot()
    const url = new URL('https://nominatim.openstreetmap.org/reverse')
    url.searchParams.set('format', 'jsonv2')
    url.searchParams.set('lat', String(p.lat))
    url.searchParams.set('lon', String(p.lng))
    url.searchParams.set('zoom', '17')
    url.searchParams.set('addressdetails', '1')
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': lang === 'ur' ? 'ur,en' : 'en' },
      signal: AbortSignal.timeout(4500),
    })
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    const body = await res.json() as NominatimReverse
    const label = reverseLabel(body)
    revMem.set(cell, { at: Date.now(), label })
    if (label && !dbCacheDisabled) {
      const { error } = await adminClient().from('geocode_cache')
        .upsert({ query_norm: cell, bias_key: 'rev', lat: p.lat, lng: p.lng, label }, { onConflict: 'query_norm,bias_key' })
      if (error && isMissingTable(error)) dbCacheDisabled = true
    }
    return label ? { label, source: 'nominatim' } : null
  } catch (e) {
    console.warn('[geocode] reverse failed', e instanceof Error ? e.message : e)
    return null
  }
}

const GENERIC_HINTS = /^(islamabad|rawalpindi|pindi|pakistan|isb|rwp|city|area|street|road|near|here|my area|mohalla)$/i
const CITY_IN_TEXT = /(islamabad|rawalpindi|pindi|اسلام آباد|راولپنڈی|پنڈی)/i
const RAWALPINDI = /(rawalpindi|pindi|راولپنڈی|پنڈی)/i
/** Islamabad sector codes, e.g. G-9, G-9/4, F-7/2, I-8 */
const SECTOR = /\b([D-I])(?:\s*-\s*)?(\d{1,2})(?:\s*\/\s*(\d))?\b/i

function withCity(q: string, context: string): string {
  if (CITY_IN_TEXT.test(q)) return q
  return `${q}, ${RAWALPINDI.test(context) ? 'Rawalpindi' : 'Islamabad'}`
}

/** Candidate queries from the reporter's address text + AI location hints, most specific first. */
export function geocodeQueries(addressText: string | undefined | null, hints: string[] | undefined | null): string[] {
  const address = (addressText ?? '').trim().replace(/^(near|opposite|behind|next to|in front of|outside|at)\s+/i, '')
  const cleanHints = (hints ?? []).map((h) => String(h).trim()).filter((h) => h.length > 1)
  const specific = cleanHints.filter((h) => !GENERIC_HINTS.test(h))
  const context = [address, ...cleanHints].join(' ')
  const out: string[] = []
  const push = (q: string) => {
    const v = q.replace(/\s+/g, ' ').trim()
    if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v)
  }
  if (address) push(withCity(address, context))
  if (specific.length) push(withCity(specific.join(', '), context))
  if (specific.length > 2) push(withCity(specific.slice(-2).join(', '), context))
  const sectorSrc = [address, ...specific].find((h) => SECTOR.test(h))
  if (sectorSrc) {
    const m = SECTOR.exec(sectorSrc)!
    push(`${m[1].toUpperCase()}-${m[2]}${m[3] ? '/' + m[3] : ''}, Islamabad`)
  }
  for (const h of specific) push(withCity(h, context))
  return out
}

/** Try the candidate queries in order; first hit near Islamabad/Rawalpindi wins. Never throws. */
export async function geocodeReport(
  addressText: string | undefined | null,
  hints: string[] | undefined | null,
): Promise<GeocodeResult | null> {
  let queries = geocodeQueries(addressText, hints)
  // Nominatim is poor at long combined strings but reliable for sector codes: try the sector early
  const sector = queries.find((q) => /^[D-I]-\d{1,2}(\/\d)?, Islamabad$/.test(q))
  if (sector) queries = [...queries.slice(0, 1).filter((q) => q !== sector), sector, ...queries.slice(1).filter((q) => q !== sector)]
  queries = queries.slice(0, 3)
  for (const q of queries) {
    const r = await geocode(q)
    if (r) return r
  }
  return null
}
