// Live medicine request for the patient (owner W9): realtime on pharmacy_replies + medicine_requests (RLS lets the
// requester read both), plus a light poll as the safety net (realtime can drop on cheap phones / flaky networks).
// Every read also lets the server widen 5 km -> 10 km and expire 2-hour holds (§8.6).
import { useCallback, useEffect, useRef, useState } from 'react'
import { getMedicineRequest, type BundleX } from '../../lib/api/milgayi'
import { supabase } from '../../lib/supabase'

const POLL_ACTIVE_MS = 8000
const POLL_IDLE_MS = 30000

export function useMedicineRequest(id: string | undefined, initial?: BundleX | null) {
  const [bundle, setBundle] = useState<BundleX | null>(initial ?? null)
  const [loading, setLoading] = useState(!initial)
  const [error, setError] = useState<unknown>(null)
  const [live, setLive] = useState(false)
  const inflight = useRef<Promise<void> | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refresh = useCallback(async () => {
    if (!id) return
    if (inflight.current) return inflight.current
    const p = (async () => {
      try {
        const b = await getMedicineRequest(id)
        setBundle(b)
        setError(null)
      } catch (e) {
        setError(e)
      } finally {
        setLoading(false)
        inflight.current = null
      }
    })()
    inflight.current = p
    return p
  }, [id])

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => { void refresh() }, 250)
  }, [refresh])

  useEffect(() => { void refresh() }, [refresh])

  // realtime
  useEffect(() => {
    if (!id) return
    const channel = supabase
      .channel(`milgayi-req-${id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pharmacy_replies', filter: `request_id=eq.${id}` }, schedule)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'medicine_requests', filter: `id=eq.${id}` }, schedule)
      .subscribe((status) => setLive(status === 'SUBSCRIBED'))
    return () => {
      if (timer.current) clearTimeout(timer.current)
      void supabase.removeChannel(channel)
    }
  }, [id, schedule])

  // poll (faster while pharmacies may still answer) + catch up when the screen comes back
  const status = bundle?.request.status
  useEffect(() => {
    if (!id) return
    const active = !status || status === 'open' || status === 'widened' || status === 'reserved' || status === 'no_stock'
    const every = active ? POLL_ACTIVE_MS : POLL_IDLE_MS
    const iv = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, every)
    const onVis = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('online', onVis)
    return () => {
      clearInterval(iv)
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('online', onVis)
    }
  }, [id, status, refresh])

  return { bundle, setBundle, loading, error, live, refresh }
}
