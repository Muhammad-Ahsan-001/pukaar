// Pukaar x Hamdard shared contract (docs/CONTRACT-PUKAAR.md §4.3). Server copy: supabase/functions/_shared/contract.ts;
// client copy: src/lib/contract.ts. The two files are BYTE-IDENTICAL and have NO imports: edit one, copy it over.
// Types are frozen (add fields/exports only). The constants at the bottom are shared data (playbook slot keys,
// attribute labels, emergency numbers) so the server agents and the client chips speak the same vocabulary.

// ---------- vocabulary
export type Lang = 'ur' | 'en'
export type SpokenLang = 'ur' | 'en' | 'roman'
export type Role = 'citizen' | 'ngo' | 'responder' | 'admin' | 'command'
export type OrgType = 'shelter' | 'food_bank' | 'health_ngo' | 'rescue_1122' | 'fire' | 'police' | 'water' | 'hospital' | 'blood_bank' | 'pharmacy'
export type Category = 'hazard' | 'fire' | 'flood' | 'water' | 'food' | 'health' | 'safety' | 'accident' | 'other'
export type PlaybookKey = Category | 'blood' | 'medicine' | 'sos'
export type Urgency = 'low' | 'medium' | 'high' | 'critical'
export type ReportStatus = 'unconfirmed' | 'verified' | 'disputed' | 'in_progress' | 'resolved'
export type AssignmentStatus = 'alerted' | 'claimed' | 'in_progress' | 'resolved'
export type IntentKind = 'report' | 'sos' | 'blood' | 'medicine' | 'status' | 'smalltalk' | 'unclear'
export type LocationMode = 'islamabad' | 'my_location'
export type LocationSource = 'gps' | 'demo_pin' | 'map' | 'geocoded' | 'confirmed' | 'fallback'
export type AttributeSource = 'voice' | 'photo' | 'text' | 'agent_question' | 'responder'
export type ConversationMode = 'realtime' | 'turn' | 'text'
export type ReportChannel = 'hamdard_realtime' | 'hamdard_turn' | 'hamdard_text' | 'voice_note' | 'photo' | 'photo_voice' | 'text' | 'sos'
export type BloodGroup = 'O-' | 'O+' | 'A-' | 'A+' | 'B-' | 'B+' | 'AB-' | 'AB+'
export type BloodComponent = 'whole_blood' | 'packed_cells' | 'platelets' | 'plasma'
export type MedicineForm = 'tablet' | 'capsule' | 'syrup' | 'injection' | 'inhaler' | 'drops' | 'cream' | 'other'
export type HamdardVoice = 'marin' | 'cedar' | 'alloy' | 'ash' | 'ballad' | 'coral' | 'echo' | 'sage' | 'shimmer' | 'verse'
export type DemoKey = 'citizen' | 'rescue1122' | 'fire' | 'police' | 'hospital' | 'bloodbank' | 'pharmacy' | 'ngo' | 'command'
export type EmergencyKey = 'rescue' | 'police' | 'fire' | 'ambulance'
export type TraceAgent = 'hamdard' | 'orchestrator' | 'intake' | 'verification' | 'dispatch' | 'vision' | 'guardian' | 'qatra' | 'milgayi' | 'care_coordinator' | 'command_advisor' | 'system'
export type TraceStatus = 'ok' | 'fallback' | 'error' | 'skipped' | 'cached'
export type ApiErrorCode = 'ai_quota' | 'ai_unavailable' | 'realtime_unavailable' | 'needs_confirmation' | 'unauthorized' | 'forbidden'
  | 'bad_request' | 'not_found' | 'conflict' | 'rate_limited' | 'not_implemented' | 'internal'
export interface ApiErrorBody { error: string; code: ApiErrorCode | string; message_en?: string; message_ur?: string }

// ---------- location context sent with every Hamdard / report call
export interface ClientContext {
  lat: number | null; lng: number | null; accuracy_m: number | null   // the REPORT point (demo pin in islamabad mode)
  location_source: LocationSource | null
  location_mode: LocationMode
  gps_lat: number | null; gps_lng: number | null                       // raw GPS (only meaningful in my_location)
  ui_language: Lang
}

