// Small "Where" map for the incident detail panel: one pin, no dragging (scroll-safe inside the panel), tile
// attribution visible, recentres when the incident changes. Owner: W6.
import { useEffect } from 'react'
import { Marker, useMap } from 'react-leaflet'
import type { Category, ReportStatus, Urgency } from '../../lib/types'
import { BaseMap, InvalidateOnResize } from '../leaflet/BaseMap'
import { pinIcon } from '../leaflet/icons'

function Lock({ lat, lng }: { lat: number; lng: number }) {
  const map = useMap()
  useEffect(() => {
    map.dragging.disable()
    map.scrollWheelZoom.disable()
    map.doubleClickZoom.disable()
    map.boxZoom.disable()
    map.keyboard.disable()
    ;(map as unknown as { tap?: { disable(): void } }).tap?.disable()
  }, [map])
  useEffect(() => {
    map.setView([lat, lng], Math.max(map.getZoom(), 15), { animate: false })
  }, [map, lat, lng])
  return null
}

export function MiniMap({ lat, lng, category, urgency, status, label, className }: {
  lat: number
  lng: number
  category: Category
  urgency: Urgency
  status: ReportStatus
  label?: string
  className?: string
}) {
  return (
    <div className={className ?? 'h-44 overflow-hidden rounded-2xl border border-slate-200'}>
      <BaseMap center={{ lat, lng }} zoom={15} className="h-full w-full" zoomControl>
        <InvalidateOnResize />
        <Lock lat={lat} lng={lng} />
        <Marker position={[lat, lng]} icon={pinIcon({ category, status, urgency, selected: true })} title={label} alt={label} />
      </BaseMap>
    </div>
  )
}
