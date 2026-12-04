// Proactive Hamdard (spec §2.8) — server helpers. Owner: P2-proactive.
// Messages are generated in SQL (triggers + proactive_scan in 20261204003300_p2_proactive.sql), never by AI. This
// module lists them, records answers (ratings -> report_ratings), and pushes unpushed rows through notifyUsers().
import { notifyUsers } from './notify.ts'
import { adminClient } from './supabase.ts'
import { trace } from './trace.ts'

export type ProactiveKind = 'hazard_nearby' | 'blood_match' | 'report_followup' | 'sos_checkin' | 'food_update'
export type ProactiveAction = 'none' | 'open' | 'yes_no' | 'rating' | 'checkin'

export interface ProactiveMessage {
  id: string
  user_id: string
  kind: ProactiveKind
  ref_id: string
  title_en: string
  title_ur: string
  body_en: string
  body_ur: string
  payload: Record<string, unknown>
  action: ProactiveAction
  created_at: string
  read_at: string | null
  responded_at: string | null
  response: string | null
  pushed_at: string | null
  expires_at: string | null
}

const COLS = 'id, user_id, kind, ref_id, title_en, title_ur, body_en, body_ur, payload, action, created_at, read_at, responded_at, response, pushed_at, expires_at'

/** Allowed answers per kind (validated in code). */
export const RESPONSES: Record<ProactiveKind, readonly string[]> = {
  hazard_nearby: ['ok'],
  food_update: ['ok'],
  blood_match: ['yes', 'no'],
  report_followup: ['1', '2', '3', '4', '5', 'ok'],
  sos_checkin: ['safe', 'help'],
}

export function isProactiveResponse(kind: ProactiveKind, r: unknown): r is string {
  return typeof r === 'string' && (RESPONSES[kind] ?? []).includes(r)
}

/** Catch-up + hazard check for one user at the client's point. Never throws. */
export async function scanFor(userId: string, point: { lat: number; lng: number } | null): Promise<number> {
  const { data, error } = await adminClient().rpc('proactive_scan', {
    p_user: userId, p_lat: point?.lat ?? null, p_lng: point?.lng ?? null,
  })
  if (error) {
    console.warn('[proactive] scan failed', error.message)
    return 0
  }
  return typeof data === 'number' ? data : 0
}

/** The user's live inbox: not expired, last 7 days, newest first. */
export async function listFor(userId: string, limit = 20): Promise<ProactiveMessage[]> {
  const nowIso = new Date().toISOString()
  const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString()
  const { data, error } = await adminClient().from('proactive_messages').select(COLS)
    .eq('user_id', userId)
    .gte('created_at', since)
    .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
    .order('created_at', { ascending: false })
    .limit(Math.max(1, Math.min(limit, 50)))
  if (error) {
    console.warn('[proactive] list failed', error.message)
    return []
  }
  return (data ?? []) as unknown as ProactiveMessage[]
}

export async function loadOwn(userId: string, id: string): Promise<ProactiveMessage | null> {
  const { data } = await adminClient().from('proactive_messages').select(COLS).eq('id', id).eq('user_id', userId).maybeSingle()
  return (data as unknown as ProactiveMessage | null) ?? null
}

export async function markRead(userId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0
  const { data, error } = await adminClient().from('proactive_messages')
    .update({ read_at: new Date().toISOString() })
    .eq('user_id', userId).in('id', ids.slice(0, 50)).is('read_at', null)
    .select('id')
  if (error) {
    console.warn('[proactive] mark read failed', error.message)
    return 0
  }
  return (data ?? []).length
}

/** Store the answer on the message (first answer wins for blood / check-in; ratings may change). */
export async function recordResponse(m: ProactiveMessage, response: string): Promise<ProactiveMessage> {
  const now = new Date().toISOString()
  const { data } = await adminClient().from('proactive_messages')
    .update({ responded_at: now, response, read_at: m.read_at ?? now })
    .eq('id', m.id).eq('user_id', m.user_id)
    .select(COLS).maybeSingle()
  return (data as unknown as ProactiveMessage | null) ?? { ...m, responded_at: now, response, read_at: m.read_at ?? now }
}

