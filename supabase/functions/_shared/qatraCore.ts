// Qatra (blood) core (docs/CONTRACT-PUKAAR.md §4.2, §8.1; spec §4 "Qatra"). Owner: W8.
// createBloodRequest() is the one way a blood request is born (qatra function `create`, Hamdard `request_blood`):
//   idempotent replay on (requester, client_id) -> voice note transcribed -> fields parsed (code, then AI for the
//   gaps) -> hospital resolved (registered org by name, else Nominatim, else the report point) -> fraud flags (code)
//   -> duplicate forwards merged by dedupe_hash within 48 h -> held (money / no hospital) until a hospital or blood
//   bank verifies, else the nearest eligible compatible donors are asked in batches of 5 (SQL qatra_notify_batch,
//   which uses blood_compatible() + the 90-day rule) -> hospitals told -> every step in agent_trace.
// Also the shared helpers the qatra Edge Function uses (row -> view, batches, handler pushes, action cards).
// SAFETY: compatibility, eligibility and fraud flags are code (./blood.ts + SQL mirrors), never AI.
import { transcribe } from './ai.ts'
import { canDonate, compatibleDonorGroups, dedupeHash, DONOR_BATCH_SIZE, fraudFlags, HOLD_FLAGS, isBloodGroup, isEligible, shouldHold } from './blood.ts'
import { knownHospitalIn, neededByIso, normHospitalName, parseBloodRequest, parsePhone, type ParsedBlood } from './bloodParse.ts'
import { DEMO_BROADCAST, ISLAMABAD } from './config.ts'
import type {
  ActionCard, BloodComponent, BloodGroup, BloodRequestView, DonorResponseView, OrgType, QatraCreateInput, QatraCreateResult,
} from './contract.ts'
import { STRAIGHT_LINE_FACTOR, URBAN_SPEED_MPS } from './dispatchRules.ts'
import { distanceM, geocode, isValidLatLng, parsePoint, pointWkt, type GeoPoint } from './geocode.ts'
import { HttpError } from './http.ts'
import { notifyUsers, type BilingualMessage } from './notify.ts'
import { maskPhone, normalizePkPhone } from './phone.ts'
import { adminClient } from './supabase.ts'
import { stripPhones, trace, type TraceInput } from './trace.ts'

// ---------------------------------------------------------------- constants

/** Duplicate forwards within this window are merged into the first request. */
export const MERGE_WINDOW_H = 48
/** No donor said yes within this long after a batch -> the next batch is asked (lazily, on reads). */
export const BATCH_WAIT_MS = 3 * 60_000
/** At most this many batches per request (8 x 5 = 40 donors). */
export const MAX_BATCHES = 8
/** Requests per user per hour (pushes go to real people). */
const CREATE_LIMIT_PER_HOUR = 12
const MAX_AUDIO_BYTES = 12 * 1024 * 1024
const GEOCODE_BUDGET_MS = 4000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COMPONENTS: BloodComponent[] = ['whole_blood', 'packed_cells', 'platelets', 'plasma']
const ACTIVE_DONOR: ReadonlySet<string> = new Set(['accepted', 'en_route', 'arrived'])
const OPEN_STATUSES: ReadonlySet<string> = new Set(['open', 'matching', 'donor_en_route'])

export const REQ_COLS = 'id, requester_id, source, raw_text, blood_group, component, units, units_fulfilled, hospital_name, ' +
  'hospital_org_id, location, needed_by, contact_phone, status, fraud_flags, held_reason, verified_at, verified_by, dedupe_hash, ' +
  'merged_into, duplicate_count, related_cluster_id, conversation_id, client_id, notify_batch, is_demo, fulfilled_at, created_at, ' +
  'updated_at, ai_parsed'
export const RESP_COLS = 'id, request_id, donor_id, batch, status, notified_at, responded_at, eta_s, last_location, last_location_at, donated_at, confirmed_by'

export type RequestStatus = BloodRequestView['status']
export type ResponseStatus = DonorResponseView['status']

/** blood_requests row as the service role reads it. */
export interface RequestRow {
  id: string
  requester_id: string
  source: QatraCreateInput['source']
  raw_text: string | null
  blood_group: BloodGroup
  component: BloodComponent
  units: number
  units_fulfilled: number
  hospital_name: string | null
  hospital_org_id: string | null
  location: unknown
  needed_by: string | null
  contact_phone: string | null
  status: RequestStatus
  fraud_flags: string[] | null
  held_reason: string | null
  verified_at: string | null
  verified_by: string | null
  dedupe_hash: string | null
  merged_into: string | null
  duplicate_count: number
  related_cluster_id: string | null
  conversation_id: string | null
  client_id: string | null
  notify_batch: number
  is_demo: boolean
  fulfilled_at: string | null
  created_at: string
  updated_at: string
  ai_parsed: boolean
}

export interface ResponseRow {
  id: string
  request_id: string
  donor_id: string
  batch: number
  status: ResponseStatus
  notified_at: string | null
  responded_at: string | null
  eta_s: number | null
  last_location: unknown
  last_location_at: string | null
  donated_at: string | null
  confirmed_by: string | null
}

/** BloodRequestView + W8 extras (optional for other readers). */
export interface BloodRequestViewX extends BloodRequestView {
  source: string
  related_cluster_id: string | null
  merged_into: string | null
  verified_at: string | null
  fulfilled_at: string | null
  ai_parsed: boolean
  notify_batch: number
  is_standby: boolean
  compatible_donor_groups: BloodGroup[]
  /** the original text with phones redacted (requester, handling hospital, command only) */
  raw_text_masked: string | null
}

export interface HandlerOrg { org_id: string; org_name: string; org_type: string; owner_id: string; distance_m: number | null }

// ---------------------------------------------------------------- small helpers

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v)
}

function str(v: unknown, max = 4000): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export function rowPoint(row: { location: unknown }): GeoPoint | null {
  return parsePoint(row.location)
}

/** Straight-line ETA (§8.2: distance x 1.4 at urban speed). */
export function etaSeconds(distance: number): number {
  return Math.round((distance * STRAIGHT_LINE_FACTOR) / URBAN_SPEED_MPS)
}

export function kmLabel(m: number | null | undefined): string | null {
  if (m == null || !Number.isFinite(m)) return null
  return m < 1000 ? `${Math.max(100, Math.round(m / 100) * 100)} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`
}

function hospitalOf(row: { hospital_name: string | null }): string {
  return row.hospital_name?.trim() || 'the hospital'
}

function hospitalOfUr(row: { hospital_name: string | null }): string {
  return row.hospital_name?.trim() || 'ہسپتال'
}

/** 'O-, O+' style list of donor groups that can give to this recipient. */
export function groupsLabel(g: BloodGroup): string {
  return compatibleDonorGroups(g).join(', ')
}

