// Typed wrappers for responder dashboards + Command (docs/CONTRACT-PUKAAR.md §6.3, §8.2). Owner: W6.
import { callFunction } from '../api'
import type { AssignmentActionRequest, AssignmentActionResult } from '../contract'
import { supabase } from '../supabase'

/** claim / start / resolve / ack / decline / add_info / tick. */
export function assignmentAction(req: AssignmentActionRequest): Promise<AssignmentActionResult> {
  return callFunction<AssignmentActionResult>('assignment-action', req)
}

/** On shift / off shift for one organisation (W6 RPC set_org_available). Shared demo orgs stay on shift. */
export async function setOrgAvailable(orgId: string, on: boolean): Promise<void> {
  const { error } = await supabase.rpc('set_org_available', { p_org: orgId, p_available: on })
  if (error) throw error
}

/** Command Centre counters (W6 RPC command_overview; command / admin only). */
export interface CommandOverview {
  active_incidents: number
  unacknowledged: number
  unacknowledged_over_timeout: number
  escalations_today: number
  sos_active: number
  resolved_today: number
  generated_at: string
}

export async function commandOverview(): Promise<CommandOverview> {
  const { data, error } = await supabase.rpc('command_overview')
  if (error) throw error
  return data as CommandOverview
}

/** Command Advisor one-click "Escalate to next unit" (W6 RPC command_escalate; traced as command_advisor). */
export interface CommandEscalateResult {
  ok: boolean
  code?: 'resolved' | 'already_acknowledged' | 'no_unit' | string
  cluster_id: string
  from_org_id: string
  to_org_id?: string | null
  to_org_name?: string | null
  to_org_type?: string | null
  level?: number
  assignment_id?: string | null
  distance_m?: number | null
  eta_s?: number | null
}

export async function commandEscalate(assignmentId: string, note?: string | null): Promise<CommandEscalateResult> {
  const { data, error } = await supabase.rpc('command_escalate', { p_assignment: assignmentId, p_note: note ?? null })
  if (error) throw error
  return data as CommandEscalateResult
}