// ---------- attributes
export interface AttributeInput {
  key: string; value: string; source: AttributeSource
  unit?: string | null; label_en?: string | null; label_ur?: string | null; value_ur?: string | null
  value_num?: number | null; confidence?: number | null
}
export interface AttrView {
  key: string; label_en: string; label_ur: string; value: string; value_ur: string | null
  value_num: number | null; value_ts: string | null; unit: string | null; source: AttributeSource
  confidence: number; icon: string; severity: 'info' | 'warn' | 'danger'; is_new_info: boolean; created_at: string | null
}
export interface ReportAttributeRow extends AttrView {
  id: string; report_id: string; cluster_id: string | null; derived_from: string | null; created_by: string | null; created_at: string
}
export interface QuickReplyChip { key: string; value: string; label_en: string; label_ur: string; icon?: string }
export interface SlotSpec {
  key: string; label_en: string; label_ur: string; required: boolean
  question_ur: string; question_en: string; question_roman: string; quick_replies: QuickReplyChip[]
}

// ---------- action transparency
export type ActionKind = 'unit_alerted' | 'hospital_informed' | 'donors_standby' | 'pharmacies_notified' | 'ngo_alerted'
  | 'police_alerted' | 'queued_offline' | 'unconfirmed' | 'no_responder'
export type ActionStatus = 'pending' | 'alerted' | 'acknowledged' | 'en_route' | 'on_scene' | 'resolved' | 'declined' | 'escalated'
export interface ActionCard {
  id: string                       // assignment id, or '<kind>:<ref>'
  kind: ActionKind; org_id: string | null; org_type: OrgType | null
  title_en: string; title_ur: string           // 'Rescue 1122 — alerted'
  detail_en: string | null; detail_ur: string | null   // '7 min away'
  eta_min: number | null; status: ActionStatus; is_demo: boolean; unconfirmed: boolean; updated_at: string
}

// ---------- trace
export interface AgentTraceRow {
  id: string; cluster_id: string | null; report_id: string | null; conversation_id: string | null
  sos_session_id: string | null; blood_request_id: string | null; medicine_request_id: string | null
  agent: TraceAgent; step: string; input_summary: string | null; output_summary: string | null; reason: string | null
  latency_ms: number | null; model: string | null; status: TraceStatus; public: boolean
  data: Record<string, unknown> | null; created_at: string
}

// ---------- conversations
export interface ConversationTurn {
  id: string; role: 'user' | 'hamdard' | 'tool' | 'system'; text: string; lang?: SpokenLang; at: string
  audio_path?: string; tool?: { name: ToolName; call_id: string; ok: boolean }
}

// ---------- Hamdard tools (§5.3)
export type ToolName = 'start_report' | 'set_attribute' | 'geocode_place' | 'confirm_location' | 'submit_report'
  | 'trigger_sos' | 'request_blood' | 'find_medicine' | 'get_report_status'
export interface ToolCallRequest {
  conversation_id: string; call_id: string; name: ToolName; arguments: Record<string, unknown>
  context: ClientContext
  client_result?: Record<string, unknown>      // confirm_location / trigger_sos: what the client already did
}
export interface ToolCallResponse {
  call_id: string; ok: boolean
  output: Record<string, unknown>              // JSON.stringify(output) is sent to the model as function_call_output
  ui: ToolUi[]; error?: ApiErrorBody
}
export type LocationConfirmReason = 'confirm_geocode' | 'gps_conflict' | 'no_location'
export type ToolUi =
  | { type: 'location_confirm'; call_id: string; lat: number; lng: number; label: string; reason: LocationConfirmReason; alt: { lat: number; lng: number; label: string } | null }
  | { type: 'attributes'; report_id: string | null; attributes: AttrView[] }
  | { type: 'confirm_summary'; category: PlaybookKey; summary_ur: string; summary_en: string }
  | { type: 'action_cards'; report_id: string | null; cluster_id: string | null; cards: ActionCard[] }
  | { type: 'blood_request'; request_id: string; status: string }
  | { type: 'medicine_request'; request_id: string }
  | { type: 'sos_started'; session_id: string; track_url: string | null }
  | { type: 'emergency_calls'; numbers: EmergencyKey[] }
  | { type: 'silent_mode'; on: boolean }
export type ClientAction =
  | { type: 'trigger_sos'; call_id: string; silent: boolean; reason: string }
  | { type: 'confirm_location'; call_id: string; lat: number; lng: number; label: string; reason: LocationConfirmReason; alt: { lat: number; lng: number; label: string } | null }
  | { type: 'silent_mode'; on: boolean }
  | { type: 'open'; path: string }             // app-relative, e.g. '/qatra/<id>'

// ---------- realtime-session
export interface RealtimeSessionRequest {
  conversation_id?: string | null; ui_language: Lang; voice?: HamdardVoice | null
  context: ClientContext; category_hint?: PlaybookKey | null; resume_report_id?: string | null
}
export interface RealtimeSessionResponse {
  conversation_id: string; client_secret: string; expires_at: number   // unix seconds
  model: string                    // informational; the browser never hard-codes it
  voice: HamdardVoice; calls_url: string                              // 'https://api.openai.com/v1/realtime/calls'
  tool_names: ToolName[]
}