export function toView(row: RequestRow, viewerId: string | null, o: { rawText?: boolean } = {}): BloodRequestViewX {
  const p = rowPoint(row) ?? { lat: ISLAMABAD.lat, lng: ISLAMABAD.lng }
  return {
    id: row.id,
    blood_group: row.blood_group,
    component: row.component,
    units: row.units,
    units_fulfilled: row.units_fulfilled,
    hospital_name: row.hospital_name,
    hospital_org_id: row.hospital_org_id,
    lat: p.lat,
    lng: p.lng,
    needed_by: row.needed_by,
    status: row.status,
    fraud_flags: row.fraud_flags ?? [],
    held_reason: row.held_reason,
    duplicate_count: row.duplicate_count,
    is_mine: viewerId !== null && row.requester_id === viewerId,
    contact_phone_masked: maskPhone(row.contact_phone),
    is_demo: row.is_demo,
    created_at: row.created_at,
    updated_at: row.updated_at,
    source: row.source,
    related_cluster_id: row.related_cluster_id,
    merged_into: row.merged_into,
    verified_at: row.verified_at,
    fulfilled_at: row.fulfilled_at,
    ai_parsed: row.ai_parsed,
    notify_batch: row.notify_batch,
    is_standby: row.source === 'care_coordinator',
    compatible_donor_groups: compatibleDonorGroups(row.blood_group),
    raw_text_masked: o.rawText && row.raw_text ? stripPhones(row.raw_text).slice(0, 1200) : null,
  }
}

/** 'Donor O- #3' (never a name or phone). */
export function donorLabel(group: string, n: number): string {
  return `Donor ${group} #${n}`
}

export async function loadRow(id: string): Promise<RequestRow | null> {
  const { data, error } = await adminClient().from('blood_requests').select(REQ_COLS).eq('id', id).maybeSingle()
  if (error) throw new HttpError(500, `Could not load the request: ${error.message}`, 'internal')
  return (data as unknown as RequestRow | null) ?? null
}

export async function loadResponses(requestId: string): Promise<ResponseRow[]> {
  const { data, error } = await adminClient().from('blood_donor_responses').select(RESP_COLS).eq('request_id', requestId)
    .order('notified_at', { ascending: true }).order('id', { ascending: true }) // stable 'Donor O- #n' labels
  if (error) {
    console.warn('[qatra] responses lookup failed', error.message)
    return []
  }
  return (data ?? []) as unknown as ResponseRow[]
}

/** Donor groups of the given donors (user_id -> group). */
export async function donorGroups(ids: string[]): Promise<Map<string, BloodGroup>> {
  const out = new Map<string, BloodGroup>()
  if (!ids.length) return out
  const { data } = await adminClient().from('blood_donors').select('user_id, blood_group').in('user_id', ids)
  for (const d of (data ?? []) as { user_id: string; blood_group: BloodGroup }[]) out.set(d.user_id, d.blood_group)
  return out
}

/**
 * DonorResponseView list. `withLocation`: live donor locations (hospital / command / the donor's own row only).
 * Labels are numbered in notification order per request.
 */
export async function responseViews(
  rows: ResponseRow[],
  o: { withLocation: boolean; ownDonorId?: string | null },
): Promise<DonorResponseView[]> {
  const groups = await donorGroups([...new Set(rows.map((r) => r.donor_id))])
  const counters = new Map<string, number>()
  return rows.map((r) => {
    const n = (counters.get(r.request_id) ?? 0) + 1
    counters.set(r.request_id, n)
    const group = groups.get(r.donor_id) ?? 'O-'
    const showLoc = o.withLocation || (o.ownDonorId != null && r.donor_id === o.ownDonorId)
    const p = showLoc ? parsePoint(r.last_location) : null
    return {
      id: r.id,
      request_id: r.request_id,
      status: r.status,
      donor_label: donorLabel(group, n),
      blood_group: group,
      eta_min: r.eta_s != null && ACTIVE_DONOR.has(r.status) ? Math.max(1, Math.round(r.eta_s / 60)) : null,
      lat: p?.lat ?? null,
      lng: p?.lng ?? null,
      updated_at: r.last_location_at ?? r.donated_at ?? r.responded_at ?? r.notified_at ?? new Date().toISOString(),
    }
  })
}

/** Hospitals / blood banks handling a request (verify, confirm standby, see donors arrive). */
export async function handlerOrgs(requestId: string): Promise<HandlerOrg[]> {
  const { data, error } = await adminClient().rpc('qatra_handler_orgs', { p_request: requestId })
  if (error) {
    console.warn('[qatra] handler orgs lookup failed', error.message)
    return []
  }
  return (data ?? []) as HandlerOrg[]
}

/** Push + in-app row to the owners of the handling hospitals / blood banks. Never throws. */
export async function notifyHandlers(
  row: RequestRow,
  type: 'blood_request' | 'blood_update',
  msg: BilingualMessage,
  o: { handlers?: HandlerOrg[]; alarm?: boolean; exclude?: string[] } = {},
): Promise<HandlerOrg[]> {
  const handlers = o.handlers ?? await handlerOrgs(row.id)
  const exclude = new Set(o.exclude ?? [])
  const owners = [...new Set(handlers.map((h) => h.owner_id))].filter((id) => !exclude.has(id))
  if (owners.length) {
    await notifyUsers(owners, type, msg, {
      url: `/qatra/${row.id}`,
      data: { blood_request_id: row.id, urgency: row.source === 'care_coordinator' ? 'critical' : 'high', alarm: o.alarm ? '1' : undefined },
    })
  }
  return handlers
}

/** Tell the requester (never the hospital itself when it owns a Care Coordinator standby). Never throws. */
export async function notifyRequester(row: RequestRow, msg: BilingualMessage): Promise<void> {
  if (row.source === 'care_coordinator') return
  await notifyUsers([row.requester_id], 'blood_update', msg, { url: `/qatra/${row.id}`, data: { blood_request_id: row.id } })
}

function soon(row: RequestRow): boolean {
  if (!row.needed_by) return false
  const ms = Date.parse(row.needed_by) - Date.now()
  return Number.isFinite(ms) && ms < 3 * 3600_000
}

