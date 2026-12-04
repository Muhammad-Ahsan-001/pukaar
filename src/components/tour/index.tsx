// Guided tours (driver.js): a short Urdu / English walkthrough the first time someone opens a screen, and a "?" button
// to replay it. Steps point at `[data-tour="…"]` anchors; steps whose anchor is missing (other layout, other role) are
// skipped, so one tour works on phones and laptops. Never runs on the SOS screen or while an alarm is showing.
import { driver, type DriveStep } from 'driver.js'
import 'driver.js/dist/driver.css'
import './tour.css'
import { HelpCircle } from 'lucide-react'
import { useCallback, useEffect, useRef } from 'react'
import { useI18n } from '../../lib/i18n'

export type TourId = 'website' | 'home' | 'dashboard' | 'command'

interface Step { el?: string; en: [string, string]; ur: [string, string]; side?: 'top' | 'bottom' | 'left' | 'right' }

const TOURS: Record<TourId, Step[]> = {
  website: [
    { en: ['Welcome to Pukaar', 'One call, reaches everyone. A 30-second tour of what you can try.'],
      ur: ['پکار میں خوش آمدید', 'ایک پکار، سب تک۔ 30 سیکنڈ میں دیکھیں آپ کیا آزما سکتے ہیں۔'] },
    { el: 'talk', en: ['Talk to Hamdard', 'Report anything by speaking in Urdu, Roman Urdu or English. Hamdard asks at most 3 short questions.'],
      ur: ['ہمدرد سے بات کریں', 'اردو، رومن اردو یا انگریزی میں بول کر کچھ بھی رپورٹ کریں۔ ہمدرد زیادہ سے زیادہ 3 مختصر سوال پوچھتا ہے۔'] },
    { el: 'judge', en: ['Judge Quick Access', 'One tap opens any role: Citizen, Rescue 1122, Police, Hospital, Pharmacy, NGO or Command Centre. No password.'],
      ur: ['ججز کے لیے فوری رسائی', 'ایک ٹیپ سے کوئی بھی کردار کھولیں: شہری، ریسکیو 1122، پولیس، ہسپتال، فارمیسی، این جی او یا کمانڈ سینٹر۔ پاس ورڈ نہیں۔'] },
    { el: 'features', en: ['Everything in one place', 'Reports, SOS, blood (Qatra), medicine (Mil Gayi), food rescue and the Command Centre.'],
      ur: ['سب کچھ ایک جگہ', 'رپورٹ، SOS، خون (قطرہ)، دوا (مل گئی)، کھانا اور کمانڈ سینٹر۔'] },
    { el: 'sos', en: ['SOS for emergencies', 'Hold to send an alert with your live location. Works silently too.'],
      ur: ['ایمرجنسی کے لیے SOS', 'دبا کر رکھیں، آپ کی لائیو جگہ کے ساتھ الرٹ جاتا ہے۔ خاموشی سے بھی چلتا ہے۔'] },
  ],
  home: [
    { el: 'talk', en: ['Start here', 'Tap and speak. Hamdard understands Urdu, Roman Urdu and English, and files the report for you.'],
      ur: ['یہاں سے شروع کریں', 'ٹیپ کریں اور بولیں۔ ہمدرد اردو، رومن اردو اور انگریزی سمجھتا ہے اور آپ کی رپورٹ خود بھیجتا ہے۔'] },
    { el: 'type', en: ['Prefer typing?', 'Chat with Hamdard by text, with quick-reply buttons.'],
      ur: ['لکھنا پسند ہے؟', 'ہمدرد سے لکھ کر بات کریں، فوری جواب کے بٹنوں کے ساتھ۔'] },
    { el: 'tiles', en: ['Quick reports', 'Pick what happened (fire, accident, food…) and Hamdard already knows the topic.'],
      ur: ['فوری رپورٹ', 'منتخب کریں کیا ہوا (آگ، حادثہ، کھانا…)، ہمدرد کو موضوع پہلے سے معلوم ہوگا۔'] },
    { el: 'sos', en: ['SOS', 'For danger to you: hold for 2 seconds, then a 5-second countdown you can cancel.'],
      ur: ['SOS', 'اپنے لیے خطرے میں: 2 سیکنڈ دبائیں، پھر 5 سیکنڈ کی گنتی جسے آپ روک سکتے ہیں۔'] },
    { el: 'modules', en: ['Blood, medicine, map', 'Qatra finds blood donors, Mil Gayi finds medicine at nearby pharmacies, and the map shows live incidents.'],
      ur: ['خون، دوا، نقشہ', 'قطرہ خون کے عطیہ دہندگان ڈھونڈتا ہے، مل گئی قریبی فارمیسی سے دوا، اور نقشہ لائیو واقعات دکھاتا ہے۔'] },
    { el: 'calls', en: ['Direct calls', 'Call 1122, 15, 16 or 115 in one tap, even without internet.'],
      ur: ['براہِ راست کال', 'ایک ٹیپ میں 1122، 15، 16 یا 115 پر کال کریں، انٹرنیٹ کے بغیر بھی۔'] },
  ],
  dashboard: [
    { en: ['Responder dashboard', 'New emergencies for your unit appear here in real time.'],
      ur: ['ریسپانڈر ڈیش بورڈ', 'آپ کی یونٹ کے لیے نئی ایمرجنسیاں یہاں فوراً آتی ہیں۔'] },
    { el: 'shift', en: ['Start your shift first', 'This turns on the alarm sound and keeps the screen awake, so you never miss an alert.'],
      ur: ['پہلے ڈیوٹی شروع کریں', 'اس سے الارم کی آواز چالو ہوتی ہے اور اسکرین جاگتی رہتی ہے، تاکہ کوئی الرٹ نہ چھوٹے۔'] },
    { el: 'panel-queue', en: ['Incident queue', 'Each card: what happened, where, how long ago, and key facts like "2 trapped".'],
      ur: ['واقعات کی فہرست', 'ہر کارڈ: کیا ہوا، کہاں، کتنی دیر پہلے، اور اہم باتیں جیسے "2 پھنسے ہوئے"۔'] },
    { el: 'panel-map', en: ['Live map', 'Drag the dividers to resize, or collapse a panel. Your layout is remembered.'],
      ur: ['لائیو نقشہ', 'حصوں کو کھینچ کر چھوٹا بڑا کریں یا بند کریں۔ آپ کی ترتیب یاد رہتی ہے۔'] },
    { el: 'panel-detail', en: ['Details and actions', 'Acknowledge, start and resolve here. "Why this?" shows why the AI and the rules chose your unit.'],
      ur: ['تفصیل اور کارروائی', 'یہاں قبول، شروع اور حل کریں۔ "کیوں؟" بتاتا ہے کہ AI اور قواعد نے آپ کی یونٹ کیوں چنی۔'] },
  ],
  command: [
    { en: ['Command Centre', 'The whole city at a glance: live incidents, delays, duplicates and shortages.'],
      ur: ['کمانڈ سینٹر', 'پورا شہر ایک نظر میں: لائیو واقعات، تاخیر، دہری رپورٹیں اور کمی۔'] },
    { el: 'advisor', en: ['Command Advisor', 'Suggested next actions, such as "Escalate to next unit", run in one click and are logged.'],
      ur: ['کمانڈ ایڈوائزر', 'اگلے قدم کی تجاویز، جیسے "اگلی یونٹ کو بھیجیں"، ایک کلک میں ہوتی ہیں اور ریکارڈ ہوتی ہیں۔'] },
    { el: 'cmd-map', en: ['Coverage map', 'Turn on the coverage layer to see areas more than 15 minutes from Rescue 1122 or a fire station.'],
      ur: ['کوریج کا نقشہ', 'کوریج کی تہہ چالو کریں، وہ علاقے دیکھیں جو ریسکیو 1122 یا فائر اسٹیشن سے 15 منٹ سے زیادہ دور ہیں۔'] },
  ],
}

