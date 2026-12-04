// Dispatch & Resources agent (docs/CONTRACT-PUKAAR.md §5.6, §5.8, §8.2, §8.3). Owner: W4. SAFETY-CRITICAL CODE, NO AI.
//   dispatchCluster()  find_responders_v2 (fallback find_responders + a TS demo broadcast) -> order by the §8.2 type
//                      preference, then distance -> at most ROUTE_MAX_ORGS (3), one per org type first, plus judge-session
//                      demo-broadcast units -> my_location with nobody near: ensure_offset_demo_units, retry once ->
//                      assignments with reason / ETA (straight line x 1.4 at 30 km/h) / score -> alerts (alarm flag for
//                      high / critical) -> trace pick_units + alert_sent (public) with every candidate and why.
//   actionCardsFor()   assignments -> ActionCard[] (§5.8 status rules; dispatch-first clusters are "Unconfirmed").
//   escalateOverdue()  assignments not acknowledged within ackTimeoutS (60 s critical/high, 5 min medium, 10 min
//                      low/food) or declined -> alert the next unit (escalation_level + 1), tell Command + reporters,
//                      trace escalate; at MAX_ESCALATION_LEVEL or with no next unit -> trace no_unit + Command alert.
//                      Idempotent: each assignment escalates once (escalated_at is claimed atomically).
// Phase 2 (P2-coord, spec §8): score = suitability (type rank x capability needs) x availability (open alerts,
//   acknowledged load) x road ETA (OSRM via ../osrm.ts, straight-line fallback) -> trace score_units with every factor;
//   conflict flags (one unit holding 2 critical alerts, no free unit in the area) -> trace conflict + command_flags;
//   then the Care Coordinator (./careCoordinator.ts) adds cross-module units (1122 + capable hospital + O- standby,
//   flood: 1122 + water + NGO). Dispatch-first and the find_responders_v2 / find_responders fallbacks are unchanged.
import type { ActionCard, ActionKind, ActionStatus, Category, LocationMode, OrgType, Urgency } from '../contract.ts'
import {
  ackTimeoutS, CAPABILITY_LABEL, type CapabilityNeed, capabilityNeeds, DOUBLE_CRITICAL_AT, ESCALATION_MAX_AGE_S, ETA_HALF_MIN,
  FREE_UNIT_MIN_AVAILABILITY, LOAD_WINDOW_S, MAX_ESCALATION_LEVEL, ORG_TYPE_PREFERENCE, ROUTE_MAX_ORGS, straightLineEtaS, unitScore,
} from '../dispatchRules.ts'
import { distanceM, type GeoPoint, parsePoint } from '../geocode.ts'
import { background } from '../http.ts'
import { type BilingualMessage, categoryLabel, type NotificationType, notifyReporters, notifyUsers, urgencyLabel } from '../notify.ts'
import { type EtaSource, etasTo } from '../osrm.ts'
import { careCardsForCluster } from '../qatraCore.ts'
import { adminClient } from '../supabase.ts'
import { trace } from '../trace.ts'
import type { RoutedOrg } from '../types.ts'
import { type AddedUnit, careApplies, type CareDeps, runCareCoordinator } from './careCoordinator.ts'

export interface DispatchOptions {
  reason: 'dispatch_first' | 'verified' | 'food' | 'escalation' | 'manual'
  demo: boolean
  reportId?: string | null
  lat?: number
  lng?: number
  locationMode?: LocationMode | null
}

export interface EscalationResult { cluster_id: string; from_org_id: string; to_org_id: string | null; to_org_name?: string | null; level: number }

/** One responder candidate (find_responders_v2 row). */
export interface Candidate {
  org_id: string
  org_name: string
  org_type: OrgType
  owner_id: string
  distance_m: number
  capabilities: string[]
  is_demo: boolean
  via_demo_broadcast: boolean
}

interface Picked extends Candidate {
  rank: number
  eta_s: number | null
  eta_source: EtaSource | null
  score: number
  reason_en: string
  reason_ur: string
  breakdown: ScoreBreakdown
}

/** Every factor of one unit's score (written to agent_trace score_units). */
export interface ScoreBreakdown {
  suitability: number
  availability: number
  eta_factor: number
  score: number
  eta_s: number | null
  eta_source: EtaSource | null
  road_distance_m: number | null
  has: string[]
  missing: string[]
  open_alerts: number
  acked_load: number
  critical_open: number
}

interface UnitLoad { open: number; acked: number; critical: number; critical_clusters: string[] }

/** What scoring needs beyond the candidate rows: capability needs, unit load, road ETAs. */
export interface ScoringContext {
  needs: CapabilityNeed[]
  load: Map<string, UnitLoad>
  eta: Map<string, { eta_s: number; distance_m: number; source: EtaSource }>
  osrm_ms: number | null
}

const EMPTY_SCORING: ScoringContext = { needs: [], load: new Map(), eta: new Map(), osrm_ms: null }
const SCORING_BUDGET_MS = 4000
const DISPATCH_FIRST_SCORING_MS = 1500
const FAR_DEMO_M = 50_000

interface ClusterRow {
  id: string
  category: Category
  urgency: Urgency
  status: string
  title_en: string | null
  title_ur: string | null
  summary_en: string | null
  summary_ur: string | null
  centroid: unknown
  primary_report_id: string | null
  report_count: number | null
  confidence: number | null
  food_servings: number | null
  food_type: string | null
  safe_until: string | null
  routed_at: string | null
  is_private: boolean | null
  sos_session_id: string | null
  is_demo?: boolean | null
  dispatched_first?: boolean | null
  first_alerted_at?: string | null
  attributes?: Record<string, { value_en?: string; label_en?: string; severity?: string }> | null
}

const MAX_DEMO_BROADCAST = 6
const HIGH = new Set<Urgency>(['high', 'critical'])

