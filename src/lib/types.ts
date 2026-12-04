// Shared frontend types. Mirrors docs/CONTRACT.md (+ CONTRACT-1B.md) and docs/CONTRACT-PUKAAR.md §4.4. Extend, don't break.
// Vocabulary types come from ./contract.ts (byte-identical with supabase/functions/_shared/contract.ts).
import type { AttributeMap, ChatTurn, UserUrgency } from './attributes'
import type {
  AssignmentStatus, AttributeInput, AttrView, Category, HamdardVoice, Lang, LocationMode, LocationSource, OrgType,
  ProcessReportRequestExtras, ProcessReportResponseExtras, ReportChannel, ReportStatus, Role, Urgency,
} from './contract'

export type {
  ActionCard, AssignmentStatus, AttributeInput, AttributeSource, AttrView, BloodGroup, Category, ClientContext,
  ConversationMode, DemoKey, EmergencyKey, HamdardVoice, Lang, LocationMode, LocationSource, OrgType, PlaybookKey,
  ReportAttributeRow, ReportChannel, ReportStatus, Role, SpokenLang, TraceAgent, TraceStatus, Urgency,
} from './contract'

export type VoteType = 'confirm' | 'dispute'
/** OpenAI is the only AI provider. */
export type Provider = 'openai'

export const CATEGORIES: Category[] = ['hazard', 'fire', 'flood', 'water', 'food', 'health', 'safety', 'accident', 'other']
export const URGENCIES: Urgency[] = ['low', 'medium', 'high', 'critical']
export const NGO_ORG_TYPES: OrgType[] = ['shelter', 'food_bank', 'health_ngo']
export const RESPONDER_ORG_TYPES: OrgType[] = ['rescue_1122', 'fire', 'police', 'water', 'hospital', 'blood_bank', 'pharmacy']

export interface Profile {
  id: string
  role: Role
  display_name: string | null
  phone: string | null
  language: Lang
  trust_score: number
  is_demo: boolean
  /** Phase 1b: normalised home area from the voice profile, e.g. "G-9/4, Islamabad" */
  home_area: string | null
  /** Phase 1b: set by the complete_onboarding RPC; null = citizen has not finished onboarding */
  onboarded_at: string | null
  created_at: string
  // ---- Pukaar (F0 foundation migration) ----
  /** null until the user picks a mode (W2 location modal) */
  location_mode: LocationMode | null
  receives_all_demo_alerts: boolean
  hamdard_voice: HamdardVoice
  phone_verified_at: string | null
}

/** Row of the `map_pins` view (one per cluster). */
export interface MapPin {
  id: string
  category: Category
  urgency: Urgency
  status: ReportStatus
  lat: number
  lng: number
  report_count: number
  reporter_count: number
  confirm_count: number
  dispute_count: number
  confidence: number
  ai_reason: string | null
  title_en: string | null
  title_ur: string | null
  summary_en: string | null
  summary_ur: string | null
  photo_url: string | null
  food_servings: number | null
  food_type: string | null
  safe_until: string | null
  claimed_org_name: string | null
  created_at: string
  updated_at: string
  last_report_at: string
  /** Phase 1b: merged intake attributes of the cluster's reports */
  attributes: AttributeMap | null
  user_urgency: UserUrgency | null
}

/** Row of the `public_reports` view. */
export interface PublicReport {
  id: string
  cluster_id: string
  category: Category
  urgency: Urgency
  status: ReportStatus
  title_en: string | null
  title_ur: string | null
  summary_en: string | null
  summary_ur: string | null
  language: string | null
  input_modes: string[]
  has_photo: boolean
  photo_url: string | null
  created_at: string
  is_mine: boolean
  /** Phase 1b */
  attributes: AttributeMap | null
  user_urgency: UserUrgency | null
}

/** Own report row (RLS: reporter only). */
export interface MyReport extends Omit<PublicReport, 'is_mine' | 'has_photo' | 'photo_url'> {
  transcript: string | null
  address_text: string | null
  confidence: number
  ai_reason: string | null
  is_spam: boolean
  food_servings: number | null
  safe_until: string | null
}

export interface Organization {
  id: string
  name: string
  org_type: OrgType
  categories: Category[]
  lat: number
  lng: number
  radius_m: number | null
  approved?: boolean
  // ---- Pukaar (F0 foundation migration) ----
  capabilities: string[]
  is_demo: boolean
  expires_at: string | null
  /** on shift (W6 set_org_available) */
  available: boolean
  receives_all_demo_alerts: boolean
  /** registered | seed | overpass | offset */
  source: string
}

