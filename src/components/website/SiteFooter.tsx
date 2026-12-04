import { Award, Heart } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { AiLabel } from '../ui'
import { Logo, Wordmark } from '../brand'
import { LangToggle } from '../landing/Brand'
import { APP_LINKS, appHref, goApp } from './links'

/**
 * Team names shown in the footer. Empty = "Team Pukaar" only. The team fills this in (a first name each is enough);
 * nothing personal is added by default.
 */
const TEAM: string[] = []

export function SiteFooter() {
  const { t } = useI18n()
  const links: [string, string][] = [
    ['website.footerTalk', APP_LINKS.talk],
    ['website.footerMap', APP_LINKS.map],
    ['website.footerSos', APP_LINKS.sos],
    ['website.footerSignIn', APP_LINKS.login],
    ['website.footerRegister', APP_LINKS.registerOrg],
  ]
  return (
    <footer className="border-t border-line bg-white px-4 pb-[max(6rem,env(safe-area-inset-bottom))] pt-12 lg:px-8 lg:pb-12">
      <div className="mx-auto grid max-w-6xl gap-8 md:grid-cols-[1.2fr_1fr]">
        <div>
          <div className="flex items-center gap-3">
            <Logo size={48} />
            <Wordmark size="md" withTagline />
          </div>
          <p className="mt-4 flex items-center gap-1.5 text-sm font-semibold text-ink/80">
            <Heart className="size-4 text-brand-600" aria-hidden />
            {t('website.footerTeam')}
            {TEAM.length > 0 && <span className="font-latin text-muted">· {TEAM.join(' · ')}</span>}
          </p>
          <p className="mt-2 text-sm text-muted">{t('website.footerDemo')}</p>
          <p className="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted">
            <AiLabel />
            <span>{t('landing.aiDisclosure')}</span>
          </p>
        </div>
        <div className="flex flex-col gap-4 md:items-end">
          <nav aria-label={t('website.footerLinks')}>
            <ul className="flex flex-wrap gap-2 md:justify-end">
              {links.map(([key, path]) => (
                <li key={key}>
                  <a
                    href={appHref(path)}
                    onClick={(e) => { e.preventDefault(); goApp(path) }}
                    className="inline-flex min-h-11 items-center rounded-full bg-bg px-4 text-sm font-semibold text-ink ring-1 ring-line transition hover:text-brand-700"
                  >
                    {t(key)}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <LangToggle />
        </div>
      </div>
      <div className="mx-auto mt-10 flex max-w-6xl flex-col items-center justify-between gap-3 border-t border-line pt-6 text-sm text-muted sm:flex-row">
        <span className="font-latin inline-flex items-center gap-2 rounded-full bg-bg px-3.5 py-1.5 text-xs font-bold tracking-wide text-ink/80 ring-1 ring-line">
          <Award className="size-4 text-brand-600" aria-hidden />
          {t('landing.footerCredit')}
        </span>
        <span>{t('website.footerRights')}</span>
      </div>
    </footer>
  )
}
