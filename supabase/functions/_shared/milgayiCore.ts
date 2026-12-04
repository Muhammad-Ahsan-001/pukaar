// Mil Gayi (medicine) core (docs/CONTRACT-PUKAAR.md §4.2, §4.3, §8.6). Owner: W9.
// Used by the `milgayi` Edge Function and by Hamdard's `find_medicine` tool (W4, through createMedicineRequest).
//
//   createMedicineRequest(userId, input)   frozen signature: voice / prescription photo / text / Hamdard -> catalogue
//                                          match -> request row -> broadcast to pharmacies within 5 km (10 km at once
//                                          when none) -> MilGayiCreateResult with a "pharmacies notified" action card
//   createMedicineRequestFull(...)         same, plus extras for the app (other medicines on the prescription, what we
//                                          heard)
//   getBundle / listMine / pharmacyQueue   reads (expire_reservations() first; lazy widen on the requester's reads)
//   reply / reserve / cancelReservation / pickup / cancelRequest / widen / alternatives   writes
//
// Rules (code, never AI): broadcast to approved, on-shift pharmacies within 5 km; if no "available" reply after 3 min,
// widen to 10 km (client timer + any later read); one reply row per pharmacy per request; reserve only an "available"
// reply; reservations are held 2 h then expire; alternatives are catalogue rows with the SAME salt_key only and always
// carry "Confirm with your doctor or pharmacist". AI only turns a voice note / photo / free sentence into a medicine name.
// Prescription photos live in the PRIVATE report-audio bucket ({uid}/rx/{uuid}.jpg) and are read with the service role.
// Phones never appear in any view: requester label = initial only; raw text is shown to its owner only.
import { transcribe } from './ai.ts'
import { DEMO_BROADCAST, ISLAMABAD } from './config.ts'
import type {
  ActionCard, CatalogItem, LocationMode, MedicineForm, MedicineRequestView, MilGayiCreateInput, MilGayiCreateResult,
  PharmacyReplyView, ReservationView,
} from './contract.ts'
import { isValidLatLng, parsePoint, pointWkt } from './geocode.ts'
import { background, HttpError } from './http.ts'
import {
  ALTERNATIVES_DISCLAIMER, bestMatch, type CatalogRow, detectForm, extractMedicineText, loadCatalog, MATCH_THRESHOLD,
  matchCatalog, type MatchResult, MEDICINE_FORMS, parseQuantity, parseStrength, type PrescriptionReading, readPrescription,
  sameSaltAlternatives, suggestCatalog, toItem,
} from './medicine.ts'
import { notifyUsers } from './notify.ts'
import { adminClient } from './supabase.ts'
import { fmtPkTime } from './time.ts'
import { stripPhones, trace, type TraceInput } from './trace.ts'

// ------------------------------------------------------------------------------------------- constants

export const NEAR_RADIUS_M = 5000
export const WIDE_RADIUS_M = 10000
/** widen to WIDE_RADIUS_M when no pharmacy said "available" within this long */
export const WIDEN_AFTER_MS = 3 * 60 * 1000
/** reservation hold */
export const HOLD_MS = 2 * 60 * 60 * 1000
/** an unanswered request stops being shown to pharmacies after this long */
export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000
const MAX_AUDIO_BYTES = 25 * 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const TRANSCRIBE_TIMEOUT_MS = 20000
const RATE_WINDOW_MS = 10 * 60 * 1000
const RATE_MAX = 12
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type RequestStatus = MedicineRequestView['status']
export type ReplyStatus = PharmacyReplyView['status']
type ReservationStatus = ReservationView['status']
const ACTIVE: RequestStatus[] = ['open', 'widened', 'no_stock']
const SOURCES: MilGayiCreateInput['source'][] = ['voice', 'prescription_photo', 'text', 'hamdard']

export const NO_MEDICINE_MESSAGE = {
  en: 'We could not find a medicine name. Please type it, or take a clearer photo of the prescription.',
  ur: 'دوا کا نام سمجھ نہیں آیا۔ نام لکھ دیں یا نسخے کی صاف تصویر لیں۔',
}

// ------------------------------------------------------------------------------------------- row shapes

export interface RequestRow {
  id: string
  requester_id: string
  source: string
  raw_text: string | null
  catalog_id: string | null
  medicine_name: string
  strength: string | null
  form: string | null
  quantity: number | null
  alternatives_ok: boolean
  prescription_path: string | null
  location: unknown
  radius_m: number
  status: RequestStatus
  widened_at: string | null
  conversation_id: string | null
  client_id: string | null
  is_demo: boolean
  location_mode: string | null
  match_method: string | null
  match_score: number | null
  parse: Record<string, unknown> | null
  expires_at: string | null
  created_at: string
  updated_at: string
}
const REQ_COLS =
  'id, requester_id, source, raw_text, catalog_id, medicine_name, strength, form, quantity, alternatives_ok, prescription_path, ' +
  'location, radius_m, status, widened_at, conversation_id, client_id, is_demo, location_mode, match_method, match_score, parse, ' +
  'expires_at, created_at, updated_at'

interface ReplyRow {
  id: string
  request_id: string
  org_id: string
  status: ReplyStatus
  price_rs: number | null
  alt_catalog_id: string | null
  alt_text: string | null
  distance_m: number | null
  notified_at: string | null
  replied_at: string | null
  reserved_at: string | null
  organizations: { name: string; center: unknown; is_demo: boolean | null; owner_id: string } | null
}
const REPLY_COLS =
  'id, request_id, org_id, status, price_rs, alt_catalog_id, alt_text, distance_m, notified_at, replied_at, reserved_at, ' +
  'organizations(name, center, is_demo, owner_id)'

interface ReservationRow {
  id: string
  request_id: string
  reply_id: string
  org_id: string
  user_id: string
  status: ReservationStatus
  held_until: string
  created_at: string
}
const RES_COLS = 'id, request_id, reply_id, org_id, user_id, status, held_until, created_at'

// ------------------------------------------------------------------------------------------- views (extras are additive)

export interface RequestViewX extends MedicineRequestView {
  source: string
  has_prescription: boolean
  ai_read: boolean
  match_method: string | null
  widened_at: string | null
  /** when the 5 km search widens to 10 km if nobody has it (null once widened / closed) */
  widen_at: string | null
  expires_at: string | null
  is_demo: boolean
  /** what we heard / read (owner only) */
  heard: string | null
}
export interface ReplyViewX extends PharmacyReplyView { reserved: boolean; is_demo: boolean; notified_at: string | null }
export interface ReservationViewX extends ReservationView {
  org_id: string
  org_lat: number | null
  org_lng: number | null
  price_rs: number | null
  created_at: string
}
export interface OtherMedicine { name: string; strength: string | null; form: MedicineForm | null; quantity: number | null; matched: CatalogItem | null }
export interface CreateExtras {
  request: RequestViewX
  other_medicines: OtherMedicine[]
  heard: string | null
  replayed: boolean
}
export type CreateResultX = MilGayiCreateResult & CreateExtras
export interface QueueItem extends RequestViewX {
  my_reply: ReplyViewX | null
  distance_m: number
  my_replies: ReplyViewX[]
  reservation: ReservationViewX | null
}
export interface Bundle { request: RequestViewX; replies: ReplyViewX[]; reservation: ReservationViewX | null; other_medicines: OtherMedicine[] }

// ------------------------------------------------------------------------------------------- small helpers

function str(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function km(m: number | null | undefined): string {
  if (m == null || !Number.isFinite(m)) return '?'
  return m < 1000 ? (Math.round(m / 10) / 100).toFixed(1) : (Math.round(m / 100) / 10).toString()
}

function cleanForm(v: unknown): MedicineForm | null {
  return MEDICINE_FORMS.includes(v as MedicineForm) ? (v as MedicineForm) : null
}

function cleanQty(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  if (!Number.isFinite(n)) return null
  const r = Math.round(n)
  return r >= 1 && r <= 100 ? r : null
}

/** "Augmentin 625" (brand already carries the strength) / "Panadol 500 mg". */
export function displayName(r: { medicine_name: string; strength: string | null }): string {
  if (!r.strength) return r.medicine_name
  const num = /\d+(?:\.\d+)?/.exec(r.strength)?.[0]
  if (num && new RegExp(`(^|[^0-9.])${num.replace('.', '[.]')}([^0-9.]|$)`).test(r.medicine_name)) return r.medicine_name
  return `${r.medicine_name} ${r.strength}`
}

function requesterLabel(name: string | null | undefined): string {
  const c = (name ?? '').trim().charAt(0)
  return c ? `${c.toUpperCase()}.` : 'Citizen'
}

function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)))
  return btoa(s)
}

