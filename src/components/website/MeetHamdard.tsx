import clsx from 'clsx'
import {
  BadgeCheck, CheckCircle2, Clock, Languages, MapPin, MessageCircleHeart, Mic, Move, RotateCcw, Truck, Users, Zap,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { CATEGORY_META, MODULE_META } from '../../lib/categories'
import { translate, useI18n } from '../../lib/i18n'
import { fmtPk } from '../../lib/time'
import { AiLabel } from '../ui'
import { Reveal, Typewriter, useInView, useReducedMotion, VoiceWave, type VoiceState } from '../motion'

/**
 * Meet Hamdard (spec §9): two sample conversations that type themselves in, with a live listening / thinking /
 * speaking indicator. Food rescue in Urdu (the §14 demo: servings → time → location card → NGO alerted) and an
 * accident in English (dispatch first, then follow-up questions, "New info" and the Care Coordinator's standby).
 * Every bubble shows both languages: Hamdard mirrors the language the person speaks.
 */
type Step =
  | { kind: 'user' | 'hamdard'; key: string }
  | { kind: 'chips' | 'location' | 'action' | 'dispatch' | 'newinfo' | 'care' }

type Scenario = 'food' | 'accident'

const SCRIPTS: Record<Scenario, { lang: 'ur' | 'en'; steps: Step[] }> = {
  food: {
    lang: 'ur',
    steps: [
      { kind: 'user', key: 'website.chatU1' },
      { kind: 'hamdard', key: 'website.chatH1' },
      { kind: 'user', key: 'website.chatU2' },
      { kind: 'hamdard', key: 'website.chatH2' },
      { kind: 'user', key: 'website.chatU3' },
      { kind: 'chips' },
      { kind: 'location' },
      { kind: 'user', key: 'website.chatLocYes' },
      { kind: 'hamdard', key: 'website.chatH3' },
      { kind: 'action' },
    ],
  },
  accident: {
    lang: 'en',
    steps: [
      { kind: 'user', key: 'website.chatAU1' },
      { kind: 'dispatch' },
      { kind: 'hamdard', key: 'website.chatAH1' },
      { kind: 'user', key: 'website.chatAU2' },
      { kind: 'newinfo' },
      { kind: 'care' },
      { kind: 'hamdard', key: 'website.chatAH2' },
    ],
  },
}

const POINTS: [LucideIcon, string][] = [
  [Languages, 'website.hp1'],
  [MessageCircleHeart, 'website.hp2'],
  [MapPin, 'website.hp3'],
  [BadgeCheck, 'website.hp4'],
]

/** How long before step `s` appears (ms), and what Hamdard is doing meanwhile. */
function pace(s: Step): { wait: number; status: VoiceState } {
  switch (s.kind) {
    case 'user': return { wait: 1400, status: 'listening' }
    case 'hamdard': return { wait: 900, status: 'thinking' }
    case 'dispatch': return { wait: 350, status: 'thinking' } // dispatch-first: no waiting on AI
    default: return { wait: 750, status: 'thinking' }
  }
}

export function MeetHamdard() {
  const { t } = useI18n()
  return (
    <section id="hamdard" className="scroll-mt-20 px-4 py-14 sm:py-20 lg:px-8" aria-labelledby="hamdard-title">
      <div className="mx-auto grid max-w-6xl items-center gap-10 lg:grid-cols-[1fr_1fr]">
        <Reveal>
          <span className="inline-flex items-center gap-2 rounded-full bg-brand-50 px-3 py-1 text-xs font-black text-brand-700 ring-1 ring-brand-100 sm:text-sm">
            <MessageCircleHeart className="size-4" aria-hidden />
            {t('website.hamdardEyebrow')}
          </span>
          <h2 id="hamdard-title" className="mt-3 text-3xl font-black tracking-tight text-ink sm:text-4xl">{t('website.hamdardTitle')}</h2>
          <p className="mt-4 text-base leading-relaxed text-ink/75 sm:text-lg">{t('website.hamdardBody')}</p>
          <ul className="mt-6 grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2">
            {POINTS.map(([Icon, key]) => (
              <li key={key} className="pk-card flex items-center gap-3 rounded-2xl p-3">
                <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700" aria-hidden>
                  <Icon className="size-5" />
                </span>
                <span className="text-[0.95rem] font-bold leading-snug text-ink">{t(key)}</span>
              </li>
            ))}
          </ul>
        </Reveal>
        <Reveal delay={120} variant="pop">
          <ChatDemo />
        </Reveal>
      </div>
    </section>
  )
}

function ChatDemo() {
  const { t, lang } = useI18n()
  const reduced = useReducedMotion()
  const [boxRef, inView] = useInView<HTMLDivElement>({ amount: 0.35 })
  const listRef = useRef<HTMLOListElement>(null)
  const [scenario, setScenario] = useState<Scenario>('food')
  const [shown, setShown] = useState(0)
  const [typing, setTyping] = useState(false)
  const [status, setStatus] = useState<VoiceState>('idle')
  const [run, setRun] = useState(0)
  const autoSwitched = useRef(false)
  const script = SCRIPTS[scenario]
  const steps = script.steps
  const count = reduced ? steps.length : shown
  const done = count >= steps.length
  // "safe until" = now + 6 h, shown in Pakistan time like the real chip (src/lib/time.ts)
  const safeUntil = useMemo(() => fmtPk(new Date(Date.now() + 6 * 3600_000).toISOString(), lang), [lang])

  useEffect(() => {
    if (!inView || reduced) return
    if (typing) { setStatus('speaking'); return } // the newest Hamdard line is typing; its onDone moves on
    if (shown >= steps.length) {
      setStatus('idle')
      // food (Urdu) finished → show the English accident once, so both languages are seen without a click
      if (scenario === 'food' && !autoSwitched.current) {
        autoSwitched.current = true
        const id = window.setTimeout(() => switchTo('accident'), 3200)
        return () => window.clearTimeout(id)
      }
      return
    }
    const step = steps[shown]
    const { wait, status: next } = pace(step)
    setStatus(next)
    const id = window.setTimeout(() => {
      setShown((n) => n + 1)
      if (step.kind === 'hamdard') setTyping(true)
    }, shown === 0 ? 700 : wait)
    return () => window.clearTimeout(id)
    // switchTo is stable enough: it only calls setters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inView, reduced, shown, typing, run, scenario, steps])

  // keep the newest line in view inside the phone frame (not the page)
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' })
  }, [count, scenario, reduced])

  function switchTo(s: Scenario) {
    setScenario(s)
    setShown(0)
    setTyping(false)
    setRun((r) => r + 1)
  }

  const statusLabel = status === 'listening' ? t('website.chatListening')
    : status === 'thinking' ? t('website.chatThinking')
    : status === 'speaking' ? t('website.chatSpeaking') : t('website.chatReady')
  const food = CATEGORY_META.food
  const FoodIcon = food.icon
  const accident = CATEGORY_META.accident
  const AccidentIcon = accident.icon
  const blood = MODULE_META.blood
  const BloodIcon = blood.icon
  const lastIndex = count - 1

  return (
    <div ref={boxRef} className="mx-auto w-full max-w-sm">
      {/* scenario switch */}
      <div role="tablist" aria-label={t('website.chatLabel')} className="mb-3 grid grid-cols-2 gap-1 rounded-full bg-white p-1 shadow-card ring-1 ring-line">
        {(['food', 'accident'] as const).map((s) => {
          const meta = s === 'food' ? food : accident
          const Icon = meta.icon
          const active = scenario === s
          return (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => { autoSwitched.current = true; switchTo(s) }}
              className={clsx(
                'pk-press inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-2 text-[0.8rem] font-bold transition-colors min-[400px]:text-sm',
                active ? 'bg-brand-700 text-white shadow-card' : 'text-ink/75 hover:text-brand-700',
              )}
            >
              <span className="hidden size-6 shrink-0 items-center justify-center rounded-full text-white min-[400px]:inline-flex" style={{ background: meta.color }} aria-hidden>
                <Icon className="size-3.5" />
              </span>
              {t(s === 'food' ? 'website.chatTabFood' : 'website.chatTabAccident')}
            </button>
          )
        })}
      </div>

      <div className="overflow-hidden rounded-[2.2rem] bg-white shadow-lift ring-1 ring-line">
        {/* header: Hamdard + live status indicator */}
        <div className="flex items-center gap-3 border-b border-line bg-brand-50/60 px-4 py-3">
          <span className="relative inline-flex size-11 items-center justify-center rounded-full text-white" style={{ background: MODULE_META.hamdard.color }} aria-hidden>
            {status === 'speaking' && <span className="site-pulse absolute inset-0 rounded-full" />}
            <MessageCircleHeart className="relative size-6" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-black leading-tight text-ink">{t('website.chatHamdard')}</p>
            <p className="flex h-5 items-center gap-2 text-xs font-semibold text-brand-700" aria-live="polite">
              <VoiceWave state={status} className="h-3.5" />
              {statusLabel}
            </p>
          </div>
          <span className="rounded-full bg-white px-2 py-0.5 text-[0.7rem] font-bold text-muted ring-1 ring-line">{t('website.chatSample')}</span>
        </div>

        <ol ref={listRef} aria-label={t('website.chatLabel')} className="site-chat flex h-[26rem] flex-col gap-2.5 overflow-y-auto bg-bg/60 p-3 sm:h-[28rem]">
          {steps.slice(0, count).map((step, i) => (
            <li key={`${scenario}-${run}-${i}`} className="animate-fade-up">
              {(step.kind === 'user' || step.kind === 'hamdard') && (
                <Bubble
                  side={step.kind}
                  k={step.key}
                  speak={script.lang}
                  who={t(step.kind === 'user' ? 'website.chatYou' : 'website.chatHamdard')}
                  animate={step.kind === 'hamdard' && i === lastIndex && typing && !reduced}
                  onTyped={() => setTyping(false)}
                />
              )}
              {step.kind === 'chips' && (
                <div className="flex flex-wrap items-center gap-1.5 px-1">
                  <Chip icon={Users} label={t('website.chatChipServings')} color={food.color} />
                  <Chip icon={Clock} label={t('website.chatChipSafe', { time: safeUntil })} color={food.color} />
                  <AiLabel />
                </div>
              )}
              {step.kind === 'location' && (
                <div className="pk-card rounded-2xl p-2.5">
                  <p className="px-1 text-sm font-bold text-ink">{t('website.chatLocQ')}</p>
                  <div aria-hidden className="site-minimap relative mt-2 h-24 overflow-hidden rounded-xl">
                    <span className="absolute start-1/2 top-1/2 -translate-x-1/2 -translate-y-full rtl:translate-x-1/2">
                      <MapPin className="size-8 fill-brand-600 text-white drop-shadow" />
                    </span>
                  </div>
                  <p className="mt-2 flex items-center gap-1.5 px-1 text-sm font-semibold text-ink"><MapPin className="size-4 text-brand-600" aria-hidden />{t('website.chatLocPlace')}</p>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <span className="inline-flex min-h-11 items-center justify-center gap-1 rounded-xl bg-safe text-sm font-bold text-white"><CheckCircle2 className="size-4" aria-hidden />{t('website.chatLocYes')}</span>
                    <span className="inline-flex min-h-11 items-center justify-center gap-1 rounded-xl bg-white text-sm font-bold text-ink ring-1 ring-line"><Move className="size-4" aria-hidden />{t('website.chatLocMove')}</span>
                  </div>
                </div>
              )}
              {step.kind === 'action' && (
                <ActionCard icon={FoodIcon} color={food.color} title={t('website.chatAction')} sub={t('website.chatActionEta')} subIcon={Truck} />
              )}
              {step.kind === 'dispatch' && (
                <div className="rounded-2xl bg-white p-3 shadow-card ring-2 ring-danger/25">
                  <div className="flex items-center gap-3">
                    <span className="relative inline-flex size-10 shrink-0 items-center justify-center rounded-xl text-white" style={{ background: accident.color }} aria-hidden>
                      <span className="pk-ping rounded-xl text-danger" />
                      <AccidentIcon className="relative size-5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-black text-ink">{t('website.chatADispatch')}</span>
                      <span className="flex items-center gap-1 text-xs font-semibold text-muted"><Zap className="size-3.5 text-brand-600" aria-hidden />{t('website.chatADispatchNote')}</span>
                    </span>
                  </div>
                  <span className="mt-2 inline-flex rounded-full bg-amber-50 px-2 py-0.5 text-[0.7rem] font-bold text-amber-800 ring-1 ring-amber-200">{t('website.chatAUnconfirmed')}</span>
                </div>
              )}
              {step.kind === 'newinfo' && (
                <div className="flex justify-center">
                  <span className="site-newinfo inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-3 py-1.5 text-xs font-bold text-brand-800 ring-1 ring-brand-200">
                    <Zap className="size-3.5" aria-hidden />
                    {t('website.chatANewInfo')}
                  </span>
                </div>
              )}
              {step.kind === 'care' && (
                <div className="pk-card rounded-2xl p-3">
                  <div className="flex items-center gap-3">
                    <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl text-white" style={{ background: blood.color }} aria-hidden>
                      <BloodIcon className="size-5" />
                    </span>
                    <span className="min-w-0 flex-1 text-sm font-bold leading-snug text-ink">{t('website.chatACare')}</span>
                  </div>
                  <div className="mt-2 flex items-center gap-2"><AiLabel /><span className="text-[0.7rem] font-semibold text-muted">{t('website.chatACareNote')}</span></div>
                </div>
              )}
            </li>
          ))}
          {!done && status === 'thinking' && count > 0 && (
            <li className="animate-fade-in" aria-hidden>
              <span className="site-dots inline-flex items-center gap-1 rounded-2xl rounded-ss-md bg-white px-3 py-3 shadow-card ring-1 ring-line">
                <span /><span /><span />
              </span>
            </li>
          )}
        </ol>

        {/* the "mic" bar: what the person sees while Hamdard listens */}
        <div className="flex items-center gap-3 border-t border-line bg-white px-4 py-2.5">
          <span className={clsx('relative inline-flex size-10 shrink-0 items-center justify-center rounded-full text-white transition-colors', status === 'listening' ? 'bg-brand-600' : 'bg-brand-300')} aria-hidden>
            {status === 'listening' && <span className="pk-ping text-brand-400" />}
            <Mic className="relative size-5" />
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-muted">
            {status === 'listening' ? t('website.chatMicOn', { lang: translate(lang, script.lang === 'ur' ? 'website.chatLangUr' : 'website.chatLangEn') }) : t('website.chatMicHint')}
          </span>
          <VoiceWave state={status === 'listening' ? 'listening' : 'idle'} barClassName="bg-brand-400" />
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-muted">{t('website.chatMirror')}</p>
        <button
          type="button"
          onClick={() => switchTo(scenario)}
          disabled={!done || reduced}
          className={clsx('pk-press inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full bg-white px-4 text-sm font-bold text-ink shadow-card ring-1 ring-line transition-opacity hover:text-brand-700', (!done || reduced) && 'pointer-events-none opacity-0')}
        >
          <RotateCcw className="size-4" aria-hidden />
          {t('website.chatReplay')}
        </button>
      </div>
    </div>
  )
}

