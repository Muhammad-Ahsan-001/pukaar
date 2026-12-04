import {
  Ambulance, ClipboardList, Code2, HeartHandshake, ListTree, MessageCircleHeart, Mic, Radar, ScanSearch, Workflow,
  type LucideIcon,
} from 'lucide-react'
import { MODULE_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { Bi } from '../landing/shared'
import { Reveal, staggerDelay } from '../motion'

/**
 * "Behind Hamdard" (spec §2.2, §8, §2.9): you talk to one agent; an orchestrator runs five specialists in parallel;
 * safety-critical rules are code, not AI; every step is traced ("Why this?"). Pure CSS diagram, no images.
 */
const AGENTS: { icon: LucideIcon; name: string; body: string }[] = [
  { icon: ClipboardList, name: 'website.agIntake', body: 'website.agIntakeBody' },
  { icon: ScanSearch, name: 'website.agVerify', body: 'website.agVerifyBody' },
  { icon: Ambulance, name: 'website.agDispatch', body: 'website.agDispatchBody' },
  { icon: HeartHandshake, name: 'website.agCare', body: 'website.agCareBody' },
  { icon: Radar, name: 'website.agAdvisor', body: 'website.agAdvisorBody' },
]

const RULES = ['website.agRule1', 'website.agRule2', 'website.agRule3', 'website.agRule4']

const TRACE: { agent: string; step: string; ms: string }[] = [
  { agent: 'website.agDispatch', step: 'website.agTrace1', ms: '0.4 s' },
  { agent: 'website.agIntake', step: 'website.agTrace2', ms: '1.2 s' },
  { agent: 'website.agVerify', step: 'website.agTrace3', ms: '2.1 s' },
  { agent: 'website.agCare', step: 'website.agTrace4', ms: '2.6 s' },
]

export function AgentTeam() {
  const { t } = useI18n()
  const hamdard = MODULE_META.hamdard
  return (
    <section id="agents" className="scroll-mt-20 bg-linear-to-b from-bg via-brand-50/60 to-white px-4 py-14 sm:py-20 lg:px-8" aria-labelledby="agents-title">
      <Reveal className="mx-auto max-w-2xl text-center">
        <span className="inline-flex items-center gap-2 rounded-full bg-brand-50 px-3 py-1 text-xs font-black text-brand-700 ring-1 ring-brand-100 sm:text-sm">
          <Workflow className="size-4" aria-hidden />
          {t('website.agEyebrow')}
        </span>
        <div id="agents-title" className="mt-3">
          <Bi as="h2" k="website.agTitle" className="text-3xl font-black tracking-tight text-ink sm:text-4xl" />
        </div>
        <p className="mt-3 text-base text-ink/70 sm:text-lg">{t('website.agSub')}</p>
      </Reveal>

      <div className="mx-auto mt-10 max-w-6xl">
        {/* you → Hamdard → orchestrator */}
        <div className="mx-auto flex max-w-md flex-col items-center">
          <Reveal variant="pop" className="w-full">
            <div className="pk-card flex items-center gap-3 rounded-2xl px-4 py-3">
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-bg text-ink ring-1 ring-line" aria-hidden>
                <Mic className="size-5" />
              </span>
              <span className="min-w-0">
                <span className="block font-black text-ink">{t('website.agYou')}</span>
                <span className="block text-sm text-muted">{t('website.agYouBody')}</span>
              </span>
            </div>
          </Reveal>
          <span aria-hidden className="pk-flow-y h-8" />
          <Reveal variant="pop" delay={80} className="w-full">
            <div className="relative overflow-hidden rounded-2xl px-4 py-4 text-white shadow-lift" style={{ background: `linear-gradient(135deg, ${hamdard.color}, var(--color-brand-700))` }}>
              <div className="flex items-center gap-3">
                <span className="relative inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-white" style={{ color: hamdard.color }} aria-hidden>
                  <span className="pk-ping text-white" />
                  <MessageCircleHeart className="relative size-6" />
                </span>
                <span className="min-w-0">
                  <span className="block text-lg font-black">{t('website.agHamdard')}</span>
                  <span className="block text-sm text-white/90">{t('website.agHamdardBody')}</span>
                </span>
              </div>
            </div>
          </Reveal>
          <span aria-hidden className="pk-flow-y h-8" />
          <Reveal variant="pop" delay={160} className="w-full">
            <div className="flex items-center gap-3 rounded-2xl bg-brand-50 px-4 py-3 ring-1 ring-brand-200">
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-white text-brand-700 shadow-card" aria-hidden>
                <Workflow className="size-5" />
              </span>
              <span className="min-w-0">
                <span className="block font-black text-ink">{t('website.agOrch')}</span>
                <span className="block text-sm text-ink/70">{t('website.agOrchBody')}</span>
              </span>
            </div>
          </Reveal>
        </div>

        {/* fan-out to the specialists (desktop: one flowing bar; phones: one short line) */}
        <div aria-hidden className="relative mx-auto mt-0 h-8 max-w-5xl">
          <span className="pk-flow-y absolute start-1/2 top-0 h-4 -translate-x-1/2 rtl:translate-x-1/2" />
          <span className="pk-flow-x absolute inset-x-[10%] top-4 hidden lg:block" />
          <span className="pk-flow-y absolute start-1/2 top-4 h-4 -translate-x-1/2 lg:hidden rtl:translate-x-1/2" />
        </div>

        <ul className="grid grid-cols-1 gap-3 min-[460px]:grid-cols-2 lg:grid-cols-5">
          {AGENTS.map((a, i) => {
            const Icon = a.icon
            return (
              <Reveal as="li" key={a.name} delay={staggerDelay(i, 70)} className="h-full">
                <div className="pk-card pk-card-hover relative flex h-full flex-col rounded-[1.4rem] p-4">
                  <span aria-hidden className="absolute -top-1.5 start-1/2 hidden size-3 -translate-x-1/2 rounded-full bg-brand-500 ring-4 ring-white lg:block rtl:translate-x-1/2" />
                  <div className="flex items-center gap-3 lg:flex-col lg:items-start">
                    <span className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-brand-600 text-white shadow-card" aria-hidden>
                      <Icon className="size-5" />
                    </span>
                    <span className="text-base font-black leading-tight text-ink">{t(a.name)}</span>
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-ink/70">{t(a.body)}</p>
                </div>
              </Reveal>
            )
          })}
        </ul>

        {/* safety rules + decision trace */}
        <div className="mt-6 grid gap-3 lg:grid-cols-2">
          <Reveal>
            <div className="pk-card h-full rounded-[1.4rem] p-5">
              <div className="flex items-center gap-3">
                <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-safe-soft text-safe" aria-hidden>
                  <Code2 className="size-5" />
                </span>
                <span className="min-w-0">
                  <span className="block text-lg font-black text-ink">{t('website.agRulesTitle')}</span>
                  <span className="block text-sm text-muted">{t('website.agRulesBody')}</span>
                </span>
              </div>
              <ul className="mt-4 flex flex-wrap gap-2">
                {RULES.map((r) => (
                  <li key={r} className="rounded-full bg-bg px-3 py-1.5 text-sm font-bold text-ink ring-1 ring-line">{t(r)}</li>
                ))}
              </ul>
            </div>
          </Reveal>
          <Reveal delay={100}>
            <div className="pk-card h-full rounded-[1.4rem] p-5">
              <div className="flex items-center gap-3">
                <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700" aria-hidden>
                  <ListTree className="size-5" />
                </span>
                <span className="min-w-0">
                  <span className="block text-lg font-black text-ink">{t('website.agTraceTitle')}</span>
                  <span className="block text-sm text-muted">{t('website.agTraceBody')}</span>
                </span>
              </div>
              <ol className="relative mt-4 space-y-2 border-s-2 border-brand-100 ps-4">
                {TRACE.map((s) => (
                  <li key={s.step} className="relative flex items-baseline gap-2 text-sm">
                    <span aria-hidden className="absolute -start-[1.4rem] top-1.5 size-2.5 rounded-full bg-brand-500 ring-2 ring-white" />
                    <span className="font-black text-ink">{t(s.agent)}</span>
                    <span className="min-w-0 flex-1 text-ink/70">{t(s.step)}</span>
                    <span dir="ltr" className="font-latin shrink-0 text-xs font-bold tabular-nums text-muted">{s.ms}</span>
                  </li>
                ))}
              </ol>
            </div>
          </Reveal>
        </div>
      </div>
    </section>
  )
}
