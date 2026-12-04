// "Switch role" menu for demo accounts (docs/CONTRACT-PUKAAR.md §6.3, §11 W1). Owner: W1.
// Renders only for the signed-in user's own demo profile (profile.is_demo). Switching = Quick Access for another
// tile on this device only (verifyOtp replaces the local session): no global sign-out, other judges stay signed in.
import { Repeat } from 'lucide-react'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAuth } from '../../hooks/useAuth'
import { loadNamespaces, useI18n } from '../../lib/i18n'
import { Sheet } from '../ui'
import { QuickAccessGrid } from './QuickAccess'

export function SwitchRoleMenu() {
  const { profile, session } = useAuth()
  if (!profile?.is_demo || !session || profile.id !== session.user.id) return null
  return <SwitchRoleButton />
}

function SwitchRoleButton() {
  const { t, pick } = useI18n()
  const [open, setOpen] = useState(false)
  // the button renders on every page before the lazy 'quick' strings arrive: its own two words are inline
  const label = pick('Switch role', 'کردار بدلیں')
  // the menu's strings live in the lazy 'quick' namespace: fetch them before the first tap
  useEffect(() => { void loadNamespaces('quick', 'auth').catch(() => undefined) }, [])
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
        aria-label={label} title={label}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-amber-100 px-3 text-sm font-bold text-amber-900 shadow-sm ring-1 ring-amber-300 hover:bg-amber-50">
        <Repeat className="size-4" />
        <span className="hidden min-[400px]:inline">{pick('Role', 'کردار')}</span>
      </button>
      {/* portalled: AppHeader is sticky with backdrop-blur, and a backdrop-filter ancestor becomes the containing
          block of `position: fixed` children, which clipped this sheet to the 60 px header on home / dashboard */}
      {open && createPortal(
        <Sheet open onClose={() => setOpen(false)} title={label}>
          <p className="mb-3 text-sm text-slate-600">{t('quick.switchHint')}</p>
          <QuickAccessGrid variant="menu" />
        </Sheet>,
        document.body,
      )}
    </>
  )
}
