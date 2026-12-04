// Typed wrappers for the Hamdard Edge Functions (docs/CONTRACT-PUKAAR.md §5, §6.3). Owner: W3.
import { callFunction } from '../api'
import type {
  HamdardRequest, HamdardTurnResponse, RealtimeSessionRequest, RealtimeSessionResponse, ReportStatusView,
  ToolCallRequest, ToolCallResponse,
} from '../contract'

/** Mint a short-lived Realtime client secret and create / resume the conversation. */
export function mintRealtime(req: RealtimeSessionRequest): Promise<RealtimeSessionResponse> {
  return callFunction<RealtimeSessionResponse>('realtime-session', req)
}

/** turn / text / follow-up → HamdardTurnResponse; status → ReportStatusView; append / end → {ok: true}. */
export function hamdard(req: HamdardRequest): Promise<HamdardTurnResponse | ReportStatusView | { ok: true }> {
  return callFunction<HamdardTurnResponse | ReportStatusView | { ok: true }>('hamdard', req)
}

/** Execute one Realtime tool call on the server. */
export function runTool(req: ToolCallRequest): Promise<ToolCallResponse> {
  return callFunction<ToolCallResponse>('hamdard-tools', req)
}