// ---------- hamdard (turn / text / follow-up)
export interface HamdardTurnRequest {
  action: 'turn'; conversation_id: string; mode: 'turn' | 'text'; ui_language: Lang; context: ClientContext
  text?: string; audio_path?: string; image_paths?: string[]; quick_reply?: { key: string; value: string }
  category_hint?: PlaybookKey | null
  client_tool_results?: { call_id: string; name: ToolName; output: Record<string, unknown> }[]
}
export interface HamdardFollowupRequest {        // after a direct (non-conversation) submit: ask missing slots
  action: 'followup'; report_id: string; conversation_id?: string | null; ui_language: Lang; context: ClientContext
  text?: string; audio_path?: string; quick_reply?: { key: string; value: string }
}
export interface HamdardStatusRequest { action: 'status'; report_id: string }
export interface HamdardAppendRequest { action: 'append'; conversation_id: string; turns: ConversationTurn[] }
export interface HamdardEndRequest { action: 'end'; conversation_id: string; reason: 'user' | 'submitted' | 'fallback' | 'error' }
export type HamdardRequest = HamdardTurnRequest | HamdardFollowupRequest | HamdardStatusRequest | HamdardAppendRequest | HamdardEndRequest
export interface HamdardTurnResponse {
  conversation_id: string
  transcript?: string; no_speech?: boolean
  reply: { text: string; lang: SpokenLang; text_ur: string; text_en: string }
  reply_audio_url?: string                     // turn mode only
  quick_replies: QuickReplyChip[]
  intent: IntentKind; category: PlaybookKey | null
  questions_asked: number                      // 0..3
  missing_slots: SlotSpec[]
  draft_attributes: AttrView[]
  stage: 'collecting' | 'confirming' | 'submitted' | 'dispatched' | 'done'
  ui: ToolUi[]; client_actions: ClientAction[]
  report_id: string | null; cluster_id: string | null
  silent: boolean                              // safe_to_talk = no → text only
}
export interface ReportStatusView {
  report_id: string; cluster_id: string | null; status: ReportStatus; category: Category; urgency: Urgency
  title_en: string | null; title_ur: string | null; actions: ActionCard[]; attributes: AttrView[]
  last_update_en: string; last_update_ur: string; updated_at: string
}

// ---------- process-report additions (merged into ProcessReportRequest / ProcessReportResponse in types.ts)
export interface ProcessReportRequestExtras {
  channel?: ReportChannel; captured_at?: string; location_mode?: LocationMode
  conversation_id?: string; attributes?: AttributeInput[]          // existing location_source widens to LocationSource
  urgency_hint?: Urgency; user_urgency?: 'emergency' | 'urgent' | 'can_wait'
}
export interface ProcessReportResponseExtras {
  actions: ActionCard[]; attributes: AttrView[]
  followup: { needed: boolean; missing_slots: SlotSpec[] }
  dispatched_first: boolean; enrichment: 'pending' | 'done' | 'failed'
  ai_degraded: 'quota' | 'timeout' | 'error' | null; pipeline_ms: number
}

// ---------- assignment-action
export type AssignmentActionRequest =
  | { action: 'claim' | 'start' | 'resolve' | 'ack'; assignment_id: string; note?: string }
  | { action: 'decline'; assignment_id: string; reason: 'busy' | 'too_far' | 'no_capability' | 'duplicate' | 'other'; note?: string }
  | { action: 'add_info'; assignment_id: string; key: string; value: string; label_en?: string; label_ur?: string }
  | { action: 'tick' }
export interface AssignmentActionResult {
  assignment_id?: string; status?: AssignmentStatus; acknowledged_at?: string | null; declined_at?: string | null
  escalated: { cluster_id: string; from_org_id: string; to_org_id: string | null; level: number }[]
}

// ---------- demo-login / phone-session
export interface DemoLoginRequest { key: DemoKey; device_id: string }          // device_id: random, localStorage 'pukaar.device'
export interface DemoLoginResponse { token_hash: string; type: 'magiclink'; email: string; role: Role; home: string; display_name: string }
export type PhoneSessionRequest =
  | { action: 'start'; phone: string }
  | { action: 'verify'; challenge_id: string; code: string; display_name?: string; merge_anonymous?: boolean }
export type PhoneSessionResponse =
  | { action: 'start'; challenge_id: string; phone_e164: string; code: string; expires_in_s: number }   // code is mock, auto-pasted
  | { action: 'verify'; token_hash: string; type: 'magiclink'; user_id: string; is_new: boolean; merged: number }

