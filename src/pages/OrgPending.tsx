// /app/org/pending — organisation registered, waiting for an admin (docs/CONTRACT-PUKAAR.md §6.1, §11 W1). Owner: W1.
// Calm status screen: what is pending, that it checks by itself (every 15 s), and where to go once approved.
// No organisation yet → a button to register one. Approved → straight on to the dashboard.
import clsx from 'clsx'
import { BadgeCheck, Building2, Hourglass, LayoutDashboard, LogOut, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ORG_TYPE_META } from '../components/auth/meta'
import { ErrorBanner, Notice } from '../components/auth/parts'
import { AppHeader } from '../components/layout/AppHeader'
import { Button, Spinner } from '../components/ui'
import { useAuth } from '../hooks/useAuth'
import { useI18n } from '../lib/i18n'
import type { Organization } from '../lib/types'

const POLL_MS = 15_000
const isApproved = (o: Organization) => o.approved !== false

export default function OrgPending() {
  const { t } = useI18n()
  const { orgs, orgsReady, refreshProfile, signOut } = useAuth()
  const nav = useNavigate()
  const [checking, setChecking] = useState(false)
  const anyApproved = orgs.some(isApproved)
  const pendingOrgs = orgs.filter((o) => !isApproved(o))
  // the organisation list could not be read (server paused / offline): after a moment show a retry, not a spinner
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (orgsReady) { setSlow(false); return }
    const id = setTimeout(() => setSlow(true), 6000)
    return () => clearTimeout(id)
  }, [orgsReady])

  // organizations are not in the realtime publication: poll while something is pending
  useEffect(() => {
    if (anyApproved || orgs.length === 0) return
    const id = setInterval(() => { void refreshProfile() }, POLL_MS)
    return () => clearInterval(id)
  }, [anyApproved, orgs.length, refreshProfile])

  // approved while waiting: a short "Approved!" moment, then the dashboard
  useEffect(() => {
    if (!anyApproved) return
    try { navigator.vibrate?.([80, 60, 80]) } catch { /* unsupported */ }
    const id = setTimeout(() => nav('/dashboard', { replace: true }), 1800)
    return () => clearTimeout(id)
  }, [anyApproved, nav])

  async function checkNow() {
    setChecking(true)
    try { await refreshProfile() } finally { setChecking(false) }
  }

  if (!orgsReady && orgs.length === 0) {
    return (
      <div className="min-h-full bg-bg">
        <AppHeader />
        {slow ? (
          <main className="mx-auto max-w-xl px-4 py-10">
            <ErrorBanner error="auth.err_unavailable" onRetry={() => { void checkNow() }} />
          </main>
        ) : (
          <div className="flex justify-center py-16 text-brand-700"><Spinner className="size-10" /></div>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-full bg-bg">
      <AppHeader />
      <main className="mx-auto max-w-xl space-y-4 px-4 py-6 pb-[max(2rem,env(safe-area-inset-bottom))]">
        {orgs.length === 0 ? (
          <section className="flex flex-col items-center gap-3 rounded-3xl bg-card p-6 text-center shadow-card ring-1 ring-line">
            <span className="inline-flex size-20 items-center justify-center rounded-full bg-slate-100 text-slate-600">
              <Building2 className="size-10" />
            </span>
            <p className="text-lg font-bold text-ink">{t('auth.pendingNoOrg')}</p>
            <Button size="lg" icon={Plus} onClick={() => nav('/org/register')}>{t('auth.orgTitle')}</Button>
          </section>
        ) : (
          <section className={clsx(
            'flex flex-col items-center gap-2 rounded-3xl p-6 text-center ring-1',
            anyApproved ? 'bg-safe-soft ring-green-200' : 'bg-amber-50 ring-amber-200',
          )} aria-live="polite">
            <span className={clsx('inline-flex size-24 items-center justify-center rounded-full text-white shadow-lg',
              anyApproved ? 'bg-safe' : 'bg-amber-500')}>
              {anyApproved ? <BadgeCheck className="size-12" /> : <Hourglass className="size-12 motion-safe:animate-pulse" />}
            </span>
            <h1 className="mt-2 text-2xl font-black text-ink">{anyApproved ? t('auth.pendingApprovedTitle') : t('auth.pendingTitle')}</h1>
            <p className="max-w-sm text-base text-slate-700">{anyApproved ? t('auth.pendingApprovedBody') : t('auth.pendingBody')}</p>
            {!anyApproved && (
              <p className="inline-flex items-center gap-2 text-sm font-semibold text-amber-800">
                <RefreshCw className="size-4" /> {t('auth.pendingChecking')}
              </p>
            )}
          </section>
        )}

        {pendingOrgs.length > 0 && (
          <ul className="space-y-2">
            {pendingOrgs.map((o) => {
              const m = ORG_TYPE_META[o.org_type]
              const Icon = m?.icon ?? Building2
              return (
                <li key={o.id} className="flex items-center gap-3 rounded-3xl bg-card p-3 shadow-card ring-1 ring-line">
                  <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl text-white" style={{ background: m?.color ?? '#475569' }}>
                    <Icon className="size-6" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-bold">{o.name}</div>
                    <div className="text-sm text-muted">{t(`auth.orgType_${o.org_type}`)}</div>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2.5 py-1 text-sm font-bold text-amber-800">
                    <Hourglass className="size-4" /> {t('auth.pending')}
                  </span>
                </li>
              )
            })}
          </ul>
        )}

        <div className="grid gap-2">
          {anyApproved ? (
            <Button size="lg" icon={LayoutDashboard} onClick={() => nav('/dashboard', { replace: true })}>{t('auth.goDashboard')}</Button>
          ) : orgs.length > 0 && (
            <Button size="lg" variant="secondary" icon={RefreshCw} loading={checking} onClick={() => { void checkNow() }}>{t('auth.checkNow')}</Button>
          )}
          <div className="grid grid-cols-2 gap-2">
            <Button variant="secondary" icon={Plus} onClick={() => nav('/org/register')}>{t('auth.registerAnother')}</Button>
            <Button variant="secondary" icon={LogOut} onClick={() => { void signOut().then(() => nav('/login', { replace: true })) }}>
              {t('auth.signOut')}
            </Button>
          </div>
        </div>

        <Notice tone="info">{t('auth.pendingDemo')}</Notice>
      </main>
    </div>
  )
}
