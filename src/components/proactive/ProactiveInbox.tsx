// Proactive Hamdard inbox (spec §2.8) — warm cards on the Hamdard home. Owner: P2-proactive.
// Messages are written by the server in code (SQL triggers + scan), never by AI, so no AI label. Tap a card to hear
// it (tts Edge Function, cached). Actions:
//   blood_match      Yes / Not now -> qatra `respond` (compatibility + 90-day rule checked there), then recorded here
//   report_followup  1-5 -> report_ratings (responders / command see it)
//   sos_checkin      I'm fine / I need help (red: re-opens SOS through triggerSosNow, then /sos)
//   hazard / food    See on map / OK
// Live: realtime on the user's own proactive_messages rows; re-scans when the location point moves (~100 m).
import clsx from 'clsx'
import { HeartHandshake, Loader2, MapPin, ShieldCheck, Siren, Star, Volume2, Square, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../../hooks/useAuth'
import { useLocationMode } from '../../hooks/useLocationMode'
import { api } from '../../lib/api'
import { proactiveApi, type ProactiveMessage } from '../../lib/api/proactive'
import { qatraApi, qatraErrorMessage } from '../../lib/api/qatra'
import { CATEGORY_META, MODULE_META } from '../../lib/categories'
import type { Category, Lang } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import ns from '../../lib/i18n/proactive'
import { triggerSosNow } from '../../lib/sosDispatch'
import { supabase } from '../../lib/supabase'
import { playUrl, stopVoice, useVoicePlaying } from '../../lib/voice/player'
import { CategoryIcon } from '../ui'
import './proactive.css'

type Key = keyof typeof ns.en

/** Strings straight from the namespace file, so the inbox works before the integrator registers 'proactive'. */
export function useProactiveT() {
  const { lang } = useI18n()
  return useCallback((k: Key, vars?: Record<string, string | number>) => {
    let s: string = ns[lang]?.[k] ?? ns.en[k] ?? k
    if (vars) for (const [v, val] of Object.entries(vars)) s = s.replaceAll(`{${v}}`, String(val))
    return s
  }, [lang])
}

function ago(iso: string, t: ReturnType<typeof useProactiveT>): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  if (mins < 1) return t('justNow')
  if (mins < 60) return t('minAgo', { n: mins })
  const h = Math.round(mins / 60)
  return h < 48 ? t('hrAgo', { n: h }) : t('dayAgo', { n: Math.round(h / 24) })
}

const ttsCache = new Map<string, string>()

async function speak(m: ProactiveMessage, lang: Lang): Promise<void> {
  const text = lang === 'en' ? `${m.title_en}. ${m.body_en}` : `${m.title_ur}۔ ${m.body_ur}`
  const key = `${lang}|${m.id}`
  let url = ttsCache.get(key)
  if (!url) {
    url = (await api.tts(text.slice(0, 600), lang)).url
    ttsCache.set(key, url)
  }
  void playUrl(url, `proactive:${m.id}`)   // resolves when playback ends; do not wait for it
}

type Local = { busy?: boolean; note?: string; tone?: 'ok' | 'warn' | 'error'; link?: { to: string; label: string } }

function KindIcon({ m }: { m: ProactiveMessage }) {
  if (m.kind === 'hazard_nearby' || m.kind === 'food_update') {
    const c = (m.kind === 'food_update' ? 'food' : m.payload.category ?? 'hazard') as Category
    return <CategoryIcon category={CATEGORY_META[c] ? c : 'hazard'} size={44} />
  }
  if (m.kind === 'blood_match') {
    const Icon = MODULE_META.blood.icon
    return (
      <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-white" style={{ background: MODULE_META.blood.color }}>
        <Icon className="size-6" />
      </span>
    )
  }
  const Icon = m.kind === 'sos_checkin' ? ShieldCheck : HeartHandshake
  return (
    <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full"
      style={{ background: m.kind === 'sos_checkin' ? 'var(--color-safe-soft, #DCFCE7)' : MODULE_META.hamdard.soft, color: m.kind === 'sos_checkin' ? 'var(--color-safe, #16A34A)' : MODULE_META.hamdard.color }}>
      <Icon className="size-6" />
    </span>
  )
}

