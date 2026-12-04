// Routes Hamdard's Realtime tool calls (docs/CONTRACT-PUKAAR.md §5.3). Owner: W3.
// Every tool goes to the `hamdard-tools` Edge Function as a ToolCallRequest. Two run on the client FIRST:
//  - confirm_location: shows the LocationConfirmCard and waits (Hamdard waits too; 60 s timeout), then the server
//    persists the answer (`client_result`) and moves the report point;
//  - trigger_sos: calls triggerSosNow() (W7) directly so an SOS never depends on the agent servers, then the server
//    records it (`client_result`).
// The JSON output goes back to the model as function_call_output; `ui` items are rendered by the page.
import { runTool } from '../api/hamdard'
import { ApiError } from '../api'
import { isAiQuota } from '../aiErrors'
import {
  ATTRIBUTE_KEYS, BLOOD_GROUP_KEYS, UNKNOWN_VALUE,
  type ApiErrorBody, type ClientContext, type LocationConfirmReason, type QuickReplyChip, type ToolCallResponse,
  type ToolName, type ToolUi,
} from '../contract'
import { triggerSosNow } from '../sosDispatch'

export type LocationConfirmUi = Extract<ToolUi, { type: 'location_confirm' }>
export interface LocationResult {
  confirmed: boolean; lat: number; lng: number; label: string; moved: boolean; timeout: boolean
  /** client-only: the card was closed because the server already moved on (nothing is sent for it) */
  dismissed?: boolean
}

const TOOL_NAMES: ToolName[] = [
  'start_report', 'set_attribute', 'geocode_place', 'confirm_location', 'submit_report', 'trigger_sos', 'request_blood',
  'find_medicine', 'get_report_status',
]
const TOOL_TIMEOUT_MS = 15_000
const REASONS: LocationConfirmReason[] = ['confirm_geocode', 'gps_conflict', 'no_location']

export interface ToolRouterDeps {
  conversationId(): string
  context(): ClientContext
  /** show the location card; resolves with the user's answer (or a timeout result) */
  askLocation(req: LocationConfirmUi): Promise<LocationResult>
  /** client-side UI to show immediately (before the server answers), e.g. SOS started + call buttons */
  onUi(items: ToolUi[]): void
  onSilent(on: boolean): void
  /** raw GPS fix, used as the second option of a gps_conflict card */
  gpsPoint(): { lat: number; lng: number } | null
  /** label for the GPS option ("My GPS location") */
  gpsLabel(): string
}

export interface RoutedTool {
  call_id: string
  name: string
  ok: boolean
  output: Record<string, unknown>
  ui: ToolUi[]
  error?: ApiErrorBody
  quota: boolean
}

export function isToolName(n: string): n is ToolName {
  return (TOOL_NAMES as string[]).includes(n)
}

export function parseArgs(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || '{}') as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new ApiError('Tool timed out', 504, 'timeout')), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

function errorBody(e: unknown): ApiErrorBody {
  if (e instanceof ApiError) {
    const b = (e.body ?? {}) as Partial<ApiErrorBody>
    return { error: e.message, code: e.code ?? 'internal', message_en: b.message_en, message_ur: b.message_ur }
  }
  return { error: e instanceof Error ? e.message : 'failed', code: 'internal' }
}

/** Build the card request from confirm_location arguments; gps_conflict gets the raw GPS fix as the second option. */
export function locationRequestFromArgs(callId: string, args: Record<string, unknown>, deps: Pick<ToolRouterDeps, 'context' | 'gpsPoint' | 'gpsLabel'>): LocationConfirmUi {
  const ctx = deps.context()
  const lat = num(args.lat) ?? ctx.lat ?? 33.6844
  const lng = num(args.lng) ?? ctx.lng ?? 73.0479
  const reason = (REASONS as string[]).includes(String(args.reason)) ? (args.reason as LocationConfirmReason) : 'confirm_geocode'
  const gps = deps.gpsPoint()
  const alt = reason === 'gps_conflict' && gps ? { lat: gps.lat, lng: gps.lng, label: deps.gpsLabel() } : null
  return { type: 'location_confirm', call_id: callId, lat, lng, label: typeof args.label === 'string' ? args.label : '', reason, alt }
}