/**
 * "Madad pahunchi?" answer: upsert report_ratings (one per user + cluster), trace it on the cluster's public
 * timeline and tell the assigned organisations in-app (no push). Never throws.
 */
export async function saveRating(m: ProactiveMessage, rating: number): Promise<void> {
  const admin = adminClient()
  const clusterId = m.ref_id
  const reportId = typeof m.payload?.report_id === 'string' ? m.payload.report_id : null
  const category = typeof m.payload?.category === 'string' ? m.payload.category : 'other'
  const { error } = await admin.from('report_ratings').upsert({
    cluster_id: clusterId, report_id: reportId, user_id: m.user_id, rating, updated_at: new Date().toISOString(),
  }, { onConflict: 'cluster_id,user_id' })
  if (error) {
    console.warn('[proactive] rating upsert failed', error.message)
    return
  }
  trace({
    agent: 'hamdard', step: 'citizen_rating', cluster_id: clusterId, report_id: reportId, public: true,
    input_summary: 'Hamdard follow-up after resolution: "Did help reach you?"',
    output_summary: `Citizen rated the help ${rating}/5`,
    data: { rating },
  })
  try {
    const { data: asg } = await admin.from('assignments').select('org_id').eq('cluster_id', clusterId)
    const orgIds = [...new Set(((asg ?? []) as { org_id: string }[]).map((a) => a.org_id))]
    if (!orgIds.length) return
    const { data: orgs } = await admin.from('organizations').select('owner_id').in('id', orgIds)
    const owners = ((orgs ?? []) as { owner_id: string }[]).map((o) => o.owner_id)
    const stars = '★'.repeat(rating) + '☆'.repeat(5 - rating)
    await notifyUsers(owners, 'hamdard_followup', {
      title_en: `Citizen rating: ${rating}/5 ${stars}`,
      title_ur: `شہری کی ریٹنگ: ${rating}/5 ${stars}`,
      body_en: `The reporter of a resolved ${category} incident rated your help ${rating} of 5.`,
      body_ur: `حل شدہ رپورٹ کے شہری نے آپ کی مدد کو 5 میں سے ${rating} دیے۔`,
    }, { cluster_id: clusterId, push: false, data: { rating } })
  } catch (e) {
    console.warn('[proactive] rating notify failed', e instanceof Error ? e.message : e)
  }
}

/** Push every claimable unpushed message once (SQL claim marks pushed_at first). Never throws. */
export async function dispatchPending(limit = 100): Promise<{ claimed: number; pushed: number }> {
  const { data, error } = await adminClient().rpc('proactive_dispatch_claim', { p_limit: limit })
  if (error) {
    console.warn('[proactive] dispatch claim failed', error.message)
    return { claimed: 0, pushed: 0 }
  }
  const rows = (data ?? []) as ProactiveMessage[]
  let pushed = 0
  // small batches: notifyUsers inserts one notifications row + background FCM per call
  for (let i = 0; i < rows.length; i += 20) {
    const batch = rows.slice(i, i + 20)
    const results = await Promise.all(batch.map((m) => notifyUsers([m.user_id], 'hamdard_followup', {
      title_en: m.title_en, title_ur: m.title_ur, body_en: m.body_en, body_ur: m.body_ur,
    }, {
      url: `/home?pm=${m.id}`,
      cluster_id: typeof m.payload?.cluster_id === 'string' ? m.payload.cluster_id : null,
      data: { proactive_id: m.id, kind: m.kind },
    })))
    pushed += results.reduce((n, r) => n + (r.notified > 0 ? 1 : 0), 0)
  }
  return { claimed: rows.length, pushed }
}
