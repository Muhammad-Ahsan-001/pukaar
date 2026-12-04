// /app/login (docs/CONTRACT-PUKAAR.md §6.1, §11 W1; spec 6). Owner: W1.
// Order on the screen, for the people who use it most:
//   1. citizens: one big button → voice onboarding with the mobile number (no email, no password), or try as a guest;
//   2. judges: Quick Access, 9 one-tap demo roles;
//   3. responders / organisations: email sign-in (+ forgot password) and sign-up (existing email → "account exists";
//      a guest keeps the same account id when adding an email).
// After sign-in the user goes to `from` (path + query) if it was set, else to homeFor(role, orgs) — once their OWN
// profile is loaded. The page opened from a reset-password email shows "set a new password".
import clsx from 'clsx'
import {
  ArrowRight, Building2, ChevronDown, Eye, EyeOff, KeyRound, LogIn, Mail, Smartphone, User, UserPlus, UserRound,
} from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { SIGNUP_ROLES } from '../components/auth/meta'
import { ErrorBanner, Notice, RoleCard, TextField } from '../components/auth/parts'
import { QuickAccessGrid } from '../components/auth/QuickAccess'
import { Logo } from '../components/brand'
import { AppHeader } from '../components/layout/AppHeader'
import { markOnboardingSeen } from '../components/onboarding/progress'
import { Button } from '../components/ui'
import { homeFor, useAuth } from '../hooks/useAuth'
import { useI18n } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import type { Role } from '../lib/types'

type Tab = 'signin' | 'signup'
type SignupRole = Exclude<Role, 'admin' | 'command'>
/** After auth succeeds we wait for the NEW user's profile (so role-guarded routes see the right role). */
interface Pending { uid: string | null; target: 'home' | 'from' | 'signup'; fallbackRole: Role }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function parseRole(v: string | null): SignupRole | null {
  return v === 'citizen' || v === 'ngo' || v === 'responder' ? v : null
}

/** Only in-app paths, never back to the auth pages. */
function safeFrom(v: unknown): string | null {
  if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//')) return null
  if (/^\/(login|onboarding)(\/|\?|$)/.test(v)) return null
  return v
}

async function currentUid(): Promise<string | null> {
  const { data } = await supabase.auth.getSession()
  return data.session?.user.id ?? null
}

