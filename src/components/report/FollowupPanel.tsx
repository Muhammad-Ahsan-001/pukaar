// After a direct submit: Hamdard asks the missing slots, one short question at a time (contract §5.4, §10.2):
// hamdard {action:'followup', report_id} while followup.needed, at most 3 questions. Answers by big quick-reply
// chips, voice (record → upload → audio_path) or a short text; "Pata nahi" is always accepted. Every answer becomes a
// report_attribute on the server (source agent_question) and appears live in the chips above (realtime).
// If the Hamdard service is unavailable the panel steps aside quietly (the report itself is already placed).
import clsx from 'clsx'
import { CircleHelp, Keyboard, Loader2, Mic, Send, Square, Volume2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useLocationMode } from '../../hooks/useLocationMode'
import { classifyTake, useRecorder, type TakeResult } from '../../hooks/useRecorder'
import { friendlyAiError, isAiQuota } from '../../lib/aiErrors'
import { api } from '../../lib/api'
import { hamdard } from '../../lib/api/hamdard'
import type { HamdardTurnResponse, QuickReplyChip, SlotSpec } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { uploadVoiceTurn } from '../../lib/media'
import { buzz, playUrl, stopVoice } from '../../lib/voice/player'
import { isDisguised } from '../../lib/disguise'

const MAX_Q = 3
const AUDIO_KEY = 'followup-q'

type View =
  | { kind: 'loading' }
  | { kind: 'ask'; text: string; audio?: string; chips: QuickReplyChip[]; left: number }
  | { kind: 'sending' }
  | { kind: 'done' }
  | { kind: 'hidden' }
  | { kind: 'error'; title: string; body: string }

function isTurn(r: unknown): r is HamdardTurnResponse {
  return Boolean(r && typeof r === 'object' && 'reply' in (r as object) && 'missing_slots' in (r as object))
}

