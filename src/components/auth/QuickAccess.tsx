// Judge Quick Access: one tap per demo role (docs/CONTRACT-PUKAAR.md §6.3, §8.3, §12). Owner: W1.
// Tap → demo-login Edge Function (magic-link token_hash, no password in the bundle) → verifyOtp → home of that role.
// 'login'   : SPA navigation once the new account's own profile is loaded (role guards see the right role).
// 'website' : full page load into /app (the website router is a different router).
// 'menu'    : "Switch role" while signed in as a demo account; full page load so nothing of the previous role
//             (realtime channels, alarms, cached lists) survives. Never a global sign-out.
import clsx from 'clsx'
import { Check, ChevronRight, Loader2, MousePointerClick } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../../hooks/useAuth'
import { demoLogin } from '../../lib/api/auth'
import type { DemoKey, DemoLoginResponse } from '../../lib/contract'
import { deviceId, QUICK_TILES, type QuickTile } from '../../lib/demoAccounts'
import { useI18n } from '../../lib/i18n'
import { refreshPushTokenIfGranted, unregisterPushToken } from '../../lib/push'
import { supabase } from '../../lib/supabase'
import { friendlyError } from './errors'
import { ORG_TYPE_META, ROLE_META, type RoleMeta } from './meta'
import { ErrorBanner } from './parts'

type Mode = 'spa' | 'reload'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function tileMeta(tile: QuickTile): RoleMeta {
  return tile.orgType ? ORG_TYPE_META[tile.orgType] : ROLE_META[tile.role]
}

/** Seeded account email → its tile (the per-device judge citizen is "citizen"). */
const EMAIL_TO_KEY: Record<string, DemoKey> = {
  'rescue1122@awaaz.demo': 'rescue1122', 'fire@awaaz.demo': 'fire', 'police@awaaz.demo': 'police',
  'hospital@awaaz.demo': 'hospital', 'bloodbank@awaaz.demo': 'bloodbank', 'pharmacy@awaaz.demo': 'pharmacy',
  'foodbank@awaaz.demo': 'ngo', 'command@awaaz.demo': 'command',
}

export function currentDemoKey(email: string | null | undefined): DemoKey | null {
  const e = (email ?? '').toLowerCase()
  if (!e) return null
  if (e.startsWith('judge-') && e.endsWith('@awaaz.demo')) return 'citizen'
  return EMAIL_TO_KEY[e] ?? null
}

function isLinkError(e: unknown): boolean {
  const m = `${(e as { code?: string })?.code ?? ''} ${(e as { message?: string })?.message ?? ''}`.toLowerCase()
  return m.includes('otp_expired') || m.includes('expired') || m.includes('invalid') || m.includes('not found')
}

/**
 * demo-login + verifyOtp. If another judge tapped the same tile in the same second, the newer link replaces ours:
 * one fresh try covers that race.
 */
async function quickSignIn(key: DemoKey, verify: (hash: string, type: DemoLoginResponse['type']) => Promise<string>) {
  const { data } = await supabase.auth.getSession()
  const prevUid = data.session?.user.id ?? null
  const req = { key, device_id: deviceId() }
  let res = await demoLogin(req)
  // this phone must stop ringing for the previous account before it becomes another one (only once a link exists,
  // so a failed tap never leaves the current account without its alarms)
  if (prevUid) await unregisterPushToken()
  let uid: string
  try {
    try {
      uid = await verify(res.token_hash, res.type)
    } catch (e) {
      if (!isLinkError(e)) throw e
      res = await demoLogin(req)
      uid = await verify(res.token_hash, res.type)
    }
  } catch (e) {
    if (prevUid) void refreshPushTokenIfGranted() // still the previous account: give its token back
    throw e
  }
  // same account tapped again (SPA mode): PushSync only re-registers on a user change, so give the token back now
  if (prevUid && prevUid === uid) void refreshPushTokenIfGranted()
  return { res, uid }
}

/**
 * One-tap demo sign-in. `onDone(home)` replaces the default navigation (a full page load to /app + home);
 * mode 'spa' first waits (≤ 6 s) until the new account's own profile is loaded.
 */
export function useQuickAccess(o: { onDone?: (home: string) => void; mode?: Mode } = {}): {
  start(key: DemoKey): Promise<void>; pending: DemoKey | null; error: string | null
} {
  const { signInWithTokenHash, profile } = useAuth()
  const [pending, setPending] = useState<DemoKey | null>(null)
  const [error, setError] = useState<string | null>(null)
  const profileRef = useRef(profile)
  const optsRef = useRef(o)
  const busy = useRef(false)
  useEffect(() => { profileRef.current = profile; optsRef.current = o })

  const start = useCallback(async (key: DemoKey) => {
    if (busy.current) return
    busy.current = true
    setPending(key)
    setError(null)
    try { navigator.vibrate?.(20) } catch { /* unsupported */ }
    try {
      const { res, uid } = await quickSignIn(key, signInWithTokenHash)
      const { onDone, mode = 'reload' } = optsRef.current
      if (mode === 'spa') {
        const t0 = Date.now()
        while (profileRef.current?.id !== uid && Date.now() - t0 < 6000) await sleep(100)
      }
      if (onDone) onDone(res.home)
      else window.location.assign('/app' + res.home)
    } catch (e) {
      setError(friendlyError(e).key)
    } finally {
      busy.current = false
      setPending(null)
    }
  }, [signInWithTokenHash])

  return { start, pending, error }
}

