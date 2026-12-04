import { CircleCheck, Download, Smartphone, type LucideIcon } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { Logo } from '../brand'
import { promptInstall, useInstallState } from '../pwa/install'
import { Reveal } from '../landing/shared'
import { APP_LINKS, goApp } from './links'

const PLATFORMS: [LucideIcon, string, string][] = [
  [Smartphone, 'website.installAndroid', 'website.installAndroidSteps'],
  [Smartphone, 'website.installIos', 'website.installIosSteps'],
]

/**
 * Install section. The manifest scope is /app/, so the browser's install prompt normally appears inside the app;
 * when this page does get one (Chrome may offer it) the button installs directly.
 */
export function InstallApp() {
  const { t } = useI18n()
  const { canInstall, installed } = useInstallState()
  return (
    <section id="install" className="scroll-mt-20 px-4 py-14 sm:py-20 lg:px-8" aria-labelledby="install-title">
      <Reveal className="mx-auto max-w-6xl">
        <div className="grid items-center gap-8 rounded-[2rem] bg-linear-to-br from-brand-50 via-white to-white p-5 shadow-card ring-1 ring-brand-100 sm:p-8 lg:grid-cols-[1fr_1fr] lg:p-10">
          <div>
            <div className="flex items-center gap-3">
              <Logo size={56} />
              <h2 id="install-title" className="text-3xl font-black tracking-tight text-ink sm:text-4xl">{t('website.installTitle')}</h2>
            </div>
            <p className="mt-4 text-base leading-relaxed text-ink/75 sm:text-lg">{t('website.installBody')}</p>
            <div className="mt-6 flex flex-wrap items-center gap-2">
              {installed ? (
                <span className="inline-flex min-h-12 items-center gap-2 rounded-full bg-safe-soft px-5 text-sm font-bold text-safe">
                  <CircleCheck className="size-5" aria-hidden />
                  {t('website.installDone')}
                </span>
              ) : canInstall ? (
                <button type="button" onClick={() => { void promptInstall() }}
                  className="inline-flex min-h-12 items-center gap-2 rounded-full bg-brand-700 px-5 text-base font-bold text-white shadow-card transition hover:bg-brand-800">
                  <Download className="size-5" aria-hidden />
                  {t('website.installNow')}
                </button>
              ) : null}
              <button type="button" onClick={() => goApp(APP_LINKS.home)}
                className="inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-5 text-base font-bold text-ink shadow-card ring-1 ring-line transition hover:text-brand-700">
                {t('website.installOpen')}
              </button>
            </div>
            <p className="mt-5 hidden text-sm text-muted md:block">
              {t('website.installScan')}{' '}
              <span className="font-latin rounded-lg bg-white px-2 py-1 text-base font-black text-brand-700 ring-1 ring-line" dir="ltr">pukaar.avezea.com</span>
            </p>
          </div>
          <ol className="grid gap-3 sm:grid-cols-2">
            {PLATFORMS.map(([Icon, title, steps]) => (
              <li key={title} className="rounded-2xl bg-white p-4 shadow-card ring-1 ring-line">
                <p className="flex items-center gap-2 text-lg font-black text-ink">
                  <span className="inline-flex size-10 items-center justify-center rounded-xl bg-brand-50 text-brand-700" aria-hidden><Icon className="size-5" /></span>
                  {t(title)}
                </p>
                <p className="mt-2 text-[0.95rem] leading-relaxed text-ink/75">{t(steps)}</p>
              </li>
            ))}
          </ol>
        </div>
      </Reveal>
    </section>
  )
}
