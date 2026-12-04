import { useSyncExternalStore } from 'react'

// Shared motion helpers (owner: P2-polish). Light, dependency-free, CSS-first: safe on cheap Android phones.
const QUERY = '(prefers-reduced-motion: reduce)'

function subscribe(cb: () => void): () => void {
  try {
    const mq = window.matchMedia(QUERY)
    mq.addEventListener('change', cb)
    return () => mq.removeEventListener('change', cb)
  } catch {
    return () => undefined
  }
}

function snapshot(): boolean {
  try { return window.matchMedia(QUERY).matches } catch { return false }
}

/** true when the person asked the OS for less motion (live: follows the setting while the page is open). */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false)
}

/** One-off check outside React (event handlers, effects). */
export function reducedMotionNow(): boolean {
  return snapshot()
}
