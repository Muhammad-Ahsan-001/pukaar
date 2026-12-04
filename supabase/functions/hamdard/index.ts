// POST /hamdard (docs/CONTRACT-PUKAAR.md §4.1, §5.1, §5.6). Owner: W4.
//   {action:'turn'}      turn / text conversation step  -> HamdardTurnResponse
//   {action:'followup'}  missing slots after a direct report (<= 3 questions) -> HamdardTurnResponse
//   {action:'status'}    ReportStatusView for the reporter (+ escalation tick)
//   {action:'append'}    Realtime transcript turns (+ the keyword dispatch safety net) -> {ok: true}
//   {action:'end'}       close / fall back -> {ok: true}
// Auth: requireUser (anonymous ok); conversations and reports must be the caller's.
import type { HamdardRequest } from '../_shared/contract.ts'
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import { handleAppend, handleEnd, handleFollowup, handleStatus, handleTurn } from '../_shared/hamdard/orchestrator.ts'
import { requireUser } from '../_shared/supabase.ts'

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const user = await requireUser(req)
  const body = await readJson<HamdardRequest>(req)
  switch (body?.action) {
    case 'turn':
      return json(await handleTurn(user.id, body))
    case 'followup':
      return json(await handleFollowup(user.id, body))
    case 'status':
      return json(await handleStatus(user.id, body.report_id))
    case 'append':
      return json(await handleAppend(user.id, body))
    case 'end':
      return json(await handleEnd(user.id, body))
    default:
      throw new HttpError(400, "action must be 'turn', 'followup', 'status', 'append' or 'end'", 'bad_request')
  }
})
