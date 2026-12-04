// Auth context (docs/CONTRACT-PUKAAR.md §6.3, §11 W1). Owner: W1.
// - Session persists (supabase-js localStorage) and refreshes itself; the profile is loaded ONCE per user id (never on a
//   token refresh), cleared the moment the user changes, and load errors surface as `profileError` + `retryProfile()`.
// - Sign-out is local to this device (`scope: 'local'`; a shared demo account stays signed in for other judges), first
//   deletes this device's push token, clears onboarding progress, and never leaves a half-signed-out app behind.
// - Quick Access / phone sign-in land here through `signInWithTokenHash` (magic-link token_hash from an Edge Function).
import type { EmailOtpType, Session, User } from '@supabase/supabase-js'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { clearProgress } from '../components/onboarding/progress'
import { unregisterPushToken } from '../lib/push'
import { supabase } from '../lib/supabase'
import type { Organization, Profile, Role } from '../lib/types'

interface AuthCtx {
  session: Session | null
  user: User | null
  profile: Profile | null
  /** organisations owned by the current user (ngo / responder) */
  orgs: Organization[]
  /** true once `orgs` was loaded for the current user (false while loading or after an error) */
  orgsReady: boolean
  /** true until the first session (and its profile) is known */
  loading: boolean
  isAnonymous: boolean
  role: Role | null
  /**
   * True when the signed-in user needs no citizen onboarding: organisations / admins, demo accounts,
   * and citizens whose profile.onboarded_at is set (complete_onboarding RPC). False while signed out.
   */
  isOnboarded: boolean
  /** why the current user's profile could not be loaded (null = fine / loading) */
  profileError: string | null
  /** the page was opened from a password-reset email: show "set a new password" */
  passwordRecovery: boolean
  retryProfile: () => Promise<void>
  refreshProfile: () => Promise<void>
  signInAnonymously: () => Promise<void>
  signInWithPassword: (email: string, password: string) => Promise<void>
  /** Magic-link token_hash from demo-login / phone-session → session. Returns the signed-in user id. */
  signInWithTokenHash: (tokenHash: string, type?: EmailOtpType) => Promise<string>
  signUp: (email: string, password: string, role: Exclude<Role, 'admin'>, displayName: string) =>
    Promise<{ needsConfirmation: boolean; userExists: boolean }>
  /** Guest → permanent account on the SAME user id (reports stay theirs). May need email confirmation. */
  upgradeGuest: (email: string, password: string, role: Exclude<Role, 'admin'>, name: string) => Promise<void>
  resetPassword: (email: string) => Promise<void>
  updatePassword: (password: string) => Promise<void>
  signOut: () => Promise<void>
}

const Ctx = createContext<AuthCtx | null>(null)

/** Where email links (confirm signup, reset password) send the user. */
export function authRedirectUrl(): string {
  return `${window.location.origin}/app/login`
}

/**
 * Read at module load, before supabase-js finishes parsing (and clearing) the URL hash: the PASSWORD_RECOVERY event is
 * emitted during client start-up and can fire before AuthProvider subscribes, which would hide "set a new password".
 */
