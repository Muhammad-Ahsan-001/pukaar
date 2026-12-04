// Turn-based and text Hamdard (docs/CONTRACT-PUKAAR.md §5.1, §5.6). Owner: W3.
// Turn mode = record → upload → `hamdard {action:'turn', mode:'turn'}` (server transcribes, runs the Intake agent and
// playbooks, returns a TTS reply URL). Text mode = the same call with `mode:'text'` and typed text. After a direct
// (non-conversation) report, `followup` asks the missing slots of that report. The server keeps all state per
// conversation_id, so the client can switch between realtime, turn and text at any time.
import { api } from '../api'
import { hamdard } from '../api/hamdard'
import type {
  AttrView, ClientAction, ClientContext, HamdardTurnResponse, Lang, PlaybookKey, QuickReplyChip, ReportStatusView, SlotSpec,
  SpokenLang, ToolName, ToolUi,
} from '../contract'
import { uploadVoiceTurn } from '../media'
import { playUrl } from '../voice/player'

export interface TurnInput {
  text?: string
  audioPath?: string
  quickReply?: { key: string; value: string }
  clientToolResults?: { call_id: string; name: ToolName; output: Record<string, unknown> }[]
}

export interface TurnCall extends TurnInput {
  conversationId: string
  mode: 'turn' | 'text'
  lang: Lang
  context: ClientContext
  categoryHint?: PlaybookKey | null
  /** a direct report waiting for follow-up answers (ResultCard → /hamdard?report=<id>) */
  followupReportId?: string | null
}

const STAGES: HamdardTurnResponse['stage'][] = ['collecting', 'confirming', 'submitted', 'dispatched', 'done']

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : []
}

function s(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Defensive defaults: a partial or older server response never crashes the page. */
export function normalizeTurn(raw: unknown, conversationId: string): HamdardTurnResponse {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<HamdardTurnResponse> & Record<string, unknown>
  const reply = (r.reply && typeof r.reply === 'object' ? r.reply : {}) as Partial<HamdardTurnResponse['reply']>
  const text = s(reply.text) || s(reply.text_ur) || s(reply.text_en)
  const lang: SpokenLang = reply.lang === 'en' || reply.lang === 'roman' ? reply.lang : 'ur'
  return {
    conversation_id: s(r.conversation_id) || conversationId,
    transcript: typeof r.transcript === 'string' ? r.transcript : undefined,
    no_speech: r.no_speech === true,
    reply: { text, lang, text_ur: s(reply.text_ur) || text, text_en: s(reply.text_en) || text },
    reply_audio_url: typeof r.reply_audio_url === 'string' && r.reply_audio_url ? r.reply_audio_url : undefined,
    quick_replies: arr<QuickReplyChip>(r.quick_replies),
    intent: (r.intent ?? 'unclear') as HamdardTurnResponse['intent'],
    category: (r.category ?? null) as PlaybookKey | null,
    questions_asked: typeof r.questions_asked === 'number' ? r.questions_asked : 0,
    missing_slots: arr<SlotSpec>(r.missing_slots),
    draft_attributes: arr<AttrView>(r.draft_attributes),
    stage: STAGES.includes(r.stage as HamdardTurnResponse['stage']) ? (r.stage as HamdardTurnResponse['stage']) : 'collecting',
    ui: arr<ToolUi>(r.ui),
    client_actions: arr<ClientAction>(r.client_actions),
    report_id: typeof r.report_id === 'string' ? r.report_id : null,
    cluster_id: typeof r.cluster_id === 'string' ? r.cluster_id : null,
    silent: r.silent === true,
  }
}

/** One conversational turn (or a follow-up answer for a direct report). */
export async function sendTurn(c: TurnCall): Promise<HamdardTurnResponse> {
  const quick = c.quickReply ? { quick_reply: c.quickReply } : {}
  // `followup` has no client_tool_results: the answer of a client-first step (SOS started on the phone, location card)
  // must go as a `turn` on the same conversation, or the server never learns it and asks for the SOS again (loop)
  const raw = c.followupReportId && !c.clientToolResults?.length
    ? await hamdard({
      action: 'followup', report_id: c.followupReportId, conversation_id: c.conversationId, ui_language: c.lang, context: c.context,
      ...(c.text ? { text: c.text } : {}), ...(c.audioPath ? { audio_path: c.audioPath } : {}), ...quick,
    })
    : await hamdard({
      action: 'turn', conversation_id: c.conversationId, mode: c.mode, ui_language: c.lang, context: c.context,
      category_hint: c.categoryHint ?? null,
      ...(c.text ? { text: c.text } : {}), ...(c.audioPath ? { audio_path: c.audioPath } : {}), ...quick,
      ...(c.clientToolResults?.length ? { client_tool_results: c.clientToolResults } : {}),
    })
  return normalizeTurn(raw, c.conversationId)
}

/** Upload one recorded answer to the private report-audio bucket (`<uid>/<conversation>-<n>.<ext>`). */
export function uploadTurnAudio(blob: Blob, mime: string, conversationId: string, n: number): Promise<string> {
  return uploadVoiceTurn(blob, mime, conversationId, n)
}

/** `hamdard {action:'status'}` → the reporter's view of a report (action cards, attributes). */
export async function fetchStatus(reportId: string): Promise<ReportStatusView | null> {
  const raw = await hamdard({ action: 'status', report_id: reportId })
  if (!raw || typeof raw !== 'object' || !('report_id' in raw)) return null
  const v = raw as ReportStatusView
  return { ...v, actions: arr(v.actions), attributes: arr(v.attributes) }
}

/** Speak a short line with the server TTS (turn mode status updates). Resolves when playback ends or fails. */
export async function speakLine(text: string, lang: Lang): Promise<void> {
  try {
    const r = await api.tts(text, lang)
    if (r?.url) await playUrl(r.url, `hamdard:${text.slice(0, 24)}`)
  } catch { /* no audio is fine: the line is on screen */ }
}