function Card({ m, local, highlight, onSpeak, onAct }: {
  m: ProactiveMessage
  local: Local | undefined
  highlight: boolean
  onSpeak: (m: ProactiveMessage) => Promise<void>
  onAct: (m: ProactiveMessage, response: string) => void
}) {
  const t = useProactiveT()
  const { lang } = useI18n()
  const playing = useVoicePlaying() === `proactive:${m.id}`
  const [loadingVoice, setLoadingVoice] = useState(false)
  const answered = Boolean(m.responded_at) || Boolean(local?.note)
  const unread = !m.read_at && !m.responded_at
  const title = lang === 'en' ? m.title_en : m.title_ur
  const body = lang === 'en' ? m.body_en : m.body_ur
  const busy = Boolean(local?.busy)
  const clusterId = typeof m.payload.cluster_id === 'string' ? m.payload.cluster_id : null

  const tapSpeak = async () => {
    if (playing) { stopVoice(); return }
    setLoadingVoice(true)
    try { await onSpeak(m) } finally { setLoadingVoice(false) }
  }

  return (
    <li
      id={`pm-${m.id}`}
      className={clsx(
        'pk-pro-card rounded-2xl bg-white p-3 shadow-sm ring-1 transition',
        highlight ? 'ring-2 ring-brand-400' : unread ? 'ring-brand-200' : 'ring-slate-200',
      )}
    >
      <div className="flex items-start gap-3">
        <button type="button" onClick={tapSpeak} className="shrink-0 rounded-full" aria-label={t('listen')}>
          <KindIcon m={m} />
        </button>
        <button type="button" onClick={tapSpeak} className="min-w-0 flex-1 text-start">
          <span className="flex items-center gap-2 text-xs font-semibold text-slate-500">
            {unread && <span className="inline-block size-2 rounded-full bg-brand-600" aria-hidden />}
            <span>{t(`kind_${m.kind}` as Key)}</span>
            <span aria-hidden>·</span>
            <span>{ago(m.created_at, t)}</span>
          </span>
          <span className="hd-ur-lh mt-0.5 block text-base font-bold leading-snug text-ink">{title}</span>
          <span className="hd-ur-lh mt-0.5 block text-[15px] leading-relaxed text-slate-700">{body}</span>
        </button>
        <button
          type="button"
          onClick={tapSpeak}
          aria-label={playing ? t('stop') : t('listen')}
          title={playing ? t('stop') : t('listen')}
          className={clsx(
            'inline-flex size-11 shrink-0 items-center justify-center rounded-full transition active:scale-95',
            playing ? 'bg-brand-700 text-white' : 'bg-brand-50 text-brand-700',
          )}
        >
          {loadingVoice ? <Loader2 className="size-5 animate-spin" /> : playing ? <Square className="size-4" /> : <Volume2 className="size-5" />}
        </button>
      </div>

      {/* actions */}
      {local?.note ? (
        <div className={clsx(
          'hd-ur-lh mt-3 rounded-xl px-3 py-2 text-[15px] font-semibold',
          local.tone === 'error' ? 'bg-red-50 text-red-700' : local.tone === 'warn' ? 'bg-amber-50 text-amber-800' : 'bg-[var(--color-safe-soft,#DCFCE7)] text-[var(--color-safe,#16A34A)]',
        )}>
          {local.note}
          {local.link && (
            <Link to={local.link.to} className="ms-2 underline underline-offset-2">{local.link.label}</Link>
          )}
        </div>
      ) : answered ? (
        <p className="mt-2 text-sm font-semibold text-slate-500">{t('answered')}{m.kind === 'report_followup' && m.response && /^[1-5]$/.test(m.response) ? ` · ${t('rateN', { n: m.response })}` : ''}</p>
      ) : (
        <div className="mt-3">
          {m.action === 'yes_no' && (
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={busy} onClick={() => onAct(m, 'yes')}
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl px-3 font-bold text-white shadow-sm active:scale-[0.98] disabled:opacity-60"
                style={{ background: MODULE_META.blood.color }}>
                {busy ? <Loader2 className="size-5 animate-spin" /> : null}{t('bloodYes')}
              </button>
              <button type="button" disabled={busy} onClick={() => onAct(m, 'no')}
                className="min-h-12 rounded-xl bg-white px-3 font-semibold text-ink ring-1 ring-slate-300 active:bg-slate-50 disabled:opacity-60">
                {t('bloodNo')}
              </button>
              {typeof m.payload.request_id === 'string' && (
                <Link to={`/qatra/${m.payload.request_id}?as=donor`} className="col-span-2 text-center text-sm font-semibold text-brand-700 underline-offset-2 hover:underline">
                  {t('bloodOpen')}
                </Link>
              )}
            </div>
          )}

          {m.action === 'rating' && (
            <div>
              <p className="hd-ur-lh mb-2 text-sm text-slate-600">{t('rateAsk')}</p>
              <div className="grid grid-cols-5 gap-1.5" dir="ltr">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button key={n} type="button" disabled={busy} onClick={() => onAct(m, String(n))}
                    aria-label={t('rateN', { n })}
                    className="flex min-h-14 flex-col items-center justify-center rounded-xl bg-brand-50 font-bold text-brand-800 ring-1 ring-brand-100 active:scale-95 disabled:opacity-60">
                    <span className="text-lg leading-none">{n}</span>
                    <span className="mt-1 flex" aria-hidden>
                      {Array.from({ length: n }).map((_, i) => <Star key={i} className="size-2.5 fill-current" />)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {m.action === 'checkin' && (
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={busy} onClick={() => onAct(m, 'safe')}
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-[var(--color-safe,#16A34A)] px-3 font-bold text-white shadow-sm active:scale-[0.98] disabled:opacity-60">
                <ShieldCheck className="size-5" aria-hidden /> {t('safeYes')}
              </button>
              <button type="button" disabled={busy} onClick={() => onAct(m, 'help')}
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-red-600 px-3 font-bold text-white shadow-sm active:scale-[0.98] disabled:opacity-60">
                {busy ? <Loader2 className="size-5 animate-spin" /> : <Siren className="size-5" aria-hidden />} {t('needHelp')}
              </button>
            </div>
          )}

          {(m.action === 'open' || m.action === 'none') && (
            <div className="flex flex-wrap items-center gap-2">
              {clusterId && (
                <Link to={`/pin/${clusterId}`}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-brand-50 px-3 font-semibold text-brand-800 ring-1 ring-brand-100 active:scale-[0.98]">
                  <MapPin className="size-4" aria-hidden /> {m.kind === 'food_update' ? t('viewFood') : t('viewMap')}
                </Link>
              )}
              <button type="button" disabled={busy} onClick={() => onAct(m, 'ok')}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-white px-3 font-semibold text-slate-700 ring-1 ring-slate-300 active:bg-slate-50 disabled:opacity-60">
                <X className="size-4" aria-hidden /> {t('dismiss')}
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  )
}

/** The inbox section. Renders nothing for signed-out users or an empty inbox. */
export function ProactiveInbox({ className }: { className?: string }) {
  const { user } = useAuth()
  const uid = user?.id ?? null
  const { lang } = useI18n()
  const t = useProactiveT()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const highlightId = params.get('pm')
  const { reportPoint } = useLocationMode()
  const [items, setItems] = useState<ProactiveMessage[]>([])
  const [local, setLocal] = useState<Record<string, Local>>({})
  const [hidden, setHidden] = useState<Set<string>>(() => new Set())
  // the inbox sits above "Talk to Hamdard": show one card and fold the rest, so the primary action stays on screen
  const [showAll, setShowAll] = useState(false)
  const lastScanKey = useRef<string | null>(null)
  const pointRef = useRef<{ lat: number; lng: number } | null>(null)
  pointRef.current = reportPoint ? { lat: reportPoint.lat, lng: reportPoint.lng } : null
  const scanKey = reportPoint ? `${reportPoint.lat.toFixed(3)},${reportPoint.lng.toFixed(3)}` : 'none'

  const load = useCallback(async (scan: boolean) => {
    if (!uid) return
    try {
      const r = await proactiveApi.list(pointRef.current, scan)
      setItems(r.messages ?? [])
    } catch {
      /* offline / paused backend: keep what we have */
    }
  }, [uid])

  // first load + re-scan when the point moves ~100 m
  useEffect(() => {
    if (!uid) { setItems([]); return }
    const key = `${uid}|${scanKey}`
    if (lastScanKey.current === key) return
    lastScanKey.current = key
    void load(true)
  }, [uid, scanKey, load])

  // realtime: own rows (RLS) -> refetch without scanning; refocus -> scan again
  useEffect(() => {
    if (!uid) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const soon = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => void load(false), 400) }
    let channel: ReturnType<typeof supabaseChannel> | null = null
    try {
      channel = supabaseChannel(uid, soon)
    } catch { channel = null }
    const onVis = () => { if (document.visibilityState === 'visible') void load(true) }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVis)
      if (channel) void channel.unsubscribe()
    }
  }, [uid, load])

  // a push opened /home?pm=<id>: bring that card into view
  useEffect(() => {
    if (!highlightId || !items.some((m) => m.id === highlightId)) return
    document.getElementById(`pm-${highlightId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [highlightId, items])

  const visible = useMemo(() => {
    const open = items.filter((m) => !hidden.has(m.id) && (!m.responded_at || local[m.id]?.note))
    // actions waiting on the user first (check-in, blood, rating), then warnings, newest first inside each group
    const rank = (m: ProactiveMessage) => (m.responded_at ? 3 : m.kind === 'sos_checkin' ? 0 : m.kind === 'blood_match' ? 1 : m.kind === 'hazard_nearby' ? 1 : 2)
    return open.sort((a, b) => rank(a) - rank(b) || b.created_at.localeCompare(a.created_at)).slice(0, 5)
  }, [items, hidden, local])

  const markRead = useCallback((ids: string[]) => {
    const unread = ids.filter((id) => items.some((m) => m.id === id && !m.read_at))
    if (!unread.length) return
    setItems((xs) => xs.map((m) => (unread.includes(m.id) ? { ...m, read_at: new Date().toISOString() } : m)))
    void proactiveApi.read(unread).catch(() => undefined)
  }, [items])

  const onSpeak = useCallback(async (m: ProactiveMessage) => {
    markRead([m.id])
    try { await speak(m, lang) } catch { /* tts unavailable: the text is on screen */ }
  }, [lang, markRead])

  const patch = (id: string, l: Local) => setLocal((s) => ({ ...s, [id]: { ...s[id], ...l } }))

  const onAct = useCallback(async (m: ProactiveMessage, response: string) => {
    markRead([m.id])
    patch(m.id, { busy: true })
    try {
      if (m.kind === 'blood_match') {
        const requestId = typeof m.payload.request_id === 'string' ? m.payload.request_id : null
        if (requestId) {
          try {
            await qatraApi.respond(requestId, response === 'yes' ? 'accept' : 'decline')
          } catch (e) {
            const msg = qatraErrorMessage(e, lang)
            patch(m.id, { busy: false, note: msg ?? t('error'), tone: msg ? 'warn' : 'error' })
            if (msg) void proactiveApi.respond(m.id, 'no').catch(() => undefined)
            return
          }
        }
        await proactiveApi.respond(m.id, response).catch(() => undefined)
        patch(m.id, response === 'yes'
          ? { busy: false, note: t('bloodAccepted'), tone: 'ok', link: requestId ? { to: `/qatra/${requestId}?as=donor`, label: t('bloodOpen') } : undefined }
          : { busy: false, note: t('bloodDeclined'), tone: 'ok' })
        return
      }
      if (m.kind === 'sos_checkin' && response === 'help') {
        patch(m.id, { note: t('helpSending'), tone: 'warn' })
        void proactiveApi.respond(m.id, 'help').catch(() => undefined)
        void triggerSosNow({ trigger: 'hamdard', silent: Boolean(m.payload.quiet), reason: 'Hamdard check-in after SOS: user still needs help' })
          .catch(() => undefined)
        navigate('/sos')
        return
      }
      const r = await proactiveApi.respond(m.id, response)
      setItems((xs) => xs.map((x) => (x.id === m.id ? { ...x, ...r.message } : x)))
      if (response === 'ok') {
        setHidden((h) => new Set(h).add(m.id))
        patch(m.id, { busy: false })
        return
      }
      if (m.kind === 'report_followup') patch(m.id, { busy: false, note: t('rateThanks', { n: response }), tone: 'ok' })
      else if (m.kind === 'sos_checkin') patch(m.id, { busy: false, note: t('safeThanks'), tone: 'ok' })
      else patch(m.id, { busy: false, note: t('done'), tone: 'ok' })
    } catch {
      patch(m.id, { busy: false, note: t('error'), tone: 'error' })
      setTimeout(() => setLocal((s) => { const n = { ...s }; delete n[m.id]; return n }), 3000)
    }
  }, [lang, markRead, navigate, t])

  if (!uid || !visible.length) return null
  const unreadCount = visible.filter((m) => !m.read_at && !m.responded_at).length
  // a push-opened card (?pm=) further down the list unfolds the inbox so it can be scrolled to
  const expanded = showAll || visible.findIndex((m) => m.id === highlightId) > 0
  const shown = expanded ? visible : visible.slice(0, 1)
  const folded = visible.length - shown.length

  return (
    <section aria-labelledby="pro-inbox" className={clsx('pk-pro-inbox', className)}>
      <div className="mb-2 flex items-end justify-between gap-2">
        <div className="min-w-0">
          <h2 id="pro-inbox" className="hd-ur-lh text-base font-bold text-slate-700">{t('title')}</h2>
          <p className="hd-ur-lh text-sm text-slate-500">{t('sub')}</p>
        </div>
        {unreadCount > 0 && (
          <span className="shrink-0 rounded-full bg-brand-600 px-2.5 py-0.5 text-xs font-bold text-white">{t('newCount', { n: unreadCount })}</span>
        )}
      </div>
      <ul className="flex flex-col gap-2">
        {shown.map((m) => (
          <Card key={m.id} m={m} local={local[m.id]} highlight={m.id === highlightId} onSpeak={onSpeak} onAct={onAct} />
        ))}
      </ul>
      {(folded > 0 || (showAll && visible.length > 1)) && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          aria-expanded={expanded}
          className="hd-ur-lh mt-2 inline-flex min-h-11 items-center rounded-full bg-white px-4 text-sm font-semibold text-brand-700 shadow-sm ring-1 ring-slate-200 active:bg-slate-50"
        >
          {folded > 0
            ? (lang === 'ur' ? `${folded} مزید پیغام دیکھیں` : `Show ${folded} more`)
            : (lang === 'ur' ? 'کم دکھائیں' : 'Show less')}
        </button>
      )}
    </section>
  )
}

// ---------------------------------------------------------------- realtime helper

function supabaseChannel(uid: string, onChange: () => void) {
  return supabase
    .channel(`proactive:${uid}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'proactive_messages', filter: `user_id=eq.${uid}` }, () => onChange())
    .subscribe()
}
