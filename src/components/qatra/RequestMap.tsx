// Hospital + donors map for a blood request (owner W8). OpenStreetMap tiles via the shared BaseMap.
// Donor pins appear only when the server sent their live location (hospital / command, or the donor's own row).
import L from 'leaflet'
import { useEffect, useMemo } from 'react'
import { Marker, Tooltip, useMap } from 'react-leaflet'
import type { DonorResponseView } from '../../lib/contract'
import { BaseMap, InvalidateOnResize } from '../leaflet/BaseMap'

const hospitalIcon = L.divIcon({
  html: `<div style="width:40px;height:40px;border-radius:9999px;background:#BE123C;border:3px solid #fff;box-shadow:0 2px 8px rgb(0 0 0/.25);display:flex;align-items:center;justify-content:center;color:#fff;font:800 18px Inter,system-ui,sans-serif">H</div>`,
  className: 'awz-pin-wrap',
  iconSize: [40, 40],
  iconAnchor: [20, 20],
})

const iconCache = new Map<string, L.DivIcon>()
function donorIcon(group: string, status: string): L.DivIcon {
  const key = `${group}|${status}`
  const hit = iconCache.get(key)
  if (hit) return hit
  const bg = status === 'arrived' ? '#B45309' : status === 'donated' ? '#16A34A' : '#0369A1'
  const icon = L.divIcon({
    html: `<div style="min-width:38px;height:30px;padding:0 6px;border-radius:9999px;background:${bg};border:2px solid #fff;box-shadow:0 2px 6px rgb(0 0 0/.25);display:flex;align-items:center;justify-content:center;color:#fff;font:800 13px Inter,system-ui,sans-serif" dir="ltr">${group.replace(/[<>&"]/g, '')}</div>`,
    className: 'awz-pin-wrap',
    iconSize: [44, 30],
    iconAnchor: [22, 15],
  })
  iconCache.set(key, icon)
  return icon
}

function FitAll({ points }: { points: [number, number][] }) {
  const map = useMap()
  const key = points.map((p) => p.map((x) => x.toFixed(3)).join(',')).join(';')
  useEffect(() => {
    if (!points.length) return
    if (points.length === 1) map.setView(points[0], 14)
    else map.fitBounds(L.latLngBounds(points), { padding: [36, 36], maxZoom: 15 })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refit only when the set of points changes
  }, [key, map])
  return null
}

export function RequestMap({ lat, lng, hospital, donors, className }: {
  lat: number; lng: number; hospital: string | null; donors: DonorResponseView[]; className?: string
}) {
  const live = useMemo(() => donors.filter((d) => d.lat != null && d.lng != null && ['accepted', 'en_route', 'arrived'].includes(d.status)), [donors])
  const points = useMemo<[number, number][]>(() => [[lat, lng], ...live.map((d) => [d.lat as number, d.lng as number] as [number, number])], [lat, lng, live])
  return (
    <div className={className ?? 'h-56 overflow-hidden rounded-2xl ring-1 ring-slate-200'}>
      <BaseMap center={{ lat, lng }} zoom={14}>
        <InvalidateOnResize />
        <FitAll points={points} />
        <Marker position={[lat, lng]} icon={hospitalIcon}>
          {hospital && <Tooltip direction="top" offset={[0, -18]}>{hospital}</Tooltip>}
        </Marker>
        {live.map((d) => (
          <Marker key={d.id} position={[d.lat as number, d.lng as number]} icon={donorIcon(d.blood_group, d.status)}>
            <Tooltip direction="top" offset={[0, -14]}>{d.donor_label}{d.eta_min != null ? ` · ${d.eta_min} min` : ''}</Tooltip>
          </Marker>
        ))}
      </BaseMap>
    </div>
  )
}

export default RequestMap
