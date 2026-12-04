// Live report_attributes for a report or cluster (docs/CONTRACT-PUKAAR.md §6.3). Owner: W5.
// One select (RLS: own report / assigned responder / command) + a realtime INSERT subscription. `current` = latest row
// per (report, key); `newInfo` = rows marked is_new_info (answers that arrived after dispatch: dashboards flash them).
// A paused or unreachable project just leaves the lists empty (never throws, never spins forever).
import { useEffect, useMemo, useState } from 'react'
import type { ReportAttributeRow } from '../lib/contract'
import { supabase } from '../lib/supabase'

const LIMIT = 300

function latestPerKey(rows: ReportAttributeRow[]): ReportAttributeRow[] {
  const byKey = new Map<string, ReportAttributeRow>()
  for (const r of rows) {
    const k = `${r.report_id}:${r.key}`
    const cur = byKey.get(k)
    if (!cur || r.created_at > cur.created_at || (r.created_at === cur.created_at && r.id > cur.id)) byKey.set(k, r)
  }
  return [...byKey.values()].sort((a, b) => a.created_at.localeCompare(b.created_at))
}

export function useReportAttributes(o: { reportId?: string | null; clusterId?: string | null }): {
  current: ReportAttributeRow[]
  newInfo: ReportAttributeRow[]
  loading: boolean
} {
  const reportId = o.reportId ?? null
  const clusterId = reportId ? null : o.clusterId ?? null
  const [rows, setRows] = useState<ReportAttributeRow[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setRows([])
    if (!reportId && !clusterId) { setLoading(false); return }
    let alive = true
    const col = reportId ? 'report_id' : 'cluster_id'
    const val = (reportId ?? clusterId) as string
    setLoading(true)
    void Promise.resolve(
      supabase.from('report_attributes').select('*').eq(col, val).order('created_at', { ascending: true }).limit(LIMIT),
    ).then(({ data, error }) => {
      if (!alive) return
      if (!error && data) setRows((prev) => mergeRows(prev, data as ReportAttributeRow[]))
    }).catch(() => undefined).finally(() => { if (alive) setLoading(false) })

    let channel: ReturnType<typeof supabase.channel> | null = null
    try {
      // unique topic per subscriber: two hosts on one screen (result card + pin sheet) must not share / remove one channel
      channel = supabase
        .channel(`report-attrs:${col}:${val}:${Math.random().toString(36).slice(2, 10)}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'report_attributes', filter: `${col}=eq.${val}` },
          (payload) => { if (alive) setRows((prev) => mergeRows(prev, [payload.new as ReportAttributeRow])) })
        .subscribe()
    } catch { /* realtime unavailable: the first select is all we get */ }
    return () => {
      alive = false
      if (channel) void supabase.removeChannel(channel)
    }
  }, [reportId, clusterId])

  return useMemo(() => ({
    current: latestPerKey(rows),
    newInfo: rows.filter((r) => r.is_new_info),
    loading,
  }), [rows, loading])
}

function mergeRows(prev: ReportAttributeRow[], add: ReportAttributeRow[]): ReportAttributeRow[] {
  const seen = new Set(prev.map((r) => r.id))
  const next = prev.slice()
  for (const r of add) if (r?.id && !seen.has(r.id)) { next.push(r); seen.add(r.id) }
  return next.length > LIMIT ? next.slice(-LIMIT) : next
}