const seenKey = (id: TourId) => `pukaar.tour.${id}.v1`
function wasSeen(id: TourId): boolean { try { return localStorage.getItem(seenKey(id)) === '1' } catch { return true } }
function markSeen(id: TourId) { try { localStorage.setItem(seenKey(id), '1') } catch { /* private mode */ } }

/** Starts the tour now (replay from the "?" button) or only the first time (auto). */
export function startTour(id: TourId, lang: 'ur' | 'en', opts: { force?: boolean } = {}): void {
  if (typeof document === 'undefined') return
  if (!opts.force && wasSeen(id)) return
  if (/\/sos(\/|$)/.test(window.location.pathname) || document.querySelector('[data-alarm-open="1"]')) return
  const steps: DriveStep[] = TOURS[id]
    .filter((s) => !s.el || document.querySelector(`[data-tour="${s.el}"]`))
    .map((s) => {
      const [title, description] = lang === 'ur' ? s.ur : s.en
      return {
        element: s.el ? `[data-tour="${s.el}"]` : undefined,
        popover: { title, description, side: s.side ?? 'bottom', align: 'center' },
      }
    })
  if (steps.length < 2) return
  markSeen(id)
  const ur = lang === 'ur'
  const d = driver({
    steps,
    showProgress: true,
    progressText: ur ? '{{current}} / {{total}}' : '{{current}} of {{total}}',
    nextBtnText: ur ? 'آگے' : 'Next',
    prevBtnText: ur ? 'پیچھے' : 'Back',
    doneBtnText: ur ? 'ٹھیک ہے' : 'Got it',
    allowClose: true,
    overlayOpacity: 0.45,
    stagePadding: 6,
    stageRadius: 16,
    smoothScroll: true,
    popoverClass: ur ? 'pukaar-tour pukaar-tour-ur' : 'pukaar-tour',
  })
  d.drive()
}

/** Auto-run once per device after the screen has rendered, plus a small "?" button to replay. */
export function TourLauncher({ id, ready = true, className }: { id: TourId; ready?: boolean; className?: string }) {
  const { lang } = useI18n()
  const started = useRef(false)
  useEffect(() => {
    if (!ready || started.current) return
    started.current = true
    const timer = window.setTimeout(() => startTour(id, lang), 1200)
    return () => window.clearTimeout(timer)
  }, [id, ready, lang])
  const replay = useCallback(() => startTour(id, lang, { force: true }), [id, lang])
  return (
    <button
      type="button"
      onClick={replay}
      aria-label={lang === 'ur' ? 'رہنمائی دوبارہ دیکھیں' : 'Show the guided tour'}
      title={lang === 'ur' ? 'رہنمائی' : 'Guided tour'}
      className={className ?? 'fixed bottom-[max(1rem,env(safe-area-inset-bottom))] start-3 z-30 inline-flex size-11 items-center justify-center rounded-full bg-white text-brand-700 shadow-md ring-1 ring-slate-200 transition hover:text-brand-800 active:scale-95'}
    >
      <HelpCircle className="size-6" aria-hidden />
    </button>
  )
}