function donorMessage(row: RequestRow, distance: number | null): BilingualMessage {
  const km = kmLabel(distance)
  const units = row.units
  if (row.source === 'care_coordinator') {
    return {
      title_en: `Urgent: ${row.blood_group} donors needed after an accident — ${hospitalOf(row)}`,
      title_ur: `فوری: حادثے کے زخمیوں کے لیے ${row.blood_group} خون — ${hospitalOfUr(row)}`,
      body_en: `The hospital confirmed a standby.${km ? ` ${km} from you.` : ''} Can you come and donate? Tap to answer.`,
      body_ur: `ہسپتال نے تصدیق کر دی ہے۔${km ? ` آپ سے ${km}۔` : ''} کیا آپ آ کر خون دے سکتے ہیں؟ جواب کے لیے ٹیپ کریں۔`,
    }
  }
  return {
    title_en: `${row.blood_group} blood needed — ${hospitalOf(row)}`,
    title_ur: `${row.blood_group} خون کی ضرورت — ${hospitalOfUr(row)}`,
    body_en: `${units} unit${units === 1 ? '' : 's'}${km ? ` · ${km} from you` : ''}. Can you donate? Tap to answer.`,
    body_ur: `${units} بوتل${km ? ` · آپ سے ${km}` : ''}۔ کیا آپ خون دے سکتے ہیں؟ جواب کے لیے ٹیپ کریں۔`,
  }
}

/**
 * Ask the next batch of the nearest eligible compatible donors (atomic SQL) and push each of them. Traced
 * (`notify_batch`, or `donors_notified` by the Care Coordinator for a standby). Never throws.
 */
export async function notifyNextBatch(row: RequestRow, o: { reason: string }): Promise<{ notified: number; batch: number | null; groups: BloodGroup[] }> {
  const t0 = Date.now()
  const standby = row.source === 'care_coordinator'
  const agent = standby ? 'care_coordinator' : 'qatra'
  const step = standby ? 'donors_notified' : 'notify_batch'
  if (row.notify_batch >= MAX_BATCHES) {
    trace({ agent, step, blood_request_id: row.id, cluster_id: row.related_cluster_id, status: 'skipped', output_summary: `stopped after ${MAX_BATCHES} batches`, public: true })
    return { notified: 0, batch: null, groups: [] }
  }
  const { data, error } = await adminClient().rpc('qatra_notify_batch', { p_request: row.id, p_limit: DONOR_BATCH_SIZE })
  if (error) {
    console.warn('[qatra] notify batch failed', error.message)
    trace({ agent, step, blood_request_id: row.id, cluster_id: row.related_cluster_id, status: 'error', output_summary: error.message, latency_ms: Date.now() - t0 })
    return { notified: 0, batch: null, groups: [] }
  }
  const donors = (data ?? []) as DonorPick[]
  const compat = groupsLabel(row.blood_group)
  // judge sessions: phones active in the last few hours are asked too (see demoActiveDonors)
  let activeExtra = 0
  if (row.is_demo && donors.length) {
    const extra = await demoActiveDonors(row, donors[0].batch_no, new Set(donors.map((d) => d.donor_user_id)))
    activeExtra = extra.length
    donors.push(...extra)
  }
  if (!donors.length) {
    trace({
      agent, step, blood_request_id: row.id, cluster_id: row.related_cluster_id, status: 'skipped', public: true,
      input_summary: `${row.blood_group} x${row.units} at ${hospitalOf(row)}; can receive from ${compat}`,
      output_summary: 'No eligible compatible donor left nearby',
      reason: 'Compatible group, available, last donation 90+ days ago, not already asked (code).',
      latency_ms: Date.now() - t0,
    })
    return { notified: 0, batch: null, groups: [] }
  }
  const alarm = standby || soon(row)
  await Promise.all(donors.map((d) => notifyUsers([d.donor_user_id], 'donor_request', donorMessage(row, d.donor_distance_m), {
    url: `/qatra/${row.id}?as=donor`,
    data: { blood_request_id: row.id, urgency: standby ? 'critical' : 'high', alarm: alarm ? '1' : undefined },
  })))
  const batch = donors[0].batch_no
  const groups = [...new Set(donors.map((d) => d.donor_group))]
  const nearest = donors.map((d) => d.donor_distance_m).filter((m): m is number => typeof m === 'number').sort((a, b) => a - b)[0]
  trace({
    agent, step, blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
    input_summary: `${row.blood_group} x${row.units} at ${hospitalOf(row)}; can receive from ${compat}`,
    output_summary: `Batch ${batch}: ${donors.length} donor${donors.length === 1 ? '' : 's'} asked (${groups.join(', ')})${nearest != null ? `, nearest ${kmLabel(nearest)}` : ''}`,
    reason: `${o.reason} Nearest first${activeExtra ? `, plus ${activeExtra} recently active demo donor${activeExtra === 1 ? '' : 's'}` : ''}; only compatible groups and donors whose last donation was 90+ days ago (code, not AI).`,
    latency_ms: Date.now() - t0,
    data: { batch, active_extra: activeExtra, donors: donors.map((d) => ({ group: d.donor_group, distance_m: d.donor_distance_m == null ? null : Math.round(d.donor_distance_m), demo: d.donor_is_demo })) },
  })
  return { notified: donors.length, batch, groups }
}

interface DonorPick { donor_user_id: string; donor_group: BloodGroup; donor_distance_m: number | null; batch_no: number; donor_is_demo: boolean }

/** A demo donor row counts as "active" when touched this recently (every Quick Access login and donor-card save). */
const DEMO_ACTIVE_WINDOW_MS = 6 * 3600_000
/** At most this many active demo donors are added to a batch. */
const DEMO_ACTIVE_MAX = 3

/**
 * Judge sessions only (row.is_demo): every Quick Access citizen is an O- demo donor at the same default point, and the
 * SQL batch breaks that distance tie by the OLDEST account, so the phone a judge is holding may never be asked. Demo
 * donors whose row was touched in the last DEMO_ACTIVE_WINDOW_MS (Quick Access login / donor card saved) are therefore
 * added to the batch (most recent first, at most DEMO_ACTIVE_MAX). The same rules as the SQL batch, in code: available,
 * compatible group (canDonate), 90-day eligibility (isEligible), not the requester, not already asked, not on the way
 * for another open request. Never throws.
 */
