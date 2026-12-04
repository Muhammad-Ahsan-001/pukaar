import { ArrowRight, PhoneCall } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { EmergencyCallButtons } from '../sos/EmergencyCallButtons'
import { Reveal } from '../landing/shared'
import { APP_LINKS, goApp } from './links'

/** "In danger right now?" — the call buttons (W7, plain tel: links) work with no app, session or internet. */
export function EmergencyStrip() {
  const { t } = useI18n()
  return (
    <section className="px-4 py-12 lg:px-8" aria-labelledby="emergency-title">
      <Reveal className="mx-auto max-w-6xl">
        <div className="grid items-center gap-5 rounded-[2rem] bg-white p-5 shadow-card ring-1 ring-danger/20 sm:p-7 lg:grid-cols-[0.9fr_1.1fr]">
          <div>
            <h2 id="emergency-title" className="flex items-center gap-2 text-2xl font-black text-ink sm:text-3xl">
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-2xl bg-danger text-white" aria-hidden>
                <PhoneCall className="size-5" />
              </span>
              {t('website.emergencyTitle')}
            </h2>
            <p className="mt-2 text-base text-ink/75">{t('website.emergencyBody')}</p>
            <button type="button" onClick={() => goApp(APP_LINKS.sos)}
              className="mt-4 inline-flex min-h-12 items-center gap-2 rounded-full bg-danger px-5 text-sm font-black text-white shadow-card transition hover:brightness-95">
              {t('website.emergencySos')}
              <ArrowRight className="size-4 rtl:-scale-x-100" aria-hidden />
            </button>
          </div>
          <EmergencyCallButtons />
        </div>
      </Reveal>
    </section>
  )
}
