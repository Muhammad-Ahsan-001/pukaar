// / — the Pukaar website (docs/CONTRACT-PUKAAR.md §6.1, §12; spec §9 Phase-1 version). Owner: W10.
// Hero "Ek pukaar, sab tak" + live counters → judge Quick Access (W1 grid) → how it works → features → Meet Hamdard
// → behind Hamdard (agents, safety-as-code, trace) → for responders → emergency call buttons (W7) → SOS → install → SDGs
// → FAQ → built with → footer. Phase 2 (P2-polish): bilingual typing chat demo, agent diagram, team footer, CSS motion.
// The website router has no /app basename: links into the app use window.location.assign('/app/...') (links.ts).
import clsx from 'clsx'
import { ArrowRight, Mic } from 'lucide-react'
import { LazyMotion, MotionConfig } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { BuiltWith } from '../components/landing/BuiltWith'
import { AgentTeam } from '../components/website/AgentTeam'
import { SosHighlight } from '../components/landing/SosHighlight'
import { useLandingPins } from '../components/landing/shared'
import '../components/landing/landing.css'
import { EmergencyStrip } from '../components/website/EmergencyStrip'
import { Faq } from '../components/website/Faq'
import { Features } from '../components/website/Features'
import { ForResponders } from '../components/website/ForResponders'
import { Hero } from '../components/website/Hero'
import { HowItWorks } from '../components/website/HowItWorks'
import { InstallApp } from '../components/website/InstallApp'
import { JudgeAccess } from '../components/website/JudgeAccess'
import { APP_LINKS, goApp } from '../components/website/links'
import { MeetHamdard } from '../components/website/MeetHamdard'
import { Sdgs } from '../components/website/Sdgs'
import { SiteFooter } from '../components/website/SiteFooter'
import { SiteHeader } from '../components/website/SiteHeader'
import '../components/website/site.css'
import { useI18n } from '../lib/i18n'
import { TourLauncher } from '../components/tour'

const loadMotion = () => import('../components/landing/motionFeatures').then((m) => m.default)

export default function Website() {
  const { t } = useI18n()
  const { pins } = useLandingPins()

  // page title follows the language (index.html carries the bilingual default for link previews)
  useEffect(() => {
    const prev = document.title
    document.title = t('website.metaTitle')
    return () => { document.title = prev }
  }, [t])

  // floating "Talk to Hamdard" bar on phones once the hero button scrolled away
  const ctaRef = useRef<HTMLButtonElement>(null)
  const [ctaVisible, setCtaVisible] = useState(true)
  useEffect(() => {
    const el = ctaRef.current
    el?.setAttribute('data-tour', 'talk')
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([e]) => setCtaVisible(e.isIntersecting), { threshold: 0 })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  return (
    <LazyMotion features={loadMotion} strict>
      <MotionConfig reducedMotion="user">
        <div className="site-root lp-root min-h-full">
          <SiteHeader />
          <main id="main">
            <Hero ref={ctaRef} pins={pins} />
            <div data-tour="judge"><JudgeAccess /></div>
            <HowItWorks />
            <div data-tour="features"><Features /></div>
            <MeetHamdard />
            <AgentTeam />
            <ForResponders />
            <EmergencyStrip />
            <div data-tour="sos"><SosHighlight onOpen={() => goApp(APP_LINKS.sos)} /></div>
            <InstallApp />
            <Sdgs />
            <Faq />
            <BuiltWith />
          </main>
          <SiteFooter />
          <TourLauncher id="website" className="fixed bottom-[calc(max(1rem,env(safe-area-inset-bottom))+5rem)] start-3 z-30 inline-flex size-11 items-center justify-center rounded-full bg-white text-brand-700 shadow-md ring-1 ring-slate-200 transition hover:text-brand-800 active:scale-95 lg:bottom-4" />

          {/* phones: Hamdard stays one tap away */}
          <div className={clsx('site-float fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-40 lg:hidden', ctaVisible && 'is-hidden')}>
            <button
              type="button"
              onClick={() => goApp(APP_LINKS.talk)}
              tabIndex={ctaVisible ? -1 : 0}
              aria-hidden={ctaVisible}
              className="mx-auto flex min-h-16 w-full max-w-md items-center gap-3 rounded-full bg-brand-700 py-2 pe-5 ps-2 text-lg font-black text-white shadow-lift ring-2 ring-white active:scale-[0.98]"
            >
              <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-white text-brand-700">
                <Mic className="size-6" aria-hidden />
              </span>
              <span className="min-w-0 flex-1 text-start">{t('website.ctaTalk')}</span>
              <ArrowRight className="size-6 shrink-0 rtl:-scale-x-100" aria-hidden />
            </button>
          </div>
        </div>
      </MotionConfig>
    </LazyMotion>
  )
}