async function callServer(name: ToolName, callId: string, args: Record<string, unknown>, deps: ToolRouterDeps,
  clientResult?: Record<string, unknown>): Promise<ToolCallResponse> {
  return withTimeout(runTool({
    conversation_id: deps.conversationId(), call_id: callId, name, arguments: args, context: deps.context(),
    ...(clientResult ? { client_result: clientResult } : {}),
  }), TOOL_TIMEOUT_MS)
}

function normalizeResponse(callId: string, name: string, r: Partial<ToolCallResponse> | null | undefined): RoutedTool {
  const output = r?.output && typeof r.output === 'object' ? r.output : {}
  return {
    call_id: callId,
    name,
    ok: r?.ok !== false,
    output,
    ui: Array.isArray(r?.ui) ? r.ui : [],
    error: r?.error,
    quota: r?.error?.code === 'ai_quota',
  }
}

/**
 * Start an SOS straight away through W7's triggerSosNow (police routing, no AI). Never throws: a failure becomes an
 * output telling Hamdard to send the user to the call buttons (which the page shows anyway).
 */
export async function sosDispatchSafe(o: { silent: boolean; reason: string }): Promise<{ output: Record<string, unknown>; ui: ToolUi | null }> {
  try {
    const sos = await triggerSosNow({ trigger: 'hamdard', silent: o.silent, reason: o.reason })
    return {
      output: {
        sos_started: true, session_id: sos.session_id, alerted: sos.alerted, offline: sos.offline, track_url: sos.track_url,
        routed: sos.routed.map((r) => r.org_name),
      },
      ui: { type: 'sos_started', session_id: sos.session_id, track_url: sos.track_url },
    }
  } catch (e) {
    return { output: { sos_started: false, error: e instanceof Error ? e.message : 'sos_failed', tell_user_to_call: '15 / 1122' }, ui: null }
  }
}

/** Execute one tool call; never throws (failures become an output the model can explain to the user). */
export async function routeToolCall(call: { call_id: string; name: string; arguments: string }, deps: ToolRouterDeps): Promise<RoutedTool> {
  const args = parseArgs(call.arguments)
  if (!isToolName(call.name)) {
    return { call_id: call.call_id, name: call.name, ok: false, output: { ok: false, error: 'unknown_tool' }, ui: [], quota: false }
  }
  const name = call.name

  // ---- client-first: location card
  if (name === 'confirm_location') {
    const req = locationRequestFromArgs(call.call_id, args, deps)
    const result = await deps.askLocation(req)
    const clientResult = {
      confirmed: result.confirmed, lat: result.lat, lng: result.lng, label: result.label, moved: result.moved, timeout: result.timeout,
    }
    try {
      const r = normalizeResponse(call.call_id, name, await callServer(name, call.call_id, args, deps, clientResult))
      // the model must learn the user's answer even if the server's output is thin
      r.output = { ...clientResult, ...r.output }
      r.ui = r.ui.filter((u) => u.type !== 'location_confirm')
      return r
    } catch (e) {
      return { call_id: call.call_id, name, ok: true, output: { ...clientResult, persisted: false }, ui: [], error: errorBody(e), quota: isAiQuota(e) }
    }
  }

  // ---- client-first: SOS (never waits on an agent server)
  if (name === 'trigger_sos') {
    const silent = args.silent === true
    const reason = typeof args.reason === 'string' ? args.reason : 'hamdard'
    const immediate: ToolUi[] = [{ type: 'emergency_calls', numbers: ['police', 'rescue'] }]
    if (silent) { immediate.push({ type: 'silent_mode', on: true }); deps.onSilent(true) }
    deps.onUi(immediate)
    const sos = await sosDispatchSafe({ silent, reason })
    const clientResult = sos.output
    if (sos.ui) deps.onUi([sos.ui])
    try {
      const r = normalizeResponse(call.call_id, name, await callServer(name, call.call_id, args, deps, clientResult))
      r.output = { ...clientResult, ask_safe_to_talk: true, ...r.output }
      return r
    } catch (e) {
      return { call_id: call.call_id, name, ok: clientResult.sos_started === true, output: { ...clientResult, ask_safe_to_talk: true }, ui: [], error: errorBody(e), quota: false }
    }
  }

  // ---- everything else runs on the server
  try {
    return normalizeResponse(call.call_id, name, await callServer(name, call.call_id, args, deps))
  } catch (e) {
    const body = errorBody(e)
    if (body.code === 'needs_confirmation') {
      return { call_id: call.call_id, name, ok: false, output: { ok: false, code: 'needs_confirmation', say: 'Confirm the summary with the user first.' }, ui: [], error: body, quota: false }
    }
    return {
      call_id: call.call_id, name, ok: false, quota: isAiQuota(e), error: body, ui: [],
      output: { ok: false, error: body.code, note: 'The tool failed. Apologise briefly; if it is an emergency tell the user to call 1122 or 15 now.' },
    }
  }
}

