import { ChevronDown } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { Reveal, SectionHead } from '../landing/shared'

const QUESTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const

/** FAQ with native <details> (works without JS state, keyboard and screen readers for free). */
export function Faq() {
  const { t } = useI18n()
  return (
    <section id="faq" className="scroll-mt-20 px-4 py-14 sm:py-20 lg:px-8">
      <SectionHead titleKey="website.faqTitle" />
      <Reveal className="mx-auto mt-8 max-w-3xl">
        <div className="divide-y divide-line overflow-hidden rounded-[1.75rem] bg-white shadow-card ring-1 ring-line">
          {QUESTIONS.map((n) => (
            <details key={n} className="group" open={n === 1}>
              <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 px-5 py-3 text-start text-base font-bold text-ink hover:bg-bg [&::-webkit-details-marker]:hidden">
                <span className="flex-1">{t(`website.q${n}`)}</span>
                <ChevronDown className="size-5 shrink-0 text-brand-600 transition group-open:rotate-180" aria-hidden />
              </summary>
              <p className="px-5 pb-5 text-[0.98rem] leading-relaxed text-ink/75">{t(`website.a${n}`)}</p>
            </details>
          ))}
        </div>
      </Reveal>
    </section>
  )
}
