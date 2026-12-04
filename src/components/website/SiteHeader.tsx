import { ArrowRight, LogIn } from 'lucide-react'
import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { useI18n } from '../../lib/i18n'
import { Logo, Wordmark } from '../brand'
import { LangToggle } from '../landing/Brand'
import { APP_LINKS, goApp, scrollToSection } from './links'

const NAV: [id: string, key: string][] = [
  ['features', 'website.navFeatures'],
  ['hamdard', 'website.navHamdard'],
  ['agents', 'website.navAgents'],
  ['judges', 'website.navJudges'],
  ['faq', 'website.navFaq'],
]

/** Sticky light header: brand, section links (desktop), language, sign in, open app. */
export function SiteHeader() {
  const { t } = useI18n()
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <header
      className={clsx(
        'sticky top-0 z-40 transition-[background-color,box-shadow] duration-200',
        scrolled ? 'bg-bg/90 shadow-[0_1px_0_var(--color-line)] backdrop-blur-md' : 'bg-transparent',
      )}
    >
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:start-3 focus:top-3 focus:z-50 focus:rounded-full focus:bg-white focus:px-4 focus:py-2 focus:font-bold focus:shadow-card">
        {t('website.skip')}
      </a>
      <div className="mx-auto flex w-full max-w-6xl items-center gap-2 px-4 pb-2 pt-[max(0.6rem,env(safe-area-inset-top))] lg:px-8">
        <a href="/" className="flex min-w-0 items-center gap-2 rounded-full pe-2" aria-label={t('common.appName')}>
          <Logo size={38} />
          <Wordmark size="sm" />
        </a>
        <nav className="ms-4 hidden items-center gap-1 lg:flex" aria-label={t('website.menu')}>
          {NAV.map(([id, key]) => (
            <a
              key={id}
              href={`#${id}`}
              onClick={(e) => { e.preventDefault(); scrollToSection(id) }}
              className="rounded-full px-3 py-2 text-sm font-semibold text-ink/80 transition hover:bg-brand-50 hover:text-brand-700"
            >
              {t(key)}
            </a>
          ))}
        </nav>
        <span className="flex-1" />
        <LangToggle />
        <button
          type="button"
          onClick={() => goApp(APP_LINKS.login)}
          aria-label={t('website.signIn')}
          title={t('website.signIn')}
          className="hidden size-11 items-center justify-center rounded-full bg-white text-ink shadow-card ring-1 ring-line transition hover:text-brand-700 sm:inline-flex"
        >
          <LogIn className="size-5 rtl:-scale-x-100" />
        </button>
        <button
          type="button"
          onClick={() => goApp(APP_LINKS.home)}
          className="hidden min-h-11 items-center gap-1.5 rounded-full bg-brand-700 px-4 text-sm font-bold text-white shadow-card transition hover:bg-brand-800 md:inline-flex"
        >
          {t('website.openApp')}
          <ArrowRight className="size-4 rtl:-scale-x-100" />
        </button>
      </div>
    </header>
  )
}
