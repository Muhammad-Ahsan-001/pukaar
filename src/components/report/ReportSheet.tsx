import './report.css'
import clsx from 'clsx'
import { CircleAlert, CloudAlert, CloudOff, CloudUpload, LogIn, Megaphone, PencilLine, RotateCcw, ShieldAlert, WifiOff, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useGeolocation } from '../../hooks/useGeolocation'
import { getReportPointNow, useLocationMode } from '../../hooks/useLocationMode'
import { classifyTake, useRecorder, type TakeResult } from '../../hooks/useRecorder'
import { ApiError } from '../../lib/api'
import { isRetryable, submitReport } from '../../lib/api/report'
import type { UserUrgency } from '../../lib/attributes'
import { useI18n } from '../../lib/i18n'
import { MediaUploadError, newClientId, uploadAudio, uploadImage } from '../../lib/media'
import { enqueue, useOfflineQueue, watchQueued, type QueueInput } from '../../lib/offlineQueue'
import type { Category, LocationSource, ProcessReportRequest, ProcessReportResponse, ReportChannel } from '../../lib/types'
import { buzz, playPrompt, stopVoice, type VoicePromptId } from '../../lib/voice/player'
import { isDisguised } from '../../lib/disguise'
import { useOnline } from '../pwa/OfflineBanner'
import { Sheet } from '../ui'
import { VoiceGuide } from '../voice/VoiceGuide'
import type { Hint } from './Composer'
import { asCategory, classifyError, hintsFromBody, sleep, type ErrKind } from './intake'
import { LocationStep, type PickedLoc } from './LocationStep'
import { OfflineCapture, QueuedCard, type OfflineLoc } from './OfflineCapture'
import { ProgressSteps, type StepKey } from './ProgressSteps'
import { ResultCard } from './ResultCard'
import { usePhotoDraft, type DraftPhoto } from './usePhotoDraft'

// Direct report (contract §10.2): voice note, photo only, photo + voice, text, or a category tile → process-report.
// No AI conversation before the pin (that is Hamdard, /hamdard): the server pins it in < 5 s, dispatches critical
// reports first, and the ResultCard lets Hamdard ask the missing slots afterwards. Voiced progress at every stage.
// Never lost: same client_id on every retry, offline / failing → IndexedDB queue (sent on reconnect, with captured_at).

type Phase =
  | { kind: 'capture' }
  | { kind: 'location'; problem?: boolean; hints?: string[] }
  | { kind: 'submitting'; steps: StepKey[]; active: number }
  | { kind: 'result'; res: ProcessReportResponse }
  | { kind: 'rejected'; rejected: NonNullable<ProcessReportResponse['rejected']> }
  | { kind: 'error'; error: ErrKind; detail?: string }
  | { kind: 'queued'; clientId: string; emergency: boolean }

const MAX_TAKE_MS = 120_000
const MIN_TEXT = 2
const STEPS: StepKey[] = ['upload', 'understand', 'pin', 'alert']
const CRITICAL_TILES: ReadonlySet<Category> = new Set<Category>(['fire', 'accident', 'safety'])

/** Stable callback that always runs the latest closure. */
function useStable<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
  const ref = useRef(fn)
  useLayoutEffect(() => { ref.current = fn })
  return useCallback((...a: A) => ref.current(...a), [])
}