function audioMime(path: string, blobType: string): string {
  if (blobType && /^(audio|video)\//.test(blobType)) return blobType.split(';')[0]
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    webm: 'audio/webm', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', mp4: 'audio/mp4',
    mp3: 'audio/mpeg', mpeg: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', '3gp': 'audio/3gpp',
  }
  return map[ext] ?? 'audio/webm'
}

/** A storage path inside the caller's own folder of the private report-audio bucket (or null when absent). */
function ownPath(raw: unknown, userId: string, field: string): string | null {
  const p = str(raw, 400)
  if (!p) return null
  if (p.length < 3 || p.includes('..') || p.startsWith('/') || p.includes('\\')) throw new HttpError(400, `Invalid ${field}`, 'bad_request')
  if (!p.startsWith(`${userId}/`)) throw new HttpError(403, `${field} must be inside your own folder`, 'forbidden')
  return p
}

function rowPoint(row: { location: unknown }): { lat: number; lng: number } {
  return parsePoint(row.location) ?? { lat: ISLAMABAD.lat, lng: ISLAMABAD.lng }
}

function noMedicine(): HttpError {
  return new HttpError(400, 'No medicine name found', 'no_medicine', { message_en: NO_MEDICINE_MESSAGE.en, message_ur: NO_MEDICINE_MESSAGE.ur })
}

async function expireReservations(): Promise<void> {
  try {
    const { error } = await adminClient().rpc('expire_reservations')
    if (error) console.warn('[milgayi] expire_reservations failed', error.message)
  } catch (e) {
    console.warn('[milgayi] expire_reservations threw', errMsg(e))
  }
}

/** Catalogue rows by id: the cached catalogue first, the table for anything newer. */
async function catalogMap(ids: (string | null | undefined)[]): Promise<Map<string, CatalogRow>> {
  const want = [...new Set(ids.filter((x): x is string => typeof x === 'string' && x.length > 0))]
  const out = new Map<string, CatalogRow>()
  if (!want.length) return out
  const rows = await loadCatalog()
  for (const r of rows) if (want.includes(r.id)) out.set(r.id, r)
  const missing = want.filter((id) => !out.has(id))
  if (missing.length) {
    const { data } = await adminClient().from('medicine_catalog')
      .select('id, brand, salt, strength, form, pack, typical_price_rs, salt_key, aliases, name_ur, rx_required').in('id', missing)
    for (const r of (data ?? []) as Record<string, unknown>[]) {
      out.set(String(r.id), {
        id: String(r.id), brand: String(r.brand ?? ''), salt: String(r.salt ?? ''),
        strength: typeof r.strength === 'string' ? r.strength : null, form: cleanForm(r.form) ?? 'other',
        pack: typeof r.pack === 'string' ? r.pack : null, typical_price_rs: typeof r.typical_price_rs === 'number' ? r.typical_price_rs : null,
        salt_key: String(r.salt_key ?? ''), aliases: Array.isArray(r.aliases) ? (r.aliases as string[]) : [],
        name_ur: typeof r.name_ur === 'string' ? r.name_ur : null, rx_required: r.rx_required === true,
      })
    }
  }
  return out
}

// ------------------------------------------------------------------------------------------- caller

export interface Caller {
  id: string
  role: string | null
  isCommand: boolean
  isDemo: boolean
  locationMode: LocationMode | null
  displayName: string | null
}

export async function loadCaller(userId: string): Promise<Caller> {
  const { data } = await adminClient().from('profiles')
    .select('role, is_demo, location_mode, display_name').eq('id', userId).maybeSingle()
  const p = (data ?? {}) as { role?: string; is_demo?: boolean; location_mode?: string; display_name?: string }
  const role = typeof p.role === 'string' ? p.role : null
  return {
    id: userId,
    role,
    isCommand: role === 'admin' || role === 'command',
    isDemo: p.is_demo === true,
    locationMode: p.location_mode === 'islamabad' || p.location_mode === 'my_location' ? p.location_mode : null,
    displayName: typeof p.display_name === 'string' ? p.display_name : null,
  }
}

async function ownedPharmacyOrgIds(userId: string): Promise<string[]> {
  const { data, error } = await adminClient().from('organizations').select('id').eq('owner_id', userId).eq('org_type', 'pharmacy')
  if (error) console.warn('[milgayi] own orgs lookup failed', error.message)
  return ((data ?? []) as { id: string }[]).map((o) => o.id)
}

// ------------------------------------------------------------------------------------------- view builders

function requestView(row: RequestRow, matched: CatalogRow | null, o: { viewerId: string; requesterName: string | null; exact: boolean }): RequestViewX {
  const pt = rowPoint(row)
  const mine = row.requester_id === o.viewerId
  const round = (n: number) => Math.round(n * 1000) / 1000
  const widenAt = row.status === 'open' && row.radius_m < WIDE_RADIUS_M
    ? new Date(Date.parse(row.created_at) + WIDEN_AFTER_MS).toISOString()
    : null
  return {
    id: row.id,
    medicine_name: row.medicine_name,
    strength: row.strength,
    form: row.form,
    quantity: row.quantity,
    matched: matched ? toItem(matched) : null,
    alternatives_ok: row.alternatives_ok,
    lat: o.exact ? pt.lat : round(pt.lat),
    lng: o.exact ? pt.lng : round(pt.lng),
    radius_m: row.radius_m,
    status: row.status,
    is_mine: mine,
    requester_label: requesterLabel(o.requesterName),
    created_at: row.created_at,
    updated_at: row.updated_at,
    source: row.source,
    has_prescription: Boolean(row.prescription_path),
    // the name came from AI (transcript, vision, the fast model, or Hamdard's conversation): label it "AI-assessed"
    ai_read: row.source === 'voice' || row.source === 'prescription_photo' || row.source === 'hamdard' ||
      row.match_method === 'ai_text' || row.match_method === 'prescription',
    match_method: row.match_method,
    widened_at: row.widened_at,
    widen_at: widenAt,
    expires_at: row.expires_at,
    is_demo: row.is_demo,
    heard: mine && (row.source === 'voice' || row.source === 'text' || row.source === 'hamdard') ? row.raw_text : null,
  }
}

function replyView(r: ReplyRow, cat: Map<string, CatalogRow>): ReplyViewX {
  const org = r.organizations
  const pt = parsePoint(org?.center) ?? { lat: ISLAMABAD.lat, lng: ISLAMABAD.lng }
  const alt = r.alt_catalog_id ? cat.get(r.alt_catalog_id) ?? null : null
  return {
    id: r.id,
    org_id: r.org_id,
    org_name: org?.name ?? 'Pharmacy',
    lat: pt.lat,
    lng: pt.lng,
    distance_m: r.distance_m,
    status: r.status,
    price_rs: r.price_rs,
    alternative: alt ? toItem(alt) : null,
    alt_text: r.alt_text,
    replied_at: r.replied_at,
    reserved: Boolean(r.reserved_at),
    is_demo: org?.is_demo === true,
    notified_at: r.notified_at,
  }
}

function reservationView(m: ReservationRow, reply: ReplyViewX | null): ReservationViewX {
  return {
    id: m.id,
    request_id: m.request_id,
    reply_id: m.reply_id,
    org_name: reply?.org_name ?? 'Pharmacy',
    status: m.status,
    held_until: m.held_until,
    org_id: m.org_id,
    org_lat: reply?.lat ?? null,
    org_lng: reply?.lng ?? null,
    price_rs: reply?.price_rs ?? null,
    created_at: m.created_at,
  }
}

const REPLY_ORDER: Record<ReplyStatus, number> = { available: 0, alternative: 1, pending: 2, unavailable: 3 }

function sortReplies(xs: ReplyViewX[]): ReplyViewX[] {
  return [...xs].sort((a, b) =>
    REPLY_ORDER[a.status] - REPLY_ORDER[b.status] ||
    (a.status === 'available' ? (a.price_rs ?? 1e9) - (b.price_rs ?? 1e9) : 0) ||
    (a.distance_m ?? 1e9) - (b.distance_m ?? 1e9))
}

