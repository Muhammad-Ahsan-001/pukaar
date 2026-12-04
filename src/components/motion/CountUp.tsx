import { useEffect, useRef, useState } from 'react'
import { useReducedMotion } from './useReducedMotion'

/** 0 → value with an ease-out (once per mount), then follows later updates directly. */
export function useCountUp(value: number, duration = 900): number {
  const reduced = useReducedMotion()
  const [n, setN] = useState(0)
  const ran = useRef(false)
  useEffect(() => {
    if (ran.current || reduced || value === 0) { setN(value); if (value !== 0) ran.current = true; return }
    let raf = 0
    let t0 = 0
    const tick = (now: number) => {
      t0 ||= now
      const p = Math.min(1, (now - t0) / duration)
      setN(Math.round(value * (1 - (1 - p) ** 3)))
      if (p < 1) raf = requestAnimationFrame(tick)
      else ran.current = true
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [value, duration, reduced])
  return n
}

export function CountUp({ value, duration, locale = 'en-GB', className }: {
  value: number; duration?: number; locale?: string; className?: string
}) {
  const n = useCountUp(value, duration)
  return <span className={className}>{n.toLocaleString(locale)}</span>
}
