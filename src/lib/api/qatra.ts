// Typed wrapper for the Qatra (blood) Edge Function (docs/CONTRACT-PUKAAR.md §4.3, §6.3). Owner: W8.
// `qatra()` is the frozen contract signature. `qatraApi` adds typed helpers for the W8 screens; the server returns the
// contract shapes plus a few optional extras (typed below as *X / extra fields).
import { ApiError, callFunction } from '../api'
import type {
  ActionCard, AgentTraceRow, BloodComponent, BloodGroup, BloodRequestView, DonorResponseView, Lang, QatraCreateInput,
  QatraCreateResult, QatraRequest, QatraResponse,
} from '../contract'

export function qatra(req: QatraRequest): Promise<QatraResponse> {
  return callFunction<QatraResponse>('qatra', req)
}

// ---------------------------------------------------------------- extras the server adds

export interface BloodRequestViewX extends BloodRequestView {
  source?: string
  related_cluster_id?: string | null
  merged_into?: string | null
  verified_at?: string | null
  fulfilled_at?: string | null
  ai_parsed?: boolean
  notify_batch?: number
  /** Care Coordinator O- standby (accident) */
  is_standby?: boolean
  compatible_donor_groups?: BloodGroup[]
  /** original text, phones redacted (requester, hospital, command) */
  raw_text_masked?: string | null
}

export interface HospitalQueueItem extends BloodRequestViewX {
  notified_count: number
  accepted_count: number
  en_route_count: number
  arrived_count: number
  donated_count: number
}

export interface DonorCardView {
  blood_group: BloodGroup
  eligible: boolean
  next_eligible_at: string | null
  available: boolean
  last_donation_at?: string | null
}

export interface DonorTask { response: DonorResponseView; request: BloodRequestViewX }

export type QatraViewerRole = 'org' | 'requester' | 'command' | 'donor' | 'merged'

export interface QatraViewer {
  role: QatraViewerRole
  is_requester: boolean
  can_verify: boolean
  can_confirm: boolean
  can_notify: boolean
  can_cancel: boolean
  handlers: { org_id: string; org_name: string; org_type: string }[]
  merged_from: string | null
}

export interface QatraGetResult {
  request: BloodRequestViewX
  responses: DonorResponseView[]
  my_response: DonorResponseView | null
  donor: DonorCardView | null
  trace: AgentTraceRow[]
  actions: ActionCard[]
  viewer: QatraViewer
}

/** A parsed WhatsApp forward / voice note, ready for the review form. */
export interface ParsedDraft extends Partial<QatraCreateInput> {
  fraud_flags: string[]
  missing: string[]
  held?: boolean
  ai_fields?: string[]
  ai_status?: 'ok' | 'skipped' | 'failed' | 'quota'
  transcript?: string | null
  no_speech?: boolean
  compatible_donor_groups?: BloodGroup[]
}

export interface QatraCreateResultX extends QatraCreateResult { request: BloodRequestViewX }

export type QatraCreateInputX = QatraCreateInput & { ai_fields?: string[] }

const call = <T>(body: Record<string, unknown>) => callFunction<T>('qatra', body)

export const qatraApi = {
  create: (input: QatraCreateInputX) =>
    call<{ create: QatraCreateResultX }>({ action: 'create', ...input }).then((r) => r.create),
  parseText: (raw_text: string, point?: { lat: number; lng: number } | null) =>
    call<{ parsed: ParsedDraft }>({ action: 'parse', raw_text, lat: point?.lat, lng: point?.lng }).then((r) => r.parsed),
  /** voice note already uploaded to report-audio/<uid>/... */
  parseVoice: (audio_path: string, ui_language: Lang, point?: { lat: number; lng: number } | null) =>
    call<{ parsed: ParsedDraft }>({ action: 'parse', raw_text: '', audio_path, ui_language, lat: point?.lat, lng: point?.lng }).then((r) => r.parsed),
  get: (request_id: string) => call<QatraGetResult>({ action: 'get', request_id }),
  listMine: () => call<{ requests: BloodRequestViewX[]; donor_tasks: DonorTask[]; donor: DonorCardView | null }>({ action: 'list_mine' }),
  cancel: (request_id: string) => call<{ request: BloodRequestViewX }>({ action: 'cancel', request_id }),
  verify: (request_id: string, approve: boolean, note?: string) =>
    call<{ request: BloodRequestViewX; donors_notified: number }>({ action: 'verify', request_id, approve, note }),
  nextBatch: (request_id: string) => call<{ request: BloodRequestViewX; donors_notified: number }>({ action: 'notify_next_batch', request_id }),
  respond: (request_id: string, response: 'accept' | 'decline') =>
    call<{ request: BloodRequestViewX; my_response: DonorResponseView | null }>({ action: 'respond', request_id, response }),
  donorLocation: (request_id: string, lat: number, lng: number) =>
    call<{ my_response: DonorResponseView | null }>({ action: 'donor_location', request_id, lat, lng }),
  arrived: (request_id: string) => call<{ request: BloodRequestViewX; my_response: DonorResponseView | null }>({ action: 'arrived', request_id }),
  confirmDonation: (request_id: string, donor_response_id: string, units?: number) =>
    call<{ request: BloodRequestViewX; responses: DonorResponseView[] }>({ action: 'confirm_donation', request_id, donor_response_id, units }),
  registerDonor: (o: { blood_group: BloodGroup; last_donation_at?: string | null; available?: boolean; lat?: number; lng?: number }) =>
    call<{ donor: DonorCardView }>({ action: 'register_donor', ...o }).then((r) => r.donor),
  hospitalQueue: () =>
    call<{ requests: HospitalQueueItem[]; responses: DonorResponseView[]; orgs: { id: string; name: string; org_type: string }[] }>({ action: 'hospital_queue' }),
}

export const COMPONENTS: BloodComponent[] = ['whole_blood', 'packed_cells', 'platelets', 'plasma']

/** Bilingual message from a Qatra error body (message_en / message_ur), else null. */
export function qatraErrorMessage(e: unknown, lang: Lang): string | null {
  if (e instanceof ApiError && e.body && typeof e.body === 'object') {
    const b = e.body as { message_en?: unknown; message_ur?: unknown }
    const m = lang === 'ur' ? b.message_ur ?? b.message_en : b.message_en ?? b.message_ur
    if (typeof m === 'string' && m.trim()) return m
  }
  return null
}
