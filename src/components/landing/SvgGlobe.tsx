// Lazy chunk: static light SVG globe centred on Pakistan (reduced motion / low-end / no WebGL). No animation loop.
// Same daytime palette as the cobe globe: cream sphere, soft brown land, Pakistan in brand orange, brand Islamabad.
import { geoGraticule10, geoOrthographic, geoPath } from 'd3-geo'
import { useEffect, useMemo, useState } from 'react'
import { feature } from 'topojson-client'
import type { GeometryCollection, Topology } from 'topojson-specification'
import countriesUrl from 'world-atlas/countries-110m.json?url'

const SIZE = 400
const PAKISTAN_ID = '586'
const CITIES: [number, number, number][] = [
  [73.0479, 33.6844, 7], [73.0169, 33.5651, 5], [74.3587, 31.5204, 4], [67.0011, 24.8607, 4.5],
  [71.5249, 34.0151, 3.5], [66.975, 30.1798, 3], [71.5249, 30.1575, 3],
]

interface Shape { d: string; pk: boolean }

export default function SvgGlobe({ onReady, label }: { onReady?: () => void; label?: string }) {
  const [shapes, setShapes] = useState<Shape[]>([])

  const projection = useMemo(
    () => geoOrthographic().rotate([-69, -29]).fitExtent([[SIZE * 0.1, SIZE * 0.1], [SIZE * 0.9, SIZE * 0.9]], { type: 'Sphere' }),
    [],
  )
  const path = useMemo(() => geoPath(projection), [projection])
  const sphere = path({ type: 'Sphere' }) ?? ''
  const graticule = path(geoGraticule10()) ?? ''

  useEffect(() => {
    let alive = true
    void fetch(countriesUrl)
      .then((r) => r.json() as Promise<Topology<{ countries: GeometryCollection }>>)
      .then((topo) => {
        if (!alive) return
        const fc = feature(topo, topo.objects.countries)
        setShapes(fc.features.map((f) => ({ d: path(f) ?? '', pk: String(f.id) === PAKISTAN_ID })).filter((s) => s.d))
      })
      .catch(() => { /* sphere + graticule still render */ })
      .finally(() => { if (alive) onReady?.() })
    return () => { alive = false }
  }, [path, onReady])

  const isb = projection([73.0479, 33.6844])

  return (
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="absolute inset-0 size-full" aria-hidden="true">
      <defs>
        <radialGradient id="lp-sg-sphere" cx="40%" cy="34%" r="72%">
          <stop offset="0%" stopColor="#FFFBF7" />
          <stop offset="55%" stopColor="#FCEBDD" />
          <stop offset="90%" stopColor="#F6D3BA" />
          <stop offset="100%" stopColor="#FADFCC" />
        </radialGradient>
        <radialGradient id="lp-sg-glow" cx="50%" cy="50%" r="50%">
          <stop offset="70%" stopColor="#EFB088" stopOpacity="0" />
          <stop offset="86%" stopColor="#EFB088" stopOpacity=".28" />
          <stop offset="100%" stopColor="#FBE9DB" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx={SIZE / 2} cy={SIZE / 2} r={SIZE * 0.46} fill="url(#lp-sg-glow)" />
      <path d={sphere} fill="url(#lp-sg-sphere)" stroke="rgba(255,255,255,.95)" strokeWidth="1.5" />
      <path d={graticule} fill="none" stroke="rgba(180,77,32,.10)" strokeWidth=".6" />
      {shapes.map((s, i) => (
        <path key={i} d={s.d}
          fill={s.pk ? 'rgba(224,113,60,.6)' : 'rgba(116,83,62,.26)'}
          stroke={s.pk ? '#B44D20' : 'rgba(116,83,62,.38)'} strokeWidth={s.pk ? 1.2 : 0.5} />
      ))}
      {CITIES.map(([ln, la, r], i) => {
        const p = projection([ln, la])
        if (!p) return null
        return (
          <g key={i}>
            <circle cx={p[0]} cy={p[1]} r={r * 2.2} fill={i < 2 ? 'rgba(217,98,43,.28)' : 'rgba(245,158,11,.2)'} />
            <circle cx={p[0]} cy={p[1]} r={r * 0.8} fill={i < 2 ? '#D9622B' : '#f59e0b'} stroke="#fff" strokeWidth=".8" />
          </g>
        )
      })}
      {label && isb && (
        <g transform={`translate(${isb[0]}, ${isb[1] - 22})`}>
          <rect x={-label.length * 3.6 - 10} y={-12} width={label.length * 7.2 + 20} height={22} rx={11} fill="rgba(255,255,255,.95)" stroke="#EFB088" />
          <text textAnchor="middle" y={4} fill="#8F3E1D" fontSize="12" fontWeight="700" fontFamily="Inter, sans-serif">{label}</text>
        </g>
      )}
    </svg>
  )
}
