// App-wide, invisible SOS triggers (mounted once in <PwaLayer/>, docs/CONTRACT-PUKAAR.md §6.2, §8.5). Owner: W7.
//  - Shake (opt-in, localStorage sos.shake): 3 peaks above 15 m/s² (gravity removed) within 1.2 s -> /sos?trigger=shake,
//    which shows the same 5 s countdown with Cancel as the held button (on /sos itself the countdown starts directly;
//    never on the disguise screen).
//  - After a reload anywhere in the app, an open SOS session resumes its live trail + realtime watch.
// No volume-button listener: browsers and PWAs never receive hardware volume keys (AUDIT, DECISIONS).
import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { isDisguised } from '../../lib/disguise'
import { useI18n } from '../../lib/i18n'
import { resumeActiveSos } from '../../lib/sosDispatch'
import { motionSupported, useSosSettings } from './settings'
import { vibrate } from './sosClient'

const SHAKE_PEAKS = 3
const SHAKE_WINDOW_MS = 1200
const SHAKE_THRESHOLD = 15 // m/s², gravity removed
const SHAKE_MIN_GAP_MS = 150
const COOLDOWN_MS = 6000
/** Routes where the global triggers stay quiet: the staff consoles. */
const QUIET_PREFIXES = ['/dashboard', '/admin', '/command']

/** The SOS screen's own Silent switch (SosPage, localStorage). */
function silentPref(): boolean {
  try { return localStorage.getItem('pukaar.sos.silent') === '1' } catch { return false }
}

/** Acceleration without gravity (m/s²); falls back to |a incl. gravity| − g on devices without `acceleration`. */
function linearMagnitude(e: DeviceMotionEvent): number | null {
  const a = e.acceleration
  if (a && a.x != null && a.y != null && a.z != null) return Math.hypot(a.x, a.y, a.z)
  const g = e.accelerationIncludingGravity
  if (g && g.x != null && g.y != null && g.z != null) return Math.abs(Math.hypot(g.x, g.y, g.z) - 9.81)
  return null
}

/** Keep timestamps inside the window, add `now`, report whether the count was reached. */
function push(times: number[], now: number, windowMs: number, needed: number): boolean {
  while (times.length && now - times[0] > windowMs) times.shift()
  times.push(now)
  return times.length >= needed
}

export function SosTriggers() {
  const nav = useNavigate()
  const { pathname } = useLocation()
  const { lang } = useI18n()
  const settings = useSosSettings()
  const armed = !QUIET_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))
  const onSosPage = pathname === '/sos'
  const lastFire = useRef(0)

  useEffect(() => { resumeActiveSos() }, [])

  useEffect(() => {
    if (!armed || !settings.shake || !motionSupported()) return
    const peaks: number[] = []
    let lastPeak = 0
    const onMotion = (e: DeviceMotionEvent) => {
      const mag = linearMagnitude(e)
      if (mag === null || mag < SHAKE_THRESHOLD) return
      const now = performance.now()
      if (now - lastPeak < SHAKE_MIN_GAP_MS) return
      lastPeak = now
      if (push(peaks, now, SHAKE_WINDOW_MS, SHAKE_PEAKS)) {
        peaks.length = 0
        if (Date.now() - lastFire.current < COOLDOWN_MS) return
        // the black disguise screen has its own hidden trigger (triple-tap); a shake there could not be cancelled
        if (onSosPage && isDisguised()) return
        lastFire.current = Date.now()
        vibrate([60, 40, 60])
        if (onSosPage) {
          // already on /sos (a ?trigger= URL is consumed only once): start the same 5 s countdown directly;
          // it is a no-op while a countdown runs or an SOS is being sent / alerted
          void import('./engine').then((m) => m.startCountdown({ trigger: 'shake', silent: silentPref(), lang })).catch(() => undefined)
        } else {
          nav('/sos?trigger=shake')
        }
      }
    }
    window.addEventListener('devicemotion', onMotion)
    return () => window.removeEventListener('devicemotion', onMotion)
  }, [armed, onSosPage, settings.shake, nav, lang])

  return null
}
