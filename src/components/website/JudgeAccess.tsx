import { Laptop, MessageCircleHeart, Smartphone, type LucideIcon } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { QuickAccessGrid } from '../auth/QuickAccess'
import { Reveal } from '../landing/shared'
import { APP_LINKS, appHref, goApp } from './links'

const STEPS: [LucideIcon, string][] = [
  [Smartphone, 'website.judgesStep1'],
  [Laptop, 'website.judgesStep2'],
  [MessageCircleHeart, 'website.judgesStep3'],
]

/** Judge Quick Access (spec §6, §14): one tap per demo role — the grid itself is W1's QuickAccessGrid. */
export function JudgeAccess() {
  const { t } = useI18n()
  return (
    <section id="judges" className="scroll-mt-20 px-4 py-14 sm:py-20 lg:px-8" aria-labelledby="judges-title">
      <Reveal className="mx-auto max-w-6xl">
        <div className="relative overflow-hidden rounded-[2rem] bg-white p-5 shadow-lift ring-1 ring-brand-100 sm:p-8 lg:p-10">
          <div aria-hidden className="pointer-events-none absolute -end-24 -top-24 size-80 rounded-full bg-[radial-gradient(circle,var(--color-brand-100),transparent_65%)]" />
          <div className="relative grid gap-8 lg:grid-cols-[0.9fr_1.1fr]">
            <div>
              <span className="inline-flex items-center rounded-full bg-brand-50 px-3 py-1 text-xs font-black text-brand-700 ring-1 ring-brand-100 sm:text-sm">
                {t('website.judgesEyebrow')}
              </span>
              <h2 id="judges-title" className="mt-3 text-3xl font-black tracking-tight text-ink sm:text-4xl">{t('website.judgesTitle')}</h2>
              <p className="mt-3 text-base leading-relaxed text-ink/75 sm:text-lg">{t('website.judgesBody')}</p>
              <ol className="mt-5 space-y-2.5">
                {STEPS.map(([Icon, key], i) => (
                  <li key={key} className="flex items-center gap-3">
                    <span className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-2xl bg-brand-50 text-brand-700 ring-1 ring-brand-100">
                      <Icon className="size-5" aria-hidden />
                      <span className="font-latin absolute -end-1 -top-1 inline-flex size-5 items-center justify-center rounded-full bg-brand-700 text-[0.7rem] font-black text-white">{i + 1}</span>
                    </span>
                    <span className="text-[0.98rem] font-semibold text-ink">{t(key)}</span>
                  </li>
                ))}
              </ol>
              <p className="mt-5 text-sm text-muted">{t('website.judgesNote')}</p>
            </div>
            <div className="min-w-0">
              <QuickAccessGrid variant="website" onDone={(home) => window.location.assign(appHref(home))} />
              <a
                href={appHref(APP_LINKS.login)}
                onClick={(e) => { e.preventDefault(); goApp(APP_LINKS.login) }}
                className="mt-3 inline-flex min-h-11 items-center text-sm font-bold text-brand-700 underline-offset-4 hover:underline"
              >
                {t('website.judgesFallback')}
              </a>
            </div>
          </div>
        </div>
      </Reveal>
    </section>
  )
}
