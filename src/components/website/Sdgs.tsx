import { useI18n } from '../../lib/i18n'
import { Reveal, SectionHead } from '../landing/shared'

/** UN Sustainable Development Goals Pukaar supports (spec §9): 3, 11, 13, 2, 5, 16. Official goal colours as accents only. */
const GOALS: { n: number; color: string }[] = [
  { n: 3, color: '#4C9F38' },
  { n: 11, color: '#FD9D24' },
  { n: 13, color: '#3F7E44' },
  { n: 2, color: '#DDA63A' },
  { n: 5, color: '#FF3A21' },
  { n: 16, color: '#00689D' },
]

export function Sdgs() {
  const { t } = useI18n()
  return (
    <section id="sdgs" className="scroll-mt-20 bg-white px-4 py-14 sm:py-20 lg:px-8">
      <SectionHead titleKey="website.sdgTitle" subKey="website.sdgSub" />
      <ul className="mx-auto mt-10 grid max-w-6xl grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-3">
        {GOALS.map((g, i) => (
          <Reveal as="li" key={g.n} delay={i * 0.04} y={16}>
            <div className="relative flex h-full items-start gap-3 overflow-hidden rounded-2xl bg-white p-4 shadow-card ring-1 ring-line">
              <span aria-hidden className="absolute inset-x-0 top-0 h-1" style={{ background: g.color }} />
              <span className="font-latin inline-flex size-12 shrink-0 flex-col items-center justify-center rounded-xl bg-bg ring-1 ring-line">
                <span className="text-[0.6rem] font-bold uppercase tracking-wider text-muted">SDG</span>
                <span className="text-xl font-black leading-none" style={{ color: g.color }}>{g.n}</span>
              </span>
              <span className="min-w-0">
                <span className="block text-base font-black leading-tight text-ink">{t(`website.sdg${g.n}`)}</span>
                <span className="mt-1 block text-sm leading-snug text-ink/70">{t(`website.sdg${g.n}Body`)}</span>
              </span>
            </div>
          </Reveal>
        ))}
      </ul>
    </section>
  )
}