// ---------- demo-responders
export interface DemoRespondersRequest { lat: number; lng: number; radius_m?: number }
export interface DemoRespondersResponse {
  created: number; existing: number; covered_types: OrgType[]
  units: { org_id: string; name: string; org_type: OrgType; lat: number; lng: number; source: 'overpass' | 'offset' | 'existing'; expires_at: string | null }[]
}

// ---------- sos additions (existing SosRequest union gains these)
export type SosTriggerV2 = 'button' | 'hold' | 'shake' | 'shortcut' | 'triple_tap' | 'guardian' | 'hamdard' | 'volume'
export type SosExtraRequest =
  | { action: 'panic'; session_id: string; trigger: SosTriggerV2; silent: boolean; lat?: number; lng?: number; accuracy_m?: number
      reason?: string; transcript?: string; location_mode?: LocationMode }
  | { action: 'cancel_pending'; session_id: string }
  | { action: 'track_link'; session_id: string }
  | { action: 'tick' }
export interface SosPendingAlert { alert_at: string; reason_en: string; reason_ur: string }
export interface SosExtraResponse { pending_alert?: SosPendingAlert | null; track_url?: string | null; token?: string; expires_at?: string }

// ---------- qatra
export interface QatraCreateInput {
  source: 'voice' | 'whatsapp_forward' | 'form' | 'hamdard' | 'care_coordinator'; client_id: string
  raw_text?: string; audio_path?: string; blood_group?: BloodGroup; units?: number; component?: BloodComponent
  hospital_name?: string; hospital_org_id?: string; needed_by_text?: string; needed_by?: string; contact_phone?: string
  lat?: number; lng?: number; conversation_id?: string; related_cluster_id?: string
}
export interface BloodRequestView {
  id: string; blood_group: BloodGroup; component: BloodComponent; units: number; units_fulfilled: number
  hospital_name: string | null; hospital_org_id: string | null; lat: number; lng: number; needed_by: string | null
  status: 'held' | 'open' | 'matching' | 'donor_en_route' | 'fulfilled' | 'cancelled' | 'expired'
  fraud_flags: string[]; held_reason: string | null; duplicate_count: number; is_mine: boolean
  contact_phone_masked: string | null; is_demo: boolean; created_at: string; updated_at: string
}
export interface DonorResponseView {
  id: string; request_id: string; status: 'notified' | 'accepted' | 'declined' | 'en_route' | 'arrived' | 'donated' | 'released' | 'cancelled'
  donor_label: string                          // 'Donor O- #3' — never a name or phone
  blood_group: BloodGroup; eta_min: number | null; lat: number | null; lng: number | null; updated_at: string
}
export interface QatraCreateResult {
  request: BloodRequestView; merged_into: string | null; held: boolean; fraud_flags: string[]
  missing: string[]; compatible_donor_groups: BloodGroup[]; donors_notified: number; actions: ActionCard[]
}
export type QatraRequest =
  | ({ action: 'create' } & QatraCreateInput)
  | { action: 'parse'; raw_text: string }
  | { action: 'get'; request_id: string }
  | { action: 'list_mine' }
  | { action: 'cancel'; request_id: string }
  | { action: 'verify'; request_id: string; approve: boolean; note?: string }
  | { action: 'notify_next_batch'; request_id: string }
  | { action: 'respond'; request_id: string; response: 'accept' | 'decline' }
  | { action: 'donor_location'; request_id: string; lat: number; lng: number }
  | { action: 'arrived'; request_id: string }
  | { action: 'confirm_donation'; request_id: string; donor_response_id: string; units?: number }
  | { action: 'register_donor'; blood_group: BloodGroup; last_donation_at?: string | null; available?: boolean; lat?: number; lng?: number }
  | { action: 'hospital_queue' }
export interface QatraResponse {
  request?: BloodRequestView; requests?: BloodRequestView[]; responses?: DonorResponseView[]
  parsed?: Partial<QatraCreateInput> & { fraud_flags: string[]; missing: string[] }
  create?: QatraCreateResult; donor?: { blood_group: BloodGroup; eligible: boolean; next_eligible_at: string | null; available: boolean } | null
  donors_notified?: number; actions?: ActionCard[]
}

