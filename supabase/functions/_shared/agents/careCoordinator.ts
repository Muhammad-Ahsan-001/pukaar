// Care Coordinator agent (spec §8 "Coordination layer"; P2-coord). Cross-module workflows that run after dispatch
// has routed a cluster. SAFETY-CRITICAL CODE, NO AI: every rule below is code; every step writes agent_trace
// (agent 'care_coordinator'). It never delays the first alert: dispatchCluster() alerts first, then calls this.
//   trauma   accident + heavy bleeding / unconscious / not breathing -> Rescue 1122 (ALS first) + the nearest
//            capable hospital by road ETA (trauma / blood bank / ICU; burn unit for burns) + a suggested O- standby
//            near that hospital through the W8 path (qatraCore.ensureCareStandby -> SQL qatra_care_coordinator_check;
//            held until the hospital confirms, only then are donors asked).
//   flood    flood, or a water emergency (high / critical, people stranded, flooding words) -> Rescue 1122 + the
//            water authority + an NGO for food (food bank / shelter / health NGO).
//   medicine >= 3 Mil Gayi no-stock requests within 5 km in 24 h -> command_flags 'medicine_shortage'. Lives in SQL
//            (migration 20261204003100_p2_coord.sql, trigger on medicine_requests); scanMedicineShortage() re-runs it.
// Idempotent: units already alerted are skipped (assignments are unique on cluster + org), the standby is unique per
// cluster, and traces are written once per step per cluster.
import type { Category, OrgType, Urgency } from '../contract.ts'
import { CAPABILITY_LABEL, capabilityNeeds, normAnswer } from '../dispatchRules.ts'
import { type GeoPoint, parsePoint } from '../geocode.ts'
import { etaMinutes, etasTo, type EtaSource } from '../osrm.ts'
import { ensureCareStandby } from '../qatraCore.ts'
import { adminClient } from '../supabase.ts'
import { trace } from '../trace.ts'

/** One responder candidate (same shape as agents/dispatch.ts Candidate). */
export interface CareCandidate {
  org_id: string
  org_name: string
  org_type: OrgType
  owner_id: string
  distance_m: number
  capabilities: string[]
  is_demo: boolean
  via_demo_broadcast: boolean
}

export interface AddedUnit {
  assignment_id: string
  org_id: string
  org_name: string
  org_type: string
  eta_s: number | null
  eta_source: EtaSource | null
}

/** What dispatch lends the coordinator (dependency injection keeps the import graph acyclic). */
export interface CareDeps {
  findCandidates(lat: number, lng: number, category: Category, demo: boolean, limit?: number): Promise<CareCandidate[]>
  addUnits(clusterId: string, units: CareCandidate[], o: { reasonEn: string; reasonUr: string; note: string; category: Category }): Promise<AddedUnit[]>
}

export interface CareResult {
  workflow: 'trauma' | 'flood' | null
  added: AddedUnit[]
  standby_request_id: string | null
}

interface CareClusterRow {
  id: string
  category: Category
  urgency: Urgency
  status: string
  title_en: string | null
  summary_en: string | null
  centroid: unknown
  primary_report_id: string | null
  is_demo?: boolean | null
  is_private?: boolean | null
  attributes?: Record<string, { value_en?: string; value?: string } | string> | null
}

const NONE: CareResult = { workflow: null, added: [], standby_request_id: null }
const CAPABLE_HOSPITAL = ['trauma', 'blood_bank', 'icu']
const FLOOD_RE = /flood|selab|sailab|pani bhar|pani bhara|paani bhar|سیلاب|پانی بھر|ڈوب/i
const NGO_TYPES: OrgType[] = ['food_bank', 'shelter', 'health_ngo']

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Current facts of a cluster from clusters.attributes (mirror of report_attributes): key -> display value. */
export function factsOf(attributes: CareClusterRow['attributes']): Record<string, string> {
  const out: Record<string, string> = {}
  if (!attributes || typeof attributes !== 'object') return out
  for (const [k, v] of Object.entries(attributes)) {
    if (typeof v === 'string') out[k] = v
    else if (v && typeof v === 'object') out[k] = String(v.value_en ?? v.value ?? '')
  }
  return out
}

