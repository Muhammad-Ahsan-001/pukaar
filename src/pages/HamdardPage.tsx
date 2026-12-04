// /app/hamdard?mode=voice|text&category=<PlaybookKey>&report=<id> — the Hamdard conversation (docs/CONTRACT-PUKAAR.md
// §2.3, §5, §6.1). Owner: W3. Voice-first: the page opens talking (Realtime over WebRTC, turn-based fallback), shows
// live transcript bubbles, a listening / thinking / speaking orb, the cards Hamdard creates (location confirm,
// AI-assessed facts, who has been told) and quick-reply chips; typing is always one tap away.
// §6.2 mounts: AttrChips (W5) and WhyThisButton (W6) inside ToolUiCards, EmergencyCallButtons (W7).
import clsx from 'clsx'
import { ArrowLeft, CloudOff, FileText, Keyboard, Mic, Phone, PhoneOff, RotateCcw, Settings2, WifiOff, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  LocationConfirmCard, QuickReplyChips, StatusIndicator, StatusOrb, statusLabelKey, TextComposer, ToolUiCards, TranscriptBubbles,
} from '../components/hamdard'
import { EmergencyCallButtons } from '../components/sos/EmergencyCallButtons'
import { AiLabel, CategoryIcon, Sheet } from '../components/ui'
import { HamdardSettings } from '../components/hamdard/HamdardSettings'
import { useHamdardSession, type HamdardNotice } from '../hooks/useHamdardSession'
import { CATEGORY_META, MODULE_META } from '../lib/categories'
import { PLAYBOOK_KEYS, type Category, type ConversationMode, type PlaybookKey, type ToolUi } from '../lib/contract'
import { useI18n } from '../lib/i18n'
import { canAutoplay } from '../lib/voice/player'
import { isWeakNetwork, readLowData } from '../lib/hamdard/voices'
import '../components/hamdard/hamdard.css'

function parseCategory(v: string | null): PlaybookKey | null {
  return v && (PLAYBOOK_KEYS as string[]).includes(v) ? (v as PlaybookKey) : null
}

function metaFor(c: PlaybookKey) {
  if (c in CATEGORY_META) return CATEGORY_META[c as Category]
  return c === 'blood' ? MODULE_META.blood : c === 'medicine' ? MODULE_META.medicine : MODULE_META.sos
}

/** Scrolls its child into view once (the location card must not appear below the fold). */
function IntoView({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }) }, [])
  return <div ref={ref}>{children}</div>
}

const NOTICE_ICON: Partial<Record<HamdardNotice, typeof WifiOff>> = { offline: WifiOff, weakNetwork: WifiOff, turnFailed: CloudOff, uploadFailed: CloudOff }

