// Leaflet layers of the location modes (owner W2): the draggable demo report pin (Islamabad mode) and the demo
// responder units (my-location mode). Imported directly by the map canvas chunk (MapCanvas); everything else uses the
// lazy wrappers DemoReportPin / DemoUnitsLayer from './index', so Leaflet never enters the main bundle.
import type L from 'leaflet'
import { memo, useMemo } from 'react'
import { Marker, Popup } from 'react-leaflet'
import { clampDemoPin, useLocationModeFull, type DemoUnit } from '../../hooks/useLocationMode'
import { useCountdown } from '../../hooks/useCountdown'
import { useI18n } from '../../lib/i18n'
import './location.css'
import { demoPinIcon, orgColor, unitIcon } from './mapIcons'

/** Reports made in Islamabad mode are placed here (getReportPointNow); stays inside the Islamabad / Rawalpindi box. */
export function DemoReportPinLayer() {
  const { t, lang } = useI18n()
  const { mode, demoPin, setDemoPin } = useLocationModeFull()
  const icon = useMemo(
    () => demoPinIcon(t('location.demoPinLabel'), t('location.demoPinHint'), lang === 'ur'),
    [t, lang],
  )
  const handlers = useMemo<L.LeafletEventHandlerFnMap>(() => ({
    dragend(e) {
      const m = e.target as L.Marker
      const ll = m.getLatLng()
      const p = clampDemoPin({ lat: ll.lat, lng: ll.lng })
      // dropped outside the Islamabad box: snap back to its edge
      if (p.lat !== ll.lat || p.lng !== ll.lng) m.setLatLng([p.lat, p.lng])
      setDemoPin(p)
    },
  }), [setDemoPin])

  if (mode === 'my_location') return null
  return (
    <Marker
      position={[demoPin.lat, demoPin.lng]}
      icon={icon}
      draggable
      autoPan
      keyboard
      title={t('location.demoPinAria')}
      alt={t('location.demoPinAria')}
      zIndexOffset={150000}
      eventHandlers={handlers}
    />
  )
}

export function DemoUnitsMarkers() {
  const { mode, demoUnits } = useLocationModeFull()
  if (mode !== 'my_location' || demoUnits.length === 0) return null
  return (
    <>
      {demoUnits.map((u) => <UnitMarker key={u.org_id} unit={u} />)}
    </>
  )
}

const UnitMarker = memo(function UnitMarker({ unit }: { unit: DemoUnit }) {
  const temporary = unit.source !== 'existing'
  const icon = useMemo(() => unitIcon(unit.org_type, temporary), [unit.org_type, temporary])
  return (
    <Marker position={[unit.lat, unit.lng]} icon={icon} zIndexOffset={1000} title={unit.name}>
      <Popup closeButton={false} autoPanPaddingTopLeft={[16, 190]} autoPanPaddingBottomRight={[16, 210]}>
        <UnitCard unit={unit} temporary={temporary} />
      </Popup>
    </Marker>
  )
})

function UnitCard({ unit, temporary }: { unit: DemoUnit; temporary: boolean }) {
  const { t, lang } = useI18n()
  // live countdown (1 s tick; the popup content only exists while it is open)
  const { msLeft: left, label: leftLabel } = useCountdown(temporary ? unit.expires_at : null)
  return (
    <div className="min-w-44 max-w-64 text-start" dir={lang === 'ur' ? 'rtl' : 'ltr'}>
      <div className="text-xs font-bold uppercase tracking-wide" style={{ color: orgColor(unit.org_type) }}>
        {t(`location.org_${unit.org_type}`)}
      </div>
      <div className="font-latin text-sm font-bold leading-snug break-words text-ink">{unit.name}</div>
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
        <span className={temporary ? 'rounded-full bg-brand-50 px-2 py-0.5 font-bold text-brand-800' : 'rounded-full bg-safe-soft px-2 py-0.5 font-bold text-green-900'}>
          {temporary ? t('location.demoUnit') : t('location.registered')}
        </span>
        {temporary && left !== null && left > 0 && (
          <span className="text-muted">{t('location.expiresIn', { t: leftLabel })}</span>
        )}
      </div>
      {temporary && (
        <div className="mt-1 text-xs text-muted">
          {unit.source === 'overpass' ? t('location.osmPlace') : t('location.offsetPlace')}
        </div>
      )}
    </div>
  )
}