async function demoActiveDonors(row: RequestRow, batch: number, already: Set<string>): Promise<DonorPick[]> {
  try {
    const admin = adminClient()
    const since = new Date(Date.now() - DEMO_ACTIVE_WINDOW_MS).toISOString()
    const { data, error } = await admin.from('blood_donors').select('user_id, blood_group, last_donation_at, location')
      .eq('is_demo', true).eq('available', true).in('blood_group', compatibleDonorGroups(row.blood_group))
      .gte('updated_at', since).neq('user_id', row.requester_id)
      .order('updated_at', { ascending: false }).limit(12)
    if (error) {
      console.warn('[qatra] active demo donors lookup failed', error.message)
      return []
    }
    let cands = ((data ?? []) as { user_id: string; blood_group: string; last_donation_at: string | null; location: unknown }[])
      .filter((d) => !already.has(d.user_id) && isBloodGroup(d.blood_group) && canDonate(d.blood_group, row.blood_group) &&
        isEligible(d.last_donation_at).eligible)
    if (!cands.length) return []
    const ids = cands.map((d) => d.user_id)
    const [{ data: asked }, { data: busy }] = await Promise.all([
      admin.from('blood_donor_responses').select('donor_id').eq('request_id', row.id).in('donor_id', ids),
      admin.from('blood_donor_responses').select('donor_id, request_id').in('donor_id', ids)
        .in('status', ['accepted', 'en_route', 'arrived']).neq('request_id', row.id),
    ])
    const skip = new Set(((asked ?? []) as { donor_id: string }[]).map((a) => a.donor_id))
    const busyRows = (busy ?? []) as { donor_id: string; request_id: string }[]
    if (busyRows.length) {
      const { data: open } = await admin.from('blood_requests').select('id')
        .in('id', [...new Set(busyRows.map((b) => b.request_id))]).in('status', [...OPEN_STATUSES])
      const openIds = new Set(((open ?? []) as { id: string }[]).map((x) => x.id))
      for (const b of busyRows) if (openIds.has(b.request_id)) skip.add(b.donor_id)
    }
    cands = cands.filter((d) => !skip.has(d.user_id)).slice(0, DEMO_ACTIVE_MAX)
    if (!cands.length) return []
    const { data: ins, error: insErr } = await admin.from('blood_donor_responses')
      .upsert(cands.map((d) => ({ request_id: row.id, donor_id: d.user_id, batch })), { onConflict: 'request_id,donor_id', ignoreDuplicates: true })
      .select('donor_id')
    if (insErr) {
      console.warn('[qatra] active demo donors insert failed', insErr.message)
      return []
    }
    const added = new Set(((ins ?? []) as { donor_id: string }[]).map((x) => x.donor_id))
    const dest = rowPoint(row)
    return cands.filter((d) => added.has(d.user_id)).map((d) => {
      const p = parsePoint(d.location)
      return { donor_user_id: d.user_id, donor_group: d.blood_group as BloodGroup, donor_distance_m: p && dest ? distanceM(p, dest) : null, batch_no: batch, donor_is_demo: true }
    })
  } catch (e) {
    console.warn('[qatra] active demo donors failed', errMsg(e))
    return []
  }
}

/** Action cards for a request (Hamdard / process results): hospital informed + donors on standby. */
export function cardsFor(row: RequestRow, o: { donorsNotified: number; accepted?: number; handlers?: HandlerOrg[] }): ActionCard[] {
  const held = row.status === 'held'
  const standby = row.source === 'care_coordinator'
  const h = o.handlers?.[0]
  const name = row.hospital_name || h?.org_name || null
  const cards: ActionCard[] = []
  if (name || h) {
    const label = name ?? 'Hospital'
    cards.push({
      id: `hospital_informed:${row.id}`,
      kind: 'hospital_informed',
      org_id: row.hospital_org_id ?? h?.org_id ?? null,
      org_type: (h?.org_type as OrgType | undefined) ?? 'hospital',
      title_en: held ? `${label} — ${standby ? 'standby suggested, waiting to confirm' : 'verifying'}` : `${label} — informed`,
      title_ur: held ? `${label} — ${standby ? 'اسٹینڈ بائی تجویز، تصدیق کا انتظار' : 'تصدیق جاری'}` : `${label} — اطلاع دے دی گئی`,
      detail_en: held ? 'Donors are asked after the hospital confirms' : null,
      detail_ur: held ? 'ہسپتال کی تصدیق کے بعد ڈونرز سے پوچھا جائے گا' : null,
      eta_min: null,
      status: held ? 'pending' : 'alerted',
      is_demo: row.is_demo,
      unconfirmed: held,
      updated_at: row.updated_at,
    })
  }
  if (!held && row.status !== 'cancelled') {
    const n = o.donorsNotified
    const acc = o.accepted ?? 0
    cards.push({
      id: `donors_standby:${row.id}`,
      kind: 'donors_standby',
      org_id: null,
      org_type: null,
      title_en: row.status === 'fulfilled' ? `${row.blood_group} — fulfilled`
        : acc > 0 ? `${acc} ${row.blood_group === 'O-' ? 'O-' : 'compatible'} donor${acc === 1 ? '' : 's'} — on the way`
        : n > 0 ? `${n} ${standby ? 'O-' : 'compatible'} donor${n === 1 ? '' : 's'} — on standby`
        : 'No eligible donor nearby yet',
      title_ur: row.status === 'fulfilled' ? `${row.blood_group} — ضرورت پوری`
        : acc > 0 ? `${acc} ڈونر — راستے میں`
        : n > 0 ? `${n} ڈونرز — اسٹینڈ بائی پر`
        : 'ابھی قریب کوئی اہل ڈونر نہیں',
      detail_en: `Can receive from ${groupsLabel(row.blood_group)}`,
      detail_ur: `یہ گروپ دے سکتے ہیں: ${groupsLabel(row.blood_group)}`,
      eta_min: null,
      status: row.status === 'fulfilled' ? 'resolved' : acc > 0 ? 'en_route' : n > 0 ? 'alerted' : 'pending',
      is_demo: row.is_demo,
      unconfirmed: false,
      updated_at: row.updated_at,
    })
  }
  return cards
}

