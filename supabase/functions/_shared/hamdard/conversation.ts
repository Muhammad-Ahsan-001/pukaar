// Hamdard conversation persistence (docs/CONTRACT-PUKAAR.md §3.2 conversations, §5.1, §5.6). Owner: W4.
// One row per conversation (client may supply the id; upsert is idempotent). State changes use optimistic
// concurrency on state.rev so parallel Realtime tool calls never lose each other's slots; on a conflict the latest
// row is re-read and this request's changes are merged onto it (maps per key, arrays as a union).
import { DEMO_BROADCAST } from '../config.ts'
import type { ClientContext, ConversationMode, ConversationTurn, Lang, LocationMode, PlaybookKey } from '../contract.ts'
import { HttpError } from '../http.ts'
import { adminClient } from '../supabase.ts'
import { coerceState, type ConversationState, newState } from './slots.ts'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_TURNS = 300
const MAX_TURN_TEXT = 2000

export interface ConversationRow {
  id: string
  user_id: string
  report_id: string | null
  mode: ConversationMode
  language: string | null
  category: string | null
  transcript: ConversationTurn[]
  state: unknown
  status: 'active' | 'submitted' | 'ended' | 'abandoned'
  questions_asked: number
  model: string | null
  voice: string | null
  realtime_session_id: string | null
  started_at: string
  ended_at: string | null
  updated_at: string
}

export interface Conversation { row: ConversationRow; state: ConversationState }

export interface ProfileInfo { display_name: string | null; first_name: string | null; hamdard_voice: string | null; is_demo: boolean; language: Lang }

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Caller's profile bits Hamdard needs. Never throws. */
export async function profileFor(userId: string): Promise<ProfileInfo> {
  try {
    const { data } = await adminClient().from('profiles').select('*').eq('id', userId).maybeSingle()
    const p = (data ?? {}) as { display_name?: string | null; hamdard_voice?: string | null; is_demo?: boolean | null; language?: string | null }
    const name = (p.display_name ?? '').trim()
    const first = name && !/^(judge|guest|citizen|user)\b/i.test(name) ? name.split(/\s+/)[0].slice(0, 30) : null
    return { display_name: name || null, first_name: first, hamdard_voice: p.hamdard_voice ?? null, is_demo: Boolean(p.is_demo), language: p.language === 'en' ? 'en' : 'ur' }
  } catch {
    return { display_name: null, first_name: null, hamdard_voice: null, is_demo: false, language: 'ur' }
  }
}

/** Judge session (§8.3): DEMO_BROADCAST on and (demo profile or a location mode was sent). */
export function isJudgeSession(profile: ProfileInfo, locationMode: LocationMode | null | undefined): boolean {
  return DEMO_BROADCAST && (profile.is_demo || locationMode === 'islamabad' || locationMode === 'my_location')
}

function rowState(row: ConversationRow, uiLanguage: Lang): ConversationState {
  return coerceState(row.state, { uiLanguage, mode: row.mode })
}

/** Load a conversation the caller owns. 404 when missing, 403 when it belongs to someone else. */
export async function loadConversation(id: string, userId: string, uiLanguage: Lang = 'ur'): Promise<Conversation> {
  if (!UUID_RE.test(id)) throw new HttpError(400, 'conversation_id must be a uuid', 'bad_request')
  const { data, error } = await adminClient().from('conversations').select('*').eq('id', id).maybeSingle()
  if (error) throw new Error(`conversation lookup failed: ${error.message}`)
  if (!data) throw new HttpError(404, 'Conversation not found', 'not_found')
  const row = data as ConversationRow
  if (row.user_id !== userId) throw new HttpError(403, 'Not your conversation', 'forbidden')
  return { row, state: rowState(row, uiLanguage) }
}

/**
 * Get or create the caller's conversation (idempotent on id). A new id is generated when none is given.
 * Existing rows keep their state; `context` / `mode` are refreshed.
 */
