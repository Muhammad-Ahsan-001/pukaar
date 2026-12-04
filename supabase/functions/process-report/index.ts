// POST /process-report — every non-conversation report path (docs/CONTRACT-PUKAAR.md §4.1, §10): single voice note,
// photo only, photo + voice, text, and a category tile. Validates the request and hands it to _shared/pipeline.ts
// createReport(): dispatch-first on a critical tile / keyword before any AI, fast classify ∥ vision, pin < 5 s,
// background enrichment. Idempotent on (reporter, client_id): retries and offline replays reuse the same client_id.
// Never fails because of AI (quota -> ai_degraded 'quota', still stored and routed); only auth / validation are 4xx.
// Legacy Phase-1b bodies (intake `conversation`, attribute map, audio_paths) from old offline queues still work.
import { type AttributeInput, type AttributeSource, CATEGORY_KEYS, type Category, type LocationMode, type LocationSource, type ReportChannel, type Urgency } from '../_shared/contract.ts'
import { isValidLatLng, pointWkt } from '../_shared/geocode.ts'
import { background, HttpError, json, readJson, serve } from '../_shared/http.ts'
import { createReport, type CreateReportInput } from '../_shared/pipeline.ts'
import { adminClient, requireUser } from '../_shared/supabase.ts'

const MAX_TEXT = 4000
const MAX_IMAGES = 3
const MAX_AUDIO_PATHS = 12
const MAX_TURNS = 24
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHANNELS: ReportChannel[] = ['hamdard_realtime', 'hamdard_turn', 'hamdard_text', 'voice_note', 'photo', 'photo_voice', 'text', 'sos']
const SOURCES: LocationSource[] = ['gps', 'demo_pin', 'map', 'geocoded', 'confirmed', 'fallback']
const URGENCIES: Urgency[] = ['low', 'medium', 'high', 'critical']
const ATTR_SOURCES: AttributeSource[] = ['voice', 'photo', 'text', 'agent_question', 'responder']

const str = (v: unknown, max = 10_000): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const safePath = (p: string) => p.length > 2 && p.length < 400 && !p.includes('..') && !p.startsWith('/') && !p.includes('\\')

function ownAudioPath(raw: unknown, userId: string, field: string): string | null {
  const p = str(raw, 400)
  if (!p) return null
  if (!safePath(p)) throw new HttpError(400, `Invalid ${field}`, 'bad_request')
  // report-audio is private: a caller may only submit audio from their own folder ({auth.uid()}/...)
  if (!p.startsWith(`${userId}/`)) throw new HttpError(403, `${field} must be inside your own folder`, 'forbidden')
  return p
}

/** AttributeInput[] (Pukaar) or the legacy Phase-1b AttributeMap ({key: {value_en, value_ur, label_*}}). */
function parseAttributes(raw: unknown): AttributeInput[] {
  const out: AttributeInput[] = []
  const push = (a: Record<string, unknown>, k?: string) => {
    const key = str(a.key ?? k, 40).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '')
    const value = str(a.value ?? a.value_en, 200)
    if (!key || !value) return
    const src = str(a.source, 20)
    out.push({
      key, value,
      source: (ATTR_SOURCES as string[]).includes(src) ? src as AttributeSource : src === 'ai' ? 'agent_question' : 'text',
      unit: str(a.unit, 20) || null,
      label_en: str(a.label_en, 60) || null,
      label_ur: str(a.label_ur, 60) || null,
      value_ur: str(a.value_ur, 200) || null,
      confidence: typeof a.confidence === 'number' && Number.isFinite(a.confidence) ? Math.min(1, Math.max(0, a.confidence)) : null,
    })
  }
  if (Array.isArray(raw)) for (const a of raw.slice(0, 30)) { if (a && typeof a === 'object') push(a as Record<string, unknown>) }
  else if (raw && typeof raw === 'object') {
    for (const [k, a] of Object.entries(raw as Record<string, unknown>).slice(0, 30)) if (a && typeof a === 'object') push(a as Record<string, unknown>, k)
  }
  return out
}

/** Legacy intake conversation: the citizen's own words (already transcribed by report-chat) + their voice files. */
function legacyConversation(raw: unknown, userId: string): { words: string; audio: string[] } | null {
  if (!Array.isArray(raw)) return null
  const words: string[] = []
  const audio: string[] = []
  for (const t of raw.slice(-MAX_TURNS)) {
    if (!t || typeof t !== 'object') continue
    const turn = t as Record<string, unknown>
    if (turn.role !== 'user') continue
    const text = str(turn.text, 1500).replace(/\s+/g, ' ')
    if (text) words.push(text)
    const p = str(turn.audio_path, 400)
    if (p && safePath(p) && p.startsWith(`${userId}/`)) audio.push(p)
  }
  return words.length || audio.length ? { words: words.join('\n'), audio } : null
}

