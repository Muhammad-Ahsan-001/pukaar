// Shared top bar (docs/CONTRACT-PUKAAR.md §6.2). Owner: W1. Mounts Wordmark (W10) and SwitchRoleMenu (W1).
// Logo, role-based nav (citizen: Home / Map / Me; responder & NGO: Dashboard; command: Command Centre; admin: Admin),
// "Switch role" for demo accounts, language toggle, sign out (this device only). `floating` = transparent over the map.
import clsx from 'clsx'
import { House, LayoutDashboard, LogOut, Map as MapIcon, RadioTower, ShieldCheck, User } from 'lucide-react'
import type { ReactNode } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { useAuth } from '../../hooks/useAuth'
import { useI18n } from '../../lib/i18n'
import { SwitchRoleMenu } from '../auth/SwitchRoleMenu'
import { Logo, Wordmark } from '../brand'

export function AppHeader({ floating, right }: { floating?: boolean; right?: ReactNode }) {
  const { t, pick, toggleLang } = useI18n()
  const { role, signOut, session } = useAuth()
  const nav = useNavigate()
  const link = (to: string, Icon: typeof MapIcon, label: string) => (
    <NavLink
      to={to}
      aria-label={label}
      title={label}
      className={({ isActive }) => clsx(
        'inline-flex size-11 items-center justify-center rounded-full shadow-sm',
        isActive ? 'bg-brand-700 text-white' : 'bg-white/90 text-ink hover:bg-white',
      )}
    >
      <Icon className="size-5" />
    </NavLink>
  )
  const isOrg = role === 'ngo' || role === 'responder'
  return (
    <header className={clsx(
      'z-30 flex items-center gap-1.5 px-3 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))]',
      floating ? 'pointer-events-none absolute inset-x-0 top-0 [&>*]:pointer-events-auto' : 'sticky top-0 border-b border-line bg-white/95 backdrop-blur',
    )}>
      <button type="button" onClick={() => nav('/')} aria-label={t('common.appName')}
        className="flex min-h-11 shrink-0 items-center gap-2 rounded-full bg-white/90 py-1 pe-3 ps-1 shadow-sm">
        <Logo size={32} />
        <span className="hidden min-[420px]:inline-flex"><Wordmark size="sm" /></span>
      </button>
      <div className="flex-1" />
      {right}
      {session && role && (
        <nav className="flex items-center gap-1.5" aria-label={pick('Main', 'مرکزی')}>
          {role === 'citizen' && link('/home', House, pick('Home', 'ہوم'))}
          {isOrg && link('/dashboard', LayoutDashboard, t('common.dashboard'))}
          {role === 'command' && link('/command', RadioTower, pick('Command Centre', 'کمانڈ سینٹر'))}
          {role === 'admin' && link('/admin', ShieldCheck, t('common.admin'))}
          {link('/map', MapIcon, t('common.map'))}
          {link('/me', User, t('common.me'))}
        </nav>
      )}
      {/* demo accounts only (W1) */}
      <SwitchRoleMenu />
      <button type="button" onClick={toggleLang} className="min-h-11 shrink-0 rounded-full bg-white/90 px-3 text-sm font-semibold shadow-sm hover:bg-white">
        {t('common.language')}
      </button>
      {session && (
        <button type="button" aria-label={t('common.signOut')} title={t('common.signOut')}
          onClick={() => { void signOut().then(() => nav('/login', { replace: true })) }}
          className="hidden size-11 shrink-0 items-center justify-center rounded-full bg-white/90 shadow-sm hover:bg-white min-[480px]:inline-flex">
          <LogOut className="size-5" />
        </button>
      )}
    </header>
  )
}