const OPENED_FOR_RECOVERY = (() => {
  try { return /(^|[#&])type=recovery(&|$)/.test(window.location.hash) } catch { return false }
})()

const PROFILE_TRIES = 4
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function errMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e && typeof (e as { message: unknown }).message === 'string') {
    return (e as { message: string }).message || 'unknown'
  }
  return String(e ?? 'unknown')
}

/** Remove supabase-js session keys from storage (last resort when signOut itself throws). */
function wipeStoredSession() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k && k.startsWith('sb-') && k.endsWith('-auth-token')) localStorage.removeItem(k)
    }
  } catch { /* storage unavailable */ }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [orgs, setOrgs] = useState<Organization[]>([])
  const [orgsReady, setOrgsReady] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [passwordRecovery, setPasswordRecovery] = useState(OPENED_FOR_RECOVERY)
  /** user id whose profile is loaded / loading; a newer load wins (generation counter) */
  const loadedUid = useRef<string | null>(null)
  const gen = useRef(0)
  const lastSessionUid = useRef<string | null | undefined>(undefined)
  /** the profile load for the current user, so the first `loading` waits for it whichever path started it */
  const inflight = useRef<{ uid: string | null; p: Promise<void> } | null>(null)

  const loadProfile = useCallback(async (uid: string | null) => {
    const my = ++gen.current
    loadedUid.current = uid
    if (!uid) {
      setProfile(null); setOrgs([]); setOrgsReady(false); setProfileError(null)
      return
    }
    setProfileError(null)
    let lastError: string | null = null
    let row: Profile | null = null
    // the profile row is created by a DB trigger at signup; retry briefly in case it is not visible yet
    for (let i = 0; i < PROFILE_TRIES; i++) {
      const { data, error } = await supabase.from('profiles').select('*').eq('id', uid).maybeSingle()
      if (my !== gen.current) return
      if (data) { row = data as Profile; break }
      lastError = error ? errMessage(error) : 'profile_missing'
      await sleep(350 * (i + 1))
      if (my !== gen.current) return
    }
    if (!row) {
      // a failed REFRESH keeps the profile we already have for this user (polling must not log anyone out)
      setProfile((prev) => (prev && prev.id === uid ? prev : null))
      setProfileError(lastError ?? 'profile_missing')
      return
    }
    setProfile(row)
    const { data: o, error: oe } = await supabase.from('org_directory').select('*').eq('owner_id', uid)
    if (my !== gen.current) return
    if (!oe) setOrgs((o as Organization[] | null) ?? [])
    setOrgsReady((was) => !oe || was)
  }, [])

  /** React to a (possibly) new session: reload only when the USER changed (not on token refresh). */
  const applySession = useCallback((s: Session | null): Promise<void> => {
    setSession(s)
    const uid = s?.user.id ?? null
    const prev = lastSessionUid.current
    lastSessionUid.current = uid
    if (prev === uid) return inflight.current?.uid === uid ? inflight.current.p : Promise.resolve()
    if (prev !== undefined) {
      // a different person on this device: drop everything of the previous user right away
      setProfile(null); setOrgs([]); setOrgsReady(false); setProfileError(null)
      if (prev) clearProgress()
    }
    const p = loadProfile(uid)
    inflight.current = { uid, p }
    return p
  }, [loadProfile])

  useEffect(() => {
    let mounted = true
    void supabase.auth.getSession().then(async ({ data }) => {
      if (!mounted) return
      await applySession(data.session)
      if (mounted) setLoading(false)
    }).catch(() => { if (mounted) setLoading(false) })
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === 'PASSWORD_RECOVERY') setPasswordRecovery(true)
      if (event === 'SIGNED_OUT') setPasswordRecovery(false)
      // defer DB calls out of the auth callback (supabase-js recommendation)
      setTimeout(() => { if (mounted) void applySession(s) }, 0)
    })
    return () => { mounted = false; sub.subscription.unsubscribe() }
  }, [applySession])

  const value = useMemo<AuthCtx>(() => ({
    session,
    user: session?.user ?? null,
    profile,
    orgs,
    orgsReady,
    loading,
    isAnonymous: Boolean(session?.user?.is_anonymous),
    role: profile && session && profile.id === session.user.id ? profile.role : null,
    isOnboarded: isProfileOnboarded(profile),
    profileError,
    passwordRecovery,
    async retryProfile() {
      const { data } = await supabase.auth.getSession()
      await loadProfile(data.session?.user.id ?? null)
    },
    // read the live session (not this render's): callers may refresh right after signing in
    async refreshProfile() {
      const { data } = await supabase.auth.getSession()
      const uid = data.session?.user.id ?? null
      lastSessionUid.current = uid
      await loadProfile(uid)
    },
    async signInAnonymously() {
      const { error } = await supabase.auth.signInAnonymously({ options: { data: { role: 'citizen' } } })
      if (error) throw error
    },
    async signInWithPassword(email, password) {
      const { error } = await supabase.auth.signInWithPassword({ email, password })
      if (error) throw error
    },
    async signInWithTokenHash(tokenHash, type = 'magiclink') {
      let { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type })
      // older / newer Auth servers name the same link 'email'
      if (error && type === 'magiclink' && /type|invalid.*otp.*type/i.test(error.message)) {
        ;({ data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'email' }))
      }
      if (error) throw error
      const uid = data.session?.user.id ?? data.user?.id
      if (!uid) throw new Error('no_session')
      return uid
    },
    async signUp(email, password, role, displayName) {
      const { data, error } = await supabase.auth.signUp({
        email, password, options: { data: { role, display_name: displayName }, emailRedirectTo: authRedirectUrl() },
      })
      if (error) {
        const code = (error as { code?: string }).code
        if (code === 'user_already_exists' || code === 'email_exists' || /already registered|already exists/i.test(error.message)) {
          return { needsConfirmation: false, userExists: true }
        }
        throw error
      }
      // with email confirmation on, an existing address comes back as a user with no identities (no error)
      const userExists = Boolean(data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0)
      return { needsConfirmation: !data.session && !userExists, userExists }
    },
    async upgradeGuest(email, password, role, name) {
      const { data: cur } = await supabase.auth.getSession()
      if (!cur.session?.user.is_anonymous) throw new Error('not_a_guest')
      const uid = cur.session.user.id
      const cleanName = name.trim()
      const attrs = { email, data: cleanName ? { display_name: cleanName, role } : { role } }
      // one call when the project allows it; otherwise the email first (the password follows once it is confirmed)
      let { error } = await supabase.auth.updateUser({ ...attrs, password }, { emailRedirectTo: authRedirectUrl() })
      if (error && /password/i.test(error.message)) {
        ;({ error } = await supabase.auth.updateUser(attrs, { emailRedirectTo: authRedirectUrl() }))
      }
      if (error) throw error
      // own profile name (client-writable); the role needs a non-anonymous session (set_my_role)
      if (cleanName) {
        await supabase.from('profiles').update({ display_name: cleanName }).eq('id', uid).then(() => undefined, () => undefined)
      }
      if (role === 'ngo' || role === 'responder') {
        const { data: fresh } = await supabase.auth.refreshSession()
        if (fresh.session && !fresh.session.user.is_anonymous) {
          await supabase.rpc('set_my_role', { p_role: role }).then(() => undefined, () => undefined)
        }
      }
      await loadProfile(uid)
    },
    async resetPassword(email) {
      const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: authRedirectUrl() })
      if (error) throw error
    },
    async updatePassword(password) {
      const { error } = await supabase.auth.updateUser({ password })
      if (error) throw error
      setPasswordRecovery(false)
    },
    async signOut() {
      await unregisterPushToken()
      clearProgress()
      try {
        // local: only this device; a shared demo account stays signed in for every other judge
        await supabase.auth.signOut({ scope: 'local' })
      } catch {
        wipeStoredSession()
      }
      lastSessionUid.current = null
      gen.current++
      loadedUid.current = null
      setSession(null)
      setProfile(null)
      setOrgs([])
      setOrgsReady(false)
      setProfileError(null)
      setPasswordRecovery(false)
    },
  }), [session, profile, orgs, orgsReady, loading, profileError, passwordRecovery, loadProfile])

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useAuth(): AuthCtx {
  const v = useContext(Ctx)
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>')
  return v
}

/** See AuthCtx.isOnboarded. `select('*')` already returns home_area / onboarded_at once the 1b migration is live. */
export function isProfileOnboarded(profile: Profile | null | undefined): boolean {
  if (!profile) return false
  return profile.role !== 'citizen' || Boolean(profile.onboarded_at) || profile.is_demo
}

/**
 * Where a user lands after login, by role (app-router path, docs/CONTRACT-PUKAAR.md §6.1):
 * citizen → /home; ngo / responder → /dashboard (no org yet → /org/register, none approved → /org/pending; only when
 * `orgs` is given); command → /command; admin → /admin.
 */
export function homeFor(role: Role | null | undefined, orgs?: Organization[]): string {
  if (role === 'ngo' || role === 'responder') {
    if (orgs) {
      if (orgs.length === 0) return '/org/register'
      if (!orgs.some((o) => o.approved !== false)) return '/org/pending'
    }
    return '/dashboard'
  }
  if (role === 'admin') return '/admin'
  if (role === 'command') return '/command'
  return '/home'
}
