import clsx from 'clsx'
import { BadgeCheck, CheckCircle2, Clock, Ear, Languages, MapPin, MessageCircleHeart, Move, RotateCcw, Truck, Users, type LucideIcon } from 'lucide-react'
import { useInView } from 'motion/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { CATEGORY_META, MODULE_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import { fmtPk } from '../../lib/time'
import { AiLabel } from '../ui'
import { prefersReducedMotion, Reveal } from '../landing/shared'

/** The §12 food demo, as Hamdard really runs it: servings → time → location card + confirm → NGO alerted. */
type Step =
  | { kind: 'user'; key: string; roman: string }
  | { kind: 'hamdard'; key: string; roman: string }
  | { kind: 'chips' }
  | { kind: 'location' }
  | { kind: 'action' }

const SCRIPT: Step[] = [
  { kind: 'user', key: 'website.chatU1', roman: 'Shaadi hall mein khana bach gaya hai' },
  { kind: 'hamdard', key: 'website.chatH1', roman: 'Bohat shukriya. Kitne logon ka hoga?' },
  { kind: 'user', key: 'website.chatU2', roman: '80' },
  { kind: 'hamdard', key: 'website.chatH2', roman: 'Kab tak theek rahega?' },
  { kind: 'user', key: 'website.chatU3', roman: '6 ghante' },
  { kind: 'chips' },
  { kind: 'location' },
  { kind: 'user', key: 'website.chatLocYes', roman: 'Haan, yahi jagah' },
  { kind: 'hamdard', key: 'website.chatH3', roman: 'Ho gaya. Maine food bank ko bata diya hai.' },
  { kind: 'action' },
]

type Status = 'listening' | 'thinking' | 'speaking' | 'idle'

const POINTS: [LucideIcon, string][] = [
  [Languages, 'website.hp1'],
  [MessageCircleHeart, 'website.hp2'],
  [MapPin, 'website.hp3'],
  [BadgeCheck, 'website.hp4'],
]

/** Delay before step i appears, and the status shown while waiting for it. */
function pace(step: Step): { wait: number; status: Status } {
  switch (step.kind) {
    case 'user': return { wait: 1300, status: 'listening' }
    case 'hamdard': return { wait: 1000, status: 'thinking' }
    default: return { wait: 800, status: 'thinking' }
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
              <li key={key} className="flex items-center gap-3 rounded-2xl bg-white p-3 shadow-card ring-1 ring-line">
                <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700" aria-hidden>
                  <Icon className="size-5" />
                </span>
                <span className="text-[0.95rem] font-bold leading-snug text-ink">{t(key)}</span>
              </li>
            ))}
          </ul>
        </Reveal>
        <Reveal delay={0.1}>
          <ChatDemo />
        </Reveal>
      </div>
    </section>
  )
}

