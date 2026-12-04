// Coverage-gap grid (spec §8; owner P2-command). ~1 km cells over Islamabad / Rawalpindi; for each cell centre the
// road ETA to the nearest Rescue 1122 station and the nearest fire station, from the OSRM table API (public demo
// server by default: one request per second, chunked, polite User-Agent), with a straight-line x 1.4 fallback.
// Results are cached in public.coverage_grid_cells (foundation migration). Safety-relevant numbers are code, not AI.
import { parsePoint } from './geocode.ts'
import { adminClient } from './supabase.ts'

export const GRID = { latMin: 33.45, latMax: 33.80, lngMin: 72.85, lngMax: 73.25, cellM: 1000 } as const
const M_PER_DEG_LAT = 111_320
const MID_LAT = (GRID.latMin + GRID.latMax) / 2
export const D_LAT = GRID.cellM / M_PER_DEG_LAT
export const D_LNG = GRID.cellM / (M_PER_DEG_LAT * Math.cos((MID_LAT * Math.PI) / 180))
export const ROWS = Math.ceil((GRID.latMax - GRID.latMin) / D_LAT)
export const COLS = Math.ceil((GRID.lngMax - GRID.lngMin) / D_LNG)
/** urban average used for straight-line ETAs (same constant as the dispatch fallback: 30 km/h) */
export const FALLBACK_SPEED_MPS = 8.33
export const ROAD_FACTOR = 1.4
export const GAP_S = 15 * 60

const OSRM_URL = (Deno.env.get('OSRM_URL') ?? 'https://router.project-osrm.org').replace(/\/+$/, '')
const UA = 'Pukaar-coverage/1.0 (emergency coverage research)'
const CHUNK = 60
const DEST_PER_TYPE = 3
const MAX_DEST = 38
const MIN_GAP_MS = 1100
const BUDGET_MS = 120_000

export type StationType = 'rescue_1122' | 'fire'
export interface Station { id: string; name: string; type: StationType; lat: number; lng: number }
export interface Cell { id: string; row: number; col: number; lat: number; lng: number }
export interface CellResult extends Cell {
  eta_1122_s: number | null
  eta_fire_s: number | null
  nearest_1122_org: string | null
  nearest_fire_org: string | null
  eta_source: 'osrm' | 'straight_line'
}

export function cellBounds(row: number, col: number): { s: number; w: number; n: number; e: number } {
  const s = GRID.latMin + row * D_LAT
  const w = GRID.lngMin + col * D_LNG
  return { s, w, n: s + D_LAT, e: w + D_LNG }
}

export function gridCells(): Cell[] {
  const out: Cell[] = []
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      const b = cellBounds(row, col)
      out.push({ id: `r${row}c${col}`, row, col, lat: (b.s + b.n) / 2, lng: (b.w + b.e) / 2 })
    }
  }
  return out
}

export function haversineM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function straightLineEtaS(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  return Math.round((haversineM(a, b) * ROAD_FACTOR) / FALLBACK_SPEED_MPS)
}

/** Permanent (non-expiring) approved Rescue 1122 and fire stations. Temporary demo units never count as coverage. */
export async function loadStations(): Promise<Station[]> {
  const { data, error } = await adminClient()
    .from('organizations')
    .select('id, name, org_type, center, approved, expires_at')
    .in('org_type', ['rescue_1122', 'fire'])
    .eq('approved', true)
    .is('expires_at', null)
    .limit(500)
  if (error) throw new Error(`stations: ${error.message}`)
  const out: Station[] = []
  for (const r of (data ?? []) as { id: string; name: string; org_type: string; center: unknown }[]) {
    const p = parsePoint(r.center)
    if (!p) continue
    out.push({ id: r.id, name: r.name, type: r.org_type === 'fire' ? 'fire' : 'rescue_1122', lat: p.lat, lng: p.lng })
  }
  return out
}

