// Typed wrapper for the Mil Gayi (medicine) Edge Function (docs/CONTRACT-PUKAAR.md §4.3, §6.3, §8.6). Owner: W9.
// `milgayi(req)` is the frozen contract call. The helpers below add the extra fields the server returns (they are
// additive: each response still satisfies MilGayiResponse) and the uploads the app needs:
//   prescription photos -> PRIVATE report-audio bucket at {uid}/rx/{uuid}.jpg (§8.6; never the public images bucket)
//   voice notes         -> report-audio/{uid}/{client_id}.{ext} (existing own-folder policy)
import { callFunction } from '../api'
import type {
  CatalogItem, LocationMode, MedicineForm, MedicineRequestView, MilGayiCreateInput, MilGayiCreateResult, MilGayiRequest,
  MilGayiResponse, PharmacyReplyView, ReservationView,
} from '../contract'
import { compressImage, MediaUploadError, newClientId, uploadAudio } from '../media'
import { supabase } from '../supabase'

export function milgayi(req: MilGayiRequest): Promise<MilGayiResponse> {
  return callFunction<MilGayiResponse>('milgayi', req)
}

// ------------------------------------------------------------------------------------------- extra response fields

export interface RequestViewX extends MedicineRequestView {
  source?: string
  has_prescription?: boolean
  /** the medicine name came from AI (voice / photo / free sentence): label it "AI-assessed" */
  ai_read?: boolean
  match_method?: string | null
  widened_at?: string | null
  /** when the 5 km search widens to 10 km if nobody has it (null once widened / closed) */
  widen_at?: string | null
  expires_at?: string | null
  is_demo?: boolean
  /** what we heard / read (owner only) */
  heard?: string | null
}
export interface ReplyViewX extends PharmacyReplyView { reserved?: boolean; is_demo?: boolean; notified_at?: string | null }
export interface ReservationViewX extends ReservationView {
  org_id?: string
  org_lat?: number | null
  org_lng?: number | null
  price_rs?: number | null
  created_at?: string
}
export interface OtherMedicine { name: string; strength: string | null; form: MedicineForm | null; quantity: number | null; matched: CatalogItem | null }
export interface CreateResultX extends MilGayiCreateResult {
  request: RequestViewX
  other_medicines?: OtherMedicine[]
  heard?: string | null
  replayed?: boolean
}
export interface BundleX { request: RequestViewX; replies: ReplyViewX[]; reservation: ReservationViewX | null; other_medicines?: OtherMedicine[] }
export interface QueueItemX extends RequestViewX {
  my_reply: ReplyViewX | null
  distance_m: number
  my_replies?: ReplyViewX[]
  reservation?: ReservationViewX | null
}
export interface MineItemX extends RequestViewX {
  replies_summary?: { total: number; available: number; pending: number; best_price_rs: number | null }
}
export interface AlternativesX { items: CatalogItem[]; disclaimer_en: string; disclaimer_ur: string }

function bundleOf(r: MilGayiResponse): BundleX {
  if (!r.request) throw new Error('Mil Gayi: empty response')
  return {
    request: r.request as RequestViewX,
    replies: (r.replies ?? []) as ReplyViewX[],
    reservation: (r.reservation ?? null) as ReservationViewX | null,
    other_medicines: (r as { other_medicines?: OtherMedicine[] }).other_medicines ?? [],
  }
}

// ------------------------------------------------------------------------------------------- calls

export type CreateInputX = MilGayiCreateInput & { location_mode?: LocationMode | null }

export async function createMedicineRequest(input: CreateInputX): Promise<CreateResultX> {
  const r = await callFunction<MilGayiResponse>('milgayi', { action: 'create', ...input })
  if (!r.create) throw new Error('Mil Gayi: empty response')
  return r.create as CreateResultX
}

export async function getMedicineRequest(requestId: string): Promise<BundleX> {
  return bundleOf(await milgayi({ action: 'get', request_id: requestId }))
}

export async function listMyMedicineRequests(): Promise<MineItemX[]> {
  return ((await milgayi({ action: 'list_mine' })).requests ?? []) as MineItemX[]
}

export async function matchMedicine(query: string): Promise<CatalogItem[]> {
  return (await milgayi({ action: 'match', query })).matches ?? []
}

export async function replyToRequest(o: {
  request_id: string; org_id: string; status: 'available' | 'unavailable' | 'alternative'; price_rs?: number; alt_catalog_id?: string; alt_text?: string
}): Promise<BundleX> {
  return bundleOf(await milgayi({ action: 'reply', ...o }))
}

export async function reserveReply(requestId: string, replyId: string): Promise<BundleX> {
  return bundleOf(await milgayi({ action: 'reserve', request_id: requestId, reply_id: replyId }))
}

export async function cancelReservation(reservationId: string): Promise<BundleX> {
  return bundleOf(await milgayi({ action: 'cancel_reservation', reservation_id: reservationId }))
}

export async function markPickedUp(reservationId: string): Promise<BundleX> {
  return bundleOf(await milgayi({ action: 'pickup', reservation_id: reservationId }))
}

export async function widenRequest(requestId: string): Promise<BundleX> {
  return bundleOf(await milgayi({ action: 'widen', request_id: requestId }))
}

/** Extra action (owner only): the patient no longer needs the medicine. */
export async function cancelMedicineRequest(requestId: string): Promise<BundleX> {
  return bundleOf(await callFunction<MilGayiResponse>('milgayi', { action: 'cancel', request_id: requestId }))
}

export async function medicineAlternatives(requestId: string): Promise<AlternativesX> {
  const r = await milgayi({ action: 'alternatives', request_id: requestId })
  return r.alternatives ?? { items: [], disclaimer_en: '', disclaimer_ur: '' }
}

export async function pharmacyQueue(orgIds?: string[]): Promise<QueueItemX[]> {
  return ((await milgayi({ action: 'pharmacy_queue', org_ids: orgIds })).queue ?? []) as QueueItemX[]
}

// ------------------------------------------------------------------------------------------- uploads

async function currentUserId(): Promise<string> {
  const { data } = await supabase.auth.getSession()
  const uid = data.session?.user.id
  if (!uid) throw new MediaUploadError('auth')
  return uid
}

/** Compress and upload a prescription photo to the private bucket; returns the storage path for `image_path`. */
export async function uploadPrescription(file: Blob): Promise<string> {
  const uid = await currentUserId()
  const { blob } = await compressImage(file, { maxEdge: 1600, quality: 0.82 })
  const path = `${uid}/rx/${newClientId()}.jpg`
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = await supabase.storage.from('report-audio').upload(path, blob, { contentType: 'image/jpeg', upsert: false })
    if (!error || /already exists/i.test(error.message ?? '')) return path
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false
    if (attempt === 0 && (offline || /failed to fetch|network|load failed/i.test(error.message ?? ''))) {
      await new Promise((r) => setTimeout(r, 800))
      continue
    }
    throw new MediaUploadError(offline ? 'network' : 'upload', error.message)
  }
  throw new MediaUploadError('network')
}

/** Upload a spoken medicine name; returns the storage path for `audio_path`. */
export function uploadMedicineVoice(blob: Blob, mime: string, clientId: string): Promise<string> {
  return uploadAudio(blob, mime, `mg-${clientId}`)
}
