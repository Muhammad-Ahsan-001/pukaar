// POST /qatra — Qatra blood requests, donors, hospital verification (docs/CONTRACT-PUKAAR.md §4.1, §4.3, §8.1). Owner: W8.
// verify_jwt = false; every caller is authenticated here (anonymous citizens included: they can create / parse).
// Actions (QatraRequest):
//   create             createBloodRequest(): parse -> fraud flags -> merge duplicates -> held | first donor batch
//   parse              WhatsApp forward text or a voice note (audio_path, own folder) -> fields to review (no write)
//   get                one request for its requester, a handling hospital / blood bank, command, or an asked donor
//   list_mine          my requests + my donor tasks + my donor card
//   cancel             requester or handling hospital; active donors are told
//   verify             hospital / blood bank (or command): approve a held request / Care Coordinator standby -> donors
//   notify_next_batch  requester or hospital: ask the next 5 nearest eligible compatible donors
//   respond            donor: accept (compatibility + 90-day rule re-checked in code) | decline
//   donor_location     donor on the way: live point + straight-line ETA
//   arrived            donor reached the hospital
//   confirm_donation   hospital: donated -> units_fulfilled -> fulfilled -> everyone else told
//   register_donor     my donor card (qatra_register_donor)
//   hospital_queue     hospital / blood bank / command queue (+ Care Coordinator safety-net scan)
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import { requireUser } from '../_shared/supabase.ts'
import {
  actionArrived, actionCancel, actionConfirmDonation, actionCreate, actionDonorLocation, actionGet, actionHospitalQueue,
  actionListMine, actionNotifyNextBatch, actionParse, actionRegisterDonor, actionRespond, actionVerify,
} from './actions.ts'

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const user = await requireUser(req)
  const body = await readJson<Record<string, unknown>>(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object', 'bad_request')
  switch (body.action) {
    case 'create':
      return json(await actionCreate(user, body))
    case 'parse':
      return json(await actionParse(user, body))
    case 'get':
      return json(await actionGet(req, user, body))
    case 'list_mine':
      return json(await actionListMine(user))
    case 'cancel':
      return json(await actionCancel(req, user, body))
    case 'verify':
      return json(await actionVerify(req, user, body))
    case 'notify_next_batch':
      return json(await actionNotifyNextBatch(req, user, body))
    case 'respond':
      return json(await actionRespond(user, body))
    case 'donor_location':
      return json(await actionDonorLocation(user, body))
    case 'arrived':
      return json(await actionArrived(user, body))
    case 'confirm_donation':
      return json(await actionConfirmDonation(req, user, body))
    case 'register_donor':
      return json(await actionRegisterDonor(req, user, body))
    case 'hospital_queue':
      return json(await actionHospitalQueue(req, user))
    default:
      throw new HttpError(400, 'Unknown action', 'bad_request')
  }
})