export function ReportSheet(props: {
  open: boolean
  mode: 'voice' | 'photo' | 'text'
  onClose: () => void
  mapCenter: { lat: number; lng: number }
  onDone: (res: ProcessReportResponse) => void
}) {
  const { open, mode, onClose, mapCenter, onDone } = props
  const { t, lang, pick } = useI18n()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const category = asCategory(params.get('category')) ?? null
  const locMode = useLocationMode()
  const geo = useGeolocation()
  const online = useOnline()
  const queue = useOfflineQueue()
  const photos = usePhotoDraft()
  const onAutoStopRef = useRef<(r: TakeResult | null) => void>(() => undefined)
  const rec = useRecorder({ maxMs: MAX_TAKE_MS, onAutoStop: (r) => onAutoStopRef.current(r) })

  const [phase, setPhase] = useState<Phase>({ kind: 'capture' })
  const [clip, setClipState] = useState<{ take: TakeResult; url: string } | null>(null)
  const [text, setTextState] = useState('')
  const [urgency, setUrgencyState] = useState<UserUrgency | null>(null)
  const [picked, setPickedState] = useState<PickedLoc | null>(null)
  const [hint, setHint] = useState<Hint | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [locating, setLocating] = useState(false)

  const clipRef = useRef(clip)
  const textRef = useRef('')
  const urgencyRef = useRef<UserUrgency | null>(null)
  const pickedRef = useRef<PickedLoc | null>(null)
  const photosRef = useRef<DraftPhoto[]>(photos.photos)
  const savingRef = useRef(false)
  const version = useRef(0)
  const attempt = useRef<{ clientId: string; version: number } | null>(null)
  const capturedAt = useRef<string | null>(null)
  const folder = useRef(newClientId())
  const photoSeq = useRef(0)
  const photoUploads = useRef(new Map<string, Promise<string>>())
  const photoDone = useRef(new Map<string, string>())
  const cameraInput = useRef<HTMLInputElement>(null)
  const galleryInput = useRef<HTMLInputElement>(null)
  const openRef = useRef(open)
  useLayoutEffect(() => { photosRef.current = photos.photos; openRef.current = open })

  const touched = () => {
    version.current++
    capturedAt.current ??= new Date().toISOString()
    setSaveError(null)
  }
  const say = (id: VoicePromptId) => { if (openRef.current && !isDisguised()) void playPrompt(id, lang) }

  const setClip = (take: TakeResult | null) => {
    const prev = clipRef.current
    if (prev) { stopVoice(); URL.revokeObjectURL(prev.url) }
    const next = take ? { take, url: URL.createObjectURL(take.blob) } : null
    clipRef.current = next
    setClipState(next)
    touched()
  }
  const setPicked = (p: PickedLoc | null) => { pickedRef.current = p; setPickedState(p); version.current++ }

  const reset = () => {
    rec.reset()
    setClip(null)
    photos.clear()
    photosRef.current = []
    photoUploads.current.clear()
    photoDone.current.clear()
    folder.current = newClientId()
    textRef.current = ''
    setTextState('')
    urgencyRef.current = null
    setUrgencyState(null)
    setPicked(null)
    setHint(null)
    setSaveError(null)
    attempt.current = null
    capturedAt.current = null
    version.current++
  }

  // ---------------------------------------------------------------- media
  const notice = (prompt: VoicePromptId) => { setHint({ prompt, tone: 'warn' }); say(prompt); buzz([60, 80, 60]) }

  const acceptTake = (r: TakeResult | null): boolean => {
    rec.reset()
    if (!r) { notice('tryAgain'); return false }
    const verdict = classifyTake(r, { minVoicedMs: urgencyRef.current === 'emergency' || category ? 300 : undefined })
    if (verdict === 'silent') { notice('noSpeech'); return false }
    if (verdict === 'too_short') { notice('tooShort'); return false }
    setHint(null)
    setClip(r)
    buzz(25)
    return true
  }
  onAutoStopRef.current = (r) => { acceptTake(r) }

  const onMic = useStable(async () => {
    if (rec.state === 'recording') { acceptTake(await rec.finish()); return }
    if (savingRef.current) return
    stopVoice()
    setHint(null)
    await rec.start()
  })

  const ensurePhotoUpload = (p: DraftPhoto): Promise<string> => {
    let pr = photoUploads.current.get(p.id)
    if (!pr) {
      pr = uploadImage(p.blob, folder.current, photoSeq.current++)
      photoUploads.current.set(p.id, pr)
      const mine = pr
      pr.then((path) => { photoDone.current.set(p.id, path) }, () => { if (photoUploads.current.get(p.id) === mine) photoUploads.current.delete(p.id) })
    }
    return pr
  }

  const onPhotoFiles = async (el: HTMLInputElement) => {
    const files = el.files ? Array.from(el.files) : []
    el.value = ''
    if (!files.length) return
    const added = await photos.add(files)
    if (!added.length) return
    touched()
    if (navigator.onLine !== false) added.forEach((p) => { void ensurePhotoUpload(p).catch(() => undefined) })
    buzz(25)
  }
  const onRemovePhoto = useStable((id: string) => {
    photos.remove(id)
    photoUploads.current.delete(id)
    photoDone.current.delete(id)
    touched()
  })
  const openCamera = useStable(() => { stopVoice(); cameraInput.current?.click() })
  const openGallery = useStable(() => { stopVoice(); galleryInput.current?.click() })

  // ---------------------------------------------------------------- location (report point: demo pin / GPS / chosen)
  const resolvePoint = async (): Promise<{ lat: number; lng: number; source: LocationSource; accuracy?: number; label?: string }> => {
    const p = pickedRef.current
    if (p) return { lat: p.lat, lng: p.lng, source: p.source, accuracy: p.accuracy, label: p.label }
    try {
      const rp = locMode.reportPoint ?? await getReportPointNow()
      return { lat: rp.lat, lng: rp.lng, source: rp.source, accuracy: rp.accuracy_m ?? undefined, label: rp.label ?? undefined }
    } catch {
      return { lat: mapCenter.lat, lng: mapCenter.lng, source: 'map' }
    }
  }

  const onUseGps = useStable(async () => {
    setLocating(true)
    const f = await geo.locate().catch(() => null)
    setLocating(false)
    if (f) { setPicked({ lat: f.lat, lng: f.lng, source: 'gps', accuracy: f.accuracy }); buzz(25) }
    else notice('tryAgain')
  })

  const loc: OfflineLoc = picked
    ? (picked.source === 'gps' ? { kind: 'gps', accuracy: picked.accuracy ?? 30 } : { kind: 'picked', label: picked.label })
    : locating ? { kind: 'locating' }
      : locMode.reportPoint?.source === 'demo_pin' || (!locMode.reportPoint && locMode.mode !== 'my_location') ? { kind: 'demo', label: locMode.reportPoint?.label }
        : locMode.reportPoint?.source === 'gps' ? { kind: 'gps', accuracy: locMode.reportPoint.accuracy_m ?? 30 }
          : { kind: 'map' }

  // ---------------------------------------------------------------- send / save
  const buildQueueItem = (clientId: string, p: Awaited<ReturnType<typeof resolvePoint>>, channel: ReportChannel,
    uploaded: { audio_path?: string; image_paths?: string[] } = {}): QueueInput => {
    const imagePaths: string[] = [...(uploaded.image_paths ?? [])]
    const imageBlobs: Blob[] = []
    if (!uploaded.image_paths) {
      for (const ph of photosRef.current) {
        const path = photoDone.current.get(ph.id)
        if (path) imagePaths.push(path)
        else imageBlobs.push(ph.blob)
      }
    }
    const c = clipRef.current
    const typed = textRef.current.trim()
    return {
      client_id: clientId,
      created_at: capturedAt.current ?? new Date().toISOString(),
      captured_at: capturedAt.current ?? new Date().toISOString(),
      ui_language: lang,
      text: typed.length >= MIN_TEXT ? typed : undefined,
      ...(c && !uploaded.audio_path ? { audio: { blob: c.take.blob, mime: c.take.mime } } : {}),
      audio_path: uploaded.audio_path,
      images: imageBlobs.length ? imageBlobs : undefined,
      image_paths: imagePaths.length ? imagePaths : undefined,
      user_urgency: urgencyRef.current ?? undefined,
      category_hint: category && category !== 'other' ? category : undefined,
      channel,
      location_mode: locMode.mode ?? undefined,
      lat: p.lat, lng: p.lng, accuracy_m: p.accuracy ? Math.round(p.accuracy) : undefined, location_source: p.source,
      address_text: p.label && p.source !== 'demo_pin' ? p.label : undefined,
    }
  }

  const toQueue = async (item: QueueInput): Promise<boolean> => {
    try {
      await enqueue(item)
      const emergency = urgencyRef.current === 'emergency' || Boolean(category && CRITICAL_TILES.has(category))
      reset()
      setPhase({ kind: 'queued', clientId: item.client_id, emergency })
      say('offlineQueued')
      buzz([40, 60, 120])
      return true
    } catch {
      return false
    }
  }

  const send = useStable(async (opts: { now?: boolean } = {}) => {
    if (savingRef.current) return
    if (rec.state === 'recording') { if (!acceptTake(await rec.finish())) return }
    const c = clipRef.current
    const typed = textRef.current.trim()
    const sendNow = Boolean(opts.now && category && CRITICAL_TILES.has(category))
    if (!c && !photosRef.current.length && typed.length < MIN_TEXT && !sendNow) {
      setSaveError(t('alerts.offline_needSomething'))
      buzz([60, 80, 60])
      return
    }
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    stopVoice()
    const p = await resolvePoint()
    const v = version.current
    const clientId = attempt.current?.version === v ? attempt.current.clientId : newClientId()
    attempt.current = { clientId, version: v }
    const hasPhotos = photosRef.current.length > 0
    const channel: ReportChannel = c && hasPhotos ? 'photo_voice' : hasPhotos ? 'photo' : c ? 'voice_note' : 'text'
    const done = () => { savingRef.current = false; setSaving(false) }

    if (!online || navigator.onLine === false) {
      if (!(await toQueue(buildQueueItem(clientId, p, channel)))) setSaveError(t('alerts.offline_saveFailed'))
      done()
      return
    }

    setPhase({ kind: 'submitting', steps: STEPS, active: 0 })
    say('progressUploading')
    let uploaded: { audio_path?: string; image_paths?: string[] } = {}
    try {
      const [audio_path, image_paths] = await Promise.all([
        c ? uploadAudio(c.take.blob, c.take.mime, clientId) : Promise.resolve(undefined),
        Promise.all(photosRef.current.map((ph) => ensurePhotoUpload(ph))),
      ])
      uploaded = { audio_path, image_paths }
      setPhase((ph) => (ph.kind === 'submitting' ? { ...ph, active: 1 } : ph))
      say('progressUnderstanding')
      const req: ProcessReportRequest = {
        client_id: clientId,
        ui_language: lang,
        language: 'auto',
        channel,
        text: typed.length >= MIN_TEXT ? typed : undefined,
        audio_path,
        image_paths: image_paths.length ? image_paths : undefined,
        category_hint: category && category !== 'other' ? category : undefined,
        user_urgency: urgencyRef.current ?? undefined,
        urgency_hint: sendNow ? 'critical' : undefined,
        captured_at: capturedAt.current ?? new Date().toISOString(),
        location_mode: locMode.mode ?? undefined,
        lat: p.lat, lng: p.lng, location_source: p.source,
        accuracy_m: p.accuracy ? Math.round(p.accuracy) : undefined,
        address_text: p.label && p.source !== 'demo_pin' ? p.label : undefined,
      }
      const res = await submitReport(req, { retries: 3 })
      attempt.current = null
      if (res.rejected) {
        setPhase({ kind: 'rejected', rejected: res.rejected })
        say(res.rejected.reason === 'no_speech' ? 'noSpeech' : 'notIssue')
        if (res.rejected.reason === 'no_speech') setClip(null)
        return
      }
      setPhase((ph) => (ph.kind === 'submitting' ? { ...ph, active: 2 } : ph))
      say('progressPin')
      await sleep(900)
      if (res.routed.length || res.actions?.length) {
        setPhase((ph) => (ph.kind === 'submitting' ? { ...ph, active: 3 } : ph))
        say('progressAlerting')
        await sleep(1100)
      }
      reset()
      setPhase({ kind: 'result', res })
      say('progressDone')
      buzz([60, 60, 120])
    } catch (e) {
      if (e instanceof ApiError && e.code === 'needs_location') {
        attempt.current = null
        setPhase({ kind: 'location', problem: true, hints: hintsFromBody(e.body) })
        say('needLocation')
        return
      }
      const kind = classifyError(e)
      // never lost: anything that may succeed later goes to the queue with the SAME client_id
      if (kind === 'offline' || kind === 'network' || (kind === 'upload' && e instanceof MediaUploadError && e.code === 'network') || isRetryable(e)) {
        if (await toQueue(buildQueueItem(clientId, p, channel, uploaded))) return
      }
      setPhase({ kind: 'error', error: kind, detail: e instanceof Error ? e.message : undefined })
      say('tryAgain')
    } finally {
      done()
    }
  })

  // ---------------------------------------------------------------- open / close / mode
  const applyMode = useStable((m: 'voice' | 'photo' | 'text') => {
    if (m === 'photo' && photosRef.current.length === 0) {
      try { cameraInput.current?.click() } catch { /* needs a fresh tap: the photo tile is right there */ }
    }
  })
  const wasOpen = useRef(false)
  const resetRec = rec.reset
  useEffect(() => {
    if (open && !wasOpen.current) {
      setPhase((ph) => (ph.kind === 'result' || ph.kind === 'queued' || ph.kind === 'rejected' ? { kind: 'capture' } : ph))
      applyMode(mode)
    }
    if (!open && wasOpen.current) { resetRec(); stopVoice() }
    wasOpen.current = open
  }, [open, mode, applyMode, resetRec])

  useEffect(() => () => { if (clipRef.current) URL.revokeObjectURL(clipRef.current.url) }, [])

  // queued card: watch it, speak the outcome
  const queuedId = phase.kind === 'queued' ? phase.clientId : null
  const outcome = queuedId ? queue.outcomes[queuedId] : undefined
  useEffect(() => (open && queuedId ? watchQueued(queuedId) : undefined), [open, queuedId])
  const outcomeKind = outcome?.kind
  useEffect(() => {
    if (!outcomeKind) return
    say(outcomeKind === 'placed' ? 'progressDone' : outcomeKind === 'rejected' ? 'notIssue' : 'tryAgain')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outcomeKind])

  // ---------------------------------------------------------------- render
  const micBlocked = rec.state === 'denied' || rec.state === 'unsupported'
  const canSave = Boolean(clip) || photos.photos.length > 0 || text.trim().length >= MIN_TEXT
  const guide: VoicePromptId | null = phase.kind === 'capture' ? (micBlocked ? 'micDenied' : 'reportVoice')
    : phase.kind === 'result' ? 'progressDone' : phase.kind === 'error' ? 'tryAgain'
      : phase.kind === 'rejected' ? (phase.rejected.reason === 'no_speech' ? 'noSpeech' : 'notIssue') : null
  const title = (
    <span className="flex items-center gap-2">
      <Megaphone className="size-6 shrink-0 text-brand-700" />
      <span className="min-w-0 flex-1 truncate">{t('report.title')}</span>
      {guide && <VoiceGuide prompt={guide} autoPlay={guide === 'reportVoice' && mode !== 'photo'} label={false} size={40} />}
    </span>
  )
  const wrap = (node: ReactNode) => <div className="awaaz-chat-scroll -mx-4 min-h-0 flex-1 overflow-y-auto px-4 pb-2">{node}</div>
  const newReport = () => { reset(); setPhase({ kind: 'capture' }) }
  const initialLoc = (): PickedLoc => {
    const p = pickedRef.current
    if (p) return p
    const rp = locMode.reportPoint
    return rp ? { lat: rp.lat, lng: rp.lng, source: rp.source === 'gps' ? 'gps' : 'map', accuracy: rp.accuracy_m ?? undefined } : { lat: mapCenter.lat, lng: mapCenter.lng, source: 'map' }
  }

  return (
    <Sheet open={open} onClose={onClose} title={title} className="flex h-[92dvh] flex-col overflow-hidden! md:h-auto">
      <input ref={cameraInput} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { void onPhotoFiles(e.currentTarget) }} />
      <input ref={galleryInput} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { void onPhotoFiles(e.currentTarget) }} />

      {phase.kind === 'capture' && (
        <OfflineCapture
          variant={online ? 'direct' : 'offline'}
          category={category}
          onSendNow={() => { void send({ now: true }) }}
          onHamdard={() => navigate(`/hamdard?mode=voice${category ? `&category=${category}` : ''}`)}
          reason="offline"
          online={online}
          carried={false}
          preferWrite={mode === 'text'}
          rec={rec}
          micBlocked={micBlocked}
          clip={clip ? { url: clip.url, durationMs: clip.take.durationMs } : null}
          onMic={onMic}
          onCancelRec={() => rec.reset()}
          onRemoveClip={() => setClip(null)}
          photos={photos.photos}
          photoBusy={photos.busy}
          photoError={photos.error ? (photos.error === 'too_large' ? t('report.photoTooLarge') : t('report.photoDecodeError')) : null}
          roomForPhotos={photos.photos.length < photos.max}
          onCamera={openCamera}
          onGallery={openGallery}
          onRemovePhoto={onRemovePhoto}
          urgency={urgency}
          onUrgency={(u) => { urgencyRef.current = u; setUrgencyState(u); touched(); buzz(25) }}
          text={text}
          onText={(v) => { textRef.current = v; setTextState(v); touched() }}
          loc={loc}
          onLocate={() => { void onUseGps() }}
          onChooseMap={() => { stopVoice(); setPhase({ kind: 'location' }) }}
          hint={hint}
          onDismissHint={() => setHint(null)}
          saving={saving}
          saveError={saveError}
          canSave={canSave}
          onSave={() => { void send() }}
          onTalkToAi={() => undefined}
        />
      )}

      {phase.kind === 'location' && (
        <LocationStep
          problem={phase.problem}
          hints={phase.hints}
          initial={initialLoc()}
          userLocation={geo.fix ? { lat: geo.fix.lat, lng: geo.fix.lng } : null}
          onLocate={geo.locate}
          onBack={() => setPhase({ kind: 'capture' })}
          onUse={(pl) => { setPicked(pl); setPhase({ kind: 'capture' }); if (phase.problem) void send() }}
        />
      )}

      {phase.kind === 'submitting' && wrap(<ProgressSteps steps={phase.steps} active={phase.active} />)}

      {phase.kind === 'result' && wrap(
        <ResultCard res={phase.res} onSeeMap={() => onDone(phase.res)} onNew={newReport} />,
      )}

      {phase.kind === 'queued' && (outcome?.kind === 'placed'
        ? wrap(<ResultCard res={outcome.res} onSeeMap={() => onDone(outcome.res)} onNew={newReport} />)
        : wrap(<QueuedCard clientId={phase.clientId} emergency={phase.emergency} outcome={outcome} onNew={newReport} onClose={onClose} />))}

      {phase.kind === 'rejected' && wrap(
        <StatusScreen icon={ShieldAlert} tone="amber" title={t('report.rejectedTitle')} body={pick(phase.rejected.message_en, phase.rejected.message_ur)}>
          <PrimaryButton icon={PencilLine} onClick={() => setPhase({ kind: 'capture' })}>{t('report.editRetry')}</PrimaryButton>
          <SecondaryButton onClick={onClose}>{t('common.close')}</SecondaryButton>
        </StatusScreen>,
      )}

      {phase.kind === 'error' && wrap(
        <ErrorScreen kind={phase.error} detail={phase.detail} onRetry={() => { void send() }} onEdit={() => setPhase({ kind: 'capture' })} />,
      )}
    </Sheet>
  )
}

