// Step 2 — phone number on a big keypad (+92 shown; 03…, 3…, 92…, 0092… all accepted) or BY VOICE: tap the mic,
// say the number, the voice-profile function (mode 'phone') turns it into digits and reads it back digit by digit.
// Owner: W1. The demo-number button gives this device its own stable demo number (same device + number = same account).
import clsx from 'clsx'
import { Loader2, Mic, Smartphone, Sparkles, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../../hooks/useAuth'
import { classifyTake, isRecordingSupported, useRecorder, type TakeResult } from '../../hooks/useRecorder'
import { api } from '../../lib/api'
import { voicePhone } from '../../lib/api/auth'
import { demoPhoneForDevice } from '../../lib/demoAccounts'
import { useI18n } from '../../lib/i18n'
import { newClientId, uploadAudio } from '../../lib/media'
import { playPrompt, playUrl, stopVoice } from '../../lib/voice/player'
import { ErrorBanner } from '../auth/parts'
import { AiLabel } from '../ui'
import { Keypad } from './Keypad'
import { formatPhone, isValidPhone, phoneMaxLength } from './progress'
import { NextButton, StepHeading } from './Shell'

const MAX_TAKE_MS = 15_000
type VoiceState = 'idle' | 'starting' | 'recording' | 'checking' | 'heard' | 'notHeard' | 'denied'

export function PhoneStep({ phone, onChange, onNext }: {
  phone: string
  onChange: (digits: string) => void
  onNext: () => void
}) {
  const { t, lang } = useI18n()
  const { session, signInAnonymously } = useAuth()
  const [invalid, setInvalid] = useState(false)
  const [shake, setShake] = useState(0)
  const [voice, setVoice] = useState<VoiceState>('idle')
  const [error, setError] = useState<unknown>(null)
  const alive = useRef(true)
  const valid = isValidPhone(phone)
  const canSpeak = isRecordingSupported()

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const handleTake = useCallback(async (r: TakeResult | null) => {
    if (!alive.current) return
    if (!r?.blob) { setVoice('idle'); return }
    const verdict = classifyTake(r)
    if (verdict === 'silent' || verdict === 'too_short') { setVoice('notHeard'); void playPrompt('noSpeech', lang); return }
    setVoice('checking')
    setError(null)
    try {
      const path = await uploadAudio(r.blob, r.mime || r.blob.type || 'audio/webm', `phone-${newClientId()}`)
      const res = await voicePhone({ audio_path: path, ui_language: lang })
      if (!alive.current) return
      if (!res.phone.e164) { setVoice('notHeard'); if (res.confirm_audio_url) void playUrl(res.confirm_audio_url); return }
      setInvalid(false)
      onChange('0' + res.phone.e164.slice(3))
      setVoice('heard')
      try { navigator.vibrate?.(30) } catch { /* unsupported */ }
      let url = res.confirm_audio_url ?? null
      if (!url) {
        try { url = (await api.tts(lang === 'ur' ? res.confirm.ur : res.confirm.en, lang)).url } catch { url = null }
      }
      if (url && alive.current) void playUrl(url)
    } catch (e) {
      if (!alive.current) return
      setVoice('idle')
      setError(e)
    }
  }, [lang, onChange])

  const rec = useRecorder({ maxMs: MAX_TAKE_MS, onAutoStop: (r) => { void handleTake(r) } })

  // recorder failures land here
  useEffect(() => {
    if (rec.state === 'denied') { rec.reset(); setVoice('denied'); void playPrompt('micDenied', lang) }
    else if (rec.state === 'error' || rec.state === 'unsupported') { rec.reset(); setVoice('idle') }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- react to recorder transitions only
  }, [rec.state])

  async function toggleMic() {
    setError(null)
    if (voice === 'recording') {
      const r = await rec.finish()
      void handleTake(r)
      return
    }
    if (voice === 'checking' || voice === 'starting') return
    stopVoice()
    setVoice('starting')
    try {
      // the recording is uploaded to the caller's own folder: a guest session is enough (merged at the SMS step)
      if (!session) await signInAnonymously()
      if (!alive.current) return
      try { navigator.vibrate?.(25) } catch { /* unsupported */ }
      await rec.start()
      if (alive.current) setVoice((v) => (v === 'starting' ? 'recording' : v))
    } catch (e) {
      if (!alive.current) return
      setVoice('idle')
      setError(e)
    }
  }

  const add = useCallback((d: string) => {
    setInvalid(false)
    if (phone.length >= phoneMaxLength(phone)) return
    onChange(phone + d)
  }, [phone, onChange])
  const back = useCallback(() => { setInvalid(false); onChange(phone.slice(0, -1)) }, [phone, onChange])
  const clear = useCallback(() => { setInvalid(false); onChange('') }, [onChange])

  function fillDemo() {
    setInvalid(false)
    onChange(demoPhoneForDevice())
    try { navigator.vibrate?.(20) } catch { /* unsupported */ }
  }

  function next() {
    if (!valid) {
      setInvalid(true)
      setShake((n) => n + 1)
      try { navigator.vibrate?.([40, 60, 40]) } catch { /* unsupported */ }
      void playPrompt('phoneInvalid', lang)
      return
    }
    stopVoice()
    onNext()
  }

  const recording = voice === 'recording'
  const busyVoice = voice === 'checking' || voice === 'starting'

  return (
    <div className="flex flex-1 flex-col gap-4">
      <StepHeading icon={Smartphone} title={t('onboarding.phoneTitle')} hint={t('onboarding.phoneHint')} prompt="phone" />

      {/* number display */}
      <div
        key={shake}
        dir="ltr"
        aria-live="polite"
        aria-label={t('onboarding.phoneAria')}
        className={clsx(
          'flex min-h-18 items-center gap-3 rounded-3xl border-2 bg-white px-3 py-2 shadow-sm',
          invalid ? 'onb-shake border-red-400' : valid ? 'border-green-500' : 'border-slate-200',
        )}
      >
        <span className="font-latin inline-flex shrink-0 items-center gap-1.5 rounded-2xl bg-green-700 px-3 py-2 text-lg font-bold text-white">
          {/* Pakistan flag colours, no emoji font needed */}
          <span aria-hidden className="inline-flex h-4 w-6 overflow-hidden rounded-sm">
            <span className="w-1.5 bg-white" /><span className="flex-1 bg-green-800" />
          </span>
          +92
        </span>
        <span className={clsx('font-latin min-w-0 flex-1 truncate text-2xl font-bold min-[400px]:text-3xl min-[400px]:tracking-wide', phone ? 'text-ink' : 'text-slate-300')}>
          {phone ? formatPhone(phone) : t('onboarding.phonePlaceholder')}
          <span aria-hidden className="ms-0.5 inline-block h-8 w-0.5 translate-y-1 animate-pulse bg-brand-600" />
        </span>
      </div>
      {invalid && <p role="alert" className="-mt-2 text-center text-sm font-semibold text-red-700">{t('onboarding.phoneInvalid')}</p>}

      {/* voice + demo number */}
      <div className="grid grid-cols-2 gap-2">
        {canSpeak ? (
          <button type="button" onClick={() => { void toggleMic() }} disabled={busyVoice} aria-pressed={recording}
            className={clsx(
              'inline-flex min-h-16 items-center justify-center gap-2 rounded-3xl px-3 text-base font-bold shadow-sm transition active:scale-95 disabled:opacity-70',
              recording ? 'bg-red-600 text-white shadow-red-600/30' : 'bg-brand-700 text-white shadow-brand-700/30',
            )}>
            {busyVoice ? <Loader2 className="size-6 animate-spin" /> : recording ? <Square className="size-5 fill-current" /> : <Mic className="size-6" />}
            {recording ? t('onboarding.phoneSpeakStop') : t('onboarding.phoneSpeak')}
          </button>
        ) : <span />}
        <button
          type="button"
          onClick={fillDemo}
          className="inline-flex min-h-16 flex-col items-center justify-center rounded-3xl bg-amber-100 px-3 text-sm font-bold text-amber-900 ring-1 ring-amber-300 transition active:scale-95"
        >
          <span className="inline-flex items-center gap-1.5 leading-snug"><Sparkles className="size-4 shrink-0" />{t('onboarding.useDemoNumber')}</span>
        </button>
      </div>

      {voice !== 'idle' && voice !== 'starting' && (
        <div role="status" className={clsx(
          'flex items-center gap-2 rounded-2xl border p-3 text-base font-semibold',
          voice === 'heard' ? 'border-green-200 bg-green-50 text-green-900'
            : voice === 'recording' || voice === 'checking' ? 'border-brand-100 bg-brand-50 text-brand-900'
              : 'border-amber-300 bg-amber-50 text-amber-900',
        )}>
          {voice === 'recording' && <span className="size-3 shrink-0 animate-pulse rounded-full bg-red-600" />}
          {voice === 'checking' && <Loader2 className="size-5 shrink-0 animate-spin" />}
          <span className="flex-1">
            {voice === 'recording' ? t('onboarding.phoneListening')
              : voice === 'checking' ? t('onboarding.phoneChecking')
                : voice === 'heard' ? t('onboarding.phoneHeard')
                  : voice === 'denied' ? t('onboarding.phoneMicDenied')
                    : t('onboarding.phoneNotHeard')}
          </span>
          {voice === 'heard' && <AiLabel />}
        </div>
      )}
      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      <Keypad onDigit={add} onBackspace={back} onClear={clear} disabled={recording || busyVoice} />

      <div className="mt-auto pt-1">
        <NextButton onClick={next} ready={valid} />
        <p className="mt-2 text-center text-xs text-slate-500">{t('onboarding.phonePrivacy')}</p>
      </div>
    </div>
  )
}