function nearestByLine(cell: Cell, list: Station[], k: number): Station[] {
  return list
    .map((s) => ({ s, d: haversineM(cell, s) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, k)
    .map((x) => x.s)
}

function fallbackFor(cell: Cell, stations: Station[]): CellResult {
  const best = (type: StationType) => {
    let top: { s: Station; eta: number } | null = null
    for (const s of stations) {
      if (s.type !== type) continue
      const eta = straightLineEtaS(cell, s)
      if (!top || eta < top.eta) top = { s, eta }
    }
    return top
  }
  const r = best('rescue_1122')
  const f = best('fire')
  return {
    ...cell,
    eta_1122_s: r?.eta ?? null, nearest_1122_org: r?.s.id ?? null,
    eta_fire_s: f?.eta ?? null, nearest_fire_org: f?.s.id ?? null,
    eta_source: 'straight_line',
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** One OSRM table call: durations[source][destination] in seconds (null = unreachable). */
async function osrmTable(sources: Cell[], dests: Station[]): Promise<(number | null)[][] | null> {
  const coords = [...sources, ...dests].map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(';')
  const src = sources.map((_, i) => i).join(';')
  const dst = dests.map((_, i) => i + sources.length).join(';')
  const url = `${OSRM_URL}/table/v1/driving/${coords}?sources=${src}&destinations=${dst}&annotations=duration`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15_000)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal })
    if (!res.ok) {
      console.warn('[coverage] osrm http', res.status)
      return null
    }
    const body = await res.json() as { code?: string; durations?: (number | null)[][] }
    if (body.code !== 'Ok' || !Array.isArray(body.durations)) return null
    return body.durations
  } catch (e) {
    console.warn('[coverage] osrm failed', e instanceof Error ? e.message : e)
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function computeChunk(cells: Cell[], stations: Station[]): Promise<CellResult[]> {
  const pick = new Map<string, Station>()
  for (const c of cells) {
    for (const type of ['rescue_1122', 'fire'] as const) {
      for (const s of nearestByLine(c, stations.filter((x) => x.type === type), DEST_PER_TYPE)) pick.set(s.id, s)
    }
  }
  let dests = [...pick.values()]
  if (dests.length > MAX_DEST) {
    const mid = cells[Math.floor(cells.length / 2)]
    dests = dests.sort((a, b) => haversineM(mid, a) - haversineM(mid, b)).slice(0, MAX_DEST)
  }
  if (!dests.length) return cells.map((c) => fallbackFor(c, stations))
  const durations = await osrmTable(cells, dests)
  if (!durations) return cells.map((c) => fallbackFor(c, stations))
  return cells.map((c, i) => {
    const row = durations[i] ?? []
    const best = (type: StationType) => {
      let top: { id: string; eta: number } | null = null
      dests.forEach((s, j) => {
        const d = row[j]
        if (s.type !== type || d == null || !Number.isFinite(d)) return
        // OSRM snaps each cell centre to the nearest road first, so hill / park cells read as "from the nearest road"
        const eta = Math.round(d)
        if (!top || eta < top.eta) top = { id: s.id, eta }
      })
      return top as { id: string; eta: number } | null
    }
    const r = best('rescue_1122')
    const f = best('fire')
    if (!r && !f) return fallbackFor(c, stations)
    const fb = fallbackFor(c, stations)
    return {
      ...c,
      eta_1122_s: r?.eta ?? fb.eta_1122_s, nearest_1122_org: r?.id ?? fb.nearest_1122_org,
      eta_fire_s: f?.eta ?? fb.eta_fire_s, nearest_fire_org: f?.id ?? fb.nearest_fire_org,
      eta_source: 'osrm',
    }
  })
}

function polygonWkt(row: number, col: number): string {
  const b = cellBounds(row, col)
  const p = (lng: number, lat: number) => `${lng.toFixed(6)} ${lat.toFixed(6)}`
  return `SRID=4326;POLYGON((${p(b.w, b.s)},${p(b.e, b.s)},${p(b.e, b.n)},${p(b.w, b.n)},${p(b.w, b.s)}))`
}

async function saveCells(rows: CellResult[], at: string): Promise<void> {
  const payload = rows.map((r) => ({
    id: r.id, row: r.row, col: r.col, cell_m: GRID.cellM,
    bounds: polygonWkt(r.row, r.col),
    center: `SRID=4326;POINT(${r.lng.toFixed(6)} ${r.lat.toFixed(6)})`,
    eta_1122_s: r.eta_1122_s, eta_fire_s: r.eta_fire_s,
    nearest_1122_org: r.nearest_1122_org, nearest_fire_org: r.nearest_fire_org,
    eta_source: r.eta_source, computed_at: at,
  }))
  const { error } = await adminClient().from('coverage_grid_cells').upsert(payload, { onConflict: 'id' })
  if (error) throw new Error(`coverage save: ${error.message}`)
}

export interface RecomputeSummary {
  cells: number; osrm_cells: number; straight_line_cells: number; requests: number; stations: number
  gaps_1122: number; gaps_fire: number; ms: number
}

/** Recompute the whole grid. Writes each chunk as it finishes so the map fills progressively. */
export async function recomputeCoverage(o: { useOsrm?: boolean } = {}): Promise<RecomputeSummary> {
  const t0 = Date.now()
  const stations = await loadStations()
  const cells = gridCells()
  const at = new Date().toISOString()
  let requests = 0, osrmCells = 0, gaps1122 = 0, gapsFire = 0
  let last = 0
  for (let i = 0; i < cells.length; i += CHUNK) {
    const chunk = cells.slice(i, i + CHUNK)
    let rows: CellResult[]
    const withinBudget = Date.now() - t0 < BUDGET_MS
    if (o.useOsrm !== false && stations.length && withinBudget) {
      const wait = MIN_GAP_MS - (Date.now() - last)
      if (wait > 0) await sleep(wait)
      last = Date.now()
      requests++
      rows = await computeChunk(chunk, stations)
    } else {
      rows = chunk.map((c) => fallbackFor(c, stations))
    }
    for (const r of rows) {
      if (r.eta_source === 'osrm') osrmCells++
      if (r.eta_1122_s == null || r.eta_1122_s > GAP_S) gaps1122++
      if (r.eta_fire_s == null || r.eta_fire_s > GAP_S) gapsFire++
    }
    await saveCells(rows, at)
  }
  return {
    cells: cells.length, osrm_cells: osrmCells, straight_line_cells: cells.length - osrmCells, requests,
    stations: stations.length, gaps_1122: gaps1122, gaps_fire: gapsFire, ms: Date.now() - t0,
  }
}

export interface CachedCell {
  id: string; row: number; col: number
  s: number; w: number; n: number; e: number
  eta_1122_s: number | null; eta_fire_s: number | null
  nearest_1122: string | null; nearest_fire: string | null
  eta_source: 'osrm' | 'straight_line' | null
}

/** Cached grid for the map (bounds computed from row / col; nearest station names resolved). */
export async function readCoverage(): Promise<{ cells: CachedCell[]; computed_at: string | null; stations: Station[] }> {
  const admin = adminClient()
  const [cellsRes, stations] = await Promise.all([
    admin.from('coverage_grid_cells')
      .select('id, row, col, eta_1122_s, eta_fire_s, nearest_1122_org, nearest_fire_org, eta_source, computed_at')
      .order('row').order('col').limit(5000),
    loadStations().catch(() => [] as Station[]),
  ])
  if (cellsRes.error) throw new Error(`coverage read: ${cellsRes.error.message}`)
  const names = new Map(stations.map((s) => [s.id, s.name]))
  let computed: string | null = null
  const cells = ((cellsRes.data ?? []) as {
    id: string; row: number; col: number; eta_1122_s: number | null; eta_fire_s: number | null
    nearest_1122_org: string | null; nearest_fire_org: string | null; eta_source: 'osrm' | 'straight_line' | null
    computed_at: string
  }[]).map((r) => {
    if (!computed || r.computed_at > computed) computed = r.computed_at
    const b = cellBounds(r.row, r.col)
    return {
      id: r.id, row: r.row, col: r.col, ...b,
      eta_1122_s: r.eta_1122_s, eta_fire_s: r.eta_fire_s,
      nearest_1122: r.nearest_1122_org ? names.get(r.nearest_1122_org) ?? null : null,
      nearest_fire: r.nearest_fire_org ? names.get(r.nearest_fire_org) ?? null : null,
      eta_source: r.eta_source,
    }
  })
  return { cells, computed_at: computed, stations }
}