export default function HamdardPage() {
  const { t, pick, toggleLang } = useI18n()
  const nav = useNavigate()
  const [params] = useSearchParams()
  const category = parseCategory(params.get('category'))
  const reportParam = params.get('report')
  const initialMode: ConversationMode = params.get('mode') === 'text' ? 'text' : 'realtime'
  const s = useHamdardSession({ mode: initialMode, categoryHint: category, reportId: reportParam })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [callsOpen, setCallsOpen] = useState(false)
  const [composerOpen, setComposerOpen] = useState(false)

  // Open talking. Browsers allow mic + audio only after a user gesture, which the tap on the home screen was; a cold
  // start (PWA shortcut, reload) shows a big start button instead. Text mode needs no gesture.
  const { start } = s
  useEffect(() => {
    if (initialMode === 'text' || canAutoplay()) void start()
  }, [start, initialMode])

  const hasTurns = s.turns.some((x) => x.role === 'user' || x.role === 'hamdard')
  const locationReqs = useMemo(
    () => s.ui.filter((u): u is Extract<ToolUi, { type: 'location_confirm' }> => u.type === 'location_confirm'),
    [s.ui],
  )

  // Keep the newest turn AND the cards under it on screen: the cards (what Hamdard understood, who has been told)
  // render below the transcript, so scrolling only to the last bubble left them below the fold. Scroll to the bottom,
  // but never past the top of the newest bubble. A pending location card scrolls itself (IntoView).
  const mainRef = useRef<HTMLElement>(null)
  const lastTurn = s.turns[s.turns.length - 1]
  const uiKey = useMemo(() => JSON.stringify(s.ui).length, [s.ui])
  const scrollKey = `${s.turns.length}:${lastTurn?.text.length ?? 0}:${s.ui.length}:${uiKey}`
  const locationPending = locationReqs.length > 0
  useEffect(() => {
    const el = mainRef.current
    if (!el || locationPending) return
    const id = requestAnimationFrame(() => {
      const bubbles = el.querySelectorAll<HTMLElement>('[data-turn]')
      const newest = bubbles[bubbles.length - 1]
      const bottom = el.scrollHeight - el.clientHeight
      const cap = newest ? newest.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 12 : bottom
      el.scrollTo({ top: Math.max(0, Math.min(bottom, cap)), behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(id)
  }, [scrollKey, locationPending])
  const voiceMode = s.mode !== 'text' && !s.silent
  const ended = !s.started && hasTurns && s.status !== 'error'
  const showComposer = !voiceMode || composerOpen
  const busy = s.status === 'thinking' || s.status === 'connecting'
  const NoticeIcon = (s.notice && NOTICE_ICON[s.notice]) || CloudOff

  const goBack = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx > 0) nav(-1)
    else nav('/home')
  }

  const mainLabel = s.mode === 'turn'
    ? (s.status === 'listening' ? t('hamdard.tapToSend') : s.status === 'speaking' ? t('hamdard.tapToInterrupt') : t(statusLabelKey(s.status, s.mode, { ended })))
    : t(statusLabelKey(s.status, s.mode, { micMuted: s.micMuted, ended }))
  const mainAria = !s.started ? t('hamdard.startNow')
    : s.mode === 'realtime' ? (s.micMuted ? t('hamdard.micUnmute') : t('hamdard.micMute'))
      : s.status === 'listening' ? t('hamdard.tapToSend') : t('hamdard.tapToTalk')

  return (
    <div className="flex h-full flex-col bg-[var(--color-bg,#fbf8f3)]">
      {/* ---- header */}
      <header className="z-20 flex items-center gap-2 border-b border-slate-200 bg-white/95 px-2 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] backdrop-blur">
        <button
          type="button"
          onClick={goBack}
          aria-label={t('hamdard.back')}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-slate-100"
        >
          <ArrowLeft className="size-6 rtl:rotate-180" aria-hidden />
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <StatusOrb status={s.status} mode={s.mode} size={36} micMuted={s.micMuted} />
          <div className="min-w-0">
            <h1 className="hd-ur-lh truncate text-lg font-bold leading-tight text-ink">{t('hamdard.title')}</h1>
            <div className="flex min-w-0 items-center gap-1.5">
              <p className="hd-ur-lh truncate text-sm leading-tight text-slate-500">{t('hamdard.subtitle')}</p>
              <AiLabel className="shrink-0 !px-1.5 !py-0 !text-[11px]" />
            </div>
          </div>
        </div>
        <button type="button" onClick={toggleLang} className="min-h-11 shrink-0 rounded-full px-3 text-sm font-semibold text-ink hover:bg-slate-100">
          {t('common.language')}
        </button>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label={t('hamdard.settings')}
          title={t('hamdard.settings')}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-slate-100"
        >
          <Settings2 className="size-5" aria-hidden />
        </button>
      </header>

      {/* ---- conversation */}
      <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto flex w-full max-w-xl flex-col gap-4 px-4 py-4">
          {category && (
            <div className="flex items-center gap-2 self-center rounded-full bg-white px-3 py-1.5 shadow-sm ring-1 ring-slate-200">
              {category in CATEGORY_META ? <CategoryIcon category={category as Category} size={28} /> : null}
              <span className="font-semibold text-ink">{pick(metaFor(category).en, metaFor(category).ur)}</span>
            </div>
          )}

          {s.error && (
            <section className="flex flex-col gap-3 rounded-3xl bg-white p-4 shadow-sm ring-1 ring-amber-200" role="alert">
              <div className="flex items-start gap-3">
                <CloudOff className="mt-1 size-7 shrink-0 text-amber-600" aria-hidden />
                <div>
                  <h2 className="text-lg font-bold text-ink">{s.error.title}</h2>
                  <p className="text-base text-slate-700">{s.error.body}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => nav('/report')}
                className="inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl bg-brand-700 px-4 text-lg font-bold text-white shadow-md"
              >
                <FileText className="size-6" aria-hidden /> {t('hamdard.useForm')}
              </button>
              {!s.error.isQuota && (
                <button type="button" onClick={() => { void s.start() }} className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-white font-semibold ring-1 ring-slate-200">
                  <RotateCcw className="size-5" aria-hidden /> {t('hamdard.retry')}
                </button>
              )}
              <EmergencyCallButtons />
            </section>
          )}

          {!hasTurns && !s.error && (
            <div className="flex flex-col items-center gap-4 py-8 text-center">
              {s.started ? (
                <StatusIndicator status={s.status} mode={s.mode} level={s.level} micMuted={s.micMuted} size={128} />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => { void s.start() }}
                    aria-label={t('hamdard.startNow')}
                    className="rounded-full transition active:scale-95"
                  >
                    <StatusOrb status="idle" mode={s.mode} size={128} />
                  </button>
                  <p className="text-xl font-bold text-ink">{t('hamdard.startNow')}</p>
                  <p className="max-w-xs text-base text-slate-600">{t('hamdard.startHint')}</p>
                </>
              )}
            </div>
          )}

          {hasTurns && <TranscriptBubbles turns={s.turns} autoScroll={false} />}

          <ToolUiCards ui={s.ui} reportId={s.reportId} clusterId={s.clusterId} links={s.links} />

          {locationReqs.map((req) => (
            <IntoView key={req.call_id}>
              <LocationConfirmCard req={req} onResult={(r) => s.resolveLocation(req.call_id, r)} />
            </IntoView>
          ))}
        </div>
      </main>

      {/* ---- dock: hints, chips, controls */}
      <footer className="border-t border-slate-200 bg-white/95 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 backdrop-blur">
        <div className="mx-auto flex w-full max-w-xl flex-col gap-2">
          {s.notice && (
            <div className="flex items-start gap-2 rounded-2xl bg-amber-50 px-3 py-2 text-amber-900" role="status">
              <NoticeIcon className="mt-0.5 size-5 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-base font-semibold">{t(`hamdard.notice_${s.notice}`)}</p>
                {(s.notice === 'turnFailed' || s.notice === 'uploadFailed' || s.notice === 'offline') && (
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {s.notice === 'turnFailed' && (
                      <button type="button" onClick={s.retry} className="inline-flex min-h-10 items-center gap-1.5 rounded-full bg-white px-3 text-sm font-semibold ring-1 ring-amber-200">
                        <RotateCcw className="size-4" aria-hidden /> {t('hamdard.retry')}
                      </button>
                    )}
                    <button type="button" onClick={() => nav('/report')} className="inline-flex min-h-10 items-center gap-1.5 rounded-full bg-white px-3 text-sm font-semibold ring-1 ring-amber-200">
                      <FileText className="size-4" aria-hidden /> {t('hamdard.useForm')}
                    </button>
                    <button type="button" onClick={() => setCallsOpen(true)} className="inline-flex min-h-10 items-center gap-1.5 rounded-full bg-white px-3 text-sm font-semibold text-red-700 ring-1 ring-red-200">
                      <Phone className="size-4" aria-hidden /> {t('hamdard.emergencyNow')}
                    </button>
                  </div>
                )}
              </div>
              <button type="button" onClick={s.dismissNotice} aria-label={t('common.close')} className="inline-flex size-9 shrink-0 items-center justify-center rounded-full hover:bg-amber-100">
                <X className="size-4" aria-hidden />
              </button>
            </div>
          )}

          {s.silent && (
            <div className="flex items-center gap-2 rounded-2xl bg-slate-100 px-3 py-2">
              <p className="min-w-0 flex-1 text-sm text-slate-700"><b>{t('hamdard.silentOn')}</b> · {t('hamdard.silentHint')}</p>
            </div>
          )}

          {!locationReqs.length && <QuickReplyChips chips={s.quickReplies} onPick={s.sendQuickReply} disabled={s.status === 'error'} />}

          {showComposer && s.status !== 'error' && (
            <div className="flex items-end gap-2">
              {!voiceMode && !s.silent && (
                <button
                  type="button"
                  onClick={s.toggleMic}
                  aria-label={t('hamdard.modeVoice')}
                  title={t('hamdard.modeVoice')}
                  className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-700 ring-1 ring-brand-100"
                >
                  <Mic className="size-5" aria-hidden />
                </button>
              )}
              <TextComposer className="flex-1" onSend={s.sendText} disabled={s.status === 'thinking'} autoFocus={!voiceMode || composerOpen} />
            </div>
          )}

          {voiceMode && s.status !== 'error' && (
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setComposerOpen((v) => !v)}
                  aria-label={t('hamdard.modeText')}
                  aria-pressed={composerOpen}
                  title={t('hamdard.modeText')}
                  className={clsx('inline-flex size-12 items-center justify-center rounded-full ring-1', composerOpen ? 'bg-brand-50 text-brand-700 ring-brand-100' : 'bg-white text-ink ring-slate-200')}
                >
                  <Keyboard className="size-5" aria-hidden />
                </button>
              </div>
              <div className="flex flex-col items-center gap-1">
                <button
                  type="button"
                  onClick={() => { if (!s.started) void s.start(); else s.toggleMic() }}
                  disabled={s.status === 'connecting'}
                  aria-label={mainAria}
                  className="rounded-full transition active:scale-95 disabled:opacity-90"
                >
                  <StatusOrb status={s.started ? s.status : 'idle'} mode={s.mode} level={s.level} micMuted={s.micMuted} size={76} />
                </button>
                <span className="max-w-[12rem] truncate text-sm font-semibold text-slate-700" role="status" aria-live="polite">
                  {s.started ? mainLabel : t('hamdard.startNow')}
                </span>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCallsOpen((v) => !v)}
                  aria-label={t('hamdard.callTitle')}
                  aria-expanded={callsOpen}
                  title={t('hamdard.callTitle')}
                  className="inline-flex size-12 items-center justify-center rounded-full bg-white text-red-700 ring-1 ring-red-200"
                >
                  <Phone className="size-5" aria-hidden />
                </button>
                {s.started ? (
                  <button
                    type="button"
                    onClick={s.stop}
                    aria-label={t('hamdard.hangUp')}
                    title={t('hamdard.hangUp')}
                    className="inline-flex size-12 items-center justify-center rounded-full bg-slate-700 text-white shadow"
                  >
                    <PhoneOff className="size-5" aria-hidden />
                  </button>
                ) : hasTurns ? (
                  <button
                    type="button"
                    onClick={() => { void s.start() }}
                    aria-label={t('hamdard.startAgain')}
                    title={t('hamdard.startAgain')}
                    className="inline-flex size-12 items-center justify-center rounded-full bg-brand-700 text-white shadow"
                  >
                    <RotateCcw className="size-5" aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>
          )}

          {busy && !voiceMode && (
            <p className="text-center text-sm font-semibold text-slate-500" role="status">{t(statusLabelKey(s.status, s.mode))}</p>
          )}

          {(callsOpen || (!voiceMode && s.status === 'error')) && !s.error && (
            <div className="pt-1"><EmergencyCallButtons compact /></div>
          )}

          {!voiceMode && !callsOpen && !s.error && (
            <button type="button" onClick={() => setCallsOpen(true)} className="self-center text-sm font-semibold text-red-700 underline-offset-2 hover:underline">
              {t('hamdard.callTitle')}
            </button>
          )}

          {s.mode === 'turn' && voiceMode && (readLowData() || isWeakNetwork()) && (
            <p className="text-center text-xs text-slate-500">{t('hamdard.lowDataOn')}</p>
          )}
        </div>
      </footer>

      <Sheet open={settingsOpen} onClose={() => setSettingsOpen(false)} title={t('hamdard.settings')}>
        <HamdardSettings />
      </Sheet>
    </div>
  )
}
