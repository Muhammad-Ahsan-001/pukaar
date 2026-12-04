import { Award, Heart } from 'lucide-react'
import { translate, useI18n } from '../../lib/i18n'
import { AiLabel } from '../ui'
import { Logo, Wordmark } from '../brand'
import { LangToggle } from '../landing/Brand'
import { APP_LINKS, appHref, goApp } from './links'

/** Team AVEZEA (spec §9 team footer): names as i18n keys so Urdu shows them in Urdu script. */
const TEAM = ['website.team1', 'website.team2']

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
          </p>
          <ul className="mt-2 flex flex-wrap gap-2" aria-label={t('website.footerTeamLabel')}>
            {TEAM.map((k) => (
              <li key={k} className="inline-flex min-h-9 items-center gap-2 rounded-full bg-bg py-1 pe-3 ps-1 text-sm font-bold text-ink ring-1 ring-line">
                <span className="font-latin inline-flex size-7 items-center justify-center rounded-full bg-brand-600 text-xs font-black text-white" aria-hidden>
                  {translate('en', k).split(' ').map((w) => w[0]).join('').slice(0, 2)}
                </span>
                {t(k)}
              </li>
            ))}
          </ul>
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
          <span>{t('landing.footerCredit')}</span>
          <span aria-hidden>·</span>
          <a
            href="https://gdg.community.dev/gdg-live-pakistan/"
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-brand-600/40 underline-offset-2 transition hover:text-brand-700"
          >
            {t('landing.footerCreditBy')}
          </a>
        </span>
        <span>{t('website.footerRights')}</span>
      </div>
    </footer>
  )
}
