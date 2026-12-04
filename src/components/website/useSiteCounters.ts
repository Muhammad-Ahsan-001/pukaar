// Live counters for the website hero: `site_counters()` RPC (supabase/migrations/20261204002000_w10_site.sql, anon).
// Until that migration is applied (or when the server is paused) the numbers come from the public map_pins rows the
// hero map already loaded; counters that cannot be derived are hidden instead of showing a fake 0.
import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../../lib/supabase'
import type { LandingPin } from '../landing/shared'

export interface SiteCounters {
  reports_total: number | null
  resolved_total: number | null
  active_pins: number | null
  responders: number | null
  today: number | null
}

const REFRESH_MS = 60_000

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

/** null = loading; `source` says where the numbers came from ('none' = nothing available). */
export function useSiteCounters(pins: LandingPin[] | null): { counters: SiteCounters | null; source: 'rpc' | 'pins' | 'none' | 'loading' } {
  const [rpc, setRpc] = useState<SiteCounters | null>(null)
  const [rpcFailed, setRpcFailed] = useState(false)

  useEffect(() => {
    let alive = true
    let timer = 0
    const load = async () => {
      if (document.visibilityState === 'hidden') return
      const { data, error } = await supabase.rpc('site_counters')
      if (!alive) return
      if (error || !data || typeof data !== 'object') {
        setRpcFailed(true)
        // function not deployed yet (PostgREST PGRST202 / 404): stop asking, the map-pin fallback stays
        if (error && (error.code === 'PGRST202' || /not find|404/i.test(error.message ?? ''))) window.clearInterval(timer)
        return
      }
      const d = data as Record<string, unknown>
      setRpc({
        reports_total: num(d.reports_total),
        resolved_total: num(d.resolved_total),
        active_pins: num(d.active_pins),
        responders: num(d.responders),
        today: num(d.today),
      })
      setRpcFailed(false)
    }
    void load().catch(() => { if (alive) setRpcFailed(true) })
    timer = window.setInterval(() => { void load().catch(() => undefined) }, REFRESH_MS)
    // opened in a background tab: the first load was skipped, so load as soon as the page is shown
    // (otherwise the hero would show skeletons for up to a minute)
    let shownOnce = document.visibilityState !== 'hidden'
    const onVisible = () => {
      if (shownOnce || document.visibilityState === 'hidden') return
      shownOnce = true
      void load().catch(() => { if (alive) setRpcFailed(true) })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => { alive = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [])

  const fromPins = useMemo<SiteCounters | null>(() => {
    if (!pins) return null
    if (pins.length === 0) return null
    return {
      reports_total: pins.reduce((s, p) => s + (p.report_count || 0), 0),
      resolved_total: pins.filter((p) => p.status === 'resolved').length,
      active_pins: pins.filter((p) => p.status !== 'resolved').length,
      responders: null,
      today: null,
    }
  }, [pins])

  if (rpc) return { counters: rpc, source: 'rpc' }
  if (!rpcFailed) return { counters: null, source: 'loading' }
  if (pins === null) return { counters: null, source: 'loading' }
  return fromPins ? { counters: fromPins, source: 'pins' } : { counters: null, source: 'none' }
}