/** The "pharmacies notified" action card (§5.8: Mil Gayi results feed Hamdard's action cards). */
export function pharmaciesCard(o: { requestId: string; notified: number; radiusM: number; isDemo: boolean; viaDemo?: boolean }): ActionCard {
  const r = km(o.radiusM)
  const now = new Date().toISOString()
  if (o.notified <= 0) {
    return {
      id: `pharmacies_notified:${o.requestId}`, kind: 'no_responder', org_id: null, org_type: 'pharmacy',
      title_en: 'No pharmacy found nearby yet', title_ur: 'ابھی قریب کوئی فارمیسی نہیں ملی',
      detail_en: `Searched ${r} km. Same-salt alternatives are shown below.`,
      detail_ur: `${r} کلومیٹر تک تلاش کی۔ اسی سالٹ کے متبادل نیچے دیکھیں۔`,
      eta_min: null, status: 'pending', is_demo: o.isDemo, unconfirmed: false, updated_at: now,
    }
  }
  const one = o.notified === 1
  return {
    id: `pharmacies_notified:${o.requestId}`, kind: 'pharmacies_notified', org_id: null, org_type: 'pharmacy',
    title_en: one ? '1 pharmacy asked' : `${o.notified} pharmacies asked`,
    title_ur: `${o.notified} فارمیسیوں سے پوچھ لیا`,
    detail_en: o.viaDemo ? 'Demo pharmacies (Islamabad) — replies appear live' : `Within ${r} km — replies appear live`,
    detail_ur: o.viaDemo ? 'ڈیمو فارمیسیاں (اسلام آباد) — جواب فوراً یہاں آئیں گے' : `${r} کلومیٹر کے اندر — جواب فوراً یہاں آئیں گے`,
    eta_min: null, status: 'alerted', is_demo: o.isDemo, unconfirmed: false, updated_at: now,
  }
}

// ------------------------------------------------------------------------------------------- loads

async function loadRequest(id: string): Promise<RequestRow | null> {
  if (!UUID_RE.test(id)) return null
  const { data, error } = await adminClient().from('medicine_requests').select(REQ_COLS).eq('id', id).maybeSingle()
  if (error) throw new HttpError(500, `medicine request lookup failed: ${error.message}`, 'internal')
  return (data as unknown as RequestRow | null) ?? null
}

async function loadReplies(requestIds: string[], orgIds?: string[]): Promise<ReplyRow[]> {
  if (!requestIds.length) return []
  let q = adminClient().from('pharmacy_replies').select(REPLY_COLS).in('request_id', requestIds)
  if (orgIds) {
    if (!orgIds.length) return []
    q = q.in('org_id', orgIds)
  }
  const { data, error } = await q.limit(500)
  if (error) {
    console.warn('[milgayi] replies lookup failed', error.message)
    return []
  }
  return (data ?? []) as unknown as ReplyRow[]
}

async function requesterNames(ids: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  const want = [...new Set(ids)]
  if (!want.length) return out
  const { data } = await adminClient().from('profiles').select('id, display_name').in('id', want)
  for (const p of (data ?? []) as { id: string; display_name: string | null }[]) out.set(p.id, p.display_name)
  return out
}

// ------------------------------------------------------------------------------------------- broadcast + widen

interface PharmacyHit {
  org_id: string
  org_name: string
  owner_id: string
  lat: number
  lng: number
  distance_m: number
  is_demo: boolean
  via_demo_broadcast: boolean
}

async function findPharmacies(lat: number, lng: number, radiusM: number, demo: boolean): Promise<PharmacyHit[]> {
  const { data, error } = await adminClient().rpc('find_pharmacies', {
    p_lat: lat, p_lng: lng, p_radius_m: radiusM, p_demo: demo, p_limit: 25,
  })
  if (error) {
    console.warn('[milgayi] find_pharmacies failed', error.message)
    return []
  }
  return ((data ?? []) as PharmacyHit[]).filter((h) => h && typeof h.org_id === 'string')
}

/**
 * Ask every approved, on-shift pharmacy within `radiusM` that was not asked yet (one reply row per pharmacy per
 * request). Judge sessions with nobody nearby: temporary demo pharmacies around the point (my-location mode), then the
 * demo-broadcast pharmacies as the last resort, so a judge anywhere still reaches a pharmacy dashboard.
 */
async function broadcast(row: RequestRow, radiusM: number): Promise<{ added: number; total: number; viaDemo: boolean }> {
  const admin = adminClient()
  const t0 = Date.now()
  const pt = rowPoint(row)
  let hits = await findPharmacies(pt.lat, pt.lng, radiusM, false)
  let demoUnits = false
  if (!hits.length && row.is_demo && row.location_mode === 'my_location') {
    const { error } = await admin.rpc('ensure_offset_demo_units', { p_lat: pt.lat, p_lng: pt.lng })
    if (error) console.warn('[milgayi] ensure_offset_demo_units failed', error.message)
    else {
      demoUnits = true
      hits = await findPharmacies(pt.lat, pt.lng, radiusM, false)
    }
  }
  let viaDemo = false
  if (!hits.length && row.is_demo) {
    hits = (await findPharmacies(pt.lat, pt.lng, radiusM, true)).filter((h) => h.via_demo_broadcast)
    viaDemo = hits.length > 0
  }
  const { data: existing } = await admin.from('pharmacy_replies').select('org_id').eq('request_id', row.id)
  const asked = new Set(((existing ?? []) as { org_id: string }[]).map((e) => e.org_id))
  const fresh = hits.filter((h) => !asked.has(h.org_id))
  if (fresh.length) {
    const { error } = await admin.from('pharmacy_replies').upsert(
      fresh.map((h) => ({ request_id: row.id, org_id: h.org_id, status: 'pending', distance_m: Math.round(h.distance_m) })),
      { onConflict: 'request_id,org_id', ignoreDuplicates: true },
    )
    if (error) {
      console.error('[milgayi] pharmacy_replies insert failed', error.message)
      return { added: 0, total: asked.size, viaDemo }
    }
    const name = displayName(row)
    const nearest = Math.min(...fresh.map((h) => h.distance_m))
    background(notifyUsers(fresh.map((h) => h.owner_id), 'medicine_request', {
      title_en: `Medicine needed: ${name}`,
      title_ur: `دوا کی ضرورت: ${name}`,
      body_en: viaDemo
        ? 'A patient is asking (demo). Reply in one tap: Available, No or Alternative.'
        : `A patient ${km(nearest)} km away is asking. Reply in one tap: Available, No or Alternative.`,
      body_ur: viaDemo
        ? 'ایک مریض پوچھ رہا ہے (ڈیمو)۔ ایک ٹیپ میں جواب دیں: موجود ہے، نہیں ہے یا متبادل۔'
        : `${km(nearest)} کلومیٹر دور ایک مریض پوچھ رہا ہے۔ ایک ٹیپ میں جواب دیں: موجود ہے، نہیں ہے یا متبادل۔`,
    }, { url: '/dashboard', data: { medicine_request_id: row.id } }))
  }
  trace({
    agent: 'milgayi', step: 'broadcast', medicine_request_id: row.id, conversation_id: row.conversation_id, public: true,
    input_summary: `${displayName(row)} within ${km(radiusM)} km`,
    output_summary: `${fresh.length} new pharmacies asked (${asked.size + fresh.length} in total)`,
    reason: viaDemo
      ? 'No pharmacy within range; judge session, so the demo-broadcast pharmacies were asked'
      : demoUnits ? 'No pharmacy within range; temporary demo pharmacies were placed around the point' : `Approved, on-shift pharmacies within ${km(radiusM)} km, nearest first`,
    latency_ms: Date.now() - t0,
    data: { radius_m: radiusM, via_demo: viaDemo, demo_units: demoUnits, pharmacies: fresh.slice(0, 12).map((h) => ({ org_id: h.org_id, name: h.org_name, distance_m: Math.round(h.distance_m) })) },
  })
  return { added: fresh.length, total: asked.size + fresh.length, viaDemo }
}

/**
 * Widen an open request to 10 km when no pharmacy said "available" within 3 minutes (or now, when `force`).
 * Idempotent: the conditional update lets only one caller widen; the others just see the widened row.
 */
