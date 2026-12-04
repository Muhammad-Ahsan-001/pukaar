// Client mirror of the escalation timers in supabase/functions/_shared/dispatchRules.ts (code, never AI). Owner: W6.
// Display only: the server decides when to escalate (assignment-action `tick`).
import type { Category, PlaybookKey, Urgency } from '../../lib/contract'

export const ACK_TIMEOUT_S: Record<Urgency, number> = { critical: 60, high: 60, medium: 300, low: 600 }
export const FOOD_ACK_TIMEOUT_S = 600
/** The Command Advisor suggests "Escalate to next unit" after this long without an acknowledgement (spec §14). */
export const ADVISOR_UNACKED_S = 60

export function ackTimeoutS(category: Category | PlaybookKey | string | null | undefined, urgency: Urgency | null | undefined): number {
  if (category === 'food') return FOOD_ACK_TIMEOUT_S
  return ACK_TIMEOUT_S[urgency ?? 'medium'] ?? ACK_TIMEOUT_S.medium
}

export type DeclineReason = 'busy' | 'too_far' | 'no_capability' | 'duplicate' | 'other'
export const DECLINE_REASONS: DeclineReason[] = ['busy', 'too_far', 'no_capability', 'duplicate', 'other']
