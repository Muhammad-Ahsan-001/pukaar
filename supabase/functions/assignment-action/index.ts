// POST /assignment-action (docs/CONTRACT-PUKAAR.md §4.1, §4.3 AssignmentActionRequest, §8.2). Owner: W4.
//   claim | start | resolve   forward-only workflow (RPC apply_assignment_action); claim also acknowledges
//   ack                       acknowledged_at + claim when still 'alerted' (one tap on the full-screen alarm)
//   decline                   declined_at + decline_reason, then escalates to the next unit at once
//   add_info                  a responder fact -> report_attributes (source 'responder', "New info")
//   tick                      escalate every overdue assignment (any signed-in user; dashboards every 20 s)
//   escalate                  command / admin: escalate one unacknowledged unit now (Command Advisor fallback when the
//                             SQL command_escalate finds no unit; judge sessions get a temporary backup unit)
// Who: the org owner, command or admin (service role for scripts). Every state change tells the cluster's reporters
// (status_change + data.action_card) so Hamdard can say it aloud; claim / resolve also tell the other alerted orgs.
import { actionCardsFor, escalateAssignment, escalateOverdue, overdueRowFor } from '../_shared/agents/dispatch.ts'
import type { AssignmentActionResult, AssignmentStatus, ReportStatus } from '../_shared/contract.ts'
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import { type BilingualMessage, categoryLabel, notifyReporters, notifyUsers } from '../_shared/notify.ts'
import { normalizeAttributeKey, writeAttributes } from '../_shared/reportAttributes.ts'
import { adminClient, requireServiceOrUser, userClient } from '../_shared/supabase.ts'
import { trace } from '../_shared/trace.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Workflow = 'claim' | 'start' | 'resolve'
type Action = Workflow | 'ack' | 'decline' | 'add_info' | 'tick' | 'escalate'
const DECLINE_REASONS = ['busy', 'too_far', 'no_capability', 'duplicate', 'other'] as const

function reporterMessage(action: Workflow, org: string, title_en: string, title_ur: string): BilingualMessage {
  switch (action) {
    case 'claim':
      return {
        title_en: `${org} has your report`,
        title_ur: `${org} نے آپ کی رپورٹ لے لی`,
        body_en: `${org} acknowledged "${title_en}" and is taking responsibility.`,
        body_ur: `${org} نے "${title_ur}" کی اطلاع وصول کر لی ہے اور ذمہ داری لے لی ہے۔`,
      }
    case 'start':
      return {
        title_en: `On the way: ${org}`,
        title_ur: `راستے میں: ${org}`,
        body_en: `${org} is on the way / working on "${title_en}" now.`,
        body_ur: `${org} راستے میں ہے / "${title_ur}" پر ابھی کام کر رہا ہے۔`,
      }
    case 'resolve':
      return {
        title_en: `Resolved: ${title_en}`,
        title_ur: `مسئلہ حل ہو گیا: ${title_ur}`,
        body_en: `${org} marked this as resolved. Thank you for reporting.`,
        body_ur: `${org} نے یہ مسئلہ حل کر دیا ہے۔ رپورٹ کرنے کا شکریہ۔`,
      }
  }
}

function mapRpcError(error: { message?: string; details?: string; hint?: string; code?: string }): HttpError {
  // apply_assignment_action raises short machine codes: auth_required | invalid_action | assignment_not_found | forbidden
  const msg = `${error.message ?? ''} ${error.details ?? ''} ${error.hint ?? ''}`
  const code = error.code ?? ''
  if (/forbidden|not.?(the )?owner|permission|not allowed|denied|do not own/i.test(msg) || code === '42501') {
    return new HttpError(403, 'You do not manage the organisation for this assignment', 'forbidden')
  }
  if (/auth.?required|not.?auth|unauthori[sz]ed|jwt/i.test(msg) || code === '28000' || code === 'PGRST301') {
    return new HttpError(401, 'Sign in required', 'unauthorized')
  }
  if (/not.?found/i.test(msg) || code === 'P0002') return new HttpError(404, 'Assignment not found', 'not_found')
  if (/invalid_action/i.test(msg)) return new HttpError(400, "action must be 'claim', 'start' or 'resolve'", 'bad_request')
  if (/invalid|transition|already|cannot/i.test(msg)) {
    return new HttpError(409, error.message || 'Action not allowed in the current state', 'invalid_transition')
  }
  console.error('[assignment-action] rpc failed', code, error.message)
  return new HttpError(400, error.message || 'Action failed', code || 'action_failed')
}