async function maybeWiden(row: RequestRow, o: { force?: boolean; reason?: string } = {}): Promise<{ row: RequestRow; widened: boolean; added: number; viaDemo: boolean }> {
  const none = { row, widened: false, added: 0, viaDemo: false }
  if (row.status !== 'open' || row.radius_m >= WIDE_RADIUS_M) return none
  if (!o.force) {
    if (Date.now() - Date.parse(row.created_at) < WIDEN_AFTER_MS) return none
    const { count } = await adminClient().from('pharmacy_replies')
      .select('id', { count: 'exact', head: true }).eq('request_id', row.id).eq('status', 'available')
    if ((count ?? 0) > 0) return none
  }
  const { data, error } = await adminClient().from('medicine_requests')
    .update({ radius_m: WIDE_RADIUS_M, status: 'widened', widened_at: new Date().toISOString() })
    .eq('id', row.id).eq('status', 'open').lt('radius_m', WIDE_RADIUS_M)
    .select(REQ_COLS).maybeSingle()
  if (error) {
    console.warn('[milgayi] widen update failed', error.message)
    return none
  }
  if (!data) return { ...none, row: (await loadRequest(row.id)) ?? row }
  const widenedRow = data as unknown as RequestRow
  const b = await broadcast(widenedRow, WIDE_RADIUS_M)
  trace({
    agent: 'milgayi', step: 'widen', medicine_request_id: row.id, conversation_id: row.conversation_id,
    input_summary: `${row.medicine_name}: ${km(row.radius_m)} km -> ${km(WIDE_RADIUS_M)} km`,
    output_summary: `${b.added} more pharmacies asked`,
    reason: o.reason ?? 'No pharmacy said "available" within 3 minutes',
  })
  return { row: widenedRow, widened: true, added: b.added, viaDemo: b.viaDemo }
}

/** open/widened <-> no_stock from the replies (code): widened and nobody has it or can offer anything -> no_stock. */
async function settleStatus(row: RequestRow, replies: { status: ReplyStatus }[]): Promise<RequestRow> {
  if (!ACTIVE.includes(row.status)) return row
  const live = replies.some((r) => r.status === 'available' || r.status === 'alternative' || r.status === 'pending')
  let next: RequestStatus = row.status
  if (row.status === 'no_stock' && live) next = row.widened_at ? 'widened' : 'open'
  else if (row.status !== 'no_stock' && row.radius_m >= WIDE_RADIUS_M && !live) next = 'no_stock'
  if (next === row.status) return row
  const { data } = await adminClient().from('medicine_requests').update({ status: next })
    .eq('id', row.id).eq('status', row.status).select(REQ_COLS).maybeSingle()
  return (data as unknown as RequestRow | null) ?? row
}

// ------------------------------------------------------------------------------------------- create

/** Frozen (§4.2): create a medicine request and ask nearby pharmacies. Used by Hamdard's find_medicine tool. */
export async function createMedicineRequest(userId: string, input: MilGayiCreateInput): Promise<MilGayiCreateResult> {
  return await createMedicineRequestFull(userId, input)
}

interface Understanding {
  name: string
  strength: string | null
  form: MedicineForm | null
  quantity: number | null
  alternativesOk: boolean | null
  match: MatchResult | null
  method: string
  rawText: string | null
  others: OtherMedicine[]
  parse: Record<string, unknown>
  traces: Omit<TraceInput, 'medicine_request_id'>[]
}

async function understand(userId: string, input: MilGayiCreateInput, audioPath: string | null, imagePath: string | null): Promise<Understanding> {
  const admin = adminClient()
  const catalog = await loadCatalog()
  const traces: Understanding['traces'] = []
  const parse: Record<string, unknown> = {}
  let name = stripPhones(str(input.medicine_name, 120))
  let strength = str(input.strength, 40) || null
  let form = cleanForm(input.form)
  let quantity = cleanQty(input.quantity)
  let alternativesOk: boolean | null = typeof input.alternatives_ok === 'boolean' ? input.alternatives_ok : null
  let rawText = stripPhones(str(input.raw_text, 4000)) || null
  let match: MatchResult | null = null
  let method = 'none'
  const others: OtherMedicine[] = []

  // 1. voice note -> transcript (AI)
  if (audioPath && !name) {
    const t0 = Date.now()
    const { data: blob, error } = await admin.storage.from('report-audio').download(audioPath)
    if (error || !blob) throw new HttpError(400, `Voice note not found: ${error?.message ?? 'no data'}`, 'bad_request')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    if (!bytes.byteLength) throw noMedicine()
    if (bytes.byteLength > MAX_AUDIO_BYTES) throw new HttpError(400, 'Voice note too large', 'bad_request')
    const r = await transcribe(bytes, audioMime(audioPath, blob.type), 'ur', { timeoutMs: TRANSCRIBE_TIMEOUT_MS })
    rawText = stripPhones(r.text.trim()).slice(0, 4000) || null
    parse.transcript_model = r.meta.model
    traces.push({ agent: 'milgayi', step: 'match_catalog', input_summary: 'voice note', output_summary: rawText ? `heard: ${rawText.slice(0, 160)}` : 'no speech', model: r.meta.model, latency_ms: Date.now() - t0, reason: 'Transcribed the voice note (AI)' })
    if (!rawText) throw noMedicine()
  }

  // 2. prescription photo -> medicine names (AI vision)
  let reading: PrescriptionReading | null = null
  if (imagePath && !name) {
    const t0 = Date.now()
    const { data: blob, error } = await admin.storage.from('report-audio').download(imagePath)
    if (error || !blob) throw new HttpError(400, `Prescription photo not found: ${error?.message ?? 'no data'}`, 'bad_request')
    if (blob.size > MAX_IMAGE_BYTES) throw new HttpError(400, 'Photo too large', 'bad_request')
    const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg'
    const url = `data:${mime};base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}`
    reading = await readPrescription(url, catalog)
    parse.prescription = { is_prescription: reading.is_prescription, medicines: reading.medicines, model: reading.model }
    traces.push({
      agent: 'milgayi', step: 'read_prescription', input_summary: 'prescription photo',
      output_summary: reading.medicines.length ? reading.medicines.map((m) => [m.name, m.strength].filter(Boolean).join(' ')).join(', ') : 'no medicine read',
      model: reading.model, latency_ms: Date.now() - t0, reason: 'Vision read the medicine names only (no patient or doctor details)',
    })
    if (!reading.medicines.length) throw noMedicine()
  }

  if (name) {
    // a name given directly (typed suggestion, an alternative picked, Hamdard's slot)
    match = bestMatch(`${name} ${strength ?? ''}`.trim(), catalog, { strength, form })
    method = match ? match.method : 'none'
  } else if (reading) {
    const read = reading.medicines.filter((m) => m.legible)
    const pool = read.length ? read : reading.medicines
    const matched = pool.map((m) => ({ m, hit: bestMatch(`${m.name} ${m.strength ?? ''}`.trim(), catalog, { strength: m.strength, form: m.form }) }))
    const primary = matched.find((x) => x.hit) ?? matched[0]
    if (!read.length && !primary.hit) throw noMedicine() // nothing legible and nothing matched: ask to type it
    name = primary.m.name
    strength = strength ?? primary.m.strength
    form = form ?? primary.m.form
    quantity = quantity ?? primary.m.quantity
    match = primary.hit
    method = 'prescription'
    for (const x of matched) {
      if (x === primary) continue
      others.push({ name: x.m.name, strength: x.m.strength, form: x.m.form, quantity: x.m.quantity, matched: x.hit ? toItem(x.hit.item) : null })
    }
  } else if (rawText) {
    // free text / transcript: code first, the fast model only when code finds nothing
    const s0 = parseStrength(rawText)
    const f0 = detectForm(rawText)
    match = bestMatch(rawText, catalog, { strength: s0, form: f0 })
    strength = strength ?? s0
    form = form ?? f0
    quantity = quantity ?? parseQuantity(rawText)
    if (match) {
      method = match.method
      name = match.item.brand
    } else {
      const t0 = Date.now()
      try {
        const ex = await extractMedicineText(rawText, catalog)
        traces.push({ agent: 'milgayi', step: 'match_catalog', input_summary: rawText.slice(0, 200), output_summary: ex.medicine_name ? `AI read: ${ex.medicine_name}` : 'no medicine named', model: ex.model, latency_ms: Date.now() - t0, reason: 'The catalogue had no direct hit; the fast model extracted the name (AI)' })
        if (!ex.medicine_name) throw noMedicine()
        name = ex.medicine_name
        strength = strength ?? ex.strength
        form = form ?? ex.form
        quantity = quantity ?? ex.quantity
        if (alternativesOk === null && ex.alternatives_ok !== null) alternativesOk = ex.alternatives_ok
        match = bestMatch(`${name} ${strength ?? ''}`.trim(), catalog, { strength, form })
        method = 'ai_text'
      } catch (e) {
        if (e instanceof HttpError) throw e
        // AI down: a short entry is taken as the name itself (never lose a request); a long sentence needs AI
        const words = rawText.split(' ').length
        if (rawText.length <= 60 && words <= 6) {
          name = rawText
          method = 'none'
          parse.ai_error = errMsg(e).slice(0, 200)
        } else {
          throw e
        }
      }
    }
  }

  if (!name) throw noMedicine()
  if (match) {
    name = match.item.brand
    strength = strength ?? match.item.strength
    form = form ?? match.item.form
    parse.match = { catalog_id: match.item.id, brand: match.item.brand, score: Math.round(match.score * 100) / 100, method: match.method, on: match.matched_on }
  }
  traces.push({
    agent: 'milgayi', step: 'match_catalog', input_summary: `${input.source}: ${[name, strength].filter(Boolean).join(' ')}`,
    output_summary: match ? `${match.item.brand} (${match.item.salt}${match.item.strength ? ` ${match.item.strength}` : ''})` : 'not in the catalogue; pharmacies see the name as given',
    reason: match ? `Catalogue match by ${match.method}, score ${match.score.toFixed(2)} (code)` : 'No confident catalogue match (code)',
    status: match ? 'ok' : 'skipped',
  })
  return { name, strength, form, quantity, alternativesOk, match, method, rawText, others, parse, traces }
}