// ---------- milgayi
export interface CatalogItem { id: string; brand: string; salt: string; strength: string | null; form: MedicineForm; pack: string | null; typical_price_rs: number | null }
export interface MilGayiCreateInput {
  source: 'voice' | 'prescription_photo' | 'text' | 'hamdard'; client_id: string
  raw_text?: string; audio_path?: string; image_path?: string; medicine_name?: string; strength?: string
  form?: MedicineForm; quantity?: number; alternatives_ok?: boolean; lat?: number; lng?: number; conversation_id?: string
}
export interface MedicineRequestView {
  id: string; medicine_name: string; strength: string | null; form: string | null; quantity: number | null
  matched: CatalogItem | null; alternatives_ok: boolean; lat: number; lng: number; radius_m: number
  status: 'open' | 'widened' | 'reserved' | 'fulfilled' | 'no_stock' | 'cancelled' | 'expired'
  is_mine: boolean; requester_label: string; created_at: string; updated_at: string
}
export interface PharmacyReplyView {
  id: string; org_id: string; org_name: string; lat: number; lng: number; distance_m: number | null
  status: 'pending' | 'available' | 'unavailable' | 'alternative'; price_rs: number | null
  alternative: CatalogItem | null; alt_text: string | null; replied_at: string | null
}
export interface ReservationView { id: string; request_id: string; reply_id: string; org_name: string; status: 'held' | 'picked_up' | 'expired' | 'cancelled'; held_until: string }
export interface MilGayiCreateResult { request: MedicineRequestView; matched: CatalogItem | null; pharmacies_notified: number; radius_m: number; actions: ActionCard[] }
export type MilGayiRequest =
  | ({ action: 'create' } & MilGayiCreateInput)
  | { action: 'match'; query: string }
  | { action: 'get'; request_id: string }
  | { action: 'list_mine' }
  | { action: 'reply'; request_id: string; org_id: string; status: 'available' | 'unavailable' | 'alternative'; price_rs?: number; alt_catalog_id?: string; alt_text?: string }
  | { action: 'reserve'; request_id: string; reply_id: string }
  | { action: 'cancel_reservation'; reservation_id: string }
  | { action: 'pickup'; reservation_id: string }
  | { action: 'widen'; request_id: string }
  | { action: 'alternatives'; request_id: string }
  | { action: 'pharmacy_queue'; org_ids?: string[] }
export interface MilGayiResponse {
  request?: MedicineRequestView; requests?: MedicineRequestView[]; replies?: PharmacyReplyView[]
  matches?: CatalogItem[]; alternatives?: { items: CatalogItem[]; disclaimer_en: string; disclaimer_ur: string }
  reservation?: ReservationView; queue?: (MedicineRequestView & { my_reply: PharmacyReplyView | null; distance_m: number })[]
  create?: MilGayiCreateResult
}

// =====================================================================================================================
// Shared constants (F0 additions; data, not logic). Safety-critical rules live in code modules, not here:
// blood.ts (compatibility, eligibility), dispatchRules.ts (dispatch-first, escalation), time.ts (Asia/Karachi).
// =====================================================================================================================

export const CATEGORY_KEYS: Category[] = ['hazard', 'fire', 'flood', 'water', 'food', 'health', 'safety', 'accident', 'other']
export const PLAYBOOK_KEYS: PlaybookKey[] = [...CATEGORY_KEYS, 'blood', 'medicine', 'sos']
export const BLOOD_GROUP_KEYS: BloodGroup[] = ['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+']
export const HAMDARD_VOICES: HamdardVoice[] = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse']
export const DEFAULT_HAMDARD_VOICE: HamdardVoice = 'marin'

/** Pakistan emergency numbers (DECISIONS: 1122 Rescue, 15 Police, 16 Fire, 115 Edhi ambulance). src/config.ts reads these. */
export const EMERGENCY_DIAL: Record<EmergencyKey, { number: string; label_en: string; label_ur: string }> = {
  rescue: { number: '1122', label_en: 'Rescue 1122', label_ur: 'ریسکیو 1122' },
  police: { number: '15', label_en: 'Police 15', label_ur: 'پولیس 15' },
  fire: { number: '16', label_en: 'Fire Brigade 16', label_ur: 'فائر بریگیڈ 16' },
  ambulance: { number: '115', label_en: 'Edhi Ambulance 115', label_ur: 'ایدھی ایمبولینس 115' },
}

/** Slot-filling limits (§5.4): at most 3 follow-up questions; 'pata nahi' is stored as 'unknown' and never re-asked. */
export const MAX_FOLLOWUP_QUESTIONS = 3
export const UNKNOWN_VALUE = 'unknown'

/** What kind of value a slot holds (drives parsing, chips and quick replies). */
export type SlotKind = 'text' | 'number' | 'yesno' | 'duration' | 'clock' | 'blood_group' | 'location' | 'photo'

