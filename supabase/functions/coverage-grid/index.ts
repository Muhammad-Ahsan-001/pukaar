// POST /coverage-grid (spec §8 coverage-gap map; owner P2-command). verify_jwt = false; auth in code.
//   { action: 'get' }                    any signed-in user: cached cells (bounds, ETA to nearest 1122 / fire station)
//   { action: 'recompute', osrm?: bool } command / admin (or service role): rebuild the grid in the background
//                                        (OSRM table API, one request per second, straight-line x 1.4 fallback);
//                                        cells are written chunk by chunk, so polling 'get' shows progress
import { COLS, GAP_S, GRID, readCoverage, recomputeCoverage, ROWS } from '../_shared/coverage.ts'
import { background, HttpError, json, readJson, serve } from '../_shared/http.ts'
import { adminClient, isServiceRequest, requireUser } from '../_shared/supabase.ts'
import { traceAwait } from '../_shared/trace.ts'

interface Body { action?: 'get' | 'recompute'; osrm?: boolean }

let running: Promise<unknown> | null = null
let runningSince = 0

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
    const r = await readCoverage()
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