async function ownConversation(id: string, userId: string): Promise<string | null> {
  if (!UUID_RE.test(id)) return null
  const { data } = await adminClient().from('conversations').select('id').eq('id', id).eq('user_id', userId).maybeSingle()
  return (data as { id?: string } | null)?.id ?? null
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const user = await requireUser(req)
  const raw = await readJson<unknown>(req)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Body must be a JSON object', 'bad_request')
  const b = raw as Record<string, unknown>

  const clientId = str(b.client_id, 200)
  if (!clientId) throw new HttpError(400, 'client_id is required', 'bad_request')
  const imagePaths = Array.isArray(b.image_paths)
    ? [...new Set(b.image_paths.map((p) => str(p, 400)).filter((p) => p && safePath(p)))].slice(0, MAX_IMAGES)
    : []
  const extraAudio = Array.isArray(b.audio_paths)
    ? b.audio_paths.slice(0, MAX_AUDIO_PATHS).map((p) => ownAudioPath(p, user.id, 'audio_paths')).filter((p): p is string => !!p)
    : []
  const conv = legacyConversation(b.conversation, user.id)
  // with a legacy conversation every voice turn was already transcribed: never re-transcribe
  const audioPath = conv ? null : ownAudioPath(b.audio_path, user.id, 'audio_path') ?? extraAudio[0] ?? null
  let text = str(b.text, MAX_TEXT)
  if (conv && conv.words && !text.includes(conv.words)) text = [conv.words, text].filter(Boolean).join('\n').slice(0, MAX_TEXT)
  const attributes = parseAttributes(b.attributes)
  const hint = str(b.category_hint, 20)
  // a critical tile ("Send help now": fire / accident / safety) may come with nothing else: dispatch-first on hint + point
  const criticalTile = hint === 'fire' || hint === 'accident' || hint === 'safety'
  if (!text && !audioPath && !imagePaths.length && !attributes.length && !criticalTile) {
    throw new HttpError(400, 'Send a voice note, a photo or some text', 'empty_report')
  }

  const lat = typeof b.lat === 'string' ? Number(b.lat) : b.lat
  const lng = typeof b.lng === 'string' ? Number(b.lng) : b.lng
  const point = isValidLatLng(lat, lng) ? { lat: lat as number, lng: lng as number } : null
  const src = str(b.location_source, 20) as LocationSource
  const locationSource: LocationSource | null = point ? ((SOURCES as string[]).includes(src) ? src : 'gps') : null
  const acc = Number(b.accuracy_m)
  const ch = str(b.channel, 30) as ReportChannel
  const channel: ReportChannel = (CHANNELS as string[]).includes(ch) && ch !== 'sos'
    ? ch
    : audioPath && imagePaths.length ? 'photo_voice' : imagePaths.length ? 'photo' : audioPath ? 'voice_note' : 'text'
  const mode = str(b.location_mode, 20)
  const urgencyHint = str(b.urgency_hint, 20) as Urgency
  const uu = str(b.user_urgency, 20)
  const capturedRaw = str(b.captured_at, 40)
  const conversationId = b.conversation_id ? await ownConversation(str(b.conversation_id, 40), user.id) : null

  const input: CreateReportInput = {
    userId: user.id,
    clientId,
    channel,
    uiLanguage: b.ui_language === 'en' ? 'en' : 'ur',
    text: text || null,
    transcript: null,
    audioPath,
    imagePaths,
    lat: point?.lat ?? null,
    lng: point?.lng ?? null,
    accuracyM: Number.isFinite(acc) && acc >= 0 ? acc : null,
    locationSource,
    locationMode: mode === 'islamabad' || mode === 'my_location' ? mode as LocationMode : null,
    addressText: str(b.address_text, 300) || null,
    categoryHint: (CATEGORY_KEYS as string[]).includes(hint) ? hint as Category : null,
    urgencyHint: URGENCIES.includes(urgencyHint) ? urgencyHint : null,
    userUrgency: uu === 'emergency' || uu === 'urgent' || uu === 'can_wait' ? uu : null,
    attributes,
    conversationId,
    capturedAt: capturedRaw && Number.isFinite(Date.parse(capturedRaw)) ? capturedRaw : null,
    extraAudioPaths: [...new Set([...extraAudio, ...(conv?.audio ?? [])])],
  }

  const res = await createReport(input)

  // keep the reporter's last location fresh for nearby alerts (real GPS only, never the demo pin)
  if (point && locationSource === 'gps' && res.report_id) {
    background((async () => {
      const { error } = await adminClient().from('profiles').update({
        last_location: pointWkt(point.lat, point.lng),
        last_location_at: new Date().toISOString(),
      }).eq('id', user.id)
      if (error) console.warn('[process-report] last_location update failed', error.message)
    })())
  }
  return json(res)
})
