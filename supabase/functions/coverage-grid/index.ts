// POST /coverage-grid (spec §8 coverage-gap map; owner P2-command). verify_jwt = false; auth in code.
//   { action: 'get' }                    any signed-in user: cached cells (bounds, ETA to nearest 1122 / fire station)
//   { action: 'recompute', osrm?: bool } command / admin (or service role): rebuild the grid in the background
//                                        (OSRM table API, one request per second, straight-line x 1.4 fallback);
//                                        cells are written chunk by chunk, so polling 'get' shows progress
import {
  type CachedCell, cellBounds, COLS, GAP_S, GRID, loadStations, recomputeCoverage, ROWS, type Station,
} from '../_shared/coverage.ts'
import { background, HttpError, json, readJson, serve } from '../_shared/http.ts'
import { adminClient, isServiceRequest, requireUser } from '../_shared/supabase.ts'
import { traceAwait } from '../_shared/trace.ts'

interface Body { action?: 'get' | 'recompute'; osrm?: boolean }

let running: Promise<unknown> | null = null
let runningSince = 0

/** PostgREST caps one response at 1000 rows (max_rows) whatever .limit() says; the grid has ROWS x COLS (1482) cells. */
const PAGE = 1000

/**
 * Cached grid for the map, read page by page (the shared readCoverage() makes one request, so it stopped at 1000 cells
 * and the northern rows, the Islamabad core, were missing from the map). Bounds from row / col; station names resolved.
 */
async function readAllCells(): Promise<{ cells: CachedCell[]; computed_at: string | null; stations: Station[] }> {
  const admin = adminClient()
  type Row = {
    id: string; row: number; col: number; eta_1122_s: number | null; eta_fire_s: number | null
    nearest_1122_org: string | null; nearest_fire_org: string | null; eta_source: 'osrm' | 'straight_line' | null
    computed_at: string
  }
  const readPages = async (): Promise<Row[]> => {
    const out: Row[] = []
    for (let from = 0; from < ROWS * COLS + PAGE; from += PAGE) {
      const { data, error } = await admin.from('coverage_grid_cells')
        .select('id, row, col, eta_1122_s, eta_fire_s, nearest_1122_org, nearest_fire_org, eta_source, computed_at')
        .order('row').order('col').range(from, from + PAGE - 1)
      if (error) throw new Error(`coverage read: ${error.message}`)
      const rows = (data ?? []) as Row[]
      out.push(...rows)
      if (rows.length < PAGE) break
    }
    return out
  }
  const [rows, stations] = await Promise.all([readPages(), loadStations().catch(() => [] as Station[])])
  const names = new Map(stations.map((s) => [s.id, s.name]))
  let computed: string | null = null
  const cells = rows.map((r): CachedCell => {
    if (!computed || r.computed_at > computed) computed = r.computed_at
    return {
      id: r.id, row: r.row, col: r.col, ...cellBounds(r.row, r.col),
      eta_1122_s: r.eta_1122_s, eta_fire_s: r.eta_fire_s,
      nearest_1122: r.nearest_1122_org ? names.get(r.nearest_1122_org) ?? null : null,
      nearest_fire: r.nearest_fire_org ? names.get(r.nearest_fire_org) ?? null : null,
      eta_source: r.eta_source,
    }
  })
  return { cells, computed_at: computed, stations }
}

async function isCommand(userId: string): Promise<boolean> {
  const { data } = await adminClient().from('profiles').select('role').eq('id', userId).maybeSingle()
  const role = String((data as { role?: string } | null)?.role ?? '')
  return role === 'command' || role === 'admin'
}

serve(async (req) => {
  if (req.method !== 'POST' && req.method !== 'GET') throw new HttpError(405, 'Method not allowed', 'method')
  const body: Body = req.method === 'GET' ? { action: 'get' } : await readJson<Body>(req).catch(() => ({ action: 'get' as const }))
  const action = body.action ?? 'get'
  const service = isServiceRequest(req)
  const user = service ? null : await requireUser(req)

  if (action === 'get') {
    const r = await readAllCells()
    return json({
      ok: true,
      grid: { ...GRID, rows: ROWS, cols: COLS, gap_s: GAP_S },
      computed_at: r.computed_at,
      running: Boolean(running),
      cells: r.cells,
      stations: r.stations,
    })
  }

  if (action === 'recompute') {
    if (!service && !(user && await isCommand(user.id))) {
      throw new HttpError(403, 'Only Command Centre and admin accounts can recompute coverage', 'forbidden')
    }
    if (running && Date.now() - runningSince < 5 * 60_000) {
      return json({ ok: true, started: false, code: 'already_running', since: new Date(runningSince).toISOString() })
    }
    runningSince = Date.now()
    const startedAt = new Date(runningSince).toISOString()
    const job = recomputeCoverage({ useOsrm: body.osrm !== false })
      .then((s) => traceAwait({
        agent: 'system', step: 'coverage_recompute',
        input_summary: `Grid ${ROWS} x ${COLS} cells of ${GRID.cellM} m over Islamabad / Rawalpindi; ${s.stations} stations`,
        output_summary: `${s.osrm_cells} cells by road (OSRM), ${s.straight_line_cells} straight-line x 1.4; `
          + `${s.gaps_1122} cells over 15 min from 1122, ${s.gaps_fire} from fire`,
        reason: 'Coverage-gap map recomputed on request by the Command Centre.',
        latency_ms: s.ms, status: s.straight_line_cells > 0 && s.osrm_cells === 0 ? 'fallback' : 'ok',
        data: { ...s },
      }))
      .catch((e) => console.error('[coverage-grid] recompute failed', e instanceof Error ? e.message : e))
      .finally(() => { running = null })
    running = job
    background(job)
    return json({ ok: true, started: true, started_at: startedAt, cells: ROWS * COLS })
  }

  throw new HttpError(400, 'Unknown action', 'bad_action')
})
