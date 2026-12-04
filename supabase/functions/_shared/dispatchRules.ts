// Dispatch rules (docs/CONTRACT-PUKAAR.md §8.2). SAFETY-CRITICAL: code, never AI. An SOS or critical report never
// waits on an AI: dispatch on the first sufficient signal (category + location); agents enrich afterwards.
import type { Category, OrgType, PlaybookKey, Urgency } from './contract.ts'
import { ROUTE_MAX_ORGS } from './config.ts'

export { ROUTE_MAX_ORGS }

/** Seconds an alerted unit has to acknowledge before the next unit is alerted (escalation). */
export const ACK_TIMEOUT_S: Record<Urgency, number> = { critical: 60, high: 60, medium: 300, low: 600 }
export const FOOD_ACK_TIMEOUT_S = 600
export const MAX_ESCALATION_LEVEL = 3
/**
 * Alerts older than this are never escalated (a full chain of 3 levels takes at most ~40 min). Stops the first tick
 * after deploy from re-alerting every stale, never-acknowledged assignment of the live demo history.
 */
export const ESCALATION_MAX_AGE_S = 3 * 3600
/** Road distance ~ straight line x 1.4 (Phase 1, no OSRM yet). */
export const STRAIGHT_LINE_FACTOR = 1.4
/** 30 km/h urban average. */
export const URBAN_SPEED_MPS = 8.33
/** GPS and spoken place further apart than this -> ask which one is right. */
export const GPS_CONFLICT_M = 500

/** Org types to alert per category, most suitable first. */
export const ORG_TYPE_PREFERENCE: Record<Category, OrgType[]> = {
  fire: ['fire', 'rescue_1122'],
  accident: ['rescue_1122', 'police', 'hospital'],
  health: ['rescue_1122', 'hospital', 'health_ngo'],
  safety: ['police'],
  flood: ['rescue_1122', 'water', 'shelter'],
  water: ['water'],
  food: ['food_bank', 'shelter', 'health_ngo'],
  hazard: ['rescue_1122', 'fire', 'police'],
  other: [],
}

const URGENCY_RANK: Record<Urgency, number> = { low: 0, medium: 1, high: 2, critical: 3 }
const CATEGORY_SET = new Set<string>(['hazard', 'fire', 'flood', 'water', 'food', 'health', 'safety', 'accident', 'other'])

/** Normalise yes/no answers in Urdu / Roman Urdu / English to 'yes' | 'no'; other values lowercased + trimmed. */
export function normAnswer(v: string | null | undefined): string {
  const s = String(v ?? '').trim().toLowerCase()
  if (!s) return ''
  if (/^(yes|y|haan|han|haa|ha|ji|jee|ji haan|bilkul|ہاں|جی|جی ہاں)$/.test(s)) return 'yes'
  if (/^(no|n|nahi|nahin|nai|na|nope|نہیں|نہ)$/.test(s)) return 'no'
  if (/^(pata nahi|pata nahin|maloom nahi|unknown|dont know|don't know|not sure|معلوم نہیں|پتا نہیں|پتہ نہیں)$/.test(s)) return 'unknown'
  return s
}

/** A count-or-yes/no answer means "someone is affected": 'yes' or a number > 0. */
function affirmativeCount(v: string | null | undefined): boolean {
  const s = normAnswer(v)
  if (s === 'yes') return true
  const n = Number(s.replace(/[^\d.]/g, ''))
  return /\d/.test(s) && Number.isFinite(n) && n > 0
}

export function maxUrgency(a: Urgency, b: Urgency): Urgency {
  return URGENCY_RANK[b] > URGENCY_RANK[a] ? b : a
}

/**
 * Dispatch before any AI call?
 *  sos, fire, accident -> yes · safety unless happening_now = no · health when conscious = no, breathing = no or
 *  heavy_bleeding = yes · flood when people_stranded is stated and not no / 0 / unknown · urgency critical or
 *  user urgency 'emergency' -> yes · otherwise no.
 */
export function isDispatchFirst(i: {
  category: PlaybookKey | 'unknown'
  urgency?: Urgency | null
  userUrgency?: string | null
  attrs: Record<string, string>
}): { dispatchFirst: boolean; reason: string } {
  const a = i.attrs ?? {}
  const v = (k: string) => normAnswer(a[k])
  switch (i.category) {
    case 'sos': return { dispatchFirst: true, reason: 'sos' }
    case 'fire': return { dispatchFirst: true, reason: 'fire' }
    case 'accident': return { dispatchFirst: true, reason: 'accident' }
    case 'safety':
      if (v('happening_now') !== 'no') return { dispatchFirst: true, reason: 'safety_ongoing' }
      break
    case 'health':
      if (v('conscious') === 'no') return { dispatchFirst: true, reason: 'health_unconscious' }
      if (v('breathing') === 'no') return { dispatchFirst: true, reason: 'health_not_breathing' }
      if (v('heavy_bleeding') === 'yes') return { dispatchFirst: true, reason: 'health_heavy_bleeding' }
      break
    case 'flood': {
      const s = v('people_stranded')
      if (s && !['no', '0', 'unknown'].includes(s)) return { dispatchFirst: true, reason: 'flood_people_stranded' }
      break
    }
    default:
      break
  }
  if (i.urgency === 'critical') return { dispatchFirst: true, reason: 'urgency_critical' }
  if (normAnswer(i.userUrgency) === 'emergency') return { dispatchFirst: true, reason: 'user_emergency' }
  return { dispatchFirst: false, reason: 'not_critical' }
}

/** Enough to dispatch: a known category (not other / unknown) and a valid point. */
export function isSufficientSignal(category: string | null, point: { lat: number; lng: number } | null): boolean {
  if (!category || category === 'other' || category === 'unknown') return false
  if (!CATEGORY_SET.has(category) && category !== 'sos') return false
  if (!point) return false
  const { lat, lng } = point
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0)
}

/** Minimum urgency a report must have: fire / accident >= high; trapped / unconscious / heavy bleeding -> critical. */
export function urgencyFloor(category: Category, attrs: Record<string, string>): Urgency {
  const a = attrs ?? {}
  const v = (k: string) => normAnswer(a[k])
  if (
    affirmativeCount(a.people_trapped) || affirmativeCount(a.people_stranded) ||
    v('conscious') === 'no' || v('breathing') === 'no' || v('heavy_bleeding') === 'yes'
  ) return 'critical'
  if (category === 'fire' || category === 'accident') return 'high'
  if (category === 'safety' && v('happening_now') === 'yes') return 'high'
  return 'low'
}

/** Ack timeout for a cluster: food 10 min, otherwise by urgency. */
export function ackTimeoutS(category: Category, urgency: Urgency): number {
  if (category === 'food') return FOOD_ACK_TIMEOUT_S
  return ACK_TIMEOUT_S[urgency] ?? ACK_TIMEOUT_S.medium
}

/** Straight-line ETA in seconds: distance x 1.4 / 8.33 m/s. */
export function straightLineEtaS(distanceM: number): number {
  if (!Number.isFinite(distanceM) || distanceM <= 0) return 0
  return Math.round((distanceM * STRAIGHT_LINE_FACTOR) / URBAN_SPEED_MPS)
}