// ---------------------------------------------------------------------------------------------- quick replies

function chip(key: string, value: string, en: string, ur: string, icon?: string): QuickReplyChip {
  return { key, value, label_en: en, label_ur: ur, ...(icon ? { icon } : {}) }
}

const NUMBER_CHOICES: Record<string, number[]> = {
  servings: [20, 50, 80, 100],
  injured_count: [1, 2, 3, 5],
  people_trapped: [1, 2, 3, 5],
  people_affected: [1, 2, 5, 10],
  people_stranded: [1, 2, 5, 10],
  vehicles_count: [1, 2, 3],
  households_affected: [1, 5, 10, 20],
  houses_flooded: [1, 5, 10],
  units: [1, 2, 3, 4],
  quantity: [1, 2, 3],
}

/**
 * Quick-reply chips for the next missing slot (Realtime mode has no server chips, so they are derived from the
 * slot kind in contract.ts). Every slot except location offers "Pata nahi" (stored as 'unknown', never re-asked).
 */
export function chipsForSlot(key: string | null | undefined): QuickReplyChip[] {
  if (!key || key === 'location') return []
  const spec = ATTRIBUTE_KEYS[key]
  const out: QuickReplyChip[] = []
  if (spec?.kind === 'yesno') {
    out.push(chip(key, 'yes', 'Yes', 'ہاں', 'check'), chip(key, 'no', 'No', 'نہیں', 'x'))
  } else if (spec?.kind === 'number' || NUMBER_CHOICES[key]) {
    for (const n of NUMBER_CHOICES[key] ?? [1, 2, 3, 5]) out.push(chip(key, String(n), String(n), String(n)))
  } else if (spec?.kind === 'duration') {
    if (key === 'needed_by') {
      out.push(chip(key, '2 ghante', 'In 2 hours', '2 گھنٹے میں'), chip(key, 'aaj shaam tak', 'By this evening', 'آج شام تک'),
        chip(key, 'kal subah tak', 'By tomorrow morning', 'کل صبح تک'))
    } else {
      out.push(chip(key, '2 ghante', '2 hours', '2 گھنٹے'), chip(key, '4 ghante', '4 hours', '4 گھنٹے'),
        chip(key, '6 ghante', '6 hours', '6 گھنٹے'), chip(key, 'raat tak', 'Till tonight', 'رات تک'))
    }
  } else if (spec?.kind === 'blood_group') {
    for (const g of BLOOD_GROUP_KEYS) out.push(chip(key, g, g, g))
  }
  out.push(chip(key, UNKNOWN_VALUE, "Don't know", 'پتہ نہیں', 'help'))
  return out
}

/** Chips for "To main yeh report kar raha hoon … Theek hai?" */
export function confirmChips(): QuickReplyChip[] {
  return [chip('confirm', 'yes', 'Yes, send it', 'ہاں، بھیج دیں', 'check'), chip('confirm', 'no', 'No, change it', 'نہیں، بدلیں', 'x')]
}

/**
 * The slot Hamdard asks next, from a tool output (start_report / set_attribute): `next_key` when the server names it,
 * nothing when it says there is no next question (3 asked, or confirm stage), else the first missing slot.
 */
export function nextSlotFromOutput(output: Record<string, unknown>): string | null {
  if (typeof output.next_key === 'string' && output.next_key) return output.next_key
  if ('next_question' in output && !output.next_question) return null
  const ms = output.missing_slots
  if (Array.isArray(ms) && ms.length > 0) {
    const first = ms[0] as { key?: unknown }
    if (first && typeof first.key === 'string') return first.key
  }
  return null
}

export function stringField(o: Record<string, unknown>, k: string): string | null {
  const v = o[k]
  return typeof v === 'string' && v ? v : null
}
