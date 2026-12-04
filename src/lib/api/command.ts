// Command Centre Phase-2 client (owner P2-command; spec §8). Reads go to security-definer RPCs (command / admin only);
// one-click Command Advisor actions go through the `command` Edge Function (push + trace), with a direct RPC
// fallback for merge / unmerge / reassign while the function is not deployed yet (same SQL checks either way).
import { ApiError, callFunction } from '../api'
import { supabase } from '../supabase'

export interface DuplicatePair {
  keep_id: string
  merge_id: string
  category: string
  distance_m: number
  a_id: string; a_title_en: string | null; a_title_ur: string | null; a_reports: number; a_created_at: string; a_lat: number; a_lng: number
  b_id: string; b_title_en: string | null; b_title_ur: string | null; b_reports: number; b_created_at: string; b_lat: number; b_lng: number
  flagged_by_verification: boolean
}

export interface DelayedItem {
  kind: 'no_ack' | 'no_start'
  assignment_id: string
  cluster_id: string
  org_id: string
  org_name: string
  org_type: string
  escalation_level: number
  escalated_at: string | null
  alerted_at: string
  acknowledged_at: string | null
  waited_s: number
  category: string
  urgency: string
  title_en: string | null
  title_ur: string | null
  is_private: boolean
  lat: number
  lng: number
}

export interface UncoveredItem {
  cluster_id: string; category: string; urgency: string; title_en: string | null; title_ur: string | null
  created_at: string; is_private: boolean; lat: number; lng: number; declined_units: number
}

export interface CapacityRow { org_type: string; total: number; on_shift: number; busy: number; free: number; live_incidents: number }
export interface SupplyRow { kind: 'medicine' | 'blood'; label: string; count: number; last_at: string }

export interface ConflictFlag {
  kind: string
  cluster_id: string | null
  org_id: string | null
  org_name?: string | null
  detail: unknown
  created_at: string
  source: 'coordination' | 'computed'
}

export interface CommandUnit {
  id: string; name: string; org_type: string; available: boolean; is_demo: boolean; capabilities: string[] | null
  lat: number; lng: number; busy: boolean
}

export interface MergeRow {
  id: string; from_cluster_id: string; merged_into: string; created_at: string; note: string | null
  from_title_en: string | null; from_title_ur: string | null; category: string
  into_title_en: string | null; into_title_ur: string | null
}

export interface CommandInsights {
  duplicates: DuplicatePair[]
  delayed: DelayedItem[]
  uncovered: UncoveredItem[]
  capacity: CapacityRow[]
  supply: SupplyRow[]
  conflicts: ConflictFlag[]
  conflicts_source: 'command_flags' | 'computed'
  units: CommandUnit[]
  merged: MergeRow[]
  generated_at: string
}

export async function commandInsights(): Promise<CommandInsights> {
  const { data, error } = await supabase.rpc('command_insights')
  if (error) throw error
  return data as CommandInsights
}

export interface UnitOption {
  org_id: string; name: string; org_type: string; is_demo: boolean; capabilities: string[] | null
  distance_m: number; eta_s: number | null; rank_type: number; busy: boolean
}

export async function commandUnitOptions(clusterId: string): Promise<UnitOption[]> {
  const { data, error } = await supabase.rpc('command_unit_options', { p_cluster: clusterId, p_limit: 8 })
  if (error) throw error
  return (data ?? []) as UnitOption[]
}

export interface Hotspot { lat: number; lng: number; n: number; top_category: string }

export async function commandHotspots(days = 30): Promise<Hotspot[]> {
  const { data, error } = await supabase.rpc('command_hotspots', { p_days: days })
  if (error) throw error
  return (data ?? []) as Hotspot[]
}

// ---------------------------------------------------------------- actions
export type CommandActionRequest =
  | { action: 'merge'; from_cluster_id: string; into_cluster_id: string; note?: string }
  | { action: 'unmerge'; merge_id: string }
  | { action: 'reassign'; assignment_id: string; to_org_id: string; note?: string }
  | { action: 'broadcast'; cluster_id: string; radius_km: number; message_en?: string; message_ur?: string }