export function QuickAccessGrid({ variant, onDone }: { variant: 'login' | 'website' | 'menu'; onDone?: (home: string) => void }) {
  const { t, pick, lang } = useI18n()
  const { session } = useAuth()
  const qa = useQuickAccess({ onDone, mode: variant === 'login' ? 'spa' : 'reload' })
  // Nastaliq needs room: never squeeze Urdu lines
  const tight = lang === 'ur' ? 'leading-[1.8]' : 'leading-tight'
  const current = currentDemoKey(session?.user.email)
  const working = qa.pending !== null

  if (variant === 'menu') {
    return (
      <div>
        <ul className="space-y-1.5">
          {QUICK_TILES.map((tile) => {
            const m = tileMeta(tile)
            const Icon = m.icon
            const isCurrent = current === tile.key
            const isPending = qa.pending === tile.key
            return (
              <li key={tile.key}>
                <button type="button" onClick={() => { void qa.start(tile.key) }} disabled={working || isCurrent}
                  aria-current={isCurrent ? 'true' : undefined}
                  className={clsx(
                    'flex min-h-14 w-full items-center gap-3 rounded-2xl border-2 px-2.5 py-2 text-start transition active:scale-[0.98] disabled:cursor-default',
                    isCurrent ? 'border-brand-600 bg-brand-50' : 'border-transparent bg-slate-50 hover:bg-slate-100',
                    working && !isPending && !isCurrent && 'opacity-60',
                  )}>
                  <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl text-white" style={{ background: m.color }}>
                    {isPending ? <Loader2 className="size-5 animate-spin" /> : <Icon className="size-5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={clsx('block font-bold', tight)}>{pick(tile.label_en, tile.label_ur)}</span>
                    <span className="block truncate text-sm text-slate-600">{pick(tile.hint_en, tile.hint_ur)}</span>
                  </span>
                  {isCurrent
                    ? <span className="inline-flex items-center gap-1 rounded-full bg-brand-700 px-2.5 py-1 text-xs font-bold text-white"><Check className="size-3.5" />{t('quick.current')}</span>
                    : <ChevronRight className="size-5 shrink-0 text-slate-400 rtl:-scale-x-100" />}
                </button>
              </li>
            )
          })}
        </ul>
        <ErrorBanner error={qa.error} className="mt-3" />
        <p className="mt-3 text-center text-xs text-slate-500">{t('quick.switchNote')}</p>
      </div>
    )
  }

  const website = variant === 'website'
  return (
    <section aria-labelledby={`qa-title-${variant}`}
      className={clsx('rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200', website && 'sm:p-6')}>
      <div className="mb-3 flex items-start gap-3">
        <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl bg-amber-100 text-amber-800">
          <MousePointerClick className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id={`qa-title-${variant}`} className={clsx('text-lg font-black text-ink', tight)}>{t('quick.title')}</h2>
          <p className="text-sm text-slate-600">{t('quick.hint')}</p>
        </div>
      </div>
      <div className={clsx('grid grid-cols-2 gap-2', website ? 'sm:grid-cols-3' : 'min-[520px]:grid-cols-3')}>
        {QUICK_TILES.map((tile) => {
          const m = tileMeta(tile)
          const Icon = m.icon
          const isCurrent = current === tile.key
          const isPending = qa.pending === tile.key
          return (
            <button key={tile.key} type="button" onClick={() => { void qa.start(tile.key) }} disabled={working}
              aria-busy={isPending || undefined}
              className={clsx(
                'relative flex min-h-24 flex-col items-start gap-1.5 rounded-2xl border-2 p-2.5 text-start transition active:scale-[0.97] disabled:cursor-wait',
                isCurrent ? 'shadow-md' : 'border-transparent',
                working && !isPending && 'opacity-60',
              )}
              style={{ background: m.soft, borderColor: isCurrent ? m.color : undefined }}>
              <span className="inline-flex size-11 items-center justify-center rounded-xl text-white" style={{ background: m.color }}>
                {isPending ? <Loader2 className="size-6 animate-spin" /> : <Icon className="size-6" />}
              </span>
              <span className={clsx('block text-base font-bold text-ink', tight)}>{pick(tile.label_en, tile.label_ur)}</span>
              <span className={clsx('block text-xs text-slate-700', lang === 'ur' ? 'leading-[1.8]' : 'leading-snug')}>
                {isPending ? t('quick.opening') : pick(tile.hint_en, tile.hint_ur)}
              </span>
              {isCurrent && (
                <span className="absolute end-2 top-2 inline-flex size-6 items-center justify-center rounded-full text-white" style={{ background: m.color }}>
                  <Check className="size-4" />
                </span>
              )}
            </button>
          )
        })}
      </div>
      <ErrorBanner error={qa.error} className="mt-3" />
      <p className="mt-3 text-xs text-slate-500">{t('quick.note')}</p>
    </section>
  )
}