export interface AttributeKeySpec {
  label_en: string; label_ur: string
  unit: string | null          // persons | households | units | packs | null
  icon: string                 // ATTRIBUTE_ICONS name (src/lib/attributes.ts)
  kind: SlotKind
  /** severity when the value is a "bad" answer ('yes' to trapped, 'no' to conscious, ...) */
  alarm?: { when: string; severity: 'warn' | 'danger' }
}

/** Standard attribute keys with labels. Any other useful fact is saved as a custom snake_case key. */
export const ATTRIBUTE_KEYS: Record<string, AttributeKeySpec> = {
  // common
  location: { label_en: 'Location', label_ur: 'مقام', unit: null, icon: 'map-pin', kind: 'location' },
  landmark: { label_en: 'Nearby landmark', label_ur: 'قریبی نشانی', unit: null, icon: 'map-pin', kind: 'text' },
  user_urgency: { label_en: 'How urgent', label_ur: 'کتنا ضروری', unit: null, icon: 'siren', kind: 'text' },
  people_affected: { label_en: 'People affected', label_ur: 'متاثرہ افراد', unit: 'persons', icon: 'users', kind: 'number' },
  injuries: { label_en: 'Anyone hurt', label_ur: 'کوئی زخمی', unit: null, icon: 'bandage', kind: 'yesno', alarm: { when: 'yes', severity: 'danger' } },
  children_at_risk: { label_en: 'Children at risk', label_ur: 'بچوں کو خطرہ', unit: null, icon: 'baby', kind: 'yesno', alarm: { when: 'yes', severity: 'warn' } },
  since_when: { label_en: 'Since when', label_ur: 'کب سے', unit: null, icon: 'clock', kind: 'text' },
  still_happening: { label_en: 'Still happening', label_ur: 'ابھی بھی جاری', unit: null, icon: 'eye', kind: 'yesno' },
  recurring: { label_en: 'Happened before', label_ur: 'پہلے بھی ہوا', unit: null, icon: 'repeat', kind: 'yesno' },
  road_blocked: { label_en: 'Road blocked', label_ur: 'راستہ بند', unit: null, icon: 'construction', kind: 'yesno', alarm: { when: 'yes', severity: 'warn' } },
  // food
  food_type: { label_en: 'Food', label_ur: 'کھانا', unit: null, icon: 'utensils', kind: 'text' },
  servings: { label_en: 'Servings', label_ur: 'افراد کے لیے', unit: 'persons', icon: 'users', kind: 'number' },
  pickup_window: { label_en: 'Pickup window', label_ur: 'لے جانے کا وقت', unit: null, icon: 'clock', kind: 'clock' },
  pickup_until: { label_en: 'Pick up by', label_ur: 'کب تک لے جائیں', unit: null, icon: 'clock', kind: 'clock' },
  safe_for: { label_en: 'Stays safe for', label_ur: 'کب تک ٹھیک رہے گا', unit: null, icon: 'clock', kind: 'duration' },
  safe_until: { label_en: 'Safe until', label_ur: 'کب تک ٹھیک', unit: null, icon: 'clock', kind: 'clock' },
  needs_refrigeration: { label_en: 'Needs fridge', label_ur: 'فریج کی ضرورت', unit: null, icon: 'thermometer', kind: 'yesno' },
  veg: { label_en: 'Veg / non-veg', label_ur: 'سبزی / گوشت', unit: null, icon: 'utensils', kind: 'text' },
  packaging: { label_en: 'Packaging', label_ur: 'پیکنگ', unit: null, icon: 'info', kind: 'text' },
  contact_preference: { label_en: 'Contact', label_ur: 'رابطے کا طریقہ', unit: null, icon: 'info', kind: 'text' },
  // fire
  people_trapped: { label_en: 'People trapped', label_ur: 'پھنسے ہوئے لوگ', unit: 'persons', icon: 'users', kind: 'number', alarm: { when: 'yes', severity: 'danger' } },
  spreading: { label_en: 'Spreading', label_ur: 'آگ پھیل رہی ہے', unit: null, icon: 'flame', kind: 'yesno', alarm: { when: 'yes', severity: 'danger' } },
  building_type: { label_en: 'Building', label_ur: 'عمارت', unit: null, icon: 'info', kind: 'text' },
  floor: { label_en: 'Floor', label_ur: 'منزل', unit: null, icon: 'info', kind: 'text' },
  gas_cylinders: { label_en: 'Gas cylinders nearby', label_ur: 'قریب گیس سلنڈر', unit: null, icon: 'alert-triangle', kind: 'yesno', alarm: { when: 'yes', severity: 'danger' } },
  // accident
  injured_count: { label_en: 'Injured', label_ur: 'زخمی', unit: 'persons', icon: 'bandage', kind: 'number' },
  conscious: { label_en: 'Conscious', label_ur: 'ہوش میں', unit: null, icon: 'heart-pulse', kind: 'yesno', alarm: { when: 'no', severity: 'danger' } },
  heavy_bleeding: { label_en: 'Heavy bleeding', label_ur: 'زیادہ خون بہہ رہا ہے', unit: null, icon: 'droplets', kind: 'yesno', alarm: { when: 'yes', severity: 'danger' } },
  vehicles_count: { label_en: 'Vehicles', label_ur: 'گاڑیاں', unit: null, icon: 'car', kind: 'number' },
  // hazard
  hazard_type: { label_en: 'Hazard', label_ur: 'خطرے کی قسم', unit: null, icon: 'alert-triangle', kind: 'text' },
  risk_children: { label_en: 'Risk to children', label_ur: 'بچوں کو خطرہ', unit: null, icon: 'baby', kind: 'yesno', alarm: { when: 'yes', severity: 'warn' } },
  risk_traffic: { label_en: 'Risk to traffic', label_ur: 'ٹریفک کو خطرہ', unit: null, icon: 'car', kind: 'yesno', alarm: { when: 'yes', severity: 'warn' } },
  // safety (crime / harassment)
  happening_now: { label_en: 'Happening now', label_ur: 'ابھی ہو رہا ہے', unit: null, icon: 'siren', kind: 'yesno', alarm: { when: 'yes', severity: 'danger' } },
  safe_to_talk: { label_en: 'Safe to talk', label_ur: 'بات کرنا محفوظ', unit: null, icon: 'shield-alert', kind: 'yesno', alarm: { when: 'no', severity: 'danger' } },
  weapon: { label_en: 'Weapon', label_ur: 'ہتھیار', unit: null, icon: 'shield-alert', kind: 'yesno', alarm: { when: 'yes', severity: 'danger' } },
  suspect_present: { label_en: 'Suspect present', label_ur: 'ملزم موجود', unit: null, icon: 'eye', kind: 'yesno', alarm: { when: 'yes', severity: 'warn' } },
  // water
  issue_type: { label_en: 'Issue', label_ur: 'مسئلہ', unit: null, icon: 'droplets', kind: 'text' },
  households_affected: { label_en: 'Households affected', label_ur: 'متاثرہ گھر', unit: 'households', icon: 'users', kind: 'number' },
  // health
  what_happening: { label_en: 'What happened', label_ur: 'کیا ہوا', unit: null, icon: 'heart-pulse', kind: 'text' },
  symptoms_pattern: { label_en: 'Symptoms', label_ur: 'علامات', unit: null, icon: 'thermometer', kind: 'text' },
  breathing: { label_en: 'Breathing', label_ur: 'سانس لے رہا ہے', unit: null, icon: 'heart-pulse', kind: 'yesno', alarm: { when: 'no', severity: 'danger' } },
  // flood
  water_depth: { label_en: 'Water depth', label_ur: 'پانی کی گہرائی', unit: null, icon: 'waves', kind: 'text' },
  people_stranded: { label_en: 'People stranded', label_ur: 'پانی میں پھنسے لوگ', unit: 'persons', icon: 'users', kind: 'number', alarm: { when: 'yes', severity: 'danger' } },
  houses_flooded: { label_en: 'Houses flooded', label_ur: 'گھروں میں پانی', unit: null, icon: 'waves', kind: 'number' },
  water_rising: { label_en: 'Water rising', label_ur: 'پانی بڑھ رہا ہے', unit: null, icon: 'waves', kind: 'yesno', alarm: { when: 'yes', severity: 'danger' } },
  // blood (Qatra)
  blood_group: { label_en: 'Blood group', label_ur: 'بلڈ گروپ', unit: null, icon: 'droplets', kind: 'blood_group' },
  units: { label_en: 'Units', label_ur: 'بوتلیں', unit: 'units', icon: 'droplets', kind: 'number' },
  hospital: { label_en: 'Hospital', label_ur: 'ہسپتال', unit: null, icon: 'heart-pulse', kind: 'text' },
  needed_by: { label_en: 'Needed by', label_ur: 'کب تک چاہیے', unit: null, icon: 'clock', kind: 'duration' },
  needed_by_at: { label_en: 'Needed by', label_ur: 'کب تک چاہیے', unit: null, icon: 'clock', kind: 'clock' },
  component: { label_en: 'Component', label_ur: 'خون کا جز', unit: null, icon: 'droplets', kind: 'text' },
  contact: { label_en: 'Contact', label_ur: 'رابطہ', unit: null, icon: 'info', kind: 'text' },
  // medicine (Mil Gayi)
  medicine_name: { label_en: 'Medicine', label_ur: 'دوا', unit: null, icon: 'heart-pulse', kind: 'text' },
  strength: { label_en: 'Strength', label_ur: 'طاقت', unit: null, icon: 'info', kind: 'text' },
  quantity: { label_en: 'Quantity', label_ur: 'تعداد', unit: 'packs', icon: 'info', kind: 'number' },
  form: { label_en: 'Form', label_ur: 'قسم', unit: null, icon: 'info', kind: 'text' },
  alternatives_ok: { label_en: 'Alternatives OK', label_ur: 'متبادل قبول', unit: null, icon: 'repeat', kind: 'yesno' },
  prescription_photo: { label_en: 'Prescription', label_ur: 'نسخہ', unit: null, icon: 'eye', kind: 'photo' },
}

