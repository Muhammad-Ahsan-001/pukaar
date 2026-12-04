// /app/milgayi — Mil Gayi: find a medicine nearby by voice, prescription photo or text (docs/CONTRACT-PUKAAR.md §6.1,
// §8.6; spec §4). Owner: W9. Built for first-time, low-literacy users on cheap phones: three huge choices (speak /
// photo / type), one step at a time, short Urdu copy, no forms. The point comes from the location mode (demo pin in
// Islamabad mode, GPS in my-location mode) via getReportPointNow(), never raw GPS.
import clsx from 'clsx'
import {
  Camera, Check, ChevronRight, Keyboard, Mic, Minus, Pill, Plus, Search, Square, Store, TriangleAlert,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { LocationModeChip } from '../components/location'
import { AppHeader } from '../components/layout/AppHeader'
import { errorKey, formLabel, iso, kmText, mmss, STATUS_KEY } from '../components/milgayi/shared'
import '../components/milgayi/milgayi.css'
import { Spinner, useTimeAgo } from '../components/ui'
import { getReportPointNow, useLocationMode } from '../hooks/useLocationMode'
import { classifyTake, useRecorder, type TakeResult } from '../hooks/useRecorder'
import {
  createMedicineRequest, listMyMedicineRequests, matchMedicine, uploadMedicineVoice, uploadPrescription,
  type CreateInputX, type MineItemX,
} from '../lib/api/milgayi'
import { MODULE_META } from '../lib/categories'
import type { CatalogItem } from '../lib/contract'
import { useI18n } from '../lib/i18n'
import { newClientId } from '../lib/media'

type Step = 'uploading' | 'hearing' | 'reading' | 'matching'
const STEP_KEY: Record<Step, string> = {
  uploading: 'milgayi.stepUploading',
  hearing: 'milgayi.stepHearing',
  reading: 'milgayi.stepReading',
  matching: 'milgayi.stepMatching',
}
const MED = MODULE_META.medicine

function ChoiceButton({ icon: Icon, title, sub, onClick, active, disabled, children }: {
  icon: typeof Mic; title: string; sub: string; onClick: () => void; active?: boolean; disabled?: boolean; children?: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={clsx(
        'flex min-h-[84px] w-full items-center gap-4 rounded-3xl bg-white p-3 text-start shadow-sm ring-1 transition active:scale-[0.99] disabled:opacity-50',
        active ? 'ring-2' : 'ring-slate-200',
      )}
      style={active ? { boxShadow: `0 0 0 2px ${MED.color}` } : undefined}
    >
      <span
        className={clsx('inline-flex size-14 shrink-0 items-center justify-center rounded-full text-white', active && 'mg-rec-ring')}
        style={{ background: MED.color }}
        aria-hidden
      >
        <Icon className="size-7" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-lg font-bold leading-snug text-ink">{title}</span>
        <span className="block text-sm text-slate-600">{sub}</span>
        {children}
      </span>
      <ChevronRight className="size-5 shrink-0 text-slate-400 rtl:rotate-180" aria-hidden />
    </button>
  )
}

export default function MilGayi() {
  const { t, lang } = useI18n()
  const navigate = useNavigate()
  const timeAgo = useTimeAgo()
  const { mode } = useLocationMode()
  const [step, setStep] = useState<Step | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [photoUrl, setPhotoUrl] = useState<string | null>(null)
  const [typing, setTyping] = useState(false)
  const [query, setQuery] = useState('')
  const [suggestions, setSuggestions] = useState<CatalogItem[]>([])
  const [qty, setQty] = useState(1)
  const [qtyTouched, setQtyTouched] = useState(false)
  const [altOk, setAltOk] = useState(true)
  const [altTouched, setAltTouched] = useState(false)
  const [mine, setMine] = useState<MineItemX[] | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const textRef = useRef<HTMLInputElement>(null)
  const lastAttempt = useRef<(() => Promise<void>) | null>(null)
  const [canRetry, setCanRetry] = useState(false)
  const [micTried, setMicTried] = useState(false)

  // ---- one submission (same client_id on a retry, so a lost response never makes a second request)
  const run = useCallback((first: Step, make: (cid: string) => Promise<Omit<CreateInputX, 'client_id'>>) => {
    const cid = newClientId()
    const attempt = async () => {
      setError(null)
      setStep(first)
      try {
        const pointP = getReportPointNow()
        const input = await make(cid)
        const point = await pointP
        const res = await createMedicineRequest({
          ...input,
          client_id: cid,
          lat: point.lat,
          lng: point.lng,
          location_mode: mode ?? 'islamabad',
          ...(qtyTouched ? { quantity: qty } : {}),
          ...(altTouched ? { alternatives_ok: altOk } : {}),
        })
        navigate(`/milgayi/${res.request.id}`, { state: { create: res } })
      } catch (e) {
        setError(errorKey(e))
        setStep(null)
      }
    }
    lastAttempt.current = attempt
    setCanRetry(true)
    void attempt()
  }, [altOk, altTouched, mode, navigate, qty, qtyTouched])

  // ---- voice
  const sendVoice = useCallback((r: TakeResult | null) => {
    if (!r) return
    const verdict = classifyTake(r, { minVoicedMs: 400 })
    if (verdict === 'silent' || verdict === 'too_short') {
      setError('milgayi.errSilent')
      return
    }
    run('uploading', async (cid) => {
      const path = await uploadMedicineVoice(r.blob, r.mime, cid)
      setStep('hearing')
      return { source: 'voice', audio_path: path }
    })
  }, [run])
  const rec = useRecorder({ maxMs: 20000, onAutoStop: sendVoice })
  const recording = rec.state === 'recording'

  useEffect(() => {
    if (micTried && (rec.state === 'denied' || rec.state === 'unsupported' || rec.state === 'error')) {
      setError('milgayi.errMic')
      setTyping(true)
    }
  }, [micTried, rec.state])

  const onMic = async () => {
    setError(null)
    if (recording) {
      sendVoice(await rec.finish())
      return
    }
    setTyping(false)
    setMicTried(true)
    await rec.start()
  }

  // ---- photo
  const onPhoto = (file: File | undefined) => {
    if (!file) return
    setPhotoUrl((old) => {
      if (old) URL.revokeObjectURL(old)
      return URL.createObjectURL(file)
    })
    run('uploading', async () => {
      const path = await uploadPrescription(file)
      setStep('reading')
      return { source: 'prescription_photo', image_path: path }
    })
  }
  useEffect(() => () => { if (photoUrl) URL.revokeObjectURL(photoUrl) }, [photoUrl])

  // ---- text + type-ahead (code-only catalogue match on the server)
  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) { setSuggestions([]); return }
    let alive = true
    const id = setTimeout(() => {
      matchMedicine(q).then((xs) => { if (alive) setSuggestions(xs) }).catch(() => { if (alive) setSuggestions([]) })
    }, 250)
    return () => { alive = false; clearTimeout(id) }
  }, [query])

  const pick = (item: CatalogItem) => {
    run('matching', async () => ({ source: 'text', medicine_name: item.brand, strength: item.strength ?? undefined, form: item.form, raw_text: query.trim() || undefined }))
  }
  const searchFree = () => {
    const q = query.trim()
    if (q.length < 2) { textRef.current?.focus(); return }
    run('matching', async () => ({ source: 'text', raw_text: q }))
  }

  // ---- my requests
  useEffect(() => {
    let alive = true
    listMyMedicineRequests().then((xs) => { if (alive) setMine(xs) }).catch(() => { if (alive) setMine([]) })
    return () => { alive = false }
  }, [])


  return (
    <div className="flex min-h-full flex-col bg-bg">
      <AppHeader />
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-4 px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-4">
        {/* title */}
        <div className="flex items-center gap-3">
          <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl" style={{ background: MED.soft, color: MED.color }} aria-hidden>
            <Pill className="size-7" />
          </span>
          <div className="min-w-0">
            <h1 className="text-2xl font-black leading-tight text-ink">{t('milgayi.title')}</h1>
            <p className="text-base text-slate-600">{t('milgayi.subtitle')}</p>
          </div>
        </div>
        <p className="text-base leading-relaxed text-slate-700">{t('milgayi.intro')}</p>

        <div className="flex flex-wrap items-center gap-2">
          <LocationModeChip />
          <span className="text-sm text-slate-500">{mode === 'my_location' ? t('milgayi.nearMe') : t('milgayi.nearDemo')}</span>
        </div>

        {error && (
          <div role="alert" className="flex items-start gap-3 rounded-2xl bg-amber-50 p-3 text-amber-900 ring-1 ring-amber-200">
            <TriangleAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-base font-semibold">{t(error)}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {canRetry && error !== 'milgayi.errMic' && error !== 'milgayi.errSilent' && error !== 'milgayi.errNoMedicine' && (
                  <button type="button" onClick={() => { void lastAttempt.current?.() }} className="min-h-11 rounded-xl bg-white px-4 font-semibold text-ink ring-1 ring-amber-300">
                    {t('milgayi.retry')}
                  </button>
                )}
                {!typing && (
                  <button type="button" onClick={() => { setTyping(true); setTimeout(() => textRef.current?.focus(), 50) }} className="min-h-11 rounded-xl bg-white px-4 font-semibold text-ink ring-1 ring-amber-300">
                    {t('milgayi.typeInstead')}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {step !== null ? (
          <section aria-live="polite" className="flex flex-col items-center gap-4 rounded-3xl bg-white p-6 text-center shadow-sm ring-1 ring-slate-200">
            {photoUrl && step !== 'hearing' && (
              <img src={photoUrl} alt="" className="h-40 w-auto max-w-full rounded-2xl object-contain ring-1 ring-slate-200" />
            )}
            <span className="inline-flex size-16 items-center justify-center rounded-full" style={{ background: MED.soft, color: MED.color }}>
              <Spinner className="size-8" />
            </span>
            <p className="text-xl font-bold text-ink">{t(STEP_KEY[step])}</p>
            <ol className="flex flex-wrap justify-center gap-2 text-sm text-slate-500">
              {(['uploading', step === 'reading' ? 'reading' : step === 'hearing' ? 'hearing' : 'matching'] as Step[])
                .filter((s, i, xs) => xs.indexOf(s) === i)
                .map((s) => (
                  <li key={s} className={clsx('inline-flex items-center gap-1 rounded-full px-2.5 py-1', s === step ? 'bg-slate-100 font-semibold text-ink' : 'text-slate-400')}>
                    {s !== step && <Check className="size-4 text-safe" aria-hidden />}
                    {t(STEP_KEY[s])}
                  </li>
                ))}
              <li className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-slate-400">{t('milgayi.stepAsking')}</li>
            </ol>
          </section>
        ) : (
          <section className="flex flex-col gap-3" aria-label={t('milgayi.title')}>
            {/* speak */}
            <ChoiceButton
              icon={recording ? Square : Mic}
              title={recording ? t('milgayi.listening') : t('milgayi.speak')}
              sub={recording ? mmss(rec.maxMs - rec.durationMs) : t('milgayi.speakSub')}
              onClick={() => { void onMic() }}
              active={recording}
            >
              {recording && (
                <span className="mt-2 block h-2 w-full overflow-hidden rounded-full bg-slate-100" aria-hidden>
                  <span className="block h-full rounded-full transition-[width] duration-100" style={{ width: `${Math.min(100, Math.round(rec.level * 400))}%`, background: MED.color }} />
                </span>
              )}
            </ChoiceButton>

            {/* prescription photo */}
            <ChoiceButton icon={Camera} title={t('milgayi.photo')} sub={t('milgayi.photoSub')} onClick={() => fileRef.current?.click()} disabled={recording} />
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => { onPhoto(e.target.files?.[0]); e.target.value = '' }}
            />

            {/* type */}
            {!typing ? (
              <ChoiceButton icon={Keyboard} title={t('milgayi.type')} sub={t('milgayi.typePlaceholder')} onClick={() => { setTyping(true); setTimeout(() => textRef.current?.focus(), 50) }} disabled={recording} />
            ) : (
              <div className="rounded-3xl bg-white p-3 shadow-sm ring-2" style={{ boxShadow: `0 0 0 2px ${MED.color}` }}>
                <form
                  className="flex items-center gap-2"
                  onSubmit={(e) => { e.preventDefault(); searchFree() }}
                >
                  <label className="sr-only" htmlFor="mg-q">{t('milgayi.type')}</label>
                  <input
                    id="mg-q"
                    ref={textRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('milgayi.typePlaceholder')}
                    autoComplete="off"
                    enterKeyHint="search"
                    className="min-h-14 min-w-0 flex-1 rounded-2xl border border-slate-300 bg-white px-4 text-lg text-ink placeholder:text-slate-400 focus:border-transparent"
                  />
                  <button
                    type="submit"
                    aria-label={t('milgayi.searchFree', { q: iso(query.trim()) })}
                    className="inline-flex size-14 shrink-0 items-center justify-center rounded-2xl text-white"
                    style={{ background: MED.color }}
                  >
                    <Search className="size-6" />
                  </button>
                </form>
                {suggestions.length > 0 && (
                  <div className="mt-3">
                    <p className="mb-1.5 text-sm font-semibold text-slate-500">{t('milgayi.pickOne')}</p>
                    <ul className="flex flex-col gap-1.5">
                      {suggestions.map((s) => (
                        <li key={s.id}>
                          <button
                            type="button"
                            onClick={() => pick(s)}
                            className="flex min-h-14 w-full items-center gap-3 rounded-2xl bg-slate-50 px-3 py-2 text-start ring-1 ring-slate-200 active:bg-slate-100"
                          >
                            <Pill className="size-5 shrink-0" style={{ color: MED.color }} aria-hidden />
                            <span className="min-w-0 flex-1">
                              <span className="block break-words text-base font-bold text-ink"><bdi className="font-latin">{s.brand}</bdi></span>
                              <span className="line-clamp-2 block break-words text-sm text-slate-500">
                                {[s.salt, s.strength, formLabel(s.form, lang)].filter(Boolean).join(' · ')}
                              </span>
                            </span>
                            {s.typical_price_rs != null && (
                              <span className="shrink-0 text-sm font-semibold text-slate-600">{t('milgayi.priceRs', { p: s.typical_price_rs })}</span>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {query.trim().length >= 2 && (
                  <button type="button" onClick={searchFree} className="mt-2 inline-flex min-h-11 items-center gap-2 rounded-xl px-2 text-base font-semibold" style={{ color: MED.color }}>
                    <Search className="size-4" aria-hidden /> {t('milgayi.searchFree', { q: iso(query.trim()) })}
                  </button>
                )}
              </div>
            )}

            {/* options: packs + other brand OK */}
            <div className="flex flex-wrap items-center gap-3 rounded-3xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
              <span className="text-base font-semibold text-ink">{t('milgayi.packs')}</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={t('milgayi.packsLess')}
                  onClick={() => { setQty((q) => Math.max(1, q - 1)); setQtyTouched(true) }}
                  className="inline-flex size-12 items-center justify-center rounded-full bg-slate-100 text-ink active:bg-slate-200"
                >
                  <Minus className="size-5" />
                </button>
                <span className="font-latin w-10 text-center text-xl font-bold text-ink" aria-live="polite">{qty}</span>
                <button
                  type="button"
                  aria-label={t('milgayi.packsMore')}
                  onClick={() => { setQty((q) => Math.min(10, q + 1)); setQtyTouched(true) }}
                  className="inline-flex size-12 items-center justify-center rounded-full bg-slate-100 text-ink active:bg-slate-200"
                >
                  <Plus className="size-5" />
                </button>
              </div>
              <label className="flex min-h-12 w-full cursor-pointer items-center gap-3 border-t border-slate-100 pt-2">
                <input
                  type="checkbox"
                  checked={altOk}
                  onChange={(e) => { setAltOk(e.target.checked); setAltTouched(true) }}
                  className="size-6 shrink-0 accent-teal-600"
                />
                <span className="text-base text-ink">{t('milgayi.altOk')}</span>
              </label>
            </div>
          </section>
        )}

        {/* how it works */}
        <section className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-2 text-base font-bold text-ink">{t('milgayi.howTitle')}</h2>
          <ol className="flex flex-col gap-2">
            {[
              { icon: Mic, key: 'milgayi.how1' },
              { icon: Store, key: 'milgayi.how2' },
              { icon: Check, key: 'milgayi.how3' },
            ].map(({ icon: Icon, key }, i) => (
              <li key={key} className="flex items-center gap-3 text-base text-slate-700">
                <span className="font-latin inline-flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-bold" style={{ background: MED.soft, color: MED.color }}>{i + 1}</span>
                <Icon className="size-5 shrink-0 text-slate-400" aria-hidden />
                <span>{t(key)}</span>
              </li>
            ))}
          </ol>
        </section>

        {/* my requests */}
        {mine && mine.length > 0 && (
          <section>
            <h2 className="mb-2 text-base font-bold text-slate-700">{t('milgayi.mine')}</h2>
            <ul className="flex flex-col gap-2">
              {mine.map((m) => {
                const s = m.replies_summary
                return (
                  <li key={m.id}>
                    <Link to={`/milgayi/${m.id}`} className="flex min-h-[64px] items-center gap-3 rounded-2xl bg-white px-3 py-2 shadow-sm ring-1 ring-slate-200 active:bg-slate-50">
                      <Pill className="size-6 shrink-0" style={{ color: MED.color }} aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words text-base font-bold text-ink"><bdi className="font-latin">{m.medicine_name}</bdi></span>
                        <span className="block truncate text-sm text-slate-500">
                          {t(STATUS_KEY[m.status])}
                          {s && s.available > 0 ? ` · ${t('milgayi.summaryAvail', { n: s.available })}` : ''}
                          {s?.best_price_rs != null ? ` · ${t('milgayi.fromPrice', { p: s.best_price_rs })}` : ''}
                          {` · ${timeAgo(m.created_at)}`}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-slate-400">{t('milgayi.withinKm', { km: kmText(m.radius_m) })}</span>
                      <ChevronRight className="size-5 shrink-0 text-slate-400 rtl:rotate-180" aria-hidden />
                    </Link>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
      </main>
    </div>
  )
}
