// "Khoon chahiye" — create a blood request three ways (owner W8; spec §4 Qatra):
//   1. speak (voice note -> server transcribes + reads the fields),
//   2. paste a WhatsApp forward (server reads the fields: code first, AI only for gaps),
//   3. a big-button form.
// Every path ends on the same short review form, so the requester always checks what will be sent. Fraud flags are
// previewed with the same code the server uses (src/lib/blood.ts): money asked / no hospital => held until verified.
import clsx from 'clsx'
import {
  ArrowLeft, ArrowRight, ClipboardPaste, Hospital, Loader2, MessageCircleHeart, Mic, PenLine, Send, ShieldAlert, Sparkles, Square,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { getReportPointNow, useLocationMode } from '../../hooks/useLocationMode'
import { classifyTake, useRecorder } from '../../hooks/useRecorder'
import { friendlyAiError, isAiQuota } from '../../lib/aiErrors'
import { ApiError } from '../../lib/api'
import { COMPONENTS, qatraApi, qatraErrorMessage, type ParsedDraft } from '../../lib/api/qatra'
import { fraudFlags, isBloodGroup, parseBloodGroup, shouldHold } from '../../lib/blood'
import type { BloodComponent, BloodGroup, QatraCreateInput } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { newClientId, uploadAudio } from '../../lib/media'
import { normalizePkPhone } from '../../lib/phone'
import { supabase } from '../../lib/supabase'
import { fmtPk } from '../../lib/time'
import { AiLabel, Button } from '../ui'
import { BloodGroupPicker, CompatibleGroups, Field, FlagChips, RoseButton, UnitsStepper } from './parts'

type Mode = 'choose' | 'voice' | 'paste' | 'form'
type NeededChoice = 'now' | 'tonight' | 'tomorrow' | 'none' | 'parsed'

interface Draft {
  source: QatraCreateInput['source']
  raw_text: string
  blood_group: BloodGroup | null
  units: number
  component: BloodComponent
  hospital_name: string
  hospital_org_id: string | null
  needed: NeededChoice
  needed_by_parsed: string | null
  contact_phone: string
  ai_fields: string[]
  transcript: string | null
}

const EMPTY: Draft = {
  source: 'form', raw_text: '', blood_group: null, units: 1, component: 'whole_blood', hospital_name: '', hospital_org_id: null,
  needed: 'none', needed_by_parsed: null, contact_phone: '', ai_fields: [], transcript: null,
}

const PK_MS = 5 * 3600_000

/** UTC ISO of `hour`:00 Pakistan time, `dayOffset` days from today (rolls to tomorrow when already past). */
function pkAt(hour: number, dayOffset: number): string {
  const now = Date.now()
  const p = new Date(now + PK_MS)
  let ms = Date.UTC(p.getUTCFullYear(), p.getUTCMonth(), p.getUTCDate() + dayOffset, hour) - PK_MS
  if (dayOffset === 0 && ms <= now + 30 * 60_000) ms += 86_400_000
  return new Date(ms).toISOString()
}

function neededIso(d: Draft): string | null {
  switch (d.needed) {
    case 'now': return new Date(Date.now() + 2 * 3600_000).toISOString()
    case 'tonight': return pkAt(22, 0)
    case 'tomorrow': return pkAt(9, 1)
    case 'parsed': return d.needed_by_parsed
    default: return null
  }
}

interface HospitalOption { id: string; name: string; org_type: string; lat: number; lng: number; is_demo: boolean }

function useHospitalOptions(near: { lat: number; lng: number } | null) {
  const [list, setList] = useState<HospitalOption[]>([])
  useEffect(() => {
    let alive = true
    void supabase.from('org_directory').select('id, name, org_type, lat, lng, is_demo, approved')
      .in('org_type', ['hospital', 'blood_bank']).eq('approved', true).limit(120)
      .then(({ data }) => { if (alive && data) setList(data as HospitalOption[]) }, () => undefined)
    return () => { alive = false }
  }, [])
  return useMemo(() => {
    const d = (o: HospitalOption) => (near ? (o.lat - near.lat) ** 2 + ((o.lng - near.lng) * Math.cos((near.lat * Math.PI) / 180)) ** 2 : 0)
    const seen = new Set<string>()
    return [...list].sort((a, b) => Number(b.org_type === 'hospital') - Number(a.org_type === 'hospital') || d(a) - d(b))
      .filter((o) => (seen.has(o.name) ? false : (seen.add(o.name), true))).slice(0, 4)
  }, [list, near])
}

function fromParsed(p: ParsedDraft, source: Draft['source']): Draft {
  return {
    ...EMPTY,
    source,
    raw_text: p.raw_text ?? '',
    blood_group: isBloodGroup(p.blood_group) ? p.blood_group : null,
    units: typeof p.units === 'number' && p.units >= 1 ? Math.min(20, p.units) : 1,
    component: COMPONENTS.find((c) => c === p.component) ?? 'whole_blood',
    hospital_name: p.hospital_name ?? '',
    hospital_org_id: p.hospital_org_id ?? null,
    needed: p.needed_by ? 'parsed' : 'none',
    needed_by_parsed: p.needed_by ?? null,
    contact_phone: p.contact_phone ?? '',
    ai_fields: p.ai_fields ?? [],
    transcript: p.transcript ?? null,
  }
}

function ModeButton({ icon: Icon, title, sub, onClick, primary }: { icon: typeof Mic; title: string; sub: string; onClick: () => void; primary?: boolean }) {
  return (
    <button type="button" onClick={onClick}
      className={clsx('flex min-h-[84px] w-full items-center gap-3 rounded-2xl px-4 py-3 text-start shadow-sm transition active:scale-[0.99]',
        primary ? 'bg-rose-700 text-white' : 'bg-white text-ink ring-1 ring-slate-200')}>
      <span className={clsx('inline-flex size-12 shrink-0 items-center justify-center rounded-full', primary ? 'bg-white/20' : 'bg-rose-50 text-rose-700')} aria-hidden>
        <Icon className="size-6" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-lg font-bold">{title}</span>
        <span className={clsx('block text-sm', primary ? 'text-rose-50' : 'text-slate-500')}>{sub}</span>
      </span>
      <ArrowRight className="size-5 shrink-0 rtl:rotate-180" aria-hidden />
    </button>
  )
}

export function RequestComposer({ onCancel }: { onCancel?: () => void }) {
  const { t, lang } = useI18n()
  const nav = useNavigate()
  const loc = useLocationMode()
  const [mode, setMode] = useState<Mode>('choose')
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [paste, setPaste] = useState('')
  const [busy, setBusy] = useState<null | 'parse' | 'upload' | 'send'>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [triedSubmit, setTriedSubmit] = useState(false)
  const clientId = useRef(newClientId())
  const near = loc.reportPoint ? { lat: loc.reportPoint.lat, lng: loc.reportPoint.lng } : null
  const hospitals = useHospitalOptions(near)
  const rec = useRecorder({ maxMs: 60_000 })

  const set = useCallback(<K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v })), [])

  const parseFailed = useCallback((e: unknown, text: string, source: Draft['source']) => {
    const msg = qatraErrorMessage(e, lang) ?? (isAiQuota(e) ? friendlyAiError(e, lang).body : null)
    setNotice(msg ?? t('qatra.parseFailed'))
    setDraft({ ...EMPTY, source, raw_text: text, blood_group: parseBloodGroup(text) })
    setMode('form')
  }, [lang, t])

  const runPaste = async () => {
    const text = paste.trim()
    if (!text) return
    setBusy('parse'); setError(null); setNotice(null)
    try {
      const p = await qatraApi.parseText(text, near)
      setDraft(fromParsed(p, 'whatsapp_forward'))
      setMode('form')
    } catch (e) {
      parseFailed(e, text, 'whatsapp_forward')
    } finally {
      setBusy(null)
    }
  }

  const pasteFromClipboard = async () => {
    try {
      const txt = await navigator.clipboard.readText()
      if (txt) setPaste(txt.slice(0, 4000))
    } catch {
      setNotice(t('qatra.clipboardBlocked'))
    }
  }

  const stopVoice = async () => {
    const take = await rec.finish()
    if (!take) return
    const verdict = classifyTake(take, { minVoicedMs: 700 })
    if (verdict === 'silent' || verdict === 'too_short') {
      setNotice(t('qatra.voiceTooShort'))
      rec.reset()
      return
    }
    setBusy('upload'); setError(null); setNotice(null)
    let path: string
    try {
      path = await uploadAudio(take.blob, take.mime, `qatra-${clientId.current}`)
    } catch {
      setBusy(null)
      setError(t('qatra.uploadFailed'))
      return
    }
    setBusy('parse')
    try {
      const p = await qatraApi.parseVoice(path, lang, near)
      if (p.no_speech) {
        setNotice(t('qatra.voiceNotUnderstood'))
        rec.reset()
        return
      }
      setDraft(fromParsed(p, 'voice'))
      setMode('form')
    } catch (e) {
      parseFailed(e, '', 'voice')
    } finally {
      setBusy(null)
    }
  }

  const phoneE164 = draft.contact_phone.trim() ? normalizePkPhone(draft.contact_phone) : null
  const phoneInvalid = Boolean(draft.contact_phone.trim()) && !phoneE164
  const previewFlags = useMemo(
    () => fraudFlags({ rawText: draft.raw_text, hospital: draft.hospital_name.trim() || null }),
    [draft.raw_text, draft.hospital_name],
  )
  const willHold = shouldHold(previewFlags)

  const submit = async () => {
    setTriedSubmit(true)
    setError(null)
    if (!draft.blood_group) { setError(t('qatra.needGroup')); return }
    if (phoneInvalid) { setError(t('qatra.phoneInvalid')); return }
    setBusy('send')
    try {
      const p = await getReportPointNow()
      const res = await qatraApi.create({
        source: draft.source,
        client_id: clientId.current,
        raw_text: draft.raw_text || undefined,
        blood_group: draft.blood_group,
        units: draft.units,
        component: draft.component,
        hospital_name: draft.hospital_name.trim() || undefined,
        hospital_org_id: draft.hospital_org_id ?? undefined,
        needed_by: neededIso(draft) ?? undefined,
        contact_phone: phoneE164 ?? undefined,
        lat: p.lat,
        lng: p.lng,
        ai_fields: draft.ai_fields.length ? draft.ai_fields : undefined,
      })
      nav(`/qatra/${res.request.id}`, { state: { created: true, merged: Boolean(res.merged_into), donors: res.donors_notified } })
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      setError(qatraErrorMessage(e, lang) ?? (status === 429 ? t('qatra.tooMany') : t('qatra.sendFailed')))
    } finally {
      setBusy(null)
    }
  }

  // ---------------------------------------------------------------- choose
  if (mode === 'choose') {
    return (
      <section className="flex flex-col gap-3" aria-labelledby="qatra-need">
        <h2 id="qatra-need" className="text-xl font-bold text-ink">{t('qatra.howTell')}</h2>
        <ModeButton icon={Mic} primary title={t('qatra.modeVoice')} sub={t('qatra.modeVoiceSub')} onClick={() => { setMode('voice'); setNotice(null) }} />
        <ModeButton icon={ClipboardPaste} title={t('qatra.modePaste')} sub={t('qatra.modePasteSub')} onClick={() => { setMode('paste'); setNotice(null) }} />
        <ModeButton icon={PenLine} title={t('qatra.modeForm')} sub={t('qatra.modeFormSub')} onClick={() => { setDraft(EMPTY); setMode('form'); setNotice(null) }} />
        <Link to="/hamdard?mode=voice&category=blood" className="inline-flex min-h-12 items-center justify-center gap-2 self-center rounded-full px-4 font-semibold text-brand-700">
          <MessageCircleHeart className="size-5" aria-hidden /> {t('qatra.orHamdard')}
        </Link>
        {onCancel && <Button variant="ghost" onClick={onCancel}>{t('qatra.back')}</Button>}
      </section>
    )
  }

  const backToChoose = (
    <button type="button" onClick={() => { rec.reset(); setMode('choose'); setError(null); setNotice(null) }}
      className="inline-flex min-h-11 items-center gap-1.5 self-start rounded-full px-2 font-semibold text-slate-700">
      <ArrowLeft className="size-5 rtl:rotate-180" aria-hidden /> {t('qatra.back')}
    </button>
  )

  // ---------------------------------------------------------------- voice
  if (mode === 'voice') {
    const recording = rec.state === 'recording'
    const secs = Math.floor(rec.durationMs / 1000)
    return (
      <section className="flex flex-col items-center gap-4 rounded-3xl bg-white p-5 text-center shadow-sm ring-1 ring-slate-200">
        {backToChoose}
        <h2 className="text-xl font-bold text-ink">{t('qatra.voiceTitle')}</h2>
        <p className="max-w-sm text-base text-slate-600">{t('qatra.voiceHint')}</p>
        {busy ? (
          <div className="flex flex-col items-center gap-3 py-6 text-rose-700">
            <Loader2 className="size-12 animate-spin" aria-hidden />
            <span className="text-lg font-semibold">{busy === 'upload' ? t('qatra.voiceUploading') : t('qatra.voiceUnderstanding')}</span>
          </div>
        ) : rec.state === 'denied' || rec.state === 'unsupported' ? (
          <div className="flex flex-col items-center gap-3">
            <p className="text-base font-semibold text-amber-800">{t(rec.state === 'denied' ? 'qatra.micDenied' : 'qatra.micUnsupported')}</p>
            <Button onClick={() => setMode('form')} icon={PenLine}>{t('qatra.modeForm')}</Button>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => { if (recording) void stopVoice(); else { setNotice(null); void rec.start() } }}
              aria-label={recording ? t('qatra.voiceStop') : t('qatra.voiceStart')}
              className={clsx('relative inline-flex size-28 items-center justify-center rounded-full text-white shadow-lg transition active:scale-95',
                recording ? 'bg-rose-700' : 'bg-rose-600')}
            >
              {recording && (
                <span aria-hidden className="absolute inset-0 rounded-full bg-rose-400 opacity-60 motion-safe:animate-ping" style={{ transform: `scale(${1 + Math.min(0.25, rec.level * 2)})` }} />
              )}
              {recording ? <Square className="relative size-10" fill="currentColor" /> : <Mic className="relative size-12" />}
            </button>
            <div className="text-base font-semibold text-ink">
              {recording ? t('qatra.voiceRecording', { s: secs }) : t('qatra.voiceTap')}
            </div>
          </>
        )}
        {notice && <p role="status" className="text-base font-semibold text-amber-800">{notice}</p>}
        {error && <p role="alert" className="text-base font-semibold text-rose-800">{error}</p>}
      </section>
    )
  }

  // ---------------------------------------------------------------- paste
  if (mode === 'paste') {
    return (
      <section className="flex flex-col gap-3 rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        {backToChoose}
        <h2 className="text-xl font-bold text-ink">{t('qatra.pasteTitle')}</h2>
        <p className="text-base text-slate-600">{t('qatra.pasteHint')}</p>
        <textarea
          dir="auto"
          value={paste}
          onChange={(e) => setPaste(e.target.value.slice(0, 4000))}
          rows={6}
          placeholder={t('qatra.pastePlaceholder')}
          className="w-full rounded-2xl border border-slate-300 bg-white p-3 text-base leading-relaxed text-ink focus:border-rose-500 focus:outline-none focus:ring-2 focus:ring-rose-200"
        />
        <div className="grid grid-cols-2 gap-2">
          <Button variant="secondary" icon={ClipboardPaste} onClick={() => { void pasteFromClipboard() }}>{t('qatra.pasteButton')}</Button>
          <RoseButton icon={Sparkles} loading={busy === 'parse'} disabled={!paste.trim()} onClick={() => { void runPaste() }}>
            {t('qatra.pasteRead')}
          </RoseButton>
        </div>
        {notice && <p role="status" className="text-base font-semibold text-amber-800">{notice}</p>}
      </section>
    )
  }

  // ---------------------------------------------------------------- review form
  const needGroup = triedSubmit && !draft.blood_group
  const neededChoices: [NeededChoice, string][] = [
    ...(draft.needed_by_parsed ? [['parsed', fmtPk(draft.needed_by_parsed, lang, { date: true })] as [NeededChoice, string]] : []),
    ['now', t('qatra.neededNow')],
    ['tonight', t('qatra.neededTonight')],
    ['tomorrow', t('qatra.neededTomorrow')],
    ['none', t('qatra.neededUnknown')],
  ]
  return (
    <section className="flex flex-col gap-5 rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200" aria-labelledby="qatra-review">
      {backToChoose}
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="qatra-review" className="text-xl font-bold text-ink">{draft.source === 'form' ? t('qatra.formTitle') : t('qatra.reviewTitle')}</h2>
        {draft.ai_fields.length > 0 && <AiLabel />}
      </div>
      {draft.source !== 'form' && <p className="-mt-3 text-sm text-slate-600">{t('qatra.reviewHint')}</p>}
      {notice && <p role="status" className="rounded-2xl bg-amber-50 p-3 text-base font-semibold text-amber-900">{notice}</p>}
      {draft.transcript && (
        <blockquote dir="auto" className="rounded-2xl bg-slate-50 p-3 text-base text-slate-700">
          <span className="block text-xs font-semibold text-slate-500">{t('qatra.youSaid')}</span>
          {draft.transcript}
        </blockquote>
      )}

      <Field label={t('qatra.fieldGroup')} hint={t('qatra.fieldGroupHint')} required>
        <BloodGroupPicker value={draft.blood_group} onChange={(g) => set('blood_group', g)} invalid={needGroup} />
        {draft.blood_group && <CompatibleGroups group={draft.blood_group} />}
      </Field>

      <Field label={t('qatra.fieldUnits')}>
        <UnitsStepper value={draft.units} onChange={(n) => set('units', n)} />
      </Field>

      <Field label={t('qatra.fieldHospital')} hint={t('qatra.fieldHospitalHint')}>
        {hospitals.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {hospitals.map((h) => (
              <button key={h.id} type="button" onClick={() => setDraft((d) => ({ ...d, hospital_name: h.name, hospital_org_id: h.id }))}
                className={clsx('inline-flex min-h-11 items-center gap-1.5 rounded-full px-3 text-sm font-semibold',
                  draft.hospital_org_id === h.id ? 'bg-rose-700 text-white' : 'bg-rose-50 text-rose-900 ring-1 ring-rose-100')}>
                <Hospital className="size-4" aria-hidden /> {h.name}
              </button>
            ))}
          </div>
        )}
        <input
          dir="auto"
          value={draft.hospital_name}
          onChange={(e) => setDraft((d) => ({ ...d, hospital_name: e.target.value.slice(0, 160), hospital_org_id: null }))}
          placeholder={t('qatra.hospitalPlaceholder')}
          className="min-h-12 w-full rounded-2xl border border-slate-300 bg-white px-3 text-base text-ink focus:border-rose-500 focus:outline-none focus:ring-2 focus:ring-rose-200"
        />
      </Field>

      <Field label={t('qatra.fieldNeeded')}>
        <div className="flex flex-wrap gap-2">
          {neededChoices.map(([k, label]) => (
            <button key={k} type="button" onClick={() => set('needed', k)} aria-pressed={draft.needed === k}
              className={clsx('min-h-11 rounded-full px-4 text-base font-semibold', draft.needed === k ? 'bg-rose-700 text-white' : 'bg-white text-ink ring-1 ring-slate-300')}>
              {label}
            </button>
          ))}
        </div>
      </Field>

      <Field label={t('qatra.fieldPhone')} hint={t('qatra.fieldPhoneHint')}>
        <input
          dir="ltr"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          value={draft.contact_phone}
          onChange={(e) => set('contact_phone', e.target.value.slice(0, 20))}
          placeholder="03XX XXXXXXX"
          className={clsx('font-latin min-h-12 w-full rounded-2xl border bg-white px-3 text-lg text-ink focus:outline-none focus:ring-2',
            phoneInvalid ? 'border-amber-500 focus:ring-amber-200' : 'border-slate-300 focus:border-rose-500 focus:ring-rose-200')}
        />
        {phoneInvalid && <span className="text-sm font-semibold text-amber-800">{t('qatra.phoneInvalid')}</span>}
      </Field>

      <details className="rounded-2xl bg-slate-50 p-3">
        <summary className="min-h-10 cursor-pointer text-base font-semibold text-slate-700">{t('qatra.fieldComponent')}</summary>
        <div className="mt-2 flex flex-wrap gap-2">
          {COMPONENTS.map((c) => (
            <button key={c} type="button" onClick={() => set('component', c)} aria-pressed={draft.component === c}
              className={clsx('min-h-11 rounded-full px-4 text-sm font-semibold', draft.component === c ? 'bg-rose-700 text-white' : 'bg-white text-ink ring-1 ring-slate-300')}>
              {t(`qatra.comp_${c}`)}
            </button>
          ))}
        </div>
      </details>

      {previewFlags.length > 0 && (
        <div className={clsx('flex flex-col gap-2 rounded-2xl p-3', willHold ? 'bg-amber-50' : 'bg-slate-50')}>
          {willHold && (
            <p className="flex items-start gap-2 text-base font-semibold text-amber-900">
              <ShieldAlert className="mt-0.5 size-5 shrink-0" aria-hidden /> {t('qatra.willHold')}
            </p>
          )}
          <FlagChips flags={previewFlags} />
        </div>
      )}

      <p className="text-sm text-slate-500">{t('qatra.safetyNote')}</p>
      {error && <p role="alert" className="rounded-2xl bg-rose-50 p-3 text-base font-semibold text-rose-900">{error}</p>}
      <RoseButton size="lg" icon={Send} loading={busy === 'send'} onClick={() => { void submit() }}>
        {t('qatra.send')}
      </RoseButton>
    </section>
  )
}
