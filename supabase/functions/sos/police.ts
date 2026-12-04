// SOS police routing (docs/CONTRACT-PUKAAR.md §8.3, §8.5). Owner: W7. SAFETY-CRITICAL CODE, NO AI.
//   find_responders_v2('safety', judge-session demo broadcast) — fallback find_responders + a TS demo broadcast over
//   organizations.receives_all_demo_alerts — police first (other safety responders only when no police unit covers the
//   point) — at most ROUTE_MAX_ORGS geographic units + demo-broadcast police (one per owner, cap 6) — my_location with
//   nobody near: ensure_offset_demo_units (W2) and retry once — assignments (idempotent on cluster_id + org_id) with
//   reason / straight-line ETA / score — 'sos_alert' notifications with the full-screen alarm flag — trace
//   pick_units + alert_sent (public) on the SOS session. Never throws.
import { ROUTE_MAX_ORGS, straightLineEtaS } from '../_shared/dispatchRules.ts'
import { distanceM, parsePoint } from '../_shared/geocode.ts'
import { background } from '../_shared/http.ts'
import { type BilingualMessage, notifyUsers } from '../_shared/notify.ts'
import { adminClient } from '../_shared/supabase.ts'
import { trace } from '../_shared/trace.ts'
import type { RoutedOrg } from '../_shared/types.ts'

const MAX_DEMO_BROADCAST = 6

interface Candidate {
  org_id: string
  org_name: string
  org_type: string
  owner_id: string
  distance_m: number
  is_demo: boolean
  via_demo_broadcast: boolean
}

interface Picked extends Candidate {
  eta_s: number | null
  score: number
  reason_en: string
  reason_ur: string
}

