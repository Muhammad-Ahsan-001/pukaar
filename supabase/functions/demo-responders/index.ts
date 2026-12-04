// POST /demo-responders {lat, lng, radius_m?} -> DemoRespondersResponse (docs/CONTRACT-PUKAAR.md §4.1, owner W2).
// My-location mode: make sure temporary demo responder units (Rescue 1122, fire, police, hospital, pharmacy, food bank)
// exist around the caller's point so the full alarm loop works anywhere in Pakistan. Any signed-in user (anonymous
// included). verify_jwt = false; auth is done in code. Creation is capped per user (in memory) and globally (SQL).
import type { DemoRespondersRequest, DemoRespondersResponse } from '../_shared/contract.ts'
import { ensureDemoUnits } from '../_shared/demoUnits.ts'
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import { requireUser } from '../_shared/supabase.ts'
import { trace } from '../_shared/trace.ts'

/** Per-user calls that may create units: at most 8 per 10 minutes per warm instance (best-effort). */
const WINDOW_MS = 10 * 60 * 1000
const MAX_CALLS = 8
const calls = new Map<string, number[]>()

function allow(userId: string): boolean {
  const now = Date.now()
  const recent = (calls.get(userId) ?? []).filter((t) => now - t < WINDOW_MS)
  if (recent.length >= MAX_CALLS) {
    calls.set(userId, recent)
    return false
  }
  recent.push(now)
  calls.set(userId, recent)
  if (calls.size > 5000) calls.clear()
  return true
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const t0 = performance.now()
  const user = await requireUser(req)
  const body = await readJson<Partial<DemoRespondersRequest>>(req)
  const lat = num(body?.lat)
  const lng = num(body?.lng)
  if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new HttpError(400, 'lat and lng are required numbers', 'bad_request')
  }
  const radius = num(body?.radius_m)
  const radiusM = radius === null ? 8000 : Math.min(Math.max(radius, 1000), 15000)

  if (!allow(user.id)) throw new HttpError(429, 'Too many requests, try again in a few minutes', 'rate_limited')

  const res: DemoRespondersResponse = await ensureDemoUnits(lat, lng, { radiusM, timeoutMs: 8000 })

  if (res.created > 0) {
    trace({
      agent: 'dispatch',
      step: 'demo_units_created',
      input_summary: `my-location demo units near ${lat.toFixed(2)}, ${lng.toFixed(2)}`,
      output_summary: `${res.created} created, ${res.existing} already serving: ${res.covered_types.join(', ')}`,
      reason: 'No responder of these types served the point; temporary demo units (24 h) were placed at nearby OSM places or plausible offsets.',
      latency_ms: Math.round(performance.now() - t0),
      status: 'ok',
      data: {
        units: res.units.map((u) => ({ org_id: u.org_id, org_type: u.org_type, source: u.source })),
      },
    })
  }
  return json(res)
})
