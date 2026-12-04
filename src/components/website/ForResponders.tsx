import { ArrowRight, BellRing, Building2, Route, Sparkles, Timer, type LucideIcon } from 'lucide-react'
import { CATEGORY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { Responders } from '../landing/Responders'
import { Reveal } from '../landing/shared'
import { APP_LINKS, goApp, scrollToSection } from './links'

const POINTS: [LucideIcon, string][] = [
  [BellRing, 'website.rp1'],
  [Timer, 'website.rp2'],
  [Sparkles, 'website.rp3'],
  [Route, 'website.rp4'],
]

/** For responders: what the dashboard does, then who gets alerted (org types, from the landing page). */
export function ForResponders() {
  const { t } = useI18n()
  const accident = CATEGORY_META.accident
  const AccidentIcon = accident.icon
  return (
    <>
      <section id="responders" className="scroll-mt-20 bg-white px-4 pt-14 sm:pt-20 lg:px-8" aria-labelledby="resp-title">
        <div className="mx-auto grid max-w-6xl items-center gap-10 lg:grid-cols-[1.1fr_0.9fr]">
          <Reveal>
            <span className="inline-flex items-center gap-2 rounded-full bg-brand-50 px-3 py-1 text-xs font-black text-brand-700 ring-1 ring-brand-100 sm:text-sm">
              <Building2 className="size-4" aria-hidden />
              {t('website.respEyebrow')}
            </span>
            <h2 id="resp-title" className="mt-3 text-3xl font-black tracking-tight text-ink sm:text-4xl">{t('website.respTitle')}</h2>
            <p className="mt-4 text-base leading-relaxed text-ink/75 sm:text-lg">{t('website.respBody')}</p>
            <ul className="mt-6 grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2">
              {POINTS.map(([Icon, key]) => (
                <li key={key} className="flex items-center gap-3 rounded-2xl bg-bg p-3 ring-1 ring-line">
                  <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-white text-brand-700 shadow-card" aria-hidden>
                    <Icon className="size-5" />
                  </span>
                  <span className="text-[0.95rem] font-bold leading-snug text-ink">{t(key)}</span>
                </li>
              ))}
            </ul>
            <div className="mt-6 flex flex-wrap gap-2">
              <button type="button" onClick={() => scrollToSection('judges')}
                className="inline-flex min-h-12 items-center gap-2 rounded-full bg-brand-700 px-5 text-sm font-bold text-white shadow-card transition hover:bg-brand-800">
                {t('website.respDemo')}
                <ArrowRight className="size-4 rtl:-scale-x-100" aria-hidden />
              </button>
              <button type="button" onClick={() => goApp(APP_LINKS.registerOrg)}
                className="inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-5 text-sm font-bold text-ink shadow-card ring-1 ring-line transition hover:text-brand-700">
                {t('website.footerRegister')}
              </button>
            </div>
          </Reveal>

          {/* calm illustration of the incoming-emergency screen (the real one is W6's IncomingAlarm) */}
          <Reveal delay={0.1} className="mx-auto w-full max-w-sm">
            <div aria-hidden className="relative overflow-hidden rounded-[2rem] bg-white p-5 shadow-lift ring-1 ring-line">
              <div className="flex items-center gap-3">
                <span className="relative inline-flex size-14 items-center justify-center rounded-2xl text-white" style={{ background: accident.color }}>
                  <AccidentIcon className="size-7" />
                  <span className="site-pulse-red absolute inset-0 rounded-2xl" />
                </span>
                <div className="min-w-0">
                  <p className="text-lg font-black leading-tight text-ink">{t('cat.accident')}</p>
                  <p className="font-latin text-sm font-bold text-danger">00:42</p>
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-1.5">
                <span className="rounded-full bg-danger-soft px-2.5 py-1 text-xs font-bold text-danger">{t('cat.slot_injured_count')}: 2</span>
                <span className="rounded-full bg-danger-soft px-2.5 py-1 text-xs font-bold text-danger">{t('cat.slot_heavy_bleeding')}</span>
                <span className="site-newinfo rounded-full bg-brand-100 px-2.5 py-1 text-xs font-bold text-brand-800">{t('cat.slot_vehicles_count')}: 2</span>
              </div>
              <div className="mt-5 grid grid-cols-2 gap-2">
                <span className="inline-flex min-h-12 items-center justify-center rounded-xl bg-safe text-sm font-black text-white">✓</span>
                <span className="inline-flex min-h-12 items-center justify-center rounded-xl bg-bg text-sm font-black text-ink ring-1 ring-line">✕</span>
              </div>
            </div>
          </Reveal>
        </div>
      </section>
      <Responders onRegister={() => goApp(APP_LINKS.registerOrg)} />
    </>
  )
}
