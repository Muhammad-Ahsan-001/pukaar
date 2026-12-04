// SOS live trail + public tracking links (docs/CONTRACT-PUKAAR.md §3.3, §8.5). Owner: W7.
//   recordPoint()  one sos_locations row per accepted location update (deduped: < 5 s and < 5 m apart is skipped)
//   ensureToken()  22-char base64url token (16 random bytes, no dots, so the Vercel rewrite serves /track/:token);
//                  reused while valid; 24 h expiry. The page itself reads public.track_session(token) as anon.
import { APP_URL } from '../_shared/config.ts'
import { distanceM, pointWkt } from '../_shared/geocode.ts'
import type { SupabaseClient } from '../_shared/supabase.ts'

export const TRACK_TTL_H = 24
const MIN_GAP_MS = 5_000
const MIN_MOVE_M = 5

/** Website origin (APP_URL ends in /app; the tracking page lives on the website router). */
export const SITE_URL = APP_URL.replace(/\/app$/, '')

export function trackUrl(token: string): string {
  return `${SITE_URL}/track/${token}`
}

function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function newToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16))) // 16 bytes -> 22 chars
}

const lastPoint = new Map<string, { lat: number; lng: number; at: number }>()

/** Append a trail point. Never throws (a missing table before the migration only logs). */
export async function recordPoint(
  admin: SupabaseClient, sessionId: string, p: { lat: number; lng: number; accuracy_m?: number },
): Promise<void> {
  try {
    const prev = lastPoint.get(sessionId)
    const now = Date.now()
    if (prev && now - prev.at < MIN_GAP_MS && distanceM(prev, p) < MIN_MOVE_M) return
    lastPoint.set(sessionId, { lat: p.lat, lng: p.lng, at: now })
    if (lastPoint.size > 500) lastPoint.delete(lastPoint.keys().next().value as string)
    const { error } = await admin.from('sos_locations').insert({
      session_id: sessionId, location: pointWkt(p.lat, p.lng), accuracy_m: p.accuracy_m ?? null,
    })
    if (error) console.warn('[sos] trail point insert failed', error.message)
  } catch (e) {
    console.warn('[sos] trail point insert threw', e instanceof Error ? e.message : e)
  }
}

/** Valid token for the session (reused) or a new one. Null when the table is missing / insert fails. */
export async function ensureToken(
  admin: SupabaseClient, sessionId: string, userId: string,
): Promise<{ token: string; url: string; expires_at: string } | null> {
  try {
    const nowIso = new Date().toISOString()
    const { data: existing, error: selErr } = await admin.from('sos_tracking_tokens').select('token, expires_at')
      .eq('session_id', sessionId).is('revoked_at', null).gt('expires_at', nowIso)
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
    if (selErr) {
      console.warn('[sos] tracking token lookup failed', selErr.message)
      return null
    }
    if (existing) {
      const t = existing as { token: string; expires_at: string }
      return { token: t.token, url: trackUrl(t.token), expires_at: t.expires_at }
    }
    const expires_at = new Date(Date.now() + TRACK_TTL_H * 3600_000).toISOString()
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = newToken()
      const { error } = await admin.from('sos_tracking_tokens').insert({ token, session_id: sessionId, created_by: userId, expires_at })
      if (!error) return { token, url: trackUrl(token), expires_at }
      if (error.code !== '23505') {
        console.warn('[sos] tracking token insert failed', error.message)
        return null
      }
    }
    return null
  } catch (e) {
    console.warn('[sos] ensureToken threw', e instanceof Error ? e.message : e)
    return null
  }
}
