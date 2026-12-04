// Demo responder units around the user (my-location mode) (docs/CONTRACT-PUKAAR.md §6.3; spec §5). Owner: W2.
// Render inside a react-leaflet map. Lazy wrapper so importing './index' never pulls Leaflet into the main bundle;
// the map canvas chunk uses DemoUnitsMarkers from './demoMapLayers' directly.
import { lazy, Suspense } from 'react'

const Layer = lazy(() => import('./demoMapLayers').then((m) => ({ default: m.DemoUnitsMarkers })))

export function DemoUnitsLayer() {
  return (
    <Suspense fallback={null}>
      <Layer />
    </Suspense>
  )
}