export async function createMedicineRequestFull(
  userId: string,
  input: MilGayiCreateInput,
  o: { locationMode?: LocationMode | null } = {},
): Promise<CreateResultX> {
  const admin = adminClient()
  if (!SOURCES.includes(input.source)) throw new HttpError(400, 'source must be voice | prescription_photo | text | hamdard', 'bad_request')
  const clientId = str(input.client_id, 160)
  if (!clientId) throw new HttpError(400, 'client_id is required', 'bad_request')

  // idempotent on (requester_id, client_id): a retry replays the stored request
  const { data: prior } = await admin.from('medicine_requests').select(REQ_COLS)
    .eq('requester_id', userId).eq('client_id', clientId).maybeSingle()
  if (prior) return await replay(prior as unknown as RequestRow, userId)

  const since = new Date(Date.now() - RATE_WINDOW_MS).toISOString()
  const { count } = await admin.from('medicine_requests').select('id', { count: 'exact', head: true })
    .eq('requester_id', userId).gte('created_at', since)
  if ((count ?? 0) >= RATE_MAX) throw new HttpError(429, 'Too many medicine requests, please wait a few minutes', 'rate_limited')

  const audioPath = ownPath(input.audio_path, userId, 'audio_path')
  const imagePath = ownPath(input.image_path, userId, 'image_path')
  const [caller, u] = await Promise.all([loadCaller(userId), understand(userId, input, audioPath, imagePath)])

  const hasPoint = isValidLatLng(input.lat, input.lng)
  const lat = hasPoint ? (input.lat as number) : ISLAMABAD.lat
  const lng = hasPoint ? (input.lng as number) : ISLAMABAD.lng
  const locationMode: LocationMode | null = o.locationMode ?? caller.locationMode ?? (hasPoint ? null : 'islamabad')
  const isDemo = DEMO_BROADCAST && (caller.isDemo || locationMode !== null)
  const conversationId = typeof input.conversation_id === 'string' && UUID_RE.test(input.conversation_id) ? input.conversation_id : null

  const row = {
    requester_id: userId,
    source: input.source,
    raw_text: u.rawText,
    catalog_id: u.match?.item.id ?? null,
    medicine_name: u.name.slice(0, 200),
    strength: u.strength ? u.strength.slice(0, 40) : null,
    form: u.form,
    quantity: u.quantity,
    alternatives_ok: u.alternativesOk ?? true,
    prescription_path: imagePath,
    location: pointWkt(lat, lng),
    radius_m: NEAR_RADIUS_M,
    status: 'open',
    conversation_id: conversationId,
    client_id: clientId,
    is_demo: isDemo,
    location_mode: locationMode,
    match_method: u.method,
    match_score: u.match ? Math.round(u.match.score * 100) / 100 : null,
    parse: { ...u.parse, other_medicines: u.others, location_fallback: hasPoint ? undefined : true },
    expires_at: new Date(Date.now() + REQUEST_TTL_MS).toISOString(),
  }
  let ins = await admin.from('medicine_requests').insert(row).select(REQ_COLS).single()
  if (ins.error?.code === '23503' && conversationId) {
    // the conversation row is not there (yet): keep the request, drop the link
    ins = await admin.from('medicine_requests').insert({ ...row, conversation_id: null }).select(REQ_COLS).single()
  }
  if (ins.error) {
    if (ins.error.code === '23505') {
      const { data: again } = await admin.from('medicine_requests').select(REQ_COLS)
        .eq('requester_id', userId).eq('client_id', clientId).maybeSingle()
      if (again) return await replay(again as unknown as RequestRow, userId)
    }
    throw new HttpError(500, `Could not save the medicine request: ${ins.error.message}`, 'internal')
  }
  let req = ins.data as unknown as RequestRow
  for (const t of u.traces) trace({ ...t, medicine_request_id: req.id, conversation_id: req.conversation_id })

  // broadcast within 5 km; nobody there -> widen to 10 km at once (no point waiting 3 minutes)
  let b = await broadcast(req, NEAR_RADIUS_M)
  if (b.total === 0) {
    const w = await maybeWiden(req, { force: true, reason: 'No pharmacy within 5 km' })
    req = w.row
    b = { added: w.added, total: w.added, viaDemo: w.viaDemo }
    if (b.total === 0) req = await settleStatus(req, [])
  }

  const matched = u.match?.item ?? null
  const view = requestView(req, matched, { viewerId: userId, requesterName: caller.displayName, exact: true })
  return {
    request: view,
    matched: matched ? toItem(matched) : null,
    pharmacies_notified: b.total,
    radius_m: req.radius_m,
    actions: [pharmaciesCard({ requestId: req.id, notified: b.total, radiusM: req.radius_m, isDemo: req.is_demo, viaDemo: b.viaDemo })],
    other_medicines: u.others,
    heard: view.heard,
    replayed: false,
  }
}

async function replay(row: RequestRow, userId: string): Promise<CreateResultX> {
  const [cat, names, { count }] = await Promise.all([
    catalogMap([row.catalog_id]),
    requesterNames([row.requester_id]),
    adminClient().from('pharmacy_replies').select('id', { count: 'exact', head: true }).eq('request_id', row.id),
  ])
  const matched = row.catalog_id ? cat.get(row.catalog_id) ?? null : null
  const view = requestView(row, matched, { viewerId: userId, requesterName: names.get(row.requester_id) ?? null, exact: true })
  const notified = count ?? 0
  return {
    request: view,
    matched: matched ? toItem(matched) : null,
    pharmacies_notified: notified,
    radius_m: row.radius_m,
    actions: [pharmaciesCard({ requestId: row.id, notified, radiusM: row.radius_m, isDemo: row.is_demo })],
    other_medicines: otherMedicinesOf(row),
    heard: view.heard,
    replayed: true,
  }
}

function otherMedicinesOf(row: RequestRow): OtherMedicine[] {
  const xs = row.parse?.other_medicines
  return Array.isArray(xs) ? (xs as OtherMedicine[]).slice(0, 6) : []
}

// ------------------------------------------------------------------------------------------- reads

type Access = 'owner' | 'command' | 'pharmacy'

