// "Start shift" for responder dashboards (spec §7): unlocks alarm audio (needs a tap), keeps the screen awake
// (Screen Wake Lock API, re-acquired when the tab becomes visible again) and marks the organisations on shift
// (set_org_available). End shift releases the lock; shared demo orgs stay routable (the RPC keeps them on).
// Owner: W6. Never throws; a paused server only means the availability flag is not saved.
import { useCallback, useEffect, useRef, useState } from 'react'
import { chime, unlockAudio } from '../components/alarm'
import { setOrgAvailable } from '../lib/api/dashboard'

const SHIFT_KEY = 'pukaar.shift'

export type WakeState = 'on' | 'off' | 'unsupported' | 'error'

interface WakeSentinel { released: boolean; release(): Promise<void>; addEventListener(t: 'release', cb: () => void): void }
interface WakeLockNav { wakeLock?: { request(type: 'screen'): Promise<WakeSentinel> } }

function readShift(): boolean {
  try { return localStorage.getItem(SHIFT_KEY) === '1' } catch { return false }
}

function writeShift(on: boolean): void {
  try { localStorage.setItem(SHIFT_KEY, on ? '1' : '0') } catch { /* storage unavailable */ }
}

export function useShift(orgs: { id: string; available?: boolean | null }[]): {
  onShift: boolean
  wake: WakeState
  busy: boolean
  start(): Promise<void>
  end(): Promise<void>
} {
  const [onShift, setOnShift] = useState(readShift)
  const [wake, setWake] = useState<WakeState>(() =>
    typeof navigator !== 'undefined' && (navigator as WakeLockNav).wakeLock ? 'off' : 'unsupported')
  const [busy, setBusy] = useState(false)
  const sentinel = useRef<WakeSentinel | null>(null)
  const orgsRef = useRef(orgs)
  useEffect(() => { orgsRef.current = orgs }, [orgs])

  const acquire = useCallback(async () => {
    const wl = (navigator as WakeLockNav).wakeLock
    if (!wl) { setWake('unsupported'); return }
    if (sentinel.current && !sentinel.current.released) { setWake('on'); return }
    try {
      const s = await wl.request('screen')
      sentinel.current = s
      setWake('on')
      s.addEventListener('release', () => {
        if (sentinel.current === s) setWake((w) => (w === 'unsupported' ? w : 'off'))
      })
    } catch {
      setWake('error')
    }
  }, [])

  const release = useCallback(async () => {
    const s = sentinel.current
    sentinel.current = null
    if (s && !s.released) {
      try { await s.release() } catch { /* already released */ }
    }
    setWake((w) => (w === 'unsupported' ? w : 'off'))
  }, [])

  // the browser drops the lock when the tab is hidden: take it again when the responder comes back
  useEffect(() => {
    if (!onShift) return
    const onVisible = () => { if (document.visibilityState === 'visible') void acquire() }
    document.addEventListener('visibilitychange', onVisible)
    if (document.visibilityState === 'visible') void acquire()
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [onShift, acquire])

  useEffect(() => () => { void release() }, [release])

  const start = useCallback(async () => {
    unlockAudio()
    setOnShift(true)
    writeShift(true)
    setBusy(true)
    try {
      await acquire()
      chime('info')
      await Promise.all(orgsRef.current
        .filter((o) => o.available === false)
        .map((o) => setOrgAvailable(o.id, true).catch(() => undefined)))
    } finally {
      setBusy(false)
    }
  }, [acquire])

  const end = useCallback(async () => {
    setOnShift(false)
    writeShift(false)
    setBusy(true)
    try {
      await release()
      await Promise.all(orgsRef.current.map((o) => setOrgAvailable(o.id, false).catch(() => undefined)))
    } finally {
      setBusy(false)
    }
  }, [release])

  return { onShift, wake, busy, start, end }
}
