// POST /command (spec §8 Command Advisor one-click actions; owner P2-command). verify_jwt = false; auth in code:
// command or admin role (or service role). Every action is traced as agent 'command_advisor' (the SQL RPCs write
// their own rows; broadcast is traced here) and shows in the "Why this?" drawer.
//   { action: 'merge', from_cluster_id, into_cluster_id, note? }    command_merge (reversible: merged_into)
//   { action: 'unmerge', merge_id }                                 command_unmerge
//   { action: 'reassign', assignment_id, to_org_id, note? }         command_reassign + push to the new unit
//   { action: 'broadcast', cluster_id, radius_km, message_en?, message_ur? }
//                                                                   warn citizens seen within N km (notifyUsers)
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import { type BilingualMessage, categoryLabel, notifyUsers } from '../_shared/notify.ts'
import { parsePoint } from '../_shared/geocode.ts'
import { adminClient, isServiceRequest, requireUser, userClient } from '../_shared/supabase.ts'
import { stripPhones, traceAwait } from '../_shared/trace.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BROADCAST_COOLDOWN_MS = 10 * 60_000

interface Body {
  action?: 'merge' | 'unmerge' | 'reassign' | 'broadcast'
  from_cluster_id?: string
  into_cluster_id?: string
  merge_id?: string
  assignment_id?: string
  to_org_id?: string
  cluster_id?: string
  radius_km?: number
  message_en?: string
  message_ur?: string
  note?: string
}

function uuid(v: unknown, name: string): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new HttpError(400, `${name} must be a uuid`, 'invalid_input')
  return v
}

function clean(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const s = stripPhones(v.replace(/\s+/g, ' ').trim()).slice(0, max)
  return s || null
}

async function roleOf(userId: string): Promise<string> {
  const { data } = await adminClient().from('profiles').select('role').eq('id', userId).maybeSingle()
  return String((data as { role?: string } | null)?.role ?? '')
}