const TYPE_LABEL: Record<string, { en: string; ur: string }> = {
  rescue_1122: { en: 'Rescue 1122 unit', ur: 'ریسکیو 1122 یونٹ' },
  fire: { en: 'fire station', ur: 'فائر اسٹیشن' },
  police: { en: 'police unit', ur: 'پولیس یونٹ' },
  hospital: { en: 'hospital', ur: 'ہسپتال' },
  blood_bank: { en: 'blood bank', ur: 'بلڈ بینک' },
  pharmacy: { en: 'pharmacy', ur: 'فارمیسی' },
  food_bank: { en: 'food bank', ur: 'فوڈ بینک' },
  shelter: { en: 'shelter', ur: 'شیلٹر' },
  health_ngo: { en: 'health NGO', ur: 'صحت کی تنظیم' },
  water: { en: 'water authority', ur: 'واٹر اتھارٹی' },
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function km(m: number | null | undefined): { en: string; ur: string } {
  if (m == null || !Number.isFinite(m)) return { en: '', ur: '' }
  return m < 1000
    ? { en: `${Math.round(m)} m`, ur: `${Math.round(m)} میٹر` }
    : { en: `${(m / 1000).toFixed(1)} km`, ur: `${(m / 1000).toFixed(1)} کلومیٹر` }
}

function isMissingFn(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST202' || e.code === '42883' || /could not find the function|does not exist/i.test(e.message ?? '')))
}

function isMissingColumn(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST204' || e.code === '42703' || /column .* does not exist|could not find the .* column/i.test(e.message ?? '')))
}

async function loadCluster(clusterId: string): Promise<ClusterRow | null> {
  const { data, error } = await adminClient().from('clusters').select('*').eq('id', clusterId).maybeSingle()
  if (error) {
    console.warn('[dispatch] cluster lookup failed', error.message)
    return null
  }
  return (data ?? null) as ClusterRow | null
}

// ===================================================================================================== candidates

/** Responders for a point (§8.3): geographic first, then judge-session demo broadcast. Never throws. */
export async function findCandidates(lat: number, lng: number, category: Category, demo: boolean, limit = 10): Promise<Candidate[]> {
  const admin = adminClient()
  try {
    const { data, error } = await admin.rpc('find_responders_v2', {
      p_lat: lat, p_lng: lng, p_category: category, p_limit: limit, p_demo: demo, p_capability: null,
    })
    if (!error) {
      return ((data ?? []) as Candidate[]).map((c) => ({
        ...c,
        distance_m: Number(c.distance_m ?? 0),
        capabilities: Array.isArray(c.capabilities) ? c.capabilities : [],
        is_demo: Boolean(c.is_demo),
        via_demo_broadcast: Boolean(c.via_demo_broadcast),
      }))
    }
    if (!isMissingFn(error)) console.warn('[dispatch] find_responders_v2 failed, falling back', error.message)
  } catch (e) {
    console.warn('[dispatch] find_responders_v2 threw, falling back', errMsg(e))
  }
  // ---- fallback: the original RPC + a TS demo broadcast over organizations.receives_all_demo_alerts
  const out: Candidate[] = []
  try {
    const { data, error } = await admin.rpc('find_responders', { p_lat: lat, p_lng: lng, p_category: category, p_limit: limit })
    if (error) console.error('[dispatch] find_responders failed', error.message)
    for (const r of (data ?? []) as { org_id: string; org_name: string; org_type: OrgType; owner_id: string; distance_m: number }[]) {
      out.push({ ...r, distance_m: Number(r.distance_m ?? 0), capabilities: [], is_demo: false, via_demo_broadcast: false })
    }
  } catch (e) {
    console.error('[dispatch] find_responders threw', errMsg(e))
  }
  if (demo) {
    try {
      const { data, error } = await admin.from('organizations')
        .select('id, name, org_type, owner_id, center, capabilities, is_demo, expires_at, available')
        .eq('approved', true).eq('receives_all_demo_alerts', true).contains('categories', [category]).limit(20)
      if (!error) {
        const owners = new Set(out.map((c) => c.owner_id))
        const now = Date.now()
        for (const o of (data ?? []) as {
          id: string; name: string; org_type: OrgType; owner_id: string; center: unknown; capabilities: string[] | null
          is_demo: boolean | null; expires_at: string | null; available: boolean | null
        }[]) {
          if (owners.has(o.owner_id) || o.available === false) continue
          if (o.expires_at && Date.parse(o.expires_at) <= now) continue
          const p = parsePoint(o.center)
          out.push({
            org_id: o.id, org_name: o.name, org_type: o.org_type, owner_id: o.owner_id,
            distance_m: p ? distanceM(p, { lat, lng }) : 0, capabilities: o.capabilities ?? [], is_demo: Boolean(o.is_demo),
            via_demo_broadcast: true,
          })
          owners.add(o.owner_id)
          if (out.filter((c) => c.via_demo_broadcast).length >= MAX_DEMO_BROADCAST) break
        }
      }
    } catch { /* demo broadcast is best effort */ }
  }
  return out
}

function preferenceFor(category: Category, isPrivate: boolean): OrgType[] {
  return isPrivate ? ['police'] : ORG_TYPE_PREFERENCE[category] ?? []
}

function rankOf(pref: OrgType[], t: OrgType): number {
  const i = pref.indexOf(t)
  return i >= 0 ? i : pref.length
}

// ===================================================================================================== scoring (P2)

/** Current facts of a cluster (clusters.attributes mirror of report_attributes): key -> display value. */
function factsOfCluster(c: Pick<ClusterRow, 'attributes'>): Record<string, string> {
  const out: Record<string, string> = {}
  const a = c.attributes
  if (!a || typeof a !== 'object') return out
  for (const [k, v] of Object.entries(a)) {
    if (typeof v === 'string') out[k] = v
    else if (v && typeof v === 'object') out[k] = String((v as { value_en?: string; value?: string }).value_en ?? (v as { value?: string }).value ?? '')
  }
  return out
}

async function withBudget<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<null>((r) => { timer = setTimeout(() => r(null), ms) })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Open load per org: alerts not yet acknowledged, acknowledged / in-progress jobs, open critical alerts. */
async function unitLoad(orgIds: string[], excludeClusterId: string | null): Promise<Map<string, UnitLoad>> {
  const out = new Map<string, UnitLoad>()
  if (!orgIds.length) return out
  try {
    const since = new Date(Date.now() - LOAD_WINDOW_S * 1000).toISOString()
    const { data, error } = await adminClient().from('assignments')
      .select('org_id, cluster_id, status, acknowledged_at, clusters!inner(status, urgency)')
      .in('org_id', orgIds).in('status', ['alerted', 'claimed', 'in_progress']).is('declined_at', null)
      .gte('alerted_at', since).neq('clusters.status', 'resolved').limit(500)
    if (error) return out
    for (const r of (data ?? []) as unknown as { org_id: string; cluster_id: string; status: string; acknowledged_at: string | null; clusters: { urgency: string } | null }[]) {
      if (excludeClusterId && r.cluster_id === excludeClusterId) continue
      const l = out.get(r.org_id) ?? { open: 0, acked: 0, critical: 0, critical_clusters: [] }
      if (r.acknowledged_at || r.status === 'claimed' || r.status === 'in_progress') l.acked += 1
      else l.open += 1
      if (r.clusters?.urgency === 'critical') {
        l.critical += 1
        if (l.critical_clusters.length < 5) l.critical_clusters.push(r.cluster_id)
      }
      out.set(r.org_id, l)
    }
  } catch { /* best effort: availability 1 */ }
  return out
}

/** Road ETAs (OSRM table, cached) from each candidate's base to the incident. Far demo-broadcast units skipped. */
async function roadEtas(cands: Candidate[], point: GeoPoint): Promise<Map<string, { eta_s: number; distance_m: number; source: EtaSource }>> {
  const out = new Map<string, { eta_s: number; distance_m: number; source: EtaSource }>()
  const near = cands.filter((c) => !(c.via_demo_broadcast && c.distance_m > FAR_DEMO_M))
  if (!near.length) return out
  try {
    const { data } = await adminClient().from('organizations').select('id, center').in('id', [...new Set(near.map((c) => c.org_id))])
    const centers = new Map<string, GeoPoint>()
    for (const o of (data ?? []) as { id: string; center: unknown }[]) {
      const p = parsePoint(o.center)
      if (p) centers.set(o.id, p)
    }
    const ids = [...centers.keys()]
    const etas = await etasTo(ids.map((id) => centers.get(id)!), point)
    ids.forEach((id, i) => { if (etas[i]) out.set(id, { eta_s: etas[i].eta_s, distance_m: etas[i].distance_m, source: etas[i].source }) })
  } catch { /* fallback: straight line in unitBreakdown */ }
  return out
}

/** Capability needs + unit load + road ETAs, within SCORING_BUDGET_MS (else straight-line, availability 1). */
export async function buildScoring(
  cands: Candidate[],
  point: GeoPoint,
  c: { id?: string | null; category: Category; attributes?: ClusterRow['attributes']; title_en?: string | null; summary_en?: string | null },
  budgetMs = SCORING_BUDGET_MS,
): Promise<ScoringContext> {
  const needs = capabilityNeeds(c.category, factsOfCluster({ attributes: c.attributes ?? null }), `${c.title_en ?? ''} ${c.summary_en ?? ''}`)
  if (!cands.length) return { ...EMPTY_SCORING, needs }
  const t0 = Date.now()
  const ids = [...new Set(cands.map((x) => x.org_id))]
  // each part degrades on its own: a slow OSRM answer -> straight-line ETAs (and it still fills the cache for next time)
  const [load, eta] = await Promise.all([withBudget(unitLoad(ids, c.id ?? null), budgetMs), withBudget(roadEtas(cands, point), budgetMs)])
  if (!eta) console.warn(`[dispatch] road ETA over ${budgetMs} ms budget: straight-line ETAs`)
  return { needs, load: load ?? new Map(), eta: eta ?? new Map(), osrm_ms: Date.now() - t0 }
}

function unitBreakdown(c: Candidate, rank: number, ctx: ScoringContext): ScoreBreakdown {
  const relevant = ctx.needs.filter((n) => n.for_types.includes(c.org_type))
  const has = relevant.filter((n) => c.capabilities.includes(n.capability)).map((n) => n.capability)
  const missing = relevant.filter((n) => !c.capabilities.includes(n.capability)).map((n) => n.capability)
  const l = ctx.load.get(c.org_id) ?? { open: 0, acked: 0, critical: 0, critical_clusters: [] }
  const far = c.via_demo_broadcast && c.distance_m > FAR_DEMO_M
  const road = far ? undefined : ctx.eta.get(c.org_id)
  const eta_s = far ? null : road?.eta_s ?? straightLineEtaS(c.distance_m)
  const eta_source: EtaSource | null = far ? null : road?.source ?? 'straight_line'
  const s = unitScore({ rank, missing: missing.length, openAlerts: l.open, ackedLoad: l.acked, etaS: eta_s })
  return {
    ...s, eta_s, eta_source, road_distance_m: road?.distance_m ?? null, has, missing,
    open_alerts: l.open, acked_load: l.acked, critical_open: l.critical,
  }
}

function capList(caps: string[], lang: 'en' | 'ur'): string {
  return caps.map((x) => CAPABILITY_LABEL[x]?.[lang] ?? x).join(lang === 'ur' ? '، ' : ', ')
}

function reasonOf(c: Candidate, rank: number, b: ScoreBreakdown, category: Category, needs: CapabilityNeed[]): { en: string; ur: string } {
  const t = TYPE_LABEL[c.org_type] ?? { en: c.org_type, ur: c.org_type }
  const d = km(c.distance_m)
  const min = b.eta_s != null ? Math.max(1, Math.round(b.eta_s / 60)) : null
  const road = b.eta_source === 'osrm'
  const cat = categoryLabel(category)
  if (c.via_demo_broadcast) {
    return {
      en: `Demo responder: receives every judge-session ${cat.en.toLowerCase()} alert (${d.en} away${min ? `, ~${min} min by road` : ''}).`,
      ur: `ڈیمو ریسپانڈر: ہر ڈیمو ${cat.ur} الرٹ اسے بھی جاتا ہے (${d.ur} دور)۔`,
    }
  }
  const best = rank === 0 ? ` First choice for ${cat.en.toLowerCase()}.` : ''
  const bestUr = rank === 0 ? ` ${cat.ur} کے لیے پہلی ترجیح۔` : ''
  const why = (cap: string) => needs.find((n) => n.capability === cap)
  const hasEn = b.has.length ? ` Has ${capList(b.has, 'en')} (${b.has.map((x) => why(x)?.why_en).filter(Boolean).join(', ')}).` : ''
  const hasUr = b.has.length ? ` ${capList(b.has, 'ur')} موجود ہے۔` : ''
  const missEn = b.missing.length ? ` No ${capList(b.missing, 'en')}.` : ''
  const missUr = b.missing.length ? ` ${capList(b.missing, 'ur')} نہیں ہے۔` : ''
  const busy = b.open_alerts + b.acked_load
  const busyEn = busy ? ` Already handling ${busy} alert${busy === 1 ? '' : 's'}.` : ''
  const busyUr = busy ? ` پہلے سے ${busy} الرٹ سنبھال رہا ہے۔` : ''
  return {
    en: `${t.en[0].toUpperCase()}${t.en.slice(1)} covering this point: ${d.en}${min ? `, about ${min} min by road${road ? '' : ' (estimate)'}` : ''}.${hasEn}${missEn}${busyEn}${best}`,
    ur: `اس جگہ کو کور کرنے والا ${t.ur}: ${d.ur}${min ? `، سڑک سے تقریباً ${min} منٹ${road ? '' : ' (اندازہ)'}` : ''}۔${hasUr}${missUr}${busyUr}${bestUr}`,
  }
}

/** One line per unit for the "Why this?" drawer: the score and each factor. */
function scoreLine(b: ScoreBreakdown): { en: string; ur: string } {
  const min = b.eta_s != null ? Math.max(1, Math.round(b.eta_s / 60)) : null
  const etaEn = min ? `${min} min${b.eta_source === 'osrm' ? ' by road' : ' est.'}` : 'far'
  return {
    en: `Score ${b.score.toFixed(2)} = suitability ${b.suitability.toFixed(2)} × availability ${b.availability.toFixed(2)} × ETA ${b.eta_factor.toFixed(2)} (${etaEn}).`,
    ur: `اسکور ${b.score.toFixed(2)} = موزونیت ${b.suitability.toFixed(2)} × دستیابی ${b.availability.toFixed(2)} × وقت ${b.eta_factor.toFixed(2)}${min ? ` (${min} منٹ)` : ''}۔`,
  }
}

/**
 * Pick units: one per org type first (in preference order; within a type the best score wins), then the best
 * remaining scores, up to ROUTE_MAX_ORGS; + judge-session demo broadcast. Without a ScoringContext the score uses
 * straight-line ETA and availability 1 (Phase 1 behaviour).
 */
export function pickUnits(
  cands: Candidate[],
  category: Category,
  o: { isPrivate?: boolean; exclude?: Set<string>; scoring?: ScoringContext } = {},
): Picked[] {
  const pref = preferenceFor(category, Boolean(o.isPrivate))
  const exclude = o.exclude ?? new Set<string>()
  const ctx = o.scoring ?? EMPTY_SCORING
  const withMeta = (c: Candidate): Picked => {
    const rank = rankOf(pref, c.org_type)
    const b = unitBreakdown(c, rank, ctx)
    const r = reasonOf(c, rank, b, category, ctx.needs)
    return { ...c, rank, eta_s: b.eta_s, eta_source: b.eta_source, score: b.score, reason_en: r.en, reason_ur: r.ur, breakdown: b }
  }
  const pool = cands.filter((c) => !exclude.has(c.org_id) && (!o.isPrivate || c.org_type === 'police' || !cands.some((x) => x.org_type === 'police')))
  const geo = pool.filter((c) => !c.via_demo_broadcast).map(withMeta).sort((a, b) => a.rank - b.rank || b.score - a.score || a.distance_m - b.distance_m)
  const chosen: Picked[] = []
  const types = new Set<string>()
  for (const c of geo) {
    if (chosen.length >= ROUTE_MAX_ORGS) break
    if (types.has(c.org_type)) continue
    chosen.push(c)
    types.add(c.org_type)
  }
  for (const c of [...geo].sort((a, b) => b.score - a.score || a.distance_m - b.distance_m)) {
    if (chosen.length >= ROUTE_MAX_ORGS) break
    if (!chosen.some((x) => x.org_id === c.org_id)) chosen.push(c)
  }
  const owners = new Set(chosen.map((c) => c.owner_id))
  const demo = pool.filter((c) => c.via_demo_broadcast && (!pref.length || pref.includes(c.org_type)))
    .map(withMeta).sort((a, b) => a.rank - b.rank || b.score - a.score || a.distance_m - b.distance_m)
  for (const c of demo) {
    if (owners.has(c.owner_id)) continue
    if (chosen.filter((x) => x.via_demo_broadcast).length >= MAX_DEMO_BROADCAST) break
    chosen.push(c)
    owners.add(c.owner_id)
  }
  return chosen
}

// ===================================================================================================== alerts

function attrLine(c: ClusterRow): { en: string; ur: string } {
  const a = c.attributes ?? {}
  const keys = ['people_trapped', 'injured_count', 'conscious', 'heavy_bleeding', 'servings', 'safe_until', 'weapon', 'spreading']
  const en: string[] = []
  for (const k of keys) {
    const v = a[k]
    if (v?.value_en && en.length < 3) en.push(`${v.label_en ?? k}: ${v.value_en}`)
  }
  return { en: en.join(' · '), ur: '' }
}

function alertMessage(c: ClusterRow, p: Picked, o: { unconfirmed: boolean; escalatedFrom?: string | null; prefix?: { en: string; ur: string } }): BilingualMessage {
  const cat = categoryLabel(c.category)
  const urg = urgencyLabel(c.urgency)
  const d = km(p.distance_m)
  const pre = o.prefix ? o.prefix : o.escalatedFrom
    ? { en: `ESCALATED (no answer from ${o.escalatedFrom}) · `, ur: `آگے بھیجا گیا (${o.escalatedFrom} نے جواب نہیں دیا) · ` }
    : o.unconfirmed ? { en: 'UNCONFIRMED — routed early · ', ur: 'غیر تصدیق شدہ — جلد بھیجا گیا · ' } : { en: '', ur: '' }
  const titleEn = c.title_en ?? cat.en
  const titleUr = c.title_ur ?? cat.ur
  if (c.category === 'food') {
    const servings = c.food_servings ? `~${c.food_servings} servings` : ''
    return {
      title_en: `${pre.en}Surplus food: ${c.food_type ?? titleEn}${servings ? `, ${servings}` : ''}`,
      title_ur: `${pre.ur}اضافی کھانا: ${titleUr}${c.food_servings ? `، تقریباً ${c.food_servings} افراد` : ''}`,
      body_en: [c.summary_en ?? titleEn, d.en ? `${d.en} from you` : ''].filter(Boolean).join(' · '),
      body_ur: [c.summary_ur ?? titleUr, d.ur ? `آپ سے ${d.ur}` : ''].filter(Boolean).join(' · '),
    }
  }
  const facts = attrLine(c)
  return {
    title_en: `${pre.en}${urg.en} ${cat.en.toLowerCase()}: ${titleEn}`,
    title_ur: `${pre.ur}${cat.ur} (${urg.ur}): ${titleUr}`,
    body_en: [facts.en || c.summary_en || titleEn, d.en ? `${d.en} from you` : ''].filter(Boolean).join(' · '),
    body_ur: [c.summary_ur ?? titleUr, d.ur ? `آپ سے ${d.ur}` : ''].filter(Boolean).join(' · '),
  }
}

interface InsertedAssignment { id: string; org_id: string; distance_m: number | null }

/** Insert assignments (idempotent on cluster_id + org_id). Retries with legacy columns when F0 columns are missing. */
async function insertAssignments(
  clusterId: string,
  reportId: string | null,
  picked: Picked[],
  extra: (p: Picked) => Record<string, unknown>,
): Promise<InsertedAssignment[]> {
  if (!picked.length) return []
  const admin = adminClient()
  const base = (p: Picked) => ({
    cluster_id: clusterId, report_id: reportId, org_id: p.org_id, status: 'alerted', distance_m: Math.round(p.distance_m ?? 0),
  })
  const full = picked.map((p) => ({
    ...base(p),
    eta_s: p.eta_s, eta_source: p.eta_s != null ? p.eta_source ?? 'straight_line' : null, score: p.score,
    reason_en: p.reason_en, reason_ur: p.reason_ur, via_demo_broadcast: p.via_demo_broadcast, ...extra(p),
  }))
  let res = await admin.from('assignments').upsert(full, { onConflict: 'cluster_id,org_id', ignoreDuplicates: true })
    .select('id, org_id, distance_m')
  if (res.error && isMissingColumn(res.error)) {
    console.warn('[dispatch] assignments: Pukaar columns missing (migration not applied?) — legacy insert')
    res = await admin.from('assignments').upsert(picked.map((p) => ({ ...base(p), note: (extra(p).note as string | undefined) ?? null })), {
      onConflict: 'cluster_id,org_id', ignoreDuplicates: true,
    }).select('id, org_id, distance_m')
  }
  if (res.error) {
    console.error('[dispatch] assignments upsert failed', res.error.message)
    return []
  }
  return (res.data ?? []) as InsertedAssignment[]
}

async function alertOwners(
  c: ClusterRow,
  inserted: InsertedAssignment[],
  picked: Picked[],
  o: { unconfirmed: boolean; escalatedFrom?: string | null; type?: NotificationType; prefix?: { en: string; ur: string } },
): Promise<Map<string, number>> {
  const byOrg = new Map(picked.map((p) => [p.org_id, p]))
  const pushed = new Map<string, number>()
  const alarm = HIGH.has(c.urgency) && c.category !== 'food'
  const type: NotificationType = o.type ?? (c.is_private ? 'sos_alert' : c.category === 'food' ? 'food_alert' : 'new_assignment')
  await Promise.all(inserted.map(async (a) => {
    const p = byOrg.get(a.org_id)
    if (!p?.owner_id) return
    const res = await notifyUsers([p.owner_id], type, alertMessage(c, p, o), {
      cluster_id: c.id,
      report_id: c.primary_report_id,
      url: '/dashboard',
      data: {
        path: '/dashboard', assignment_id: a.id, org_id: a.org_id, category: c.category, urgency: c.urgency, status: c.status,
        ...(alarm || c.is_private ? { alarm: '1' } : {}), ...(o.unconfirmed ? { dispatched_first: '1' } : {}),
        ...(c.is_private ? { sos: true, sos_session_id: c.sos_session_id } : {}),
      },
    })
    pushed.set(a.org_id, res.tokens)
  }))
  return pushed
}

/** "Rescue 1122 — alerted" in-app rows for the reporters (no push: they are usually watching Hamdard). */
function tellReporters(clusterId: string, cards: ActionCard[], ids: Set<string>, action: string): void {
  const mine = cards.filter((c) => ids.has(c.id))
  if (!mine.length) return
  background((async () => {
    for (const card of mine) {
      await notifyReporters(clusterId, 'status_change', {
        title_en: card.title_en,
        title_ur: card.title_ur,
        body_en: card.detail_en ?? card.title_en,
        body_ur: card.detail_ur ?? card.title_ur,
      }, { push: action !== 'alerted', data: { action, assignment_id: card.id, action_card: JSON.stringify(card), path: `/pin/${clusterId}` } })
    }
  })())
}

/** Every assignment of the cluster as RoutedOrg (nearest first). Never throws. */
export async function routedFor(clusterId: string, pushed: Map<string, number> = new Map()): Promise<RoutedOrg[]> {
  try {
    const { data, error } = await adminClient().from('assignments').select('org_id, distance_m, organizations(name, org_type)')
      .eq('cluster_id', clusterId).order('distance_m', { ascending: true })
    if (error) return []
    return ((data ?? []) as unknown as { org_id: string; distance_m: number | null; organizations: { name: string; org_type: string } | null }[])
      .map((r) => ({
        org_id: r.org_id,
        org_name: r.organizations?.name ?? '',
        org_type: r.organizations?.org_type ?? '',
        distance_m: Math.round(r.distance_m ?? 0),
        pushed: pushed.get(r.org_id) ?? 0,
      }))
  } catch {
    return []
  }
}

// ===================================================================================================== conflicts (P2)

const CARE_BUDGET_MS = 3500

interface FlagInput {
  kind: 'unit_double_critical' | 'no_free_unit' | 'medicine_shortage' | 'delayed_response' | 'coverage_gap' | 'other'
  severity: 'info' | 'warn' | 'critical'
  cluster_id?: string | null
  org_id?: string | null
  title_en: string
  title_ur: string
  detail?: Record<string, unknown>
  lat?: number | null
  lng?: number | null
  is_demo?: boolean
}

/** Insert or refresh a Command Centre flag (public.command_flags via raise_command_flag). Never throws. */
export async function raiseFlag(f: FlagInput): Promise<string | null> {
  const admin = adminClient()
  try {
    const { data, error } = await admin.rpc('raise_command_flag', {
      p_kind: f.kind, p_severity: f.severity, p_cluster: f.cluster_id ?? null, p_org: f.org_id ?? null,
      p_title_en: f.title_en.slice(0, 300), p_title_ur: f.title_ur.slice(0, 300), p_detail: f.detail ?? {},
      p_lat: f.lat ?? null, p_lng: f.lng ?? null, p_is_demo: Boolean(f.is_demo), p_dedup_minutes: 120, p_medicine_request: null,
    })
    if (!error) return typeof data === 'string' ? data : null
    if (!isMissingFn(error)) {
      console.warn('[dispatch] raise_command_flag failed', error.message)
      return null
    }
    const { data: row, error: insErr } = await admin.from('command_flags').insert({
      kind: f.kind, severity: f.severity, cluster_id: f.cluster_id ?? null, org_id: f.org_id ?? null,
      title_en: f.title_en.slice(0, 300), title_ur: f.title_ur.slice(0, 300), detail: f.detail ?? {}, is_demo: Boolean(f.is_demo),
    }).select('id').maybeSingle()
    if (insErr) return null
    return (row as { id: string } | null)?.id ?? null
  } catch (e) {
    console.warn('[dispatch] raiseFlag threw', errMsg(e))
    return null
  }
}

/**
 * Conflicts (code): a chosen unit already holding an open critical alert gets another critical one
 * ('unit_double_critical'), or no unit in the area is free ('no_free_unit'). Each writes agent_trace
 * (dispatch / conflict) and a command_flags row the Command Centre lists. High / critical, non-food only.
 */
async function flagConflicts(
  c: ClusterRow,
  point: GeoPoint,
  cands: Candidate[],
  picked: Picked[],
  inserted: InsertedAssignment[],
  scoring: ScoringContext,
  reportId: string | null,
): Promise<void> {
  try {
    if (!HIGH.has(c.urgency) || c.category === 'food') return
    const newIds = new Set(inserted.map((a) => a.org_id))
    const isDemo = Boolean(c.is_demo)
    const title = c.title_en ?? categoryLabel(c.category).en
    const titleUr = c.title_ur ?? categoryLabel(c.category).ur
    if (c.urgency === 'critical') {
      for (const p of picked) {
        if (!newIds.has(p.org_id) || p.breakdown.critical_open < DOUBLE_CRITICAL_AT) continue
        const n = p.breakdown.critical_open + 1
        const others = scoring.load.get(p.org_id)?.critical_clusters ?? []
        trace({
          agent: 'dispatch', step: 'conflict', cluster_id: c.id, report_id: reportId,
          input_summary: `${p.org_name}: ${p.breakdown.critical_open} open critical alert(s) before this one`,
          output_summary: `${p.org_name} now holds ${n} critical alerts`,
          reason: 'One unit cannot be at two critical incidents at once: the Command Centre should reassign or send a second unit.',
          data: { kind: 'unit_double_critical', org_id: p.org_id, other_cluster_ids: others, availability: p.breakdown.availability },
        })
        await raiseFlag({
          kind: 'unit_double_critical', severity: 'critical', cluster_id: c.id, org_id: p.org_id,
          title_en: `${p.org_name} holds ${n} critical alerts (${title})`,
          title_ur: `${p.org_name} کے پاس ${n} سنگین الرٹ ہیں (${titleUr})`,
          detail: { org_name: p.org_name, critical_alerts: n, other_cluster_ids: others, category: c.category },
          lat: point.lat, lng: point.lng, is_demo: isDemo,
        })
      }
    }
    const pref = preferenceFor(c.category, false)
    const geo = cands.filter((x) => !x.via_demo_broadcast && (!pref.length || pref.includes(x.org_type)))
    const free = geo.filter((x) => {
      const b = unitBreakdown(x, rankOf(pref, x.org_type), scoring)
      return b.critical_open < DOUBLE_CRITICAL_AT && b.availability >= FREE_UNIT_MIN_AVAILABILITY
    })
    if (!free.length) {
      const busy = geo.map((x) => ({ org_id: x.org_id, name: x.org_name, org_type: x.org_type, ...(scoring.load.get(x.org_id) ?? {}) }))
      trace({
        agent: 'dispatch', step: 'conflict', cluster_id: c.id, report_id: reportId, status: 'skipped',
        input_summary: `${c.category} / ${c.urgency}; ${geo.length} unit(s) cover this point`,
        output_summary: geo.length ? `no free unit: all ${geo.length} nearby unit(s) are busy` : 'no unit covers this area',
        reason: 'The Command Centre should send a unit from another area or reassign one.',
        data: { kind: 'no_free_unit', busy: busy.slice(0, 8) },
      })
      await raiseFlag({
        kind: 'no_free_unit', severity: c.urgency === 'critical' ? 'critical' : 'warn', cluster_id: c.id,
        title_en: geo.length ? `No free unit near: ${title}` : `No unit covers: ${title}`,
        title_ur: geo.length ? `قریب کوئی فارغ یونٹ نہیں: ${titleUr}` : `کوئی یونٹ اس علاقے کو کور نہیں کرتا: ${titleUr}`,
        detail: { category: c.category, urgency: c.urgency, units_in_area: geo.length, busy: busy.slice(0, 8) },
        lat: point.lat, lng: point.lng, is_demo: isDemo,
      })
    }
  } catch (e) {
    console.warn('[dispatch] flagConflicts failed', errMsg(e))
  }
}

// ===================================================================================================== care coordinator hooks

/**
 * Alert extra units for a cluster on behalf of the Care Coordinator (scored, road ETA, reason, alarm, reporters told).
 * Units already alerted are skipped. Never throws.
 */
export async function addUnits(
  clusterId: string,
  units: Candidate[],
  o: { reasonEn: string; reasonUr: string; note: string; category: Category },
): Promise<AddedUnit[]> {
  try {
    const c = await loadCluster(clusterId)
    if (!c || c.status === 'resolved' || c.is_private || !units.length) return []
    const { data: existingRows } = await adminClient().from('assignments').select('org_id').eq('cluster_id', clusterId)
    const existing = new Set(((existingRows ?? []) as { org_id: string }[]).map((r) => r.org_id))
    const fresh = units.filter((u) => !existing.has(u.org_id))
    if (!fresh.length) return []
    const point = parsePoint(c.centroid)
    const scoring = point ? await buildScoring(fresh, point, c) : EMPTY_SCORING
    const pref = preferenceFor(o.category, false)
    const picked: Picked[] = fresh.map((u) => {
      const rank = rankOf(pref, u.org_type)
      const b = unitBreakdown(u, rank, scoring)
      const min = b.eta_s != null ? Math.max(1, Math.round(b.eta_s / 60)) : null
      const hasMin = /min by road|منٹ/.test(o.reasonEn + o.reasonUr)
      return {
        ...u, rank, eta_s: b.eta_s, eta_source: b.eta_source, score: b.score, breakdown: b,
        reason_en: `${o.reasonEn}${min && !hasMin ? ` About ${min} min by road${b.eta_source === 'osrm' ? '' : ' (estimate)'}.` : ''}`,
        reason_ur: `${o.reasonUr}${min && !hasMin ? ` سڑک سے تقریباً ${min} منٹ۔` : ''}`,
      }
    })
    const inserted = await insertAssignments(clusterId, c.primary_report_id, picked, () => ({ note: o.note }))
    if (!inserted.length) return []
    await alertOwners(c, inserted, picked, { unconfirmed: false, prefix: { en: 'CARE COORDINATOR · ', ur: 'نگہداشت رابطہ کار · ' } })
    const cards = await actionCardsFor(clusterId)
    tellReporters(clusterId, cards, new Set(inserted.map((a) => a.id)), 'alerted')
    const byOrg = new Map(picked.map((p) => [p.org_id, p]))
    return inserted.map((a) => {
      const p = byOrg.get(a.org_id)
      return {
        assignment_id: a.id, org_id: a.org_id, org_name: p?.org_name ?? '', org_type: p?.org_type ?? '',
        eta_s: p?.eta_s ?? null, eta_source: p?.eta_source ?? null,
      }
    })
  } catch (e) {
    console.warn('[dispatch] addUnits failed', errMsg(e))
    return []
  }
}

/** The dispatch functions the Care Coordinator may use. */
export function careDeps(): CareDeps {
  return { findCandidates, addUnits }
}

/** Run the Care Coordinator for one cluster now (e.g. after new facts arrive). Never throws. */
export async function runCareFor(clusterId: string): Promise<void> {
  await runCareCoordinator(clusterId, careDeps())
}

let lastCareSweepAt = 0

/**
 * Safety net (called from escalateOverdue, i.e. every dashboard tick, at most every 30 s per instance): recently
 * updated, routed accident / flood / water clusters whose facts now call for a care workflow (a fact like "heavy
 * bleeding" can arrive after dispatch-first). Idempotent. Never throws.
 */
export async function careSweep(): Promise<number> {
  if (Date.now() - lastCareSweepAt < 30_000) return 0
  lastCareSweepAt = Date.now()
  try {
    const since = new Date(Date.now() - 2 * 3600_000).toISOString()
    const { data, error } = await adminClient().from('clusters').select('*')
      .in('category', ['accident', 'flood', 'water']).neq('status', 'resolved').not('routed_at', 'is', null)
      .gte('updated_at', since).order('updated_at', { ascending: false }).limit(15)
    if (error) return 0
    let n = 0
    for (const c of (data ?? []) as ClusterRow[]) {
      if (n >= 5) break
      if (!careApplies(c)) continue
      n += 1
      await runCareCoordinator(c.id, careDeps())
    }
    return n
  } catch (e) {
    console.warn('[dispatch] careSweep failed', errMsg(e))
    return 0
  }
}

// ===================================================================================================== dispatchCluster

/** Alert the right units for a cluster and return what was done. Never throws. */
export async function dispatchCluster(
  clusterId: string,
  o: DispatchOptions,
): Promise<{ routed: RoutedOrg[]; actions: ActionCard[]; noResponder: boolean }> {
  const t0 = Date.now()
  try {
    const admin = adminClient()
    const c = await loadCluster(clusterId)
    if (!c || c.status === 'resolved' || c.is_private) {
      const routed = await routedFor(clusterId)
      return { routed, actions: await actionCardsFor(clusterId), noResponder: routed.length === 0 }
    }
    const centre = parsePoint(c.centroid)
    const lat = typeof o.lat === 'number' && Number.isFinite(o.lat) ? o.lat : centre?.lat
    const lng = typeof o.lng === 'number' && Number.isFinite(o.lng) ? o.lng : centre?.lng
    if (lat == null || lng == null) {
      console.warn('[dispatch] cluster has no point', clusterId)
      return { routed: [], actions: [], noResponder: true }
    }
    const demo = Boolean(o.demo || c.is_demo)
    const reportId = o.reportId ?? c.primary_report_id

    const { data: existingRows } = await admin.from('assignments').select('id, org_id').eq('cluster_id', clusterId)
    const existing = new Set(((existingRows ?? []) as { org_id: string }[]).map((r) => r.org_id))

    let cands = await findCandidates(lat, lng, c.category, demo)
    let createdDemo = 0
    if (!cands.some((x) => !x.via_demo_broadcast) && o.locationMode === 'my_location') {
      try {
        const { data, error } = await admin.rpc('ensure_offset_demo_units', { p_lat: lat, p_lng: lng })
        if (error) console.warn('[dispatch] ensure_offset_demo_units failed', error.message)
        createdDemo = Array.isArray(data) ? data.length : 0
        if (createdDemo) {
          trace({
            agent: 'dispatch', step: 'demo_units_created', cluster_id: clusterId, report_id: reportId,
            output_summary: `${createdDemo} temporary demo unit(s) placed near the report (24 h)`,
            reason: 'My-location mode and no responder covers this point.',
          })
          cands = await findCandidates(lat, lng, c.category, demo)
        }
      } catch (e) {
        console.warn('[dispatch] ensure_offset_demo_units threw', errMsg(e))
      }
    }

    // dispatch-first (critical) never waits long: 1.5 s for road ETAs, then straight line
    const scoring = await buildScoring(cands, { lat, lng }, c, o.reason === 'dispatch_first' ? DISPATCH_FIRST_SCORING_MS : SCORING_BUDGET_MS)
    const picked = pickUnits(cands, c.category, { exclude: existing, scoring })
    const unconfirmed = o.reason === 'dispatch_first' || (Boolean(c.dispatched_first) && c.status === 'unconfirmed')
    const note = unconfirmed ? 'UNCONFIRMED — routed early' : null
    const inserted = await insertAssignments(clusterId, reportId, picked, () => (note ? { note } : {}))
    const pushed = await alertOwners(c, inserted, picked, { unconfirmed })

    const nowIso = new Date().toISOString()
    if (inserted.length) {
      const patch: Record<string, unknown> = {}
      if (!c.routed_at) patch.routed_at = nowIso
      if (!c.first_alerted_at) patch.first_alerted_at = nowIso
      if (o.reason === 'dispatch_first' && !c.dispatched_first) patch.dispatched_first = true
      if (Object.keys(patch).length) {
        const { error } = await admin.from('clusters').update(patch).eq('id', clusterId)
        if (error && isMissingColumn(error)) await admin.from('clusters').update({ routed_at: c.routed_at ?? nowIso }).eq('id', clusterId)
      }
    }

    // ---- traces (score_units: every factor for the dashboards' "Why this?"; pick_units: public, chosen units)
    const chosenIds = new Set(picked.map((p) => p.org_id))
    const pref = preferenceFor(c.category, false)
    const scored = cands.slice(0, 12).map((x) => {
      const rank = rankOf(pref, x.org_type)
      const b = picked.find((p) => p.org_id === x.org_id)?.breakdown ?? unitBreakdown(x, rank, scoring)
      const r = picked.find((p) => p.org_id === x.org_id) ?? null
      const line = scoreLine(b)
      const notEn = existing.has(x.org_id) ? 'Already alerted for this incident.'
        : `Not chosen: ${chosenIds.size >= ROUTE_MAX_ORGS ? 'better-scoring units were enough' : 'lower priority type'}.`
      const notUr = existing.has(x.org_id) ? 'اس واقعے کے لیے پہلے ہی اطلاع دی جا چکی ہے۔' : 'منتخب نہیں ہوا: زیادہ اسکور والے یونٹ کافی تھے۔'
      return {
        org_id: x.org_id, name: x.org_name, org_type: x.org_type, distance_m: Math.round(x.distance_m), eta_s: b.eta_s,
        eta_source: b.eta_source, score: b.score, suitability: b.suitability, availability: b.availability, eta_factor: b.eta_factor,
        capabilities: x.capabilities, has: b.has, missing: b.missing, open_alerts: b.open_alerts, acked_load: b.acked_load,
        critical_open: b.critical_open, chosen: chosenIds.has(x.org_id), via_demo_broadcast: x.via_demo_broadcast,
        why_en: `${line.en} ${r ? r.reason_en : notEn}`, why_ur: `${line.ur} ${r ? r.reason_ur : notUr}`,
      }
    })
    const ms = Date.now() - t0
    if (cands.length) {
      const osrmN = scored.filter((s) => s.eta_source === 'osrm').length
      trace({
        agent: 'dispatch', step: 'score_units', cluster_id: clusterId, report_id: reportId,
        input_summary: `${cands.length} candidate(s); needs: ${scoring.needs.map((n) => `${n.capability} (${n.why_en})`).join(', ') || 'none'}`,
        output_summary: [...scored].filter((s) => s.chosen).sort((a, b) => b.score - a.score)
          .map((s) => `${s.name} ${s.score.toFixed(2)}`).join(', ') || 'no unit chosen',
        reason: `score = suitability (type rank × capability needs) × availability (open alerts, acknowledged load) × ETA ` +
          `(1 / (1 + min/${ETA_HALF_MIN})). ETA: ${osrmN ? `road (OSRM) for ${osrmN} unit(s)` : 'straight line × 1.4 at 30 km/h'}.`,
        latency_ms: scoring.osrm_ms, data: {
          formula: 'suitability x availability x eta_factor',
          needs: scoring.needs.map((n) => ({ capability: n.capability, for_types: n.for_types, signal: n.signal, why_en: n.why_en, why_ur: n.why_ur })),
          candidates: scored,
        },
      })
    }
    if (picked.length) {
      trace({
        agent: 'dispatch', step: 'pick_units', cluster_id: clusterId, report_id: reportId,
        input_summary: `${c.category} / ${c.urgency} at ${lat.toFixed(4)},${lng.toFixed(4)}; ${cands.length} candidate(s)`,
        output_summary: picked.map((p) => `${p.org_name}${p.eta_s ? ` (~${Math.max(1, Math.round(p.eta_s / 60))} min)` : ''}`).join(', '),
        reason: `Order: ${pref.join(' > ') || 'any type'}; one unit per type first, best score within a type, max ${ROUTE_MAX_ORGS}` +
          `${picked.some((p) => p.via_demo_broadcast) ? ' + demo broadcast' : ''}. Score = suitability × availability × road ETA.`,
        latency_ms: ms, public: true, data: {
          candidates: picked.map((p) => ({
            org_id: p.org_id, name: p.org_name, org_type: p.org_type, distance_m: Math.round(p.distance_m), eta_s: p.eta_s,
            eta_source: p.eta_source, score: p.score, chosen: true, via_demo_broadcast: p.via_demo_broadcast,
            why_en: p.reason_en, why_ur: p.reason_ur,
          })),
          reason: o.reason,
        },
      })
      if (inserted.length) {
        trace({
          agent: 'dispatch', step: 'alert_sent', cluster_id: clusterId, report_id: reportId,
          output_summary: `alerted ${inserted.length} unit(s)${HIGH.has(c.urgency) && c.category !== 'food' ? ' with full-screen alarm' : ''}`,
          reason: unconfirmed ? 'Unconfirmed — routed early because the case is critical.' : o.reason === 'food' ? 'Food is time-critical: NGOs alerted at once.' : 'Verified or urgent.',
          public: true, data: { assignment_ids: inserted.map((a) => a.id) },
        })
      }
      const demoPicked = picked.filter((p) => p.via_demo_broadcast)
      if (demoPicked.length) {
        trace({
          agent: 'dispatch', step: 'demo_broadcast', cluster_id: clusterId, report_id: reportId,
          output_summary: demoPicked.map((p) => p.org_name).join(', '),
          reason: 'Judge session: demo responder accounts receive every report in their categories.',
        })
      }
    } else if (!existing.size) {
      trace({
        agent: 'dispatch', step: 'no_unit', cluster_id: clusterId, report_id: reportId, status: 'skipped',
        input_summary: `${c.category} at ${lat.toFixed(4)},${lng.toFixed(4)}`,
        output_summary: 'no responder covers this point', reason: 'No approved, available unit for this category in range.',
        latency_ms: ms,
      })
    }

    // ---- conflict flags for the Command Centre (never block dispatch)
    background(flagConflicts(c, { lat, lng }, cands, picked, inserted, scoring, reportId))

    // ---- Care Coordinator: cross-module units after routing (bounded wait; the rest finishes in the background)
    if (careApplies(c)) {
      const care = runCareCoordinator(clusterId, careDeps(), { demo, lat, lng })
      const done = await withBudget(care, CARE_BUDGET_MS)
      if (!done) background(care.then(() => undefined))
    }

    const routed = await routedFor(clusterId, pushed)
    const actions = await actionCardsFor(clusterId)
    const insertedIds = new Set(inserted.map((a) => a.id))
    tellReporters(clusterId, actions, insertedIds, 'alerted')

    console.log(JSON.stringify({
      fn: 'dispatch', cluster_id: clusterId, reason: o.reason, demo, candidates: cands.length, picked: picked.length,
      inserted: inserted.length, demo_units: createdDemo, osrm: [...scoring.eta.values()].filter((e) => e.source === 'osrm').length,
      needs: scoring.needs.map((n) => n.capability), ms: Date.now() - t0,
    }))
    return { routed, actions, noResponder: routed.length === 0 }
  } catch (e) {
    console.error('[dispatch] dispatchCluster failed', errMsg(e))
    const routed = await routedFor(clusterId)
    return { routed, actions: await actionCardsFor(clusterId), noResponder: routed.length === 0 }
  }
}

// ===================================================================================================== action cards

interface AssignmentRow {
  id: string
  org_id: string
  status: string
  distance_m: number | null
  alerted_at: string | null
  claimed_at: string | null
  in_progress_at: string | null
  resolved_at: string | null
  acknowledged_at?: string | null
  declined_at?: string | null
  escalated_at?: string | null
  eta_s?: number | null
  via_demo_broadcast?: boolean | null
  organizations?: { name: string | null; org_type: string | null; is_demo?: boolean | null } | null
}

export const STATUS_TEXT: Record<ActionStatus, { en: string; ur: string }> = {
  pending: { en: 'pending', ur: 'زیر التوا' },
  alerted: { en: 'alerted', ur: 'اطلاع دے دی گئی' },
  acknowledged: { en: 'acknowledged', ur: 'اطلاع مل گئی' },
  en_route: { en: 'on the way', ur: 'راستے میں' },
  on_scene: { en: 'on scene', ur: 'موقع پر' },
  resolved: { en: 'resolved', ur: 'حل ہو گیا' },
  declined: { en: "can't take it", ur: 'نہیں آ سکتے' },
  escalated: { en: 'no answer yet — escalated', ur: 'ابھی جواب نہیں — آگے بھیجا گیا' },
}

function cardKind(orgType: string | null | undefined): ActionKind {
  if (orgType === 'police') return 'police_alerted'
  if (orgType === 'hospital' || orgType === 'blood_bank') return 'hospital_informed'
  if (orgType === 'food_bank' || orgType === 'shelter' || orgType === 'health_ngo') return 'ngo_alerted'
  if (orgType === 'pharmacy') return 'pharmacies_notified'
  return 'unit_alerted'
}

/** §5.8 status rules. */
export function cardStatus(a: AssignmentRow): ActionStatus {
  if (a.status === 'resolved') return 'resolved'
  if (a.declined_at) return 'declined'
  if (a.status === 'in_progress') return 'en_route'
  if (a.acknowledged_at || a.status === 'claimed') return 'acknowledged'
  if (a.escalated_at) return 'escalated'
  return 'alerted'
}

export function cardFor(a: AssignmentRow, unconfirmed: boolean): ActionCard {
  const status = cardStatus(a)
  const name = a.organizations?.name ?? 'Responder'
  const etaS = typeof a.eta_s === 'number' ? a.eta_s : a.distance_m != null && !a.via_demo_broadcast ? straightLineEtaS(a.distance_m) : null
  const etaMin = etaS != null ? Math.max(1, Math.round(etaS / 60)) : null
  const showEta = etaMin != null && (status === 'alerted' || status === 'acknowledged' || status === 'en_route')
  const updated = a.resolved_at ?? a.in_progress_at ?? a.declined_at ?? a.acknowledged_at ?? a.claimed_at ??
    a.escalated_at ?? a.alerted_at ?? new Date().toISOString()
  return {
    id: a.id,
    kind: cardKind(a.organizations?.org_type),
    org_id: a.org_id,
    org_type: (a.organizations?.org_type ?? null) as OrgType | null,
    title_en: `${name} — ${STATUS_TEXT[status].en}`,
    title_ur: `${name} — ${STATUS_TEXT[status].ur}`,
    detail_en: showEta ? `${etaMin} min away` : null,
    detail_ur: showEta ? `${etaMin} منٹ کی دوری پر` : null,
    eta_min: showEta ? etaMin : null,
    status,
    is_demo: Boolean(a.organizations?.is_demo),
    unconfirmed,
    updated_at: updated,
  }
}

/** Action cards for a cluster's assignments (§5.8). Never throws (empty list on error). */
export async function actionCardsFor(clusterId: string | null | undefined): Promise<ActionCard[]> {
  if (!clusterId) return []
  try {
    const admin = adminClient()
    let asg = await admin.from('assignments').select('*, organizations(name, org_type, is_demo)').eq('cluster_id', clusterId)
      .order('alerted_at', { ascending: true })
    if (asg.error && isMissingColumn(asg.error)) {
      asg = await admin.from('assignments').select('*, organizations(name, org_type)').eq('cluster_id', clusterId)
        .order('alerted_at', { ascending: true })
    }
    if (asg.error) {
      console.warn('[dispatch] assignments lookup failed', asg.error.message)
      return []
    }
    const cl = await loadCluster(clusterId)
    const unconfirmed = Boolean(cl?.dispatched_first) && cl?.status === 'unconfirmed'
    const cards = ((asg.data ?? []) as AssignmentRow[]).map((a) => cardFor(a, unconfirmed))
    // Care Coordinator O- standby (W8 request linked to this accident): "standby suggested" / "4 O- donors on standby"
    if (cl?.category === 'accident') {
      const assigned = new Set(cards.map((k) => k.org_id))
      for (const k of await careCardsForCluster(clusterId)) {
        if (k.kind === 'hospital_informed' && k.org_id && assigned.has(k.org_id) && k.status !== 'pending') continue
        cards.push(k)
      }
    }
    return cards
  } catch (e) {
    console.warn('[dispatch] actionCardsFor failed', errMsg(e))
    return []
  }
}

// ===================================================================================================== escalation

export interface OverdueRow {
  assignment_id: string
  cluster_id: string
  org_id: string
  report_id: string | null
  status: string
  alerted_at: string
  declined_at: string | null
  escalation_level: number
  category: Category
  urgency: Urgency
  cluster_status: string
  cluster_is_demo: boolean
  is_private: boolean
  lat: number | null
  lng: number | null
}

/** Command-centre users (role command). Never throws. */
export async function commandUserIds(): Promise<string[]> {
  try {
    const { data, error } = await adminClient().from('profiles').select('id').eq('role', 'command').limit(50)
    if (error) return []
    return ((data ?? []) as { id: string }[]).map((r) => r.id)
  } catch {
    return []
  }
}

async function overdueRows(nowIso: string): Promise<OverdueRow[]> {
  const admin = adminClient()
  try {
    const { data, error } = await admin.rpc('overdue_assignments', { p_now: nowIso })
    if (!error) return (data ?? []) as OverdueRow[]
    if (!isMissingFn(error)) console.warn('[escalate] overdue_assignments failed', error.message)
  } catch (e) {
    console.warn('[escalate] overdue_assignments threw', errMsg(e))
  }
  // fallback: PostgREST query (same filter; timeouts are applied in code below)
  try {
    const cutoff = new Date(Date.parse(nowIso) - 55_000).toISOString()
    const oldest = new Date(Date.parse(nowIso) - ESCALATION_MAX_AGE_S * 1000).toISOString()
    const [unacked, declined] = await Promise.all([
      admin.from('assignments').select('id, cluster_id, org_id, report_id, status, alerted_at, declined_at, escalation_level, clusters!inner(category, urgency, status, is_demo, is_private, centroid)')
        .is('escalated_at', null).is('acknowledged_at', null).is('declined_at', null).eq('status', 'alerted').lte('alerted_at', cutoff)
        .gte('alerted_at', oldest).neq('clusters.status', 'resolved').order('alerted_at', { ascending: false }).limit(50),
      admin.from('assignments').select('id, cluster_id, org_id, report_id, status, alerted_at, declined_at, escalation_level, clusters!inner(category, urgency, status, is_demo, is_private, centroid)')
        .is('escalated_at', null).not('declined_at', 'is', null).gte('declined_at', oldest).neq('status', 'resolved').neq('clusters.status', 'resolved').limit(50),
    ])
    const rows = [...(unacked.data ?? []), ...(declined.data ?? [])] as unknown as {
      id: string; cluster_id: string; org_id: string; report_id: string | null; status: string; alerted_at: string; declined_at: string | null
      escalation_level: number | null; clusters: { category: Category; urgency: Urgency; status: string; is_demo: boolean | null; is_private: boolean | null; centroid: unknown }
    }[]
    return rows.map((r) => {
      const p = parsePoint(r.clusters?.centroid)
      return {
        assignment_id: r.id, cluster_id: r.cluster_id, org_id: r.org_id, report_id: r.report_id, status: r.status,
        alerted_at: r.alerted_at, declined_at: r.declined_at, escalation_level: r.escalation_level ?? 0,
        category: r.clusters.category, urgency: r.clusters.urgency, cluster_status: r.clusters.status,
        cluster_is_demo: Boolean(r.clusters.is_demo), is_private: Boolean(r.clusters.is_private), lat: p?.lat ?? null, lng: p?.lng ?? null,
      }
    })
  } catch (e) {
    console.warn('[escalate] fallback query failed', errMsg(e))
    return []
  }
}

/** Temporary backup unit names (judge sessions only; see demoBackupUnit). */
const BACKUP_NAME: Partial<Record<OrgType, string>> = {
  rescue_1122: 'Rescue 1122 Station 2 (Demo)',
  fire: 'Fire Station 2 (Demo)',
  police: 'Police Patrol 2 (Demo)',
  hospital: 'Hospital 2 (Demo)',
  food_bank: 'Food Bank 2 (Demo)',
  water: 'Water Team 2 (Demo)',
  shelter: 'Shelter 2 (Demo)',
  health_ngo: 'Health NGO 2 (Demo)',
}
const BACKUP_OFFSET_M = 2200

/**
 * Judge sessions only. Islamabad mode has ONE seeded demo unit per type and dispatch already alerts it, so "escalate to the
 * next unit" always ended in no_unit (demo script step "Escalate to next unit -> done"). Place, or reuse, one temporary
 * backup unit of the same type ~2 km from the incident through W2's upsert_demo_unit (24 h, owned by the same demo account,
 * so the same Quick Access dashboard rings) and return it as the next candidate. Its categories are cleared so it never
 * joins a first dispatch (only escalations use it). One backup per type per ~1 km cell; null when it is already on this
 * incident or anything fails (the caller then reports no_unit as before). Never throws.
 */
async function demoBackupUnit(c: ClusterRow, orgType: OrgType | null, point: GeoPoint, assigned: Set<string>): Promise<Candidate | null> {
  if (!c.is_demo || !orgType || !BACKUP_NAME[orgType]) return null
  try {
    const admin = adminClient()
    const types: OrgType[] = ['rescue_1122', 'fire', 'police', 'hospital', 'food_bank', 'water', 'shelter', 'health_ngo']
    const bearing = ((types.indexOf(orgType) * 47 + 35) % 360) * Math.PI / 180
    const lat = point.lat + (BACKUP_OFFSET_M * Math.cos(bearing)) / 111_320
    const lng = point.lng + (BACKUP_OFFSET_M * Math.sin(bearing)) / (111_320 * Math.max(0.2, Math.cos(point.lat * Math.PI / 180)))
    const { data: id, error } = await admin.rpc('upsert_demo_unit', {
      p_org_type: orgType, p_name: BACKUP_NAME[orgType], p_lat: lat, p_lng: lng, p_source: 'offset', p_osm_ref: null,
      p_anchor_key: `backup:${orgType}:${point.lat.toFixed(2)}:${point.lng.toFixed(2)}`,
    })
    if (error || typeof id !== 'string') {
      if (error) console.warn('[escalate] backup unit failed', error.code, error.message)
      return null
    }
    if (assigned.has(id)) return null
    const { data: o } = await admin.from('organizations').update({ categories: [] }).eq('id', id)
      .select('id, name, org_type, owner_id, center, capabilities').maybeSingle()
    const org = o as { id: string; name: string; org_type: OrgType; owner_id: string | null; center: unknown; capabilities: string[] | null } | null
    if (!org?.owner_id) return null
    const p = parsePoint(org.center)
    return {
      org_id: org.id, org_name: org.name, org_type: org.org_type, owner_id: org.owner_id,
      distance_m: p ? distanceM(p, point) : BACKUP_OFFSET_M, capabilities: org.capabilities ?? [], is_demo: true, via_demo_broadcast: false,
    }
  } catch (e) {
    console.warn('[escalate] backup unit threw', errMsg(e))
    return null
  }
}

/**
 * Escalate ONE assignment (timed out, declined, or escalated by the Command Centre): claim escalated_at atomically, alert
 * the next unit, tell Command and the reporters, trace. Returns null when someone else already escalated it. Never throws.
 */
export async function escalateAssignment(row: OverdueRow, why: 'timeout' | 'declined' | 'command', nowIso = new Date().toISOString()): Promise<EscalationResult | null> {
  const admin = adminClient()
  try {
    const { data: claimed, error: claimErr } = await admin.from('assignments').update({ escalated_at: nowIso })
      .eq('id', row.assignment_id).is('escalated_at', null).select('id')
    if (claimErr) {
      console.warn('[escalate] claim failed', claimErr.message)
      return null
    }
    if (!claimed?.length) return null

    const c = await loadCluster(row.cluster_id)
    if (!c) return null
    const { data: fromOrgRow } = await admin.from('organizations').select('name, org_type').eq('id', row.org_id).maybeSingle()
    const fromOrg = (fromOrgRow ?? { name: 'Responder', org_type: null }) as { name: string; org_type: OrgType | null }
    const level = (row.escalation_level ?? 0) + 1
    const cat = categoryLabel(c.category)
    const waitedS = Math.max(0, Math.round((Date.parse(nowIso) - Date.parse(row.alerted_at)) / 1000))
    const whyEn = why === 'declined' ? `${fromOrg.name} could not take it`
      : why === 'command' ? `Command Centre escalated: ${fromOrg.name} had not acknowledged after ${waitedS} s`
        : `${fromOrg.name} did not acknowledge in ${Math.round(ackTimeoutS(c.category, c.urgency))} s`
    const whyUr = why === 'declined' ? `${fromOrg.name} نہیں آ سکتا`
      : why === 'command' ? `کمانڈ سینٹر نے آگے بھیجا: ${fromOrg.name} نے ${waitedS} سیکنڈ میں جواب نہیں دیا`
        : `${fromOrg.name} نے ${Math.round(ackTimeoutS(c.category, c.urgency))} سیکنڈ میں جواب نہیں دیا`
    const commandIds = await commandUserIds()

    const noUnit = async (reason: string): Promise<EscalationResult> => {
      trace({
        agent: 'dispatch', step: 'no_unit', cluster_id: c.id, report_id: row.report_id, status: 'skipped',
        output_summary: `no next unit after ${fromOrg.name}`, reason, data: { from_org_id: row.org_id, level },
      })
      await notifyUsers(commandIds, 'escalation', {
        title_en: `No unit answering: ${c.title_en ?? cat.en}`,
        title_ur: `کوئی یونٹ جواب نہیں دے رہا: ${c.title_ur ?? cat.ur}`,
        body_en: `${whyEn}. ${reason} Please act from the Command Centre.`,
        body_ur: `${whyUr}۔ براہ کرم کمانڈ سینٹر سے کارروائی کریں۔`,
      }, { cluster_id: c.id, report_id: row.report_id, url: '/command', data: { path: '/command', alarm: '1', level, from_org_id: row.org_id } })
      return { cluster_id: c.id, from_org_id: row.org_id, to_org_id: null, level }
    }

    if (row.escalation_level >= MAX_ESCALATION_LEVEL) return await noUnit(`Maximum escalation level (${MAX_ESCALATION_LEVEL}) reached.`)
    const point = parsePoint(c.centroid) ?? (row.lat != null && row.lng != null ? { lat: row.lat, lng: row.lng } : null)
    if (!point) return await noUnit('Incident has no location.')

    const { data: assignedRows } = await admin.from('assignments').select('org_id').eq('cluster_id', c.id)
    const assigned = new Set(((assignedRows ?? []) as { org_id: string }[]).map((r) => r.org_id))
    const category: Category = c.is_private ? 'safety' : c.category
    const cands = (await findCandidates(point.lat, point.lng, category, Boolean(c.is_demo))).filter((x) => !assigned.has(x.org_id))
    // a replacement of the same type first, then the playbook order
    const sameType = cands.filter((x) => x.org_type === fromOrg.org_type)
    const pool = sameType.length ? sameType : cands
    const scoringOf = (units: Candidate[], budgetMs?: number) =>
      buildScoring(units, point, { id: c.id, category, attributes: c.attributes, title_en: c.title_en, summary_en: c.summary_en }, budgetMs)
    let next: Picked | undefined = pickUnits(pool, category, { isPrivate: Boolean(c.is_private), scoring: await scoringOf(pool) })[0]
    if (!next) {
      // judge session with one demo unit per type (Islamabad mode): a temporary backup unit of the same type
      const backup = await demoBackupUnit(c, fromOrg.org_type, point, assigned)
      if (backup) {
        pool.push(backup)
        next = pickUnits([backup], category, { scoring: await scoringOf([backup], DISPATCH_FIRST_SCORING_MS) })[0]
      }
    }
    if (!next) return await noUnit('No other unit covers this point.')
    next.reason_en = `Escalated: ${whyEn}. ${next.reason_en}`
    next.reason_ur = `آگے بھیجا گیا: ${whyUr}۔ ${next.reason_ur}`

    const inserted = await insertAssignments(c.id, row.report_id ?? c.primary_report_id, [next], () => ({
      escalation_level: level, escalated_from: row.assignment_id, note: `Escalated from ${fromOrg.name}`,
    }))
    if (!inserted.length) return await noUnit('Could not create the next assignment.')
    await alertOwners(c, inserted, [next], { unconfirmed: false, escalatedFrom: fromOrg.name })
    await notifyUsers(commandIds, 'escalation', {
      title_en: `Escalated: ${c.title_en ?? cat.en}`,
      title_ur: `آگے بھیجا گیا: ${c.title_ur ?? cat.ur}`,
      body_en: `${whyEn}. ${next.org_name} alerted (level ${level}).`,
      body_ur: `${whyUr}۔ ${next.org_name} کو اطلاع دی گئی (درجہ ${level})۔`,
    }, { cluster_id: c.id, report_id: row.report_id, url: '/command', data: { path: '/command', level, from_org_id: row.org_id, to_org_id: next.org_id } })

    const cards = await actionCardsFor(c.id)
    tellReporters(c.id, cards, new Set([row.assignment_id, ...inserted.map((a) => a.id)]), 'escalated')
    trace({
      agent: why === 'command' ? 'command_advisor' : 'dispatch', step: 'escalate', cluster_id: c.id, report_id: row.report_id, public: true,
      input_summary: `${fromOrg.name}: ${why === 'declined' ? 'declined' : 'no acknowledgement'}`,
      output_summary: `${next.org_name} alerted (level ${level})`,
      reason: why === 'command'
        ? `${whyEn}. Next-best action accepted by the Command Centre: the nearest unit of the same type not yet alerted. The first unit stays alerted.`
        : `${whyEn}. Escalation timers are code (critical/high 60 s, medium 5 min, low/food 10 min).`,
      data: { from_org_id: row.org_id, to_org_id: next.org_id, level, why, candidates: pool.slice(0, 6).map((x) => ({ org_id: x.org_id, name: x.org_name, org_type: x.org_type, distance_m: Math.round(x.distance_m) })) },
    })
    return { cluster_id: c.id, from_org_id: row.org_id, to_org_id: next.org_id, to_org_name: next.org_name, level }
  } catch (e) {
    console.error('[escalate] failed', row.assignment_id, errMsg(e))
    return null
  }
}

/** Load one assignment as an escalation row (used by `decline`). */
export async function overdueRowFor(assignmentId: string): Promise<OverdueRow | null> {
  try {
    const { data, error } = await adminClient().from('assignments')
      .select('id, cluster_id, org_id, report_id, status, alerted_at, declined_at, escalation_level, clusters(category, urgency, status, is_demo, is_private, centroid)')
      .eq('id', assignmentId).maybeSingle()
    if (error || !data) return null
    const r = data as unknown as {
      id: string; cluster_id: string; org_id: string; report_id: string | null; status: string; alerted_at: string; declined_at: string | null
      escalation_level: number | null; clusters: { category: Category; urgency: Urgency; status: string; is_demo: boolean | null; is_private: boolean | null; centroid: unknown } | null
    }
    if (!r.clusters) return null
    const p = parsePoint(r.clusters.centroid)
    return {
      assignment_id: r.id, cluster_id: r.cluster_id, org_id: r.org_id, report_id: r.report_id, status: r.status, alerted_at: r.alerted_at,
      declined_at: r.declined_at, escalation_level: r.escalation_level ?? 0, category: r.clusters.category, urgency: r.clusters.urgency,
      cluster_status: r.clusters.status, cluster_is_demo: Boolean(r.clusters.is_demo), is_private: Boolean(r.clusters.is_private),
      lat: p?.lat ?? null, lng: p?.lng ?? null,
    }
  } catch {
    return null
  }
}

/** Escalate assignments past their ack timeout (or declined). Idempotent; never throws. */
export async function escalateOverdue(now?: Date): Promise<EscalationResult[]> {
  const nowDate = now ?? new Date()
  const nowIso = nowDate.toISOString()
  const nowMs = nowDate.getTime()
  background(careSweep().then(() => undefined))
  const rows = await overdueRows(nowIso)
  if (!rows.length) return []
  const admin = adminClient()
  const out: EscalationResult[] = []
  // skip an unacknowledged unit when another unit of the same type already acknowledged the incident
  const clusterIds = [...new Set(rows.map((r) => r.cluster_id))]
  const ackedTypes = new Map<string, Set<string>>()
  try {
    const { data } = await admin.from('assignments').select('cluster_id, status, acknowledged_at, organizations(org_type)')
      .in('cluster_id', clusterIds)
    for (const a of (data ?? []) as unknown as { cluster_id: string; status: string; acknowledged_at: string | null; organizations: { org_type: string } | null }[]) {
      if (a.acknowledged_at || a.status === 'claimed' || a.status === 'in_progress' || a.status === 'resolved') {
        const set = ackedTypes.get(a.cluster_id) ?? new Set<string>()
        if (a.organizations?.org_type) set.add(a.organizations.org_type)
        ackedTypes.set(a.cluster_id, set)
      }
    }
  } catch { /* best effort */ }
  const orgTypes = new Map<string, string>()
  try {
    const { data } = await admin.from('organizations').select('id, org_type').in('id', [...new Set(rows.map((r) => r.org_id))])
    for (const o of (data ?? []) as { id: string; org_type: string }[]) orgTypes.set(o.id, o.org_type)
  } catch { /* best effort */ }

  let done = 0
  for (const r of rows) {
    if (done >= 20) break
    if (r.cluster_status === 'resolved') continue
    const declined = Boolean(r.declined_at)
    // never re-alert stale history (legacy rows have no acknowledged_at): only alerts of the last few hours
    const since = Date.parse(declined ? r.declined_at as string : r.alerted_at)
    if (!Number.isFinite(since) || (nowMs - since) / 1000 > ESCALATION_MAX_AGE_S) continue
    if (!declined) {
      const age = (nowMs - Date.parse(r.alerted_at)) / 1000
      if (age < ackTimeoutS(r.category, r.urgency)) continue
      const t = orgTypes.get(r.org_id)
      if (t && ackedTypes.get(r.cluster_id)?.has(t)) continue
    }
    done += 1
    const res = await escalateAssignment(r, declined ? 'declined' : 'timeout', nowIso)
    if (res) out.push(res)
  }
  if (out.length) console.log(JSON.stringify({ fn: 'escalateOverdue', escalated: out.length }))
  return out
}