interface RpcResult {
  assignment_id?: string
  status?: AssignmentStatus
  previous_status?: AssignmentStatus
  changed?: boolean
  cluster_id?: string
  cluster_status?: ReportStatus
  org_id?: string
  org_name?: string
  reporter_ids?: string[] | null
  other_org_owner_ids?: string[] | null
}

interface AssignmentRow {
  id: string
  org_id: string
  cluster_id: string
  report_id: string | null
  status: AssignmentStatus
  acknowledged_at?: string | null
  declined_at?: string | null
  organizations: { owner_id: string; name: string; org_type: string } | null
}

async function loadAssignment(id: string): Promise<AssignmentRow> {
  const { data, error } = await adminClient().from('assignments').select('*, organizations(owner_id, name, org_type)').eq('id', id).maybeSingle()
  if (error) throw new Error(`assignment lookup failed: ${error.message}`)
  if (!data) throw new HttpError(404, 'Assignment not found', 'not_found')
  return data as AssignmentRow
}

async function roleOf(userId: string): Promise<string | null> {
  const { data } = await adminClient().from('profiles').select('role').eq('id', userId).maybeSingle()
  return (data as { role?: string } | null)?.role ?? null
}

/** Run the workflow RPC as the caller (org owner / admin) or with the service role (command, scripts). */
async function runWorkflow(req: Request, asService: boolean, assignmentId: string, action: Workflow, note: string): Promise<RpcResult> {
  const client = asService ? adminClient() : userClient(req)
  const { data, error } = await client.rpc('apply_assignment_action', { p_assignment_id: assignmentId, p_action: action, p_note: note || null })
  if (error) throw mapRpcError(error)
  return (data ?? {}) as RpcResult
}