function affirmative(v: string | undefined): boolean {
  const s = normAnswer(v)
  if (s === 'yes') return true
  const n = Number(s.replace(/[^\d.]/g, ''))
  return /\d/.test(s) && Number.isFinite(n) && n > 0
}

/** Which workflow applies (code). */
export function careWorkflow(c: { category: Category; urgency: Urgency; title_en?: string | null; summary_en?: string | null }, facts: Record<string, string>): 'trauma' | 'flood' | null {
  const v = (k: string) => normAnswer(facts[k])
  if (c.category === 'accident' && (v('heavy_bleeding') === 'yes' || v('conscious') === 'no' || v('breathing') === 'no')) return 'trauma'
  if (c.category === 'flood') return 'flood'
  if (c.category === 'water') {
    const text = `${c.title_en ?? ''} ${c.summary_en ?? ''} ${facts.issue_type ?? ''}`
    if (c.urgency === 'high' || c.urgency === 'critical' || affirmative(facts.people_stranded) || FLOOD_RE.test(text)) return 'flood'
  }
  return null
}

async function assignedTypes(clusterId: string): Promise<Map<string, { org_id: string; name: string; capabilities: string[] }[]>> {
  const out = new Map<string, { org_id: string; name: string; capabilities: string[] }[]>()
  const { data } = await adminClient().from('assignments').select('org_id, organizations(name, org_type, capabilities)').eq('cluster_id', clusterId)
  for (const r of (data ?? []) as unknown as { org_id: string; organizations: { name: string; org_type: string; capabilities: string[] | null } | null }[]) {
    const t = r.organizations?.org_type
    if (!t) continue
    const list = out.get(t) ?? []
    list.push({ org_id: r.org_id, name: r.organizations?.name ?? '', capabilities: r.organizations?.capabilities ?? [] })
    out.set(t, list)
  }
  return out
}

async function tracedSteps(clusterId: string): Promise<Set<string>> {
  try {
    const { data } = await adminClient().from('agent_trace').select('step').eq('cluster_id', clusterId).eq('agent', 'care_coordinator').limit(100)
    return new Set(((data ?? []) as { step: string }[]).map((r) => r.step))
  } catch {
    return new Set()
  }
}

async function centersOf(ids: string[]): Promise<Map<string, GeoPoint>> {
  const out = new Map<string, GeoPoint>()
  if (!ids.length) return out
  try {
    const { data } = await adminClient().from('organizations').select('id, center').in('id', ids)
    for (const o of (data ?? []) as { id: string; center: unknown }[]) {
      const p = parsePoint(o.center)
      if (p) out.set(o.id, p)
    }
  } catch { /* best effort */ }
  return out
}

/** Geographic units first (nearest), then demo-broadcast units. */
function byReach(a: CareCandidate, b: CareCandidate): number {
  return Number(a.via_demo_broadcast) - Number(b.via_demo_broadcast) || a.distance_m - b.distance_m
}

