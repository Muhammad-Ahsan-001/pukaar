// Client mirror of the escalation timers in supabase/functions/_shared/dispatchRules.ts (code, never AI). Owner: W6.
// Display only: the server decides when to escalate (assignment-action `tick`).
import type { Category, PlaybookKey, Urgency } from '../../lib/contract'

export const ACK_TIMEOUT_S: Record<Urgency, number> = { critical: 60, high: 60, medium: 300, low: 600 }
export const FOOD_ACK_TIMEOUT_S = 600
/**
 * The Command Advisor suggests "Escalate to next unit" after this long without an acknowledgement (spec §14). It is
 * deliberately shorter than the 60 s critical/high escalation timer: every open Command page (15 s) and dashboard
 * (20 s) runs `tick`, so a card shown at 60 s was usually escalated by the timer a few seconds later, before anyone
 * could press it. At 40 s the Command Centre gets a 20-35 s window for the one-click escalation; the timer still
 * escalates at 60 s if nobody acts.
 */
export const ADVISOR_UNACKED_S = 40

export function ackTimeoutS(category: Category | PlaybookKey | string | null | undefined, urgency: Urgency | null | undefined): number {
  if (category === 'food') return FOOD_ACK_TIMEOUT_S
  return ACK_TIMEOUT_S[urgency ?? 'medium'] ?? ACK_TIMEOUT_S.medium
}

export type DeclineReason = 'busy' | 'too_far' | 'no_capability' | 'duplicate' | 'other'
export const DECLINE_REASONS: DeclineReason[] = ['busy', 'too_far', 'no_capability', 'duplicate', 'other']