/** Row of `my_assignments` (responder / NGO dashboard). */
export interface MyAssignment {
  assignment_id: string
  org_id: string
  org_name: string
  org_type: OrgType
  status: AssignmentStatus
  distance_m: number | null
  note: string | null
  alerted_at: string
  claimed_at: string | null
  in_progress_at: string | null
  resolved_at: string | null
  cluster_id: string
  category: Category
  urgency: Urgency
  cluster_status: ReportStatus
  lat: number
  lng: number
  report_count: number
  confidence: number
  ai_reason: string | null
  title_en: string | null
  title_ur: string | null
  summary_en: string | null
  summary_ur: string | null
  photo_url: string | null
  food_servings: number | null
  food_type: string | null
  safe_until: string | null
  /** Phase 1b */
  attributes: AttributeMap | null
  user_urgency: UserUrgency | null
  /** SOS (women's safety): private cluster, never on the public map */
  is_private: boolean
  sos_session_id: string | null
  // ---- Pukaar: columns appended to my_assignments (F0 foundation migration, §3.2) ----
  acknowledged_at: string | null
  declined_at: string | null
  decline_reason: 'busy' | 'too_far' | 'no_capability' | 'duplicate' | 'other' | null
  escalation_level: number
  escalated_at: string | null
  eta_s: number | null
  eta_source: 'osrm' | 'straight_line' | null
  reason_en: string | null
  reason_ur: string | null
  via_demo_broadcast: boolean
  cluster_is_demo: boolean
  dispatched_first: boolean
  report_channel: ReportChannel | null
  cluster_updated_at: string
}

/** §4.5 notification types (server _shared/notify.ts). */
export type NotificationType = 'new_assignment' | 'status_change' | 'nearby_alert' | 'food_alert' | 'verified' | 'sos_alert'
  | 'sos_logged' | 'new_info' | 'escalation' | 'blood_request' | 'blood_update' | 'donor_request' | 'medicine_request'
  | 'medicine_reply' | 'reservation' | 'hamdard_followup'

export interface AppNotification {
  id: string
  user_id: string
  report_id: string | null
  cluster_id: string | null
  type: NotificationType | string
  title_en: string | null
  title_ur: string | null
  body_en: string | null
  body_ur: string | null
  data: Record<string, unknown> | null
  read_at: string | null
  created_at: string
}

// ---- Edge Function contracts ----
/**
 * Pukaar extras (§4.4) are optional. `attributes`: the contract type is AttributeInput[]; the Phase-1b intake still
 * sends the legacy AttributeMap under the same name, so both are allowed until W5 switches over.
 */
export interface ProcessReportRequest extends Omit<ProcessReportRequestExtras, 'attributes'> {
  client_id: string
  text?: string
  audio_path?: string
  image_paths?: string[]
  lat?: number
  lng?: number
  accuracy_m?: number
  location_source?: LocationSource
  address_text?: string
  language?: 'ur' | 'en' | 'pa' | 'auto'
  ui_language: Lang
  category_hint?: Category
  // ---- Phase 1b (AI intake conversation) ----
  conversation?: ChatTurn[]
  attributes?: AttributeMap | AttributeInput[]
  user_urgency?: UserUrgency
  intake_session_id?: string
  /** every voice turn of the conversation (report-audio bucket), stored as report_media */
  audio_paths?: string[]
}

/** Pukaar extras are optional on the client (§4.4); `attributes` may still be the legacy AttributeMap until W5 lands. */
export interface ProcessReportResponse extends Partial<Omit<ProcessReportResponseExtras, 'attributes'>> {
  attributes?: AttrView[] | AttributeMap
  report_id: string
  cluster_id: string | null
  is_duplicate: boolean
  similarity: number | null
  status: ReportStatus
  confidence: number
  category: Category
  urgency: Urgency
  title_en: string
  title_ur: string
  summary_en: string
  summary_ur: string
  ai_reason: string | null
  routed: { org_name: string; org_type: OrgType; distance_m: number }[]
  ai_provider: Provider
  transcript?: string
  food?: { servings: number; safe_until: string; food_type: string } | null
  rejected?: { reason: string; message_en: string; message_ur: string }
  needs_location?: { hints: string[] }
}

export interface VoteResponse {
  status: ReportStatus
  confidence: number
  confirm_count: number
  dispute_count: number
  ai_reason: string | null
}

export interface AssignmentActionResponse {
  assignment_id: string
  status: AssignmentStatus
  cluster_status: ReportStatus
}

export interface DigestResponse {
  en: string
  ur: string
  provider: Provider
  generated_at: string
  pin_count: number
  /** false for the "all quiet" message and the fixed-wording fallback (show <AiLabel/> only when true) */
  ai?: boolean
  /** the digest read aloud in the requested ui_language (omitted when TTS failed / was slow: fall back to api.tts) */
  audio_url?: string
}