const TONES = { amber: 'bg-amber-100 text-amber-700', red: 'bg-red-100 text-red-700', slate: 'bg-slate-100 text-slate-600' } as const

function StatusScreen({ icon: Icon, tone, title, body, children }: {
  icon: LucideIcon; tone: keyof typeof TONES; title: string; body?: string; children?: ReactNode
}) {
  return (
    <div className="flex flex-col items-center gap-3 py-4 text-center" role="alert">
      <span className={clsx('inline-flex size-20 items-center justify-center rounded-full', TONES[tone])}><Icon className="size-10" /></span>
      <h3 className="text-xl font-bold">{title}</h3>
      {body && <p className="max-w-sm text-slate-700" dir="auto">{body}</p>}
      <div className="mt-2 flex w-full flex-col gap-2">{children}</div>
    </div>
  )
}

function PrimaryButton({ icon: Icon, onClick, children }: { icon: LucideIcon; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      className="inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand-700 px-5 text-lg font-bold text-white shadow-md active:scale-[0.98]">
      <Icon className="size-6" /> {children}
    </button>
  )
}

function SecondaryButton({ icon: Icon, onClick, children }: { icon?: LucideIcon; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 font-semibold text-ink active:scale-[0.98]">
      {Icon && <Icon className="size-5" />} {children}
    </button>
  )
}

