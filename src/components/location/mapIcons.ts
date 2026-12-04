// Leaflet divIcons for the location-mode layers (owner W2): the draggable demo report pin and demo responder units.
// Built from vanilla lucide nodes (no React render per marker; cheap phones).
import L from 'leaflet'
import { Ambulance, Droplet, FireExtinguisher, HandHeart, Hospital, House, MapPin, Pill, Shield, Stethoscope, Tent } from 'lucide'
import { CATEGORY_META } from '../../lib/categories'
import type { Category, OrgType } from '../../lib/types'
import { svg } from '../leaflet/icons'

type IconNode = Parameters<typeof svg>[0]

const ORG_NODE: Record<OrgType, IconNode> = {
  rescue_1122: Ambulance as IconNode,
  fire: FireExtinguisher as IconNode,
  police: Shield as IconNode,
  hospital: Hospital as IconNode,
  pharmacy: Pill as IconNode,
  food_bank: HandHeart as IconNode,
  water: Droplet as IconNode,
  shelter: Tent as IconNode,
  health_ngo: Stethoscope as IconNode,
  blood_bank: Droplet as IconNode,
}

/** Org types take the colour of the category they mainly serve (one colour language with the pins). */
const ORG_CATEGORY: Record<OrgType, Category> = {
  rescue_1122: 'accident',
  fire: 'fire',
  police: 'safety',
  hospital: 'health',
  pharmacy: 'health',
  food_bank: 'food',
  water: 'water',
  shelter: 'flood',
  health_ngo: 'health',
  blood_bank: 'health',
}

export function orgColor(type: OrgType): string {
  return CATEGORY_META[ORG_CATEGORY[type] ?? 'other']?.color ?? CATEGORY_META.other.color
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))

const unitCache = new Map<string, L.DivIcon>()

/** Rounded-square unit badge: dashed border = temporary demo unit, solid = registered / seeded responder. */
export function unitIcon(type: OrgType, temporary: boolean): L.DivIcon {
  const key = `${type}|${temporary ? 1 : 0}`
  const hit = unitCache.get(key)
  if (hit) return hit
  const node = ORG_NODE[type] ?? (House as IconNode)
  const icon = L.divIcon({
    html: `<div class="pk-unit${temporary ? ' pk-unit-temp' : ''}" style="--c:${orgColor(type)}">${svg(node, 19)}</div>`,
    className: 'awz-pin-wrap',
    iconSize: [34, 34],
    iconAnchor: [17, 17],
    popupAnchor: [0, -16],
  })
  unitCache.set(key, icon)
  return icon
}

/** Draggable "Demo location · Report here" pin; the label follows the UI language. */
export function demoPinIcon(label: string, hint: string, rtl: boolean): L.DivIcon {
  return L.divIcon({
    html: `<div class="pk-demopin">
      <span class="pk-demopin-label" dir="${rtl ? 'rtl' : 'ltr'}">${esc(label)} · <b>${esc(hint)}</b></span>
      <span class="pk-demopin-ring"></span>
      <span class="pk-demopin-dot"></span>
      <span class="pk-demopin-head">${svg(MapPin as IconNode, 18, '#fff', 2.6)}</span>
    </div>`,
    className: 'awz-pin-wrap',
    iconSize: [44, 56],
    iconAnchor: [22, 44],
  })
}