export type DispatchFirstRule = 'always' | 'conditional' | 'never' | 'module'

export interface PlaybookSpec {
  key: PlaybookKey
  /** asked in this order, only when missing; 'location' is never asked when a point is known */
  required: string[]
  /** saved when heard, never asked */
  extras: string[]
  /** asked AFTER dispatch (sos only) */
  after_dispatch: string[]
  /** the rule itself is code: _shared/dispatchRules.ts isDispatchFirst() */
  dispatch_first: DispatchFirstRule
}

/** Category playbooks (§2.4 / §5.4): required slots + extras. Questions/quick replies live in _shared/hamdard/playbooks.ts. */
export const PLAYBOOKS: Record<PlaybookKey, PlaybookSpec> = {
  // pickup_window is never asked on its own: when safe_for is known it defaults to pickup_until = safe_until (§5.4)
  food: {
    key: 'food', required: ['food_type', 'servings', 'safe_for', 'pickup_window', 'location'],
    extras: ['needs_refrigeration', 'veg', 'packaging', 'contact_preference'], after_dispatch: [], dispatch_first: 'never',
  },
  fire: {
    key: 'fire', required: ['location', 'people_trapped', 'spreading'],
    extras: ['building_type', 'floor', 'gas_cylinders'], after_dispatch: [], dispatch_first: 'always',
  },
  accident: {
    key: 'accident', required: ['location', 'injured_count', 'conscious', 'heavy_bleeding'],
    extras: ['vehicles_count', 'road_blocked'], after_dispatch: [], dispatch_first: 'always',
  },
  hazard: {
    key: 'hazard', required: ['hazard_type', 'location'],
    extras: ['risk_children', 'risk_traffic'], after_dispatch: [], dispatch_first: 'never',
  },
  safety: {
    key: 'safety', required: ['happening_now', 'location', 'safe_to_talk'],
    extras: ['weapon', 'suspect_present'], after_dispatch: [], dispatch_first: 'conditional',
  },
  water: {
    key: 'water', required: ['issue_type', 'location'],
    extras: ['households_affected', 'since_when'], after_dispatch: [], dispatch_first: 'never',
  },
  health: {
    key: 'health', required: ['what_happening', 'people_affected', 'location'],
    extras: ['symptoms_pattern', 'conscious', 'breathing', 'heavy_bleeding'], after_dispatch: [], dispatch_first: 'conditional',
  },
  flood: {
    key: 'flood', required: ['location', 'water_depth', 'people_stranded'],
    extras: ['houses_flooded', 'water_rising'], after_dispatch: [], dispatch_first: 'conditional',
  },
  blood: {
    key: 'blood', required: ['blood_group', 'units', 'hospital', 'needed_by'],
    extras: ['component', 'contact'], after_dispatch: [], dispatch_first: 'module',
  },
  medicine: {
    key: 'medicine', required: ['medicine_name', 'strength', 'quantity'],
    extras: ['form', 'alternatives_ok', 'prescription_photo'], after_dispatch: [], dispatch_first: 'module',
  },
  sos: {
    key: 'sos', required: [], extras: [], after_dispatch: ['safe_to_talk'], dispatch_first: 'always',
  },
  other: {
    key: 'other', required: ['location'], extras: [], after_dispatch: [], dispatch_first: 'never',
  },
}

/** Derived attributes computed on the server (§5.4): value_ts is UTC, value is the PKT clock label. */
export const DERIVED_ATTRIBUTES: { from: string; key: string }[] = [
  { from: 'safe_for', key: 'safe_until' },
  { from: 'pickup_window', key: 'pickup_until' },
  { from: 'needed_by', key: 'needed_by_at' },
]
