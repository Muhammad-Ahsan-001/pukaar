import { ClipboardCheck, Megaphone, Waypoints, type LucideIcon } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { Reveal, SectionHead } from '../landing/shared'

const STEPS: { icon: LucideIcon; title: string; body: string; chip: string }[] = [
  { icon: Megaphone, title: 'website.how1Title', body: 'website.how1Body', chip: 'website.how1Chip' },
  { icon: Waypoints, title: 'website.how2Title', body: 'website.how2Body', chip: 'website.how2Chip' },
  { icon: ClipboardCheck, title: 'website.how3Title', body: 'website.how3Body', chip: 'website.how3Chip' },
]

/** Reporting → Coordination → Preparedness (spec §9). */
export function HowItWorks() {
  const { t } = useI18n()
  return (
    <section id="how" className="scroll-mt-20 px-4 py-14 sm:py-20 lg:px-8">
      <SectionHead titleKey="website.howTitle" subKey="website.howSub" />
      <div className="relative mx-auto mt-10 max-w-6xl">
        <span aria-hidden className="pointer-events-none absolute inset-x-[16%] top-11 hidden border-t-2 border-dashed border-brand-200 md:block" />
        <ol className="relative grid gap-4 md:grid-cols-3 md:gap-6">
          {STEPS.map((s, i) => {
            const Icon = s.icon
            return (
              <Reveal as="li" key={s.title} delay={i * 0.1} className="relative">
                <div className="flex h-full flex-col rounded-[1.75rem] bg-white p-5 shadow-card ring-1 ring-line sm:p-6">
                  <div className="flex items-center gap-3">
                    <span className="inline-flex size-[3.25rem] shrink-0 items-center justify-center rounded-2xl bg-brand-600 text-white shadow-md">
                      <Icon className="size-6" aria-hidden />
                    </span>
                    <span className="font-latin rounded-full bg-brand-50 px-2.5 py-0.5 text-xs font-black text-brand-700 ring-1 ring-brand-100">
                      {t('website.step', { n: i + 1 })}
                    </span>
                  </div>
                  <h3 className="mt-4 text-xl font-black text-ink">{t(s.title)}</h3>
                  <p className="mt-2 flex-1 text-[0.98rem] leading-relaxed text-ink/75">{t(s.body)}</p>
                  <p className="mt-4 inline-flex w-fit rounded-full bg-bg px-3 py-1 text-xs font-bold text-ink/70 ring-1 ring-line">{t(s.chip)}</p>
                </div>
              </Reveal>
            )
          })}
        </ol>
      </div>
    </section>
  )
}
