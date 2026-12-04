// agent_trace rows for the "Why this?" drawer (docs/CONTRACT-PUKAAR.md §2.9, §5.7, §6.3). Owner: W6.
// One select (RLS: command; ops on an assigned cluster; `public` rows of the caller's own report / conversation)
// plus a realtime INSERT subscription, so steps appear live while the drawer is open. A paused or unreachable project
// leaves the list empty (never throws, never spins forever).
import { useEffect, useMemo, useState } from 'react'
import type { AgentTraceRow } from '../lib/contract'
import { supabase } from '../lib/supabase'

const LIMIT = 200
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const okId = (v: string | null | undefined): string | null => (v && UUID.test(v) ? v : null)

export function useAgentTrace(o: {
  clusterId?: string | null
  reportId?: string | null
  conversationId?: string | null
  publicOnly?: boolean
  /** optional (W6): false = do not load yet (e.g. the drawer is closed). Default true. */
  enabled?: boolean
}): { steps: AgentTraceRow[]; loading: boolean } {
  const clusterId = okId(o.clusterId)
  const reportId = okId(o.reportId)
  const conversationId = okId(o.conversationId)
  const publicOnly = Boolean(o.publicOnly)
  const enabled = o.enabled !== false
  const [rows, setRows] = useState<AgentTraceRow[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setRows([])
    const ors: string[] = []
    if (clusterId) ors.push(`cluster_id.eq.${clusterId}`)
    if (reportId) ors.push(`report_id.eq.${reportId}`)
    if (conversationId) ors.push(`conversation_id.eq.${conversationId}`)
    if (!enabled || !ors.length) { setLoading(false); return }
    let alive = true
    setLoading(true)

    let q = supabase.from('agent_trace').select('*').or(ors.join(',')).order('created_at', { ascending: true }).limit(LIMIT)
    if (publicOnly) q = q.eq('public', true)
    void Promise.resolve(q)
      .then(({ data, error }) => {
        if (!alive || error || !data) return
        setRows((prev) => merge(prev, data as AgentTraceRow[]))
      })
      .catch(() => undefined)
      .finally(() => { if (alive) setLoading(false) })

    // realtime: one filter column per channel (cluster first: it covers every report of the incident)
    const col = clusterId ? 'cluster_id' : reportId ? 'report_id' : 'conversation_id'
    const val = (clusterId ?? reportId ?? conversationId) as string
    let channel: ReturnType<typeof supabase.channel> | null = null
    try {
      channel = supabase
        .channel(`agent-trace:${col}:${val}:${Math.random().toString(36).slice(2, 8)}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'agent_trace', filter: `${col}=eq.${val}` },
          (payload) => {
            const row = payload.new as AgentTraceRow
            if (!alive || !row?.id || (publicOnly && !row.public)) return
            setRows((prev) => merge(prev, [row]))
          })
        .subscribe()
    } catch { /* realtime unavailable: the first select is all we get */ }

    return () => {
      alive = false
      if (channel) void supabase.removeChannel(channel)
    }
  }, [clusterId, reportId, conversationId, publicOnly, enabled])

  return useMemo(() => ({ steps: rows, loading }), [rows, loading])
}

function merge(prev: AgentTraceRow[], add: AgentTraceRow[]): AgentTraceRow[] {
  const seen = new Set(prev.map((r) => r.id))
  const next = prev.slice()
  for (const r of add) if (r?.id && !seen.has(r.id)) { next.push(r); seen.add(r.id) }
  next.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  return next.length > LIMIT ? next.slice(-LIMIT) : next
}