const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`)
const kmUr = (m: number) => (m < 1000 ? `${Math.round(m)} میٹر` : `${(m / 1000).toFixed(1)} کلومیٹر`)

// ===================================================================================================== trauma

async function traumaWorkflow(c: CareClusterRow, point: GeoPoint, demo: boolean, facts: Record<string, string>, deps: CareDeps, done: Set<string>): Promise<CareResult> {
  const t0 = Date.now()
  const v = (k: string) => normAnswer(facts[k])
  const signals = [
    v('heavy_bleeding') === 'yes' ? 'heavy bleeding' : '',
    v('conscious') === 'no' ? 'unconscious' : '',
    v('breathing') === 'no' ? 'not breathing' : '',
  ].filter(Boolean)
  const needs = capabilityNeeds('accident', facts, `${c.title_en ?? ''} ${c.summary_en ?? ''}`)
  const burns = needs.some((n) => n.capability === 'burn_unit')
  if (!done.has('workflow')) {
    trace({
      agent: 'care_coordinator', step: 'workflow', cluster_id: c.id, report_id: c.primary_report_id, public: true,
      input_summary: `accident: ${signals.join(', ')}`,
      output_summary: 'Rescue 1122 (ALS) + nearest capable hospital + suggested O- blood standby',
      reason: 'Severe trauma: the casualty needs an advanced ambulance, a hospital ready to receive, and blood may be needed on arrival.',
      data: { workflow: 'trauma', signals, needs: needs.map((n) => n.capability) },
    })
  }
  const added: AddedUnit[] = []
  const have = await assignedTypes(c.id)

  // ---- 1. Rescue 1122 (ALS ambulance first)
  if (!have.get('rescue_1122')?.length) {
    const cands = (await deps.findCandidates(point.lat, point.lng, 'accident', demo, 12)).filter((x) => x.org_type === 'rescue_1122')
    cands.sort((a, b) => Number(b.capabilities.includes('als_ambulance')) - Number(a.capabilities.includes('als_ambulance')) || byReach(a, b))
    const pick = cands[0]
    if (pick) {
      const res = await deps.addUnits(c.id, [pick], {
        category: 'accident', note: 'Care Coordinator: ALS ambulance for severe trauma',
        reasonEn: `Care Coordinator: ${signals.join(' and ')} needs an ALS ambulance.`,
        reasonUr: 'نگہداشت رابطہ کار: شدید زخمی کے لیے اے ایل ایس ایمبولینس۔',
      })
      added.push(...res)
      if (res.length || !done.has('ensure_1122')) trace({
        agent: 'care_coordinator', step: 'ensure_1122', cluster_id: c.id, report_id: c.primary_report_id, public: true,
        output_summary: res.length ? `${pick.org_name} alerted${res[0]?.eta_s ? ` (~${etaMinutes(res[0].eta_s)} min)` : ''}` : `${pick.org_name} already alerted`,
        reason: pick.capabilities.includes('als_ambulance') ? 'Nearest Rescue 1122 unit with an ALS ambulance.' : 'Nearest Rescue 1122 unit (no ALS unit in range).',
        data: { org_id: pick.org_id, capabilities: pick.capabilities },
      })
    } else if (!done.has('ensure_1122')) {
      trace({
        agent: 'care_coordinator', step: 'ensure_1122', cluster_id: c.id, report_id: c.primary_report_id, status: 'skipped',
        output_summary: 'no Rescue 1122 unit covers this point', reason: 'Command Centre should send an ambulance manually.',
      })
    }
  } else if (!done.has('ensure_1122')) {
    const u = have.get('rescue_1122')![0]
    trace({
      agent: 'care_coordinator', step: 'ensure_1122', cluster_id: c.id, report_id: c.primary_report_id, public: true,
      output_summary: `${u.name} already alerted by dispatch`, reason: 'Dispatch already sent Rescue 1122.',
      data: { org_id: u.org_id, capabilities: u.capabilities },
    })
  }

  // ---- 2. nearest capable hospital by road ETA
  const want = burns ? ['burn_unit', ...CAPABLE_HOSPITAL] : CAPABLE_HOSPITAL
  const isCapable = (caps: string[]) => caps.some((x) => want.includes(x)) && (!burns || caps.includes('burn_unit'))
  const assignedHospital = (have.get('hospital') ?? []).find((h) => isCapable(h.capabilities))
  if (!assignedHospital) {
    const hosp = (await deps.findCandidates(point.lat, point.lng, 'accident', demo, 15)).filter((x) => x.org_type === 'hospital')
      .filter((x) => !x.via_demo_broadcast || x.distance_m <= 60_000 || demo)
    const centers = await centersOf(hosp.map((h) => h.org_id))
    const withPt = hosp.filter((h) => centers.has(h.org_id))
    const etas = await etasTo(withPt.map((h) => centers.get(h.org_id)!), point)
    const rows = hosp.map((h) => {
      const i = withPt.indexOf(h)
      const e = i >= 0 ? etas[i] : null
      return { h, eta_s: e?.eta_s ?? null, eta_source: e?.source ?? null, capable: isCapable(h.capabilities) }
    })
    rows.sort((a, b) => Number(b.capable) - Number(a.capable) || Number(a.h.via_demo_broadcast) - Number(b.h.via_demo_broadcast) ||
      (a.eta_s ?? 1e9) - (b.eta_s ?? 1e9) || a.h.distance_m - b.h.distance_m)
    const best = rows[0]
    if (best) {
      const min = etaMinutes(best.eta_s)
      const caps = best.h.capabilities.filter((x) => want.includes(x)).map((x) => CAPABILITY_LABEL[x]?.en ?? x)
      const capsUr = best.h.capabilities.filter((x) => want.includes(x)).map((x) => CAPABILITY_LABEL[x]?.ur ?? x)
      const res = await deps.addUnits(c.id, [best.h], {
        category: 'accident', note: 'Care Coordinator: prepare to receive casualties',
        reasonEn: `Care Coordinator: nearest capable hospital${caps.length ? ` (${caps.join(', ')})` : ''}${min ? `, ~${min} min by road` : ''}. Prepare to receive casualties.`,
        reasonUr: `نگہداشت رابطہ کار: قریب ترین موزوں ہسپتال${capsUr.length ? ` (${capsUr.join('، ')})` : ''}${min ? `، سڑک سے تقریباً ${min} منٹ` : ''}۔ زخمیوں کو وصول کرنے کی تیاری کریں۔`,
      })
      added.push(...res)
      if (res.length || !done.has('hospital_informed')) trace({
        agent: 'care_coordinator', step: 'hospital_informed', cluster_id: c.id, report_id: c.primary_report_id, public: true,
        input_summary: `${rows.length} hospital(s) in range; needs ${want.join(' / ')}`,
        output_summary: `${best.h.org_name}${min ? ` (~${min} min by road)` : ''} — informed`,
        reason: best.capable
          ? `Nearest hospital by ${best.eta_source === 'osrm' ? 'road ETA (OSRM)' : 'estimated road time'} with ${caps.join(', ') || 'the needed capability'}.`
          : 'No hospital with the needed capability in range: nearest hospital instead.',
        latency_ms: Date.now() - t0,
        data: {
          candidates: rows.slice(0, 6).map((r, k) => ({
            org_id: r.h.org_id, name: r.h.org_name, org_type: r.h.org_type, distance_m: Math.round(r.h.distance_m), eta_s: r.eta_s,
            chosen: k === 0, eta_source: r.eta_source, capabilities: r.h.capabilities,
            why_en: k === 0 ? `Chosen: ${r.capable ? 'capable' : 'nearest'} hospital${etaMinutes(r.eta_s) ? `, ~${etaMinutes(r.eta_s)} min` : ''}.`
              : r.capable ? 'Capable, but further by road.' : `Lacks ${want.join(' / ')}.`,
            why_ur: k === 0 ? 'منتخب: قریب ترین موزوں ہسپتال۔' : r.capable ? 'موزوں، مگر سڑک سے زیادہ دور۔' : 'مطلوبہ سہولت موجود نہیں۔',
          })),
        },
      })
    } else if (!done.has('hospital_informed')) {
      trace({
        agent: 'care_coordinator', step: 'hospital_informed', cluster_id: c.id, report_id: c.primary_report_id, status: 'skipped',
        output_summary: 'no hospital covers this point', reason: 'No approved hospital in range for this accident.',
      })
    }
  } else if (!done.has('hospital_informed')) {
    trace({
      agent: 'care_coordinator', step: 'hospital_informed', cluster_id: c.id, report_id: c.primary_report_id, public: true,
      output_summary: `${assignedHospital.name} already informed by dispatch`,
      reason: `Already alerted and has ${assignedHospital.capabilities.filter((x) => want.includes(x)).join(', ')}.`,
      data: { org_id: assignedHospital.org_id, capabilities: assignedHospital.capabilities },
    })
  }

  // ---- 3. suggested O- standby near that hospital (W8 path; the hospital confirms before any donor is asked)
  const standby = await ensureCareStandby(c.id)
  if (standby && !done.has('standby_linked')) {
    trace({
      agent: 'care_coordinator', step: 'standby_linked', cluster_id: c.id, report_id: c.primary_report_id, blood_request_id: standby.id, public: true,
      output_summary: `${standby.units} unit(s) O- standby suggested at ${standby.hospital_name ?? 'the hospital'} — ${standby.status === 'held' ? 'waiting for the hospital to confirm' : standby.status}`,
      reason: 'O- is the universal red-cell donor. Donors near the hospital are asked only after the hospital confirms (Qatra).',
      data: { blood_request_id: standby.id, status: standby.status, hospital_org_id: standby.hospital_org_id },
    })
  } else if (!standby && !done.has('standby_skipped') && !done.has('standby_linked')) {
    trace({
      agent: 'care_coordinator', step: 'standby_skipped', cluster_id: c.id, report_id: c.primary_report_id, status: 'skipped',
      output_summary: 'no O- standby yet', reason: 'The Qatra standby needs a dispatched accident and a capable hospital in range.',
    })
  }
  return { workflow: 'trauma', added, standby_request_id: standby?.id ?? null }
}

// ===================================================================================================== flood

async function floodWorkflow(c: CareClusterRow, point: GeoPoint, demo: boolean, deps: CareDeps, done: Set<string>): Promise<CareResult> {
  const t0 = Date.now()
  if (!done.has('workflow')) {
    trace({
      agent: 'care_coordinator', step: 'workflow', cluster_id: c.id, report_id: c.primary_report_id, public: true,
      input_summary: `${c.category} / ${c.urgency}`,
      output_summary: 'Rescue 1122 + water authority + NGO for food',
      reason: 'Flood / water emergency: rescue, the water authority to fix the cause, and food for affected families.',
      data: { workflow: 'flood' },
    })
  }
  const have = await assignedTypes(c.id)
  const steps: { label: string; labelUr: string; types: OrgType[]; category: Category; why: string; whyUr: string }[] = [
    { label: 'Rescue 1122', labelUr: 'ریسکیو 1122', types: ['rescue_1122'], category: 'flood', why: 'rescue and evacuation', whyUr: 'ریسکیو اور انخلا' },
    { label: 'water authority', labelUr: 'واٹر اتھارٹی', types: ['water'], category: 'flood', why: 'drainage and water supply', whyUr: 'نکاسی اور پانی کی فراہمی' },
    { label: 'NGO (food)', labelUr: 'این جی او (کھانا)', types: NGO_TYPES, category: 'food', why: 'food for affected families', whyUr: 'متاثرہ خاندانوں کے لیے کھانا' },
  ]
  const added: AddedUnit[] = []
  const lines: Record<string, unknown>[] = []
  for (const s of steps) {
    const existing = s.types.flatMap((t) => have.get(t) ?? [])
    if (existing.length) {
      lines.push({ need: s.label, status: 'already_alerted', org_id: existing[0].org_id, name: existing[0].name })
      continue
    }
    let cands = (await deps.findCandidates(point.lat, point.lng, s.category, demo, 12)).filter((x) => s.types.includes(x.org_type))
    if (!cands.length && s.category !== 'flood') {
      cands = (await deps.findCandidates(point.lat, point.lng, 'flood', demo, 12)).filter((x) => s.types.includes(x.org_type))
    }
    cands.sort((a, b) => s.types.indexOf(a.org_type) - s.types.indexOf(b.org_type) || byReach(a, b))
    const pick = cands[0]
    if (!pick) {
      lines.push({ need: s.label, status: 'none_in_range' })
      continue
    }
    const res = await deps.addUnits(c.id, [pick], {
      category: s.category, note: `Care Coordinator: ${s.why}`,
      reasonEn: `Care Coordinator: ${s.label} for ${s.why} (${km(pick.distance_m)} away).`,
      reasonUr: `نگہداشت رابطہ کار: ${s.labelUr} برائے ${s.whyUr} (${kmUr(pick.distance_m)} دور)۔`,
    })
    added.push(...res)
    lines.push({ need: s.label, status: res.length ? 'alerted' : 'already_alerted', org_id: pick.org_id, name: pick.org_name, eta_s: res[0]?.eta_s ?? null })
  }
  if (added.length || !done.has('ensure_units')) {
    trace({
      agent: 'care_coordinator', step: 'ensure_units', cluster_id: c.id, report_id: c.primary_report_id, public: true,
      output_summary: lines.map((l) => `${l.need}: ${l.status === 'none_in_range' ? 'none in range' : `${l.name} (${String(l.status).replace('_', ' ')})`}`).join(' · '),
      reason: 'Each part of the flood response has its own owner; units already alerted are not alerted twice.',
      latency_ms: Date.now() - t0,
      status: lines.some((l) => l.status === 'none_in_range') ? 'skipped' : 'ok',
      data: {
        candidates: lines.filter((l) => l.org_id).map((l) => ({
          org_id: l.org_id, name: l.name, eta_s: l.eta_s ?? null, chosen: true,
          why_en: `${l.need}: ${String(l.status).replace('_', ' ')}`, why_ur: String(l.need),
        })),
        lines,
      },
    })
  }
  return { workflow: 'flood', added, standby_request_id: null }
}

// ===================================================================================================== entry points

/** Run the Care Coordinator for one cluster (after dispatch). Idempotent; never throws. */
export async function runCareCoordinator(clusterId: string, deps: CareDeps, o: { demo?: boolean; lat?: number; lng?: number } = {}): Promise<CareResult> {
  try {
    const { data, error } = await adminClient().from('clusters').select('*').eq('id', clusterId).maybeSingle()
    if (error || !data) return NONE
    const c = data as CareClusterRow
    if (c.status === 'resolved' || c.is_private) return NONE
    const facts = factsOf(c.attributes)
    const wf = careWorkflow(c, facts)
    if (!wf) return NONE
    const centre = parsePoint(c.centroid)
    const point = typeof o.lat === 'number' && typeof o.lng === 'number' && Number.isFinite(o.lat) && Number.isFinite(o.lng)
      ? { lat: o.lat, lng: o.lng } : centre
    if (!point) return NONE
    const demo = Boolean(o.demo || c.is_demo)
    const done = await tracedSteps(c.id)
    return wf === 'trauma'
      ? await traumaWorkflow(c, point, demo, facts, deps, done)
      : await floodWorkflow(c, point, demo, deps, done)
  } catch (e) {
    console.error('[care] runCareCoordinator failed', clusterId, errMsg(e))
    return NONE
  }
}

/** Should the coordinator look at this cluster at all? (cheap pre-check on a loaded cluster row) */
export function careApplies(c: { category: Category; urgency: Urgency; status: string; is_private?: boolean | null; title_en?: string | null; summary_en?: string | null; attributes?: CareClusterRow['attributes'] }): boolean {
  if (c.status === 'resolved' || c.is_private) return false
  return careWorkflow(c, factsOf(c.attributes ?? null)) !== null
}

/** Re-run the SQL medicine-shortage rule over the last 24 h (Command Centre refresh). Returns flags touched. */
export async function scanMedicineShortage(): Promise<number> {
  try {
    const { data, error } = await adminClient().rpc('cc_medicine_shortage_scan')
    if (error) {
      console.warn('[care] medicine shortage scan failed', error.message)
      return 0
    }
    return typeof data === 'number' ? data : 0
  } catch {
    return 0
  }
}