/** Care Coordinator cards for an accident cluster (for Hamdard / dashboards): the O- standby, if any. */
export async function careCardsForCluster(clusterId: string): Promise<ActionCard[]> {
  if (!isUuid(clusterId)) return []
  try {
    const { data } = await adminClient().from('blood_requests').select(REQ_COLS)
      .eq('related_cluster_id', clusterId).eq('source', 'care_coordinator').limit(1).maybeSingle()
    const row = data as unknown as RequestRow | null
    if (!row) return []
    const resp = await loadResponses(row.id)
    return cardsFor(row, { donorsNotified: resp.length, accepted: resp.filter((r) => ACTIVE_DONOR.has(r.status)).length })
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- voice notes

/** Transcribe a voice note from the caller's own folder of the private report-audio bucket. */
export async function transcribeOwnAudio(userId: string, path: string, uiLang: 'ur' | 'en' = 'ur'): Promise<{ text: string; model: string; ms: number }> {
  const p = str(path, 400)
  if (!p || p.includes('..') || p.startsWith('/') || p.includes('\\')) throw new HttpError(400, 'Invalid audio_path', 'bad_request')
  if (!p.startsWith(`${userId}/`)) throw new HttpError(403, 'audio_path must be inside your own folder', 'forbidden')
  const t0 = Date.now()
  const { data: blob, error } = await adminClient().storage.from('report-audio').download(p)
  if (error || !blob) throw new HttpError(404, 'Voice note not found', 'not_found')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (!bytes.byteLength) throw new HttpError(422, 'The voice note is empty', 'no_speech')
  if (bytes.byteLength > MAX_AUDIO_BYTES) throw new HttpError(413, 'The voice note is too long', 'bad_request')
  const ext = p.split('.').pop()?.toLowerCase() ?? ''
  const mime = blob.type && blob.type !== 'application/octet-stream' ? blob.type
    : ext === 'm4a' || ext === 'mp4' ? 'audio/mp4' : ext === 'ogg' ? 'audio/ogg' : ext === 'mp3' ? 'audio/mpeg' : 'audio/webm'
  const r = await transcribe(bytes, mime, uiLang === 'en' ? 'auto' : 'ur', { timeoutMs: 15_000 })
  return { text: r.text.trim(), model: r.meta.model, ms: Date.now() - t0 }
}

// ---------------------------------------------------------------- hospital resolution

interface OrgHit { id: string; name: string; org_type: string; owner_id: string; point: GeoPoint | null; is_demo: boolean }

interface OrgRow {
  id: string; name: string; org_type: string; owner_id: string; center: unknown; is_demo: boolean | null
  expires_at: string | null; receives_all_demo_alerts: boolean | null
}

async function hospitalOrgs(): Promise<OrgRow[]> {
  const { data, error } = await adminClient().from('organizations')
    .select('id, name, org_type, owner_id, center, is_demo, expires_at, receives_all_demo_alerts')
    .eq('approved', true).in('org_type', ['hospital', 'blood_bank']).limit(500)
  if (error) {
    console.warn('[qatra] hospital orgs lookup failed', error.message)
    return []
  }
  const now = Date.now()
  return ((data ?? []) as OrgRow[]).filter((o) => !o.expires_at || Date.parse(o.expires_at) > now)
}

function toHit(o: OrgRow): OrgHit {
  return { id: o.id, name: o.name, org_type: o.org_type, owner_id: o.owner_id, point: parsePoint(o.center), is_demo: Boolean(o.is_demo) }
}

/** A registered, approved hospital / blood bank whose name matches what was said ("PIMS" -> "PIMS Hospital (Demo)"). */
export async function matchHospitalOrg(name: string, near: GeoPoint | null, demo: boolean): Promise<OrgHit | null> {
  const target = normHospitalName(name)
  const known = knownHospitalIn(name)
  if (target.length < 3 && !known) return null
  const orgs = await hospitalOrgs()
  const hits = orgs.filter((o) => {
    const n = normHospitalName(o.name)
    if (known && knownHospitalIn(o.name) === known) return true
    return n.length >= 3 && target.length >= 3 && (n.includes(target) || target.includes(n))
  }).map(toHit)
  if (!hits.length) return null
  const d = (h: OrgHit) => (near && h.point ? distanceM(near, h.point) : 1e9)
  hits.sort((a, b) =>
    Number(b.org_type === 'hospital') - Number(a.org_type === 'hospital') ||
    (demo ? Number(b.is_demo) - Number(a.is_demo) : Number(a.is_demo) - Number(b.is_demo)) ||
    d(a) - d(b))
  // a non-demo request never lands on a far-away demo unit
  const best = hits[0]
  if (!demo && near && best.point && distanceM(near, best.point) > 60_000) return null
  return best
}

async function orgById(id: string): Promise<OrgHit | null> {
  const { data } = await adminClient().from('organizations')
    .select('id, name, org_type, owner_id, center, is_demo, expires_at, receives_all_demo_alerts, approved')
    .eq('id', id).maybeSingle()
  const o = data as (OrgRow & { approved: boolean }) | null
  if (!o || !o.approved || !['hospital', 'blood_bank'].includes(String(o.org_type))) return null
  if (o.expires_at && Date.parse(o.expires_at) <= Date.now()) return null
  return toHit(o)
}

/** The caller's own approved hospital / blood bank (auto-verified requests). */
async function ownHospitalOrg(userId: string): Promise<OrgHit | null> {
  const { data } = await adminClient().from('organizations')
    .select('id, name, org_type, owner_id, center, is_demo, expires_at, receives_all_demo_alerts')
    .eq('owner_id', userId).eq('approved', true).in('org_type', ['hospital', 'blood_bank']).limit(5)
  const rows = ((data ?? []) as OrgRow[]).filter((o) => !o.expires_at || Date.parse(o.expires_at) > Date.now())
  rows.sort((a, b) => Number(b.org_type === 'hospital') - Number(a.org_type === 'hospital'))
  return rows[0] ? toHit(rows[0]) : null
}

async function withBudget<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms) })])
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ---------------------------------------------------------------- create

function cleanClientId(v: unknown): string {
  const s = str(v, 120)
  if (!s || !/^[\w:.-]{4,120}$/.test(s)) throw new HttpError(400, 'client_id is required (4-120 chars: letters, digits, : . _ -)', 'bad_request')
  return s
}

function normText(s: string | null | undefined): string {
  return String(s ?? '').toLowerCase().replace(/(?:\+|00)?\d[\d\s-]{8,}\d/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 600)
}

async function callerProfile(userId: string): Promise<{ is_demo: boolean; location_mode: string | null; role: string | null }> {
  const { data } = await adminClient().from('profiles').select('is_demo, location_mode, role').eq('id', userId).maybeSingle()
  const p = data as { is_demo?: boolean; location_mode?: string | null; role?: string | null } | null
  return { is_demo: Boolean(p?.is_demo), location_mode: p?.location_mode ?? null, role: p?.role ?? null }
}

async function countResponses(requestId: string): Promise<{ total: number; active: number }> {
  const rows = await loadResponses(requestId)
  return { total: rows.length, active: rows.filter((r) => ACTIVE_DONOR.has(r.status)).length }
}

async function replay(row: RequestRow, userId: string): Promise<QatraCreateResult> {
  const target = row.merged_into ? (await loadRow(row.merged_into)) ?? row : row
  const c = await countResponses(target.id)
  return {
    request: toView(target, userId, { rawText: target.requester_id === userId }),
    merged_into: row.merged_into,
    held: target.status === 'held',
    fraud_flags: target.fraud_flags ?? [],
    missing: [],
    compatible_donor_groups: compatibleDonorGroups(target.blood_group),
    donors_notified: c.total,
    actions: cardsFor(target, { donorsNotified: c.total, accepted: c.active }),
  }
}

const HOLD_REASON_TEXT: Record<string, { en: string; ur: string }> = {
  money_request: { en: 'money was asked for', ur: 'پیسوں کا مطالبہ' },
  no_hospital: { en: 'no hospital named', ur: 'ہسپتال کا نام نہیں' },
}