async function cardData(clusterId: string, assignmentId: string): Promise<Record<string, string>> {
  const card = (await actionCardsFor(clusterId)).find((c) => c.id === assignmentId)
  return card ? { action_card: JSON.stringify(card) } : {}
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const t0 = performance.now()
  const user = await requireServiceOrUser(req)
  const body = await readJson<Record<string, unknown>>(req)
  const action = body?.action as Action
  const admin = adminClient()

  // ---- tick: escalation timers (code, §8.2). Any signed-in user may trigger it; it is idempotent.
  if (action === 'tick') {
    const escalated = await escalateOverdue()
    return json({ escalated } satisfies AssignmentActionResult)
  }

  const assignmentId = typeof body?.assignment_id === 'string' ? body.assignment_id.trim() : ''
  if (!UUID.test(assignmentId)) throw new HttpError(400, 'assignment_id must be a uuid', 'bad_request')
  if (!['claim', 'start', 'resolve', 'ack', 'decline', 'add_info', 'escalate'].includes(action)) {
    throw new HttpError(400, "action must be 'claim', 'start', 'resolve', 'ack', 'decline', 'add_info', 'escalate' or 'tick'", 'bad_request')
  }
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 1000) : ''

  const a = await loadAssignment(assignmentId)
  const isOwner = Boolean(user && a.organizations?.owner_id === user.id)
  const role = user ? await roleOf(user.id) : 'service'
  const privileged = !user || role === 'admin' || role === 'command'
  if (!isOwner && !privileged) throw new HttpError(403, 'You do not manage the organisation for this assignment', 'forbidden')
  // command users are not org owners: the workflow RPC runs with the service role after the check above
  const asService = !user || (!isOwner && role === 'command')
  const orgName = a.organizations?.name ?? 'A responder'
  const nowIso = new Date().toISOString()
  const result: AssignmentActionResult & { cluster_status?: ReportStatus } = { assignment_id: a.id, escalated: [] }

  const { data: c } = await admin.from('clusters').select('category, title_en, title_ur, status').eq('id', a.cluster_id).maybeSingle()
  const cl = c as { category: string; title_en: string | null; title_ur: string | null; status: ReportStatus } | null
  const cat = categoryLabel(cl?.category)
  const titleEn = cl?.title_en ?? cat.en
  const titleUr = cl?.title_ur ?? cat.ur

  if (action === 'escalate') {
    // Command Advisor "Escalate to next unit" when command_escalate (SQL) found no unit: the TS escalation also places a
    // temporary backup unit for judge sessions (one demo unit per type in Islamabad mode). Command / admin only.
    if (user && role !== 'admin' && role !== 'command') throw new HttpError(403, 'Command Centre or admin only', 'forbidden')
    const out = { ...result, ok: false, code: '' as string, to_org_name: null as string | null, level: null as number | null }
    if (a.status === 'resolved' || cl?.status === 'resolved') return json({ ...out, code: 'resolved' })
    if ((a as { escalated_at?: string | null }).escalated_at) return json({ ...out, code: 'already_escalated' })
    const { data: sibs } = await admin.from('assignments').select('id, status, acknowledged_at, organizations(org_type)').eq('cluster_id', a.cluster_id)
    const taken = ((sibs ?? []) as unknown as { id: string; status: string; acknowledged_at: string | null; organizations: { org_type: string } | null }[])
      .some((x) => (x.id === a.id || x.organizations?.org_type === a.organizations?.org_type)
        && (x.acknowledged_at || ['claimed', 'in_progress', 'resolved'].includes(x.status)))
    if (taken) return json({ ...out, code: 'already_acknowledged' })
    const row = await overdueRowFor(a.id)
    const esc = row ? await escalateAssignment(row, 'command') : null
    if (!esc) return json({ ...out, code: 'already_escalated' })
    result.escalated.push(esc)
    return json({
      ...out, escalated: result.escalated, ok: Boolean(esc.to_org_id), code: esc.to_org_id ? 'escalated' : 'no_unit',
      to_org_name: esc.to_org_name ?? null, level: esc.level,
    })
  }

  if (action === 'decline') {
    const reason = DECLINE_REASONS.find((r) => r === body?.reason) ?? 'other'
    const { data: upd, error } = await admin.from('assignments')
      .update({ declined_at: nowIso, decline_reason: reason, ...(note ? { note } : {}) })
      .eq('id', a.id).is('declined_at', null).neq('status', 'resolved').select('id')
    if (error) throw new Error(`decline failed: ${error.message}`)
    trace({
      agent: 'dispatch', step: 'decline', cluster_id: a.cluster_id, report_id: a.report_id,
      input_summary: `${orgName}: ${reason}${note ? ` (${note.slice(0, 80)})` : ''}`, output_summary: upd?.length ? 'declined; escalating now' : 'already declined',
    })
    if (upd?.length) {
      const row = await overdueRowFor(a.id)
      const esc = row ? await escalateAssignment(row, 'declined') : null
      if (esc) result.escalated.push(esc)
    }
    result.status = a.status
    result.declined_at = nowIso
    result.acknowledged_at = a.acknowledged_at ?? null
    result.cluster_status = cl?.status
    return json(result)
  }

  if (action === 'add_info') {
    const key = normalizeAttributeKey(String(body?.key ?? ''))
    const value = typeof body?.value === 'string' ? body.value.trim().slice(0, 200) : ''
    if (!key || !value) throw new HttpError(400, 'key and value are required', 'bad_request')
    let reportId = a.report_id
    if (!reportId) {
      const { data: pr } = await admin.from('clusters').select('primary_report_id').eq('id', a.cluster_id).maybeSingle()
      reportId = (pr as { primary_report_id?: string | null } | null)?.primary_report_id ?? null
    }
    if (!reportId) throw new HttpError(409, 'This incident has no report to attach the fact to', 'conflict')
    await writeAttributes(reportId, [{
      key, value, source: 'responder',
      label_en: typeof body?.label_en === 'string' ? body.label_en.slice(0, 60) : null,
      label_ur: typeof body?.label_ur === 'string' ? body.label_ur.slice(0, 60) : null,
    }], { newInfo: true, createdBy: user?.id ?? null })
    result.status = a.status
    result.acknowledged_at = a.acknowledged_at ?? null
    result.declined_at = a.declined_at ?? null
    return json(result)
  }

  // ---- claim / start / resolve / ack
  let r: RpcResult = { status: a.status, changed: false, cluster_id: a.cluster_id }
  const workflow: Workflow | null = action === 'ack' ? (a.status === 'alerted' ? 'claim' : null) : action as Workflow
  if (workflow) r = await runWorkflow(req, asService, a.id, workflow, note)
  let acknowledgedAt = a.acknowledged_at ?? null
  if ((action === 'ack' || action === 'claim' || action === 'start') && !acknowledgedAt) {
    const { data: ackRow, error } = await admin.from('assignments').update({ acknowledged_at: nowIso, ...(asService && user ? { claimed_by: user.id } : {}) })
      .eq('id', a.id).is('acknowledged_at', null).select('acknowledged_at').maybeSingle()
    if (error) console.warn('[assignment-action] acknowledged_at update failed', error.message)
    acknowledgedAt = (ackRow as { acknowledged_at?: string } | null)?.acknowledged_at ?? nowIso
    trace({
      agent: 'dispatch', step: 'ack', cluster_id: a.cluster_id, report_id: a.report_id,
      input_summary: `${orgName} (${action})`, output_summary: 'acknowledged', public: false,
    })
  }

  const clusterId = r.cluster_id ?? a.cluster_id
  const changed = r.changed !== false || (action === 'ack' && !a.acknowledged_at)
  if (clusterId && changed) {
    const msgAction: Workflow = workflow ?? 'claim'
    const extra = await cardData(clusterId, a.id)
    const tasks: Promise<unknown>[] = [
      notifyReporters(clusterId, 'status_change', reporterMessage(msgAction, orgName, titleEn, titleUr), {
        reporterIds: r.reporter_ids ?? undefined,
        data: { action: action === 'ack' ? 'acknowledged' : action, assignment_id: a.id, org_name: orgName, status: r.cluster_status ?? cl?.status ?? '', path: `/pin/${clusterId}`, ...extra },
      }),
    ]
    if (workflow === 'resolve' && (r.cluster_status ?? '') === 'resolved') {
      // a Care Coordinator O- standby the hospital never confirmed is moot once the incident is closed: drop it from the
      // hospital queue (stale "standby suggested, waiting to confirm" rows otherwise pile up). Confirmed ones stay.
      tasks.push((async () => {
        const { data: dropped, error } = await admin.from('blood_requests')
          .update({ status: 'cancelled', held_reason: 'incident_resolved' })
          .eq('related_cluster_id', clusterId).eq('source', 'care_coordinator').eq('status', 'held').select('id')
        if (error) return console.warn('[assignment-action] standby cleanup failed', error.message)
        for (const b of (dropped ?? []) as { id: string }[]) {
          trace({
            agent: 'care_coordinator', step: 'standby_cancelled', cluster_id: clusterId, blood_request_id: b.id, public: false,
            output_summary: 'Unconfirmed O- standby withdrawn: the incident was resolved', status: 'skipped',
          })
        }
      })())
    }
    if (workflow === 'claim' || workflow === 'resolve') {
      // tell the other alerted organisations so they do not send a second team / know it is closed
      tasks.push((async () => {
        // "claimed — no need to send another team" only goes to units of the SAME type: an accident alerts Rescue 1122,
        // police and a hospital together, and police acknowledging must never stand the ambulance down
        const { data: others } = await admin.from('assignments').select('status, organizations(owner_id, org_type)')
          .eq('cluster_id', clusterId).neq('id', a.id)
        const rows = ((others ?? []) as unknown as { status: string; organizations: { owner_id: string; org_type: string } | null }[])
          .filter((o) => o.status !== 'resolved' && o.organizations?.owner_id)
        let ownerIds = rows
          .filter((o) => workflow === 'resolve' || o.organizations?.org_type === a.organizations?.org_type)
          .map((o) => o.organizations?.owner_id ?? '')
        ownerIds = [...new Set(ownerIds)].filter((id) => id && id !== user?.id && id !== a.organizations?.owner_id)
        if (!ownerIds.length) return
        const msg = workflow === 'claim'
          ? {
            title_en: `Claimed by ${orgName}`,
            title_ur: `${orgName} نے ذمہ داری لے لی`,
            body_en: `${titleEn} — ${orgName} is handling it. No need to send another team.`,
            body_ur: `${titleUr} — ${orgName} اسے سنبھال رہا ہے۔ دوسری ٹیم بھیجنے کی ضرورت نہیں۔`,
          }
          : {
            title_en: `Resolved by ${orgName}`,
            title_ur: `${orgName} نے مسئلہ حل کر دیا`,
            body_en: `${titleEn} — closed by ${orgName}. Your alert for it is closed too.`,
            body_ur: `${titleUr} — ${orgName} نے حل کر دیا۔ آپ کی اطلاع بھی بند کر دی گئی ہے۔`,
          }
        await notifyUsers(ownerIds, 'status_change', msg, {
          cluster_id: clusterId,
          url: '/dashboard',
          data: { path: '/dashboard', action: workflow === 'claim' ? 'claimed' : 'resolved', assignment_id: a.id, org_name: orgName },
        })
      })())
    }
    await Promise.all(tasks)
  }

  result.status = (r.status ?? (workflow === 'claim' ? 'claimed' : workflow === 'start' ? 'in_progress' : workflow === 'resolve' ? 'resolved' : a.status)) as AssignmentStatus
  result.acknowledged_at = acknowledgedAt
  result.declined_at = a.declined_at ?? null
  result.cluster_status = (r.cluster_status ?? cl?.status ?? 'unconfirmed') as ReportStatus
  console.log(JSON.stringify({
    fn: 'assignment-action', action, cluster_id: clusterId, changed, status: result.status, as_service: asService,
    ms: Math.round(performance.now() - t0),
  }))
  return json(result)
})
