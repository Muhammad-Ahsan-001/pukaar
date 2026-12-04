// Live refresh for Qatra screens (owner W8): realtime on blood_requests / blood_donor_responses (RLS limits what
// arrives: own requests, own donor rows, requests a hospital handles) + the caller's own blood notifications, with a
// visible-page poll as the safety net (realtime can be down; the server also runs lazy upkeep on every read).
import { useEffect, useRef } from 'react'
import { loadNamespaces } from '../../lib/i18n'
import { supabase } from '../../lib/supabase'

const BLOOD_TYPES = new Set(['blood_request', 'blood_update', 'donor_request'])

export function useQatraLive(onChange: () => void, o: {
  key: string
  requestId?: string | null
  userId?: string | null
  pollMs?: number
  enabled?: boolean
}): void {
  const cb = useRef(onChange)
  useEffect(() => { cb.current = onChange }, [onChange])
  const { key, requestId, userId, pollMs = 20_000, enabled = true } = o

  useEffect(() => {
    if (!enabled) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const fire = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => cb.current(), 400)
    }
    const ch = supabase.channel(`qatra-${key}-${Math.random().toString(36).slice(2, 8)}`)
    ch.on('postgres_changes', { event: '*', schema: 'public', table: 'blood_requests', ...(requestId ? { filter: `id=eq.${requestId}` } : {}) }, fire)
    ch.on('postgres_changes', { event: '*', schema: 'public', table: 'blood_donor_responses', ...(requestId ? { filter: `request_id=eq.${requestId}` } : {}) }, fire)
    if (userId) {
      ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${userId}` }, (payload) => {
        const type = String((payload.new as { type?: unknown } | null)?.type ?? '')
        if (BLOOD_TYPES.has(type)) fire()
      })
    }
    ch.subscribe()
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') cb.current()
    }, pollMs)
    const onVis = () => { if (document.visibilityState === 'visible') fire() }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      if (timer) clearTimeout(timer)
      clearInterval(poll)
      document.removeEventListener('visibilitychange', onVis)
      void supabase.removeChannel(ch)
    }
  }, [enabled, key, requestId, userId, pollMs])
}

/** Components mounted on other owners' pages (/me, /dashboard) make sure the lazy 'qatra' strings are loaded. */
export function useQatraStrings(): void {
  useEffect(() => { void loadNamespaces('qatra').catch(() => undefined) }, [])
}
