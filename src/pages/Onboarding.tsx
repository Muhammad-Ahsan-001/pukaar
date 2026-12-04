// Citizen voice onboarding (docs/CONTRACT-PUKAAR.md §6.1, §11 W1; spec 6). Owner: W1.
// 1 language → 2 phone (big keypad or BY VOICE, +92 normalised) → 3 mock SMS (phone-session: the code pastes itself;
// same number = same account) → 4 name + area by voice → 5 location → 6 notifications → 7 done → /home.
// A returning number skips straight to "Welcome back". No session is needed to start; progress survives a reload
// (sessionStorage, cleared on sign-out / user change).
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { LanguageStep } from '../components/onboarding/LanguageStep'
import '../components/onboarding/onboarding.css'
import { DoneStep, LocationStep, NotifyStep } from '../components/onboarding/PermissionSteps'
import { PhoneStep } from '../components/onboarding/PhoneStep'
import { ProfileStep } from '../components/onboarding/ProfileStep'
import {
  clearProgress, EMPTY_PROGRESS, isValidPhone, loadProgress, markOnboardingSeen, ONB_STEPS, saveProgress, stepIndex,
  type OnbProgress, type OnbStep, type ProfileDraft,
} from '../components/onboarding/progress'
import { OnbShell } from '../components/onboarding/Shell'
import { SmsStep, type SmsVerified } from '../components/onboarding/SmsStep'
import { Spinner } from '../components/ui'
import { homeFor, isProfileOnboarded, useAuth } from '../hooks/useAuth'
import { loadNamespaces } from '../lib/i18n'
import { stopVoice } from '../lib/voice/player'

/** Steps that need a signed-in user (the SMS step signs in). */
const NEEDS_SESSION = stepIndex('profile')
/** Internal address of phone-only accounts (phone-session); any other email = an email + password account. */
const PHONE_EMAIL_SUFFIX = '@phone.awaaz.demo'

export default function Onboarding() {
  const { session, profile, loading, isOnboarded, isAnonymous, orgs, orgsReady } = useAuth()
  const nav = useNavigate()
  const [resumed] = useState(() => loadProgress())
  const [p, setP] = useState<OnbProgress>(() => resumed ?? EMPTY_PROGRESS)
  const [open, setOpen] = useState(false)
  const [returning, setReturning] = useState(false)
  const uid = session?.user.id ?? null
  // signed up with email + password: already identified, so no phone / SMS steps (the phone sign-in would open a
  // different, phone-only account and leave this one behind)
  const email = session?.user.email?.toLowerCase() ?? ''
  const emailAccount = Boolean(uid && !isAnonymous && email && !email.endsWith(PHONE_EMAIL_SUFFIX))
  const profileRef = useRef(profile)
  useEffect(() => { profileRef.current = profile }, [profile])

  useEffect(() => { saveProgress(p) }, [p])
  // error messages (auth.*) are a lazy namespace: have them ready before the first failure
  useEffect(() => { void loadNamespaces('auth').catch(() => undefined) }, [])
  useEffect(() => () => stopVoice(), [])
  // RequireAuth redirects a not-yet-onboarded citizen here only once
  useEffect(() => { if (uid) markOnboardingSeen(uid) }, [uid])

  // One-time gate once auth has settled: organisations / admins have no citizen onboarding, an already onboarded
  // citizen who did not start a flow in this tab goes home, and a verified number that never finished resumes at
  // the profile step.
  useEffect(() => {
    if (open || loading) return
    if (uid && (!profile || profile.id !== uid)) {
      const id = setTimeout(() => setOpen(true), 2500) // profile slow / unreadable: never block the flow
      return () => clearTimeout(id)
    }
    if (uid && profile) {
      if (profile.role !== 'citizen') { clearProgress(); nav(homeFor(profile.role, orgsReady ? orgs : undefined), { replace: true }); return }
      if (isOnboarded && !resumed) { nav('/home', { replace: true }); return }
    }
    setP((prev) => {
      let step = prev.step
      if (!uid && stepIndex(step) >= NEEDS_SESSION) step = 'sms'
      if (step === 'sms' && !isValidPhone(prev.phone)) step = 'phone'
      // signed in with a verified number but no name yet (e.g. the app was closed after the code)
      if (!resumed && uid && profile && !isAnonymous && profile.phone && !profile.onboarded_at) step = 'profile'
      // email account: never the phone / SMS steps
      if (emailAccount && (step === 'phone' || step === 'sms')) step = 'profile'
      return step === prev.step ? prev : { ...prev, step, saved: uid ? prev.saved : false }
    })
    setOpen(true)
  }, [open, loading, uid, profile, isOnboarded, isAnonymous, resumed, nav, orgs, orgsReady, emailAccount])

  const go = useCallback((step: OnbStep) => {
    stopVoice()
    setP((prev) => ({ ...prev, step }))
    try { window.scrollTo({ top: 0 }) } catch { /* old browsers */ }
  }, [])

  const back = useCallback(() => {
    const i = stepIndex(p.step)
    if (i <= 0) { stopVoice(); nav('/login'); return }
    // the number is already verified: from the profile go back to the number itself (email accounts: to the language)
    go(p.step === 'profile' ? (emailAccount ? 'language' : 'phone') : ONB_STEPS[i - 1])
  }, [p.step, go, nav, emailAccount])

  const setPhone = useCallback((phone: string) => setP((prev) => ({ ...prev, phone })), [])

  // same number, same account: an account that already finished onboarding goes straight to "welcome back"
  const onVerified = useCallback((r: SmsVerified) => {
    markOnboardingSeen(r.uid)
    const own = profileRef.current && profileRef.current.id === r.uid ? profileRef.current : null
    if (!r.isNew && own && isProfileOnboarded(own)) {
      setReturning(true)
      go('done')
      return
    }
    go('profile')
  }, [go])

  const onSaved = useCallback((draft: ProfileDraft) => {
    stopVoice()
    setP((prev) => ({ ...prev, draft, saved: true, step: 'location' }))
  }, [])

  const finish = useCallback(() => {
    stopVoice()
    clearProgress()
    nav('/home', { replace: true, state: { firstRun: true } })
  }, [nav])

  if (!open) {
    return <div className="flex h-full items-center justify-center text-brand-700"><Spinner className="size-10" /></div>
  }

  return (
    <OnbShell step={p.step} onBack={back}>
      {p.step === 'language' && <LanguageStep onNext={() => go(emailAccount ? 'profile' : 'phone')} />}
      {p.step === 'phone' && <PhoneStep phone={p.phone} onChange={setPhone} onNext={() => go('sms')} />}
      {p.step === 'sms' && <SmsStep phone={p.phone} onVerified={onVerified} onChangeNumber={() => go('phone')} />}
      {p.step === 'profile' && <ProfileStep phone={p.phone} initialDraft={p.saved ? p.draft : null} onSaved={onSaved} />}
      {p.step === 'location' && <LocationStep onNext={() => go('notify')} />}
      {p.step === 'notify' && <NotifyStep onNext={() => go('done')} />}
      {p.step === 'done' && <DoneStep onFinish={finish} returning={returning} />}
    </OnbShell>
  )
}