async function accessFor(caller: Caller, row: RequestRow): Promise<{ access: Access; orgIds: string[] | undefined }> {
  if (row.requester_id === caller.id) return { access: 'owner', orgIds: undefined }
  if (caller.isCommand) return { access: 'command', orgIds: undefined }
  const mine = await ownedPharmacyOrgIds(caller.id)
  if (mine.length) {
    const { count } = await adminClient().from('pharmacy_replies').select('id', { count: 'exact', head: true })
      .eq('request_id', row.id).in('org_id', mine)
    if ((count ?? 0) > 0) return { access: 'pharmacy', orgIds: mine }
  }
  throw new HttpError(404, 'Medicine request not found', 'not_found')
}

/** One request with its replies (all for the requester / command; the caller's own orgs for a pharmacy). */
export async function getBundle(caller: Caller, requestId: string): Promise<Bundle> {
  await expireReservations()
  let row = await loadRequest(requestId)
  if (!row) throw new HttpError(404, 'Medicine request not found', 'not_found')
  const { access, orgIds } = await accessFor(caller, row)
  if (access === 'owner') row = (await maybeWiden(row)).row
  const all = await loadReplies([row.id])
  row = await settleStatus(row, all)
  const visible = orgIds ? all.filter((r) => orgIds.includes(r.org_id)) : all
  const [cat, names, resv] = await Promise.all([
    catalogMap([row.catalog_id, ...visible.map((r) => r.alt_catalog_id)]),
    requesterNames([row.requester_id]),
    latestReservation(row.id, orgIds),
  ])
  const replies = sortReplies(visible.map((r) => replyView(r, cat)))
  const matched = row.catalog_id ? cat.get(row.catalog_id) ?? null : null
  return {
    request: requestView(row, matched, { viewerId: caller.id, requesterName: names.get(row.requester_id) ?? null, exact: access !== 'pharmacy' }),
    replies,
    reservation: resv ? reservationView(resv, replies.find((r) => r.id === resv.reply_id) ?? null) : null,
    other_medicines: access === 'owner' ? otherMedicinesOf(row) : [],
  }
}

async function latestReservation(requestId: string, orgIds?: string[]): Promise<ReservationRow | null> {
  let q = adminClient().from('medicine_reservations').select(RES_COLS).eq('request_id', requestId)
  if (orgIds) q = q.in('org_id', orgIds)
  const { data } = await q.order('created_at', { ascending: false }).limit(1)
  return ((data ?? []) as ReservationRow[])[0] ?? null
}

export interface MineItem extends RequestViewX { replies_summary: { total: number; available: number; pending: number; best_price_rs: number | null } }

/** The caller's own requests (last 30 days, newest first). */
export async function listMine(caller: Caller): Promise<MineItem[]> {
  await expireReservations()
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString()
  const { data, error } = await adminClient().from('medicine_requests').select(REQ_COLS)
    .eq('requester_id', caller.id).gte('created_at', since).order('created_at', { ascending: false }).limit(20)
  if (error) throw new HttpError(500, `medicine requests lookup failed: ${error.message}`, 'internal')
  const rows = (data ?? []) as unknown as RequestRow[]
  const replies = await loadReplies(rows.map((r) => r.id))
  const cat = await catalogMap(rows.map((r) => r.catalog_id))
  return rows.map((r) => {
    const mine = replies.filter((x) => x.request_id === r.id)
    const prices = mine.filter((x) => x.status === 'available' && x.price_rs != null).map((x) => x.price_rs as number)
    return {
      ...requestView(r, r.catalog_id ? cat.get(r.catalog_id) ?? null : null, { viewerId: caller.id, requesterName: caller.displayName, exact: true }),
      replies_summary: {
        total: mine.length,
        available: mine.filter((x) => x.status === 'available').length,
        pending: mine.filter((x) => x.status === 'pending').length,
        best_price_rs: prices.length ? Math.min(...prices) : null,
      },
    }
  })
}

/**
 * The pharmacy's queue: one item per request broadcast to any of the caller's pharmacy orgs in the last 24 h, with
 * the org's reply (the replied one, else the nearest org) and the reservation at those orgs. Requester initial only,
 * point rounded to ~100 m, never a phone or the raw text.
 */
export async function pharmacyQueue(caller: Caller, orgIdsIn?: string[]): Promise<QueueItem[]> {
  let orgIds = await ownedPharmacyOrgIds(caller.id)
  if (caller.isCommand && orgIdsIn?.length) orgIds = [...new Set([...orgIds, ...orgIdsIn])]
  if (orgIdsIn?.length) orgIds = orgIds.filter((id) => orgIdsIn.includes(id))
  if (!orgIds.length) return []
  await expireReservations()
  const admin = adminClient()
  const since = new Date(Date.now() - REQUEST_TTL_MS).toISOString()
  const { data: rdata, error } = await admin.from('pharmacy_replies').select(REPLY_COLS)
    .in('org_id', orgIds).gte('notified_at', since).order('notified_at', { ascending: false }).limit(300)
  if (error) throw new HttpError(500, `pharmacy queue lookup failed: ${error.message}`, 'internal')
  const replies = (rdata ?? []) as unknown as ReplyRow[]
  const requestIds = [...new Set(replies.map((r) => r.request_id))]
  if (!requestIds.length) return []
  const [{ data: reqData }, { data: resData }] = await Promise.all([
    admin.from('medicine_requests').select(REQ_COLS).in('id', requestIds),
    admin.from('medicine_reservations').select(RES_COLS).in('request_id', requestIds).in('org_id', orgIds).order('created_at', { ascending: false }),
  ])
  const reqs = ((reqData ?? []) as unknown as RequestRow[]).filter((r) => r.status !== 'expired')
  const reservations = (resData ?? []) as ReservationRow[]
  const [cat, names] = await Promise.all([
    catalogMap([...reqs.map((r) => r.catalog_id), ...replies.map((r) => r.alt_catalog_id)]),
    requesterNames(reqs.map((r) => r.requester_id)),
  ])
  const items: QueueItem[] = reqs.map((r) => {
    const mine = sortReplies(replies.filter((x) => x.request_id === r.id).map((x) => replyView(x, cat)))
    const primary = mine.find((x) => x.status !== 'pending') ?? [...mine].sort((a, b) => (a.distance_m ?? 1e9) - (b.distance_m ?? 1e9))[0] ?? null
    const resv = reservations.find((m) => m.request_id === r.id && m.status === 'held') ?? reservations.find((m) => m.request_id === r.id) ?? null
    return {
      ...requestView(r, r.catalog_id ? cat.get(r.catalog_id) ?? null : null, { viewerId: caller.id, requesterName: names.get(r.requester_id) ?? null, exact: false }),
      heard: null,
      my_reply: primary,
      distance_m: primary?.distance_m ?? 0,
      my_replies: mine,
      reservation: resv ? reservationView(resv, mine.find((x) => x.id === resv.reply_id) ?? null) : null,
    }
  })
  const rank = (q: QueueItem) => {
    if (q.reservation?.status === 'held') return 0
    if (q.my_reply?.status === 'pending' && ACTIVE.includes(q.status)) return 1
    if (ACTIVE.includes(q.status) || q.status === 'reserved') return 2
    return 3
  }
  return items.sort((a, b) => rank(a) - rank(b) || Date.parse(b.created_at) - Date.parse(a.created_at))
}

// ------------------------------------------------------------------------------------------- writes

export interface ReplyInput { request_id: string; org_id: string; status: 'available' | 'unavailable' | 'alternative'; price_rs?: number; alt_catalog_id?: string; alt_text?: string }