function rpcError(e: { message?: string; code?: string } | null): never {
  const msg = e?.message ?? 'failed'
  if (/forbidden/i.test(msg)) throw new HttpError(403, 'Command Centre or admin only', 'forbidden')
  if (/not_found/i.test(msg)) throw new HttpError(404, msg, 'not_found')
  if (/invalid_input/i.test(msg)) throw new HttpError(400, msg, 'invalid_input')
  throw new HttpError(500, msg, e?.code ?? 'rpc_failed')
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed', 'method')
  const body = await readJson<Body>(req)
  const service = isServiceRequest(req)
  const user = service ? null : await requireUser(req)
  if (user) {
    const role = await roleOf(user.id)
    if (role !== 'command' && role !== 'admin') throw new HttpError(403, 'Command Centre or admin only', 'forbidden')
  }
  // RPCs run as the caller so auth.uid() / is_command() apply in SQL; scripts (service role) use the admin client
  const db = service ? adminClient() : userClient(req)

  switch (body.action) {
    case 'merge': {
      const from = uuid(body.from_cluster_id, 'from_cluster_id')
      const into = uuid(body.into_cluster_id, 'into_cluster_id')
      const { data, error } = await db.rpc('command_merge', { p_from: from, p_into: into, p_note: clean(body.note, 300) })
      if (error) rpcError(error)
      return json(data)
    }
    case 'unmerge': {
      const id = uuid(body.merge_id, 'merge_id')
      const { data, error } = await db.rpc('command_unmerge', { p_merge: id })
      if (error) rpcError(error)
      return json(data)
    }
    case 'reassign': {
      const aid = uuid(body.assignment_id, 'assignment_id')
      const org = uuid(body.to_org_id, 'to_org_id')
      const { data, error } = await db.rpc('command_reassign', { p_assignment: aid, p_to_org: org, p_note: clean(body.note, 200) })
      if (error) rpcError(error)
      const r = data as {
        ok: boolean; mode?: string; cluster_id?: string; assignment_id?: string; to_org_id?: string; to_org_name?: string
        to_owner_id?: string | null; category?: string; urgency?: string; title_en?: string | null; title_ur?: string | null
        distance_m?: number | null
      }
      let pushed = 0
      if (r?.ok && r.to_owner_id) {
        const cat = categoryLabel(r.category)
        const km = r.distance_m != null ? (r.distance_m / 1000).toFixed(1) : null
        const msg: BilingualMessage = {
          title_en: `Command Centre: ${cat.en} assigned to you`,
          title_ur: `کمانڈ سینٹر: ${cat.ur} آپ کے سپرد`,
          body_en: `${r.title_en ?? cat.en}${km ? ` — about ${km} km away` : ''}. Please acknowledge now.`,
          body_ur: `${r.title_ur ?? r.title_en ?? cat.ur}${km ? ` — تقریباً ${km} کلومیٹر` : ''}۔ براہ کرم فوراً منظور کریں۔`,
        }
        const urgent = r.urgency === 'critical' || r.urgency === 'high'
        const res = await notifyUsers([r.to_owner_id], 'new_assignment', msg, {
          cluster_id: r.cluster_id ?? null,
          url: '/dashboard',
          data: {
            path: '/dashboard', assignment_id: r.assignment_id, org_id: r.to_org_id, category: r.category,
            urgency: r.urgency, reassigned: '1', alarm: urgent ? '1' : undefined,
          },
        })
        pushed = res.tokens
      }
      const { to_owner_id: _owner, ...safe } = r ?? { ok: false }
      return json({ ...safe, pushed })
    }
    case 'broadcast': {
      const cid = uuid(body.cluster_id, 'cluster_id')
      const radiusKm = Math.min(10, Math.max(0.5, Number(body.radius_km) || 2))
      const admin = adminClient()
      const { data: c, error } = await admin.from('clusters')
        .select('id, category, urgency, status, title_en, title_ur, centroid, is_private, primary_report_id')
        .eq('id', cid).maybeSingle()
      if (error) throw new HttpError(500, error.message, 'db')
      if (!c) throw new HttpError(404, 'Incident not found', 'not_found')
      if (c.is_private) throw new HttpError(400, 'Private (SOS) incidents are never broadcast', 'private_incident')
      if (c.status === 'resolved') throw new HttpError(409, 'Incident is resolved', 'resolved')
      const point = parsePoint(c.centroid)
      if (!point) throw new HttpError(400, 'Incident has no location', 'no_location')

      const since = new Date(Date.now() - BROADCAST_COOLDOWN_MS).toISOString()
      const { data: recent } = await admin.from('agent_trace').select('id, created_at')
        .eq('cluster_id', cid).eq('agent', 'command_advisor').eq('step', 'broadcast').gte('created_at', since).limit(1)
      if (recent && recent.length) {
        throw new HttpError(429, 'A warning for this incident was sent in the last 10 minutes', 'recently_broadcast',
          { last_at: (recent[0] as { created_at: string }).created_at })
      }

      const t0 = Date.now()
      const { data: rows, error: tErr } = await admin.rpc('command_broadcast_targets', {
        p_lat: point.lat, p_lng: point.lng, p_radius_m: radiusKm * 1000,
      })
      if (tErr) throw new HttpError(500, tErr.message, 'targets_failed')
      const users = [...new Set(((rows ?? []) as { user_id: string }[]).map((r) => r.user_id).filter(Boolean))]
      const cat = categoryLabel(c.category)
      const titleEn = String(c.title_en ?? cat.en)
      const titleUr = String(c.title_ur ?? cat.ur)
      const customEn = clean(body.message_en, 200)
      const customUr = clean(body.message_ur, 200)
      const km = radiusKm % 1 === 0 ? String(radiusKm) : radiusKm.toFixed(1)
      const msg: BilingualMessage = {
        title_en: `Warning near you: ${cat.en}`,
        title_ur: `آپ کے قریب انتباہ: ${cat.ur}`,
        body_en: customEn ?? `${titleEn}. Within ${km} km of you — avoid the area and follow official instructions.`,
        body_ur: customUr ?? `${titleUr}۔ آپ سے ${km} کلومیٹر کے اندر — اس جگہ سے دور رہیں اور سرکاری ہدایات پر عمل کریں۔`,
      }
      const res = await notifyUsers(users, 'nearby_alert', msg, {
        cluster_id: cid,
        report_id: c.primary_report_id ?? null,
        url: `/pin/${cid}`,
        data: { category: String(c.category), urgency: String(c.urgency), broadcast: '1', radius_km: radiusKm },
      })
      await traceAwait({
        agent: 'command_advisor', step: 'broadcast', cluster_id: cid, report_id: c.primary_report_id ?? null,
        input_summary: `${cat.en} (${c.urgency}) — warn citizens within ${km} km`,
        output_summary: `Warning sent to ${res.notified} citizens (${res.tokens} devices)`,
        reason: 'Next-best action accepted by the Command Centre: a verified or urgent hazard, so people nearby '
          + 'are told to stay away. Recipients are people whose app reported a location in the last 48 h.',
        latency_ms: Date.now() - t0, status: users.length ? 'ok' : 'skipped', public: true,
        data: { radius_km: radiusKm, notified: res.notified, tokens: res.tokens, custom: Boolean(customEn || customUr) },
      })
      return json({ ok: true, cluster_id: cid, radius_km: radiusKm, notified: res.notified, devices: res.tokens })
    }
    default:
      throw new HttpError(400, 'Unknown action', 'bad_action')
  }
})
