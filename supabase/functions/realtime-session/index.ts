// POST /realtime-session (docs/CONTRACT-PUKAAR.md §4.1, §5.2). Owner: W4.
// RealtimeSessionRequest -> RealtimeSessionResponse. Mints a 60 s OpenAI Realtime client secret (GA interface:
// POST /v1/realtime/client_secrets, no OpenAI-Beta header) for speech-to-speech over WebRTC and creates / resumes the
// conversation. The API key never leaves the server; the browser learns the model only from this response.
// Errors: quota -> 503 ai_quota (friendly message); anything else -> 503 realtime_unavailable (client falls back to turn).
import { AiError } from '../_shared/aiCore.ts'
import { DEFAULT_HAMDARD_VOICE, HAMDARD_VOICES, type HamdardVoice, type RealtimeSessionRequest, type RealtimeSessionResponse } from '../_shared/contract.ts'
import { corsHeaders, HttpError, readJson, serve } from '../_shared/http.ts'
import { ensureConversation, profileFor, saveState } from '../_shared/hamdard/conversation.ts'
import { cleanContext } from '../_shared/hamdard/orchestrator.ts'
import { placeLabel } from '../_shared/hamdard/places.ts'
import { buildInstructions, TRANSCRIBE_PROMPT } from '../_shared/hamdard/persona.ts'
import { isPlaybookKey } from '../_shared/hamdard/slots.ts'
import { REALTIME_TOOLS, TOOL_NAMES } from '../_shared/hamdard/tools.ts'
import { MODELS, OPENAI_BASE, REALTIME_TRANSCRIBE_LANGUAGES } from '../_shared/models.ts'
import { isQuotaCode } from '../_shared/openai.ts'
import { adminClient, requireUser } from '../_shared/supabase.ts'
import { trace } from '../_shared/trace.ts'

const CALLS_URL = `${OPENAI_BASE}/realtime/calls`
const MINT_TIMEOUT_MS = 10_000
const SECRET_TTL_S = 60
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface MintOk { value: string; expires_at: number; session?: { id?: string; model?: string } }
interface MintErr { status: number; type: string | null; code: string | null; message: string }

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('')
}

function scrub(s: string): string {
  return s.replace(/sk-[A-Za-z0-9_*-]{4,}/g, 'sk-***').replace(/ek_[A-Za-z0-9_-]{4,}/g, 'ek_***').slice(0, 300)
}

