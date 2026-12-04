// Typed wrapper for the `proactive` Edge Function (Proactive Hamdard inbox, spec §2.8). Owner: P2-proactive.
import { callFunction } from '../api'
import { supabase } from '../supabase'

export type ProactiveKind = 'hazard_nearby' | 'blood_match' | 'report_followup' | 'sos_checkin' | 'food_update'
export type ProactiveAction = 'none' | 'open' | 'yes_no' | 'rating' | 'checkin'

export interface ProactiveMessage {
  id: string
  kind: ProactiveKind
  ref_id: string
  title_en: string
  title_ur: string
  body_en: string
  body_ur: string
  payload: {
    cluster_id?: string | null
    request_id?: string
    session_id?: string
    report_id?: string | null
    category?: string
    urgency?: string
    distance_m?: number | null
    blood_group?: string
    donor_group?: string | null
    hospital_name?: string | null
    stage?: 'claimed' | 'picked'
    org_name?: string
    [k: string]: unknown
  }
  action: ProactiveAction
  created_at: string
  read_at: string | null
  responded_at: string | null
  response: string | null
  expires_at: string | null
}

export interface ProactiveList { messages: ProactiveMessage[]; unread: number; created: number }

export interface RatingSummary { avg: number | null; count: number; ratings: { rating: number; created_at: string }[] }

const call = <T>(body: Record<string, unknown>) => callFunction<T>('proactive', body)

export const proactiveApi = {
  /** Inbox; `scan` (default true) first checks hazards within 1 km of `point` and catches up missed messages. */
  list: (point?: { lat: number; lng: number } | null, scan = true) =>
    call<ProactiveList>({ action: 'list', lat: point?.lat, lng: point?.lng, scan }),
  read: (ids: string[]) => call<{ updated: number }>({ action: 'read', ids }),
  respond: (id: string, response: string) => call<{ message: ProactiveMessage }>({ action: 'respond', id, response }),
  /** Citizen ratings of a cluster (RLS: the rater, assigned organisations, command / admin). */
  async ratings(clusterId: string): Promise<RatingSummary> {
    const { data, error } = await supabase.from('report_ratings').select('rating, created_at')
      .eq('cluster_id', clusterId).order('created_at', { ascending: false }).limit(50)
    if (error) throw error
    const rows = (data ?? []) as { rating: number; created_at: string }[]
    const avg = rows.length ? Math.round((rows.reduce((s, r) => s + r.rating, 0) / rows.length) * 10) / 10 : null
    return { avg, count: rows.length, ratings: rows }
  },
}
