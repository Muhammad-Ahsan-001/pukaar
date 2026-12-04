// Route guard (docs/CONTRACT-PUKAAR.md §6.1, §6.3, §11 W1). Owner: W1.
// - decides on the signed-in user's OWN profile (never a stale one from a previous account);
// - no session → /login with `from` = path + query (or an anonymous session for `anon` routes);
// - role-checked: a wrong role goes to its own home (homeFor), never renders the page;
// - profile cannot be loaded (server paused / offline) → calm retry screen, except `allowNoSession` routes (SOS),
//   which always render.
import { CloudOff } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { homeFor, isProfileOnboarded, useAuth } from '../../hooks/useAuth'
import { useI18n } from '../../lib/i18n'
import type { Role } from '../../lib/types'
import { onboardingSeen } from '../onboarding/progress'
import { Button, Spinner } from '../ui'

function FullScreenSpinner() {
  return <div className="flex h-full min-h-[50vh] items-center justify-center text-brand-700"><Spinner className="size-10" /></div>
}

/** Profile could not be loaded: say so plainly, offer retry and sign-out. */
function ProfileUnavailable() {
  // startup namespaces only (auth strings are lazy): inline bilingual copy, existing common keys
  const { t, pick } = useI18n()
  const { retryProfile, signOut } = useAuth()
  const [busy, setBusy] = useState(false)
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  return (
    <div className="flex h-full min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-center">
      <span className="inline-flex size-20 items-center justify-center rounded-full bg-amber-100 text-amber-700">
        <CloudOff className="size-10" />
      </span>
      <h1 className="text-xl font-black text-ink">
        {offline ? t('common.offline') : pick('Service is not available right now', 'سروس اس وقت دستیاب نہیں')}
      </h1>
      <p className="max-w-xs text-base text-slate-600">
        {pick('Your account could not be loaded. Please try again in a moment.', 'آپ کا اکاؤنٹ نہیں کھل سکا۔ تھوڑی دیر بعد دوبارہ کوشش کریں۔')}
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button size="lg" loading={busy} onClick={() => { setBusy(true); void retryProfile().finally(() => setBusy(false)) }}>
          {t('common.retry')}
        </Button>
        <Button size="lg" variant="secondary" onClick={() => { void signOut() }}>{t('common.signOut')}</Button>
      </div>
    </div>
  )
}

/** Routes a not-yet-onboarded citizen is never pulled away from (SOS must open instantly, always). */
const ONBOARDING_EXEMPT = new Set(['/onboarding', '/sos'])

let anonSignIn: Promise<void> | null = null

/** No session on a route that must work immediately (SOS): start an anonymous citizen session instead of /login. */
function AnonSignIn({ from, children, allowNoSession }: { from: string; children: ReactNode; allowNoSession?: boolean }) {
  const { signInAnonymously } = useAuth()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let alive = true
    // shared promise: StrictMode's double effect run must not create two anonymous users
    anonSignIn ??= signInAnonymously().finally(() => { anonSignIn = null })
    anonSignIn.catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount (the auth context re-creates the function)
  }, [])
  if (failed) return allowNoSession ? <>{children}</> : <Navigate to="/login" replace state={{ from }} />
  // an emergency page never waits behind a spinner
  if (allowNoSession) return <>{children}</>
  return <FullScreenSpinner />
}

/**
 * Requires a session; optionally restricts roles. Anonymous users are citizens.
 * `anon`: with no session, sign in anonymously right here instead of sending the user to /login.
 * `allowNoSession`: render the page even when no session / profile can be had (server paused, offline, rate limit).
 * A signed-in citizen whose profile.onboarded_at is null (and not a demo account) is sent to /onboarding once
 * per account and device (the flag is set by the Onboarding page), so it can never loop; `anon` routes never redirect.
 */
export function RequireAuth({ children, roles, anon, allowNoSession }: {
  children: ReactNode
  roles?: Role[]
  anon?: boolean
  allowNoSession?: boolean
}) {
  const { session, profile, loading, profileError, orgs, orgsReady } = useAuth()
  const loc = useLocation()
  const from = loc.pathname + loc.search
  if (loading) return allowNoSession ? <>{children}</> : <FullScreenSpinner />
  if (!session) {
    return anon
      ? <AnonSignIn from={from} allowNoSession={allowNoSession}>{children}</AnonSignIn>
      : <Navigate to="/login" replace state={{ from }} />
  }
  const own = profile && profile.id === session.user.id ? profile : null
  if (!own) {
    if (allowNoSession) return <>{children}</>
    return profileError ? <ProfileUnavailable /> : <FullScreenSpinner />
  }
  if (roles && !roles.includes(own.role)) return <Navigate to={homeFor(own.role, orgsReady ? orgs : undefined)} replace />
  // `anon` routes (Hamdard, Qatra, Mil Gayi, SOS) are meant to work at once for a first-time visitor (PWA shortcut
  // /app/hamdard?mode=voice, website links): never pull them away into onboarding
  if (!anon && !isProfileOnboarded(own) && !ONBOARDING_EXEMPT.has(loc.pathname) && !onboardingSeen(own.id)) {
    return <Navigate to="/onboarding" replace />
  }
  return <>{children}</>
}
