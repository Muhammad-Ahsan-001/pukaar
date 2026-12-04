// Shared Edge Function types — mirrors docs/CONTRACT.md §2 + docs/CONTRACT-PUKAAR.md §4.4. Extend, don't break.
// Vocabulary types come from ./contract.ts (byte-identical with src/lib/contract.ts).
import type { AttributeMap } from './attributes.ts'
import type {
  AttrView,
  Category,
  LocationSource,
  ProcessReportRequestExtras,
  ProcessReportResponseExtras,
  ReportStatus,
  Urgency,
} from './contract.ts'

export type {
  ActionCard,
  AssignmentStatus,
  AttributeInput,
  AttributeSource,
  AttrView,
  BloodGroup,
  Category,
  ConversationMode,
  HamdardVoice,
  Lang,
  LocationMode,
  LocationSource,
  OrgType,
  PlaybookKey,
  ReportAttributeRow,
  ReportChannel,
  ReportStatus,
  Role,
  SpokenLang,
  TraceAgent,
  TraceStatus,
  Urgency,
} from './contract.ts'

/** OpenAI is the only AI provider. */
export type Provider = 'openai'

export const CATEGORIES: Category[] = ['hazard', 'fire', 'flood', 'water', 'food', 'health', 'safety', 'accident', 'other']
export const URGENCIES: Urgency[] = ['low', 'medium', 'high', 'critical']

export interface AiMeta { provider: Provider; model: string; fallback: boolean; ms: number }

export interface Extraction {
  category: Category
  urgency: Urgency
  title_en: string
  title_ur: string
  summary_en: string
  summary_ur: string
  /** normalised "<issue> at/near <landmark>, <area>" lowercase English, used for embeddings */
  canonical_en: string
  location_hints: string[]
  language: 'ur' | 'pa' | 'en' | 'mixed'
  is_spam: boolean
  spam_reason: string | null
  food: { food_type: string; servings_estimate: number; safe_hours: number } | null
  confidence_notes: string
}

export interface PhotoCheck {
  matches_claim: boolean
  severity: Urgency
  notes: string
  food_type: string | null
  servings_estimate: number | null
}

export interface VerificationInput {
  category: string
  urgency: string
  reports: {
    summary_en: string
    minutes_ago: number
    distance_m: number
    reporter_trust: number
    has_photo: boolean
    photo_matches: boolean | null
    modes: string[]
  }[]
  independent_reporters: number
  confirms: number
  disputes: number
  heuristic: number
}

export interface DigestPin {
  category: string
  urgency: string
  status: string
  title_en: string
  report_count: number
  minutes_ago: number
  distance_m?: number
}

export interface ProcessReportRequest extends ProcessReportRequestExtras {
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
  ui_language: 'ur' | 'en'
  category_hint?: Category
}

export interface RoutedOrg { org_id: string; org_name: string; org_type: string; distance_m: number; pushed: number }

/**
 * Pukaar extras are optional here so process-report (W5) keeps compiling at F0; W5 fills them
 * (actions, attributes, followup, dispatched_first, enrichment, ai_degraded, pipeline_ms).
 * `attributes`: the contract type is AttrView[]; the Phase-1b process-report still returns the legacy AttributeMap
 * under the same name, so both are allowed until W5 switches to AttrView[].
 */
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
  routed: { org_name: string; org_type: string; distance_m: number }[]
  ai_provider: Provider
  transcript?: string
  food?: { servings: number; safe_until: string; food_type: string } | null
  rejected?: { reason: string; message_en: string; message_ur: string }
  needs_location?: { hints: string[] }
}