/** A pharmacy's one-tap reply: Available (+ price) / No / Alternative (same salt only). */
export async function reply(caller: Caller, i: ReplyInput): Promise<Bundle> {
  const admin = adminClient()
  if (!['available', 'unavailable', 'alternative'].includes(i.status)) throw new HttpError(400, 'status must be available | unavailable | alternative', 'bad_request')
  if (!UUID_RE.test(i.org_id ?? '')) throw new HttpError(400, 'org_id must be a uuid', 'bad_request')
  const { data: org } = await admin.from('organizations').select('id, name, owner_id, org_type, approved').eq('id', i.org_id).maybeSingle()
  const o = org as { id: string; name: string; owner_id: string; org_type: string; approved: boolean } | null
  if (!o || o.org_type !== 'pharmacy') throw new HttpError(404, 'Pharmacy not found', 'not_found')
  if (o.owner_id !== caller.id) throw new HttpError(403, 'Only this pharmacy can reply', 'forbidden')
  if (!o.approved) throw new HttpError(403, 'This pharmacy is waiting for approval', 'forbidden')
  const row = await loadRequest(i.request_id)
  if (!row) throw new HttpError(404, 'Medicine request not found', 'not_found')
  if (!ACTIVE.includes(row.status) && row.status !== 'reserved') throw new HttpError(409, 'This request is closed', 'conflict')

  const { data: existing } = await admin.from('pharmacy_replies').select('id, status, reserved_at').eq('request_id', row.id).eq('org_id', o.id).maybeSingle()
  const ex = existing as { id: string; status: ReplyStatus; reserved_at: string | null } | null
  if (!ex) throw new HttpError(404, 'This request was not sent to this pharmacy', 'not_found')
  if (ex.reserved_at && i.status !== 'available') throw new HttpError(409, 'The patient has reserved this; mark it picked up or cancel the reservation first', 'conflict')

  let price: number | null = null
  if (i.price_rs != null) {
    const p = Math.round(Number(i.price_rs))
    if (!Number.isFinite(p) || p < 1 || p > 500000) throw new HttpError(400, 'price_rs must be 1..500000', 'bad_request')
    price = p
  }
  let altId: string | null = null
  const altText = stripPhones(str(i.alt_text, 300)) || null
  if (i.status === 'alternative') {
    if (i.alt_catalog_id) {
      // safety rule (code): an alternative from the catalogue must have the SAME salt and strength as the request
      const cat = await catalogMap([i.alt_catalog_id, row.catalog_id])
      const alt = cat.get(i.alt_catalog_id)
      const asked = row.catalog_id ? cat.get(row.catalog_id) : null
      if (!alt) throw new HttpError(400, 'Unknown alternative', 'bad_request')
      if (!asked || alt.salt_key !== asked.salt_key) throw new HttpError(400, 'An alternative must have the same salt and strength', 'different_salt')
      altId = alt.id
    } else if (!altText) {
      throw new HttpError(400, 'Name the alternative', 'bad_request')
    } else if (row.catalog_id) {
      // safety rule (code) for a TYPED alternative too: when it names a catalogue medicine, that medicine must have the
      // same salt as the one asked for. Same salt_key -> linked to the catalogue row; same salt, other strength or a
      // name not in the catalogue -> kept as the pharmacist's free text (shown with the doctor / pharmacist caveat);
      // only a clearly different salt is refused.
      const catalog = await loadCatalog()
      const asked = catalog.find((c) => c.id === row.catalog_id) ?? (await catalogMap([row.catalog_id])).get(row.catalog_id) ?? null
      if (asked) {
        const hits = matchCatalog(altText, catalog, { limit: 8 }).filter((m) => m.score >= MATCH_THRESHOLD)
        const saltOf = (k: string) => k.split('|')[0]
        const same = hits.find((m) => m.item.salt_key === asked.salt_key)
        if (same) altId = same.item.id
        else if (hits.length && hits.every((m) => saltOf(m.item.salt_key) !== saltOf(asked.salt_key))) {
          throw new HttpError(400, 'An alternative must have the same salt and strength', 'different_salt')
        }
      }
    }
  }
  const { error } = await admin.from('pharmacy_replies').update({
    status: i.status,
    price_rs: i.status === 'unavailable' ? null : price,
    alt_catalog_id: altId,
    alt_text: i.status === 'alternative' ? altText : null,
    replied_at: new Date().toISOString(),
    replied_by: caller.id,
  }).eq('id', ex.id)
  if (error) throw new HttpError(500, `Could not save the reply: ${error.message}`, 'internal')

  const name = displayName(row)
  trace({
    agent: 'milgayi', step: 'reply', medicine_request_id: row.id, conversation_id: row.conversation_id,
    input_summary: `${o.name}: ${name}`,
    output_summary: i.status === 'available' ? `available${price != null ? `, Rs ${price}` : ''}` : i.status === 'alternative' ? `alternative offered${altText ? `: ${altText}` : ''}` : 'not available',
  })
  if (i.status !== 'unavailable' && ex.status !== i.status) {
    const all = await loadReplies([row.id], [o.id])
    const dist = all[0]?.distance_m ?? null
    const msg = i.status === 'available'
      ? {
        title_en: `Mil gayi! ${name} is available`,
        title_ur: `مل گئی! ${name} دستیاب ہے`,
        body_en: `${o.name}${price != null ? ` — Rs ${price}` : ''} · ${km(dist)} km. Tap to reserve it for 2 hours.`,
        body_ur: `${o.name}${price != null ? ` — ${price} روپے` : ''} · ${km(dist)} کلومیٹر۔ 2 گھنٹے کے لیے محفوظ کرنے کو دبائیں۔`,
      }
      : {
        title_en: `${o.name} offers an alternative`,
        title_ur: `${o.name} نے متبادل بتایا ہے`,
        body_en: 'Same salt, different brand. Confirm with your doctor or pharmacist.',
        body_ur: 'ایک ہی سالٹ، دوسرا برانڈ۔ اپنے ڈاکٹر یا فارماسسٹ سے تصدیق کریں۔',
      }
    background(notifyUsers([row.requester_id], 'medicine_reply', msg, { url: `/milgayi/${row.id}`, data: { medicine_request_id: row.id } }))
  }
  return await getBundle(caller, row.id)
}

async function ownRequestOrThrow(caller: Caller, requestId: string): Promise<RequestRow> {
  const row = await loadRequest(requestId)
  if (!row) throw new HttpError(404, 'Medicine request not found', 'not_found')
  if (row.requester_id !== caller.id && !caller.isCommand) throw new HttpError(403, 'Only the patient can do this', 'forbidden')
  return row
}

/** Reserve an "available" reply for 2 hours (one held reservation per request). Idempotent for the same reply. */
export async function reserve(caller: Caller, requestId: string, replyId: string): Promise<Bundle> {
  const admin = adminClient()
  await expireReservations()
  const row = await ownRequestOrThrow(caller, requestId)
  if (!UUID_RE.test(replyId ?? '')) throw new HttpError(400, 'reply_id must be a uuid', 'bad_request')
  const { data: rp } = await admin.from('pharmacy_replies').select(REPLY_COLS).eq('id', replyId).eq('request_id', row.id).maybeSingle()
  const r = rp as unknown as ReplyRow | null
  if (!r) throw new HttpError(404, 'Reply not found', 'not_found')

  const held = await latestReservation(row.id)
  if (held && held.status === 'held') {
    if (held.reply_id === r.id) return await getBundle(caller, row.id)
    throw new HttpError(409, 'You already reserved this medicine at another pharmacy. Cancel that first.', 'already_reserved')
  }
  if (r.status !== 'available') throw new HttpError(409, 'Only an "available" reply can be reserved', 'conflict')
  if (!ACTIVE.includes(row.status)) throw new HttpError(409, 'This request is closed', 'conflict')

  const now = Date.now()
  const heldUntil = new Date(now + HOLD_MS).toISOString()
  const { error } = await admin.from('medicine_reservations').insert({
    request_id: row.id, reply_id: r.id, org_id: r.org_id, user_id: row.requester_id, status: 'held', held_until: heldUntil,
  })
  if (error) {
    if (error.code === '23505') {
      const again = await latestReservation(row.id)
      if (again?.status === 'held' && again.reply_id === r.id) return await getBundle(caller, row.id)
      throw new HttpError(409, 'This medicine is already reserved', 'already_reserved')
    }
    throw new HttpError(500, `Could not reserve: ${error.message}`, 'internal')
  }
  await Promise.all([
    admin.from('medicine_requests').update({ status: 'reserved' }).eq('id', row.id),
    admin.from('pharmacy_replies').update({ reserved_at: new Date(now).toISOString() }).eq('id', r.id),
  ])
  const name = displayName(row)
  const names = await requesterNames([row.requester_id])
  const who = requesterLabel(names.get(row.requester_id) ?? null)
  const until = fmtPkTime(heldUntil)
  trace({
    agent: 'milgayi', step: 'reserve', medicine_request_id: row.id, conversation_id: row.conversation_id,
    input_summary: `${name} at ${r.organizations?.name ?? 'pharmacy'}`,
    output_summary: `held until ${until} PKT (2 h)`,
    reason: 'Reservations are held for 2 hours, then expire (code)',
  })
  if (r.organizations?.owner_id) {
    background(notifyUsers([r.organizations.owner_id], 'reservation', {
      title_en: `Reserved: ${name}`,
      title_ur: `محفوظ: ${name}`,
      body_en: `Keep it aside for patient ${who} until ${until} (2 hours)${r.price_rs != null ? ` — Rs ${r.price_rs}` : ''}.`,
      body_ur: `مریض ${who} کے لیے ${until} تک (2 گھنٹے) الگ رکھیں${r.price_rs != null ? ` — ${r.price_rs} روپے` : ''}۔`,
    }, { url: '/dashboard', data: { medicine_request_id: row.id } }))
  }
  return await getBundle(caller, row.id)
}

