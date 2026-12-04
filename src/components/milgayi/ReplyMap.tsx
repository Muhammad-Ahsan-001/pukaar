// Live replies map (owner W9): the patient's point, the search circle (5 km, then 10 km) and every pharmacy asked,
// coloured by its reply (green = has it, with the price; amber = other brand; grey = waiting / no). Leaflet + OSM.
import L from 'leaflet'
import { ArrowLeftRight, Check, Clock, X } from 'lucide'
import { useEffect, useMemo, useRef } from 'react'
import { Circle, Marker, useMap } from 'react-leaflet'
import { MODULE_META } from '../../lib/categories'
import type { ReplyViewX } from '../../lib/api/milgayi'
import { BaseMap, InvalidateOnResize } from '../leaflet/BaseMap'
import { svg, userDotIcon } from '../leaflet/icons'
import { REPLY_META, type ReplyStatus } from './shared'
import './milgayi.css'

type IconNode = [tag: string, attrs: Record<string, string | number>][]
const NODES: Record<ReplyStatus, IconNode> = {
  available: Check as IconNode,
  alternative: ArrowLeftRight as IconNode,
  pending: Clock as IconNode,
  unavailable: X as IconNode,
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))

function pharmacyIcon(status: ReplyStatus, label: string | null, selected: boolean): L.DivIcon {
  const pending = status === 'pending'
  return L.divIcon({
    className: 'mg-pin-wrap',
    html:
      `<div class="mg-pin ${REPLY_META[status].pin}${selected ? ' mg-pin-sel' : ''}${pending ? ' mg-pin-wait' : ''}">` +
      `<span class="mg-pin-dot">${svg(NODES[status], 16, '#fff', 2.75)}</span>` +
      (label ? `<span class="mg-pin-label">${esc(label)}</span>` : '') +
      '</div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  })
}

function FitAll({ points, radiusM, center }: { points: { lat: number; lng: number }[]; radiusM: number; center: { lat: number; lng: number } }) {
  const map = useMap()
  const key = `${points.length}:${radiusM}`
  const last = useRef('')
  useEffect(() => {
    if (last.current === key) return
    last.current = key
    const b = L.latLng(center.lat, center.lng).toBounds(Math.min(radiusM, 12000) * 2)
    for (const p of points) {
      // demo-broadcast pharmacies can be far away (judge in another city): do not zoom out to the whole country
      if (L.latLng(center.lat, center.lng).distanceTo(L.latLng(p.lat, p.lng)) < 30000) b.extend([p.lat, p.lng])
    }
    map.fitBounds(b, { padding: [24, 24], maxZoom: 15, animate: false })
  }, [map, key, points, radiusM, center])
  return null
}

export function ReplyMap({ center, radiusM, replies, selectedId, onSelect, priceLabel, className }: {
  center: { lat: number; lng: number }
  radiusM: number
  replies: ReplyViewX[]
  selectedId?: string | null
  onSelect?: (replyId: string) => void
  priceLabel: (rs: number) => string
  className?: string
}) {
  const points = useMemo(() => replies.map((r) => ({ lat: r.lat, lng: r.lng })), [replies])
  return (
    <div className={className ?? 'h-64 overflow-hidden rounded-2xl ring-1 ring-slate-200'}>
      <BaseMap center={center} zoom={radiusM > 6000 ? 12 : 13}>
        <InvalidateOnResize />
        <FitAll points={points} radiusM={radiusM} center={center} />
        <Circle
          center={[center.lat, center.lng]}
          radius={radiusM}
          pathOptions={{ color: MODULE_META.medicine.color, weight: 2, dashArray: '6 6', fillColor: MODULE_META.medicine.color, fillOpacity: 0.05 }}
        />
        <Marker position={[center.lat, center.lng]} icon={userDotIcon} interactive={false} />
        {replies.map((r) => (
          <Marker
            key={r.id}
            position={[r.lat, r.lng]}
            icon={pharmacyIcon(r.status, r.status === 'available' && r.price_rs != null ? priceLabel(r.price_rs) : null, r.id === selectedId)}
            eventHandlers={onSelect ? { click: () => onSelect(r.id) } : undefined}
            zIndexOffset={r.status === 'available' ? 1000 : r.status === 'alternative' ? 500 : 0}
            title={r.org_name}
          />
        ))}
      </BaseMap>
    </div>
  )
}