function ErrorScreen({ kind, detail, onRetry, onEdit }: { kind: ErrKind; detail?: string; onRetry: () => void; onEdit: () => void }) {
  const { t } = useI18n()
  const view: Record<ErrKind, { icon: LucideIcon; tone: keyof typeof TONES; title: string; body: string }> = {
    offline: { icon: WifiOff, tone: 'slate', title: t('report.offlineTitle'), body: t('report.offlineBody') },
    network: { icon: CloudOff, tone: 'slate', title: t('report.networkTitle'), body: t('report.networkBody') },
    upload: { icon: CloudAlert, tone: 'amber', title: t('report.serverTitle'), body: t('report.uploadBody') },
    auth: { icon: LogIn, tone: 'amber', title: t('report.serverTitle'), body: t('report.authBody') },
    server: { icon: CircleAlert, tone: 'amber', title: t('report.serverTitle'), body: t('report.serverBody') },
  }
  const v = view[kind]
  return (
    <StatusScreen icon={v.icon} tone={v.tone} title={v.title} body={v.body}>
      {kind === 'server' && detail && <p className="font-latin break-words text-xs text-slate-400" dir="auto">{detail}</p>}
      {kind !== 'auth' && <PrimaryButton icon={RotateCcw} onClick={onRetry}>{t('common.retry')}</PrimaryButton>}
      <SecondaryButton icon={kind === 'auth' ? LogIn : PencilLine} onClick={onEdit}>{t('report.editReport')}</SecondaryButton>
      <p className="flex items-center justify-center gap-1.5 text-xs text-slate-500"><CloudUpload className="size-4" /> {t('report.keptOnPhone')}</p>
    </StatusScreen>
  )
}