export async function ensureConversation(o: {
  id?: string | null
  userId: string
  mode: ConversationMode
  uiLanguage: Lang
  context?: ClientContext | null
  categoryHint?: PlaybookKey | null
  reportId?: string | null
  voice?: string | null
  model?: string | null
}): Promise<Conversation & { created: boolean }> {
  const admin = adminClient()
  const id = o.id && UUID_RE.test(o.id) ? o.id : crypto.randomUUID()
  if (o.id) {
    const { data, error } = await admin.from('conversations').select('*').eq('id', id).maybeSingle()
    if (error) throw new Error(`conversation lookup failed: ${error.message}`)
    if (data) {
      const row = data as ConversationRow
      if (row.user_id !== o.userId) throw new HttpError(403, 'Not your conversation', 'forbidden')
      const state = rowState(row, o.uiLanguage)
      return { row, state, created: false }
    }
  }
  const state = newState({ uiLanguage: o.uiLanguage, mode: o.mode, context: o.context ?? null, categoryHint: o.categoryHint ?? null })
  if (o.reportId) state.report_id = o.reportId
  const insert = {
    id,
    user_id: o.userId,
    report_id: o.reportId ?? null,
    mode: o.mode,
    language: state.language,
    category: o.categoryHint ?? null,
    transcript: [],
    state,
    status: 'active',
    questions_asked: 0,
    voice: o.voice ?? null,
    model: o.model ?? null,
  }
  const { data, error } = await admin.from('conversations').insert(insert).select('*').single()
  if (error) {
    if (error.code === '23505') {
      // created by a parallel request with the same id
      const again = await admin.from('conversations').select('*').eq('id', id).maybeSingle()
      const row = again.data as ConversationRow | null
      if (row && row.user_id === o.userId) return { row, state: rowState(row, o.uiLanguage), created: false }
      throw new HttpError(403, 'Not your conversation', 'forbidden')
    }
    throw new Error(`conversation insert failed: ${error.message}`)
  }
  const row = data as ConversationRow
  return { row, state: rowState(row, o.uiLanguage), created: true }
}

// ----------------------------------------------------------------------------------------------- saving state

const MAP_KEYS = new Set(['slots', 'slot_at', 'written'])
const SET_KEYS = new Set(['asked'])

/** Apply the changes this request made (base -> mine) onto the latest stored state. */
export function mergeStates(latest: ConversationState, base: ConversationState, mine: ConversationState): ConversationState {
  const out = { ...latest } as unknown as Record<string, unknown>
  const b = base as unknown as Record<string, unknown>
  const m = mine as unknown as Record<string, unknown>
  for (const k of Object.keys(m)) {
    if (k === 'rev') continue
    if (JSON.stringify(m[k]) === JSON.stringify(b[k])) continue
    if (MAP_KEYS.has(k)) {
      const bm = (b[k] ?? {}) as Record<string, unknown>
      const mm = (m[k] ?? {}) as Record<string, unknown>
      const lm = { ...((out[k] ?? {}) as Record<string, unknown>) }
      for (const kk of Object.keys(mm)) if (JSON.stringify(mm[kk]) !== JSON.stringify(bm[kk])) lm[kk] = mm[kk]
      out[k] = lm
    } else if (SET_KEYS.has(k)) {
      const l = Array.isArray(out[k]) ? out[k] as string[] : []
      const add = (m[k] as string[]).filter((x) => !l.includes(x))
      out[k] = [...l, ...add]
    } else if (k === 'dispatched') {
      out[k] = Boolean(out[k]) || Boolean(m[k])
    } else if ((k === 'report_id' || k === 'cluster_id' || k === 'sos_session_id' || k === 'blood_request_id' || k === 'medicine_request_id') && out[k] && !m[k]) {
      // never clear an id another request set
    } else {
      out[k] = m[k]
    }
  }
  return out as unknown as ConversationState
}

function columnsFor(state: ConversationState): Record<string, unknown> {
  return {
    category: state.category,
    language: state.language,
    questions_asked: state.asked.length,
    report_id: state.report_id,
  }
}

/**
 * Persist `mine` (derived from `base`, both read from `row`). Retries on a concurrent update by merging onto the latest
 * row. Extra column updates (`patch`) are applied too. Returns the stored state. Never throws on conflicts.
 */
