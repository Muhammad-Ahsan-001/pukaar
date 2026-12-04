// Live state of the SOS sessions behind the dashboard's SOS alerts: status, threat, and the moving location.
// Reads `sos_sessions_view` (security_invoker: police see only sessions of clusters assigned to their org) and
// follows Realtime UPDATEs on `public.sos_sessions` (the geography column comes as WKB, so changed rows are
// refetched from the view). Falls back to polling while Realtime is down. The trail starts with the session's history
// from `sos_trail()` (W7 RPC; owner, assigned police, command) when a card first appears, then grows with live points.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SosStatus, SosTrigger, ThreatLevel } from '../../lib/sos'
import { supabase } from '../../lib/supabase'
import type { DashAssignment } from './types'

export interface SosLive {
  id: string
  status: SosStatus
  trigger: SosTrigger
  threat_level: ThreatLevel
  threat_reason: string | null
  alerted_at: string | null
  ended_at: string | null
  started_at: string | null
  lat: number | null
  lng: number | null
  last_location_at: string | null
  last_accuracy_m: number | null
  updated_at: string | null
  /** trail history (sos_trail) + positions received while this dashboard was open, oldest first */
  trail: [number, number][]
}

type Row = Omit<SosLive, 'trail'>

const COLS = 'id, status, trigger, threat_level, threat_reason, alerted_at, ended_at, started_at, lat, lng, last_location_at, last_accuracy_m, updated_at'
const DEBOUNCE_MS = 250
const POLL_MS = 15_000
const MAX_TRAIL = 120

/** An SOS (women's safety) alert: a private cluster created by the sos Edge Function. */
export function isSos(a: Pick<DashAssignment, 'sos_session_id' | 'is_private'>): boolean {
  return Boolean(a.sos_session_id || a.is_private)
}

/** Has the session reported a position within `ms`? */
export function isLocationFresh(live: SosLive | undefined, now: number, ms = 90_000): boolean {
  if (!live?.last_location_at || live.lat == null) return false
  return now - new Date(live.last_location_at).getTime() < ms
}

/**
 * sos_trail() result, read defensively (W7 owns the shape): an array of points, or {points | trail | locations: [...]},
 * each {lat, lng} (or latitude / longitude) with an optional created_at. Oldest first.
 */
function parseTrail(data: unknown): [number, number][] {
  const o = data as Record<string, unknown> | null
  const arr = Array.isArray(data) ? data : o && typeof o === 'object' ? (o.points ?? o.trail ?? o.locations) : null
  if (!Array.isArray(arr)) return []
  const pts: { lat: number; lng: number; at: number }[] = []
  for (const raw of arr) {
    const p = raw as Record<string, unknown> | null
    if (!p || typeof p !== 'object') continue
    const lat = Number(p.lat ?? p.latitude)
    const lng = Number(p.lng ?? p.lon ?? p.longitude)
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue
    const at = typeof p.created_at === 'string' ? Date.parse(p.created_at) : NaN
    pts.push({ lat, lng, at: Number.isFinite(at) ? at : 0 })
  }
  if (pts.some((x) => x.at)) pts.sort((a, b) => a.at - b.at)
  return pts.map((x) => [x.lat, x.lng] as [number, number])
}

function withHistory(history: [number, number][] | undefined, trail: [number, number][]): [number, number][] {
  if (!history?.length) return trail
  const out = history.slice()
  for (const pt of trail) {
    const last = out[out.length - 1]
    if (!last || last[0] !== pt[0] || last[1] !== pt[1]) out.push(pt)
  }
  return out.length > MAX_TRAIL ? out.slice(out.length - MAX_TRAIL) : out
}

function merge(prev: SosLive | undefined, row: Row, history?: [number, number][]): SosLive {
  if (prev && sameRow(prev, row)) return prev
  const trail = prev ? prev.trail : withHistory(history, [])
  if (row.lat == null || row.lng == null) return { ...row, trail }
  const last = trail[trail.length - 1]
  if (last && last[0] === row.lat && last[1] === row.lng) return { ...row, trail }
  const next = [...trail, [row.lat, row.lng] as [number, number]]
  return { ...row, trail: next.length > MAX_TRAIL ? next.slice(next.length - MAX_TRAIL) : next }
}

