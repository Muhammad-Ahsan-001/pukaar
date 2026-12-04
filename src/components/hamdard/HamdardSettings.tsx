// Hamdard settings on /me: voice picker (saves profiles.hamdard_voice) + low-data mode (docs/CONTRACT-PUKAAR.md
// §2.1, §6.3). Owner: W3. The voice applies from the next conversation (the Realtime voice is fixed per session).
import clsx from 'clsx'
import { Check, HeartHandshake, SignalLow } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useAuth } from '../../hooks/useAuth'
import { DEFAULT_HAMDARD_VOICE, type HamdardVoice } from '../../lib/contract'
import { preferredVoice, readLowData, VOICE_OPTIONS, writeLocalVoice, writeLowData } from '../../lib/hamdard/voices'
import { useI18n } from '../../lib/i18n'
import { supabase } from '../../lib/supabase'

export function HamdardSettings() {
  const { t, pick } = useI18n()
  const { user, profile, refreshProfile } = useAuth()
  const [voice, setVoice] = useState<HamdardVoice>(() => preferredVoice(profile?.hamdard_voice))
  const [saving, setSaving] = useState<HamdardVoice | null>(null)
  const [saved, setSaved] = useState<'ok' | 'local' | null>(null)
  const [lowData, setLowData] = useState(readLowData)

  // the profile arrives after the first render on a cold start
  useEffect(() => {
    if (profile?.hamdard_voice) setVoice(preferredVoice(profile.hamdard_voice))
  }, [profile?.hamdard_voice])

  useEffect(() => {
    if (!saved) return
    const id = window.setTimeout(() => setSaved(null), 2500)
    return () => window.clearTimeout(id)
  }, [saved])

  const choose = async (v: HamdardVoice) => {
    if (v === voice && !saving) return
    setVoice(v)
    writeLocalVoice(v)
    if (!user) { setSaved('local'); return }
    setSaving(v)
    const { error } = await supabase.from('profiles').update({ hamdard_voice: v }).eq('id', user.id)
    setSaving(null)
    setSaved(error ? 'local' : 'ok')
    if (!error) void refreshProfile().catch(() => undefined)
  }

  const toggleLowData = () => {
    const next = !lowData
    setLowData(next)
    writeLowData(next)
  }

  return (
    <section className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200" aria-labelledby="hamdard-settings-title">
      <div className="mb-1 flex items-center gap-2">
        <span className="inline-flex size-9 items-center justify-center rounded-full bg-brand-50 text-brand-700" aria-hidden>
          <HeartHandshake className="size-5" />
        </span>
        <h2 id="hamdard-settings-title" className="flex-1 text-lg font-bold text-ink">{t('hamdard.setTitle')}</h2>
        {saved && (
          <span className={clsx('rounded-full px-2.5 py-1 text-xs font-semibold', saved === 'ok' ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-800')} role="status">
            {saved === 'ok' ? t('hamdard.setSaved') : t('hamdard.setSaveFailed')}
          </span>
        )}
      </div>
      <p className="mb-3 text-sm text-slate-600">{t('hamdard.setSub')}</p>

      <div className="grid grid-cols-1 gap-2 min-[400px]:grid-cols-2" role="radiogroup" aria-labelledby="hamdard-settings-title">
        {VOICE_OPTIONS.map((o) => {
          const on = o.id === voice
          return (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => { void choose(o.id) }}
              className={clsx(
                'flex min-h-14 items-center gap-3 rounded-2xl px-3 py-2 text-start ring-2 transition active:scale-[0.99]',
                on ? 'bg-brand-50 ring-brand-500' : 'bg-white ring-slate-200 hover:bg-slate-50',
              )}
            >
              <span className={clsx('inline-flex size-6 shrink-0 items-center justify-center rounded-full', on ? 'bg-brand-700 text-white' : 'ring-2 ring-slate-300')} aria-hidden>
                {on && <Check className="size-4" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="font-latin font-bold capitalize text-ink">{o.id}</span>
                  {o.id === DEFAULT_HAMDARD_VOICE && (
                    <span className="rounded-full bg-slate-100 px-1.5 text-xs font-semibold text-slate-600">{t('hamdard.setDefault')}</span>
                  )}
                </span>
                <span className="block truncate text-sm text-slate-600">{pick(o.en, o.ur)}</span>
              </span>
              {saving === o.id && <span className="size-4 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" aria-hidden />}
            </button>
          )
        })}
      </div>

      <div className="mt-3 h-px bg-slate-100" />
      <button
        type="button"
        role="switch"
        aria-checked={lowData}
        onClick={toggleLowData}
        className="mt-2 flex min-h-14 w-full items-center gap-3 rounded-2xl px-1 text-start"
      >
        <SignalLow className="size-6 shrink-0 text-slate-500" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block font-semibold text-ink">{t('hamdard.setLowData')}</span>
          <span className="block text-sm text-slate-600">{t('hamdard.setLowDataSub')}</span>
        </span>
        <span className={clsx('relative inline-flex h-7 w-12 shrink-0 rounded-full transition-colors', lowData ? 'bg-brand-600' : 'bg-slate-300')} aria-hidden>
          <span className={clsx('absolute top-0.5 size-6 rounded-full bg-white shadow transition-[inset-inline-start]', lowData ? 'start-[1.375rem]' : 'start-0.5')} />
        </span>
      </button>
    </section>
  )
}