export async function saveState(
  conv: Conversation,
  mine: ConversationState,
  patch: Record<string, unknown> = {},
  base?: ConversationState,
): Promise<ConversationState> {
  const admin = adminClient()
  let baseState = base ?? conv.state
  let latest = conv.state
  let next = mine
  for (let attempt = 0; attempt < 4; attempt++) {
    const rev = latest.rev ?? 0
    const toSave = { ...next, rev: rev + 1 }
    let q = admin.from('conversations').update({ state: toSave, ...columnsFor(toSave), ...patch }).eq('id', conv.row.id)
    q = rev === 0 ? q.or('state->>rev.is.null,state->>rev.eq.0') : q.eq('state->>rev', String(rev))
    const { data, error } = await q.select('id')
    if (error) {
      console.warn('[conversation] save failed', error.message)
      return toSave
    }
    if (data?.length) return toSave
    // conflict: re-read and merge this request's changes onto the newest state
    const { data: fresh } = await admin.from('conversations').select('*').eq('id', conv.row.id).maybeSingle()
    if (!fresh) return toSave
    const freshState = rowState(fresh as ConversationRow, mine.ui_language)
    next = mergeStates(freshState, baseState, next)
    baseState = freshState
    latest = freshState
  }
  console.warn('[conversation] gave up after conflicts', conv.row.id)
  return next
}

// ----------------------------------------------------------------------------------------------- transcript

function cleanTurn(t: ConversationTurn): ConversationTurn | null {
  if (!t || typeof t !== 'object') return null
  const role = t.role === 'user' || t.role === 'hamdard' || t.role === 'tool' || t.role === 'system' ? t.role : null
  const text = typeof t.text === 'string' ? t.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TURN_TEXT) : ''
  if (!role || (!text && role !== 'tool')) return null
  const id = typeof t.id === 'string' && t.id.length <= 80 ? t.id : crypto.randomUUID()
  const at = typeof t.at === 'string' && Number.isFinite(Date.parse(t.at)) ? t.at : new Date().toISOString()
  const out: ConversationTurn = { id, role, text, at }
  if (t.lang === 'ur' || t.lang === 'en' || t.lang === 'roman') out.lang = t.lang
  if (typeof t.audio_path === 'string' && t.audio_path.length < 300) out.audio_path = t.audio_path
  if (t.tool && typeof t.tool === 'object') out.tool = { name: t.tool.name, call_id: String(t.tool.call_id ?? '').slice(0, 80), ok: Boolean(t.tool.ok) }
  return out
}

export function cleanTurns(turns: unknown): ConversationTurn[] {
  return (Array.isArray(turns) ? turns : []).slice(0, 50).map((t) => cleanTurn(t as ConversationTurn)).filter((t): t is ConversationTurn => Boolean(t))
}

/** Append turns (deduplicated by id, capped). Atomic via hamdard_append_turns() when the RPC exists. Never throws. */
export async function appendTurns(conversationId: string, turns: ConversationTurn[]): Promise<number> {
  const clean = cleanTurns(turns)
  if (!clean.length) return 0
  const admin = adminClient()
  try {
    const { data, error } = await admin.rpc('hamdard_append_turns', { p_conversation: conversationId, p_turns: clean, p_max: MAX_TURNS })
    if (!error) return typeof data === 'number' ? data : clean.length
    if (!/could not find the function|PGRST202|does not exist/i.test(`${error.code} ${error.message}`)) console.warn('[conversation] append rpc failed', error.message)
  } catch (e) {
    console.warn('[conversation] append rpc threw', errMsg(e))
  }
  try {
    const { data } = await admin.from('conversations').select('transcript').eq('id', conversationId).maybeSingle()
    const cur = Array.isArray((data as { transcript?: unknown } | null)?.transcript) ? (data as { transcript: ConversationTurn[] }).transcript : []
    const ids = new Set(cur.map((t) => t.id))
    const add = clean.filter((t) => !ids.has(t.id))
    if (!add.length) return 0
    const next = [...cur, ...add].slice(-MAX_TURNS)
    await admin.from('conversations').update({ transcript: next }).eq('id', conversationId)
    return add.length
  } catch (e) {
    console.warn('[conversation] append failed', errMsg(e))
    return 0
  }
}

export function turn(role: ConversationTurn['role'], text: string, extra: Partial<ConversationTurn> = {}): ConversationTurn {
  return { id: crypto.randomUUID(), role, text, at: new Date().toISOString(), ...extra }
}
