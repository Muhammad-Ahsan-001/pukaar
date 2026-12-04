// Draggable "Demo location · Report here" pin on the map (Islamabad mode) (docs/CONTRACT-PUKAAR.md §6.3; spec §5).
// Owner: W2. Render inside a react-leaflet map. Lazy wrapper so importing './index' never pulls Leaflet into the main
// bundle; the map canvas chunk uses DemoReportPinLayer from './demoMapLayers' directly.
import { lazy, Suspense } from 'react'

const Layer = lazy(() => import('./demoMapLayers').then((m) => ({ default: m.DemoReportPinLayer })))

export function DemoReportPin() {
  return (
    <Suspense fallback={null}>
      <Layer />
    </Suspense>
  )
}
