// POST /proactive — Proactive Hamdard inbox (spec §2.8). Owner: P2-proactive. verify_jwt = false; auth in code.
//   list      requireUser (anon ok) {lat?, lng?, scan?: boolean = true} -> {messages, unread, created}
//             scan = hazards within 1 km of the client's point + catch-up of follow-ups / check-ins / food / donor asks
//   scan      same as list (explicit name)
//   read      requireUser {ids: uuid[]} -> {updated}
//   respond   requireUser {id, response} -> {message}
//               blood_match 'yes'|'no' (the client calls qatra `respond` first: compatibility + 90-day rule in code)
//               report_followup '1'..'5' -> report_ratings + public trace + in-app note to the assigned orgs
//               sos_checkin 'safe'|'help' ('help' = the client re-opens SOS via triggerSosNow)
//               hazard_nearby / food_update 'ok' (dismiss)
//   dispatch  service role (pg_net kick / cron) or any signed-in user -> push unpushed rows through notifyUsers()
// Messages are written by SQL triggers / proactive_scan (code, never AI).
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import {
  dispatchPending, isProactiveResponse, listFor, loadOwn, markRead, recordResponse, saveRating, scanFor,
} from '../_shared/proactive.ts'
import { requireServiceOrUser, requireUser } from '../_shared/supabase.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface Body {
  action?: unknown
  lat?: unknown
  lng?: unknown
  scan?: unknown
  ids?: unknown
  id?: unknown
  response?: unknown
  limit?: unknown
}

function point(b: Body): { lat: number; lng: number } | null {
  const lat = typeof b.lat === 'number' ? b.lat : Number.NaN
  const lng = typeof b.lng === 'number' ? b.lng : Number.NaN
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng }
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const body = await readJson<Body>(req)
  const action = typeof body?.action === 'string' ? body.action : 'list'

  if (action === 'dispatch') {
    await requireServiceOrUser(req)
    const limit = typeof body.limit === 'number' ? Math.max(1, Math.min(200, Math.floor(body.limit))) : 100
    return json(await dispatchPending(limit))
  }

  const user = await requireUser(req)

  switch (action) {
    case 'list':
    case 'scan': {
      const created = action === 'scan' || body.scan !== false ? await scanFor(user.id, point(body)) : 0
      const messages = await listFor(user.id, 20)
      const unread = messages.filter((m) => !m.read_at && !m.responded_at).length
      return json({ messages, unread, created })
    }
    case 'read': {
      const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string' && UUID.test(x)) : []
      return json({ updated: await markRead(user.id, ids) })
    }
    case 'respond': {
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!UUID.test(id)) throw new HttpError(400, 'id must be a uuid', 'bad_request')
      const m = await loadOwn(user.id, id)
      if (!m) throw new HttpError(404, 'Message not found', 'not_found')
      const response = typeof body.response === 'string' ? body.response.trim() : ''
      if (!isProactiveResponse(m.kind, response)) throw new HttpError(400, `Invalid response for ${m.kind}`, 'bad_request')
      // first answer wins, except a rating, which the citizen may change
      if (m.responded_at && m.kind !== 'report_followup') return json({ message: m })
      if (m.kind === 'report_followup' && /^[1-5]$/.test(response)) await saveRating(m, Number(response))
      return json({ message: await recordResponse(m, response) })
    }
    default:
      throw new HttpError(400, 'action must be one of list | scan | read | respond | dispatch', 'bad_request')
  }
})
