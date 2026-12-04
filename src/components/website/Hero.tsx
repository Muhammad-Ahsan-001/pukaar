import { ArrowRight, Map as MapIcon, Mic, Siren, Users } from 'lucide-react'
import { forwardRef } from 'react'
import { useI18n } from '../../lib/i18n'
import { VoiceGuide } from '../voice/VoiceGuide'
import { HeroStage } from '../landing/HeroStage'
import type { LandingPin } from '../landing/shared'
import { LiveCounters } from './LiveCounters'
import { APP_LINKS, goApp, scrollToSection } from './links'

/**
 * Hero: "Ek pukaar, sab tak" in Urdu + Roman Urdu + English, one big voice-first action (Talk to Hamdard), SOS
 * (the only red), the live map stage (globe → live pins) and live counters.
 */
export const Hero = forwardRef<HTMLButtonElement, { pins: LandingPin[] | null }>(function Hero({ pins }, ctaRef) {
  const { t } = useI18n()
  return (
    <section className="site-hero relative isolate overflow-hidden" aria-labelledby="hero-title">
      <div aria-hidden className="site-hero-glow pointer-events-none absolute inset-0 -z-10" />
      <div className="mx-auto grid w-full max-w-6xl items-center gap-6 px-4 pb-10 pt-4 sm:pt-8 lg:grid-cols-[1.08fr_1fr] lg:gap-10 lg:px-8 lg:pb-14">
        <div className="text-center lg:text-start">
          <p className="inline-flex items-center gap-2 rounded-full bg-white/90 px-3 py-1 text-xs font-bold text-brand-800 shadow-card ring-1 ring-brand-100 sm:text-sm">
            <span className="lp-live-dot" aria-hidden />
            {t('website.heroEyebrow')}
          </p>

          <h1 id="hero-title" className="mt-3">
            <span lang="ur" dir="rtl" className="font-urdu block text-[2.6rem] font-bold leading-[1.7] text-ink sm:text-6xl sm:leading-[1.65]">
              ایک پکار، سب تک
            </span>
            <span lang="en" dir="ltr" className="font-latin site-grad-text mt-1 block text-[1.9rem] font-black leading-tight tracking-tight sm:text-5xl">
              {t('website.heroRoman')}
            </span>
            <span lang="en" dir="ltr" className="font-latin mt-1 block text-base font-semibold text-muted sm:text-lg">
              {t('website.heroEn')}
            </span>
          </h1>

          <p className="mx-auto mt-4 max-w-xl text-[1.02rem] leading-relaxed text-ink/80 sm:text-lg lg:mx-0">{t('website.heroBody')}</p>

          <div className="mx-auto mt-6 max-w-md lg:mx-0">
            <button
              ref={ctaRef}
              type="button"
              onClick={() => goApp(APP_LINKS.talk)}
              className="site-cta group flex min-h-[4.75rem] w-full items-center gap-3 rounded-full bg-brand-700 py-2 pe-5 ps-2 text-start text-[1.35rem] font-black leading-tight text-white shadow-lift ring-1 ring-white/40 transition hover:bg-brand-800 active:scale-[0.98] sm:text-2xl"
            >
              <span className="relative inline-flex size-[3.75rem] shrink-0 items-center justify-center rounded-full bg-white text-brand-700 shadow-md">
                <span aria-hidden className="site-cta-ring" />
                <Mic className="relative size-8" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">{t('website.ctaTalk')}</span>
              <ArrowRight className="size-7 shrink-0 transition group-hover:translate-x-1 rtl:-scale-x-100 rtl:group-hover:-translate-x-1" aria-hidden />
            </button>
            <p className="mt-2 text-sm text-muted">{t('website.ctaTalkSub')}</p>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-center gap-2 lg:justify-start">
            <button
              type="button"
              onClick={() => goApp(APP_LINKS.sos)}
              className="inline-flex min-h-12 items-center gap-2 rounded-full bg-danger px-4 text-base font-black text-white shadow-card transition hover:brightness-95 active:scale-95"
              aria-label={`${t('website.ctaSos')} — ${t('website.ctaSosHint')}`}
            >
              <Siren className="size-5" aria-hidden />
              <span className="font-latin">{t('website.ctaSos')}</span>
              <span className="text-sm font-semibold opacity-90">{t('website.ctaSosHint')}</span>
            </button>
            <button
              type="button"
              onClick={() => goApp(APP_LINKS.map)}
              className="inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-4 text-sm font-bold text-ink shadow-card ring-1 ring-line transition hover:text-brand-700"
            >
              <MapIcon className="size-5 text-brand-600" aria-hidden />
              {t('website.ctaMap')}
            </button>
            <a
              href="#judges"
              onClick={(e) => { e.preventDefault(); scrollToSection('judges') }}
              className="inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-4 text-sm font-bold text-ink shadow-card ring-1 ring-line transition hover:text-brand-700"
            >
              <Users className="size-5 text-brand-600" aria-hidden />
              {t('website.ctaJudges')}
            </a>
          </div>
          <div className="mt-4 flex justify-center lg:justify-start">
            <VoiceGuide prompt="welcome" size={48} />
          </div>
        </div>

        <div>
          <HeroStage pins={pins} onOpen={() => goApp(APP_LINKS.map)} openLabel={t('landing.stageOpen')} />
        </div>

        <div className="lg:col-span-2">
          <LiveCounters pins={pins} />
        </div>
      </div>
    </section>
  )
})