function holdText(flags: string[], lang: 'en' | 'ur'): string {
  return flags.filter((f) => (HOLD_FLAGS as string[]).includes(f)).map((f) => HOLD_REASON_TEXT[f]?.[lang] ?? f).join(lang === 'en' ? ', ' : '، ')
}

/**
 * Create a blood request (docs/CONTRACT-PUKAAR.md §4.2). Idempotent on (userId, input.client_id).
 * Throws HttpError 400 {missing:['blood_group']} when no blood group can be read; never fails because of AI.
 */
export async function createBloodRequest(userId: string, input: QatraCreateInput): Promise<QatraCreateResult> {
  const t0 = Date.now()
  const admin = adminClient()
  if (!isUuid(userId)) throw new HttpError(401, 'Sign in required', 'unauthorized')
  const clientId = cleanClientId(input?.client_id)
  const source: QatraCreateInput['source'] = (['voice', 'whatsapp_forward', 'form', 'hamdard', 'care_coordinator'] as const)
    .find((s) => s === input.source) ?? 'form'

  // 1. idempotent replay (same draft retried, offline replay, Hamdard re-calling the tool)
  {
    const { data } = await admin.from('blood_requests').select(REQ_COLS).eq('requester_id', userId).eq('client_id', clientId).maybeSingle()
    if (data) return await replay(data as unknown as RequestRow, userId)
  }

  // 2. abuse guard: every request pushes real donors
  {
    const since = new Date(Date.now() - 3600_000).toISOString()
    const { count } = await admin.from('blood_requests').select('id', { count: 'exact', head: true })
      .eq('requester_id', userId).gte('created_at', since)
    if ((count ?? 0) >= CREATE_LIMIT_PER_HOUR) throw new HttpError(429, 'Too many blood requests in the last hour', 'rate_limited')
  }

  // 3. text: typed / pasted / Hamdard, or a voice note
  let rawText = str(input.raw_text, 4000)
  let sttModel: string | null = null
  if (!rawText && input.audio_path) {
    try {
      const r = await transcribeOwnAudio(userId, input.audio_path)
      rawText = r.text
      sttModel = r.model
    } catch (e) {
      if (e instanceof HttpError && e.status < 500 && e.code !== 'no_speech') throw e
      console.warn('[qatra] transcription failed', errMsg(e))
    }
  }

  // 4. parse what was not given explicitly (code first, AI only for the gaps)
  const explicitGroup = isBloodGroup(input.blood_group) ? input.blood_group : null
  const needParse = Boolean(rawText) && (!explicitGroup || !input.hospital_name && !input.hospital_org_id || !input.units)
  const parsed: ParsedBlood | null = needParse
    ? await parseBloodRequest(rawText, { useAi: source === 'whatsapp_forward' || source === 'voice' || source === 'hamdard' })
    : null

  const bloodGroup = explicitGroup ?? parsed?.blood_group ?? null
  if (!bloodGroup) {
    throw new HttpError(400, 'Which blood group is needed?', 'bad_request', {
      missing: ['blood_group'],
      message_en: 'Please choose the blood group.',
      message_ur: 'براہ کرم بلڈ گروپ منتخب کریں۔',
    })
  }
  const unitsRaw = Number(input.units ?? parsed?.units ?? 1)
  const units = Number.isFinite(unitsRaw) ? Math.min(20, Math.max(1, Math.round(unitsRaw))) : 1
  const component: BloodComponent = COMPONENTS.find((c) => c === input.component) ?? parsed?.component ?? 'whole_blood'
  const phone = normalizePkPhone(str(input.contact_phone, 40)) ?? parsePhone(rawText) ?? null

  let neededBy: string | null = null
  if (input.needed_by && Number.isFinite(Date.parse(input.needed_by))) {
    const ms = Date.parse(input.needed_by)
    if (ms > Date.now() - 3600_000 && ms < Date.now() + 14 * 86_400_000) neededBy = new Date(ms).toISOString()
  }
  if (!neededBy) neededBy = neededByIso(str(input.needed_by_text, 80)) ?? parsed?.needed_by ?? null

  // 5. who is asking (judge session §8.3, hospital staff = auto-verified)
  const prof = await callerProfile(userId)
  const isDemo = DEMO_BROADCAST && (prof.is_demo || prof.location_mode != null)
  const ownOrg = source === 'care_coordinator' ? null : await ownHospitalOrg(userId)

  // 6. hospital + where donors should go
  const clientPoint = isValidLatLng(input.lat, input.lng) ? { lat: input.lat as number, lng: input.lng as number } : null
  let hospitalName = str(input.hospital_name, 160) || parsed?.hospital_name || null
  let org: OrgHit | null = null
  if (isUuid(input.hospital_org_id)) org = await orgById(input.hospital_org_id)
  if (!org && !hospitalName && ownOrg) org = ownOrg
  if (!org && hospitalName) org = await matchHospitalOrg(hospitalName, clientPoint, isDemo)
  if (org) hospitalName = org.name
  let point: GeoPoint | null = org?.point ?? null
  let pointSource = org ? 'org' : 'none'
  if (!point && hospitalName) {
    const g = await withBudget(geocode(hospitalName, { bias: clientPoint ?? undefined }), GEOCODE_BUDGET_MS)
    if (g) { point = { lat: g.lat, lng: g.lng }; pointSource = 'geocoded' }
    else {
      const k = knownHospitalIn(hospitalName)
      if (k?.lat != null && k.lng != null) { point = { lat: k.lat, lng: k.lng }; pointSource = 'known' }
    }
  }
  if (!point && clientPoint) { point = clientPoint; pointSource = 'client' }
  if (!point) { point = { lat: ISLAMABAD.lat, lng: ISLAMABAD.lng }; pointSource = 'default' }

  // 7. fraud flags (code) -> held until a hospital / blood bank verifies
  const flags = source === 'care_coordinator' ? [] : fraudFlags({ rawText, hospital: hospitalName })
  const autoVerified = Boolean(ownOrg)
  const held = source === 'care_coordinator' || (!autoVerified && shouldHold(flags))
  const heldReason = source === 'care_coordinator' ? 'standby_pending_hospital'
    : held ? flags.filter((f) => (HOLD_FLAGS as string[]).includes(f)).join(',') : null

  // 8. optional links (never trusted blindly)
  let relatedCluster: string | null = null
  if (isUuid(input.related_cluster_id)) {
    const { data } = await admin.from('clusters').select('id').eq('id', input.related_cluster_id).maybeSingle()
    relatedCluster = (data as { id: string } | null)?.id ?? null
  }
  let conversationId: string | null = null
  if (isUuid(input.conversation_id)) {
    const { data } = await admin.from('conversations').select('id, user_id').eq('id', input.conversation_id).maybeSingle()
    const c = data as { id: string; user_id: string } | null
    conversationId = c && c.user_id === userId ? c.id : null
  }

  // 9. duplicate forwards: same group + hospital + phone within 48 h (or the same text) -> merge
  const hash = dedupeHash({ bloodGroup, hospital: hospitalName, phone })
  let original: RequestRow | null = null
  if (source !== 'care_coordinator') {
    const since = new Date(Date.now() - MERGE_WINDOW_H * 3600_000).toISOString()
    const { data } = await admin.from('blood_requests').select(REQ_COLS)
      .eq('dedupe_hash', hash).is('merged_into', null).gte('created_at', since)
      .in('status', ['held', 'open', 'matching', 'donor_en_route']).neq('source', 'care_coordinator')
      .order('created_at', { ascending: true }).limit(5)
    const key = normText(rawText)
    original = ((data ?? []) as unknown as RequestRow[]).find((d) => Boolean(phone) || (key.length > 10 && normText(d.raw_text) === key)) ?? null
  }

  const baseRow = {
    requester_id: userId,
    source,
    raw_text: rawText || null,
    blood_group: bloodGroup,
    component,
    units,
    hospital_name: hospitalName ? hospitalName.slice(0, 160) : null,
    hospital_org_id: org?.id ?? null,
    location: pointWkt(point.lat, point.lng),
    needed_by: neededBy,
    contact_phone: phone,
    fraud_flags: flags,
    dedupe_hash: hash,
    related_cluster_id: relatedCluster,
    conversation_id: conversationId,
    client_id: clientId,
    is_demo: isDemo,
    ai_parsed: Boolean(parsed && parsed.ai_fields.length),
  }

  const missing = [
    ...(units === 1 && !input.units && !parsed?.units ? ['units'] : []),
    ...(!hospitalName ? ['hospital'] : []),
    ...(!neededBy ? ['needed_by'] : []),
  ]

  // fields the client already had parsed (qatra `parse`, then confirmed by the requester) -> still traced
  const aiFieldsRaw = (input as unknown as { ai_fields?: unknown }).ai_fields
  const clientAiFields = Array.isArray(aiFieldsRaw)
    ? aiFieldsRaw.filter((f): f is string => typeof f === 'string').slice(0, 8)
    : []
  // the parse step is traced once the row exists, so it carries blood_request_id ("Why this?" on the request)
  let parseTrace: TraceInput | null = null
  if (!parsed && rawText && (source === 'whatsapp_forward' || source === 'voice')) {
    parseTrace = {
      agent: 'qatra', step: 'parse', public: true, cluster_id: relatedCluster, conversation_id: conversationId,
      input_summary: `${source === 'voice' ? 'voice note' : 'WhatsApp forward'}: ${rawText.slice(0, 160)}`,
      output_summary: `group ${bloodGroup}, ${units} unit(s), ${hospitalName ?? 'no hospital'}`,
      reason: clientAiFields.length
        ? `AI-assessed fields (${clientAiFields.join(', ')}) checked and confirmed by the requester.`
        : 'Fields read by code and confirmed by the requester.',
      data: { ai_fields: clientAiFields, point_source: pointSource },
    }
  }
  if (clientAiFields.length) baseRow.ai_parsed = true

  if (parsed) {
    parseTrace = {
      agent: 'qatra', step: 'parse', public: true, latency_ms: parsed.ms, model: parsed.model ?? sttModel,
      cluster_id: relatedCluster, conversation_id: conversationId,
      status: parsed.ai_status === 'quota' || parsed.ai_status === 'failed' ? 'fallback' : 'ok',
      input_summary: `${source === 'whatsapp_forward' ? 'WhatsApp forward' : source === 'voice' ? 'voice note' : source}: ${rawText.slice(0, 160)}`,
      output_summary: `group ${bloodGroup}, ${units} unit(s), ${hospitalName ?? 'no hospital'}${neededBy ? `, needed by ${neededBy}` : ''}`,
      reason: parsed.ai_fields.length
        ? `AI-assessed fields: ${parsed.ai_fields.join(', ')}; the rest read by code.`
        : 'All fields read by code (no AI needed).',
      data: { ai_fields: parsed.ai_fields, ai_status: parsed.ai_status, point_source: pointSource },
    }
  }

  // ---- merge into the first request
  if (original) {
    const { data: ins, error } = await admin.from('blood_requests').insert({
      ...baseRow,
      status: original.status === 'held' ? 'held' : 'open',
      held_reason: 'merged_duplicate',
      merged_into: original.id,
    }).select(REQ_COLS).single()
    if (error) {
      if (error.code === '23505') {
        const { data } = await admin.from('blood_requests').select(REQ_COLS).eq('requester_id', userId).eq('client_id', clientId).maybeSingle()
        if (data) return await replay(data as unknown as RequestRow, userId)
      }
      throw new HttpError(500, `Could not save the request: ${error.message}`, 'internal')
    }
    if (parseTrace) trace({ ...parseTrace, blood_request_id: (ins as unknown as RequestRow).id })
    const { data: n } = await admin.rpc('qatra_bump_duplicate', { p_original: original.id, p_flags: [...new Set([...flags, 'duplicate_forward'])] })
    const fresh = (await loadRow(original.id)) ?? original
    trace({
      agent: 'qatra', step: 'merge_duplicate', blood_request_id: original.id, cluster_id: original.related_cluster_id, public: true,
      latency_ms: Date.now() - t0,
      input_summary: `${source} for ${bloodGroup} at ${hospitalName ?? 'unknown hospital'}`,
      output_summary: `Merged into the first request (now ${typeof n === 'number' ? n : fresh.duplicate_count} copies)`,
      reason: 'Same blood group, hospital and contact within 48 h: one request, so donors are not asked twice.',
      data: { merged_request_id: (ins as unknown as RequestRow).id },
    })
    const c = await countResponses(fresh.id)
    return {
      request: toView(fresh, userId, { rawText: fresh.requester_id === userId }),
      merged_into: fresh.id,
      held: fresh.status === 'held',
      fraud_flags: fresh.fraud_flags ?? [],
      missing,
      compatible_donor_groups: compatibleDonorGroups(bloodGroup),
      donors_notified: c.total,
      actions: cardsFor(fresh, { donorsNotified: c.total, accepted: c.active }),
    }
  }

  // ---- new request
  const { data: ins, error } = await admin.from('blood_requests').insert({
    ...baseRow,
    status: held ? 'held' : 'open',
    held_reason: heldReason,
    verified_at: autoVerified ? new Date().toISOString() : null,
    verified_by: autoVerified ? userId : null,
  }).select(REQ_COLS).single()
  if (error) {
    if (error.code === '23505') {
      const { data } = await admin.from('blood_requests').select(REQ_COLS).eq('requester_id', userId).eq('client_id', clientId).maybeSingle()
      if (data) return await replay(data as unknown as RequestRow, userId)
    }
    throw new HttpError(500, `Could not save the request: ${error.message}`, 'internal')
  }
  let row = ins as unknown as RequestRow
  if (parseTrace) trace({ ...parseTrace, blood_request_id: row.id, cluster_id: row.related_cluster_id })

  if (flags.length) {
    trace({
      agent: 'qatra', step: 'fraud_flag', blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
      input_summary: `${bloodGroup} x${units} at ${hospitalName ?? 'no hospital named'}`,
      output_summary: `Flags: ${flags.join(', ')}`,
      reason: 'Deterministic checks (money asked, no hospital, phone only, pressure to share, forwarded) — code, not AI.',
      data: { flags },
    })
  }
  if (held && source !== 'care_coordinator') {
    trace({
      agent: 'qatra', step: 'hold', blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
      output_summary: `Held until a hospital or blood bank verifies (${holdText(flags, 'en')})`,
      reason: 'Requests that ask for money or name no hospital are not sent to donors until verified.',
    })
  }
  if (autoVerified) {
    trace({
      agent: 'qatra', step: 'verify', blood_request_id: row.id, public: true,
      output_summary: `Created by ${ownOrg?.name ?? 'a hospital'} — verified`, reason: 'The requester is the hospital / blood bank itself.',
    })
  }

  // 10. donors (when not held) + the hospitals that handle it
  let donorsNotified = 0
  if (!held) {
    const b = await notifyNextBatch(row, { reason: autoVerified ? 'Hospital request.' : 'No fraud signals.' })
    donorsNotified = b.notified
    row = (await loadRow(row.id)) ?? row
  }
  const handlers = await handlerOrgs(row.id)
  const msg: BilingualMessage = held
    ? {
      title_en: `Verify blood request: ${bloodGroup} x${units}`,
      title_ur: `خون کی درخواست کی تصدیق کریں: ${bloodGroup} × ${units}`,
      body_en: `Held (${holdText(flags, 'en') || 'needs a check'}). Donors are asked only after you verify.`,
      body_ur: `روکی گئی ہے (${holdText(flags, 'ur') || 'جانچ ضروری'})۔ آپ کی تصدیق کے بعد ہی ڈونرز سے پوچھا جائے گا۔`,
    }
    : {
      title_en: `New blood request: ${bloodGroup} x${units}${hospitalName ? ` — ${hospitalName}` : ''}`,
      title_ur: `خون کی نئی درخواست: ${bloodGroup} × ${units}${hospitalName ? ` — ${hospitalName}` : ''}`,
      body_en: donorsNotified ? `${donorsNotified} compatible donors asked. You will see them arrive.` : 'No eligible donor nearby yet.',
      body_ur: donorsNotified ? `${donorsNotified} ڈونرز سے پوچھا گیا۔ آنے والے ڈونرز آپ کو نظر آئیں گے۔` : 'ابھی قریب کوئی اہل ڈونر نہیں۔',
    }
  await notifyHandlers(row, 'blood_request', msg, { handlers, exclude: [userId] })

  return {
    request: toView(row, userId, { rawText: true }),
    merged_into: null,
    held,
    fraud_flags: flags,
    missing,
    compatible_donor_groups: compatibleDonorGroups(bloodGroup),
    donors_notified: donorsNotified,
    actions: cardsFor(row, { donorsNotified, handlers }),
  }
}