/** A chat line: the spoken language big, the other language small underneath (Urdu ⇄ English). */
function Bubble({ side, k, speak, who, animate, onTyped }: {
  side: 'user' | 'hamdard'; k: string; speak: 'ur' | 'en'; who: string; animate: boolean; onTyped: () => void
}) {
  const user = side === 'user'
  const other = speak === 'ur' ? 'en' : 'ur'
  const main = translate(speak, k)
  const gloss = translate(other, k)
  return (
    <div className={clsx('flex', user ? 'justify-end' : 'justify-start')}>
      <div
        className={clsx(
          'max-w-[86%] px-3.5 py-2 shadow-card',
          user ? 'rounded-2xl rounded-se-md bg-brand-600 text-white' : 'rounded-2xl rounded-ss-md bg-white text-ink ring-1 ring-line',
        )}
      >
        <span className="sr-only">{who}: </span>
        <span lang={speak} dir={speak === 'ur' ? 'rtl' : 'ltr'} className={clsx('block font-semibold', speak === 'ur' ? 'font-urdu text-[1.02rem] leading-[2]' : 'font-latin text-[0.98rem] leading-snug')}>
          {animate
            ? <Typewriter text={main} by={speak === 'ur' ? 'word' : 'char'} onDone={onTyped} />
            : main}
        </span>
        {gloss !== main && (
          <span lang={other} dir={other === 'ur' ? 'rtl' : 'ltr'} className={clsx('mt-0.5 block text-xs', other === 'ur' ? 'font-urdu leading-[1.9]' : 'font-latin leading-snug', user ? 'text-white/85' : 'text-muted')}>
            {gloss}
          </span>
        )}
      </div>
    </div>
  )
}

function Chip({ icon: Icon, label, color }: { icon: LucideIcon; label: string; color: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-white py-1 pe-3 ps-1.5 text-sm font-bold text-ink shadow-card ring-1 ring-line">
      <span className="inline-flex size-6 items-center justify-center rounded-full text-white" style={{ background: color }} aria-hidden>
        <Icon className="size-3.5" />
      </span>
      {label}
    </span>
  )
}

function ActionCard({ icon: Icon, color, title, sub, subIcon: SubIcon }: { icon: LucideIcon; color: string; title: string; sub: string; subIcon: LucideIcon }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl bg-white p-3 shadow-card ring-1 ring-safe/30">
      <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl text-white" style={{ background: color }} aria-hidden>
        <Icon className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-black text-ink">{title}</span>
        <span className="flex items-center gap-1 text-xs font-semibold text-muted"><SubIcon className="size-3.5" aria-hidden />{sub}</span>
      </span>
      <CheckCircle2 className="size-6 text-safe" aria-hidden />
    </div>
  )
}