async function mint(model: string, session: Record<string, unknown>, safetyId: string): Promise<MintOk | MintErr> {
  const key = Deno.env.get('OPENAI_API_KEY')?.trim()
  if (!key) return { status: 0, type: null, code: 'no_key', message: 'OPENAI_API_KEY is not configured' }
  try {
    const res = await fetch(`${OPENAI_BASE}/realtime/client_secrets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'OpenAI-Safety-Identifier': safetyId },
      body: JSON.stringify({ expires_after: { anchor: 'created_at', seconds: SECRET_TTL_S }, session: { ...session, model } }),
      signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
    })
    const text = await res.text()
    if (res.ok) {
      const j = JSON.parse(text) as MintOk & { client_secret?: { value?: string; expires_at?: number } }
      const value = j.value ?? j.client_secret?.value
      const exp = j.expires_at ?? j.client_secret?.expires_at
      if (!value) return { status: 502, type: null, code: 'bad_response', message: 'no client secret in the response' }
      return { value, expires_at: typeof exp === 'number' ? exp : Math.floor(Date.now() / 1000) + SECRET_TTL_S, session: j.session }
    }
    let type: string | null = null
    let code: string | null = null
    let message = res.statusText
    try {
      const e = (JSON.parse(text) as { error?: { type?: string; code?: string; message?: string } }).error
      type = e?.type ?? null
      code = e?.code ?? null
      message = e?.message ?? message
    } catch {
      message = text.slice(0, 200) || message
    }
    return { status: res.status, type, code, message: scrub(message) }
  } catch (e) {
    return { status: 0, type: null, code: 'network', message: scrub(e instanceof Error ? e.message : String(e)) }
  }
}

function isModelProblem(err: MintErr): boolean {
  return (err.status === 400 || err.status === 404) && /model|not.?found|does not exist|unsupported|invalid_value/i.test(`${err.code ?? ''} ${err.message}`)
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([p, new Promise<T>((r) => { timer = setTimeout(() => r(fallback), ms) })]).finally(() => clearTimeout(timer))
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const t0 = Date.now()
  const user = await requireUser(req) // anonymous users are fine
  const body = await readJson<RealtimeSessionRequest>(req)
  const uiLanguage: 'en' | 'ur' = body?.ui_language === 'en' ? 'en' : 'ur'
  const ctx = cleanContext(body?.context, uiLanguage)
  const hint = isPlaybookKey(body?.category_hint) ? body.category_hint : null

  // resume an own report (follow-up by voice)
  let resumeId: string | null = null
  if (typeof body?.resume_report_id === 'string' && UUID_RE.test(body.resume_report_id)) {
    const { data } = await adminClient().from('reports').select('id, reporter_id').eq('id', body.resume_report_id).maybeSingle()
    const r = data as { id: string; reporter_id: string } | null
    if (r && r.reporter_id === user.id) resumeId = r.id
  }

  const profile = await profileFor(user.id)
  const isVoice = (v: unknown): v is HamdardVoice => typeof v === 'string' && (HAMDARD_VOICES as string[]).includes(v)
  const voice: HamdardVoice = isVoice(body?.voice) ? body.voice : isVoice(profile.hamdard_voice) ? profile.hamdard_voice : DEFAULT_HAMDARD_VOICE

  const conv = await ensureConversation({
    id: typeof body?.conversation_id === 'string' ? body.conversation_id : null, userId: user.id, mode: 'realtime', uiLanguage,
    context: ctx, categoryHint: hint, reportId: resumeId, voice,
  })

  const point = ctx.lat != null && ctx.lng != null ? { lat: ctx.lat, lng: ctx.lng } : null
  // known Islamabad points ("I-8 Markaz, Islamabad") answer instantly; else Nominatim ∥ Photon within 1.5 s
  const place = point ? await withTimeout(placeLabel(point, { timeoutMs: 1400 }), 1500, null) : null
  const pointLabel = point
    ? `${place ?? `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}`}${ctx.location_mode === 'islamabad' ? ' (demo location)' : ''}`
    : null

  const session = {
    type: 'realtime',
    instructions: buildInstructions({
      firstName: profile.first_name, locationMode: ctx.location_mode, pointLabel, categoryHint: hint ?? conv.state.category,
      uiLanguage, resumeReportId: resumeId ?? conv.state.report_id,
    }),
    output_modalities: ['audio'],
    reasoning: { effort: 'low' },
    audio: {
      input: {
        transcription: { model: MODELS.stt.primary, languages: [...REALTIME_TRANSCRIBE_LANGUAGES], prompt: TRANSCRIBE_PROMPT },
        noise_reduction: { type: 'near_field' },
        turn_detection: { type: 'semantic_vad', eagerness: 'auto' },
      },
      output: { voice, speed: 1.0 },
    },
    tools: REALTIME_TOOLS,
    tool_choice: 'auto',
    truncation: { type: 'retention_ratio', retention_ratio: 0.8 },
  }

  const safetyId = await sha256Hex(user.id)
  let model: string = MODELS.realtime.primary
  let r = await mint(model, session, safetyId)
  if ('status' in r && isModelProblem(r)) {
    console.warn('[realtime-session] primary model rejected, trying mini:', r.message)
    model = MODELS.realtime.fallback
    r = await mint(model, session, safetyId)
  }
  if ('status' in r) {
    const quota = isQuotaCode(r.type, r.code)
    trace({
      agent: 'orchestrator', step: 'mode_fallback', conversation_id: conv.row.id, status: 'error', latency_ms: Date.now() - t0,
      output_summary: quota ? 'Realtime: AI quota exhausted' : `Realtime unavailable (${r.status} ${r.code ?? ''})`,
      reason: quota ? 'quota / billing' : 'client should switch to turn mode', model,
    })
    if (quota) throw new AiError('realtime', r.message, 'ai_quota')
    console.error('[realtime-session] mint failed', r.status, r.code, r.message)
    throw new HttpError(503, 'Realtime voice is unavailable right now', 'realtime_unavailable', {
      message_en: 'Live voice is not available right now. Switching to step-by-step voice.',
      message_ur: 'براہ راست آواز ابھی دستیاب نہیں۔ ایک ایک قدم والی آواز پر جا رہے ہیں۔',
    })
  }

  // persist mode / voice / model / session id + the latest client context (the append safety net needs the point)
  const state = { ...conv.state, context: ctx, ui_language: uiLanguage, mode: 'realtime' as const }
  if (hint && !state.category && !state.report_id) {
    state.category = hint
    state.category_source = 'tile'
  }
  await saveState(conv, state, { mode: 'realtime', voice, model: r.session?.model ?? model, realtime_session_id: r.session?.id ?? null, status: 'active' })
  trace({
    agent: 'orchestrator', step: 'turn', conversation_id: conv.row.id, latency_ms: Date.now() - t0, model,
    output_summary: `Realtime session ready (voice ${voice}${hint ? `, tile ${hint}` : ''})`,
    reason: `${ctx.location_mode} mode${pointLabel ? ` at ${pointLabel}` : ''}`,
  })

  const res: RealtimeSessionResponse = {
    conversation_id: conv.row.id,
    client_secret: r.value,
    expires_at: r.expires_at,
    model: r.session?.model ?? model,
    voice,
    calls_url: CALLS_URL,
    tool_names: TOOL_NAMES,
  }
  return new Response(JSON.stringify(res), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
})