export function FollowupPanel({ reportId, initial, probe }: {
  reportId: string
  initial: SlotSpec[]
  /** ask the server even with no preview slots (the report was re-categorised in the background, e.g. other -> food) */
  probe?: boolean
}) {
  const { t, lang, pick } = useI18n()
  const loc = useLocationMode()
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [writeOpen, setWriteOpen] = useState(false)
  const [text, setText] = useState('')
  const [speaking, setSpeaking] = useState(false)
  const conv = useRef<string | null>(null)
  const asked = useRef(0)
  const shown = useRef(false)
  const seq = useRef(0)
  const onStopRef = useRef<(r: TakeResult | null) => void>(() => undefined)
  const rec = useRecorder({ maxMs: 30_000, onAutoStop: (r) => onStopRef.current(r) })
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false; stopVoice() }, [])

  /** The question aloud (for people who cannot read): the server's clip, else TTS of the shown text. */
  const listen = async (q: Extract<View, { kind: 'ask' }>) => {
    if (isDisguised()) return
    try {
      setSpeaking(true)
      const url = q.audio ?? (await api.tts(q.text, lang)).url
      if (alive.current) await playUrl(url, AUDIO_KEY)
    } catch { /* TTS unavailable (quota / paused): the question stays on screen */ } finally {
      if (alive.current) setSpeaking(false)
    }
  }

  const show = (r: HamdardTurnResponse) => {
    asked.current = Math.max(asked.current, r.questions_asked ?? asked.current + 1)
    conv.current = r.conversation_id || conv.current
    const finished = !r.missing_slots?.length || r.stage === 'done'
    // nothing was ever asked: no "thank you" card for a question nobody saw
    if (finished && !shown.current) { setView({ kind: 'hidden' }); return }
    if (finished || asked.current > MAX_Q) { setView({ kind: 'done' }); return }
    shown.current = true
    const textOut = pick(r.reply.text_en || r.reply.text, r.reply.text_ur || r.reply.text)
    const chips = r.quick_replies?.length ? r.quick_replies : r.missing_slots[0]?.quick_replies ?? []
    setView({ kind: 'ask', text: textOut, audio: r.reply_audio_url, chips: chips.slice(0, 5), left: Math.max(0, MAX_Q - asked.current) })
    if (r.reply_audio_url && !isDisguised()) void playUrl(r.reply_audio_url, AUDIO_KEY)
  }

  const call = async (answer: { text?: string; audio_path?: string; quick_reply?: { key: string; value: string } } | null) => {
    setView(answer ? { kind: 'sending' } : { kind: 'loading' })
    try {
      const r = await hamdard({
        action: 'followup', report_id: reportId, conversation_id: conv.current, ui_language: lang,
        context: loc.clientContext(lang), ...answer,
      })
      if (!alive.current) return
      if (!isTurn(r)) { setView({ kind: answer ? 'done' : 'hidden' }); return }
      show(r)
    } catch (e) {
      if (!alive.current) return
      if (isAiQuota(e)) {
        const f = friendlyAiError(e, lang)
        setView({ kind: 'error', title: f.title, body: f.body })
      } else setView({ kind: answer ? 'done' : 'hidden' })   // service not available: step aside
    }
  }

  useEffect(() => {
    if (initial.length || probe) void call(null)
    else setView({ kind: 'hidden' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportId, probe])

  const onTake = async (r: TakeResult | null) => {
    rec.reset()
    if (!r || classifyTake(r, { minVoicedMs: 300 }) === 'silent') { buzz([60, 80, 60]); return }
    setView({ kind: 'sending' })
    try {
      const path = await uploadVoiceTurn(r.blob, r.mime, `fu-${reportId.slice(0, 8)}`, ++seq.current)
      await call({ audio_path: path })
    } catch {
      setView({ kind: 'done' })
    }
  }
  onStopRef.current = (r) => { void onTake(r) }

  const onMic = async () => {
    if (rec.state === 'recording') { void onTake(await rec.finish()); return }
    stopVoice()
    await rec.start()
  }

  if (view.kind === 'hidden') return null
  if (view.kind === 'done') {
    return (
      <p className="awaaz-bubble-in rounded-2xl bg-green-50 px-3 py-2.5 text-sm font-semibold text-green-800">{t('report.followupThanks')}</p>
    )
  }
  if (view.kind === 'error') {
    return (
      <div role="status" className="rounded-2xl bg-amber-50 px-3 py-2.5 text-amber-900 ring-1 ring-amber-200">
        <p className="font-bold">{view.title}</p>
        <p className="text-sm">{view.body}</p>
      </div>
    )
  }

  const recording = rec.state === 'recording'
  const busy = view.kind === 'loading' || view.kind === 'sending'
  return (
    <section className="awaaz-bubble-in flex flex-col gap-2.5 rounded-3xl bg-brand-50 p-3 ring-1 ring-brand-100" aria-live="polite">
      <div className="flex items-start gap-2.5">
        <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-brand-600 text-white">
          <CircleHelp className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-bold uppercase tracking-wide text-brand-800">{t('report.followupTitle')}</div>
          {view.kind === 'ask'
            ? <p className="text-lg font-bold leading-snug text-ink" dir="auto">{view.text}</p>
            : <p className="flex items-center gap-2 text-sm text-slate-600"><Loader2 className="size-4 animate-spin" /> {t('report.followupWait')}</p>}
        </div>
        {view.kind === 'ask' && (
          <button type="button" onClick={() => { void listen(view) }} disabled={speaking} aria-label={t('common.listen')} title={t('common.listen')}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white text-brand-700 shadow-sm active:scale-95 disabled:opacity-60">
            {speaking ? <Loader2 className="size-5 animate-spin" /> : <Volume2 className="size-5" />}
          </button>
        )}
      </div>

      {view.kind === 'ask' && view.chips.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {view.chips.map((c) => (
            <button key={`${c.key}:${c.value}`} type="button" disabled={busy}
              onClick={() => { buzz(20); void call({ quick_reply: { key: c.key, value: c.value } }) }}
              className="min-h-12 rounded-2xl bg-white px-4 text-base font-bold text-ink shadow-sm ring-1 ring-brand-200 active:scale-95 disabled:opacity-50">
              {pick(c.label_en, c.label_ur)}
            </button>
          ))}
        </div>
      )}

      {view.kind === 'ask' && (
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => { void onMic() }} disabled={busy || rec.state === 'unsupported'}
            aria-label={recording ? t('report.stopRecording') : t('report.answerByVoice')}
            className={clsx('inline-flex min-h-12 flex-1 items-center justify-center gap-2 rounded-2xl px-3 font-bold text-white shadow-md active:scale-[0.98] disabled:opacity-50',
              recording ? 'bg-red-600' : 'bg-brand-700')}>
            {recording ? <Square className="size-5 fill-current" /> : <Mic className="size-5" />}
            {recording ? t('report.tapToFinish') : t('report.answerByVoice')}
          </button>
          <button type="button" onClick={() => setWriteOpen((v) => !v)} aria-label={t('report.textLabel')} title={t('report.textLabel')}
            className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl bg-white text-ink ring-1 ring-slate-200 active:scale-95">
            <Keyboard className="size-5" />
          </button>
          <button type="button" disabled={busy} onClick={() => { void call({ text: 'pata nahi' }) }}
            className="min-h-12 shrink-0 rounded-2xl px-3 text-sm font-semibold text-slate-600 active:scale-95">
            {t('report.dontKnow')}
          </button>
        </div>
      )}
      {view.kind === 'ask' && writeOpen && (
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const v = text.trim(); if (v) { setText(''); void call({ text: v }) } }}>
          <input value={text} onChange={(e) => setText(e.target.value)} dir="auto" maxLength={300} autoComplete="off"
            placeholder={t('report.answerPlaceholder')}
            className="min-h-12 min-w-0 flex-1 rounded-2xl border-2 border-slate-200 bg-white px-3 text-base outline-none focus:border-brand-600" />
          <button type="submit" disabled={busy || !text.trim()} aria-label={t('report.send')}
            className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl bg-brand-700 text-white active:scale-95 disabled:opacity-40">
            <Send className="size-5 rtl:-scale-x-100" />
          </button>
        </form>
      )}
      {view.kind === 'ask' && view.left > 0 && (
        <p className="text-xs text-slate-500">{t('report.followupLeft', { n: view.left })}</p>
      )}
    </section>
  )
}
