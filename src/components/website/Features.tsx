import { ArrowRight } from 'lucide-react'
import { CATEGORY_META, MODULE_META, type CategoryMeta } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { Reveal, SectionHead } from '../landing/shared'
import { APP_LINKS, goApp, scrollToSection } from './links'

interface Feature {
  meta: CategoryMeta
  title: string
  body: string
  /** app path, or a website section id when the feature needs a demo role (Command Centre) */
  go: { app: string } | { section: string }
}

const FEATURES: Feature[] = [
  { meta: MODULE_META.hamdard, title: 'website.fReportTitle', body: 'website.fReportBody', go: { app: APP_LINKS.talk } },
  { meta: MODULE_META.sos, title: 'website.fSosTitle', body: 'website.fSosBody', go: { app: APP_LINKS.sos } },
  { meta: MODULE_META.blood, title: 'website.fQatraTitle', body: 'website.fQatraBody', go: { app: APP_LINKS.qatra } },
  { meta: MODULE_META.medicine, title: 'website.fMilgayiTitle', body: 'website.fMilgayiBody', go: { app: APP_LINKS.milgayi } },
  { meta: CATEGORY_META.food, title: 'website.fFoodTitle', body: 'website.fFoodBody', go: { app: APP_LINKS.food } },
  { meta: MODULE_META.command, title: 'website.fCommandTitle', body: 'website.fCommandBody', go: { section: 'judges' } },
]

/** Report, SOS, Qatra, Mil Gayi, Food rescue, Command Centre (spec §9). Colours and icons from CATEGORY_META / MODULE_META. */
export function Features() {
  const { t } = useI18n()
  return (
    <section id="features" className="scroll-mt-20 bg-white px-4 py-14 sm:py-20 lg:px-8">
      <SectionHead titleKey="website.featuresTitle" subKey="website.featuresSub" />
      <ul className="mx-auto mt-10 grid max-w-6xl grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
        {FEATURES.map((f, i) => {
          const Icon = f.meta.icon
          const go = () => ('app' in f.go ? goApp(f.go.app) : scrollToSection(f.go.section))
          return (
            <Reveal as="li" key={f.title} delay={Math.min(i, 5) * 0.05} y={18}>
              <button
                type="button"
                onClick={go}
                className="group flex h-full w-full flex-col rounded-[1.75rem] bg-white p-5 text-start shadow-card ring-1 ring-line transition hover:-translate-y-0.5 hover:shadow-lift active:scale-[0.99] sm:p-6"
              >
                <span className="flex w-full items-center gap-3">
                  <span
                    className="inline-flex size-14 shrink-0 items-center justify-center rounded-2xl text-white"
                    style={{ background: f.meta.color, boxShadow: `0 10px 22px -12px ${f.meta.color}` }}
                    aria-hidden
                  >
                    <Icon className="size-7" />
                  </span>
                  <span className="text-lg font-black leading-tight text-ink sm:text-xl">{t(f.title)}</span>
                </span>
                <span className="mt-3 block flex-1 text-[0.98rem] leading-relaxed text-ink/75">{t(f.body)}</span>
                <span className="mt-4 inline-flex min-h-11 items-center gap-1.5 self-start rounded-full px-3.5 text-sm font-bold text-ink" style={{ background: f.meta.soft }}>
                  {'app' in f.go ? t('website.featureTry') : t('website.featureDemo')}
                  <ArrowRight className="size-4 transition group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5" style={{ color: f.meta.color }} aria-hidden />
                </span>
              </button>
            </Reveal>
          )
        })}
      </ul>
    </section>
  )
}
