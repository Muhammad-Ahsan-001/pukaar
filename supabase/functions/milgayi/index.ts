// POST /milgayi — Mil Gayi: medicine requests, pharmacy replies, reservations (docs/CONTRACT-PUKAAR.md §4.1, §4.3,
// §8.6; owner W9). verify_jwt = false; every action authenticates in code (anonymous sessions are fine for
// create / match, and for reading your own requests).
//   create              voice note / prescription photo / text / Hamdard -> catalogue match -> ask pharmacies (5 km)
//   match               type-ahead catalogue suggestions (code only)
//   get                 one request + replies + reservation (requester: all replies; pharmacy: its own; command: all)
//   list_mine           the caller's requests
//   reply               pharmacy: Available (+ price) / No / Alternative (same salt only)
//   reserve             patient: hold an "available" reply for 2 h
//   cancel_reservation  patient or pharmacy
//   pickup              patient or pharmacy: picked up -> request fulfilled
//   widen               patient / client timer: 5 km -> 10 km
//   alternatives        same-salt alternatives with the doctor / pharmacist caveat
//   pharmacy_queue      pharmacy dashboard feed
//   cancel              (extra) patient closes the request
// Rules live in _shared/milgayiCore.ts (code, never AI). AI failures other than quota become 503 ai_unavailable with a
// friendly bilingual message; quota stays 503 ai_quota (serve()).
import { AiError } from '../_shared/aiCore.ts'
import type { MilGayiCreateInput, MilGayiResponse } from '../_shared/contract.ts'
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import {
  alternatives, cancelRequest, cancelReservation, createMedicineRequestFull, getBundle, listMine, loadCaller, matchQuery,
  pharmacyQueue, pickup, reply, type ReplyInput, reserve, widen,
} from '../_shared/milgayiCore.ts'
import { requireUser } from '../_shared/supabase.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const AI_DOWN = {
  en: 'We could not read that just now. Please type the medicine name instead.',
  ur: 'ابھی یہ پڑھا نہیں جا سکا۔ دوا کا نام لکھ دیں۔',
}

function uuidOf(body: Record<string, unknown>, key: string): string {
  const v = typeof body[key] === 'string' ? (body[key] as string).trim().toLowerCase() : ''
  if (!UUID.test(v)) throw new HttpError(400, `${key} must be a uuid`, 'bad_request')
  return v
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function text(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const user = await requireUser(req)
  const body = await readJson<Record<string, unknown>>(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object', 'bad_request')
  const action = body.action

  if (action === 'match') {
    const out: MilGayiResponse = { matches: await matchQuery(typeof body.query === 'string' ? body.query : '') }
    return json(out)
  }

  const caller = await loadCaller(user.id)
  switch (action) {
    case 'create': {
      const input: MilGayiCreateInput = {
        source: body.source as MilGayiCreateInput['source'],
        client_id: typeof body.client_id === 'string' ? body.client_id : '',
        raw_text: text(body.raw_text, 4000),
        audio_path: text(body.audio_path, 400),
        image_path: text(body.image_path, 400),
        medicine_name: text(body.medicine_name, 120),
        strength: text(body.strength, 40),
        form: text(body.form, 20) as MilGayiCreateInput['form'],
        quantity: num(body.quantity),
        alternatives_ok: typeof body.alternatives_ok === 'boolean' ? body.alternatives_ok : undefined,
        lat: num(body.lat),
        lng: num(body.lng),
        conversation_id: text(body.conversation_id, 64),
      }
      const mode = body.location_mode === 'islamabad' || body.location_mode === 'my_location' ? body.location_mode : null
      try {
        const create = await createMedicineRequestFull(user.id, input, { locationMode: mode })
        return json({ create, request: create.request })
      } catch (e) {
        if (e instanceof AiError && e.code !== 'ai_quota') {
          console.warn('[milgayi] AI step failed', e.message)
          throw new HttpError(503, 'AI is unavailable', 'ai_unavailable', { message_en: AI_DOWN.en, message_ur: AI_DOWN.ur })
        }
        throw e
      }
    }
    case 'get':
      return json(await getBundle(caller, uuidOf(body, 'request_id')))
    case 'list_mine':
      return json({ requests: await listMine(caller) })
    case 'reply': {
      const i: ReplyInput = {
        request_id: uuidOf(body, 'request_id'),
        org_id: uuidOf(body, 'org_id'),
        status: body.status as ReplyInput['status'],
        price_rs: num(body.price_rs),
        alt_catalog_id: typeof body.alt_catalog_id === 'string' && UUID.test(body.alt_catalog_id) ? body.alt_catalog_id : undefined,
        alt_text: text(body.alt_text, 300),
      }
      return json(await reply(caller, i))
    }
    case 'reserve':
      return json(await reserve(caller, uuidOf(body, 'request_id'), uuidOf(body, 'reply_id')))
    case 'cancel_reservation':
      return json(await cancelReservation(caller, uuidOf(body, 'reservation_id')))
    case 'pickup':
      return json(await pickup(caller, uuidOf(body, 'reservation_id')))
    case 'widen':
      return json(await widen(caller, uuidOf(body, 'request_id')))
    case 'cancel':
      return json(await cancelRequest(caller, uuidOf(body, 'request_id')))
    case 'alternatives': {
      const out: MilGayiResponse = { alternatives: await alternatives(caller, uuidOf(body, 'request_id')) }
      return json(out)
    }
    case 'pharmacy_queue': {
      const ids = Array.isArray(body.org_ids)
        ? (body.org_ids as unknown[]).filter((x): x is string => typeof x === 'string' && UUID.test(x)).slice(0, 50)
        : undefined
      return json({ queue: await pharmacyQueue(caller, ids) })
    }
    default:
      throw new HttpError(
        400,
        'action must be one of create | match | get | list_mine | reply | reserve | cancel_reservation | pickup | widen | alternatives | pharmacy_queue | cancel',
        'bad_request',
      )
  }
})