async function loadReservation(id: string): Promise<ReservationRow> {
  if (!UUID_RE.test(id ?? '')) throw new HttpError(400, 'reservation_id must be a uuid', 'bad_request')
  const { data } = await adminClient().from('medicine_reservations').select(RES_COLS).eq('id', id).maybeSingle()
  if (!data) throw new HttpError(404, 'Reservation not found', 'not_found')
  return data as ReservationRow
}

async function reservationParty(caller: Caller, m: ReservationRow): Promise<'patient' | 'pharmacy'> {
  if (m.user_id === caller.id) return 'patient'
  if (caller.isCommand) return 'pharmacy'
  const mine = await ownedPharmacyOrgIds(caller.id)
  if (mine.includes(m.org_id)) return 'pharmacy'
  throw new HttpError(403, 'Not your reservation', 'forbidden')
}

/** Reopen the request after a reservation ends without a pickup. */
async function reopenAfter(m: ReservationRow): Promise<void> {
  const admin = adminClient()
  const row = await loadRequest(m.request_id)
  await admin.from('pharmacy_replies').update({ reserved_at: null }).eq('id', m.reply_id)
  if (row?.status === 'reserved') {
    await admin.from('medicine_requests').update({ status: row.widened_at ? 'widened' : 'open' }).eq('id', row.id).eq('status', 'reserved')
  }
}

export async function cancelReservation(caller: Caller, reservationId: string): Promise<Bundle> {
  await expireReservations()
  const m = await loadReservation(reservationId)
  const party = await reservationParty(caller, m)
  if (m.status === 'held') {
    const { data } = await adminClient().from('medicine_reservations').update({ status: 'cancelled' })
      .eq('id', m.id).eq('status', 'held').select(RES_COLS).maybeSingle()
    if (data) {
      await reopenAfter(m)
      const row = await loadRequest(m.request_id)
      const name = row ? displayName(row) : 'medicine'
      if (party === 'patient') {
        const { data: org } = await adminClient().from('organizations').select('owner_id').eq('id', m.org_id).maybeSingle()
        const owner = (org as { owner_id?: string } | null)?.owner_id
        if (owner) background(notifyUsers([owner], 'reservation', {
          title_en: `Reservation cancelled: ${name}`, title_ur: `ریزرویشن منسوخ: ${name}`,
          body_en: 'The patient no longer needs it held.', body_ur: 'مریض کو اب اسے الگ رکھوانے کی ضرورت نہیں۔',
        }, { url: '/dashboard', data: { medicine_request_id: m.request_id } }))
      } else if (row) {
        background(notifyUsers([row.requester_id], 'reservation', {
          title_en: `Reservation cancelled: ${name}`, title_ur: `ریزرویشن منسوخ: ${name}`,
          body_en: 'The pharmacy cancelled the hold. Other replies are still open.', body_ur: 'فارمیسی نے ریزرویشن منسوخ کر دی۔ باقی جواب ابھی کھلے ہیں۔',
        }, { url: `/milgayi/${row.id}`, data: { medicine_request_id: row.id } }))
      }
    }
  }
  return await getBundle(caller, m.request_id)
}

export async function pickup(caller: Caller, reservationId: string): Promise<Bundle> {
  await expireReservations()
  const m = await loadReservation(reservationId)
  await reservationParty(caller, m)
  if (m.status === 'held') {
    const admin = adminClient()
    const { data } = await admin.from('medicine_reservations').update({ status: 'picked_up' })
      .eq('id', m.id).eq('status', 'held').select(RES_COLS).maybeSingle()
    if (data) {
      await admin.from('medicine_requests').update({ status: 'fulfilled' }).eq('id', m.request_id)
      trace({ agent: 'milgayi', step: 'reserve', medicine_request_id: m.request_id, output_summary: 'picked up; request fulfilled' })
    }
  } else if (m.status !== 'picked_up') {
    throw new HttpError(409, 'This reservation is no longer held', 'conflict')
  }
  return await getBundle(caller, m.request_id)
}

/** The patient no longer needs it (extra action, owner only): close the request and release any hold. */
export async function cancelRequest(caller: Caller, requestId: string): Promise<Bundle> {
  const admin = adminClient()
  const row = await ownRequestOrThrow(caller, requestId)
  if (row.status !== 'cancelled' && row.status !== 'fulfilled' && row.status !== 'expired') {
    const held = await latestReservation(row.id)
    if (held?.status === 'held') {
      const { data: released } = await admin.from('medicine_reservations').update({ status: 'cancelled' })
        .eq('id', held.id).eq('status', 'held').select('id').maybeSingle()
      await admin.from('pharmacy_replies').update({ reserved_at: null }).eq('id', held.reply_id)
      if (released) {
        // the pharmacy keeping it aside is told it can put it back
        const { data: org } = await admin.from('organizations').select('owner_id').eq('id', held.org_id).maybeSingle()
        const owner = (org as { owner_id?: string } | null)?.owner_id
        const name = displayName(row)
        if (owner) background(notifyUsers([owner], 'reservation', {
          title_en: `Reservation cancelled: ${name}`, title_ur: `ریزرویشن منسوخ: ${name}`,
          body_en: 'The patient no longer needs it held.', body_ur: 'مریض کو اب اسے الگ رکھوانے کی ضرورت نہیں۔',
        }, { url: '/dashboard', data: { medicine_request_id: row.id } }))
      }
    }
    await admin.from('medicine_requests').update({ status: 'cancelled' }).eq('id', row.id)
  }
  return await getBundle(caller, row.id)
}

/** Widen now (the client's 3-minute timer, or the patient asking to search further). */
export async function widen(caller: Caller, requestId: string): Promise<Bundle> {
  const row = await ownRequestOrThrow(caller, requestId)
  const age = Date.now() - Date.parse(row.created_at)
  await maybeWiden(row, { force: true, reason: age >= WIDEN_AFTER_MS ? 'No pharmacy said "available" within 3 minutes' : 'The patient asked to search further' })
  return await getBundle(caller, row.id)
}

/** Same-salt alternatives of the matched catalogue item (never a different salt), always with the disclaimer. */
export async function alternatives(caller: Caller, requestId: string): Promise<{ items: CatalogItem[]; disclaimer_en: string; disclaimer_ur: string }> {
  const row = await loadRequest(requestId)
  if (!row) throw new HttpError(404, 'Medicine request not found', 'not_found')
  await accessFor(caller, row)
  const out = { items: [] as CatalogItem[], disclaimer_en: ALTERNATIVES_DISCLAIMER.en, disclaimer_ur: ALTERNATIVES_DISCLAIMER.ur }
  if (!row.catalog_id) return out
  const catalog = await loadCatalog()
  const asked = catalog.find((r) => r.id === row.catalog_id) ?? (await catalogMap([row.catalog_id])).get(row.catalog_id)
  if (!asked) return out
  out.items = sameSaltAlternatives(asked, catalog).slice(0, 8).map(toItem)
  trace({
    agent: 'milgayi', step: 'alternatives', medicine_request_id: row.id,
    input_summary: `${asked.brand} (${asked.salt}${asked.strength ? ` ${asked.strength}` : ''})`,
    output_summary: out.items.length ? out.items.map((x) => x.brand).join(', ') : 'none with the same salt and strength',
    reason: 'Same salt_key only (code); shown with "confirm with your doctor or pharmacist"',
  })
  return out
}

/** Type-ahead catalogue matches (code only). */
export async function matchQuery(query: string): Promise<CatalogItem[]> {
  const q = str(query, 120)
  if (q.length < 2) return []
  return suggestCatalog(q, await loadCatalog(), 8).map(toItem)
}