function ChatDemo() {
  const { t, lang } = useI18n()
  const boxRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLOListElement>(null)
  const inView = useInView(boxRef, { once: true, amount: 0.35 })
  const reduced = useMemo(() => prefersReducedMotion(), [])
  const [shown, setShown] = useState(reduced ? SCRIPT.length : 0)
  const [status, setStatus] = useState<Status>('idle')
  const [run, setRun] = useState(0)
  // "safe until" = now + 6 h, shown in Pakistan time like the real chip (src/lib/time.ts)
  const safeUntil = useMemo(() => fmtPk(new Date(Date.now() + 6 * 3600_000).toISOString(), lang), [lang])

  useEffect(() => {
    if (!inView || reduced) return
    // after a Hamdard line: "speaking" for a moment, then the next step's own status (listening / thinking)
    const spoke = shown > 0 && SCRIPT[shown - 1].kind === 'hamdard'
    const speakMs = spoke ? 1100 : 0
    if (shown >= SCRIPT.length) {
      setStatus(spoke ? 'speaking' : 'idle')
      const id = window.setTimeout(() => setStatus('idle'), speakMs)
      return () => window.clearTimeout(id)
    }
    const { wait, status: next } = pace(SCRIPT[shown])
    setStatus(spoke ? 'speaking' : next)
    const t1 = window.setTimeout(() => setStatus(next), speakMs)
    const t2 = window.setTimeout(() => setShown((n) => n + 1), shown === 0 ? 500 : speakMs + wait)
    return () => { window.clearTimeout(t1); window.clearTimeout(t2) }
  }, [inView, reduced, shown, run])

  // keep the newest line in view inside the phone frame (not the page)
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' })
  }, [shown, reduced])

  const replay = () => { setShown(0); setRun((r) => r + 1) }
  const done = shown >= SCRIPT.length
  const statusLabel = status === 'listening' ? t('website.chatListening')
    : status === 'thinking' ? t('website.chatThinking')
    : status === 'speaking' ? t('website.chatSpeaking') : null
  const food = CATEGORY_META.food
  const FoodIcon = food.icon

  return (
    <div ref={boxRef} className="mx-auto w-full max-w-sm">
      <div className="overflow-hidden rounded-[2.2rem] bg-white shadow-lift ring-1 ring-line">
        {/* header: Hamdard + live status indicator */}
        <div className="flex items-center gap-3 border-b border-line bg-brand-50/60 px-4 py-3">
          <span className="relative inline-flex size-11 items-center justify-center rounded-full text-white" style={{ background: MODULE_META.hamdard.color }} aria-hidden>
            <MessageCircleHeart className="size-6" />
            {status !== 'idle' && <span className="site-pulse absolute inset-0 rounded-full" />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-black leading-tight text-ink">{t('website.chatHamdard')}</p>
            <p className="flex h-5 items-center gap-1.5 text-xs font-semibold text-brand-700" aria-live="polite">
              {statusLabel && <><Ear className="size-3.5" aria-hidden />{statusLabel}</>}
            </p>
          </div>
          <span className="rounded-full bg-white px-2 py-0.5 text-[0.7rem] font-bold text-muted ring-1 ring-line">{t('website.chatSample')}</span>
        </div>

        <ol ref={listRef} aria-label={t('website.chatLabel')} className="site-chat flex h-[27rem] flex-col gap-2.5 overflow-y-auto bg-bg/60 p-3 sm:h-[29rem]">
          {SCRIPT.slice(0, shown).map((step, i) => (
            <li key={`${run}-${i}`} className="site-chat-in">
              {step.kind === 'user' && (
                <Bubble side="user" main={lang === 'en' ? step.roman : t(step.key)} gloss={lang === 'en' && step.roman !== t(step.key) ? t(step.key) : null} who={t('website.chatYou')} />
              )}
              {step.kind === 'hamdard' && (
                <Bubble side="hamdard" main={lang === 'en' ? step.roman : t(step.key)} gloss={lang === 'en' ? t(step.key) : null} who={t('website.chatHamdard')} />
              )}
              {step.kind === 'chips' && (
                <div className="flex flex-wrap items-center gap-1.5 px-1">
                  <Chip icon={Users} label={t('website.chatChipServings')} />
                  <Chip icon={Clock} label={t('website.chatChipSafe', { time: safeUntil })} />
                  <AiLabel />
                </div>
              )}
              {step.kind === 'location' && (
                <div className="rounded-2xl bg-white p-2.5 shadow-card ring-1 ring-line">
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
                <div className="flex items-center gap-3 rounded-2xl bg-white p-3 shadow-card ring-1 ring-safe/30">
                  <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl text-white" style={{ background: food.color }} aria-hidden>
                    <FoodIcon className="size-5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-black text-ink">{t('website.chatAction')}</span>
                    <span className="flex items-center gap-1 text-xs font-semibold text-muted"><Truck className="size-3.5" aria-hidden />{t('website.chatActionEta')}</span>
                  </span>
                  <CheckCircle2 className="size-6 text-safe" aria-hidden />
                </div>
              )}
            </li>
          ))}
          {!done && status === 'thinking' && shown > 0 && (
            <li className="site-chat-in" aria-hidden>
              <span className="site-dots inline-flex items-center gap-1 rounded-2xl rounded-ss-md bg-white px-3 py-3 shadow-card ring-1 ring-line">
                <span /><span /><span />
              </span>
            </li>
          )}
        </ol>
      </div>
      <div className={clsx('mt-3 flex justify-center transition-opacity', done && !reduced ? 'opacity-100' : 'pointer-events-none opacity-0')}>
        <button type="button" onClick={replay} tabIndex={done && !reduced ? 0 : -1}
          className="inline-flex min-h-11 items-center gap-2 rounded-full bg-white px-4 text-sm font-bold text-ink shadow-card ring-1 ring-line hover:text-brand-700">
          <RotateCcw className="size-4" aria-hidden />
          {t('website.chatReplay')}
        </button>
      </div>
    </div>
  )
}

function Bubble({ side, main, gloss, who }: { side: 'user' | 'hamdard'; main: string; gloss: string | null; who: string }) {
  const user = side === 'user'
  return (
    <div className={clsx('flex', user ? 'justify-end' : 'justify-start')}>
      <div
        className={clsx(
          'max-w-[85%] px-3.5 py-2 shadow-card',
          user ? 'rounded-2xl rounded-se-md bg-brand-600 text-white' : 'rounded-2xl rounded-ss-md bg-white text-ink ring-1 ring-line',
        )}
      >
        <span className="sr-only">{who}: </span>
        <span className="block text-[0.98rem] font-semibold">{main}</span>
        {gloss && <span className={clsx('block text-xs', user ? 'text-white/85' : 'text-muted')}>{gloss}</span>}
      </div>
    </div>
  )
}

function Chip({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-white py-1 pe-3 ps-1.5 text-sm font-bold text-ink shadow-card ring-1 ring-line">
      <span className="inline-flex size-6 items-center justify-center rounded-full text-white" style={{ background: CATEGORY_META.food.color }} aria-hidden>
        <Icon className="size-3.5" />
      </span>
      {label}
    </span>
  )
}