export default function Login() {
  const { t, lang } = useI18n()
  // Nastaliq needs room: never squeeze Urdu lines
  const tight = lang === 'ur' ? 'leading-[1.8]' : 'leading-tight'
  const {
    session, profile, isAnonymous, role, isOnboarded, orgs, orgsReady, passwordRecovery,
    signInAnonymously, signInWithPassword, signUp, upgradeGuest, resetPassword, updatePassword,
  } = useAuth()
  const nav = useNavigate()
  const loc = useLocation()
  const [params] = useSearchParams()
  const from = safeFrom((loc.state as { from?: string } | null)?.from)

  const wantsSignup = params.get('tab') === 'signup'
  const [orgOpen, setOrgOpen] = useState(wantsSignup || params.has('role') || params.get('org') === '1')
  const [tab, setTab] = useState<Tab>(wantsSignup ? 'signup' : 'signin')
  const [signupRole, setSignupRole] = useState<SignupRole | null>(parseRole(params.get('role')))
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [busy, setBusy] = useState<string | null>(null) // 'signin' | 'signup' | 'guest' | 'reset' | 'newpw'
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)

  const ownProfile = profile && session && profile.id === session.user.id ? profile : null
  const home = homeFor(role, orgsReady ? orgs : undefined)

  // Navigate once the signed-in user's own profile (and orgs) are loaded; fall back to the known role after 6 s.
  useEffect(() => {
    if (!pending) return
    const go = (r: Role, knownOrgs?: typeof orgs) => {
      setPending(null)
      setBusy(null)
      window.scrollTo(0, 0)
      // a new citizen account gets the voice onboarding (name + area) first; an organisation registers its org
      if (pending.target === 'signup') nav(r === 'ngo' || r === 'responder' ? '/org/register' : '/onboarding', { replace: true })
      else if (pending.target === 'from' && from) nav(from, { replace: true })
      else nav(homeFor(r, knownOrgs), { replace: true })
    }
    const uid = pending.uid ?? session?.user.id
    if (uid && profile && profile.id === uid && (orgsReady || (profile.role !== 'ngo' && profile.role !== 'responder'))) {
      go(profile.role, orgsReady ? orgs : undefined)
      return
    }
    const id = setTimeout(() => go(pending.fallbackRole), 6000)
    return () => clearTimeout(id)
  }, [pending, session, profile, orgs, orgsReady, nav, from])

  function clearMessages() {
    setError(null)
    setNotice(null)
  }

  function switchTab(next: Tab) {
    setTab(next)
    clearMessages()
  }

  async function onSignIn(e: FormEvent) {
    e.preventDefault()
    clearMessages()
    if (!EMAIL_RE.test(email.trim())) { setError('auth.needEmail'); return }
    if (password.length < 6) { setError('auth.needPassword'); return }
    setBusy('signin')
    try {
      await signInWithPassword(email.trim(), password)
      setPending({ uid: await currentUid(), target: from ? 'from' : 'home', fallbackRole: 'citizen' })
    } catch (err) {
      setError(err)
      setBusy(null)
    }
  }

  async function onForgot() {
    clearMessages()
    if (!EMAIL_RE.test(email.trim())) { setError('auth.needEmail'); return }
    setBusy('reset')
    try {
      await resetPassword(email.trim())
      setNotice('auth.resetSent')
    } catch (err) {
      setError(err)
    } finally {
      setBusy(null)
    }
  }

  async function onSignUp(e: FormEvent) {
    e.preventDefault()
    clearMessages()
    if (!signupRole) { setError('auth.needRole'); return }
    if (name.trim().length < 2) { setError('auth.needName'); return }
    if (!EMAIL_RE.test(email.trim())) { setError('auth.needEmail'); return }
    if (password.length < 6) { setError('auth.needPassword'); return }
    setBusy('signup')
    const cleanEmail = email.trim()
    try {
      if (isAnonymous) {
        // a guest keeps the same account (and its reports): add the email to it
        await upgradeGuest(cleanEmail, password, signupRole, name.trim())
        const { data } = await supabase.auth.getUser()
        if (data.user?.email?.toLowerCase() === cleanEmail.toLowerCase()) {
          setPending({ uid: data.user.id, target: 'signup', fallbackRole: signupRole })
        } else {
          setNotice('auth.upgradeSent')
          setBusy(null)
        }
        return
      }
      const r = await signUp(cleanEmail, password, signupRole, name.trim())
      if (r.userExists) {
        setError('auth.err_userExists')
        setTab('signin')
        setBusy(null)
        return
      }
      if (r.needsConfirmation) {
        setNotice('auth.checkEmail')
        setTab('signin')
        setBusy(null)
        return
      }
      const uid = await currentUid()
      if (uid) await supabase.from('profiles').update({ display_name: name.trim() }).eq('id', uid).then(() => undefined, () => undefined)
      setPending({ uid, target: 'signup', fallbackRole: signupRole })
    } catch (err) {
      setError(err)
      setBusy(null)
    }
  }

  async function onNewPassword(e: FormEvent) {
    e.preventDefault()
    clearMessages()
    if (newPassword.length < 6) { setError('auth.needPassword'); return }
    setBusy('newpw')
    try {
      await updatePassword(newPassword)
      setNotice('auth.passwordSaved')
      setPending({ uid: await currentUid(), target: 'home', fallbackRole: role ?? 'citizen' })
    } catch (err) {
      setError(err)
      setBusy(null)
    }
  }

  // citizens: mobile number + voice (onboarding signs in after the mock SMS); already set up → home
  function onPhoneStart() {
    clearMessages()
    if (session && !isAnonymous && isOnboarded) { nav(home); return }
    nav('/onboarding')
  }

  // guest: no number, no email. Signed-in users go to their home instead (never a second account).
  async function onGuest() {
    clearMessages()
    if (session) { nav(isOnboarded || isAnonymous ? home : '/onboarding'); return }
    setBusy('guest')
    try {
      await signInAnonymously()
      const uid = await currentUid()
      if (uid) markOnboardingSeen(uid) // a guest is not pulled into onboarding
      setPending({ uid, target: 'home', fallbackRole: 'citizen' })
    } catch (err) {
      setError(err)
      setBusy(null)
    }
  }

  const working = busy !== null || pending !== null
  const signedInLabel = ownProfile?.display_name || session?.user.email || ''

  const pwToggle = (
    <button type="button" onClick={() => setShowPw((v) => !v)} aria-label={showPw ? t('auth.hidePassword') : t('auth.showPassword')}
      className="inline-flex size-12 items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100">
      {showPw ? <EyeOff className="size-5" /> : <Eye className="size-5" />}
    </button>
  )

  return (
    <div className="min-h-full bg-bg">
      <AppHeader />
      <main className="mx-auto max-w-xl space-y-5 px-4 py-5 pb-[max(2rem,env(safe-area-inset-bottom))]">
        {passwordRecovery && (
          <section className="rounded-3xl bg-card p-4 shadow-card ring-1 ring-line">
            <h1 className="mb-3 flex items-center gap-2 text-xl font-black"><KeyRound className="size-6 text-brand-700" />{t('auth.resetTitle')}</h1>
            <form onSubmit={onNewPassword} className="space-y-3" noValidate>
              <TextField id="new-password" icon={KeyRound} label={t('auth.newPassword')} type={showPw ? 'text' : 'password'}
                autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} ltr
                hint={t('auth.passwordHint')} trailing={pwToggle} />
              <Button type="submit" size="lg" icon={KeyRound} loading={busy === 'newpw'} disabled={working} className="w-full">
                {t('auth.savePassword')}
              </Button>
            </form>
          </section>
        )}

        {session && !isAnonymous && !pending && !passwordRecovery && ownProfile && (
          <Notice tone="success" icon={UserRound}>
            <div className="font-semibold">{t('auth.signedInAs', { name: signedInLabel })}</div>
            <Button size="sm" className="mt-2" icon={ArrowRight} onClick={() => nav(home)}>{t('auth.continue')}</Button>
          </Notice>
        )}

        {/* hero */}
        <section className="flex items-center gap-3 px-1">
          <Logo size={52} />
          <div className="min-w-0">
            <h1 className={clsx('text-2xl font-black text-ink', tight)}>{t('auth.loginTitle')}</h1>
            <p className="text-base text-muted">{t('auth.loginSub')}</p>
          </div>
        </section>

        {notice && <Notice tone="success">{t(notice)}</Notice>}
        {!orgOpen && <ErrorBanner error={error} onDismiss={() => setError(null)} />}

        {/* 1. citizens */}
        <section className="space-y-2">
          <button type="button" onClick={onPhoneStart} disabled={working}
            className="flex min-h-20 w-full items-center gap-3 rounded-3xl bg-brand-700 p-3 text-start text-white shadow-lg shadow-brand-700/25 transition active:scale-[0.98] disabled:opacity-60">
            <span className="inline-flex size-14 shrink-0 items-center justify-center rounded-2xl bg-white/15">
              <Smartphone className="size-8" />
            </span>
            <span className="min-w-0 flex-1">
              <span className={clsx('block text-xl font-black', tight)}>{t('auth.phoneStart')}</span>
              <span className="block text-sm text-white/85">{t('auth.phoneStartHint')}</span>
            </span>
            <ArrowRight className="size-7 shrink-0 rtl:-scale-x-100" />
          </button>
          <button type="button" onClick={() => { void onGuest() }} disabled={working}
            className="flex min-h-14 w-full items-center gap-3 rounded-3xl border-2 border-brand-200 bg-card px-3 py-2 text-start transition active:scale-[0.98] disabled:opacity-60">
            <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700">
              {busy === 'guest' ? <span className="size-5 animate-spin rounded-full border-2 border-brand-700 border-t-transparent" /> : <UserRound className="size-5" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-base font-bold text-ink">{t('auth.continueAnon')}</span>
              <span className="block text-sm text-muted">{t('auth.continueAnonHint')}</span>
            </span>
          </button>
        </section>

        {/* 2. judges */}
        {/* SPA navigation keeps the window scroll: a tile tapped low on the page would open home scrolled down */}
        <QuickAccessGrid variant="login" onDone={(h) => { window.scrollTo(0, 0); nav(h, { replace: true }) }} />

        {/* 3. responders & organisations */}
        <section className="rounded-3xl bg-card shadow-card ring-1 ring-line">
          <button type="button" onClick={() => { setOrgOpen((v) => !v); clearMessages() }} aria-expanded={orgOpen}
            className="flex min-h-16 w-full items-center gap-3 p-4 text-start">
            <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-700">
              <Building2 className="size-6" />
            </span>
            <span className="min-w-0 flex-1">
              <span className={clsx('block text-lg font-bold', tight)}>{t('auth.orgSectionTitle')}</span>
              <span className="block text-sm text-muted">{t('auth.orgSectionHint')}</span>
            </span>
            <ChevronDown className={clsx('size-6 shrink-0 text-slate-500 transition', orgOpen && 'rotate-180')} />
          </button>

          {orgOpen && (
            <div className="px-4 pb-4">
              <div role="tablist" className="grid grid-cols-2 gap-1 rounded-2xl bg-slate-100 p-1">
                {([['signin', LogIn, 'auth.signInTab'], ['signup', UserPlus, 'auth.signUpTab']] as const).map(([id, Icon, key]) => (
                  <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => switchTab(id)}
                    className={clsx(
                      'inline-flex min-h-12 items-center justify-center gap-2 rounded-xl font-bold transition',
                      tab === id ? 'bg-white text-brand-700 shadow' : 'text-slate-600 hover:text-ink',
                    )}>
                    <Icon className="size-5" /> {t(key)}
                  </button>
                ))}
              </div>

              <ErrorBanner error={error} onDismiss={() => setError(null)} className="mt-4" />

              {tab === 'signin' ? (
                <form onSubmit={onSignIn} className="mt-4 space-y-4" noValidate>
                  <TextField id="login-email" icon={Mail} label={t('auth.email')} type="email" inputMode="email" autoComplete="username"
                    value={email} onChange={(e) => setEmail(e.target.value)} ltr placeholder="name@example.com" />
                  <TextField id="login-password" icon={KeyRound} label={t('auth.password')} type={showPw ? 'text' : 'password'}
                    autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} ltr trailing={pwToggle} />
                  <Button type="submit" size="lg" icon={LogIn} loading={busy === 'signin'} disabled={working} className="w-full">
                    {busy === 'signin' || pending ? t('auth.signingIn') : t('auth.signInBtn')}
                  </Button>
                  <div className="flex justify-center">
                    <button type="button" onClick={() => { void onForgot() }} disabled={working}
                      className="inline-flex min-h-11 items-center rounded-full px-3 text-sm font-semibold text-brand-700 hover:bg-brand-50 disabled:opacity-60">
                      {busy === 'reset' ? t('auth.signingIn') : t('auth.forgotPassword')}
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={onSignUp} className="mt-4 space-y-4" noValidate>
                  <div>
                    <div className="mb-2 font-bold">{t('auth.whoAreYou')}</div>
                    <div className="space-y-2">
                      {SIGNUP_ROLES.map((r) => (
                        <RoleCard key={r} role={r} compact selected={signupRole === r} onClick={() => setSignupRole(r)} disabled={working} />
                      ))}
                    </div>
                  </div>
                  {isAnonymous && <p className="text-sm text-muted">{t('auth.guestUpgradeNote')}</p>}
                  <TextField id="signup-name" icon={User} label={t('auth.name')} autoComplete="name" value={name}
                    onChange={(e) => setName(e.target.value)} placeholder={t('auth.namePh')} />
                  <TextField id="signup-email" icon={Mail} label={t('auth.email')} type="email" inputMode="email" autoComplete="email"
                    value={email} onChange={(e) => setEmail(e.target.value)} ltr placeholder="name@example.com" />
                  <TextField id="signup-password" icon={KeyRound} label={t('auth.password')} type={showPw ? 'text' : 'password'}
                    autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} ltr
                    hint={t('auth.passwordHint')} trailing={pwToggle} />
                  <Button type="submit" size="lg" icon={UserPlus} loading={busy === 'signup'} disabled={working} className="w-full">
                    {busy === 'signup' || pending ? t('auth.signingIn') : t('auth.signUpBtn')}
                  </Button>
                </form>
              )}
            </div>
          )}
        </section>

      </main>
    </div>
  )
}
