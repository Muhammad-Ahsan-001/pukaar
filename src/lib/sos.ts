// SOS suite shared types — mirror the `sos` Edge Function (docs/CONTRACT-PUKAAR.md §4.1, §4.3, §8.5). Owner: W7.
// SosStatus / ThreatLevel keep their unions (dashboards and the admin console key Records on them).
import type { LocationMode, SosExtraRequest, SosPendingAlert, SosTriggerV2 } from './contract'

export type SosTrigger = SosTriggerV2
export type SosStatus = 'monitoring' | 'alerted' | 'safe' | 'cancelled' | 'resolved'
export type ThreatLevel = 'none' | 'possible' | 'high'

export const SOS_TRIGGERS: SosTrigger[] = ['button', 'hold', 'shake', 'shortcut', 'triple_tap', 'guardian', 'hamdard', 'volume']

export interface SosSession {
  id: string
  user_id: string
  trigger: SosTrigger
  status: SosStatus
  started_at: string
  ended_at: string | null
  alerted_at: string | null
  threat_level: ThreatLevel
  threat_reason: string | null
  transcript: string | null
  cluster_id: string | null
  lat: number | null
  lng: number | null
  created_at: string
  // W7 columns (sos_sessions_view appends them)
  silent?: boolean
  disguise?: boolean
  pending_alert_at?: string | null
  location_mode?: LocationMode | null
}

type Point = { lat?: number; lng?: number; accuracy_m?: number }

export type SosRequest =
  | ({ action: 'start'; session_id: string; trigger: SosTrigger; silent?: boolean; disguise?: boolean; location_mode?: LocationMode } & Point)
  | ({ action: 'chunk'; session_id: string; seq: number; audio_path: string; vad_skipped?: number } & Point)
  | ({ action: 'alert'; session_id: string; reason?: string } & Point)
  | { action: 'location'; session_id: string; lat: number; lng: number; accuracy_m?: number }
  | { action: 'end'; session_id: string; outcome: 'safe' | 'cancelled' }
  | { action: 'evidence'; session_id: string }
  /** "Kya aap mehfooz tareeqay se baat kar sakte hain?" after dispatch ('no' = silent, police told not to call) */
  | { action: 'safe_to_talk'; session_id: string; answer: 'yes' | 'no' }
  | (SosExtraRequest & { location_source?: string })

export interface SosRouted { org_name: string; org_type: string; distance_m: number }

export interface SosResponse {
  session_id: string
  status: SosStatus
  threat_level: ThreatLevel
  alerted: boolean
  silent?: boolean
  /** police organisations alerted (when alerted) */
  routed?: SosRouted[]
  transcript?: string            // this chunk
  no_speech?: boolean
  reason_en?: string
  reason_ur?: string
  /** action 'evidence' (police only): signed URLs of the recorded chunks */
  evidence?: { seq: number; url: string; transcript: string | null; threat_level: ThreatLevel; created_at: string }[]
  /** Guardian heard a high threat: auto-SOS at this time unless cancelled (10 s silent window) */
  pending_alert?: SosPendingAlert | null
  track_url?: string | null
  token?: string
  expires_at?: string
  /** chunk: speech-to-text failed (AI down / out of credits): Guardian cannot hear words right now */
  ai_unavailable?: boolean
  ai_quota?: boolean
}

/** Seconds per self-contained Guardian audio chunk (§8.5: ~10 s patches). */
export const SOS_CHUNK_SECONDS = 10
/** Press-and-hold time of the red SOS button (§8.5). */
export const SOS_HOLD_MS = 2000
/** Full-screen countdown after hold / shake / shortcut, with Cancel (§8.5). */
export const SOS_COUNTDOWN_S = 5
/** Guardian: silent cancel window between a 'high' threat and the automatic SOS (§8.5). */
export const GUARDIAN_CANCEL_S = 10
/** Disguise exit: long-press this long anywhere, then the 4-digit PIN (§8.5). */
export const DISGUISE_EXIT_HOLD_MS = 3000
