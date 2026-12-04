// Links from the website (no router basename) into the app router at /app (docs/CONTRACT-PUKAAR.md §6.1):
// crossing routers is always a full page load.
import { stopVoice } from '../../lib/voice/player'

/** App paths the website links to (router-relative, without /app). */
export const APP_LINKS = {
  talk: '/hamdard?mode=voice',
  text: '/hamdard?mode=text',
  food: '/hamdard?mode=voice&category=food',
  sos: '/sos',
  map: '/map',
  qatra: '/qatra',
  milgayi: '/milgayi',
  login: '/login',
  registerOrg: '/login?tab=signup&role=responder',
  home: '/',
} as const

export function appHref(path: string): string {
  return '/app' + (path.startsWith('/') ? path : `/${path}`)
}

/** Leave the website for an app screen (stops any voice guide that is playing). */
export function goApp(path: string): void {
  stopVoice()
  window.location.assign(appHref(path))
}

/** Smooth-scroll to a section of the website (honours reduced motion through the CSS rule in index.css). */
export function scrollToSection(id: string): void {
  const el = document.getElementById(id)
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  // keyboard / screen-reader users land in the section too
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1')
  el.focus({ preventScroll: true })
}
