// POST /hamdard-tools (docs/CONTRACT-PUKAAR.md §4.1, §5.3). Owner: W4.
// ToolCallRequest -> ToolCallResponse for the 9 Realtime tools. The conversation must be the caller's.
// confirm_location / trigger_sos arrive with `client_result` (the phone already showed the card / started the SOS).
// Tool-level failures come back as ok:false with an ApiErrorBody (the model reads `output`); only auth / validation
// errors are HTTP errors.
import type { ToolCallRequest } from '../_shared/contract.ts'
import { HttpError, json, readJson, serve } from '../_shared/http.ts'
import { executeTool } from '../_shared/hamdard/executeTool.ts'
import { cleanContext } from '../_shared/hamdard/orchestrator.ts'
import { isToolName } from '../_shared/hamdard/tools.ts'
import { requireUser } from '../_shared/supabase.ts'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const user = await requireUser(req)
  const body = await readJson<ToolCallRequest>(req)
  if (typeof body?.conversation_id !== 'string' || !UUID_RE.test(body.conversation_id)) {
    throw new HttpError(400, 'conversation_id must be a uuid', 'bad_request')
  }
  if (typeof body.call_id !== 'string' || !body.call_id || body.call_id.length > 120) throw new HttpError(400, 'call_id is required', 'bad_request')
  if (!isToolName(body.name)) throw new HttpError(400, `unknown tool ${String(body.name)}`, 'bad_request')
  let args: Record<string, unknown> = {}
  if (typeof body.arguments === 'string') {
    try {
      args = JSON.parse(body.arguments) as Record<string, unknown>
    } catch {
      throw new HttpError(400, 'arguments must be a JSON object', 'bad_request')
    }
  } else if (body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)) {
    args = body.arguments
  }
  const uiLanguage = body.context?.ui_language === 'en' ? 'en' : 'ur'
  const request: ToolCallRequest = {
    conversation_id: body.conversation_id,
    call_id: body.call_id,
    name: body.name,
    arguments: args,
    context: cleanContext(body.context, uiLanguage),
    ...(body.client_result && typeof body.client_result === 'object' ? { client_result: body.client_result } : {}),
  }
  return json(await executeTool(request, user.id))
})