export interface CommandActionResult {
  ok: boolean
  code?: string
  mode?: 'moved' | 'backup'
  to_org_name?: string
  merge_id?: string
  notified?: number
  devices?: number
  radius_km?: number
  pushed?: number
}

function notDeployed(e: unknown): boolean {
  if (!(e instanceof ApiError)) return /Failed to send|fetch/i.test(String((e as Error)?.message ?? e))
  return e.status === 404 && e.code !== 'not_found'
}

export async function commandAction(req: CommandActionRequest): Promise<CommandActionResult> {
  try {
    return await callFunction<CommandActionResult>('command', req)
  } catch (e) {
    if (!notDeployed(e) || req.action === 'broadcast') throw e
    // the `command` function is not deployed yet: run the same SQL action directly (no push for reassign)
    const call = req.action === 'merge'
      ? supabase.rpc('command_merge', { p_from: req.from_cluster_id, p_into: req.into_cluster_id, p_note: req.note ?? null })
      : req.action === 'unmerge'
        ? supabase.rpc('command_unmerge', { p_merge: req.merge_id })
        : supabase.rpc('command_reassign', { p_assignment: req.assignment_id, p_to_org: req.to_org_id, p_note: req.note ?? null })
    const { data, error } = await call
    if (error) throw error
    return data as CommandActionResult
  }
}

// ---------------------------------------------------------------- coverage grid
export const COVERAGE_GAP_S = 15 * 60

export interface CoverageCell {
  id: string; row: number; col: number
  s: number; w: number; n: number; e: number
  eta_1122_s: number | null; eta_fire_s: number | null
  nearest_1122: string | null; nearest_fire: string | null
  eta_source: 'osrm' | 'straight_line' | null
}

export interface CoverageStation { id: string; name: string; type: 'rescue_1122' | 'fire'; lat: number; lng: number }

export interface CoverageGrid {
  ok: boolean
  computed_at: string | null
  running: boolean
  cells: CoverageCell[]
  stations: CoverageStation[]
}

// same deterministic grid as supabase/functions/_shared/coverage.ts (cells are rebuilt from row / col)
const GRID = { latMin: 33.45, lngMin: 72.85, cellM: 1000 }
const D_LAT = GRID.cellM / 111_320
const D_LNG = GRID.cellM / (111_320 * Math.cos((((33.45 + 33.8) / 2) * Math.PI) / 180))

export async function coverageGrid(): Promise<CoverageGrid> {
  try {
    return await callFunction<CoverageGrid>('coverage-grid', { action: 'get' })
  } catch (e) {
    if (!notDeployed(e)) throw e
    // function not deployed yet: the cache table is public (aggregate data, no PII)
    const { data, error } = await supabase.from('coverage_grid_cells')
      .select('id, row, col, eta_1122_s, eta_fire_s, eta_source, computed_at').limit(5000)
    if (error) throw error
    let computed: string | null = null
    const cells = ((data ?? []) as { id: string; row: number; col: number; eta_1122_s: number | null; eta_fire_s: number | null; eta_source: CoverageCell['eta_source']; computed_at: string }[])
      .map((r) => {
        if (!computed || r.computed_at > computed) computed = r.computed_at
        const s = GRID.latMin + r.row * D_LAT
        const w = GRID.lngMin + r.col * D_LNG
        return { id: r.id, row: r.row, col: r.col, s, w, n: s + D_LAT, e: w + D_LNG, eta_1122_s: r.eta_1122_s, eta_fire_s: r.eta_fire_s, nearest_1122: null, nearest_fire: null, eta_source: r.eta_source }
      })
    return { ok: true, computed_at: computed, running: false, cells, stations: [] }
  }
}

export function recomputeCoverage(): Promise<{ ok: boolean; started: boolean; code?: string; started_at?: string; cells?: number }> {
  return callFunction('coverage-grid', { action: 'recompute' })
}
