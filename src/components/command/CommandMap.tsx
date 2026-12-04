// Command Centre map (P2-command; spec §8): live incidents, units (free / busy / off shift), the coverage-gap layer
// (~1 km cells coloured by road ETA to the nearest Rescue 1122 or fire station, > 15 min highlighted) and a separate
// "Hotspots" layer from real reports of the last 30 days ("patterns from past reports, not predictions").
import clsx from 'clsx'
import L from 'leaflet'
import { Flame, Layers, Loader2, RefreshCw, Truck, Users } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CircleMarker, Marker, Rectangle, Tooltip } from 'react-leaflet'
import type { DashAssignment, MapFocus } from '../dashboard/types'
import { isSos } from '../dashboard/useSosLive'
import { BaseMap, FlyTo, InvalidateOnResize } from '../leaflet/BaseMap'
import { pinIcon } from '../leaflet/icons'
import {
  COVERAGE_GAP_S, commandHotspots, coverageGrid, recomputeCoverage, type CommandUnit, type CoverageGrid, type Hotspot,
} from '../../lib/api/command'
import { CATEGORY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { fmtPk } from '../../lib/time'

type CoverageMode = 'off' | '1122' | 'fire'

const UNIT_COLOR: Record<string, string> = {
  rescue_1122: '#C2410C', fire: '#9F1239', police: '#1D4ED8', hospital: '#047857', blood_bank: '#BE185D',
  pharmacy: '#0F766E', water: '#0369A1', food_bank: '#A16207', shelter: '#7C3AED', health_ngo: '#4D7C0F',
}
const UNIT_LETTER: Record<string, string> = {
  rescue_1122: 'R', fire: 'F', police: 'P', hospital: 'H', blood_bank: 'B', pharmacy: 'Rx', water: 'W',
  food_bank: 'N', shelter: 'S', health_ngo: 'N',
}

const unitIconCache = new Map<string, L.DivIcon>()
function unitIcon(type: string, state: 'free' | 'busy' | 'off'): L.DivIcon {
  const key = `${type}|${state}`
  const hit = unitIconCache.get(key)
  if (hit) return hit
  const c = UNIT_COLOR[type] ?? '#6B7280'
  const ring = state === 'busy' ? '#F59E0B' : '#FFFFFF'
  const icon = L.divIcon({
    html: `<div style="width:24px;height:24px;border-radius:7px;background:${c};border:2.5px solid ${ring};opacity:${state === 'off' ? 0.45 : 1};display:flex;align-items:center;justify-content:center;color:#fff;font:800 10px/1 Inter,system-ui,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.3)">${UNIT_LETTER[type] ?? '•'}</div>`,
    className: 'awz-pin-wrap',
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  })
  unitIconCache.set(key, icon)
  return icon
}

/** sequential warm scale; only cells over 15 min get a strong colour */
export const ETA_STEPS: { max: number; color: string; opacity: number; key: string }[] = [
  { max: 5 * 60, color: '#86EFAC', opacity: 0.18, key: 'lt5' },
  { max: 10 * 60, color: '#FDE68A', opacity: 0.25, key: 'lt10' },
  { max: COVERAGE_GAP_S, color: '#FDBA74', opacity: 0.32, key: 'lt15' },
  { max: Infinity, color: '#C2410C', opacity: 0.5, key: 'gt15' },
]
function etaStyle(s: number | null) {
  if (s == null) return { color: '#9CA3AF', opacity: 0.12 }
  return ETA_STEPS.find((x) => s <= x.max) ?? ETA_STEPS[ETA_STEPS.length - 1]
}

function mins(s: number | null): string {
  return s == null ? '–' : String(Math.max(1, Math.round(s / 60)))
}

export const CommandMap = memo(function CommandMap({ incidents, units, selectedCluster, focus, canRecompute, onSelect }: {
  incidents: DashAssignment[]
  units: CommandUnit[]
  selectedCluster: string | null
  focus: MapFocus | null
  canRecompute: boolean
  onSelect: (clusterId: string) => void
}) {
  const { t, lang, pick } = useI18n()
  const [coverage, setCoverage] = useState<CoverageMode>('off')
  const [showUnits, setShowUnits] = useState(true)
  const [showHot, setShowHot] = useState(false)
  const [grid, setGrid] = useState<CoverageGrid | null>(null)
  const [gridState, setGridState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [recomputing, setRecomputing] = useState(false)
  const [hot, setHot] = useState<Hotspot[] | null>(null)
  const [hotState, setHotState] = useState<'idle' | 'loading' | 'error'>('idle')
  const pollRef = useRef<number | null>(null)

  const loadGrid = useCallback(async () => {
    setGridState((s) => (s === 'idle' && !grid ? 'loading' : s))
    try {
      const g = await coverageGrid()
      setGrid(g)
      setGridState('idle')
      return g
    } catch {
      setGridState('error')
      return null
    }
  }, [grid])

  useEffect(() => {
    if (coverage !== 'off' && !grid && gridState !== 'loading') void loadGrid()
  }, [coverage, grid, gridState, loadGrid])

  useEffect(() => {
    if (!showHot || hot || hotState === 'loading') return
    setHotState('loading')
    commandHotspots(30).then((h) => { setHot(h); setHotState('idle') }, () => setHotState('error'))
  }, [showHot, hot, hotState])

  useEffect(() => () => { if (pollRef.current) window.clearInterval(pollRef.current) }, [])

  const recompute = useCallback(async () => {
    setRecomputing(true)
    if (coverage === 'off') setCoverage('1122')
    try {
      const r = await recomputeCoverage()
      const startedAt = r.started_at ?? new Date().toISOString()
      let ticks = 0
      if (pollRef.current) window.clearInterval(pollRef.current)
      pollRef.current = window.setInterval(async () => {
        ticks++
        const g = await loadGrid()
        const fresh = Boolean(g?.computed_at && g.computed_at.slice(0, 19) >= startedAt.slice(0, 19))
        if ((ticks >= 10 && fresh && !g?.running) || ticks > 45) {
          if (pollRef.current) window.clearInterval(pollRef.current)
          pollRef.current = null
          setRecomputing(false)
        }
      }, 4000)
    } catch {
      setRecomputing(false)
      setGridState('error')
    }
  }, [coverage, loadGrid])

  const gapCount = useMemo(() => {
    if (!grid || coverage === 'off') return 0
    return grid.cells.filter((c) => {
      const s = coverage === '1122' ? c.eta_1122_s : c.eta_fire_s
      return s == null || s > COVERAGE_GAP_S
    }).length
  }, [grid, coverage])

  const hotMax = useMemo(() => Math.max(1, ...(hot ?? []).map((h) => h.n)), [hot])

  const cells = coverage === 'off' || !grid ? null : grid.cells.map((c) => {
    const s = coverage === '1122' ? c.eta_1122_s : c.eta_fire_s
    const st = etaStyle(s)
    const gap = s == null || s > COVERAGE_GAP_S
    const near = coverage === '1122' ? c.nearest_1122 : c.nearest_fire
    return (
      <Rectangle
        key={c.id}
        bounds={[[c.s, c.w], [c.n, c.e]]}
        pathOptions={{ stroke: gap, color: gap ? '#9A3412' : st.color, weight: gap ? 0.6 : 0, fillColor: st.color, fillOpacity: st.opacity, interactive: true }}
      >
        <Tooltip sticky>
          <span className="font-latin">{t('command.cov_tip', { min: mins(s) })}</span>
          {near ? <><br /><span dir="auto">{near}</span></> : null}
          <br /><span className="text-xs opacity-70">{c.eta_source === 'osrm' ? t('command.cov_srcRoad') : t('command.cov_srcLine')}</span>
        </Tooltip>
      </Rectangle>
    )
  })

  return (
    <div className="relative h-full w-full">
      <BaseMap className="h-full w-full">
        <InvalidateOnResize />
        <FlyTo to={focus} zoom={14} />
        {cells}
        {showHot && hot?.map((h, i) => (
          <CircleMarker
            key={`h${i}`}
            center={[h.lat, h.lng]}
            radius={6 + Math.round(18 * Math.sqrt(h.n / hotMax))}
            pathOptions={{ stroke: false, fillColor: '#7C3AED', fillOpacity: 0.12 + 0.4 * (h.n / hotMax) }}
          >
            <Tooltip>
              <span className="font-latin">{t('command.hot_tip', { n: h.n })}</span>
              {' · '}{lang === 'ur' ? CATEGORY_META[h.top_category as keyof typeof CATEGORY_META]?.ur : CATEGORY_META[h.top_category as keyof typeof CATEGORY_META]?.en}
            </Tooltip>
          </CircleMarker>
        ))}
        {showUnits && units.map((u) => (
          <Marker key={u.id} position={[u.lat, u.lng]} icon={unitIcon(u.org_type, !u.available ? 'off' : u.busy ? 'busy' : 'free')} zIndexOffset={-200}>
            <Tooltip direction="top" offset={[0, -10]}>
              <span dir="auto" className="font-bold">{u.name}</span>
              <br />
              <span>{!u.available ? t('command.unitOff') : u.busy ? t('command.unitBusy') : t('command.unitFree')}</span>
              {u.is_demo && <span> · {t('command.unitDemo')}</span>}
            </Tooltip>
          </Marker>
        ))}
        {incidents.map((a) => (
          <Marker
            key={a.cluster_id}
            position={[a.lat, a.lng]}
            icon={pinIcon({
              category: isSos(a) ? 'safety' : a.category, status: a.cluster_status, urgency: isSos(a) ? 'critical' : a.urgency,
              count: a.report_count, selected: a.cluster_id === selectedCluster,
              pulse: a.status === 'alerted' && !a.acknowledged_at && (a.urgency === 'critical' || a.urgency === 'high'),
            })}
            zIndexOffset={a.cluster_id === selectedCluster ? 1000 : 0}
            eventHandlers={{ click: () => onSelect(a.cluster_id) }}
          >
            <Tooltip direction="top" offset={[0, -16]}>
              <span dir="auto">{pick(a.title_en, a.title_ur) || (lang === 'ur' ? CATEGORY_META[a.category]?.ur : CATEGORY_META[a.category]?.en)}</span>
            </Tooltip>
          </Marker>
        ))}
      </BaseMap>

      {/* layer controls */}
      <div className="absolute end-3 top-3 z-[500] flex max-w-[calc(100%-1.5rem)] flex-col items-end gap-2">
        <div className="flex flex-wrap items-center justify-end gap-1 rounded-2xl border border-slate-200 bg-white/95 p-1 shadow-md backdrop-blur" role="group" aria-label={t('command.layers')}>
          <span className="hidden px-1.5 text-slate-500 sm:inline-flex"><Layers className="size-4" aria-hidden /></span>
          <LayerBtn on={coverage === '1122'} onClick={() => setCoverage((c) => (c === '1122' ? 'off' : '1122'))} icon={<Truck className="size-4" />} label={t('command.cov1122')} />
          <LayerBtn on={coverage === 'fire'} onClick={() => setCoverage((c) => (c === 'fire' ? 'off' : 'fire'))} icon={<Flame className="size-4" />} label={t('command.covFire')} />
          <LayerBtn on={showHot} onClick={() => setShowHot((v) => !v)} icon={<span className="size-3 rounded-full bg-violet-600" />} label={t('command.hotspots')} />
          <LayerBtn on={showUnits} onClick={() => setShowUnits((v) => !v)} icon={<Users className="size-4" />} label={t('command.units')} />
        </div>

        {coverage !== 'off' && (
          <div className="w-64 rounded-2xl border border-slate-200 bg-white/95 p-3 text-sm shadow-md backdrop-blur">
            <p className="font-bold text-ink">{coverage === '1122' ? t('command.covTitle1122') : t('command.covTitleFire')}</p>
            <ul className="mt-2 space-y-1">
              {ETA_STEPS.map((s) => (
                <li key={s.key} className="flex items-center gap-2">
                  <span className="inline-block size-4 rounded" style={{ background: s.color, opacity: Math.min(1, s.opacity * 2.2), outline: s.key === 'gt15' ? '1px solid #9A3412' : undefined }} />
                  <span className={clsx(s.key === 'gt15' && 'font-bold text-orange-900')}>{t(`command.cov_${s.key}`)}</span>
                </li>
              ))}
            </ul>
            {gridState === 'loading' && <p className="mt-2 flex items-center gap-1.5 text-slate-500"><Loader2 className="size-4 animate-spin" /> {t('command.covLoading')}</p>}
            {gridState === 'error' && <p className="mt-2 text-amber-800">{t('command.covError')}</p>}
            {grid && grid.cells.length === 0 && gridState !== 'loading' && <p className="mt-2 text-slate-600">{t('command.covEmpty')}</p>}
            {grid && grid.cells.length > 0 && (
              <p className="mt-2 text-slate-600">
                <span className="font-latin font-bold text-orange-900">{gapCount}</span> {t('command.covGaps')}
                {grid.computed_at && <><br /><span className="text-xs">{t('command.covComputed', { time: fmtPk(grid.computed_at, lang) })}</span></>}
              </p>
            )}
            <p className="mt-1 text-xs text-slate-500">{t('command.covMethod')}</p>
            {canRecompute && (
              <button type="button" onClick={() => { void recompute() }} disabled={recomputing}
                className="mt-2 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
                {recomputing ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                {recomputing ? t('command.covRecomputing') : t('command.covRecompute')}
              </button>
            )}
          </div>
        )}

        {showHot && (
          <div className="w-64 rounded-2xl border border-violet-200 bg-white/95 p-3 text-sm shadow-md backdrop-blur">
            <p className="font-bold text-violet-900">{t('command.hotTitle')}</p>
            <p className="mt-1 text-slate-600">{t('command.hotHonest')}</p>
            {hotState === 'loading' && <p className="mt-1 flex items-center gap-1.5 text-slate-500"><Loader2 className="size-4 animate-spin" /> {t('command.covLoading')}</p>}
            {hotState === 'error' && <p className="mt-1 text-amber-800">{t('command.hotError')}</p>}
            {hot && hot.length === 0 && <p className="mt-1 text-slate-500">{t('command.hotEmpty')}</p>}
          </div>
        )}
      </div>

      {showUnits && units.length > 0 && (
        <div className="absolute start-3 bottom-3 z-[500] flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-slate-200 bg-white/95 px-3 py-1.5 text-xs text-slate-600 shadow-sm">
          <span className="inline-flex items-center gap-1"><span className="size-3 rounded-[4px] border-2 border-white bg-slate-500 shadow" /> {t('command.unitFree')}</span>
          <span className="inline-flex items-center gap-1"><span className="size-3 rounded-[4px] border-2 border-amber-400 bg-slate-500" /> {t('command.unitBusy')}</span>
          <span className="inline-flex items-center gap-1"><span className="size-3 rounded-[4px] bg-slate-500 opacity-40" /> {t('command.unitOff')}</span>
        </div>
      )}
    </div>
  )
})

function LayerBtn({ on, onClick, icon, label }: { on: boolean; onClick: () => void; icon: ReactNode; label: string }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
      className={clsx('inline-flex min-h-10 items-center gap-1.5 rounded-xl px-2.5 text-sm font-bold transition',
        on ? 'bg-brand-600 text-white' : 'text-slate-700 hover:bg-slate-100')}>
      {icon}<span>{label}</span>
    </button>
  )
}