export interface PoliceRouteInput {
  clusterId: string
  reportId: string | null
  sessionId: string
  lat: number
  lng: number
  /** judge session (§8.3): demo responder accounts ring too */
  demo: boolean
  locationMode: string | null
  silent: boolean
  msg: BilingualMessage
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function isMissingFn(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST202' || e.code === '42883' || /could not find the function|does not exist/i.test(e.message ?? '')))
}

function isMissingColumn(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST204' || e.code === '42703' || /column .* does not exist|could not find the .* column/i.test(e.message ?? '')))
}

export function kmText(m: number | null | undefined): { en: string; ur: string } {
  if (m == null || !Number.isFinite(m)) return { en: '', ur: '' }
  return m < 1000
    ? { en: `${Math.round(m)} m`, ur: `${Math.round(m)} میٹر` }
    : { en: `${(m / 1000).toFixed(1)} km`, ur: `${(m / 1000).toFixed(1)} کلومیٹر` }
}

/** Responders for the point, category 'safety': geographic first, then the judge-session demo broadcast. */
async function findCandidates(lat: number, lng: number, demo: boolean): Promise<Candidate[]> {
  const admin = adminClient()
  try {
    const { data, error } = await admin.rpc('find_responders_v2', {
      p_lat: lat, p_lng: lng, p_category: 'safety', p_limit: 10, p_demo: demo, p_capability: null,
    })
    if (!error) {
      return ((data ?? []) as Candidate[]).map((c) => ({
        ...c,
        distance_m: Number(c.distance_m ?? 0),
        is_demo: Boolean(c.is_demo),
        via_demo_broadcast: Boolean(c.via_demo_broadcast),
      }))
    }
    if (!isMissingFn(error)) console.warn('[sos-police] find_responders_v2 failed, falling back', error.message)
  } catch (e) {
    console.warn('[sos-police] find_responders_v2 threw, falling back', errMsg(e))
  }
  const out: Candidate[] = []
  try {
    const { data, error } = await admin.rpc('find_responders', { p_lat: lat, p_lng: lng, p_category: 'safety', p_limit: 10 })
    if (error) console.error('[sos-police] find_responders failed', error.message)
    for (const r of (data ?? []) as { org_id: string; org_name: string; org_type: string; owner_id: string; distance_m: number }[]) {
      out.push({ ...r, distance_m: Number(r.distance_m ?? 0), is_demo: false, via_demo_broadcast: false })
    }
  } catch (e) {
    console.error('[sos-police] find_responders threw', errMsg(e))
  }
  if (demo) {
    try {
      const { data, error } = await admin.from('organizations')
        .select('id, name, org_type, owner_id, center, is_demo, expires_at, available')
        .eq('approved', true).eq('receives_all_demo_alerts', true).contains('categories', ['safety']).limit(20)
      if (!error) {
        const owners = new Set(out.map((c) => c.owner_id))
        const now = Date.now()
        for (const o of (data ?? []) as {
          id: string; name: string; org_type: string; owner_id: string; center: unknown
          is_demo: boolean | null; expires_at: string | null; available: boolean | null
        }[]) {
          if (owners.has(o.owner_id) || o.available === false) continue
          if (o.expires_at && Date.parse(o.expires_at) <= now) continue
          const p = parsePoint(o.center)
          out.push({
            org_id: o.id, org_name: o.name, org_type: o.org_type, owner_id: o.owner_id,
            distance_m: p ? distanceM(p, { lat, lng }) : 0, is_demo: Boolean(o.is_demo), via_demo_broadcast: true,
          })
          owners.add(o.owner_id)
          if (out.filter((c) => c.via_demo_broadcast).length >= MAX_DEMO_BROADCAST) break
        }
      }
    } catch { /* demo broadcast is best effort */ }
  }
  return out
}

function reasonOf(c: Candidate, etaS: number | null): { en: string; ur: string } {
  const d = kmText(c.distance_m)
  const min = etaS != null ? Math.max(1, Math.round(etaS / 60)) : null
  if (c.via_demo_broadcast) {
    return {
      en: `Demo police account: receives every judge-session SOS (${d.en} away).`,
      ur: `ڈیمو پولیس اکاؤنٹ: ہر ڈیمو ایس او ایس اسے بھی جاتا ہے (${d.ur} دور)۔`,
    }
  }
  if (c.org_type !== 'police') {
    return {
      en: `No police unit covers this point; nearest safety responder: ${d.en}.`,
      ur: `اس جگہ کوئی پولیس یونٹ نہیں؛ قریب ترین حفاظتی ٹیم: ${d.ur}۔`,
    }
  }
  return {
    en: `Nearest police unit covering this point: ${d.en}${min ? `, about ${min} min by road (estimate)` : ''}. SOS goes to police only.`,
    ur: `اس جگہ کو کور کرنے والا قریب ترین پولیس یونٹ: ${d.ur}${min ? `، سڑک سے تقریباً ${min} منٹ (اندازہ)` : ''}۔ ایس او ایس صرف پولیس کو جاتا ہے۔`,
  }
}

/** Police first (nearest), max ROUTE_MAX_ORGS geographic; plus demo-broadcast police (one per owner, cap 6). */
export function pickPolice(cands: Candidate[], exclude: Set<string>): Picked[] {
  const pool = cands.filter((c) => !exclude.has(c.org_id))
  const geo = pool.filter((c) => !c.via_demo_broadcast).sort((a, b) => a.distance_m - b.distance_m)
  const anyPolice = cands.some((c) => c.org_type === 'police')
  const geoPick = (geo.some((c) => c.org_type === 'police') ? geo.filter((c) => c.org_type === 'police') : anyPolice ? [] : geo)
    .slice(0, ROUTE_MAX_ORGS)
  const chosen: Candidate[] = [...geoPick]
  const owners = new Set(chosen.map((c) => c.owner_id))
  const demo = pool.filter((c) => c.via_demo_broadcast && (c.org_type === 'police' || !anyPolice))
    .sort((a, b) => a.distance_m - b.distance_m)
  for (const c of demo) {
    if (owners.has(c.owner_id)) continue
    if (chosen.filter((x) => x.via_demo_broadcast).length >= MAX_DEMO_BROADCAST) break
    chosen.push(c)
    owners.add(c.owner_id)
  }
  return chosen.map((c) => {
    const far = c.via_demo_broadcast && c.distance_m > 50_000
    const eta = far ? null : straightLineEtaS(c.distance_m)
    const r = reasonOf(c, eta)
    const etaMin = eta == null ? 30 : eta / 60
    const suitability = c.org_type === 'police' ? 1 : 0.6
    return { ...c, eta_s: eta, score: Math.round(suitability * (1 / (1 + etaMin / 15)) * 1000) / 1000, reason_en: r.en, reason_ur: r.ur }
  })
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

async function insertAssignments(i: PoliceRouteInput, picked: Picked[]): Promise<{ id: string; org_id: string; distance_m: number | null }[]> {
  if (!picked.length) return []
  const admin = adminClient()
  const note = i.silent ? 'SOS alert — SILENT: do not call the phone' : 'SOS alert'
  const base = (p: Picked) => ({
    cluster_id: i.clusterId, report_id: i.reportId, org_id: p.org_id, status: 'alerted', distance_m: Math.round(p.distance_m ?? 0), note,
  })
  let res = await admin.from('assignments').upsert(picked.map((p) => ({
    ...base(p),
    eta_s: p.eta_s, eta_source: p.eta_s != null ? 'straight_line' : null, score: p.score,
    reason_en: p.reason_en, reason_ur: p.reason_ur, via_demo_broadcast: p.via_demo_broadcast,
  })), { onConflict: 'cluster_id,org_id', ignoreDuplicates: true }).select('id, org_id, distance_m')
  if (res.error && isMissingColumn(res.error)) {
    console.warn('[sos-police] assignments: Pukaar columns missing (migration not applied?) — legacy insert')
    res = await admin.from('assignments').upsert(picked.map(base), { onConflict: 'cluster_id,org_id', ignoreDuplicates: true })
      .select('id, org_id, distance_m')
  }
  if (res.error) {
    console.error('[sos-police] assignments upsert failed', res.error.message)
    return []
  }
  return (res.data ?? []) as { id: string; org_id: string; distance_m: number | null }[]
}

/** Alert police for a private SOS cluster. Returns every organisation routed for the cluster. Never throws. */
export async function routePolice(i: PoliceRouteInput): Promise<RoutedOrg[]> {
  const t0 = Date.now()
  try {
    const admin = adminClient()
    const { data: existingRows } = await admin.from('assignments').select('org_id').eq('cluster_id', i.clusterId)
    const existing = new Set(((existingRows ?? []) as { org_id: string }[]).map((r) => r.org_id))

    let cands = await findCandidates(i.lat, i.lng, i.demo)
    let createdDemo = 0
    if (!cands.some((c) => !c.via_demo_broadcast) && i.locationMode === 'my_location') {
      try {
        const { data, error } = await admin.rpc('ensure_offset_demo_units', { p_lat: i.lat, p_lng: i.lng })
        if (error) console.warn('[sos-police] ensure_offset_demo_units failed', error.message)
        createdDemo = Array.isArray(data) ? data.length : 0
        if (createdDemo) {
          trace({
            agent: 'dispatch', step: 'demo_units_created', cluster_id: i.clusterId, report_id: i.reportId, sos_session_id: i.sessionId,
            output_summary: `${createdDemo} temporary demo unit(s) placed near the SOS (24 h)`,
            reason: 'My-location mode and no police unit covers this point.',
          })
          cands = await findCandidates(i.lat, i.lng, i.demo)
        }
      } catch (e) {
        console.warn('[sos-police] ensure_offset_demo_units threw', errMsg(e))
      }
    }

    const picked = pickPolice(cands, existing)
    const inserted = await insertAssignments(i, picked)
    const byOrg = new Map(picked.map((p) => [p.org_id, p]))
    const pushed = new Map<string, number>()
    // The assignment rows above already ring the dashboards (realtime). Pushes + in-app rows go out in the background
    // so a slow FCM call never delays the phone's "police alerted" answer (the panic call has a client timeout).
    background(Promise.all(inserted.map(async (a) => {
      const p = byOrg.get(a.org_id)
      if (!p?.owner_id) return
      const d = kmText(a.distance_m)
      const res = await notifyUsers([p.owner_id], 'sos_alert', {
        title_en: i.msg.title_en,
        title_ur: i.msg.title_ur,
        body_en: [i.msg.body_en, d.en ? `${d.en} from you` : ''].filter(Boolean).join(' · '),
        body_ur: [i.msg.body_ur, d.ur ? `آپ سے ${d.ur}` : ''].filter(Boolean).join(' · '),
      }, {
        cluster_id: i.clusterId,
        report_id: i.reportId,
        url: '/dashboard',
        data: {
          path: '/dashboard', assignment_id: a.id, org_id: a.org_id, category: 'safety', urgency: 'critical', status: 'unconfirmed',
          sos: true, sos_session_id: i.sessionId, alarm: '1', ...(i.silent ? { silent_sos: '1' } : {}),
        },
      })
      pushed.set(a.org_id, res.tokens)
    })))

    if (inserted.length) {
      const nowIso = new Date().toISOString()
      const { error } = await admin.from('clusters').update({ routed_at: nowIso, first_alerted_at: nowIso, dispatched_first: true })
        .eq('id', i.clusterId).is('routed_at', null)
      if (error && isMissingColumn(error)) {
        await admin.from('clusters').update({ routed_at: nowIso }).eq('id', i.clusterId).is('routed_at', null)
      }
    }

    const ms = Date.now() - t0
    const chosen = new Set(picked.map((p) => p.org_id))
    if (picked.length) {
      trace({
        agent: 'dispatch', step: 'pick_units', cluster_id: i.clusterId, report_id: i.reportId, sos_session_id: i.sessionId,
        input_summary: `SOS at ${i.lat.toFixed(4)},${i.lng.toFixed(4)}; ${cands.length} candidate(s)`,
        output_summary: picked.map((p) => `${p.org_name}${p.eta_s ? ` (~${Math.max(1, Math.round(p.eta_s / 60))} min)` : ''}`).join(', '),
        reason: `SOS rule (code): police only, nearest first, max ${ROUTE_MAX_ORGS}${picked.some((p) => p.via_demo_broadcast) ? ' + demo broadcast' : ''}. ETA = straight line x 1.4 at 30 km/h.`,
        latency_ms: ms, public: true,
        data: {
          candidates: cands.slice(0, 12).map((c) => ({
            org_id: c.org_id, name: c.org_name, org_type: c.org_type, distance_m: Math.round(c.distance_m),
            chosen: chosen.has(c.org_id), via_demo_broadcast: c.via_demo_broadcast,
            why_en: byOrg.get(c.org_id)?.reason_en ?? (existing.has(c.org_id) ? 'Already alerted.' : 'Not chosen: police only / enough closer units.'),
            why_ur: byOrg.get(c.org_id)?.reason_ur ?? (existing.has(c.org_id) ? 'پہلے ہی اطلاع دی جا چکی ہے۔' : 'منتخب نہیں ہوا۔'),
          })),
        },
      })
      if (inserted.length) {
        trace({
          agent: 'dispatch', step: 'alert_sent', cluster_id: i.clusterId, report_id: i.reportId, sos_session_id: i.sessionId,
          output_summary: `alerted ${inserted.length} police unit(s) with full-screen alarm${i.silent ? ' (silent SOS: do not call the phone)' : ''}`,
          reason: 'SOS never waits for AI: dispatched on the first signal (button / Guardian / Hamdard) with the location.',
          public: true, data: { assignment_ids: inserted.map((a) => a.id) },
        })
      }
    } else if (!existing.size) {
      trace({
        agent: 'dispatch', step: 'no_unit', cluster_id: i.clusterId, report_id: i.reportId, sos_session_id: i.sessionId, status: 'skipped',
        input_summary: `SOS at ${i.lat.toFixed(4)},${i.lng.toFixed(4)}`, output_summary: 'no police unit covers this point',
        reason: 'No approved police or safety responder in range; the user is shown the 15 / 1122 call buttons.', latency_ms: ms,
      })
    }
    console.log(JSON.stringify({
      fn: 'sos_police', cluster_id: i.clusterId, demo: i.demo, candidates: cands.length, picked: picked.length,
      inserted: inserted.length, demo_units: createdDemo, ms,
    }))
    return await routedFor(i.clusterId, pushed)
  } catch (e) {
    console.error('[sos-police] routePolice failed', errMsg(e))
    return await routedFor(i.clusterId)
  }
}