// ---------------------------------------------------------------- lazy upkeep (on reads)

/**
 * Keep a request moving without a cron: expire stale ones, and ask the next batch when nobody in the last batch said
 * yes within BATCH_WAIT_MS (or all of them declined). Cheap when nothing is due. Never throws.
 */
export async function upkeep(row: RequestRow): Promise<boolean> {
  try {
    if (row.merged_into) return false
    const now = Date.now()
    const created = Date.parse(row.created_at)
    const neededBy = row.needed_by ? Date.parse(row.needed_by) : null
    if (['held', 'open', 'matching'].includes(row.status) &&
      ((neededBy !== null && neededBy < now - 6 * 3600_000) || now - created > 72 * 3600_000)) {
      await adminClient().from('blood_requests').update({ status: 'expired' }).eq('id', row.id).in('status', ['held', 'open', 'matching'])
      return true
    }
    if (!OPEN_STATUSES.has(row.status) || row.units_fulfilled >= row.units) return false
    const resp = await loadResponses(row.id)
    if (resp.some((r) => ACTIVE_DONOR.has(r.status))) return false
    if (row.notify_batch === 0) {
      // nobody was available at creation: retry at most every 2 minutes
      if (now - Date.parse(row.updated_at) < 120_000) return false
      const b = await notifyNextBatch(row, { reason: 'Retry: new donors may be available.' })
      if (!b.notified) await adminClient().from('blood_requests').update({ updated_at: new Date().toISOString() }).eq('id', row.id)
      return b.notified > 0
    }
    const last = resp.filter((r) => r.batch === row.notify_batch)
    const allDeclined = last.length > 0 && last.every((r) => r.status === 'declined' || r.status === 'cancelled')
    const lastAt = Math.max(0, ...last.map((r) => Date.parse(r.notified_at ?? '') || 0))
    if (allDeclined || (lastAt > 0 && now - lastAt > BATCH_WAIT_MS)) {
      const b = await notifyNextBatch(row, { reason: allDeclined ? 'Everyone in the last batch declined.' : 'No answer within 3 minutes.' })
      return b.notified > 0
    }
    return false
  } catch (e) {
    console.warn('[qatra] upkeep failed', errMsg(e))
    return false
  }
}

// ---------------------------------------------------------------- Care Coordinator standby (P2-coord)

/**
 * Ask the W8 standby path (SQL qatra_care_coordinator_check) for this cluster's suggested O- standby: an accident
 * that is dispatched and whose facts say heavy bleeding / unconscious gets ONE held request at the nearest capable
 * hospital (an already-alerted hospital first); donors are asked only after that hospital confirms (qatra `verify`).
 * Idempotent. Returns the request row (or null when no standby applies / on error). Never throws.
 */
export async function ensureCareStandby(clusterId: string): Promise<RequestRow | null> {
  if (!isUuid(clusterId)) return null
  try {
    const admin = adminClient()
    const { data: id, error } = await admin.rpc('qatra_care_coordinator_check', { p_cluster: clusterId })
    if (error) {
      console.warn('[qatra] care standby check failed', error.message)
      return null
    }
    if (typeof id !== 'string' || !isUuid(id)) return null
    return await loadRow(id)
  } catch (e) {
    console.warn('[qatra] care standby check threw', errMsg(e))
    return null
  }
}