function sameRow(a: SosLive, b: Row): boolean {
  return (Object.keys(b) as (keyof Row)[]).every((k) => a[k] === b[k])
}

/** `sessionIds`: the sessions to follow (active SOS alerts). Returns session id → live state. */
export function useSosLive(sessionIds: readonly string[]): { live: ReadonlyMap<string, SosLive>; connected: boolean } {
  const key = useMemo(() => [...new Set(sessionIds)].sort().join(','), [sessionIds])
  const [live, setLive] = useState<ReadonlyMap<string, SosLive>>(() => new Map())
  const [connected, setConnected] = useState(false)
  const mounted = useRef(true)
  const pending = useRef(new Set<string>())
  const timer = useRef<number | null>(null)
  const history = useRef(new Map<string, [number, number][]>())
  const asked = useRef(new Set<string>())

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current !== null) window.clearTimeout(timer.current)
    }
  }, [])

  const load = useCallback(async (ids: string[]) => {
    if (!ids.length) return
    const { data, error } = await supabase.from('sos_sessions_view').select(COLS).in('id', ids)
    if (!mounted.current || error) return
    const rows = (data ?? []) as unknown as Row[]
    setLive((prev) => {
      let changed = false
      const next = new Map(prev)
      for (const r of rows) {
        const old = next.get(r.id)
        const m = merge(old, r, history.current.get(r.id))
        if (m !== old) { next.set(r.id, m); changed = true }
      }
      return changed ? next : prev
    })
  }, [])

  const schedule = useCallback((id: string) => {
    pending.current.add(id)
    if (timer.current !== null) return
    timer.current = window.setTimeout(() => {
      timer.current = null
      const ids = [...pending.current]
      pending.current.clear()
      void load(ids)
    }, DEBOUNCE_MS)
  }, [load])

  // trail history once per session (W7 sos_trail); a missing RPC or a paused server just means no history
  const loadHistory = useCallback(async (ids: string[]) => {
    for (const id of ids) {
      if (asked.current.has(id)) continue
      asked.current.add(id)
      try {
        const { data, error } = await supabase.rpc('sos_trail', { p_session: id })
        if (!mounted.current || error) continue
        const pts = parseTrail(data)
        if (!pts.length) continue
        history.current.set(id, pts)
        setLive((prev) => {
          const cur = prev.get(id)
          if (!cur) return prev
          const next = new Map(prev)
          next.set(id, { ...cur, trail: withHistory(pts, cur.trail) })
          return next
        })
      } catch { /* best effort */ }
    }
  }, [])

  // initial load + drop sessions that are no longer followed
  useEffect(() => {
    const ids = key ? key.split(',') : []
    void loadHistory(ids)
    setLive((prev) => {
      if ([...prev.keys()].every((id) => ids.includes(id))) return prev
      const next = new Map<string, SosLive>()
      for (const id of ids) { const v = prev.get(id); if (v) next.set(id, v) }
      return next
    })
    void load(ids)
  }, [key, load, loadHistory])

  // Realtime (RLS decides what reaches this subscriber; the filter keeps the traffic to these sessions)
  useEffect(() => {
    if (!key) { setConnected(false); return }
    const channel = supabase
      .channel(`dash-sos-${Math.random().toString(36).slice(2, 10)}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'sos_sessions', filter: `id=in.(${key})` },
        (payload) => {
          const id = (payload.new as { id?: string } | null)?.id
          if (id) schedule(id)
        },
      )
      .subscribe((status) => {
        if (!mounted.current) return
        if (status === 'SUBSCRIBED') {
          setConnected(true)
          void load(key.split(',')) // catch up on anything missed while connecting
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          setConnected(false)
        }
      })
    return () => { void supabase.removeChannel(channel) }
  }, [key, load, schedule])

  // polling fallback while Realtime is down; catch up when the tab becomes visible again
  useEffect(() => {
    if (!key) return
    const ids = key.split(',')
    const onVisible = () => { if (document.visibilityState === 'visible') void load(ids) }
    document.addEventListener('visibilitychange', onVisible)
    const poll = connected ? null : window.setInterval(() => { void load(ids) }, POLL_MS)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      if (poll !== null) window.clearInterval(poll)
    }
  }, [key, connected, load])

  return { live, connected }
}
